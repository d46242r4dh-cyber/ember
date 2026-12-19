import { describe, expect, it } from 'vitest'
import { feetInchesToCm, heightToFeetInches, kgToLb, lbToKg, parseNumber, round } from './units'

describe('units', () => {
  it('converts weight both ways', () => {
    expect(round(kgToLb(100), 1)).toBe(220.5)
    expect(round(lbToKg(220.462), 2)).toBe(100)
  })

  it('converts height both ways', () => {
    expect(round(feetInchesToCm(5, 10), 1)).toBe(177.8)
    expect(heightToFeetInches(177.8)).toEqual({ feet: 5, inches: 10 })
  })

  it('parses numbers typed with a comma or a dot', () => {
    expect(parseNumber('72,5')).toBe(72.5)
    expect(parseNumber(' 72.5 ')).toBe(72.5)
    expect(parseNumber('abc')).toBeNull()
    expect(parseNumber('')).toBeNull()
  })

  // On an iPhone in a region that writes "4,3 g", the decimal keypad has digits and "," only.
  it('keeps three decimals typed after a comma on a decimal keypad', () => {
    for (const mark of [',', '.'] as const) {
      expect(parseNumber('0,250', mark)).toBe(0.25) // a quarter kilo
      expect(parseNumber('0,330', mark)).toBe(0.33) // a can, in litres
      expect(parseNumber('0,125', mark)).toBe(0.125)
      expect(parseNumber('82,5', mark)).toBe(82.5)
      expect(parseNumber('22,75', mark)).toBe(22.75)
    }
    expect(parseNumber('0,250')).toBe(0.25)
    // Where decimals are written with a comma, a lone comma is never a thousands group.
    expect(parseNumber('1,250', ',')).toBe(1.25)
    expect(parseNumber('12,125', ',')).toBe(12.125)
  })

  it('still reads "1,240" as a thousands group where decimals are written with a dot', () => {
    expect(parseNumber('1,240', '.')).toBe(1240)
    expect(parseNumber('12,345', '.')).toBe(12345)
    expect(parseNumber('-1,240', '.')).toBe(-1240)
    expect(parseNumber('1,240.5', ',')).toBe(1240.5)
    expect(parseNumber('1.240,5', '.')).toBe(1240.5)
    expect(parseNumber('1,234,567', '.')).toBeNull()
  })
})
