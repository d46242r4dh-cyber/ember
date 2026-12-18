import Dexie, { type EntityTable, type Table } from 'dexie'
import type {
  BandDevice,
  DailyHealth,
  ExerciseDef,
  HrMinute,
  MealEntry,
  PhotoRecord,
  Profile,
  RawChunk,
  SavedFood,
  SleepSession,
  WaterEntry,
  WeightEntry,
  Workout,
} from './types'

export interface KvRow {
  key: string
  value: unknown
}

/**
 * All of the person's data lives in this one IndexedDB database on their device.
 * Nothing here is sent anywhere except the photo and text of a request to the
 * AI provider they configured.
 */
export class EmberDB extends Dexie {
  profile!: EntityTable<Profile, 'id'>
  meals!: EntityTable<MealEntry, 'id'>
  savedFoods!: EntityTable<SavedFood, 'id'>
  water!: EntityTable<WaterEntry, 'id'>
  exercises!: EntityTable<ExerciseDef, 'id'>
  workouts!: EntityTable<Workout, 'id'>
  weights!: EntityTable<WeightEntry, 'id'>
  photos!: EntityTable<PhotoRecord, 'id'>
  kv!: EntityTable<KvRow, 'key'>
  devices!: EntityTable<BandDevice, 'id'>
  hrMinutes!: EntityTable<HrMinute, 't'>
  sleeps!: EntityTable<SleepSession, 'id'>
  dailyHealth!: EntityTable<DailyHealth, 'date'>
  rawChunks!: Table<RawChunk, number>

  constructor(name = 'ember') {
    super(name)
    this.version(1).stores({
      profile: 'id',
      meals: 'id, date, time',
      savedFoods: 'id, lastUsed, name',
      water: 'id, date',
      exercises: 'id, name',
      workouts: 'id, date, startedAt',
      weights: 'id, date, time',
      photos: 'id, createdAt',
      kv: 'key',
      devices: 'id',
      hrMinutes: 't',
      sleeps: 'id, date, start',
      dailyHealth: 'date',
      rawChunks: '++id, deviceId, receivedAt, processed',
    })
  }
}

export const db = new EmberDB()

/** Ask the browser not to evict this origin's storage under pressure. Safe to call repeatedly. */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false
    if (await navigator.storage.persisted()) return true
    return await navigator.storage.persist()
  } catch {
    return false
  }
}

export async function storageEstimate(): Promise<{ usedBytes: number; quotaBytes: number } | null> {
  try {
    const est = await navigator.storage?.estimate?.()
    if (!est) return null
    return { usedBytes: est.usage ?? 0, quotaBytes: est.quota ?? 0 }
  } catch {
    return null
  }
}
