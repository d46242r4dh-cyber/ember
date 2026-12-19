import { toISODate } from '../dates'
import { totalsByDay } from '../queries'
import type { ISODate, MealEntry, MealSlot, Nutrients } from '../types'

/*
 * Which days of logged food are complete enough to average. One rule for the
 * coach's notes, the Eating card's averages and the measured burn, so that
 * Today and Progress never call the same day full in one place and half-logged
 * in another.
 */

/** A day logged above this is treated as a typing mistake rather than a meal plan. */
export const MAX_PLAUSIBLE_DAY_KCAL = 10_000

/**
 * Smallest logged energy for a day to count as completely logged on its total
 * alone: 60% of resting expenditure, or 800 kcal when that is unknown. Days
 * under it are far more often a forgotten dinner than a real day of eating,
 * unless breakfast, lunch and dinner each hold a meal (see isCompleteDay).
 */
export function completeDayMinKcal(bmr?: number | null): number {
  return typeof bmr === 'number' && Number.isFinite(bmr) && bmr > 0 ? 0.6 * bmr : 800
}

/** The main meals of a day: with a meal in each, the day counts as completely logged whatever its total. */
export const MAIN_MEALS: readonly MealSlot[] = ['breakfast', 'lunch', 'dinner']

/**
 * A main meal counts toward a full day from this share of resting expenditure
 * (about 135 to 180 kcal for most adults): a piece of fruit or a snack bar the
 * clock happened to file as dinner does not stand in for a dinner.
 */
export const MEAL_MIN_BMR_FRACTION = 0.1

/**
 * The hours in which the app files a meal logged as it is eaten under Snacks
 * (slotForTime) although it is often a late lunch: a snack logged then, as it
 * is eaten, counts toward lunch.
 */
export const LATE_LUNCH_HOURS: readonly [from: number, to: number] = [15, 17]

/**
 * "As it is eaten": saved within this long of the time it was eaten. A snack
 * typed in later, at 21:00 for 15:30, stays a snack.
 */
export const LOGGED_AS_EATEN_MS = 30 * 60_000

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const pos = (v: unknown): v is number => fin(v) && v > 0

/**
 * The main meal a logged meal counts toward for a full day, or null for a
 * snack. A meal does not record whether its slot came from the clock or from
 * the person, so a snack added with "Add to snacks" between 15:00 and 17:00,
 * as it is eaten, counts toward lunch too; one typed in later does not.
 */
function mainMealOf(meal: MealEntry): MealSlot | null {
  if (MAIN_MEALS.includes(meal.slot)) return meal.slot
  if (meal.slot !== 'snack' || !fin(meal.time) || !fin(meal.createdAt)) return null
  // Only for a meal logged as it was eaten; one typed in later stays a snack.
  const asEaten = Math.abs(meal.createdAt - meal.time) <= LOGGED_AS_EATEN_MS
  const hour = new Date(meal.time).getHours()
  return asEaten && toISODate(meal.time) === meal.date && hour >= LATE_LUNCH_HOURS[0] && hour < LATE_LUNCH_HOURS[1] ? 'lunch' : null
}

/** One day of logged food: its totals, whether anything was logged, and (from loggedDays) whether it holds the three main meals. */
export interface LoggedDay {
  date: ISODate
  totals: Nutrients
  logged: boolean
  /** Breakfast, lunch and dinner each hold a meal that day, not just a snack (see loggedDays). */
  mainMeals?: boolean
}

/**
 * The days from `from` to `to` (both included): the totals of each day, and
 * whether breakfast, lunch and dinner each hold a meal. A main meal is what is
 * logged under it (a snack logged as it is eaten between 15:00 and 17:00 counts
 * toward lunch, see LATE_LUNCH_HOURS), and it counts once it reaches a tenth of
 * resting expenditure (`bmr`; without one, any energy counts).
 */
export function loggedDays(meals: readonly MealEntry[], from: ISODate, to: ISODate, bmr?: number | null): LoggedDay[] {
  const minMealKcal = pos(bmr) ? MEAL_MIN_BMR_FRACTION * bmr : 0
  const byDay = new Map<ISODate, Map<MealSlot, number>>()
  for (const meal of meals) {
    const kcal = meal.totals?.kcal
    const main = mainMealOf(meal)
    if (main === null || !pos(kcal)) continue
    const day = byDay.get(meal.date) ?? new Map<MealSlot, number>()
    day.set(main, (day.get(main) ?? 0) + kcal)
    byDay.set(meal.date, day)
  }
  return totalsByDay(meals, from, to).map((day) => {
    const mains = byDay.get(day.date)
    return { ...day, mainMeals: MAIN_MEALS.every((slot) => (mains?.get(slot) ?? 0) >= minMealKcal && mains?.has(slot) === true) }
  })
}

/**
 * True for a day that can be trusted as completely logged: it reaches
 * `minKcal` (completeDayMinKcal: 60% of resting expenditure), or breakfast,
 * lunch and dinner each hold a meal (see loggedDays). Either way it must have
 * some energy and stay under 10,000 kcal, which would be a typing mistake.
 */
export function isCompleteDay(day: LoggedDay, minKcal: number): boolean {
  const kcal = day.totals.kcal
  if (!day.logged || !pos(kcal) || kcal > MAX_PLAUSIBLE_DAY_KCAL) return false
  return kcal >= minKcal || day.mainMeals === true
}
