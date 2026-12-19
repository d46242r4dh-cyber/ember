import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import type { LabelReading } from '@/ai'
import type { FoodHit } from '@/lib/food/search'
import { nutrientsForHit } from '@/lib/food/search'
import type { FoodItem, Nutrients } from '@/lib/types'
import {
  blankItem,
  changeItemUnit,
  cleanQuantity,
  copySavedItems,
  formatAmount,
  correctLabelServing,
  correctLabelValue,
  labelToItem,
  macroLine,
  scaleItemTo,
  setItemNutrient,
  switchUnit,
  tidyQuantity,
  unitChoicesForHit,
  unitChoicesForItem,
  waterInputToMl,
  waterQuickAdds,
  WATER_MAX_ML,
} from './amounts'

const RICE: Nutrients = { kcal: 130, proteinG: 2.7, carbsG: 28.2, fatG: 0.3, fiberG: 0.4 }

const rice: FoodHit = {
  key: 'staple:1',
  name: 'White rice, cooked',
  source: 'staple',
  per100g: RICE,
  portions: [{ label: '1 cup', grams: 158 }, { label: '1 tbsp', grams: 9.9 }],
}

const biscuits: FoodHit = {
  key: 'off:1',
  name: 'Oat biscuits',
  brand: 'Nairn',
  source: 'off',
  per100g: { kcal: 450, proteinG: 8, carbsG: 60, fatG: 18 },
  perServing: { kcal: 113, proteinG: 2, carbsG: 15, fatG: 4.5 },
  servingGrams: 25,
  servingLabel: '2 biscuits (25g)',
  portions: [],
  scanned: true,
  barcode: '5000000000000',
}

const egg: FoodHit = {
  key: 'staple:2',
  name: 'Egg, whole, raw',
  source: 'staple',
  per100g: { kcal: 143, proteinG: 12.56, carbsG: 0.72, fatG: 9.51 },
  portions: [{ label: '1 large', grams: 50 }, { label: '1 extra large', grams: 56 }, { label: '1 jumbo', grams: 63 }, { label: '1 medium', grams: 44 }, { label: '1 small', grams: 38 }],
}

const bread: FoodHit = {
  key: 'staple:3',
  name: 'White bread',
  source: 'staple',
  per100g: { kcal: 266, proteinG: 8.85, carbsG: 49.42, fatG: 3.33 },
  portions: [{ label: '1 slice', grams: 29 }, { label: '1 slice, thin', grams: 20 }],
}

const pizza: FoodHit = {
  key: 'staple:4',
  name: 'Cheese pizza',
  source: 'staple',
  per100g: { kcal: 266, proteinG: 11.4, carbsG: 33.3, fatG: 9.7 },
  portions: [{ label: '1 slice', grams: 107 }, { label: '1 pizza', grams: 856 }],
}

const juice: FoodHit = { key: 'off:2', name: 'Orange juice', source: 'off', per100g: { kcal: 45, proteinG: 0.7, carbsG: 10, fatG: 0.1 }, portions: [], perMl: true }

const savedOnly: FoodHit = { key: 'saved:1', name: 'Usual breakfast', source: 'saved', perServing: { kcal: 420, proteinG: 25, carbsG: 40, fatG: 16 }, servingLabel: '1 serving', portions: [] }

function item(over: Partial<FoodItem> = {}): FoodItem {
  return { id: 'i1', name: 'Rice', quantity: 1, unit: 'cup', grams: 158, nutrients: { kcal: 205, proteinG: 4.3, carbsG: 44.6, fatG: 0.5 }, per100g: RICE, source: 'search', ...over }
}

describe('cleanQuantity and tidyQuantity', () => {
  it('turns anything unusable into 0 and clamps the rest', () => {
    expect(cleanQuantity(null)).toBe(0)
    expect(cleanQuantity(Number.NaN)).toBe(0)
    expect(cleanQuantity(Number.POSITIVE_INFINITY)).toBe(0)
    expect(cleanQuantity(-3)).toBe(0)
    expect(cleanQuantity(1e9)).toBe(100_000)
    expect(cleanQuantity(1.23456)).toBe(1.235)
  })

  it('rounds the way the unit is written', () => {
    expect(tidyQuantity(157.6, 'g')).toBe(158)
    expect(tidyQuantity(7.26, 'g')).toBe(7.3)
    expect(tidyQuantity(5.573, 'oz')).toBe(5.57)
    expect(tidyQuantity(12.34, 'oz')).toBe(12.3)
    expect(tidyQuantity(1.3333, 'slice')).toBe(1.33)
    expect(tidyQuantity(Number.NaN, 'g')).toBe(0)
    expect(tidyQuantity(-1, 'g')).toBe(0)
  })
})

describe('unitChoicesForHit', () => {
  it('offers the household portions, then grams and ounces', () => {
    const choices = unitChoicesForHit(rice)
    expect(choices.map((c) => c.unit)).toEqual(['cup', 'tbsp', 'g', 'oz'])
    expect(choices[0]?.label).toBe('cup')
    expect(choices[0]?.gramsPerUnit).toBeCloseTo(158)
    expect(choices[2]?.gramsPerUnit).toBe(1)
    expect(choices[3]?.gramsPerUnit).toBeCloseTo(28.35, 1)
  })

  it('puts the pack serving first and names what one serving is', () => {
    const choices = unitChoicesForHit(biscuits)
    expect(choices.map((c) => c.unit)).toEqual(['biscuits', 'serving', 'g', 'oz'])
    expect(choices[0]?.label).toBe('biscuits (12.5 g)')
    expect(choices[1]?.label).toBe('serving (2 biscuits (25g))')
    expect(choices[1]?.gramsPerUnit).toBe(25)
  })

  it('measures drinks labelled by volume in millilitres and fluid ounces', () => {
    expect(unitChoicesForHit(juice).map((c) => c.unit)).toEqual(['ml', 'fl oz'])
  })

  it('offers only servings when a food has no mass', () => {
    const choices = unitChoicesForHit(savedOnly)
    expect(choices.map((c) => c.unit)).toEqual(['serving'])
    expect(choices[0]?.gramsPerUnit).toBeNull()
  })

  it('only offers units whose nutrients resolve', () => {
    for (const hit of [rice, biscuits, juice, savedOnly]) {
      for (const choice of unitChoicesForHit(hit)) expect(nutrientsForHit(hit, { quantity: 1, unit: choice.unit })).not.toBeNull()
    }
  })
})

describe('switchUnit', () => {
  it('keeps the mass when moving to a measured unit', () => {
    expect(switchUnit(rice, { quantity: 1.5, unit: 'cup' }, 'g')).toEqual({ quantity: 237, unit: 'g' })
    expect(switchUnit(rice, { quantity: 1, unit: 'cup' }, 'oz')).toEqual({ quantity: 5.57, unit: 'oz' })
    expect(switchUnit(juice, { quantity: 250, unit: 'ml' }, 'fl oz')).toEqual({ quantity: 8.45, unit: 'fl oz' })
  })

  it('keeps the mass for cups and spoons too', () => {
    expect(switchUnit(rice, { quantity: 300, unit: 'g' }, 'cup')).toEqual({ quantity: 1.9, unit: 'cup' })
  })

  it('keeps the mass when moving to a counted unit, so the food logged stays the same', () => {
    expect(switchUnit(biscuits, { quantity: 40, unit: 'g' }, 'biscuits')).toEqual({ quantity: 3.2, unit: 'biscuits' })
    expect(switchUnit(biscuits, { quantity: 40, unit: 'g' }, 'serving')).toEqual({ quantity: 1.6, unit: 'serving' })
    expect(switchUnit(biscuits, { quantity: 4, unit: 'biscuits' }, 'serving')).toEqual({ quantity: 2, unit: 'serving' })
    expect(switchUnit(biscuits, { quantity: 1, unit: 'serving' }, 'biscuits')).toEqual({ quantity: 2, unit: 'biscuits' })
  })

  it('gives back the count typed after a look at grams', () => {
    const typed = { quantity: 2, unit: 'slice' }
    const inGrams = switchUnit(bread, typed, 'g')
    expect(inGrams).toEqual({ quantity: 58, unit: 'g' })
    expect(switchUnit(bread, inGrams, 'slice')).toEqual(typed)
    expect(switchUnit(bread, switchUnit(bread, typed, 'oz'), 'slice')).toEqual(typed)
    expect(nutrientsForHit(bread, switchUnit(bread, inGrams, 'slice'))?.kcal).toBeCloseTo(nutrientsForHit(bread, typed)?.kcal ?? 0, 0)
  })

  it('keeps the count typed when another size of the same piece is picked', () => {
    expect(switchUnit(egg, { quantity: 3, unit: 'large' }, 'medium')).toEqual({ quantity: 3, unit: 'medium' })
    expect(switchUnit(egg, { quantity: 2, unit: 'jumbo' }, 'small')).toEqual({ quantity: 2, unit: 'small' })
    expect(nutrientsForHit(egg, { quantity: 3, unit: 'medium' })?.kcal).toBeCloseTo(3 * 44 * 1.43, 0)
    expect(switchUnit(bread, { quantity: 2, unit: 'slice' }, 'slice, thin')).toEqual({ quantity: 2, unit: 'slice, thin' })
  })

  it('converts by mass between pieces of very different size', () => {
    // 2 slices are a quarter of the pizza, not 2 pizzas.
    expect(switchUnit(pizza, { quantity: 2, unit: 'slice' }, 'pizza')).toEqual({ quantity: 0.25, unit: 'pizza' })
    expect(switchUnit(pizza, { quantity: 1, unit: 'pizza' }, 'slice')).toEqual({ quantity: 8, unit: 'slice' })
  })

  it('falls back to a round number when the current amount has no mass', () => {
    expect(switchUnit(rice, { quantity: Number.NaN, unit: 'cup' }, 'g')).toEqual({ quantity: 100, unit: 'g' })
  })
})

describe('units of a logged item', () => {
  it('lets an item with a mass move between its unit, grams and ounces', () => {
    const choices = unitChoicesForItem(item())
    expect(choices.map((c) => c.unit)).toEqual(['cup', 'g', 'oz'])
    expect(choices[0]?.gramsPerUnit).toBe(158)
  })

  it('does not repeat grams', () => {
    expect(unitChoicesForItem(item({ unit: 'g', quantity: 158 })).map((c) => c.unit)).toEqual(['g', 'oz'])
  })

  it('keeps the unit when the mass is unknown, the amount is zero or the unit measures a liquid', () => {
    expect(unitChoicesForItem(item({ grams: undefined }))).toHaveLength(1)
    expect(unitChoicesForItem(item({ quantity: 0 }))).toHaveLength(1)
    expect(unitChoicesForItem(item({ unit: 'ml', quantity: 250, grams: 250 }))).toHaveLength(1)
  })

  it('changes the number and unit but never the nutrients or the mass', () => {
    const start = item()
    const grams = changeItemUnit(start, unitChoicesForItem(start)[1]!)
    expect(grams.quantity).toBe(158)
    expect(grams.unit).toBe('g')
    expect(grams.nutrients).toEqual(start.nutrients)
    expect(grams.grams).toBe(158)
    const ounces = changeItemUnit(start, unitChoicesForItem(start)[2]!)
    expect(ounces.quantity).toBe(5.57)
    const back = changeItemUnit(ounces, unitChoicesForItem(start)[0]!)
    expect(back.quantity).toBe(1)
    expect(back.unit).toBe('cup')
  })

  it('leaves an item without a mass alone', () => {
    const start = item({ grams: undefined })
    expect(changeItemUnit(start, { unit: 'g', label: 'g', gramsPerUnit: 1 })).toBe(start)
  })
})

describe('scaleItemTo', () => {
  it('recomputes from per-100 g values when the mass is known', () => {
    const next = scaleItemTo(item(), 2)
    expect(next.quantity).toBe(2)
    expect(next.grams).toBe(316)
    expect(next.nutrients.kcal).toBe(411)
  })

  it('scales in proportion when there is no reference', () => {
    const next = scaleItemTo(item({ grams: undefined, per100g: undefined }), 0.5)
    expect(next.nutrients.kcal).toBe(103)
    expect(next.nutrients.carbsG).toBe(22.3)
  })

  it('survives typing through zero because it always scales from the base', () => {
    const base = item()
    const zero = scaleItemTo(base, 0)
    expect(zero.nutrients.kcal).toBe(0)
    const half = scaleItemTo(base, 0.5)
    expect(half.nutrients.kcal).toBe(103)
    expect(half.grams).toBe(79)
  })

  it('treats an empty or broken field as zero and never produces NaN', () => {
    for (const bad of [null, Number.NaN, Number.POSITIVE_INFINITY, -4]) {
      const next = scaleItemTo(item(), bad)
      expect(next.quantity).toBe(0)
      for (const value of Object.values(next.nutrients)) expect(Number.isFinite(value)).toBe(true)
    }
  })

  it('drops the AI confidence once a person has set the amount', () => {
    expect(scaleItemTo(item({ confidence: 0.3 }), 2).confidence).toBeUndefined()
  })
})

describe('setItemNutrient', () => {
  it('sets the value and rebuilds the per-100 g reference from it', () => {
    const next = setItemNutrient(item({ confidence: 0.4 }), 'kcal', 316)
    expect(next.nutrients.kcal).toBe(316)
    expect(next.per100g?.kcal).toBe(200)
    expect(next.confidence).toBeUndefined()
    expect(scaleItemTo(next, 2).nutrients.kcal).toBe(632)
  })

  it('drops the reference when the mass is unknown', () => {
    const next = setItemNutrient(item({ grams: undefined }), 'proteinG', 12)
    expect(next.per100g).toBeUndefined()
    expect(next.nutrients.proteinG).toBe(12)
  })

  it('clamps and cleans what was typed', () => {
    expect(setItemNutrient(item(), 'kcal', -50).nutrients.kcal).toBe(0)
    expect(setItemNutrient(item(), 'kcal', 9e9).nutrients.kcal).toBe(20_000)
    expect(setItemNutrient(item(), 'fatG', null).nutrients.fatG).toBe(0)
    expect(setItemNutrient(item(), 'carbsG', Number.NaN).nutrients.carbsG).toBe(0)
  })

  it('does not change the item it was given', () => {
    const start = item()
    setItemNutrient(start, 'kcal', 1)
    expect(start.nutrients.kcal).toBe(205)
  })
})

describe('labelToItem', () => {
  const reading: LabelReading = {
    readable: true,
    name: 'Greek yoghurt',
    brand: 'Fage',
    servingLabel: '170 g',
    servingGrams: 170,
    servingsPerContainer: 1,
    perServing: { kcal: 160, proteinG: 17, carbsG: 6, fatG: 8, sugarG: 6, sodiumMg: 60 },
    per100g: null,
    confidence: 0.9,
    provider: 'gemini',
    model: 'test',
  }

  it('multiplies the printed serving by the servings eaten', () => {
    const made = labelToItem(reading, 1.5, '  Greek yoghurt ')
    expect(made.name).toBe('Greek yoghurt')
    expect(made.quantity).toBe(1.5)
    expect(made.unit).toBe('serving')
    expect(made.grams).toBe(255)
    expect(made.nutrients).toEqual({ kcal: 240, proteinG: 25.5, carbsG: 9, fatG: 12, sugarG: 9, sodiumMg: 90 })
    expect(made.per100g?.kcal).toBe(94)
    expect(made.source).toBe('label')
    expect(made.brand).toBe('Fage')
  })

  it('prefers the printed per-100 g column and copes with no serving mass', () => {
    const made = labelToItem({ ...reading, servingGrams: null, per100g: { kcal: 97, proteinG: 10, carbsG: 3.6, fatG: 5 } }, 1, 'Yoghurt')
    expect(made.grams).toBeUndefined()
    expect(made.per100g?.kcal).toBe(97)
    const none = labelToItem({ ...reading, servingGrams: null }, 1, 'Yoghurt')
    expect(none.per100g).toBeUndefined()
  })

  it('takes a value corrected by hand and rebuilds the per-100 g values from it', () => {
    const printed = { ...reading, per100g: { kcal: 94, proteinG: 10, carbsG: 3.5, fatG: 4.7 } }
    const fixed = correctLabelValue(printed, 'kcal', 170)
    expect(fixed.perServing.kcal).toBe(170)
    expect(fixed.perServing.proteinG).toBe(17)
    expect(fixed.per100g).toBeNull()
    expect(labelToItem(fixed, 1, 'x').per100g?.kcal).toBe(100)
    expect(printed.perServing.kcal).toBe(160)
  })

  it('clamps corrected values and treats an emptied field as zero', () => {
    expect(correctLabelValue(reading, 'kcal', 1e9).perServing.kcal).toBe(20000)
    expect(correctLabelValue(reading, 'sodiumMg', -5).perServing.sodiumMg).toBe(0)
    expect(correctLabelValue(reading, 'fatG', null).perServing.fatG).toBe(0)
    expect(correctLabelValue(reading, 'proteinG', Number.NaN).perServing.proteinG).toBe(0)
    expect(correctLabelValue(reading, 'fiberG', 3).perServing.fiberG).toBe(3)
  })

  it('takes a corrected serving mass, or none', () => {
    const fixed = correctLabelServing({ ...reading, servingLabel: '1 pot (170 g)' }, 150)
    expect(fixed.servingGrams).toBe(150)
    expect(fixed.servingLabel).toBe('')
    expect(labelToItem(fixed, 2, 'x').grams).toBe(300)
    expect(labelToItem(fixed, 1, 'x').per100g?.kcal).toBe(107)
    expect(correctLabelServing(reading, null).servingGrams).toBeNull()
    expect(correctLabelServing(reading, 0).servingGrams).toBeNull()
    expect(correctLabelServing(reading, 1e9).servingGrams).toBe(5000)
    expect(labelToItem(correctLabelServing(reading, null), 1, 'x').grams).toBeUndefined()
  })

  it('clamps the servings and cleans broken numbers', () => {
    expect(labelToItem(reading, 0, 'x').quantity).toBe(0.25)
    expect(labelToItem(reading, 999, 'x').quantity).toBe(50)
    expect(labelToItem(reading, Number.NaN, 'x').quantity).toBe(1)
    const broken = labelToItem({ ...reading, perServing: { kcal: Number.NaN, proteinG: -3, carbsG: 6, fatG: Number.POSITIVE_INFINITY } }, 1, 'x')
    expect(broken.nutrients).toEqual({ kcal: 0, proteinG: 0, carbsG: 6, fatG: 0 })
  })
})

describe('small helpers', () => {
  it('makes an empty manual line', () => {
    const a = blankItem()
    const b = blankItem()
    expect(a.name).toBe('')
    expect(a.source).toBe('manual')
    expect(a.id).not.toBe(b.id)
    a.nutrients.kcal = 5
    expect(b.nutrients.kcal).toBe(0)
  })

  it('copies saved items with new ids and no confidence', () => {
    const original = item({ confidence: 0.3 })
    const [copy] = copySavedItems({ items: [original] })
    expect(copy?.id).not.toBe(original.id)
    expect(copy?.source).toBe('saved')
    expect(copy?.confidence).toBeUndefined()
    expect(copy?.nutrients).toEqual(original.nutrients)
    expect(copy?.nutrients).not.toBe(original.nutrients)
  })

  it('writes amounts plainly', () => {
    expect(formatAmount(180, 'g')).toBe('180 g')
    expect(formatAmount(2, 'slice')).toBe('2 slices')
    expect(formatAmount(1, 'slice')).toBe('1 slice')
    expect(formatAmount(1.5, 'cup')).toBe('1.5 cups')
    expect(formatAmount(2, 'cup, chopped')).toBe('2 cup, chopped')
    expect(formatAmount(2, 'medium')).toBe('2 medium')
    expect(formatAmount(Number.NaN, 'g')).toBe('0 g')
  })

  it('writes the macros on one line', () => {
    expect(macroLine({ kcal: 165, proteinG: 31, carbsG: 0, fatG: 3.6 })).toBe('31 g protein, 0 g carbs, 3.6 g fat')
  })
})

describe('water', () => {
  it('offers 250, 500 and 750 ml in metric', () => {
    expect(waterQuickAdds('metric').map((q) => [q.name, q.amount, q.ml])).toEqual([
      ['Glass', '250 ml', 250],
      ['Bottle', '500 ml', 500],
      ['Large bottle', '750 ml', 750],
    ])
  })

  it('offers 8, 16 and 24 fl oz in imperial, stored as millilitres', () => {
    expect(waterQuickAdds('imperial').map((q) => [q.amount, q.ml])).toEqual([
      ['8 fl oz', 237],
      ['16 fl oz', 473],
      ['24 fl oz', 710],
    ])
  })

  it('converts a typed amount and refuses unusable ones', () => {
    expect(waterInputToMl(330, 'metric')).toBe(330)
    expect(waterInputToMl(12, 'imperial')).toBe(355)
    expect(waterInputToMl(0, 'metric')).toBeNull()
    expect(waterInputToMl(-5, 'metric')).toBeNull()
    expect(waterInputToMl(null, 'metric')).toBeNull()
    expect(waterInputToMl(Number.NaN, 'metric')).toBeNull()
    expect(waterInputToMl(WATER_MAX_ML + 1, 'metric')).toBeNull()
    expect(waterInputToMl(WATER_MAX_ML, 'metric')).toBe(WATER_MAX_ML)
  })
})
