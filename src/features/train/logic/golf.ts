/**
 * Golf, logged in one go after the round, the way hockey is (./hockey): the
 * owner asked for a golf round of 9 or 18 holes, and for how it was played
 * (walking with the bag carried, with a push cart, or riding a golf cart). The
 * quick log on the Train tab asks for those, the day, the start and the
 * length, and saves a finished workout with one timed set.
 *
 * Everything here is pure: the clock and the id generator come in as
 * arguments. The sheet (GolfSheet) keeps a GolfDraft and saving goes through
 * logGolf in ../actions.
 */
import { formatDay, formatDuration, formatTime, isISODate, MINUTE_MS, toISODate } from '@/lib/dates'
import { newId } from '@/lib/id'
import { GOLF_IDS, golfHolesOf, isGolfTransport, type GolfHoles } from '@/lib/training/strength'
import type { ExerciseDef, GolfTransport, ISODate, SetEntry, Workout } from '@/lib/types'
import type { BandHeartRate } from './band'
import { durationMin, exerciseFromDef } from './draft'
import { hockeyStart } from './hockey'
import { GOLF_TITLE } from './titles'

export { GOLF_TITLE }
export type { GolfHoles, GolfTransport }

type MakeId = () => string

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

const GOLF_MUSCLES = { primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'calves', 'abdominals', 'lower back'] }

/**
 * Copies of the two catalogue entries (scripts/build-exercises.mjs), so a
 * round can be saved before the catalogue has loaded. A test keeps them equal
 * to the shipped catalogue.
 */
export const GOLF_DEFS: Readonly<Record<GolfHoles, ExerciseDef>> = {
  9: { id: GOLF_IDS[9], name: 'Golf Round (9 Holes)', equipment: 'other', ...GOLF_MUSCLES, category: 'cardio' },
  18: { id: GOLF_IDS[18], name: 'Golf Round (18 Holes)', equipment: 'other', ...GOLF_MUSCLES, category: 'cardio' },
}

/** The catalogue's entry for a round when the catalogue has it, else the built-in copy. */
export function golfDef(catalog: readonly ExerciseDef[] | undefined, holes: GolfHoles): ExerciseDef {
  return (catalog ?? []).find((def) => def.id === GOLF_IDS[holes]) ?? GOLF_DEFS[holes]
}

/**
 * The round a workout made only of golf stands for: 18 when it holds an
 * 18-hole round, else 9; null for an empty workout or one with anything else
 * in it, whose energy is worked out the usual way.
 */
export function golfWorkoutHoles(workout: Pick<Workout, 'exercises'>): GolfHoles | null {
  const rounds = (workout.exercises ?? []).map((e) => golfHolesOf(e.exerciseId))
  if (rounds.length === 0 || rounds.some((r) => r === null)) return null
  return rounds.includes(18) ? 18 : 9
}

// ---------------------------------------------------------------- the form

/** Length in minutes: the form starts at about 2 hours for 9 holes and 4 for 18. */
export const GOLF_LENGTH = { min: 20, max: 360, initial: { 9: 120, 18: 240 } } as const
/** The start time on an earlier day, until one is picked: rounds are mostly played in the morning. */
export const EARLIER_DAY_START = '09:00'
/** Default start times are rounded down to this many minutes. */
const ROUND_MIN = 5

/** The three ways to play, in the order the sheet shows them, with the switch's words. */
export const GOLF_TRANSPORTS: readonly { value: GolfTransport; label: string }[] = [
  { value: 'carried', label: 'Carried bag' },
  { value: 'pushed', label: 'Push cart' },
  { value: 'cart', label: 'Golf cart' },
]

/**
 * How the sheet's switch starts: as the last round that says how it was played
 * (people mostly play the same way), else a golf cart, which gives the lowest
 * estimate, so a round is not counted as more exercise than it was.
 */
export const DEFAULT_GOLF_TRANSPORT: GolfTransport = 'cart'

/**
 * How a round was played, in the switch's words ("Golf cart"), for the line
 * under the round's title; null for a workout that is not only golf or a round
 * from before Ember asked.
 */
export function golfTransportLabel(workout: Pick<Workout, 'exercises' | 'golfTransport'>): string | null {
  if (!isGolfTransport(workout.golfTransport) || golfWorkoutHoles(workout) === null) return null
  return GOLF_TRANSPORTS.find((t) => t.value === workout.golfTransport)?.label ?? null
}

/** What the sheet holds while it is open. */
export interface GolfDraft {
  holes: GolfHoles
  transport: GolfTransport
  date: ISODate
  /** "HH:MM", as a time input gives it. */
  clock: string
  /** Null while the field is empty. */
  lengthMin: number | null
  note: string
  /** Whether the person picked the day, the time or the length themselves; until then they follow the rest. */
  datePicked: boolean
  clockPicked: boolean
  lengthPicked: boolean
}

export type GolfDraftPatch = Partial<Pick<GolfDraft, 'holes' | 'transport' | 'date' | 'clock' | 'lengthMin' | 'note'>>

const pad = (n: number) => String(n).padStart(2, '0')

/** "09:05" for a moment, in local time. */
function clockOf(ms: number): string {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The moment a local day and "HH:MM" name, or null when either is not valid. */
export const golfStart = hockeyStart

/** A start that ends the round by `now`: now minus the length, rounded down to 5 minutes. */
export function defaultGolfStart(now: number, lengthMin: number): number {
  const length = finite(lengthMin) ? Math.min(Math.max(lengthMin, GOLF_LENGTH.min), GOLF_LENGTH.max) : GOLF_LENGTH.initial[18]
  const d = new Date(now - length * MINUTE_MS)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() - (d.getMinutes() % ROUND_MIN))
  return d.getTime()
}

/**
 * The start time a day shows until the person picks one: now minus the length
 * on the day that moment falls on, 09:00 on an earlier day, and midnight on
 * today when the default start fell on yesterday.
 */
export function defaultGolfClock(date: ISODate, lengthMin: number | null, holes: GolfHoles, now: number): string {
  const start = defaultGolfStart(now, lengthMin ?? GOLF_LENGTH.initial[holes])
  const startDay = toISODate(start)
  if (date === startDay) return clockOf(start)
  return date < startDay ? EARLIER_DAY_START : '00:00'
}

/** The sheet as it opens at `now`: a round of `holes`, played as `transport` (see lastGolfTransport), that ended at about now. */
export function initialGolfDraft(holes: GolfHoles, now: number, transport: GolfTransport = DEFAULT_GOLF_TRANSPORT): GolfDraft {
  const lengthMin = GOLF_LENGTH.initial[holes]
  const start = defaultGolfStart(now, lengthMin)
  return {
    holes,
    transport: isGolfTransport(transport) ? transport : DEFAULT_GOLF_TRANSPORT,
    date: toISODate(start),
    clock: clockOf(start),
    lengthMin,
    note: '',
    datePicked: false,
    clockPicked: false,
    lengthPicked: false,
  }
}

/**
 * The draft after the person changed something at `now`. Until they type a
 * length it follows the holes (2 h for 9, 4 h for 18); until they pick a start
 * time it follows the day and the length; until they pick a day as well, the
 * day follows too.
 */
export function editGolfDraft(draft: GolfDraft, patch: GolfDraftPatch, now: number): GolfDraft {
  const next: GolfDraft = { ...draft, ...patch }
  if (patch.date !== undefined) next.datePicked = true
  if (patch.clock !== undefined) next.clockPicked = true
  if (patch.lengthMin !== undefined) next.lengthPicked = true
  if (patch.holes !== undefined && !next.lengthPicked) next.lengthMin = GOLF_LENGTH.initial[next.holes]
  if (!next.clockPicked) {
    if (next.datePicked) {
      next.clock = defaultGolfClock(next.date, next.lengthMin, next.holes, now)
    } else {
      const start = defaultGolfStart(now, next.lengthMin ?? GOLF_LENGTH.initial[next.holes])
      next.date = toISODate(start)
      next.clock = clockOf(start)
    }
  }
  return next
}

export interface GolfErrors {
  date?: string
  clock?: string
  lengthMin?: string
}

/**
 * What is wrong with the draft at `now`, by field; empty when it can be saved.
 * The day cannot be in the future, and neither can the end of the round.
 */
export function golfErrors(draft: Pick<GolfDraft, 'date' | 'clock' | 'lengthMin'>, now: number): GolfErrors {
  const errors: GolfErrors = {}
  const today = toISODate(now)
  if (!isISODate(draft.date)) errors.date = 'Pick a day.'
  else if (draft.date > today) errors.date = 'That day is still to come. Pick today or an earlier day.'
  const start = golfStart(draft.date, draft.clock)
  if (start === null && !errors.date) errors.clock = 'Pick the time you teed off.'
  const length = draft.lengthMin
  if (!finite(length) || length < GOLF_LENGTH.min || length > GOLF_LENGTH.max) errors.lengthMin = `Type a length from ${GOLF_LENGTH.min} to ${GOLF_LENGTH.max} minutes.`
  if (start !== null && !errors.date && !errors.lengthMin && finite(length)) {
    const end = start + Math.round(length) * MINUTE_MS
    if (end > now) errors.clock = `Teeing off then, the round would end at ${formatTime(end)}, which is later than now. Pick an earlier time or a shorter length.`
  }
  return errors
}

/** True when any field has a problem, so the sheet cannot save. */
export function hasGolfErrors(errors: GolfErrors): boolean {
  return Boolean(errors.date || errors.clock || errors.lengthMin)
}

// ---------------------------------------------------------------- the workout

export interface GolfEntry {
  holes: GolfHoles
  /** How it was played; the workout leaves it out when absent. */
  transport?: GolfTransport
  startedAt: number
  /** Whole minutes, 20-360. */
  lengthMin: number
  note?: string
  /** The catalogue's entry (golfDef); the built-in copy when absent. */
  def?: ExerciseDef
  /** Energy estimate, kcal (estimateGolfKcal). */
  kcal?: number
  /** From the band, when its rows covered the round (bandHeartRate). */
  heart?: Pick<BandHeartRate, 'avgHr' | 'maxHr'> | null
}

/**
 * A finished workout for one round: titled "Golf, 9 holes" or "Golf, 18
 * holes", dated by the local day it started, holding the golf entry with one
 * ticked timed set as long as the round (no reps, no load, so it adds no
 * volume and sets no records), how it was played, the note, the energy
 * estimate and the band's heart rate when there is one.
 */
export function buildGolfWorkout(entry: GolfEntry, now: number, makeId: MakeId = newId): Workout {
  const def = entry.def && entry.def.id === GOLF_IDS[entry.holes] ? entry.def : GOLF_DEFS[entry.holes]
  const lengthMin = finite(entry.lengthMin) ? Math.min(Math.max(Math.round(entry.lengthMin), GOLF_LENGTH.min), GOLF_LENGTH.max) : GOLF_LENGTH.initial[entry.holes]
  const id = makeId()
  const set: SetEntry = { id: makeId(), reps: 0, weightKg: 0, done: true, durationSec: lengthMin * 60 }
  const workout: Workout = {
    id,
    date: toISODate(entry.startedAt),
    startedAt: entry.startedAt,
    endedAt: entry.startedAt + lengthMin * MINUTE_MS,
    title: GOLF_TITLE[entry.holes],
    exercises: [exerciseFromDef(def, [set], { makeId })],
    createdAt: now,
    updatedAt: now,
  }
  if (isGolfTransport(entry.transport)) workout.golfTransport = entry.transport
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

/** The most recent finished workout of nothing but golf, or undefined. */
export function lastGolf(workouts: readonly Workout[] | undefined): Workout | undefined {
  let found: Workout | undefined
  for (const workout of workouts ?? []) {
    if (workout.endedAt === undefined || golfWorkoutHoles(workout) === null) continue
    if (!found || workout.startedAt > found.startedAt) found = workout
  }
  return found
}

/**
 * How the most recent round that says so was played (newest by start, finished
 * or not, golf only), for the sheet's switch; null when none says.
 */
export function lastGolfTransport(workouts: readonly Workout[] | undefined): GolfTransport | null {
  let found: Workout | undefined
  for (const workout of workouts ?? []) {
    if (!isGolfTransport(workout.golfTransport) || golfWorkoutHoles(workout) === null) continue
    if (!found || workout.startedAt > found.startedAt) found = workout
  }
  return found?.golfTransport ?? null
}

/**
 * The line under "Log a round": when the last one was, its holes and how long
 * it ran ("Last one yesterday, 18 holes, 4 h"), so a round is not logged
 * twice; before the first one, what the log asks for. It is one line that is
 * cut short on a narrow phone, so how the round was played is left to the
 * round's own screen (golfTransportLabel) and the sheet, which starts there.
 */
export function golfRowSubtitle(workouts: readonly Workout[] | undefined, today: ISODate): string {
  const last = lastGolf(workouts)
  if (!last) return 'After the round: 9 or 18 holes, when and how long'
  const day = formatDay(last.date, today)
  const when = day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : `on ${day}`
  const holes = golfWorkoutHoles(last)
  const minutes = durationMin(last)
  return `Last one ${when}, ${holes} holes${minutes !== null ? `, ${formatDuration(Math.max(1, minutes))}` : ''}`
}

export const GOLF_SHEET_TITLE = 'Log a golf round'
export const GOLF_SAVE_LABEL = 'Save round'
export const GOLF_SAVED = 'Golf round saved'
