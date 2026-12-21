import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { clearAllData } from '@/lib/demo'
import { toISODate } from '@/lib/dates'
import type { ExerciseDef, HrMinute, Workout } from '@/lib/types'
import { addExerciseToWorkout, bandKcal, buildFinished, logGolf, logHockey } from './actions'
import { addBandHeartRate } from './logic/band'
import { findInProgress } from './logic/draft'

// A workout started at 19:30, last changed at 20:40 and never finished; the next morning at 07:00.
const EVENING = new Date(2026, 11, 18, 19, 30).getTime()
const LAST_TOUCH = new Date(2026, 11, 18, 20, 40).getTime()
const MORNING = new Date(2026, 11, 19, 7, 0).getTime()
const MIN = 60_000

const bench: ExerciseDef = { id: 'Barbell_Bench_Press_-_Medium_Grip', name: 'Barbell Bench Press - Medium Grip', equipment: 'barbell', primaryMuscles: ['chest'], category: 'strength' }
const legPress: ExerciseDef = { id: 'Leg_Press', name: 'Leg Press', equipment: 'machine', primaryMuscles: ['quadriceps'], category: 'strength' }

const lastNight: Workout = {
  id: 'w-evening',
  date: '2026-12-18',
  startedAt: EVENING,
  title: 'Evening workout',
  exercises: [{ id: 'e1', exerciseId: bench.id, name: bench.name, sets: [{ id: 's1', reps: 8, weightKg: 60, done: true }] }],
  createdAt: EVENING,
  updatedAt: LAST_TOUCH,
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(MORNING)
  await clearAllData()
  await db.profile.put({ id: 'me', sex: 'male', birthYear: 1990, heightCm: 180, startWeightKg: 80, activity: 'moderate', units: 'metric', goal: 'maintain', weeklyRateKg: 0, createdAt: 1, updatedAt: 1 })
  await db.workouts.put(lastNight)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the next morning, last night\'s unfinished workout', () => {
  it('is not offered as the workout in progress', () => {
    expect(findInProgress([lastNight], MORNING)).toBeUndefined()
  })

  it('does not receive an exercise added this morning: a new workout dated today starts instead', async () => {
    const added = await addExerciseToWorkout({ def: legPress, now: MORNING })
    const target = await db.workouts.get(added.workoutId)
    expect(added.started).toBe(true)
    expect(target?.date).toBe(toISODate(MORNING))
    expect((await db.workouts.get(lastNight.id))?.exercises.map((e) => e.exerciseId)).toEqual([bench.id])
  })

  it('still finishes as the short evening session it was', async () => {
    await addExerciseToWorkout({ def: legPress, now: MORNING })
    vi.setSystemTime(MORNING + 45 * MIN)
    const stored = (await db.workouts.get(lastNight.id))!
    const finished = await buildFinished(stored, MORNING + 45 * MIN)
    expect(finished.endedAt).toBe(LAST_TOUCH)
    expect(finished.kcal ?? 0).toBeLessThan(700)
  })

  it('still receives the exercise when it was changed within the last 90 minutes', async () => {
    const recent: Workout = { ...lastNight, id: 'w-now', date: toISODate(MORNING), startedAt: MORNING - 100 * MIN, updatedAt: MORNING - 80 * MIN }
    await db.workouts.put(recent)
    const added = await addExerciseToWorkout({ def: legPress, now: MORNING })
    expect(added).toMatchObject({ workoutId: 'w-now', started: false })
  })
})

describe('a hockey game logged after it was played', () => {
  // Last night 19:30-20:30; the profile is an 80 kg man born in 1990 (36 this year).
  const minute = (t: number, hr: number): HrMinute => ({ t, hr, hrMin: hr - 10, hrMax: hr + 15, n: 60, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: -1, src: 'history' })
  const band = (minutes: number) => Array.from({ length: minutes }, (_, i) => minute(EVENING + i * MIN, 150))

  it('is saved finished, with the energy of a game and no heart rate while the band has not synced', async () => {
    const saved = await logHockey({ session: 'game', startedAt: EVENING, lengthMin: 60, note: 'Won 4-2' }, MORNING)
    expect(await db.workouts.get(saved.id)).toEqual(saved)
    expect(saved).toMatchObject({ title: 'Hockey game', date: '2026-12-18', startedAt: EVENING, endedAt: EVENING + 60 * MIN, note: 'Won 4-2', kcal: 800 })
    expect(saved.avgHr).toBeUndefined()
    expect(findInProgress(await db.workouts.toArray(), MORNING + MIN)?.id).not.toBe(saved.id)
  })

  it('takes the band\'s heart rate when the band already covers it', async () => {
    await db.hrMinutes.bulkPut(band(45))
    const saved = await logHockey({ session: 'practice', startedAt: EVENING, lengthMin: 60 }, MORNING)
    // Keytel at 150 bpm for a man of 36 at 80 kg: (-55.0969 + 94.635 + 15.904 + 7.2612) / 4.184 x 60 = 899.2; with 8 x 80 = 640: 769.6.
    expect(saved).toMatchObject({ title: 'Hockey practice', avgHr: 150, maxHr: 165, kcal: 770 })
  })

  it('gets its energy worked out again once the band\'s rows arrive', async () => {
    const saved = await logHockey({ session: 'game', startedAt: EVENING, lengthMin: 60 }, MORNING)
    const kcal = await bandKcal(saved, 150)
    // (800 + 899.2) / 2.
    expect(kcal).toBe(850)
    expect(addBandHeartRate(saved, { avgHr: 150, maxHr: 165 }, kcal)).toMatchObject({ avgHr: 150, maxHr: 165, kcal: 850 })
    // A lifting session of the same hour keeps the lifting estimate: (3.5 x 80 + 899.2) / 2.
    expect(await bandKcal({ ...lastNight, endedAt: EVENING + 60 * MIN }, 150)).toBe(590)
    expect(await bandKcal(lastNight, 150)).toBe(0)
  })
})

describe('a round of golf logged after it was played', () => {
  // Yesterday 08:00-12:00; the profile is an 80 kg man born in 1990 (36 this year).
  const TEE = new Date(2026, 11, 18, 8, 0).getTime()
  const minute = (t: number, hr: number): HrMinute => ({ t, hr, hrMin: hr - 10, hrMax: hr + 15, n: 60, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: -1, src: 'history' })

  it('is saved finished, with the energy of how it was played and no heart rate while the band has not synced', async () => {
    const saved = await logGolf({ holes: 18, transport: 'pushed', startedAt: TEE, lengthMin: 240, note: 'Shot 92' }, MORNING)
    expect(await db.workouts.get(saved.id)).toEqual(saved)
    // 4.5 x 80 kg x 4 h with a push cart.
    expect(saved).toMatchObject({ title: 'Golf, 18 holes', date: '2026-12-18', startedAt: TEE, endedAt: TEE + 240 * MIN, golfTransport: 'pushed', note: 'Shot 92', kcal: 1440 })
    expect(saved.avgHr).toBeUndefined()
    // 3.5 x 80 x 4 in a golf cart, 4.3 x 80 x 4 carrying the bag; 4.5 (golf, general) when it is not known.
    expect((await logGolf({ holes: 18, transport: 'cart', startedAt: TEE, lengthMin: 240 }, MORNING)).kcal).toBe(1120)
    expect((await logGolf({ holes: 18, transport: 'carried', startedAt: TEE, lengthMin: 240 }, MORNING)).kcal).toBe(1376)
    expect((await logGolf({ holes: 18, startedAt: TEE, lengthMin: 240 }, MORNING)).kcal).toBe(1440)
  })

  it('takes the band\'s heart rate when the band already covers it, and is worked out again when rows arrive later', async () => {
    await db.hrMinutes.bulkPut(Array.from({ length: 120 }, (_, i) => minute(TEE + i * MIN, 100)))
    const nine = await logGolf({ holes: 9, startedAt: TEE, lengthMin: 120 }, MORNING)
    // Keytel at 100 bpm for a man of 36 at 80 kg: (-55.0969 + 63.09 + 15.904 + 7.2612) / 4.184 x 120 = 893.6; with 4.5 x 80 x 2 = 720: 806.8.
    expect(nine).toMatchObject({ title: 'Golf, 9 holes', avgHr: 100, maxHr: 115, kcal: 807 })
    expect(await bandKcal(nine, 100)).toBe(807)
    // In a golf cart: with 3.5 x 80 x 2 = 560, (560 + 893.6) / 2 = 726.8, both when saved and when worked out again.
    const cart = await logGolf({ holes: 9, transport: 'cart', startedAt: TEE, lengthMin: 120 }, MORNING)
    expect(cart).toMatchObject({ golfTransport: 'cart', avgHr: 100, kcal: 727 })
    expect(await bandKcal(cart, 100)).toBe(727)
  })
})
