import { describe, expect, it } from 'vitest'
import type { MealEstimate } from '@/ai'
import { mealToWire, normalizeMeal } from '@/ai/tasks'
import { toISODate } from '@/lib/dates'
import type { FoodItem, MealEntry } from '@/lib/types'
import { blankItem, setItemNutrient, type CoreNutrient } from './amounts'
import { atDayTime, toTimeInput } from './day'
import {
  autoTitle,
  canSave,
  draftFromMeal,
  draftReducer,
  effectiveTitle,
  estimateFromDraft,
  isDirty,
  mergeRefined,
  needsCheck,
  needsName,
  newDraft,
  toMealInput,
  type MealDraft,
} from './draft'

function food(id: string, name: string, over: Partial<FoodItem> = {}): FoodItem {
  return { id, name, quantity: 1, unit: 'serving', nutrients: { kcal: 100, proteinG: 5, carbsG: 10, fatG: 4 }, source: 'manual', ...over }
}

function estimate(over: Partial<MealEstimate> = {}): MealEstimate {
  return {
    title: 'Eggs on toast',
    items: [
      food('e1', 'Scrambled eggs', { source: 'ai-photo', confidence: 0.8, grams: 120, quantity: 2, unit: 'egg', nutrients: { kcal: 180, proteinG: 12, carbsG: 2, fatG: 14 } }),
      food('e2', 'Sourdough toast', { source: 'ai-photo', confidence: 0.4, grams: 70, quantity: 2, unit: 'slice', nutrients: { kcal: 185, proteinG: 7, carbsG: 36, fatG: 1 } }),
    ],
    assumptions: ['Cooked in a teaspoon of butter'],
    questions: ['Was there butter on the toast?'],
    confidence: 0.6,
    notFood: false,
    provider: 'gemini',
    model: 'gemini-test',
    ...over,
  }
}

const start = (): MealDraft => newDraft({ id: 'm1', date: '2026-12-19', time: atDayTime('2026-12-19', 12, 40), slot: 'lunch' })

describe('titles and saving', () => {
  it('names a meal after its first items', () => {
    expect(autoTitle([food('a', 'Eggs'), food('b', ' Toast '), food('c', ''), food('d', 'Butter'), food('e', 'Jam')])).toBe('Eggs, Toast, Butter')
    expect(autoTitle([])).toBe('')
    expect(autoTitle([food('a', 'x'.repeat(200))])).toHaveLength(80)
  })

  it('prefers what the person typed', () => {
    expect(effectiveTitle({ title: '  Brunch ', items: [food('a', 'Eggs')] })).toBe('Brunch')
    expect(effectiveTitle({ title: ' ', items: [food('a', 'Eggs')] })).toBe('Eggs')
    expect(effectiveTitle({ title: '', items: [] })).toBe('Meal')
  })

  it('can be saved once one item has a name', () => {
    const blank = { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 }
    expect(canSave({ items: [] })).toBe(false)
    expect(canSave({ items: [food('a', '  ')] })).toBe(false)
    expect(canSave({ items: [food('a', '', { nutrients: blank }), food('b', 'Tea')] })).toBe(true)
  })

  it('will not save while an item with numbers has no name, since it would be left out', () => {
    const unnamed = food('a', ' ', { nutrients: { kcal: 150, proteinG: 0, carbsG: 0, fatG: 0 } })
    expect(needsName(unnamed)).toBe(true)
    expect(needsName(food('a', '', { nutrients: { kcal: 0, proteinG: 2, carbsG: 0, fatG: 0 } }))).toBe(true)
    expect(needsName(food('a', '', { nutrients: { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 } }))).toBe(false)
    expect(needsName(food('a', 'Toast'))).toBe(false)
    expect(canSave({ items: [food('b', 'Scrambled eggs'), unnamed] })).toBe(false)
    expect(canSave({ items: [food('b', 'Scrambled eggs'), { ...unnamed, name: 'Toast' }] })).toBe(true)
  })

  it('flags only unsure AI items', () => {
    expect(needsCheck(food('a', 'x', { confidence: 0.49 }))).toBe(true)
    expect(needsCheck(food('a', 'x', { confidence: 0.5 }))).toBe(false)
    expect(needsCheck(food('a', 'x'))).toBe(false)
  })

  it('builds the stored meal from named items only', () => {
    const draft = { ...start(), items: [food('a', ' Tea '), food('b', '')], note: 'n', photoId: 'p1' }
    const meal = toMealInput(draft)
    expect(meal).toEqual({ id: 'm1', date: '2026-12-19', time: draft.time, slot: 'lunch', title: 'Tea', items: [food('a', 'Tea')], photoId: 'p1', note: 'n' })
  })

  it('keeps the AI note only while an AI item remains', () => {
    const withAi = draftReducer(start(), { type: 'estimate', estimate: estimate() })
    expect(toMealInput(withAi).ai).toEqual({ provider: 'gemini', model: 'gemini-test', assumptions: ['Cooked in a teaspoon of butter'] })
    const swapped = { ...withAi, items: [food('a', 'Tea')] }
    expect(toMealInput(swapped).ai).toBeUndefined()
    const bare = draftReducer(start(), { type: 'estimate', estimate: estimate({ assumptions: [] }) })
    expect(toMealInput(bare).ai).toEqual({ provider: 'gemini', model: 'gemini-test' })
  })
})

describe('draftFromMeal', () => {
  const stored: MealEntry = {
    id: 'old',
    date: '2026-12-10',
    time: atDayTime('2026-12-10', 19, 0),
    slot: 'dinner',
    title: 'Curry',
    items: [food('a', 'Curry', { source: 'ai-text' })],
    totals: { kcal: 100, proteinG: 5, carbsG: 10, fatG: 4 },
    photoId: 'p9',
    ai: { provider: 'groq', model: 'llama' },
    createdAt: 111,
    updatedAt: 222,
  }

  it('copies the meal so edits do not touch the stored record', () => {
    const draft = draftFromMeal(stored)
    expect(draft.items).toEqual(stored.items)
    expect(draft.items[0]).not.toBe(stored.items[0])
    expect(draft.ai).toEqual({ provider: 'groq', model: 'llama', assumptions: [] })
    expect(draft.existing).toBe(stored)
    expect(isDirty(draft, draftFromMeal(stored))).toBe(false)
  })

  it('keeps the creation time and the photo when saved again', () => {
    const meal = toMealInput(draftFromMeal(stored))
    expect(meal.createdAt).toBe(111)
    expect(meal.photoId).toBe('p9')
    expect(meal.ai).toEqual({ provider: 'groq', model: 'llama' })
  })
})

describe('draftReducer', () => {
  it('edits the heading fields', () => {
    let draft = draftReducer(start(), { type: 'title', title: 'x'.repeat(100) })
    expect(draft.title).toHaveLength(80)
    draft = draftReducer(draft, { type: 'slot', slot: 'dinner' })
    expect(draft.slot).toBe('dinner')
    draft = draftReducer(draft, { type: 'keepSaved', on: true })
    expect(draft.keepSaved).toBe(true)
  })

  it('moves the day and keeps the clock time', () => {
    const draft = draftReducer(start(), { type: 'date', date: '2026-12-01' })
    expect(draft.date).toBe('2026-12-01')
    expect(toISODate(draft.time)).toBe('2026-12-01')
    expect(toTimeInput(draft.time)).toBe('12:40')
  })

  it('changes the clock time and stays on the day', () => {
    const draft = draftReducer(start(), { type: 'timeOfDay', hours: 7, minutes: 15 })
    expect(toISODate(draft.time)).toBe('2026-12-19')
    expect(toTimeInput(draft.time)).toBe('07:15')
  })

  it('adds, replaces, removes and puts back items', () => {
    let draft = draftReducer(start(), { type: 'addItems', items: [food('a', 'Tea'), food('b', 'Milk')] })
    draft = draftReducer(draft, { type: 'addItems', items: [food('c', 'Sugar')] })
    expect(draft.items.map((i) => i.id)).toEqual(['a', 'b', 'c'])
    draft = draftReducer(draft, { type: 'replaceItem', item: food('b', 'Oat milk') })
    expect(draft.items[1]?.name).toBe('Oat milk')
    const removed = draft.items[1]!
    draft = draftReducer(draft, { type: 'removeItem', id: 'b' })
    expect(draft.items.map((i) => i.id)).toEqual(['a', 'c'])
    draft = draftReducer(draft, { type: 'insertItem', item: removed, index: 1 })
    expect(draft.items.map((i) => i.id)).toEqual(['a', 'b', 'c'])
    expect(draftReducer(draft, { type: 'insertItem', item: removed, index: 0 })).toBe(draft)
    expect(draftReducer(draft, { type: 'insertItem', item: food('z', 'Z'), index: 99 }).items.at(-1)?.id).toBe('z')
  })

  it('remembers a saved meal that was added, once, and takes its name and photo for an empty draft', () => {
    let draft = draftReducer(start(), { type: 'addItems', items: [food('a', 'Oats')], savedId: 's1', title: 'Usual breakfast', photoId: 'p1' })
    expect(draft.title).toBe('Usual breakfast')
    expect(draft.photoId).toBe('p1')
    draft = draftReducer(draft, { type: 'addItems', items: [food('b', 'Oats')], savedId: 's1', title: 'Other', photoId: 'p2' })
    expect(draft.savedIds).toEqual(['s1'])
    expect(draft.title).toBe('Usual breakfast')
    expect(draft.photoId).toBe('p1')
  })

  it('takes a first estimate: items, title, assumptions and questions', () => {
    const draft = draftReducer(start(), { type: 'estimate', estimate: estimate() })
    expect(draft.items).toHaveLength(2)
    expect(draft.title).toBe('Eggs on toast')
    expect(draft.ai?.assumptions).toEqual(['Cooked in a teaspoon of butter'])
    expect(draft.questions).toEqual(['Was there butter on the toast?'])
  })

  it('does not rename a meal the person has named', () => {
    const named = draftReducer(start(), { type: 'title', title: 'My brunch' })
    expect(draftReducer(named, { type: 'estimate', estimate: estimate() }).title).toBe('My brunch')
  })

  it('restores an earlier draft whole', () => {
    const before = draftReducer(start(), { type: 'estimate', estimate: estimate() })
    const after = draftReducer(before, { type: 'removeItem', id: 'e1' })
    expect(draftReducer(after, { type: 'restore', draft: before })).toBe(before)
  })

  it('never changes the draft it was given', () => {
    const draft = draftReducer(start(), { type: 'addItems', items: [food('a', 'Tea')] })
    const frozen = JSON.stringify(draft)
    draftReducer(draft, { type: 'removeItem', id: 'a' })
    draftReducer(draft, { type: 'refined', estimate: estimate() })
    draftReducer(draft, { type: 'date', date: '2026-01-01' })
    expect(JSON.stringify(draft)).toBe(frozen)
  })
})

describe('isDirty', () => {
  it('notices changes that would be saved and ignores the rest', () => {
    const initial = start()
    expect(isDirty(initial, initial)).toBe(false)
    expect(isDirty(draftReducer(initial, { type: 'title', title: '  ' }), initial)).toBe(false)
    expect(isDirty(draftReducer(initial, { type: 'title', title: 'Soup' }), initial)).toBe(true)
    expect(isDirty(draftReducer(initial, { type: 'slot', slot: 'snack' }), initial)).toBe(true)
    expect(isDirty(draftReducer(initial, { type: 'addItems', items: [food('a', '')] }), initial)).toBe(true)
    expect(isDirty(draftReducer(initial, { type: 'keepSaved', on: true }), initial)).toBe(true)
  })
})

describe('mergeRefined', () => {
  const base = (): MealDraft => draftReducer(start(), { type: 'estimate', estimate: estimate() })

  it('swaps in the corrected items, assumptions and questions', () => {
    const refined = estimate({
      title: 'Three eggs on toast',
      items: [food('e1', 'Scrambled eggs', { source: 'ai-photo', confidence: 0.9, quantity: 3, unit: 'egg', grams: 180, nutrients: { kcal: 270, proteinG: 18, carbsG: 3, fatG: 21 } }), estimate().items[1]!],
      assumptions: ['Three eggs, no cheese'],
      questions: [],
      model: 'gemini-next',
    })
    const merged = mergeRefined(base(), refined)
    expect(merged.items.map((i) => i.id)).toEqual(['e1', 'e2'])
    expect(merged.items[0]?.nutrients.kcal).toBe(270)
    expect(merged.title).toBe('Three eggs on toast')
    expect(merged.ai).toEqual({ provider: 'gemini', model: 'gemini-next', assumptions: ['Three eggs, no cheese'] })
    expect(merged.questions).toEqual([])
  })

  it('renames only while the title is still the one the AI gave', () => {
    const renamed = draftReducer(base(), { type: 'title', title: 'Sunday breakfast' })
    expect(mergeRefined(renamed, estimate({ title: 'Other' })).title).toBe('Sunday breakfast')
    const twice = mergeRefined(mergeRefined(base(), estimate({ title: 'Second' })), estimate({ title: 'Third' }))
    expect(twice.title).toBe('Third')
  })

  it('drops what the correction removed and adds what it added', () => {
    const refined = estimate({ items: [estimate().items[0]!, food('new', 'Orange juice', { source: 'ai-photo', confidence: 0.7 })] })
    expect(mergeRefined(base(), refined).items.map((i) => i.name)).toEqual(['Scrambled eggs', 'Orange juice'])
  })

  it('keeps an item that has no name yet, which the correction was never sent', () => {
    const unnamed = food('u1', '', { nutrients: { kcal: 150, proteinG: 0, carbsG: 0, fatG: 0 } })
    const draft = draftReducer(base(), { type: 'addItems', items: [unnamed] })
    expect(mergeRefined(draft, estimate({ items: [estimate().items[0]!] })).items).toEqual([estimate().items[0], unnamed])
  })

  it('leaves the draft untouched when the correction comes back empty', () => {
    const draft = base()
    expect(mergeRefined(draft, estimate({ items: [] }))).toBe(draft)
    expect(mergeRefined(draft, estimate({ notFood: true }))).toBe(draft)
  })

  it('keeps label values exact when the model only changed the amount', () => {
    const yoghurt = food('y1', 'Greek yoghurt', {
      source: 'barcode',
      brand: 'Fage',
      barcode: '5201054017432',
      quantity: 150,
      unit: 'g',
      grams: 150,
      per100g: { kcal: 97, proteinG: 9, carbsG: 3.8, fatG: 5 },
      nutrients: { kcal: 146, proteinG: 13.5, carbsG: 5.7, fatG: 7.5 },
    })
    const draft = draftReducer(base(), { type: 'addItems', items: [yoghurt] })
    const guessed = food('y1', 'Greek yoghurt', { source: 'ai-photo', confidence: 0.6, quantity: 300, unit: 'g', grams: 300, nutrients: { kcal: 310, proteinG: 20, carbsG: 14, fatG: 18 } })
    const merged = mergeRefined(draft, estimate({ items: [...estimate().items, guessed] }))
    const kept = merged.items.find((i) => i.id === 'y1')
    expect(kept?.nutrients).toEqual({ kcal: 291, proteinG: 27, carbsG: 11.4, fatG: 15 })
    expect(kept?.per100g).toEqual(yoghurt.per100g)
    expect(kept?.source).toBe('barcode')
    expect(kept?.brand).toBe('Fage')
    expect(kept?.barcode).toBe('5201054017432')
    expect(kept?.quantity).toBe(300)
  })

  it('takes the model at its word for AI items and for items without a reference', () => {
    const manual = food('m1', 'Flat white')
    const draft = draftReducer(base(), { type: 'addItems', items: [manual] })
    const changed = food('m1', 'Flat white', { source: 'ai-photo', confidence: 0.5, nutrients: { kcal: 140, proteinG: 7, carbsG: 10, fatG: 8 } })
    const merged = mergeRefined(draft, estimate({ items: [...estimate().items, changed] }))
    expect(merged.items.find((i) => i.id === 'm1')?.nutrients.kcal).toBe(140)
    expect(merged.items.find((i) => i.id === 'm1')?.source).toBe('manual')
  })

  it('leaves an item the correction did not touch exactly as it was', () => {
    // Protein typed by hand over a search result: recomputing it from its own per-100 g values would give 18.9.
    const soup = food('s1', 'Lentil soup', { source: 'search', quantity: 450, unit: 'g', grams: 450, nutrients: { kcal: 380, proteinG: 19, carbsG: 50, fatG: 8 }, per100g: { kcal: 84.4, proteinG: 4.2, carbsG: 11.1, fatG: 1.8 } })
    const draft = draftReducer(base(), { type: 'addItems', items: [soup] })
    const merged = mergeRefined(draft, estimate({ items: [...estimate().items, structuredClone(soup)] }))
    expect(merged.items.find((i) => i.id === 's1')).toEqual(soup)
  })

  it('keeps what the person typed through a whole correction, down to a line with no calories', () => {
    const meta = { provider: 'gemini' as const, model: 'gemini-test' }
    const plate = {
      is_food: true,
      title: 'Scrambled eggs on sourdough',
      items: [
        { name: 'Scrambled eggs', quantity: 3, unit: 'piece', grams: 150, kcal: 290, protein_g: 19, carbs_g: 2, fat_g: 23, confidence: 0.7 },
        { name: 'Sourdough toast', quantity: 2, unit: 'slice', grams: 80, kcal: 198, protein_g: 7, carbs_g: 38, fat_g: 2, confidence: 0.85 },
        { name: 'Butter', quantity: 10, unit: 'g', grams: 10, kcal: 72, protein_g: 0.1, carbs_g: 0, fat_g: 8, confidence: 0.6 },
      ],
      assumptions: [],
      questions: ['Was the toast buttered?'],
    }
    const typed = (name: string, values: Partial<Record<CoreNutrient, number>>): FoodItem => {
      let item: FoodItem = { ...blankItem(), name }
      for (const [key, value] of Object.entries(values)) item = setItemNutrient(item, key as CoreNutrient, value)
      return item
    }
    let draft = draftReducer(start(), { type: 'estimate', estimate: normalizeMeal(plate, 'ai-photo', meta) })
    const eggs = draft.items.find((item) => item.name === 'Scrambled eggs')!
    draft = draftReducer(draft, { type: 'replaceItem', item: setItemNutrient(eggs, 'kcal', 380) })
    draft = draftReducer(draft, { type: 'addItems', items: [typed('Flat white', { kcal: 120, proteinG: 6 }), typed('Glass of white', { kcal: 130, carbsG: 4 }), typed('Hot sauce', { kcal: 0 })] })
    // "Was the toast buttered? No": the model sends everything back as it was, without the butter.
    const previous = estimateFromDraft(draft)
    const wire = mealToWire(previous) as { items: { name: string }[] }
    const answer = { ...wire, items: wire.items.filter((item) => item.name !== 'Butter'), questions: [] }
    const after = draftReducer(draft, { type: 'refined', estimate: normalizeMeal(JSON.parse(JSON.stringify(answer)), 'ai-photo', meta, previous) })
    expect(after.items.map((item) => [item.name, item.nutrients.kcal])).toEqual([
      ['Scrambled eggs', 380],
      ['Sourdough toast', 198],
      ['Flat white', 120],
      ['Glass of white', 130],
      ['Hot sauce', 0],
    ])
    expect(after.items.map((item) => item.id)).toEqual(draft.items.filter((item) => item.name !== 'Butter').map((item) => item.id))
  })

  it('never produces NaN from a broken mass', () => {
    const odd = food('y1', 'Yoghurt', { source: 'label', grams: 100, per100g: { kcal: 97, proteinG: 9, carbsG: 4, fatG: 5 } })
    const draft = draftReducer(start(), { type: 'addItems', items: [odd] })
    const merged = mergeRefined(draft, estimate({ items: [food('y1', 'Yoghurt', { grams: Number.NaN, nutrients: { kcal: 50, proteinG: 1, carbsG: 1, fatG: 1 } })] }))
    for (const value of Object.values(merged.items[0]!.nutrients)) expect(Number.isFinite(value)).toBe(true)
  })
})

describe('estimateFromDraft', () => {
  it('describes what the person sees now', () => {
    let draft = draftReducer(start(), { type: 'estimate', estimate: estimate() })
    draft = draftReducer(draft, { type: 'addItems', items: [food('x', ''), food('t', 'Tea', { nutrients: { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 } })] })
    const previous = estimateFromDraft(draft)
    expect(previous.items.map((i) => i.name)).toEqual(['Scrambled eggs', 'Sourdough toast', 'Tea'])
    expect(previous.title).toBe('Eggs on toast')
    expect(previous.provider).toBe('gemini')
    expect(previous.model).toBe('gemini-test')
    expect(previous.notFood).toBe(false)
    expect(previous.confidence).toBeGreaterThan(0)
    expect(previous.confidence).toBeLessThanOrEqual(1)
  })

  it('copes with a stored meal from an unknown provider and with no energy at all', () => {
    const draft: MealDraft = { ...start(), items: [food('t', 'Tea', { nutrients: { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 } })], ai: { provider: 'someone-else', model: 'm', assumptions: [] } }
    const previous = estimateFromDraft(draft)
    expect(previous.provider).toBe('gemini')
    expect(previous.confidence).toBe(0.5)
  })
})
