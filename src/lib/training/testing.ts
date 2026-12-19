/** Helpers for this folder's tests. Not imported by the app. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { ExerciseDef, SetEntry, Workout, WorkoutExercise } from '@/lib/types'

const dataPath = (file: string) => fileURLToPath(new URL(`../../../public/data/${file}`, import.meta.url))

/** The built catalogue exactly as it is shipped, as text. */
export function readCatalogText(): string {
  return readFileSync(dataPath('exercises.json'), 'utf8')
}

/** The built catalogue exactly as it is shipped. */
export function readCatalog(): ExerciseDef[] {
  return JSON.parse(readCatalogText()) as ExerciseDef[]
}

export function readCatalogMeta(): unknown {
  return JSON.parse(readFileSync(dataPath('exercises.meta.json'), 'utf8'))
}

let nextId = 0

/** A completed working set. */
export function set(weightKg: number, reps: number, extra: Partial<SetEntry> = {}): SetEntry {
  return { id: `s${++nextId}`, weightKg, reps, done: true, ...extra }
}

export function exercise(exerciseId: string, sets: SetEntry[], extra: Partial<WorkoutExercise> = {}): WorkoutExercise {
  return { id: `e${++nextId}`, exerciseId, name: exerciseId, sets, ...extra }
}

/** A workout on a local day, starting at noon. */
export function workout(date: string, exercises: WorkoutExercise[], extra: Partial<Workout> = {}): Workout {
  const [y, m, d] = date.split('-').map(Number)
  const startedAt = new Date(y ?? 2026, (m ?? 1) - 1, d ?? 1, 12).getTime()
  return { id: `w${++nextId}`, date, startedAt, title: 'Workout', exercises, createdAt: startedAt, updatedAt: startedAt, ...extra }
}
