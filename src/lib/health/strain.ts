import { ageFromBirthYear, MINUTE_MS } from '../dates'
import { bmrMifflin } from '../nutrition/targets'
import { clamp, round } from '../units'
import type { HrMinute, Profile, Sex } from '../types'
import { isNum } from './stats'
import { DEFAULT_RESTING_HR, reserveFraction } from './zones'

/**
 * Cardiovascular load ("strain", 0-21) and active energy from heart rate.
 * Research notes section 7 (strain) and decision table row 7 (energy).
 */

/**
 * Load per minute at a share x of heart-rate reserve: weights fitted to WHOOP
 * activity strain from 7 people, 3,590 workouts (scandolo openwhoop strain.ts,
 * calibration.ts). Below 50 % a ramp from 0 at 20 % to the full 0.315 at 40 %.
 */
export function loadWeight(x: number): number {
  if (!isNum(x)) return 0
  if (x >= 0.9) return 10.827
  if (x >= 0.8) return 4.92
  if (x >= 0.7) return 1.693
  if (x >= 0.5) return 1.0
  return 0.315 * clamp((x - 0.2) / 0.2, 0, 1)
}

/** Constants of the log curve that maps load to the 0-21 scale (scandolo calibration.ts). */
export const STRAIN_A = 4.279
export const STRAIN_B = 6.959
/** Above this the curve bends into a soft cap. */
export const STRAIN_SOFT_CAP = 17
export const STRAIN_MAX = 21

/**
 * Strain from accumulated load: 4.279 x ln(1 + load / 6.959), bent above 17 by
 * 17 + 4 x tanh((s - 17) / 4), clamped to 0-21, one decimal (scandolo
 * strain.ts). Loads add up; strain numbers do not.
 */
export function strainFromLoad(load: number): number {
  if (!isNum(load) || load <= 0) return 0
  let s = STRAIN_A * Math.log(1 + load / STRAIN_B)
  if (s > STRAIN_SOFT_CAP) s = STRAIN_SOFT_CAP + 4 * Math.tanh((s - STRAIN_SOFT_CAP) / 4)
  return round(clamp(s, 0, STRAIN_MAX), 1)
}

/** Rows whose minute starts inside [from, to). */
export function minutesBetween(minutes: readonly HrMinute[], from: number, to: number): HrMinute[] {
  return minutes.filter((m) => m.t >= from && m.t < to)
}

export interface StrainResult {
  /** 0 to 21, one decimal. */
  strain: number
  /** Zone-weighted minutes behind the score; add loads to combine spans. */
  load: number
  /** Minutes with heart-rate data. */
  wornMin: number
  /** On-wrist seconds that contributed. */
  readings: number
}

/**
 * Strain for any set of minute rows (a day's cycle, a workout). Each minute
 * contributes its on-wrist seconds at its mean heart rate; seconds without a
 * heart rate add nothing, so missing time can only lower the result.
 * Adapted to minute rows: the weight is looked up for the minute's mean
 * instead of for each second, so efforts shorter than a minute are averaged
 * down and a minute straddling a zone edge lands wholly on one side.
 */
export function strainFor(minutes: readonly HrMinute[], maxHr: number, restingHr: number = DEFAULT_RESTING_HR): StrainResult {
  let load = 0
  let readings = 0
  let worn = 0
  for (const m of minutes) {
    if (!isNum(m.hr) || !isNum(m.n) || m.n <= 0 || m.hr <= 0) continue
    const seconds = Math.min(m.n, 60)
    load += (loadWeight(reserveFraction(m.hr, restingHr, maxHr)) * seconds) / 60
    readings += seconds
    worn += 1
  }
  return { strain: strainFromLoad(load), load: round(load, 3), wornMin: worn, readings }
}

/** A workout needs at least 10 minutes and 600 readings before it gets a strain (tanarchytan strain.rs). */
export const WORKOUT_MIN_MINUTES = 10
export const WORKOUT_MIN_READINGS = 600

/** Strain of a workout between two moments (epoch ms); undefined when there is too little heart-rate data. */
export function workoutStrain(minutes: readonly HrMinute[], from: number, to: number, maxHr: number, restingHr: number = DEFAULT_RESTING_HR): StrainResult | undefined {
  if (!isNum(from) || !isNum(to) || to - from < WORKOUT_MIN_MINUTES * MINUTE_MS) return undefined
  const result = strainFor(minutesBetween(minutes, from, to), maxHr, restingHr)
  if (result.wornMin < WORKOUT_MIN_MINUTES || result.readings < WORKOUT_MIN_READINGS) return undefined
  return result
}

/** Heart rate must cover this share of a day before its strain and energy are complete (openvitals scores.py). */
export const DAY_COVERAGE_GATE = 0.85

/** True when heart rate covers too little of the span for the day's strain to be more than a lower bound. */
export function isPartialDay(wornMin: number, spanMin: number): boolean {
  if (!isNum(wornMin) || !isNum(spanMin) || spanMin <= 0) return true
  return wornMin / spanMin < DAY_COVERAGE_GATE
}

// ---------------------------------------------------------------- energy

export interface EnergyBody {
  sex: Sex
  weightKg: number
  heightCm: number
  ageYears: number
}

/** The body data the energy equations need, or undefined when any of it is missing or not a usable number. */
export function energyBody(profile: Pick<Profile, 'sex' | 'birthYear' | 'heightCm'> | undefined, weightKg: number, now: number): EnergyBody | undefined {
  if (!profile || (profile.sex !== 'male' && profile.sex !== 'female')) return undefined
  const age = ageFromBirthYear(profile.birthYear, now)
  const usable = (v: number) => isNum(v) && v > 0
  if (!usable(weightKg) || !usable(profile.heightCm) || !usable(age)) return undefined
  return { sex: profile.sex, weightKg: clamp(weightKg, 25, 300), heightCm: clamp(profile.heightCm, 100, 250), ageYears: clamp(age, 10, 110) }
}

/**
 * Energy expenditure during exercise from heart rate, kcal per minute:
 * Keytel LR et al. 2005, "Prediction of energy expenditure from heart rate
 * monitoring during submaximal exercise", J Sports Sci 23(3):289-297 (the
 * form without VO2max; the equation gives kJ/min, 4.184 kJ per kcal).
 */
export function keytelKcalPerMin(body: EnergyBody, hr: number): number {
  const kj =
    body.sex === 'male'
      ? -55.0969 + 0.6309 * hr + 0.1988 * body.weightKg + 0.2017 * body.ageYears
      : -20.4022 + 0.4472 * hr - 0.1263 * body.weightKg + 0.074 * body.ageYears
  const kcal = kj / 4.184
  return Number.isFinite(kcal) ? kcal : 0
}

/** Keytel is applied only at or above this share of heart-rate reserve, and the result is scaled (openvitals energy.py, fitted to one person's WHOOP calories). */
export const ACTIVE_RESERVE_THRESHOLD = 0.35
export const ACTIVE_SCALE = 0.612

/**
 * Energy burned above resting, kcal, for a set of minute rows: for time at or
 * above 35 % of heart-rate reserve, the part of the Keytel estimate above the
 * Mifflin-St Jeor basal rate, times 0.612 (research notes, decision table
 * row 7). Undefined without complete body data: no number rather than a guess.
 * Adapted to minute rows: the minute's mean heart rate stands for its seconds;
 * Keytel is linear in heart rate, so only the threshold test loses detail.
 */
export function activeKcalFor(minutes: readonly HrMinute[], body: EnergyBody | undefined, maxHr: number, restingHr: number = DEFAULT_RESTING_HR): number | undefined {
  if (!body) return undefined
  const basalPerMin = bmrMifflin(body.sex, body.weightKg, body.heightCm, body.ageYears) / 1440
  if (!isNum(basalPerMin)) return undefined
  let kcal = 0
  for (const m of minutes) {
    if (!isNum(m.hr) || !isNum(m.n) || m.n <= 0 || m.hr <= 0) continue
    if (reserveFraction(m.hr, restingHr, maxHr) < ACTIVE_RESERVE_THRESHOLD) continue
    const extra = Math.max(0, keytelKcalPerMin(body, m.hr) - basalPerMin)
    kcal += (ACTIVE_SCALE * extra * Math.min(m.n, 60)) / 60
  }
  return Number.isFinite(kcal) ? Math.round(kcal) : undefined
}

export type StrainBand = 'light' | 'moderate' | 'high' | 'all-out'

/** Band of a strain score: light below 10, moderate 10-14, high 14-18, all-out above (scandolo strain.ts). */
export function strainBand(strain: number): StrainBand {
  if (!isNum(strain) || strain < 10) return 'light'
  if (strain < 14) return 'moderate'
  if (strain < 18) return 'high'
  return 'all-out'
}
