/**
 * The workout being edited on the logger screen: a local draft that updates
 * at once, saved to the database behind it (typing is debounced, everything
 * else is written straight away), so closing the app in the middle of a
 * workout loses nothing.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { saveWorkout, useWorkout } from '@/lib/queries'
import type { Workout } from '@/lib/types'
import { applyEdit } from './logic/draft'

/** How long typing may pause before it is written. */
const TYPING_DELAY_MS = 400

const flushers = new Set<() => Promise<void>>()

/** Write any edits that are still waiting, so code that reads the database next sees them. */
export async function flushWorkoutSaves(): Promise<void> {
  await Promise.all([...flushers].map((flush) => flush()))
}

export interface WorkoutDraft {
  /** undefined while loading, null when there is no such workout. */
  workout: Workout | null | undefined
  /** Change the workout. `typing` debounces the write; everything else is saved immediately. */
  change: (fn: (workout: Workout) => Workout, options?: { typing?: boolean }) => void
  /** Write pending edits now. */
  flush: () => Promise<void>
  /** Stop saving: the workout was deleted. */
  discard: () => void
}

export function useWorkoutDraft(workoutId: string): WorkoutDraft {
  const stored = useWorkout(workoutId)
  const [workout, setWorkout] = useState<Workout | null | undefined>(undefined)
  const current = useRef<Workout | null | undefined>(undefined)
  const dirty = useRef(false)
  const discarded = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const chain = useRef<Promise<void>>(Promise.resolve())

  // Take the stored workout when it first loads and whenever something else changed it
  // (the photo flow adding an exercise), unless an edit of ours is still waiting to be written.
  useEffect(() => {
    if (stored === undefined || dirty.current || discarded.current) return
    if (stored && current.current && stored.updatedAt === current.current.updatedAt) return
    current.current = stored
    setWorkout(stored)
  }, [stored])

  const flush = useCallback((): Promise<void> => {
    window.clearTimeout(timer.current)
    timer.current = undefined
    if (!dirty.current || discarded.current) return chain.current
    const snapshot = current.current
    dirty.current = false
    if (!snapshot) return chain.current
    chain.current = chain.current
      .then(() => saveWorkout(snapshot))
      .then((saved) => {
        // Remember the stamp of our own write so its echo from the live query is not taken for an outside change.
        if (current.current === snapshot) current.current = saved
        else if (current.current) current.current = { ...current.current, updatedAt: saved.updatedAt }
      })
      .catch(() => {
        // The write failed (storage full or blocked): keep the edit marked so the next change retries it.
        dirty.current = true
      })
    return chain.current
  }, [])

  const change = useCallback<WorkoutDraft['change']>((fn, options) => {
    const before = current.current
    if (!before || discarded.current) return
    // Stamped with the edit's time, so the copy on screen (which finishing reads) is never older than the edit.
    const next = applyEdit(before, fn, Date.now())
    if (!next) return
    current.current = next
    dirty.current = true
    setWorkout(next)
    window.clearTimeout(timer.current)
    if (options?.typing) timer.current = window.setTimeout(() => void flush(), TYPING_DELAY_MS)
    else void flush()
  }, [flush])

  const discard = useCallback(() => {
    discarded.current = true
    dirty.current = false
    window.clearTimeout(timer.current)
  }, [])

  useEffect(() => {
    flushers.add(flush)
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush()
    }
    const onPageHide = () => void flush()
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      flushers.delete(flush)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
      void flush()
    }
  }, [flush])

  return { workout, change, flush, discard }
}
