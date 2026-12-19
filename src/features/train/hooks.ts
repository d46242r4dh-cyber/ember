import { useEffect, useState } from 'react'

/**
 * The current time, refreshed on an interval and whenever the app comes back
 * to the foreground. Clocks on screen are derived from it and from stored
 * timestamps, so they are right after the phone has slept.
 */
export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const tick = () => setNow(Date.now())
    tick()
    const id = window.setInterval(tick, intervalMs)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('focus', tick)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', tick)
      window.removeEventListener('focus', tick)
    }
  }, [intervalMs, active])
  return now
}

/** Path of an exercise's page. Ids can contain slashes ("3/4 Sit-Up"), so they are encoded. */
export function exercisePath(exerciseId: string): string {
  return `/train/exercise/${encodeURIComponent(exerciseId)}`
}

/** Path of a workout's logger, optionally scrolled to one exercise entry with its first field focused. */
export function workoutPath(workoutId: string, focusEntryId?: string): string {
  const base = `/train/workout/${encodeURIComponent(workoutId)}`
  return focusEntryId ? `${base}?focus=${encodeURIComponent(focusEntryId)}` : base
}
