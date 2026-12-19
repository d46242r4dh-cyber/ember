/**
 * Writes the food screens need that src/lib/queries.ts does not offer yet:
 * removing water entries and saved meals (each with a way to put them back for
 * Undo), and clearing out a photo once nothing refers to it. They belong in
 * queries.ts; until they move there, they live here and nowhere else.
 */
import { db } from '@/lib/db'
import { newId } from '@/lib/id'
import { deletePhoto } from '@/lib/images'
import { deleteMeal, saveMeal, touchSavedFood } from '@/lib/queries'
import type { ISODate, MealEntry, MealSlot, SavedFood, WaterEntry } from '@/lib/types'
import { copySavedItems } from './logic/amounts'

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

/** Delete a stored photo unless a meal or a saved meal still shows it. Returns true when it was deleted. */
export async function discardPhotoIfUnused(photoId: string | undefined): Promise<boolean> {
  if (!photoId) return false
  const inMeals = await db.meals.filter((meal) => meal.photoId === photoId).count()
  const inSaved = await db.savedFoods.filter((saved) => saved.photoId === photoId).count()
  if (inMeals > 0 || inSaved > 0) return false
  await deletePhoto(photoId)
  return true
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
