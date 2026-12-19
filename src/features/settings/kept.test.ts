import { afterEach, describe, expect, it } from 'vitest'
import { updateStep } from '@/app/updates'
import { unfinishedWork } from '@/app/work'
import { forgetAllChanges, forgetChanges, hasKeptChanges, keepChanges, keptChanges, rebaseKept } from './kept'

interface GoalForm {
  proteinG: number | null
}

afterEach(() => {
  forgetChanges('goal')
  forgetChanges('profile')
})

describe('kept changes in Settings', () => {
  it('keeps a section’s unsaved changes until they are saved or discarded', () => {
    expect(hasKeptChanges('goal')).toBe(false)
    expect(keptChanges<GoalForm>('goal')).toBeUndefined()

    keepChanges('goal', 'Goal and plan', { proteinG: 222 })
    expect(hasKeptChanges('goal')).toBe(true)
    expect(keptChanges<GoalForm>('goal')).toEqual({ proteinG: 222 })

    forgetChanges('goal')
    expect(hasKeptChanges('goal')).toBe(false)
    expect(keptChanges<GoalForm>('goal')).toBeUndefined()
  })

  it('replaces what was kept with the latest change, as one piece of unfinished work', () => {
    keepChanges('goal', 'Goal and plan', { proteinG: 150 })
    keepChanges('goal', 'Goal and plan', { proteinG: 222 })
    expect(keptChanges<GoalForm>('goal')).toEqual({ proteinG: 222 })
    expect(unfinishedWork()).toEqual([{ kind: 'settings', where: 'Goal and plan' }])
  })

  it('keeps each section apart', () => {
    keepChanges('goal', 'Goal and plan', { proteinG: 222 })
    keepChanges('profile', 'Profile', { name: 'Sam' })
    forgetChanges('profile')
    expect(keptChanges<GoalForm>('goal')).toEqual({ proteinG: 222 })
    expect(hasKeptChanges('profile')).toBe(false)
    expect(unfinishedWork()).toEqual([{ kind: 'settings', where: 'Goal and plan' }])
  })

  it('holds an update while changes are kept, and lets it through once they are gone', () => {
    keepChanges('goal', 'Goal and plan', { proteinG: 222 })
    expect(updateStep('tap', { work: unfinishedWork(), waiting: true, takenOver: false })).toBe('hold')
    forgetChanges('goal')
    expect(unfinishedWork()).toEqual([])
    expect(updateStep('tap', { work: unfinishedWork(), waiting: true, takenOver: false })).toBe('activate')
  })

  it('forgets every section at once when the data is erased or replaced, and stops holding updates', () => {
    keepChanges('goal', 'Goal and plan', { proteinG: 222 })
    keepChanges('profile', 'Profile', { name: 'Sam' })
    expect(updateStep('tap', { work: unfinishedWork(), waiting: true, takenOver: false })).toBe('hold')
    forgetAllChanges()
    expect(hasKeptChanges('goal')).toBe(false)
    expect(hasKeptChanges('profile')).toBe(false)
    expect(keptChanges<GoalForm>('goal')).toBeUndefined()
    expect(unfinishedWork()).toEqual([])
    expect(updateStep('tap', { work: unfinishedWork(), waiting: true, takenOver: false })).toBe('activate')
    // A section changed after that is kept again as usual.
    keepChanges('goal', 'Goal and plan', { proteinG: 150 })
    expect(unfinishedWork()).toEqual([{ kind: 'settings', where: 'Goal and plan' }])
    forgetAllChanges()
    forgetAllChanges()
    expect(unfinishedWork()).toEqual([])
  })

  it('does nothing when there is nothing to forget', () => {
    forgetChanges('goal')
    forgetChanges('goal')
    expect(unfinishedWork()).toEqual([])
  })
})

describe('rebaseKept: kept changes over what is saved now', () => {
  type Plan = { goal: 'lose' | 'maintain'; rateKg: number; activity: 'light' | 'moderate'; proteinG: number | null }
  // What was saved when tab A began changing Goal and plan.
  const base: Plan = { goal: 'lose', rateKg: 0.5, activity: 'light', proteinG: null }

  it('takes only what the person changed, over a plan saved since in another tab', () => {
    // Tab A changed only the activity level and left by a swipe back; tab B then saved Maintain.
    const tabB: Plan = { goal: 'maintain', rateKg: 0, activity: 'light', proteinG: null }
    expect(rebaseKept({ base, draft: { ...base, activity: 'moderate' } }, tabB)).toEqual({ goal: 'maintain', rateKg: 0, activity: 'moderate', proteinG: null })
  })

  it('keeps every change when nothing was saved in between', () => {
    const draft: Plan = { goal: 'maintain', rateKg: 0, activity: 'moderate', proteinG: 150 }
    expect(rebaseKept({ base, draft }, base)).toEqual(draft)
  })

  it('offers nothing when what was changed has been saved anyway', () => {
    const draft: Plan = { ...base, proteinG: 150 }
    expect(rebaseKept({ base, draft }, { ...base, proteinG: 150 })).toBeNull()
    // Or when nothing was changed at all.
    expect(rebaseKept({ base, draft: base }, { ...base, goal: 'maintain', rateKg: 0 })).toBeNull()
  })

  it('keeps a change the person made even where the other tab changed the same field', () => {
    const draft: Plan = { ...base, proteinG: 150 }
    expect(rebaseKept({ base, draft }, { ...base, proteinG: 120 })).toEqual({ ...base, proteinG: 150 })
  })
})
