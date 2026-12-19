import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { parseCatalog } from './exercises'
import { CATALOG_MUSCLES, EQUIPMENT_LABEL, MUSCLE_GROUPS, muscleGroupOf } from './muscles'
import { POPULAR_EXERCISE_IDS, popularity, popularRank } from './popular'
import { readCatalog, readCatalogMeta, readCatalogText } from './testing'
import { normalizeText, tokenize } from './text'

const text = readCatalogText()
const catalog = readCatalog()
const meta = readCatalogMeta() as {
  source: { url: string; commit: string; licence: string; sha256: string }
  images: { baseUrl: string }
  counts: { total: number; fromSource: number; added: number; aliases: number; withAliases: number }
  bytes: { raw: number; gzip: number }
}

describe('public/data/exercises.json', () => {
  it('is a list of well-formed, uniquely identified exercises', () => {
    expect(catalog.length).toBeGreaterThan(850)
    expect(new Set(catalog.map((e) => e.id)).size).toBe(catalog.length)
    expect(new Set(catalog.map((e) => e.name.toLowerCase())).size).toBe(catalog.length)
    for (const e of catalog) {
      expect(e.id).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(e.name.trim()).toBe(e.name)
      expect(e.name.length).toBeGreaterThan(0)
      expect(e.primaryMuscles.length).toBeGreaterThan(0)
      expect(e.custom).toBeUndefined()
    }
  })

  it('survives the loader unchanged', () => {
    expect(parseCatalog(JSON.parse(text))).toEqual(catalog)
  })

  it('uses only known muscles, equipment and groups', () => {
    const muscles: readonly string[] = CATALOG_MUSCLES
    for (const e of catalog) {
      for (const m of [...e.primaryMuscles, ...(e.secondaryMuscles ?? [])]) expect(muscles).toContain(m)
      expect(Object.keys(EQUIPMENT_LABEL)).toContain(e.equipment)
      expect(MUSCLE_GROUPS).toContain(muscleGroupOf(e))
    }
  })

  it('has no nulls, empty strings or empty arrays, and is minified', () => {
    expect(text).not.toMatch(/null|\[\]|""|\n/)
  })

  it('links images by full https URL into the pinned commit of the source repository', () => {
    expect(meta.images.baseUrl).toBe(`https://raw.githubusercontent.com/yuhonas/free-exercise-db/${meta.source.commit}/exercises/`)
    let withImages = 0
    for (const e of catalog) {
      if (!e.images) continue
      withImages++
      for (const url of e.images) {
        expect(url.startsWith(meta.images.baseUrl)).toBe(true)
        expect(url).toMatch(/\.jpg$/)
      }
      if (e.id.startsWith('ember_')) throw new Error(`${e.id} should not have images`)
    }
    expect(withImages).toBeGreaterThan(800)
  })

  it('keeps instructions', () => {
    expect(catalog.filter((e) => e.instructions && e.instructions.length > 0).length).toBeGreaterThan(catalog.length - 5)
    for (const e of catalog.filter((x) => x.id.startsWith('ember_'))) expect(e.instructions?.length).toBeGreaterThanOrEqual(3)
  })

  it('stays well under 350 kB gzipped, and the meta file tells the truth', () => {
    const gzip = gzipSync(Buffer.from(text), { level: 9 }).length
    expect(gzip).toBeLessThan(250_000)
    expect(meta.bytes).toEqual({ raw: Buffer.byteLength(text), gzip })
    expect(meta.counts.total).toBe(catalog.length)
    expect(meta.counts.added).toBe(catalog.filter((e) => e.id.startsWith('ember_')).length)
    expect(meta.counts.fromSource + meta.counts.added).toBe(meta.counts.total)
    expect(meta.counts.aliases).toBe(catalog.reduce((n, e) => n + (e.aliases?.length ?? 0), 0))
    expect(meta.source.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(meta.source.url).toContain(meta.source.commit)
    expect(meta.source.licence).toMatch(/Unlicense/)
    expect(meta.source.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('has aliases on at least 60 machines and free-weight lifts, none repeating the name', () => {
    const lifts = catalog.filter((e) => e.aliases && ['machine', 'cable', 'barbell', 'dumbbell', 'kettlebell', 'e-z curl bar'].includes(e.equipment ?? ''))
    expect(lifts.length).toBeGreaterThanOrEqual(60)
    expect(lifts.filter((e) => e.equipment === 'machine').length).toBeGreaterThanOrEqual(30)
    for (const e of catalog) {
      const name = normalizeText(e.name)
      const seen = new Set<string>()
      for (const alias of e.aliases ?? []) {
        const key = normalizeText(alias)
        expect(tokenize(alias).length).toBeGreaterThan(0)
        if (key === name) throw new Error(`${e.id}: alias "${alias}" repeats the name`)
        if (seen.has(key)) throw new Error(`${e.id}: alias "${alias}" is listed twice`)
        seen.add(key)
      }
    }
  })
})

describe('popular list', () => {
  it('names only exercises that exist, each once', () => {
    const ids = new Set(catalog.map((e) => e.id))
    for (const id of POPULAR_EXERCISE_IDS) expect(ids.has(id), id).toBe(true)
    expect(new Set(POPULAR_EXERCISE_IDS).size).toBe(POPULAR_EXERCISE_IDS.length)
  })

  it('ranks from 1 down towards 0', () => {
    expect(popularRank('Barbell_Bench_Press_-_Medium_Grip')).toBe(0)
    expect(popularity('Barbell_Bench_Press_-_Medium_Grip')).toBe(1)
    expect(popularity('Barbell_Squat')).toBeLessThan(1)
    expect(popularity(POPULAR_EXERCISE_IDS.at(-1) ?? '')).toBeGreaterThan(0)
    expect(popularity('nope')).toBe(0)
    expect(popularRank('nope')).toBeUndefined()
  })
})
