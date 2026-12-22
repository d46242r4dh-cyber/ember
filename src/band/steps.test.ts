/**
 * Steps from the band (PROTOCOL.md 4.4): the running count of version 18 records becomes steps per
 * minute and per day, during a download and once for the records stored before Ember read it.
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { toISODate } from '@/lib/dates'
import { recomputeHealth } from '@/lib/health/store'
import { getKv } from '@/lib/settings'
import { hexToBytes } from './bytes'
import { BandClient } from './client'
import { decodeFrame, wrapInner } from './framing'
import { BandLog } from './log'
import { SimTransport, simulatedStepCount } from './sim'
import { countStoredSteps, STEPS_COUNTED_KEY, stepsNote } from './steps'
import { cleanSample, decodeHistoryFrames } from './store'
import { FakeTab } from './tabkit'
import whoop5 from './testdata/whoop5-frames.json'
import type { FrameVector } from './testkit'
import { BandController } from './useBand'

const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const TODAY = toISODate(T0)
const HISTORY_S = 600

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

/** Downloads ten minutes of simulated history as a real band's, through the real client. */
async function download(): Promise<void> {
  const sim = new SimTransport({ now: () => T0, historySeconds: HISTORY_S, batchDelayMs: 0, liveIntervalMs: 500 })
  const transport = Object.create(sim, { id: { value: 'steps-band' } }) as SimTransport
  const client = new BandClient({
    now: () => T0,
    log: new BandLog({ persist: false }),
    timings: { replyMs: 200, dataRangeMs: 300, historyIdleMs: 300, liveFlushMs: 1000, keepAliveMs: 60_000, preHistoryMs: 0, ackRetryMs: [5], partialFrameMs: 100, probeFlushMs: 20, busyAfterEndMs: 250, busyAfterStartMs: 300, busyAfterRequestMs: 300, strayFrameBusyMs: 80, startWatchdogMs: 200, quietRetryMs: 20, maxRequests: 3, lastRequestAfterMs: 300 },
  })
  expect(await client.connect(transport)).toBe('ready')
  expect((await client.syncNow()).outcome).toBe('complete')
  await client.disconnect()
}

/** What the simulated band's count rose by over the seconds that were stored. */
async function walked(): Promise<number> {
  const rows = (await db.hrMinutes.orderBy('t').toArray()).filter((row) => row.src === 'history')
  const first = (rows[0]?.t ?? 0) / 1000
  const seconds = rows.reduce((n, row) => n + row.n, 0)
  // workoutDay in the future: no training before 17:30 yesterday counts here, only differences do.
  return simulatedStepCount(first + seconds - 1, Number.MAX_SAFE_INTEGER) - simulatedStepCount(first, Number.MAX_SAFE_INTEGER)
}

const counted = async (): Promise<number> => (await db.hrMinutes.toArray()).reduce((sum, row) => sum + (row.steps ?? 0), 0)

/** The minutes and days as an earlier version of Ember stored them: without steps. */
async function forgetSteps(): Promise<void> {
  await db.hrMinutes.toCollection().modify((row) => {
    delete row.steps
  })
  await db.dailyHealth.toCollection().modify((row) => {
    delete row.steps
  })
}

describe('the step count of a version 18 record', () => {
  it('reaches the sample as the band sent it, and is dropped off the wrist', () => {
    const hex = (whoop5.ember as FrameVector[]).find((v) => v.name === 'r18_worn')?.hex ?? ''
    const inner = hexToBytes(hex).slice(8, -4)
    new DataView(inner.buffer).setUint16(49, 60_001, true)
    const decoded = decodeFrame('whoop5', wrapInner('whoop5', inner, { direction: 'fromBand' }))
    if (!decoded.ok) throw new Error(decoded.reason)
    expect(decodeHistoryFrames([decoded.frame]).samples[0]?.stepCount).toBe(60_001)
    inner[25] = (inner[25] ?? 0) | 0x10
    const off = decodeFrame('whoop5', wrapInner('whoop5', inner, { direction: 'fromBand' }))
    if (!off.ok) throw new Error(off.reason)
    expect(decodeHistoryFrames([off.frame]).samples[0]).not.toHaveProperty('stepCount')
    expect(cleanSample({ ts: 1_800_000_000, hr: 60, rr: [], stepCount: 5 }, true)).toEqual({ ts: 1_800_000_000, hr: 60, rr: [], stepCount: 5 })
  })
})

describe('a download', () => {
  it('stores every step the band counted, across batches and minutes, and the day gets their sum', async () => {
    await download()
    const total = await walked()
    expect(total).toBeGreaterThan(50)
    expect(await counted()).toBe(total)
    expect((await db.dailyHealth.get(TODAY))?.steps).toBe(total)
    expect(await stepsNote([TODAY, '2026-06-11'])).toBe(`${TODAY} ${total}, 2026-06-11 no count`)
  })
})

describe('records stored before Ember read the step count', () => {
  it('are counted once, and counting them again adds nothing', async () => {
    await download()
    const total = await walked()
    const before = await db.hrMinutes.toArray()
    await forgetSteps()
    expect(await counted()).toBe(0)
    let waits = 0
    const pause = async () => {
      waits += 1
    }
    const done = await countStoredSteps({ recompute: recomputeHealth, now: T0, pause })
    expect(done?.days).toEqual([TODAY])
    expect(done?.records).toBeGreaterThanOrEqual(HISTORY_S)
    expect(waits).toBeGreaterThan(1)
    expect(await db.hrMinutes.toArray()).toEqual(before)
    expect((await db.dailyHealth.get(TODAY))?.steps).toBe(total)

    expect(await countStoredSteps({ recompute: recomputeHealth, now: T0 })).toBeNull()
    await db.kv.delete(STEPS_COUNTED_KEY)
    await countStoredSteps({ recompute: recomputeHealth, now: T0 })
    expect(await counted()).toBe(total)
  })

  it('are looked for only once when there are none', async () => {
    expect(await countStoredSteps()).toBeNull()
    expect(await getKv(STEPS_COUNTED_KEY, false)).toBe(true)
  })

  it('are tried again next time when a run was cut short', async () => {
    await download()
    await forgetSteps()
    await expect(countStoredSteps({ recompute: recomputeHealth, now: T0, pause: async () => Promise.reject(new Error('closed')) })).rejects.toThrow('closed')
    expect(await getKv(STEPS_COUNTED_KEY, false)).toBe(false)
  })

  it('are counted when Ember opens, and the log says what came of it', async () => {
    await download()
    const total = await walked()
    await forgetSteps()
    const log = new BandLog({ persist: false })
    const c = new BandController({ support: 'ok', autoStart: false, ownership: null, page: new FakeTab('aaaa').page, clientDeps: { now: () => T0, log } })
    await c.start()
    const end = Date.now() + 4000
    while (!log.entries().some((e) => e.text.startsWith('steps: counted once')) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5))
    c.dispose()
    expect(log.entries().map((e) => e.text).join('\n')).toContain(`${TODAY} ${total}`)
    expect((await db.dailyHealth.get(TODAY))?.steps).toBe(total)
  })
})
