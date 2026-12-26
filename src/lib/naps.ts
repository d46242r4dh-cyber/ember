import { useLiveQuery } from 'dexie-react-hooks'
import { formatDuration, fromISODate, isISODate, MINUTE_MS, addDays } from './dates'
import { db } from './db'
import { NAP_MAX_MIN } from './health/sleep'
import { NOT_NAP_PREFIX, putNap, recomputeHealth } from './health/store'
import type { ISODate, SleepSession } from './types'

/**
 * Naps. The band's records hold movement and heart rate, not what the person was
 * doing, so a nap is either found in them ("possible nap", health/sleep.ts) or
 * marked by the person: with the timer on Today, or by typing the times. A
 * marked nap is a SleepSession with method 'manual'; the health store measures
 * it again whenever the band brings more data for it.
 */

/** The nap going on now, kept until the person says they are awake. */
const RUNNING_KEY = 'nap:running'
export { NAP_MAX_MIN }

export type NapProblem = 'too-short' | 'too-long' | 'future' | 'overlap'

export const NAP_PROBLEM: Record<NapProblem, string> = {
  'too-short': 'The wake-up time has to be after the start.',
  'too-long': 'A nap can be up to 6 hours. Check the times.',
  future: 'That is still to come. Pick a time that has passed.',
  overlap: 'You already have a sleep logged at that time.',
}

export class NapError extends Error {
  constructor(readonly problem: NapProblem) {
    super(NAP_PROBLEM[problem])
  }
}

/** What is wrong with a nap's times, or null. */
export function napProblem(start: number, end: number, now: number): Exclude<NapProblem, 'overlap'> | null {
  if (!(end - start >= MINUTE_MS)) return 'too-short'
  if (end > now) return 'future'
  if (end - start > NAP_MAX_MIN * MINUTE_MS) return 'too-long'
  return null
}

/** The span two clock times ("14:05") name for a nap woken from on `date`; a start later than the end was the evening before. */
export function napSpan(date: ISODate, from: string, to: string): { start: number; end: number } | null {
  const at = (day: ISODate, clock: string): number | null => {
    const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(clock.trim())
    if (!match || !isISODate(day) || Number(match[1]) > 23 || Number(match[2]) > 59) return null
    const d = fromISODate(day)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(match[1]), Number(match[2])).getTime()
  }
  const end = at(date, to)
  const start = at(from > to ? addDays(date, -1) : date, from)
  return start === null || end === null ? null : { start, end }
}

/** "32 min", or "32 of 45 min" when the band saw the person awake for part of it. */
export function napLength(nap: Pick<SleepSession, 'asleepMin' | 'inBedMin'>): string {
  return nap.asleepMin < nap.inBedMin ? `${formatDuration(nap.asleepMin)} of ${formatDuration(nap.inBedMin)}` : formatDuration(nap.asleepMin)
}

/**
 * Save a nap with the person's times and bring the summaries up to date.
 * `replaces` is the nap being edited or confirmed. Rejects with a NapError when
 * the times cannot be a nap or fall in a sleep that is already there.
 */
export async function saveNap(start: number, end: number, replaces?: string, now: number = Date.now()): Promise<SleepSession> {
  const problem = napProblem(start, end, now)
  if (problem) throw new NapError(problem)
  const { nap, days } = await putNap(start, end, replaces)
  if (!nap) throw new NapError('overlap')
  await recomputeHealth(days, now)
  return (await db.sleeps.get(nap.id)) ?? nap
}

/**
 * Take a nap away: one the person marked, or a possible one that was no nap.
 * The band's data would show it again, so the span is remembered. Returns what
 * undoes it.
 */
export async function removeNap(nap: SleepSession, now: number = Date.now()): Promise<() => Promise<void>> {
  const key = `${NOT_NAP_PREFIX}${nap.start}`
  await db.transaction('rw', db.sleeps, db.kv, async () => {
    await db.sleeps.delete(nap.id)
    await db.kv.put({ key, value: { start: nap.start, end: nap.end } })
  })
  await recomputeHealth([nap.date], now)
  return async () => {
    await db.transaction('rw', db.sleeps, db.kv, async () => {
      await db.kv.delete(key)
      await db.sleeps.put(nap)
    })
    await recomputeHealth([nap.date])
  }
}

export async function startNap(now: number = Date.now()): Promise<void> {
  await db.kv.put({ key: RUNNING_KEY, value: now })
}

export async function stopNapTimer(): Promise<void> {
  await db.kv.delete(RUNNING_KEY)
}

/** When the nap going on now began; null when there is none, undefined while loading. */
export function useRunningNap(): number | null | undefined {
  return useLiveQuery(async () => {
    const value = (await db.kv.get(RUNNING_KEY))?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }, [])
}

/** The naps that ended on a day, oldest first. */
export function useNaps(date: ISODate): SleepSession[] | undefined {
  return useLiveQuery(async () => (await db.sleeps.where('date').equals(date).sortBy('start')).filter((s) => s.isNap), [date])
}

/** One nap; null when it is gone, undefined while loading. */
export function useNap(id: string | undefined): SleepSession | null | undefined {
  return useLiveQuery(async () => (id === undefined ? null : ((await db.sleeps.get(id)) ?? null)), [id])
}

/** "14:05" for a moment, as a time input takes it. */
export function clockOf(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

