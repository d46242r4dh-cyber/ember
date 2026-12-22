import { db } from './db'
import { addDays, DAY_MS, fromISODate, MINUTE_MS, startOfDayMs, todayISO } from './dates'
import { itemTotals } from './nutrients'
import { BACKUP_REMIND_KEY, setKv, updateSettings } from './settings'
import { defaultUnits } from './units'
import type {
  DailyHealth,
  FoodItem,
  HrMinute,
  ISODate,
  MealEntry,
  MealSlot,
  Profile,
  SavedFood,
  SetEntry,
  SleepSession,
  WaterEntry,
  WeightEntry,
  Workout,
  WorkoutExercise,
} from './types'

/**
 * A believable six weeks of data for trying the app out: a person losing
 * about half a kilo a week, eating around target, lifting three or four times
 * a week, and wearing a band. Deterministic, so the same call always produces
 * the same numbers. Every record id starts with "demo-".
 */

/** Small seeded generator (mulberry32) so the sample data never changes between runs. */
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

type ItemSeed = [name: string, quantity: number, unit: string, grams: number, kcal: number, proteinG: number, carbsG: number, fatG: number, fiberG?: number]

interface MealSeed {
  slot: MealSlot
  title: string
  hour: number
  items: ItemSeed[]
}

const BREAKFASTS: MealSeed[] = [
  { slot: 'breakfast', title: 'Oats with banana and whey', hour: 7.5, items: [
    ['Rolled oats, dry', 60, 'g', 60, 228, 8, 40, 4, 6],
    ['Banana', 1, 'medium', 118, 105, 1.3, 27, 0.4, 3.1],
    ['Whey protein', 1, 'scoop', 30, 120, 24, 3, 1.5],
    ['Milk, semi-skimmed', 200, 'ml', 206, 100, 7, 10, 3.6],
  ] },
  { slot: 'breakfast', title: 'Eggs on toast', hour: 8, items: [
    ['Eggs, scrambled', 3, 'large', 150, 273, 19, 2, 21],
    ['Sourdough toast', 2, 'slices', 80, 208, 8, 40, 1.4, 2],
    ['Butter', 1, 'tsp', 5, 36, 0, 0, 4],
  ] },
  { slot: 'breakfast', title: 'Greek yogurt bowl', hour: 7.75, items: [
    ['Greek yogurt, 2%', 250, 'g', 250, 183, 25, 10, 5],
    ['Blueberries', 100, 'g', 100, 57, 0.7, 14, 0.3, 2.4],
    ['Granola', 40, 'g', 40, 188, 4, 26, 8, 3],
    ['Honey', 1, 'tsp', 7, 21, 0, 6, 0],
  ] },
]

const LUNCHES: MealSeed[] = [
  { slot: 'lunch', title: 'Chicken rice bowl', hour: 12.5, items: [
    ['Chicken breast, grilled', 160, 'g', 160, 264, 50, 0, 5.8],
    ['White rice, cooked', 200, 'g', 200, 260, 5.4, 57, 0.6, 0.8],
    ['Broccoli, steamed', 120, 'g', 120, 42, 2.9, 8.6, 0.5, 4],
    ['Olive oil', 1, 'tsp', 4.5, 40, 0, 0, 4.5],
  ] },
  { slot: 'lunch', title: 'Turkey sandwich and apple', hour: 13, items: [
    ['Whole wheat bread', 2, 'slices', 64, 160, 8, 28, 2, 4],
    ['Turkey breast, sliced', 90, 'g', 90, 94, 18, 2, 1.5],
    ['Cheddar', 1, 'slice', 21, 85, 5, 0.3, 7],
    ['Mayonnaise, light', 1, 'tbsp', 15, 35, 0, 1, 3.5],
    ['Apple', 1, 'medium', 182, 95, 0.5, 25, 0.3, 4.4],
  ] },
  { slot: 'lunch', title: 'Burrito bowl', hour: 12.75, items: [
    ['Rice, cilantro lime', 150, 'g', 150, 210, 4, 40, 4],
    ['Black beans', 120, 'g', 120, 156, 10, 28, 0.6, 10],
    ['Chicken, grilled', 115, 'g', 115, 180, 32, 0, 7],
    ['Salsa', 60, 'g', 60, 20, 1, 4, 0],
    ['Cheese, shredded', 28, 'g', 28, 110, 7, 1, 9],
  ] },
]

const DINNERS: MealSeed[] = [
  { slot: 'dinner', title: 'Salmon, potatoes and greens', hour: 19, items: [
    ['Salmon fillet, baked', 170, 'g', 170, 350, 38, 0, 21],
    ['Potatoes, roasted', 250, 'g', 250, 235, 5, 43, 5, 4.5],
    ['Green beans', 120, 'g', 120, 42, 2.2, 8.5, 0.3, 3.8],
  ] },
  { slot: 'dinner', title: 'Spaghetti bolognese', hour: 19.5, items: [
    ['Spaghetti, cooked', 220, 'g', 220, 348, 12.8, 68, 2, 4],
    ['Beef mince sauce', 200, 'g', 200, 290, 24, 10, 17, 2],
    ['Parmesan', 10, 'g', 10, 43, 3.8, 0.4, 2.9],
  ] },
  { slot: 'dinner', title: 'Stir-fry with tofu', hour: 18.75, items: [
    ['Tofu, firm', 200, 'g', 200, 288, 31, 6, 17, 2],
    ['Mixed vegetables', 250, 'g', 250, 110, 5, 20, 1, 7],
    ['Jasmine rice, cooked', 180, 'g', 180, 234, 4.9, 51, 0.5],
    ['Soy sauce', 1, 'tbsp', 16, 9, 1.3, 0.8, 0],
  ] },
  { slot: 'dinner', title: 'Pizza night', hour: 20, items: [
    ['Pepperoni pizza', 3, 'slices', 320, 870, 36, 100, 36, 6],
    ['Side salad', 1, 'bowl', 120, 60, 2, 8, 2.5, 3],
  ] },
]

const SNACKS: MealSeed[] = [
  { slot: 'snack', title: 'Protein shake', hour: 16, items: [['Whey protein', 1, 'scoop', 30, 120, 24, 3, 1.5], ['Milk, semi-skimmed', 250, 'ml', 258, 125, 8.8, 12.5, 4.5]] },
  { slot: 'snack', title: 'Almonds', hour: 15.5, items: [['Almonds', 30, 'g', 30, 174, 6.4, 6.5, 15, 3.8]] },
  { slot: 'snack', title: 'Cottage cheese and pineapple', hour: 21, items: [['Cottage cheese', 200, 'g', 200, 196, 22, 7, 8.6], ['Pineapple', 100, 'g', 100, 50, 0.5, 13, 0.1, 1.4]] },
  { slot: 'snack', title: 'Chocolate bar', hour: 15, items: [['Milk chocolate', 45, 'g', 45, 240, 3.4, 26, 13.5, 1.5]] },
]

function buildItems(prefix: string, seeds: ItemSeed[], portion: number): FoodItem[] {
  return seeds.map(([name, quantity, unit, grams, kcal, proteinG, carbsG, fatG, fiberG], i) => {
    const r1 = (v: number) => Math.round(v * portion * 10) / 10
    return {
      id: `${prefix}-i${i}`,
      name,
      quantity: unit === 'g' || unit === 'ml' ? Math.round(quantity * portion) : quantity,
      unit,
      grams: Math.round(grams * portion),
      nutrients: {
        kcal: Math.round(kcal * portion),
        proteinG: r1(proteinG),
        carbsG: r1(carbsG),
        fatG: r1(fatG),
        ...(fiberG !== undefined ? { fiberG: r1(fiberG) } : {}),
      },
      source: 'manual',
    }
  })
}

function buildMeal(id: string, date: ISODate, seed: MealSeed, portion: number, jitterMin: number): MealEntry {
  const time = startOfDayMs(date) + Math.round(seed.hour * 60 + jitterMin) * MINUTE_MS
  const items = buildItems(id, seed.items, portion)
  return { id, date, time, slot: seed.slot, title: seed.title, items, totals: itemTotals(items), createdAt: time, updatedAt: time }
}

function pick<T>(list: readonly T[], r: () => number): T {
  return list[Math.floor(r() * list.length)] as T
}

type LiftSeed = [exerciseId: string, name: string, equipment: string, muscles: string[], startKg: number, stepKg: number, reps: number, sets: number]

const ROUTINES: { title: string; lifts: LiftSeed[] }[] = [
  { title: 'Push', lifts: [
    ['Barbell_Bench_Press_-_Medium_Grip', 'Barbell Bench Press - Medium Grip', 'barbell', ['chest'], 70, 2.5, 6, 4],
    ['Dumbbell_Shoulder_Press', 'Dumbbell Shoulder Press', 'dumbbell', ['shoulders'], 22, 1, 9, 3],
    ['Incline_Dumbbell_Press', 'Incline Dumbbell Press', 'dumbbell', ['chest'], 26, 1, 10, 3],
    ['Triceps_Pushdown', 'Triceps Pushdown', 'cable', ['triceps'], 30, 2.5, 12, 3],
  ] },
  { title: 'Pull', lifts: [
    ['Wide-Grip_Lat_Pulldown', 'Wide-Grip Lat Pulldown', 'cable', ['lats'], 60, 2.5, 10, 4],
    ['Seated_Cable_Rows', 'Seated Cable Rows', 'cable', ['middle back'], 55, 2.5, 10, 3],
    ['Barbell_Deadlift', 'Barbell Deadlift', 'barbell', ['lower back'], 110, 5, 5, 3],
    ['Dumbbell_Bicep_Curl', 'Dumbbell Bicep Curl', 'dumbbell', ['biceps'], 14, 1, 11, 3],
  ] },
  { title: 'Legs', lifts: [
    ['Barbell_Squat', 'Barbell Squat', 'barbell', ['quadriceps'], 90, 2.5, 6, 4],
    ['Leg_Press', 'Leg Press', 'machine', ['quadriceps'], 160, 10, 10, 3],
    ['Lying_Leg_Curls', 'Lying Leg Curls', 'machine', ['hamstrings'], 40, 2.5, 11, 3],
    ['Standing_Calf_Raises', 'Standing Calf Raises', 'machine', ['calves'], 70, 5, 14, 3],
  ] },
]

function buildWorkout(id: string, date: ISODate, routineIndex: number, round: number, r: () => number, open: boolean): Workout {
  const routine = ROUTINES[routineIndex % ROUTINES.length] as (typeof ROUTINES)[number]
  const startedAt = startOfDayMs(date) + (17 * 60 + 30 + Math.round(r() * 40)) * MINUTE_MS
  const exercises: WorkoutExercise[] = routine.lifts.map(([exerciseId, name, equipment, primaryMuscles, startKg, stepKg, reps, setCount], li) => {
    const weightKg = startKg + stepKg * Math.floor(round * 0.75)
    const sets: SetEntry[] = Array.from({ length: setCount }, (_, si) => ({
      id: `${id}-e${li}-s${si}`,
      reps: Math.max(3, reps - (si >= 2 ? 1 : 0) - (r() < 0.25 ? 1 : 0) + (round % 3 === 2 && si === 0 ? 1 : 0)),
      weightKg,
      done: open ? li === 0 && si < 2 : true,
    }))
    return { id: `${id}-e${li}`, exerciseId, name, equipment, primaryMuscles, sets }
  })
  const durationMin = 52 + Math.round(r() * 18)
  return {
    id,
    date,
    startedAt,
    ...(open ? {} : { endedAt: startedAt + durationMin * MINUTE_MS, kcal: Math.round(durationMin * 5.2), avgHr: 118 + Math.round(r() * 10), maxHr: 152 + Math.round(r() * 14) }),
    title: routine.title,
    exercises,
    createdAt: startedAt,
    updatedAt: startedAt,
  }
}

/** One day of per-minute heart rate with a sleep trough, daytime wobble and an evening workout. */
function buildHrDay(date: ISODate, restingHr: number, trained: boolean, r: () => number, untilMs: number): HrMinute[] {
  const start = startOfDayMs(date)
  const rows: HrMinute[] = []
  let drift = 0
  for (let m = 0; m < 1440; m++) {
    const t = start + m * MINUTE_MS
    if (t > untilMs) break
    const hour = m / 60
    drift = drift * 0.92 + (r() - 0.5) * 3
    let hr: number
    let motion: number
    if (hour < 6.75 || hour >= 23.2) {
      hr = restingHr + 2 + 3 * Math.sin((hour + 1) * 1.3) + drift * 0.5
      motion = r() < 0.04 ? 60 + r() * 80 : 2 + r() * 5
    } else if (trained && hour >= 17.5 && hour < 18.6) {
      const p = (hour - 17.5) / 1.1
      hr = 105 + 38 * Math.sin(p * Math.PI) + 14 * Math.sin(p * 40) + drift * 2
      motion = 220 + r() * 260
    } else {
      hr = restingHr + 16 + 7 * Math.sin((hour - 9) / 2.4) + drift * 1.6 + (r() < 0.06 ? 14 : 0)
      motion = 25 + r() * 110
    }
    hr = Math.max(38, Math.round(hr))
    const rrMean = 60000 / hr
    // Walking about by day, a warm-up walk in training; none asleep.
    const steps = hour < 6.75 || hour >= 23.2 ? 0 : Math.round((trained && hour >= 17.5 && hour < 18.6 ? 22 : 8.4) * Math.max(0, 0.4 + 0.6 * Math.sin((m - 405) / 37)) * 1.6)
    const sd = hour < 6.75 || hour >= 23.2 ? 62 + r() * 26 : 24 + r() * 16
    const rrSsdN = Math.max(1, hr - 2)
    rows.push({
      t,
      hr,
      hrMin: Math.max(35, hr - 3 - Math.round(r() * 3)),
      hrMax: hr + 3 + Math.round(r() * 5),
      n: 60,
      rrN: hr - 1,
      rrSsd: Math.round(sd * sd * rrSsdN),
      rrSsdN,
      rrMean: Math.round(rrMean),
      motion: Math.round(motion),
      steps,
      src: 'history',
    })
  }
  return rows
}

export interface DemoOptions {
  now?: number
  /** Days of history to create. */
  days?: number
  /** Create only the profile, so screens can be seen in their empty states. */
  profileOnly?: boolean
}

/** Thrown by seedDemoData, before anything is written, on a device that holds the person's own data. */
export class OwnDataError extends Error {
  constructor() {
    super('This device holds data of its own. Sample data is only loaded where there is none, because the two could not be told apart again.')
    this.name = 'OwnDataError'
  }
}

/** Tables whose records have an id; every sample record's id starts with "demo-". */
const ID_TABLES = ['meals', 'savedFoods', 'water', 'exercises', 'workouts', 'weights', 'photos', 'devices', 'sleeps'] as const

/**
 * Whether this device holds anything of the person's own: a record that is not
 * from the sample data, or a profile with no sample record beside it (one made in setup).
 */
export async function hasOwnData(): Promise<boolean> {
  let sample = false
  for (const name of ID_TABLES) {
    for (const key of await db.table(name).toCollection().primaryKeys()) {
      if (!String(key).startsWith('demo-')) return true
      sample = true
    }
  }
  return !sample && (await db.profile.count()) > 0
}

/**
 * Fill the database with the sample data set. Existing sample records are replaced.
 * Rejects with OwnDataError, changing nothing, when the person's own data is here.
 */
export async function seedDemoData({ now = Date.now(), days = 42, profileOnly = false }: DemoOptions = {}): Promise<void> {
  if (await hasOwnData()) throw new OwnDataError()
  const r = rng(20261218)
  const today = todayISO(now)
  const first = addDays(today, -(days - 1))
  const createdAt = startOfDayMs(first)

  const profile: Profile = {
    id: 'me',
    name: 'Sam',
    sex: 'male',
    birthYear: fromISODate(today).getFullYear() - 30,
    heightCm: 178,
    startWeightKg: 86,
    activity: 'moderate',
    units: defaultUnits(),
    goal: 'lose',
    targetWeightKg: 79,
    weeklyRateKg: 0.5,
    createdAt,
    updatedAt: createdAt,
  }

  if (profileOnly) {
    await db.profile.put({ ...profile, createdAt: now, updatedAt: now })
    return
  }

  const weights: WeightEntry[] = []
  const meals: MealEntry[] = []
  const workouts: Workout[] = []
  const water: WaterEntry[] = []
  const sleeps: SleepSession[] = []
  const daily: DailyHealth[] = []
  const hrMinutes: HrMinute[] = []

  let routine = 0
  let round = 0
  for (let i = 0; i < days; i++) {
    const date = addDays(first, i)
    const isToday = date === today
    const dow = fromISODate(date).getDay()
    const dayStart = startOfDayMs(date)

    // Weight: steady loss with day-to-day water noise; a weigh-in is skipped now and then.
    const trueKg = 86 - (i / 7) * 0.46
    if (i === 0 || isToday || r() > 0.2) {
      const kg = Math.round((trueKg + (r() - 0.5) * 0.9 + (dow === 1 ? 0.35 : 0)) * 10) / 10
      weights.push({ id: `demo-w-${date}`, date, time: dayStart + (7 * 60 + 5 + Math.round(r() * 20)) * MINUTE_MS, kg })
    }

    // Meals: today stops after lunch so there is something left to log.
    const weekend = dow === 0 || dow === 6
    const plan: MealSeed[] = [pick(BREAKFASTS, r), pick(LUNCHES, r)]
    if (!isToday) {
      plan.push(weekend && r() < 0.5 ? (DINNERS[3] as MealSeed) : pick(DINNERS.slice(0, 3), r))
      plan.push(pick(SNACKS, r))
      if (r() < 0.35) plan.push(pick(SNACKS, r))
    }
    const skipped = !isToday && i > 3 && r() < 0.07
    if (!skipped) {
      plan.forEach((seed, mi) => {
        meals.push(buildMeal(`demo-m-${date}-${mi}`, date, seed, 0.9 + r() * 0.25, Math.round((r() - 0.5) * 40)))
      })
    }

    // Training: Mon / Wed / Fri and most Saturdays.
    const trains = dow === 1 || dow === 3 || dow === 5 || (dow === 6 && r() < 0.7)
    const trainedToday = trains && !isToday
    if (trainedToday) {
      workouts.push(buildWorkout(`demo-k-${date}`, date, routine, round, r, false))
      routine += 1
      if (routine % ROUTINES.length === 0) round += 1
    }

    // Recovery: a night ending this morning, then the day's summary.
    const restingHr = Math.round(56 - i * 0.07 + (r() - 0.5) * 5)
    const hrvMs = Math.round(62 + i * 0.25 + (r() - 0.5) * 22)
    const inBedMin = Math.round(415 + (weekend ? 45 : 0) + (r() - 0.5) * 80)
    const efficiency = 0.86 + r() * 0.09
    const asleepMin = Math.round(inBedMin * efficiency)
    const sleepEnd = dayStart + (6 * 60 + 40 + (weekend ? 50 : 0) + Math.round(r() * 25)) * MINUTE_MS
    const sleepScore = Math.round(Math.min(100, (asleepMin / 480) * 85 + efficiency * 15))
    sleeps.push({
      id: `demo-s-${date}`,
      date,
      start: sleepEnd - inBedMin * MINUTE_MS,
      end: sleepEnd,
      inBedMin,
      asleepMin,
      efficiency: Math.round(efficiency * 100) / 100,
      awakenings: 1 + Math.floor(r() * 4),
      restingHr,
      hrvMs,
      respRate: Math.round((14.2 + (r() - 0.5) * 1.6) * 10) / 10,
      score: sleepScore,
      isNap: false,
      method: 'motion+hr',
    })
    const strain = Math.round((trainedToday ? 11.5 + r() * 4.5 : 5 + r() * 4) * 10) / 10
    const readiness = Math.round(Math.max(20, Math.min(98, 55 + (hrvMs - 65) * 0.9 - (restingHr - 54) * 2 + (sleepScore - 75) * 0.5)))
    daily.push({
      date,
      restingHr,
      hrvMs,
      respRate: 14.4,
      sleepMin: asleepMin,
      sleepScore,
      strain: isToday ? Math.round(strain * 0.45 * 10) / 10 : strain,
      readiness,
      activeKcal: isToday ? 180 : Math.round(trainedToday ? 620 + r() * 180 : 330 + r() * 140),
      wornMin: isToday ? Math.round((now - dayStart) / MINUTE_MS) : 1420,
      computedAt: now,
    })

    // Minute-level heart rate only for the last three days; that is all the charts read closely.
    const summary = daily[daily.length - 1] as DailyHealth
    if (i >= days - 3) {
      const rows = buildHrDay(date, restingHr, trainedToday, r, now)
      hrMinutes.push(...rows)
      summary.steps = rows.reduce((sum, row) => sum + (row.steps ?? 0), 0)
    } else {
      // Its own small pattern, not the shared random numbers, so the rest of the sample stays as it was.
      summary.steps = 6200 + ((i * 2657) % 4300) + (trainedToday ? 1900 : 0)
    }

    if (isToday) {
      for (const [k, ml] of [300, 500, 350].entries()) {
        water.push({ id: `demo-h2o-${k}`, date, time: dayStart + (8 + k * 2.5) * 60 * MINUTE_MS, ml })
      }
    }
  }

  const favourite = BREAKFASTS[0] as MealSeed
  const savedItems = buildItems('demo-saved-0', favourite.items, 1)
  const saved: SavedFood[] = [
    { id: 'demo-saved-0', name: favourite.title, items: savedItems, totals: itemTotals(savedItems), favorite: true, uses: 14, lastUsed: now - DAY_MS, createdAt },
  ]

  await db.transaction('rw', [db.profile, db.weights, db.meals, db.workouts, db.water, db.sleeps, db.dailyHealth, db.hrMinutes, db.savedFoods, db.devices], async () => {
    await db.profile.put(profile)
    await db.weights.bulkPut(weights)
    await db.meals.bulkPut(meals)
    await db.workouts.bulkPut(workouts)
    await db.water.bulkPut(water)
    await db.sleeps.bulkPut(sleeps)
    await db.dailyHealth.bulkPut(daily)
    await db.hrMinutes.bulkPut(hrMinutes)
    await db.savedFoods.bulkPut(saved)
    await db.devices.put({ id: 'demo-band', name: 'Sample band', generation: 'sim', batteryPct: 74, lastSeenAt: now, lastSyncAt: now - 20 * MINUTE_MS })
  })
  await updateSettings({ waterGoalMl: 2500 })
  // Sample data is not worth a reminder to back it up.
  await setKv(BACKUP_REMIND_KEY, now + 30 * DAY_MS)
}

/** Erase everything the app has stored on this device. */
export async function clearAllData(): Promise<void> {
  await db.transaction('rw', db.tables, async () => {
    await Promise.all(db.tables.map((table) => table.clear()))
  })
}
