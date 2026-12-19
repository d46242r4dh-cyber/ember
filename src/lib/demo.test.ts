import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from './db'
import { clearAllData, hasOwnData, OwnDataError, seedDemoData } from './demo'
import { updateSettings } from './settings'
import type { MealEntry, Profile } from './types'

const NOW = new Date(2026, 11, 19, 13, 0).getTime()
const DAY = 86_400_000

const OWN_PROFILE: Profile = {
  id: 'me',
  name: 'Robin',
  sex: 'female',
  birthYear: 1992,
  heightCm: 168,
  startWeightKg: 70,
  activity: 'light',
  units: 'metric',
  goal: 'lose',
  targetWeightKg: 64,
  weeklyRateKg: 0.25,
  calorieTargetOverride: 1650,
  createdAt: NOW - 20 * DAY,
  updatedAt: NOW - 5 * DAY,
}

const OWN_BREAKFAST: MealEntry = {
  id: 'own-meal-1',
  date: '2026-12-19',
  time: new Date(2026, 11, 19, 8, 0).getTime(),
  slot: 'breakfast',
  title: 'Toast',
  items: [{ id: 'i1', name: 'Toast', quantity: 2, unit: 'slices', nutrients: { kcal: 220, proteinG: 8, carbsG: 40, fatG: 3 }, source: 'manual' }],
  totals: { kcal: 220, proteinG: 8, carbsG: 40, fatG: 3 },
  createdAt: NOW - 3600_000,
  updatedAt: NOW - 3600_000,
}

async function everything(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const table of db.tables) out[table.name] = await table.toArray()
  return out
}

beforeEach(async () => {
  await clearAllData()
})

describe('seedDemoData', () => {
  // Sample records mixed into the person's own (a second weigh-in today, Sam's meals in their
  // diary, Sam's profile in place of theirs) could not be told apart again once Undo is gone.
  it('refuses, changing nothing, on a phone that holds the person\'s own records', async () => {
    await db.profile.put(OWN_PROFILE)
    await db.meals.put(OWN_BREAKFAST)
    await db.weights.put({ id: 'own-w-1', date: '2026-12-19', time: new Date(2026, 11, 19, 7, 30).getTime(), kg: 68.4 })
    await updateSettings({ waterGoalMl: 2000 })
    const before = await everything()

    expect(await hasOwnData()).toBe(true)
    await expect(seedDemoData({ now: NOW })).rejects.toBeInstanceOf(OwnDataError)
    expect(await everything()).toEqual(before)
  })

  it('refuses on a phone that holds only the person\'s own profile', async () => {
    await db.profile.put(OWN_PROFILE)
    await expect(seedDemoData({ now: NOW })).rejects.toBeInstanceOf(OwnDataError)
    expect(await db.profile.get('me')).toEqual(OWN_PROFILE)
    expect(await db.meals.count()).toBe(0)
  })

  it('loads on an empty phone, and again over its own sample, but not once the person has logged something', async () => {
    expect(await hasOwnData()).toBe(false)
    await seedDemoData({ now: NOW, days: 7 })
    expect((await db.profile.get('me'))?.name).toBe('Sam')
    expect(await hasOwnData()).toBe(false)

    await seedDemoData({ now: NOW + DAY, days: 7 })
    expect(await db.meals.where('date').equals('2026-12-20').count()).toBeGreaterThan(0)

    await db.weights.put({ id: 'own-w-2', date: '2026-12-20', time: NOW + DAY, kg: 84 })
    await expect(seedDemoData({ now: NOW + DAY, days: 7 })).rejects.toBeInstanceOf(OwnDataError)
  })
})
