/**
 * One search over everything the app knows about food without asking an AI:
 * the person's saved foods, what they logged recently, the built-in table
 * (USDA SR Legacy) and, when asked, Open Food Facts. Every source is reduced
 * to a FoodHit; hitToItem turns a hit and an amount into a loggable FoodItem.
 */
import { db } from '@/lib/db'
import { addDays, todayISO } from '@/lib/dates'
import { newId } from '@/lib/id'
import { roundNutrients, sanitizeNutrients, scaleNutrients, ZERO_NUTRIENTS } from '@/lib/nutrients'
import type { FoodItem, MealEntry, Nutrients, SavedFood } from '@/lib/types'
import { searchProducts } from './off'
import { canonicalUnit, gramsFor, parseServingSize, splitPortionLabel, unitKind, type Portion } from './portions'
import { loadStaples, normalizeFoodName, searchStaples, searchWords, type StapleFood } from './staples'

export interface FoodHit {
  /** Stable within a result list: "saved:<id>", "recent:<name>", "staple:<ndb>", "off:<barcode>". */
  key: string
  name: string
  brand?: string
  source: 'saved' | 'recent' | 'staple' | 'off'
  /** Per 100 g; per 100 ml when `perMl` is set. */
  per100g?: Nutrients
  /** For one serving as the pack, the saved food or the last log defines it. */
  perServing?: Nutrients
  /** Mass of that serving in grams (millilitres when `perMl` is set). */
  servingGrams?: number
  /** The serving in words: "2 biscuits (25g)", "1.5 cup", "1 serving". */
  servingLabel?: string
  portions: { label: string; grams: number }[]
  barcode?: string
  imageUrl?: string
  savedId?: string
  /** A drink labelled per 100 ml: millilitres are treated as grams (1 ml counted as 1 g). */
  perMl?: boolean
  /** The hit came from reading a barcode, so items made from it are marked source "barcode". */
  scanned?: boolean
}

export interface FoodAmount {
  quantity: number
  unit: string
}

/** How far back "recent" reaches. */
export const RECENT_DAYS = 60
const MAX_SAVED_IN_SEARCH = 6
const MAX_RECENT_IN_SEARCH = 8
/** Largest single amount that can be logged; guards against a slipped decimal point. */
const MAX_GRAMS = 20_000

// ---------------------------------------------------------------- amounts

function validQuantity(quantity: number): boolean {
  return Number.isFinite(quantity) && quantity >= 0 && quantity <= 100_000
}

function positive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0
}

function hitPortions(hit: FoodHit): Portion[] {
  const portions: Portion[] = []
  if (positive(hit.servingGrams) && hit.servingLabel) portions.push({ label: hit.servingLabel, grams: hit.servingGrams })
  for (const p of hit.portions) portions.push(p)
  return portions
}

/**
 * Mass in grams of an amount of this food, or null when the unit cannot be
 * converted for it. "serving" means the hit's own serving. For drinks labelled
 * per 100 ml the result is millilitres (see FoodHit.perMl).
 */
export function gramsForHit(hit: FoodHit, amount: FoodAmount): number | null {
  if (!validQuantity(amount.quantity)) return null
  if (canonicalUnit(amount.unit) === 'serving' && positive(hit.servingGrams)) return amount.quantity * hit.servingGrams
  return gramsFor(amount.quantity, amount.unit, { portions: hitPortions(hit), densityGPerMl: hit.perMl ? 1 : undefined })
}

/** How many of the hit's servings an amount is, when that can be told without a mass ("2 serving", or the unit the serving is counted in). */
function servingsFor(hit: FoodHit, amount: FoodAmount): number | null {
  if (!validQuantity(amount.quantity)) return null
  const unit = canonicalUnit(amount.unit)
  if (unit === 'serving') return amount.quantity
  const serving = hit.servingLabel ? parseServingSize(hit.servingLabel) : null
  if (serving && serving.quantity > 0 && normalizeFoodName(serving.unit) === normalizeFoodName(unit)) return amount.quantity / serving.quantity
  return null
}

/**
 * Nutrients for an amount of this food, or null when the amount cannot be
 * resolved. Scales per-100 g values by mass when both are known; otherwise
 * counts servings. The result is finite and non-negative.
 */
export function nutrientsForHit(hit: FoodHit, amount: FoodAmount): Nutrients | null {
  const grams = gramsForHit(hit, amount)
  if (grams !== null && grams <= MAX_GRAMS) {
    if (hit.per100g) return sanitizeNutrients(scaleNutrients(hit.per100g, grams / 100))
    if (hit.perServing && positive(hit.servingGrams)) return sanitizeNutrients(scaleNutrients(hit.perServing, grams / hit.servingGrams))
  }
  if (hit.perServing) {
    const servings = servingsFor(hit, amount)
    if (servings !== null && servings <= 1000) return sanitizeNutrients(scaleNutrients(hit.perServing, servings))
  }
  return null
}

/**
 * The amount to offer first: the product's or last-logged serving, else the
 * first household portion, else 100 g (100 ml for drinks labelled by volume).
 * The returned amount always resolves with nutrientsForHit for a usable hit.
 */
export function defaultAmount(hit: FoodHit): FoodAmount {
  const resolves = (amount: FoodAmount) => nutrientsForHit(hit, amount) !== null
  if (hit.servingLabel && (positive(hit.servingGrams) || hit.perServing)) {
    // A recent food's label is the amount last logged, unit and all: "1 tortilla (approx 10" dia)", not "1 tortilla".
    const serving = hit.source === 'recent' ? splitPortionLabel(hit.servingLabel) : parseServingSize(hit.servingLabel)
    if (serving) {
      const amount = { quantity: serving.quantity, unit: serving.unit }
      if (resolves(amount)) return amount
    }
  }
  if (positive(hit.servingGrams) || hit.perServing) {
    const amount = { quantity: 1, unit: 'serving' }
    if (resolves(amount)) return amount
  }
  for (const portion of hit.portions) {
    const amount = splitPortionLabel(portion.label)
    if (resolves(amount)) return amount
  }
  return { quantity: 100, unit: hit.perMl ? 'ml' : 'g' }
}

function round(value: number, digits: number): number {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/**
 * Make a loggable item from a hit and an amount. Nutrients are scaled from the
 * per-100 g values through the mass of the amount (see portions.ts), or by
 * counting servings when the hit has no mass. If the amount cannot be resolved
 * for this food the hit's default amount is used instead, so the stored
 * quantity, unit and nutrients always agree; check gramsForHit or
 * nutrientsForHit first to tell the person. Source is "saved" for saved foods,
 * "barcode" for scanned products and "search" otherwise.
 */
export function hitToItem(hit: FoodHit, amount: FoodAmount): FoodItem {
  let used: FoodAmount = amount
  let nutrients = nutrientsForHit(hit, used)
  if (nutrients === null) {
    used = defaultAmount(hit)
    nutrients = nutrientsForHit(hit, used)
  }
  const grams = gramsForHit(hit, used)
  const kind = unitKind(used.unit)
  const item: FoodItem = {
    id: newId(),
    name: hit.name,
    quantity: round(validQuantity(used.quantity) ? used.quantity : 0, 3),
    unit: kind === 'other' ? used.unit.trim().replace(/\s+/g, ' ') || 'serving' : canonicalUnit(used.unit),
    nutrients: roundNutrients(nutrients ?? ZERO_NUTRIENTS),
    source: hit.source === 'saved' ? 'saved' : hit.scanned ? 'barcode' : 'search',
  }
  if (hit.brand) item.brand = hit.brand
  if (grams !== null && grams <= MAX_GRAMS && nutrients !== null) item.grams = round(grams, 1)
  if (hit.per100g) item.per100g = sanitizeNutrients(hit.per100g)
  if (hit.barcode) item.barcode = hit.barcode
  return item
}

// ---------------------------------------------------------------- hits from each source

/** A staple from the built-in table as a hit. */
export function stapleToHit(food: StapleFood): FoodHit {
  return { key: `staple:${food.id}`, name: food.name, source: 'staple', per100g: food.per100g, portions: food.portions }
}

/** A saved food as a hit: one serving is the whole saved food. */
export function savedToHit(saved: SavedFood): FoodHit {
  const perServing = sanitizeNutrients(saved.totals)
  const hit: FoodHit = { key: `saved:${saved.id}`, name: saved.name, source: 'saved', savedId: saved.id, perServing, servingLabel: '1 serving', portions: [] }
  const items = Array.isArray(saved.items) ? saved.items : []
  const grams = items.length > 0 && items.every((i) => positive(i.grams)) ? items.reduce((sum, i) => sum + (i.grams ?? 0), 0) : 0
  if (positive(grams) && grams <= MAX_GRAMS) {
    hit.servingGrams = round(grams, 1)
    hit.per100g = sanitizeNutrients(scaleNutrients(perServing, 100 / grams))
  }
  const only = items.length === 1 ? items[0] : undefined
  if (only?.brand) hit.brand = only.brand
  if (only?.barcode) hit.barcode = only.barcode
  return hit
}

function amountLabel(quantity: number, unit: string): string {
  return `${round(quantity, 2)} ${unit}`.trim()
}

function recentToHit(key: string, item: FoodItem, staple: StapleFood | undefined): FoodHit {
  const quantityOk = positive(item.quantity) && typeof item.unit === 'string' && item.unit.trim() !== ''
  // The serving is the amount last logged, except that "2 serving" offers two of one serving each,
  // so logging it again as "2 serving" does not count every serving twice.
  const servings = quantityOk && canonicalUnit(item.unit) === 'serving' ? item.quantity : 1
  const logged = sanitizeNutrients(item.nutrients)
  const perServing = servings === 1 ? logged : sanitizeNutrients(scaleNutrients(logged, 1 / servings))
  const hit: FoodHit = { key: `recent:${key}`, name: item.name, source: 'recent', perServing, portions: [] }
  if (quantityOk) hit.servingLabel = amountLabel(item.quantity, item.unit)
  if (positive(item.grams) && item.grams <= MAX_GRAMS) {
    hit.servingGrams = item.grams / servings
    hit.per100g = item.per100g ? sanitizeNutrients(item.per100g) : sanitizeNutrients(scaleNutrients(logged, 100 / item.grams))
  } else if (item.per100g) {
    hit.per100g = sanitizeNutrients(item.per100g)
  }
  if (staple) hit.portions = staple.portions
  if (item.brand) hit.brand = item.brand
  if (item.barcode) hit.barcode = item.barcode
  if (item.source === 'barcode') hit.scanned = true
  return hit
}

function matchesQuery(words: readonly string[], text: string): boolean {
  if (words.length === 0) return true
  const haystack = searchWords(text)
  return words.every((w) => haystack.some((h) => h.startsWith(w)))
}

export interface LocalSources {
  saved: readonly SavedFood[]
  /** Meals to mine for recents; the caller limits them to the recent window. */
  meals: readonly MealEntry[]
  staples: readonly StapleFood[]
}

/**
 * Rank local results. Pure. With a query: matching saved foods (favourites and
 * most used first), then matching recents (most often logged first), then the
 * built-in table, without repeating a name. With an empty query: favourites,
 * then recents, then the other saved foods.
 */
export function rankLocal(sources: LocalSources, query: string, limit = 25): FoodHit[] {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 25
  const words = searchWords(query)
  const stapleByName = new Map(sources.staples.map((s) => [normalizeFoodName(s.name), s]))

  const saved = sources.saved
    .filter((s) => typeof s.name === 'string' && s.name.trim() !== '' && matchesQuery(words, s.name))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || (b.uses ?? 0) - (a.uses ?? 0) || (b.lastUsed ?? 0) - (a.lastUsed ?? 0))

  // Recents: one entry per normalised name and brand, counted, newest instance kept.
  const groups = new Map<string, { item: FoodItem; count: number; time: number }>()
  for (const meal of sources.meals) {
    for (const item of Array.isArray(meal.items) ? meal.items : []) {
      if (!item || typeof item.name !== 'string' || item.name.trim() === '') continue
      const key = `${normalizeFoodName(item.name)}|${normalizeFoodName(item.brand ?? '')}`
      const group = groups.get(key)
      if (!group) groups.set(key, { item, count: 1, time: meal.time })
      else {
        group.count += 1
        if (meal.time >= group.time) {
          group.item = item
          group.time = meal.time
        }
      }
    }
  }
  const savedNames = new Set(saved.map((s) => normalizeFoodName(s.name)))
  const recents = [...groups.entries()]
    .filter(([, g]) => matchesQuery(words, `${g.item.name} ${g.item.brand ?? ''}`) && !savedNames.has(normalizeFoodName(g.item.name)))
    .sort((a, b) => b[1].count - a[1].count || b[1].time - a[1].time)

  const out: FoodHit[] = []
  const taken = new Set<string>()
  const push = (hit: FoodHit, nameKey: string) => {
    if (out.length < max) out.push(hit)
    taken.add(nameKey)
  }
  const pushRecent = ([key, g]: [string, { item: FoodItem }]) => {
    const nameKey = normalizeFoodName(g.item.name)
    push(recentToHit(key, g.item, g.item.brand ? undefined : stapleByName.get(nameKey)), g.item.brand ? `${nameKey}|${normalizeFoodName(g.item.brand)}` : nameKey)
  }

  if (words.length === 0) {
    for (const s of saved.filter((x) => x.favorite)) push(savedToHit(s), normalizeFoodName(s.name))
    for (const r of recents) pushRecent(r)
    for (const s of saved.filter((x) => !x.favorite)) push(savedToHit(s), normalizeFoodName(s.name))
    return out
  }

  for (const s of saved.slice(0, MAX_SAVED_IN_SEARCH)) push(savedToHit(s), normalizeFoodName(s.name))
  for (const r of recents.slice(0, MAX_RECENT_IN_SEARCH)) pushRecent(r)
  for (const staple of searchStaples(sources.staples, query, max)) {
    if (out.length >= max) break
    if (!taken.has(normalizeFoodName(staple.name))) out.push(stapleToHit(staple))
  }
  return out
}

/**
 * Search saved foods, foods logged in the last 60 days and the built-in table.
 * An empty query returns recents and saved foods only. Works offline; if the
 * built-in table cannot be loaded yet, saved foods and recents are still returned.
 */
export async function searchLocal(query: string, limit = 25, now: number = Date.now()): Promise<FoodHit[]> {
  const since = addDays(todayISO(now), -RECENT_DAYS)
  const [saved, meals, staples] = await Promise.all([
    db.savedFoods.toArray(),
    db.meals.where('date').aboveOrEqual(since).toArray(),
    query.trim() === '' ? Promise.resolve<StapleFood[]>([]) : loadStaples().catch((): StapleFood[] => []),
  ])
  return rankLocal({ saved, meals, staples }, query, limit)
}

/**
 * Search Open Food Facts for packaged products. Needs the network and counts
 * against the shared rate limit; throws OffError (see off.ts) when limited,
 * offline or the server fails.
 */
export function searchOnline(query: string, signal?: AbortSignal): Promise<FoodHit[]> {
  return searchProducts(query, { signal })
}
