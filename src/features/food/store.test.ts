import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { exportBackup } from '@/lib/backup'
import { HOUR_MS } from '@/lib/dates'
import { db } from '@/lib/db'
import { photoRecord, photoStored, savePhoto } from '@/lib/images'
import { addWater, saveAsSavedFood, saveMeal } from '@/lib/queries'
import { setKv, updateAiProvider } from '@/lib/settings'
import type { FoodItem, PhotoRecord } from '@/lib/types'
import { KEPT_MEAL_KEY, type KeptMeal } from './logic/kept'
import {
  claimKeptMeal,
  declineKeptMeal,
  deleteSavedFood,
  deleteWater,
  discardPhotoIfUnused,
  dropKeptMeal,
  dropStaleKeptMeal,
  forgetKeptMeal,
  logSavedFood,
  putAwayMeal,
  readKeptMeal,
  restoreSavedFood,
  restoreWater,
  storedImage,
  undoNewMeal,
} from './store'

const item: FoodItem = { id: 'i1', name: 'Oats', quantity: 60, unit: 'g', grams: 60, nutrients: { kcal: 228, proteinG: 8, carbsG: 36, fatG: 4.2 }, source: 'search', confidence: 0.4 }

function photo(id: string): PhotoRecord {
  return { id, data: new ArrayBuffer(4), mime: 'image/jpeg', width: 2, height: 2, createdAt: 1 }
}

beforeEach(async () => {
  await Promise.all([db.meals.clear(), db.savedFoods.clear(), db.water.clear(), db.photos.clear(), db.kv.clear()])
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

describe('the meal kept while the page is hidden', () => {
  const now = Date.now()
  function kept(extra: Partial<KeptMeal> = {}): KeptMeal {
    return {
      v: 1,
      at: now,
      stack: ['editor'],
      draft: { id: 'm-kept', date: '2026-12-19', time: now, slot: 'lunch', title: 'Lunch before the gym', items: [item], questions: [], keepSaved: false, savedIds: [] },
      describe: '',
      note: '',
      correction: '',
      ...extra,
    }
  }
  const image = () => ({ blob: new Blob([new Uint8Array([255, 216, 255, 217])], { type: 'image/jpeg' }), width: 4, height: 3 })

  it('keeps one meal under one key and reads it back', async () => {
    await putAwayMeal(kept({ describe: 'first' }))
    await putAwayMeal(kept({ describe: 'second' }))
    expect(await db.kv.where('key').startsWith('food:').count()).toBe(1)
    expect((await readKeptMeal())?.describe).toBe('second')
  })

  it('writes the photo once, keeps it while the meal is kept, and hands it back whole', async () => {
    const shotId = await savePhoto(image())
    await putAwayMeal(kept({ stack: ['photo'], shotId }))
    expect(await discardPhotoIfUnused(shotId)).toBe(false)
    const back = await storedImage(shotId)
    expect(back).toMatchObject({ width: 4, height: 3 })
    expect(back?.blob.type).toBe('image/jpeg')
    expect(back?.blob.size).toBe(4)
    expect(await storedImage('gone')).toBeNull()
  })

  it('drops the photo of a kept meal that another one replaces', async () => {
    const first = await savePhoto(image())
    await putAwayMeal(kept({ shotId: first }))
    const second = await savePhoto(image())
    await putAwayMeal(kept({ shotId: second }))
    expect(await db.photos.get(first)).toBeUndefined()
    expect(await db.photos.get(second)).toBeDefined()
  })

  it('forgets the meal and its photo when it is cancelled', async () => {
    const shotId = await savePhoto(image())
    await putAwayMeal(kept({ shotId }))
    await dropKeptMeal()
    expect(await db.kv.get(KEPT_MEAL_KEY)).toBeUndefined()
    expect(await db.photos.get(shotId)).toBeUndefined()
    await dropKeptMeal()
  })

  it('keeps the photo when the meal was saved with it', async () => {
    const shotId = await savePhoto(image())
    await putAwayMeal(kept({ shotId }))
    await saveMeal({ id: 'm-kept', date: '2026-12-19', time: now, slot: 'lunch', title: 'Lunch', items: [item], photoId: shotId })
    await dropKeptMeal()
    expect(await db.kv.get(KEPT_MEAL_KEY)).toBeUndefined()
    expect(await db.photos.get(shotId)).toBeDefined()
  })

  it('does not offer a new meal that is in the diary already, or one it cannot read', async () => {
    await putAwayMeal(kept())
    await saveMeal({ id: 'm-kept', date: '2026-12-19', time: now, slot: 'lunch', title: 'Lunch', items: [item] })
    expect(await readKeptMeal()).toBeNull()
    expect(await db.kv.get(KEPT_MEAL_KEY)).toBeUndefined()

    await setKv(KEPT_MEAL_KEY, { v: 1, at: now, draft: 'damaged' })
    expect(await readKeptMeal()).toBeNull()
    expect(await db.kv.get(KEPT_MEAL_KEY)).toBeUndefined()
  })

  it('drops an abandoned meal and its photo when the app starts more than 12 hours later', async () => {
    const shotId = await savePhoto(image())
    await putAwayMeal(kept({ shotId }))
    await dropStaleKeptMeal(now + HOUR_MS)
    expect(await db.kv.get(KEPT_MEAL_KEY)).toBeDefined()
    await dropStaleKeptMeal(now + 13 * HOUR_MS)
    expect(await db.kv.get(KEPT_MEAL_KEY)).toBeUndefined()
    expect(await db.photos.get(shotId)).toBeUndefined()
  })

  describe('with Ember open in two tabs', () => {
    const keptRow = async () => (await db.kv.get(KEPT_MEAL_KEY))?.value as KeptMeal | undefined

    it('stores the photo with the meal in one write, and uses the stored copy again while it is there', async () => {
      const first = await photoRecord(image())
      const id = await putAwayMeal(kept({ sheet: 'A', stack: ['photo'] }), { record: first })
      expect(id).toBe(first.id)
      expect((await keptRow())?.shotId).toBe(first.id)
      // Hidden again with the same picture: the copy is used again, nothing new is written.
      const again = await photoRecord(image())
      expect(await putAwayMeal(kept({ sheet: 'A', stack: ['photo'] }), { reuse: first.id, record: again })).toBe(first.id)
      expect(await photoStored(again.id)).toBe(false)
      expect(await db.photos.count()).toBe(1)
    })

    it('stores the picture again when another tab dropped the copy', async () => {
      const first = await photoRecord(image())
      await putAwayMeal(kept({ sheet: 'A', stack: ['photo'] }), { record: first })
      // Tab B: "Start over" on the offer drops the meal and its photo.
      const offered = await readKeptMeal()
      if (!offered) throw new Error('nothing offered')
      await declineKeptMeal(offered)
      expect(await photoStored(first.id)).toBe(false)
      // Tab A is hidden again: its copy is gone, so the picture it still holds is stored again.
      const second = await photoRecord(image())
      expect(await putAwayMeal(kept({ sheet: 'A', stack: ['photo'] }), { reuse: first.id, record: second })).toBe(second.id)
      expect(await photoStored(second.id)).toBe(true)
      expect((await keptRow())?.shotId).toBe(second.id)
    })

    it('closing one sheet leaves the meal the other sheet put away, with its photo', async () => {
      const a = await photoRecord(image())
      await putAwayMeal(kept({ sheet: 'A', draft: { ...kept().draft, id: 'm-a' } }), { record: a })
      const b = await photoRecord(image())
      await putAwayMeal(kept({ sheet: 'B', draft: { ...kept().draft, id: 'm-b' } }), { record: b })
      // A saves its meal with the picture stored again, then closes: B's meal and photo stay.
      await saveMeal({ id: 'm-a', date: '2026-12-19', time: now, slot: 'lunch', title: 'A', items: [item], photoId: await savePhoto(image()) })
      await forgetKeptMeal('A', a.id)
      expect((await keptRow())?.sheet).toBe('B')
      expect(await photoStored(b.id)).toBe(true)
      // B saves with its stored copy and closes: the kept meal goes, the photo stays with the meal.
      await saveMeal({ id: 'm-b', date: '2026-12-19', time: now, slot: 'lunch', title: 'B', items: [item], photoId: b.id })
      await forgetKeptMeal('B', b.id)
      expect(await keptRow()).toBeUndefined()
      expect(await photoStored(b.id)).toBe(true)
      const meals = await db.meals.toArray()
      for (const meal of meals) expect(await photoStored(meal.photoId), meal.id).toBe(true)
    })

    it('a cancelled sheet takes its own copy of the picture with it, but not one a kept meal still shows', async () => {
      const a = await photoRecord(image())
      await putAwayMeal(kept({ sheet: 'A' }), { record: a })
      await forgetKeptMeal('A', a.id)
      expect(await keptRow()).toBeUndefined()
      expect(await photoStored(a.id)).toBe(false)
      // B took A's meal up again (Continue); A, still open in its tab, is then cancelled.
      const shared = await photoRecord(image())
      await putAwayMeal(kept({ sheet: 'A' }), { record: shared })
      const offered = await readKeptMeal()
      if (!offered) throw new Error('nothing offered')
      await claimKeptMeal(offered, 'B')
      await forgetKeptMeal('A', shared.id)
      expect((await keptRow())?.sheet).toBe('B')
      expect(await photoStored(shared.id)).toBe(true)
      await forgetKeptMeal('B', shared.id)
      expect(await keptRow()).toBeUndefined()
      expect(await photoStored(shared.id)).toBe(false)
    })

    it('Start over and Continue act only on the meal that was offered', async () => {
      await putAwayMeal(kept({ sheet: 'A', at: now - 1000 }))
      const offered = await readKeptMeal()
      if (!offered) throw new Error('nothing offered')
      // Another sheet puts a newer meal away before the answer.
      await putAwayMeal(kept({ sheet: 'C', describe: 'newer' }))
      await claimKeptMeal(offered, 'B')
      await declineKeptMeal(offered)
      expect(await keptRow()).toMatchObject({ sheet: 'C', describe: 'newer' })
    })

    it('keeps the meal without its photo when the photo cannot be stored', async () => {
      const put = vi.spyOn(db.photos, 'put').mockRejectedValueOnce(Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' }))
      try {
        const id = await putAwayMeal(kept({ sheet: 'A', stack: ['editor'] }), { record: await photoRecord(image()) })
        expect(id).toBeUndefined()
      } finally {
        put.mockRestore()
      }
      const back = await readKeptMeal()
      expect(back).toMatchObject({ sheet: 'A', draft: { title: 'Lunch before the gym', items: [item], slot: 'lunch' } })
      expect(back?.shotId).toBeUndefined()
      expect(await db.photos.count()).toBe(0)
    })
  })

  it('goes into a backup only alongside the meals, and the backup still leaves out keys and caches', async () => {
    const shotId = await savePhoto(image())
    await putAwayMeal(kept({ shotId }))
    await saveMeal({ id: 'm1', date: '2026-12-19', time: now, slot: 'lunch', title: 'A', items: [item] })
    await updateAiProvider('gemini', { apiKey: 'AIza-not-a-real-key-for-this-test' })
    await setKv('ai:check:gemini', { ok: true })
    await setKv('band:log:1', ['frame'])

    const backup = JSON.parse(await (await exportBackup(now)).text()) as { tables: { meals: { id: string }[]; photos: { id: string }[]; kv: { key: string; value: unknown }[] } }
    const keys = backup.tables.kv.map((row) => row.key)
    expect(backup.tables.meals.map((meal) => meal.id)).toEqual(['m1'])
    expect(keys).toContain(KEPT_MEAL_KEY)
    expect(backup.tables.photos.map((row) => row.id)).toContain(shotId)
    expect(keys.some((key) => key.startsWith('ai:') || key.startsWith('band:log:'))).toBe(false)
    expect(JSON.stringify(backup)).not.toContain('AIza-not-a-real-key-for-this-test')
  })
})
