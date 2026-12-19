// Daylight-saving behaviour, checked in a zone that has it. The zone must be set before any
// date is made; vitest runs each test file in its own process, so other files are unaffected.
process.env.TZ = 'America/New_York'

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../db'
import { addDays, HOUR_MS, MINUTE_MS } from '../dates'
import type { ISODate, Profile } from '../types'
import { detectNight, nightWindow } from './sleep'
import { sleepConsistency } from './sleepscore'
import { localTimeMs } from './stats'
import { ingestSamples, recomputeHealth } from './store'
import { at, planDay, planDays, synthMinutes, synthSamples } from './testkit'

/** In 2026 New York clocks go forward on 8 March (a 23-hour day) and back on 1 November (25 hours). */
const SPRING: ISODate = '2026-03-08'
const AUTUMN: ISODate = '2026-11-01'

const PROFILE: Profile = { id: 'me', sex: 'female', birthYear: 1988, heightCm: 168, startWeightKg: 64, activity: 'light', units: 'metric', goal: 'maintain', weeklyRateKg: 0, createdAt: 1, updatedAt: 1 }

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.sleeps.clear(), db.dailyHealth.clear(), db.profile.clear(), db.weights.clear()])
})

describe('daylight saving', () => {
  it('runs in a zone with daylight saving (otherwise these tests prove nothing)', () => {
    expect(new Date(2026, 0, 15, 12).getTimezoneOffset()).toBe(300)
    expect(new Date(2026, 6, 15, 12).getTimezoneOffset()).toBe(240)
    expect(localTimeMs(SPRING, 1, 0) - localTimeMs(SPRING, 0, 0)).toBe(23 * HOUR_MS)
    expect(localTimeMs(AUTUMN, 1, 0) - localTimeMs(AUTUMN, 0, 0)).toBe(25 * HOUR_MS)
  })

  it('keeps the night window on the wall clock: 19 hours long in spring, 21 in autumn', () => {
    const spring = nightWindow(SPRING)
    expect(new Date(spring.from).getHours()).toBe(18)
    expect(new Date(spring.to).getHours()).toBe(14)
    expect(spring.to - spring.from).toBe(19 * HOUR_MS)
    expect(nightWindow(AUTUMN).to - nightWindow(AUTUMN).from).toBe(21 * HOUR_MS)
  })

  for (const [name, date, hours] of [
    ['the short night of the spring change', SPRING, 7],
    ['the long night of the autumn change', AUTUMN, 9],
  ] as const) {
    it(`finds ${name} and dates it to the day of waking`, () => {
      const { startMs, stretches } = planDay(date, { bedtime: 23, wake: 7 })
      const night = detectNight(synthMinutes(startMs, stretches, 3), date, at(date, 20))!
      expect(night.session.date).toBe(date)
      expect(Math.abs(night.session.start - at(date, 23, 0, -1))).toBeLessThanOrEqual(5 * MINUTE_MS)
      expect(Math.abs(night.session.end - at(date, 7))).toBeLessThanOrEqual(5 * MINUTE_MS)
      // 23:00 to 07:00 on the clock is 7 or 9 real hours on these nights.
      expect(Math.abs(night.session.inBedMin - hours * 60)).toBeLessThanOrEqual(10)
      expect(night.session.asleepMin).toBeLessThanOrEqual(night.session.inBedMin)
    })
  }

  it('assigns samples either side of midnight to the right local days on both changes', async () => {
    for (const date of [SPRING, AUTUMN]) {
      // Ten minutes ending at midnight after the change, and the ten after it.
      const start = at(date, 23, 50)
      const result = await ingestSamples(synthSamples(start, [{ minutes: 20, hr: 60, move: 'still' }], 1), 'history')
      expect(result.days).toEqual([date, addDays(date, 1)])
      // And the same across the changed hour itself (01:50 to 03:10 on the clock).
      const across = await ingestSamples(synthSamples(at(date, 1, 50), [{ minutes: 80, hr: 60, move: 'still' }], 2), 'history')
      expect(across.days).toEqual([date])
    }
  })

  it('computes a week across each change with one sleep and one summary per day, idempotently', async () => {
    for (const change of [SPRING, AUTUMN]) {
      await Promise.all([db.hrMinutes.clear(), db.sleeps.clear(), db.dailyHealth.clear()])
      await db.profile.put(PROFILE)
      const last = addDays(change, 3)
      const days = Array.from({ length: 7 }, (_, i) => addDays(last, i - 6))
      await db.hrMinutes.bulkPut(planDays(last, days.map(() => ({ awakeHr: 82 })), 40))
      const now = at(last, 20)
      await recomputeHealth(days, now)

      const mains = (await db.sleeps.orderBy('start').toArray()).filter((s) => !s.isNap)
      expect(mains.map((s) => s.date)).toEqual(days)
      for (const s of mains) {
        expect(new Date(s.end).getHours() * 60 + new Date(s.end).getMinutes()).toBeGreaterThanOrEqual(6 * 60 + 55)
        expect(new Date(s.end).getHours() * 60 + new Date(s.end).getMinutes()).toBeLessThanOrEqual(7 * 60 + 5)
      }
      const daily = await db.dailyHealth.where('date').aboveOrEqual(days[0]!).toArray()
      expect(daily.map((d) => d.date)).toEqual(days)
      // A full day is covered whatever its length: 23, 24 or 25 hours of wear.
      const worn = new Map(daily.map((d) => [d.date, d.wornMin ?? 0]))
      expect(Math.abs((worn.get(change) ?? 0) - (change === SPRING ? 23 : 25) * 60)).toBeLessThanOrEqual(5)
      expect(Math.abs((worn.get(addDays(change, 1)) ?? 0) - 24 * 60)).toBeLessThanOrEqual(5)
      for (const d of daily) for (const v of Object.values(d)) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true)
      expect(daily.slice(3).every((d) => typeof d.readiness === 'number')).toBe(true)

      const first = { sleeps: await db.sleeps.orderBy('start').toArray(), daily: await db.dailyHealth.orderBy('date').toArray() }
      await recomputeHealth(days, now)
      await recomputeHealth([change], now + HOUR_MS)
      expect({ sleeps: await db.sleeps.orderBy('start').toArray(), daily: await db.dailyHealth.orderBy('date').toArray() }).toEqual(first)
    }
  })

  it('compares bedtimes by the clock across the change', () => {
    const nights = [0, 1, 2, 3].map((back) => {
      const date = addDays(SPRING, 1 - back)
      return { date, start: at(date, 23, 0, -1), end: at(date, 7) }
    })
    // The same clock times every night, one of them an hour shorter: still fully consistent
    // apart from the slots of the hour that did not exist.
    const c = sleepConsistency(nights, addDays(SPRING, 1)) ?? 0
    expect(c).toBeGreaterThanOrEqual(84)
    expect(c).toBeLessThanOrEqual(87)
  })
})
