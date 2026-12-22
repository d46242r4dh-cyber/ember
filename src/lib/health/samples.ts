import { MINUTE_MS } from '../dates'
import type { BandSample, HrMinute } from '../types'
import { isNum, median } from './stats'

/**
 * From per-second band samples to cleaned beats and per-minute rows.
 * Method: the shared preprocessing of the research notes, sections 2.2-2.4.
 * The sources behind each constant are named where it is defined.
 */

/** Heart rates outside this range are treated as "no reading" (plausibility guard, our own choice). */
export const HR_VALID_MIN = 25
export const HR_VALID_MAX = 240

/** Beat intervals kept: 300-2000 ms (OpenStrap hrv_time, tanarchytan hrv.rs, scandolo series.ts, Atria HRV.swift). */
export const RR_MIN_MS = 300
export const RR_MAX_MS = 2000
/** WHOOP emits an interval of exactly 500 ms as a placeholder at rest; dropped when the heart rate is below 100 (tanarchytan rr.rs). */
export const RR_FILLER_MS = 500
export const RR_FILLER_BELOW_HR = 100
/** A beat whose implied rate is further than this from the second's heart rate is rejected (Atria HRV.swift). */
export const RR_HR_TOLERANCE_BPM = 35
/** A beat more than 20 % from the median of its neighbours i-2..i+2 is rejected as ectopic (tanarchytan hrv.rs, OpenStrap). */
export const RR_ECTOPIC_FRACTION = 0.2
/** Successive differences are taken only between beats less than 3 s apart (scandolo series.ts). */
export const RR_PAIR_MAX_GAP_S = 3
/** A minute's movement index needs at least this many per-second values (openvitals sleep.py). */
export const MOTION_MIN_VALUES = 20
/** Movement is the change of the gravity vector between seconds at most this far apart (openvitals allows 2 s). */
export const MOTION_PAIR_MAX_GAP_S = 2

/** The band's step count is a running u16: the value after 65535 is 0 (PROTOCOL.md 4.4). */
export const STEP_COUNT_WRAP = 65_536
/** Two step counts are compared only when their seconds are at most this far apart. */
export const STEP_PAIR_MAX_GAP_S = 5
/**
 * The most steps one such pair can add. A band credits the start of a walk in one go once it is
 * sure of it (11 to 13 at once on a WHOOP 4.0, OpenStrap), so this is well above one second's
 * steps; anything larger is the count starting again at 0, not walking.
 */
export const STEP_MAX_JUMP = 100

/** Steps added between two readings of the band's running count; 0 when the change cannot be steps. */
export function stepsBetween(before: number, after: number): number {
  const added = (after - before + STEP_COUNT_WRAP) % STEP_COUNT_WRAP
  return added <= STEP_MAX_JUMP ? added : 0
}

/** True when the heart rate is a usable on-wrist reading. */
export function isWornHr(hr: number): boolean {
  return isNum(hr) && hr >= HR_VALID_MIN && hr <= HR_VALID_MAX
}

/**
 * Samples made safe to work with: whole-second timestamps, oldest first, one
 * sample per second (the band sometimes sends a record twice; the first copy
 * is kept), unusable heart rates turned into 0 ("no reading").
 */
export function normaliseSamples(samples: readonly BandSample[]): BandSample[] {
  const bySecond = new Map<number, BandSample>()
  for (const s of samples) {
    if (!s || !isNum(s.ts) || s.ts <= 0) continue
    const ts = Math.floor(s.ts)
    if (bySecond.has(ts)) continue
    const rr = Array.isArray(s.rr) ? s.rr.filter((v) => isNum(v) && v > 0) : []
    const a = s.accel
    const accelOk = Array.isArray(a) && a.length === 3 && a.every(isNum)
    const clean: BandSample = { ts, hr: isWornHr(s.hr) ? s.hr : 0, rr }
    if (accelOk) clean.accel = [a[0], a[1], a[2]]
    const steps = s.stepCount
    if (isNum(steps) && Number.isInteger(steps) && steps >= 0 && steps < STEP_COUNT_WRAP) clean.stepCount = steps
    bySecond.set(ts, clean)
  }
  return [...bySecond.values()].sort((x, y) => x.ts - y.ts)
}

/** One beat interval in the order the band sent it, with the verdict of the cleaner. */
export interface Beat {
  /** Unix second of the record the interval arrived in. */
  ts: number
  /** Interval in ms. */
  rr: number
  /** True when the beat passed every check. */
  ok: boolean
}

/**
 * The per-beat cleaner shared by every heart-rate-variability number
 * (research notes 2.4, steps 2 and 4 to 6). Rejected beats stay in the list
 * with `ok: false`, because a successive difference is only valid between
 * beats that were neighbours in the raw stream (step 7).
 *
 * Not applied here: step 1 (the band module delivers ms), step 3 (BandSample
 * carries no signal-quality flag). Beats from seconds without a heart rate are
 * rejected: for this band that means off the wrist.
 */
export function cleanBeats(samples: readonly BandSample[]): Beat[] {
  return cleanOrdered(normaliseSamples(samples))
}

/** The cleaner itself, for samples that are already normalised. */
function cleanOrdered(ordered: readonly BandSample[]): Beat[] {
  const raw: { ts: number; rr: number; inRange: boolean; ok: boolean }[] = []
  for (const s of ordered) {
    for (const rr of s.rr) {
      const worn = s.hr > 0
      const filler = rr === RR_FILLER_MS && worn && s.hr < RR_FILLER_BELOW_HR
      const inRange = worn && !filler && rr >= RR_MIN_MS && rr <= RR_MAX_MS
      const agrees = inRange && Math.abs(60000 / rr - s.hr) <= RR_HR_TOLERANCE_BPM
      raw.push({ ts: s.ts, rr, inRange, ok: agrees })
    }
  }
  // Local-median rule. Neighbours are the in-range beats at i-2..i+2 that lie close in time.
  const verdict = raw.map((beat, i) => {
    if (!beat.ok) return false
    const near: number[] = []
    for (let j = i - 2; j <= i + 2; j++) {
      const other = raw[j]
      if (j === i || !other || !other.inRange) continue
      if (Math.abs(other.ts - beat.ts) > 2 * RR_PAIR_MAX_GAP_S) continue
      near.push(other.rr)
    }
    const mid = median(near)
    if (mid === undefined) return true
    return Math.abs(beat.rr - mid) <= RR_ECTOPIC_FRACTION * mid
  })
  return raw.map((beat, i) => ({ ts: beat.ts, rr: beat.rr, ok: verdict[i] === true }))
}

/** A valid successive difference between two neighbouring clean beats. */
export interface BeatDiff {
  /** Unix second of the later beat. */
  ts: number
  /** Later interval minus earlier interval, ms. */
  d: number
}

/**
 * Successive differences that may be used for RMSSD: both beats clean,
 * neighbours in the raw stream (nothing rejected between them) and less than
 * 3 s apart (research notes 2.4 step 7; OpenStrap measured RMSSD inflated by up
 * to 2x on the MG band when differences are taken across removed beats).
 */
export function successiveDiffs(beats: readonly Beat[]): BeatDiff[] {
  const out: BeatDiff[] = []
  for (let i = 1; i < beats.length; i++) {
    const a = beats[i - 1]
    const b = beats[i]
    if (!a || !b || !a.ok || !b.ok) continue
    if (b.ts - a.ts >= RR_PAIR_MAX_GAP_S || b.ts < a.ts) continue
    out.push({ ts: b.ts, d: b.rr - a.rr })
  }
  return out
}

/** RMSSD in ms from valid successive differences: sqrt(mean(d^2)). Undefined when there are none. */
export function rmssd(diffs: readonly BeatDiff[]): number | undefined {
  if (diffs.length === 0) return undefined
  let sum = 0
  for (const x of diffs) sum += x.d * x.d
  const value = Math.sqrt(sum / diffs.length)
  return Number.isFinite(value) ? value : undefined
}

/**
 * Lag-1 autocorrelation of the successive differences: the beat-timing-noise
 * check of OpenStrap (hrv_time.dart). Near 0 is physiology, -0.5 is pure timing
 * noise; OpenStrap distrusts RMSSD below -0.35. Needs at least 30 differences.
 * Only available while the seconds are in memory: minute rows do not keep it.
 */
export function diffAutocorrelation(diffs: readonly BeatDiff[]): number | undefined {
  if (diffs.length < 30) return undefined
  let total = 0
  for (const x of diffs) total += x.d
  const avg = total / diffs.length
  let num = 0
  let den = 0
  for (let i = 0; i < diffs.length; i++) {
    const cur = (diffs[i]?.d ?? avg) - avg
    den += cur * cur
    const next = diffs[i + 1]
    if (next) num += cur * (next.d - avg)
  }
  if (den <= 0) return undefined
  const r = num / den
  return Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : undefined
}

const round1 = (v: number) => Math.round(v * 10) / 10
const round2 = (v: number) => Math.round(v * 100) / 100

interface MinuteAcc {
  hrSum: number
  hrMin: number
  hrMax: number
  n: number
  rrN: number
  rrSum: number
  ssd: number
  ssdN: number
  moveSum: number
  moveN: number
  /** Undefined until a second of the minute carries a step count. */
  steps: number | undefined
}

/**
 * One row per minute that has at least one sample.
 *
 * - hr, hrMin, hrMax, n: over on-wrist seconds (heart rate above 0); all 0 when
 *   the band was off the wrist the whole minute.
 * - rrN, rrMean: clean beats (see cleanBeats) that arrived in the minute.
 * - rrSsd, rrSsdN: sum and count of squared valid successive differences, booked
 *   to the minute of the later beat, so RMSSD can be pooled over any set of minutes.
 * - motion: mean length of the change of the gravity vector between consecutive
 *   seconds, in milli-g (research notes 2.3). -1 when unknown: no acceleration
 *   in the minute, or fewer than 20 values (openvitals sleep.py). A missing or
 *   all-zero vector is unknown, never stillness (OpenStrap van_hees).
 * - steps: what the band's running step count rose by, booked to the later second. Absent
 *   when no second of the minute carried a count.
 */
export function aggregateMinutes(samples: readonly BandSample[], src: 'history' | 'live'): HrMinute[] {
  const ordered = normaliseSamples(samples)
  const acc = new Map<number, MinuteAcc>()
  const at = (ts: number): MinuteAcc => {
    const t = Math.floor(ts / 60) * MINUTE_MS
    let m = acc.get(t)
    if (!m) {
      m = { hrSum: 0, hrMin: Infinity, hrMax: 0, n: 0, rrN: 0, rrSum: 0, ssd: 0, ssdN: 0, moveSum: 0, moveN: 0, steps: undefined }
      acc.set(t, m)
    }
    return m
  }

  let prev: BandSample | undefined
  for (const s of ordered) {
    const m = at(s.ts)
    if (s.hr > 0) {
      m.hrSum += s.hr
      m.hrMin = Math.min(m.hrMin, s.hr)
      m.hrMax = Math.max(m.hrMax, s.hr)
      m.n += 1
    }
    const g = usableGravity(s)
    const g0 = prev ? usableGravity(prev) : undefined
    if (g && g0 && prev && s.ts - prev.ts <= MOTION_PAIR_MAX_GAP_S) {
      m.moveSum += Math.hypot(g[0] - g0[0], g[1] - g0[1], g[2] - g0[2])
      m.moveN += 1
    }
    if (s.stepCount !== undefined) {
      const close = prev?.stepCount !== undefined && s.ts - prev.ts <= STEP_PAIR_MAX_GAP_S
      m.steps = (m.steps ?? 0) + (close ? stepsBetween(prev?.stepCount ?? 0, s.stepCount) : 0)
    }
    prev = s
  }

  const beats = cleanOrdered(ordered)
  for (const b of beats) {
    if (!b.ok) continue
    const m = at(b.ts)
    m.rrN += 1
    m.rrSum += b.rr
  }
  for (const x of successiveDiffs(beats)) {
    const m = at(x.ts)
    m.ssd += x.d * x.d
    m.ssdN += 1
  }

  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, m]) => ({
      t,
      hr: m.n > 0 ? round1(m.hrSum / m.n) : 0,
      hrMin: m.n > 0 ? m.hrMin : 0,
      hrMax: m.n > 0 ? m.hrMax : 0,
      n: m.n,
      rrN: m.rrN,
      rrSsd: round1(m.ssd),
      rrSsdN: m.ssdN,
      rrMean: m.rrN > 0 ? round1(m.rrSum / m.rrN) : 0,
      motion: m.moveN >= MOTION_MIN_VALUES ? round2((m.moveSum / m.moveN) * 1000) : -1,
      ...(m.steps !== undefined ? { steps: m.steps } : {}),
      src,
    }))
}

function usableGravity(s: BandSample): [number, number, number] | undefined {
  const a = s.accel
  if (!a) return undefined
  if (a[0] === 0 && a[1] === 0 && a[2] === 0) return undefined
  return a
}

/**
 * Combine two rows for the same minute (live data and history overlap). The row
 * with more on-wrist seconds wins whole; with equal coverage history wins, and
 * between two rows of the same source the later argument (the newer one) wins.
 * The loser only contributes its movement index when the winner has none, and its steps: a
 * row made from part of a minute can only have counted fewer, so the higher count is kept.
 */
export function mergeMinute(a: HrMinute, b: HrMinute): HrMinute {
  let winner = b
  let loser = a
  if (a.n > b.n || (a.n === b.n && a.src === 'history' && b.src !== 'history')) {
    winner = a
    loser = b
  }
  const merged: HrMinute = { ...winner }
  if (winner.motion < 0 && loser.motion >= 0) merged.motion = loser.motion
  if (loser.steps !== undefined) merged.steps = Math.max(winner.steps ?? 0, loser.steps)
  return merged
}

/** True when two minute rows hold the same values. */
export function sameMinute(a: HrMinute, b: HrMinute): boolean {
  return (
    a.t === b.t &&
    a.hr === b.hr &&
    a.hrMin === b.hrMin &&
    a.hrMax === b.hrMax &&
    a.n === b.n &&
    a.rrN === b.rrN &&
    a.rrSsd === b.rrSsd &&
    a.rrSsdN === b.rrSsdN &&
    a.rrMean === b.rrMean &&
    a.motion === b.motion &&
    a.steps === b.steps &&
    a.src === b.src
  )
}
