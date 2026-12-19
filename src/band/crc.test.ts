import { describe, expect, it } from 'vitest'
import { hexToBytes } from './bytes'
import { crc16Modbus, crc32, crc8 } from './crc'
import checksums from './testdata/checksums.json'

interface ChecksumCase {
  algorithm: string
  input: string
  expected: number
  note: string
}

const cases = checksums.cases as ChecksumCase[]
const algorithms: Record<string, (bytes: Uint8Array) => number> = { crc8, crc16Modbus, crc32 }

describe('checksums', () => {
  it('has vectors for all three algorithms', () => {
    expect(new Set(cases.map((c) => c.algorithm))).toEqual(new Set(['crc8', 'crc16Modbus', 'crc32']))
    expect(cases.length).toBeGreaterThanOrEqual(20)
  })

  it.each(cases.map((c) => [`${c.algorithm} ${c.note}`, c] as const))('%s', (_label, c) => {
    const run = algorithms[c.algorithm]
    expect(run).toBeDefined()
    expect(run?.(hexToBytes(c.input))).toBe(c.expected)
  })

  it('matches the catalogue check values for "123456789"', () => {
    const check = new TextEncoder().encode('123456789')
    expect(crc8(check)).toBe(0xf4)
    expect(crc16Modbus(check)).toBe(0x4b37)
    expect(crc32(check)).toBe(0xcbf43926)
  })

  it('guards the header of the WHOOP 5.0 hello and the length of a WHOOP 4.0 command', () => {
    // aa 01 08 00 00 01 -> e6 71 on the wire (little-endian 0x71e6)
    expect(crc16Modbus(hexToBytes('aa0108000001'))).toBe(0x71e6)
    // length field 08 00 -> a8
    expect(crc8(hexToBytes('0800'))).toBe(0xa8)
    // inner 23 01 91 01 -> 36 3e 5c 8d on the wire
    expect(crc32(hexToBytes('23019101'))).toBe(0x8d5c3e36)
  })

  it('checks a sub-range without copying and returns unsigned values', () => {
    const bytes = hexToBytes('ffaa0108000001ff')
    expect(crc16Modbus(bytes, 1, 7)).toBe(0x71e6)
    expect(crc32(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toBeGreaterThan(0)
    expect(crc32(bytes, 5, 2)).toBe(0)
    expect(crc8(bytes, -5, 999)).toBe(crc8(bytes))
  })
})
