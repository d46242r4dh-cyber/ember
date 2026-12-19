import { MINUTE_MS } from '../dates'
import { clamp, round } from '../units'
import type { HrMinute, ISODate, SleepSession } from '../types'
import { isNum, localTimeMs, mean, median, percentile, weightedMedian } from './stats'

/**
 * Sleep from stored minute rows. Research notes section 3 (sleep and wake),
 * 4.2 (nightly HRV), 5 (resting heart rate) and 6 (breathing rate).
 *
 * The validated detector (openvitals sleep.py) already works on one value per
 * minute, so it carries over almost unchanged. What the minute rows lose
 * against per-second input is said at each place it matters.
 *
 * No sleep stages: the notes rate every stager for this kind of data as weak
 * (best four-class kappa 0.31-0.41 against a sleep lab) and recommend shipping
 * without them, so none are produced here.
 */

// ---------------------------------------------------------------- constants

/** Search window for a night: 18:00 the evening before to 14:00 on the wake date, local time (openvitals sleep.py). */
export const NIGHT_WINDOW_START_HOUR = 18
export const NIGHT_WINDOW_END_HOUR = 14
/**
 * A minute is still when its movement score is below 0.02 g per second, i.e.
 * 20 milli-g (openvitals sleep.py). The source did not tune it and says its
 * scale depends on the device; it has not been checked on a WHOOP 5.0/MG, whose
 * accelerometer is quieter. If nights come out too long, lower it toward 15.
 */
export const STILL_THRESHOLD_MG = 20
/** Cole-Kripke weights for the minutes m-4..m+2 of the movement score (openvitals sleep.py). */
export const MOVEMENT_WEIGHTS = [106, 54, 58, 76, 230, 74, 67] as const
/** A minute's heart rate needs at least 10 readings (openvitals sleep.py). */
export const HR_MIN_READINGS = 10
/** The heart-rate gate needs 30 still minutes to find the night's low. */
export const LOW_HR_MIN_MINUTES = 30
/** "Racing": the 5-minute median heart rate is more than this above the night's low; such a minute is not sleep. */
export const RACING_ABOVE_LOW = 30
/** Smoothing: unknown runs up to 10 min take the state around them; awake runs up to 2 min inside sleep are turning over. */
export const UNKNOWN_FILL_MAX_MIN = 10
export const TURNING_OVER_MAX_MIN = 2
/** Blocks are asleep runs of at least 10 min; blocks up to 60 min apart form a group; a group starts at its first block of 20 min. */
export const BLOCK_MIN_MIN = 10
export const GROUP_GAP_MAX_MIN = 60
export const GROUP_LEAD_MIN_MIN = 20
/** A wake-up is an awake run of at least 5 min between onset and waking. */
export const WAKEUP_MIN_MIN = 5
/** A main sleep spans 2 to 14 hours; anything else is a detection problem or a nap (openvitals scores.py). */
export const NIGHT_MIN_MIN = 120
export const NIGHT_MAX_MIN = 14 * 60
/** At least half of a sleep must be observed, and less than half of it off the wrist (OpenStrap segment.dart, advanced_stager.dart). */
export const SLEEP_MIN_OBSERVED = 0.5
/** Night vitals need heart rate on 85 % of the sleep (openvitals scores.py). */
export const VITALS_HR_COVERAGE = 0.85
/** Naps: 20 min to 6 h (scandolo sleep.ts, OpenStrap nap.dart). */
export const NAP_MIN_MIN = 20
export const NAP_MAX_MIN = 6 * 60
/** A nap's median heart rate must be at most 0.95 x the median awake daytime heart rate, from at least 10 awake minutes (OpenStrap nap.dart). */
export const NAP_HR_RATIO = 0.95
export const NAP_AWAKE_HR_MIN_MINUTES = 10
/** A still period of up to 60 min within 90 min after the main sleep is the tail of the night (OpenStrap nap.dart). */
export const TAIL_MAX_MIN = 60
export const TAIL_WITHIN_MIN = 90
/** Heart-rate-only variant (OpenStrap hr_fallback.dart, unstrapped sleep.js). */
export const HRONLY_DAYTIME_RATIO = 0.9
export const HRONLY_FALLBACK_PERCENTILE = 30
export const HRONLY_BRIDGE_MAX_MIN = 30
export const HRONLY_GAP_MAX_MIN = 5
export const HRONLY_MIN_RUN_MIN = 120
export const HRONLY_CONTRAST_BPM = 8
export const HRONLY_MIN_OUTSIDE = 20
/** HRV: 5-minute windows with at least 20 differences, at least 3 windows and 200 differences a night, result within 5-250 ms. */
export const HRV_WINDOW_MIN = 5
export const HRV_WINDOW_MIN_DIFFS = 20
export const HRV_MIN_WINDOWS = 3
export const HRV_MIN_DIFFS = 200
export const HRV_RANGE_MS = [5, 250] as const
/** Beats adding up to more than 1.10 x the elapsed time were stored twice; no HRV from such a window (OpenStrap hrv_time.dart). */
export const HRV_MAX_COVERAGE = 1.1
/** Resting heart rate is shown only inside 30-100 bpm. */
export const RHR_RANGE = [30, 100] as const

// ---------------------------------------------------------------- minute grid

export type MinuteState = 'asleep' | 'awake' | 'unknown'

interface Grid {
  /** Start of the first minute, epoch ms. */
  t0: number
  rows: (HrMinute | undefined)[]
  /** Movement in milli-g; undefined when unknown or off the wrist. */
  mv: (number | undefined)[]
  /** Heart rate; undefined below 10 readings. */
  hr: (number | undefined)[]
}

function buildGrid(rows: readonly HrMinute[], from: number, to: number): Grid {
  const size = Math.max(0, Math.round((to - from) / MINUTE_MS))
  const grid: Grid = { t0: from, rows: new Array<HrMinute | undefined>(size).fill(undefined), mv: new Array<number | undefined>(size).fill(undefined), hr: new Array<number | undefined>(size).fill(undefined) }
  for (const row of rows) {
    if (!row || !isNum(row.t)) continue
    const i = Math.floor((row.t - from) / MINUTE_MS)
    if (i < 0 || i >= size) continue
    grid.rows[i] = row
    const worn = isNum(row.n) && row.n > 0
    // A minute spent wholly off the wrist is not stillness: a band lying on a table must not look asleep.
    if (worn && isNum(row.motion) && row.motion >= 0) grid.mv[i] = row.motion
    if (worn && row.n >= HR_MIN_READINGS && isNum(row.hr) && row.hr > 0) grid.hr[i] = row.hr
  }
  return grid
}

interface Run {
  state: MinuteState
  start: number
  len: number
}

function runsOf(states: readonly MinuteState[], from = 0, to = states.length): Run[] {
  const runs: Run[] = []
  for (let i = from; i < to; i++) {
    const state = states[i] ?? 'unknown'
    const last = runs[runs.length - 1]
    if (last && last.state === state) last.len += 1
    else runs.push({ state, start: i, len: 1 })
  }
  return runs
}

function fill(states: MinuteState[], run: Run, state: MinuteState): void {
  for (let i = run.start; i < run.start + run.len; i++) states[i] = state
}

/**
 * Sleep/wake per minute from movement with a heart-rate gate: steps 1 to 4 of
 * the openvitals detector (research notes 3.1). Adapted to minute rows: the
 * minute's heart rate is the stored mean, where the source used the median of
 * the minute's seconds.
 */
function classify(grid: Grid): { states: MinuteState[]; low: number | undefined } {
  const size = grid.mv.length
  // 1. The night's low heart rate: 5th percentile over still minutes.
  const stillHr: number[] = []
  for (let i = 0; i < size; i++) {
    const mv = grid.mv[i]
    const hr = grid.hr[i]
    if (mv !== undefined && mv < STILL_THRESHOLD_MG && hr !== undefined) stillHr.push(hr)
  }
  const low = stillHr.length >= LOW_HR_MIN_MINUTES ? percentile(stillHr, 5) : undefined

  const states: MinuteState[] = new Array<MinuteState>(size).fill('unknown')
  for (let m = 0; m < size; m++) {
    if (grid.mv[m] === undefined) continue
    // 2. Movement score: weighted mean over m-4..m+2, using the neighbours that exist.
    let num = 0
    let den = 0
    for (let k = 0; k < MOVEMENT_WEIGHTS.length; k++) {
      const v = grid.mv[m - 4 + k]
      const w = MOVEMENT_WEIGHTS[k] ?? 0
      if (v !== undefined) {
        num += w * v
        den += w
      }
    }
    const score = den > 0 ? num / den : Infinity
    // 3. Asleep when still and the heart is not racing.
    let racing = false
    if (low !== undefined) {
      const near: number[] = []
      for (let j = m - 2; j <= m + 2; j++) {
        const hr = grid.hr[j]
        if (hr !== undefined) near.push(hr)
      }
      const mid = median(near)
      racing = mid !== undefined && mid > low + RACING_ABOVE_LOW
    }
    states[m] = score < STILL_THRESHOLD_MG && !racing ? 'asleep' : 'awake'
  }

  // 4. Smoothing.
  let runs = runsOf(states)
  for (let i = 1; i < runs.length - 1; i++) {
    const run = runs[i]
    const before = runs[i - 1]
    const after = runs[i + 1]
    if (!run || !before || !after) continue
    if (run.state === 'unknown' && run.len <= UNKNOWN_FILL_MAX_MIN && before.state !== 'unknown' && before.state === after.state) fill(states, run, before.state)
  }
  runs = runsOf(states)
  for (let i = 1; i < runs.length - 1; i++) {
    const run = runs[i]
    if (!run) continue
    if (run.state === 'awake' && run.len <= TURNING_OVER_MAX_MIN && runs[i - 1]?.state === 'asleep' && runs[i + 1]?.state === 'asleep') fill(states, run, 'asleep')
  }
  return { states, low }
}

interface Group {
  /** Index of the first asleep minute and one past the last. */
  start: number
  end: number
}

/** Step 5: blocks of at least 10 asleep minutes, grouped when at most 60 min apart, each group starting at its first 20-minute block. */
function groupsOf(states: readonly MinuteState[]): Group[] {
  const blocks = runsOf(states).filter((r) => r.state === 'asleep' && r.len >= BLOCK_MIN_MIN)
  const chains: Run[][] = []
  for (const block of blocks) {
    const chain = chains[chains.length - 1]
    const prev = chain?.[chain.length - 1]
    if (chain && prev && block.start - (prev.start + prev.len) <= GROUP_GAP_MAX_MIN) chain.push(block)
    else chains.push([block])
  }
  const groups: Group[] = []
  for (const chain of chains) {
    while (chain.length > 0 && (chain[0]?.len ?? 0) < GROUP_LEAD_MIN_MIN) chain.shift()
    const first = chain[0]
    const last = chain[chain.length - 1]
    if (first && last) groups.push({ start: first.start, end: last.start + last.len })
  }
  return groups
}

interface Tally {
  asleep: number
  awake: number
  unknown: number
  offWrist: number
  awakenings: number
}

function tally(grid: Grid, states: readonly MinuteState[], g: Group): Tally {
  const out: Tally = { asleep: 0, awake: 0, unknown: 0, offWrist: 0, awakenings: 0 }
  for (let i = g.start; i < g.end; i++) {
    const s = states[i] ?? 'unknown'
    out[s] += 1
    const row = grid.rows[i]
    if (row && row.n <= 0) out.offWrist += 1
  }
  for (const run of runsOf(states, g.start, g.end)) if (run.state === 'awake' && run.len >= WAKEUP_MIN_MIN) out.awakenings += 1
  return out
}

// ---------------------------------------------------------------- night vitals

export interface SleepVitals {
  /** Median heart rate while asleep, whole bpm. */
  restingHr?: number
  /** Lowest 5-minute average heart rate, whole bpm. Usually several beats below the median. */
  lowestHr?: number
  /** Nightly RMSSD, ms, one decimal. */
  hrvMs?: number
  /** 5-minute windows that counted toward the HRV. */
  hrvWindows: number
  /** 0..1; full confidence needs 12 windows. 0 when there is no HRV. */
  hrvConfidence: number
  /**
   * Breaths per minute. Always undefined here: the method the notes recommend
   * (openvitals: spectral peak of the beat-interval series in 2-minute windows)
   * needs the time of every beat, and a minute row keeps only the count, mean
   * and squared differences of its beats. It would have to be computed while
   * the seconds are still in memory and stored per minute.
   */
  respRate?: number
  /** Share of the sleep's seconds that have a heart rate, 0..1. */
  hrCoverage: number
}

/**
 * Resting heart rate, lowest sustained heart rate and HRV over a sleep.
 * `rows` and `states` are aligned, one entry per minute from onset to waking.
 */
function vitalsOf(rows: readonly (HrMinute | undefined)[], states: readonly MinuteState[]): SleepVitals {
  const size = rows.length
  let seconds = 0
  const hrPairs: { value: number; weight: number }[] = []
  for (const row of rows) {
    if (!row || !isNum(row.n) || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
    const n = Math.min(row.n, 60)
    seconds += n
    hrPairs.push({ value: row.hr, weight: n })
  }
  const hrCoverage = size > 0 ? clamp(seconds / (size * 60), 0, 1) : 0
  const vitals: SleepVitals = { hrvWindows: 0, hrvConfidence: 0, hrCoverage: round(hrCoverage, 3) }

  if (hrCoverage >= VITALS_HR_COVERAGE) {
    // Resting heart rate = median heart rate between onset and waking (research notes 5; tanarchytan
    // resting_hr.rs: within about 1 bpm of WHOOP's own figure on 16 nights of one wearer).
    // Adapted to minute rows: the median of minute means, each weighted by its seconds, instead of
    // the median of the seconds themselves.
    const mid = weightedMedian(hrPairs)
    if (mid !== undefined && mid >= RHR_RANGE[0] && mid <= RHR_RANGE[1]) vitals.restingHr = Math.round(mid)

    // Lowest 5-minute average (openvitals metrics.py: at least 200 readings spanning 240 s).
    // Adapted: windows start on minute boundaries instead of sliding by the second, which can read a
    // fraction of a beat high.
    let lowest = Infinity
    for (let i = 0; i + 5 <= size; i++) {
      const first = rows[i]
      const last = rows[i + 4]
      if (!first || !last || first.n <= 0 || last.n <= 0) continue
      let sum = 0
      let n = 0
      for (let j = i; j < i + 5; j++) {
        const row = rows[j]
        if (!row || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
        sum += row.hr * Math.min(row.n, 60)
        n += Math.min(row.n, 60)
      }
      if (n >= 200) lowest = Math.min(lowest, sum / n)
    }
    if (Number.isFinite(lowest) && lowest >= RHR_RANGE[0] && lowest <= RHR_RANGE[1]) vitals.lowestHr = Math.round(lowest)
  }

  // Nightly HRV (research notes 4.2): mean of the RMSSD of clean 5-minute windows from onset,
  // each pooled from the stored sums: sqrt(sum of squared differences / their count).
  // Skipped: windows with fewer than 20 differences, with an awake or moving minute, or whose
  // beats add up to more than 1.10 x the elapsed time.
  // Adapted to minute rows: "moving minute" is a mean movement at or above the stillness
  // threshold (the source counts seconds above 0.05 g); coverage uses clean beats, not raw ones;
  // the lag-1 jitter diagnostic (OpenStrap) cannot be computed, so it is left out of the confidence.
  const windowValues: number[] = []
  let diffs = 0
  for (let i = 0; i + HRV_WINDOW_MIN <= size; i += HRV_WINDOW_MIN) {
    let ssd = 0
    let ssdN = 0
    let beatMs = 0
    let wornS = 0
    let disturbed = false
    for (let j = i; j < i + HRV_WINDOW_MIN; j++) {
      if (states[j] === 'awake') disturbed = true
      const row = rows[j]
      if (!row) continue
      if (isNum(row.motion) && row.motion >= STILL_THRESHOLD_MG) disturbed = true
      if (isNum(row.rrSsd) && isNum(row.rrSsdN) && row.rrSsdN > 0 && row.rrSsd >= 0) {
        ssd += row.rrSsd
        ssdN += row.rrSsdN
      }
      if (isNum(row.rrN) && isNum(row.rrMean) && row.rrN > 0) beatMs += row.rrN * row.rrMean
      if (isNum(row.n) && row.n > 0) wornS += Math.min(row.n, 60)
    }
    if (disturbed || ssdN < HRV_WINDOW_MIN_DIFFS || wornS <= 0) continue
    if (beatMs / (wornS * 1000) > HRV_MAX_COVERAGE) continue
    windowValues.push(Math.sqrt(ssd / ssdN))
    diffs += ssdN
  }
  const nightly = mean(windowValues)
  if (nightly !== undefined && windowValues.length >= HRV_MIN_WINDOWS && diffs >= HRV_MIN_DIFFS && nightly >= HRV_RANGE_MS[0] && nightly <= HRV_RANGE_MS[1]) {
    vitals.hrvMs = round(nightly, 1)
    vitals.hrvWindows = windowValues.length
    // Confidence = windows / 12, kept within 0.3-0.95 (OpenStrap hrv_time.dart, without the jitter factor).
    vitals.hrvConfidence = round(clamp(windowValues.length / 12, 0.3, 0.95), 2)
  }
  return vitals
}

// ---------------------------------------------------------------- results

export interface DetectedSleep {
  session: SleepSession
  /** Extra numbers that SleepSession has no field for. */
  vitals: SleepVitals
  /**
   * False while the sleep may still be going on: not enough data after it yet
   * and the search window has not closed. Show it as "so far" and do not score it.
   */
  finished: boolean
  /** 'low' for everything except a main sleep found with movement: naps and heart-rate-only sleeps should be confirmed by the person. */
  confidence: 'normal' | 'low'
}

function sessionOf(
  date: ISODate,
  grid: Grid,
  start: number,
  end: number,
  counts: { asleep: number; awakenings: number },
  vitals: SleepVitals,
  isNap: boolean,
  method: SleepSession['method'],
): SleepSession {
  const startMs = grid.t0 + start * MINUTE_MS
  const inBedMin = end - start
  const session: SleepSession = {
    id: isNap ? `nap:${date}:${startMs}` : `sleep:${date}`,
    date,
    start: startMs,
    end: grid.t0 + end * MINUTE_MS,
    inBedMin,
    asleepMin: counts.asleep,
    efficiency: inBedMin > 0 ? round(clamp(counts.asleep / inBedMin, 0, 1), 3) : 0,
    awakenings: counts.awakenings,
    isNap,
    method,
  }
  if (vitals.restingHr !== undefined) session.restingHr = vitals.restingHr
  if (vitals.hrvMs !== undefined) session.hrvMs = vitals.hrvMs
  return session
}

/** Start and end (epoch ms) of the window searched for the night someone wakes from on `wakeDate`. */
export function nightWindow(wakeDate: ISODate): { from: number; to: number } {
  return { from: localTimeMs(wakeDate, -1, NIGHT_WINDOW_START_HOUR), to: localTimeMs(wakeDate, 0, NIGHT_WINDOW_END_HOUR) }
}

/**
 * The main sleep of the night before `wakeDate`, or null when none can be
 * defended. Uses movement and heart rate when at least half of the recorded
 * minutes carry a movement value, the heart-rate-only variant otherwise.
 *
 * The session is dated `wakeDate`: the local day of waking, except for a main
 * sleep that ends before midnight, which still belongs to the following day
 * (it is the sleep that day's readiness comes from).
 *
 * `rows` may cover more than the window; rows from the afternoon before are
 * used as the daytime heart rate by the heart-rate-only variant.
 */
export function detectNight(rows: readonly HrMinute[], wakeDate: ISODate, now: number): DetectedSleep | null {
  const { from, to } = nightWindow(wakeDate)
  if (!isNum(from) || !isNum(to) || to <= from) return null
  const grid = buildGrid(rows, from, to)
  let recorded = 0
  let withMotion = 0
  for (const row of grid.rows) {
    if (!row || row.n <= 0) continue
    recorded += 1
    if (isNum(row.motion) && row.motion >= 0) withMotion += 1
  }
  if (recorded === 0) return null
  const windowClosed = isNum(now) && now >= to
  if (withMotion / recorded < 0.5) return detectNightHrOnly(rows, grid, wakeDate, windowClosed)

  const { states, low } = classify(grid)
  // Step 6: the night is the group with the most asleep minutes.
  let best: { group: Group; counts: Tally } | undefined
  for (const group of groupsOf(states)) {
    const counts = tally(grid, states, group)
    if (!best || counts.asleep > best.counts.asleep) best = { group, counts }
  }
  if (!best) return null
  const { group, counts } = best
  const span = group.end - group.start
  if (span < NIGHT_MIN_MIN || span > NIGHT_MAX_MIN) return null
  if ((counts.asleep + counts.awake) / span < SLEEP_MIN_OBSERVED || counts.offWrist / span >= 0.5) return null

  // Step 8: finished after 30 min of movement data past the last block, or 20 min of heart rate
  // there with a median more than 10 above the night's low, or once the window has closed.
  let moveAfter = 0
  const hrAfter: number[] = []
  for (let i = group.end; i < grid.mv.length; i++) {
    if (grid.mv[i] !== undefined) moveAfter += 1
    const hr = grid.hr[i]
    if (hr !== undefined) hrAfter.push(hr)
  }
  const hrRose = low !== undefined && hrAfter.length >= 20 && (median(hrAfter) ?? 0) > low + 10
  const finished = windowClosed || moveAfter >= 30 || hrRose

  const vitals = vitalsOf(grid.rows.slice(group.start, group.end), states.slice(group.start, group.end))
  return { session: sessionOf(wakeDate, grid, group.start, group.end, counts, vitals, false, 'motion+hr'), vitals, finished, confidence: 'normal' }
}

/**
 * Heart-rate-only sleep (research notes 3.4): the longest run of low heart rate
 * with a day/night contrast gate. No source validated this; quiet wakefulness
 * looks like sleep in heart rate, so the result is always low confidence and
 * should be shown as a question. Adapted to minute rows: the 5-minute rolling
 * median runs over minute means instead of 300 one-second samples, and the
 * contrast gate counts minutes, not samples. Naps are not looked for.
 */
function detectNightHrOnly(allRows: readonly HrMinute[], grid: Grid, wakeDate: ISODate, windowClosed: boolean): DetectedSleep | null {
  const size = grid.hr.length
  const windowHr = grid.hr.filter((v): v is number => v !== undefined)
  if (windowHr.length === 0) return null

  // 1. Threshold: 0.90 x the median daytime heart rate (10:00-20:00 the day before, at least an
  //    hour of it), else the 30th percentile of the window. The daytime hours are our choice.
  const dayFrom = localTimeMs(wakeDate, -1, 10)
  const dayTo = localTimeMs(wakeDate, -1, 20)
  const daytime = allRows.filter((r) => r.t >= dayFrom && r.t < dayTo && r.n >= HR_MIN_READINGS && isNum(r.hr) && r.hr > 0).map((r) => r.hr)
  const dayMedian = daytime.length >= 60 ? median(daytime) : undefined
  const threshold = dayMedian !== undefined ? HRONLY_DAYTIME_RATIO * dayMedian : percentile(windowHr, HRONLY_FALLBACK_PERCENTILE)
  if (threshold === undefined) return null

  // 2. Smoothed heart rate: rolling median over m-2..m+2. 'gap' where fewer than 3 of the 5 exist.
  type Level = 'low' | 'high' | 'gap'
  const level: Level[] = []
  const smoothed: (number | undefined)[] = []
  for (let m = 0; m < size; m++) {
    const near: number[] = []
    for (let j = m - 2; j <= m + 2; j++) {
      const hr = grid.hr[j]
      if (hr !== undefined) near.push(hr)
    }
    const mid = near.length >= 3 ? median(near) : undefined
    smoothed.push(mid)
    level.push(mid === undefined ? 'gap' : mid < threshold ? 'low' : 'high')
  }

  // 3. Longest low run, bridging non-low stretches under 30 min, stopping at gaps over 5 min.
  let best: Group | undefined
  let i = 0
  while (i < size) {
    if (level[i] !== 'low') {
      i += 1
      continue
    }
    let lastLow = i
    let gapRun = 0
    let j = i + 1
    for (; j < size; j++) {
      const l = level[j]
      if (l === 'low') {
        lastLow = j
        gapRun = 0
        continue
      }
      gapRun = l === 'gap' ? gapRun + 1 : 0
      if (gapRun > HRONLY_GAP_MAX_MIN || j - lastLow >= HRONLY_BRIDGE_MAX_MIN) break
    }
    if (!best || lastLow + 1 - i > best.end - best.start) best = { start: i, end: lastLow + 1 }
    i = lastLow + 1
  }
  if (!best) return null
  const span = best.end - best.start
  if (span < HRONLY_MIN_RUN_MIN || span > NIGHT_MAX_MIN) return null

  // 4. Contrast gate, and heart rate present for at least half of the run.
  const inside: number[] = []
  const outside: number[] = []
  for (let m = 0; m < size; m++) {
    const hr = grid.hr[m]
    if (hr === undefined) continue
    if (m >= best.start && m < best.end) inside.push(hr)
    else outside.push(hr)
  }
  const meanIn = mean(inside)
  const meanOut = mean(outside)
  if (meanIn === undefined || meanOut === undefined || outside.length < HRONLY_MIN_OUTSIDE) return null
  if (meanOut - meanIn < HRONLY_CONTRAST_BPM || inside.length / span < 0.5) return null

  // 5. Bridged stretches of raised heart rate lasting 5 min or more are wake-ups; time asleep is
  //    the rest, and minutes without a heart rate count as neither.
  //    One departure from the source: when the threshold is the percentile fallback it lies inside
  //    the sleeping range by construction (on a quiet synthetic night it produced 17 "wake-ups"),
  //    so there a wake-up needs the heart rate to rise halfway to the level outside the run.
  const wakeLevel = dayMedian !== undefined ? threshold : (meanIn + meanOut) / 2
  const states: MinuteState[] = new Array<MinuteState>(size).fill('unknown')
  let awakenings = 0
  let awakeMin = 0
  let unknownMin = 0
  let runStart = -1
  for (let m = best.start; m <= best.end; m++) {
    const value = m < best.end ? smoothed[m] : undefined
    if (m < best.end) {
      states[m] = value === undefined ? 'unknown' : 'asleep'
      if (value === undefined) unknownMin += 1
    }
    const raised = value !== undefined && value >= wakeLevel
    if (raised && runStart < 0) runStart = m
    if (!raised && runStart >= 0) {
      if (m - runStart >= WAKEUP_MIN_MIN) {
        awakenings += 1
        awakeMin += m - runStart
        for (let k = runStart; k < m; k++) states[k] = 'awake'
      }
      runStart = -1
    }
  }

  // 6. An unfinished dip is deferred until the heart rate has risen again.
  let highAfter = 0
  for (let m = best.end; m < size; m++) if (level[m] === 'high') highAfter += 1
  const finished = windowClosed || highAfter >= 10

  const vitals = vitalsOf(grid.rows.slice(best.start, best.end), states.slice(best.start, best.end))
  const session = sessionOf(wakeDate, grid, best.start, best.end, { asleep: Math.max(0, span - awakeMin - unknownMin), awakenings }, vitals, false, 'hr-only')
  return { session, vitals, finished, confidence: 'low' }
}

/** A stretch of time, epoch ms, end exclusive. */
export interface TimeSpan {
  start: number
  end: number
}

/**
 * Possible naps that ended on the local day `date` (research notes 3.3; no
 * source validates nap detection, so every result is low confidence and meant
 * to be shown as "possible nap"). Candidates come from the same movement
 * detector, outside the main sleeps given in `mainSleeps`, last 20 min to 6 h,
 * are followed by enough data to be over, and must be corroborated by a heart
 * rate at most 0.95 x the median awake heart rate. Needs movement data.
 */
export function detectNaps(rows: readonly HrMinute[], date: ISODate, mainSleeps: readonly TimeSpan[]): DetectedSleep[] {
  const from = localTimeMs(date, -1, NIGHT_WINDOW_START_HOUR)
  const to = localTimeMs(date, 1, 1)
  const dayStart = localTimeMs(date, 0, 0)
  const dayEnd = localTimeMs(date, 1, 0)
  if (![from, to, dayStart, dayEnd].every(isNum) || to <= from) return []
  const grid = buildGrid(rows, from, to)
  const { states, low } = classify(grid)

  const awakeHr: number[] = []
  for (let i = 0; i < states.length; i++) {
    const hr = grid.hr[i]
    if (states[i] === 'awake' && hr !== undefined) awakeHr.push(hr)
  }
  const awakeMedian = awakeHr.length >= NAP_AWAKE_HR_MIN_MINUTES ? median(awakeHr) : undefined
  if (awakeMedian === undefined) return []

  const naps: DetectedSleep[] = []
  for (const group of groupsOf(states)) {
    const start = grid.t0 + group.start * MINUTE_MS
    const end = grid.t0 + group.end * MINUTE_MS
    const span = group.end - group.start
    if (end <= dayStart || end > dayEnd) continue
    if (span < NAP_MIN_MIN || span > NAP_MAX_MIN) continue
    if (mainSleeps.some((s) => start < s.end && end > s.start)) continue
    // The tail of the night is not a nap.
    if (span <= TAIL_MAX_MIN && mainSleeps.some((s) => start >= s.end && start - s.end <= TAIL_WITHIN_MIN * MINUTE_MS)) continue
    const counts = tally(grid, states, group)
    if (counts.offWrist / span > 0.5) continue

    // Over only when data follows it (the rule for nights, without the clock).
    let moveAfter = 0
    const hrAfter: number[] = []
    for (let i = group.end; i < grid.mv.length; i++) {
      if (grid.mv[i] !== undefined) moveAfter += 1
      const hr = grid.hr[i]
      if (hr !== undefined) hrAfter.push(hr)
    }
    const hrRose = low !== undefined && hrAfter.length >= 20 && (median(hrAfter) ?? 0) > low + 10
    if (moveAfter < 30 && !hrRose) continue

    const napRows = grid.rows.slice(group.start, group.end)
    const pairs: { value: number; weight: number }[] = []
    let seconds = 0
    for (const row of napRows) {
      if (!row || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
      pairs.push({ value: row.hr, weight: Math.min(row.n, 60) })
      seconds += Math.min(row.n, 60)
    }
    const napHr = weightedMedian(pairs)
    if (napHr === undefined || seconds / (span * 60) < 0.5) continue
    if (napHr > NAP_HR_RATIO * awakeMedian) continue

    const vitals = vitalsOf(napRows, states.slice(group.start, group.end))
    naps.push({ session: sessionOf(date, grid, group.start, group.end, counts, vitals, true, 'motion+hr'), vitals, finished: true, confidence: 'low' })
  }
  return naps
}

/**
 * A sleep whose times the person set by hand: their times are the truth, the
 * vitals are measured over them. Time asleep comes from movement inside the
 * span when at least half of it is observed; otherwise the whole span counts
 * as asleep, because there is nothing to judge it by.
 */
export function manualSleep(rows: readonly HrMinute[], date: ISODate, start: number, end: number, isNap = false, id?: string): DetectedSleep | null {
  if (!isNum(start) || !isNum(end)) return null
  const from = Math.floor(start / MINUTE_MS) * MINUTE_MS
  const to = Math.ceil(end / MINUTE_MS) * MINUTE_MS
  const span = Math.round((to - from) / MINUTE_MS)
  if (span < 1 || span > 24 * 60) return null
  const grid = buildGrid(rows, from, to)
  const { states } = classify(grid)
  const counts = tally(grid, states, { start: 0, end: span })
  const observed = (counts.asleep + counts.awake) / span >= SLEEP_MIN_OBSERVED
  const vitals = vitalsOf(grid.rows, observed ? states : states.map(() => 'unknown' as const))
  const session = sessionOf(date, grid, 0, span, observed ? counts : { asleep: span, awakenings: 0 }, vitals, isNap, 'manual')
  session.id = id ?? `manual:${date}:${from}`
  return { session, vitals, finished: true, confidence: 'normal' }
}
