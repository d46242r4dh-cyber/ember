import { describe, expect, it } from 'vitest'
import { HOUR_MS, MINUTE_MS } from '@/lib/dates'
import type { ExerciseDef, SetEntry, Workout, WorkoutExercise } from '@/lib/types'
import {
  addExercise,
  addSet,
  applyEdit,
  applySuggestion,
  blankSet,
  canComplete,
  cleanSet,
  defaultMode,
  durationMin,
  exerciseFromDef,
  findInProgress,
  finishTime,
  finishWorkout,
  IDLE_LIMIT_MS,
  insertExercise,
  insertSet,
  insertWarmups,
  isBarbell,
  isBodyweight,
  isInProgress,
  modeOf,
  moveExercise,
  newWorkout,
  nextUndoneSet,
  patchSet,
  removeExercise,
  removeSet,
  repeatCandidates,
  repeatWorkout,
  setLabels,
  setMode,
  startingSets,
  toggleDone,
  unticked,
  workoutTotals,
} from './draft'
import { exerciseBests, exerciseSessions, recordCounts, snapshotDef, summarizeRecords, workoutRecords } from './history'
import { adjustRest, elapsedSec, isRestOver, MAX_REST_SEC, parseRest, restProgress, restRemainingSec, serializeRest, startRest } from './timer'
import { defaultTitle, retitle, timeOfDayTitle } from './titles'
import {
  changedFields,
  cleanRpe,
  distanceToField,
  durationToField,
  fieldToDistanceM,
  fieldToDurationSec,
  fieldToLoadKg,
  fieldToReps,
  formatLoad,
  formatSet,
  formatTimed,
  formatVolumeLoad,
  loadToField,
  MAX_LOAD_KG,
  summarizeSets,
  volumeValue,
} from './weights'

const NOW = new Date(2026, 11, 19, 18, 0).getTime()

function ids(prefix = 'id'): () => string {
  let n = 0
  return () => `${prefix}${++n}`
}

const set = (weightKg: number, reps: number, extra: Partial<SetEntry> = {}): SetEntry => ({ id: `s${Math.random()}`, weightKg, reps, done: true, ...extra })

const BENCH: ExerciseDef = { id: 'bench', name: 'Bench press', equipment: 'barbell', primaryMuscles: ['chest'], category: 'strength' }
const ROW: ExerciseDef = { id: 'row', name: 'Seated row', equipment: 'cable', primaryMuscles: ['middle back'], category: 'strength' }
const SQUAT: ExerciseDef = { id: 'squat', name: 'Squat', equipment: 'barbell', primaryMuscles: ['quadriceps'], category: 'strength' }
const PULLUP: ExerciseDef = { id: 'pullup', name: 'Pull-up', equipment: 'body only', primaryMuscles: ['lats'], category: 'strength' }
const RUN: ExerciseDef = { id: 'run', name: 'Treadmill running', equipment: 'machine', primaryMuscles: ['quadriceps'], category: 'cardio' }

function entry(def: ExerciseDef, sets: SetEntry[], id = `e-${def.id}`): WorkoutExercise {
  return { ...exerciseFromDef(def, sets), id }
}

function workout(startedAt: number, exercises: WorkoutExercise[], extra: Partial<Workout> = {}): Workout {
  return { ...newWorkout(startedAt, () => `w${startedAt}`), exercises, endedAt: startedAt + 50 * MINUTE_MS, ...extra }
}

// ---------------------------------------------------------------- weights

describe('typed loads', () => {
  it('reads a pound value back as the number that was typed', () => {
    for (const lb of [2.5, 45, 132.5, 135, 225, 315.5, 405]) {
      expect(loadToField(fieldToLoadKg(lb, 'imperial'), 'imperial')).toBe(lb)
    }
  })

  it('keeps kilograms to two decimals, for 1.25 kg plates', () => {
    expect(fieldToLoadKg(61.25, 'metric')).toBe(61.25)
    expect(loadToField(61.25, 'metric')).toBe(61.25)
    expect(loadToField(70, 'imperial')).toBe(154.3)
  })

  it('stores pounds as kilograms to the gram', () => {
    expect(fieldToLoadKg(135, 'imperial')).toBe(61.235)
  })

  it('treats empty, negative and broken input as no load and never returns NaN', () => {
    for (const bad of [null, -5, 0, NaN, Infinity, -Infinity]) {
      expect(fieldToLoadKg(bad, 'metric')).toBe(0)
      expect(fieldToLoadKg(bad, 'imperial')).toBe(0)
    }
    expect(loadToField(NaN, 'metric')).toBeNull()
    expect(loadToField(0, 'imperial')).toBeNull()
    expect(loadToField(-3, 'metric')).toBeNull()
  })

  it('clamps a typo to the maximum load', () => {
    expect(fieldToLoadKg(1_000_000, 'metric')).toBe(MAX_LOAD_KG)
    expect(fieldToLoadKg(1_000_000, 'imperial')).toBe(MAX_LOAD_KG)
  })

  it('cleans reps, minutes, distance and RPE', () => {
    expect(fieldToReps(10.9)).toBe(10)
    expect(fieldToReps(null)).toBe(0)
    expect(fieldToReps(5000)).toBe(999)
    expect(fieldToDurationSec(12.5)).toBe(750)
    expect(fieldToDurationSec(-1)).toBe(0)
    expect(fieldToDurationSec(100_000)).toBe(86_400)
    expect(durationToField(750)).toBe(12.5)
    expect(durationToField(0)).toBeNull()
    expect(fieldToDistanceM(5, 'metric')).toBe(5000)
    expect(fieldToDistanceM(3.1, 'imperial')).toBe(4989)
    expect(distanceToField(4989, 'imperial')).toBe(3.1)
    expect(distanceToField(undefined, 'metric')).toBeNull()
    expect(cleanRpe(8.4)).toBe(8.5)
    expect(cleanRpe(0)).toBeUndefined()
    expect(cleanRpe(11)).toBeUndefined()
    expect(cleanRpe(NaN)).toBeUndefined()
  })

  it('formats loads and volume in the person\u2019s units', () => {
    expect(formatLoad(62.5, 'metric')).toBe('62.5 kg')
    expect(formatLoad(61.235, 'imperial')).toBe('135 lb')
    expect(formatLoad(NaN, 'metric')).toBe('0 kg')
    expect(volumeValue(1000, 'imperial')).toBe(2205)
    expect(volumeValue(-1, 'metric')).toBe(0)
    expect(formatVolumeLoad(NaN, 'metric')).toBe('0 kg')
  })
})

describe('changedFields', () => {
  const stored: SetEntry = { id: 'a', weightKg: 70, reps: 6, done: false }

  it('drops a field that was focused and left without a visible change', () => {
    // 70 kg shows as 154.3 lb; leaving the field reports 154.3 lb, which is 69.989 kg.
    const typed = fieldToLoadKg(154.3, 'imperial')
    expect(typed).not.toBe(70)
    expect(changedFields(stored, { weightKg: typed }, 'imperial')).toEqual({})
    expect(changedFields(stored, { reps: 6 }, 'metric')).toEqual({})
    expect(changedFields({ ...stored, durationSec: 0 }, { durationSec: 0, distanceM: 0 }, 'metric')).toEqual({})
  })

  it('keeps real changes', () => {
    expect(changedFields(stored, { weightKg: 72.5 }, 'metric')).toEqual({ weightKg: 72.5 })
    expect(changedFields(stored, { weightKg: 0 }, 'metric')).toEqual({ weightKg: 0 })
    expect(changedFields(stored, { reps: 7, done: true, warmup: true, rpe: 8 }, 'metric')).toEqual({ reps: 7, done: true, warmup: true, rpe: 8 })
    expect(changedFields({ ...stored, rpe: 8 }, { rpe: undefined }, 'metric')).toEqual({ rpe: undefined })
    expect(changedFields({ ...stored, durationSec: 60 }, { durationSec: 600, distanceM: 1500 }, 'metric')).toEqual({ durationSec: 600, distanceM: 1500 })
  })
})

describe('summarizeSets', () => {
  it('collapses matching sets', () => {
    expect(summarizeSets([set(60, 10), set(60, 10), set(60, 10)], 'metric')).toBe('3 × 10 at 60 kg')
  })
  it('lists the reps when only they differ', () => {
    expect(summarizeSets([set(60, 10), set(60, 9), set(60, 8)], 'metric')).toBe('10, 9, 8 at 60 kg')
  })
  it('spells out each set when the loads differ', () => {
    expect(summarizeSets([set(60, 10), set(65, 8)], 'metric')).toBe('60 kg × 10, 65 kg × 8')
  })
  it('leaves warm-ups out when there are working sets', () => {
    expect(summarizeSets([set(20, 10, { warmup: true }), set(60, 5)], 'metric')).toBe('60 kg × 5')
    expect(summarizeSets([set(20, 10, { warmup: true })], 'metric')).toBe('20 kg × 10')
  })
  it('handles bodyweight and timed sets', () => {
    expect(summarizeSets([set(0, 12), set(0, 10)], 'metric')).toBe('12, 10 reps')
    expect(summarizeSets([set(0, 12), set(0, 12)], 'metric')).toBe('2 × 12')
    expect(summarizeSets([set(0, 0, { durationSec: 600, distanceM: 2000 }), set(0, 0, { durationSec: 900, distanceM: 2200 })], 'metric')).toBe('25 min, 4.2 km')
    expect(summarizeSets([], 'metric')).toBe('')
  })
  it('formats single sets', () => {
    expect(formatSet(set(0, 1), 'metric')).toBe('1 rep')
    expect(formatSet(set(61.235, 5), 'imperial')).toBe('135 lb × 5')
    expect(formatTimed(1500, undefined, 'metric')).toBe('25 min')
    expect(formatTimed(undefined, undefined, 'metric')).toBe('')
  })
})

// ---------------------------------------------------------------- timer

describe('rest timer', () => {
  it('counts down from timestamps, however much time passed between looks', () => {
    const timer = startRest('w1', NOW, 120)
    expect(timer).not.toBeNull()
    if (!timer) return
    expect(restRemainingSec(timer, NOW)).toBe(120)
    expect(restRemainingSec(timer, NOW + 500)).toBe(120)
    expect(restRemainingSec(timer, NOW + 1000)).toBe(119)
    // The phone slept for 95 seconds: the next look is still right.
    expect(restRemainingSec(timer, NOW + 95_000)).toBe(25)
    expect(restRemainingSec(timer, NOW + 10 * MINUTE_MS)).toBe(0)
    expect(isRestOver(timer, NOW + 119_999)).toBe(false)
    expect(isRestOver(timer, NOW + 120_000)).toBe(true)
    expect(restProgress(timer, NOW + 60_000)).toBe(0.5)
    expect(restProgress(timer, NOW - 5)).toBe(0)
    expect(restProgress(timer, NOW + HOUR_MS)).toBe(1)
  })

  it('is off for zero, negative or broken durations', () => {
    expect(startRest('w1', NOW, 0)).toBeNull()
    expect(startRest('w1', NOW, -30)).toBeNull()
    expect(startRest('w1', NOW, NaN)).toBeNull()
  })

  it('adds and removes 30 seconds without going into the past or beyond an hour', () => {
    const timer = startRest('w1', NOW, 60)
    if (!timer) throw new Error('no timer')
    expect(restRemainingSec(adjustRest(timer, 30, NOW + 10_000), NOW + 10_000)).toBe(80)
    expect(restRemainingSec(adjustRest(timer, -30, NOW + 10_000), NOW + 10_000)).toBe(20)
    const ended = adjustRest(timer, -30, NOW + 45_000)
    expect(restRemainingSec(ended, NOW + 45_000)).toBe(0)
    expect(isRestOver(ended, NOW + 45_000)).toBe(true)
    let long = timer
    for (let i = 0; i < 500; i++) long = adjustRest(long, 30, NOW)
    expect(restRemainingSec(long, NOW)).toBe(MAX_REST_SEC)
    expect(adjustRest(timer, NaN, NOW)).toBe(timer)
  })

  it('caps a very long rest at an hour', () => {
    const timer = startRest('w1', NOW, 99_999)
    expect(timer && restRemainingSec(timer, NOW)).toBe(MAX_REST_SEC)
  })

  it('survives a round trip through storage and rejects anything else', () => {
    const timer = startRest('w1', NOW, 90)
    if (!timer) throw new Error('no timer')
    expect(parseRest(serializeRest(timer))).toEqual(timer)
    expect(parseRest(null)).toBeNull()
    expect(parseRest('not json')).toBeNull()
    expect(parseRest('{"workoutId":"w1","startedAt":"x","endsAt":5}')).toBeNull()
    expect(parseRest(JSON.stringify({ workoutId: 'w1', startedAt: NOW, endsAt: NOW - 1 }))).toBeNull()
    expect(parseRest(JSON.stringify({ workoutId: '', startedAt: NOW, endsAt: NOW + 1000 }))).toBeNull()
  })

  it('measures elapsed time and never goes negative', () => {
    expect(elapsedSec(NOW, undefined, NOW + 65_400)).toBe(65)
    expect(elapsedSec(NOW, NOW + 30_000, NOW + 10 * HOUR_MS)).toBe(30)
    expect(elapsedSec(NOW, undefined, NOW - 5000)).toBe(0)
    expect(elapsedSec(NaN, undefined, NOW)).toBe(0)
  })
})

// ---------------------------------------------------------------- titles

describe('default titles', () => {
  const at = (h: number) => new Date(2026, 11, 19, h, 30).getTime()

  it('names an empty workout after the time of day', () => {
    expect(timeOfDayTitle(at(7))).toBe('Morning workout')
    expect(timeOfDayTitle(at(13))).toBe('Afternoon workout')
    expect(timeOfDayTitle(at(19))).toBe('Evening workout')
    expect(timeOfDayTitle(at(23))).toBe('Night workout')
    expect(timeOfDayTitle(at(2))).toBe('Night workout')
    expect(defaultTitle([], at(7))).toBe('Morning workout')
  })

  it('names a workout after the muscles trained', () => {
    const e = (muscles: string[], sets: SetEntry[] = []) => ({ primaryMuscles: muscles, sets })
    expect(defaultTitle([e(['chest']), e(['shoulders']), e(['triceps'])], NOW)).toBe('Push day')
    expect(defaultTitle([e(['chest']), e(['chest'])], NOW)).toBe('Chest day')
    expect(defaultTitle([e(['lats']), e(['middle back'])], NOW)).toBe('Back day')
    expect(defaultTitle([e(['lats']), e(['biceps'])], NOW)).toBe('Pull day')
    expect(defaultTitle([e(['biceps']), e(['forearms'])], NOW)).toBe('Arm day')
    expect(defaultTitle([e(['quadriceps']), e(['hamstrings']), e(['calves'])], NOW)).toBe('Leg day')
    expect(defaultTitle([e(['chest']), e(['lats'])], NOW)).toBe('Upper body')
    expect(defaultTitle([e(['chest']), e(['quadriceps'])], NOW)).toBe('Full body')
    expect(defaultTitle([e(['abdominals'])], NOW)).toBe('Core')
    expect(defaultTitle([e(['chest']), e(['abdominals'])], NOW)).toBe('Chest day')
    expect(defaultTitle([e(['quadriceps'], [blankSet('timed')])], NOW)).toBe('Cardio')
    expect(defaultTitle([e(['made-up muscle'])], at(7))).toBe('Morning workout')
  })

  it('follows the exercises until the person types a title', () => {
    let w = newWorkout(NOW, ids('w'))
    expect(w.title).toBe('Evening workout')
    w = addExercise(w, entry(BENCH, []))
    expect(w.title).toBe('Chest day')
    w = addExercise(w, entry(ROW, []))
    expect(w.title).toBe('Upper body')
    w = removeExercise(w, 'e-row')
    expect(w.title).toBe('Chest day')
    w = { ...w, title: 'Saturday with Sam' }
    w = addExercise(w, entry(SQUAT, []))
    expect(w.title).toBe('Saturday with Sam')
    expect(retitle({ ...w, title: '  ' }, w.exercises)).toBe('Full body')
  })
})

// ---------------------------------------------------------------- draft

describe('in progress', () => {
  it('is a workout without an end that started within the last 12 hours', () => {
    expect(isInProgress({ startedAt: NOW - HOUR_MS }, NOW)).toBe(true)
    expect(isInProgress({ startedAt: NOW - 13 * HOUR_MS }, NOW)).toBe(false)
    expect(isInProgress({ startedAt: NOW - HOUR_MS, endedAt: NOW }, NOW)).toBe(false)
    expect(isInProgress({ startedAt: NOW + HOUR_MS }, NOW)).toBe(false)
    expect(isInProgress({ startedAt: NaN }, NOW)).toBe(false)
  })

  it('stops counting a workout left untouched for more than 90 minutes, as finishTime does', () => {
    expect(isInProgress({ startedAt: NOW - 3 * HOUR_MS, updatedAt: NOW - 89 * MINUTE_MS }, NOW)).toBe(true)
    expect(isInProgress({ startedAt: NOW - 3 * HOUR_MS, updatedAt: NOW - 91 * MINUTE_MS }, NOW)).toBe(false)
    expect(isInProgress({ startedAt: NOW - 2 * HOUR_MS }, NOW)).toBe(false)
    // Last night's workout, forgotten after its last change at 20:40, the next morning at 07:00.
    const evening = NOW - 22.5 * HOUR_MS
    const forgotten = workout(evening, [], { id: 'night', updatedAt: evening + 70 * MINUTE_MS })
    delete forgotten.endedAt
    expect(findInProgress([forgotten], evening + 11.5 * HOUR_MS)).toBeUndefined()
  })

  it('finds the most recent one', () => {
    const old = workout(NOW - 3 * HOUR_MS, [], { id: 'a', endedAt: undefined })
    const recent = workout(NOW - HOUR_MS, [], { id: 'b', endedAt: undefined })
    const finished = workout(NOW - 30 * MINUTE_MS, [], { id: 'c' })
    delete old.endedAt
    delete recent.endedAt
    expect(findInProgress([old, finished, recent], NOW)?.id).toBe('b')
    expect(findInProgress([finished], NOW)).toBeUndefined()
    expect(findInProgress(undefined, NOW)).toBeUndefined()
  })
})

describe('kinds of exercise', () => {
  it('times cardio and stretching, and loads everything else', () => {
    expect(defaultMode(RUN)).toBe('timed')
    expect(defaultMode({ name: 'Hamstring stretch', category: 'stretching' })).toBe('timed')
    expect(defaultMode(BENCH)).toBe('load')
    expect(defaultMode({ name: 'Intervals', equipment: 'Treadmill' })).toBe('timed')
    expect(defaultMode({ name: 'Rowing machine', custom: true })).toBe('timed')
    // "Air Bike" is a floor exercise in the catalogue: the name alone does not make a built-in entry cardio.
    expect(defaultMode({ name: 'Air Bike', category: 'strength', equipment: 'body only' })).toBe('load')
  })

  it('knows bodyweight and barbell equipment', () => {
    expect(isBodyweight('body only')).toBe(true)
    expect(isBodyweight('Bodyweight')).toBe(true)
    expect(isBodyweight('barbell')).toBe(false)
    expect(isBodyweight(undefined)).toBe(false)
    expect(isBarbell('barbell')).toBe(true)
    expect(isBarbell('e-z curl bar')).toBe(false)
    expect(isBarbell('dumbbell')).toBe(false)
  })
})

describe('sets', () => {
  const base = () => addExercise(newWorkout(NOW, ids('w')), entry(BENCH, [{ id: 's1', weightKg: 60, reps: 10, done: true, rpe: 8, warmup: true }]))

  it('adds a set that copies the previous numbers but not its tick, warm-up flag or RPE', () => {
    const w = addSet(base(), 'e-bench', () => 's2')
    expect(w.exercises[0]?.sets).toEqual([
      { id: 's1', weightKg: 60, reps: 10, done: true, rpe: 8, warmup: true },
      { id: 's2', weightKg: 60, reps: 10, done: false },
    ])
  })

  it('adds an empty first set', () => {
    const w = addSet(addExercise(newWorkout(NOW, ids('w')), entry(RUN, [blankSet('timed', () => 't1')])), 'e-run', () => 't2')
    expect(w.exercises[0]?.sets[1]).toEqual({ id: 't2', weightKg: 0, reps: 0, done: false, durationSec: 0 })
    const empty = addSet(addExercise(newWorkout(NOW, ids('w')), entry(BENCH, [])), 'e-bench', () => 'n1')
    expect(empty.exercises[0]?.sets).toEqual([{ id: 'n1', weightKg: 0, reps: 0, done: false }])
  })

  it('does not change the input workout', () => {
    const w = base()
    const frozen = JSON.stringify(w)
    addSet(w, 'e-bench')
    patchSet(w, 'e-bench', 's1', { reps: 3 })
    toggleDone(w, 'e-bench', 's1')
    removeSet(w, 'e-bench', 's1')
    expect(JSON.stringify(w)).toBe(frozen)
  })

  it('ignores ids it does not know', () => {
    const w = base()
    expect(addSet(w, 'nope')).toBe(w)
    expect(removeExercise(w, 'nope')).toBe(w)
    expect(patchSet(w, 'e-bench', 'nope', { reps: 3 }).exercises[0]?.sets).toEqual(w.exercises[0]?.sets)
  })

  it('clamps what is typed and never stores NaN', () => {
    let w = patchSet(base(), 'e-bench', 's1', { weightKg: NaN, reps: Infinity })
    expect(w.exercises[0]?.sets[0]).toMatchObject({ weightKg: 0, reps: 0, done: false })
    w = patchSet(base(), 'e-bench', 's1', { weightKg: 99_999, reps: 12.7, rpe: 42 })
    expect(w.exercises[0]?.sets[0]).toEqual({ id: 's1', weightKg: 1000, reps: 12, done: true, warmup: true })
    w = patchSet(base(), 'e-bench', 's1', { weightKg: -5, reps: -2 })
    expect(w.exercises[0]?.sets[0]).toMatchObject({ weightKg: 0, reps: 0 })
  })

  it('unticks a set whose reps were cleared, and refuses to tick an empty one', () => {
    const cleared = patchSet(base(), 'e-bench', 's1', { reps: 0 })
    expect(cleared.exercises[0]?.sets[0]?.done).toBe(false)
    expect(toggleDone(cleared, 'e-bench', 's1').exercises[0]?.sets[0]?.done).toBe(false)
    const unticked = toggleDone(base(), 'e-bench', 's1')
    expect(unticked.exercises[0]?.sets[0]?.done).toBe(false)
    expect(toggleDone(unticked, 'e-bench', 's1').exercises[0]?.sets[0]?.done).toBe(true)
  })

  it('clears an RPE and a warm-up flag through a patch', () => {
    const w = patchSet(base(), 'e-bench', 's1', { rpe: undefined, warmup: false })
    expect(w.exercises[0]?.sets[0]).toEqual({ id: 's1', weightKg: 60, reps: 10, done: true })
  })

  it('removes a set and puts it back in place', () => {
    let w = addSet(addSet(base(), 'e-bench', () => 's2'), 'e-bench', () => 's3')
    const removed = w.exercises[0]?.sets[1] as SetEntry
    w = removeSet(w, 'e-bench', 's2')
    expect(w.exercises[0]?.sets.map((s) => s.id)).toEqual(['s1', 's3'])
    w = insertSet(w, 'e-bench', removed, 1)
    expect(w.exercises[0]?.sets.map((s) => s.id)).toEqual(['s1', 's2', 's3'])
    expect(insertSet(w, 'e-bench', removed, 1).exercises[0]?.sets).toHaveLength(3)
  })

  it('labels warm-ups W and numbers the rest', () => {
    expect(setLabels([set(20, 10, { warmup: true }), set(40, 5, { warmup: true }), set(60, 5), set(60, 5)])).toEqual(['W', 'W', '1', '2'])
  })

  it('counts time or distance as enough to complete a timed set', () => {
    expect(canComplete({ id: 'a', weightKg: 0, reps: 0, done: false, durationSec: 0 })).toBe(false)
    expect(canComplete({ id: 'a', weightKg: 0, reps: 0, done: false, durationSec: 60 })).toBe(true)
    expect(canComplete({ id: 'a', weightKg: 0, reps: 0, done: false, durationSec: 0, distanceM: 400 })).toBe(true)
    expect(canComplete({ id: 'a', weightKg: 50, reps: 0, done: false })).toBe(false)
    expect(canComplete({ id: 'a', weightKg: 0, reps: 8, done: false })).toBe(true)
  })

  it('cleans timed numbers', () => {
    expect(cleanSet({ id: 'a', weightKg: 0, reps: 0, done: true, durationSec: 1e9, distanceM: -4 })).toEqual({ id: 'a', weightKg: 0, reps: 0, done: true, durationSec: 86_400 })
    expect(cleanSet({ id: 'a', weightKg: 0, reps: 0, done: true, durationSec: NaN })).toEqual({ id: 'a', weightKg: 0, reps: 0, done: false, durationSec: 0 })
  })

  it('switches an exercise between load and time', () => {
    const timed = setMode(base(), 'e-bench', 'timed')
    expect(modeOf(timed.exercises[0] as WorkoutExercise)).toBe('timed')
    expect(timed.exercises[0]?.sets[0]).toEqual({ id: 's1', weightKg: 0, reps: 0, done: false, warmup: true, durationSec: 0 })
    const back = setMode(timed, 'e-bench', 'load')
    expect(modeOf(back.exercises[0] as WorkoutExercise)).toBe('load')
    expect(back.exercises[0]?.sets[0]).toEqual({ id: 's1', weightKg: 0, reps: 0, done: false, warmup: true })
  })

  it('puts warm-ups in front and replaces unticked ones', () => {
    let w = addExercise(newWorkout(NOW, ids('w')), entry(BENCH, [{ id: 'a', weightKg: 80, reps: 5, done: false }]))
    w = insertWarmups(w, 'e-bench', [{ weightKg: 20, reps: 10 }, { weightKg: 40, reps: 5 }], ids('wu'))
    expect(w.exercises[0]?.sets.map((s) => [s.weightKg, s.warmup ?? false])).toEqual([[20, true], [40, true], [80, false]])
    w = insertWarmups(w, 'e-bench', [{ weightKg: 30, reps: 8 }], ids('wv'))
    expect(w.exercises[0]?.sets.map((s) => s.weightKg)).toEqual([30, 80])
    expect(insertWarmups(w, 'e-bench', [])).toBe(w)
  })

  it('applies a suggestion to working sets that are not ticked', () => {
    let w = addExercise(newWorkout(NOW, ids('w')), entry(BENCH, [
      { id: 'wu', weightKg: 20, reps: 10, done: false, warmup: true },
      { id: 'a', weightKg: 60, reps: 10, done: true },
      { id: 'b', weightKg: 60, reps: 10, done: false },
    ]))
    w = applySuggestion(w, 'e-bench', { weightKg: 62.5, reps: 8 })
    expect(w.exercises[0]?.sets.map((s) => [s.weightKg, s.reps])).toEqual([[20, 10], [60, 10], [62.5, 8]])
  })

  it('finds the next set to do', () => {
    expect(nextUndoneSet({ sets: [set(60, 5), set(60, 5, { done: false, id: 'x' })] })?.id).toBe('x')
    expect(nextUndoneSet({ sets: [set(60, 5)] })).toBeUndefined()
  })
})

describe('starting sets', () => {
  it('starts from last time\u2019s working sets with nothing ticked', () => {
    const sets = startingSets('load', [set(20, 10, { warmup: true }), set(60, 10, { rpe: 9 }), set(60, 9)], ids('n'))
    expect(sets).toEqual([
      { id: 'n1', weightKg: 60, reps: 10, done: false },
      { id: 'n2', weightKg: 60, reps: 9, done: false },
    ])
  })
  it('starts with one empty set when there is no history', () => {
    expect(startingSets('load', undefined, ids('n'))).toEqual([{ id: 'n1', weightKg: 0, reps: 0, done: false }])
    expect(startingSets('timed', [], ids('n'))).toEqual([{ id: 'n1', weightKg: 0, reps: 0, done: false, durationSec: 0 }])
  })
})

describe('exercises in a workout', () => {
  it('copies name, equipment, muscles and photo from the definition', () => {
    const e = exerciseFromDef(BENCH, [], { photoId: 'p1', makeId: () => 'e1' })
    expect(e).toEqual({ id: 'e1', exerciseId: 'bench', name: 'Bench press', equipment: 'barbell', primaryMuscles: ['chest'], sets: [], photoId: 'p1' })
  })

  it('moves, removes and restores exercises', () => {
    let w = newWorkout(NOW, ids('w'))
    for (const def of [BENCH, ROW, SQUAT]) w = addExercise(w, entry(def, []))
    expect(moveExercise(w, 'e-squat', -1).exercises.map((e) => e.id)).toEqual(['e-bench', 'e-squat', 'e-row'])
    expect(moveExercise(w, 'e-bench', -1)).toBe(w)
    expect(moveExercise(w, 'e-squat', 1)).toBe(w)
    const removed = w.exercises[1] as WorkoutExercise
    w = removeExercise(w, 'e-row')
    expect(w.exercises.map((e) => e.id)).toEqual(['e-bench', 'e-squat'])
    w = insertExercise(w, removed, 1)
    expect(w.exercises.map((e) => e.id)).toEqual(['e-bench', 'e-row', 'e-squat'])
    expect(insertExercise(w, removed, 0)).toBe(w)
  })
})

describe('repeat', () => {
  const day = 24 * HOUR_MS
  const older = workout(NOW - 9 * day, [entry(BENCH, [set(70, 6), set(70, 6)]), entry(ROW, [set(50, 10)])], { id: 'older', title: 'Upper' })
  const newer = workout(NOW - 2 * day, [entry(BENCH, [set(72.5, 6), set(72.5, 5), set(72.5, 5)])], { id: 'newer', title: 'Bench only' })

  it('copies the exercises and starts each from its latest session', () => {
    const next = repeatWorkout(older, [older, newer], NOW, ids('r'))
    expect(next.title).toBe('Upper')
    expect(next.endedAt).toBeUndefined()
    expect(next.startedAt).toBe(NOW)
    expect(next.exercises.map((e) => e.name)).toEqual(['Bench press', 'Seated row'])
    expect(next.exercises[0]?.sets.map((s) => [s.weightKg, s.reps, s.done])).toEqual([[72.5, 6, false], [72.5, 5, false], [72.5, 5, false]])
    expect(next.exercises[1]?.sets.map((s) => [s.weightKg, s.reps, s.done])).toEqual([[50, 10, false]])
    const allIds = [next.id, ...next.exercises.map((e) => e.id), ...next.exercises.flatMap((e) => e.sets.map((s) => s.id))]
    expect(new Set(allIds).size).toBe(allIds.length)
    expect(isInProgress(next, NOW)).toBe(true)
  })

  it('offers each distinct line-up once, newest first, and skips empty workouts', () => {
    const again = workout(NOW - 16 * day, [entry(BENCH, [set(65, 6)]), entry(ROW, [set(45, 10)])], { id: 'again' })
    const empty = workout(NOW - day, [], { id: 'empty' })
    expect(repeatCandidates([again, older, empty, newer]).map((w) => w.id)).toEqual(['newer', 'older'])
    expect(repeatCandidates([again, older, newer], 1).map((w) => w.id)).toEqual(['newer'])
    expect(repeatCandidates(undefined)).toEqual([])
  })
})

describe('finishing', () => {
  it('ends now while the workout is being worked on', () => {
    expect(finishTime({ startedAt: NOW - HOUR_MS, updatedAt: NOW - 5 * MINUTE_MS }, NOW)).toBe(NOW)
    expect(finishTime({ startedAt: NOW - 3 * HOUR_MS, updatedAt: NOW - 89 * MINUTE_MS }, NOW)).toBe(NOW)
  })
  it('ends a forgotten workout at its last change, at most 12 hours after the start', () => {
    const morning = NOW - 9 * HOUR_MS
    expect(finishTime({ startedAt: morning, updatedAt: morning + 55 * MINUTE_MS }, NOW)).toBe(morning + 55 * MINUTE_MS)
    const start = NOW - 30 * HOUR_MS
    expect(finishTime({ startedAt: start, updatedAt: start + 70 * MINUTE_MS }, NOW)).toBe(start + 70 * MINUTE_MS)
    expect(finishTime({ startedAt: start, updatedAt: NOW - MINUTE_MS }, NOW)).toBe(start + 12 * HOUR_MS)
    expect(finishTime({ startedAt: start, updatedAt: NaN }, NOW)).toBe(start + MINUTE_MS)
  })
  it('never ends before a minute has passed', () => {
    expect(finishTime({ startedAt: NOW, updatedAt: NOW }, NOW)).toBe(NOW + MINUTE_MS)
  })

  it('ends at the latest edit after a long pause, not at the save before it', () => {
    // Started at 6 pm and saved a minute in; then a 100 minute pause; one set ticked; Finish 30 seconds later.
    const start = NOW
    const saved: Workout = addExercise({ ...newWorkout(start, ids('p')), updatedAt: start + MINUTE_MS }, entry(BENCH, [{ id: 'a', weightKg: 60, reps: 8, done: false }]))
    const tickedAt = start + MINUTE_MS + IDLE_LIMIT_MS + 10 * MINUTE_MS
    const ticked = applyEdit(saved, (w) => toggleDone(w, 'e-bench', 'a'), tickedAt)
    expect(ticked?.updatedAt).toBe(tickedAt)
    const finishAt = tickedAt + 30_000
    expect(finishTime(ticked ?? saved, finishAt)).toBe(finishAt)
    // The copy without the edit's time (what the logger used to keep on screen) would have ended a minute in.
    expect(finishTime(toggleDone(saved, 'e-bench', 'a'), finishAt)).toBe(start + MINUTE_MS)
  })

  it('stamps an edit with its time, never moving the stamp back, and ignores edits that change nothing', () => {
    const w: Workout = { ...newWorkout(NOW, ids('q')), updatedAt: NOW + HOUR_MS }
    expect(applyEdit(w, (x) => x, NOW + 2 * HOUR_MS)).toBeNull()
    expect(applyEdit(w, (x) => ({ ...x, title: 'Legs' }), NOW)?.updatedAt).toBe(NOW + HOUR_MS)
    expect(applyEdit(w, (x) => ({ ...x, title: 'Legs' }), NOW + 2 * HOUR_MS)).toMatchObject({ title: 'Legs', updatedAt: NOW + 2 * HOUR_MS })
    expect(applyEdit({ ...w, updatedAt: NaN }, (x) => ({ ...x, title: 'Legs' }), NOW)?.updatedAt).toBe(NOW)
  })

  it('drops empty unticked sets, keeps the rest, and stores the end and the energy estimate', () => {
    const w = addExercise(newWorkout(NOW - HOUR_MS, ids('w')), entry(BENCH, [
      { id: 'a', weightKg: 60, reps: 10, done: true },
      { id: 'b', weightKg: 60, reps: 8, done: false },
      { id: 'c', weightKg: 0, reps: 0, done: false },
    ]))
    const done = finishWorkout(w, NOW, 187.6)
    expect(done.endedAt).toBe(NOW)
    expect(done.kcal).toBe(188)
    expect(done.exercises[0]?.sets.map((s) => s.id)).toEqual(['a', 'b'])
    expect(durationMin(done)).toBe(60)
    expect(unticked(w)).toBe(1)
    expect(workoutTotals(done)).toEqual({ exercises: 1, sets: 1, volumeKg: 600 })
    expect(finishWorkout(w, NOW, NaN).kcal).toBeUndefined()
    expect(finishWorkout({ ...w, kcal: 50 }, NOW, 0).kcal).toBeUndefined()
    expect(durationMin(w)).toBeNull()
    expect(durationMin({ startedAt: NOW, endedAt: NOW - HOUR_MS })).toBe(0)
  })
})

// ---------------------------------------------------------------- history

describe('exercise history', () => {
  const day = 24 * HOUR_MS
  const w1 = workout(NOW - 14 * day, [entry(BENCH, [set(20, 10, { warmup: true }), set(60, 10), set(60, 10)])], { id: 'w1', date: '2026-12-05' })
  const w2 = workout(NOW - 7 * day, [entry(BENCH, [set(65, 8), set(65, 7), set(40, 20, { done: false })]), entry(ROW, [set(50, 10)])], { id: 'w2', date: '2026-12-12' })
  const w3 = workout(NOW - day, [entry(BENCH, [set(70, 5), set(60, 12)]), entry(SQUAT, [set(100, 5)])], { id: 'w3', date: '2026-12-18' })
  const all = [w2, w3, w1]

  it('lists sessions newest first with their best set and volume', () => {
    const sessions = exerciseSessions(all, 'bench')
    expect(sessions.map((s) => s.workoutId)).toEqual(['w3', 'w2', 'w1'])
    expect(sessions[1]?.sets).toHaveLength(2)
    expect(sessions[2]?.sets).toHaveLength(3)
    expect(sessions[2]?.volumeKg).toBe(1200)
    expect(sessions[2]?.e1rmKg).toBeCloseTo(80, 5)
    expect(sessions[0]?.top?.weightKg).toBe(60)
    expect(exerciseSessions(all, 'nope')).toEqual([])
    expect(exerciseSessions(undefined, 'bench')).toEqual([])
  })

  it('finds the bests', () => {
    const bests = exerciseBests(exerciseSessions(all, 'bench'))
    expect(bests.heaviest).toEqual({ weightKg: 70, reps: 5, date: '2026-12-18' })
    expect(bests.e1rm?.valueKg).toBeCloseTo(84, 5)
    expect(bests.e1rm).toMatchObject({ weightKg: 60, reps: 12, date: '2026-12-18' })
    expect(bests.volume).toEqual({ valueKg: 1200, date: '2026-12-05' })
    expect(bests.reps).toEqual({ reps: 12, date: '2026-12-18' })
    expect(exerciseBests([])).toEqual({ heaviest: null, e1rm: null, volume: null, reps: null })
  })

  it('gives assisted machines no load bests and no strength trend: less help is the stronger set', () => {
    const ASSIST: ExerciseDef = { id: 'ember_assisted_pull_up_machine', name: 'Assisted Pull-Up Machine', equipment: 'machine', primaryMuscles: ['lats'], category: 'strength' }
    const a = workout(NOW - 6 * day, [entry(ASSIST, [set(40, 8), set(40, 8)])], { id: 'a1' })
    const b = workout(NOW - 3 * day, [entry(ASSIST, [set(30, 8), set(30, 9)])], { id: 'a2' })
    const sessions = exerciseSessions([a, b], ASSIST.id)
    expect(sessions.map((s) => s.e1rmKg)).toEqual([null, null])
    const bests = exerciseBests(sessions)
    expect(bests.heaviest).toBeNull()
    expect(bests.e1rm).toBeNull()
    expect(bests.volume).toBeNull()
    expect(bests.reps?.reps).toBe(9)
  })

  it('gives bodyweight work a reps best and no load bests', () => {
    const w = workout(NOW - day, [entry(PULLUP, [set(0, 8), set(0, 11)])], { id: 'p' })
    const bests = exerciseBests(exerciseSessions([w], 'pullup'))
    expect(bests.heaviest).toBeNull()
    expect(bests.e1rm).toBeNull()
    expect(bests.volume).toBeNull()
    expect(bests.reps?.reps).toBe(11)
  })

  it('rebuilds a definition from the latest workout that has the exercise', () => {
    expect(snapshotDef(all, 'row')).toEqual({ id: 'row', name: 'Seated row', equipment: 'cable', primaryMuscles: ['middle back'] })
    expect(snapshotDef(all, 'nope')).toBeNull()
  })

  it('separates real records from first-time marks', () => {
    const summary = workoutRecords(all, w3)
    expect(summary.firstTimes).toEqual(['Squat'])
    expect(summary.improved.map((r) => r.name)).toEqual(['Bench press'])
    expect(summary.improved[0]?.record.kind).toBe('e1rm')
    expect(summary.improved[0]?.count).toBeGreaterThan(1)
    expect(workoutRecords(all, w1)).toEqual({ improved: [], firstTimes: ['Bench press'] })
    expect(summarizeRecords([])).toEqual({ improved: [], firstTimes: [] })
  })

  it('counts records per workout', () => {
    const counts = recordCounts(all, [w3, w2, w1])
    expect(counts.get('w3')).toBe(1)
    expect(counts.get('w2')).toBe(1)
    expect(counts.get('w1')).toBe(0)
  })
})
