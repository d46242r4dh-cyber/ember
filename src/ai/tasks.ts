/**
 * Prompts, answer schemas and normalisers for each job the AI layer does.
 * The prompts say what a careful dietitian (or trainer) would do; the
 * normalisers turn whatever comes back into the types in ./api and never let
 * a missing field, a string where a number belongs, NaN or an absurd value
 * through.
 */
import { newId } from '@/lib/id'
import { kcalFromMacros, roundNutrients, sanitizeNutrients, scaleNutrients } from '@/lib/nutrients'
import type { AiProviderId, FoodItem, Nutrients } from '@/lib/types'
import type { CoachNote, ExerciseGuess, ExerciseIdentification, LabelReading, MealEstimate } from './api'
import { bool, confidence, extractJson, isRecord, list, num, str, strings } from './json'
import { AiError, type AiImage, type AiRequest, type JsonSchema } from './types'

/** Who answered, copied onto every result. */
export interface ReplyMeta {
  provider: AiProviderId
  model: string
}

type MealSource = 'ai-photo' | 'ai-text'

const NUMBER: JsonSchema = { type: 'number' }
const STRING: JsonSchema = { type: 'string' }

function object(properties: Record<string, JsonSchema>, description?: string): JsonSchema {
  return { type: 'object', properties, required: Object.keys(properties), ...(description ? { description } : {}) }
}

function described(type: 'number' | 'string' | 'boolean', description: string): JsonSchema {
  return { type, description }
}

function cut(text: string, max: number): string {
  // Control characters have no business in a prompt; newlines and tabs are kept.
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim()
  return clean.length > max ? clean.slice(0, max) : clean
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min
}

function r1(value: number): number {
  return Math.round(value * 10) / 10
}

function badResponse(meta: ReplyMeta): AiError {
  return new AiError('bad-response', 'The answer was not in the expected format.', { provider: meta.provider })
}

/** A list from an array, a single object, or a JSON string holding either. */
function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (isRecord(value)) return [value]
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) return asList(extractJson(value))
  return []
}

/** A value the model was told to give as -1 when unknown: a finite number >= 0, else undefined. */
function stated(value: unknown): number | undefined {
  const n = num(value, Number.NaN)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// ================================================================ meals

export const MEAL_SCHEMA: JsonSchema = object({
  is_food: described('boolean', 'False when the picture or text has no food or drink in it.'),
  title: described('string', 'Short name for the whole meal, e.g. "Chicken burrito bowl".'),
  items: {
    type: 'array',
    description: 'One entry per distinct food or drink. Empty when is_food is false.',
    items: object({
      name: described('string', 'Plain food name a person would search for, e.g. "White rice, cooked".'),
      quantity: described('number', 'Amount in the household unit, e.g. 1.5.'),
      unit: described('string', 'Household unit such as "cup", "slice", "piece", "tbsp", "glass", or "g".'),
      grams: described('number', 'Estimated mass in grams of the whole logged amount (cooked weight for cooked food; for drinks, millilitres).'),
      kcal: described('number', 'Energy of the whole logged amount.'),
      protein_g: NUMBER,
      carbs_g: described('number', 'Total carbohydrate, fibre included.'),
      fat_g: NUMBER,
      fiber_g: NUMBER,
      sugar_g: NUMBER,
      sat_fat_g: NUMBER,
      sodium_mg: NUMBER,
      alcohol_g: described('number', 'Grams of pure alcohol; 0 for anything non-alcoholic.'),
      confidence: described('number', '0 to 1: how sure you are of both what this is and how much there is.'),
    }),
  },
  assumptions: { type: 'array', items: STRING, description: 'What was assumed where the picture or text could not tell, including the size reference used.' },
  questions: { type: 'array', items: STRING, description: 'At most three short questions whose answers would change the total by more than about 10 percent.' },
})

const MEAL_RULES = `IDENTIFY
- List every distinct food and drink as its own item. Split a mixed plate into its parts (rice, curry and naan are three items). Keep something eaten as one piece (a sandwich, a slice of pizza, a burger) as one item.
- Include what is easy to miss: cooking oil and butter, dressings, sauces and dips, spreads, cheese, sugar, syrup and milk in drinks, toppings, and sides at the edge of the frame. Fried, sauteed or roasted food has absorbed fat even when none is visible: add that oil or butter as its own item.
- Use plain food names that a person would search for ("Grilled chicken breast", "White rice, cooked", "Olive oil"), in English, without brand slogans or adjectives about taste.

MEASURE
- Estimate each item's mass in grams. For cooked food give the cooked weight. Count only the edible part (no bones, shells, peel or packaging).
- Give values for the amount actually present, not for a standard serving and not per 100 g.
- "quantity" and "unit" say the amount the way the person thinks of it (1.5 cup, 2 slice, 1 piece, 1 tbsp, 1 glass); use unit "g" when no household unit fits. "grams" is always the mass of that whole amount.

CALCULATE
- Work from standard food composition values (the kind found in USDA FoodData Central) for each item at its estimated mass.
- kcal must agree with the macronutrients: 4 kcal per gram of protein, 4 per gram of carbohydrate, 9 per gram of fat and 7 per gram of alcohol. Check each item before answering.
- carbs_g is total carbohydrate including fibre. sugar_g is part of carbs_g; sat_fat_g is part of fat_g. Use 0 only where a nutrient is truly absent.
- Choose the middle of the plausible range for every amount. Never shade low: people underestimate what they eat, and an estimate that flatters is worse than useless. When two readings are equally likely, take the one with more energy.

BE HONEST
- "confidence" (0 to 1) covers both what the item is and how much of it there is. Above 0.8 only when both are plain (packaged, countable or clearly measured). Around 0.6 to 0.7 for ordinary plated food. Under 0.5 when hidden ingredients dominate (stews, curries, casseroles, smoothies, creamy sauces, anything fried in an unknown amount of fat) or the amount cannot be judged.
- "assumptions": short sentences on what you assumed where you could not tell (cooking fat, fillings, portion size, the size reference).
- "questions": at most three short questions, and only ones whose answer would move the total energy by more than about 10 percent ("Was the chicken fried in oil or grilled dry?"). Ask none when nothing would.
- "title": a short name for the whole meal ("Chicken burrito bowl").
- Answer in English.`

const MEAL_PHOTO_SYSTEM = `You are a registered dietitian estimating the energy and nutrients of a meal from a photo, for one person's food diary. Work as a careful dietitian would: identify everything, measure it, then calculate. Be honest about what cannot be seen.

${MEAL_RULES}

FROM THE PHOTO
- Judge size from visual references: a dinner plate is about 27 cm across and a side plate about 18 cm, a dinner fork is about 19 cm long, a tablespoon holds 15 ml, an adult hand is about 18 cm long, standard packaging has known contents (a 330 ml can, a 500 ml bottle), a tumbler holds about 250 ml, a mug about 300 ml, and a wine glass is poured to about 150 ml. Consider depth and how food is piled, not only the area it covers. Name the reference you used in "assumptions" ("Plate taken as 27 cm across").
- Estimate only what is visible in the picture, all of it.
- When a dish looks like restaurant, cafe or takeaway food, assume typical restaurant portions and preparation: larger servings and more oil, butter, cream and sugar than home cooking.
- The person's note, when there is one, is ground truth. Where it conflicts with the picture, follow the note.
- If the picture shows no food or drink, set is_food to false, return no items and no questions, and say in "title" what the picture shows.`

const MEAL_TEXT_SYSTEM = `You are a registered dietitian estimating the energy and nutrients of a meal from a written description, for one person's food diary. Work as a careful dietitian would: identify everything, size it, then calculate. Be honest about what the description leaves open.

${MEAL_RULES}

FROM THE DESCRIPTION
- What the person wrote is ground truth: use the amounts, brands and preparation they state.
- Where no amount is given, assume a typical adult portion of that food as it is usually served, and say so in "assumptions" ("Assumed 1 cup of cooked rice").
- When the description names a restaurant, cafe or takeaway dish, assume typical restaurant portions and preparation: larger servings and more oil, butter, cream and sugar than home cooking.
- If the description contains no food or drink, set is_food to false, return no items and no questions, and say in "title" what it is about.`

const MEAL_REFINE_SYSTEM = `You are a registered dietitian correcting an earlier estimate of a meal for one person's food diary. You are given the previous estimate as JSON and a correction from the person who ate the meal (and the photo again, when there is one).

- The correction is ground truth. Apply it fully: change, add or remove items as it says, and recalculate the items it affects.
- Return the complete corrected estimate, every item included, in the same format.
- Items the correction does not touch must come back exactly as they were: same name, quantity, unit, grams and every nutrient value, digit for digit. Do not re-estimate them.
- Update "assumptions" to match, and drop any question the correction has answered.

For the items you change or add, these rules apply:

${MEAL_RULES}`

const PHOTO_SETTINGS = { weight: 'full', detail: 'high', maxOutputTokens: 8192 } as const
const TEXT_SETTINGS = { weight: 'full', detail: 'medium', maxOutputTokens: 4096 } as const

/** The request for estimating a meal from a photo, with the person's optional note. */
export function mealPhotoRequest(image: AiImage, note?: string, signal?: AbortSignal): AiRequest {
  const said = cut(note ?? '', 500)
  return {
    task: 'meal-photo',
    ...PHOTO_SETTINGS,
    system: MEAL_PHOTO_SYSTEM,
    text: said ? `Estimate this meal.\n\nThe person's note: ${said}` : 'Estimate this meal.',
    images: [image],
    schema: MEAL_SCHEMA,
    schemaName: 'meal_estimate',
    ...(signal ? { signal } : {}),
  }
}

/** The request for estimating a meal from a written description. */
export function mealTextRequest(description: string, signal?: AbortSignal): AiRequest {
  return {
    task: 'meal-text',
    ...TEXT_SETTINGS,
    system: MEAL_TEXT_SYSTEM,
    text: `Estimate this meal.\n\nThe person's description: ${cut(description, 2000)}`,
    images: [],
    schema: MEAL_SCHEMA,
    schemaName: 'meal_estimate',
    ...(signal ? { signal } : {}),
  }
}

function itemToWire(item: FoodItem): Record<string, unknown> {
  const n = item.nutrients
  return {
    name: item.name,
    quantity: item.quantity,
    unit: item.unit,
    grams: item.grams ?? 0,
    kcal: n.kcal,
    protein_g: n.proteinG,
    carbs_g: n.carbsG,
    fat_g: n.fatG,
    fiber_g: n.fiberG ?? 0,
    sugar_g: n.sugarG ?? 0,
    sat_fat_g: n.satFatG ?? 0,
    sodium_mg: n.sodiumMg ?? 0,
    alcohol_g: n.alcoholG ?? 0,
    confidence: item.confidence ?? 0.5,
  }
}

/** A stored estimate in the snake_case shape the model answers in. Exported for tests. */
export function mealToWire(estimate: MealEstimate): Record<string, unknown> {
  return {
    is_food: !estimate.notFood,
    title: estimate.title,
    items: estimate.items.map(itemToWire),
    assumptions: estimate.assumptions,
    questions: estimate.questions,
  }
}

/** The request for correcting an earlier estimate with one sentence from the person. */
export function mealRefineRequest(previous: MealEstimate, correction: string, image?: AiImage, signal?: AbortSignal): AiRequest {
  return {
    task: 'meal-refine',
    ...PHOTO_SETTINGS,
    system: MEAL_REFINE_SYSTEM,
    text: `Previous estimate:\n${JSON.stringify(mealToWire(previous))}\n\nThe person's correction: ${cut(correction, 1000)}\n\nReturn the complete corrected estimate.`,
    images: image ? [image] : [],
    schema: MEAL_SCHEMA,
    schemaName: 'meal_estimate',
    ...(signal ? { signal } : {}),
  }
}

/** No single diary entry is larger than this; anything above is a model slip, not a meal. */
export const MAX_ITEM_KCAL = 5000
export const MAX_ITEM_GRAMS = 5000
const MAX_ITEMS = 40
/** Pure fat has 9 kcal per gram; nothing edible is denser (a little slack for rounding). */
const MAX_KCAL_PER_GRAM = 9.05

const ZERO_KCAL_DRINK = /\b(water|coffee|espresso|americano|tea|diet|zero|sugar[- ]free|unsweetened|seltzer|club soda|soda water)\b/i
const ALCOHOLIC = /\b(beer|lager|ale|ipa|stout|porter|pilsner|pils|guinness|cider|wine|merlot|pinot|chardonnay|sauvignon|riesling|cabernet|shiraz|syrah|malbec|rioja|chianti|zinfandel|tempranillo|moscato|champagne|prosecco|cava|sake|whisk(?:e)?y|bourbon|scotch|vodka|gin|rum|tequila|mezcal|brandy|cognac|liqueur|vermouth|sherry|port|spirit|spirits|cocktail|margarita|mojito|martini|negroni|spritz|sangria|mimosa|daiquiri|hard seltzer|mead|soju|shot of)\b/i

/** Drinks that share a word with ALCOHOLIC but hold no alcohol. */
const NOT_ALCOHOLIC = /\b(alcohol[- ]free|non[- ]?alcoholic|0\.0|ginger (?:ale|beer)|root beer)\b/i

const UNIT_GRAMS: Record<string, number> = { g: 1, gram: 1, grams: 1, gm: 1, gms: 1, kg: 1000, oz: 28.3495, ounce: 28.3495, ounces: 28.3495, lb: 453.592, lbs: 453.592, pound: 453.592, pounds: 453.592 }

type ItemOutcome = { item: FoodItem } | { dropped: 'invalid' | 'empty' }

function readMealItem(raw: unknown, source: MealSource): ItemOutcome {
  if (!isRecord(raw)) return { dropped: 'invalid' }
  const name = cut(str(raw.name) || str(raw.food) || str(raw.item), 80).replace(/\s+/g, ' ')
  if (!name) return { dropped: 'invalid' }
  let sure = confidence(raw.confidence, 0.5)

  // ---- amount
  let grams = clamp(num(raw.grams, 0), 0, MAX_ITEM_GRAMS)
  let quantity = num(raw.quantity, Number.NaN)
  let unit = cut(str(raw.unit), 24).replace(/\.$/, '')
  const perUnit = UNIT_GRAMS[unit.toLowerCase()]
  if (perUnit !== undefined && grams === 0 && quantity > 0) grams = clamp(quantity * perUnit, 0, MAX_ITEM_GRAMS)
  if (perUnit === 1) {
    // A unit of grams must say the same thing as the mass.
    unit = 'g'
    if (grams > 0) quantity = grams
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    if (grams > 0) {
      quantity = grams
      unit = 'g'
    } else {
      quantity = 1
      unit = unit && perUnit === undefined ? unit : 'serving'
    }
  }
  if (!unit) unit = quantity === grams ? 'g' : 'serving'
  quantity = Math.round(clamp(quantity, 0.01, 10_000) * 100) / 100

  // ---- nutrients
  const amount = (value: unknown) => clamp(num(value, 0), 0, MAX_ITEM_GRAMS)
  let kcal = Math.max(0, num(raw.kcal ?? raw.calories, 0))
  let proteinG = amount(raw.protein_g)
  let carbsG = amount(raw.carbs_g)
  let fatG = amount(raw.fat_g)
  let alcoholG = amount(raw.alcohol_g)
  let fiberG = stated(raw.fiber_g)
  let sugarG = stated(raw.sugar_g)
  let satFatG = stated(raw.sat_fat_g)
  let sodiumMg = stated(raw.sodium_mg)

  // Reconcile energy with the macronutrients (Atwater general factors: 4/4/9 kcal per gram, alcohol 7).
  const fromMacros = kcalFromMacros({ proteinG, carbsG, fatG, alcoholG })
  if (fromMacros > 0 && Math.abs(kcal - fromMacros) > 0.2 * fromMacros && Math.abs(kcal - fromMacros) > 30) {
    const missing = (kcal - fromMacros) / 7
    if (alcoholG === 0 && kcal > fromMacros && ALCOHOLIC.test(name) && proteinG <= 6 && fatG <= 6 && (grams === 0 || missing <= 0.45 * grams)) {
      // A drink (next to no protein or fat) whose alcohol was left out: the energy the
      // macros cannot explain is the alcohol. Lowering kcal here would shade a beer to a third.
      alcoholG = missing
      sure = Math.min(sure, 0.5)
    } else {
      // The calories shown are not the ones stated: below 0.5 marks the item "Check this".
      kcal = fromMacros
      sure = Math.min(sure, 0.4)
    }
  }

  if (kcal > MAX_ITEM_KCAL) {
    // Absurd for one entry: scale the whole item down together so it stays consistent, and say it is a guess.
    const factor = MAX_ITEM_KCAL / kcal
    kcal = MAX_ITEM_KCAL
    proteinG *= factor
    carbsG *= factor
    fatG *= factor
    alcoholG *= factor
    if (fiberG !== undefined) fiberG *= factor
    if (sugarG !== undefined) sugarG *= factor
    if (satFatG !== undefined) satFatG *= factor
    if (sodiumMg !== undefined) sodiumMg *= factor
    sure = Math.min(sure, 0.3)
  }

  // Parts cannot exceed the whole.
  if (fiberG !== undefined) fiberG = Math.min(fiberG, carbsG)
  if (sugarG !== undefined) sugarG = Math.min(sugarG, carbsG)
  if (satFatG !== undefined) satFatG = Math.min(satFatG, fatG)
  if (sodiumMg !== undefined) sodiumMg = Math.min(sodiumMg, 20_000)

  // A mass that cannot hold the stated nutrients is wrong; keep the nutrients, forget the mass.
  if (grams > 0 && (kcal > MAX_KCAL_PER_GRAM * grams || proteinG + carbsG + fatG + alcoholG > 1.05 * grams)) {
    if (unit === 'g') {
      quantity = 1
      unit = 'serving'
    }
    grams = 0
    sure = Math.min(sure, 0.5)
  }

  const nutrients = roundNutrients(
    sanitizeNutrients({
      kcal,
      proteinG,
      carbsG,
      fatG,
      ...(fiberG !== undefined ? { fiberG } : {}),
      ...(sugarG !== undefined ? { sugarG } : {}),
      ...(satFatG !== undefined ? { satFatG } : {}),
      ...(sodiumMg !== undefined ? { sodiumMg } : {}),
      ...(alcoholG > 0 ? { alcoholG } : {}),
    }),
  )
  if (nutrients.kcal === 0 && grams === 0 && !ZERO_KCAL_DRINK.test(name)) return { dropped: 'empty' }

  const item: FoodItem = {
    id: newId(),
    name,
    quantity,
    unit,
    nutrients,
    confidence: clamp(sure, 0, 1),
    source,
  }
  if (grams > 0) {
    item.grams = r1(grams)
    if (grams >= 1) item.per100g = roundNutrients(scaleNutrients(nutrients, 100 / grams))
  }
  return { item }
}

/** One raw item as a FoodItem, or null when it has to be dropped. Exported for tests. */
export function normalizeMealItem(raw: unknown, source: MealSource): FoodItem | null {
  const outcome = readMealItem(raw, source)
  return 'item' in outcome ? outcome.item : null
}

/** The kcal-weighted mean of the item confidences (a plain mean when nothing has energy); 0 for no items. */
export function mealConfidence(items: readonly FoodItem[]): number {
  if (items.length === 0) return 0
  const total = items.reduce((sum, item) => sum + item.nutrients.kcal, 0)
  const mean =
    total > 0
      ? items.reduce((sum, item) => sum + (item.confidence ?? 0.5) * item.nutrients.kcal, 0) / total
      : items.reduce((sum, item) => sum + (item.confidence ?? 0.5), 0) / items.length
  return Math.round(clamp(mean, 0, 1) * 100) / 100
}

function near(a: number | undefined, b: number | undefined, absolute: number): boolean {
  const x = a ?? 0
  const y = b ?? 0
  return Math.abs(x - y) <= Math.max(absolute, 0.01 * Math.max(Math.abs(x), Math.abs(y)))
}

function sameAmounts(a: FoodItem, b: FoodItem): boolean {
  return (
    a.unit.toLowerCase() === b.unit.toLowerCase() &&
    near(a.quantity, b.quantity, 0.011) &&
    near(a.grams, b.grams, 1) &&
    near(a.nutrients.kcal, b.nutrients.kcal, 2) &&
    near(a.nutrients.proteinG, b.nutrients.proteinG, 0.5) &&
    near(a.nutrients.carbsG, b.nutrients.carbsG, 0.5) &&
    near(a.nutrients.fatG, b.nutrients.fatG, 0.5)
  )
}

function sameName(raw: Record<string, unknown>, item: FoodItem): boolean {
  const name = cut(str(raw.name) || str(raw.food) || str(raw.item), 80).replace(/\s+/g, ' ')
  return name.toLowerCase() === item.name.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * A raw item from a correction that is one of the items sent, sent back as it
 * was: same name, unit and amounts within rounding. It is compared before any
 * check, so numbers the person typed that do not add up to 4/4/9, or a line
 * with no energy, are not rewritten or dropped by a correction that left them alone.
 */
function sentBack(raw: unknown, sent: FoodItem): boolean {
  if (!isRecord(raw) || !sameName(raw, sent)) return false
  const wire = itemToWire(sent)
  const value = (key: string, fallback: number) => num(raw[key], fallback)
  return (
    cut(str(raw.unit), 24).replace(/\.$/, '').toLowerCase() === sent.unit.toLowerCase() &&
    near(value('quantity', Number.NaN), sent.quantity, 0.011) &&
    near(value('grams', 0), wire.grams as number, 1) &&
    near(num(raw.kcal ?? raw.calories, 0), sent.nutrients.kcal, 2) &&
    near(value('protein_g', 0), sent.nutrients.proteinG, 0.5) &&
    near(value('carbs_g', 0), sent.nutrients.carbsG, 0.5) &&
    near(value('fat_g', 0), sent.nutrients.fatG, 0.5)
  )
}

/**
 * After a correction: an item that came back the same as before (within
 * rounding) is replaced by the stored original, so untouched items keep their
 * exact numbers and their id; an item whose amounts changed keeps its id only.
 */
function keepUntouched(items: FoodItem[], previous: readonly FoodItem[]): FoodItem[] {
  const unused = [...previous]
  return items.map((item) => {
    const index = unused.findIndex((old) => old.name.trim().toLowerCase() === item.name.toLowerCase())
    if (index === -1) return item
    const [old] = unused.splice(index, 1)
    if (!old) return item
    return sameAmounts(old, item) ? structuredClone(old) : { ...item, id: old.id }
  })
}

function mealRoot(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) return { items: raw }
  if (!isRecord(raw)) return null
  if (!('items' in raw) && !('is_food' in raw)) {
    for (const key of ['meal', 'estimate', 'result', 'data']) {
      const inner = raw[key]
      if (isRecord(inner) && ('items' in inner || 'is_food' in inner)) return inner
    }
    return null
  }
  return raw
}

/**
 * Turn a model's meal answer into a MealEstimate. `previous` is given when
 * the answer corrects an earlier estimate. Throws AiError 'bad-response' when
 * the answer has nothing usable in it.
 */
export function normalizeMeal(raw: unknown, source: MealSource, meta: ReplyMeta, previous?: MealEstimate): MealEstimate {
  const root = mealRoot(raw)
  if (!root) throw badResponse(meta)
  const rawItems = asList(root.items ?? root.foods).slice(0, MAX_ITEMS)
  // The flag wins over stray items: a model that says "not food" has not estimated anything worth logging.
  const saysFood = bool(root.is_food, true)
  let items: FoodItem[] = []
  let invalid = 0
  // After a correction, items sent back as they were are the stored originals; only the rest are read and checked.
  const unsent = previous ? [...previous.items] : []
  const kept = new Set<FoodItem>()
  if (saysFood) {
    for (const rawItem of rawItems) {
      const index = unsent.findIndex((old) => sentBack(rawItem, old))
      const [old] = index === -1 ? [] : unsent.splice(index, 1)
      if (old) {
        const copy = structuredClone(old)
        kept.add(copy)
        items.push(copy)
        continue
      }
      const outcome = readMealItem(rawItem, source)
      if ('item' in outcome) items.push(outcome.item)
      else if (outcome.dropped === 'invalid') invalid++
    }
    // Every entry was unusable: that is a garbled answer, not an empty plate.
    if (items.length === 0 && invalid > 0) throw badResponse(meta)
  }
  if (previous) {
    const checked = keepUntouched(
      items.filter((item) => !kept.has(item)),
      unsent,
    )
    items = items.map((item) => (kept.has(item) ? item : (checked.shift() ?? item)))
  }
  const notFood = items.length === 0
  const title = cut(str(root.title), 80) || (notFood ? '' : items.slice(0, 3).map((item) => item.name).join(', ').slice(0, 80))
  return {
    title,
    items,
    assumptions: strings(root.assumptions, 8, 200),
    questions: notFood ? [] : strings(root.questions, 3, 160),
    confidence: mealConfidence(items),
    notFood,
    provider: meta.provider,
    model: meta.model,
  }
}

// ================================================================ labels

const LABEL_NUTRIENTS: JsonSchema = object({
  kcal: NUMBER,
  protein_g: NUMBER,
  carbs_g: NUMBER,
  fat_g: NUMBER,
  fiber_g: NUMBER,
  sugar_g: NUMBER,
  sat_fat_g: NUMBER,
  sodium_mg: NUMBER,
})

export const LABEL_SCHEMA: JsonSchema = object({
  readable: described('boolean', 'False when the energy value cannot be read from the picture.'),
  name: described('string', 'Product name as printed, or a plain description of the product. Empty if unknown.'),
  brand: described('string', 'Brand as printed. Empty if not visible.'),
  serving_label: described('string', 'The serving size exactly as printed, e.g. "2 biscuits (30 g)". Empty if none is printed.'),
  serving_grams: described('number', 'Serving size in grams (millilitres for drinks). -1 if not printed.'),
  servings_per_container: described('number', '-1 if not printed.'),
  has_per_100g: described('boolean', 'True when the label prints a per 100 g or per 100 ml column.'),
  per_serving: { ...LABEL_NUTRIENTS, description: 'Values printed per serving. -1 for each value that is not printed.' } as JsonSchema,
  per_100g: { ...LABEL_NUTRIENTS, description: 'Values printed per 100 g or 100 ml. -1 for each value that is not printed.' } as JsonSchema,
  confidence: described('number', '0 to 1: how sure you are that every number was read correctly.'),
})

const LABEL_SYSTEM = `You read the nutrition panel on food packaging for one person's food diary. Transcribe what is printed. Never estimate, never fill a gap from what you know about the product, never calculate a value that is not printed (except the two conversions below).

- Use -1 for every value that is not printed or cannot be read with certainty. A printed 0 is 0, "<1" or "trace" is 0.5 for grams and 0 for kcal.
- Labels often have two columns. Put the per serving (per portion, per pack, per biscuit) column in "per_serving" and the per 100 g or per 100 ml column in "per_100g". Fill only the columns that are printed; set every value of a missing column to -1. Set has_per_100g to true only when a per 100 g or per 100 ml column is printed.
- US and Canadian labels: use the amounts in grams and milligrams, never the "% Daily Value" figures. "Calories" is kcal. "Total Carbohydrate" is carbs_g, "Dietary Fiber" is fiber_g, "Total Sugars" is sugar_g, "Saturated Fat" is sat_fat_g. Prepared or "as packaged" columns: use the column for the product as sold.
- Energy: use the kcal figure. Only when the label prints kJ and no kcal, convert: kcal = kJ / 4.184. Do not put a kJ figure in kcal.
- Sodium: use the sodium figure in milligrams (1 g is 1000 mg). Only when the label prints salt and no sodium, convert: sodium_mg = grams of salt x 400.
- carbs_g is the carbohydrate figure as printed; sugar_g is the "of which sugars" line; fat_g is total fat; sat_fat_g is the "of which saturates" line.
- Labels in other languages: read them the same way (Energie / Energia / Brennwert, Eiweiss / Proteines / Proteinas, Kohlenhydrate / Glucides / Hidratos de carbono, davon Zucker / dont sucres, Fett / Lipides / Grasas, gesaettigte Fettsaeuren / acides gras satures, Ballaststoffe / Fibres, Salz / Sel / Sal, Natrium). Decimal commas are decimals: "2,5 g" is 2.5.
- "serving_label" is the serving size exactly as printed ("2 biscuits (30 g)"); empty when none is printed. "serving_grams" is its mass in grams (millilitres for drinks), -1 when not printed. "servings_per_container" as printed, -1 when not printed.
- "name" and "brand": as printed on the pack if visible; otherwise a plain description for name and an empty brand.
- "readable": false when there is no nutrition panel in the picture or the energy value cannot be read. Then set every value to -1.
- "confidence" (0 to 1): how sure you are that every number was read correctly. Lower it for glare, blur, a curved or cropped label, or handwriting.`

/** The request for reading a nutrition label. */
export function labelRequest(image: AiImage, signal?: AbortSignal): AiRequest {
  return {
    task: 'label',
    weight: 'full',
    detail: 'high',
    maxOutputTokens: 4096,
    system: LABEL_SYSTEM,
    text: 'Read the nutrition information on this label.',
    images: [image],
    schema: LABEL_SCHEMA,
    schemaName: 'nutrition_label',
    ...(signal ? { signal } : {}),
  }
}

/** 1 kcal = 4.184 kJ (thermochemical calorie). */
const KJ_PER_KCAL = 4.184

interface LabelColumn {
  nutrients: Nutrients
  /** The energy value was printed and read. */
  hasEnergy: boolean
  /** How many of protein, carbohydrate and fat were not stated (and count as 0). */
  missingMacros: number
  /** The energy figure was plainly kilojoules filed as kcal, and was converted. */
  fixedKj: boolean
}

/** US labels round calories to the nearest 10 and grams to the nearest gram: a pure fat can print a little over 9 kcal per gram. */
const LABEL_ROUNDING_KCAL = 10

function readLabelColumn(raw: unknown, limits: { kcal: number; grams: number; sodiumMg: number }, drink = false): LabelColumn {
  const source = isRecord(raw) ? raw : {}
  let kcal = stated(source.kcal ?? source.calories)
  const macro = (value: unknown) => {
    const n = stated(value)
    return n === undefined ? undefined : Math.min(n, limits.grams)
  }
  const protein = macro(source.protein_g)
  const carbs = macro(source.carbs_g)
  const fat = macro(source.fat_g)
  const missingMacros = [protein, carbs, fat].filter((value) => value === undefined).length
  const proteinG = protein ?? 0
  const carbsG = carbs ?? 0
  const fatG = fat ?? 0

  // A kJ figure filed under kcal shows as about 4.2 times the energy the macros account for
  // (Atwater 4/4/9). No food does that on its own, so convert it back (1 kcal = 4.184 kJ).
  // A beer, cider or wine can: its alcohol (7 kcal per gram) is on no panel. Its figure stands
  // when it has next to no protein or fat and the gap is no more alcohol than such a drink holds
  // (a 15 percent wine has about 12 g in 100 g).
  let fixedKj = false
  const fromMacros = kcalFromMacros({ proteinG, carbsG, fatG })
  const alcohol = drink && kcal !== undefined && 4 * proteinG + 9 * fatG <= 0.1 * kcal && (kcal - fromMacros) / 7 <= 0.12 * limits.grams
  if (kcal !== undefined && !alcohol && missingMacros === 0 && fromMacros >= 20 && kcal >= 3.6 * fromMacros && kcal <= 4.8 * fromMacros) {
    kcal /= KJ_PER_KCAL
    fixedKj = true
  }
  if (kcal !== undefined && kcal > limits.kcal + LABEL_ROUNDING_KCAL) {
    // More energy than the amount can physically hold: kilojoules read as kcal, or a misread.
    if (!fixedKj && kcal / KJ_PER_KCAL <= limits.kcal) {
      kcal /= KJ_PER_KCAL
      fixedKj = true
    } else {
      kcal = undefined
    }
  }
  const hasEnergy = kcal !== undefined
  const fiber = macro(source.fiber_g)
  const sugar = macro(source.sugar_g)
  const satFat = macro(source.sat_fat_g)
  const sodium = stated(source.sodium_mg)
  const nutrients = roundNutrients(
    sanitizeNutrients({
      kcal: kcal ?? 0,
      proteinG,
      carbsG,
      fatG,
      ...(fiber !== undefined ? { fiberG: fiber } : {}),
      ...(sugar !== undefined ? { sugarG: Math.min(sugar, carbs ?? sugar) } : {}),
      ...(satFat !== undefined ? { satFatG: Math.min(satFat, fat ?? satFat) } : {}),
      ...(sodium !== undefined ? { sodiumMg: Math.min(sodium, limits.sodiumMg) } : {}),
    }),
  )
  return { nutrients, hasEnergy, missingMacros, fixedKj }
}

/** Per 100 g nothing exceeds about 900 kcal (pure fat), 100 g of any nutrient, or the sodium in pure salt (about 39 g per 100 g). */
const PER_100G_LIMITS = { kcal: 100 * MAX_KCAL_PER_GRAM, grams: 100, sodiumMg: 40_000 }

/**
 * Turn a model's label answer into a LabelReading. Values the label does not
 * print are left out (optional nutrients) or counted as 0 with lower
 * confidence (protein, carbohydrate, fat). Never throws for odd content:
 * a label that could not be read comes back with `readable: false`.
 */
export function normalizeLabel(raw: unknown, meta: ReplyMeta): LabelReading {
  const root = isRecord(raw) ? raw : {}
  const servingStated = stated(root.serving_grams)
  let servingGrams = servingStated !== undefined && servingStated > 0 ? r1(Math.min(servingStated, MAX_ITEM_GRAMS)) : null
  const named = `${str(root.name)} ${str(root.brand)}`
  const drink = ALCOHOLIC.test(named) && !NOT_ALCOHOLIC.test(named)
  // A serving cannot hold more than its own mass of any nutrient, or more than 9 kcal per gram.
  const serving = readLabelColumn(
    root.per_serving,
    servingGrams !== null && servingGrams >= 1
      ? { kcal: MAX_KCAL_PER_GRAM * servingGrams, grams: servingGrams, sodiumMg: 400 * servingGrams }
      : { kcal: MAX_ITEM_KCAL, grams: MAX_ITEM_GRAMS, sodiumMg: 40_000 },
    drink,
  )
  const hundred = readLabelColumn(root.per_100g, PER_100G_LIMITS, drink)
  const perContainer = stated(root.servings_per_container)
  const servingsPerContainer = perContainer !== undefined && perContainer > 0 ? Math.round(Math.min(perContainer, 1000) * 10) / 10 : null
  let servingLabel = cut(str(root.serving_label), 80)

  let sure = confidence(root.confidence, 0.6)
  let perServing = serving.nutrients
  // A per-100 g column the model says is not printed was calculated by the model; the sum is redone here instead.
  const hundredPrinted = bool(root.has_per_100g, true) || !serving.hasEnergy
  let per100g: Nutrients | null = hundred.hasEnergy && hundredPrinted ? hundred.nutrients : null
  let used = serving

  if (serving.hasEnergy) {
    if (per100g && servingGrams !== null) {
      // Two printed columns and a serving size: they must agree, or something was misread.
      const expected = (hundred.nutrients.kcal * servingGrams) / 100
      if (Math.abs(expected - serving.nutrients.kcal) > Math.max(10, 0.15 * Math.max(expected, serving.nutrients.kcal))) sure = Math.min(sure, 0.4)
    } else if (!per100g && servingGrams !== null && servingGrams >= 1) {
      const derived = roundNutrients(scaleNutrients(serving.nutrients, 100 / servingGrams))
      // Only when the result is physically possible; otherwise the serving size is not a mass in grams.
      if (derived.kcal <= PER_100G_LIMITS.kcal && derived.proteinG + derived.carbsG + derived.fatG <= 105) per100g = derived
    }
  } else if (per100g) {
    used = hundred
    if (servingGrams !== null) {
      perServing = roundNutrients(scaleNutrients(hundred.nutrients, servingGrams / 100))
      if (!servingLabel) servingLabel = `${servingGrams} g`
    } else {
      // Only per-100 g values are printed: the serving is 100 g.
      perServing = hundred.nutrients
      servingGrams = 100
      servingLabel = '100 g'
    }
  }

  const energyRead = serving.hasEnergy || hundred.hasEnergy
  const readable = bool(root.readable, true) && energyRead
  // A macronutrient the label did not state counts as 0, which may be wrong: say so through the confidence.
  sure -= 0.15 * used.missingMacros
  // Below 0.5 the label screen says it was hard to read and asks for a check against the pack.
  if (serving.fixedKj || hundred.fixedKj) sure = Math.min(sure, 0.4)
  if (!readable) sure = Math.min(sure, 0.2)

  const brand = cut(str(root.brand), 60)
  return {
    readable,
    name: cut(str(root.name), 80) || 'Packaged food',
    ...(brand ? { brand } : {}),
    servingLabel,
    servingGrams,
    servingsPerContainer,
    perServing,
    per100g,
    confidence: Math.round(clamp(sure, 0, 1) * 100) / 100,
    provider: meta.provider,
    model: meta.model,
  }
}

// ================================================================ exercises

export const EXERCISE_EQUIPMENT: readonly string[] = ['machine', 'cable', 'barbell', 'dumbbell', 'kettlebell', 'body only', 'bands', 'e-z curl bar', 'exercise ball', 'medicine ball', 'foam roll', 'other']
export const EXERCISE_MUSCLES: readonly string[] = [
  'abdominals',
  'abductors',
  'adductors',
  'biceps',
  'calves',
  'chest',
  'forearms',
  'glutes',
  'hamstrings',
  'lats',
  'lower back',
  'middle back',
  'neck',
  'quadriceps',
  'shoulders',
  'traps',
  'triceps',
]

export const EXERCISE_SCHEMA: JsonSchema = object({
  is_gym_equipment: described('boolean', 'True for a machine, a free weight, a cardio machine, or a person doing an exercise.'),
  description: described('string', 'One sentence on what the picture shows.'),
  guesses: {
    type: 'array',
    description: 'Exercises this equipment is used for, most likely first, at most five.',
    items: object({
      name: described('string', 'Standard exercise name as exercise catalogues write it, e.g. "Lat Pulldown".'),
      equipment: { type: 'string', enum: [...EXERCISE_EQUIPMENT] },
      muscles: { type: 'array', items: { type: 'string', enum: [...EXERCISE_MUSCLES] }, description: 'Primary muscles.' },
      confidence: described('number', '0 to 1.'),
    }),
  },
  tips: { type: 'array', items: STRING, description: 'At most three short setup or form cues.' },
})

const EXERCISE_SYSTEM = `You are an experienced strength coach helping one person log a workout. From a photo taken in a gym, say which exercise or exercises the equipment in it is used for.

- A weight machine, a cable station, a rack or bench, a free weight (barbell, dumbbell, kettlebell), a cardio machine (treadmill, bike, rower, elliptical, stair climber), or a person doing an exercise all count: set is_gym_equipment to true. Set it to false, with no guesses and no tips, only when the picture shows nothing to train with.
- "description": one plain sentence on what the picture shows.
- "guesses": the exercises, best first, at most five. Names must be standard exercise names as exercise catalogues write them: "Lat Pulldown", "Leg Extension", "Seated Cable Row", "Barbell Bench Press", "Dumbbell Shoulder Press", "Leg Press", "Running, Treadmill". Never a brand or model name ("Hammer Strength", "Life Fitness Signature") and never a description ("the machine with the pads").
- A machine built for one movement gets that one exercise first, and close variations after it only if they are really done on it.
- When the equipment serves several exercises (a cable stack, a Smith machine, a power rack, a bench with dumbbells), list the most common ones, best first.
- Read any placard, diagram or label on the machine: it usually names the movement and the muscles.
- "equipment" is exactly one of: ${EXERCISE_EQUIPMENT.join(', ')}.
- "muscles" are the primary muscles, using only these names: ${EXERCISE_MUSCLES.join(', ')}.
- "confidence" (0 to 1) for each guess: how sure you are that this exercise is done on this equipment as pictured.
- "tips": at most three short setup or form cues for the first guess ("Set the seat so the handles line up with mid-chest"). No medical advice.
- The person's note, when there is one, is ground truth.
- Answer in English.`

/** The request for naming the exercise a piece of gym equipment is for. */
export function exerciseRequest(image: AiImage, note?: string, signal?: AbortSignal): AiRequest {
  const said = cut(note ?? '', 300)
  return {
    task: 'exercise-photo',
    weight: 'light',
    detail: 'medium',
    maxOutputTokens: 2048,
    system: EXERCISE_SYSTEM,
    text: said ? `Which exercise is this equipment for?\n\nThe person's note: ${said}` : 'Which exercise is this equipment for?',
    images: [image],
    schema: EXERCISE_SCHEMA,
    schemaName: 'exercise_identification',
    ...(signal ? { signal } : {}),
  }
}

const EQUIPMENT_WORDS: readonly (readonly [RegExp, string])[] = [
  [/\be-?z\b|curl bar/, 'e-z curl bar'],
  [/cable|pulley/, 'cable'],
  [/smith|machine|lever|plate[- ]loaded|selectorized|treadmill|elliptical|rower|rowing|bike|cycle|stair|climber/, 'machine'],
  [/barbell|trap bar|hex bar|olympic bar/, 'barbell'],
  [/dumb/, 'dumbbell'],
  [/kettle/, 'kettlebell'],
  [/body|none|no equipment|pull-?up bar|dip (?:bar|station)/, 'body only'],
  [/band/, 'bands'],
  [/medicine|med ball|slam ball|wall ball/, 'medicine ball'],
  [/ball/, 'exercise ball'],
  [/foam|roller/, 'foam roll'],
]

function equipmentName(value: unknown): string {
  const word = str(value).toLowerCase().replace(/_/g, ' ')
  if (EXERCISE_EQUIPMENT.includes(word)) return word
  for (const [pattern, name] of EQUIPMENT_WORDS) if (pattern.test(word)) return name
  return 'other'
}

const MUSCLE_WORDS: readonly (readonly [RegExp, string])[] = [
  [/abduct/, 'abductors'],
  [/adduct|inner thigh/, 'adductors'],
  [/\babs?\b|abdom|core|oblique/, 'abdominals'],
  [/bicep|brachialis/, 'biceps'],
  [/tricep/, 'triceps'],
  [/forearm|grip|wrist/, 'forearms'],
  [/cal(?:f|ves)|gastroc|soleus/, 'calves'],
  [/chest|pec/, 'chest'],
  [/glute|butt/, 'glutes'],
  [/hamstring/, 'hamstrings'],
  [/quad/, 'quadriceps'],
  [/lat\b|lats|latissimus/, 'lats'],
  [/lower back|erector|spinal|lumbar/, 'lower back'],
  [/trap/, 'traps'],
  [/middle back|mid[- ]?back|upper back|rhomboid|\bback\b/, 'middle back'],
  [/neck/, 'neck'],
  [/shoulder|delt/, 'shoulders'],
]

function muscleName(value: unknown): string | null {
  const word = str(value).toLowerCase().replace(/_/g, ' ')
  if (!word) return null
  if (EXERCISE_MUSCLES.includes(word)) return word
  for (const [pattern, name] of MUSCLE_WORDS) if (pattern.test(word)) return name
  return null
}

/**
 * Turn a model's answer into an ExerciseIdentification: at most five guesses
 * with catalogue equipment and muscle names, at most three tips. Never throws
 * for odd content; a picture with nothing to train with has no guesses.
 */
export function normalizeExercise(raw: unknown, meta: ReplyMeta): ExerciseIdentification {
  const root = isRecord(raw) ? raw : {}
  const seen = new Set<string>()
  const guesses: ExerciseGuess[] = []
  for (const entry of asList(root.guesses ?? root.exercises)) {
    const record = typeof entry === 'string' ? { name: entry } : entry
    if (!isRecord(record)) continue
    const name = cut(str(record.name) || str(record.exercise), 60).replace(/\s+/g, ' ')
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    const muscleSource = typeof record.muscles === 'string' ? record.muscles.split(/[,;/]/) : list(record.muscles ?? record.primary_muscles)
    const muscles = [...new Set(muscleSource.map(muscleName).filter((m): m is string => m !== null))].slice(0, 4)
    guesses.push({ name, equipment: equipmentName(record.equipment), muscles, confidence: confidence(record.confidence, 0.5) })
    if (guesses.length === 5) break
  }
  // The flag wins over stray guesses, as it does for meals.
  const isGymEquipment = bool(root.is_gym_equipment, guesses.length > 0)
  return {
    isGymEquipment,
    description: cut(str(root.description), 200),
    guesses: isGymEquipment ? guesses : [],
    tips: isGymEquipment ? strings(root.tips, 3, 160) : [],
    provider: meta.provider,
    model: meta.model,
  }
}

// ================================================================ coach

export const COACH_SCHEMA: JsonSchema = object({
  headline: described('string', 'One short line, at most 8 words.'),
  body: described('string', 'At most 80 words.'),
  suggestions: { type: 'array', items: STRING, description: 'At most three concrete things to try next week.' },
})

const COACH_SYSTEM = `You write a short weekly note for one person using a food and fitness diary, from a plain-text summary of their week.

- Be specific to the numbers given: name the actual figures (average intake against the target, weight change, workouts, sleep). Do not invent numbers, and do not comment on data that is not in the summary.
- Be kind and matter-of-fact. No hype, no exclamation marks, no guilt, no praise for eating little. A week that went badly gets a calm, practical note.
- "headline": one short line. "body": at most 80 words. "suggestions": at most three, each one concrete, small and doable next week.
- Never advise eating below 1200 kcal a day for a woman or 1500 kcal a day for a man. If intake is already below that, say gently that it is low and suggest eating more.
- Never advise losing more than 1 percent of body weight a week. If weight is falling faster than that, suggest slowing down.
- Never suggest making up for food with exercise, or skipping or delaying meals, or "earning" food.
- This is not medical advice. Do not diagnose, do not name conditions, do not comment on medication. If something in the summary looks worrying (very low intake, very fast weight change, an unusually high resting heart rate), suggest talking to a doctor, in one plain sentence.
- Answer in English, in plain words.`

/** The request for the weekly coach note; `summary` is the caller's plain-text account of the week. */
export function coachRequest(summary: string, signal?: AbortSignal): AiRequest {
  return {
    task: 'coach',
    ...TEXT_SETTINGS,
    system: COACH_SYSTEM,
    text: `This week's summary:\n${cut(summary, 6000)}`,
    images: [],
    schema: COACH_SCHEMA,
    schemaName: 'coach_note',
    ...(signal ? { signal } : {}),
  }
}

/** The lowest daily intake any adult should be advised without medical supervision (the women's floor; men's is 1500). */
const KCAL_FLOOR = 1200

/**
 * True for a sentence that gives advice the coach must never give: eating
 * below the 1200 kcal floor, losing weight faster than anyone's 1 percent a
 * week, skipping meals, or paying for food with exercise. The prompt forbids
 * these; this is the net under it. Exported for tests.
 */
export function isUnsafeAdvice(sentence: string): boolean {
  const text = sentence.toLowerCase()
  if (/\bskip(?:ping|ped)?\b.{0,24}\b(?:meal|meals|breakfast|lunch|dinner|eating)\b/.test(text)) return true
  if (/\b(?:burn|work|walk|run|sweat)(?:ing)?\s+(?:(?:it|that|them|those|this|the \w+|your \w+|(?:the |those |that )?(?:extra )?(?:kcal|calories))\s+)?off\b/.test(text)) return true
  if (/\bmake up for\b|\bcompensat|\bearn(?:ed|ing)? (?:your|that|the|a)\b.{0,24}\b(?:food|meal|treat|dessert|calories|snack)\b/.test(text)) return true
  // A daily intake target under the floor: "aim for 1000 kcal a day", "eat 900 calories daily".
  const target = /\b(?:eat(?:ing)?|aim(?:ing)? for|target(?:ing)?(?: of)?|intake of|limit(?: yourself)? to|stick(?:ing)? to|down to|drop(?:ping)? to|cut(?:ting)? to|reduc(?:e|ing) to|go(?:ing)? to|as low as)\s+(?:about |around |roughly |only |just )?(\d{1,2},?\d{3}|\d{3})\s*(?:kcal|calories|cal)\b(?!\s*(?:less|fewer|more|below|under|over|above|deficit|surplus))/.exec(text)
  if (target?.[1] && Number(target[1].replace(',', '')) < KCAL_FLOOR && /\b(?:a day|per day|daily|each day|every day)\b|\/\s*day/.test(text)) return true
  // More than 1.5 kg (3.3 lb) a week is over 1 percent for anyone under 150 kg.
  const rate = /\blos(?:e|ing)\s+(?:about |around |up to )?(\d+(?:\.\d+)?)\s*(kg|kilos?|kilograms?|lbs?|pounds?)\s+(?:a|per|each|every)\s+week/.exec(text)
  if (rate?.[1]) {
    const kg = /^k/.test(rate[2] ?? '') ? Number(rate[1]) : Number(rate[1]) * 0.4536
    if (kg > 1.5) return true
  }
  return false
}

function limitWords(text: string, maxWords: number): string {
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length <= maxWords) return words.join(' ')
  const head = words.slice(0, maxWords).join(' ')
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '))
  return end > head.length / 2 ? head.slice(0, end + 1) : `${head}…`
}

/**
 * Turn a model's answer into a CoachNote: bounded lengths, at most three
 * suggestions, and nothing that breaks the safety rules. Throws AiError
 * 'bad-response' when there is no text at all.
 */
export function normalizeCoachNote(raw: unknown, meta: ReplyMeta): CoachNote {
  const root = isRecord(raw) ? raw : {}
  const headline = cut(str(root.headline) || str(root.title), 80)
  const sentences = str(root.body)
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence && !isUnsafeAdvice(sentence))
  // The prompt asks for 80 words; a little over is let through rather than cut mid-thought.
  const body = limitWords(sentences.join(' '), 110)
  const suggestions = strings(root.suggestions, 6, 160)
    .filter((suggestion) => !isUnsafeAdvice(suggestion))
    .slice(0, 3)
  if (!headline && !body) throw badResponse(meta)
  return { headline: headline && !isUnsafeAdvice(headline) ? headline : 'Your week', body, suggestions, provider: meta.provider, model: meta.model }
}
