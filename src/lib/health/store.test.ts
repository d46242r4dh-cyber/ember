import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../db'
import { addDays, MINUTE_MS, toISODate } from '../dates'
import type { DailyHealth, ISODate, Profile, SleepSession } from '../types'
import { aggregateMinutes } from './samples'
import { ingestSamples, loadMinutes, pruneOldMinutes, recomputeHealth } from './store'
import { at, planDay, planDays, synthMinutes, synthSamples, type DayPlan } from './testkit'

const LAST: ISODate = '2026-06-10'
const NOW = at(LAST, 20)
const day = (back: number): ISODate => addDays(LAST, -back)

const PROFILE: Profile = {
  id: 'me',
  sex: 'male',
  birthYear: 1990,
  heightCm: 180,
  startWeightKg: 80,
  activity: 'moderate',
  units: 'metric',
  goal: 'maintain',
  weeklyRateKg: 0,
  createdAt: 1,
  updatedAt: 1,
}

/** Six ordinary days; a workout on the third, a nap on the fifth. Oldest first, ending on LAST. */
const WEEK: DayPlan[] = [
  { awakeHr: 82 },
  { awakeHr: 82, rmssd: 47 },
  { awakeHr: 82, workout: { hour: 10, minutes: 60, hr: 155 } },
  { awakeHr: 82, rmssd: 44 },
  { awakeHr: 82, nap: { hour: 14, minutes: 45, hr: 58 } },
  { awakeHr: 82, rmssd: 46 },
]

async function seedWeek(plans: readonly DayPlan[] = WEEK): Promise<ISODate[]> {
  await db.profile.put(PROFILE)
  await db.hrMinutes.bulkPut(planDays(LAST, plans, 100))
  return plans.map((_, i) => day(plans.length - 1 - i))
}

/**
 * Daily rows from the first planned day on. The evening before it (the data starts at 18:00)
 * gets a row of its own with wear and strain but no night; the tests of full days leave it out.
 */
async function fullDays(): Promise<DailyHealth[]> {
  return db.dailyHealth.where('date').aboveOrEqual(day(WEEK.length - 1)).toArray()
}

async function snapshot(): Promise<{ sleeps: SleepSession[]; daily: DailyHealth[] }> {
  return { sleeps: await db.sleeps.orderBy('start').toArray(), daily: await db.dailyHealth.orderBy('date').toArray() }
}

function expectFinite(value: object): void {
  for (const [key, v] of Object.entries(value)) if (typeof v === 'number') expect(Number.isFinite(v), `${key} in ${JSON.stringify(value)}`).toBe(true)
}

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.sleeps.clear(), db.dailyHealth.clear(), db.profile.clear(), db.weights.clear()])
})

describe('ingestSamples', () => {
  it('returns zeros for no samples', async () => {
    expect(await ingestSamples([], 'history')).toEqual({ minutes: 0, from: 0, to: 0, days: [] })
    expect(await db.hrMinutes.count()).toBe(0)
  })

  it('stores one row per minute and reports the span and the local days that changed', async () => {
    const start = at(LAST, 23, 50, -1)
    const samples = synthSamples(start, [{ minutes: 20, hr: 60, move: 'still', rmssd: 40 }], 2)
    const result = await ingestSamples(samples, 'history')
    expect(result).toEqual({ minutes: 20, from: start, to: start + 20 * MINUTE_MS, days: [day(1), LAST] })
    const rows = await loadMinutes(result.from, result.to)
    expect(rows).toEqual(aggregateMinutes(samples, 'history'))
    // The same burst again changes nothing.
    expect((await ingestSamples(samples, 'history')).days).toEqual([])
    expect(await db.hrMinutes.count()).toBe(20)
  })

  it('gives the same rows whether a night arrives whole or as two overlapping pieces, in either order', async () => {
    const start = at(LAST, 22, 0, -1)
    const samples = synthSamples(start, [{ minutes: 60, hr: 75, move: 'awake', rmssd: 25 }, { minutes: 120, hr: 53, move: 'still', rmssd: 45 }], 3)
    const whole = aggregateMinutes(samples, 'history')
    // The pieces overlap by ten and a half minutes and both end mid-minute.
    const cut = 95 * 60 + 20
    const first = samples.slice(0, cut + 315)
    const second = samples.slice(cut - 315)

    await ingestSamples(first, 'history')
    const later = await ingestSamples(second, 'history')
    expect(await db.hrMinutes.orderBy('t').toArray()).toEqual(whole)
    // Only minutes that the first piece did not already hold in full count as changed:
    // its last, half-filled minute (23:40 the evening before) and everything after.
    expect(later.days).toEqual([day(1), LAST])
    expect(later.minutes).toBe(Math.ceil((samples.length - (cut - 315)) / 60))

    await db.hrMinutes.clear()
    await ingestSamples(second, 'history')
    await ingestSamples(first, 'history')
    expect(await db.hrMinutes.orderBy('t').toArray()).toEqual(whole)
  })

  it('lets history replace live rows of equal coverage and fuller rows replace thinner ones', async () => {
    const start = at(LAST, 9)
    const live = synthSamples(start, [{ minutes: 5, hr: 70, move: 'none' }], 4)
    const history = synthSamples(start, [{ minutes: 5, hr: 71, move: 'awake', rmssd: 30 }], 5)
    await ingestSamples(live, 'live')
    expect((await db.hrMinutes.toArray()).every((r) => r.src === 'live' && r.motion === -1)).toBe(true)
    await ingestSamples(history, 'history')
    expect((await db.hrMinutes.toArray()).every((r) => r.src === 'history' && r.motion > 0 && r.rrN > 0)).toBe(true)
    // A thin live trickle afterwards does not displace it.
    await ingestSamples(live.filter((_, i) => i % 3 === 0), 'live')
    expect((await db.hrMinutes.toArray()).every((r) => r.src === 'history' && r.n === 60)).toBe(true)
  })
})

describe('recomputeHealth', () => {
  it('writes a sleep and a daily summary for each day, with every number finite', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    const { sleeps } = await snapshot()
    const daily = await fullDays()

    const mains = sleeps.filter((s) => !s.isNap)
    expect(mains.map((s) => s.date)).toEqual(days)
    for (const s of mains) {
      expect(Math.abs(s.start - at(s.date, 23, 0, -1))).toBeLessThanOrEqual(5 * MINUTE_MS)
      expect(Math.abs(s.end - at(s.date, 7))).toBeLessThanOrEqual(5 * MINUTE_MS)
      expect(s.restingHr).toBe(52)
      expect(s.method).toBe('motion+hr')
      expect(s.score).toBeGreaterThanOrEqual(95)
      expectFinite(s)
    }
    const naps = sleeps.filter((s) => s.isNap)
    expect(naps).toHaveLength(1)
    expect(naps[0]).toMatchObject({ date: day(1) })
    expect(naps[0]?.asleepMin).toBeGreaterThanOrEqual(40)

    expect(daily.map((d) => d.date)).toEqual(days)
    for (const d of daily) {
      expectFinite(d)
      expect(d).toMatchObject({ restingHr: 52, computedAt: NOW })
      expect(d.hrvMs).toBeGreaterThan(40)
      expect(d.hrvMs).toBeLessThan(50)
      expect(d.respRate).toBeUndefined()
      expect(d.sleepMin).toBeGreaterThanOrEqual(470)
      expect(d.sleepScore).toBeGreaterThanOrEqual(95)
      expect(d.strain).toBeGreaterThanOrEqual(0)
      expect(d.strain).toBeLessThanOrEqual(21)
      expect(d.wornMin).toBeGreaterThan(1000)
      expect(d.activeKcal).toBeGreaterThanOrEqual(0)
    }
  })

  it('gives the first recovery score on the fourth valid night', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    const daily = await fullDays()
    expect(daily.slice(0, 3).map((d) => d.readiness)).toEqual([undefined, undefined, undefined])
    for (const d of daily.slice(3)) {
      // Vitals near baseline and a full night: around 73, the formula's own anchor.
      expect(d.readiness).toBeGreaterThanOrEqual(63)
      expect(d.readiness).toBeLessThanOrEqual(83)
    }
  })

  it('shows the workout day as the day with the most strain and active energy', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    const daily = await fullDays()
    const workoutDay = daily[2]!
    for (const other of daily.filter((d) => d !== workoutDay)) {
      expect(workoutDay.strain!).toBeGreaterThan(other.strain! + 2)
      expect(workoutDay.activeKcal!).toBeGreaterThan(other.activeKcal! + 300)
    }
    // An hour at 155 bpm (79 % of reserve with a resting 52 and a maximum of 183) alone is worth about 11.8.
    expect(workoutDay.strain).toBeGreaterThanOrEqual(11.8)
  })

  it('is idempotent: a second run leaves every row exactly as it was', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    const first = await snapshot()
    await recomputeHealth(days, NOW)
    expect(await snapshot()).toEqual(first)
    // Also in pieces, in another order, and at a later moment: unchanged rows are not rewritten.
    await recomputeHealth([days[4]!, days[1]!], NOW + 3 * 3_600_000)
    await recomputeHealth([days[0]!], NOW + 5 * 3_600_000)
    expect(await snapshot()).toEqual(first)
  })

  it('gives the same result when days are computed one sync at a time', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    const allAtOnce = await snapshot()
    await Promise.all([db.sleeps.clear(), db.dailyHealth.clear()])
    for (const d of days) await recomputeHealth([d], NOW)
    const stepwise = await snapshot()
    expect(stepwise.sleeps).toEqual(allAtOnce.sleeps)
    expect(stepwise.daily).toEqual(allAtOnce.daily)
  })

  it('replaces earlier results when better data for a day arrives', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    // A late sync rewrites the last night: it now ends at 05:30, with a poorer HRV.
    const { startMs, stretches } = planDay(LAST, { awakeHr: 82, wake: 5.5, rmssd: 30 })
    await db.hrMinutes.bulkPut(synthMinutes(startMs, stretches, 500))
    await recomputeHealth([LAST], NOW)
    const mains = (await db.sleeps.where('date').equals(LAST).toArray()).filter((s) => !s.isNap)
    expect(mains).toHaveLength(1)
    expect(Math.abs(mains[0]!.end - at(LAST, 5, 30))).toBeLessThanOrEqual(5 * MINUTE_MS)
    const today = await db.dailyHealth.get(LAST)
    expect(today?.sleepMin).toBeLessThan(400)
    expect(today?.hrvMs).toBeLessThan(33)
    expect(today?.readiness).toBeLessThan(45)
  })

  it('lets a changed night flow forward into the scores of later days', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    const before = await fullDays()
    // The second night turns out to have had a much higher HRV: later nights now look worse against it.
    const { startMs, stretches } = planDay(days[1]!, { awakeHr: 82, rmssd: 90 })
    await db.hrMinutes.bulkPut(synthMinutes(startMs, stretches, 600))
    await recomputeHealth([days[1]!], NOW)
    const after = await fullDays()
    expect(after[1]?.hrvMs).toBeGreaterThan(80)
    for (const i of [3, 4, 5]) expect(after[i]!.readiness!).toBeLessThan(before[i]!.readiness!)
    // The night before it is untouched (its day may end a minute differently, as the next bedtime moved).
    expect(after[0]).toMatchObject({ hrvMs: before[0]!.hrvMs, restingHr: before[0]!.restingHr, sleepMin: before[0]!.sleepMin, sleepScore: before[0]!.sleepScore })
    expect(Math.abs(after[0]!.wornMin! - before[0]!.wornMin!)).toBeLessThanOrEqual(5)
  })

  it('removes results for a day whose data no longer supports them, and ignores days that are not dates', async () => {
    const days = await seedWeek()
    await recomputeHealth(days, NOW)
    await db.hrMinutes.where('t').aboveOrEqual(at(LAST, 18, 0, -1)).delete()
    await recomputeHealth([LAST, 'not-a-day', ''], NOW)
    expect(await db.sleeps.where('date').equals(LAST).count()).toBe(0)
    expect(await db.dailyHealth.get(LAST)).toBeUndefined()
    expect((await fullDays()).map((d) => d.date)).toEqual(days.slice(0, 5))
    await recomputeHealth([], NOW)
    await recomputeHealth(['2026-13-45'], NOW)
    expect((await fullDays()).map((d) => d.date)).toEqual(days.slice(0, 5))
  })

  it("keeps a sleep the person entered by hand and measures the night over the person's times", async () => {
    const days = await seedWeek()
    const manual: SleepSession = { id: 'manual:mine', date: LAST, start: at(LAST, 0, 0), end: at(LAST, 6, 0), inBedMin: 360, asleepMin: 360, efficiency: 1, awakenings: 0, isNap: false, method: 'manual' }
    await db.sleeps.put(manual)
    await recomputeHealth(days, NOW)
    const sessions = await db.sleeps.where('date').equals(LAST).toArray()
    expect(sessions.filter((s) => !s.isNap)).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ id: 'manual:mine', method: 'manual', start: manual.start, end: manual.end, inBedMin: 360, restingHr: 52 })
    expect((await db.dailyHealth.get(LAST))?.sleepMin).toBeGreaterThanOrEqual(355)
    const first = await snapshot()
    await recomputeHealth(days, NOW)
    expect(await snapshot()).toEqual(first)
  })

  it('still records wear and sleep without a profile, but no strain or energy', async () => {
    await db.hrMinutes.bulkPut(planDays(LAST, WEEK.slice(0, 2), 100))
    await recomputeHealth([day(1), LAST], NOW)
    const today = await db.dailyHealth.get(LAST)
    expect(today?.restingHr).toBe(52)
    expect(today?.wornMin).toBeGreaterThan(1000)
    expect(today?.strain).toBeUndefined()
    expect(today?.activeKcal).toBeUndefined()
  })

  it('does not store a night that may still be going on, nor call it a nap', async () => {
    await db.profile.put(PROFILE)
    const { startMs, stretches } = planDay(LAST, { awakeHr: 82 })
    await db.hrMinutes.bulkPut(synthMinutes(startMs, stretches).filter((r) => r.t < at(LAST, 3)))
    await recomputeHealth([day(1), LAST], at(LAST, 3, 1))
    expect(await db.sleeps.count()).toBe(0)
    expect((await db.dailyHealth.get(LAST))?.readiness).toBeUndefined()
  })

  it('works end to end from per-second samples synced in two overlapping pieces', async () => {
    await db.profile.put(PROFILE)
    const start = at(LAST, 20, 0, -1)
    const samples = synthSamples(
      start,
      [
        { minutes: 180, hr: 80, move: 'awake', rmssd: 25 },
        { minutes: 240, hr: 54, move: 'still', rmssd: 48 },
        { minutes: 12, hr: 70, move: 'awake', rmssd: 25 },
        { minutes: 30, hr: 0, move: 'still', worn: false },
        { minutes: 198, hr: 54, move: 'still', rmssd: 48 },
        { minutes: 120, hr: 80, move: 'awake', rmssd: 25 },
      ],
      31,
    )
    const cut = Math.floor(samples.length * 0.55)
    const a = await ingestSamples(samples.slice(0, cut + 400), 'history')
    const b = await ingestSamples(samples.slice(cut - 400), 'history')
    expect([...new Set([...a.days, ...b.days])].sort()).toEqual([day(1), LAST])
    await recomputeHealth([...a.days, ...b.days], NOW)

    const mains = (await db.sleeps.toArray()).filter((s) => !s.isNap)
    expect(mains).toHaveLength(1)
    const night = mains[0]!
    expect(night.date).toBe(LAST)
    expect(Math.abs(night.start - at(LAST, 23, 0, -1))).toBeLessThanOrEqual(5 * MINUTE_MS)
    expect(Math.abs(night.end - at(LAST, 7))).toBeLessThanOrEqual(5 * MINUTE_MS)
    // The 12 minutes up and the half hour with the band off are not sleep.
    expect(night.asleepMin).toBeGreaterThanOrEqual(425)
    expect(night.asleepMin).toBeLessThanOrEqual(445)
    expect(night.awakenings).toBeGreaterThanOrEqual(1)
    expect(night.restingHr).toBe(54)
    expect(night.hrvMs).toBeGreaterThan(43)
    expect(night.hrvMs).toBeLessThan(53)
    const today = await db.dailyHealth.get(LAST)
    expect(today).toMatchObject({ restingHr: 54, sleepMin: night.asleepMin })
    expectFinite(today ?? {})
  })
})

describe('pruneOldMinutes', () => {
  it('drops minute rows older than the days to keep and nothing else', async () => {
    const old = at(day(500), 12)
    const recent = at(day(399), 12)
    await db.hrMinutes.bulkPut([...synthMinutes(old, [{ minutes: 5, hr: 60, move: 'none' }]), ...synthMinutes(recent, [{ minutes: 5, hr: 60, move: 'none' }])])
    await db.dailyHealth.put({ date: day(500), computedAt: 1 })
    expect(await pruneOldMinutes(400, NOW)).toBe(5)
    expect((await db.hrMinutes.toArray()).every((r) => toISODate(r.t) === day(399))).toBe(true)
    expect(await db.dailyHealth.count()).toBe(1)
    expect(await pruneOldMinutes(400, NOW)).toBe(0)
    expect(await pruneOldMinutes(Number.NaN, NOW)).toBe(0)
  })
})
