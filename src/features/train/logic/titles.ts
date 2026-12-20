/** Default workout titles: named after what was trained, or after the time of day. */
import { catalogMusclesFor, MUSCLE_TO_GROUP, type CatalogMuscle, type MuscleGroup } from '@/lib/training/muscles'
import { golfHolesOf, hockeySessionOf, type GolfHoles, type HockeySession } from '@/lib/training/strength'
import type { Workout, WorkoutExercise } from '@/lib/types'

type Split = 'push' | 'pull' | 'legs' | 'core' | 'cardio'

/** The usual push / pull / legs split, by primary muscle. */
const MUSCLE_SPLIT: Record<CatalogMuscle, Split> = {
  chest: 'push',
  shoulders: 'push',
  triceps: 'push',
  lats: 'pull',
  'middle back': 'pull',
  'lower back': 'pull',
  traps: 'pull',
  biceps: 'pull',
  forearms: 'pull',
  neck: 'pull',
  quadriceps: 'legs',
  hamstrings: 'legs',
  glutes: 'legs',
  calves: 'legs',
  abductors: 'legs',
  adductors: 'legs',
  abdominals: 'core',
}

const GROUP_DAY: Partial<Record<MuscleGroup, string>> = {
  chest: 'Chest day',
  back: 'Back day',
  shoulders: 'Shoulder day',
  arms: 'Arm day',
}

/** What a session of ice hockey is called, and the default title of any workout with one in it. */
export const HOCKEY_TITLE: Readonly<Record<HockeySession, string>> = {
  game: 'Hockey game',
  practice: 'Hockey practice',
}

/** What a round of golf is called, and the default title of a workout with one in it (and no hockey). */
export const GOLF_TITLE: Readonly<Record<GolfHoles, string>> = {
  9: 'Golf, 9 holes',
  18: 'Golf, 18 holes',
}

/** "Morning workout", "Afternoon workout", "Evening workout" or "Night workout" for a local time. */
export function timeOfDayTitle(ms: number): string {
  const hour = Number.isFinite(ms) ? new Date(ms).getHours() : 12
  if (hour >= 4 && hour < 11) return 'Morning workout'
  if (hour >= 11 && hour < 17) return 'Afternoon workout'
  if (hour >= 17 && hour < 22) return 'Evening workout'
  return 'Night workout'
}

function firstMuscle(exercise: Pick<WorkoutExercise, 'primaryMuscles'>): CatalogMuscle | undefined {
  for (const muscle of exercise.primaryMuscles ?? []) {
    const known = catalogMusclesFor(muscle)[0]
    if (known) return known
  }
  return undefined
}

const isTimed = (exercise: Pick<WorkoutExercise, 'sets'>) => (exercise.sets ?? []).some((set) => set.durationSec !== undefined)

/** "Hockey game" when a game is among the exercises, else "Hockey practice" when a practice is; null without hockey. */
function hockeyTitle(exercises: readonly { exerciseId?: string }[]): string | null {
  const sessions = exercises.map((e) => hockeySessionOf(e.exerciseId))
  if (sessions.includes('game')) return HOCKEY_TITLE.game
  return sessions.includes('practice') ? HOCKEY_TITLE.practice : null
}

/** "Golf, 18 holes" when an 18-hole round is among the exercises, else "Golf, 9 holes" when a 9 is; null without golf. */
function golfTitle(exercises: readonly { exerciseId?: string }[]): string | null {
  const rounds = exercises.map((e) => golfHolesOf(e.exerciseId))
  if (rounds.includes(18)) return GOLF_TITLE[18]
  return rounds.includes(9) ? GOLF_TITLE[9] : null
}

/**
 * A title from the muscles the exercises train: "Push day", "Pull day",
 * "Leg day", "Upper body", "Full body", "Chest day" when one area fills the
 * session, "Core", "Cardio"; the time of day when there is nothing to go on.
 * Core and cardio work only name the session when there is nothing else in it.
 * A workout with ice hockey in it is "Hockey game" or "Hockey practice", as
 * the quick log on the Train tab names it: whatever else was done that day,
 * the game is what the session was. A round of golf names the workout the
 * same way ("Golf, 18 holes"), after hockey.
 */
export function defaultTitle(exercises: readonly (Pick<WorkoutExercise, 'primaryMuscles' | 'sets'> & { exerciseId?: string })[], startedAt: number): string {
  const hockey = hockeyTitle(exercises ?? [])
  if (hockey) return hockey
  const golf = golfTitle(exercises ?? [])
  if (golf) return golf
  const splits = new Set<Split>()
  const groups = new Set<MuscleGroup>()
  for (const exercise of exercises ?? []) {
    if (isTimed(exercise)) {
      splits.add('cardio')
      continue
    }
    const muscle = firstMuscle(exercise)
    if (!muscle) continue
    splits.add(MUSCLE_SPLIT[muscle])
    groups.add(MUSCLE_TO_GROUP[muscle])
  }
  const lifting = (['push', 'pull', 'legs'] as const).filter((s) => splits.has(s))
  if (lifting.length === 0) {
    if (splits.has('core')) return 'Core'
    if (splits.has('cardio')) return 'Cardio'
    return timeOfDayTitle(startedAt)
  }
  if (lifting.length === 1) {
    const only = lifting[0]
    if (only === 'legs') return 'Leg day'
    groups.delete('core')
    const group = groups.size === 1 ? [...groups][0] : undefined
    const named = group ? GROUP_DAY[group] : undefined
    if (named) return named
    return only === 'push' ? 'Push day' : 'Pull day'
  }
  return splits.has('legs') ? 'Full body' : 'Upper body'
}

/**
 * The title after the exercises changed: it follows the exercises for as long
 * as the person has not typed their own (that is, while it still equals the
 * default for the earlier exercises or is empty).
 */
export function retitle(before: Pick<Workout, 'title' | 'exercises' | 'startedAt'>, exercisesAfter: readonly WorkoutExercise[]): string {
  const current = (before.title ?? '').trim()
  const automatic = current === '' || current === defaultTitle(before.exercises, before.startedAt) || current === timeOfDayTitle(before.startedAt)
  return automatic ? defaultTitle(exercisesAfter, before.startedAt) : before.title
}
