/**
 * Operations on a workout while it is being logged. All of them are pure:
 * they take a workout and return a new one, and take the clock and the id
 * generator as arguments, so the logger's behaviour can be tested without a
 * screen or a database.
 */
import { HOUR_MS, MINUTE_MS, toISODate } from '@/lib/dates'
import { newId } from '@/lib/id'
import { canonicalEquipment } from '@/lib/training/muscles'
import { golfHolesOf, hockeySessionOf, lastPerformance, workoutVolumeKg } from '@/lib/training/strength'
import type { ExerciseDef, SetEntry, Workout, WorkoutExercise } from '@/lib/types'
import { retitle, timeOfDayTitle } from './titles'
import { cleanRpe, MAX_DISTANCE_M, MAX_DURATION_SEC, MAX_LOAD_KG, MAX_REPS } from './weights'

type MakeId = () => string

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

// ---------------------------------------------------------------- in progress

/** A workout without an end counts as in progress for at most this long after it started. */
export const IN_PROGRESS_WINDOW_MS = 12 * HOUR_MS

/**
 * True while a workout is being done: it has no end, started within the last
 * 12 hours, and was changed within the last 90 minutes (IDLE_LIMIT_MS). One
 * left untouched for longer was forgotten rather than still going, as
 * finishTime already assumes, so the next exercise starts a new workout.
 */
export function isInProgress(workout: Pick<Workout, 'startedAt' | 'endedAt'> & Partial<Pick<Workout, 'updatedAt'>>, now: number): boolean {
  if (workout.endedAt !== undefined) return false
  if (!finite(workout.startedAt) || workout.startedAt > now || now - workout.startedAt >= IN_PROGRESS_WINDOW_MS) return false
  const lastChange = finite(workout.updatedAt) ? Math.max(workout.updatedAt, workout.startedAt) : workout.startedAt
  return now - lastChange <= IDLE_LIMIT_MS
}

/** The workout in progress, the most recently started one when there are several. */
export function findInProgress(workouts: readonly Workout[] | undefined, now: number): Workout | undefined {
  let found: Workout | undefined
  for (const workout of workouts ?? []) {
    if (isInProgress(workout, now) && (!found || workout.startedAt > found.startedAt)) found = workout
  }
  return found
}

/** An empty workout starting now, titled after the time of day until exercises give it a better name. */
export function newWorkout(now: number, makeId: MakeId = newId): Workout {
  return { id: makeId(), date: toISODate(now), startedAt: now, title: timeOfDayTitle(now), exercises: [], createdAt: now, updatedAt: now }
}

// ---------------------------------------------------------------- kinds of exercise

/** How an exercise's sets are logged: load and reps, or time and distance. */
export type TrackingMode = 'load' | 'timed'

const CARDIO_WORDS = /\b(treadmill|elliptical|cross ?trainer|bike|cycle|rower|rowing machine|erg|ergometer|stair|stepper|climber|ski ?erg)\b/i

/**
 * How a newly added exercise should be logged. Cardio and stretching entries
 * of the catalogue are timed, and so is anything whose equipment is a cardio
 * machine (and, for the person's own exercises, whose name says so).
 */
export function defaultMode(def: Pick<ExerciseDef, 'category' | 'equipment' | 'name' | 'custom'>): TrackingMode {
  const category = (def.category ?? '').toLowerCase()
  if (category === 'cardio' || category === 'stretching') return 'timed'
  if (CARDIO_WORDS.test(def.equipment ?? '')) return 'timed'
  if (def.custom && CARDIO_WORDS.test(def.name ?? '')) return 'timed'
  return 'load'
}

/** How an exercise in a workout is being logged: timed as soon as any of its sets carries a duration. */
export function modeOf(exercise: Pick<WorkoutExercise, 'sets'>): TrackingMode {
  return (exercise.sets ?? []).some((set) => set.durationSec !== undefined) ? 'timed' : 'load'
}

/** Bodyweight exercises take no load, or an added one. */
export function isBodyweight(equipment: string | undefined): boolean {
  return canonicalEquipment(equipment) === 'body only'
}

/** Lifts loaded with plates on a straight Olympic bar, for which a plate breakdown makes sense. */
export function isBarbell(equipment: string | undefined): boolean {
  return canonicalEquipment(equipment) === 'barbell'
}

// ---------------------------------------------------------------- sets

/** An empty set, not yet done. */
export function blankSet(mode: TrackingMode, makeId: MakeId = newId): SetEntry {
  return mode === 'timed' ? { id: makeId(), reps: 0, weightKg: 0, done: false, durationSec: 0 } : { id: makeId(), reps: 0, weightKg: 0, done: false }
}

/** True when a set has something to count: at least one rep, or some time or distance. */
export function canComplete(set: SetEntry): boolean {
  if (set.durationSec !== undefined) return (finite(set.durationSec) && set.durationSec > 0) || (finite(set.distanceM) && set.distanceM > 0)
  return finite(set.reps) && set.reps >= 1
}

function blankValues(set: SetEntry): boolean {
  return !canComplete(set) && !(finite(set.weightKg) && set.weightKg > 0)
}

/** A set with every number checked and clamped; a set that can no longer be completed is not done. */
export function cleanSet(set: SetEntry): SetEntry {
  const next: SetEntry = {
    id: set.id,
    reps: finite(set.reps) ? Math.min(Math.max(0, Math.floor(set.reps)), MAX_REPS) : 0,
    weightKg: finite(set.weightKg) ? Math.min(Math.max(0, set.weightKg), MAX_LOAD_KG) : 0,
    done: set.done === true,
  }
  if (set.warmup) next.warmup = true
  const rpe = cleanRpe(set.rpe)
  if (rpe !== undefined) next.rpe = rpe
  if (set.durationSec !== undefined) next.durationSec = finite(set.durationSec) ? Math.min(Math.max(0, Math.round(set.durationSec)), MAX_DURATION_SEC) : 0
  if (set.distanceM !== undefined && finite(set.distanceM) && set.distanceM > 0) next.distanceM = Math.min(Math.round(set.distanceM), MAX_DISTANCE_M)
  if (next.done && !canComplete(next)) next.done = false
  return next
}

/**
 * The sets a newly added exercise starts with: last time's working sets as
 * starting values (same loads and reps, nothing ticked), or one empty set
 * when the exercise has not been done before.
 */
export function startingSets(mode: TrackingMode, lastSets: readonly SetEntry[] | undefined, makeId: MakeId = newId): SetEntry[] {
  const work = (lastSets ?? []).filter((set) => !set.warmup && canComplete(set))
  if (work.length === 0) return [blankSet(mode, makeId)]
  return work.map((set) => {
    const copy = cleanSet({ ...set, id: makeId(), done: false })
    delete copy.rpe
    if (mode === 'timed' && copy.durationSec === undefined) copy.durationSec = 0
    return copy
  })
}

/** The first set that is not ticked yet. */
export function nextUndoneSet(exercise: Pick<WorkoutExercise, 'sets'>): SetEntry | undefined {
  return (exercise.sets ?? []).find((set) => !set.done)
}

/** What a set row is called: "W" for a warm-up, otherwise its number among the working sets. */
export function setLabels(sets: readonly SetEntry[]): string[] {
  let n = 0
  return (sets ?? []).map((set) => (set.warmup ? 'W' : String(++n)))
}

// ---------------------------------------------------------------- exercises in a workout

/** An exercise entry for a workout, copied from its definition so history survives renames. */
export function exerciseFromDef(def: ExerciseDef, sets: SetEntry[], options: { photoId?: string; makeId?: MakeId } = {}): WorkoutExercise {
  const entry: WorkoutExercise = { id: (options.makeId ?? newId)(), exerciseId: def.id, name: def.name, sets }
  if (def.equipment) entry.equipment = def.equipment
  if (def.primaryMuscles && def.primaryMuscles.length > 0) entry.primaryMuscles = [...def.primaryMuscles]
  if (options.photoId) entry.photoId = options.photoId
  return entry
}

function withExercises(workout: Workout, exercises: WorkoutExercise[]): Workout {
  return { ...workout, exercises, title: retitle(workout, exercises) }
}

/** Add an exercise at the end. The title follows unless the person has typed their own. */
export function addExercise(workout: Workout, entry: WorkoutExercise): Workout {
  return withExercises(workout, [...workout.exercises, entry])
}

/** Put an exercise back where it was (Undo of a removal). */
export function insertExercise(workout: Workout, entry: WorkoutExercise, index: number): Workout {
  if (workout.exercises.some((e) => e.id === entry.id)) return workout
  const at = finite(index) ? Math.min(Math.max(0, Math.floor(index)), workout.exercises.length) : workout.exercises.length
  return withExercises(workout, [...workout.exercises.slice(0, at), entry, ...workout.exercises.slice(at)])
}

export function removeExercise(workout: Workout, entryId: string): Workout {
  if (!workout.exercises.some((e) => e.id === entryId)) return workout
  return withExercises(workout, workout.exercises.filter((e) => e.id !== entryId))
}

/** Move an exercise up (-1) or down (+1) in the order; out-of-range moves change nothing. */
export function moveExercise(workout: Workout, entryId: string, delta: number): Workout {
  const from = workout.exercises.findIndex((e) => e.id === entryId)
  const to = from + Math.trunc(delta)
  if (from < 0 || to < 0 || to >= workout.exercises.length || to === from) return workout
  const exercises = [...workout.exercises]
  const [moved] = exercises.splice(from, 1)
  if (!moved) return workout
  exercises.splice(to, 0, moved)
  return { ...workout, exercises }
}

/** Change one exercise entry; an unknown id changes nothing. */
export function updateExercise(workout: Workout, entryId: string, change: (entry: WorkoutExercise) => WorkoutExercise): Workout {
  let touched = false
  const exercises = workout.exercises.map((entry) => {
    if (entry.id !== entryId) return entry
    touched = true
    return change(entry)
  })
  return touched ? { ...workout, exercises } : workout
}

/** Add a set that copies the previous set's numbers (not its tick, warm-up flag or RPE); the first set of an exercise is empty. */
export function addSet(workout: Workout, entryId: string, makeId: MakeId = newId): Workout {
  return updateExercise(workout, entryId, (entry) => {
    const previous = entry.sets[entry.sets.length - 1]
    const mode = modeOf(entry)
    if (!previous) return { ...entry, sets: [blankSet(mode, makeId)] }
    const copy = cleanSet({ ...previous, id: makeId(), done: false })
    delete copy.warmup
    delete copy.rpe
    return { ...entry, sets: [...entry.sets, copy] }
  })
}

export function removeSet(workout: Workout, entryId: string, setId: string): Workout {
  return updateExercise(workout, entryId, (entry) => ({ ...entry, sets: entry.sets.filter((set) => set.id !== setId) }))
}

/** Put a removed set back at its place (Undo). */
export function insertSet(workout: Workout, entryId: string, set: SetEntry, index: number): Workout {
  return updateExercise(workout, entryId, (entry) => {
    if (entry.sets.some((s) => s.id === set.id)) return entry
    const at = finite(index) ? Math.min(Math.max(0, Math.floor(index)), entry.sets.length) : entry.sets.length
    return { ...entry, sets: [...entry.sets.slice(0, at), set, ...entry.sets.slice(at)] }
  })
}

/** Change the numbers or flags of one set. Values are checked and clamped (see cleanSet); `rpe: undefined` clears it. */
export function patchSet(workout: Workout, entryId: string, setId: string, patch: Partial<Omit<SetEntry, 'id'>>): Workout {
  return updateExercise(workout, entryId, (entry) => ({
    ...entry,
    sets: entry.sets.map((set) => (set.id === setId ? cleanSet({ ...set, ...patch }) : set)),
  }))
}

/** Tick or untick a set. A set with nothing to count cannot be ticked. */
export function toggleDone(workout: Workout, entryId: string, setId: string): Workout {
  return updateExercise(workout, entryId, (entry) => ({
    ...entry,
    sets: entry.sets.map((set) => (set.id === setId ? cleanSet({ ...set, done: !set.done }) : set)),
  }))
}

/** Switch an exercise between load-and-reps and time-and-distance. Numbers of the other kind are dropped and nothing stays ticked. */
export function setMode(workout: Workout, entryId: string, mode: TrackingMode): Workout {
  return updateExercise(workout, entryId, (entry) => {
    if (modeOf(entry) === mode && entry.sets.length > 0) return entry
    const sets = entry.sets.length > 0 ? entry.sets : [blankSet(mode)]
    return {
      ...entry,
      sets: sets.map((set) => {
        const next: SetEntry = { id: set.id, reps: mode === 'timed' ? 0 : set.reps, weightKg: mode === 'timed' ? 0 : set.weightKg, done: false }
        if (set.warmup) next.warmup = true
        if (mode === 'timed') next.durationSec = set.durationSec ?? 0
        return cleanSet(next)
      }),
    }
  })
}

/** Put warm-up sets in front of the working sets, replacing warm-ups that are not ticked yet. */
export function insertWarmups(workout: Workout, entryId: string, warmups: readonly { weightKg: number; reps: number }[], makeId: MakeId = newId): Workout {
  if (warmups.length === 0) return workout
  return updateExercise(workout, entryId, (entry) => {
    const kept = entry.sets.filter((set) => !(set.warmup && !set.done))
    const doneWarmups = kept.filter((set) => set.warmup)
    const rest = kept.filter((set) => !set.warmup)
    const added = warmups.map((w) => cleanSet({ id: makeId(), weightKg: w.weightKg, reps: w.reps, done: false, warmup: true }))
    return { ...entry, sets: [...doneWarmups, ...added, ...rest] }
  })
}

/** Set every working set that is not ticked yet to a suggested load and rep count. */
export function applySuggestion(workout: Workout, entryId: string, suggestion: { weightKg: number; reps: number }): Workout {
  return updateExercise(workout, entryId, (entry) => ({
    ...entry,
    sets: entry.sets.map((set) => (set.done || set.warmup || set.durationSec !== undefined ? set : cleanSet({ ...set, weightKg: suggestion.weightKg, reps: suggestion.reps }))),
  }))
}

// ---------------------------------------------------------------- repeat

/**
 * A new workout with the same exercises as `source`, in the same order. Each
 * starts from what was done the last time that exercise was logged anywhere
 * in `history` (the source itself when it is the latest), with nothing ticked.
 */
export function repeatWorkout(source: Workout, history: readonly Workout[], now: number, makeId: MakeId = newId): Workout {
  const base = newWorkout(now, makeId)
  const exercises = source.exercises.map((entry): WorkoutExercise => {
    const mode = modeOf(entry)
    const last = lastPerformance(history, entry.exerciseId, now)?.sets ?? entry.sets.filter((set) => set.done)
    const copy: WorkoutExercise = { id: makeId(), exerciseId: entry.exerciseId, name: entry.name, sets: startingSets(mode, last, makeId) }
    if (entry.equipment) copy.equipment = entry.equipment
    if (entry.primaryMuscles) copy.primaryMuscles = [...entry.primaryMuscles]
    return copy
  })
  return { ...base, title: source.title.trim() || retitle(base, exercises), exercises }
}

/**
 * Finished workouts worth offering to repeat, newest first: each distinct
 * line-up of exercises once (the same exercises in the same order count as
 * the same workout), empty workouts left out. So are workouts with ice hockey
 * in them: a game or practice is logged afterwards from the Train tab's
 * Hockey section, and repeating one would start a gym session with an
 * unticked hour of hockey in it. Golf rounds are left out the same way (they
 * are logged from the Golf section).
 */
export function repeatCandidates(workouts: readonly Workout[] | undefined, limit = 6): Workout[] {
  const max = finite(limit) ? Math.max(0, Math.floor(limit)) : 6
  const seen = new Set<string>()
  const out: Workout[] = []
  const newestFirst = [...(workouts ?? [])].sort((a, b) => b.startedAt - a.startedAt)
  for (const workout of newestFirst) {
    if (out.length >= max) break
    if (workout.exercises.length === 0) continue
    if (workout.exercises.some((e) => hockeySessionOf(e.exerciseId) !== null || golfHolesOf(e.exerciseId) !== null)) continue
    const key = workout.exercises.map((e) => e.exerciseId).join('|')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(workout)
  }
  return out
}

// ---------------------------------------------------------------- totals and finishing

export interface WorkoutTotals {
  exercises: number
  /** Ticked sets, warm-ups left out. */
  sets: number
  /** Load x reps over those sets, kg. */
  volumeKg: number
}

export function workoutTotals(workout: Pick<Workout, 'exercises'>): WorkoutTotals {
  let sets = 0
  for (const entry of workout.exercises ?? []) for (const set of entry.sets ?? []) if (set.done && !set.warmup && canComplete(set)) sets += 1
  return { exercises: (workout.exercises ?? []).length, sets, volumeKg: workoutVolumeKg(workout) }
}

/** Sets that carry numbers but are not ticked: they will not count unless the person ticks them. */
export function unticked(workout: Pick<Workout, 'exercises'>): number {
  let n = 0
  for (const entry of workout.exercises ?? []) for (const set of entry.sets ?? []) if (!set.done && canComplete(set)) n += 1
  return n
}

/** A workout nobody has touched for this long is taken to have ended when it was last changed. */
export const IDLE_LIMIT_MS = 90 * MINUTE_MS

/**
 * When a workout being finished at `now` should be recorded as having ended.
 * Normally that is now. A workout that was left open and not changed for more
 * than 90 minutes was forgotten rather than still going, so it ends at its
 * last change instead (every edit stamps `updatedAt`). The end is never later
 * than 12 hours after the start and always at least a minute after it, so the
 * duration behind the energy estimate stays believable.
 */
export function finishTime(workout: Pick<Workout, 'startedAt' | 'updatedAt'>, now: number): number {
  const start = workout.startedAt
  if (!finite(start)) return now
  const lastChange = finite(workout.updatedAt) ? workout.updatedAt : start
  const end = now - lastChange > IDLE_LIMIT_MS ? lastChange : now
  return Math.min(Math.max(end, start + MINUTE_MS), start + IN_PROGRESS_WINDOW_MS)
}

/**
 * The workout after an edit made at `now`: what `fn` returns, stamped with the
 * time of the edit (`updatedAt` only ever moves forward), or null when `fn`
 * changed nothing. The logger keeps this copy on screen while the database
 * stamps its own, so finishing reads the latest edit's time, not the save
 * before it: one tick after a long pause must not end the workout back then.
 */
export function applyEdit(workout: Workout, fn: (workout: Workout) => Workout, now: number): Workout | null {
  const next = fn(workout)
  if (next === workout) return null
  if (!finite(now) || (finite(next.updatedAt) && next.updatedAt >= now)) return next
  return { ...next, updatedAt: now }
}

/** Minutes a workout took, to one decimal; null while it has no end. Never negative. */
export function durationMin(workout: Pick<Workout, 'startedAt' | 'endedAt'>): number | null {
  if (!finite(workout.endedAt) || !finite(workout.startedAt)) return null
  return Math.max(0, Math.round(((workout.endedAt - workout.startedAt) / MINUTE_MS) * 10) / 10)
}

/**
 * The workout as stored when it is finished: given its end time and energy
 * estimate, with empty unticked sets dropped. Sets that carry numbers but are
 * not ticked are kept (they do not count toward volume or records).
 */
export function finishWorkout(workout: Workout, endedAt: number, kcal: number): Workout {
  const exercises = workout.exercises.map((entry) => ({ ...entry, sets: entry.sets.filter((set) => set.done || !blankValues(set)) }))
  const next: Workout = { ...workout, exercises, endedAt }
  if (finite(kcal) && kcal > 0) next.kcal = Math.round(kcal)
  else delete next.kcal
  return next
}
