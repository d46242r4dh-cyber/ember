/**
 * Timers that allow for a page being suspended. A phone stops a page's timers while the browser
 * is in the background or the screen is locked; when the page runs again, an overdue timer fires
 * at once, before the Bluetooth notifications that queued up meanwhile are delivered.
 */

/** How late a timer may fire before the page is taken to have been suspended in the meantime. */
export const SUSPEND_SLACK_MS = 4000

export interface PatientTimer {
  cancel(): void
}

/**
 * A timeout that does not count time the page spent suspended. A timer that fires much later
 * than asked starts again, once, instead of giving up on a band that was never silent. `now` is
 * the wall clock, which keeps running while timers do not.
 */
export function patientTimeout(run: () => void, ms: number, now: () => number): PatientTimer {
  let handle: ReturnType<typeof setTimeout>
  const arm = (mayRestart: boolean): void => {
    const armedAt = now()
    handle = setTimeout(() => {
      if (mayRestart && now() - armedAt > ms + SUSPEND_SLACK_MS) arm(false)
      else run()
    }, ms)
  }
  arm(true)
  return { cancel: () => clearTimeout(handle) }
}
