import { useLiveQuery } from 'dexie-react-hooks'
import { db } from './db'
import { addDays, dayRange, isISODate, startOfDayMs } from './dates'
import { DEFAULT_SETTINGS, type DailyHealth, type ISODate } from './types'
import { formatNumber } from './units'

/**
 * Steps per calendar day. The band counts them (DailyHealth.steps, made from its
 * downloaded records); a count the person types in, such as the one from their
 * phone, stands in for the band's on that day until it is removed.
 *
 * Typed counts are kv rows of their own, one per day ("steps:day:2026-12-22"),
 * so that backups carry them and merge them day by day.
 */

export const STEP_GOAL = { min: 1000, max: 50_000, step: 500 } as const
/** More than anyone walks in a day: a typing slip. */
export const STEPS_MAX = 200_000

const DAY_PREFIX = 'steps:day:'

export interface TypedSteps {
  steps: number
  /** When it was typed in, epoch ms. */
  at: number
}

export interface DaySteps {
  date: ISODate
  /** The day's count; null when there is none. */
  steps: number | null
  source: 'band' | 'typed' | null
  /** What the band counted, whichever count is shown. */
  band: number | null
}

/** A whole step count from 0 to STEPS_MAX, or null when the number is not one. */
export function validSteps(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > STEPS_MAX) return null
  return Math.round(value)
}

/** The goal in force: the stored one inside the allowed range, or the default when it is unusable. */
export function stepGoalOf(stored: unknown): number {
  if (typeof stored !== 'number' || !Number.isFinite(stored) || stored <= 0) return DEFAULT_SETTINGS.stepGoal
  return Math.min(STEP_GOAL.max, Math.max(STEP_GOAL.min, Math.round(stored)))
}

/** One entry per day from `from` to `to`, typed counts before the band's. */
export function stepsByDay(from: ISODate, to: ISODate, daily: readonly Pick<DailyHealth, 'date' | 'steps'>[], typed: ReadonlyMap<ISODate, number>): DaySteps[] {
  const counted = new Map(daily.map((row) => [row.date, validSteps(row.steps)]))
  return dayRange(from, to).map((date) => {
    const band = counted.get(date) ?? null
    const own = typed.get(date)
    if (own !== undefined) return { date, steps: own, source: 'typed', band }
    return { date, steps: band, source: band === null ? null : 'band', band }
  })
}

/** Mean of the days that have a count, or null when none has. A day in progress is left out by not passing it. */
export function averageSteps(days: readonly DaySteps[]): number | null {
  const known = days.filter((d) => d.steps !== null)
  if (known.length === 0) return null
  return Math.round(known.reduce((sum, d) => sum + (d.steps ?? 0), 0) / known.length)
}

/** Where a day's count comes from, in a line. `until`: the time the band has counted up to today, in words. */
export function stepsSourceLine(day: DaySteps, isToday: boolean, until: string | null): string {
  if (day.source === 'typed') {
    const band = day.band === null ? '' : ` Your band counted ${formatNumber(day.band)}.`
    return isToday ? `You typed this in, so later steps are not added to it.${band}` : `You typed this in.${band}`
  }
  // Told apart from a quiet day: the count is not proven on every band.
  if (day.steps === 0) return `Your band reports no steps${isToday ? ' so far today' : ' for this day'}. If you walked with it on, its count may not work: type your steps in below.`
  if (day.source === 'band') return isToday && until !== null ? `Counted by your band, up to ${until}.` : 'Counted by your band.'
  return isToday ? 'No count yet. It comes in when your band downloads.' : 'No count for this day.'
}

export async function loadSteps(from: ISODate, to: ISODate): Promise<DaySteps[]> {
  const [daily, rows] = await Promise.all([
    db.dailyHealth.where('date').between(from, to, true, true).toArray(),
    db.kv.where('key').between(DAY_PREFIX + from, DAY_PREFIX + to, true, true).toArray(),
  ])
  const typed = new Map<ISODate, number>()
  for (const row of rows) {
    const date = row.key.slice(DAY_PREFIX.length)
    const steps = validSteps((row.value as Partial<TypedSteps> | null)?.steps)
    if (isISODate(date) && steps !== null) typed.set(date, steps)
  }
  return stepsByDay(from, to, daily, typed)
}

/** Live steps per day, oldest first; undefined while loading. */
export function useSteps(from: ISODate, to: ISODate): DaySteps[] | undefined {
  return useLiveQuery(() => loadSteps(from, to), [from, to])
}

/** The last minute of a day the band has counted steps for, epoch ms; null when it has none, undefined while loading. */
export function useBandCountedUntil(date: ISODate): number | null | undefined {
  return useLiveQuery(async () => {
    const rows = await db.hrMinutes.where('t').between(startOfDayMs(date), startOfDayMs(addDays(date, 1)), true, false).toArray()
    let last: number | null = null
    for (const row of rows) if (row.steps !== undefined) last = Math.max(last ?? 0, row.t)
    return last
  }, [date])
}

/** Keep a typed count for a day. Rejects with a RangeError when it is not a possible count. */
export async function saveTypedSteps(date: ISODate, steps: number, now: number = Date.now()): Promise<void> {
  const value = validSteps(steps)
  if (value === null || !isISODate(date)) throw new RangeError('not a step count')
  await db.kv.put({ key: DAY_PREFIX + date, value: { steps: value, at: now } satisfies TypedSteps })
}

/** Go back to the band's count for a day. Returns what was typed, for Undo. */
export async function removeTypedSteps(date: ISODate): Promise<number | null> {
  const row = await db.kv.get(DAY_PREFIX + date)
  await db.kv.delete(DAY_PREFIX + date)
  return validSteps((row?.value as Partial<TypedSteps> | null | undefined)?.steps)
}
