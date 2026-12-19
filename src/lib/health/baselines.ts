import { diffDays } from '../dates'
import { clamp } from '../units'
import type { ISODate } from '../types'
import { isNum, median } from './stats'
import { DEFAULT_RESTING_HR } from './zones'

/**
 * The person's own baselines (research notes 2.6). Two kinds with different
 * jobs: a tracking baseline that the recovery score is measured against, and a
 * typical range for display.
 */

/** One night's vitals as the baselines see them. */
export interface NightVitals {
  date: ISODate
  /** Nightly RMSSD, ms. */
  hrvMs?: number
  /** Median sleeping heart rate, bpm. */
  restingHr?: number
  /** Breaths per minute. */
  respRate?: number
  /** Minutes asleep in the main sleep. */
  asleepMin?: number
}

/** Plausibility ranges for a night to count (tanarchytan baselines.rs). */
export const HRV_PLAUSIBLE_MS = [5, 250] as const
export const RHR_PLAUSIBLE = [30, 120] as const
export const RESP_PLAUSIBLE = [4, 40] as const
/** A night feeds recovery and baselines only with at least 2 h asleep (scandolo pipeline.ts). */
export const MIN_ASLEEP_FOR_BASELINE_MIN = 120
/** Half-life of the tracking baseline, in valid nights, and the weight of a new night: 1 - 0.5^(1/7) = 0.0943 (scandolo recovery.ts). */
export const BASELINE_HALF_LIFE_NIGHTS = 7
export const BASELINE_ALPHA = 1 - 0.5 ** (1 / BASELINE_HALF_LIFE_NIGHTS)
/** Breathing rate the baseline starts from when the first night has none (scandolo recovery.ts). */
export const RESP_SEED = 15
/** Nights before the first recovery score, before a baseline is trusted, and days without a valid night until it is stale. */
export const NIGHTS_FOR_FIRST_SCORE = 3
export const NIGHTS_FOR_TRUSTED = 14
export const STALE_AFTER_DAYS = 14

const within = (v: number | undefined, range: readonly [number, number]): v is number => isNum(v) && v >= range[0] && v <= range[1]

/** True when the night may feed the baseline and be scored: plausible HRV and resting heart rate, and at least 2 h asleep. */
export function isValidNight(night: NightVitals): boolean {
  return within(night.hrvMs, HRV_PLAUSIBLE_MS) && within(night.restingHr, RHR_PLAUSIBLE) && isNum(night.asleepMin) && night.asleepMin >= MIN_ASLEEP_FOR_BASELINE_MIN
}

export interface Baseline {
  /** Valid nights folded in so far. */
  nights: number
  /** Baseline of ln(RMSSD in ms). */
  lnHrv: number
  /** Baseline resting heart rate, bpm. */
  restingHr: number
  /** Baseline breathing rate; 15 until a night with a measured rate has been seen (see respNights). */
  respRate: number
  /** Nights with a measured breathing rate folded in. */
  respNights: number
  /** Day of the newest valid night. */
  lastDate: ISODate
}

/**
 * Fold one valid night into the tracking baseline: an exponentially weighted
 * mean with a half-life of 7 nights on ln(HRV), resting heart rate and
 * breathing rate; the first valid night seeds it. Nights that are not valid
 * leave it unchanged. One departure from the source: the 15 breaths/min seed is
 * replaced outright by the first measured breathing rate instead of being
 * averaged with it, so a made-up starting point never lingers.
 */
export function foldNight(baseline: Baseline | undefined, night: NightVitals): Baseline | undefined {
  if (!isValidNight(night) || !isNum(night.hrvMs) || !isNum(night.restingHr)) return baseline
  const lnHrv = Math.log(night.hrvMs)
  const resp = within(night.respRate, RESP_PLAUSIBLE) ? night.respRate : undefined
  if (!baseline) {
    return { nights: 1, lnHrv, restingHr: night.restingHr, respRate: resp ?? RESP_SEED, respNights: resp === undefined ? 0 : 1, lastDate: night.date }
  }
  const a = BASELINE_ALPHA
  let respRate = baseline.respRate
  let respNights = baseline.respNights
  if (resp !== undefined) {
    respRate = respNights === 0 ? resp : respRate + a * (resp - respRate)
    respNights += 1
  }
  return {
    nights: baseline.nights + 1,
    lnHrv: baseline.lnHrv + a * (lnHrv - baseline.lnHrv),
    restingHr: baseline.restingHr + a * (night.restingHr - baseline.restingHr),
    respRate,
    respNights,
    lastDate: night.date,
  }
}

/**
 * The tracking baseline as it stood before the night of `date`: every valid
 * night on earlier days folded in, oldest first. Tonight is scored against this
 * and only then folded in. Undefined before the first valid night.
 */
export function baselineBefore(history: readonly NightVitals[], date: ISODate): Baseline | undefined {
  const earlier = history.filter((n) => n.date < date).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  let baseline: Baseline | undefined
  for (const night of earlier) baseline = foldNight(baseline, night)
  return baseline
}

export type BaselineStage = 'calibrating' | 'provisional' | 'trusted' | 'stale'

/**
 * How far a baseline can be trusted on `date`: calibrating below 3 valid
 * nights, provisional up to 13, trusted from 14, stale when the newest valid
 * night is more than 14 days old (tanarchytan baselines.rs, OpenStrap, scandolo).
 */
export function baselineStage(baseline: Baseline | undefined, date: ISODate): BaselineStage {
  if (!baseline || baseline.nights < NIGHTS_FOR_FIRST_SCORE) return 'calibrating'
  if (diffDays(baseline.lastDate, date) > STALE_AFTER_DAYS) return 'stale'
  return baseline.nights < NIGHTS_FOR_TRUSTED ? 'provisional' : 'trusted'
}

/**
 * Resting heart rate to use for zones, strain and calories on `date`: the
 * median of the last 14 nights' resting heart rate up to that day, and 60 bpm
 * before the first night (scandolo pipeline.ts). The strain constants were
 * fitted with this sleeping median, not with the lowest heart rate.
 */
export function restingHrForLoad(history: readonly NightVitals[], date: ISODate): number {
  const recent = history
    .filter((n) => n.date <= date && within(n.restingHr, RHR_PLAUSIBLE))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, 14)
    .map((n) => n.restingHr ?? DEFAULT_RESTING_HR)
  return Math.round(median(recent) ?? DEFAULT_RESTING_HR)
}

export interface TypicalRange {
  /** The usual value: median of the last 30 valid nights. */
  usual: number
  low: number
  high: number
  /** Nights behind it. */
  nights: number
}

/**
 * The person's usual range for display: median and 1.4826 x MAD of the last 30
 * values, from 3 nights on (openvitals learn.py). The spread is bounded so a
 * quiet week cannot make the band absurdly tight: resting heart rate 2-6 bpm
 * (3 below five values); HRV as a log ratio 0.10-0.35 (0.15 below five values).
 * `values` are oldest first. Undefined below 3 usable values.
 */
export function typicalRange(values: readonly number[], kind: 'restingHr' | 'hrv'): TypicalRange | undefined {
  const plausible = kind === 'hrv' ? HRV_PLAUSIBLE_MS : RHR_PLAUSIBLE
  const recent = values.filter((v) => within(v, plausible)).slice(-30)
  if (recent.length < 3) return undefined
  const scale = kind === 'hrv' ? recent.map((v) => Math.log(v)) : recent
  const mid = median(scale)
  if (mid === undefined) return undefined
  const mad = median(scale.map((v) => Math.abs(v - mid))) ?? 0
  const [floor, fallback, ceiling] = kind === 'hrv' ? [0.1, 0.15, 0.35] : [2, 3, 6]
  const spread = recent.length < 5 ? fallback : clamp(1.4826 * mad, floor, ceiling)
  if (kind === 'hrv') return { usual: round1(Math.exp(mid)), low: round1(Math.exp(mid - spread)), high: round1(Math.exp(mid + spread)), nights: recent.length }
  return { usual: round1(mid), low: round1(mid - spread), high: round1(mid + spread), nights: recent.length }
}

const round1 = (v: number) => Math.round(v * 10) / 10
