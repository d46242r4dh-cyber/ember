import { describe, expect, it } from 'vitest'
import { formatTime, HOUR_MS, MINUTE_MS } from '@/lib/dates'
import type { FoodItem } from '@/lib/types'
import { isSameKept, keptChoice, keptSheet, keptStack, offerLine, parseKeptMeal, type KeptMeal, type SheetState } from './kept'

const NOW = new Date(2026, 11, 19, 19, 50).getTime()
const AT = new Date(2026, 11, 19, 19, 42).getTime()

const banana: FoodItem = { id: 'i1', name: 'Banana', quantity: 120, unit: 'g', grams: 120, nutrients: { kcal: 107, proteinG: 1.3, carbsG: 27, fatG: 0.4 }, per100g: { kcal: 89, proteinG: 1.1, carbsG: 22.8, fatG: 0.3 }, source: 'search' }

function kept(extra: Partial<KeptMeal> = {}): KeptMeal {
  return {
    v: 1,
    at: AT,
    stack: ['editor'],
    draft: { id: 'm1', date: '2026-12-19', time: AT, slot: 'dinner', title: 'Lunch before the gym', items: [banana], questions: [], keepSaved: false, savedIds: [] },
    describe: '',
    note: '',
    correction: '',
    ...extra,
  }
}

const sheet = (extra: Partial<SheetState>): SheetState => ({ stack: ['editor'], editing: false, dirty: false, shot: false, describe: '', correction: '', ...extra })

describe('what a hidden meal sheet keeps', () => {
  it('keeps nothing when nothing was typed or picked', () => {
    expect(keptStack(sheet({ stack: ['search'] }))).toBeNull()
    expect(keptStack(sheet({ stack: ['describe'], describe: '   ' }))).toBeNull()
    expect(keptStack(sheet({ stack: ['editor'], editing: true }))).toBeNull()
  })

  it('comes back to the step that holds the work', () => {
    expect(keptStack(sheet({ stack: ['editor'], dirty: true }))).toEqual(['editor'])
    expect(keptStack(sheet({ stack: ['describe'], describe: 'Two eggs on toast' }))).toEqual(['describe'])
    expect(keptStack(sheet({ stack: ['photo'], shot: true }))).toEqual(['photo'])
    // A second photo picked from the editor comes back on top of the meal it adds to.
    expect(keptStack(sheet({ stack: ['editor', 'photo'], dirty: true, shot: true }))).toEqual(['editor', 'photo'])
    // Half way through a search the meal so far comes back in the editor.
    expect(keptStack(sheet({ stack: ['editor', 'search', 'amount'], dirty: true }))).toEqual(['editor'])
    // An edit with only a correction typed is still worth keeping.
    expect(keptStack(sheet({ stack: ['editor'], editing: true, correction: 'It was a small bowl' }))).toEqual(['editor'])
  })
})

describe('offering a kept meal back', () => {
  it('offers a new meal in the next new meal sheet within 12 hours', () => {
    expect(keptChoice(kept(), {}, NOW)).toBe('offer')
    expect(keptChoice(kept(), {}, AT + 12 * HOUR_MS)).toBe('offer')
  })

  it('drops it once it is older than 12 hours, or dated ahead of the clock', () => {
    expect(keptChoice(kept(), {}, AT + 12 * HOUR_MS + 1)).toBe('drop')
    expect(keptChoice(kept({ at: NOW + 2 * MINUTE_MS }), {}, NOW)).toBe('drop')
  })

  it('leaves a new meal alone in a sheet that edits a meal', () => {
    expect(keptChoice(kept(), { editId: 'm9', stored: { updatedAt: 1 } }, NOW)).toBe('leave')
  })

  it('offers changes back only for the same meal, unchanged since', () => {
    const edit = kept({ edit: { id: 'm1', updatedAt: 500 } })
    expect(keptChoice(edit, { editId: 'm1', stored: { updatedAt: 500 } }, NOW)).toBe('offer')
    expect(keptChoice(edit, { editId: 'm1', stored: { updatedAt: 900 } }, NOW)).toBe('drop')
    expect(keptChoice(edit, { editId: 'm1', stored: null }, NOW)).toBe('drop')
    expect(keptChoice(edit, { editId: 'm1', stored: undefined }, NOW)).toBe('leave')
    expect(keptChoice(edit, { editId: 'm2', stored: { updatedAt: 500 } }, NOW)).toBe('leave')
    expect(keptChoice(edit, {}, NOW)).toBe('leave')
  })

  it('asks in one line, with the time it was put away', () => {
    expect(offerLine(kept(), NOW)).toBe(`Pick up the meal you were logging at ${formatTime(AT)}?`)
    expect(offerLine(kept(), AT + 8 * HOUR_MS)).toBe(`Pick up the meal you were logging yesterday at ${formatTime(AT)}?`)
    expect(offerLine(kept({ edit: { id: 'm1', updatedAt: 1 } }), NOW)).toBe(`Pick up the changes you were making at ${formatTime(AT)}?`)
  })
})

describe('reading a kept meal back', () => {
  it('reads back what was written', () => {
    const value = kept({ stack: ['editor', 'photo'], shotId: 'p1', note: 'Half eaten', edit: { id: 'm1', updatedAt: 5 }, sheet: 's1' })
    expect(parseKeptMeal(JSON.parse(JSON.stringify(value)))).toEqual(value)
    // Kept by the version before sheets marked what they put away: still read.
    expect(parseKeptMeal(kept())).toEqual(kept())
  })

  it('tells which sheet a kept meal belongs to, and whether it is still the one offered', () => {
    const offered = kept({ sheet: 's1' })
    expect(keptSheet(offered)).toBe('s1')
    expect(keptSheet(kept())).toBeUndefined()
    expect(keptSheet('food')).toBeUndefined()
    expect(isSameKept(JSON.parse(JSON.stringify(offered)), offered)).toBe(true)
    expect(isSameKept(kept({ sheet: 's2' }), offered)).toBe(false)
    expect(isSameKept(kept({ sheet: 's1', at: offered.at + 1 }), offered)).toBe(false)
    expect(isSameKept(kept({ sheet: 's1', draft: { ...offered.draft, id: 'other' } }), offered)).toBe(false)
    expect(isSameKept(null, offered)).toBe(false)
  })

  it('refuses anything that is not a kept meal', () => {
    expect(parseKeptMeal(null)).toBeNull()
    expect(parseKeptMeal('food')).toBeNull()
    expect(parseKeptMeal({ ...kept(), v: 2 })).toBeNull()
    expect(parseKeptMeal({ ...kept(), stack: [] })).toBeNull()
    expect(parseKeptMeal({ ...kept(), stack: ['amount'] })).toBeNull()
    expect(parseKeptMeal({ ...kept(), draft: { ...kept().draft, date: '19/12/2026' } })).toBeNull()
    expect(parseKeptMeal({ ...kept(), draft: { ...kept().draft, items: [{ id: 'x', name: 'Bread' }] } })).toBeNull()
    expect(parseKeptMeal({ ...kept(), shotId: 4 })).toBeNull()
    expect(parseKeptMeal({ ...kept(), edit: { id: 'm1' } })).toBeNull()
    expect(parseKeptMeal({ ...kept(), sheet: 7 })).toBeNull()
  })
})
