/**
 * The meal being built or edited, held in component state until it is saved.
 * Everything here is pure: the reducer, turning a draft into a stored meal,
 * and folding an AI correction back into what the person already has.
 */
import type { MealEstimate } from '@/ai'
import { roundNutrients, scaleNutrients } from '@/lib/nutrients'
import type { AiProviderId, FoodItem, ISODate, MealEntry, MealSlot } from '@/lib/types'
import { atDayTime, timeOfDay } from './day'

export interface DraftAi {
  provider: string
  model: string
  assumptions: string[]
}

export interface MealDraft {
  id: string
  /** The stored meal this draft edits; absent for a new meal. */
  existing?: MealEntry
  date: ISODate
  /** When it was eaten, epoch ms; always on `date`. */
  time: number
  slot: MealSlot
  /** What the person or the AI called the meal; empty means "name it after its items". */
  title: string
  /** The title the AI gave, so a later correction may rename the meal only if the person has not. */
  aiTitle?: string
  items: FoodItem[]
  photoId?: string
  note?: string
  ai?: DraftAi
  /** The model's open questions about the current estimate. */
  questions: string[]
  keepSaved: boolean
  /** Saved meals whose items were added, so their use count can be raised on save. */
  savedIds: string[]
}

export type DraftAction =
  | { type: 'title'; title: string }
  | { type: 'slot'; slot: MealSlot }
  | { type: 'date'; date: ISODate }
  | { type: 'timeOfDay'; hours: number; minutes: number }
  | { type: 'addItems'; items: FoodItem[]; savedId?: string; title?: string; photoId?: string }
  | { type: 'replaceItem'; item: FoodItem }
  | { type: 'removeItem'; id: string }
  | { type: 'insertItem'; item: FoodItem; index: number }
  | { type: 'estimate'; estimate: MealEstimate }
  | { type: 'refined'; estimate: MealEstimate }
  | { type: 'keepSaved'; on: boolean }
  | { type: 'restore'; draft: MealDraft }

const TITLE_MAX = 80
const AI_SOURCES: readonly FoodItem['source'][] = ['ai-photo', 'ai-text']
const PROVIDERS: readonly AiProviderId[] = ['gemini', 'groq', 'openrouter', 'custom']

/** An empty draft for a new meal. */
export function newDraft(init: { id: string; date: ISODate; time: number; slot: MealSlot }): MealDraft {
  return { id: init.id, date: init.date, time: init.time, slot: init.slot, title: '', items: [], questions: [], keepSaved: false, savedIds: [] }
}

/** A draft that edits a stored meal. The stored record is kept so the edit can be undone. */
export function draftFromMeal(meal: MealEntry): MealDraft {
  const draft: MealDraft = {
    id: meal.id,
    existing: meal,
    date: meal.date,
    time: meal.time,
    slot: meal.slot,
    title: meal.title,
    items: structuredClone(meal.items),
    questions: [],
    keepSaved: false,
    savedIds: [],
  }
  if (meal.photoId) draft.photoId = meal.photoId
  if (meal.note) draft.note = meal.note
  if (meal.ai) draft.ai = { provider: meal.ai.provider, model: meal.ai.model, assumptions: [...(meal.ai.assumptions ?? [])] }
  return draft
}

/** A title made from the first few item names: "Eggs, sourdough toast, butter". Empty when nothing is named. */
export function autoTitle(items: readonly FoodItem[]): string {
  const names = items.map((item) => item.name.trim()).filter((name) => name !== '')
  return names.slice(0, 3).join(', ').slice(0, TITLE_MAX)
}

/** The title the meal will be saved with. */
export function effectiveTitle(draft: Pick<MealDraft, 'title' | 'items'>): string {
  return draft.title.trim().slice(0, TITLE_MAX) || autoTitle(draft.items) || 'Meal'
}

/** An item with numbers but no name: saving would leave it out, so it has to be named or removed first. */
export function needsName(item: FoodItem): boolean {
  if (item.name.trim() !== '') return false
  const n = item.nutrients
  return n.kcal > 0 || n.proteinG > 0 || n.carbsG > 0 || n.fatG > 0
}

/** Saving needs at least one item with a name, and a name on every item that has numbers. */
export function canSave(draft: Pick<MealDraft, 'items'>): boolean {
  return draft.items.some((item) => item.name.trim() !== '') && !draft.items.some(needsName)
}

/** True for items an AI estimated and nobody has corrected since. */
export function needsCheck(item: FoodItem): boolean {
  return item.confidence !== undefined && item.confidence < 0.5
}

function isAiItem(item: FoodItem): boolean {
  return AI_SOURCES.includes(item.source)
}

function content(draft: MealDraft): string {
  return JSON.stringify([draft.date, draft.time, draft.slot, draft.title.trim(), draft.items, draft.keepSaved, draft.photoId ?? null])
}

/** Whether the draft differs from where it started in anything that would be saved. */
export function isDirty(draft: MealDraft, initial: MealDraft): boolean {
  return content(draft) !== content(initial)
}

export type MealInput = Omit<MealEntry, 'totals' | 'createdAt' | 'updatedAt'> & { createdAt?: number }

/**
 * What to hand to saveMeal: named items only, names trimmed, and the AI note
 * kept only while the meal still holds something an AI estimated.
 */
export function toMealInput(draft: MealDraft): MealInput {
  const items = draft.items.filter((item) => item.name.trim() !== '').map((item) => ({ ...item, name: item.name.trim() }))
  const meal: MealInput = { id: draft.id, date: draft.date, time: draft.time, slot: draft.slot, title: effectiveTitle({ title: draft.title, items }), items }
  if (draft.photoId) meal.photoId = draft.photoId
  if (draft.note) meal.note = draft.note
  if (draft.ai && items.some(isAiItem)) meal.ai = { provider: draft.ai.provider, model: draft.ai.model, ...(draft.ai.assumptions.length > 0 ? { assumptions: draft.ai.assumptions } : {}) }
  if (draft.existing) meal.createdAt = draft.existing.createdAt
  return meal
}

/** The draft as the estimate a correction starts from: what the person sees now, not what the AI first said. */
export function estimateFromDraft(draft: MealDraft): MealEstimate {
  const items = draft.items.filter((item) => item.name.trim() !== '')
  const total = items.reduce((sum, item) => sum + item.nutrients.kcal, 0)
  const weighted = items.reduce((sum, item) => sum + (item.confidence ?? 1) * item.nutrients.kcal, 0)
  const provider = PROVIDERS.find((id) => id === draft.ai?.provider) ?? 'gemini'
  return {
    title: effectiveTitle({ title: draft.title, items }),
    items,
    assumptions: draft.ai?.assumptions ?? [],
    questions: draft.questions,
    confidence: total > 0 ? Math.min(1, Math.max(0, weighted / total)) : 0.5,
    notFood: false,
    provider,
    model: draft.ai?.model ?? '',
  }
}

function withEstimate(draft: MealDraft, estimate: MealEstimate, items: FoodItem[]): MealDraft {
  const title = estimate.title.trim().slice(0, TITLE_MAX)
  const rename = title !== '' && (draft.title.trim() === '' || draft.title === draft.aiTitle)
  return {
    ...draft,
    items,
    title: rename ? title : draft.title,
    ...(rename ? { aiTitle: title } : {}),
    ai: { provider: estimate.provider, model: estimate.model, assumptions: [...estimate.assumptions] },
    questions: [...estimate.questions],
  }
}

/**
 * Fold a corrected estimate into the draft. The corrected list replaces the
 * old one, so an item the correction removed is gone. Two things are
 * protected: an item that came from a label, a barcode, the food table or a
 * saved meal keeps its brand and barcode, and when only its amount changed its
 * nutrients are recomputed from its own per-100 g values rather than taken
 * from the model. A correction that comes back with nothing leaves the draft
 * as it was (the same object is returned).
 */
export function mergeRefined(draft: MealDraft, refined: MealEstimate): MealDraft {
  if (refined.notFood || refined.items.length === 0) return draft
  const before = new Map(draft.items.map((item) => [item.id, item]))
  const items = refined.items.map((item): FoodItem => {
    const old = before.get(item.id)
    if (!old || isAiItem(old)) return item
    // Untouched by the correction: exactly as it was, not recomputed.
    if (JSON.stringify(item) === JSON.stringify(old)) return old
    const next: FoodItem = { ...item, source: old.source }
    if (old.brand) next.brand = old.brand
    if (old.barcode) next.barcode = old.barcode
    const grams = item.grams
    if (old.per100g && grams !== undefined && Number.isFinite(grams) && grams > 0) {
      next.per100g = old.per100g
      next.nutrients = roundNutrients(scaleNutrients(old.per100g, grams / 100))
    }
    return next
  })
  // Lines without a name were not sent with the correction, so it cannot have removed them.
  const unsent = draft.items.filter((item) => item.name.trim() === '')
  return withEstimate(draft, refined, [...items, ...unsent])
}

/** Apply one change to the draft. */
export function draftReducer(draft: MealDraft, action: DraftAction): MealDraft {
  switch (action.type) {
    case 'title':
      return { ...draft, title: action.title.slice(0, TITLE_MAX) }
    case 'slot':
      return { ...draft, slot: action.slot }
    case 'date': {
      const { hours, minutes } = timeOfDay(draft.time)
      return { ...draft, date: action.date, time: atDayTime(action.date, hours, minutes) }
    }
    case 'timeOfDay':
      return { ...draft, time: atDayTime(draft.date, action.hours, action.minutes) }
    case 'addItems': {
      const next: MealDraft = { ...draft, items: [...draft.items, ...action.items] }
      if (action.savedId && !draft.savedIds.includes(action.savedId)) next.savedIds = [...draft.savedIds, action.savedId]
      if (action.title && draft.title.trim() === '' && draft.items.length === 0) next.title = action.title.slice(0, TITLE_MAX)
      if (action.photoId && !draft.photoId) next.photoId = action.photoId
      return next
    }
    case 'replaceItem':
      return { ...draft, items: draft.items.map((item) => (item.id === action.item.id ? action.item : item)) }
    case 'removeItem':
      return { ...draft, items: draft.items.filter((item) => item.id !== action.id) }
    case 'insertItem': {
      if (draft.items.some((item) => item.id === action.item.id)) return draft
      const index = Math.min(Math.max(0, Math.floor(action.index)), draft.items.length)
      return { ...draft, items: [...draft.items.slice(0, index), action.item, ...draft.items.slice(index)] }
    }
    case 'estimate':
      return withEstimate(draft, action.estimate, [...draft.items, ...action.estimate.items])
    case 'refined':
      return mergeRefined(draft, action.estimate)
    case 'keepSaved':
      return { ...draft, keepSaved: action.on }
    case 'restore':
      return action.draft
  }
}
