/**
 * Ice hockey, logged in one go after the session. Most of the owner's
 * training is ice hockey (on ice: the catalogue entries and the energy values
 * are for ice hockey, not field or street hockey), and the phone stays in the
 * bag on the ice, so instead of running a timer the quick log on the Train tab
 * asks for the day, the start and the length, and saves a finished workout.
 *
 * Everything here is pure: the clock and the id generator come in as
 * arguments. The sheet (HockeySheet) keeps a HockeyDraft and saving goes
 * through logHockey in ../actions.
 */
import { formatDay, formatDuration, formatTime, fromISODate, isISODate, MINUTE_MS, toISODate } from '@/lib/dates'
import { newId } from '@/lib/id'
import { hockeySessionOf, ICE_HOCKEY_IDS, type HockeySession } from '@/lib/training/strength'
import type { ExerciseDef, ISODate, SetEntry, Workout } from '@/lib/types'
import type { BandHeartRate } from './band'
import { durationMin, exerciseFromDef } from './draft'
import { HOCKEY_TITLE } from './titles'

export { HOCKEY_TITLE }
export type { HockeySession }

type MakeId = () => string

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/**
 * Copies of the two catalogue entries (scripts/build-exercises.mjs), so a
 * session can be saved before the catalogue has loaded, offline on a first
 * visit included. A test keeps them equal to the shipped catalogue.
 */
export const HOCKEY_DEFS: Readonly<Record<HockeySession, ExerciseDef>> = {
  game: {
    id: ICE_HOCKEY_IDS.game,
    name: 'Ice Hockey Game',
    equipment: 'other',
    primaryMuscles: ['quadriceps'],
    secondaryMuscles: ['glutes', 'hamstrings', 'calves', 'abdominals'],
    category: 'cardio',
  },
  practice: {
    id: ICE_HOCKEY_IDS.practice,
    name: 'Ice Hockey Practice',
    equipment: 'other',
    primaryMuscles: ['quadriceps'],
    secondaryMuscles: ['glutes', 'hamstrings', 'calves', 'abdominals'],
    category: 'cardio',
  },
}

/** The catalogue's entry for a session when the catalogue has it, else the built-in copy. */
export function hockeyDef(catalog: readonly ExerciseDef[] | undefined, session: HockeySession): ExerciseDef {
  return (catalog ?? []).find((def) => def.id === ICE_HOCKEY_IDS[session]) ?? HOCKEY_DEFS[session]
}

/**
 * The session a workout made only of ice hockey stands for: 'game' when it
 * holds a game, else 'practice'; null for an empty workout or one with
 * anything else in it, whose energy is worked out the usual way.
 */
export function hockeyWorkoutSession(workout: Pick<Workout, 'exercises'>): HockeySession | null {
  const sessions = (workout.exercises ?? []).map((e) => hockeySessionOf(e.exerciseId))
  if (sessions.length === 0 || sessions.some((s) => s === null)) return null
  return sessions.includes('game') ? 'game' : 'practice'
}

// ---------------------------------------------------------------- the form

/** Length in minutes: the form starts at an hour, the usual ice time for a game or practice. */
export const HOCKEY_LENGTH = { min: 5, max: 300, initial: 60 } as const
/** The start time on an earlier day, until one is picked: games and practices are mostly in the evening. */
export const EARLIER_DAY_START = '19:00'
/** Default start times are rounded down to this many minutes. */
const ROUND_MIN = 5

/** What the sheet holds while it is open. */
export interface HockeyDraft {
  session: HockeySession
  date: ISODate
  /** "HH:MM", as a time input gives it. */
  clock: string
  /** Null while the field is empty. */
  lengthMin: number | null
  note: string
  /** Whether the person picked the day or the time themselves; until then both follow the length. */
  datePicked: boolean
  clockPicked: boolean
}

export type HockeyDraftPatch = Partial<Pick<HockeyDraft, 'session' | 'date' | 'clock' | 'lengthMin' | 'note'>>

const pad = (n: number) => String(n).padStart(2, '0')

/** "19:05" for a moment, in local time. */
function clockOf(ms: number): string {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The moment a local day and "HH:MM" name, or null when either is not valid. */
export function hockeyStart(date: ISODate, clock: string): number | null {
  const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec((clock ?? '').trim())
  if (!match || !isISODate(date)) return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h > 23 || m > 59) return null
  const day = fromISODate(date)
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime()
}

/** A start that ends the session by `now`: now minus the length, rounded down to 5 minutes. */
export function defaultHockeyStart(now: number, lengthMin: number): number {
  const length = finite(lengthMin) ? Math.min(Math.max(lengthMin, HOCKEY_LENGTH.min), HOCKEY_LENGTH.max) : HOCKEY_LENGTH.initial
  const d = new Date(now - length * MINUTE_MS)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() - (d.getMinutes() % ROUND_MIN))
  return d.getTime()
}

/**
 * The start time a day shows until the person picks one: now minus the length
 * on the day that moment falls on, 19:00 on an earlier day, and midnight on
 * today when the default start fell on yesterday (just after midnight).
 */
export function defaultHockeyClock(date: ISODate, lengthMin: number | null, now: number): string {
  const start = defaultHockeyStart(now, lengthMin ?? HOCKEY_LENGTH.initial)
  const startDay = toISODate(start)
  if (date === startDay) return clockOf(start)
  return date < startDay ? EARLIER_DAY_START : '00:00'
}

/** The sheet as it opens at `now`: an hour that ended at about now (see defaultHockeyStart). */
export function initialHockeyDraft(session: HockeySession, now: number): HockeyDraft {
  const start = defaultHockeyStart(now, HOCKEY_LENGTH.initial)
  return { session, date: toISODate(start), clock: clockOf(start), lengthMin: HOCKEY_LENGTH.initial, note: '', datePicked: false, clockPicked: false }
}

/**
 * The draft after the person changed something at `now`. Until they pick a
 * start time it follows the day and the length (defaultHockeyClock), so a
 * longer game moves the start back; until they pick a day as well, the day
 * follows too (a late game logged after midnight belongs to the evening before).
 */
export function editHockeyDraft(draft: HockeyDraft, patch: HockeyDraftPatch, now: number): HockeyDraft {
  const next: HockeyDraft = { ...draft, ...patch }
  if (patch.date !== undefined) next.datePicked = true
  if (patch.clock !== undefined) next.clockPicked = true
  if (!next.clockPicked) {
    if (next.datePicked) {
      next.clock = defaultHockeyClock(next.date, next.lengthMin, now)
    } else {
      const start = defaultHockeyStart(now, next.lengthMin ?? HOCKEY_LENGTH.initial)
      next.date = toISODate(start)
      next.clock = clockOf(start)
    }
  }
  return next
}

export interface HockeyErrors {
  date?: string
  clock?: string
  lengthMin?: string
}

/**
 * What is wrong with the draft at `now`, by field; empty when it can be saved.
 * The day cannot be in the future, and neither can the end: the session is
 * logged once it is over, and a band reading cannot exist for time to come.
 */
export function hockeyErrors(draft: Pick<HockeyDraft, 'session' | 'date' | 'clock' | 'lengthMin'>, now: number): HockeyErrors {
  const errors: HockeyErrors = {}
  const today = toISODate(now)
  if (!isISODate(draft.date)) errors.date = 'Pick a day.'
  else if (draft.date > today) errors.date = 'That day is still to come. Pick today or an earlier day.'
  const start = hockeyStart(draft.date, draft.clock)
  if (start === null && !errors.date) errors.clock = 'Pick the time it started.'
  const length = draft.lengthMin
  if (!finite(length) || length < HOCKEY_LENGTH.min || length > HOCKEY_LENGTH.max) errors.lengthMin = `Type a length from ${HOCKEY_LENGTH.min} to ${HOCKEY_LENGTH.max} minutes.`
  if (start !== null && !errors.date && !errors.lengthMin && finite(length)) {
    const end = start + Math.round(length) * MINUTE_MS
    if (end > now) errors.clock = `Starting then, the ${draft.session} would end at ${formatTime(end)}, which is later than now. Pick an earlier start or a shorter length.`
  }
  return errors
}

/** True when any field has a problem, so the sheet cannot save. */
export function hasErrors(errors: HockeyErrors): boolean {
  return Boolean(errors.date || errors.clock || errors.lengthMin)
}

// ---------------------------------------------------------------- the workout

export interface HockeyEntry {
  session: HockeySession
  startedAt: number
  /** Whole minutes, 5-300. */
  lengthMin: number
  note?: string
  /** The catalogue's entry (hockeyDef); the built-in copy when absent. */
  def?: ExerciseDef
  /** Energy estimate, kcal (estimateHockeyKcal). */
  kcal?: number
  /** From the band, when its rows covered the session (bandHeartRate). */
  heart?: Pick<BandHeartRate, 'avgHr' | 'maxHr'> | null
}

/**
 * A finished workout for one game or practice: titled "Hockey game" or
 * "Hockey practice", dated by the local day it started, holding the hockey
 * entry with one ticked timed set as long as the session (no reps, no load,
 * so it adds no volume and sets no records), the note, the energy estimate
 * and the band's heart rate when there is one.
 */
export function buildHockeyWorkout(entry: HockeyEntry, now: number, makeId: MakeId = newId): Workout {
  const def = entry.def && entry.def.id === ICE_HOCKEY_IDS[entry.session] ? entry.def : HOCKEY_DEFS[entry.session]
  const lengthMin = finite(entry.lengthMin) ? Math.min(Math.max(Math.round(entry.lengthMin), HOCKEY_LENGTH.min), HOCKEY_LENGTH.max) : HOCKEY_LENGTH.initial
  const id = makeId()
  const set: SetEntry = { id: makeId(), reps: 0, weightKg: 0, done: true, durationSec: lengthMin * 60 }
  const workout: Workout = {
    id,
    date: toISODate(entry.startedAt),
    startedAt: entry.startedAt,
    endedAt: entry.startedAt + lengthMin * MINUTE_MS,
    title: HOCKEY_TITLE[entry.session],
    exercises: [exerciseFromDef(def, [set], { makeId })],
    createdAt: now,
    updatedAt: now,
  }
  const note = entry.note?.trim()
  if (note) workout.note = note
  if (finite(entry.kcal) && entry.kcal > 0) workout.kcal = Math.round(entry.kcal)
  if (entry.heart && finite(entry.heart.avgHr) && entry.heart.avgHr > 0) {
    workout.avgHr = Math.round(entry.heart.avgHr)
    workout.maxHr = Math.round(finite(entry.heart.maxHr) ? Math.max(entry.heart.maxHr, entry.heart.avgHr) : entry.heart.avgHr)
  }
  return workout
}

// ---------------------------------------------------------------- words

/** The most recent finished workout of nothing but this kind of session, or undefined. */
export function lastHockey(workouts: readonly Workout[] | undefined, session: HockeySession): Workout | undefined {
  let found: Workout | undefined
  for (const workout of workouts ?? []) {
    if (workout.endedAt === undefined || hockeyWorkoutSession(workout) !== session) continue
    if (!found || workout.startedAt > found.startedAt) found = workout
  }
  return found
}

/**
 * The line under "Log a game" or "Log a practice": when the last one was and
 * how long it ran ("Last one yesterday, 1 h"), so a session is not logged
 * twice; before the first one, what the log asks for.
 */
export function hockeyRowSubtitle(workouts: readonly Workout[] | undefined, session: HockeySession, today: ISODate): string {
  const last = lastHockey(workouts, session)
  if (!last) return session === 'game' ? 'After the game: when and how long' : 'After practice: when and how long'
  const day = formatDay(last.date, today)
  const when = day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : `on ${day}`
  const minutes = durationMin(last)
  return `Last one ${when}${minutes !== null ? `, ${formatDuration(Math.max(1, minutes))}` : ''}`
}

export const HOCKEY_SHEET_TITLE: Readonly<Record<HockeySession, string>> = { game: 'Log a hockey game', practice: 'Log a hockey practice' }
export const HOCKEY_SAVE_LABEL: Readonly<Record<HockeySession, string>> = { game: 'Save game', practice: 'Save practice' }
export const HOCKEY_SAVED: Readonly<Record<HockeySession, string>> = { game: 'Hockey game saved', practice: 'Hockey practice saved' }
