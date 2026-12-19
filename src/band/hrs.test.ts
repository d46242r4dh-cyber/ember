import { describe, expect, it } from 'vitest'
import { hexToBytes } from './bytes'
import { heartRateSample, hrsRrUnit, parseBatteryLevel, parseDeviceInfoString, parseHeartRateMeasurement } from './hrs'

describe('Heart Rate Measurement (0x2A37)', () => {
  it('reads an 8-bit heart rate with no extras', () => {
    expect(parseHeartRateMeasurement(hexToBytes('0048'))).toEqual({
      hr: 72, hrRaw: 72, contact: 'unsupported', energyKj: undefined, rrRaw: [], rr: [], rrRejected: 0,
    })
  })

  it('reads a 16-bit heart rate', () => {
    // flags 0x01, heart rate 0x00b4 = 180
    expect(parseHeartRateMeasurement(hexToBytes('01b400'))?.hr).toBe(180)
    // 300 bpm is outside the gate: reported raw, not as a heart rate
    expect(parseHeartRateMeasurement(hexToBytes('012c01'))).toMatchObject({ hr: 0, hrRaw: 300 })
  })

  it('reads the sensor contact bits', () => {
    expect(parseHeartRateMeasurement(hexToBytes('0648'))?.contact).toBe('detected')
    expect(parseHeartRateMeasurement(hexToBytes('0448'))?.contact).toBe('not-detected')
    expect(parseHeartRateMeasurement(hexToBytes('0248'))?.contact).toBe('unsupported')
  })

  it('reads energy expended before the R-R intervals', () => {
    // flags 0x18: energy + R-R; hr 60; energy 0x0102 = 258 kJ; rr 0x0400 = 1024 ticks = 1000 ms
    const m = parseHeartRateMeasurement(hexToBytes('183c02010004'))
    expect(m).toMatchObject({ hr: 60, energyKj: 258, rrRaw: [1024], rr: [1000] })
  })

  it('converts R-R from 1/1024 s to milliseconds by default (the specification)', () => {
    // flags 0x10; hr 75; rr 820 and 512 ticks -> 800.78 and 500 ms
    const m = parseHeartRateMeasurement(hexToBytes('104b34030002'))
    expect(m?.rrRaw).toEqual([820, 512])
    expect(m?.rr).toEqual([801, 500])
  })

  it('takes R-R as milliseconds when told the band sends them that way (WHOOP 5.0)', () => {
    const m = parseHeartRateMeasurement(hexToBytes('104b34030002'), hrsRrUnit('whoop5'))
    expect(m?.rr).toEqual([820, 512])
    expect(hrsRrUnit('whoop5')).toBe('ms')
    expect(hrsRrUnit('whoop4')).toBe('1/1024s')
    expect(hrsRrUnit('hrs')).toBe('1/1024s')
    expect(hrsRrUnit('unknown')).toBe('1/1024s')
  })

  it('reads 16-bit heart rate, energy and several intervals together', () => {
    // flags 0x1f: u16 hr, contact detected, energy, rr
    const m = parseHeartRateMeasurement(hexToBytes('1f5000e803' + '0004' + '6803' + '0000'))
    expect(m).toMatchObject({ hr: 80, contact: 'detected', energyKj: 1000, rrRaw: [1024, 872, 0], rr: [1000, 852], rrRejected: 1 })
  })

  it('drops intervals outside 200..2500 ms and counts them', () => {
    // 100 ticks = 98 ms (too short), 3000 ticks = 2930 ms (too long), 1024 ticks = 1000 ms
    const m = parseHeartRateMeasurement(hexToBytes('103c' + '6400' + 'b80b' + '0004'))
    expect(m?.rr).toEqual([1000])
    expect(m?.rrRejected).toBe(2)
  })

  it('reports no heart rate and no intervals for 0 or out-of-range values', () => {
    expect(parseHeartRateMeasurement(hexToBytes('10000004'))).toMatchObject({ hr: 0, hrRaw: 0, rr: [], rrRaw: [1024] })
    expect(parseHeartRateMeasurement(hexToBytes('00ff'))).toMatchObject({ hr: 0, hrRaw: 255 })
    expect(parseHeartRateMeasurement(hexToBytes('0018'))).toMatchObject({ hr: 0, hrRaw: 24 })
  })

  it('returns null for values too short to hold a heart rate, and ignores a dangling odd byte', () => {
    expect(parseHeartRateMeasurement(new Uint8Array(0))).toBeNull()
    expect(parseHeartRateMeasurement(hexToBytes('00'))).toBeNull()
    expect(parseHeartRateMeasurement(hexToBytes('0148'))).toBeNull()
    expect(parseHeartRateMeasurement(hexToBytes('104b340300'))?.rrRaw).toEqual([820])
    // energy flag set but the bytes are missing: no energy, no crash
    expect(parseHeartRateMeasurement(hexToBytes('0848'))).toMatchObject({ hr: 72, energyKj: undefined })
  })

  it('accepts the DataView Web Bluetooth hands out, at any offset', () => {
    const backing = hexToBytes('ffff104b0004ffff')
    const view = new DataView(backing.buffer, 2, 4)
    expect(parseHeartRateMeasurement(view)).toMatchObject({ hr: 75, rr: [1000] })
  })

  it('never produces a non-finite number for any 1..12 byte value', () => {
    let state = 12345
    for (let i = 0; i < 5000; i++) {
      const bytes = new Uint8Array(1 + (i % 12))
      for (let j = 0; j < bytes.length; j++) {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0
        bytes[j] = state >>> 24
      }
      for (const unit of ['ms', '1/1024s'] as const) {
        const m = parseHeartRateMeasurement(bytes, unit)
        if (!m) continue
        expect([m.hr, m.hrRaw, ...m.rr, ...m.rrRaw].every((n) => Number.isFinite(n))).toBe(true)
        expect(m.hr === 0 || (m.hr >= 25 && m.hr <= 230)).toBe(true)
        expect(m.rr.every((n) => n >= 200 && n <= 2500)).toBe(true)
      }
    }
  })

  it('becomes a BandSample stamped with the arrival time', () => {
    const m = parseHeartRateMeasurement(hexToBytes('104b0004'))
    expect(m && heartRateSample(m, 1790000000.9)).toEqual({ ts: 1790000000, hr: 75, rr: [1000] })
    expect(m && heartRateSample(m, Number.NaN)).toBeNull()
    expect(m && heartRateSample(m, 0)).toBeNull()
  })
})

describe('Battery Level (0x2A19) and Device Information strings', () => {
  it('reads a percentage and refuses anything above 100', () => {
    expect(parseBatteryLevel(hexToBytes('00'))).toBe(0)
    expect(parseBatteryLevel(hexToBytes('64'))).toBe(100)
    expect(parseBatteryLevel(hexToBytes('3f'))).toBe(63)
    expect(parseBatteryLevel(hexToBytes('65'))).toBeNull()
    expect(parseBatteryLevel(new Uint8Array(0))).toBeNull()
    expect(parseBatteryLevel(new DataView(hexToBytes('ff32').buffer, 1, 1))).toBe(50)
  })

  it('trims device information strings', () => {
    expect(parseDeviceInfoString(new TextEncoder().encode('MG\0\0'))).toBe('MG')
    expect(parseDeviceInfoString(new TextEncoder().encode('50.42.1.0 '))).toBe('50.42.1.0')
    expect(parseDeviceInfoString(new Uint8Array(0))).toBe('')
    expect(parseDeviceInfoString(new DataView(new TextEncoder().encode('xWG50_r52').buffer, 1))).toBe('WG50_r52')
  })
})
