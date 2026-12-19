import { startWork } from '@/app/work'

/**
 * Each Settings section's changes that are not saved yet, by section.
 *
 * Safari's edge swipe goes back without asking the page, and stopping it would
 * mean fighting the browser's history, so a section keeps what was changed
 * instead and shows it again when it is reopened. Kept in memory only: nothing
 * unsaved is written anywhere, and a reload starts clean. While a section has
 * changes kept, an update does not reload the page (app/work.ts).
 */
const kept = new Map<string, { value: unknown; done: () => void }>()

/** Keep a section's unsaved changes, replacing what was kept for it before. `title` names the page in "save or discard" messages. */
export function keepChanges(section: string, title: string, value: unknown): void {
  const entry = kept.get(section)
  if (entry) entry.value = value
  else kept.set(section, { value, done: startWork({ kind: 'settings', where: title }) })
}

/** Forget a section's unsaved changes: they were saved or discarded. */
export function forgetChanges(section: string): void {
  const entry = kept.get(section)
  if (!entry) return
  kept.delete(section)
  entry.done()
}

/**
 * Forget every section's unsaved changes: the data they were made to has been
 * erased or replaced (Settings, Data and backup), so they no longer belong to
 * anything, and they must not hold updates back either.
 */
export function forgetAllChanges(): void {
  const entries = [...kept.values()]
  kept.clear()
  for (const entry of entries) entry.done()
}

/** True while a section has unsaved changes kept. */
export function hasKeptChanges(section: string): boolean {
  return kept.has(section)
}

/** A section's kept changes, if it has any. */
export function keptChanges<T>(section: string): T | undefined {
  return kept.get(section)?.value as T | undefined
}

/** What a section page keeps: its form, and what was saved when the changes to it began. */
export interface KeptDraft<T> {
  base: T
  draft: T
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Kept changes laid over what is saved now, for a page that is opened again.
 * A field the person changed (it differs from `base`, what was saved when the
 * changes began) keeps the change; every other field shows what is saved now,
 * which Ember open in another tab may have saved since. Null when nothing is
 * left that differs from what is saved: there are no changes to offer.
 */
export function rebaseKept<T extends object>(kept: KeptDraft<T>, saved: T): T | null {
  const out: T = { ...saved }
  let changed = false
  for (const key of Object.keys(kept.draft) as (keyof T)[]) {
    if (sameValue(kept.draft[key], kept.base[key])) continue
    out[key] = kept.draft[key]
    if (!sameValue(kept.draft[key], saved[key])) changed = true
  }
  return changed ? out : null
}
