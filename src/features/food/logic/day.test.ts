import { describe, expect, it } from 'vitest'
import { toISODate } from '@/lib/dates'
import type { FoodItem, MealEntry, MealSlot, Nutrients } from '@/lib/types'
import {
  afterSavingText,
  atDayTime,
  dayAfterSaving,
  dayBudgetKcal,
  dayDetails,
  isFutureDay,
  mealsBySlot,
  mealSummary,
  parseTimeInput,
  timeForNewMeal,
  timeOfDay,
  toTimeInput,
} from './day'

function food(name: string, nutrients: Partial<Nutrients> = {}): FoodItem {
  return { id: name, name, quantity: 1, unit: 'serving', nutrients: { kcal: 100, proteinG: 5, carbsG: 10, fatG: 4, ...nutrients }, source: 'manual' }
}

function meal(id: string, slot: MealSlot, kcal: number, time = 0, items: FoodItem[] = [food('Thing', { kcal })]): MealEntry {
  return { id, date: '2026-12-18', time, slot, title: id, items, totals: { kcal, proteinG: 10, carbsG: 20, fatG: 5 }, createdAt: 0, updatedAt: 0 }
}

describe('mealsBySlot', () => {
  it('groups in diary order, oldest first, with a subtotal', () => {
    const groups = mealsBySlot([meal('d', 'dinner', 700), meal('b2', 'breakfast', 150, 9), meal('b1', 'breakfast', 300, 8)])
    expect(groups.map((g) => g.slot)).toEqual(['breakfast', 'lunch', 'dinner', 'snack'])
    expect(groups[0]?.meals.map((m) => m.id)).toEqual(['b1', 'b2'])
    expect(groups[0]?.kcal).toBe(450)
    expect(groups[1]?.meals).toEqual([])
    expect(groups[1]?.kcal).toBe(0)
  })

  it('ignores broken totals in the subtotal', () => {
    expect(mealsBySlot([meal('a', 'lunch', Number.NaN), meal('b', 'lunch', 200)])[1]?.kcal).toBe(200)
  })
})

describe('mealSummary', () => {
  it('lists what is in the meal', () => {
    expect(mealSummary({ title: 'Breakfast', items: [food('Eggs'), food('Toast'), food(' Butter ')] })).toBe('Eggs, Toast, Butter')
  })

  it('shortens long meals and names empty ones', () => {
    expect(mealSummary({ title: 'Big', items: ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => food(n)) })).toBe('a, b, c, d and 2 more')
    expect(mealSummary({ title: 'x', items: [food('')] })).toBe('No items')
  })

  it('does not repeat the title', () => {
    expect(mealSummary({ title: 'Eggs, Toast', items: [food('Eggs'), food('Toast')] })).toBe('2 items')
    expect(mealSummary({ title: 'Banana', items: [{ ...food('Banana'), quantity: 2, unit: 'medium' }] })).toBe('2 medium')
    expect(mealSummary({ title: 'Yoghurt', items: [{ ...food('Greek yoghurt'), quantity: 150, unit: 'g', brand: 'Fage' }] })).toBe('Fage, 150 g')
  })
})

describe('dayBudgetKcal', () => {
  it('is the target unless exercise is eaten back', () => {
    expect(dayBudgetKcal(2200, [{ kcal: 300 }], false)).toBe(2200)
    expect(dayBudgetKcal(2200, [{ kcal: 300 }, {}, { kcal: 120 }], true)).toBe(2620)
  })

  it('never returns NaN or a negative budget', () => {
    expect(dayBudgetKcal(Number.NaN, [], true)).toBe(0)
    expect(dayBudgetKcal(2000, [{ kcal: Number.NaN }, { kcal: -50 }], true)).toBe(2000)
  })
})

describe('dayAfterSaving', () => {
  const day = [meal('a', 'breakfast', 400), meal('b', 'lunch', 600)]

  it('adds a new meal to what is already on the day', () => {
    const after = dayAfterSaving(day, { id: 'new', items: [food('Soup', { kcal: 380 })] }, 2000)
    expect(after.totals.kcal).toBe(1380)
    expect(after.leftKcal).toBe(620)
  })

  it('does not count an edited meal twice', () => {
    const after = dayAfterSaving(day, { id: 'b', items: [food('Soup', { kcal: 500 })] }, 2000)
    expect(after.totals.kcal).toBe(900)
    expect(after.leftKcal).toBe(1100)
  })

  it('goes negative when the day is over', () => {
    expect(dayAfterSaving(day, { id: 'new', items: [food('Feast', { kcal: 1500 })] }, 2000).leftKcal).toBe(-500)
  })

  it('leaves out unnamed lines, which will not be saved', () => {
    const after = dayAfterSaving(day, { id: 'new', items: [food('', { kcal: 900 }), food('Tea', { kcal: 5 })] }, 2000)
    expect(after.totals.kcal).toBe(1005)
  })

  it('has no "left" without a usable budget', () => {
    expect(dayAfterSaving(day, { id: 'new', items: [] }, null).leftKcal).toBeNull()
    expect(dayAfterSaving(day, { id: 'new', items: [] }, 0).leftKcal).toBeNull()
    expect(dayAfterSaving(day, { id: 'new', items: [] }, Number.NaN).leftKcal).toBeNull()
    expect(dayAfterSaving([], { id: 'new', items: [] }, 2000)).toEqual({ totals: { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 }, leftKcal: 2000 })
  })
})

describe('afterSavingText', () => {
  it('says what is left today', () => {
    expect(afterSavingText(620, '2026-12-19', '2026-12-19')).toBe('Leaves 620 kcal for today')
    expect(afterSavingText(0, '2026-12-19', '2026-12-19')).toBe('Leaves 0 kcal for today')
  })

  it('says how far over without judging', () => {
    expect(afterSavingText(-140, '2026-12-19', '2026-12-19')).toBe('Takes today 140 kcal over the target')
  })

  it('names other days', () => {
    expect(afterSavingText(1240, '2026-12-18', '2026-12-19')).toBe('Leaves 1,240 kcal for yesterday')
    expect(afterSavingText(-10, '2026-12-18', '2026-12-19')).toBe('Takes yesterday 10 kcal over the target')
    expect(afterSavingText(300, '2026-12-10', '2026-12-19')).toMatch(/^Leaves 300 kcal for .*10/)
  })
})

describe('times', () => {
  it('builds a moment on the right local day', () => {
    const ms = atDayTime('2026-12-18', 8, 5)
    expect(toISODate(ms)).toBe('2026-12-18')
    expect(timeOfDay(ms)).toEqual({ hours: 8, minutes: 5 })
    expect(toTimeInput(ms)).toBe('08:05')
  })

  it('clamps clock parts that are out of range', () => {
    expect(timeOfDay(atDayTime('2026-12-18', 99, -4))).toEqual({ hours: 23, minutes: 0 })
    expect(timeOfDay(atDayTime('2026-12-18', Number.NaN, Number.NaN))).toEqual({ hours: 12, minutes: 0 })
    expect(toISODate(atDayTime('2026-03-29', 2, 30))).toBe('2026-03-29')
  })

  it('reads a time field', () => {
    expect(parseTimeInput('08:05')).toEqual({ hours: 8, minutes: 5 })
    expect(parseTimeInput('23:59:10')).toEqual({ hours: 23, minutes: 59 })
    expect(parseTimeInput('24:00')).toBeNull()
    expect(parseTimeInput('12:60')).toBeNull()
    expect(parseTimeInput('')).toBeNull()
  })

  it('uses now for today and the usual time of the slot for other days', () => {
    const now = atDayTime('2026-12-19', 14, 20)
    expect(timeForNewMeal('2026-12-19', 'dinner', now)).toBe(now)
    expect(toTimeInput(timeForNewMeal('2026-12-17', 'breakfast', now))).toBe('08:00')
    expect(toTimeInput(timeForNewMeal('2026-12-17', 'dinner', now))).toBe('19:00')
    expect(toTimeInput(timeForNewMeal('2026-12-17', undefined, now))).toBe('12:00')
    expect(toISODate(timeForNewMeal('2026-12-17', 'snack', now))).toBe('2026-12-17')
  })

  it('knows a future day', () => {
    const now = atDayTime('2026-12-19', 23, 59)
    expect(isFutureDay('2026-12-20', now)).toBe(true)
    expect(isFutureDay('2026-12-19', now)).toBe(false)
    expect(isFutureDay('2026-12-01', now)).toBe(false)
  })
})

describe('dayDetails', () => {
  it('adds up fibre, sugar, saturated fat and sodium', () => {
    const full = { fiberG: 4, sugarG: 10, satFatG: 2, sodiumMg: 300 }
    const details = dayDetails([meal('a', 'lunch', 1, 0, [food('x', full), food('y', full)]), meal('b', 'dinner', 1, 0, [food('z', full)])])
    expect(details).toEqual({ fiberG: 12, sugarG: 30, satFatG: 6, sodiumMg: 900, complete: true })
  })

  it('flags sums that are lower bounds', () => {
    const details = dayDetails([meal('a', 'lunch', 1, 0, [food('x', { fiberG: 4, sugarG: 10, satFatG: 2, sodiumMg: 300 }), food('y')])])
    expect(details.fiberG).toBe(4)
    expect(details.complete).toBe(false)
  })

  it('keeps unknown apart from zero', () => {
    const details = dayDetails([meal('a', 'lunch', 1, 0, [food('x', { fiberG: 0 }), food('y')])])
    expect(details.fiberG).toBe(0)
    expect(details.sugarG).toBeNull()
    expect(details.sodiumMg).toBeNull()
    expect(details.complete).toBe(false)
  })

  it('is complete and unknown for an empty day, and never NaN', () => {
    expect(dayDetails([])).toEqual({ fiberG: null, sugarG: null, satFatG: null, sodiumMg: null, complete: true })
    const odd = dayDetails([meal('a', 'lunch', 1, 0, [food('x', { fiberG: Number.NaN, sugarG: -3, satFatG: 1, sodiumMg: 10 })])])
    expect(odd.fiberG).toBeNull()
    expect(odd.sugarG).toBe(0)
    expect(odd.complete).toBe(false)
  })
})
