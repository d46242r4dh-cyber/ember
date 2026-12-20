/** Short descriptions of exercises and workouts for list rows and headers. */
import { formatDuration } from '@/lib/dates'
import { equipmentLabel, MUSCLE_GROUP_LABEL, muscleGroupOf, type MuscleGroup } from '@/lib/training/muscles'
import type { ExerciseDef, Workout } from '@/lib/types'
import { durationMin } from './draft'

/** "Chest · Barbell": the muscle group an exercise is filed under and what it is done with. */
export function describeExercise(def: Pick<ExerciseDef, 'primaryMuscles' | 'category' | 'equipment'>): string {
  const group = MUSCLE_GROUP_LABEL[muscleGroupOf(def)]
  const equipment = equipmentLabel(def.equipment)
  return equipment ? `${group} · ${equipment}` : group
}

/** A catalogue muscle that stands for a whole group, for exercises created from a filtered search. */
export const GROUP_MUSCLE: Record<MuscleGroup, string | undefined> = {
  chest: 'chest',
  back: 'lats',
  shoulders: 'shoulders',
  arms: 'biceps',
  core: 'abdominals',
  glutes: 'glutes',
  quads: 'quadriceps',
  hamstrings: 'hamstrings',
  calves: 'calves',
  full_body: undefined,
}

/** "Lats", "Middle back": a catalogue muscle name with a capital. */
export function muscleName(muscle: string): string {
  const text = (muscle ?? '').trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : ''
}

/** "1 exercise" / "4 exercises" */
export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * What a past workout held, for its line in a list: its length when every set
 * is timed ("1 h" for a hockey game, "35 min" on the bike), since "1 exercise"
 * says nothing about those; otherwise how many exercises ("4 exercises").
 */
export function workoutContents(workout: Pick<Workout, 'exercises' | 'startedAt' | 'endedAt'>): string {
  const exercises = workout.exercises ?? []
  const sets = exercises.flatMap((e) => e.sets ?? [])
  const minutes = durationMin(workout)
  if (minutes !== null && sets.length > 0 && sets.every((set) => set.durationSec !== undefined)) return formatDuration(Math.max(1, minutes))
  return plural(exercises.length, 'exercise')
}
