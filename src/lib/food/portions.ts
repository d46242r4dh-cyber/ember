/**
 * Portion maths: turning "1 1/2 cups" or "2 tbsp (32 g)" into grams.
 *
 * Everything here is pure. Conversion factors are exact definitions:
 *   - 1 oz = 28.349523125 g and 1 lb = 453.59237 g (international avoirdupois, 1959).
 *   - 1 US fl oz = 29.5735295625 ml; US customary cup = 8 fl oz (236.59 ml),
 *     tablespoon = 1/2 fl oz, teaspoon = 1/6 fl oz.
 * A volume only becomes a mass through a density, which is never guessed: it
 * comes from the caller or from a measured household portion of the same food.
 */
import { G_PER_OZ, KG_PER_LB, ML_PER_FLOZ } from '@/lib/units'

export interface Portion {
  /** As a person says it, amount first: "1 cup, chopped", "2 slices", "1/2 breast". */
  label: string
  /** Mass of the whole labelled amount. */
  grams: number
}

export type MassUnit = 'g' | 'kg' | 'oz' | 'lb'
export type VolumeUnit = 'ml' | 'cl' | 'dl' | 'l' | 'tsp' | 'tbsp' | 'fl oz' | 'cup'

export const GRAMS_PER_UNIT: Readonly<Record<MassUnit, number>> = {
  g: 1,
  kg: 1000,
  oz: G_PER_OZ,
  lb: KG_PER_LB * 1000,
}

export const ML_PER_UNIT: Readonly<Record<VolumeUnit, number>> = {
  ml: 1,
  cl: 10,
  dl: 100,
  l: 1000,
  tsp: ML_PER_FLOZ / 6,
  tbsp: ML_PER_FLOZ / 2,
  'fl oz': ML_PER_FLOZ,
  cup: ML_PER_FLOZ * 8,
}

/** Largest amount accepted anywhere in this module; anything above is a typo or junk data. */
const MAX_AMOUNT = 100_000

const UNIT_ALIASES: Readonly<Record<string, MassUnit | VolumeUnit>> = {
  g: 'g', gr: 'g', grs: 'g', gm: 'g', gms: 'g', gram: 'g', grams: 'g', gramme: 'g', grammes: 'g',
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg', kilogramme: 'kg', kilogrammes: 'kg',
  oz: 'oz', ounce: 'oz', ounces: 'oz',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  ml: 'ml', mls: 'ml', milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', cc: 'ml',
  cl: 'cl', centiliter: 'cl', centiliters: 'cl', centilitre: 'cl', centilitres: 'cl',
  dl: 'dl', deciliter: 'dl', deciliters: 'dl', decilitre: 'dl', decilitres: 'dl',
  l: 'l', lt: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  tsp: 'tsp', tsps: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp',
  tbsp: 'tbsp', tbsps: 'tbsp', tbs: 'tbsp', tbl: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp',
  'fl oz': 'fl oz', floz: 'fl oz', 'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz', 'fluid oz': 'fl oz', 'oz fl': 'fl oz',
  cup: 'cup', cups: 'cup',
}

const VULGAR_FRACTIONS: Readonly<Record<string, number>> = {
  '\u00bd': 1 / 2, '\u2153': 1 / 3, '\u2154': 2 / 3, '\u00bc': 1 / 4, '\u00be': 3 / 4,
  '\u2155': 1 / 5, '\u2156': 2 / 5, '\u2157': 3 / 5, '\u2158': 4 / 5, '\u2159': 1 / 6, '\u215a': 5 / 6,
  '\u215b': 1 / 8, '\u215c': 3 / 8, '\u215d': 5 / 8, '\u215e': 7 / 8,
}

const VULGAR = Object.keys(VULGAR_FRACTIONS).join('')
const NUM = '\\d+(?:[.,]\\d+)?|[.,]\\d+'
/** An amount at the start of a string: "1 1/2", "1-1/2", "3/4", "1\u00bd", "\u00bd", "0,5", "2". */
const LEADING_AMOUNT = new RegExp(`^\\s*(?:\\d+\\s*[${VULGAR}]|[${VULGAR}]|\\d+(?:\\s+|-)\\d+\\s*/\\s*\\d+|\\d+\\s*/\\s*\\d+|${NUM})`)
/** A metric or avoirdupois mass anywhere in a string: "(32 g)", "= 125g", "1.5 oz". */
const MASS_ANYWHERE = new RegExp(`(${NUM})\\s*(kg|g|grams?|gr|oz|lbs?)(?![a-z])`, 'gi')
const VOLUME_ANYWHERE = new RegExp(`(${NUM})\\s*(ml|cl|dl|l|litres?|liters?|fl\\.?\\s*oz)(?![a-z])`, 'gi')

function isMassUnit(unit: string): unit is MassUnit {
  return Object.hasOwn(GRAMS_PER_UNIT, unit)
}

function isVolumeUnit(unit: string): unit is VolumeUnit {
  return Object.hasOwn(ML_PER_UNIT, unit)
}

function validAmount(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= MAX_AMOUNT
}

/** Tidy a unit as typed: lower case, single spaces, no dots, known spellings mapped ("Tablespoons" -> "tbsp", "fl. oz." -> "fl oz"). */
export function canonicalUnit(unit: string): string {
  const cleaned = unit.toLowerCase().replace(/\./g, ' ').replace(/\s+/g, ' ').trim()
  return UNIT_ALIASES[cleaned] ?? cleaned
}

/** Which kind of unit this is once canonical: a mass, a volume, or something only the food can define ("slice"). */
export function unitKind(unit: string): 'mass' | 'volume' | 'other' {
  const u = canonicalUnit(unit)
  return isMassUnit(u) ? 'mass' : isVolumeUnit(u) ? 'volume' : 'other'
}

/** Grams in a mass amount ("oz", "lb", "kg", "g" and their spellings); null for any other unit or a bad number. */
export function massToGrams(quantity: number, unit: string): number | null {
  const u = canonicalUnit(unit)
  if (!isMassUnit(u) || !validAmount(quantity)) return null
  return quantity * GRAMS_PER_UNIT[u]
}

/** Millilitres in a volume amount (ml, cl, dl, l, tsp, tbsp, fl oz, US cup); null for any other unit or a bad number. */
export function volumeToMl(quantity: number, unit: string): number | null {
  const u = canonicalUnit(unit)
  if (!isVolumeUnit(u) || !validAmount(quantity)) return null
  return quantity * ML_PER_UNIT[u]
}

function parseDecimal(text: string): number {
  return Number(text.replace(',', '.'))
}

/**
 * Parse an amount a person typed: "2", "1.5", "0,5", "1/2", "1 1/2", "1-1/2", "1\u00bd".
 * Returns null for anything else, for a zero denominator, and for values outside 0..100000.
 */
export function parseAmount(text: string): number | null {
  const s = text.trim()
  if (s === '') return null
  let value: number
  let m: RegExpExecArray | null
  if ((m = new RegExp(`^(\\d+)?\\s*([${VULGAR}])$`).exec(s))) {
    value = (m[1] ? Number(m[1]) : 0) + (VULGAR_FRACTIONS[m[2] ?? ''] ?? NaN)
  } else if ((m = /^(?:(\d+)(?:\s+|-))?(\d+)\s*\/\s*(\d+)$/.exec(s))) {
    const denominator = Number(m[3])
    if (denominator === 0) return null
    value = (m[1] ? Number(m[1]) : 0) + Number(m[2]) / denominator
  } else if (new RegExp(`^(?:${NUM})$`).test(s)) {
    value = parseDecimal(s)
  } else {
    return null
  }
  return validAmount(value) ? value : null
}

/**
 * Split a portion label into its amount and the rest: "1/2 breast, bone removed" ->
 * { quantity: 0.5, unit: "breast, bone removed" }. A label with no amount counts as 1.
 */
export function splitPortionLabel(label: string): { quantity: number; unit: string } {
  const text = label.trim()
  const lead = LEADING_AMOUNT.exec(text)
  if (lead) {
    const quantity = parseAmount(lead[0])
    const unit = text.slice(lead[0].length).trim()
    // "0 cup" is nonsense; read it as one of the unit rather than dividing by zero later.
    if (quantity !== null) return { quantity: quantity > 0 ? quantity : 1, unit: unit === '' ? 'serving' : unit }
  }
  return { quantity: 1, unit: text === '' ? 'serving' : text }
}

export interface ServingSize {
  quantity: number
  /** Canonical for known units ("g", "tbsp", "fl oz"); otherwise the words as written, lower case ("bar", "biscuits"). */
  unit: string
  /** Mass of the whole serving when the text states one. */
  grams?: number
  /** Volume of the whole serving when the text states one and no mass. */
  ml?: number
}

function firstMeasure(text: string, pattern: RegExp, convert: (quantity: number, unit: string) => number | null, prefer: RegExp): number | undefined {
  let fallback: number | undefined
  for (const m of text.matchAll(pattern)) {
    const value = convert(parseDecimal(m[1] ?? ''), m[2] ?? '')
    if (value === null || value <= 0) continue
    if (prefer.test(m[2] ?? '')) return value
    fallback ??= value
  }
  return fallback
}

/**
 * Read a serving-size string as printed on packs and stored by Open Food Facts:
 * "30g", "2 tbsp (32 g)", "1 bar (40 g)", "250 ml", "2 biscuits (25g)", "1 cup (240ml)", "0,5 l".
 * The leading amount and unit describe the serving as a person counts it; a mass
 * found anywhere in the text gives `grams` (metric preferred over ounces), else a
 * volume gives `ml`. Returns null when the text has neither a number nor a word.
 */
export function parseServingSize(text: string): ServingSize | null {
  const cleaned = text
    .replace(/\u00a0/g, ' ')
    .replace(/\u212e/g, ' ')
    .replace(/^\s*(?:about|approx(?:imately)?\.?|ca\.?|env(?:iron)?\.?|per|pour|par)\s+/i, '')
    .trim()
  if (cleaned === '') return null

  const lead = LEADING_AMOUNT.exec(cleaned)
  const leadQuantity = lead ? parseAmount(lead[0]) : null
  const rest = (lead && leadQuantity !== null ? cleaned.slice(lead[0].length) : cleaned).trim()
  // The unit is what follows the amount, up to a bracket, slash, equals sign or the next number.
  const unitText = (/^[^(\[/=\d]*/.exec(rest)?.[0] ?? '').replace(/[\s,;:.-]+$/, '').trim()
  if (leadQuantity === null && !/[a-z]/i.test(unitText)) return null

  const quantity = leadQuantity !== null && leadQuantity > 0 ? leadQuantity : 1
  const unit = unitText === '' ? 'serving' : canonicalUnit(unitText)
  const out: ServingSize = { quantity, unit }

  // A metric amount up front is the serving itself. Otherwise a measure printed
  // alongside ("1 cup (240ml)", "1 oz (28 g)") is the maker's own figure and wins
  // over converting the household unit.
  const metricLead = leadQuantity !== null && /^(?:g|kg|ml|cl|dl|l)$/.test(unit)
  const leadGrams = leadQuantity !== null ? massToGrams(quantity, unit) : null
  const leadMl = leadQuantity !== null ? volumeToMl(quantity, unit) : null
  const grams = (metricLead ? leadGrams : null) ?? firstMeasure(cleaned, MASS_ANYWHERE, massToGrams, /^k?g/i)
  if (grams !== null && grams !== undefined && grams > 0 && validAmount(grams)) {
    out.grams = grams
    return out
  }
  const ml = (metricLead ? leadMl : null) ?? firstMeasure(cleaned, VOLUME_ANYWHERE, volumeToMl, /^[mcd]?l/i)
  if (ml !== null && ml !== undefined && ml > 0 && validAmount(ml)) {
    out.ml = ml
    return out
  }
  if (leadGrams !== null && leadGrams > 0) out.grams = leadGrams
  else if (leadMl !== null && leadMl > 0) out.ml = leadMl
  return out
}

/** Lower case, single spaces, plurals folded, so "Slices" matches "slice" and "cup, chopped" matches "Cup,  Chopped". */
function unitKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.]/g, '')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[a-z]{3,}/g, (word) => (word.endsWith('ss') ? word : word.replace(/(ch|sh|x|z)es$/, '$1').replace(/s$/, '')))
}

/** The head of a portion unit: "cup, chopped or diced" -> "cup"; 'medium (7" long)' -> "medium". */
function unitHead(unit: string): string {
  return (/^[^,(]*/.exec(unit)?.[0] ?? unit).trim()
}

interface ParsedPortion {
  quantity: number
  unit: string
  grams: number
}

function usablePortions(portions: readonly Portion[] | undefined): ParsedPortion[] {
  const out: ParsedPortion[] = []
  for (const p of portions ?? []) {
    if (!p || typeof p.label !== 'string' || !Number.isFinite(p.grams) || p.grams <= 0) continue
    out.push({ ...splitPortionLabel(p.label), grams: p.grams })
  }
  return out
}

export interface GramsForOptions {
  /** Household portions of this food, e.g. from the staples table or a product's serving. */
  portions?: readonly Portion[]
  /** Density used for volume units when no portion settles it. Water is 1. */
  densityGPerMl?: number
}

/**
 * Mass in grams of `quantity` x `unit` of a food, or null when it cannot be known.
 *
 * Order of evidence: (1) mass units convert exactly; (2) a portion of this food
 * whose label matches the unit ("cup, chopped", or just "cup", "slice", "medium");
 * (3) for volume units, the given density; (4) for volume units, a density worked
 * out from any portion of the food that is itself a volume ("1 cup" = 240 g lets
 * "2 tbsp" resolve). No density is ever assumed.
 */
export function gramsFor(quantity: number, unit: string, options: GramsForOptions = {}): number | null {
  if (!validAmount(quantity)) return null
  const mass = massToGrams(quantity, unit)
  if (mass !== null) return mass

  const portions = usablePortions(options.portions)
  const wanted = unitKey(canonicalUnit(unit) === unit.toLowerCase().trim() ? unit : canonicalUnit(unit))
  const wantedAlt = unitKey(unit)
  const match =
    portions.find((p) => unitKey(p.unit) === wanted || unitKey(p.unit) === wantedAlt) ??
    portions.find((p) => {
      const head = unitKey(canonicalUnit(unitHead(p.unit)))
      return head === wanted || head === wantedAlt
    })
  if (match) return finite((quantity * match.grams) / match.quantity)

  const ml = volumeToMl(quantity, unit)
  if (ml === null) return null
  const density = options.densityGPerMl
  if (density !== undefined && Number.isFinite(density) && density > 0 && density <= 25) return finite(ml * density)
  for (const p of portions) {
    const portionMl = volumeToMl(p.quantity, unitHead(p.unit))
    if (portionMl !== null && portionMl > 0) return finite((ml * p.grams) / portionMl)
  }
  return null
}

function finite(value: number): number | null {
  return Number.isFinite(value) && value >= 0 ? value : null
}
