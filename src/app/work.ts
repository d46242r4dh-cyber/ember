import { useEffect, useSyncExternalStore } from 'react'

/**
 * What the person is in the middle of, which reloading the page would throw
 * away: something being logged in a sheet, setup, a workout on screen,
 * Settings changes that are not saved yet, or work with the band in this tab
 * (a download, including its wait for the band to finish an earlier transfer,
 * an alarm command, or the band check after connecting). Screens report it
 * with useWork, the band module with startWork; the update notice reads it, so
 * that a new version never reloads the page under it (see updates.ts and
 * pwa.ts).
 */
export type WorkKind = 'logging' | 'setup' | 'workout' | 'settings' | 'band'

export interface Work {
  kind: WorkKind
  /** Where it is, in the words the screen uses: "Goal and plan". */
  where?: string
}

const open = new Map<symbol, Work>()
const listeners = new Set<() => void>()
let snapshot: readonly Work[] = []

function changed(): void {
  snapshot = [...open.values()]
  for (const listener of listeners) listener()
}

/** Report work as started. Returns the function that reports it finished; calling that again does nothing. */
export function startWork(work: Work): () => void {
  const token = Symbol(work.kind)
  open.set(token, { kind: work.kind, ...(work.where ? { where: work.where } : {}) })
  changed()
  return () => {
    if (open.delete(token)) changed()
  }
}

/** Everything in progress right now, in the order it was started. */
export function unfinishedWork(): readonly Work[] {
  return snapshot
}

export function subscribeWork(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Everything in progress, kept up to date. */
export function useUnfinishedWork(): readonly Work[] {
  return useSyncExternalStore(subscribeWork, unfinishedWork, unfinishedWork)
}

/** Report `work` as in progress while it is not null, and as finished when it becomes null or the screen goes. */
export function useWork(work: Work | null): void {
  const kind = work?.kind
  const where = work?.where
  useEffect(() => {
    if (!kind) return
    return startWork({ kind, ...(where ? { where } : {}) })
  }, [kind, where])
}
