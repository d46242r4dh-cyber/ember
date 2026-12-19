/**
 * Day-level sums and times for the food diary and the meal editor. Pure: the
 * current time is always passed in.
 */
import { diffDays, formatDay, fromISODate, todayISO } from '@/lib/dates'
import { itemTotals, sumNutrients, ZERO_NUTRIENTS } from '@/lib/nutrients'
import type { FoodItem, ISODate, MealEntry, MealSlot, Nutrients } from '@/lib/types'
import { formatKcal } from '@/lib/units'
import { formatAmount } from './format'

/** Diary order of the meal slots. */
export const SLOT_ORDER: readonly MealSlot[] = ['breakfast', 'lunch', 'dinner', 'snack']

/** Clock time a meal is given when it is logged for a day other than today. */
const SLOT_CLOCK: Record<MealSlot, [hours: number, minutes: number]> = {
  breakfast: [8, 0],
  lunch: [12, 30],
  dinner: [19, 0],
  snack: [15, 30],
}

export interface SlotGroup {
  slot: MealSlot
  /** Oldest first. */
  meals: MealEntry[]
  kcal: number
}

/** The day's meals grouped by slot, in diary order; slots with nothing logged come back empty. */
export function mealsBySlot(meals: readonly MealEntry[]): SlotGroup[] {
  return SLOT_ORDER.map((slot) => {
    const own = meals.filter((meal) => meal.slot === slot).sort((a, b) => a.time - b.time)
    return { slot, meals: own, kcal: own.reduce((sum, meal) => sum + safe(meal.totals.kcal), 0) }
  })
}

function safe(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * What is in a meal, on one line under its title: "Scrambled eggs, sourdough
 * toast, butter". When that would only repeat the title, the amount (for a
 * single food) or the number of items is shown instead.
 */
export function mealSummary(meal: Pick<MealEntry, 'items' | 'title'>): string {
  const named = meal.items.filter((item) => item.name.trim() !== '')
  if (named.length === 0) return 'No items'
  const names = named.map((item) => item.name.trim())
  const first = names.slice(0, 4).join(', ')
  const list = names.length > 4 ? `${first} and ${names.length - 4} more` : first
  const only = named.length === 1 ? named[0] : undefined
  if (only) {
    const amount = formatAmount(only.quantity, only.unit)
    return only.brand ? `${only.brand}, ${amount}` : amount
  }
  const title = meal.title.trim().toLowerCase()
  return title === list.toLowerCase() || title === names.join(', ').toLowerCase() ? `${names.length} items` : list
}

/**
 * The day's calorie budget: the target, plus energy burned in workouts when
 * the person has chosen to eat those calories back (Settings).
 */
export function dayBudgetKcal(targetKcal: number, workouts: readonly { kcal?: number }[], eatBack: boolean): number {
  const target = safe(targetKcal)
  if (!eatBack) return target
  return target + workouts.reduce((sum, workout) => sum + safe(workout.kcal), 0)
}

export interface DayAfterSaving {
  /** Everything on the day once this meal is saved. */
  totals: Nutrients
  /** Budget minus the day's calories; negative when over. Null when there is no budget to compare with. */
  leftKcal: number | null
}

/**
 * How the day would stand after saving a meal: every other meal on the day
 * plus this one. When the meal is already stored (an edit), its stored version
 * is left out so it is not counted twice.
 */
export function dayAfterSaving(dayMeals: readonly MealEntry[], meal: { id: string; items: readonly FoodItem[] }, budgetKcal: number | null): DayAfterSaving {
  const others = dayMeals.filter((m) => m.id !== meal.id).map((m) => m.totals)
  const named = meal.items.filter((item) => item.name.trim() !== '')
  const totals = sumNutrients([...others, named.length > 0 ? itemTotals(named) : { ...ZERO_NUTRIENTS }])
  const usable = budgetKcal !== null && Number.isFinite(budgetKcal) && budgetKcal > 0 && Number.isFinite(totals.kcal)
  return { totals, leftKcal: usable ? Math.round(budgetKcal - totals.kcal) : null }
}

/** "Leaves 620 kcal for today", or how far over the day would be. */
export function afterSavingText(leftKcal: number, date: ISODate, today: ISODate): string {
  const isToday = date === today
  const name = formatDay(date, today)
  const day = name === 'Yesterday' ? 'yesterday' : name
  if (leftKcal >= 0) return isToday ? `Leaves ${formatKcal(leftKcal)} kcal for today` : `Leaves ${formatKcal(leftKcal)} kcal for ${day}`
  return isToday ? `Takes today ${formatKcal(-leftKcal)} kcal over the target` : `Takes ${day} ${formatKcal(-leftKcal)} kcal over the target`
}

/** A moment on a calendar day, built from local clock parts so daylight-saving changes cannot shift the day. */
export function atDayTime(date: ISODate, hours: number, minutes: number): number {
  const day = fromISODate(date)
  const h = Number.isFinite(hours) ? Math.min(23, Math.max(0, Math.floor(hours))) : 12
  const m = Number.isFinite(minutes) ? Math.min(59, Math.max(0, Math.floor(minutes))) : 0
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime()
}

/** Local clock time of a moment. */
export function timeOfDay(ms: number): { hours: number; minutes: number } {
  const d = new Date(ms)
  return { hours: d.getHours(), minutes: d.getMinutes() }
}

/** "08:05", the value an <input type="time"> takes. */
export function toTimeInput(ms: number): string {
  const { hours, minutes } = timeOfDay(ms)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

/** Read "08:05" from a time input; null for anything else. */
export function parseTimeInput(text: string): { hours: number; minutes: number } | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(text.trim())
  if (!m) return null
  const hours = Number(m[1])
  const minutes = Number(m[2])
  if (hours > 23 || minutes > 59) return null
  return { hours, minutes }
}

/**
 * When a new meal is taken to have been eaten: now for today, otherwise the
 * usual clock time of its slot on that day (noon when the slot is not known).
 */
export function timeForNewMeal(date: ISODate, slot: MealSlot | undefined, now: number): number {
  if (date === todayISO(now)) return now
  const [hours, minutes] = slot ? SLOT_CLOCK[slot] : [12, 0]
  return atDayTime(date, hours, minutes)
}

/** True when the day is in the future relative to `now`. */
export function isFutureDay(date: ISODate, now: number): boolean {
  return diffDays(todayISO(now), date) > 0
}

export interface DayDetails {
  /** Each sum is null when no logged item carries a value for it, so "unknown" is never shown as zero. */
  fiberG: number | null
  sugarG: number | null
  satFatG: number | null
  sodiumMg: number | null
  /** False when at least one logged item has no value for one of these, so the sums are lower bounds. */
  complete: boolean
}

const DETAIL_KEYS = ['fiberG', 'sugarG', 'satFatG', 'sodiumMg'] as const

/** Fibre, sugar, saturated fat and sodium for the day, and whether every item contributed a value. */
export function dayDetails(meals: readonly MealEntry[]): DayDetails {
  const out: DayDetails = { fiberG: null, sugarG: null, satFatG: null, sodiumMg: null, complete: true }
  for (const meal of meals) {
    for (const item of meal.items) {
      for (const key of DETAIL_KEYS) {
        const value = item.nutrients[key]
        if (value === undefined || !Number.isFinite(value)) out.complete = false
        else out[key] = (out[key] ?? 0) + Math.max(0, value)
      }
    }
  }
  return out
}
