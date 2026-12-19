import { useSyncExternalStore } from 'react'
import { registerSW } from 'virtual:pwa-register'
import { updateStep, type UpdateStep, type UpdateTrigger } from './updates'
import { unfinishedWork } from './work'

/**
 * The installed-app side of Ember: the service worker that keeps the app available with no
 * connection, and the hand-over to a new version.
 *
 * A new version is downloaded in the background and then waits. It takes over when the person
 * taps "Update", or by itself the next time the app is opened from cold. Nothing reloads under
 * someone who is in the middle of typing: while anything is in progress (work.ts), a tap on
 * Update, the new version taking control of the page, and the reload that stands in when that
 * never comes are all held, and the update is offered again once the work is finished. The rule
 * is updateStep in updates.ts.
 */
export interface PwaStatus {
  /** A newer version has been downloaded and is waiting to take over. */
  updateReady: boolean
  /** Everything needed to run without a connection is stored on this device. */
  offlineReady: boolean
  /** An update was held back by work in progress; it is to be offered again once that work is finished. */
  held: boolean
}

let status: PwaStatus = { updateReady: false, offlineReady: false, held: false }
const listeners = new Set<() => void>()
let activate: ((reloadPage?: boolean) => Promise<void>) | null = null
let started = false
/** The new version controls this page already; the code running is the old one until a reload. */
let takenOver = false
let fallback: number | undefined

function set(patch: Partial<PwaStatus>): void {
  status = { ...status, ...patch }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const HOUR = 60 * 60 * 1000
/** How long a tap on Update waits for the new version to take over before deciding again. */
const TAKEOVER_WAIT_MS = 4000

/** Act on one moment of the hand-over, as updateStep decides. */
function follow(trigger: UpdateTrigger): UpdateStep {
  const step = updateStep(trigger, { work: unfinishedWork(), waiting: activate !== null && status.updateReady, takenOver })
  if (step === 'hold') {
    set({ held: true })
  } else if (step === 'reload') {
    window.location.reload()
  } else {
    // The takeover that follows comes back here through onNeedReload. If it never comes, decide again.
    void activate?.(true).catch(() => undefined)
    window.clearTimeout(fallback)
    fallback = window.setTimeout(() => void follow('fallback'), TAKEOVER_WAIT_MS)
  }
  return step
}

/** Registers the service worker. Safe to call more than once; does nothing while developing. */
export function startPwa(): void {
  if (started || import.meta.env.DEV || !('serviceWorker' in navigator)) return
  started = true
  activate = registerSW({
    immediate: true,
    onNeedRefresh: () => set({ updateReady: true }),
    onOfflineReady: () => set({ offlineReady: true }),
    // Called in place of the plugin's own reload once the new version controls the page, also when
    // another tab of the app was the one that updated.
    onNeedReload: () => {
      takenOver = true
      follow('takeover')
    },
    onRegisteredSW(_url, registration) {
      if (!registration) return
      // An installed app can stay open for days, so look for a new version whenever it comes
      // back to the front, and every hour while it stays there.
      const check = () => {
        if (navigator.onLine) registration.update().catch(() => {})
      }
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check()
      })
      window.setInterval(check, HOUR)
    },
  })
}

/**
 * The person tapped Update: switch to the waiting version and reload. Returns 'hold' when
 * something is in progress; nothing happens then, and the update is offered again later.
 */
export function applyUpdate(): UpdateStep {
  return follow('tap')
}

/**
 * Nothing holds the update any more: it has been offered again with nothing open (heldOffer in
 * updates.ts), and a new hold is needed before it is offered once more.
 */
export function updateOfferedAgain(): void {
  if (status.held) set({ held: false })
}

export function usePwaStatus(): PwaStatus {
  return useSyncExternalStore(subscribe, () => status)
}
