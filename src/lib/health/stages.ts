import { MINUTE_MS } from '../dates'
import type { HrMinute } from '../types'
import { isNum, median } from './stats'

/**
 * Estimated sleep stages (deep, REM, light, awake) for one night, from the
 * stored minute rows. Experimental, and labelled so wherever it is shown.
 *
 * Why it is only an estimate: a sleep lab stages sleep from brain waves. A
 * wrist band has heart rate, beat-to-beat intervals and movement, and even the
 * best published wrist stagers agree with a sleep lab only moderately (four-
 * class Cohen's kappa about 0.3 to 0.5; the research notes, section 3.5). The
 * stages here are therefore never fed into recovery, HRV or the sleep score.
 *
 * What it rests on (textbook sleep physiology, not fitted to any data set):
 * - Deep sleep (N3): the heart rate is at its lowest within the cycle and very
 *   steady, beat-to-beat variability (RMSSD) is high, the body is still, and
 *   most of it falls in the first half of the night.
 * - REM: the heart rate rises a little and turns irregular, RMSSD drops, the
 *   body is still (muscle atonia), the first REM comes about an hour or more
 *   after falling asleep, and REM periods lengthen towards the morning.
 * - Light sleep (N1/N2): everything in between, about half of a night.
 * - Awake: taken as it is from the sleep detector's asleep and awake minutes
 *   (movement and heart rate), so the stages always add up to the time asleep
 *   and the awakenings the night already shows.
 *
 * How: each minute asleep gets a score for deep, REM and light from those
 * signs, each measured against the same night (z-scores), so a night is read
 * on its own terms; then a Viterbi pass picks the most likely sequence of
 * stages given how long stages usually last and which follows which. The
 * shape of the method (per-epoch stage scores from heart-rate steadiness,
 * heart rate, movement and position in the night, decoded with transition
 * probabilities) follows the approach described for the whoop-rs project's
 * stager (github.com/tanarchytan/whoop-rs, docs/algorithms.md). Its weights
 * and transition table are not used: they were fitted to 30-second epochs and
 * per-second features this device does not keep.
 */

export type SleepStage = 'deep' | 'rem' | 'light' | 'awake'

export const STAGES: readonly SleepStage[] = ['deep', 'rem', 'light', 'awake']

export interface StagedSpan {
  start: number
  end: number
  stage: SleepStage
}

export interface SleepStages {
  /** Runs of one stage, in time order; minutes without data are left out. */
  spans: StagedSpan[]
  /** Minutes in each stage. */
  minutes: Record<SleepStage, number>
  /** Minutes asleep that were staged: deep + REM + light. */
  asleepMin: number
  /** True when beat-to-beat intervals (RMSSD) were available for most of the night and were used. */
  usedHrv: boolean
}

/** The detector's verdict for a stretch of the night (the night timeline's spans). */
export interface WakeSpan {
  start: number
  end: number
  state: 'asleep' | 'awake'
}

// ---------------------------------------------------------------- constants

/** Stages are only estimated for a sleep of at least 2 hours with at least 90 minutes asleep. */
export const STAGES_MIN_NIGHT_MIN = 120
export const STAGES_MIN_ASLEEP_MIN = 90
/** Heart rate is needed on at least 70 % of the minutes asleep. */
export const STAGES_MIN_HR_COVERAGE = 0.7
/** RMSSD is used when it is known on at least half of the minutes asleep. */
export const STAGES_MIN_HRV_COVERAGE = 0.5
/** A minute's heart rate needs at least 10 readings (the sleep detector's rule). */
const HR_MIN_READINGS = 10
/** A pooled RMSSD needs at least 20 successive differences. */
const RMSSD_MIN_DIFFS = 20
/** The heart rate is compared with its own median over this many minutes either side, so the night's slow drift is not read as a stage. */
const LOCAL_BASELINE_HALF_MIN = 45
/** Windows for heart-rate steadiness: about 5 minutes for the epoch itself, about 12 for the "flat stretch" test. */
const STEADY_SHORT = [-2, 3] as const
const STEADY_LONG = [-5, 6] as const
/** Window for RMSSD, minutes either side. */
const RMSSD_HALF_MIN = 2
/**
 * Within one minute the per-second heart rate spans about four standard
 * deviations (max minus min of roughly 60 readings), so (max - min) / 4 stands
 * in for the per-second spread this device does not keep.
 */
const RANGE_TO_SD = 4

/** Typical shares of a night, as prior log-odds (adults: deep 13-23 %, REM 20-25 %, light about half). */
const PRIOR = { deep: Math.log(0.17), rem: Math.log(0.22), light: Math.log(0.55) } as const
/** Deep sleep needs one of the night's flatter stretches: its 12-minute steadiness rank must be in the steadiest 40 %. */
const FLAT_RANK_LIMIT = 0.4
const FLAT_PENALTY = 5
/** Deep is favoured early: a bonus falling from 1.2 at sleep onset to 0 at 55 % of the night. */
const DEEP_EARLY_BONUS = 1.2
const DEEP_EARLY_UNTIL = 0.55
/** REM is favoured late: a bonus rising from 0 at onset to 0.8 at the end of the night. */
const REM_LATE_BONUS = 0.8
/** No REM straight after falling asleep: a penalty of 4 at onset, falling to 0 over 60 minutes. */
const REM_ONSET_GUARD = 4
const REM_ONSET_GUARD_MIN = 60

/**
 * Minute-to-minute stage changes. Rows are the stage now, columns the stage a
 * minute later, in the order deep, REM, light, awake. The diagonal comes from
 * typical bout lengths (deep and REM about 15 minutes, light about 8); deep
 * and REM are entered and left through light sleep; brief awakenings end in
 * light sleep, sometimes in REM. Each row adds up to 1.
 */
export const STAGE_TRANSITIONS: readonly (readonly number[])[] = [
  [0.933, 0.002, 0.06, 0.005],
  [0.0005, 0.933, 0.052, 0.0145],
  [0.055, 0.045, 0.875, 0.025],
  [0.005, 0.015, 0.08, 0.9],
]

const NEVER = -1e9

// ---------------------------------------------------------------- helpers

function zScores(values: readonly (number | undefined)[]): number[] {
  const known = values.filter(isNum)
  const mid = median(known)
  if (mid === undefined || known.length < 10) return values.map(() => 0)
  // Median and median absolute deviation: one restless minute must not squash the whole night.
  const mad = median(known.map((v) => Math.abs(v - mid))) ?? 0
  const scale = mad > 1e-9 ? mad * 1.4826 : Math.sqrt(known.reduce((sum, v) => sum + (v - mid) ** 2, 0) / known.length)
  if (!(scale > 1e-9)) return values.map(() => 0)
  // Limited to plus or minus 3, so one extreme minute cannot decide a stage by itself.
  return values.map((v) => (isNum(v) ? Math.max(-3, Math.min(3, (v - mid) / scale)) : 0))
}

/** Rank of each known value among the known ones, 0 (smallest) to 1 (largest); unknown is 0.5. */
function ranks(values: readonly (number | undefined)[]): number[] {
  const order = values
    .map((v, i) => ({ v, i }))
    .filter((e): e is { v: number; i: number } => isNum(e.v))
    .sort((a, b) => a.v - b.v)
  const out = values.map(() => 0.5)
  const last = Math.max(1, order.length - 1)
  order.forEach((e, k) => {
    out[e.i] = k / last
  })
  return out
}

/** Per-second spread of the heart rate over minutes i+from .. i+to (inclusive), from the minutes' means and ranges. */
function spread(hr: readonly (number | undefined)[], range: readonly (number | undefined)[], i: number, from: number, to: number): number | undefined {
  const means: number[] = []
  let within = 0
  for (let j = i + from; j <= i + to; j++) {
    const h = hr[j]
    if (!isNum(h)) continue
    means.push(h)
    const r = range[j]
    within += isNum(r) ? (r / RANGE_TO_SD) ** 2 : 0
  }
  if (means.length < 3) return undefined
  const avg = means.reduce((a, b) => a + b, 0) / means.length
  const between = means.reduce((sum, h) => sum + (h - avg) ** 2, 0) / means.length
  return Math.sqrt(within / means.length + between)
}

// ---------------------------------------------------------------- the estimate

/**
 * Stages for the sleep between `session.start` and `session.end`, given the
 * detector's asleep and awake spans for it (the night timeline). Null when the
 * night is too short, too little of it was asleep, or the heart rate is
 * missing on too much of it.
 */
export function estimateStages(minutes: readonly HrMinute[], session: { start: number; end: number }, wake: readonly WakeSpan[]): SleepStages | null {
  if (!isNum(session.start) || !isNum(session.end) || session.end <= session.start) return null
  const size = Math.min(24 * 60, Math.round((session.end - session.start) / MINUTE_MS))
  if (size < STAGES_MIN_NIGHT_MIN) return null

  // The detector's state for each minute; anything it did not decide stays unknown.
  const state: ('asleep' | 'awake' | undefined)[] = new Array<'asleep' | 'awake' | undefined>(size).fill(undefined)
  for (const span of wake) {
    if (!isNum(span.start) || !isNum(span.end)) continue
    const from = Math.max(0, Math.floor((span.start - session.start) / MINUTE_MS))
    const to = Math.min(size, Math.ceil((span.end - session.start) / MINUTE_MS))
    for (let i = from; i < to; i++) state[i] = span.state
  }

  const hr: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const range: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const ssd: number[] = new Array<number>(size).fill(0)
  const ssdN: number[] = new Array<number>(size).fill(0)
  const move: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  for (const row of minutes) {
    if (!row || !isNum(row.t)) continue
    const i = Math.floor((row.t - session.start) / MINUTE_MS)
    if (i < 0 || i >= size) continue
    const worn = isNum(row.n) && row.n > 0
    if (!worn) continue
    if (row.n >= HR_MIN_READINGS && isNum(row.hr) && row.hr > 0) {
      hr[i] = row.hr
      if (isNum(row.hrMax) && isNum(row.hrMin) && row.hrMax >= row.hrMin && row.hrMin > 0) range[i] = row.hrMax - row.hrMin
    }
    if (isNum(row.rrSsd) && isNum(row.rrSsdN) && row.rrSsd >= 0 && row.rrSsdN > 0) {
      ssd[i] = row.rrSsd
      ssdN[i] = row.rrSsdN
    }
    if (isNum(row.motion) && row.motion >= 0) move[i] = row.motion
  }

  const asleep: number[] = []
  for (let i = 0; i < size; i++) if (state[i] === 'asleep') asleep.push(i)
  if (asleep.length < STAGES_MIN_ASLEEP_MIN) return null
  const withHr = asleep.filter((i) => isNum(hr[i])).length
  if (withHr / asleep.length < STAGES_MIN_HR_COVERAGE) return null
  const onset = asleep[0] ?? 0
  const lastAsleep = asleep[asleep.length - 1] ?? size - 1
  const nightLength = Math.max(1, lastAsleep - onset)

  // Features, for the minutes asleep only (the rest are not staged from them).
  const sleepHr = hr.map((h, i) => (state[i] === 'asleep' ? h : undefined))
  const hrRel: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const steadyShort: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const steadyLong: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const rmssd: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const moveLog: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  let withHrv = 0
  for (const i of asleep) {
    const h = hr[i]
    if (isNum(h)) {
      const near: number[] = []
      for (let j = Math.max(0, i - LOCAL_BASELINE_HALF_MIN); j <= Math.min(size - 1, i + LOCAL_BASELINE_HALF_MIN); j++) {
        const v = sleepHr[j]
        if (isNum(v)) near.push(v)
      }
      const base = near.length >= 15 ? median(near) : undefined
      if (base !== undefined) hrRel[i] = h - base
    }
    steadyShort[i] = spread(sleepHr, range, i, STEADY_SHORT[0], STEADY_SHORT[1])
    steadyLong[i] = spread(sleepHr, range, i, STEADY_LONG[0], STEADY_LONG[1])
    let sum = 0
    let count = 0
    for (let j = Math.max(0, i - RMSSD_HALF_MIN); j <= Math.min(size - 1, i + RMSSD_HALF_MIN); j++) {
      if (state[j] !== 'asleep') continue
      sum += ssd[j] ?? 0
      count += ssdN[j] ?? 0
    }
    if (count >= RMSSD_MIN_DIFFS) {
      const value = Math.sqrt(sum / count)
      // RMSSD is spread on a log scale; values outside 5-250 ms are not beats.
      if (value >= 5 && value <= 250) {
        rmssd[i] = Math.log(value)
        withHrv += 1
      }
    }
    const m = move[i]
    if (isNum(m)) moveLog[i] = Math.log1p(m)
  }
  const usedHrv = withHrv / asleep.length >= STAGES_MIN_HRV_COVERAGE

  const zRel = zScores(hrRel)
  const zSteady = zScores(steadyShort)
  const flatRank = ranks(steadyLong.map((v, i) => (state[i] === 'asleep' ? v : undefined)))
  const zRmssd = usedHrv ? zScores(rmssd) : rmssd.map(() => 0)
  const zMove = zScores(moveLog)

  // Log-scores per minute and stage (deep, REM, light, awake).
  const emissions: number[][] = []
  for (let i = 0; i < size; i++) {
    const s = state[i]
    if (s === 'awake') {
      emissions.push([NEVER, NEVER, NEVER, 0])
      continue
    }
    if (s !== 'asleep') {
      // Unknown: no evidence either way; the neighbours decide.
      emissions.push([0, 0, 0, 0])
      continue
    }
    const c = Math.max(0, Math.min(1, (i - onset) / nightLength))
    const sinceOnset = i - onset
    const steady = zSteady[i] ?? 0
    const rel = zRel[i] ?? 0
    const hrv = zRmssd[i] ?? 0
    const mv = zMove[i] ?? 0
    const flat = flatRank[i] ?? 0.5
    const deep =
      -0.8 * steady - 0.6 * rel + 0.6 * hrv - 0.3 * mv - FLAT_PENALTY * Math.max(0, flat - FLAT_RANK_LIMIT) + PRIOR.deep + DEEP_EARLY_BONUS * Math.max(0, 1 - c / DEEP_EARLY_UNTIL)
    const guard = REM_ONSET_GUARD * Math.max(0, 1 - sinceOnset / REM_ONSET_GUARD_MIN)
    const rem = 0.8 * steady + 0.6 * rel - 0.5 * hrv - 0.4 * mv + PRIOR.rem + REM_LATE_BONUS * c - guard
    emissions.push([deep, rem, PRIOR.light, NEVER])
  }

  const path = viterbi(emissions)

  const totals: Record<SleepStage, number> = { deep: 0, rem: 0, light: 0, awake: 0 }
  const spans: StagedSpan[] = []
  for (let i = 0; i < size; i++) {
    if (state[i] === undefined) continue
    const stage = STAGES[path[i] ?? 2] ?? 'light'
    totals[stage] += 1
    const last = spans[spans.length - 1]
    const start = session.start + i * MINUTE_MS
    if (last && last.stage === stage && last.end === start) last.end = start + MINUTE_MS
    else spans.push({ start, end: start + MINUTE_MS, stage })
  }
  return { spans, minutes: totals, asleepMin: totals.deep + totals.rem + totals.light, usedHrv }
}

/** The most likely stage sequence (indices into STAGES) for per-minute log-scores, with STAGE_TRANSITIONS and an even start. */
export function viterbi(emissions: readonly (readonly number[])[]): number[] {
  const n = emissions.length
  const k = STAGES.length
  if (n === 0) return []
  const logT = STAGE_TRANSITIONS.map((row) => row.map((p) => Math.log(Math.max(p, 1e-9))))
  let score = (emissions[0] ?? []).map((e) => e + Math.log(1 / k))
  const back: Int8Array[] = []
  for (let t = 1; t < n; t++) {
    const next = new Array<number>(k).fill(-Infinity)
    const from = new Int8Array(k)
    const e = emissions[t] ?? []
    for (let j = 0; j < k; j++) {
      let best = -Infinity
      let arg = 0
      for (let i = 0; i < k; i++) {
        const v = (score[i] ?? -Infinity) + (logT[i]?.[j] ?? -Infinity)
        if (v > best) {
          best = v
          arg = i
        }
      }
      next[j] = best + (e[j] ?? 0)
      from[j] = arg
    }
    back.push(from)
    score = next
  }
  let last = 0
  for (let j = 1; j < k; j++) if ((score[j] ?? -Infinity) > (score[last] ?? -Infinity)) last = j
  const path = new Array<number>(n).fill(0)
  path[n - 1] = last
  for (let t = n - 1; t > 0; t--) {
    last = back[t - 1]?.[last] ?? 0
    path[t - 1] = last
  }
  return path
}
