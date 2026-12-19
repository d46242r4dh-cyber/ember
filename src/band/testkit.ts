/**
 * Helpers shared by the band tests: a flat view of a parsed frame that the JSON vectors can be
 * compared against, and a seeded random source for the fuzz tests. Not used by the app.
 */
import { bytesToHex, hexToBytes } from './bytes'
import type { WhoopGeneration } from './constants'
import { decodeFrame } from './framing'
import { parseFrame } from './parse'
import type { BandTime, Parsed, ParseOptions } from './parse'

/** One vector as stored in testdata/*.json. */
export interface FrameVector {
  name?: string
  hex: string
  note?: string
  source?: string
  licence?: string
  direction?: string
  expect: Record<string, unknown>
}

/** Checks the envelope of a hex frame and parses it; throws (failing the test) when the envelope is bad. */
export function parseHex(generation: WhoopGeneration, hex: string, options: ParseOptions = {}): Parsed {
  const result = decodeFrame(generation, hexToBytes(hex))
  if (!result.ok) throw new Error(`vector does not pass the envelope checks: ${result.reason}`)
  return parseFrame(result.frame, options)
}

function timeFields(time: BandTime | undefined): Record<string, unknown> {
  return { unix: time?.unixRaw, subsec: time?.subsec, plausible: time?.plausible }
}

function firstFive(values: readonly number[] | undefined): number[] | undefined {
  return values?.slice(0, 5)
}

/**
 * Flattens a parsed frame into named scalar fields. Every key a vector's `expect` may use is
 * produced here; undefined becomes null so JSON can state "must be absent".
 */
export function flatten(parsed: Parsed): Record<string, unknown> {
  let out: Record<string, unknown> = { kind: parsed.kind, type: parsed.type, seq: parsed.seq }
  switch (parsed.kind) {
    case 'command':
      out.cmd = parsed.cmd
      break
    case 'response': {
      const clock = parsed.clock ?? parsed.hello?.clock
      out = {
        ...out,
        ...timeFields(clock),
        cmd: parsed.cmd,
        originSeq: parsed.originSeq,
        result: parsed.result,
        resultCode: parsed.resultCode,
        clockUnix: clock?.unixRaw,
        clockSubsec: clock?.subsec,
        clockPlausible: clock?.plausible,
        batteryPercent: parsed.battery?.percent ?? parsed.hello?.batteryPercent,
        batteryRaw: parsed.battery?.raw,
        serial: parsed.hello?.serial,
        firmware: parsed.hello?.firmware,
        charging: parsed.hello?.charging,
        hrBroadcast: parsed.hello?.hrBroadcast,
        wristOn: parsed.hello?.wristOn,
        harvard: parsed.version?.harvard,
        boylston: parsed.version?.boylston,
        readPage: parsed.dataRange?.readPage,
        writePage: parsed.dataRange?.writePage,
        trimPage: parsed.dataRange?.trimPage,
        wrapCount: parsed.dataRange?.wrapCount,
        capacityPages: parsed.dataRange?.capacityPages,
        pagesBehind: parsed.dataRange?.pagesBehind,
        oldestUnix: parsed.dataRange?.oldestUnix,
        newestUnix: parsed.dataRange?.newestUnix,
        advertisingName: parsed.advertisingName,
      }
      break
    }
    case 'event':
      out = {
        ...out,
        ...timeFields(parsed.time),
        eventId: parsed.id,
        eventName: parsed.name,
        payloadLength: parsed.payload.length,
        payloadHex: bytesToHex(parsed.payload),
        batteryPercent: parsed.battery?.percent,
        millivolts: parsed.battery?.millivolts,
        charging: parsed.battery?.charging,
      }
      break
    case 'metadata':
      out = { ...out, ...timeFields(parsed.time), meta: parsed.meta, metaType: parsed.metaType }
      if (parsed.meta === 'end') {
        out.token = bytesToHex(parsed.token)
        out.trimPage = parsed.trimPage
        out.wrapWord = parsed.wrapWord
        out.packetCount = parsed.packetCount
        out.tokenRefused = parsed.tokenProblem !== null
      }
      break
    case 'realtime':
      out = {
        ...out,
        ...timeFields(parsed.time),
        hrRaw: parsed.hrRaw,
        rrRaw: parsed.rrRaw,
        hr: parsed.sample?.hr,
        rr: parsed.sample?.rr,
        hasSample: parsed.sample !== undefined,
        rejectedFields: parsed.rejected.map((r) => r.field),
      }
      break
    case 'history': {
      const record = parsed.record
      out = { ...out, ...timeFields(record.header?.time), unknown: record.unknown, version: record.version, length: record.length }
      out.index = record.header?.index
      if (record.unknown) {
        out.why = record.why
        break
      }
      const extra = record.extra
      out = {
        ...out,
        ...extra,
        layout: record.layout,
        hr: record.sample?.hr,
        rr: record.sample?.rr,
        accel: record.sample?.accel,
        hasSample: record.sample !== undefined,
        rejectedFields: record.rejected.map((r) => r.field),
        auxTemp1C: extra.auxTempC?.[0],
        auxTemp2C: extra.auxTempC?.[1],
        blockCounts: extra.opticalBlocks?.map((b) => b.count),
        block0A5: firstFive(extra.opticalBlocks?.[0]?.slotA),
        block0B5: firstFive(extra.opticalBlocks?.[0]?.slotB),
        block4ALast: extra.opticalBlocks?.[4]?.slotA.at(-1),
        block4BLast: extra.opticalBlocks?.[4]?.slotB.at(-1),
        accelCount: extra.accelRaw?.x.length,
        gyroCount: extra.gyroRaw?.x.length,
        accelX5: firstFive(extra.accelRaw?.x),
        accelY5: firstFive(extra.accelRaw?.y),
        accelZ5: firstFive(extra.accelRaw?.z),
        gyroX5: firstFive(extra.gyroRaw?.x),
        gyroY5: firstFive(extra.gyroRaw?.y),
        gyroZ5: firstFive(extra.gyroRaw?.z),
        accelXLast: extra.accelRaw?.x.at(-1),
        gyroZLast: extra.gyroRaw?.z.at(-1),
      }
      break
    }
    case 'console':
      out = { ...out, ...timeFields(parsed.time), text: parsed.text }
      break
    default:
      break
  }
  for (const key of Object.keys(out)) if (out[key] === undefined) out[key] = null
  return out
}

/** Compares two values the way the vectors need: numbers within 1e-6, arrays element by element, the rest exactly. */
export function sameValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual === 'number' && typeof expected === 'number') return Math.abs(actual - expected) < 1e-6
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((value, i) => sameValue(value, expected[i]))
  }
  return actual === expected
}

/** Returns one line per expected field that the parsed frame does not match; empty means the vector passes. */
export function mismatches(parsed: Parsed, expect: Record<string, unknown>): string[] {
  const flat = flatten(parsed)
  const out: string[] = []
  for (const [key, expected] of Object.entries(expect)) {
    const actual = key in flat ? flat[key] : null
    if (!sameValue(actual, expected)) out.push(`${key}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
  return out
}

/** Small seeded generator (mulberry32) so the fuzz tests are the same on every run. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Random whole number in [min, max]. */
export function randomInt(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1))
}

/** Random bytes of the given length. */
export function randomBytes(random: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = Math.floor(random() * 256)
  return out
}
