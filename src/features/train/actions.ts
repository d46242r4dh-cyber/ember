/**
 * What the train screens do to stored data: start, repeat, finish and delete
 * workouts, log a hockey game or practice or a round of golf afterwards, redo an energy estimate
 * with the band's heart rate, and add an exercise to "the right" workout.
 * Reads go straight to the database (these run in event handlers, not in
 * render); writes go through the functions in lib/queries.
 */
import { ageFromBirthYear, MINUTE_MS } from '@/lib/dates'
import { db } from '@/lib/db'
import { deletePhoto, savePhoto, type PreparedImage } from '@/lib/images'
import { deleteWorkout, latestWeightKg, saveWorkout } from '@/lib/queries'
import { getKv, getProfile, setKv, useKv } from '@/lib/settings'
import { estimateGolfKcal, estimateHockeyKcal, estimateWorkoutKcal, lastPerformance } from '@/lib/training/strength'
import type { ExerciseDef, Sex, Workout } from '@/lib/types'
import { bandHeartRate } from './logic/band'
import { addExercise, defaultMode, exerciseFromDef, findInProgress, finishTime, finishWorkout, newWorkout, repeatWorkout, startingSets, updateExercise } from './logic/draft'
import { buildGolfWorkout, GOLF_LENGTH, golfWorkoutHoles, type GolfEntry } from './logic/golf'
import { buildHockeyWorkout, HOCKEY_LENGTH, hockeyWorkoutSession, type HockeyEntry } from './logic/hockey'
import { flushWorkoutSaves } from './store'

/** Start an empty workout now and return it. */
export async function startEmptyWorkout(now: number = Date.now()): Promise<Workout> {
  return saveWorkout(newWorkout(now))
}

/** Start a workout with the same exercises as `source`, each from its latest loads and reps. */
export async function startRepeat(source: Workout, now: number = Date.now()): Promise<Workout> {
  const history = await db.workouts.toArray()
  return saveWorkout(repeatWorkout(source, history, now))
}

export interface AddExerciseInput {
  def: ExerciseDef
  /** The workout to add to. Without it (or when it no longer exists): the workout in progress, else a new one. */
  workoutId?: string
  /** A photo of the machine to keep with the exercise. */
  photo?: PreparedImage
  /** Setup cues to show under the exercise name until dismissed. */
  tips?: string[]
  now?: number
}

export interface AddExerciseResult {
  workoutId: string
  /** Id of the exercise entry inside the workout. */
  entryId: string
  /** True when a new workout was started for it. */
  started: boolean
  /** True when the exercise was already in the workout, so nothing was added. */
  existing: boolean
}

/**
 * Add an exercise to the workout named by `workoutId`, else to the workout in
 * progress, else to a new workout started now. The exercise starts from last
 * time's sets. An exercise that is already in the workout is not added twice;
 * it only receives the new photo and tips.
 */
export async function addExerciseToWorkout(input: AddExerciseInput): Promise<AddExerciseResult> {
  const now = input.now ?? Date.now()
  await flushWorkoutSaves()
  const all = await db.workouts.toArray()
  let target = input.workoutId ? all.find((w) => w.id === input.workoutId) : undefined
  target ??= findInProgress(all, now)
  const started = !target
  target ??= newWorkout(now)

  const photoId = input.photo ? await savePhoto(input.photo) : undefined
  const found = target.exercises.find((e) => e.exerciseId === input.def.id)
  let next = target
  let entryId: string
  if (found) {
    entryId = found.id
    if (photoId) {
      const replaced = found.photoId
      next = updateExercise(target, found.id, (entry) => ({ ...entry, photoId }))
      await deletePhoto(replaced)
    }
  } else {
    const last = lastPerformance(all, input.def.id, target.startedAt)?.sets
    const entry = exerciseFromDef(input.def, startingSets(defaultMode(input.def), last), photoId ? { photoId } : {})
    entryId = entry.id
    next = addExercise(target, entry)
  }
  if (started || next !== target) await saveWorkout(next)
  if (input.tips && input.tips.length > 0) await saveTips(entryId, input.tips)
  return { workoutId: next.id, entryId, started, existing: Boolean(found) }
}

interface EnergyBody {
  bodyWeightKg: number
  sex?: Sex
  ageYears?: number
}

/** What the energy estimates need about the person: the latest body weight, the sex, and the age at `at`. No profile gives 0 kg, so no estimate. */
async function energyBody(at: number): Promise<EnergyBody> {
  const profile = await getProfile()
  const bodyWeightKg = profile ? await latestWeightKg(profile.startWeightKg) : 0
  return { bodyWeightKg, sex: profile?.sex, ageYears: profile ? ageFromBirthYear(profile.birthYear, at) : undefined }
}

/**
 * The workout as it should be stored once finished at `now`: with its end
 * time (see finishTime) and the energy estimate for its length at the
 * person's current body weight (estimateWorkoutKcal: Compendium MET values,
 * blended with the Keytel heart-rate equation when the band supplied an
 * average heart rate). Nothing is written; the caller saves the result.
 */
export async function buildFinished(workout: Workout, now: number = Date.now()): Promise<Workout> {
  const body = await energyBody(now)
  const endedAt = finishTime(workout, now)
  const kcal = estimateWorkoutKcal({ durationMin: (endedAt - workout.startedAt) / MINUTE_MS, avgHr: workout.avgHr, ...body })
  return finishWorkout(workout, endedAt, kcal)
}

/**
 * Save an ice hockey game or practice that is already over, and return it.
 * Its energy comes from estimateHockeyKcal with the person's body as
 * buildFinished reads it, and its heart rate from the band when the band's
 * minute rows already cover at least half of it (bandHeartRate); rows that
 * arrive later are added when the workout is opened (bandKcal).
 */
export async function logHockey(entry: Omit<HockeyEntry, 'kcal' | 'heart'>, now: number = Date.now()): Promise<Workout> {
  const lengthMin = Math.min(Math.max(Math.round(entry.lengthMin), HOCKEY_LENGTH.min), HOCKEY_LENGTH.max)
  const endedAt = entry.startedAt + lengthMin * MINUTE_MS
  const body = await energyBody(now)
  const rows = await db.hrMinutes.where('t').between(entry.startedAt, endedAt, true, false).toArray()
  const heart = bandHeartRate(rows, entry.startedAt, endedAt)
  const kcal = estimateHockeyKcal({ session: entry.session, durationMin: lengthMin, avgHr: heart?.avgHr, ...body })
  return saveWorkout(buildHockeyWorkout({ ...entry, lengthMin, kcal, heart }, now))
}

/**
 * Save a round of golf that is already over, and return it: as logHockey,
 * with the golf estimate for how it was played (estimateGolfKcal) for its energy.
 */
export async function logGolf(entry: Omit<GolfEntry, 'kcal' | 'heart'>, now: number = Date.now()): Promise<Workout> {
  const lengthMin = Math.min(Math.max(Math.round(entry.lengthMin), GOLF_LENGTH.min), GOLF_LENGTH.max)
  const endedAt = entry.startedAt + lengthMin * MINUTE_MS
  const body = await energyBody(now)
  const rows = await db.hrMinutes.where('t').between(entry.startedAt, endedAt, true, false).toArray()
  const heart = bandHeartRate(rows, entry.startedAt, endedAt)
  const kcal = estimateGolfKcal({ durationMin: lengthMin, avgHr: heart?.avgHr, transport: entry.transport, ...body })
  return saveWorkout(buildGolfWorkout({ ...entry, lengthMin, kcal, heart }, now))
}

/**
 * The energy estimate of a finished workout worked out again with the
 * band's average heart rate: estimateHockeyKcal for a workout of nothing but
 * ice hockey, estimateGolfKcal for one of nothing but golf, estimateWorkoutKcal
 * (as when it was finished) for anything else.
 * The age is the person's when the workout ended. 0 when it is not finished.
 */
export async function bandKcal(workout: Workout, avgHr: number): Promise<number> {
  if (workout.endedAt === undefined) return 0
  const body = await energyBody(workout.endedAt)
  const durationMin = (workout.endedAt - workout.startedAt) / MINUTE_MS
  const session = hockeyWorkoutSession(workout)
  if (session) return estimateHockeyKcal({ session, durationMin, avgHr, ...body })
  if (golfWorkoutHoles(workout) !== null) return estimateGolfKcal({ durationMin, avgHr, transport: workout.golfTransport, ...body })
  return estimateWorkoutKcal({ durationMin, avgHr, ...body })
}

/** Delete a workout and return it so the caller can offer Undo (restore with restoreWorkout). */
export async function removeWorkout(id: string): Promise<Workout | undefined> {
  return deleteWorkout(id)
}

/** Put a deleted workout back exactly as it was. */
export async function restoreWorkout(workout: Workout): Promise<void> {
  await saveWorkout(workout)
}

// ---------------------------------------------------------------- setup tips from the photo flow

const TIPS_KEY = 'train:tips'
const MAX_TIP_ENTRIES = 24

type TipsByEntry = Record<string, string[]>

function cleanTips(value: unknown): TipsByEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: TipsByEntry = {}
  for (const [key, tips] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(tips)) {
      const list = tips.filter((t): t is string => typeof t === 'string' && t.trim() !== '').slice(0, 3)
      if (list.length > 0) out[key] = list
    }
  }
  return out
}

/** Keep the model's setup cues for an exercise entry until the person dismisses them. Only the latest few entries are kept. */
export async function saveTips(entryId: string, tips: readonly string[]): Promise<void> {
  const current = cleanTips(await getKv<unknown>(TIPS_KEY, {}))
  delete current[entryId]
  const entries = [...Object.entries(current), [entryId, [...tips]] as [string, string[]]].slice(-MAX_TIP_ENTRIES)
  await setKv(TIPS_KEY, cleanTips(Object.fromEntries(entries)))
}

export async function dismissTips(entryId: string): Promise<void> {
  const current = cleanTips(await getKv<unknown>(TIPS_KEY, {}))
  if (!(entryId in current)) return
  delete current[entryId]
  await setKv(TIPS_KEY, current)
}

/** Setup cues by exercise entry id; undefined while loading. */
export function useTips(): TipsByEntry | undefined {
  const raw = useKv<unknown>(TIPS_KEY, {})
  return raw === undefined ? undefined : cleanTips(raw)
}
