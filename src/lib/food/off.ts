/**
 * Open Food Facts client: packaged food by barcode or by text search.
 * https://world.openfoodfacts.org (data under the Open Database License).
 *
 * Product data there is typed in by volunteers, so nothing is trusted: every
 * number is range-checked, and a product without a usable energy value is
 * rejected rather than logged as zero. Requests are sent without cookies or
 * referrer and are limited to 8 a minute for the whole app (the service asks
 * for at most 10 searches a minute).
 */
import { sanitizeNutrients, scaleNutrients } from '@/lib/nutrients'
import { getKv, setKv } from '@/lib/settings'
import type { Nutrients } from '@/lib/types'
import { gtinCandidates, normalizeBarcode } from './gtin'
import { canonicalUnit, parseServingSize, unitKind, volumeToMl } from './portions'
import type { FoodHit } from './search'
import { normalizeFoodName } from './staples'

const OFF_ORIGIN = 'https://world.openfoodfacts.org'

/** The only product fields requested; keeps responses small. */
export const OFF_FIELDS =
  'code,product_name,product_name_en,generic_name,brands,quantity,serving_size,serving_quantity,serving_quantity_unit,nutriments,nutrition_data_per,image_front_small_url'

/** 1 kcal = 4.184 kJ (thermochemical calorie, the one food labels use). */
const KJ_PER_KCAL = 4.184
/** Sodium is 39.3% of salt by mass; labels use salt = sodium x 2.5 (EU Regulation 1169/2011, Annex I), so 1 g salt = 400 mg sodium. */
const SODIUM_MG_PER_G_SALT = 400
/** Pure fat is about 9 kcal/g; nothing edible exceeds roughly 900 kcal per 100 g. A higher figure is kJ typed into the kcal box. */
const MAX_KCAL_PER_G = 9.02
/** Pure salt is 38.8 g sodium per 100 g. */
const MAX_SODIUM_MG_PER_G = 400
const MAX_SERVING_GRAMS = 5000

// ---------------------------------------------------------------- errors

export type OffErrorKind = 'rate-limited' | 'offline' | 'server'

/** Why an Open Food Facts request did not produce an answer. A product that simply is not in the database is not an error (null). */
export class OffError extends Error {
  readonly kind: OffErrorKind
  /** For "rate-limited": how long until a request will be allowed. */
  readonly retryAfterMs: number | undefined
  /** For "server": the HTTP status, when there was one. */
  readonly status: number | undefined

  constructor(kind: OffErrorKind, message: string, detail: { retryAfterMs?: number; status?: number } = {}) {
    super(message)
    this.name = 'OffError'
    this.kind = kind
    this.retryAfterMs = detail.retryAfterMs
    this.status = detail.status
  }
}

/** True for the error fetch throws when its AbortSignal fires; callers usually ignore these. */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

// ---------------------------------------------------------------- rate limiting

export interface RateLimiter {
  /** Take one slot if there is one. Returns false, taking nothing, when the limit is reached. */
  tryAcquire(): boolean
  /** Milliseconds until a slot is free; 0 when one is free now. */
  retryAfterMs(): number
  /** Slots free right now. */
  remaining(): number
}

export interface RateLimiterOptions {
  /** Requests allowed per window. Default 8. */
  max?: number
  /** Window length. Default one minute. */
  windowMs?: number
  /** Clock, for tests. Default Date.now. */
  now?: () => number
  /** Where to keep the timestamps so a reload does not reset the count. Default: memory only. */
  storage?: { load(): number[]; save(stamps: number[]): void }
}

/**
 * A sliding-window limiter: at most `max` acquisitions in any `windowMs`.
 * Time comes from the injected clock, so it is deterministic under test.
 */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const max = Math.max(1, Math.floor(Number.isFinite(options.max) ? (options.max as number) : 8))
  const windowMs = Math.max(1, Number.isFinite(options.windowMs) ? (options.windowMs as number) : 60_000)
  const now = options.now ?? Date.now
  const storage = options.storage
  let stamps: number[] = []

  const live = (): number[] => {
    const t = now()
    if (storage) {
      try {
        stamps = storage.load().filter((s) => typeof s === 'number' && Number.isFinite(s))
      } catch {
        // Unreadable storage: fall back to what is in memory.
      }
    }
    // Stamps from the future mean the clock was set back; they cannot be honoured sensibly, so drop them.
    stamps = stamps.filter((s) => s <= t && t - s < windowMs).sort((a, b) => a - b).slice(-max)
    return stamps
  }

  return {
    tryAcquire() {
      const current = live()
      if (current.length >= max) return false
      current.push(now())
      try {
        storage?.save(current)
      } catch {
        // Storage full or unavailable: the in-memory count still holds for this session.
      }
      return true
    },
    retryAfterMs() {
      const current = live()
      if (current.length < max) return 0
      return Math.max(0, (current[0] ?? 0) + windowMs - now())
    },
    remaining() {
      return Math.max(0, max - live().length)
    },
  }
}

function localStorageStamps(key: string): RateLimiterOptions['storage'] {
  return {
    load() {
      if (typeof localStorage === 'undefined') return []
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      return Array.isArray(parsed) ? parsed.filter((s): s is number => typeof s === 'number') : []
    },
    save(stamps) {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(stamps))
    },
  }
}

/** The one limiter every Open Food Facts request in the app goes through: 8 a minute, remembered across reloads. */
export const offRateLimiter: RateLimiter = createRateLimiter({ max: 8, windowMs: 60_000, storage: localStorageStamps('ember.off.calls') })

// ---------------------------------------------------------------- barcodes (GTIN)

export { expandUpcE, gtinCandidates, gtinCheckDigit, isValidGtin, normalizeBarcode, sameBarcode } from './gtin'

// ---------------------------------------------------------------- mapping

type Dict = Record<string, unknown>

function asDict(value: unknown): Dict | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Dict) : null
}

/** A finite, non-negative number from a JSON number or numeric string; otherwise undefined. */
function num(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value.replace(',', '.')) : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function text(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/\s+/g, ' ').trim()
  return cleaned === '' ? undefined : cleaned.slice(0, maxLength)
}

function capped(value: number | undefined, max: number): number | undefined {
  return value === undefined ? undefined : Math.min(value, max)
}

/**
 * Nutrients for one basis of an Open Food Facts product: suffix "100g" or
 * "serving", with `basisGrams` the mass that basis stands for (100, or the
 * serving mass when known). Returns null when there is no usable energy.
 *
 * Energy: the kcal field, else kJ / 4.184 (`energy-kj`, or `energy`, which the
 * database stores in kJ). A value is unusable when it exceeds what pure fat
 * would give for that mass, or is zero while the macronutrients say otherwise.
 * Carbohydrate follows the label: EU labels exclude fibre, US labels include it.
 */
function nutrientsFor(n: Dict, suffix: '100g' | 'serving', basisGrams: number | undefined): Nutrients | null {
  const maxG = basisGrams ?? 1000
  const proteinG = capped(num(n[`proteins_${suffix}`]), maxG)
  // US, Canadian, Hong Kong and Japanese labels are filed as "carbohydrates-total" (fibre included), with "carbohydrates" left empty.
  const carbsG = capped(num(n[`carbohydrates_${suffix}`]) ?? num(n[`carbohydrates-total_${suffix}`]), maxG)
  const fatG = capped(num(n[`fat_${suffix}`]), maxG)
  // Atwater general factors: 4 kcal/g protein and carbohydrate, 9 kcal/g fat.
  const fromMacros = 4 * (proteinG ?? 0) + 4 * (carbsG ?? 0) + 9 * (fatG ?? 0)
  const maxKcal = basisGrams === undefined ? 5000 : MAX_KCAL_PER_G * basisGrams
  const kj = num(n[`energy-kj_${suffix}`]) ?? num(n[`energy_${suffix}`])
  const candidates = [num(n[`energy-kcal_${suffix}`]), kj === undefined ? undefined : kj / KJ_PER_KCAL]
  const kcal = candidates.find((v) => v !== undefined && v <= maxKcal && !(v < 1 && fromMacros >= 20))
  if (kcal === undefined) return null

  const sodiumG = num(n[`sodium_${suffix}`])
  const saltG = num(n[`salt_${suffix}`])
  const sodiumMg = sodiumG !== undefined ? sodiumG * 1000 : saltG !== undefined ? saltG * SODIUM_MG_PER_G_SALT : undefined
  return sanitizeNutrients({
    kcal,
    proteinG: proteinG ?? 0,
    carbsG: carbsG ?? 0,
    fatG: fatG ?? 0,
    fiberG: capped(num(n[`fiber_${suffix}`]), maxG),
    sugarG: capped(num(n[`sugars_${suffix}`]), carbsG ?? maxG),
    satFatG: capped(num(n[`saturated-fat_${suffix}`]), fatG ?? maxG),
    sodiumMg: capped(sodiumMg, MAX_SODIUM_MG_PER_G * maxG),
  })
}

function tidy(n: Nutrients): Nutrients {
  const r = (v: number) => Math.round(v * 100) / 100
  const out: Nutrients = { kcal: r(n.kcal), proteinG: r(n.proteinG), carbsG: r(n.carbsG), fatG: r(n.fatG) }
  if (n.fiberG !== undefined) out.fiberG = r(n.fiberG)
  if (n.sugarG !== undefined) out.sugarG = r(n.sugarG)
  if (n.satFatG !== undefined) out.satFatG = r(n.satFatG)
  if (n.sodiumMg !== undefined) out.sodiumMg = r(n.sodiumMg)
  if (n.alcoholG !== undefined) out.alcoholG = r(n.alcoholG)
  return out
}

/**
 * Turn one Open Food Facts product record into a FoodHit, or null when it has
 * no usable energy value. Pure; `product` is untrusted JSON.
 *
 * - Values come per 100 g (or per 100 ml for drinks, flagged `perMl`, where a
 *   millilitre is then counted as a gram) and per serving when the entry has them.
 * - When only per-serving values exist and the serving mass is known, the
 *   per-100 g values are derived from them, and the other way round.
 * - Sodium is `sodium` (g) x 1000, else `salt` (g) x 400 mg.
 */
export function mapOffProduct(product: unknown, options: { code?: string; scanned?: boolean } = {}): FoodHit | null {
  const p = asDict(product)
  if (!p) return null
  const n = asDict(p.nutriments) ?? {}

  const servingText = text(p.serving_size, 60)
  const serving = servingText ? parseServingSize(servingText) : null
  const servingQuantity = num(p.serving_quantity)
  const servingUnit = typeof p.serving_quantity_unit === 'string' ? canonicalUnit(p.serving_quantity_unit) : undefined
  const pack = typeof p.quantity === 'string' ? parseServingSize(p.quantity) : null

  // Is this labelled by volume? The serving decides; the pack size only when the serving says nothing.
  const servingByMass = serving?.grams !== undefined || servingUnit === 'g'
  const servingByVolume = !servingByMass && (serving?.ml !== undefined || (servingUnit !== undefined && unitKind(servingUnit) === 'volume'))
  const perMl = servingByVolume || (!servingByMass && pack?.ml !== undefined && pack.grams === undefined)

  let servingGrams: number | undefined
  if (serving?.grams !== undefined) servingGrams = serving.grams
  else if (perMl && serving?.ml !== undefined) servingGrams = serving.ml
  else if (servingQuantity !== undefined) {
    // The database normalises serving_quantity to grams or millilitres; convert if it names another unit.
    servingGrams = perMl && servingUnit !== undefined ? (volumeToMl(servingQuantity, servingUnit) ?? servingQuantity) : servingQuantity
  }
  if (servingGrams !== undefined && !(servingGrams > 0 && servingGrams <= MAX_SERVING_GRAMS)) servingGrams = undefined

  let per100g = nutrientsFor(n, '100g', 100)
  let perServing = nutrientsFor(n, 'serving', servingGrams)
  if (!per100g && perServing && servingGrams !== undefined) {
    const derived = sanitizeNutrients(scaleNutrients(perServing, 100 / servingGrams))
    if (derived.kcal <= MAX_KCAL_PER_G * 100) per100g = derived
  }
  if (!perServing && per100g && servingGrams !== undefined) perServing = sanitizeNutrients(scaleNutrients(per100g, servingGrams / 100))
  if (!per100g && !perServing) return null

  const code = normalizeBarcode(typeof p.code === 'string' || typeof p.code === 'number' ? String(p.code) : '') ?? (options.code ? normalizeBarcode(options.code) : null)
  const brand = text(typeof p.brands === 'string' ? p.brands.split(',')[0] : undefined, 60)
  const name = text(p.product_name, 120) ?? text(p.product_name_en, 120) ?? text(p.generic_name, 120) ?? brand ?? (code ? `Product ${code}` : 'Unnamed product')

  const hit: FoodHit = {
    key: `off:${code ?? normalizeFoodName(`${name} ${brand ?? ''}`)}`,
    name,
    source: 'off',
    portions: [],
  }
  if (brand && brand !== name) hit.brand = brand
  if (per100g) hit.per100g = tidy(per100g)
  if (perServing) hit.perServing = tidy(perServing)
  if (servingGrams !== undefined) hit.servingGrams = Math.round(servingGrams * 10) / 10
  if (servingText && serving) hit.servingLabel = servingText
  else if (servingGrams !== undefined) hit.servingLabel = `${Math.round(servingGrams * 10) / 10} ${perMl ? 'ml' : 'g'}`
  else if (perServing) hit.servingLabel = '1 serving'
  // A counted serving ("2 biscuits", "1 cup") becomes a household portion; plain masses and volumes need none.
  if (serving && servingGrams !== undefined && serving.unit !== 'serving') {
    const kind = unitKind(serving.unit)
    const metricVolume = /^(?:ml|cl|dl|l)$/.test(serving.unit)
    if (kind === 'other' || (kind === 'volume' && !(perMl && metricVolume))) {
      hit.portions.push({ label: `${Math.round(serving.quantity * 100) / 100} ${serving.unit}`, grams: hit.servingGrams ?? servingGrams })
    }
  }
  if (code) hit.barcode = code
  const image = text(p.image_front_small_url, 500)
  if (image && image.startsWith('https://')) hit.imageUrl = image
  if (perMl) hit.perMl = true
  if (options.scanned) hit.scanned = true
  return hit
}

// ---------------------------------------------------------------- requests

/** Everything the client touches outside itself; replaced in tests. */
export interface OffDeps {
  fetch: typeof fetch
  limiter: RateLimiter
  online: () => boolean
  now: () => number
  cacheGet: (key: string) => Promise<unknown>
  cacheSet: (key: string, value: unknown) => Promise<void>
}

const defaultDeps: OffDeps = {
  fetch: (input, init) => fetch(input, init),
  limiter: offRateLimiter,
  online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  now: () => Date.now(),
  cacheGet: (key) => getKv<unknown>(key, null),
  cacheSet: (key, value) => setKv(key, value),
}

/** GET a JSON document. Returns null for HTTP 404; throws OffError for every other failure except an abort. */
async function getJson(url: string, signal: AbortSignal | undefined, deps: OffDeps): Promise<Dict | null> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  if (!deps.online()) throw new OffError('offline', 'You are offline. Packaged-food lookup needs a connection.')
  if (!deps.limiter.tryAcquire()) {
    const retryAfterMs = deps.limiter.retryAfterMs()
    throw new OffError('rate-limited', `Too many lookups in a minute. Try again in ${Math.max(1, Math.ceil(retryAfterMs / 1000))} s.`, { retryAfterMs })
  }
  let response: Response
  try {
    response = await deps.fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' } })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new OffError('offline', 'Could not reach Open Food Facts. Check the connection and try again.')
  }
  if (response.status === 404) return null
  if (response.status === 429) throw new OffError('rate-limited', 'Open Food Facts is asking for fewer requests. Try again in a minute.', { retryAfterMs: 60_000, status: 429 })
  if (!response.ok) throw new OffError('server', `Open Food Facts answered with an error (HTTP ${response.status}).`, { status: response.status })
  try {
    const body: unknown = await response.json()
    const dict = asDict(body)
    if (!dict) throw new Error('not an object')
    return dict
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new OffError('server', 'Open Food Facts sent an answer that could not be read.', { status: response.status })
  }
}

interface CachedLookup {
  v: 1
  at: number
  hit: FoodHit
}

function readCached(value: unknown): FoodHit | null {
  const entry = asDict(value)
  const hit = entry && entry.v === 1 ? asDict(entry.hit) : null
  if (!hit || typeof hit.key !== 'string' || typeof hit.name !== 'string' || hit.source !== 'off' || !Array.isArray(hit.portions)) return null
  const out = { ...(hit as unknown as FoodHit) }
  if (out.per100g) out.per100g = sanitizeNutrients(out.per100g)
  if (out.perServing) out.perServing = sanitizeNutrients(out.perServing)
  if (!out.per100g && !out.perServing) return null
  return out
}

/**
 * Look a product up by barcode. Returns null when the number is not a barcode,
 * the product is not in Open Food Facts, or its entry has no usable energy.
 * A UPC-A code is also tried as EAN-13 (and the reverse; UPC-E as its
 * expansion). Successful lookups are cached in the kv table under
 * "off:" + code, so a product scanned once works offline afterwards.
 * Throws OffError when rate-limited, offline or the server fails.
 */
export async function lookupBarcode(code: string, options: { signal?: AbortSignal } = {}, deps: OffDeps = defaultDeps): Promise<FoodHit | null> {
  const candidates = gtinCandidates(code)
  const requested = candidates[0]
  if (requested === undefined) return null

  for (const candidate of candidates) {
    const cached = readCached(await deps.cacheGet(`off:${candidate}`).catch(() => null))
    if (cached) return cached
  }

  for (const candidate of candidates) {
    const body = await getJson(`${OFF_ORIGIN}/api/v2/product/${candidate}.json?fields=${OFF_FIELDS}`, options.signal, deps)
    if (body === null || body.status === 0 || body.status === '0' || !asDict(body.product)) continue
    const hit = mapOffProduct(body.product, { code: candidate, scanned: true })
    if (hit === null) return null
    const entry: CachedLookup = { v: 1, at: deps.now(), hit }
    // A failed cache write must not lose the answer the person is waiting for.
    await deps.cacheSet(`off:${requested}`, entry).catch(() => undefined)
    return hit
  }
  return null
}

/**
 * Search products by name. Results without usable energy are left out and
 * repeated barcodes collapsed. An empty query returns [] without a request.
 * Throws OffError when rate-limited, offline or the server fails.
 */
export async function searchProducts(query: string, options: { signal?: AbortSignal; pageSize?: number } = {}, deps: OffDeps = defaultDeps): Promise<FoodHit[]> {
  const terms = query.replace(/\s+/g, ' ').trim().slice(0, 100)
  if (terms === '') return []
  const size = options.pageSize
  const pageSize = Math.min(50, Math.max(1, Math.floor(size !== undefined && Number.isFinite(size) ? size : 20)))
  const url = `${OFF_ORIGIN}/cgi/search.pl?search_terms=${encodeURIComponent(terms)}&search_simple=1&action=process&json=1&page_size=${pageSize}&fields=${OFF_FIELDS}`
  const body = await getJson(url, options.signal, deps)
  const products: unknown[] = body && Array.isArray(body.products) ? body.products : []
  const hits: FoodHit[] = []
  const seen = new Set<string>()
  for (const product of products) {
    const hit = mapOffProduct(product)
    if (hit === null || seen.has(hit.key)) continue
    seen.add(hit.key)
    hits.push(hit)
  }
  return hits
}
