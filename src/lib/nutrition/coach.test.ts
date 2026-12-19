import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../db'
import { addDays, startOfDayMs, todayISO } from '../dates'
import type { MealEntry, Profile, Workout } from '../types'
import { loadCoach } from './coach'

const NOW = new Date(2026, 5, 15, 16, 30).getTime()
const TODAY = todayISO(NOW)
const ago = (n: number) => addDays(TODAY, -n)

const PROFILE: Profile = {
  id: 'me',
  sex: 'male',
  birthYear: 1996,
  heightCm: 180,
  startWeightKg: 90,
  activity: 'moderate',
  units: 'metric',
  goal: 'lose',
  targetWeightKg: 80,
  weeklyRateKg: 0.5,
  createdAt: startOfDayMs(ago(70)),
  updatedAt: 0,
}

function meal(daysAgo: number, kcal: number, proteinG: number): MealEntry {
  const date = ago(daysAgo)
  return { id: `m${daysAgo}`, date, time: startOfDayMs(date) + 12 * 3_600_000, slot: 'lunch', title: 'Food', items: [], totals: { kcal, proteinG, carbsG: 0, fatG: 0 }, createdAt: 0, updatedAt: 0 }
}

function workout(daysAgo: number): Workout {
  const date = ago(daysAgo)
  return { id: `x${daysAgo}`, date, startedAt: startOfDayMs(date) + 18 * 3_600_000, title: 'Lift', exercises: [], createdAt: 0, updatedAt: 0 }
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

describe('loadCoach', () => {
  it('is null without a profile', async () => {
    expect(await loadCoach(NOW)).toBeNull()
  })

  it('works for a brand-new profile with no data', async () => {
    await db.profile.put({ ...PROFILE, createdAt: NOW })
    const coach = await loadCoach(NOW)
    expect(coach).toMatchObject({ trend: [], weeklyRateKg: null, tdeeEstimate: null, loggingStreak: { current: 0, best: 0 }, weighInStreak: { current: 0, best: 0 } })
    expect(coach?.projection.status).toBe('no-data')
    expect(coach?.input).toMatchObject({ hourNow: 16, lastWeighInDaysAgo: null, lastWorkoutDaysAgo: null, workoutsLast7Days: 0, readiness: null, sleepMinLastNight: null, hasBand: false })
    expect(coach?.insights.map((i) => i.id)).toEqual(['log-first-meal', 'weigh-in-due'])
  })

  it('assembles the whole picture from stored data', async () => {
    await db.profile.put(PROFILE)
    // Ten weeks of daily weigh-ins losing 500 kcal a day's worth, up to yesterday.
    await db.weights.bulkPut(Array.from({ length: 70 }, (_, i) => {
      const date = ago(70 - i)
      return { id: `w${i}`, date, time: startOfDayMs(date) + 7 * 3_600_000, kg: 90 - (500 / 7700) * i }
    }))
    await db.meals.bulkPut([...Array.from({ length: 30 }, (_, i) => meal(i + 1, 2000, 150)), meal(0, 1500, 60)])
    await db.workouts.bulkPut([workout(1), workout(3), workout(5), workout(9)])
    await db.dailyHealth.put({ date: TODAY, readiness: 72, sleepMin: 440, computedAt: NOW })
    await db.devices.put({ id: 'band', name: 'Band', generation: 'hrs' })

    const coach = await loadCoach(NOW)
    expect(coach).not.toBeNull()
    if (!coach) return
    expect(coach.trend).toHaveLength(71)
    expect(coach.trend[70]).toMatchObject({ date: TODAY, kg: null })
    // True pace is -0.4545 kg a week; today has no weigh-in yet, which flattens the last day a little.
    expect(coach.weeklyRateKg).toBeCloseTo(-0.45, 1)
    expect(coach.tdeeEstimate?.confidence).toBe('high')
    expect(coach.targets.tdeeSource).toBe('measured')
    expect(coach.projection.status).toBe('on-track')
    expect(coach.projection.projectedDate).not.toBeNull()
    expect(coach.loggingStreak).toEqual({ current: 31, best: 31 })
    expect(coach.weighInStreak).toEqual({ current: 70, best: 70 })
    expect(coach.input).toMatchObject({ lastWeighInDaysAgo: 1, workoutsLast7Days: 3, lastWorkoutDaysAgo: 1, readiness: 72, sleepMinLastNight: 440, hasBand: true, adaptiveTargets: true })
    expect(coach.input.todayTotals).toMatchObject({ kcal: 1500, proteinG: 60 })
    expect(coach.input.recentDays).toHaveLength(14)
    expect(coach.input.recentDays[13]).toMatchObject({ date: ago(1), logged: true })
    // Measured expenditure (2,500) is 12% under the formula (2,843), so that note outranks the second piece of good news.
    expect(coach.insights.map((i) => i.id)).toEqual(['protein-gap', 'tdee-adjusted', 'goal-progress'])
    expect(await loadCoach(NOW, 1)).toMatchObject({ insights: [{ id: 'protein-gap' }] })
  })
})

describe('plans under the calorie floor', () => {
  const weighIn = (daysAgo: number, kg: number) => {
    const date = ago(daysAgo)
    return { id: `w${daysAgo}`, date, time: startOfDayMs(date) + 7 * 3_600_000, kg }
  }
  const belowFloorText = (coach: Awaited<ReturnType<typeof loadCoach>>) => coach?.insights.find((i) => i.id === 'below-floor')?.body ?? null

  it('does not warn someone who eats exactly the plan the app gave her', async () => {
    // 48 kg, 152 cm, 65, mostly sitting: maintenance is 1,133 kcal, under the 1,200 floor, so the plan to lose is 1,130.
    await db.profile.put({ ...PROFILE, sex: 'female', birthYear: 1961, heightCm: 152, startWeightKg: 48, activity: 'sedentary', targetWeightKg: 45, weeklyRateKg: 0.25 })
    await db.weights.put(weighIn(8, 48))
    const before = await loadCoach(NOW, 10)
    expect(before?.targets).toMatchObject({ kcal: 1130, limitedBy: 'floor' })
    await db.meals.bulkPut(Array.from({ length: 7 }, (_, i) => meal(i + 1, 1130, 60)))
    expect(belowFloorText(await loadCoach(NOW, 10))).toBeNull()
  })

  it('does not let a month of low logs at a flat weight plan a loss under the floor', async () => {
    // 60 kg, 160 cm, 40, mostly sitting, logging 1,100 kcal a day for a month while the weight stays flat.
    await db.profile.put({ ...PROFILE, sex: 'female', birthYear: 1986, heightCm: 160, startWeightKg: 60, activity: 'sedentary', targetWeightKg: 55, weeklyRateKg: 0.5 })
    await db.weights.bulkPut(Array.from({ length: 46 }, (_, i) => weighIn(45 - i, 60 + ((45 - i) % 3 === 0 ? 0.2 : (45 - i) % 3 === 1 ? -0.1 : 0))))
    await db.meals.bulkPut(Array.from({ length: 30 }, (_, i) => meal(i + 1, 1100, 60)))
    const coach = await loadCoach(NOW, 10)
    expect(coach?.targets).toMatchObject({ tdeeSource: 'measured', kcal: 1200, limitedBy: 'floor' })
    expect(coach?.targets.tdee).toBeLessThan(1200)
    // She eats under the floor, and the warning asks for the same 1,200 her plan now says.
    expect(belowFloorText(coach)).toContain('at least 1,200 kcal')
  })
})

describe('maintaining after reaching a goal', () => {
  it('measures holding the new weight against that weight, not the starting one', async () => {
    // What setup and goal settings store on switching to maintain: the start stays 86 kg, the target becomes the weight that day.
    await db.profile.put({ ...PROFILE, sex: 'male', startWeightKg: 86, goal: 'maintain', targetWeightKg: 77.5, weeklyRateKg: 0 })
    // 120 days of steady loss from 86 to 77.5 kg, then 40 days holding 77.5 (within 0.2 kg).
    await db.weights.bulkPut(Array.from({ length: 161 }, (_, i) => {
      const date = ago(160 - i)
      const kg = i < 120 ? 86 - (8.5 * i) / 120 : 77.5 + (i % 2 === 0 ? 0.2 : -0.2)
      return { id: `w${i}`, date, time: startOfDayMs(date) + 7 * 3_600_000, kg: Math.round(kg * 10) / 10 }
    }))
    const coach = await loadCoach(NOW, 10)
    expect(coach?.projection.status).toBe('on-track')
    expect(coach?.projection.remainingKg).toBeLessThan(1)
  })
})
