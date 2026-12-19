import { clamp } from '../units'
import type { ISODate } from '../types'
import { baselineStage, HRV_PLAUSIBLE_MS, MIN_ASLEEP_FOR_BASELINE_MIN, NIGHTS_FOR_FIRST_SCORE, RESP_PLAUSIBLE, RHR_PLAUSIBLE, type Baseline } from './baselines'
import { isNum } from './stats'

/**
 * Morning recovery ("readiness"), 0-100. Research notes section 8.
 *
 *   z        = -1.5 + 3.188 x (ln HRV - baseline ln HRV) - 0.031 x (RHR - baseline RHR)
 *              - 0.077 x (resp - baseline resp) + 2.494 x min(1, sleep performance / 100)
 *   recovery = round(clamp(100 / (1 + e^-z), 1, 99))
 *
 * Source: scandolo openwhoop recovery.ts, a logistic fitted to 4,259 WHOOP
 * recoveries of 7 people; on people left out it was off by 8 points on average.
 * It is agreement with WHOOP's score, not with a physiological measurement.
 */
export const RECOVERY_INTERCEPT = -1.5
export const RECOVERY_LN_HRV = 3.188
export const RECOVERY_RHR = -0.031
export const RECOVERY_RESP = -0.077
export const RECOVERY_SLEEP = 2.494
/** Sleep performance assumed when a night has none (the notes' own suggestion, untested). */
export const SLEEP_PERFORMANCE_FALLBACK = 85

export interface RecoveryInput {
  /** Last night's RMSSD, ms. */
  hrvMs?: number
  /** Last night's resting heart rate, bpm. */
  restingHr?: number
  /** Last night's breathing rate, breaths/min. */
  respRate?: number
  /** Sleep performance, 0-100. */
  sleepPerformance?: number
  /** Minutes asleep. */
  asleepMin?: number
}

export type RecoveryState =
  /** A score on a baseline of 14 nights or more. */
  | 'ok'
  /** A score on a baseline of 3 to 13 nights: less stable. */
  | 'provisional'
  /** A score, but the baseline has had no valid night for more than 14 days. */
  | 'stale'
  /** No score yet: fewer than 3 earlier valid nights. */
  | 'calibrating'
  /** No score: last night's HRV or resting heart rate is missing, or less than 2 h were slept. */
  | 'insufficient_data'

export interface RecoveryResult {
  /** 1 to 99; undefined when there is no score. */
  score?: number
  state: RecoveryState
  /** Valid nights in the baseline, and how many the first score needs. */
  nights: number
  nightsNeeded: number
  /** One line for the screen when the state is not 'ok'; empty otherwise. */
  note: string
  /** What each input added to z (positive helps), for "why is my score low". */
  parts?: { hrv: number; restingHr: number; resp: number; sleep: number }
  /** False when the sleep term used the fallback because no sleep performance was given. */
  sleepIncluded: boolean
}

/**
 * Recovery for the night of `date`, against the baseline as it stood before
 * that night (see baselineBefore).
 *
 * - Fewer than 3 valid nights in the baseline: no score, "calibrating n of 3";
 *   the first score comes on the fourth valid night.
 * - HRV or resting heart rate missing or implausible, or less than 2 h asleep:
 *   no score (and such a night does not update the baseline either).
 * - Breathing rate missing, or no measured breathing baseline yet: its term is 0.
 * - Sleep performance missing: 85 is used and the result says sleep was not included.
 */
export function recoveryScore(input: RecoveryInput, baseline: Baseline | undefined, date: ISODate): RecoveryResult {
  const nights = baseline?.nights ?? 0
  const base = { nights, nightsNeeded: NIGHTS_FOR_FIRST_SCORE, sleepIncluded: isNum(input.sleepPerformance) }
  const inRange = (v: number | undefined, range: readonly [number, number]): v is number => isNum(v) && v >= range[0] && v <= range[1]

  if (!inRange(input.hrvMs, HRV_PLAUSIBLE_MS) || !inRange(input.restingHr, RHR_PLAUSIBLE)) {
    return { ...base, state: 'insufficient_data', note: 'No recovery for this night: heart-rate variability or resting heart rate could not be measured.' }
  }
  if (!isNum(input.asleepMin) || input.asleepMin < MIN_ASLEEP_FOR_BASELINE_MIN) {
    return { ...base, state: 'insufficient_data', note: 'No recovery for this night: less than 2 hours of sleep were recorded.' }
  }
  if (!baseline || nights < NIGHTS_FOR_FIRST_SCORE) {
    return { ...base, state: 'calibrating', note: `Recovery calibrating (${nights} of ${NIGHTS_FOR_FIRST_SCORE} nights).` }
  }

  const sleepPct = isNum(input.sleepPerformance) ? clamp(input.sleepPerformance, 0, 100) : SLEEP_PERFORMANCE_FALLBACK
  const respKnown = inRange(input.respRate, RESP_PLAUSIBLE) && baseline.respNights > 0
  const parts = {
    hrv: RECOVERY_LN_HRV * (Math.log(input.hrvMs) - baseline.lnHrv),
    restingHr: RECOVERY_RHR * (input.restingHr - baseline.restingHr),
    resp: respKnown && isNum(input.respRate) ? RECOVERY_RESP * (input.respRate - baseline.respRate) : 0,
    sleep: RECOVERY_SLEEP * Math.min(1, sleepPct / 100),
  }
  const z = RECOVERY_INTERCEPT + parts.hrv + parts.restingHr + parts.resp + parts.sleep
  const raw = 100 / (1 + Math.exp(-z))
  if (!Number.isFinite(raw)) return { ...base, state: 'insufficient_data', note: 'No recovery for this night: the inputs were not usable.' }
  const score = Math.round(clamp(raw, 1, 99))

  const stage = baselineStage(baseline, date)
  const state: RecoveryState = stage === 'stale' ? 'stale' : stage === 'trusted' ? 'ok' : 'provisional'
  const notes: string[] = []
  if (state === 'provisional') notes.push(`Provisional: your baseline has ${nights} of 14 nights.`)
  if (state === 'stale') notes.push('Your baseline is more than two weeks old, so this score is rough.')
  if (!base.sleepIncluded) notes.push('Sleep not included.')
  return { ...base, score, state, note: notes.join(' '), parts }
}
