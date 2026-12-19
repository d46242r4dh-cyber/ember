/**
 * When the band's alarm should go off: the next time the phone's local clock reads the wake
 * time the person chose. Pure arithmetic, no band and no browser API beyond the time zone and
 * the device's way of writing times.
 *
 * The band stores an absolute instant (UTC unix seconds), not a wall-clock time, so the local
 * time is turned into an instant here, in the phone's own time zone, on the day it falls:
 *  - a wake time that has passed today, or is less than 2 minutes away, rolls to the next day;
 *  - on the night the clocks go forward, a wake time inside the skipped hour (02:30 when 02:00
 *    jumps to 03:00) is read with the offset before the change, so it lands just after the gap
 *    (03:30 new time), the same instant JavaScript's Date gives such a time;
 *  - on the night the clocks go back, a wake time that happens twice (01:30) is the first one
 *    still ahead;
 *  - the result is always at least 2 minutes and at most 26 hours ahead.
 *
 * 'HH:MM' (24-hour) is only how a wake time is kept and what the time field holds. Every time a
 * screen shows is written the way this device writes times, as the rest of Ember does
 * (formatTime): "6:30 AM" on an iPhone set to US English, "06:30" where the 24-hour clock is used.
 */

/** A time zone as this module needs it: the offset from UTC at an instant. */
export interface TimeZoneLike {
  /** Minutes to add to UTC to get local time at `utcMs` (UTC-7 is -420). */
  offsetMinutes(utcMs: number): number
}

/** The phone's own time zone. */
export const deviceZone: TimeZoneLike = {
  offsetMinutes: (utcMs) => -new Date(utcMs).getTimezoneOffset(),
}

/** An alarm is never armed less than 2 minutes ahead. */
export const MIN_ALARM_LEAD_MS = 2 * 60_000
/** An alarm is never armed more than 26 hours ahead (a day, plus a clock change, plus slack). */
export const MAX_ALARM_LEAD_MS = 26 * 3_600_000

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

/** Reads a wake time 'HH:MM' (24-hour, 00:00 to 23:59). Returns null for anything else. */
export function parseWakeTime(text: string): { hour: number; minute: number } | null {
  if (typeof text !== 'string') return null
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text)
  if (!match) return null
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

/**
 * The instants at which the local clock reads `wallMs` (a wall-clock time written as if it were
 * UTC), earliest first: one on most days, two when the clocks go back, and when the clocks go
 * forward past it the instant the offset before the change gives (just after the gap).
 */
function instantsOf(wallMs: number, zone: TimeZoneLike): number[] {
  // The true instant is within 14 hours of the wall time (no zone is further from UTC), so the
  // offsets a day and a half either side are those before and after any clock change near it.
  const before = zone.offsetMinutes(wallMs - 36 * HOUR_MS)
  const after = zone.offsetMinutes(wallMs + 36 * HOUR_MS)
  const valid: number[] = []
  for (const offset of before === after ? [before] : [before, after]) {
    const instant = wallMs - offset * MINUTE_MS
    if (zone.offsetMinutes(instant) === offset) valid.push(instant)
  }
  if (valid.length === 0) valid.push(wallMs - before * MINUTE_MS)
  return valid.sort((a, b) => a - b)
}

/** The local calendar date at an instant, as UTC fields of a pretend-UTC date. */
function localDate(utcMs: number, zone: TimeZoneLike): Date {
  return new Date(utcMs + zone.offsetMinutes(utcMs) * MINUTE_MS)
}

/**
 * The next instant (unix milliseconds, a whole minute) at least 2 minutes after `nowMs` at
 * which the local clock of `zone` reads `hhmm`. Null when `hhmm` is not a valid 'HH:MM' or the
 * result would not be within 26 hours (which only a broken time zone can cause).
 */
export function nextWakeInstant(hhmm: string, nowMs: number, zone: TimeZoneLike = deviceZone): number | null {
  const wake = parseWakeTime(hhmm)
  if (!wake || !Number.isFinite(nowMs)) return null
  const today = localDate(nowMs, zone)
  for (let day = 0; day <= 2; day++) {
    const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, wake.hour, wake.minute)
    for (const instant of instantsOf(wall, zone)) {
      if (instant - nowMs < MIN_ALARM_LEAD_MS) continue
      return instant - nowMs <= MAX_ALARM_LEAD_MS ? instant : null
    }
  }
  return null
}

// The device's own way of writing a time and a day (Intl with the device's language, as formatTime
// and formatDay in src/lib/dates.ts), read in UTC: the instants given to them are local wall-clock
// times written as if they were UTC (localDate), so any TimeZoneLike can be shown.
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })

/** The local clock time at an instant, as this device writes times: '6:30 AM' and '6:05 PM' in US English, '06:30' and '18:05' with a 24-hour clock. */
export function localClockText(instantMs: number, zone: TimeZoneLike = deviceZone): string {
  return clockFormat.format(localDate(instantMs, zone))
}

/** The local day of an instant, as this device writes a short date: 'Sun, Dec 20' in US English, 'Sun 20 Dec' in British English. */
export function localDayText(instantMs: number, zone: TimeZoneLike = deviceZone): string {
  return dayFormat.format(localDate(instantMs, zone))
}

/** A wake time kept as 'HH:MM' (24-hour), as this device writes times: '18:45' is '6:45 PM' in US English. Anything else is returned as it is. */
export function wakeTimeText(hhmm: string): string {
  const wake = parseWakeTime(hhmm)
  return wake ? clockFormat.format(Date.UTC(2000, 0, 1, wake.hour, wake.minute)) : hhmm
}

/** The local wake time of an instant as 'HH:MM', the form the person's choice is kept in. */
export function wakeTimeOf(instantMs: number, zone: TimeZoneLike = deviceZone): string {
  const local = localDate(instantMs, zone)
  return `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`
}

/** 'today', 'tomorrow' or 'the day after tomorrow' for an instant seen from `nowMs`, by local date; null otherwise. */
export function dayWord(instantMs: number, nowMs: number, zone: TimeZoneLike = deviceZone): string | null {
  const a = localDate(nowMs, zone)
  const b = localDate(instantMs, zone)
  const days = Math.round(
    (Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate()) - Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate())) / (24 * HOUR_MS),
  )
  if (days === 0) return 'today'
  if (days === 1) return 'tomorrow'
  if (days === 2) return 'the day after tomorrow'
  return null
}

/**
 * A daily alarm is not armed again within this long after the instant it was last armed for, so
 * the night the clocks go back (two 01:30s, an hour apart) it rings once, and so does a morning
 * after flying a few hours west; the next one is the next day's. Short enough that after flying
 * up to 12 hours east, the first morning in the new time zone, which comes 12 to 24 hours after
 * the last alarm, is armed (a longer gap would skip it, and the one after is too far ahead to arm).
 */
export const DAILY_REARM_GAP_MS = 12 * HOUR_MS

/**
 * Where the automatic daily re-arm starts looking for the next wake time (unix ms, to pass as
 * setAlarm's notBefore), or null when it must leave the band alone. `armedAt` is the instant of
 * the last alarm the band took or may have taken, or null.
 *  - Still ahead but less than 2 minutes away: null. Arming the next one would replace it with
 *    tomorrow's just before it goes off.
 *  - Passed less than 12 hours ago: 12 hours after it (the next day's, never a second one the
 *    same night).
 *  - Otherwise: now. An alarm still ahead is then normally armed again for the same instant.
 */
export function dailyRearmFrom(nowMs: number, armedAt: number | null): number | null {
  if (armedAt === null || !Number.isFinite(armedAt)) return nowMs
  if (armedAt > nowMs) return armedAt - nowMs < MIN_ALARM_LEAD_MS ? null : nowMs
  return nowMs - armedAt < DAILY_REARM_GAP_MS ? armedAt + DAILY_REARM_GAP_MS : nowMs
}

/** "6:30 AM tomorrow": the wake instant in the words the alarm sentences use. */
export function wakeWords(instantMs: number, nowMs: number, zone: TimeZoneLike = deviceZone): string {
  const day = dayWord(instantMs, nowMs, zone)
  return day ? `${localClockText(instantMs, zone)} ${day}` : localClockText(instantMs, zone)
}
