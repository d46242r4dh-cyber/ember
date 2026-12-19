/** Short descriptions of exercises for list rows and headers. */
import { equipmentLabel, MUSCLE_GROUP_LABEL, muscleGroupOf, type MuscleGroup } from '@/lib/training/muscles'
import type { ExerciseDef } from '@/lib/types'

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
