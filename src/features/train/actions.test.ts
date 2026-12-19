import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { clearAllData } from '@/lib/demo'
import { toISODate } from '@/lib/dates'
import type { ExerciseDef, Workout } from '@/lib/types'
import { addExerciseToWorkout, buildFinished } from './actions'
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
