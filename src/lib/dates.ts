import type { ISODate } from './types'

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

const pad = (n: number) => String(n).padStart(2, '0')

/** Local calendar day of a moment. */
export function toISODate(d: Date | number): ISODate {
  const date = typeof d === 'number' ? new Date(d) : d
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Local midnight at the start of the given day. */
export function fromISODate(s: ISODate): Date {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1)
}

export function isISODate(s: unknown): s is ISODate {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  return toISODate(fromISODate(s)) === s
}

export function todayISO(now: number = Date.now()): ISODate {
  return toISODate(now)
}

/** Calendar-day arithmetic that is safe across daylight-saving changes. */
export function addDays(s: ISODate, n: number): ISODate {
  const d = fromISODate(s)
  return toISODate(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n))
}

/** Whole calendar days from a to b (positive when b is later). */
export function diffDays(a: ISODate, b: ISODate): number {
  const da = fromISODate(a)
  const db = fromISODate(b)
  const ua = Date.UTC(da.getFullYear(), da.getMonth(), da.getDate())
  const ub = Date.UTC(db.getFullYear(), db.getMonth(), db.getDate())
  return Math.round((ub - ua) / DAY_MS)
}

export function startOfDayMs(s: ISODate): number {
  return fromISODate(s).getTime()
}

export function endOfDayMs(s: ISODate): number {
  return fromISODate(addDays(s, 1)).getTime()
}

/** Inclusive list of days from a to b. */
export function dayRange(a: ISODate, b: ISODate): ISODate[] {
  const n = diffDays(a, b)
  if (n < 0) return []
  return Array.from({ length: n + 1 }, (_, i) => addDays(a, i))
}

/** Monday of the week containing the day. */
export function weekStart(s: ISODate): ISODate {
  const d = fromISODate(s)
  const dow = (d.getDay() + 6) % 7
  return addDays(s, -dow)
}

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const dayFmtLong = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
const monthDayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

/** "Today", "Yesterday", "Tomorrow" or "Fri, 18 Dec". */
export function formatDay(s: ISODate, today: ISODate = todayISO()): string {
  const n = diffDays(today, s)
  if (n === 0) return 'Today'
  if (n === -1) return 'Yesterday'
  if (n === 1) return 'Tomorrow'
  return dayFmt.format(fromISODate(s))
}

/** "Today", "Yesterday", "5 days ago", then the date once it is more than two months back. */
export function formatDaysAgo(s: ISODate, today: ISODate = todayISO()): string {
  const n = diffDays(s, today)
  if (n <= 0) return formatDay(s, today)
  if (n === 1) return 'Yesterday'
  if (n <= 60) return `${n} days ago`
  return monthDayFmt.format(fromISODate(s))
}

export function formatDayLong(s: ISODate): string {
  return dayFmtLong.format(fromISODate(s))
}

export function formatMonthDay(s: ISODate): string {
  return monthDayFmt.format(fromISODate(s))
}

export function formatTime(ms: number): string {
  return timeFmt.format(new Date(ms))
}

/** 95 -> "1 h 35 min", 40 -> "40 min" */
export function formatDuration(totalMin: number): string {
  const m = Math.max(0, Math.round(totalMin))
  const h = Math.floor(m / 60)
  const rest = m % 60
  if (h === 0) return `${rest} min`
  if (rest === 0) return `${h} h`
  return `${h} h ${rest} min`
}

/** 125 -> "2:05" */
export function formatClock(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`
}

export function ageFromBirthYear(birthYear: number, now: number = Date.now()): number {
  return new Date(now).getFullYear() - birthYear
}
