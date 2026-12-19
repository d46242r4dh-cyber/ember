/**
 * Writes the food screens need that src/lib/queries.ts does not offer yet:
 * removing water entries and saved meals (each with a way to put them back for
 * Undo), clearing out a photo once nothing refers to it, and the meal put away
 * when the page is hidden mid-log (logic/kept.ts). They belong in queries.ts;
 * until they move there, they live here and nowhere else.
 */
import { db } from '@/lib/db'
import { newId } from '@/lib/id'
import { deletePhoto, type PreparedImage } from '@/lib/images'
import { deleteMeal, saveMeal, touchSavedFood } from '@/lib/queries'
import type { ISODate, MealEntry, MealSlot, PhotoRecord, SavedFood, WaterEntry } from '@/lib/types'
import { copySavedItems } from './logic/amounts'
import { isFresh, isSameKept, KEPT_MEAL_KEY, keptSheet, keptShotId, parseKeptMeal, type KeptMeal } from './logic/kept'

/** Remove a water entry and return it so the caller can offer Undo. */
export async function deleteWater(id: string): Promise<WaterEntry | undefined> {
  const existing = await db.water.get(id)
  if (existing) await db.water.delete(id)
  return existing
}

export async function restoreWater(entry: WaterEntry): Promise<void> {
  await db.water.put(entry)
}

/** Remove a saved meal and return it so the caller can offer Undo. Its photo is left alone: logged meals may share it. */
export async function deleteSavedFood(id: string): Promise<SavedFood | undefined> {
  const existing = await db.savedFoods.get(id)
  if (existing) await db.savedFoods.delete(id)
  return existing
}

export async function restoreSavedFood(saved: SavedFood): Promise<void> {
  await db.savedFoods.put(saved)
}

/** Delete a stored photo unless a meal, a saved meal or the kept meal still shows it. Returns true when it was deleted. */
export async function discardPhotoIfUnused(photoId: string | undefined): Promise<boolean> {
  if (!photoId) return false
  const inMeals = await db.meals.filter((meal) => meal.photoId === photoId).count()
  const inSaved = await db.savedFoods.filter((saved) => saved.photoId === photoId).count()
  const kept = await db.kv.get(KEPT_MEAL_KEY)
  if (inMeals > 0 || inSaved > 0 || keptShotId(kept?.value) === photoId) return false
  await deletePhoto(photoId)
  return true
}

// ---------------------------------------------------------------- the kept meal

/**
 * The meal put away by an earlier meal sheet, when there is one that can still
 * be offered. One that cannot (damaged, or a new meal that was saved after all)
 * is dropped on the way.
 */
export async function readKeptMeal(): Promise<KeptMeal | null> {
  const row = await db.kv.get(KEPT_MEAL_KEY)
  if (!row) return null
  const kept = parseKeptMeal(row.value)
  // A new meal with the kept meal's id is already in the diary: the sheet saved it and closed before it could forget it.
  if (!kept || (!kept.edit && (await db.meals.get(kept.draft.id)))) {
    await dropKeptMeal()
    return null
  }
  return kept
}

/** Everything a change to the kept meal reads or writes, so that each change is one transaction. */
const keptTables = () => [db.kv, db.photos, db.meals, db.savedFoods]

/** The photo to keep with a meal sheet's meal: the copy stored for it before while that is still there, else `record`. */
export interface KeptPhoto {
  /** The copy this sheet stored for its kept meal before, if any. */
  reuse?: string | undefined
  /** The same picture ready to store, for when that copy is gone (another tab may have dropped it) or there was none. */
  record?: PhotoRecord | null | undefined
}

/**
 * Put a meal away under the one key, in place of the one before, and return
 * the id of the photo kept with it. With `photo`, the photo is settled in the
 * same transaction as the meal (a phone that closes the app half way never
 * keeps one without the other); without it, `kept.shotId` must already be in
 * the photo store. When the photo cannot be stored (a full phone), the rest of
 * the meal is kept without it. The photo of the one before goes unless
 * something else shows it: a sheet in another tab that still holds that
 * picture stores it again when it needs it.
 */
export async function putAwayMeal(kept: KeptMeal, photo?: KeptPhoto): Promise<string | undefined> {
  const write = (withPhoto: boolean) =>
    db.transaction('rw', keptTables(), async () => {
      let shotId = photo ? undefined : kept.shotId
      if (photo && withPhoto) {
        if (photo.reuse && (await db.photos.where('id').equals(photo.reuse).count()) > 0) shotId = photo.reuse
        else if (photo.record) {
          await db.photos.put(photo.record)
          shotId = photo.record.id
        }
      }
      const value: KeptMeal = { ...kept }
      delete value.shotId
      if (shotId) value.shotId = shotId
      const before = keptShotId((await db.kv.get(KEPT_MEAL_KEY))?.value)
      await db.kv.put({ key: KEPT_MEAL_KEY, value })
      if (before && before !== shotId) await discardPhotoIfUnused(before)
      return shotId
    })
  if (!photo) return write(false)
  try {
    return await write(true)
  } catch {
    // The photo could not be stored: keep the items, numbers, title, slot and time without it.
    return write(false)
  }
}

/** Forget the kept meal, whoever put it away, and its photo unless a meal or a saved meal shows it. */
export async function dropKeptMeal(): Promise<void> {
  await db.transaction('rw', keptTables(), async () => {
    const row = await db.kv.get(KEPT_MEAL_KEY)
    if (!row) return
    await db.kv.delete(KEPT_MEAL_KEY)
    await discardPhotoIfUnused(keptShotId(row.value))
  })
}

/**
 * A meal sheet closes for good (saved, cancelled, deleted) or holds nothing
 * worth keeping any more: forget the kept meal only when this sheet put it
 * away or took it up again, with its photo unless something shows it. A meal
 * another sheet put away since is left alone. `ownShotId`, the copy of the
 * picture this sheet stored for its kept meal, goes too unless something
 * shows it (a meal saved with it, or the kept meal).
 */
export async function forgetKeptMeal(sheet: string, ownShotId?: string): Promise<void> {
  await db.transaction('rw', keptTables(), async () => {
    const row = await db.kv.get(KEPT_MEAL_KEY)
    if (row && keptSheet(row.value) === sheet) {
      await db.kv.delete(KEPT_MEAL_KEY)
      await discardPhotoIfUnused(keptShotId(row.value))
    }
    await discardPhotoIfUnused(ownShotId)
  })
}

/** The person chose Start over: forget the kept meal that was offered, unless another has replaced it since. */
export async function declineKeptMeal(offered: KeptMeal): Promise<void> {
  await db.transaction('rw', keptTables(), async () => {
    const row = await db.kv.get(KEPT_MEAL_KEY)
    if (!row || !isSameKept(row.value, offered)) return
    await db.kv.delete(KEPT_MEAL_KEY)
    await discardPhotoIfUnused(keptShotId(row.value))
  })
}

/** The person chose Continue: the kept meal that was offered now belongs to this sheet, unless another has replaced it since. */
export async function claimKeptMeal(offered: KeptMeal, sheet: string): Promise<void> {
  await db.transaction('rw', db.kv, async () => {
    const row = await db.kv.get(KEPT_MEAL_KEY)
    const kept = row ? parseKeptMeal(row.value) : null
    if (!kept || !isSameKept(kept, offered)) return
    await db.kv.put({ key: KEPT_MEAL_KEY, value: { ...kept, sheet } })
  })
}

/** Drop the kept meal once it is too old to offer, or cannot be read. Called when the app starts, so an abandoned one does not keep its photo. */
export async function dropStaleKeptMeal(now: number = Date.now()): Promise<void> {
  const row = await db.kv.get(KEPT_MEAL_KEY)
  if (!row) return
  const kept = parseKeptMeal(row.value)
  if (!kept || !isFresh(kept, now)) await dropKeptMeal()
}

/** A photo from the store, ready to show and send again; null when it is gone. */
export async function storedImage(photoId: string): Promise<PreparedImage | null> {
  const record = await db.photos.get(photoId)
  if (!record) return null
  return { blob: new Blob([record.data], { type: record.mime }), width: record.width, height: record.height }
}

/** Delete a meal that was just created, with its photo when nothing else uses it (the Undo of "Meal saved"). */
export async function undoNewMeal(meal: Pick<MealEntry, 'id' | 'photoId'>): Promise<void> {
  await deleteMeal(meal.id)
  await discardPhotoIfUnused(meal.photoId)
}

/** Log a saved meal as it is, in one step, and count the use. */
export async function logSavedFood(saved: SavedFood, when: { date: ISODate; time: number; slot: MealSlot }): Promise<MealEntry> {
  const meal = await saveMeal({
    id: newId(),
    date: when.date,
    time: when.time,
    slot: when.slot,
    title: saved.name,
    items: copySavedItems(saved),
    ...(saved.photoId ? { photoId: saved.photoId } : {}),
  })
  await touchSavedFood(saved.id)
  return meal
}
