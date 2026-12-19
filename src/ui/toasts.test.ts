import { describe, expect, it } from 'vitest'
import { MAX_TOASTS, withToast } from './toasts'

type Item = { id: number; message: string; key?: string }

const add = (list: readonly Item[], ...items: Item[]) => items.reduce<Item[]>((acc, item) => withToast(acc, item), [...list])

describe('withToast', () => {
  it('keeps the newest three', () => {
    const list = add([], { id: 1, message: 'a' }, { id: 2, message: 'b' }, { id: 3, message: 'c' }, { id: 4, message: 'd' })
    expect(list.map((t) => t.id)).toEqual([2, 3, 4])
    expect(MAX_TOASTS).toBe(3)
  })

  it('never shows two toasts with the same key: the newer replaces the older', () => {
    // A held update offered again three times while meals are saved in between.
    const list = add(
      [],
      { id: 1, message: 'A new version of Ember is ready', key: 'update' },
      { id: 2, message: 'Saved to lunch' },
      { id: 3, message: 'A new version of Ember is ready', key: 'update' },
      { id: 4, message: 'Saved to dinner' },
      { id: 5, message: 'A new version of Ember is ready', key: 'update' },
    )
    expect(list.map((t) => t.message)).toEqual(['Saved to lunch', 'Saved to dinner', 'A new version of Ember is ready'])
    expect(list.filter((t) => t.key === 'update')).toHaveLength(1)
  })

  it('replaces the hold message with the next offer, and the offer with the hold message', () => {
    const held = add([], { id: 1, message: 'A new version of Ember is ready', key: 'update' }, { id: 2, message: 'Your workout is saved. Go back to Train, then update', key: 'update' })
    expect(held.map((t) => t.id)).toEqual([2])
    const offered = add(held, { id: 3, message: 'A new version of Ember is ready', key: 'update' })
    expect(offered.map((t) => t.id)).toEqual([3])
  })

  it('leaves toasts without a key alone, even with the same words', () => {
    const list = add([], { id: 1, message: 'Hidden for two weeks' }, { id: 2, message: 'Hidden for two weeks' })
    expect(list.map((t) => t.id)).toEqual([1, 2])
  })
})
