import { describe, expect, it } from 'vitest'
import { formatTime, MINUTE_MS } from '@/lib/dates'
import { searchExercises } from '@/lib/training/search'
import { findRecords, weeklyTraining } from '@/lib/training/strength'
import { readCatalog } from '@/lib/training/testing'
import type { ExerciseDef, Workout } from '@/lib/types'
import { exerciseFromDef, newWorkout, repeatCandidates, workoutTotals } from './draft'
import { exerciseSessions, workoutRecords } from './history'
import {
  buildHockeyWorkout,
  defaultHockeyClock,
  defaultHockeyStart,
  editHockeyDraft,
  hasErrors,
  HOCKEY_DEFS,
  hockeyDef,
  hockeyErrors,
  hockeyRowSubtitle,
  hockeyStart,
  hockeyWorkoutSession,
  initialHockeyDraft,
  lastHockey,
  type HockeyDraft,
} from './hockey'
import { workoutContents } from './labels'
import { defaultTitle, retitle } from './titles'

const catalog = readCatalog()
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime()
// Saturday 19 December 2026, 21:47: home from a game that started a little before 20:45.
const NOW = at(19, 21, 47)

function ids(prefix = 'id'): () => string {
  let n = 0
  return () => `${prefix}${++n}`
}

const BENCH: ExerciseDef = { id: 'bench', name: 'Bench press', equipment: 'barbell', primaryMuscles: ['chest'], category: 'strength' }

function game(startedAt: number, lengthMin = 60, extra: Partial<Workout> = {}): Workout {
  return { ...buildHockeyWorkout({ session: 'game', startedAt, lengthMin }, startedAt, ids(`g${startedAt}-`)), ...extra }
}

function practice(startedAt: number, lengthMin = 60): Workout {
  return buildHockeyWorkout({ session: 'practice', startedAt, lengthMin }, startedAt, ids(`p${startedAt}-`))
}

describe('the ice hockey entries', () => {
  it('match the catalogue, so a session saved offline is the same as one saved online', () => {
    for (const def of Object.values(HOCKEY_DEFS)) {
      const shipped = catalog.find((e) => e.id === def.id)
      expect(shipped, def.id).toBeDefined()
      expect({ id: shipped?.id, name: shipped?.name, equipment: shipped?.equipment, primaryMuscles: shipped?.primaryMuscles, secondaryMuscles: shipped?.secondaryMuscles, category: shipped?.category }).toEqual(def)
    }
  })

  it('are found by the words people use', () => {
    const first = (query: string) => searchExercises(catalog, query)[0]?.id
    expect(first('hockey')).toBe('ember_ice_hockey_game')
    expect(first('ice hockey')).toBe('ember_ice_hockey_game')
    expect(first('hockey game')).toBe('ember_ice_hockey_game')
    expect(first('beer league')).toBe('ember_ice_hockey_game')
    expect(first('pickup hockey')).toBe('ember_ice_hockey_game')
    expect(first('hockey practice')).toBe('ember_ice_hockey_practice')
    expect(first('scrimmage')).toBe('ember_ice_hockey_practice')
    expect(first('skating practice')).toBe('ember_ice_hockey_practice')
    expect(searchExercises(catalog, 'hockey').slice(0, 2).map((e) => e.id).sort()).toEqual(['ember_ice_hockey_game', 'ember_ice_hockey_practice'])
  })

  it('take the catalogue entry when it has loaded and the built-in copy before that', () => {
    const shipped = catalog.find((e) => e.id === 'ember_ice_hockey_practice')
    expect(hockeyDef(catalog, 'practice')).toBe(shipped)
    expect(hockeyDef([], 'game')).toBe(HOCKEY_DEFS.game)
    expect(hockeyDef(undefined, 'practice')).toBe(HOCKEY_DEFS.practice)
  })
})

describe('the hockey form', () => {
  it('opens on an hour that ended about now, rounded down to 5 minutes', () => {
    expect(defaultHockeyStart(NOW, 60)).toBe(at(19, 20, 45))
    expect(defaultHockeyStart(NOW, 90)).toBe(at(19, 20, 15))
    expect(defaultHockeyStart(at(19, 21, 45), 60)).toBe(at(19, 20, 45))
    expect(initialHockeyDraft('game', NOW)).toEqual({ session: 'game', date: '2026-12-19', clock: '20:45', lengthMin: 60, note: '', datePicked: false, clockPicked: false })
    expect(hockeyErrors(initialHockeyDraft('practice', NOW), NOW)).toEqual({})
  })

  it('puts a late game logged after midnight on the evening it started', () => {
    const draft = initialHockeyDraft('game', at(20, 0, 20))
    expect(draft).toMatchObject({ date: '2026-12-19', clock: '23:20' })
    expect(hockeyErrors(draft, at(20, 0, 20))).toEqual({})
  })

  it('starts an earlier day at 19:00 and today at now minus the length', () => {
    expect(defaultHockeyClock('2026-12-17', 60, NOW)).toBe('19:00')
    expect(defaultHockeyClock('2026-12-19', 60, NOW)).toBe('20:45')
    expect(defaultHockeyClock('2026-12-19', null, NOW)).toBe('20:45')
    // Just after midnight, today has no hour behind it yet: midnight, which the check below then refuses.
    expect(defaultHockeyClock('2026-12-20', 60, at(20, 0, 20))).toBe('00:00')
  })

  it('lets the start follow the day and the length until the person picks one', () => {
    let draft: HockeyDraft = initialHockeyDraft('game', NOW)
    draft = editHockeyDraft(draft, { lengthMin: 90 }, NOW)
    expect(draft).toMatchObject({ date: '2026-12-19', clock: '20:15', lengthMin: 90 })
    draft = editHockeyDraft(draft, { date: '2026-12-16' }, NOW)
    expect(draft).toMatchObject({ date: '2026-12-16', clock: '19:00', datePicked: true, clockPicked: false })
    draft = editHockeyDraft(draft, { date: '2026-12-19' }, NOW)
    expect(draft.clock).toBe('20:15')
    draft = editHockeyDraft(draft, { session: 'practice', note: 'Power play drills' }, NOW)
    expect(draft).toMatchObject({ session: 'practice', clock: '20:15', note: 'Power play drills' })
    draft = editHockeyDraft(draft, { clock: '18:30' }, NOW)
    draft = editHockeyDraft(draft, { lengthMin: 75 }, NOW)
    expect(draft).toMatchObject({ date: '2026-12-19', clock: '18:30', lengthMin: 75, clockPicked: true })
  })

  it('reads the day and the time as a local moment', () => {
    expect(hockeyStart('2026-12-18', '19:30')).toBe(at(18, 19, 30))
    expect(hockeyStart('2026-12-18', '19:30:00')).toBe(at(18, 19, 30))
    expect(hockeyStart('2026-12-18', '')).toBeNull()
    expect(hockeyStart('2026-12-18', '25:00')).toBeNull()
    expect(hockeyStart('', '19:30')).toBeNull()
    expect(hockeyStart('2026-02-30', '19:30')).toBeNull()
  })

  it('refuses a day to come, a missing time and a length outside 5-300 minutes', () => {
    const ok = initialHockeyDraft('game', NOW)
    expect(hockeyErrors({ ...ok, date: '2026-12-20' }, NOW).date).toBe('That day is still to come. Pick today or an earlier day.')
    expect(hockeyErrors({ ...ok, date: '' }, NOW).date).toBe('Pick a day.')
    expect(hockeyErrors({ ...ok, clock: '' }, NOW)).toEqual({ clock: 'Pick the time it started.' })
    expect(hockeyErrors({ ...ok, lengthMin: null }, NOW)).toEqual({ lengthMin: 'Type a length from 5 to 300 minutes.' })
    expect(hockeyErrors({ ...ok, lengthMin: 4 }, NOW).lengthMin).toBeDefined()
    expect(hockeyErrors({ ...ok, lengthMin: 301 }, NOW).lengthMin).toBeDefined()
    expect(hasErrors(hockeyErrors({ ...ok, lengthMin: 300, date: '2026-12-18' }, NOW))).toBe(false)
  })

  it('refuses a session that would end after now, and says so under the start time', () => {
    const draft = { ...initialHockeyDraft('practice', NOW), clock: '21:00' }
    const end = at(19, 22, 0)
    expect(hockeyErrors(draft, NOW)).toEqual({
      clock: `Starting then, the practice would end at ${formatTime(end)}, which is later than now. Pick an earlier start or a shorter length.`,
    })
    expect(hockeyErrors({ ...draft, session: 'game' }, NOW).clock).toContain('the game would end')
    // Ending exactly now is fine: the session is over.
    expect(hockeyErrors({ ...draft, clock: '20:47' }, NOW)).toEqual({})
    expect(hockeyErrors({ ...draft, clock: '20:48' }, NOW).clock).toBeDefined()
    // The same start on an earlier day is fine.
    expect(hockeyErrors({ ...draft, date: '2026-12-18' }, NOW)).toEqual({})
  })
})

describe('the hockey workout', () => {
  const start = at(18, 23, 30)

  it('is a finished workout with one ticked timed set as long as the session', () => {
    const workout = buildHockeyWorkout({ session: 'game', startedAt: start, lengthMin: 60, note: '  Won 4-2 ', kcal: 795.7, heart: { avgHr: 151, maxHr: 186 } }, NOW, ids())
    expect(workout).toEqual({
      id: 'id1',
      date: '2026-12-18',
      startedAt: start,
      endedAt: start + 60 * MINUTE_MS,
      title: 'Hockey game',
      exercises: [
        {
          id: 'id3',
          exerciseId: 'ember_ice_hockey_game',
          name: 'Ice Hockey Game',
          equipment: 'other',
          primaryMuscles: ['quadriceps'],
          sets: [{ id: 'id2', reps: 0, weightKg: 0, done: true, durationSec: 3600 }],
        },
      ],
      note: 'Won 4-2',
      kcal: 796,
      avgHr: 151,
      maxHr: 186,
      createdAt: NOW,
      updatedAt: NOW,
    })
  })

  it('is dated by the day it started, and leaves out what it does not have', () => {
    const workout = buildHockeyWorkout({ session: 'practice', startedAt: at(19, 23, 50), lengthMin: 45, note: '   ', kcal: 0, heart: null }, NOW, ids())
    expect(workout.date).toBe('2026-12-19')
    expect(workout.title).toBe('Hockey practice')
    expect(workout.exercises[0]?.exerciseId).toBe('ember_ice_hockey_practice')
    expect(workout.endedAt).toBe(at(20, 0, 35))
    for (const key of ['note', 'kcal', 'avgHr', 'maxHr'] as const) expect(workout[key]).toBeUndefined()
  })

  it('uses the catalogue entry it is given, but never the wrong one', () => {
    const shipped = catalog.find((e) => e.id === 'ember_ice_hockey_game')!
    expect(buildHockeyWorkout({ session: 'game', startedAt: start, lengthMin: 60, def: { ...shipped, name: 'Ice Hockey Game (renamed)' } }, NOW).exercises[0]?.name).toBe('Ice Hockey Game (renamed)')
    expect(buildHockeyWorkout({ session: 'practice', startedAt: start, lengthMin: 60, def: shipped }, NOW).exercises[0]?.exerciseId).toBe('ember_ice_hockey_practice')
  })

  it('adds no volume and sets no records, but counts as a session and a set', () => {
    const one = game(start)
    const two = game(start + 7 * 24 * 60 * MINUTE_MS, 90)
    expect(workoutTotals(two)).toEqual({ exercises: 1, sets: 1, volumeKg: 0 })
    expect(findRecords([one], two)).toEqual([])
    expect(workoutRecords([one], two)).toEqual({ improved: [], firstTimes: [] })
    expect(exerciseSessions([one, two], 'ember_ice_hockey_game').map((s) => [s.top, s.e1rmKg, s.volumeKg])).toEqual([[null, null, 0], [null, null, 0]])
    const week = weeklyTraining([one], 1, '2026-12-19', catalog)[0]
    expect(week).toMatchObject({ sessions: 1, sets: 1, volumeKg: 0 })
    expect(week?.setsByGroup.full_body).toBe(1)
    expect(week?.setsByGroup.quads).toBe(0)
  })

  it('keeps its title, and names any workout with hockey in it', () => {
    const workout = game(start)
    const entry = workout.exercises[0]!
    const bench = { ...exerciseFromDef(BENCH, []), id: 'e-bench' }
    expect(defaultTitle([entry], start)).toBe('Hockey game')
    expect(defaultTitle(practice(start).exercises, start)).toBe('Hockey practice')
    expect(defaultTitle([...practice(start).exercises, entry], start)).toBe('Hockey game')
    expect(defaultTitle([bench, ...practice(start).exercises], start)).toBe('Hockey practice')
    // A lift added to a game leaves the title alone; taking the game out names the lift.
    expect(retitle(workout, [...workout.exercises, bench])).toBe('Hockey game')
    expect(retitle({ ...workout, exercises: [entry, bench] }, [bench])).toBe('Chest day')
    expect(retitle({ ...workout, title: 'Final vs the Otters' }, [bench])).toBe('Final vs the Otters')
    // Adding the game to an empty workout from the exercise list names it the same way.
    expect(retitle(newWorkout(start, ids()), [entry])).toBe('Hockey game')
  })

  it('is not offered as a workout to repeat', () => {
    const lift: Workout = { ...newWorkout(start - 2 * 24 * 60 * MINUTE_MS, () => 'lift'), exercises: [{ ...exerciseFromDef(BENCH, []), id: 'e1' }], endedAt: start }
    const mixed: Workout = { ...lift, id: 'mixed', startedAt: start - 60 * MINUTE_MS, exercises: [...lift.exercises, ...game(start).exercises] }
    expect(repeatCandidates([game(start), practice(start - MINUTE_MS), mixed, lift]).map((w) => w.id)).toEqual(['lift'])
  })

  it('shows its length in the list of recent workouts', () => {
    expect(workoutContents(game(start))).toBe('1 h')
    expect(workoutContents(practice(start, 75))).toBe('1 h 15 min')
    const lift: Workout = { ...newWorkout(start, () => 'lift'), exercises: [{ ...exerciseFromDef(BENCH, [{ id: 's', reps: 5, weightKg: 100, done: true }]), id: 'e1' }], endedAt: start + 50 * MINUTE_MS }
    expect(workoutContents(lift)).toBe('1 exercise')
    // A timed workout still going has no length yet.
    expect(workoutContents({ ...game(start), endedAt: undefined })).toBe('1 exercise')
    expect(workoutContents({ ...game(start), exercises: [] })).toBe('0 exercises')
  })

  it('is told apart from other workouts by what is in it', () => {
    const bench = { ...exerciseFromDef(BENCH, []), id: 'e-bench' }
    expect(hockeyWorkoutSession(game(start))).toBe('game')
    expect(hockeyWorkoutSession(practice(start))).toBe('practice')
    expect(hockeyWorkoutSession({ exercises: [...practice(start).exercises, ...game(start).exercises] })).toBe('game')
    expect(hockeyWorkoutSession({ exercises: [...game(start).exercises, bench] })).toBeNull()
    expect(hockeyWorkoutSession({ exercises: [] })).toBeNull()
  })
})

describe('the hockey rows on the Train tab', () => {
  it('say when the last one was, or what the log asks for before the first', () => {
    const today = '2026-12-19'
    expect(hockeyRowSubtitle([], 'game', today)).toBe('After the game: when and how long')
    expect(hockeyRowSubtitle(undefined, 'practice', today)).toBe('After practice: when and how long')
    const workouts = [game(at(10, 20)), game(at(18, 20), 75), practice(at(19, 7)), { ...game(at(19, 18)), endedAt: undefined }]
    expect(lastHockey(workouts, 'game')?.startedAt).toBe(at(18, 20))
    expect(hockeyRowSubtitle(workouts, 'game', today)).toBe('Last one yesterday, 1 h 15 min')
    expect(hockeyRowSubtitle(workouts, 'practice', today)).toBe('Last one today, 1 h')
    expect(hockeyRowSubtitle([game(at(10, 20))], 'game', today)).toMatch(/^Last one on .+, 1 h$/)
  })
})
