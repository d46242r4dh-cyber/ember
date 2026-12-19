import { useSyncExternalStore } from 'react'
import { registerSW } from 'virtual:pwa-register'

/**
 * The installed-app side of Ember: the service worker that keeps the app available with no
 * connection, and the hand-over to a new version.
 *
 * A new version is downloaded in the background and then waits. It takes over when the person
 * taps "Update", or by itself the next time the app is opened from cold. Nothing reloads under
 * someone who is in the middle of typing.
 */
export interface PwaStatus {
  /** A newer version has been downloaded and is waiting to take over. */
  updateReady: boolean
  /** Everything needed to run without a connection is stored on this device. */
  offlineReady: boolean
}

let status: PwaStatus = { updateReady: false, offlineReady: false }
const listeners = new Set<() => void>()
let activate: ((reloadPage?: boolean) => Promise<void>) | null = null
let started = false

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

/** Registers the service worker. Safe to call more than once; does nothing while developing. */
export function startPwa(): void {
  if (started || import.meta.env.DEV || !('serviceWorker' in navigator)) return
  started = true
  activate = registerSW({
    immediate: true,
    onNeedRefresh: () => set({ updateReady: true }),
    onOfflineReady: () => set({ offlineReady: true }),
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

/** Switches to the waiting version and reloads. */
export async function applyUpdate(): Promise<void> {
  if (activate && status.updateReady) {
    await activate(true)
    // The reload follows once the new version has taken over. If that never comes, reload anyway.
    window.setTimeout(() => window.location.reload(), 4000)
    return
  }
  window.location.reload()
}

export function usePwaStatus(): PwaStatus {
  return useSyncExternalStore(subscribe, () => status)
}
