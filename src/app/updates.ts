import type { Work, WorkKind } from './work'

/**
 * When a new version of the app may reload the page. Pure, so that it can be
 * tested: the service worker that delivers new versions is off while developing.
 * pwa.ts follows it at each of the three moments below.
 */
export type UpdateTrigger =
  /** The person tapped Update. */
  | 'tap'
  /** The new version has taken control of this page, which still runs the old code. */
  | 'takeover'
  /** A takeover asked for by a tap has not come within a few seconds. */
  | 'fallback'

export type UpdateStep =
  /** Reload the page now. */
  | 'reload'
  /** Tell the waiting version to take over; its takeover is the next moment to decide at. */
  | 'activate'
  /** Do nothing now: the person is in the middle of something. Offer the update again once it is finished. */
  | 'hold'

export interface UpdateState {
  /** What the person is in the middle of (work.ts). */
  work: readonly Work[]
  /** A new version is downloaded and waiting, and can be told to take over. */
  waiting: boolean
  /** The new version already controls this page, so only a reload is left to do. */
  takenOver: boolean
}

/** Nothing reloads while something is in progress, whatever asked for the reload. */
export function updateStep(trigger: UpdateTrigger, state: UpdateState): UpdateStep {
  if (state.work.length > 0) return 'hold'
  if (trigger === 'tap' && state.waiting && !state.takenOver) return 'activate'
  return 'reload'
}

export interface HeldOffer {
  /** Show the update again. */
  offer: boolean
  /** Nothing holds the update any more: it needs a new hold before it is offered again. */
  release: boolean
}

/**
 * What to do with an update held back by work when the number of open pieces
 * of work goes from `before` to `after`. Once nothing is open it is offered
 * again and released. While work is still open it is offered again when
 * something is finished, so a tap can name what is still open, but not when a
 * tap would be told the same as last time (`sameMessage`: holdMessage of the
 * work still open is the one from when it was last held or offered), which
 * would only nag. It stays held until nothing is open, so an offer missed
 * while other work was still open comes back once that is finished too.
 */
export function heldOffer(held: boolean, before: number, after: number, sameMessage = false): HeldOffer {
  if (!held || !(after < before)) return { offer: false, release: false }
  if (after > 0 && sameMessage) return { offer: false, release: false }
  return { offer: true, release: after <= 0 }
}

/** The key of the update notice and of the message a held tap gets: each replaces the other, so only one shows. */
export const UPDATE_TOAST_KEY = 'update'

/**
 * Which work is named when several things are open: the one on top first. The band's work
 * runs behind every screen and finishes by itself, so it is named last: what the person can
 * finish now comes first, and the next tap names the band.
 */
const ORDER: readonly WorkKind[] = ['logging', 'setup', 'workout', 'settings', 'band']

/** What to tell the person when an update waits for their work: what to finish first. */
export function holdMessage(work: readonly Work[]): string {
  const first = ORDER.map((kind) => work.find((w) => w.kind === kind)).find((w) => w !== undefined)
  switch (first?.kind) {
    case 'setup':
      return 'Finish setting up, then update'
    case 'workout':
      return 'Your workout is saved. Go back to Train, then update'
    case 'settings':
      return `Save or discard your changes in Settings, ${first.where ?? 'the page you changed'}, then update`
    case 'band':
      return 'Wait for the band to finish, then update'
    default:
      return 'Finish or close what you are logging, then update'
  }
}
