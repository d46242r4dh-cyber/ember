import { describe, expect, it } from 'vitest'
import { formatTime, MINUTE_MS } from '@/lib/dates'
import { searchExercises } from '@/lib/training/search'
import { findRecords, weeklyTraining } from '@/lib/training/strength'
import { readCatalog } from '@/lib/training/testing'
import type { ExerciseDef, Workout } from '@/lib/types'
import { exerciseFromDef, newWorkout, repeatCandidates, workoutTotals } from './draft'
import {
  buildGolfWorkout,
  defaultGolfClock,
  defaultGolfStart,
  editGolfDraft,
  GOLF_DEFS,
  golfDef,
  golfErrors,
  golfRowSubtitle,
  golfStart,
  GOLF_TRANSPORTS,
  golfTransportLabel,
  golfWorkoutHoles,
  hasGolfErrors,
  initialGolfDraft,
  lastGolf,
  lastGolfTransport,
  type GolfDraft,
  type GolfTransport,
} from './golf'
import { buildHockeyWorkout } from './hockey'
import { exerciseSessions, workoutRecords } from './history'
import { workoutContents } from './labels'
import { defaultTitle, retitle } from './titles'

const catalog = readCatalog()
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime()
// Saturday 19 December 2026, 13:07: just home from a morning round.
const NOW = at(19, 13, 7)

function ids(prefix = 'id'): () => string {
  let n = 0
  return () => `${prefix}${++n}`
}

const BENCH: ExerciseDef = { id: 'bench', name: 'Bench press', equipment: 'barbell', primaryMuscles: ['chest'], category: 'strength' }

function round(holes: 9 | 18, startedAt: number, lengthMin = holes === 9 ? 120 : 240, transport?: GolfTransport): Workout {
  return buildGolfWorkout({ holes, startedAt, lengthMin, transport }, startedAt, ids(`r${holes}-${startedAt}-`))
}

describe('the golf entries', () => {
  it('match the catalogue, so a round saved offline is the same as one saved online', () => {
    for (const def of Object.values(GOLF_DEFS)) {
      const shipped = catalog.find((e) => e.id === def.id)
      expect(shipped, def.id).toBeDefined()
      expect({ id: shipped?.id, name: shipped?.name, equipment: shipped?.equipment, primaryMuscles: shipped?.primaryMuscles, secondaryMuscles: shipped?.secondaryMuscles, category: shipped?.category }).toEqual(def)
    }
  })

  it('are found by the words people use', () => {
    const first = (query: string) => searchExercises(catalog, query)[0]?.id
    expect(first('golf')).toBe('ember_golf_9_holes')
    expect(first('golfing')).toBe('ember_golf_9_holes')
    expect(first('golf round')).toBe('ember_golf_9_holes')
    expect(first('9 holes')).toBe('ember_golf_9_holes')
    expect(first('front nine')).toBe('ember_golf_9_holes')
    expect(first('18 holes')).toBe('ember_golf_18_holes')
    expect(first('golf 18')).toBe('ember_golf_18_holes')
    expect(first('full round of golf')).toBe('ember_golf_18_holes')
    expect(searchExercises(catalog, 'golf').slice(0, 2).map((e) => e.id).sort()).toEqual(['ember_golf_18_holes', 'ember_golf_9_holes'])
  })

  it('take the catalogue entry when it has loaded and the built-in copy before that', () => {
    expect(golfDef(catalog, 18)).toBe(catalog.find((e) => e.id === 'ember_golf_18_holes'))
    expect(golfDef([], 9)).toBe(GOLF_DEFS[9])
    expect(golfDef(undefined, 18)).toBe(GOLF_DEFS[18])
  })
})

describe('the golf form', () => {
  it('opens on 18 holes that ended about now: 4 hours, rounded down to 5 minutes', () => {
    expect(defaultGolfStart(NOW, 240)).toBe(at(19, 9, 5))
    expect(defaultGolfStart(NOW, 120)).toBe(at(19, 11, 5))
    expect(initialGolfDraft(18, NOW)).toEqual({ holes: 18, transport: 'cart', date: '2026-12-19', clock: '09:05', lengthMin: 240, note: '', datePicked: false, clockPicked: false, lengthPicked: false })
    expect(initialGolfDraft(9, NOW)).toMatchObject({ holes: 9, clock: '11:05', lengthMin: 120 })
    expect(golfErrors(initialGolfDraft(18, NOW), NOW)).toEqual({})
    expect(golfErrors(initialGolfDraft(9, NOW), NOW)).toEqual({})
  })

  it('asks how the round was played, starting as the last round was played, else in a golf cart', () => {
    expect(GOLF_TRANSPORTS).toEqual([
      { value: 'carried', label: 'Carried bag' },
      { value: 'pushed', label: 'Push cart' },
      { value: 'cart', label: 'Golf cart' },
    ])
    expect(initialGolfDraft(9, NOW, 'carried').transport).toBe('carried')
    expect(initialGolfDraft(9, NOW, 'jogged' as never).transport).toBe('cart')
    // Changing it moves nothing else.
    const draft = editGolfDraft(initialGolfDraft(18, NOW), { transport: 'pushed' }, NOW)
    expect(draft).toEqual({ ...initialGolfDraft(18, NOW), transport: 'pushed' })
    const old = round(18, at(10, 9), 240, 'carried')
    const newer = round(9, at(17, 9), 120, 'pushed')
    // A round from before Ember asked says nothing, and neither does a workout with golf and something else.
    const unknown = round(9, at(18, 9))
    const mixed: Workout = { ...round(18, at(19, 7), 240, 'cart'), exercises: [...round(18, at(19, 7)).exercises, { ...exerciseFromDef(BENCH, []), id: 'e-b' }] }
    expect(lastGolfTransport([old, newer, unknown, mixed])).toBe('pushed')
    expect(lastGolfTransport([unknown])).toBeNull()
    expect(lastGolfTransport(undefined)).toBeNull()
  })

  it('starts an earlier day at 09:00 and today at now minus the length', () => {
    expect(defaultGolfClock('2026-12-17', 240, 18, NOW)).toBe('09:00')
    expect(defaultGolfClock('2026-12-19', 120, 9, NOW)).toBe('11:05')
    expect(defaultGolfClock('2026-12-19', null, 18, NOW)).toBe('09:05')
    expect(defaultGolfClock('2026-12-20', 120, 9, at(20, 0, 20))).toBe('00:00')
  })

  it('follows the holes with the length, and the length with the start, until the person picks them', () => {
    let draft: GolfDraft = initialGolfDraft(18, NOW)
    draft = editGolfDraft(draft, { holes: 9 }, NOW)
    expect(draft).toMatchObject({ holes: 9, lengthMin: 120, clock: '11:05', lengthPicked: false })
    draft = editGolfDraft(draft, { lengthMin: 150 }, NOW)
    expect(draft).toMatchObject({ lengthMin: 150, clock: '10:35', lengthPicked: true })
    // A typed length stays when the holes change.
    draft = editGolfDraft(draft, { holes: 18 }, NOW)
    expect(draft).toMatchObject({ holes: 18, lengthMin: 150, clock: '10:35' })
    draft = editGolfDraft(draft, { date: '2026-12-16' }, NOW)
    expect(draft).toMatchObject({ date: '2026-12-16', clock: '09:00', datePicked: true, clockPicked: false })
    draft = editGolfDraft(draft, { clock: '07:30', note: 'Shot 44' }, NOW)
    draft = editGolfDraft(draft, { lengthMin: 270 }, NOW)
    expect(draft).toMatchObject({ date: '2026-12-16', clock: '07:30', lengthMin: 270, note: 'Shot 44', clockPicked: true })
  })

  it('reads the day and the tee time as a local moment', () => {
    expect(golfStart('2026-12-18', '08:10')).toBe(at(18, 8, 10))
    expect(golfStart('2026-12-18', '')).toBeNull()
    expect(golfStart('2026-02-30', '08:10')).toBeNull()
  })

  it('refuses a day to come, a missing time and a length outside 20-360 minutes', () => {
    const ok = initialGolfDraft(18, NOW)
    expect(golfErrors({ ...ok, date: '2026-12-20' }, NOW).date).toBe('That day is still to come. Pick today or an earlier day.')
    expect(golfErrors({ ...ok, date: '' }, NOW).date).toBe('Pick a day.')
    expect(golfErrors({ ...ok, clock: '' }, NOW)).toEqual({ clock: 'Pick the time you teed off.' })
    expect(golfErrors({ ...ok, lengthMin: null }, NOW)).toEqual({ lengthMin: 'Type a length from 20 to 360 minutes.' })
    expect(golfErrors({ ...ok, lengthMin: 19 }, NOW).lengthMin).toBeDefined()
    expect(golfErrors({ ...ok, lengthMin: 361 }, NOW).lengthMin).toBeDefined()
    expect(hasGolfErrors(golfErrors({ ...ok, lengthMin: 360, date: '2026-12-18' }, NOW))).toBe(false)
  })

  it('refuses a round that would end after now, and says so under the tee time', () => {
    const draft = { ...initialGolfDraft(18, NOW), clock: '10:00' }
    expect(golfErrors(draft, NOW)).toEqual({
      clock: `Teeing off then, the round would end at ${formatTime(at(19, 14, 0))}, which is later than now. Pick an earlier time or a shorter length.`,
    })
    expect(golfErrors({ ...draft, clock: '09:07' }, NOW)).toEqual({})
    expect(golfErrors({ ...draft, clock: '09:08' }, NOW).clock).toBeDefined()
    expect(golfErrors({ ...draft, date: '2026-12-18' }, NOW)).toEqual({})
  })
})

describe('the golf workout', () => {
  const start = at(18, 8, 30)

  it('is a finished workout with one ticked timed set as long as the round', () => {
    const workout = buildGolfWorkout({ holes: 18, transport: 'pushed', startedAt: start, lengthMin: 250, note: '  Shot 92 ', kcal: 1579.4, heart: { avgHr: 100, maxHr: 131 } }, NOW, ids())
    expect(workout).toEqual({
      id: 'id1',
      date: '2026-12-18',
      startedAt: start,
      endedAt: start + 250 * MINUTE_MS,
      title: 'Golf, 18 holes',
      exercises: [
        {
          id: 'id3',
          exerciseId: 'ember_golf_18_holes',
          name: 'Golf Round (18 Holes)',
          equipment: 'other',
          primaryMuscles: ['quadriceps'],
          sets: [{ id: 'id2', reps: 0, weightKg: 0, done: true, durationSec: 15000 }],
        },
      ],
      golfTransport: 'pushed',
      note: 'Shot 92',
      kcal: 1579,
      avgHr: 100,
      maxHr: 131,
      createdAt: NOW,
      updatedAt: NOW,
    })
  })

  it('is dated by the day it started, and leaves out what it does not have', () => {
    const workout = buildGolfWorkout({ holes: 9, startedAt: at(19, 16, 0), lengthMin: 105, note: '   ', kcal: 0, heart: null }, NOW, ids())
    expect(workout).toMatchObject({ date: '2026-12-19', title: 'Golf, 9 holes', endedAt: at(19, 17, 45) })
    expect(workout.exercises[0]?.exerciseId).toBe('ember_golf_9_holes')
    for (const key of ['golfTransport', 'note', 'kcal', 'avgHr', 'maxHr'] as const) expect(workout[key]).toBeUndefined()
    expect(buildGolfWorkout({ holes: 9, transport: 'walked' as never, startedAt: start, lengthMin: 120 }, NOW).golfTransport).toBeUndefined()
  })

  it('uses the catalogue entry it is given, but never the wrong one', () => {
    const shipped = catalog.find((e) => e.id === 'ember_golf_9_holes')!
    expect(buildGolfWorkout({ holes: 9, startedAt: start, lengthMin: 120, def: { ...shipped, name: 'Nine (renamed)' } }, NOW).exercises[0]?.name).toBe('Nine (renamed)')
    expect(buildGolfWorkout({ holes: 18, startedAt: start, lengthMin: 240, def: shipped }, NOW).exercises[0]?.exerciseId).toBe('ember_golf_18_holes')
  })

  it('adds no volume and sets no records, but counts as a session and a set', () => {
    const one = round(18, start)
    const two = round(9, start + 7 * 24 * 60 * MINUTE_MS)
    expect(workoutTotals(two)).toEqual({ exercises: 1, sets: 1, volumeKg: 0 })
    expect(findRecords([one], two)).toEqual([])
    expect(workoutRecords([one], two)).toEqual({ improved: [], firstTimes: [] })
    expect(exerciseSessions([one], 'ember_golf_18_holes').map((s) => [s.top, s.e1rmKg, s.volumeKg])).toEqual([[null, null, 0]])
    expect(weeklyTraining([one], 1, '2026-12-19', catalog)[0]).toMatchObject({ sessions: 1, sets: 1, volumeKg: 0 })
  })

  it('names any workout with golf in it, after hockey', () => {
    const entry = round(18, start).exercises[0]!
    const nine = round(9, start).exercises[0]!
    const bench = { ...exerciseFromDef(BENCH, []), id: 'e-bench' }
    const hockey = buildHockeyWorkout({ session: 'game', startedAt: start, lengthMin: 60 }, start, ids('h')).exercises[0]!
    expect(defaultTitle([entry], start)).toBe('Golf, 18 holes')
    expect(defaultTitle([nine], start)).toBe('Golf, 9 holes')
    expect(defaultTitle([nine, entry], start)).toBe('Golf, 18 holes')
    expect(defaultTitle([bench, nine], start)).toBe('Golf, 9 holes')
    expect(defaultTitle([nine, hockey], start)).toBe('Hockey game')
    expect(retitle(newWorkout(start, ids()), [entry])).toBe('Golf, 18 holes')
    expect(retitle({ ...round(9, start), exercises: [nine, bench] }, [bench])).toBe('Chest day')
  })

  it('is not offered as a workout to repeat', () => {
    const lift: Workout = { ...newWorkout(start - 2 * 24 * 60 * MINUTE_MS, () => 'lift'), exercises: [{ ...exerciseFromDef(BENCH, []), id: 'e1' }], endedAt: start }
    const mixed: Workout = { ...lift, id: 'mixed', startedAt: start - 60 * MINUTE_MS, exercises: [...lift.exercises, ...round(9, start).exercises] }
    expect(repeatCandidates([round(18, start), round(9, start - MINUTE_MS), mixed, lift]).map((w) => w.id)).toEqual(['lift'])
  })

  it('shows its length in the list of recent workouts', () => {
    expect(workoutContents(round(18, start))).toBe('4 h')
    expect(workoutContents(round(9, start, 135))).toBe('2 h 15 min')
  })

  it('is told apart from other workouts by what is in it', () => {
    const bench = { ...exerciseFromDef(BENCH, []), id: 'e-bench' }
    expect(golfWorkoutHoles(round(9, start))).toBe(9)
    expect(golfWorkoutHoles(round(18, start))).toBe(18)
    expect(golfWorkoutHoles({ exercises: [...round(9, start).exercises, ...round(18, start).exercises] })).toBe(18)
    expect(golfWorkoutHoles({ exercises: [...round(9, start).exercises, bench] })).toBeNull()
    expect(golfWorkoutHoles({ exercises: [] })).toBeNull()
  })
})

describe('the golf row on the Train tab', () => {
  it('says when the last round was and how long it ran, or what the log asks for before the first', () => {
    const today = '2026-12-19'
    expect(golfRowSubtitle([], today)).toBe('After the round: 9 or 18 holes, when and how long')
    expect(golfRowSubtitle(undefined, today)).toBe('After the round: 9 or 18 holes, when and how long')
    const workouts = [round(9, at(10, 9)), round(18, at(18, 8), 250), { ...round(9, at(19, 7)), endedAt: undefined }]
    expect(lastGolf(workouts)?.startedAt).toBe(at(18, 8))
    expect(golfRowSubtitle(workouts, today)).toBe('Last one yesterday, 18 holes, 4 h 10 min')
    expect(golfRowSubtitle([round(9, at(19, 7))], today)).toBe('Last one today, 9 holes, 2 h')
    expect(golfRowSubtitle([round(9, at(10, 9))], today)).toMatch(/^Last one on .+, 9 holes, 2 h$/)
    // The row stays short enough for one line on a phone: how the round was played is on the round's own screen.
    expect(golfRowSubtitle([round(18, at(18, 8), 250, 'cart')], today)).toBe('Last one yesterday, 18 holes, 4 h 10 min')
  })

  it('names how a round was played under its title, in the switch\'s words', () => {
    const bench = { ...exerciseFromDef(BENCH, []), id: 'e-bench' }
    expect(golfTransportLabel(round(18, at(18, 8), 240, 'cart'))).toBe('Golf cart')
    expect(golfTransportLabel(round(9, at(18, 8), 120, 'carried'))).toBe('Carried bag')
    expect(golfTransportLabel(round(9, at(18, 8), 120, 'pushed'))).toBe('Push cart')
    // Not for a round from before Ember asked, a bad stored value, or a workout with more than golf in it.
    expect(golfTransportLabel(round(9, at(18, 8)))).toBeNull()
    expect(golfTransportLabel({ ...round(9, at(18, 8)), golfTransport: 'jogged' as never })).toBeNull()
    const mixed = round(9, at(18, 8), 120, 'cart')
    expect(golfTransportLabel({ ...mixed, exercises: [...mixed.exercises, bench] })).toBeNull()
  })
})
