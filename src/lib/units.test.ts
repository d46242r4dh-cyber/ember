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
})
