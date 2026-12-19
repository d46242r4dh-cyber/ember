import { db } from '../db'
import { addDays, diffDays, isISODate, todayISO } from '../dates'
import type { ISODate, WeightEntry } from '../types'
import { formulaBmr, formulaTdee, KCAL_PER_KG } from './targets'
import { trendOn, weightTrend } from './trend'

/** Logged energy of one calendar day. */
export interface IntakeDay {
  date: ISODate
  kcal: number
}

export interface TdeeInput {
  /** The current day. It is never counted as an intake day, because it is not finished. */
  today: ISODate
  /** Logged energy per day, in any order. Days that are absent count as not logged. */
  intake: readonly IntakeDay[]
  /** Weigh-ins; ideally a few weeks more than the window so the trend has settled. */
  weights: readonly WeightEntry[]
  /** Resting expenditure, used to tell a finished day from a half-logged one. */
  bmr?: number | null
  /** A day counts as completely logged from this much energy. Default: 60% of `bmr`, or 800 kcal. */
  minDayKcal?: number
  /** Smoothing constant of the weight trend. Default 0.1. */
  alpha?: number
}

export type TdeeConfidence = 'low' | 'medium' | 'high'

export interface TdeeEstimate {
  /** Measured total daily energy expenditure, whole kcal. */
  tdee: number
  confidence: TdeeConfidence
  /** Length of the window in days (`from` to `to`, both included). */
  windowDays: number
  /** Days in the window that were logged completely. */
  completeDays: number
  /** Days with a weigh-in from `from` up to and including today. */
  weighIns: number
  /** Mean intake of the complete days, whole kcal. */
  meanIntakeKcal: number
  /** Change of the trend weight across the window, kg (negative means lost). */
  trendChangeKg: number
  from: ISODate
  to: ISODate
}

/** Shortest and longest window an estimate is made from, days. */
export const MIN_TDEE_WINDOW_DAYS = 14
export const MAX_TDEE_WINDOW_DAYS = 28
/** Fewest completely logged days, and the smallest share of the window they must cover. */
export const MIN_COMPLETE_DAYS = 10
export const MIN_COMPLETE_FRACTION = 0.6
/** Fewest weigh-in days, and the fewest days between the first and last of them. */
export const MIN_TDEE_WEIGH_INS = 5
export const MIN_WEIGH_IN_SPREAD_DAYS = 10
/** A day logged above this is treated as a typing mistake rather than a meal plan. */
export const MAX_PLAUSIBLE_DAY_KCAL = 10_000
/** Results outside this range are discarded; computeTargets applies the same bounds. */
const TDEE_RANGE = [800, 7000] as const
/** The trend needs about this long after the first weigh-in before its lag is steady. */
const TREND_WARM_UP_DAYS = 14

/** Weight given to the measured value when planning, by confidence. */
export const BLEND_WEIGHT: Record<TdeeConfidence, number> = { low: 0.35, medium: 0.6, high: 0.85 }
/** The plan never moves further than this from the formula value, whatever was measured. */
export const MAX_BLEND_SHIFT = 0.25

/**
 * Smallest logged energy for a day to count as completely logged: 60% of
 * resting expenditure, or 800 kcal when that is unknown. Days under it are far
 * more often a forgotten dinner than a real day of eating.
 */
export function completeDayMinKcal(bmr?: number | null): number {
  return typeof bmr === 'number' && Number.isFinite(bmr) && bmr > 0 ? 0.6 * bmr : 800
}

/**
 * Confidence in an estimate, from window length and logging completeness:
 * - high: a 28-day window, at least 85% of its days logged completely and at least 8 weigh-in days;
 * - medium: at least 21 days and at least 70% logged completely;
 * - low: anything else that passes the minimum requirements.
 * One level is taken off while the trend is young (first weigh-in less than
 * 14 days before the window): the trend then still lags the scale by a growing
 * amount, which understates the weight change.
 */
export function tdeeConfidence(windowDays: number, completeDays: number, weighIns: number, trendSettled: boolean): TdeeConfidence {
  const completeness = windowDays > 0 ? completeDays / windowDays : 0
  const levels: TdeeConfidence[] = ['low', 'medium', 'high']
  let level = 0
  if (windowDays >= 28 && completeness >= 0.85 && weighIns >= 8) level = 2
  else if (windowDays >= 21 && completeness >= 0.7) level = 1
  if (!trendSettled) level = Math.max(0, level - 1)
  return levels[level] ?? 'low'
}

/**
 * Energy expenditure measured from the person's own data, by energy balance:
 * over a window, TDEE = mean intake - (change in trend weight x 7700 kcal/kg) / days.
 *
 * Only completely logged days go into the mean intake (see completeDayMinKcal);
 * the other days of the window are assumed to have been like them. The window
 * is the longest of 28 down to 14 days, ending yesterday, that has: logging
 * and trend data from its first day, at least 10 complete days covering at
 * least 60% of it, and at least 5 weigh-in days spread over at least 10 days.
 * The weight change runs from the trend on the first day to today's trend, so
 * it spans the same number of days as the intake. Null when no window qualifies
 * or the result is not a plausible expenditure.
 */
export function estimateTdee(input: TdeeInput): TdeeEstimate | null {
  const { today } = input
  if (!isISODate(today)) return null
  const trend = weightTrend(input.weights, { until: today, ...(input.alpha !== undefined ? { alpha: input.alpha } : {}) })
  const firstPoint = trend[0]
  if (!firstPoint) return null
  const trendEnd = trendOn(trend, today)
  if (trendEnd === null) return null

  const earliest = addDays(today, -MAX_TDEE_WINDOW_DAYS)
  const to = addDays(today, -1)
  const kcalByDay = new Map<ISODate, number>()
  for (const day of input.intake) {
    if (!Number.isFinite(day.kcal) || day.kcal <= 0 || day.date < earliest || day.date > to || !isISODate(day.date)) continue
    kcalByDay.set(day.date, (kcalByDay.get(day.date) ?? 0) + day.kcal)
  }
  if (kcalByDay.size === 0) return null
  const firstLogged = [...kcalByDay.keys()].reduce((a, b) => (a < b ? a : b))

  const explicitMin = input.minDayKcal
  const minDayKcal = typeof explicitMin === 'number' && Number.isFinite(explicitMin) ? Math.max(0, explicitMin) : completeDayMinKcal(input.bmr)
  const isComplete = (kcal: number | undefined) => kcal !== undefined && kcal >= minDayKcal && kcal <= MAX_PLAUSIBLE_DAY_KCAL

  const longest = Math.min(MAX_TDEE_WINDOW_DAYS, diffDays(firstPoint.date, today), diffDays(firstLogged, today))
  for (let windowDays = longest; windowDays >= MIN_TDEE_WINDOW_DAYS; windowDays--) {
    const from = addDays(today, -windowDays)

    let completeDays = 0
    let intakeSum = 0
    for (let i = 0; i < windowDays; i++) {
      const kcal = kcalByDay.get(addDays(from, i))
      if (isComplete(kcal)) {
        completeDays += 1
        intakeSum += kcal ?? 0
      }
    }
    if (completeDays < MIN_COMPLETE_DAYS || completeDays / windowDays < MIN_COMPLETE_FRACTION) continue

    const weighInDays = trend.filter((p) => p.kg !== null && p.date >= from).map((p) => p.date)
    const firstWeighIn = weighInDays[0]
    const lastWeighIn = weighInDays[weighInDays.length - 1]
    if (!firstWeighIn || !lastWeighIn || weighInDays.length < MIN_TDEE_WEIGH_INS) continue
    if (diffDays(firstWeighIn, lastWeighIn) < MIN_WEIGH_IN_SPREAD_DAYS) continue

    const trendStart = trendOn(trend, from)
    if (trendStart === null) continue
    const meanIntake = intakeSum / completeDays
    const trendChangeKg = trendEnd - trendStart
    const tdee = meanIntake - (trendChangeKg * KCAL_PER_KG) / windowDays
    if (!Number.isFinite(tdee) || tdee <= TDEE_RANGE[0] || tdee >= TDEE_RANGE[1]) return null

    const trendSettled = diffDays(firstPoint.date, from) >= TREND_WARM_UP_DAYS
    return {
      tdee: Math.round(tdee),
      confidence: tdeeConfidence(windowDays, completeDays, weighInDays.length, trendSettled),
      windowDays,
      completeDays,
      weighIns: weighInDays.length,
      meanIntakeKcal: Math.round(meanIntake),
      trendChangeKg: Math.round(trendChangeKg * 1000) / 1000,
      from,
      to,
    }
  }
  return null
}

/**
 * The expenditure to plan with: a mix of the formula value and the measured
 * one that leans on the formula while confidence is low (35% / 60% / 85%
 * measured for low / medium / high), and never ends up more than 25% away from
 * the formula value, so that careless logging cannot wreck the plan. Without
 * an estimate it is the formula value; 0 when neither number is usable.
 */
export function blendTdee(formulaTdeeKcal: number, estimate: TdeeEstimate | null | undefined): number {
  const formulaOk = Number.isFinite(formulaTdeeKcal) && formulaTdeeKcal > 0
  const measured = estimate && Number.isFinite(estimate.tdee) && estimate.tdee > 0 ? estimate.tdee : null
  if (!formulaOk) return measured ?? 0
  if (measured === null || !estimate) return formulaTdeeKcal
  const w = BLEND_WEIGHT[estimate.confidence] ?? BLEND_WEIGHT.low
  const mixed = w * measured + (1 - w) * formulaTdeeKcal
  const low = formulaTdeeKcal * (1 - MAX_BLEND_SHIFT)
  const high = formulaTdeeKcal * (1 + MAX_BLEND_SHIFT)
  return Math.min(high, Math.max(low, mixed))
}

/** How many days of weigh-ins before the window are read so the trend has settled. */
const TREND_HISTORY_DAYS = 90

async function loadAdaptive(now: number): Promise<{ estimate: TdeeEstimate | null; formula: number } | null> {
  const profile = await db.profile.get('me')
  if (!profile) return null
  const today = todayISO(now)
  const windowStart = addDays(today, -MAX_TDEE_WINDOW_DAYS)
  const latest = await db.weights.orderBy('time').last()
  const weights = await db.weights.where('date').between(addDays(windowStart, -TREND_HISTORY_DAYS), today, true, true).toArray()
  const meals = await db.meals.where('date').between(windowStart, addDays(today, -1), true, true).toArray()
  // Same weight as loadTargets sizes the plan for, so both use the same formula value.
  const weightKg = latest?.kg ?? profile.startWeightKg
  const intake = meals.map((m) => ({ date: m.date, kcal: m.totals.kcal }))
  const estimate = estimateTdee({ today, intake, weights, bmr: formulaBmr(profile, weightKg, now) })
  return { estimate, formula: formulaTdee(profile, weightKg, now) }
}

/**
 * The raw measured expenditure from the stored meals and weigh-ins, for screens
 * that want to show it and how sure it is. Null without a profile or enough data.
 */
export async function loadTdeeEstimate(now: number = Date.now()): Promise<TdeeEstimate | null> {
  return (await loadAdaptive(now))?.estimate ?? null
}

/**
 * The expenditure to plan with when adaptive targets are on: the measured
 * value blended with the formula (see blendTdee), in whole kcal. Null when
 * there is no profile or not enough data to measure anything yet.
 */
export async function loadMeasuredTdee(now: number = Date.now()): Promise<number | null> {
  const state = await loadAdaptive(now)
  if (!state?.estimate) return null
  const blended = Math.round(blendTdee(state.formula, state.estimate))
  return Number.isFinite(blended) && blended > 0 ? blended : null
}
