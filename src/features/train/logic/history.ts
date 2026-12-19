/** Looking back: one exercise across past workouts, and which records are worth showing. */
import { bestSet, exerciseVolumeKg, findRecords, isAssisted, type ExerciseRecords, type PersonalRecord, type RecordKind } from '@/lib/training/strength'
import type { ExerciseDef, ISODate, SetEntry, Workout } from '@/lib/types'
import { canComplete } from './draft'

export interface ExerciseSession {
  workoutId: string
  title: string
  date: ISODate
  startedAt: number
  /** Ticked sets in the order they were done, warm-ups included (flagged). */
  sets: SetEntry[]
  /** The strongest working set of the session; null when only warm-ups or timed sets were done. */
  top: SetEntry | null
  /** Best estimated one-rep max of the session, kg; null when no set allows an estimate. */
  e1rmKg: number | null
  /** Load x reps over the working sets, kg. */
  volumeKg: number
  /** True on an assisted exercise (see isAssisted): its load is help, so it gives no load bests and no estimate. */
  assisted?: boolean
}

/** Every session in which the exercise was done (at least one ticked set), newest first. */
export function exerciseSessions(workouts: readonly Workout[] | undefined, exerciseId: string): ExerciseSession[] {
  const out: ExerciseSession[] = []
  for (const workout of workouts ?? []) {
    const sets: SetEntry[] = []
    let assisted = false
    for (const entry of workout.exercises ?? []) {
      if (entry.exerciseId !== exerciseId) continue
      if (isAssisted(entry)) assisted = true
      for (const set of entry.sets ?? []) if (set.done && canComplete(set)) sets.push(set)
    }
    if (sets.length === 0) continue
    const best = bestSet(sets)
    out.push({
      workoutId: workout.id,
      title: workout.title,
      date: workout.date,
      startedAt: workout.startedAt,
      sets,
      top: best?.set ?? null,
      e1rmKg: assisted ? null : (best?.e1rmKg ?? null),
      volumeKg: exerciseVolumeKg({ sets }),
      ...(assisted ? { assisted } : {}),
    })
  }
  return out.sort((a, b) => b.startedAt - a.startedAt)
}

export interface ExerciseBests {
  /** The heaviest working set ever (most reps on a tie); null when no load was ever lifted. */
  heaviest: { weightKg: number; reps: number; date: ISODate } | null
  /** The best estimated one-rep max and the set it comes from. */
  e1rm: { valueKg: number; weightKg: number; reps: number; date: ISODate } | null
  /** The most load x reps in one session. */
  volume: { valueKg: number; date: ISODate } | null
  /** The most reps in one working set, for bodyweight work. */
  reps: { reps: number; date: ISODate } | null
}

/** The person's bests for one exercise, from its sessions. The earliest session wins a tie. */
export function exerciseBests(sessions: readonly ExerciseSession[]): ExerciseBests {
  const bests: ExerciseBests = { heaviest: null, e1rm: null, volume: null, reps: null }
  const oldestFirst = [...sessions].sort((a, b) => a.startedAt - b.startedAt)
  for (const session of oldestFirst) {
    for (const set of session.sets) {
      if (set.warmup || set.durationSec !== undefined || !(set.reps >= 1)) continue
      if (!session.assisted && set.weightKg > 0 && (!bests.heaviest || set.weightKg > bests.heaviest.weightKg + 0.005 || (Math.abs(set.weightKg - bests.heaviest.weightKg) <= 0.005 && set.reps > bests.heaviest.reps))) {
        bests.heaviest = { weightKg: set.weightKg, reps: Math.floor(set.reps), date: session.date }
      }
      if (!bests.reps || set.reps > bests.reps.reps) bests.reps = { reps: Math.floor(set.reps), date: session.date }
    }
    if (session.e1rmKg !== null && session.top && (!bests.e1rm || session.e1rmKg > bests.e1rm.valueKg + 0.005)) {
      bests.e1rm = { valueKg: session.e1rmKg, weightKg: session.top.weightKg, reps: Math.floor(session.top.reps), date: session.date }
    }
    if (!session.assisted && session.volumeKg > 0 && (!bests.volume || session.volumeKg > bests.volume.valueKg + 0.005)) {
      bests.volume = { valueKg: session.volumeKg, date: session.date }
    }
  }
  return bests
}

/**
 * A stand-in definition for an exercise that is in the person's history but
 * not in the loaded catalogue (offline before the list was ever fetched, or a
 * deleted exercise of their own): the name, equipment and muscles as they were
 * saved with the most recent workout. Null when it was never logged.
 */
export function snapshotDef(workouts: readonly Workout[] | undefined, exerciseId: string): ExerciseDef | null {
  let latest: { startedAt: number; def: ExerciseDef } | null = null
  for (const workout of workouts ?? []) {
    if (latest && workout.startedAt <= latest.startedAt) continue
    const entry = (workout.exercises ?? []).find((e) => e.exerciseId === exerciseId)
    if (!entry) continue
    const def: ExerciseDef = { id: exerciseId, name: entry.name, primaryMuscles: [...(entry.primaryMuscles ?? [])] }
    if (entry.equipment) def.equipment = entry.equipment
    latest = { startedAt: workout.startedAt, def }
  }
  return latest?.def ?? null
}

// ---------------------------------------------------------------- records

/** Which record to show when an exercise set several at once: strength first, then load, volume, reps. */
const RECORD_ORDER: readonly RecordKind[] = ['e1rm', 'weight', 'volume', 'reps']

export interface RecordHighlight {
  exerciseId: string
  name: string
  /** The one record that says most about the session. */
  record: PersonalRecord
  /** How many kinds of record the exercise set in total. */
  count: number
}

export interface RecordSummary {
  /** Exercises that beat an earlier mark, in workout order. */
  improved: RecordHighlight[]
  /** Names of exercises logged for the first time; their marks are a starting point, not a record. */
  firstTimes: string[]
}

/** Sort a workout's records into real improvements and first-time marks. */
export function summarizeRecords(records: readonly ExerciseRecords[]): RecordSummary {
  const improved: RecordHighlight[] = []
  const firstTimes: string[] = []
  for (const entry of records ?? []) {
    if (entry.firstTime) {
      firstTimes.push(entry.name)
      continue
    }
    const ranked = [...entry.records].sort((a, b) => RECORD_ORDER.indexOf(a.kind) - RECORD_ORDER.indexOf(b.kind))
    const record = ranked[0]
    if (record) improved.push({ exerciseId: entry.exerciseId, name: entry.name, record, count: entry.records.length })
  }
  return { improved, firstTimes }
}

/** Records in a workout against everything before it (see findRecords), sorted for display. */
export function workoutRecords(history: readonly Workout[] | undefined, workout: Workout): RecordSummary {
  return summarizeRecords(findRecords(history ?? [], workout))
}

/** For each of `recent`, how many exercises beat an earlier mark in it. */
export function recordCounts(history: readonly Workout[] | undefined, recent: readonly Workout[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const workout of recent) counts.set(workout.id, workoutRecords(history, workout).improved.length)
  return counts
}
