import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import type { ExerciseDef } from '@/lib/types'
import {
  buildCustomExercise,
  catalogUrl,
  deleteCustomExercise,
  getExercise,
  loadCatalog,
  loadCustomExercises,
  loadExercises,
  mergeExercises,
  parseCatalog,
  recentExerciseRefs,
  recentExercises,
  resetCatalogCache,
  saveCustomExercise,
  searchExercises,
} from './exercises'
import { exercise, readCatalogText, set, workout } from './testing'

const catalogText = readCatalogText()

/** A fetch that serves the built catalogue, and counts how often it was asked. */
function stubFetch(respond: () => Response | Promise<Response> = () => new Response(catalogText, { status: 200 })) {
  const fetchMock = vi.fn(async (_url: string) => respond())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(async () => {
  resetCatalogCache()
  await db.exercises.clear()
  await db.workouts.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseCatalog', () => {
  it('keeps good entries and drops broken ones', () => {
    const parsed = parseCatalog([
      { id: 'a', name: 'A', primaryMuscles: ['chest'], equipment: 'barbell', aliases: ['x'], images: ['https://example.org/a.jpg', 'javascript:alert(1)', 'http://example.org/b.jpg', 'img/c.jpg'] },
      { id: 'a', name: 'Duplicate', primaryMuscles: [] },
      { id: '', name: 'No id', primaryMuscles: [] },
      { id: 'b', primaryMuscles: [] },
      { id: 'c', name: 'C', primaryMuscles: 'chest', secondaryMuscles: [1, 2], level: 7, instructions: [] },
      null,
      'text',
    ])
    expect(parsed).toEqual([
      { id: 'a', name: 'A', primaryMuscles: ['chest'], equipment: 'barbell', aliases: ['x'], images: ['https://example.org/a.jpg', 'img/c.jpg'] },
      { id: 'c', name: 'C', primaryMuscles: [] },
    ])
    expect(parseCatalog({ not: 'a list' })).toEqual([])
    expect(parseCatalog(null)).toEqual([])
  })
})

describe('loadCatalog', () => {
  it('fetches the list from the app base once and shares it', async () => {
    const fetchMock = stubFetch()
    const [a, b] = await Promise.all([loadCatalog(), loadCatalog()])
    const c = await loadCatalog()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(catalogUrl())
    expect(catalogUrl()).toMatch(/data\/exercises\.json$/)
    expect(a).toBe(b)
    expect(a).toBe(c)
    expect(a.length).toBeGreaterThan(850)
  })

  it('forgets a failed attempt so that a retry works', async () => {
    const failing = stubFetch(() => {
      throw new TypeError('Load failed')
    })
    await expect(loadCatalog()).rejects.toThrow('Load failed')
    await expect(loadExercises()).rejects.toThrow('Load failed')
    expect(failing).toHaveBeenCalledTimes(2)
    const working = stubFetch()
    expect((await loadCatalog()).length).toBeGreaterThan(850)
    await loadCatalog()
    expect(working).toHaveBeenCalledTimes(1)
  })

  it('treats an HTTP error or a damaged file as a failure', async () => {
    stubFetch(() => new Response('Not found', { status: 404 }))
    await expect(loadCatalog()).rejects.toThrow(/HTTP 404/)
    stubFetch(() => new Response('<!doctype html>', { status: 200 }))
    await expect(loadCatalog()).rejects.toThrow()
    stubFetch(() => new Response('[]', { status: 200 }))
    await expect(loadCatalog()).rejects.toThrow(/empty or damaged/)
    stubFetch()
    expect((await loadCatalog()).length).toBeGreaterThan(850)
  })
})

describe('custom exercises', () => {
  it('builds a clean record in the catalogue vocabulary', () => {
    const def = buildCustomExercise({ name: '  Landmine   press ', equipment: 'Barbells', primaryMuscles: ['Delts', 'pecs', 'nonsense', 'shoulders'], secondaryMuscles: ['triceps', 'chest'], aliases: [' angled press ', '', 'angled press'], mechanic: 'compound' }, 'custom_1')
    expect(def).toEqual({ id: 'custom_1', name: 'Landmine press', equipment: 'barbell', primaryMuscles: ['shoulders', 'chest'], secondaryMuscles: ['triceps'], category: 'strength', mechanic: 'compound', aliases: ['angled press'], custom: true })
  })

  it('refuses an empty name and a built-in id', () => {
    expect(() => buildCustomExercise({ name: '   ' })).toThrow(/needs a name/)
    expect(() => buildCustomExercise({ id: 'Barbell_Squat', name: 'My squat' })).toThrow(/cannot be changed/)
    expect(buildCustomExercise({ name: 'x'.repeat(200) }).name).toHaveLength(80)
    expect(buildCustomExercise({ name: 'Sled' }).id).toMatch(/^custom_/)
  })

  it('saves, updates, lists and deletes', async () => {
    const saved = await saveCustomExercise({ name: 'Zercher carry', equipment: 'barbell', primaryMuscles: ['abdominals'] })
    const other = await saveCustomExercise({ name: 'Atlas hug', primaryMuscles: [] })
    expect((await loadCustomExercises()).map((e) => e.name)).toEqual(['Atlas hug', 'Zercher carry'])
    const renamed = await saveCustomExercise({ id: saved.id, name: 'Zercher walk', equipment: 'barbell', primaryMuscles: ['abdominals'] })
    expect(renamed.id).toBe(saved.id)
    expect((await loadCustomExercises()).map((e) => e.name)).toEqual(['Atlas hug', 'Zercher walk'])
    expect(await deleteCustomExercise(other.id)).toMatchObject({ name: 'Atlas hug' })
    expect(await deleteCustomExercise('custom_missing')).toBeUndefined()
    expect(await loadCustomExercises()).toHaveLength(1)
  })

  it('are merged after the built-in list and found by search', async () => {
    stubFetch()
    const mine = await saveCustomExercise({ name: 'Zercher carry', equipment: 'barbell', primaryMuscles: ['abdominals'] })
    const all = await loadExercises()
    expect(all.at(-1)).toEqual(mine)
    expect(all.length).toBe((await loadCatalog()).length + 1)
    expect(searchExercises(all, 'zercher car')[0]?.id).toBe(mine.id)
    const later = await saveCustomExercise({ name: 'Yoke shuffle' })
    expect((await loadExercises()).map((e) => e.id)).toContain(later.id)
  })

  it('never shadow a built-in exercise', () => {
    const catalog: ExerciseDef[] = [{ id: 'a', name: 'A', primaryMuscles: [] }]
    const merged = mergeExercises(catalog, [{ id: 'a', name: 'Impostor', primaryMuscles: [], custom: true }, { id: 'custom_b', name: 'B', primaryMuscles: [], custom: true }])
    expect(merged.map((e) => e.name)).toEqual(['A', 'B'])
    expect(mergeExercises(catalog, [])).toEqual(catalog)
    expect(mergeExercises(catalog, [])).not.toBe(catalog)
  })
})

describe('getExercise', () => {
  it('looks in the built-in list first, then the database', async () => {
    stubFetch()
    const mine = await saveCustomExercise({ name: 'Zercher carry' })
    expect((await getExercise('Barbell_Squat'))?.name).toBe('Barbell Squat')
    expect(await getExercise(mine.id)).toEqual(mine)
    expect(await getExercise('missing')).toBeUndefined()
    expect(await getExercise('')).toBeUndefined()
  })

  it('still finds the person\'s own exercises when the built-in list cannot be loaded', async () => {
    stubFetch(() => {
      throw new TypeError('offline')
    })
    const mine = await saveCustomExercise({ name: 'Zercher carry' })
    expect(await getExercise(mine.id)).toEqual(mine)
    expect(await getExercise('Barbell_Squat')).toBeUndefined()
  })
})

describe('recent exercises', () => {
  const history = [
    workout('2026-12-01', [exercise('Barbell_Squat', [set(100, 5)]), exercise('Leg_Press', [set(200, 10)])]),
    workout('2026-12-08', [exercise('Barbell_Bench_Press_-_Medium_Grip', [set(80, 5)]), exercise('Barbell_Squat', [set(105, 5)]), exercise('custom_gone', [set(10, 10)], { name: 'Deleted lift', equipment: 'other', primaryMuscles: ['forearms'] })]),
    workout('2026-12-05', [exercise('Leg_Press', [set(210, 10)]), exercise('Pullups', [set(0, 8)])]),
  ]

  it('lists each exercise once, newest workout first', () => {
    expect(recentExerciseRefs(history).map((e) => e.exerciseId)).toEqual(['Barbell_Bench_Press_-_Medium_Grip', 'Barbell_Squat', 'custom_gone', 'Leg_Press', 'Pullups'])
    expect(recentExerciseRefs(history, 2).map((e) => e.exerciseId)).toEqual(['Barbell_Bench_Press_-_Medium_Grip', 'Barbell_Squat'])
    expect(recentExerciseRefs(history, 0)).toEqual([])
    expect(recentExerciseRefs([])).toEqual([])
  })

  it('resolves them to definitions, falling back to what the workout saved', async () => {
    stubFetch()
    await db.workouts.bulkPut(history)
    const recent = await recentExercises(4)
    expect(recent.map((e) => e.name)).toEqual(['Barbell Bench Press - Medium Grip', 'Barbell Squat', 'Deleted lift', 'Leg Press'])
    expect(recent[0]?.instructions?.length).toBeGreaterThan(0)
    expect(recent[2]).toEqual({ id: 'custom_gone', name: 'Deleted lift', equipment: 'other', primaryMuscles: ['forearms'] })
  })

  it('is empty without history, and works without the built-in list', async () => {
    stubFetch(() => {
      throw new TypeError('offline')
    })
    expect(await recentExercises()).toEqual([])
    await db.workouts.bulkPut(history)
    expect((await recentExercises(1)).map((e) => e.name)).toEqual(['Barbell_Bench_Press_-_Medium_Grip'])
  })
})
