import { describe, expect, it } from 'vitest'
import { canonicalUnit, gramsFor, massToGrams, parseAmount, parseServingSize, splitPortionLabel, unitKind, volumeToMl } from './portions'

describe('unit conversion', () => {
  it('converts mass units to grams', () => {
    expect(massToGrams(250, 'g')).toBe(250)
    expect(massToGrams(1.2, 'kg')).toBeCloseTo(1200, 6)
    expect(massToGrams(1, 'oz')).toBeCloseTo(28.3495, 3)
    expect(massToGrams(1, 'lb')).toBeCloseTo(453.592, 3)
    expect(massToGrams(2, 'Ounces')).toBeCloseTo(56.699, 3)
    expect(massToGrams(1, 'cup')).toBeNull()
  })

  it('converts volume units to millilitres', () => {
    expect(volumeToMl(1, 'cup')).toBeCloseTo(236.6, 1)
    expect(volumeToMl(1, 'tbsp')).toBeCloseTo(14.79, 2)
    expect(volumeToMl(1, 'tsp')).toBeCloseTo(4.93, 2)
    expect(volumeToMl(8, 'fl oz')).toBeCloseTo(236.6, 1)
    expect(volumeToMl(0.5, 'l')).toBe(500)
    expect(volumeToMl(33, 'cl')).toBe(330)
    expect(volumeToMl(3, 'tsp')).toBeCloseTo(volumeToMl(1, 'tbsp') ?? 0, 9)
    expect(volumeToMl(1, 'g')).toBeNull()
  })

  it('rejects numbers that are not amounts', () => {
    for (const bad of [NaN, Infinity, -Infinity, -1, 1e9]) {
      expect(massToGrams(bad, 'g')).toBeNull()
      expect(volumeToMl(bad, 'ml')).toBeNull()
      expect(gramsFor(bad, 'g')).toBeNull()
    }
  })

  it('recognises spellings', () => {
    expect(canonicalUnit('Tablespoons')).toBe('tbsp')
    expect(canonicalUnit('fl. oz.')).toBe('fl oz')
    expect(canonicalUnit('Grams')).toBe('g')
    expect(canonicalUnit('  Slices ')).toBe('slices')
    expect(unitKind('lbs')).toBe('mass')
    expect(unitKind('Litre')).toBe('volume')
    expect(unitKind('bar')).toBe('other')
  })
})

describe('parseAmount', () => {
  it.each([
    ['2', 2],
    ['1.5', 1.5],
    ['0,5', 0.5],
    ['.25', 0.25],
    ['1/2', 0.5],
    ['1 1/2', 1.5],
    ['1-1/2', 1.5],
    [' 3 / 4 ', 0.75],
    ['\u00bd', 0.5],
    ['1\u00bd', 1.5],
    ['2 \u00be', 2.75],
    ['0', 0],
  ])('reads %j as %d', (text, expected) => {
    expect(parseAmount(text)).toBeCloseTo(expected, 9)
  })

  it.each(['', ' ', 'abc', '1/0', '1 2', '-3', '1e999', '1.2.3', '2 cups', '9'.repeat(400)])('rejects %j', (text) => {
    expect(parseAmount(text)).toBeNull()
  })
})

describe('parseServingSize', () => {
  const table: [string, { quantity: number; unit: string; grams?: number; ml?: number } | null][] = [
    ['30g', { quantity: 30, unit: 'g', grams: 30 }],
    ['30 g', { quantity: 30, unit: 'g', grams: 30 }],
    ['2 tbsp (32 g)', { quantity: 2, unit: 'tbsp', grams: 32 }],
    ['1 bar (40 g)', { quantity: 1, unit: 'bar', grams: 40 }],
    ['250 ml', { quantity: 250, unit: 'ml', ml: 250 }],
    ['2 biscuits (25g)', { quantity: 2, unit: 'biscuits', grams: 25 }],
    ['1 cup (240ml)', { quantity: 1, unit: 'cup', ml: 240 }],
    ['0,5 l', { quantity: 0.5, unit: 'l', ml: 500 }],
    ['1/2 cup (120 g)', { quantity: 0.5, unit: 'cup', grams: 120 }],
    ['1 1/2 cups (360 ml)', { quantity: 1.5, unit: 'cup', ml: 360 }],
    ['100 g (3.5 oz)', { quantity: 100, unit: 'g', grams: 100 }],
    ['1 oz (28 g)', { quantity: 1, unit: 'oz', grams: 28 }],
    ['2 oz', { quantity: 2, unit: 'oz', grams: 56.69904625 }],
    ['1 cup', { quantity: 1, unit: 'cup', ml: 236.5882365 }],
    ['8 fl oz (240 ml)', { quantity: 8, unit: 'fl oz', ml: 240 }],
    ['8 FL OZ', { quantity: 8, unit: 'fl oz', ml: 236.5882365 }],
    ['1 pot = 125g', { quantity: 1, unit: 'pot', grams: 125 }],
    ['about 15 chips (28g)', { quantity: 15, unit: 'chips', grams: 28 }],
    ['1 Portion (30 g)', { quantity: 1, unit: 'portion', grams: 30 }],
    ['3 pieces (1.5 oz)', { quantity: 3, unit: 'pieces', grams: 42.5242846875 }],
    ['1 can (330 ml)', { quantity: 1, unit: 'can', ml: 330 }],
    ['33 cl', { quantity: 33, unit: 'cl', ml: 330 }],
    ['1,5 kg', { quantity: 1.5, unit: 'kg', grams: 1500 }],
    ['30 g \u212e', { quantity: 30, unit: 'g', grams: 30 }],
    ['\u00bd pizza (175 g)', { quantity: 0.5, unit: 'pizza', grams: 175 }],
    ['bar (40g)', { quantity: 1, unit: 'bar', grams: 40 }],
    ['1 slice', { quantity: 1, unit: 'slice' }],
    ['2', { quantity: 2, unit: 'serving' }],
    ['serving', { quantity: 1, unit: 'serving' }],
    ['', null],
    ['   ', null],
    ['()', null],
  ]

  it.each(table)('reads %j', (text, expected) => {
    const got = parseServingSize(text)
    if (expected === null) {
      expect(got).toBeNull()
      return
    }
    expect(got).not.toBeNull()
    expect(got?.quantity).toBeCloseTo(expected.quantity, 9)
    expect(got?.unit).toBe(expected.unit)
    if (expected.grams === undefined) expect(got?.grams).toBeUndefined()
    else expect(got?.grams).toBeCloseTo(expected.grams, 6)
    if (expected.ml === undefined) expect(got?.ml).toBeUndefined()
    else expect(got?.ml).toBeCloseTo(expected.ml, 6)
  })

  it('never returns a non-finite number', () => {
    for (const text of ['1/0 cup', '99999999999 g', '1e400 g', '0 g', '0 bars (0 g)']) {
      const got = parseServingSize(text)
      if (!got) continue
      expect(Number.isFinite(got.quantity)).toBe(true)
      expect(got.quantity).toBeGreaterThan(0)
      if (got.grams !== undefined) expect(Number.isFinite(got.grams) && got.grams > 0).toBe(true)
      if (got.ml !== undefined) expect(Number.isFinite(got.ml) && got.ml > 0).toBe(true)
    }
  })
})

describe('splitPortionLabel', () => {
  it('separates the amount from the unit', () => {
    expect(splitPortionLabel('1 cup, chopped or diced')).toEqual({ quantity: 1, unit: 'cup, chopped or diced' })
    expect(splitPortionLabel('1/2 breast, bone and skin removed')).toEqual({ quantity: 0.5, unit: 'breast, bone and skin removed' })
    expect(splitPortionLabel('1 medium (7" to 7-7/8" long)')).toEqual({ quantity: 1, unit: 'medium (7" to 7-7/8" long)' })
    expect(splitPortionLabel('2 slices')).toEqual({ quantity: 2, unit: 'slices' })
    expect(splitPortionLabel('slice')).toEqual({ quantity: 1, unit: 'slice' })
    expect(splitPortionLabel('0.5 cup')).toEqual({ quantity: 0.5, unit: 'cup' })
  })
})

describe('gramsFor', () => {
  const chicken = [
    { label: '1 cup, chopped or diced', grams: 140 },
    { label: '1/2 breast, bone and skin removed', grams: 86 },
  ]
  const banana = [
    { label: '1 medium (7" to 7-7/8" long)', grams: 118 },
    { label: '1 cup, mashed', grams: 225 },
    { label: '1 cup, sliced', grams: 150 },
  ]

  it('converts mass units without any help', () => {
    expect(gramsFor(180, 'g')).toBe(180)
    expect(gramsFor(6, 'oz')).toBeCloseTo(170.097, 3)
    expect(gramsFor(0.25, 'lb')).toBeCloseTo(113.398, 3)
    expect(gramsFor(0, 'g')).toBe(0)
  })

  it('uses the household portions of the food', () => {
    expect(gramsFor(1, 'cup, chopped or diced', { portions: chicken })).toBe(140)
    expect(gramsFor(1.5, 'cup', { portions: chicken })).toBe(210)
    expect(gramsFor(1, 'breast, bone and skin removed', { portions: chicken })).toBe(172)
    expect(gramsFor(0.5, 'breast', { portions: chicken })).toBe(86)
    expect(gramsFor(2, 'medium', { portions: banana })).toBe(236)
    expect(gramsFor(1, 'cup, sliced', { portions: banana })).toBe(150)
    expect(gramsFor(1, 'Cups', { portions: banana })).toBe(225)
    expect(gramsFor(3, 'slices', { portions: [{ label: '1 slice', grams: 28 }] })).toBe(84)
    expect(gramsFor(4, 'biscuits', { portions: [{ label: '2 biscuits', grams: 25 }] })).toBe(50)
  })

  it('needs a density for volume units', () => {
    expect(gramsFor(1, 'cup')).toBeNull()
    expect(gramsFor(250, 'ml', { densityGPerMl: 1 })).toBe(250)
    expect(gramsFor(1, 'tbsp', { densityGPerMl: 0.92 })).toBeCloseTo(13.6, 1)
    expect(gramsFor(1, 'tbsp', { densityGPerMl: NaN })).toBeNull()
    expect(gramsFor(1, 'tbsp', { densityGPerMl: 0 })).toBeNull()
  })

  it('derives a density from a volume portion of the same food', () => {
    const milk = [{ label: '1 cup', grams: 244 }]
    expect(gramsFor(2, 'tbsp', { portions: milk })).toBeCloseTo(30.5, 1)
    expect(gramsFor(100, 'ml', { portions: milk })).toBeCloseTo(103.1, 1)
    // A matching portion wins over the density argument.
    expect(gramsFor(1, 'cup', { portions: milk, densityGPerMl: 1 })).toBe(244)
  })

  it('returns null for units it cannot resolve', () => {
    expect(gramsFor(1, 'slice')).toBeNull()
    expect(gramsFor(1, 'slice', { portions: chicken })).toBeNull()
    expect(gramsFor(1, 'cup', { portions: [{ label: '1 cup', grams: NaN }] })).toBeNull()
    expect(gramsFor(1, 'cup', { portions: [{ label: '0 cup', grams: 100 }] })).toBe(100)
  })
})
