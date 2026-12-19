import { describe, expect, it } from 'vitest'
import {
  DAILY_REARM_GAP_MS,
  MAX_ALARM_LEAD_MS,
  MIN_ALARM_LEAD_MS,
  dailyRearmFrom,
  dayWord,
  deviceZone,
  localClockText,
  localDayText,
  nextWakeInstant,
  parseWakeTime,
  wakeTimeOf,
  wakeTimeText,
  wakeWords,
} from './alarmtime'
import type { TimeZoneLike } from './alarmtime'

/** A real time zone from the platform's time-zone data, independent of the machine running the tests. */
function zone(timeZone: string): TimeZoneLike {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })
  // Every real clock change happens on a quarter hour, so the offset is the same within one.
  const cache = new Map<number, number>()
  return {
    offsetMinutes(utcMs) {
      const quarter = Math.floor(utcMs / 900_000)
      const known = cache.get(quarter)
      if (known !== undefined) return known
      const at = quarter * 900_000
      const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((p) => [p.type, Number(p.value)]))
      const wall = Date.UTC(parts.year ?? 0, (parts.month ?? 1) - 1, parts.day ?? 1, parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0)
      const offset = Math.round((wall - at) / 60_000)
      cache.set(quarter, offset)
      return offset
    },
  }
}

const fixed = (minutes: number): TimeZoneLike => ({ offsetMinutes: () => minutes })

/**
 * A time as this device writes it in the named zone, worked out apart from the code under test
 * (the platform's own formatter with the real zone): "6:30 AM" in en-US, "06:30" in en-GB.
 */
const shown = (ms: number, timeZone: string) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(ms)
/** The tests run in en-US unless the machine says otherwise; the owner's format is checked word for word there. */
const EN_US = new Intl.DateTimeFormat().resolvedOptions().locale === 'en-US'
const DENVER = zone('America/Denver')
const NEW_YORK = zone('America/New_York')
const LONDON = zone('Europe/London')
const LORD_HOWE = zone('Australia/Lord_Howe')
const Z = (iso: string) => Date.parse(iso)

describe('the next time the local clock reads the wake time', () => {
  it('turns 06:30 at UTC-7 into 13:30Z, the instant the band is given', () => {
    // 2026-12-19 20:00 in Denver (UTC-7 in winter)
    const now = Z('2026-12-20T03:00:00Z')
    const wake = nextWakeInstant('06:30', now, DENVER)
    expect(wake).toBe(Z('2026-12-20T13:30:00Z'))
    expect(wake).toBe(1797773400 * 1000)
    expect(nextWakeInstant('06:30', now, fixed(-420))).toBe(wake)
    expect(wakeWords(wake ?? 0, now, DENVER)).toBe(`${shown(wake ?? 0, 'America/Denver')} tomorrow`)
    expect(localClockText(Z('2026-12-21T01:05:00Z'), DENVER)).toBe(shown(Z('2026-12-21T01:05:00Z'), 'America/Denver'))
    expect(wakeTimeOf(wake ?? 0, DENVER)).toBe('06:30')
    // the same wake time in New York is two hours earlier in UTC
    expect(nextWakeInstant('06:30', now, NEW_YORK)).toBe(Z('2026-12-20T11:30:00Z'))
  })

  it('keeps a time later today, and rolls one that has passed or is under 2 minutes away to tomorrow', () => {
    const tz = fixed(-420)
    const at = (local: string) => Z(`${local}-07:00`)
    expect(nextWakeInstant('06:30', at('2026-12-20T05:00:00'), tz)).toBe(at('2026-12-20T06:30:00'))
    expect(dayWord(at('2026-12-20T06:30:00'), at('2026-12-20T05:00:00'), tz)).toBe('today')
    // exactly 2 minutes ahead is allowed; 1 minute 59 is not
    expect(nextWakeInstant('06:30', at('2026-12-20T06:28:00'), tz)).toBe(at('2026-12-20T06:30:00'))
    expect(nextWakeInstant('06:30', at('2026-12-20T06:28:01'), tz)).toBe(at('2026-12-21T06:30:00'))
    expect(nextWakeInstant('06:30', at('2026-12-20T06:30:00'), tz)).toBe(at('2026-12-21T06:30:00'))
    expect(nextWakeInstant('06:30', at('2026-12-20T09:00:00'), tz)).toBe(at('2026-12-21T06:30:00'))
  })

  it('handles midnight on both sides', () => {
    const tz = fixed(-420)
    const at = (local: string) => Z(`${local}-07:00`)
    expect(nextWakeInstant('00:00', at('2026-12-20T23:30:00'), tz)).toBe(at('2026-12-21T00:00:00'))
    expect(wakeWords(at('2026-12-21T00:00:00'), at('2026-12-20T23:30:00'), tz)).toBe(`${shown(at('2026-12-21T00:00:00'), 'Etc/GMT+7')} tomorrow`)
    // one minute before midnight: midnight is too close, so the one after
    const late = at('2026-12-20T23:59:00')
    expect(nextWakeInstant('00:00', late, tz)).toBe(at('2026-12-22T00:00:00'))
    expect(dayWord(at('2026-12-22T00:00:00'), late, tz)).toBe('the day after tomorrow')
    expect(nextWakeInstant('23:59', at('2026-12-20T00:01:00'), tz)).toBe(at('2026-12-20T23:59:00'))
    // the year turns over
    expect(nextWakeInstant('06:30', at('2026-12-31T22:00:00'), tz)).toBe(at('2027-01-01T06:30:00'))
  })

  it('puts 02:30 on the night the clocks go forward just after the gap, at 03:30 new time', () => {
    // New York, 2027-03-14: 02:00 EST becomes 03:00 EDT, so 02:30 never happens.
    const now = Z('2027-03-14T03:00:00Z') // 22:00 EST the evening before
    const wake = nextWakeInstant('02:30', now, NEW_YORK)
    expect(wake).toBe(Z('2027-03-14T07:30:00Z'))
    expect(localClockText(wake ?? 0, NEW_YORK)).toBe(shown(Z('2027-03-14T07:30:00Z'), 'America/New_York'))
    // the same instant JavaScript's Date gives such a time
    expect(wake).toBe(Z('2027-03-14T02:30:00-05:00'))
    // a time after the gap uses the new offset: 06:30 EDT is 10:30Z, 7.5 hours away
    expect(nextWakeInstant('06:30', now, NEW_YORK)).toBe(Z('2027-03-14T10:30:00Z'))
    // and the day after is an ordinary EDT day
    expect(nextWakeInstant('02:30', Z('2027-03-14T12:00:00Z'), NEW_YORK)).toBe(Z('2027-03-15T06:30:00Z'))
    // London, 2027-03-28: 01:00 GMT becomes 02:00 BST
    expect(nextWakeInstant('01:30', Z('2027-03-27T22:00:00Z'), LONDON)).toBe(Z('2027-03-28T01:30:00Z'))
    expect(localClockText(Z('2027-03-28T01:30:00Z'), LONDON)).toBe(shown(Z('2027-03-28T01:30:00Z'), 'Europe/London'))
  })

  it('takes the first 01:30 on the night the clocks go back, and the second one only once the first has passed', () => {
    // New York, 2027-11-07: 02:00 EDT becomes 01:00 EST, so 01:30 happens twice.
    const evening = Z('2027-11-07T02:00:00Z') // 22:00 EDT the evening before
    expect(nextWakeInstant('01:30', evening, NEW_YORK)).toBe(Z('2027-11-07T05:30:00Z'))
    // 01:45 EDT: the second 01:30 (EST) is 45 minutes ahead
    expect(nextWakeInstant('01:30', Z('2027-11-07T05:45:00Z'), NEW_YORK)).toBe(Z('2027-11-07T06:30:00Z'))
    // a time after the change uses the new offset: 06:30 EST is 11:30Z, 9.5 hours away
    expect(nextWakeInstant('06:30', evening, NEW_YORK)).toBe(Z('2027-11-07T11:30:00Z'))
  })

  it('always lands at least 2 minutes and at most 26 hours ahead, in every zone through a year and minute by minute around clock changes', () => {
    const check = (tz: TimeZoneLike, now: number, hhmm: string) => {
      const wake = nextWakeInstant(hhmm, now, tz)
      expect(wake, `${hhmm} from ${new Date(now).toISOString()}`).not.toBeNull()
      const lead = (wake ?? 0) - now
      expect(lead).toBeGreaterThanOrEqual(MIN_ALARM_LEAD_MS)
      expect(lead).toBeLessThanOrEqual(MAX_ALARM_LEAD_MS)
      expect((wake ?? 0) % 60_000).toBe(0)
    }
    const zones = [DENVER, NEW_YORK, LONDON, LORD_HOWE, zone('Asia/Kolkata'), zone('Pacific/Chatham'), fixed(14 * 60), fixed(-12 * 60)]
    for (const tz of zones) {
      for (let now = Z('2027-01-01T00:00:00Z'); now < Z('2028-01-01T00:00:00Z'); now += 7 * 3_600_000 + 13 * 60_000) {
        for (const hhmm of ['00:00', '01:30', '02:30', '06:30', '23:59']) check(tz, now, hhmm)
      }
    }
    // Every 7 minutes for a day and a half either side of both New York clock changes of 2027.
    for (const change of [Z('2027-03-14T07:00:00Z'), Z('2027-11-07T06:00:00Z')]) {
      for (let now = change - 30 * 3_600_000; now < change + 30 * 3_600_000; now += 7 * 60_000) {
        for (const hhmm of ['00:00', '00:30', '01:00', '01:30', '02:00', '02:30', '03:00', '06:30', '23:59']) check(NEW_YORK, now, hhmm)
      }
    }
  })

  it('writes times and days the way this device does, in the zone it is given', () => {
    for (const [timeZone, tz] of [
      ['America/Denver', DENVER],
      ['America/New_York', NEW_YORK],
      ['Europe/London', LONDON],
      ['Australia/Lord_Howe', LORD_HOWE],
    ] as const) {
      for (let at = Z('2027-01-01T00:07:00Z'); at < Z('2028-01-01T00:00:00Z'); at += 3 * 86_400_000 + 5 * 3_600_000 + 11 * 60_000) {
        expect(localClockText(at, tz), `${timeZone} ${new Date(at).toISOString()}`).toBe(shown(at, timeZone))
        expect(localDayText(at, tz)).toBe(new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone }).format(at))
      }
    }
    // A wake time the person typed, as this device writes a time of day.
    expect(wakeTimeText('06:30')).toBe(shown(Z('2026-12-20T06:30:00Z'), 'UTC'))
    expect(wakeTimeText('18:45')).toBe(shown(Z('2026-12-20T18:45:00Z'), 'UTC'))
    expect(wakeTimeText('soon')).toBe('soon')
  })

  it.runIf(EN_US)("writes 12-hour times with AM and PM, as the owner's iPhone does", () => {
    const now = Z('2026-12-20T03:00:00Z') // 2026-12-19 20:00 in Denver
    expect(wakeWords(Z('2026-12-20T13:30:00Z'), now, DENVER)).toBe('6:30 AM tomorrow')
    expect(localClockText(Z('2026-12-21T01:05:00Z'), DENVER)).toBe('6:05 PM')
    expect(wakeWords(Z('2026-12-20T07:00:00Z'), now, DENVER)).toBe('12:00 AM tomorrow')
    expect(localClockText(Z('2026-12-20T19:00:00Z'), DENVER)).toBe('12:00 PM')
    expect(localDayText(Z('2026-12-20T13:30:00Z'), DENVER)).toBe('Sun, Dec 20')
    expect(wakeTimeText('06:30')).toBe('6:30 AM')
    expect(wakeTimeText('18:45')).toBe('6:45 PM')
    expect(wakeTimeText('00:00')).toBe('12:00 AM')
  })

  it('reads only a 24-hour HH:MM', () => {
    expect(parseWakeTime('06:30')).toEqual({ hour: 6, minute: 30 })
    expect(parseWakeTime('00:00')).toEqual({ hour: 0, minute: 0 })
    expect(parseWakeTime('23:59')).toEqual({ hour: 23, minute: 59 })
    for (const bad of ['6:30', '24:00', '12:60', '06:30:00', '', 'soon', ' 06:30', '06-30']) {
      expect(parseWakeTime(bad), bad).toBeNull()
      expect(nextWakeInstant(bad, Z('2026-12-20T03:00:00Z'))).toBeNull()
    }
    expect(nextWakeInstant('06:30', Number.NaN)).toBeNull()
  })

  it('uses the phone\'s own zone by default', () => {
    const now = Date.now()
    const wake = nextWakeInstant('06:30', now) ?? 0
    expect(wakeTimeOf(wake)).toBe('06:30')
    expect(wakeTimeOf(wake, deviceZone)).toBe('06:30')
  })
})

describe('where the daily re-arm looks for the next wake time', () => {
  const HOUR = 3_600_000
  /** What the re-arm arms: the next wake time from where dailyRearmFrom says to look, or null. */
  const rearm = (hhmm: string, now: number, armedAt: number | null, tz: TimeZoneLike): number | null => {
    const from = dailyRearmFrom(now, armedAt)
    return from === null ? null : nextWakeInstant(hhmm, from, tz)
  }

  it('arms the next one when nothing was armed, or the last one is long past', () => {
    const now = Z('2026-12-20T03:00:00Z')
    expect(dailyRearmFrom(now, null)).toBe(now)
    expect(dailyRearmFrom(now, now - DAILY_REARM_GAP_MS)).toBe(now)
    expect(rearm('06:30', now, null, DENVER)).toBe(Z('2026-12-20T13:30:00Z'))
  })

  it('arms an alarm that is still ahead again for the same instant, and leaves one under 2 minutes away alone', () => {
    const armed = Z('2026-12-20T13:30:00Z')
    expect(rearm('06:30', armed - 8 * HOUR, armed, DENVER)).toBe(armed)
    expect(rearm('06:30', armed - MIN_ALARM_LEAD_MS, armed, DENVER)).toBe(armed)
    // Arming the next one now would replace it with tomorrow's just before it goes off.
    expect(dailyRearmFrom(armed - MIN_ALARM_LEAD_MS + 1, armed)).toBeNull()
    expect(dailyRearmFrom(armed - 1, armed)).toBeNull()
  })

  it("arms the next day's after one that went off, never a second one the same day", () => {
    const armed = Z('2026-12-20T13:30:00Z')
    for (const after of [1, 60_000, 2 * HOUR, 19 * HOUR]) {
      expect(rearm('06:30', armed + after, armed, DENVER)).toBe(armed + 24 * HOUR)
    }
  })

  it('arms the first morning in the new time zone after flying east, and never a second alarm the same morning after flying west', () => {
    // A daily 06:30 rang in Denver at 13:30 UTC; the phone is now in London, 7 hours east.
    const rang = Z('2026-12-20T13:30:00Z')
    const londonEvening = Z('2026-12-20T22:00:00Z')
    const londonMorning = Z('2026-12-21T06:30:00Z')
    expect(rearm('06:30', londonEvening, rang, LONDON)).toBe(londonMorning)
    expect(londonMorning - londonEvening).toBeLessThanOrEqual(MAX_ALARM_LEAD_MS)
    // Tokyo, 16 hours east: the next 06:30 there is 8 hours after the ring, too soon to count as the next day's.
    // That case still asks the person to set the alarm again (the one after is more than 26 hours ahead).
    expect(rearm('06:30', Z('2026-12-20T14:00:00Z'), rang, zone('Asia/Tokyo'))).toBe(Z('2026-12-21T21:30:00Z'))
    // Honolulu, 3 hours west: 06:30 there comes 3 hours after the ring; it is skipped for the next day's.
    const honolulu = zone('Pacific/Honolulu')
    expect(rearm('06:30', Z('2026-12-20T14:00:00Z'), rang, honolulu)).toBe(Z('2026-12-21T16:30:00Z'))
  })

  it('rings once on the night the clocks go back, at the first 01:30', () => {
    // New York, 2027-11-07: the first 01:30 (EDT) went off; at 01:45 EDT the second 01:30 (EST) is 45 minutes ahead.
    const first = Z('2027-11-07T05:30:00Z')
    const now = Z('2027-11-07T05:45:00Z')
    expect(nextWakeInstant('01:30', now, NEW_YORK)).toBe(Z('2027-11-07T06:30:00Z'))
    // The re-arm skips it: the next one is 01:30 EST the next night, 25 hours after the first.
    expect(rearm('01:30', now, first, NEW_YORK)).toBe(Z('2027-11-08T06:30:00Z'))
  })

  it('arms the 02:30 that the clocks skip at 03:30 new time, and the next night at 02:30 again', () => {
    // New York, 2027-03-14: 02:00 EST becomes 03:00 EDT.
    const skipped = Z('2027-03-14T07:30:00Z')
    expect(rearm('02:30', Z('2027-03-14T03:00:00Z'), null, NEW_YORK)).toBe(skipped)
    expect(localClockText(skipped, NEW_YORK)).toBe(shown(skipped, 'America/New_York'))
    expect(rearm('02:30', skipped + 30 * 60_000, skipped, NEW_YORK)).toBe(Z('2027-03-15T06:30:00Z'))
  })

  it('always lands at least 2 minutes and at most 26 hours ahead after the last alarm, around both clock changes', () => {
    for (const change of [Z('2027-03-14T07:00:00Z'), Z('2027-11-07T06:00:00Z')]) {
      for (let now = change - 30 * HOUR; now < change + 30 * HOUR; now += 37 * 60_000) {
        for (const hhmm of ['00:30', '01:30', '02:30', '06:30']) {
          // The alarm armed last time went off a while ago (or is still ahead): whatever comes next is within limits.
          for (const lastAgo of [-3 * HOUR, 5 * 60_000, 3 * HOUR, 21 * HOUR]) {
            const armed = nextWakeInstant(hhmm, now - lastAgo - 24 * HOUR, NEW_YORK)
            const next = rearm(hhmm, now, armed, NEW_YORK)
            if (next === null) continue
            expect(next - now).toBeGreaterThanOrEqual(MIN_ALARM_LEAD_MS)
            expect(next - now).toBeLessThanOrEqual(MAX_ALARM_LEAD_MS)
            if (armed !== null && armed <= now) expect(next - armed).toBeGreaterThanOrEqual(DAILY_REARM_GAP_MS)
          }
        }
      }
    }
  })
})
