import { describe, expect, it } from 'vitest'
import { bytesToHex, hexToBytes } from './bytes'
import type { WhoopGeneration } from './constants'
import { decodeFrame, encodeFrame, wrapInner } from './framing'
import {
  MAX_HR_BPM,
  MAX_RR_MS,
  MIN_HR_BPM,
  MIN_RR_MS,
  bandSampleOf,
  clockOffsetFor,
  parseFrame,
  parseHistoryRecord,
  subsecToMs,
} from './parse'
import whoop4 from './testdata/whoop4-frames.json'
import whoop5 from './testdata/whoop5-frames.json'
import { mismatches, parseHex, randomBytes, randomInt, seededRandom } from './testkit'
import type { FrameVector } from './testkit'

const ember5 = whoop5.ember as FrameVector[]
const ember4 = whoop4.ember as FrameVector[]
const golden = whoop5.leonardseo as FrameVector[]
const quoted4 = whoop4.permissive as FrameVector[]
const built5 = whoop5.built as FrameVector[]
const built4 = whoop4.built as FrameVector[]
const UNIX = 1790000000

function vector(list: FrameVector[], name: string): string {
  const found = list.find((v) => v.name === name)
  if (!found) throw new Error(`no vector named ${name}`)
  return found.hex
}

function check(generation: WhoopGeneration, vectors: FrameVector[]): void {
  for (const v of vectors) {
    const parsed = parseHex(generation, v.hex)
    expect(mismatches(parsed, v.expect), `${v.name ?? v.note}`).toEqual([])
  }
}

describe('vectors built from the documented layouts', () => {
  it('WHOOP 5.0: every field of every vector', () => {
    expect(ember5.length).toBeGreaterThanOrEqual(50)
    check('whoop5', ember5)
  })

  it('WHOOP 4.0: every field of every vector', () => {
    expect(ember4.length).toBeGreaterThanOrEqual(20)
    check('whoop4', ember4)
  })

  it('command frames built by the research scripts parse as the command they name', () => {
    check('whoop5', built5)
    check('whoop4', built4)
  })
})

describe('vectors from other projects', () => {
  it('LeonardSEO/wearable5.0 synthetic fixtures decode to that project\'s expected values', () => {
    expect(golden.length).toBe(15)
    check('whoop5', golden)
  })

  it('frames quoted from real WHOOP 4.0 captures in permissively licensed repositories', () => {
    expect(quoted4.length).toBe(18)
    check('whoop4', quoted4)
    for (const v of quoted4) {
      expect(v.source, v.note).toMatch(/^(adidshaft\/atria|andyguzmaneth\/whoop4-ble|OpenStrap\/research) /)
      expect(v.licence, v.note).toMatch(/MIT/)
    }
  })

  it('reads the real WHOOP 4.0 history record, its batch end and the battery event around it', () => {
    const record = quoted4.find((v) => v.expect.version === 24)
    const end = quoted4.find((v) => v.note?.includes('HISTORY_END'))
    const battery = quoted4.find((v) => v.note?.includes('BATTERY_LEVEL'))
    expect(record && end && battery).toBeTruthy()
    const r = parseHex('whoop4', record?.hex ?? '')
    expect(r.kind).toBe('history')
    if (r.kind === 'history' && !r.record.unknown) {
      expect(r.record.sample).toMatchObject({ ts: 1778513464, hr: 60, rr: [993] })
      const accel = r.record.sample?.accel ?? [0, 0, 0]
      // a resting wrist reads about 1 g
      expect(Math.hypot(accel[0], accel[1], accel[2])).toBeGreaterThan(0.9)
      expect(Math.hypot(accel[0], accel[1], accel[2])).toBeLessThan(1.1)
      expect(r.record.extra.worn).toBe(true)
    }
    const e = parseHex('whoop4', end?.hex ?? '')
    expect(e.kind === 'metadata' && e.meta === 'end' && bytesToHex(e.token)).toBe('227300001a000000')
    expect(e.kind === 'metadata' && e.meta === 'end' && e.trimPage).toBe(0x7322)
    const b = parseHex('whoop4', battery?.hex ?? '')
    expect(b.kind === 'event' && b.battery).toMatchObject({ percent: 90, millivolts: 4299, charging: false })
  })

  it('flags the clock reply of a real WHOOP 4.0 whose clock was lost', () => {
    const reply = quoted4.find((v) => v.note?.includes('GET_CLOCK'))
    const p = parseHex('whoop4', reply?.hex ?? '')
    expect(p.kind === 'response' && p.clock).toMatchObject({ unixRaw: 32217834, subsec: 3408, plausible: false })
    expect(clockOffsetFor(32217834, UNIX)).toBe(UNIX - 32217834)
  })

  it('reads result codes from real WHOOP 4.0 responses', () => {
    const results = quoted4.filter((v) => v.expect.type === 36).map((v) => {
      const p = parseHex('whoop4', v.hex)
      return p.kind === 'response' ? p.result : 'not a response'
    })
    expect(new Set(results)).toEqual(new Set(['success', 'failure', 'pending', 'unsupported']))
  })
})

describe('plausibility gates', () => {
  it('uses the limits the sources use', () => {
    expect([MIN_HR_BPM, MAX_HR_BPM, MIN_RR_MS, MAX_RR_MS]).toEqual([25, 230, 200, 2500])
  })

  it('rejects a timestamp more than 48 h ahead of the caller\'s clock, and accepts it otherwise', () => {
    const hex = vector(ember5, 'r18_worn')
    const fine = parseHex('whoop5', hex, { nowUnix: UNIX - 47 * 3600 })
    const future = parseHex('whoop5', hex, { nowUnix: UNIX - 49 * 3600 })
    expect(bandSampleOf(fine)?.ts).toBe(UNIX)
    expect(bandSampleOf(future)).toBeUndefined()
    expect(future.kind === 'history' && !future.record.unknown && future.record.rejected.map((r) => r.field)).toEqual(['timestamp'])
    expect(future.kind === 'history' && !future.record.unknown && future.record.rejected[0]?.why).toContain('future')
  })

  it('applies a clock offset before judging and reporting a timestamp', () => {
    const lost = vector(ember5, 'r18_clock_lost')
    expect(bandSampleOf(parseHex('whoop5', lost))).toBeUndefined()
    const offset = clockOffsetFor(31773515, UNIX)
    const fixed = parseHex('whoop5', lost, { clockOffsetSeconds: offset, nowUnix: UNIX + 10 })
    expect(bandSampleOf(fixed)).toMatchObject({ ts: UNIX, hr: 61, rr: [982, 990] })
    expect(fixed.kind === 'history' && fixed.record.header?.time).toMatchObject({ unix: UNIX, unixRaw: 31773515, plausible: true })
    // a band with a sane clock is never "corrected"
    expect(clockOffsetFor(UNIX - 3, UNIX)).toBe(0)
    expect(clockOffsetFor(Number.NaN, UNIX)).toBe(0)
  })

  it('reports each rejected value with its reason', () => {
    const p = parseHex('whoop5', vector(ember5, 'r18_rr_gate'))
    expect(p.kind === 'history' && !p.record.unknown && p.record.rejected).toEqual([
      { field: 'rr', value: 150, why: 'outside 200..2500 ms' },
      { field: 'rr', value: 3000, why: 'outside 200..2500 ms' },
    ])
    const hr = parseHex('whoop5', vector(ember5, 'r18_hr_gate'))
    expect(hr.kind === 'history' && !hr.record.unknown && hr.record.rejected[0]).toEqual({ field: 'hr', value: 240, why: 'outside 25..230 bpm' })
  })

  it('applies the same heart-rate and interval gates to live packets', () => {
    const live = (hr: number, rr: number[], count = rr.length) => {
      const inner = new Uint8Array(20)
      inner[0] = 40
      new DataView(inner.buffer).setUint32(2, UNIX, true)
      inner[8] = hr
      inner[9] = count
      rr.forEach((v, i) => new DataView(inner.buffer).setUint16(10 + 2 * i, v, true))
      const r = decodeFrame('whoop5', wrapInner('whoop5', inner, { direction: 'fromBand' }))
      if (!r.ok) throw new Error(r.reason)
      return parseFrame(r.frame)
    }
    expect(bandSampleOf(live(24, [800]))).toEqual({ ts: UNIX, hr: 0, rr: [] })
    expect(bandSampleOf(live(25, [200, 199, 2500, 2501]))).toEqual({ ts: UNIX, hr: 25, rr: [200, 2500] })
    expect(bandSampleOf(live(230, []))).toEqual({ ts: UNIX, hr: 230, rr: [] })
    expect(bandSampleOf(live(231, []))).toEqual({ ts: UNIX, hr: 0, rr: [] })
    expect(bandSampleOf(live(0, []))).toEqual({ ts: UNIX, hr: 0, rr: [] })
    const many = live(70, [800, 800, 800, 800], 9)
    expect(bandSampleOf(many)).toEqual({ ts: UNIX, hr: 70, rr: [] })
    expect(many.kind === 'realtime' && many.rejected).toEqual([{ field: 'rrCount', value: 9, why: 'claims more than 4 intervals' }])
  })

  it('never lets NaN or Infinity into a sample', () => {
    const everything = [...ember5.map((v) => ['whoop5', v] as const), ...ember4.map((v) => ['whoop4', v] as const)]
    for (const [generation, v] of everything) {
      const sample = bandSampleOf(parseHex(generation, v.hex))
      if (!sample) continue
      const numbers = [sample.ts, sample.hr, ...sample.rr, ...(sample.accel ?? [])]
      expect(numbers.every((n) => Number.isFinite(n)), v.name).toBe(true)
      expect(Number.isInteger(sample.hr) && (sample.hr === 0 || (sample.hr >= 25 && sample.hr <= 230)), v.name).toBe(true)
      expect(sample.rr.every((n) => n >= 200 && n <= 2500), v.name).toBe(true)
    }
  })
})

describe('command responses', () => {
  it('never decodes the key material in a hello reply as text', () => {
    const p = parseHex('whoop5', vector(ember5, 'reply_hello'))
    expect(p.kind).toBe('response')
    if (p.kind !== 'response') return
    expect(p.hello?.serial).toBe('5AGTEST001')
    expect(JSON.stringify(p.hello)).not.toMatch(/ee|dd|\\u/i)
    expect(Object.keys(p.hello ?? {}).sort()).toEqual(
      ['batteryPercent', 'charging', 'clock', 'firmware', 'hrBroadcast', 'revision', 'serial', 'wristOn'],
    )
  })

  it('matches a reply to its request by opcode and origin sequence', () => {
    const p = parseHex('whoop5', vector(ember5, 'reply_data_range_pending'))
    expect(p).toMatchObject({ kind: 'response', cmd: 34, originSeq: 4, result: 'pending', name: 'GET_DATA_RANGE' })
  })

  it('does not trust a data-range body that fails its sanity checks', () => {
    const body = new Uint8Array(66)
    body[0] = 1
    const reply = (edit: (view: DataView) => void) => {
      const copy = body.slice()
      const view = new DataView(copy.buffer)
      view.setUint32(21, 131072, true)
      view.setUint32(9, 500, true)
      view.setUint32(13, 400, true)
      edit(view)
      const frame = encodeFrame('whoop5', { type: 36, seq: 1, cmd: 34, data: [7, 1, ...copy] }, { direction: 'fromBand' })
      const r = decodeFrame('whoop5', frame)
      if (!r.ok) throw new Error(r.reason)
      const p = parseFrame(r.frame)
      return p.kind === 'response' ? p.dataRange : undefined
    }
    expect(reply(() => undefined)?.pagesBehind).toBe(100)
    expect(reply((v) => v.setUint32(21, 0, true))).toBeUndefined()
    expect(reply((v) => v.setUint32(9, 131072, true))).toBeUndefined()
    expect(reply((v) => v.setUint32(13, 0xffffffff, true))).toBeUndefined()
    expect(reply((v) => v.setUint8(0, 2))).toBeUndefined()
  })
})

describe('robustness', () => {
  it('an unknown record version returns { unknown: true, version, length } and does not throw', () => {
    for (const generation of ['whoop5', 'whoop4'] as const) {
      for (let version = 0; version <= 255; version++) {
        const inner = new Uint8Array(112)
        inner[0] = 47
        inner[1] = version
        const record = parseHistoryRecord(generation, inner)
        expect(record.version).toBe(version)
        expect(record.length).toBe(112)
        expect(typeof record.unknown).toBe('boolean')
      }
    }
    const unknown = parseHistoryRecord('whoop5', Uint8Array.from([47, 99, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
    expect(unknown).toMatchObject({ unknown: true, version: 99, length: 16, why: 'version' })
    expect(parseHistoryRecord('whoop5', Uint8Array.from([47, 18, 0]))).toMatchObject({ unknown: true, version: 18, length: 3, why: 'length', header: undefined })
    expect(parseHistoryRecord('whoop5', new Uint8Array(0))).toMatchObject({ unknown: true, version: 0, length: 0 })
  })

  it('WHOOP 5.0 versions without a proven layout stay unknown', () => {
    for (const version of [16, 24, 25, 99]) {
      const p = parseHex('whoop5', vector(ember5, `history_v${version}_unknown`))
      expect(p.kind === 'history' && p.record.unknown && p.record.why).toBe('version')
    }
  })

  it('random inner packets of every type never throw and never yield a non-finite sample', () => {
    const random = seededRandom(20261219)
    let parsedCount = 0
    for (const generation of ['whoop5', 'whoop4'] as const) {
      for (let i = 0; i < 4000; i++) {
        const inner = randomBytes(random, randomInt(random, 3, i % 50 === 0 ? 2200 : 160))
        inner[0] = [35, 36, 40, 43, 47, 48, 49, 50, 56, randomInt(random, 0, 255)][randomInt(random, 0, 9)] ?? 0
        if (inner[0] === 47) inner[1] = [10, 12, 18, 20, 21, 22, 24, 25, 26, randomInt(random, 0, 255)][randomInt(random, 0, 9)] ?? 0
        const r = decodeFrame(generation, wrapInner(generation, inner, { direction: 'fromBand' }))
        expect(r.ok).toBe(true)
        if (!r.ok) continue
        const parsed = parseFrame(r.frame, { nowUnix: UNIX })
        parsedCount++
        const sample = bandSampleOf(parsed)
        if (sample) {
          const numbers = [sample.ts, sample.hr, ...sample.rr, ...(sample.accel ?? [])]
          expect(numbers.every((n) => Number.isFinite(n))).toBe(true)
        }
        expect(() => JSON.stringify(parsed, (_k, v: unknown) => (v instanceof Uint8Array ? bytesToHex(v) : v))).not.toThrow()
      }
    }
    expect(parsedCount).toBe(8000)
  })

  it('truncating any committed frame body never throws', () => {
    for (const [generation, list] of [['whoop5', ember5], ['whoop4', ember4]] as const) {
      for (const v of list) {
        const whole = hexToBytes(v.hex)
        const header = generation === 'whoop5' ? 8 : 4
        const inner = whole.subarray(header, whole.length - 4)
        for (const keep of [3, 4, 5, 8, 9, 12, 13, 16, 20, 21, 24, 40, 60, 80, 100]) {
          if (keep >= inner.length) break
          const r = decodeFrame(generation, wrapInner(generation, inner.slice(0, keep), { direction: 'fromBand' }))
          expect(r.ok).toBe(true)
          if (r.ok) expect(() => parseFrame(r.frame)).not.toThrow()
        }
      }
    }
  })
})

describe('helpers', () => {
  it('converts sub-seconds to milliseconds', () => {
    expect(subsecToMs(0)).toBe(0)
    expect(subsecToMs(16384)).toBe(500)
    expect(subsecToMs(32767)).toBe(999)
    expect(subsecToMs(99999)).toBe(999)
    expect(subsecToMs(Number.NaN)).toBe(0)
  })

  it('bandSampleOf returns nothing for frames without heart data', () => {
    expect(bandSampleOf(parseHex('whoop5', vector(ember5, 'history_end')))).toBeUndefined()
    expect(bandSampleOf(parseHex('whoop5', vector(ember5, 'r26_optical_burst')))).toBeUndefined()
    expect(bandSampleOf(parseHex('whoop5', vector(ember5, 'realtime')))).toEqual({ ts: UNIX + 6, hr: 98, rr: [603, 587] })
  })
})
