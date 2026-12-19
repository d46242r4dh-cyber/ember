/**
 * The two actions on the Photo estimates page that touch something outside the
 * page: saving a key while it is checked, and sharing the request log. Kept
 * apart from the page so that what they report can be tested.
 */
import type { ProviderTest } from '@/ai'
import { CHECK_FAILED } from '@/features/onboarding/check'

/**
 * How long a save may still take once the check has answered. On an iPhone the
 * database can hang after the page was in the background; a save that has not
 * finished by then is reported as not saved, so the page never waits forever.
 */
export const SAVE_GRACE_MS = 4_000

export interface CheckAndSave {
  result: ProviderTest
  /** False when the phone refused to store the key, or did not store it in time. */
  saved: boolean
}

/** `promise`, or `fallback` once `ms` have passed without it. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/**
 * "Check key": check what is typed and save it at the same time. The check
 * never waits on the save, but the outcome does, so the page can say plainly
 * when the key was not stored instead of the key quietly going missing.
 */
export async function checkAndSave(check: () => Promise<ProviderTest>, save: () => Promise<unknown>, graceMs = SAVE_GRACE_MS): Promise<CheckAndSave> {
  let saving: Promise<boolean>
  try {
    saving = save().then(
      () => true,
      () => false,
    )
  } catch {
    saving = Promise.resolve(false)
  }
  let result: ProviderTest
  try {
    result = await check()
  } catch {
    result = { ok: false, message: CHECK_FAILED }
  }
  return { result, saved: await within(saving, graceMs, false) }
}

export const SHARE_UNAVAILABLE = 'Sharing is not available here. Use Copy log instead.'

export type ShareResult =
  /** The share sheet opened and the person shared. */
  | 'shared'
  /** The person closed the share sheet. */
  | 'closed'
  /** The browser would not share: say so, and point to Copy log. */
  | 'unavailable'

/**
 * Open the share sheet. `share` is called before anything is awaited, so this
 * must itself be called straight from the tap: Safari opens the sheet only for
 * a tap it can see. When sharing fails nothing is copied instead: by then the
 * tap is over, and a copy outside it fails on an iPhone or surprises the person.
 */
export async function shareText(data: ShareData, share: (data: ShareData) => Promise<void>): Promise<ShareResult> {
  try {
    await share(data)
    return 'shared'
  } catch (error) {
    return error instanceof DOMException && error.name === 'AbortError' ? 'closed' : 'unavailable'
  }
}
