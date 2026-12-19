import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { DAY_MS } from '@/lib/dates'
import { ingestSamples } from '@/lib/health/store'
import { getKv } from '@/lib/settings'
import type { BandSample, ISODate } from '@/lib/types'
import { hexToBytes } from './bytes'
import { BandClient } from './client'
import { decodeFrame, wrapInner } from './framing'
import type { Frame } from './framing'
import { BandLog } from './log'
import { SimTransport } from './sim'
import {
  MinuteBatcher,
  SAMPLE_DEVICE_ID,
  cleanSample,
  decodeChunk,
  decodeHistoryFrames,
  forgetDevice,
  hasRealDevice,
  isRealDevice,
  listDevices,
  loadHistoryTail,
  markChunksProcessed,
  noteSimulatedRange,
  preferredDevice,
  pruneRawChunks,
  purgeSimulatedData,
  rawStorageStats,
  reprocessRawChunks,
  saveDevice,
  writeRawChunk,
} from './store'
import whoop5 from './testdata/whoop5-frames.json'
import type { FrameVector } from './testkit'
import { SIM_DEVICE_ID } from './transport'

const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const NOW = T0 + 60_000
const FRAME = Uint8Array.of(1, 2, 3, 4)

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

/** Downloads ten minutes of simulated history as device 'store-band', through the real client. */
async function download(): Promise<void> {
  const sim = new SimTransport({ now: () => T0, historySeconds: 600, batchDelayMs: 0, liveIntervalMs: 500 })
  // The same simulator under another device id, so its raw chunks are kept like a real band's.
  const transport = Object.create(sim, { id: { value: 'store-band' } }) as SimTransport
  const client = new BandClient({
    now: () => T0,
    log: new BandLog({ persist: false }),
    recompute: async () => undefined,
    timings: { replyMs: 200, dataRangeMs: 300, historyIdleMs: 300, liveFlushMs: 1000, keepAliveMs: 60_000, preHistoryMs: 0, ackRetryMs: [5], partialFrameMs: 100, probeFlushMs: 20, busyAfterEndMs: 250, busyAfterStartMs: 300, busyAfterRequestMs: 300, strayFrameBusyMs: 80, startWatchdogMs: 200, quietRetryMs: 20, maxRequests: 3, lastRequestAfterMs: 300 },
  })
  expect(await client.connect(transport)).toBe('ready')
  expect((await client.syncNow()).outcome).toBe('complete')
  await client.disconnect()
}

const historyRows = async () => (await db.hrMinutes.orderBy('t').toArray()).filter((row) => row.src === 'history')

describe('device record', () => {
  it('merges patches, clamps the battery and never moves lastRecordTs back', async () => {
    await saveDevice('a', { name: 'WHOOP 5AG1', generation: 'whoop5', batteryPct: 150, lastSeenAt: 1000, lastRecordTs: 500 })
    await saveDevice('a', { batteryPct: Number.NaN, lastRecordTs: 400, lastSyncAt: Number.POSITIVE_INFINITY, firmware: '50.42.1.0' })
    expect(await db.devices.get('a')).toEqual({ id: 'a', name: 'WHOOP 5AG1', generation: 'whoop5', batteryPct: 100, lastSeenAt: 1000, lastRecordTs: 500, firmware: '50.42.1.0' })
    const next = await saveDevice('a', { batteryPct: -4, lastRecordTs: 900 })
    expect(next.batteryPct).toBe(0)
    expect(next.lastRecordTs).toBe(900)
    expect(await hasRealDevice()).toBe(true)
    await writeRawChunk('a', 'history', [FRAME], NOW)
    await forgetDevice('a')
    expect(await db.devices.count()).toBe(0)
    expect(await db.rawChunks.count()).toBe(0)
    await saveDevice(SIM_DEVICE_ID, { generation: 'sim' })
    expect(await hasRealDevice()).toBe(false)
  })
})

describe('raw chunks', () => {
  it('stores frames back to back and resolves with the id of a row that is there', async () => {
    const id = await writeRawChunk('a', 'history', [FRAME, Uint8Array.of(9)], NOW)
    expect(await db.rawChunks.get(id)).toEqual({ id, deviceId: 'a', receivedAt: NOW, kind: 'history', bytes: Uint8Array.of(1, 2, 3, 4, 9), frames: 2, processed: 0 })
    await expect(writeRawChunk('a', 'history', [], NOW)).rejects.toThrow()
  })

  it('drops processed chunks after 14 days and never an unprocessed one', async () => {
    const old = NOW - 15 * DAY_MS
    const oldDone = await writeRawChunk('a', 'history', [FRAME], old)
    const oldPending = await writeRawChunk('a', 'history', [FRAME], old)
    const recentDone = await writeRawChunk('a', 'history', [FRAME], NOW - 13 * DAY_MS)
    const oldProbe = await writeRawChunk('a', 'probe', [FRAME], old)
    const simDone = await writeRawChunk(SIM_DEVICE_ID, 'history', [FRAME], NOW)
    const simPending = await writeRawChunk(SIM_DEVICE_ID, 'history', [FRAME], NOW)
    await markChunksProcessed([oldDone, recentDone, simDone])
    expect(await pruneRawChunks(NOW)).toBe(3)
    const left = (await db.rawChunks.toArray()).map((c) => c.id)
    expect(left).toEqual([oldPending, recentDone, simPending])
    expect(left).not.toContain(oldProbe)
    expect(await rawStorageStats()).toEqual({ chunks: 3, unprocessed: 2, oldestAt: old })
  })
})

describe('cleanSample', () => {
  it('turns an off-wrist record into heart rate 0 without intervals and keeps the movement', () => {
    expect(cleanSample({ ts: 1_800_000_000.7, hr: 61, rr: [980], accel: [0, 0, 1] }, false)).toEqual({ ts: 1_800_000_000, hr: 0, rr: [], accel: [0, 0, 1] })
  })

  it('lets nothing unbelievable through', () => {
    expect(cleanSample({ ts: 1_800_000_000, hr: 300, rr: [800] }, true)).toEqual({ ts: 1_800_000_000, hr: 0, rr: [] })
    expect(cleanSample({ ts: 1_800_000_000, hr: Number.NaN, rr: [800] }, undefined)).toEqual({ ts: 1_800_000_000, hr: 0, rr: [] })
    expect(cleanSample({ ts: 1_800_000_000, hr: 60, rr: [100, 990, Number.NaN, 3000, 1010], accel: [Number.NaN, 0, 1] }, true)).toEqual({ ts: 1_800_000_000, hr: 60, rr: [990, 1010] })
    expect(cleanSample({ ts: Number.NaN, hr: 60, rr: [] }, true)).toBeNull()
    expect(cleanSample({ ts: 0, hr: 60, rr: [] }, true)).toBeNull()
  })
})

describe('MinuteBatcher', () => {
  it('holds the newest minute back until a later one starts, and marks chunks only when their samples are stored', async () => {
    const calls: BandSample[][] = []
    const batcher = new MinuteBatcher('history', async (samples) => {
      calls.push([...samples])
      return { minutes: 1, from: 0, to: 60_000, days: ['2026-06-10' as ISODate] }
    })
    const base = 1_800_000_020
    const second = (i: number): BandSample => ({ ts: base + i, hr: 60, rr: [] })
    const a = await writeRawChunk('a', 'history', [FRAME], NOW)
    const b = await writeRawChunk('a', 'history', [FRAME], NOW)
    // Chunk a: seconds 20..59 of one minute. Chunk b: the first ten seconds of the next.
    batcher.add(Array.from({ length: 40 }, (_, i) => second(i)), a)
    await batcher.flush(false)
    expect(calls).toHaveLength(0)
    expect((await db.rawChunks.get(a))?.processed).toBe(0)
    batcher.add(Array.from({ length: 10 }, (_, i) => second(40 + i)), b)
    await batcher.flush(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toHaveLength(40)
    expect((await db.rawChunks.get(a))?.processed).toBe(1)
    expect((await db.rawChunks.get(b))?.processed).toBe(0)
    await batcher.flush(true)
    // The last seconds already stored go along as context for beat and movement differences.
    expect(calls[1]).toHaveLength(15)
    expect((await db.rawChunks.get(b))?.processed).toBe(1)
    expect(batcher.totals).toMatchObject({ minutes: 2, days: ['2026-06-10'] })
    expect(batcher.size).toBe(0)
  })
})

describe('reprocessRawChunks', () => {
  it('rebuilds the same minute rows from the stored raw frames', async () => {
    await download()
    const rows = await historyRows()
    expect(rows).toHaveLength(10)
    const chunks = await db.rawChunks.where('deviceId').equals('store-band').toArray()
    expect(chunks.length).toBeGreaterThanOrEqual(11)
    expect(decodeChunk(chunks[0] ?? { bytes: new Uint8Array() })).toMatchObject({ generation: 'whoop5', records: 56, frames: 58, damaged: 0 })

    // As after a decoder fix: the rows are gone or wrong, the raw frames are still there.
    await db.hrMinutes.clear()
    const recomputed: ISODate[][] = []
    const result = await reprocessRawChunks({ recompute: async (days) => void recomputed.push([...days]), now: NOW })
    expect(result).toMatchObject({ records: 600, samples: 600, unknownRecords: 0, damagedChunks: 0, minutes: 10 })
    expect(recomputed).toEqual([result.days])
    expect(await historyRows()).toEqual(rows)

    // Running it again changes nothing.
    const again = await reprocessRawChunks({ recompute: async (days) => void recomputed.push([...days]), now: NOW })
    expect(again.days).toEqual([])
    expect(await historyRows()).toEqual(rows)
    expect((await reprocessRawChunks({ onlyUnprocessed: true, recompute: async () => undefined })).chunks).toBe(0)
  })

  it('decodes what a closed tab left undecoded, and gives the newest stored minute back as a tail', async () => {
    await download()
    const rows = await historyRows()
    await db.hrMinutes.clear()
    await db.rawChunks.toCollection().modify({ processed: 0 })
    const result = await reprocessRawChunks({ onlyUnprocessed: true, deviceId: 'store-band', ingest: ingestSamples, recompute: async () => undefined })
    expect(result.records).toBe(600)
    expect(await historyRows()).toEqual(rows)
    expect(await db.rawChunks.where('processed').equals(0).count()).toBe(0)
    const tail = await loadHistoryTail('store-band', { nowUnix: NOW / 1000 })
    // The newest minute and the five seconds before it.
    expect(tail).toHaveLength(65)
    expect(new Set(tail.map((s) => Math.floor(s.ts / 60))).size).toBe(2)
    expect(Math.max(...tail.map((s) => s.ts))).toBe(T0 / 1000 - 1)
  })

  it('finds the newest history for the tail behind newer probe chunks', async () => {
    await download()
    const before = await loadHistoryTail('store-band', { nowUnix: NOW / 1000 })
    expect(before).toHaveLength(65)
    // Frames Ember could not use, kept after the download.
    for (let i = 0; i < 8; i++) await writeRawChunk('store-band', 'probe', [FRAME], NOW)
    expect(await loadHistoryTail('store-band', { nowUnix: NOW / 1000 })).toEqual(before)
  })
})

describe('decodeHistoryFrames', () => {
  const vectors = whoop5.ember as FrameVector[]
  const innerOf = (name: string) => hexToBytes(vectors.find((v) => v.name === name)?.hex ?? '').slice(8, -4)
  const frameOf = (inner: Uint8Array, index: number, unix: number): Frame => {
    const copy = inner.slice()
    const view = new DataView(copy.buffer)
    view.setUint32(3, index, true)
    view.setUint32(7, unix, true)
    const decoded = decodeFrame('whoop5', wrapInner('whoop5', copy, { direction: 'fromBand' }))
    if (!decoded.ok) throw new Error(decoded.reason)
    return decoded.frame
  }

  it('tells a version 26 record from the version 18 record with the same counter and time', () => {
    // The owner's band writes both for the same moment (PROTOCOL.md 5.3); only an exact repeat is the same record.
    const v18 = frameOf(innerOf('r18_worn'), 90_000_000, 1790000000)
    const v26 = frameOf(innerOf('r26_optical_burst'), 90_000_000, 1790000000)
    const keys = decodeHistoryFrames([v18, v26, v18]).keys
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(2)
  })
})

describe('simulated data', () => {
  it('is taken out again, with the minutes it filled', async () => {
    await saveDevice(SIM_DEVICE_ID, { name: 'Demo', generation: 'sim' })
    await writeRawChunk(SIM_DEVICE_ID, 'history', [FRAME], NOW)
    const samples: BandSample[] = Array.from({ length: 180 }, (_, i) => ({ ts: T0 / 1000 + i, hr: 70, rr: [] }))
    const stored = await ingestSamples(samples, 'history')
    await noteSimulatedRange(stored.from, stored.to)
    await db.hrMinutes.put({ t: T0 - DAY_MS, hr: 50, hrMin: 50, hrMax: 50, n: 60, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: -1, src: 'history' })
    const recomputed: ISODate[][] = []
    const days = await purgeSimulatedData(async (d) => void recomputed.push([...d]), NOW)
    expect(days).toHaveLength(1)
    expect(recomputed).toEqual([days])
    expect((await db.hrMinutes.toArray()).map((r) => r.t)).toEqual([T0 - DAY_MS])
    expect(await db.devices.count()).toBe(0)
    expect(await db.rawChunks.count()).toBe(0)
    expect(await getKv('band:simRange', 'gone')).toBeNull()
    expect(await purgeSimulatedData(async () => undefined, NOW)).toEqual([])
  })
})

describe('device order', () => {
  it('puts real bands first, then anything not identified, then the simulator and the sample band', async () => {
    // The sample band of demo data was loaded after the real band was last seen.
    await saveDevice(SAMPLE_DEVICE_ID, { name: 'Sample band', generation: 'sim', lastSeenAt: NOW })
    await saveDevice(SIM_DEVICE_ID, { name: 'Demo', generation: 'sim', lastSeenAt: NOW - 1 })
    await saveDevice('strap-1', { name: 'Heart rate strap', generation: 'hrs', lastSeenAt: T0 - 5_000 })
    await saveDevice('band-1', { name: 'WHOOP 5AG0000001', generation: 'whoop5', lastSeenAt: T0 })
    await saveDevice('odd-1', { name: 'Band', generation: 'unknown', lastSeenAt: NOW })
    const devices = await listDevices()
    expect(devices.map((d) => d.id)).toEqual(['band-1', 'strap-1', 'odd-1', SAMPLE_DEVICE_ID, SIM_DEVICE_ID])
    expect(preferredDevice(devices)?.id).toBe('band-1')
    expect(preferredDevice([...devices].reverse())?.id).toBe('band-1')
    expect(preferredDevice([])).toBeNull()
    expect(isRealDevice({ id: 'band-1', generation: 'whoop5' })).toBe(true)
    expect(isRealDevice({ id: SAMPLE_DEVICE_ID, generation: 'whoop5' })).toBe(false)
    expect(isRealDevice({ id: 'any', generation: 'sim' })).toBe(false)
    expect(isRealDevice({ id: 'any', generation: 'unknown' })).toBe(false)
    expect(await hasRealDevice()).toBe(true)
  })

  it('takes the sample band out with the simulated data before a real band connects', async () => {
    await saveDevice(SAMPLE_DEVICE_ID, { name: 'Sample band', generation: 'sim', lastSeenAt: NOW })
    await saveDevice(SIM_DEVICE_ID, { name: 'Demo', generation: 'sim', lastSeenAt: NOW })
    await saveDevice('band-1', { name: 'WHOOP 5AG0000001', generation: 'whoop5', lastSeenAt: T0 })
    expect(await hasRealDevice()).toBe(true)
    await purgeSimulatedData(async () => undefined, NOW)
    expect((await listDevices()).map((d) => d.id)).toEqual(['band-1'])
  })
})
