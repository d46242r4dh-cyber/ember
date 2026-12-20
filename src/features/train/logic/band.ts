/**
 * Heart rate from the band during a workout. The band's minute rows usually
 * arrive hours after the session, at its next download, so this is worked out
 * from the stored rows whenever a workout is saved or shown, never pushed by
 * the band. Pure: the rows and the time window come in as arguments.
 */
import { MINUTE_MS } from '@/lib/dates'
import type { HrMinute, Workout } from '@/lib/types'

/** A minute counts when the band read the wrist for at least this many seconds of it. */
export const MIN_WORN_SECONDS = 10
/** Share of the session's minutes that must count before its heart rate is used: less than half says little about the whole. */
export const MIN_COVERAGE = 0.5

export interface BandHeartRate {
  /** Mean of the counted minutes' heart rate, whole bpm. */
  avgHr: number
  /** Highest heart rate the band saw in those minutes, whole bpm. */
  maxHr: number
  /** Minutes that counted. */
  minutes: number
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/**
 * Average and maximum heart rate between two moments (epoch ms, end not
 * included), or null when the band's rows cover less than half of the span.
 * A minute counts when it starts inside the span and the band was on the
 * wrist for at least 10 seconds of it; the average is the mean of those
 * minutes' `hr`, the maximum the highest of their `hrMax` (never below the
 * average, in case a row carries no maximum).
 */
export function bandHeartRate(rows: readonly HrMinute[] | undefined, from: number, to: number): BandHeartRate | null {
  if (!finite(from) || !finite(to) || to <= from) return null
  const spanMin = (to - from) / MINUTE_MS
  let sum = 0
  let count = 0
  let max = 0
  for (const row of rows ?? []) {
    if (!row || !finite(row.t) || row.t < from || row.t >= to) continue
    if (!finite(row.n) || row.n < MIN_WORN_SECONDS || !finite(row.hr) || row.hr <= 0) continue
    sum += row.hr
    count += 1
    if (finite(row.hrMax) && row.hrMax > max) max = row.hrMax
  }
  if (count === 0 || count < spanMin * MIN_COVERAGE) return null
  const avgHr = Math.round(sum / count)
  return { avgHr, maxHr: Math.max(Math.round(max), avgHr), minutes: count }
}

/** True for a finished workout that has no heart rate stored yet: the only kind the band's rows are added to. */
export function needsBandHeartRate(workout: Pick<Workout, 'endedAt' | 'avgHr'>): boolean {
  return workout.endedAt !== undefined && workout.avgHr === undefined
}

/**
 * The workout with the band's average and maximum heart rate and the energy
 * estimate worked out again with them. A workout still in progress, or one
 * that already holds a heart rate, comes back unchanged (the same object), so
 * applying this twice writes nothing the second time. A `kcal` that is not a
 * positive number keeps the stored estimate.
 */
export function addBandHeartRate(workout: Workout, heart: Pick<BandHeartRate, 'avgHr' | 'maxHr'>, kcal: number): Workout {
  if (!needsBandHeartRate(workout) || !finite(heart.avgHr) || heart.avgHr <= 0) return workout
  const maxHr = finite(heart.maxHr) ? Math.max(heart.maxHr, heart.avgHr) : heart.avgHr
  const next: Workout = { ...workout, avgHr: Math.round(heart.avgHr), maxHr: Math.round(maxHr) }
  if (finite(kcal) && kcal > 0) next.kcal = Math.round(kcal)
  return next
}
