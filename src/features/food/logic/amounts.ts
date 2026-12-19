/**
 * Amount maths for the food screens: which units a food can be measured in,
 * moving an amount between units, changing a logged item by hand, turning a
 * label reading into an item, and water amounts. Pure; nothing here reads the
 * clock or the database.
 */
import type { LabelReading } from '@/ai'
import { canonicalUnit, GRAMS_PER_UNIT, splitPortionLabel, unitKind } from '@/lib/food/portions'
import { defaultAmount, gramsForHit, nutrientsForHit, type FoodAmount, type FoodHit } from '@/lib/food/search'
import { newId } from '@/lib/id'
import { rescaleItem, roundNutrients, sanitizeNutrients, scaleNutrients, ZERO_NUTRIENTS } from '@/lib/nutrients'
import type { FoodItem, Nutrients, SavedFood, UnitSystem } from '@/lib/types'
import { clamp, formatNumber, ML_PER_FLOZ, round } from '@/lib/units'

export { formatAmount } from './format'

/** Largest amount a field accepts; the same ceiling the food search uses. */
export const MAX_QUANTITY = 100_000

/** Ceilings for values typed by hand, far above any real food, so a slipped decimal point cannot poison a day. */
const NUTRIENT_MAX: Record<CoreNutrient, number> = { kcal: 20_000, proteinG: 2_000, carbsG: 5_000, fatG: 2_000 }

export type CoreNutrient = 'kcal' | 'proteinG' | 'carbsG' | 'fatG'

export interface UnitChoice {
  /** The unit as stored on the item: "g", "oz", "cup, chopped", "serving". */
  unit: string
  /** What the picker shows: "cup, chopped (140 g)". */
  label: string
  /** Mass of one of this unit (millilitres for drinks labelled by volume); null when the food has no mass for it. */
  gramsPerUnit: number | null
}

/** A typed number made safe to store as a quantity: finite, 0 to 100,000, at most three decimals. Anything else is 0. */
export function cleanQuantity(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0
  return round(clamp(value, 0, MAX_QUANTITY), 3)
}

/** Round a converted amount the way a person would write it: whole grams, one decimal for ounces, two for counted units. */
export function tidyQuantity(quantity: number, unit: string): number {
  if (!Number.isFinite(quantity) || quantity < 0) return 0
  const u = canonicalUnit(unit)
  const capped = Math.min(quantity, MAX_QUANTITY)
  if (u === 'g' || u === 'ml') return round(capped, capped < 10 ? 1 : 0)
  if (unitKind(u) !== 'other') return round(capped, capped < 10 ? 2 : 1)
  return round(capped, 2)
}

function massLabel(grams: number, perMl: boolean | undefined): string {
  return `${formatNumber(grams, grams < 100 ? 1 : 0)} ${perMl ? 'ml' : 'g'}`
}

/**
 * The units a search result can be measured in: its own serving first, then
 * its household portions, then grams and ounces (millilitres and fluid ounces
 * for drinks labelled by volume). Only units whose nutrients can be worked out
 * for this food are offered.
 */
export function unitChoicesForHit(hit: FoodHit): UnitChoice[] {
  const choices: UnitChoice[] = []
  const seen = new Set<string>()
  const add = (unit: string) => {
    const key = canonicalUnit(unit)
    if (key === '' || seen.has(key)) return
    if (nutrientsForHit(hit, { quantity: 1, unit }) === null) return
    seen.add(key)
    const grams = gramsForHit(hit, { quantity: 1, unit })
    const measured = unitKind(unit) !== 'other'
    let label = measured ? key : unit
    if (key === 'serving' && hit.servingLabel && canonicalUnit(splitPortionLabel(hit.servingLabel).unit) !== 'serving') label = `serving (${hit.servingLabel})`
    else if (!measured && grams !== null && grams > 0) label = `${unit} (${massLabel(grams, hit.perMl)})`
    choices.push({ unit: measured ? key : unit, label, gramsPerUnit: grams !== null && grams > 0 ? grams : null })
  }
  add(defaultAmount(hit).unit)
  if (hit.perServing || (hit.servingGrams ?? 0) > 0) add('serving')
  for (const portion of hit.portions) add(splitPortionLabel(portion.label).unit)
  if (hit.perMl) {
    add('ml')
    add('fl oz')
  } else {
    add('g')
    add('oz')
  }
  return choices
}

/**
 * Move an amount of a food to another unit. The same mass stays, so "1 cup"
 * becomes "240 g" and "58 g" of bread becomes "2 slices". Between sizes of the
 * same piece ("large" to "medium" eggs) the count typed stays instead. Without
 * a mass to go by, a counted unit starts from that portion's own count.
 */
export function switchUnit(hit: FoodHit, from: FoodAmount, toUnit: string): FoodAmount {
  const target = canonicalUnit(toUnit)
  const grams = gramsForHit(hit, from)
  const perUnit = gramsForHit(hit, { quantity: 1, unit: toUnit })
  if (unitKind(toUnit) !== 'other') {
    if (grams !== null && perUnit !== null && perUnit > 0) return { quantity: tidyQuantity(grams / perUnit, toUnit), unit: target }
    return { quantity: target === 'g' || target === 'ml' ? 100 : 1, unit: target }
  }
  // Pieces within three times each other's mass are sizes of one thing; a serving can be several pieces.
  const fromPiece = unitKind(from.unit) === 'other' && canonicalUnit(from.unit) !== 'serving' && target !== 'serving' ? gramsForHit(hit, { quantity: 1, unit: from.unit }) : null
  if (fromPiece !== null && perUnit !== null && fromPiece > 0 && perUnit > 0 && Math.max(fromPiece, perUnit) <= 3 * Math.min(fromPiece, perUnit) && Number.isFinite(from.quantity) && from.quantity > 0) {
    return { quantity: from.quantity, unit: toUnit }
  }
  if (grams !== null && perUnit !== null && perUnit > 0) return { quantity: tidyQuantity(grams / perUnit, toUnit), unit: toUnit }
  const first = defaultAmount(hit)
  if (canonicalUnit(first.unit) === target) return first
  for (const portion of hit.portions) {
    const split = splitPortionLabel(portion.label)
    if (canonicalUnit(split.unit) === target) return { quantity: split.quantity, unit: toUnit }
  }
  return { quantity: 1, unit: toUnit }
}

/** Units that measure a liquid: an item logged in one of these may carry millilitres where its mass would be. */
const LIQUID_UNITS = new Set(['ml', 'cl', 'dl', 'l', 'fl oz'])

/**
 * The units a logged item can be shown in. An item with a known mass can move
 * between its own unit, grams and ounces without changing what was eaten;
 * anything else keeps the unit it has. Liquid measures are left alone because
 * their "grams" may be millilitres (see FoodHit.perMl).
 */
export function unitChoicesForItem(item: FoodItem): UnitChoice[] {
  const own = canonicalUnit(item.unit)
  const grams = item.grams
  const known = grams !== undefined && Number.isFinite(grams) && grams > 0 && item.quantity > 0
  if (!known || LIQUID_UNITS.has(own)) return [{ unit: item.unit, label: item.unit, gramsPerUnit: null }]
  const choices: UnitChoice[] = [{ unit: item.unit, label: unitKind(item.unit) === 'other' ? item.unit : own, gramsPerUnit: grams / item.quantity }]
  for (const unit of ['g', 'oz'] as const) {
    if (own !== unit) choices.push({ unit, label: unit, gramsPerUnit: GRAMS_PER_UNIT[unit] })
  }
  return choices
}

/** Show a logged item in another unit. The mass and the nutrients stay exactly as they are; only the number and its unit change. */
export function changeItemUnit(item: FoodItem, choice: UnitChoice): FoodItem {
  const grams = item.grams
  if (choice.gramsPerUnit === null || !(choice.gramsPerUnit > 0) || grams === undefined || !(grams > 0)) return item
  return { ...item, unit: choice.unit, quantity: tidyQuantity(grams / choice.gramsPerUnit, choice.unit) }
}

function checked(item: FoodItem): FoodItem {
  if (item.confidence === undefined) return item
  const { confidence: _dropped, ...rest } = item
  return rest
}

/**
 * The item at a new amount, scaled from `base` (the item as it stood before the
 * person started typing). Scaling always starts from the base so that passing
 * through zero on the way to "0.5" does not wipe the nutrients. A hand-checked
 * amount no longer carries the AI's confidence.
 */
export function scaleItemTo(base: FoodItem, quantity: number | null): FoodItem {
  return checked(rescaleItem(base, cleanQuantity(quantity)))
}

/**
 * Set one nutrient of an item by hand. The value is clamped to a sane range,
 * and the per-100 g reference is rebuilt from the new numbers (or dropped when
 * the mass is unknown) so a later change of amount scales from what was typed.
 */
export function setItemNutrient(item: FoodItem, key: CoreNutrient, value: number | null): FoodItem {
  const safe = value !== null && Number.isFinite(value) ? clamp(value, 0, NUTRIENT_MAX[key]) : 0
  const nutrients = roundNutrients({ ...item.nutrients, [key]: safe })
  const { per100g: _reference, ...rest } = checked(item)
  const next: FoodItem = { ...rest, nutrients }
  if (item.grams !== undefined && Number.isFinite(item.grams) && item.grams >= 1) next.per100g = roundNutrients(scaleNutrients(nutrients, 100 / item.grams))
  return next
}

/** An empty line for typing a food in by hand. */
export function blankItem(): FoodItem {
  return { id: newId(), name: '', quantity: 1, unit: 'serving', nutrients: { ...ZERO_NUTRIENTS }, source: 'manual' }
}

/** Fewest and most servings the label step accepts. */
export const LABEL_SERVINGS_MIN = 0.25
export const LABEL_SERVINGS_MAX = 50

/**
 * A loggable item from a nutrition label that was read from a photo: the
 * printed per-serving values times the servings eaten. Per-100 g values are
 * the printed ones when the label has them, otherwise worked out from the
 * serving's mass. Nothing here is estimated.
 */
export function labelToItem(reading: LabelReading, servings: number, name: string): FoodItem {
  const count = Number.isFinite(servings) ? clamp(servings, LABEL_SERVINGS_MIN, LABEL_SERVINGS_MAX) : 1
  const perServing = sanitizeNutrients(reading.perServing)
  const servingGrams = reading.servingGrams !== null && Number.isFinite(reading.servingGrams) && reading.servingGrams > 0 ? reading.servingGrams : null
  const item: FoodItem = {
    id: newId(),
    name: name.trim(),
    quantity: round(count, 2),
    unit: 'serving',
    nutrients: roundNutrients(scaleNutrients(perServing, count)),
    source: 'label',
  }
  if (reading.brand) item.brand = reading.brand
  if (servingGrams !== null) item.grams = round(servingGrams * count, 1)
  if (reading.per100g) item.per100g = roundNutrients(sanitizeNutrients(reading.per100g))
  else if (servingGrams !== null && servingGrams >= 1) item.per100g = roundNutrients(scaleNutrients(perServing, 100 / servingGrams))
  return item
}

/** A value on a nutrition label that can be corrected by hand before adding. */
export type LabelNutrient = CoreNutrient | 'sugarG' | 'fiberG' | 'satFatG' | 'sodiumMg'

// Upper bounds for one serving typed from a label: far above any real pack, low enough to catch a slipped decimal point.
const LABEL_MAX: Record<LabelNutrient, number> = { ...NUTRIENT_MAX, sugarG: 5_000, fiberG: 1_000, satFatG: 2_000, sodiumMg: 100_000 }

/** Heaviest serving the label step accepts, in grams. */
export const LABEL_SERVING_MAX_G = 5_000

/**
 * Correct one per-serving value of a label reading by hand. The value is
 * clamped; an emptied field counts as 0. The printed per-100 g column is
 * dropped, because it no longer matches what the person typed; labelToItem
 * works it out again from the serving's mass.
 */
export function correctLabelValue(reading: LabelReading, key: LabelNutrient, value: number | null): LabelReading {
  const safe = value !== null && Number.isFinite(value) ? clamp(value, 0, LABEL_MAX[key]) : 0
  return { ...reading, perServing: { ...sanitizeNutrients(reading.perServing), [key]: safe }, per100g: null }
}

/**
 * Correct the mass of one serving of a label reading. An emptied or zero field
 * means the mass is unknown. The printed serving text and per-100 g column are
 * dropped so they cannot contradict the typed mass.
 */
export function correctLabelServing(reading: LabelReading, grams: number | null): LabelReading {
  const safe = grams !== null && Number.isFinite(grams) && grams > 0 ? round(clamp(grams, 0, LABEL_SERVING_MAX_G), 1) : null
  return { ...reading, servingGrams: safe, servingLabel: '', per100g: null }
}

/** Fresh copies of a saved meal's items, ready to log again. */
export function copySavedItems(saved: Pick<SavedFood, 'items'>): FoodItem[] {
  return (Array.isArray(saved.items) ? saved.items : []).map((item) => {
    const { confidence: _dropped, ...rest } = item
    return { ...structuredClone(rest), id: newId(), source: 'saved' as const }
  })
}

/** The three macros as one quiet line: "31 g protein, 0 g carbs, 3.6 g fat". */
export function macroLine(n: Nutrients): string {
  const g = (value: number) => formatNumber(value, value > 0 && value < 10 ? 1 : 0)
  return `${g(n.proteinG)} g protein, ${g(n.carbsG)} g carbs, ${g(n.fatG)} g fat`
}

// ---------------------------------------------------------------- water

/** Most water one entry can hold; a guard against a slipped decimal point, not a recommendation. */
export const WATER_MAX_ML = 5_000

export interface WaterQuickAdd {
  /** "Glass" */
  name: string
  /** "250 ml" or "8 fl oz" */
  amount: string
  ml: number
}

/** The three one-tap amounts, in the person's units: 250, 500 and 750 ml, or 8, 16 and 24 fl oz. */
export function waterQuickAdds(units: UnitSystem): WaterQuickAdd[] {
  const names = ['Glass', 'Bottle', 'Large bottle']
  if (units === 'imperial') {
    return [8, 16, 24].map((floz, i) => ({ name: names[i] ?? '', amount: `${floz} fl oz`, ml: Math.round(floz * ML_PER_FLOZ) }))
  }
  return [250, 500, 750].map((ml, i) => ({ name: names[i] ?? '', amount: `${ml} ml`, ml }))
}

/** A typed water amount (ml, or fl oz for imperial units) as whole millilitres; null when it is not a usable amount. */
export function waterInputToMl(value: number | null, units: UnitSystem): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null
  const ml = Math.round(units === 'imperial' ? value * ML_PER_FLOZ : value)
  if (ml < 1 || ml > WATER_MAX_ML) return null
  return ml
}
