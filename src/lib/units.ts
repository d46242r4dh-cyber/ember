import type { UnitSystem } from './types'

export const KG_PER_LB = 0.45359237
export const CM_PER_IN = 2.54
export const ML_PER_FLOZ = 29.5735295625
export const G_PER_OZ = 28.349523125

export const kgToLb = (kg: number) => kg / KG_PER_LB
export const lbToKg = (lb: number) => lb * KG_PER_LB
export const cmToIn = (cm: number) => cm / CM_PER_IN
export const inToCm = (inches: number) => inches * CM_PER_IN

export function round(value: number, digits = 0): number {
  const f = 10 ** digits
  return Math.round((value + Number.EPSILON) * f) / f
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Body weight or load in the person's units, as a number. */
export function weightValue(kg: number, units: UnitSystem, digits = 1): number {
  return round(units === 'imperial' ? kgToLb(kg) : kg, digits)
}

export function weightUnit(units: UnitSystem): 'lb' | 'kg' {
  return units === 'imperial' ? 'lb' : 'kg'
}

/** "182.4 lb" / "82.7 kg" */
export function formatWeight(kg: number, units: UnitSystem, digits = 1): string {
  return `${formatNumber(weightValue(kg, units, digits), digits)} ${weightUnit(units)}`
}

/** A weight typed in the person's units, as kg. */
export function weightToKg(value: number, units: UnitSystem): number {
  return units === 'imperial' ? lbToKg(value) : value
}

export function formatHeight(cm: number, units: UnitSystem): string {
  if (units === 'metric') return `${Math.round(cm)} cm`
  const totalIn = Math.round(cmToIn(cm))
  return `${Math.floor(totalIn / 12)} ft ${totalIn % 12} in`
}

export function heightToFeetInches(cm: number): { feet: number; inches: number } {
  const totalIn = Math.round(cmToIn(cm))
  return { feet: Math.floor(totalIn / 12), inches: totalIn % 12 }
}

export function feetInchesToCm(feet: number, inches: number): number {
  return inToCm(feet * 12 + inches)
}

export function formatVolume(ml: number, units: UnitSystem): string {
  if (units === 'imperial') return `${formatNumber(round(ml / ML_PER_FLOZ, 0))} fl oz`
  return ml >= 1000 ? `${formatNumber(round(ml / 1000, 1), 1)} L` : `${Math.round(ml)} ml`
}

const numberFormats = new Map<number, Intl.NumberFormat>()

/** Locale-aware number with at most `digits` decimals and grouping ("1,240"). */
export function formatNumber(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return '–'
  let fmt = numberFormats.get(digits)
  if (!fmt) {
    fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: digits })
    numberFormats.set(digits, fmt)
  }
  return fmt.format(value)
}

/** Whole kilocalories with grouping. */
export function formatKcal(kcal: number): string {
  return formatNumber(Math.round(kcal))
}

/** Grams: one decimal under 10 g, otherwise whole. */
export function formatGrams(g: number): string {
  return formatNumber(g, g > 0 && g < 10 ? 1 : 0)
}

let shownMark: ',' | '.' | undefined

/** The decimal mark numbers are shown with on this device (formatNumber's locale): "," where they read "4,3". */
function shownDecimalMark(): ',' | '.' {
  if (shownMark === undefined) {
    try {
      shownMark = new Intl.NumberFormat().formatToParts(1.5).find((part) => part.type === 'decimal')?.value === ',' ? ',' : '.'
    } catch {
      shownMark = '.'
    }
  }
  return shownMark
}

/**
 * Parse what a person typed into a number field. Accepts "1,5" and "1.5",
 * ignores spaces and a trailing unit. Returns null when it isn't a number.
 * Where `decimalMark` (by default the one this device shows) is a comma, a lone
 * comma is always the decimal mark: it is the only separator on an iPhone's
 * decimal keypad there, so "0,250" kg is a quarter kilo.
 */
export function parseNumber(text: string, decimalMark: ',' | '.' = shownDecimalMark()): number | null {
  const cleaned = text.trim().replace(/\s/g, '').replace(/[^0-9.,-]+$/, '')
  if (cleaned === '' || cleaned === '-') return null
  let normalized = cleaned
  const lastComma = cleaned.lastIndexOf(',')
  const lastDot = cleaned.lastIndexOf('.')
  if (lastComma > -1 && lastDot > -1) {
    // Both present: the later one is the decimal separator.
    normalized = lastComma > lastDot ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned.replace(/,/g, '')
  } else if (lastComma > -1) {
    // Only commas: "1,5" is a decimal. "1,240" is a thousands group where decimals are written
    // with a dot; "0,250" never is one.
    normalized = decimalMark === '.' && /^-?[1-9]\d{0,2},\d{3}$/.test(cleaned)
      ? cleaned.replace(',', '')
      : cleaned.replace(/,/g, '.')
  }
  if (!/^-?\d*\.?\d+$|^-?\d+\.$/.test(normalized)) return null
  const value = Number(normalized)
  return Number.isFinite(value) ? value : null
}

export function defaultUnits(locale: string = typeof navigator === 'undefined' ? 'en-US' : navigator.language): UnitSystem {
  const region = locale.split('-')[1]?.toUpperCase()
  return region === 'US' || region === 'LR' || region === 'MM' || locale === 'en' ? 'imperial' : 'metric'
}
