import type { FoodItem, Nutrients } from './types'

export const ZERO_NUTRIENTS: Nutrients = { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 }

const OPTIONAL_KEYS = ['fiberG', 'sugarG', 'satFatG', 'sodiumMg', 'alcoholG'] as const
const CORE_KEYS = ['kcal', 'proteinG', 'carbsG', 'fatG'] as const

/** Energy implied by the macronutrients (Atwater factors: 4/4/9, alcohol 7). */
export function kcalFromMacros(n: Pick<Nutrients, 'proteinG' | 'carbsG' | 'fatG'> & { alcoholG?: number }): number {
  return 4 * n.proteinG + 4 * n.carbsG + 9 * n.fatG + 7 * (n.alcoholG ?? 0)
}

export function addNutrients(a: Nutrients, b: Nutrients): Nutrients {
  const out: Nutrients = {
    kcal: a.kcal + b.kcal,
    proteinG: a.proteinG + b.proteinG,
    carbsG: a.carbsG + b.carbsG,
    fatG: a.fatG + b.fatG,
  }
  for (const key of OPTIONAL_KEYS) {
    if (a[key] !== undefined || b[key] !== undefined) out[key] = (a[key] ?? 0) + (b[key] ?? 0)
  }
  return out
}

export function sumNutrients(list: readonly Nutrients[]): Nutrients {
  return list.reduce(addNutrients, { ...ZERO_NUTRIENTS })
}

export function scaleNutrients(n: Nutrients, factor: number): Nutrients {
  const out: Nutrients = {
    kcal: n.kcal * factor,
    proteinG: n.proteinG * factor,
    carbsG: n.carbsG * factor,
    fatG: n.fatG * factor,
  }
  for (const key of OPTIONAL_KEYS) {
    const v = n[key]
    if (v !== undefined) out[key] = v * factor
  }
  return out
}

/** Round for storage: whole kcal and mg, one decimal for grams. */
export function roundNutrients(n: Nutrients): Nutrients {
  const r1 = (v: number) => Math.round(v * 10) / 10
  const out: Nutrients = {
    kcal: Math.round(n.kcal),
    proteinG: r1(n.proteinG),
    carbsG: r1(n.carbsG),
    fatG: r1(n.fatG),
  }
  if (n.fiberG !== undefined) out.fiberG = r1(n.fiberG)
  if (n.sugarG !== undefined) out.sugarG = r1(n.sugarG)
  if (n.satFatG !== undefined) out.satFatG = r1(n.satFatG)
  if (n.sodiumMg !== undefined) out.sodiumMg = Math.round(n.sodiumMg)
  if (n.alcoholG !== undefined) out.alcoholG = r1(n.alcoholG)
  return out
}

/** Make untrusted numbers safe: finite, non-negative, core fields present. */
export function sanitizeNutrients(input: Partial<Record<keyof Nutrients, unknown>> | null | undefined): Nutrients {
  const num = (v: unknown) => {
    const n = typeof v === 'string' ? Number(v) : (v as number)
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0
  }
  const src = input ?? {}
  const out: Nutrients = { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 }
  for (const key of CORE_KEYS) out[key] = num(src[key])
  for (const key of OPTIONAL_KEYS) {
    if (src[key] !== undefined && src[key] !== null) out[key] = num(src[key])
  }
  return out
}

export function itemTotals(items: readonly FoodItem[]): Nutrients {
  return roundNutrients(sumNutrients(items.map((i) => i.nutrients)))
}

/**
 * Change the amount of an item. If per-100 g values and a mass are known the
 * nutrients are recomputed from them, otherwise everything scales in proportion.
 */
export function rescaleItem(item: FoodItem, nextQuantity: number): FoodItem {
  if (!(nextQuantity >= 0) || !Number.isFinite(nextQuantity)) return item
  if (item.quantity <= 0) return { ...item, quantity: nextQuantity }
  const factor = nextQuantity / item.quantity
  const grams = item.grams !== undefined ? item.grams * factor : undefined
  const nutrients = item.per100g && grams !== undefined
    ? scaleNutrients(item.per100g, grams / 100)
    : scaleNutrients(item.nutrients, factor)
  return {
    ...item,
    quantity: nextQuantity,
    ...(grams !== undefined ? { grams: Math.round(grams * 10) / 10 } : {}),
    nutrients: roundNutrients(nutrients),
  }
}

/** Share of energy from each macro, 0..1, summing to 1 (or all 0 when there is no energy). */
export function macroSplit(n: Pick<Nutrients, 'proteinG' | 'carbsG' | 'fatG'>): { protein: number; carbs: number; fat: number } {
  const p = 4 * n.proteinG
  const c = 4 * n.carbsG
  const f = 9 * n.fatG
  const total = p + c + f
  if (total <= 0) return { protein: 0, carbs: 0, fat: 0 }
  return { protein: p / total, carbs: c / total, fat: f / total }
}
