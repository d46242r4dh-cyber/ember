import { diffDays, isISODate } from '../dates'
import type { ISODate } from '../types'

export interface Streak {
  /** Length of the run that is still alive today; 0 when it has lapsed. */
  current: number
  /** Longest run ever, the current one included. */
  best: number
}

/**
 * Runs of days that are at most `maxGapDays` apart. `current` is the run that
 * ends within `maxGapDays` of today; both numbers count days with an entry,
 * not the calendar days spanned. Days after today and malformed dates are ignored.
 */
export function streakWithGap(days: readonly ISODate[], today: ISODate, maxGapDays: number): Streak {
  if (!isISODate(today)) return { current: 0, best: 0 }
  const gap = Number.isFinite(maxGapDays) ? Math.max(1, Math.floor(maxGapDays)) : 1
  const sorted = [...new Set(days)].filter((d) => isISODate(d) && d <= today).sort()
  let best = 0
  let run = 0
  let previous: ISODate | undefined
  for (const day of sorted) {
    run = previous !== undefined && diffDays(previous, day) <= gap ? run + 1 : 1
    best = Math.max(best, run)
    previous = day
  }
  const alive = previous !== undefined && diffDays(previous, today) <= gap
  return { current: alive ? run : 0, best }
}

/**
 * Meal-logging streak. `days` are the days with at least one meal, in any
 * order. A run is days in a row; it is still alive when today has nothing yet
 * but yesterday does, because today is not over.
 */
export function loggingStreak(days: readonly ISODate[], today: ISODate): Streak {
  return streakWithGap(days, today, 1)
}

/**
 * Weigh-in streak, with a two-day grace period: the run is alive while the
 * last weigh-in was today, yesterday or the day before, and by the same rule
 * one skipped day inside a run does not break it (otherwise the grace would
 * only postpone the reset). Counts weigh-in days.
 */
export function weighInStreak(days: readonly ISODate[], today: ISODate): Streak {
  return streakWithGap(days, today, 2)
}
