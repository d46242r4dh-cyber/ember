import { useLiveQuery } from 'dexie-react-hooks'
import { db } from './db'
import { addDays, todayISO } from './dates'
import { newId } from './id'
import { itemTotals, sumNutrients, ZERO_NUTRIENTS } from './nutrients'
import type { BandDevice, DailyHealth, HrMinute, ISODate, MealEntry, MealSlot, Nutrients, SavedFood, SleepSession, WaterEntry, WeightEntry, Workout } from './types'

// ---------------------------------------------------------------- meals

export const MEAL_SLOTS: readonly MealSlot[] = ['breakfast', 'lunch', 'dinner', 'snack']

export const MEAL_SLOT_LABEL: Record<MealSlot, string> = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  dinner: 'Dinner',
  snack: 'Snacks',
}

/** The slot a meal eaten at this time most likely belongs to. */
export function slotForTime(ms: number = Date.now()): MealSlot {
  const h = new Date(ms).getHours()
  if (h >= 4 && h < 11) return 'breakfast'
  if (h >= 11 && h < 15) return 'lunch'
  if (h >= 17 && h < 22) return 'dinner'
  return 'snack'
}

export function useMeals(date: ISODate): MealEntry[] | undefined {
  return useLiveQuery(async () => (await db.meals.where('date').equals(date).toArray()).sort((a, b) => a.time - b.time), [date])
}

export function useMealsBetween(from: ISODate, to: ISODate): MealEntry[] | undefined {
  return useLiveQuery(() => db.meals.where('date').between(from, to, true, true).toArray(), [from, to])
}

export function useMeal(id: string | undefined): MealEntry | null | undefined {
  return useLiveQuery(async () => (id ? ((await db.meals.get(id)) ?? null) : null), [id])
}

export function dayTotals(meals: readonly MealEntry[] | undefined): Nutrients {
  if (!meals || meals.length === 0) return { ...ZERO_NUTRIENTS }
  return sumNutrients(meals.map((m) => m.totals))
}

/** Totals per day for a range, including days with nothing logged (as zeros with `logged: false`). */
export function totalsByDay(meals: readonly MealEntry[], from: ISODate, to: ISODate): { date: ISODate; totals: Nutrients; logged: boolean }[] {
  const byDay = new Map<ISODate, Nutrients[]>()
  for (const m of meals) {
    const list = byDay.get(m.date)
    if (list) list.push(m.totals)
    else byDay.set(m.date, [m.totals])
  }
  const out: { date: ISODate; totals: Nutrients; logged: boolean }[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const list = byDay.get(d)
    out.push({ date: d, totals: list ? sumNutrients(list) : { ...ZERO_NUTRIENTS }, logged: Boolean(list?.length) })
  }
  return out
}

/** Insert or update a meal. Totals are always recomputed from the items. */
export async function saveMeal(meal: Omit<MealEntry, 'totals' | 'createdAt' | 'updatedAt'> & Partial<Pick<MealEntry, 'createdAt'>>): Promise<MealEntry> {
  const now = Date.now()
  const existing = await db.meals.get(meal.id)
  const next: MealEntry = {
    ...meal,
    totals: itemTotals(meal.items),
    createdAt: existing?.createdAt ?? meal.createdAt ?? now,
    updatedAt: now,
  }
  await db.meals.put(next)
  return next
}

/** Delete a meal and return it so the caller can offer Undo (restore with `restoreMeal`). */
export async function deleteMeal(id: string): Promise<MealEntry | undefined> {
  const existing = await db.meals.get(id)
  if (existing) await db.meals.delete(id)
  return existing
}

export async function restoreMeal(meal: MealEntry): Promise<void> {
  await db.meals.put(meal)
}

// ---------------------------------------------------------------- saved foods

export function useSavedFoods(): SavedFood[] | undefined {
  return useLiveQuery(async () => (await db.savedFoods.toArray()).sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.lastUsed - a.lastUsed), [])
}

export async function saveAsSavedFood(name: string, meal: Pick<MealEntry, 'items' | 'photoId'>): Promise<SavedFood> {
  const now = Date.now()
  const saved: SavedFood = {
    id: newId(),
    name,
    items: meal.items,
    totals: itemTotals(meal.items),
    ...(meal.photoId ? { photoId: meal.photoId } : {}),
    favorite: true,
    uses: 0,
    lastUsed: now,
    createdAt: now,
  }
  await db.savedFoods.put(saved)
  return saved
}

export async function touchSavedFood(id: string): Promise<void> {
  await db.savedFoods.where('id').equals(id).modify((s) => {
    s.uses += 1
    s.lastUsed = Date.now()
  })
}

// ---------------------------------------------------------------- water

export function useWater(date: ISODate): WaterEntry[] | undefined {
  return useLiveQuery(() => db.water.where('date').equals(date).toArray(), [date])
}

export async function addWater(ml: number, date: ISODate = todayISO()): Promise<WaterEntry> {
  const entry: WaterEntry = { id: newId(), date, time: Date.now(), ml }
  await db.water.put(entry)
  return entry
}

// ---------------------------------------------------------------- weight

/** All weigh-ins, oldest first. */
export function useWeights(): WeightEntry[] | undefined {
  return useLiveQuery(async () => (await db.weights.toArray()).sort((a, b) => a.time - b.time), [])
}

export async function saveWeight(entry: Omit<WeightEntry, 'id'> & { id?: string }): Promise<WeightEntry> {
  const next: WeightEntry = { ...entry, id: entry.id ?? newId() }
  await db.weights.put(next)
  return next
}

export async function deleteWeight(id: string): Promise<WeightEntry | undefined> {
  const existing = await db.weights.get(id)
  if (existing) await db.weights.delete(id)
  return existing
}

/** Most recent weigh-in, or the profile's starting weight when there is none. */
export async function latestWeightKg(fallbackKg: number): Promise<number> {
  const last = await db.weights.orderBy('time').last()
  return last?.kg ?? fallbackKg
}

// ---------------------------------------------------------------- workouts

/** Workouts, newest first. */
export function useWorkouts(limit?: number): Workout[] | undefined {
  return useLiveQuery(async () => {
    const q = db.workouts.orderBy('startedAt').reverse()
    return limit ? q.limit(limit).toArray() : q.toArray()
  }, [limit])
}

export function useWorkoutsOn(date: ISODate): Workout[] | undefined {
  return useLiveQuery(() => db.workouts.where('date').equals(date).toArray(), [date])
}

export function useWorkout(id: string | undefined): Workout | null | undefined {
  return useLiveQuery(async () => (id ? ((await db.workouts.get(id)) ?? null) : null), [id])
}

export async function saveWorkout(workout: Omit<Workout, 'createdAt' | 'updatedAt'> & Partial<Pick<Workout, 'createdAt'>>): Promise<Workout> {
  const now = Date.now()
  const existing = await db.workouts.get(workout.id)
  const next: Workout = { ...workout, createdAt: existing?.createdAt ?? workout.createdAt ?? now, updatedAt: now }
  await db.workouts.put(next)
  return next
}

export async function deleteWorkout(id: string): Promise<Workout | undefined> {
  const existing = await db.workouts.get(id)
  if (existing) await db.workouts.delete(id)
  return existing
}

// ---------------------------------------------------------------- health (from the band)

/** The day's health summary; null when the band has no data for that day. */
export function useDailyHealth(date: ISODate): DailyHealth | null | undefined {
  return useLiveQuery(async () => (await db.dailyHealth.get(date)) ?? null, [date])
}

/** Health summaries for a span of days, oldest first. Days without data are absent. */
export function useDailyHealthBetween(from: ISODate, to: ISODate): DailyHealth[] | undefined {
  return useLiveQuery(() => db.dailyHealth.where('date').between(from, to, true, true).toArray(), [from, to])
}

/** Sleeps (naps included) that ended on days in the span, oldest first. */
export function useSleepsBetween(from: ISODate, to: ISODate): SleepSession[] | undefined {
  return useLiveQuery(() => db.sleeps.where('date').between(from, to, true, true).sortBy('start'), [from, to])
}

/**
 * The band's minute rows that start from `from` up to `to` (epoch ms, the end
 * not included), oldest first; an empty list when the span is missing or empty.
 * Live, so rows from a later download appear without reopening the screen.
 */
export function useHrMinutesBetween(from: number | undefined, to: number | undefined): HrMinute[] | undefined {
  return useLiveQuery(async () => (from === undefined || to === undefined || !(to > from) ? [] : db.hrMinutes.where('t').between(from, to, true, false).toArray()), [from, to])
}

/**
 * True once the band has left anything on this device: a day summary, a sleep, or minute rows.
 * A first download that ends before 04:00 makes no day summary yet, and the day still shows its
 * heart rate, so minute rows count too.
 */
export async function hasBandData(): Promise<boolean> {
  if ((await db.dailyHealth.count()) + (await db.sleeps.count()) > 0) return true
  return (await db.hrMinutes.limit(1).count()) > 0
}

/** Bands this app has connected to, most recently seen first. */
export function useDevices(): BandDevice[] | undefined {
  return useLiveQuery(async () => (await db.devices.toArray()).sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0)), [])
}
