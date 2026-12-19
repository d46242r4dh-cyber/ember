/**
 * Rest-timer and stopwatch maths. Everything is computed from wall-clock
 * timestamps, never from counted ticks, so the numbers are right after the
 * phone has slept or the tab was in the background.
 */

/** Longest rest the timer will count: one hour. */
export const MAX_REST_SEC = 3600

export interface RestTimer {
  /** The workout the rest belongs to. */
  workoutId: string
  /** When the rest began, epoch ms. */
  startedAt: number
  /** When it is over, epoch ms. */
  endsAt: number
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** A rest of `seconds` starting now; null when the timer is off (0) or the input is not a duration. */
export function startRest(workoutId: string, now: number, seconds: number): RestTimer | null {
  if (!finite(now) || !finite(seconds) || seconds <= 0) return null
  const length = Math.min(Math.round(seconds), MAX_REST_SEC)
  return { workoutId, startedAt: now, endsAt: now + length * 1000 }
}

/** Lengthen or shorten a running rest. It never ends before now and never runs more than MAX_REST_SEC from now. */
export function adjustRest(timer: RestTimer, deltaSec: number, now: number): RestTimer {
  if (!finite(deltaSec) || !finite(now)) return timer
  const endsAt = Math.min(Math.max(timer.endsAt + Math.round(deltaSec) * 1000, now), now + MAX_REST_SEC * 1000)
  return { ...timer, endsAt }
}

/** Whole seconds left, rounded up so the display reaches 0:00 exactly when the rest ends. Never negative. */
export function restRemainingSec(timer: RestTimer, now: number): number {
  if (!finite(now) || !finite(timer.endsAt)) return 0
  return Math.max(0, Math.ceil((timer.endsAt - now) / 1000))
}

/** Share of the rest that has passed, 0 to 1. */
export function restProgress(timer: RestTimer, now: number): number {
  const length = timer.endsAt - timer.startedAt
  if (!finite(length) || length <= 0 || !finite(now)) return 1
  return Math.min(1, Math.max(0, (now - timer.startedAt) / length))
}

export function isRestOver(timer: RestTimer, now: number): boolean {
  return !(now < timer.endsAt)
}

/** Whole seconds since a workout started, up to its end when it has one. Never negative. */
export function elapsedSec(startedAt: number, endedAt: number | undefined, now: number): number {
  const end = finite(endedAt) ? endedAt : now
  if (!finite(startedAt) || !finite(end)) return 0
  return Math.max(0, Math.floor((end - startedAt) / 1000))
}

/** The timer as text for localStorage, so a reload in the middle of a rest picks it up. */
export function serializeRest(timer: RestTimer): string {
  return JSON.stringify({ workoutId: timer.workoutId, startedAt: timer.startedAt, endsAt: timer.endsAt })
}

/** A stored timer, or null when the text is not one. Stored text is untrusted: every field is checked. */
export function parseRest(text: string | null | undefined): RestTimer | null {
  if (!text) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const { workoutId, startedAt, endsAt } = data as Record<string, unknown>
  if (typeof workoutId !== 'string' || !workoutId || !finite(startedAt) || !finite(endsAt)) return null
  if (endsAt <= startedAt || endsAt - startedAt > MAX_REST_SEC * 2 * 1000) return null
  return { workoutId, startedAt, endsAt }
}
