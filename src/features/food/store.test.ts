import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { addWater, saveAsSavedFood, saveMeal } from '@/lib/queries'
import type { FoodItem, PhotoRecord } from '@/lib/types'
import { deleteSavedFood, deleteWater, discardPhotoIfUnused, logSavedFood, restoreSavedFood, restoreWater, undoNewMeal } from './store'

const item: FoodItem = { id: 'i1', name: 'Oats', quantity: 60, unit: 'g', grams: 60, nutrients: { kcal: 228, proteinG: 8, carbsG: 36, fatG: 4.2 }, source: 'search', confidence: 0.4 }

function photo(id: string): PhotoRecord {
  return { id, data: new ArrayBuffer(4), mime: 'image/jpeg', width: 2, height: 2, createdAt: 1 }
}

beforeEach(async () => {
  await Promise.all([db.meals.clear(), db.savedFoods.clear(), db.water.clear(), db.photos.clear()])
})

describe('water', () => {
  it('removes an entry and puts it back unchanged', async () => {
    const entry = await addWater(250, '2026-12-19')
    expect(await deleteWater(entry.id)).toEqual(entry)
    expect(await db.water.count()).toBe(0)
    await restoreWater(entry)
    expect(await db.water.get(entry.id)).toEqual(entry)
  })

  it('returns nothing for an entry that is already gone', async () => {
    expect(await deleteWater('nope')).toBeUndefined()
  })
})

describe('saved meals', () => {
  it('removes a saved meal and puts it back unchanged', async () => {
    const saved = await saveAsSavedFood('Porridge', { items: [item] })
    expect(await deleteSavedFood(saved.id)).toEqual(saved)
    expect(await db.savedFoods.count()).toBe(0)
    await restoreSavedFood(saved)
    expect(await db.savedFoods.get(saved.id)).toEqual(saved)
  })

  it('logs a saved meal in one step and counts the use', async () => {
    await db.photos.put(photo('p1'))
    const saved = await saveAsSavedFood('Porridge', { items: [item], photoId: 'p1' })
    const meal = await logSavedFood(saved, { date: '2026-12-19', time: 1234, slot: 'breakfast' })
    expect(meal.title).toBe('Porridge')
    expect(meal.slot).toBe('breakfast')
    expect(meal.date).toBe('2026-12-19')
    expect(meal.totals.kcal).toBe(228)
    expect(meal.photoId).toBe('p1')
    expect(meal.items[0]?.id).not.toBe(item.id)
    expect(meal.items[0]?.source).toBe('saved')
    expect(meal.items[0]?.confidence).toBeUndefined()
    expect((await db.savedFoods.get(saved.id))?.uses).toBe(1)
    expect(await db.meals.get(meal.id)).toEqual(meal)
  })
})

describe('photos', () => {
  it('keeps a photo that a meal or a saved meal still shows', async () => {
    await db.photos.bulkPut([photo('p1'), photo('p2')])
    await saveMeal({ id: 'm1', date: '2026-12-19', time: 1, slot: 'lunch', title: 'A', items: [item], photoId: 'p1' })
    await saveAsSavedFood('B', { items: [item], photoId: 'p2' })
    expect(await discardPhotoIfUnused('p1')).toBe(false)
    expect(await discardPhotoIfUnused('p2')).toBe(false)
    expect(await db.photos.count()).toBe(2)
  })

  it('deletes a photo nothing refers to', async () => {
    await db.photos.put(photo('p1'))
    expect(await discardPhotoIfUnused('p1')).toBe(true)
    expect(await db.photos.count()).toBe(0)
    expect(await discardPhotoIfUnused(undefined)).toBe(false)
  })

  it('undoes a new meal together with its photo, but spares a shared photo', async () => {
    await db.photos.bulkPut([photo('p1'), photo('p2')])
    const own = await saveMeal({ id: 'm1', date: '2026-12-19', time: 1, slot: 'lunch', title: 'A', items: [item], photoId: 'p1' })
    await undoNewMeal(own)
    expect(await db.meals.count()).toBe(0)
    expect(await db.photos.get('p1')).toBeUndefined()

    const saved = await saveAsSavedFood('B', { items: [item], photoId: 'p2' })
    const logged = await logSavedFood(saved, { date: '2026-12-19', time: 1, slot: 'lunch' })
    await undoNewMeal(logged)
    expect(await db.meals.count()).toBe(0)
    expect(await db.photos.get('p2')).toBeDefined()
  })
})
