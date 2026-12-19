import { describe, expect, it } from 'vitest'
import { bytesToHex, concatBytes, hexToBytes } from './bytes'
import type { WhoopGeneration } from './constants'
import { Deframer, MAX_FRAME_BYTES, decodeFrame, detectGeneration, encodeFrame, splitFrames, wrapInner } from './framing'
import type { Frame } from './framing'
import reassembly from './testdata/reassembly.json'
import whoop4 from './testdata/whoop4-frames.json'
import whoop5 from './testdata/whoop5-frames.json'
import { randomBytes, randomInt, seededRandom } from './testkit'
import type { FrameVector } from './testkit'

interface ReassemblyCase {
  name: string
  generation: WhoopGeneration
  note: string
  notifications: string[]
  expectedFrames: string[]
  expectedResyncs: number
}

const cases = reassembly.cases as ReassemblyCase[]
const all5 = [...whoop5.ember, ...whoop5.built, ...whoop5.leonardseo] as FrameVector[]
const all4 = [...whoop4.ember, ...whoop4.built, ...whoop4.permissive] as FrameVector[]

describe('encodeFrame', () => {
  it('builds the WHOOP 5.0 hello byte for byte', () => {
    const frame = encodeFrame('whoop5', { type: 35, seq: 1, cmd: 145, data: [0x01] })
    expect(bytesToHex(frame)).toBe('aa0108000001e67123019101363e5c8d')
  })

  it('builds a WHOOP 4.0 command byte for byte', () => {
    // GET_HELLO_HARVARD seq 0 and SEND_HISTORICAL_DATA seq 0x46, both with body 00
    expect(bytesToHex(encodeFrame('whoop4', { type: 35, seq: 0, cmd: 35, data: [0] }))).toBe('aa0800a823002300ada86a2d')
    expect(bytesToHex(encodeFrame('whoop4', { type: 35, seq: 0x46, cmd: 22, data: [0] }))).toBe('aa0800a823461600699b4cfb')
  })

  it('pads the inner packet to a multiple of 4 on both generations', () => {
    // An empty body and a body of one zero byte are the same frame once padded.
    for (const generation of ['whoop4', 'whoop5'] as const) {
      const empty = encodeFrame(generation, { type: 35, seq: 4, cmd: 22 })
      const zero = encodeFrame(generation, { type: 35, seq: 4, cmd: 22, data: [0] })
      expect(bytesToHex(empty)).toBe(bytesToHex(zero))
    }
  })

  it('can leave a WHOOP 4.0 frame unpadded, which the deframer still accepts', () => {
    const unpadded = encodeFrame('whoop4', { type: 35, seq: 0, cmd: 22 }, { pad: false })
    expect(bytesToHex(unpadded)).toBe('aa07006b230016fa949e31')
    expect(decodeFrame('whoop4', unpadded).ok).toBe(true)
  })

  it('marks the direction in WHOOP 5.0 header bytes 4..5', () => {
    const toBand = encodeFrame('whoop5', { type: 35, seq: 1, cmd: 145, data: [1] })
    const fromBand = encodeFrame('whoop5', { type: 36, seq: 1, cmd: 145, data: [1, 1] }, { direction: 'fromBand' })
    expect([toBand[4], toBand[5]]).toEqual([0, 1])
    expect([fromBand[4], fromBand[5]]).toEqual([1, 0])
  })

  it('rejects fields that are not bytes and frames that are too long', () => {
    expect(() => encodeFrame('whoop5', { type: 35, seq: 256, cmd: 1 })).toThrow(RangeError)
    expect(() => encodeFrame('whoop5', { type: 35, seq: 1.5, cmd: 1 })).toThrow(RangeError)
    expect(() => encodeFrame('whoop4', { type: 35, seq: 1, cmd: 1, data: [300] })).toThrow(RangeError)
    expect(() => encodeFrame('whoop4', { type: 35, seq: 1, cmd: 1, data: new Uint8Array(5000) })).toThrow(RangeError)
    expect(() => wrapInner('whoop5', new Uint8Array(2))).toThrow(RangeError)
  })
})

describe('decodeFrame', () => {
  it('accepts every committed vector of its generation', () => {
    expect(all5.length).toBeGreaterThan(80)
    expect(all4.length).toBeGreaterThan(80)
    for (const v of all5) expect(decodeFrame('whoop5', hexToBytes(v.hex)).ok, v.name ?? v.note).toBe(true)
    for (const v of all4) expect(decodeFrame('whoop4', hexToBytes(v.hex)).ok, v.name ?? v.note).toBe(true)
  })

  it('exposes type, seq, cmd, data and direction', () => {
    const r = decodeFrame('whoop5', hexToBytes('aa0110000001e0d12300170141b6010010000000667da4fb'))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.frame.type).toBe(35)
    expect(r.frame.seq).toBe(0)
    expect(r.frame.cmd).toBe(23)
    expect(bytesToHex(r.frame.data)).toBe('0141b6010010000000')
    expect(r.frame.direction).toBe('toBand')
    expect(bytesToHex(r.frame.inner)).toBe('2300170141b6010010000000')
  })

  it('reports what is wrong instead of throwing', () => {
    const good = hexToBytes('aa0108000001e67123019101363e5c8d')
    const cases: [string, Uint8Array][] = [
      ['too short', good.subarray(0, 10)],
      ['does not start', Uint8Array.from(good, (b, i) => (i === 0 ? 0xab : b))],
      ['header checksum', Uint8Array.from(good, (b, i) => (i === 2 ? b ^ 4 : b))],
      ['body checksum', Uint8Array.from(good, (b, i) => (i === 9 ? b ^ 1 : b))],
      ['length field says', concatBytes(good, new Uint8Array(4))],
    ]
    for (const [reason, bytes] of cases) {
      const r = decodeFrame('whoop5', bytes)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.reason).toContain(reason)
    }
    const other = hexToBytes('aa0208000100')
    expect(decodeFrame('whoop5', new Uint8Array(0)).ok).toBe(false)
    expect(decodeFrame('whoop4', other).ok).toBe(false)
  })

  it('does not gate validity on the direction bytes', () => {
    // A frame from the band that carries the host-style marker 00 01 is still a valid frame.
    const frame = encodeFrame('whoop5', { type: 36, seq: 7, cmd: 26, data: [2, 1, 47] }, { direction: 'toBand' })
    expect(decodeFrame('whoop5', frame).ok).toBe(true)
  })

  it('tells the generations apart from the envelope', () => {
    for (const v of all5) expect(detectGeneration(hexToBytes(v.hex))).toBe('whoop5')
    for (const v of all4) expect(detectGeneration(hexToBytes(v.hex))).toBe('whoop4')
    expect(detectGeneration(hexToBytes('0011223344556677889900112233'))).toBeNull()
  })
})

describe('Deframer: reassembly vectors', () => {
  it('covers both generations', () => {
    expect(cases.filter((c) => c.generation === 'whoop5').length).toBeGreaterThanOrEqual(12)
    expect(cases.filter((c) => c.generation === 'whoop4').length).toBeGreaterThanOrEqual(12)
  })

  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const deframer = new Deframer(c.generation)
    const got: string[] = []
    for (const hex of c.notifications) {
      for (const frame of deframer.push(hexToBytes(hex)).frames) got.push(bytesToHex(frame.bytes))
    }
    expect(got).toEqual(c.expectedFrames)
    expect(deframer.stats.resyncs).toBe(c.expectedResyncs)
    expect(deframer.stats.frames).toBe(c.expectedFrames.length)
  })
})

describe('Deframer: behaviour', () => {
  const hello = hexToBytes('aa0108000001e67123019101363e5c8d')
  const ack = hexToBytes('aa0110000001e0d12300170141b6010010000000667da4fb')

  it('reports a body checksum failure with both checksums and the packet type, without throwing', () => {
    const damaged = Uint8Array.from(ack, (b, i) => (i === 12 ? b ^ 0x20 : b))
    const deframer = new Deframer('whoop5')
    const result = deframer.push(concatBytes(damaged, hello))
    expect(result.frames.map((f) => bytesToHex(f.bytes))).toEqual([bytesToHex(hello)])
    const crc = result.problems.find((p) => p.reason === 'crc32')
    expect(crc).toBeDefined()
    expect(crc?.offset).toBe(0)
    expect(crc?.length).toBe(24)
    expect(crc?.type).toBe(35)
    expect(crc?.stored).not.toBe(crc?.computed)
    expect(deframer.stats.crcFailures).toBe(1)
    // the damaged frame's bytes are accounted for as dropped
    expect(deframer.stats.droppedBytes).toBe(24)
    expect(result.problems.some((p) => p.reason === 'garbage')).toBe(true)
  })

  it('reports garbage with its stream offset and first bytes', () => {
    const deframer = new Deframer('whoop5')
    const result = deframer.push(concatBytes(hello, hexToBytes('010203'), hello))
    expect(result.frames).toHaveLength(2)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toMatchObject({ reason: 'garbage', offset: 16, length: 3 })
    expect(bytesToHex(result.problems[0]?.head ?? new Uint8Array())).toBe('010203')
  })

  it('flags a valid header of another format instead of decoding it', () => {
    const c = cases.find((x) => x.name === 'gen5_unknown_format_then_good')
    expect(c).toBeDefined()
    const deframer = new Deframer('whoop5')
    const result = deframer.push(hexToBytes(c?.notifications.join('') ?? ''))
    expect(result.problems.some((p) => p.reason === 'unknown-format')).toBe(true)
    expect(result.frames).toHaveLength(1)
  })

  it('delivers frames that own their bytes', () => {
    const deframer = new Deframer('whoop5')
    const first = deframer.push(hello).frames[0] as Frame
    deframer.push(ack)
    deframer.push(new Uint8Array(4000))
    expect(bytesToHex(first.bytes)).toBe(bytesToHex(hello))
    expect(first.inner.buffer).toBe(first.bytes.buffer)
  })

  it('keeps an unfinished frame until reset()', () => {
    const deframer = new Deframer('whoop5')
    expect(deframer.push(ack.subarray(0, 10)).frames).toHaveLength(0)
    expect(deframer.pendingBytes).toBe(10)
    deframer.reset()
    expect(deframer.pendingBytes).toBe(0)
    expect(deframer.push(ack).frames).toHaveLength(1)
  })

  it('abandons an unfinished frame only when a timeout is configured and the clock says so', () => {
    // 20 bytes of a 124-byte record arrive, then the link goes quiet and a 16-byte frame follows.
    const record = hexToBytes(all5.find((v) => v.name === 'r18_worn')?.hex ?? '')
    expect(record.length).toBe(124)

    const plain = new Deframer('whoop5')
    plain.push(record.subarray(0, 20), 1000)
    // No timeout configured: the stale start holds the next frame back until 124 bytes are in.
    expect(plain.push(hello, 999_000).frames).toHaveLength(0)
    expect(plain.pendingBytes).toBe(36)

    const timed = new Deframer('whoop5', { partialTimeoutMs: 5000 })
    timed.push(record.subarray(0, 20), 1000)
    expect(timed.push(new Uint8Array(0), 3000).problems).toHaveLength(0)
    const late = timed.push(hello, 60_000)
    expect(late.frames.map((f) => bytesToHex(f.bytes))).toEqual([bytesToHex(hello)])
    expect(late.problems[0]).toMatchObject({ reason: 'timeout', offset: 0, length: 20 })
    expect(timed.stats.timeouts).toBe(1)
    expect(timed.pendingBytes).toBe(0)
  })

  it('refuses to wait for a frame longer than the limit', () => {
    const big = encodeFrame('whoop4', { type: 47, seq: 1, cmd: 1, data: new Uint8Array(3000) })
    expect(new Deframer('whoop4').push(big).frames).toHaveLength(1)
    const small = new Deframer('whoop4', { maxFrameBytes: 1024 })
    const result = small.push(concatBytes(big, hexToBytes('aa0800a823002300ada86a2d')))
    expect(result.frames).toHaveLength(1)
    expect(result.frames[0]?.cmd).toBe(35)
    expect(MAX_FRAME_BYTES.whoop5).toBeGreaterThanOrEqual(2140)
    expect(MAX_FRAME_BYTES.whoop4).toBeGreaterThanOrEqual(1928)
  })

  it('splitFrames cuts a stored chunk and reports an incomplete tail', () => {
    const whole = splitFrames('whoop5', concatBytes(hello, ack))
    expect(whole.frames).toHaveLength(2)
    expect(whole.problems).toHaveLength(0)
    const cut = splitFrames('whoop5', concatBytes(hello, ack.subarray(0, 12)))
    expect(cut.frames).toHaveLength(1)
    expect(cut.problems[0]).toMatchObject({ reason: 'garbage', offset: 16, length: 12 })
  })
})

describe('Deframer: seeded fuzz', () => {
  function randomFrame(random: () => number, generation: WhoopGeneration): Uint8Array {
    const length = random() < 0.1 ? randomInt(random, 500, 2100) : randomInt(random, 0, 140)
    return encodeFrame(
      generation,
      { type: randomInt(random, 35, 56), seq: randomInt(random, 0, 255), cmd: randomInt(random, 0, 255), data: randomBytes(random, length) },
      { direction: random() < 0.8 ? 'fromBand' : 'toBand', pad: random() < 0.9 },
    )
  }

  function feed(deframer: Deframer, stream: Uint8Array, random: () => number, maxChunk: number): string[] {
    const got: string[] = []
    let at = 0
    while (at < stream.length) {
      const size = Math.min(stream.length - at, randomInt(random, 0, maxChunk))
      for (const frame of deframer.push(stream.subarray(at, at + size)).frames) got.push(bytesToHex(frame.bytes))
      at += size
    }
    // Flush: a false header in trailing garbage may be waiting for bytes that would never come.
    for (const frame of deframer.push(new Uint8Array(MAX_FRAME_BYTES[deframer.generation] + 8)).frames) {
      got.push(bytesToHex(frame.bytes))
    }
    return got
  }

  for (const generation of ['whoop5', 'whoop4'] as const) {
    it(`${generation}: any chunking of clean frames gives the same frames`, () => {
      const random = seededRandom(generation === 'whoop5' ? 0x5eed05 : 0x5eed04)
      for (let round = 0; round < 40; round++) {
        const frames = Array.from({ length: randomInt(random, 1, 25) }, () => randomFrame(random, generation))
        const deframer = new Deframer(generation)
        const got = feed(deframer, concatBytes(...frames), random, round % 2 === 0 ? 20 : 244)
        expect(got).toEqual(frames.map(bytesToHex))
        expect(deframer.stats.resyncs).toBe(0)
        expect(deframer.stats.crcFailures).toBe(0)
      }
    })

    it(`${generation}: garbage between frames never costs a frame`, () => {
      const random = seededRandom(generation === 'whoop5' ? 0xbad5 : 0xbad4)
      let garbageBytes = 0
      for (let round = 0; round < 60; round++) {
        const frames = Array.from({ length: randomInt(random, 1, 20) }, () => randomFrame(random, generation))
        const parts: Uint8Array[] = []
        for (const frame of frames) {
          if (random() < 0.5) {
            const junk = randomBytes(random, randomInt(random, 1, 40))
            // Make start bytes common so false frame starts are exercised.
            for (let i = 0; i < junk.length; i++) if (random() < 0.2) junk[i] = 0xaa
            garbageBytes += junk.length
            parts.push(junk)
          }
          parts.push(frame)
        }
        const deframer = new Deframer(generation)
        const got = feed(deframer, concatBytes(...parts), random, 64)
        expect(got).toEqual(frames.map(bytesToHex))
      }
      expect(garbageBytes).toBeGreaterThan(1000)
    })

    it(`${generation}: a damaged frame is never delivered and never takes a neighbour with it`, () => {
      const random = seededRandom(generation === 'whoop5' ? 0xf11b5 : 0xf11b4)
      let damaged = 0
      for (let round = 0; round < 60; round++) {
        const frames = Array.from({ length: randomInt(random, 2, 20) }, () => randomFrame(random, generation))
        const expected: string[] = []
        const parts = frames.map((frame) => {
          if (random() < 0.3) {
            const copy = frame.slice()
            const at = randomInt(random, 0, copy.length - 1)
            copy[at] = (copy[at] ?? 0) ^ (1 << randomInt(random, 0, 7))
            damaged++
            return copy
          }
          expected.push(bytesToHex(frame))
          return frame
        })
        const deframer = new Deframer(generation)
        const got = feed(deframer, concatBytes(...parts), random, 50)
        expect(got).toEqual(expected)
      }
      expect(damaged).toBeGreaterThan(100)
    })

    it(`${generation}: random bytes never throw and never produce a frame`, () => {
      const random = seededRandom(generation === 'whoop5' ? 77 : 78)
      const deframer = new Deframer(generation)
      let frames = 0
      for (let round = 0; round < 300; round++) {
        const junk = randomBytes(random, randomInt(random, 0, 300))
        for (let i = 0; i < junk.length; i++) if (random() < 0.1) junk[i] = 0xaa
        frames += deframer.push(junk).frames.length
      }
      expect(frames).toBe(0)
      expect(deframer.pendingBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES[generation])
      expect(deframer.stats.bytesIn).toBeGreaterThan(20_000)
    })
  }
})
