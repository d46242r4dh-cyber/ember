import { describe, expect, it } from 'vitest'
import { addDays, diffDays } from '../dates'
import type { GoalType, ISODate, WeightEntry } from '../types'
import { confidentPaceKg, CONFIDENT_PACE_SD_KG, estimatePace, isPaceOverLossLimit, RESTART_DAYS, weightLevels, type Pace } from './pace'
import { projectGoal, MAX_PROJECTION_WEEKS } from './projection'
import { latestTrendKg, weeklyRateKg, weightTrend } from './trend'

const START: ISODate = '2026-09-01'
const day = (n: number): ISODate => addDays(START, n)
const entry = (n: number, kg: number, id = `w${n}`): WeightEntry => ({ id, date: day(n), time: Date.parse(`${day(n)}T07:30:00`), kg })

/** Seeded random numbers (mulberry32), so every run sees the same people. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function gauss(r: () => number): number {
  let u = 0
  while (!u) u = r()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r())
}

/** One person: the true weight `truth(d)` plus day-to-day scatter of `sd` kg, on the days `weighs` allows, read to 0.1 kg like a bathroom scale. */
function person(seed: number, truth: (d: number) => number, sd: number, weighs: (d: number) => boolean, lastDay: number): WeightEntry[] {
  const r = rng(seed)
  const out: WeightEntry[] = []
  for (let d = 0; d <= lastDay; d++) {
    const noise = gauss(r) * sd
    if (d === 0 || weighs(d)) out.push(entry(d, Math.round((truth(d) + noise) * 10) / 10))
  }
  return out
}

const until = (entries: readonly WeightEntry[], n: number) => entries.filter((e) => e.date <= day(n))
const mean = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length
const onPlan = (d: number) => 85 - (0.5 / 7) * d
const daily = () => true
const threeAWeek = (d: number) => d % 7 === 0 || d % 7 === 2 || d % 7 === 4
const PEOPLE = 200

interface Plan {
  goal: GoalType
  startKg: number
  targetKg: number
  plannedWeeklyKg: number
}

/** projectGoal as the coach calls it: the drawn trend's weight, the confident pace. */
function projected(entries: readonly WeightEntry[], n: number, plan: Plan = { goal: 'lose', startKg: 85, targetKg: 79, plannedWeeklyKg: 0.5 }) {
  const today = day(n)
  const trend = weightTrend(entries, { until: today })
  const pace = estimatePace(entries, today)
  return { pace, projection: projectGoal({ ...plan, currentKg: latestTrendKg(trend) ?? plan.startKg, actualWeeklyKg: confidentPaceKg(pace), today }) }
}

describe('estimatePace: the pace in the first weeks', () => {
  it('reads the true pace, where the slope of the trend line reads about half of it', () => {
    for (const n of [14, 21]) {
      const pace: number[] = []
      const slope: number[] = []
      for (let seed = 1; seed <= PEOPLE; seed++) {
        const entries = person(seed, onPlan, 0.5, daily, n)
        pace.push(estimatePace(entries, day(n)).weeklyKg ?? Number.NaN)
        slope.push(weeklyRateKg(weightTrend(entries, { until: day(n) })) ?? Number.NaN)
      }
      expect(Math.abs(mean(pace) + 0.5), `day ${n}`).toBeLessThan(0.06)
      // The old pace, for the record: about -0.26 at day 14 and -0.33 at day 21.
      expect(mean(slope) + 0.5, `day ${n}`).toBeGreaterThan(0.12)
    }
  })

  it('is unbiased for a gain, for keeping weight, and for a fast loss', () => {
    const cases = [
      { truth: (d: number) => 70 + (0.25 / 7) * d, perWeek: 0.25 },
      { truth: () => 80, perWeek: 0 },
      { truth: (d: number) => 120 - d / 7, perWeek: -1 },
    ]
    for (const { truth, perWeek } of cases) {
      const reads = Array.from({ length: PEOPLE }, (_, i) => estimatePace(person(1000 + i, truth, 0.8, threeAWeek, 28), day(28)).weeklyKg ?? Number.NaN)
      expect(Math.abs(mean(reads) - perWeek), `${perWeek} kg a week`).toBeLessThan(0.05)
    }
  })
})

describe('estimatePace: confidence', () => {
  it('shows no status in the first two weeks, nearly always one by week six, and is rarely wrong when it does', () => {
    let early = 0
    let shown = 0
    let wrong = 0
    for (let seed = 1; seed <= PEOPLE; seed++) {
      const entries = person(seed, onPlan, 0.5, daily, 42)
      for (const n of [7, 14]) if (projected(until(entries, n), n).pace.confident) early++
      const { pace, projection } = projected(entries, 42)
      if (pace.confident) shown++
      if (projection.status === 'behind' || projection.status === 'ahead') wrong++
    }
    expect(early).toBe(0)
    expect(shown / PEOPLE).toBeGreaterThan(0.95)
    // The trend line's slope tells about 1 in 10 of these people Behind or Ahead at week six, and half of them in weeks two and three.
    expect(wrong / PEOPLE).toBeLessThan(0.05)
  })

  it('is confident only with a small uncertainty and enough weigh-ins', () => {
    const entries = person(7, onPlan, 0.5, daily, 60)
    for (let n = 0; n <= 60; n++) {
      const pace = estimatePace(entries, day(n))
      if (pace.confident) {
        expect(pace.sdWeeklyKg).toBeLessThanOrEqual(CONFIDENT_PACE_SD_KG)
        expect(pace.weighIns).toBeGreaterThanOrEqual(4)
        expect(pace.spanDays).toBeGreaterThanOrEqual(10)
        expect(pace.reason).toBe('confident')
        expect(pace.weighInsNeeded).toBeNull()
      } else {
        expect(pace.reason).not.toBe('confident')
      }
    }
  })

  it('has a weight but no pace, and no count yet, from a single weigh-in', () => {
    const pace = estimatePace([entry(0, 80)], day(0))
    expect(pace).toMatchObject({ weeklyKg: null, sdWeeklyKg: null, levelKg: 80, confident: false, reason: 'too-early', weighIns: 1, spanDays: 0, daysSinceWeighIn: 0, weighInsNeeded: null })
  })

  it('has nothing to say without weigh-ins', () => {
    expect(estimatePace([], day(0))).toEqual({ weeklyKg: null, sdWeeklyKg: null, levelKg: null, confident: false, reason: 'no-weigh-ins', weighIns: 0, spanDays: 0, daysSinceWeighIn: null, weighInsNeeded: null })
    expect(estimatePace([entry(3, 80)], day(0)).reason).toBe('no-weigh-ins')
    expect(estimatePace([entry(0, 80)], 'today').reason).toBe('no-weigh-ins')
  })

  it('counts the weigh-ins still needed at the person\'s own rhythm, and keeps its word', () => {
    for (const every of [1, 2, 3]) {
      // Ten days of weigh-ins, then as many more as it says, at the same rhythm and right on the line.
      const first = Array.from({ length: Math.floor(10 / every) + 1 }, (_, i) => entry(i * every, onPlan(i * every)))
      const last = Math.floor(10 / every) * every
      const now = estimatePace(first, day(last))
      const needed = now.weighInsNeeded
      expect(now.confident).toBe(false)
      expect(needed, `every ${every} days`).not.toBeNull()
      const more = Array.from({ length: needed ?? 0 }, (_, i) => entry(last + (i + 1) * every, onPlan(last + (i + 1) * every)))
      const later = estimatePace([...first, ...more], day(last + (needed ?? 0) * every))
      expect(later.confident, `every ${every} days`).toBe(true)
    }
  })

  it('puts the pace on hold when the last weigh-in is more than a week old', () => {
    // Weigh-ins on days 0, 2, 4, 7, ... 16 and 18.
    const entries = person(3, onPlan, 0.5, threeAWeek, 20)
    expect(estimatePace(entries, day(25))).toMatchObject({ confident: false, reason: 'too-early', daysSinceWeighIn: 7 })
    expect(estimatePace(entries, day(28))).toMatchObject({ confident: false, reason: 'stale', daysSinceWeighIn: 10 })
  })

  it('puts even a confident pace on hold more than a week after the last weigh-in', () => {
    // Every morning for six weeks: confident long before the end. Then nothing.
    const entries = person(31, onPlan, 0.5, daily, 42)
    const onLastMorning = estimatePace(entries, day(42))
    expect(onLastMorning).toMatchObject({ confident: true, reason: 'confident' })
    expect(confidentPaceKg(onLastMorning)).not.toBeNull()
    // A week later it still stands ...
    expect(estimatePace(entries, day(49))).toMatchObject({ confident: true, reason: 'confident', daysSinceWeighIn: 7 })
    // ... and from the eighth day it is on hold, however small its margin still is.
    for (const quiet of [8, 10, 14, 21]) {
      const pace = estimatePace(entries, day(42 + quiet))
      expect(pace, `${quiet} days`).toMatchObject({ confident: false, reason: 'stale', daysSinceWeighIn: quiet })
      expect(confidentPaceKg(pace), `${quiet} days`).toBeNull()
    }
    // The next weigh-in brings it back.
    const back = [...entries, entry(52, Math.round(onPlan(52) * 10) / 10)]
    expect(estimatePace(back, day(52)).reason).not.toBe('stale')
  })
})

describe('estimatePace: the count of weigh-ins still needed', () => {
  const twiceAWeek = (d: number) => d % 7 === 1 || d % 7 === 4
  /** A monthly water cycle of 0.6 kg, its phase set by the seed, on top of the plan. */
  const waterCycle = (seed: number) => (d: number) => onPlan(d) + 0.6 * Math.sin((2 * Math.PI * (d + seed * 5)) / 28)

  it('gives no count until three gaps between weigh-ins show the rhythm', () => {
    const entries = [0, 1, 2, 3].map((d) => entry(d, onPlan(d)))
    for (let n = 0; n <= 2; n++) expect(estimatePace(entries.slice(0, n + 1), day(n)).weighInsNeeded, `day ${n}`).toBeNull()
    const pace = estimatePace(entries, day(3))
    expect(pace.weighInsNeeded).toBeGreaterThan(3)
    expect(pace.weighInsNeeded).toBeLessThanOrEqual(60)
  })

  it('goes down after a heavy morning, where it used to go up', () => {
    // From the review: these daily weigh-ins said "about 20" after 85.3 and "about 25" after 87.7.
    const entries = [85.8, 86.2, 84.8, 85.3, 87.7].map((kg, d) => entry(d, kg))
    const before = estimatePace(entries.slice(0, 4), day(3)).weighInsNeeded
    const after = estimatePace(entries, day(4)).weighInsNeeded
    expect(before).not.toBeNull()
    expect(after).not.toBeNull()
    expect(after).toBeLessThan(before ?? 0)
  })

  it('never goes up from one day to the next, and drops with every weigh-in until the pace shows', () => {
    const cases = [
      { sd: 0.5, weighs: daily, truth: () => onPlan },
      { sd: 0.8, weighs: threeAWeek, truth: () => onPlan },
      { sd: 0.8, weighs: twiceAWeek, truth: () => onPlan },
      { sd: 0.5, weighs: daily, truth: waterCycle },
      { sd: 0.5, weighs: threeAWeek, truth: waterCycle },
    ]
    let counted = 0
    for (const [k, { sd, weighs, truth }] of cases.entries()) {
      for (let seed = 1; seed <= 30; seed++) {
        const entries = person(100 * k + seed, truth(seed), sd, weighs, 63)
        let shown: number | null = null
        for (let n = 0; n <= 63; n++) {
          const pace = estimatePace(until(entries, n), day(n))
          if (pace.confident) break
          const now = pace.weighInsNeeded
          const weighedToday = entries.some((e) => e.date === day(n))
          if (shown !== null) {
            const at = `case ${k}, person ${seed}, day ${n}`
            expect(now, at).not.toBeNull()
            expect(now ?? 0, at).toBeLessThanOrEqual(weighedToday ? Math.max(0, shown - 1) : shown)
          }
          if (now !== null) counted++
          shown = now
        }
      }
    }
    expect(counted).toBeGreaterThan(1000)
  })

  it('is 0 when it has run out before the pace shows, and starts afresh after a break', () => {
    // A quiet first week, then weigh-ins that swing by more than two kilos from one morning to the next.
    const swings = Array.from({ length: 40 }, (_, d) => entry(d, Math.round((onPlan(d) + (d < 8 ? 0 : (d % 2 === 1 ? 1.2 : -1.2))) * 10) / 10))
    const counts = Array.from({ length: 40 }, (_, n) => estimatePace(until(swings, n), day(n)))
    const ranOut = counts.findIndex((p) => p.weighInsNeeded === 0)
    expect(ranOut, 'the count runs out').toBeGreaterThan(0)
    expect(counts[ranOut]?.confident).toBe(false)
    // It stays at 0 until the pace shows; the words then say it is taking longer than expected.
    const shows = counts.findIndex((p) => p.confident)
    expect(shows).toBeGreaterThan(ranOut)
    for (const p of counts.slice(ranOut, shows)) expect(p.weighInsNeeded).toBe(0)
    // After a break of more than a week the count starts again.
    const back = [...swings.slice(0, 30), entry(45, onPlan(45))]
    const after = estimatePace(back, day(45))
    expect(after.reason).toBe('after-break')
    expect(after.weighInsNeeded).toBeGreaterThan(0)
  })
})

describe('estimatePace: breaks from the scale', () => {
  // Weighed every morning on days 0-27, nothing on days 28-48, weighed again from day 49; exactly on plan.
  const gap = Array.from({ length: 71 }, (_, d) => d).filter((d) => d < 28 || d >= 49).map((d) => entry(d, Math.round(onPlan(d) * 100) / 100))

  it('reads the real pace nine days after a three-week break, where the trend line reads double', () => {
    const pace = estimatePace(until(gap, 58), day(58))
    expect(Math.abs((pace.weeklyKg ?? 0) + 0.5)).toBeLessThan(0.05)
    expect(weeklyRateKg(weightTrend(until(gap, 58), { until: day(58) }))).toBeLessThan(-0.85)
  })

  it('never says "too fast" to someone on plan after a break', () => {
    for (let n = 49; n <= 70; n++) {
      const entries = until(gap, n)
      const weight = latestTrendKg(weightTrend(entries, { until: day(n) })) ?? 85
      expect(isPaceOverLossLimit(estimatePace(entries, day(n)), weight * 0.01), `day ${n}`).toBe(false)
    }
    // Nor to any of 200 noisy people weighing in three times a week around a 2-3 week break.
    for (let seed = 1; seed <= PEOPLE; seed++) {
      const back = 42 + (seed % 8)
      const entries = person(seed, onPlan, 0.8, (d) => (d < 28 || d >= back) && threeAWeek(d), 70)
      for (let n = back; n <= 70; n++) {
        const upTo = until(entries, n)
        const weight = latestTrendKg(weightTrend(upTo, { until: day(n) })) ?? 85
        expect(isPaceOverLossLimit(estimatePace(upTo, day(n)), weight * 0.01), `person ${seed}, day ${n}`).toBe(false)
      }
    }
  })

  it('settles after a break instead of guessing, and says so', () => {
    // Every third day for a month, three and a half weeks off, then back.
    const entries = [...Array.from({ length: 11 }, (_, i) => entry(i * 3, onPlan(i * 3))), entry(55, onPlan(55) + 0.6)]
    const pace = estimatePace(entries, day(55))
    expect(pace).toMatchObject({ confident: false, reason: 'after-break', daysSinceWeighIn: 0 })
    expect(pace.weighInsNeeded).toBeGreaterThan(0)
  })

  it('does not call it a break when someone who has just set up types in older weigh-ins', () => {
    // Set up on day 12 at 84.6 kg (saved as that day's weigh-in), then weigh-ins typed in for days 0, 2 and 4.
    const setUp = entry(12, 84.6)
    const typed = [entry(0, 85.6), entry(2, 85.4), entry(4, 85.3)]
    for (let k = 1; k <= typed.length; k++) {
      const pace = estimatePace([setUp, ...typed.slice(0, k)], day(12))
      expect(pace.reason, `${k} typed in`).toBe('too-early')
    }
    // After a habit of four weigh-ins, the same gap is a break.
    const habit = [entry(0, 85.6), entry(1, 85.5), entry(2, 85.4), entry(4, 85.3), setUp]
    expect(estimatePace(habit, day(12)).reason).toBe('after-break')
  })

  it('starts afresh after a very long break, so a weigh-in long ago does not bend the pace', () => {
    const recent = person(11, (d) => 80 - (0.5 / 7) * d, 0.5, daily, 30)
    const withOld = [entry(-400, 95, 'old'), ...recent]
    const a = estimatePace(recent, day(30))
    const b = estimatePace(withOld, day(30))
    expect(b.weeklyKg).toBe(a.weeklyKg)
    expect(b.sdWeeklyKg).toBe(a.sdWeeklyKg)
    expect(b.weighIns).toBe(a.weighIns)
    expect(diffDays(day(-400), day(0))).toBeGreaterThan(RESTART_DAYS)
  })

  it('stays finite and unsure when every weigh-in is long ago', () => {
    // The last of these is on day 39.
    const old = person(5, onPlan, 0.5, threeAWeek, 40)
    const pace = estimatePace(old, day(400))
    expect(pace).toMatchObject({ confident: false, reason: 'stale', daysSinceWeighIn: 361 })
    for (const v of [pace.weeklyKg, pace.sdWeeklyKg, pace.levelKg]) expect(Number.isFinite(v)).toBe(true)
  })
})

describe('estimatePace: order, duplicates and junk', () => {
  const entries = person(21, onPlan, 0.6, threeAWeek, 35)

  it('does not depend on the order of the weigh-ins', () => {
    const r = rng(5)
    const shuffled = [...entries]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1))
      const a = shuffled[i]
      const b = shuffled[j]
      if (a && b) [shuffled[i], shuffled[j]] = [b, a]
    }
    expect(shuffled.map((e) => e.date)).not.toEqual(entries.map((e) => e.date))
    expect(estimatePace(shuffled, day(35))).toEqual(estimatePace(entries, day(35)))
    expect(estimatePace([...entries].reverse(), day(35))).toEqual(estimatePace(entries, day(35)))
  })

  it('takes several weigh-ins on one day as their mean', () => {
    const one = [...entries.filter((e) => e.date !== day(14)), entry(14, 84.0)]
    const two = [...entries.filter((e) => e.date !== day(14)), entry(14, 83.5, 'a'), entry(14, 84.5, 'b')]
    expect(estimatePace(two, day(35))).toEqual(estimatePace(one, day(35)))
  })

  it('leaves out weigh-ins after today and readings no adult weighs', () => {
    const junk = [...entries, entry(36, 70), { ...entry(20, Number.NaN), id: 'nan' }, { ...entry(21, 900), id: 'big' }, { ...entry(22, -3), id: 'neg' }, { ...entry(23, 80), id: 'bad-date', date: '2026-02-31' }]
    expect(estimatePace(junk, day(35))).toEqual(estimatePace(entries, day(35)))
  })

  it('never returns NaN or Infinity, whatever it is given', () => {
    const r = rng(99)
    const junkKg = [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1e9, 20, 400]
    for (let run = 0; run < 2000; run++) {
      const count = Math.floor(r() * 80)
      const base = 40 + r() * 150
      const list: WeightEntry[] = Array.from({ length: count }, (_, i) => {
        const n = Math.floor(r() * 500) - 400
        const kg = r() < 0.05 ? (junkKg[Math.floor(r() * junkKg.length)] ?? 0) : base + (r() - 0.5) * 10 + (r() - 0.5) * n * 0.05
        return entry(n, kg, `r${i}`)
      })
      const pace: Pace = estimatePace(list, day(Math.floor(r() * 120) - 20))
      for (const [key, value] of Object.entries(pace)) {
        if (typeof value === 'number') expect(Number.isFinite(value), `${key} in run ${run}`).toBe(true)
      }
      if (pace.sdWeeklyKg !== null) expect(pace.sdWeeklyKg).toBeGreaterThan(0)
      if (pace.weighInsNeeded !== null) {
        expect(Number.isInteger(pace.weighInsNeeded)).toBe(true)
        expect(pace.weighInsNeeded).toBeGreaterThanOrEqual(0)
        expect(pace.weighInsNeeded).toBeLessThanOrEqual(60)
        expect(pace.confident).toBe(false)
      }
      expect(pace.confident).toBe(pace.reason === 'confident')
      if (pace.confident) expect(confidentPaceKg(pace)).toBe(pace.weeklyKg)
      else expect(confidentPaceKg(pace)).toBeNull()
    }
  })
})

describe('weightLevels: the weight on any day', () => {
  it('lies on a steady change, with no lag, from the first weigh-in to today', () => {
    const exact = Array.from({ length: 31 }, (_, d) => entry(d, onPlan(d)))
    const levelOn = weightLevels(exact, day(30))
    for (const n of [0, 7, 15, 29, 30]) expect(Math.abs((levelOn(day(n)) ?? 0) - onPlan(n)), `day ${n}`).toBeLessThan(0.02)
    // Between weigh-ins, and on past the last one at its pace.
    const sparse = exact.filter((_, d) => d % 3 === 0 && d < 28)
    const sparseOn = weightLevels(sparse, day(30))
    for (const n of [1, 14, 26, 30]) expect(Math.abs((sparseOn(day(n)) ?? 0) - onPlan(n)), `day ${n}`).toBeLessThan(0.03)
  })

  it('has nothing to say before the first weigh-in, after today, or without weigh-ins', () => {
    const levelOn = weightLevels([entry(5, 80), entry(9, 79.5)], day(12))
    expect(levelOn(day(4))).toBeNull()
    expect(levelOn(day(13))).toBeNull()
    expect(levelOn('2026-02-31')).toBeNull()
    expect(levelOn(day(5))).not.toBeNull()
    expect(weightLevels([], day(12))(day(12))).toBeNull()
    expect(weightLevels([entry(5, 80)], 'today')(day(5))).toBeNull()
  })

  it('does not depend on the order of the weigh-ins, takes a day\'s weigh-ins as their mean, and stays finite', () => {
    const entries = person(31, onPlan, 0.6, threeAWeek, 35)
    const a = weightLevels(entries, day(35))
    const b = weightLevels([...entries].reverse(), day(35))
    for (let n = 0; n <= 35; n++) expect(b(day(n))).toBe(a(day(n)))
    const one = weightLevels([entry(0, 80), entry(3, 80)], day(3))
    const two = weightLevels([entry(0, 79, 'a'), entry(0, 81, 'b'), entry(3, 80)], day(3))
    expect(two(day(1))).toBe(one(day(1)))
    const junk = weightLevels([entry(0, 80), { ...entry(1, Number.NaN), id: 'nan' }, entry(2, 1e9), entry(4, 79)], day(400))
    for (const n of [0, 2, 4, 200, 400]) expect(Number.isFinite(junk(day(n)))).toBe(true)
  })
})

describe('goal dates from the pace', () => {
  it('on plan with daily weigh-ins: the right pace and no "Behind" at day 14, then "On track" and a date close to the true one', () => {
    const exact = Array.from({ length: 43 }, (_, d) => entry(d, Math.round(onPlan(d) * 100) / 100))
    const at14 = projected(until(exact, 14), 14)
    expect(Math.abs((at14.pace.weeklyKg ?? 0) + 0.5)).toBeLessThan(0.15)
    expect(at14.projection.status).toBe('no-data')
    expect(at14.projection.plannedDate).not.toBeNull()

    const firstConfident = Array.from({ length: 43 }, (_, n) => n).find((n) => estimatePace(until(exact, n), day(n)).confident)
    expect(firstConfident).toBeDefined()
    expect(firstConfident).toBeLessThanOrEqual(28)
    const n = firstConfident ?? 42
    const { projection } = projected(until(exact, n), n)
    expect(projection.status).toBe('on-track')
    // True arrival: day 84. The date starts from the drawn trend weight, which runs about 9 days behind a steady loss.
    const arrival = projection.projectedDate ? diffDays(START, projection.projectedDate) : Number.NaN
    expect(arrival).toBeGreaterThanOrEqual(84)
    expect(arrival).toBeLessThanOrEqual(84 + 14)
  })

  it('never puts a goal date in the past or centuries away', () => {
    const r = rng(7)
    for (let run = 0; run < 400; run++) {
      const goal = r() < 0.5 ? 'lose' : 'gain'
      const perWeek = (goal === 'lose' ? -1 : 1) * r() * 1.5 + (r() - 0.5) * 0.2
      const startKg = 50 + r() * 100
      const targetKg = startKg + (goal === 'lose' ? -1 : 1) * r() * 40
      const entries = person(run, (d) => startKg + (perWeek / 7) * d, 0.3 + r() * 0.6, (d) => r() < 0.6 || d % 5 === 0, 60)
      const n = 20 + Math.floor(r() * 40)
      const today = day(n)
      const { projection } = projected(until(entries, n), n, { goal, startKg, targetKg, plannedWeeklyKg: r() * 1.2 })
      for (const date of [projection.projectedDate, projection.plannedDate]) {
        if (date === null) continue
        expect(diffDays(today, date)).toBeGreaterThanOrEqual(0)
        expect(diffDays(today, date)).toBeLessThanOrEqual(MAX_PROJECTION_WEEKS * 7 + 1)
      }
    }
  })
})

describe('isPaceOverLossLimit: the "too fast" warning', () => {
  const tooFast = (d: number) => 85 * 0.987 ** (d / 7)
  const firstWarning = (entries: readonly WeightEntry[], rule: 'pace' | 'trend line') => {
    for (let n = 1; n <= 84; n++) {
      const upTo = until(entries, n)
      const trend = weightTrend(upTo, { until: day(n) })
      const limit = (latestTrendKg(trend) ?? 85) * 0.01
      const fast = rule === 'pace' ? isPaceOverLossLimit(estimatePace(upTo, day(n)), limit) : -(weeklyRateKg(trend) ?? 0) > limit
      if (fast) return n
    }
    return 85
  }

  it('warns someone truly losing 1.3% a week within about four weeks', () => {
    const days = Array.from({ length: PEOPLE }, (_, i) => firstWarning(person(i + 1, tooFast, 0.5, daily, 84), 'pace')).sort((a, b) => a - b)
    expect(days[Math.floor(PEOPLE / 2)]).toBeLessThanOrEqual(24)
    expect(days[Math.floor(PEOPLE * 0.9)]).toBeLessThanOrEqual(35)
  })

  /** Days from `from` to `to` on which each rule warns, the trend worked out once a day for both. */
  const warnedDays = (entries: readonly WeightEntry[], from: number, to: number) => {
    let pace = 0
    let line = 0
    for (let n = from; n <= to; n++) {
      const upTo = until(entries, n)
      const trend = weightTrend(upTo, { until: day(n) })
      const limit = (latestTrendKg(trend) ?? 85) * 0.01
      if (isPaceOverLossLimit(estimatePace(upTo, day(n)), limit)) pace++
      if (-(weeklyRateKg(trend) ?? 0) > limit) line++
    }
    return { pace, line }
  }

  it('rarely warns someone losing 1 kg a week at 120 kg, which is under 1%', () => {
    const plan = (d: number) => 120 - d / 7
    let pace = 0
    let line = 0
    for (let seed = 1; seed <= PEOPLE; seed++) {
      const warned = warnedDays(person(seed, plan, 0.8, threeAWeek, 84), 1, 84)
      if (warned.pace > 0) pace++
      if (warned.line > 0) line++
    }
    expect(pace / PEOPLE).toBeLessThan(0.15)
    // The trend line's slope warns most of them at some point.
    expect(line / PEOPLE).toBeGreaterThan(0.5)
  }, 30_000)

  it('warns an on-plan person whose water swings over the month less than the trend line does', () => {
    // 0.5 kg a week at 70 kg is under the 0.7 kg limit, but a 0.6 kg monthly water cycle makes some weeks look faster.
    let pace = 0
    let line = 0
    for (let seed = 1; seed <= 100; seed++) {
      const cycle = (d: number) => 70 - (0.5 / 7) * d + 0.6 * Math.sin((2 * Math.PI * (d + seed * 3)) / 28)
      const warned = warnedDays(person(700 + seed, cycle, 0.5, daily, 42), 14, 42)
      pace += warned.pace
      line += warned.line
    }
    // Person-days warned, out of 2,900.
    expect(pace).toBeLessThan(line / 2)
  }, 30_000)

  it('waits for a wider margin before the pace is confident', () => {
    const early: Pace = { weeklyKg: -1.1, sdWeeklyKg: 0.2, levelKg: 80, confident: false, reason: 'too-early', weighIns: 12, spanDays: 15, daysSinceWeighIn: 0, weighInsNeeded: 5 }
    // 0.3 kg a week over a limit of 0.8 is 1.5 standard deviations: not yet ...
    expect(isPaceOverLossLimit(early, 0.8)).toBe(false)
    // ... but 2.25 is.
    expect(isPaceOverLossLimit({ ...early, weeklyKg: -1.25 }, 0.8)).toBe(true)
    // Once the pace is confident, 1.28 standard deviations are enough.
    const known: Pace = { ...early, weeklyKg: -1.0, sdWeeklyKg: 0.15, confident: true, reason: 'confident', weighInsNeeded: null }
    expect(isPaceOverLossLimit(known, 0.8)).toBe(true)
    expect(isPaceOverLossLimit({ ...known, weeklyKg: -0.95 }, 0.8)).toBe(false)
  })

  it('stops warning when the last weigh-in is more than a week old, as the pace goes on hold', () => {
    const steep = Array.from({ length: 22 }, (_, d) => entry(d, Math.round((80 - (2 / 7) * d) * 10) / 10))
    expect(isPaceOverLossLimit(estimatePace(steep, day(21)), 0.8)).toBe(true)
    expect(isPaceOverLossLimit(estimatePace(steep, day(28)), 0.8)).toBe(true)
    const stale = estimatePace(steep, day(29))
    expect(stale).toMatchObject({ reason: 'stale', daysSinceWeighIn: 8 })
    expect(isPaceOverLossLimit(stale, 0.8)).toBe(false)
  })

  it('needs at least two weeks of weigh-ins, and a pace', () => {
    const steep = (d: number) => 80 - (2 / 7) * d
    const short = [0, 3, 6, 10].map((d) => entry(d, steep(d)))
    expect(isPaceOverLossLimit(estimatePace(short, day(10)), 0.8)).toBe(false)
    const longer = [0, 3, 6, 10, 14].map((d) => entry(d, steep(d)))
    expect(isPaceOverLossLimit(estimatePace(longer, day(14)), 0.8)).toBe(true)
    expect(isPaceOverLossLimit(estimatePace([entry(0, 80)], day(0)), 0.8)).toBe(false)
    expect(isPaceOverLossLimit(null, 0.8)).toBe(false)
    expect(isPaceOverLossLimit(estimatePace(longer, day(14)), Number.NaN)).toBe(false)
  })
})
