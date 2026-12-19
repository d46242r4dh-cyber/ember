/**
 * The built-in food table: common foods from USDA SR Legacy (April 2018, public
 * domain), curated and renamed by scripts/build-foods.mjs. Provenance (mirror,
 * commit, checksums) is recorded in public/data/foods.meta.json.
 *
 * File format of public/data/foods.json, version 1 (minified, positional to stay small):
 *
 *   { "v": 1, "foods": [ row, row, ... ] }
 *
 *   row = [
 *     0  id        USDA NDB number
 *     1  name      everyday name, "Chicken breast, roasted"
 *     2  usda      original USDA description, or "" when it equals the name
 *     3  pop       popularity 1..99 assigned at build time; breaks ties in search
 *     4  kcal      per 100 g edible portion, as are all values below
 *     5  protein   g
 *     6  carbs     g, by difference, fibre included (US labelling convention)
 *     7  fat       g
 *     8  fibre     g, or null when USDA has no value
 *     9  sugars    g, or null
 *     10 satFat    g, or null
 *     11 sodium    mg, or null
 *     12 alcohol   g, 0 when none
 *     13 portions  [label, grams, label, grams, ...], e.g. ["1 cup, chopped", 140]
 *   ]
 *
 * A null nutrient means "not measured", which is different from 0; it is left
 * out of the decoded Nutrients rather than shown as zero.
 */
import type { Nutrients } from '@/lib/types'
import type { Portion } from './portions'

export const STAPLES_FORMAT_VERSION = 1

export interface StapleFood {
  /** USDA NDB number. */
  id: number
  name: string
  /** Original USDA description; equals `name` when the food was not renamed. */
  usda: string
  /** 1..99, higher is more commonly eaten. */
  pop: number
  per100g: Nutrients
  portions: Portion[]
}

/** Per 100 g limits: nothing can hold more than 100 g of a nutrient, 902 kcal (pure fat) or 40 g of sodium (pure salt is 38.8 g). */
const MAX_KCAL_PER_100G = 902
const MAX_SODIUM_MG_PER_100G = 40_000

function finiteIn(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : undefined
}

function decodeRow(row: unknown): StapleFood | null {
  if (!Array.isArray(row)) return null
  const cells: readonly unknown[] = row
  const id = cells[0]
  const name = cells[1]
  const kcal = finiteIn(cells[4], MAX_KCAL_PER_100G)
  if (typeof id !== 'number' || !Number.isFinite(id) || typeof name !== 'string' || name === '' || kcal === undefined) return null

  const per100g: Nutrients = {
    kcal,
    proteinG: finiteIn(cells[5], 100) ?? 0,
    carbsG: finiteIn(cells[6], 100) ?? 0,
    fatG: finiteIn(cells[7], 100) ?? 0,
  }
  const fiberG = finiteIn(cells[8], 100)
  const sugarG = finiteIn(cells[9], 100)
  const satFatG = finiteIn(cells[10], 100)
  const sodiumMg = finiteIn(cells[11], MAX_SODIUM_MG_PER_100G)
  const alcoholG = finiteIn(cells[12], 100)
  if (fiberG !== undefined) per100g.fiberG = fiberG
  if (sugarG !== undefined) per100g.sugarG = sugarG
  if (satFatG !== undefined) per100g.satFatG = satFatG
  if (sodiumMg !== undefined) per100g.sodiumMg = sodiumMg
  if (alcoholG !== undefined && alcoholG > 0) per100g.alcoholG = alcoholG

  const portions: Portion[] = []
  const flat: readonly unknown[] = Array.isArray(cells[13]) ? cells[13] : []
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const label = flat[i]
    const grams = flat[i + 1]
    if (typeof label === 'string' && label !== '' && typeof grams === 'number' && Number.isFinite(grams) && grams > 0) {
      portions.push({ label, grams })
    }
  }

  const usda = cells[2]
  const pop = finiteIn(cells[3], 99)
  return { id, name, usda: typeof usda === 'string' && usda !== '' ? usda : name, pop: pop ?? 1, per100g, portions }
}

/** Turn the parsed JSON of foods.json into foods. Unknown versions throw; malformed rows are skipped. */
export function decodeStaples(raw: unknown): StapleFood[] {
  if (typeof raw !== 'object' || raw === null) throw new Error('Food table is not an object')
  const file = raw as { v?: unknown; foods?: unknown }
  if (file.v !== STAPLES_FORMAT_VERSION || !Array.isArray(file.foods)) {
    throw new Error(`Food table has an unknown format (version ${String(file.v)})`)
  }
  const out: StapleFood[] = []
  for (const row of file.foods as unknown[]) {
    const food = decodeRow(row)
    if (food) out.push(food)
  }
  return out
}

let pending: Promise<StapleFood[]> | null = null

/**
 * Fetch and decode the food table once; later calls share the result. A failed
 * load is forgotten so the next call tries again (the file may not be cached yet
 * when the first attempt happens offline).
 */
export function loadStaples(fetchImpl: typeof fetch = fetch): Promise<StapleFood[]> {
  if (pending) return pending
  const attempt = (async () => {
    const response = await fetchImpl(`${import.meta.env.BASE_URL}data/foods.json`)
    if (!response.ok) throw new Error(`Food table failed to load (HTTP ${response.status})`)
    return decodeStaples(await response.json())
  })()
  pending = attempt
  attempt.catch(() => {
    if (pending === attempt) pending = null
  })
  return attempt
}

/** Forget the loaded table. For tests. */
export function resetStaplesCache(): void {
  pending = null
}

// ---------------------------------------------------------------- search

/**
 * Fold plurals so "eggs" finds "egg", "tomatoes" finds "tomato" and "cookies"
 * finds "cookie". Applied to both sides, so it only has to be consistent, not correct English.
 */
function stem(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.length > 4 && word.endsWith('ie')) return `${word.slice(0, -2)}y`
  if (/(?:ch|sh|x|z|o)es$/.test(word)) return word.slice(0, -2)
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

/** Lower-case words with accents removed; "%" is kept so "2%" stays searchable. */
export function searchWords(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w !== '')
}

/** A comparable form of a food name: words, plurals folded, single-spaced. Used to de-duplicate and to match exactly. */
export function normalizeFoodName(text: string): string {
  return searchWords(text).map(stem).join(' ')
}

interface IndexedFood {
  food: StapleFood
  /** Words of the name as written. */
  raw: string[]
  /** The same words with plurals folded. */
  stems: string[]
  /** How many of the words belong to the part before the first comma or bracket. */
  headLength: number
  nameKey: string
  /** Name and USDA description as written, for substring matching. */
  haystack: string
  /** Every word of the name and USDA description, plurals folded. */
  allStems: Set<string>
}

const indexCache = new WeakMap<readonly StapleFood[], IndexedFood[]>()

function indexOf(list: readonly StapleFood[]): IndexedFood[] {
  const cached = indexCache.get(list)
  if (cached && cached.length === list.length) return cached
  const built = list.map((food): IndexedFood => {
    const raw = searchWords(food.name)
    const stems = raw.map(stem)
    const head = /^[^,(]*/.exec(food.name)?.[0] ?? food.name
    const all = searchWords(`${food.name} ${food.usda}`)
    return {
      food,
      raw,
      stems,
      headLength: searchWords(head).length,
      nameKey: stems.join(' '),
      haystack: all.join(' '),
      allStems: new Set(all.map(stem)),
    }
  })
  indexCache.set(list, built)
  return built
}

interface Token {
  raw: string
  stem: string
}

/** The word is the token (allowing for a plural on either side). */
function wholeWord(entry: IndexedFood, i: number, token: Token): boolean {
  return entry.stems[i] === token.stem || entry.raw[i] === token.raw
}

/** The word starts with what was typed. */
function wordStart(entry: IndexedFood, i: number, token: Token): boolean {
  return (entry.raw[i] ?? '').startsWith(token.raw) || (entry.stems[i] ?? '').startsWith(token.raw)
}

/**
 * Do the tokens appear as consecutive words from `start`? All but the last must be
 * whole words. Returns 2 when the last is whole too, 1 when it is only begun, 0 for no match.
 */
function sequenceAt(entry: IndexedFood, start: number, tokens: readonly Token[]): 0 | 1 | 2 {
  if (start < 0 || start + tokens.length > entry.stems.length) return 0
  const lastIndex = tokens.length - 1
  for (let i = 0; i < lastIndex; i++) {
    const token = tokens[i]
    if (!token || !wholeWord(entry, start + i, token)) return 0
  }
  const last = tokens[lastIndex]
  if (!last) return 0
  if (wholeWord(entry, start + lastIndex, last)) return 2
  return wordStart(entry, start + lastIndex, last) ? 1 : 0
}

/** With at least this many matches on whole or begun words, matches inside a word are left out. */
const WEAK_MATCH_BELOW = 6

/** Popularity points a whole-word match is worth over a word that is only begun ("milk": "Whole milk" over "Milkshake"). */
const WHOLE_WORD_BONUS = 15

interface Ranked {
  tier: number
  /** Popularity plus any bonus; higher is better inside a tier. */
  score: number
  /** Finer order inside a tier, applied after the score. Lower is closer. */
  shape: number
}

function rank(entry: IndexedFood, tokens: readonly Token[], queryKey: string): Ranked | null {
  const pop = entry.food.pop
  if (entry.nameKey === queryKey) return { tier: 0, score: pop, shape: 0 }

  const atStart = sequenceAt(entry, 0, tokens)
  if (atStart === 2) return { tier: 1, score: pop + WHOLE_WORD_BONUS, shape: entry.headLength === tokens.length ? 0 : 1 }
  // Head noun: the last words before the first comma ("rice" in "White rice, cooked").
  const headStart = entry.headLength - tokens.length
  if (headStart > 0 && sequenceAt(entry, headStart, tokens) === 2) return { tier: 1, score: pop + WHOLE_WORD_BONUS, shape: 2 }
  if (atStart === 1) return { tier: 1, score: pop, shape: 3 }

  const words = entry.stems.map((_, i) => i)
  if (tokens.every((token) => words.some((i) => wholeWord(entry, i, token) || wordStart(entry, i, token)))) {
    const allWhole = tokens.every((token) => words.some((i) => wholeWord(entry, i, token)))
    return { tier: 2, score: pop + (allWhole ? WHOLE_WORD_BONUS : 0), shape: 0 }
  }
  if (tokens.every((token) => entry.allStems.has(token.stem) || entry.haystack.includes(token.raw))) {
    return { tier: 3, score: pop, shape: 0 }
  }
  return null
}

/**
 * Search the food table. Pure: the same list and query always give the same answer.
 *
 * Ranking, best first:
 *   0. the name is exactly the query;
 *   1. the name starts with the query ("chicken" -> "Chicken breast"), or the query
 *      is the head noun of the name, the last words before the first comma
 *      ("rice" -> "White rice, cooked", "milk" -> "Whole milk");
 *   2. every query word is, or begins, a word of the name;
 *   3. every query word appears somewhere in the name or the original USDA description.
 * Within a tier the more commonly eaten food wins (build-time popularity, 1..99),
 * with 15 points extra when the typed words are whole words of the name rather
 * than beginnings ("milk": "Whole milk" before "Milkshake"; "egg": eggs before
 * "Eggplant"). Remaining ties go to the closer shape, then the shorter name.
 * Plurals are folded on both sides.
 */
export function searchStaples(list: readonly StapleFood[], query: string, limit = 25): StapleFood[] {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 25
  const tokens = searchWords(query).map((raw): Token => ({ raw, stem: stem(raw) }))
  if (tokens.length === 0 || max === 0) return []
  const queryKey = tokens.map((t) => t.stem).join(' ')

  const hits: { food: StapleFood; ranked: Ranked }[] = []
  for (const entry of indexOf(list)) {
    const ranked = rank(entry, tokens, queryKey)
    if (ranked) hits.push({ food: entry.food, ranked })
  }
  hits.sort((a, b) =>
    a.ranked.tier - b.ranked.tier ||
    b.ranked.score - a.ranked.score ||
    a.ranked.shape - b.ranked.shape ||
    a.food.name.length - b.food.name.length ||
    (a.food.name < b.food.name ? -1 : a.food.name > b.food.name ? 1 : 0) ||
    a.food.id - b.food.id,
  )
  // Matches inside a word ("oat" in "Goat cheese") are a last resort: shown only when little else was found.
  const strong = hits.filter((h) => h.ranked.tier <= 2)
  const shown = strong.length >= WEAK_MATCH_BELOW ? strong : hits
  return shown.slice(0, max).map((h) => h.food)
}
