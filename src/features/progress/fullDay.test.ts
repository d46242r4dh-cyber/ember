import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { addDays, startOfDayMs } from '@/lib/dates'
import { MAX_TDEE_WINDOW_DAYS } from '@/lib/nutrition/adaptive'
import { loadCoach, type CoachState } from '@/lib/nutrition/coach'
import { completeDayMinKcal, isCompleteDay, loggedDays } from '@/lib/nutrition/fullDay'
import type { ISODate, MealEntry, MealSlot, Profile } from '@/lib/types'
import { eatingAverage, partlyLoggedDays } from './logic'

/*
 * One full-day rule on the whole Progress screen: the coach's "days of full
 * logging", the Eating card's averages and the Energy card's days of food (and
 * the measured burn behind it) count the same days. Worked out as
 * ProgressScreen and EatingCard do.
 */

const TODAY: ISODate = '2026-12-15'
const at = (date: ISODate, h: number, m = 0) => startOfDayMs(date) + (h * 60 + m) * 60_000

/** Born 2002, 165 cm, 62 kg, lightly active, losing to 55 kg: resting energy about 1,364 kcal, so 60% is about 818. */
const WOMAN: Profile = {
  id: 'me',
  sex: 'female',
  birthYear: 2002,
  heightCm: 165,
  startWeightKg: 62,
  activity: 'light',
  units: 'metric',
  goal: 'lose',
  targetWeightKg: 55,
  weeklyRateKg: 0.5,
  createdAt: at(addDays(TODAY, -30), 8),
  updatedAt: 0,
}

let n = 0
function meal(date: ISODate, slot: MealSlot, h: number, kcal: number): MealEntry {
  const time = at(date, h)
  return {
    id: `m${n++}`,
    date,
    time,
    slot,
    title: slot,
    items: [{ id: `i${n}`, name: slot, quantity: 1, unit: 'serving', nutrients: { kcal, proteinG: 15, carbsG: 20, fatG: 5 }, source: 'manual' }],
    totals: { kcal, proteinG: 15, carbsG: 20, fatG: 5 },
    createdAt: time + 60_000,
    updatedAt: time + 60_000,
  }
}

/** Three small meals a day (200, 250 and 300 kcal) on each of the last `days` days; `halfDays` of them hold breakfast and lunch only. */
function smallMeals(days: number, halfDays: readonly number[] = []): MealEntry[] {
  const out: MealEntry[] = []
  for (let d = 1; d <= days; d++) {
    const date = addDays(TODAY, -d)
    out.push(meal(date, 'breakfast', 8, 200), meal(date, 'lunch', 13, 250))
    if (!halfDays.includes(d)) out.push(meal(date, 'dinner', 19, 300))
  }
  return out
}

/** What the Progress screen shows about eating, from the coach and the meals, as ProgressScreen and EatingCard work it out. */
async function progressScreen(meals: MealEntry[], weighInDays: number) {
  await Promise.all(db.tables.map((table) => table.clear()))
  await db.profile.put(WOMAN)
  await db.weights.bulkPut(
    Array.from({ length: weighInDays }, (_, i) => {
      const date = addDays(TODAY, -weighInDays + 1 + i)
      return { id: `w${i}`, date, time: at(date, 7), kg: Math.round((62 - 0.07 * i) * 10) / 10 }
    }),
  )
  await db.meals.bulkPut(meals)
  const coach: CoachState | null = await loadCoach(at(TODAY, 18), 10)
  if (!coach) throw new Error('no coach')
  const shown = await db.meals.where('date').between(addDays(TODAY, -28), TODAY, true, true).toArray()
  const days = loggedDays(shown, addDays(TODAY, -28), TODAY, coach.targets.bmr)
  const minKcal = completeDayMinKcal(coach.targets.bmr)
  const windowStart = addDays(TODAY, -MAX_TDEE_WINDOW_DAYS)
  return {
    coach,
    floor: coach.insights.find((i) => i.id === 'below-floor'),
    week: eatingAverage(days, 7, TODAY, { minKcal }),
    skipped: partlyLoggedDays(days, TODAY, minKcal, 28),
    burnDays: days.filter((d) => d.date >= windowStart && d.date < TODAY && isCompleteDay(d, minKcal)).length,
  }
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

describe('full days of logging on the Progress screen', () => {
  it('counts three small meals as a full day in the coach, the Eating card and the measured burn alike', async () => {
    const screen = await progressScreen(smallMeals(20), 21)
    // The coach: 750 kcal over 7 days of full logging.
    expect(screen.floor?.body).toContain('averaged 750 kcal over the last 7 days of full logging')
    // The Eating card: the same 7 days, and none left out as partly logged.
    expect(screen.week).toMatchObject({ days: 7, kcal: 750 })
    expect(screen.skipped).toBe(0)
    // The Energy card: 20 days of food, and the burn is measured from them.
    expect(screen.burnDays).toBe(20)
    const estimate = screen.coach.tdeeEstimate
    expect(estimate).not.toBeNull()
    expect(estimate?.meanIntakeKcal).toBe(750)
    expect(estimate?.completeDays).toBe(estimate?.windowDays)
  })

  it('leaves a half-logged day out everywhere', async () => {
    // Days 2 and 5 hold breakfast and lunch only (450 kcal).
    const screen = await progressScreen(smallMeals(20, [2, 5]), 21)
    expect(screen.floor?.body).toContain('over the last 5 days of full logging')
    expect(screen.week).toMatchObject({ days: 7, kcal: 750 })
    expect(screen.skipped).toBe(2)
    expect(screen.burnDays).toBe(18)
    const estimate = screen.coach.tdeeEstimate
    expect(estimate?.meanIntakeKcal).toBe(750)
    expect(estimate?.completeDays).toBe((estimate?.windowDays ?? 0) - 2)
  })
})
