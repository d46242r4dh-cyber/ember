/**
 * A meal put away when the page is hidden in the middle of logging it. An
 * iPhone may close the app in the background at any moment, and everything in
 * the meal sheet lives in memory, so the sheet writes it down whenever the page
 * is hidden. There is one at most, under one kv key. The next meal sheet opened
 * within 12 hours offers it back in one line, and nothing comes back unless the
 * person asks for it. Saving or cancelling the meal forgets it, but only in the
 * sheet that put it away or took it up again (each sheet marks what it puts
 * away), so with the app open in two tabs one sheet never forgets the other's.
 *
 * Pure: the reads and writes are in ../store.ts, the sheet in ../MealFlow.tsx.
 */
import { diffDays, formatDay, formatTime, HOUR_MS, isISODate, MINUTE_MS, toISODate } from '@/lib/dates'
import type { MealSlot } from '@/lib/types'
import type { MealDraft } from './draft'

export const KEPT_MEAL_KEY = 'food:draft'

/** How long a kept meal is offered back. After that it is dropped, with its photo. */
export const KEPT_MEAL_MAX_AGE_MS = 12 * HOUR_MS

/** The steps a kept meal can come back to: the ones that hold something typed or picked. */
export type KeptStep = 'editor' | 'photo' | 'describe'

/** The draft as kept: the stored meal it edits is read again when it comes back, not kept. */
export type KeptDraft = Omit<MealDraft, 'existing'>

export interface KeptMeal {
  v: 1
  /** When it was put away, epoch ms. */
  at: number
  /** The meal being edited and its `updatedAt` then: offered back only for that meal, and only if it has not changed since. */
  edit?: { id: string; updatedAt: number }
  /** The steps to show, the last on top. */
  stack: KeptStep[]
  draft: KeptDraft
  /** Typed in a start step or the editor and not part of the draft yet. */
  describe: string
  note: string
  correction: string
  /** The picked photo, written to the photo store for the kept meal. */
  shotId?: string
  /** The meal sheet that put it away, or took it up again since: only that sheet forgets it when it closes. */
  sheet?: string
}

/** What the meal sheet holds when the page is hidden. */
export interface SheetState {
  /** The steps on screen, the last on top. */
  stack: readonly string[]
  editing: boolean
  /** The draft differs from where it started. */
  dirty: boolean
  /** A photo is picked and not stored with a meal yet. */
  shot: boolean
  describe: string
  correction: string
}

/** The steps to come back to, or null when the sheet holds nothing worth keeping. */
export function keptStack(state: SheetState): KeptStep[] | null {
  const describe = state.describe.trim() !== ''
  const correction = state.correction.trim() !== ''
  if (!state.dirty && !state.shot && !describe && !correction) return null
  const top = state.stack[state.stack.length - 1]
  const base: KeptStep[] = state.editing || state.dirty || correction ? ['editor'] : []
  if (top === 'photo' && state.shot) return [...base, 'photo']
  if (top === 'describe' && describe) return [...base, 'describe']
  if (base.length > 0) return base
  return state.shot ? ['photo'] : ['describe']
}

export type KeptChoice =
  /** Offer it back in this sheet. */
  | 'offer'
  /** Leave it for another sheet: it edits another meal, or this sheet edits one and it is a new meal. */
  | 'leave'
  /** Forget it: too old, or the meal it edits has changed or is gone since. */
  | 'drop'

/** True while a kept meal may still be offered. A time ahead of the clock means the clock moved: not offered. */
export function isFresh(kept: Pick<KeptMeal, 'at'>, now: number): boolean {
  return now - kept.at <= KEPT_MEAL_MAX_AGE_MS && kept.at <= now + MINUTE_MS
}

/**
 * What a meal sheet opening at `now` does with the kept meal. `stored` is the
 * meal the sheet edits, once it is read (null when it is gone).
 */
export function keptChoice(kept: KeptMeal, sheet: { editId?: string | undefined; stored?: { updatedAt: number } | null | undefined }, now: number): KeptChoice {
  if (!isFresh(kept, now)) return 'drop'
  if (!kept.edit) return sheet.editId ? 'leave' : 'offer'
  if (sheet.editId !== kept.edit.id || sheet.stored === undefined) return 'leave'
  if (sheet.stored === null || sheet.stored.updatedAt !== kept.edit.updatedAt) return 'drop'
  return 'offer'
}

/** The offer's one line: "Pick up the meal you were logging at 7:42?" */
export function offerLine(kept: Pick<KeptMeal, 'at' | 'edit'>, now: number): string {
  const time = formatTime(kept.at)
  const day = toISODate(kept.at)
  const today = toISODate(now)
  const days = diffDays(day, today)
  const when = days === 0 ? `at ${time}` : days === 1 ? `yesterday at ${time}` : `on ${formatDay(day, today)} at ${time}`
  return kept.edit ? `Pick up the changes you were making ${when}?` : `Pick up the meal you were logging ${when}?`
}

const SLOTS: readonly MealSlot[] = ['breakfast', 'lunch', 'dinner', 'snack']
const STEPS: readonly KeptStep[] = ['editor', 'photo', 'describe']

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isText = (value: unknown): value is string => typeof value === 'string'

function isItem(value: unknown): boolean {
  return isRecord(value) && isText(value.id) && isText(value.name) && isNum(value.quantity) && isText(value.unit) && isRecord(value.nutrients) && isText(value.source)
}

function isDraft(value: unknown): value is KeptDraft {
  return (
    isRecord(value) &&
    isText(value.id) &&
    value.id !== '' &&
    isISODate(value.date) &&
    isNum(value.time) &&
    SLOTS.includes(value.slot as MealSlot) &&
    isText(value.title) &&
    Array.isArray(value.items) &&
    value.items.every(isItem) &&
    Array.isArray(value.questions) &&
    value.questions.every(isText) &&
    typeof value.keepSaved === 'boolean' &&
    Array.isArray(value.savedIds) &&
    value.savedIds.every(isText) &&
    (value.photoId === undefined || isText(value.photoId))
  )
}

/** A kept meal read back from storage, or null when it is not one (damaged, or written by another version). */
export function parseKeptMeal(value: unknown): KeptMeal | null {
  if (!isRecord(value) || value.v !== 1 || !isNum(value.at) || !isDraft(value.draft)) return null
  const stack = value.stack
  if (!Array.isArray(stack) || stack.length === 0 || !stack.every((step) => STEPS.includes(step as KeptStep))) return null
  if (!isText(value.describe) || !isText(value.note) || !isText(value.correction)) return null
  const edit = value.edit
  if (edit !== undefined && !(isRecord(edit) && isText(edit.id) && isNum(edit.updatedAt))) return null
  if (value.shotId !== undefined && !isText(value.shotId)) return null
  if (value.sheet !== undefined && !isText(value.sheet)) return null
  return value as unknown as KeptMeal
}

/** True when a stored value is the very kept meal `kept` (the same put-away, by the same sheet). */
export function isSameKept(value: unknown, kept: Pick<KeptMeal, 'at' | 'sheet' | 'draft'>): boolean {
  const other = parseKeptMeal(value)
  return other !== null && other.at === kept.at && other.sheet === kept.sheet && other.draft.id === kept.draft.id
}

/** The sheet a stored kept meal belongs to, if it is one and says. */
export function keptSheet(value: unknown): string | undefined {
  return isRecord(value) && isText(value.sheet) ? value.sheet : undefined
}

/** The photo id a stored value keeps, if it is a kept meal that has one. */
export function keptShotId(value: unknown): string | undefined {
  return isRecord(value) && isText(value.shotId) ? value.shotId : undefined
}
