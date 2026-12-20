import type { SleepSession } from '../types'
import type { BaselineStage, TypicalRange } from './baselines'
import { isNum } from './stats'
import { strainBand, type StrainBand } from './strain'

/**
 * Words the screens share: what each number is, how far to trust it, and the
 * status labels. The caveats are the "caveat line for the UI" passages of the
 * research notes (3.6, 4.6, 5, 6, 7, 8); `evidence` says plainly what was and
 * was not checked, including everything the notes mark as weak.
 */

export type HealthMetric = 'sleep' | 'restingHr' | 'hrv' | 'respRate' | 'strain' | 'recovery' | 'activeKcal'

export interface MetricExplanation {
  title: string
  /** Unit to print after the number; empty for scores. */
  unit: string
  /** Two plain sentences: what it is and how to read it. */
  what: string
  /** One sentence to show next to the number. */
  caveat: string
  /** How well the method is supported, for a "how we know" page. */
  evidence: string
}

export const EXPLANATIONS: Record<HealthMetric, MetricExplanation> = {
  sleep: {
    title: 'Sleep',
    unit: '',
    what: 'When you fell asleep, when you woke and how long you slept in between, worked out from how still your wrist was and how low your heart rate ran. The sleep score compares the time asleep with what you needed.',
    caveat:
      'Sleep times are estimated from wrist movement and heart rate: in a sleep-lab comparison of this method the typical error was about 7 minutes for falling asleep, half an hour for waking and 45 minutes for total sleep, and lying still awake counts as sleep.',
    evidence:
      'The method was checked against one sleep-lab night each of 31 adults wearing an Apple Watch, not against this band, and its stillness threshold has not been tuned for it. Naps and sleep found from heart rate alone are unvalidated guesses to confirm. Sleep stages (deep, REM, light) are an experimental estimate from heart rate, its beat-to-beat variability and movement, checked only on made-up nights: no wrist band reads stages the way a sleep lab does, so they are not used in any score. The sleep need starts from a default of 7 h 51 min, not from you.',
  },
  restingHr: {
    title: 'Resting heart rate',
    unit: 'bpm',
    what: 'The middle value of your heart rate while you slept. A rise of several beats over your usual range often comes with illness, alcohol, heat or hard training.',
    caveat: 'Median heart rate while you slept; your lowest 5-minute stretch is usually several beats lower.',
    evidence:
      'This definition was within about 1 bpm of the WHOOP app on 16 nights of one person; it is not checked against an ECG. A wrongly detected sleep window, such as an evening on the sofa counted as sleep, raises it.',
  },
  hrv: {
    title: 'Heart-rate variability',
    unit: 'ms',
    what: 'How much the time between heartbeats varied while you slept, as RMSSD. Higher than your own usual tends to mean you are rested, lower that your body is under load.',
    caveat: 'HRV here is pulse-rate variability from the wrist sensor, averaged over 5-minute windows of your sleep: compare it with your own baseline, not with other devices.',
    evidence:
      'Weak. It is measured from an optical wrist sensor, not an ECG, and has not been validated against one. One careful source found the beat timing of WHOOP 5.0 and MG bands too noisy for RMSSD on every night it examined, while another shipped it and matched the WHOOP app within about 2 ms on 15 nights of one person; the noise check itself cannot be run on stored minute data. Treat single nights with caution and watch the trend.',
  },
  respRate: {
    title: 'Breathing rate',
    unit: 'breaths/min',
    what: 'How many breaths you took per minute while asleep, read from the breathing rhythm in your heartbeat. It is normally very stable, so a rise of one breath or more for a few nights is worth noticing.',
    caveat:
      'Breathing rate is read from the breathing rhythm in your heartbeat while asleep; on reference recordings the nightly value was within 1 breath/min about two times in three, so watch the trend.',
    evidence:
      'Checked on ECG recordings made to resemble a strap, not on this band, and it fails for breathing slower than about 8 or faster than 24 per minute. This app does not compute it yet: the method needs the time of every heartbeat, which is not kept once data is stored per minute, so recovery is scored without it.',
  },
  strain: {
    title: 'Strain',
    unit: '',
    what: 'How long and how hard your heart worked today, on a scale from 0 to 21 that gets harder to climb the higher you are. It adds up time in your heart-rate zones, with the upper zones counting many times more.',
    caveat: "Strain is a 0-21 score of how long and how hard your heart worked today, tuned to land close to WHOOP's (typically within 1-2 points), and it under-counts strength training.",
    evidence:
      "The weights were fitted to WHOOP's own strain from 7 people, which is agreement with WHOOP, not with a physiological measurement. Here it is computed from one-minute averages, so short bursts count for less; it depends on your maximum heart rate (estimated from age unless you set it) and reads low on days the band was off for long. Before your first measured night a resting heart rate of 60 is assumed.",
  },
  recovery: {
    title: 'Recovery',
    unit: '%',
    what: "How ready your body looks this morning, from 0 to 100, based on last night's heart-rate variability, resting heart rate and sleep compared with your own recent nights. Green suggests you can push, red that an easier day would serve you better.",
    caveat:
      "Recovery compares last night's HRV, resting heart rate, breathing and sleep with your own recent baseline; the formula is tuned to WHOOP's score, typically lands within about 8 points of it, and needs 3 nights before the first score.",
    evidence:
      "Fitted to WHOOP's recovery from 7 people, so it imitates that score rather than measuring recovery itself. It leans heavily on the sleep score and on HRV, whose reliability from this band is uncertain: a noisy HRV night can move it by tens of points, and it is less stable until 14 nights are in your baseline. Breathing rate is not included yet. It is not medical advice.",
  },
  activeKcal: {
    title: 'Active energy',
    unit: 'kcal',
    what: 'Energy you burned above your resting rate, estimated from your heart rate while it was clearly raised. It leaves out what your body burns at rest.',
    caveat: 'Estimated from heart rate with a published equation; individual error can be large, so treat it as a rough guide rather than something to eat back exactly.',
    evidence:
      "Uses the Keytel 2005 heart-rate equation above 35 % of heart-rate reserve, scaled by 0.612; that scale was fitted to a single person's WHOOP calories. Heart rate also rises with heat, stress and caffeine, which this counts as energy.",
  },
}

/** The explanation of a metric. */
export function explain(metric: HealthMetric): MetricExplanation {
  return EXPLANATIONS[metric]
}

/** The caveat to show under a sleep, depending on how it was found. */
export function sleepCaveat(session: Pick<SleepSession, 'method' | 'isNap'>): string {
  if (session.method === 'hr-only') return 'Rough estimate from heart rate alone. Please confirm or correct the times.'
  if (session.method === 'manual') return 'Times set by you; the numbers are measured over them.'
  if (session.isNap) return 'Possible nap, found from stillness and a lower heart rate. Keep it only if you did sleep.'
  return EXPLANATIONS.sleep.caveat
}

export type RecoveryStatus = 'ready' | 'moderate' | 'run-down'

export interface StatusLabel<T extends string> {
  status: T
  /** Short label for a badge. */
  label: string
  /** One short sentence of advice or meaning. */
  hint: string
}

/**
 * Band of a recovery score: 'ready' from 67, 'moderate' from 34 to 66,
 * 'run-down' below 34 (the green/yellow/red boundaries of scandolo, openvitals
 * and tanarchytan). Undefined when there is no score.
 */
export function recoveryStatus(score: number | undefined): StatusLabel<RecoveryStatus> | undefined {
  if (!isNum(score)) return undefined
  if (score >= 67) return { status: 'ready', label: 'Ready', hint: 'Your body looks well recovered.' }
  if (score >= 34) return { status: 'moderate', label: 'Moderate', hint: 'Partly recovered: a normal day is fine.' }
  return { status: 'run-down', label: 'Run-down', hint: 'Your body is under load: go easier if you can.' }
}

/** Band of a strain score with a label: light below 10, moderate 10-14, high 14-18, all-out above. */
export function strainStatus(strain: number | undefined): StatusLabel<StrainBand> | undefined {
  if (!isNum(strain)) return undefined
  const band = strainBand(strain)
  const text: Record<StrainBand, { label: string; hint: string }> = {
    light: { label: 'Light', hint: 'Little load on your heart so far.' },
    moderate: { label: 'Moderate', hint: 'A solid amount of activity.' },
    high: { label: 'High', hint: 'A demanding day.' },
    'all-out': { label: 'All-out', hint: 'Close to the most a day can hold.' },
  }
  return { status: band, ...text[band] }
}

export type SleepStatus = 'optimal' | 'sufficient' | 'poor'

/** Band of a sleep score: optimal from 85, sufficient from 70, poor below (scandolo sleep-score.ts). */
export function sleepStatus(score: number | undefined): StatusLabel<SleepStatus> | undefined {
  if (!isNum(score)) return undefined
  if (score >= 85) return { status: 'optimal', label: 'Optimal', hint: 'You got what you needed.' }
  if (score >= 70) return { status: 'sufficient', label: 'Sufficient', hint: 'A little short of what you needed.' }
  return { status: 'poor', label: 'Poor', hint: 'Well short of what you needed.' }
}

export type RangeStatus = 'below' | 'usual' | 'above'

/** Where a value sits against the person's usual range; undefined without a value or a range. */
export function rangeStatus(value: number | undefined, range: TypicalRange | undefined): StatusLabel<RangeStatus> | undefined {
  if (!isNum(value) || !range) return undefined
  if (value < range.low) return { status: 'below', label: 'Below usual', hint: `Your usual range is ${range.low} to ${range.high}.` }
  if (value > range.high) return { status: 'above', label: 'Above usual', hint: `Your usual range is ${range.low} to ${range.high}.` }
  return { status: 'usual', label: 'Usual', hint: `Your usual range is ${range.low} to ${range.high}.` }
}

/** What to say about how settled the baseline is. */
export function baselineLabel(stage: BaselineStage, nights: number): string {
  if (stage === 'calibrating') return `Calibrating (${Math.max(0, Math.min(3, Math.round(isNum(nights) ? nights : 0)))} of 3 nights)`
  if (stage === 'provisional') return 'Provisional baseline (under 14 nights)'
  if (stage === 'stale') return 'Baseline out of date (no full night for two weeks)'
  return 'Personal baseline'
}
