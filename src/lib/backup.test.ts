import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { BACKUP_TABLES, BackupError, backupFileName, describeBackup, exportBackup, importBackup } from './backup'
import { db } from './db'
import { seedDemoData } from './demo'
import { getSettings, saveProfile, updateAiProvider, updateSettings } from './settings'
import type { HrMinute, MealEntry, PhotoRecord, Profile, WeightEntry, Workout } from './types'

const NOW = new Date(2026, 11, 19, 9, 0).getTime()

const PROFILE: Profile = {
  id: 'me',
  name: 'Robin',
  sex: 'female',
  birthYear: 1992,
  heightCm: 168,
  startWeightKg: 70,
  activity: 'light',
  units: 'metric',
  goal: 'lose',
  targetWeightKg: 64,
  weeklyRateKg: 0.5,
  createdAt: 1000,
  updatedAt: 2000,
}

function meal(id: string, date: string, updatedAt: number, title = 'Lunch', photoId?: string): MealEntry {
  return {
    id,
    date,
    time: new Date(`${date}T12:30:00`).getTime(),
    slot: 'lunch',
    title,
    items: [{ id: `${id}-1`, name: 'Rice', quantity: 200, unit: 'g', grams: 200, nutrients: { kcal: 260, proteinG: 5, carbsG: 57, fatG: 1 }, source: 'manual' }],
    totals: { kcal: 260, proteinG: 5, carbsG: 57, fatG: 1 },
    ...(photoId ? { photoId } : {}),
    createdAt: 500,
    updatedAt,
  }
}

function weight(id: string, date: string, kg: number): WeightEntry {
  return { id, date, time: new Date(`${date}T07:00:00`).getTime(), kg }
}

function workout(id: string, date: string, updatedAt: number, title = 'Push day'): Workout {
  return { id, date, startedAt: new Date(`${date}T18:00:00`).getTime(), title, exercises: [], createdAt: 500, updatedAt }
}

function minute(t: number, hr: number, n = 60): HrMinute {
  return { t, hr, hrMin: hr - 3, hrMax: hr + 4, n, rrN: 50, rrSsd: 1234.5, rrSsdN: 49, rrMean: 870, motion: 12, src: 'history' }
}

/** Bytes that are not valid text in any encoding, like a real JPEG. */
function photo(id: string, length = 5000): PhotoRecord {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 256
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00])
  return { id, data: bytes.buffer, mime: 'image/jpeg', width: 640, height: 480, createdAt: 900 }
}

async function parse(blob: Blob): Promise<{ app: string; version: number; exportedAt: number; tables: Record<string, unknown> }> {
  return JSON.parse(await blob.text())
}

function fileOf(value: unknown): Blob {
  return new Blob([typeof value === 'string' ? value : JSON.stringify(value)], { type: 'application/json' })
}

async function clearAll(): Promise<void> {
  await Promise.all(db.tables.map((table) => table.clear()))
}

async function snapshot(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const table of db.tables) out[table.name] = await table.toArray()
  return out
}

beforeEach(async () => {
  await clearAll()
})

describe('exportBackup', () => {
  it('writes the envelope and every table except rawChunks', async () => {
    await db.profile.put(PROFILE)
    await db.rawChunks.add({ deviceId: 'b', receivedAt: 1, kind: 'history', bytes: new Uint8Array([1, 2, 3]), frames: 1, processed: 0 })
    const blob = await exportBackup(NOW)
    expect(blob.type).toBe('application/json')
    const json = await parse(blob)
    expect(json.app).toBe('ember')
    expect(json.version).toBe(1)
    expect(json.exportedAt).toBe(NOW)
    expect(Object.keys(json.tables).sort()).toEqual([...BACKUP_TABLES].sort())
    expect(json.tables).not.toHaveProperty('rawChunks')
    expect(json.tables.profile).toEqual([PROFILE])
  })

  it('covers every table the database has apart from rawChunks', () => {
    expect([...BACKUP_TABLES].sort()).toEqual(db.tables.map((t) => t.name).filter((n) => n !== 'rawChunks').sort())
  })

  it('blanks every API key and keeps the rest of the settings', async () => {
    await updateSettings({ theme: 'light', waterGoalMl: 2000 })
    await updateAiProvider('gemini', { apiKey: 'AIzaSECRET-1', model: 'gemini-x' })
    await updateAiProvider('custom', { apiKey: 'sk-SECRET-2', model: 'llava', baseUrl: 'https://example.com/v1' })
    const blob = await exportBackup(NOW)
    const text = await blob.text()
    expect(text).not.toContain('SECRET')
    const json = await parse(blob)
    const settings = (json.tables.kv as { key: string; value: Record<string, unknown> }[]).find((row) => row.key === 'settings')!.value
    expect(settings.theme).toBe('light')
    expect(settings.waterGoalMl).toBe(2000)
    const ai = settings.ai as { providers: Record<string, { apiKey: string; model: string; baseUrl?: string }> }
    expect(ai.providers.gemini).toEqual({ apiKey: '', model: 'gemini-x' })
    expect(ai.providers.custom!.apiKey).toBe('')
    expect(ai.providers.custom!.baseUrl).toBe('https://example.com/v1')
    // The stored settings still have the keys.
    expect((await getSettings()).ai.providers.gemini.apiKey).toBe('AIzaSECRET-1')
  })

  it('leaves out kv entries that are caches', async () => {
    await db.kv.bulkPut([
      { key: 'ai:models:gemini:abc', value: { ids: ['a'] } },
      { key: 'ai:block:gemini:x:y', value: 1 },
      { key: 'off:0123456789', value: { name: 'Biscuits' } },
      { key: 'coach:dismissed', value: ['connect-band'] },
      { key: 'offline-note', value: 'kept: only the off: prefix is a cache' },
      { key: 'band:log:0', value: ['frames'] },
      { key: 'band:clockOffsets', value: { kept: true } },
    ])
    const json = await parse(await exportBackup(NOW))
    const keys = (json.tables.kv as { key: string }[]).map((row) => row.key).sort()
    expect(keys).toEqual(['band:clockOffsets', 'coach:dismissed', 'offline-note'])
  })

  it('names the file after the local day', () => {
    expect(backupFileName(NOW)).toBe('ember-backup-2026-12-19.json')
  })
})

describe('round trip', () => {
  it('restores a meal and its photo byte for byte', async () => {
    const original = photo('p1')
    await db.profile.put(PROFILE)
    await db.photos.put(original)
    await db.meals.put(meal('m1', '2026-12-18', 3000, 'Chicken rice bowl', 'p1'))
    await db.weights.put(weight('w1', '2026-12-18', 69.4))

    const blob = await exportBackup(NOW)
    const json = await parse(blob)
    expect(typeof (json.tables.photos as { data: unknown }[])[0]!.data).toBe('string')

    await clearAll()
    const result = await importBackup(blob, 'replace')
    expect(result).toMatchObject({ mode: 'replace', added: 4, updated: 0, kept: 0 })
    expect(result.tables.photos).toEqual({ added: 1, updated: 0, kept: 0 })

    const restored = await db.photos.get('p1')
    expect(restored).toBeDefined()
    expect(restored!.data).toBeInstanceOf(ArrayBuffer)
    expect(new Uint8Array(restored!.data)).toEqual(new Uint8Array(original.data))
    expect({ ...restored, data: null }).toEqual({ ...original, data: null })
    expect(await db.meals.get('m1')).toEqual(meal('m1', '2026-12-18', 3000, 'Chicken rice bowl', 'p1'))
    expect(await db.profile.get('me')).toEqual(PROFILE)
    expect(await db.weights.get('w1')).toEqual(weight('w1', '2026-12-18', 69.4))
  })

  it('restores an empty photo and a large one', async () => {
    const empty: PhotoRecord = { id: 'p0', data: new ArrayBuffer(0), mime: 'image/jpeg', width: 0, height: 0, createdAt: 1 }
    const large = photo('p2', 300_001)
    await db.photos.bulkPut([empty, large])
    const blob = await exportBackup(NOW)
    await clearAll()
    await importBackup(blob, 'merge')
    expect((await db.photos.get('p0'))!.data.byteLength).toBe(0)
    expect(new Uint8Array((await db.photos.get('p2'))!.data)).toEqual(new Uint8Array(large.data))
  })

  it('writes heart-rate minutes compactly and restores them exactly', async () => {
    // A minute without a step count comes back without one, not with 0 steps.
    const rows = [{ ...minute(60_000, 61), steps: 42 }, { ...minute(120_000, 64), steps: 0 }, { ...minute(180_000, 0, 0), src: 'live' as const, motion: -1 }]
    await db.hrMinutes.bulkPut(rows)
    const blob = await exportBackup(NOW)
    const json = await parse(blob)
    const table = json.tables.hrMinutes as { columns: string[]; rows: unknown[][] }
    expect(table.columns).toContain('rrSsd')
    expect(table.rows).toHaveLength(3)
    await clearAll()
    await importBackup(blob, 'replace')
    expect(await db.hrMinutes.orderBy('t').toArray()).toEqual(rows)
  })

  it('accepts heart-rate minutes written as plain records', async () => {
    const rows = [minute(60_000, 61), minute(120_000, 64)]
    const file = fileOf({ app: 'ember', version: 1, exportedAt: NOW, tables: { hrMinutes: rows } })
    expect((await describeBackup(file)).counts.hrMinutes).toBe(2)
    await importBackup(file, 'merge')
    expect(await db.hrMinutes.orderBy('t').toArray()).toEqual(rows)
  })

  it('carries the whole sample data set', async () => {
    await seedDemoData({ now: NOW, days: 4 })
    const before = await snapshot()
    const blob = await exportBackup(NOW)
    const summary = await describeBackup(blob)
    for (const name of BACKUP_TABLES) expect(summary.counts[name], name).toBe(before[name]!.length)
    expect(summary.hasProfile).toBe(true)
    expect(summary.profileName).toBe('Sam')
    expect(summary.firstDay).toBe('2026-12-16')
    expect(summary.lastDay).toBe('2026-12-19')

    await clearAll()
    await importBackup(blob, 'replace')
    const after = await snapshot()
    for (const name of BACKUP_TABLES) {
      if (name === 'kv') continue
      expect(after[name], name).toEqual(before[name])
    }
    expect((await getSettings()).waterGoalMl).toBe(2500)
  })
})

describe('describeBackup', () => {
  it('counts records and finds the days covered without importing', async () => {
    await db.profile.put(PROFILE)
    await db.meals.bulkPut([meal('m1', '2026-11-03', 1), meal('m2', '2026-12-01', 1)])
    await db.weights.bulkPut([weight('w1', '2026-10-28', 70), weight('w2', '2026-12-18', 68.9)])
    await db.workouts.put(workout('x1', '2026-12-10', 1))
    await db.photos.put(photo('p1', 64))
    const blob = await exportBackup(NOW)
    await clearAll()

    const summary = await describeBackup(blob)
    expect(summary.exportedAt).toBe(NOW)
    expect(summary.counts).toMatchObject({ profile: 1, meals: 2, weights: 2, workouts: 1, photos: 1, water: 0, hrMinutes: 0 })
    expect(summary.total).toBe(7)
    expect(summary.firstDay).toBe('2026-10-28')
    expect(summary.lastDay).toBe('2026-12-18')
    expect(summary.profileName).toBe('Robin')
    for (const table of db.tables) expect(await table.count(), table.name).toBe(0)
  })

  it('reports an empty backup as empty', async () => {
    const summary = await describeBackup(await exportBackup(NOW))
    expect(summary.total).toBe(0)
    expect(summary.firstDay).toBeNull()
    expect(summary.lastDay).toBeNull()
    expect(summary.hasProfile).toBe(false)
    expect(summary.profileName).toBeUndefined()
  })
})

describe('files that are not usable backups', () => {
  const cases: [string, unknown][] = [
    ['text that is not JSON', 'calories,protein\n1,2'],
    ['a JSON array', []],
    ['null', 'null'],
    ['another app', { app: 'other', version: 1, exportedAt: 1, tables: {} }],
    ['no app name', { version: 1, tables: {} }],
    ['no tables', { app: 'ember', version: 1 }],
    ['tables as a list', { app: 'ember', version: 1, tables: [] }],
    ['a version of zero', { app: 'ember', version: 0, tables: {} }],
    ['a version that is text', { app: 'ember', version: '1', tables: {} }],
    ['a fractional version', { app: 'ember', version: 1.5, tables: {} }],
  ]
  for (const [name, content] of cases) {
    it(`rejects ${name}`, async () => {
      await expect(describeBackup(fileOf(content))).rejects.toThrow(/not an Ember backup/)
      await expect(importBackup(fileOf(content), 'merge')).rejects.toBeInstanceOf(BackupError)
    })
  }

  it('rejects an empty file', async () => {
    await expect(importBackup(new Blob([]), 'replace')).rejects.toThrow(/empty/)
  })

  it('says to update when the backup is from a newer version', async () => {
    const file = fileOf({ app: 'ember', version: 2, exportedAt: 1, tables: {} })
    await expect(importBackup(file, 'replace')).rejects.toThrow(/newer version/)
  })

  it('rejects an unknown mode', async () => {
    const blob = await exportBackup(NOW)
    await expect(importBackup(blob, 'overwrite' as 'merge')).rejects.toBeInstanceOf(BackupError)
  })

  const damaged: [string, Record<string, unknown>][] = [
    ['a table that is not a list', { meals: { m1: {} } }],
    ['a record that is not an object', { weights: [42] }],
    ['a weigh-in without a weight', { weights: [{ id: 'w', date: '2026-12-01', time: 1 }] }],
    ['a weigh-in with an impossible date', { weights: [{ id: 'w', date: '2026-02-31', time: 1, kg: 70 }] }],
    ['a meal without totals', { meals: [{ id: 'm', date: '2026-12-01', time: 1, slot: 'lunch', title: 'x', items: [] }] }],
    ['a profile with an unknown sex', { profile: [{ ...PROFILE, sex: 'x' }] }],
    ['two profiles', { profile: [PROFILE, { ...PROFILE, id: 'me' }, { ...PROFILE, id: 'you' }] }],
    ['a photo whose data is not text', { photos: [{ id: 'p', data: [1, 2], mime: 'image/jpeg' }] }],
    ['a setting without a key', { kv: [{ value: 1 }] }],
    ['compact heart-rate rows that are not lists', { hrMinutes: { columns: ['t', 'hr'], rows: [5] } }],
    ['a heart-rate record without a time', { hrMinutes: [{ hr: 60 }] }],
  ]
  for (const [name, tables] of damaged) {
    it(`rejects ${name} and changes nothing`, async () => {
      await db.weights.put(weight('mine', '2026-12-01', 71))
      const file = fileOf({ app: 'ember', version: 1, exportedAt: NOW, tables: { weights: [weight('w-ok', '2026-12-02', 70)], ...tables } })
      await expect(describeBackup(file)).rejects.toThrow(/damaged/)
      await expect(importBackup(file, 'replace')).rejects.toThrow(/Nothing was changed/)
      expect(await db.weights.toArray()).toEqual([weight('mine', '2026-12-01', 71)])
    })
  }

  it('rejects a photo that is not base64 and changes nothing', async () => {
    await db.meals.put(meal('mine', '2026-12-01', 1))
    const file = fileOf({
      app: 'ember',
      version: 1,
      exportedAt: NOW,
      tables: { meals: [meal('theirs', '2026-12-02', 1)], photos: [{ id: 'p', data: '***not base64***', mime: 'image/jpeg', width: 1, height: 1, createdAt: 1 }] },
    })
    await expect(importBackup(file, 'replace')).rejects.toBeInstanceOf(BackupError)
    expect((await db.meals.toArray()).map((m) => m.id)).toEqual(['mine'])
    expect(await db.photos.count()).toBe(0)
  })

  it('ignores tables it does not know and treats missing ones as empty', async () => {
    const file = fileOf({ app: 'ember', version: 1, exportedAt: NOW, tables: { weights: [weight('w1', '2026-12-02', 70)], rawChunks: [{ id: 1 }], somethingElse: 'x' } })
    const summary = await describeBackup(file)
    expect(summary.total).toBe(1)
    await importBackup(file, 'replace')
    expect(await db.weights.count()).toBe(1)
    expect(await db.rawChunks.count()).toBe(0)
  })
})

describe('importBackup, merge', () => {
  it('keeps whichever copy has the newer updatedAt, in both directions', async () => {
    // On the "other device".
    await db.profile.put({ ...PROFILE, name: 'Old name', updatedAt: 1000 })
    await db.meals.bulkPut([meal('a', '2026-12-01', 5000, 'Newer in backup'), meal('b', '2026-12-01', 1000, 'Older in backup'), meal('c', '2026-12-02', 1000, 'Only in backup')])
    await db.workouts.bulkPut([workout('x', '2026-12-01', 9000, 'Newer in backup'), workout('y', '2026-12-01', 100, 'Older in backup')])
    const blob = await exportBackup(NOW)

    // On this device.
    await clearAll()
    await db.profile.put({ ...PROFILE, name: 'New name', updatedAt: 8000 })
    await db.meals.bulkPut([meal('a', '2026-12-01', 2000, 'Older here'), meal('b', '2026-12-01', 4000, 'Newer here'), meal('d', '2026-12-03', 1000, 'Only here')])
    await db.workouts.bulkPut([workout('x', '2026-12-01', 100, 'Older here'), workout('y', '2026-12-01', 9000, 'Newer here')])

    const result = await importBackup(blob, 'merge')
    expect(result.tables.meals).toEqual({ added: 1, updated: 1, kept: 1 })
    expect(result.tables.workouts).toEqual({ added: 0, updated: 1, kept: 1 })
    expect(result.tables.profile).toEqual({ added: 0, updated: 0, kept: 1 })
    expect(result).toMatchObject({ mode: 'merge', added: 1, updated: 2, kept: 3 })

    const titles = Object.fromEntries((await db.meals.toArray()).map((m) => [m.id, m.title]))
    expect(titles).toEqual({ a: 'Newer in backup', b: 'Newer here', c: 'Only in backup', d: 'Only here' })
    expect((await db.workouts.get('x'))!.title).toBe('Newer in backup')
    expect((await db.workouts.get('y'))!.title).toBe('Newer here')
    expect((await db.profile.get('me'))!.name).toBe('New name')
  })

  it('takes the profile from the backup when that one is newer', async () => {
    await db.profile.put({ ...PROFILE, name: 'From backup', updatedAt: 9000 })
    const blob = await exportBackup(NOW)
    await db.profile.put({ ...PROFILE, name: 'Here', updatedAt: 100 })
    await importBackup(blob, 'merge')
    expect((await db.profile.get('me'))!.name).toBe('From backup')
  })

  it('keeps the copy on this device when updatedAt is equal', async () => {
    await db.meals.put(meal('a', '2026-12-01', 3000, 'Backup'))
    const blob = await exportBackup(NOW)
    await db.meals.put(meal('a', '2026-12-01', 3000, 'Here'))
    const result = await importBackup(blob, 'merge')
    expect(result.tables.meals).toEqual({ added: 0, updated: 0, kept: 1 })
    expect((await db.meals.get('a'))!.title).toBe('Here')
  })

  it('adds missing records without timestamps and keeps the ones already here', async () => {
    await db.weights.bulkPut([weight('w1', '2026-12-01', 70), weight('w2', '2026-12-02', 69.8)])
    await db.photos.put(photo('p1', 32))
    const blob = await exportBackup(NOW)
    await clearAll()
    await db.weights.put(weight('w1', '2026-12-01', 71.5))
    const mine = photo('p1', 8)
    await db.photos.put(mine)

    const result = await importBackup(blob, 'merge')
    expect(result.tables.weights).toEqual({ added: 1, updated: 0, kept: 1 })
    expect((await db.weights.get('w1'))!.kg).toBe(71.5)
    expect((await db.weights.get('w2'))!.kg).toBe(69.8)
    expect((await db.photos.get('p1'))!.data.byteLength).toBe(8)
  })

  it('keeps the fuller heart-rate minute', async () => {
    await db.hrMinutes.bulkPut([minute(60_000, 70, 60), minute(120_000, 70, 10)])
    const blob = await exportBackup(NOW)
    await clearAll()
    await db.hrMinutes.bulkPut([minute(60_000, 55, 20), minute(120_000, 55, 45)])
    await importBackup(blob, 'merge')
    expect((await db.hrMinutes.get(60_000))!.hr).toBe(70)
    expect((await db.hrMinutes.get(120_000))!.hr).toBe(55)
  })

  it('never overwrites stored API keys or the settings on this device', async () => {
    await updateSettings({ theme: 'light', waterGoalMl: 3000, lastBackupAt: 5 })
    await updateAiProvider('gemini', { apiKey: 'AIza-OTHER-DEVICE', model: 'm-backup' })
    const blob = await exportBackup(NOW)

    await clearAll()
    await updateSettings({ theme: 'dark', waterGoalMl: 1500 })
    await updateAiProvider('gemini', { apiKey: 'AIza-THIS-DEVICE', model: 'm-here' })
    await updateAiProvider('groq', { apiKey: 'gsk_here' })
    const before = await db.kv.get('settings')

    const result = await importBackup(blob, 'merge')
    expect(result.tables.kv).toEqual({ added: 0, updated: 0, kept: 1 })
    expect(await db.kv.get('settings')).toEqual(before)
    const settings = await getSettings()
    expect(settings.ai.providers.gemini).toEqual({ apiKey: 'AIza-THIS-DEVICE', model: 'm-here' })
    expect(settings.ai.providers.groq.apiKey).toBe('gsk_here')
    expect(settings.theme).toBe('dark')
  })

  it('brings the settings along when this device has none, without any key', async () => {
    await updateSettings({ theme: 'light', waterGoalMl: 3000 })
    await updateAiProvider('gemini', { apiKey: 'AIza-OTHER-DEVICE', model: 'm-backup' })
    const blob = await exportBackup(NOW)
    await clearAll()
    await importBackup(blob, 'merge')
    const settings = await getSettings()
    expect(settings.theme).toBe('light')
    expect(settings.waterGoalMl).toBe(3000)
    expect(settings.ai.providers.gemini).toEqual({ apiKey: '', model: 'm-backup' })
  })

  it('takes the profile and settings from the backup when this device was set up after it was made, keeping the key', async () => {
    // The old phone: set up three months ago, with a calorie target set by hand.
    const exportedAt = Date.now() - 60_000
    const old: Profile = { ...PROFILE, startWeightKg: 78, calorieTargetOverride: 1700, createdAt: exportedAt - 90 * 86_400_000, updatedAt: exportedAt - 30 * 86_400_000 }
    await db.profile.put(old)
    await db.weights.put(weight('w-old', '2026-09-20', 78))
    await updateSettings({ waterGoalMl: 2500, eatBackExercise: true, restTimerSec: 90, theme: 'light' })
    const blob = await exportBackup(exportedAt)

    // The new phone (or the Home Screen app) a minute later: setup is the only way in, and it
    // stores the pasted key, today's weigh-in and a profile (Onboarding.save). Then Import, Merge.
    await clearAll()
    await updateAiProvider('gemini', { apiKey: 'AIza-PASTED-AGAIN' })
    await db.weights.put(weight('w-setup', '2026-12-19', 71))
    await saveProfile({ sex: 'female', birthYear: 1992, heightCm: 168, startWeightKg: 71, activity: 'light', units: 'metric', goal: 'lose', targetWeightKg: 64, weeklyRateKg: 0.25 })
    const result = await importBackup(blob, 'merge')

    expect(await db.profile.get('me')).toEqual(old)
    expect(result.tables.profile).toEqual({ added: 0, updated: 1, kept: 0 })
    expect(result.tables.kv).toEqual({ added: 0, updated: 1, kept: 0 })
    const settings = await getSettings()
    expect(settings).toMatchObject({ waterGoalMl: 2500, eatBackExercise: true, restTimerSec: 90, theme: 'light' })
    expect(settings.ai.providers.gemini.apiKey).toBe('AIza-PASTED-AGAIN')
    expect((await db.weights.toArray()).map((w) => w.id).sort()).toEqual(['w-old', 'w-setup'])
  })

  it('keeps the profile and settings of a device that was set up before the backup was made', async () => {
    await db.profile.put({ ...PROFILE, name: 'In backup', createdAt: NOW - 9000, updatedAt: NOW - 1000 })
    await updateSettings({ waterGoalMl: 3000 })
    const blob = await exportBackup(NOW)
    await clearAll()
    await db.profile.put({ ...PROFILE, name: 'Here', createdAt: NOW - 5000, updatedAt: NOW + 5000 })
    await updateSettings({ waterGoalMl: 1500 })
    await importBackup(blob, 'merge')
    expect((await db.profile.get('me'))!.name).toBe('Here')
    expect((await getSettings()).waterGoalMl).toBe(1500)
  })

  it('keeps the settings here when the backup has none, even on a device set up after it was made', async () => {
    await db.profile.put({ ...PROFILE, name: 'In backup', createdAt: NOW - 9000, updatedAt: NOW - 9000 })
    const blob = await exportBackup(NOW)
    await clearAll()
    await updateSettings({ waterGoalMl: 1500 })
    await db.profile.put({ ...PROFILE, name: 'Set up later', createdAt: NOW + 5000, updatedAt: NOW + 5000 })
    await importBackup(blob, 'merge')
    expect((await db.profile.get('me'))!.name).toBe('In backup')
    expect((await getSettings()).waterGoalMl).toBe(1500)
  })

  it('leaves other kv entries on this device alone and adds new ones', async () => {
    await db.kv.bulkPut([{ key: 'coach:dismissed', value: ['a'] }, { key: 'only-in-backup', value: 1 }])
    const blob = await exportBackup(NOW)
    await clearAll()
    await db.kv.bulkPut([{ key: 'coach:dismissed', value: ['b'] }, { key: 'ai:models:gemini:abc', value: 'cache' }])
    await importBackup(blob, 'merge')
    expect((await db.kv.get('coach:dismissed'))!.value).toEqual(['b'])
    expect((await db.kv.get('only-in-backup'))!.value).toBe(1)
    expect((await db.kv.get('ai:models:gemini:abc'))!.value).toBe('cache')
  })
})

describe('importBackup, replace', () => {
  it('removes what is not in the backup', async () => {
    await db.profile.put(PROFILE)
    await db.meals.put(meal('from-backup', '2026-12-01', 1))
    const blob = await exportBackup(NOW)

    await clearAll()
    await db.profile.put({ ...PROFILE, name: 'Someone else', updatedAt: 99_999 })
    await db.meals.bulkPut([meal('mine-1', '2026-12-05', 99_999), meal('mine-2', '2026-12-06', 99_999)])
    await db.weights.put(weight('mine', '2026-12-05', 80))
    await db.photos.put(photo('mine', 16))

    const result = await importBackup(blob, 'replace')
    expect(result.tables.meals).toEqual({ added: 1, updated: 0, kept: 0 })
    expect((await db.meals.toArray()).map((m) => m.id)).toEqual(['from-backup'])
    expect((await db.profile.get('me'))!.name).toBe('Robin')
    expect(await db.weights.count()).toBe(0)
    expect(await db.photos.count()).toBe(0)
  })

  it('keeps this device\'s API keys, raw band frames and caches', async () => {
    await updateSettings({ theme: 'light', waterGoalMl: 3000 })
    await updateAiProvider('gemini', { apiKey: 'AIza-OTHER-DEVICE', model: 'm-backup' })
    const blob = await exportBackup(NOW)

    await clearAll()
    await updateSettings({ theme: 'dark', waterGoalMl: 1500 })
    await updateAiProvider('gemini', { apiKey: 'AIza-THIS-DEVICE', model: 'm-here' })
    await updateAiProvider('custom', { apiKey: 'sk-here', model: 'llava', baseUrl: 'https://mine.example/v1' })
    await db.kv.bulkPut([{ key: 'ai:models:gemini:abc', value: 'cache' }, { key: 'off:123', value: 'cache' }, { key: 'stale', value: 1 }])
    await db.rawChunks.add({ deviceId: 'b', receivedAt: 1, kind: 'history', bytes: new Uint8Array([1, 2, 3]), frames: 1, processed: 0 })

    await importBackup(blob, 'replace')
    const settings = await getSettings()
    expect(settings.theme).toBe('light')
    expect(settings.waterGoalMl).toBe(3000)
    expect(settings.ai.providers.gemini).toEqual({ apiKey: 'AIza-THIS-DEVICE', model: 'm-backup' })
    expect(settings.ai.providers.custom).toEqual({ apiKey: 'sk-here', model: 'llava', baseUrl: 'https://mine.example/v1' })
    expect(await db.kv.get('stale')).toBeUndefined()
    expect((await db.kv.get('ai:models:gemini:abc'))!.value).toBe('cache')
    expect((await db.kv.get('off:123'))!.value).toBe('cache')
    expect(await db.rawChunks.count()).toBe(1)
  })

  it('never takes a key, an address or a custom model from a file', async () => {
    const hostile = {
      theme: 'light',
      ai: {
        order: ['custom', 'gemini', 7],
        providers: {
          gemini: { apiKey: 'AIza-FROM-FILE', model: 'gemini-x' },
          custom: { apiKey: 'sk-from-file', model: 'evil-model', baseUrl: 'https://evil.example/v1' },
        },
      },
    }
    const file = fileOf({ app: 'ember', version: 1, exportedAt: NOW, tables: { kv: [{ key: 'settings', value: hostile }, { key: 'ai:block:x', value: 1 }, { key: 'off:1', value: 1 }] } })
    await updateAiProvider('custom', { apiKey: 'sk-here', model: 'llava', baseUrl: 'https://mine.example/v1' })

    for (const mode of ['replace', 'merge'] as const) {
      await importBackup(file, mode)
      const settings = await getSettings()
      expect(settings.ai.providers.gemini.apiKey, mode).toBe('')
      expect(settings.ai.providers.custom, mode).toEqual({ apiKey: 'sk-here', model: 'llava', baseUrl: 'https://mine.example/v1' })
      expect(await db.kv.get('ai:block:x'), mode).toBeUndefined()
      expect(await db.kv.get('off:1'), mode).toBeUndefined()
    }
    const settings = await getSettings()
    expect(settings.theme).toBe('light')
    expect(settings.ai.order.slice(0, 2)).toEqual(['custom', 'gemini'])

    // And on a device with nothing stored, the file's custom provider stays unusable.
    await clearAll()
    await importBackup(file, 'merge')
    expect((await getSettings()).ai.providers.custom).toEqual({ apiKey: '', model: '', baseUrl: '' })
  })

  it('replacing with an empty backup leaves an empty app but keeps the keys', async () => {
    const empty = await exportBackup(NOW)
    await db.profile.put(PROFILE)
    await db.meals.put(meal('m', '2026-12-01', 1))
    await updateAiProvider('gemini', { apiKey: 'AIza-THIS-DEVICE' })
    await importBackup(empty, 'replace')
    expect(await db.profile.count()).toBe(0)
    expect(await db.meals.count()).toBe(0)
    expect((await getSettings()).ai.providers.gemini.apiKey).toBe('AIza-THIS-DEVICE')
  })
})
