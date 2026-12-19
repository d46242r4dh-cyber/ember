import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../db'
import { addDays, startOfDayMs, todayISO } from '../dates'
import { updateSettings } from '../settings'
import type { MealEntry, Profile, WeightEntry } from '../types'
import { blendTdee, loadMeasuredTdee, loadTdeeEstimate } from './adaptive'
import { formulaTdee } from './targets'
import { loadTargets } from './useTargets'

const NOW = new Date(2026, 5, 15, 14, 30).getTime()
const TODAY = todayISO(NOW)

const PROFILE: Profile = {
  id: 'me',
  sex: 'male',
  birthYear: 1996,
  heightCm: 180,
  startWeightKg: 90,
  activity: 'moderate',
  units: 'metric',
  goal: 'lose',
  weeklyRateKg: 0.5,
  createdAt: 0,
  updatedAt: 0,
}

function meal(daysAgo: number, kcal: number, id = `m${daysAgo}-${kcal}`): MealEntry {
  const date = addDays(TODAY, -daysAgo)
  return {
    id,
    date,
    time: startOfDayMs(date) + 12 * 3_600_000,
    slot: 'lunch',
    title: 'Lunch',
    items: [],
    totals: { kcal, proteinG: 0, carbsG: 0, fatG: 0 },
    createdAt: 0,
    updatedAt: 0,
  }
}

/** Ten weeks of daily weigh-ins for someone burning 2,500 kcal and eating 2,000. */
function weighIns(): WeightEntry[] {
  return Array.from({ length: 71 }, (_, i) => {
    const date = addDays(TODAY, -(70 - i))
    return { id: `w${i}`, date, time: startOfDayMs(date) + 7 * 3_600_000, kg: 90 - (500 / 7700) * i }
  })
}

/** Two meals a day (1,200 + 800 kcal) for the 28 days before today, and a snack today. */
async function seedFourWeeks(): Promise<void> {
  await db.profile.put(PROFILE)
  await db.weights.bulkPut(weighIns())
  const meals = Array.from({ length: 28 }, (_, i) => [meal(i + 1, 1200), meal(i + 1, 800)]).flat()
  await db.meals.bulkPut([...meals, meal(0, 250)])
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

describe('loadTdeeEstimate', () => {
  it('is null without a profile', async () => {
    expect(await loadTdeeEstimate(NOW)).toBeNull()
    expect(await loadMeasuredTdee(NOW)).toBeNull()
  })

  it('is null with a profile but not enough data', async () => {
    await db.profile.put(PROFILE)
    await db.meals.bulkPut([meal(1, 2000), meal(2, 2000)])
    expect(await loadTdeeEstimate(NOW)).toBeNull()
    expect(await loadMeasuredTdee(NOW)).toBeNull()
  })

  it('measures expenditure from stored meals and weigh-ins', async () => {
    await seedFourWeeks()
    const estimate = await loadTdeeEstimate(NOW)
    expect(estimate).toMatchObject({ windowDays: 28, completeDays: 28, meanIntakeKcal: 2000, confidence: 'high', from: addDays(TODAY, -28), to: addDays(TODAY, -1) })
    expect(Math.abs((estimate?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(15)
  })
})

describe('loadMeasuredTdee', () => {
  it('returns the measured value blended with the formula', async () => {
    await seedFourWeeks()
    const estimate = await loadTdeeEstimate(NOW)
    const latestKg = 90 - (500 / 7700) * 70
    const expected = Math.round(blendTdee(formulaTdee(PROFILE, latestKg, NOW), estimate))
    const measured = await loadMeasuredTdee(NOW)
    expect(measured).toBe(expected)
    // The formula says about 2,840 for this person; the blend leans 85% toward the measured 2,500.
    expect(measured).toBeGreaterThan(2500)
    expect(measured).toBeLessThan(2600)
  })

  it('cannot be pushed more than 25% from the formula by careless logging', async () => {
    await db.profile.put(PROFILE)
    await db.weights.bulkPut(weighIns().map((w) => ({ ...w, kg: 85 })))
    // 1,300 kcal a day at a stable 85 kg would mean an expenditure of 1,300.
    await db.meals.bulkPut(Array.from({ length: 28 }, (_, i) => meal(i + 1, 1300)))
    expect((await loadTdeeEstimate(NOW))?.tdee).toBe(1300)
    expect(await loadMeasuredTdee(NOW)).toBe(Math.round(0.75 * formulaTdee(PROFILE, 85, NOW)))
  })
})

describe('loadTargets', () => {
  it('is null without a profile', async () => {
    expect(await loadTargets(NOW)).toBeNull()
  })

  it('uses the formula and the starting weight for a new profile', async () => {
    await db.profile.put(PROFILE)
    const state = await loadTargets(NOW)
    expect(state?.weightKg).toBe(90)
    expect(state?.targets.tdeeSource).toBe('formula')
    expect(state?.targets.tdee).toBe(Math.round(formulaTdee(PROFILE, 90, NOW)))
  })

  it('plans with the measured expenditure once there is enough data', async () => {
    await seedFourWeeks()
    const state = await loadTargets(NOW)
    const measured = await loadMeasuredTdee(NOW)
    expect(state?.weightKg).toBeCloseTo(90 - (500 / 7700) * 70, 9)
    expect(state?.targets.tdeeSource).toBe('measured')
    expect(state?.targets.tdee).toBe(measured)
    expect(state?.targets.kcal).toBe(Math.round(((measured ?? 0) - 550) / 10) * 10)
  })

  it('keeps to the formula when adaptive targets are switched off', async () => {
    await seedFourWeeks()
    await updateSettings({ adaptiveTargets: false })
    const state = await loadTargets(NOW)
    expect(state?.targets.tdeeSource).toBe('formula')
  })
})
