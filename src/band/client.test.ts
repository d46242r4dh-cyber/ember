import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { ingestSamples } from '@/lib/health/store'
import type { BandSample, HrMinute, ISODate } from '@/lib/types'
import { bytesToHex } from './bytes'
import { BandClient, assertSafeFrame } from './client'
import type { BandState, BandStorage, BandTimings, SyncProgress } from './client'
import { CommandRefusedError, DO_NOT_SEND, SAFE_COMMANDS } from './commands'
import { Cmd, PacketType } from './constants'
import { encodeFrame } from './framing'
import { BandLog } from './log'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import * as store from './store'
import type { RecomputeFn } from './store'
import type { NotifyHandler, SubscribeOptions, Transport, TransportRole } from './transport'

const FAST: BandTimings = {
  replyMs: 150,
  dataRangeMs: 300,
  historyIdleMs: 250,
  liveFlushMs: 40,
  keepAliveMs: 60_000,
  preHistoryMs: 0,
  ackRetryMs: [5, 5, 5],
  partialFrameMs: 100,
  probeFlushMs: 20,
  // The rig's band leaves an unconfirmed transfer 200 ms after its end (endRepeatMs 40, as a WHOOP 5.0 does at 2.5 s).
  busyAfterEndMs: 250,
  busyAfterStartMs: 300,
  busyAfterRequestMs: 300,
  strayFrameBusyMs: 80,
  startWatchdogMs: 200,
  quietRetryMs: 20,
  maxRequests: 3,
  lastRequestAfterMs: 300,
}

/** 10:00 local on a fixed day: the simulated wearer is awake with the band on for the ten minutes before it. */
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const HISTORY_SECONDS = 600

const realStorage: BandStorage = {
  saveDevice: store.saveDevice,
  writeRawChunk: store.writeRawChunk,
  loadHistoryTail: store.loadHistoryTail,
  pruneRawChunks: store.pruneRawChunks,
  noteClockOffset: store.noteClockOffset,
}

/** Wraps the simulator: its own device id (so its raw chunks are kept like a real band's), and a record of what happened in which order. */
class SpyTransport implements Transport {
  readonly id = 'test-band'
  readonly events: string[] = []
  /** Rows in rawChunks at the moment each acknowledgement was written. */
  readonly storedAtAck: number[] = []
  readonly sim: SimTransport

  constructor(sim: SimTransport) {
    this.sim = sim
  }

  get name() {
    return this.sim.name
  }

  get generation() {
    return this.sim.generation
  }

  get wire() {
    return this.sim.wire
  }

  get connected() {
    return this.sim.connected
  }

  connect() {
    return this.sim.connect()
  }

  disconnect() {
    return this.sim.disconnect()
  }

  roles() {
    return this.sim.roles()
  }

  read(role: TransportRole) {
    return this.sim.read(role)
  }

  subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions) {
    return this.sim.subscribe(role, handler, options)
  }

  onDisconnect(handler: () => void) {
    return this.sim.onDisconnect(handler)
  }

  async write(role: TransportRole, bytes: Uint8Array, withResponse: boolean) {
    // Inner byte 2 of a WHOOP 5.0 frame is the opcode.
    if (bytes[10] === Cmd.HISTORICAL_DATA_RESULT) {
      this.storedAtAck.push(await db.rawChunks.count())
      this.events.push(`ack:${bytesToHex(bytes.subarray(12, 20))}`)
    }
    return this.sim.write(role, bytes, withResponse)
  }
}

interface Rig {
  sim: SimTransport
  spy: SpyTransport
  client: BandClient
  log: BandLog
  states: BandState[]
  progress: SyncProgress[]
  recomputed: ISODate[][]
  ingested: { src: string; samples: BandSample[] }[]
}

const open: BandClient[] = []

function rig(simOptions: SimOptions = {}, options: { fakeIngest?: boolean; storage?: Partial<BandStorage>; clock?: () => number; timings?: Partial<BandTimings>; recompute?: RecomputeFn } = {}): Rig {
  const clock = options.clock ?? (() => T0)
  const sim = new SimTransport({ now: clock, historySeconds: HISTORY_SECONDS, liveIntervalMs: 15, batchDelayMs: 0, endRepeatMs: 40, ...simOptions })
  const spy = new SpyTransport(sim)
  const log = new BandLog({ persist: false })
  const recomputed: ISODate[][] = []
  const ingested: Rig['ingested'] = []
  const storage: BandStorage = {
    ...realStorage,
    writeRawChunk: async (deviceId, kind, frames, receivedAt) => {
      const id = await store.writeRawChunk(deviceId, kind, frames, receivedAt)
      if (kind === 'history') spy.events.push(`saved:${id}`)
      return id
    },
    ...options.storage,
  }
  const client = new BandClient({
    now: clock,
    log,
    timings: { ...FAST, ...options.timings },
    storage,
    ingest: options.fakeIngest
      ? async (samples, src) => {
          ingested.push({ src, samples: [...samples] })
          return { minutes: 0, from: 0, to: 0, days: [] }
        }
      : ingestSamples,
    recompute:
      options.recompute ??
      (async (days) => {
        recomputed.push([...days])
      }),
  })
  const states: BandState[] = []
  const progress: SyncProgress[] = []
  client.on('state', (event) => {
    if (states[states.length - 1] !== event.state) states.push(event.state)
  })
  client.on('sync', (event) => progress.push(event))
  open.push(client)
  return { sim, spy, client, log, states, progress, recomputed, ingested }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function notes(log: BandLog): string {
  return log
    .entries()
    .map((e) => e.text)
    .join('\n')
}

/** The minute rows that came from history (a session also leaves a row or two of live heart rate). */
async function minuteRows(): Promise<HrMinute[]> {
  return (await db.hrMinutes.orderBy('t').toArray()).filter((row) => row.src === 'history')
}

/** The minute rows a clean, uninterrupted download of the same simulated history produces. */
async function referenceRows(): Promise<HrMinute[]> {
  const r = rig()
  await r.client.connect(r.spy)
  const result = await r.client.syncNow()
  expect(result.outcome).toBe('complete')
  const rows = await minuteRows()
  await r.client.disconnect()
  await clearDb()
  return rows
}

async function clearDb(): Promise<void> {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
}

const SAFE = new Set(SAFE_COMMANDS.map((c) => c.cmd))

beforeEach(clearDb)

afterEach(async () => {
  for (const client of open.splice(0)) await client.disconnect()
})

describe('handshake', () => {
  it('reaches ready through the states, with the fixed hello first and the subscriptions renewed after it', async () => {
    const r = rig()
    expect(await r.client.connect(r.spy)).toBe('ready')
    expect(r.states).toEqual(['connecting', 'handshaking', 'ready'])
    expect(r.client.mode).toBe('full')
    // The frame every working client writes first (PROTOCOL.md 2.5).
    expect(bytesToHex(r.sim.writes[0]?.bytes ?? new Uint8Array())).toBe('aa0108000001e67123019101363e5c8d')
    // The simulator ignores subscriptions made before the first write, as a WHOOP 5.0 does: a reply only arrives when they were renewed.
    expect(r.client.battery).toBe(68)
    await until(() => r.client.device?.firmware === '50.42.1.0')
    expect(await db.devices.get('test-band')).toMatchObject({ name: 'WHOOP 5AGSIM0001', generation: 'sim', firmware: '50.42.1.0', batteryPct: 68 })
    // A band clock that agrees with this device is left alone.
    expect(r.sim.writes.some((w) => w.cmd === Cmd.SET_CLOCK)).toBe(false)
    expect(r.sim.writes.every((w) => SAFE.has(w.cmd))).toBe(true)
  })

  it('sets a band clock that is off, and only then', async () => {
    const r = rig({ clockErrorSeconds: -86400 })
    expect(await r.client.connect(r.spy)).toBe('ready')
    expect(r.sim.writes.filter((w) => w.cmd === Cmd.SET_CLOCK)).toHaveLength(1)
    expect(notes(r.log)).toContain('band clock now agrees with this device')
  })

  it('counts the sub-seconds of the band clock: 5.5 s ahead is set, 4.5 s ahead is left alone', async () => {
    const ahead = rig({ clockErrorSeconds: 5, clockSubsec: 16384 })
    expect(await ahead.client.connect(ahead.spy)).toBe('ready')
    expect(ahead.sim.writes.filter((w) => w.cmd === Cmd.SET_CLOCK)).toHaveLength(1)
    expect(notes(ahead.log)).toContain('band clock is 5.5 s off: setting it')
    await ahead.client.disconnect()
    const close = rig({ clockErrorSeconds: 4, clockSubsec: 16384 })
    expect(await close.client.connect(close.spy)).toBe('ready')
    expect(close.sim.writes.some((w) => w.cmd === Cmd.SET_CLOCK)).toBe(false)
    expect(notes(close.log)).toContain('band clock is 4.5 s from this device: left as it is')
  })

  it('keeps the serial number and key bytes of the hello reply out of the log', async () => {
    const r = rig()
    await r.client.connect(r.spy)
    const text = r.log.export(T0)
    expect(text).toContain('GET_HELLO reply')
    expect(text).toContain('bytes withheld')
    // "5AGSIM0001" in hex, as it stands in the hello reply body.
    expect(text).not.toContain(bytesToHex(new TextEncoder().encode('5AGSIM0001')))
  })

  it('says plainly when the band refuses the encrypted link, and keeps the connection for the log', async () => {
    const r = rig({ faults: { refuseBond: true } })
    expect(await r.client.connect(r.spy)).toBe('error')
    expect(r.client.error).toMatch(/pairing mode/)
    expect(r.client.error).toMatch(/Forget this device/)
    expect(r.client.error).toMatch(/diagnostics log/)
    expect(r.client.linkOpen).toBe(true)
    expect((await r.client.syncNow()).outcome).toBe('refused')
  })

  it('a band that never answers hits the timeout after one retry', async () => {
    const r = rig({ faults: { silent: true } })
    const started = Date.now()
    expect(await r.client.connect(r.spy)).toBe('error')
    expect(Date.now() - started).toBeLessThan(2000)
    expect(r.sim.writes.filter((w) => w.cmd === Cmd.GET_HELLO)).toHaveLength(2)
    expect(r.client.error).toMatch(/did not answer/)
    expect(r.client.error).toMatch(/official WHOOP app/)
    expect(r.client.linkOpen).toBe(true)
  })

  it('listen-only writes nothing but the hello', async () => {
    const r = rig()
    expect(await r.client.listenOnly(r.spy)).toBe('ready')
    expect(r.client.mode).toBe('listen')
    expect(r.sim.writes.map((w) => w.cmd)).toEqual([Cmd.GET_HELLO])
    expect((await r.client.syncNow()).outcome).toBe('refused')
    await r.client.disconnect()
    expect(r.sim.writes.map((w) => w.cmd)).toEqual([Cmd.GET_HELLO])
    // What the band sent on its own (its battery event) is kept as a probe chunk.
    expect((await db.rawChunks.toArray()).map((c) => c.kind)).toContain('probe')
  })
})

describe('live heart rate', () => {
  it('shows live readings and hands them to ingest in whole minutes and at the end of the session', async () => {
    // A clock that runs 400 times faster, so minutes pass while the test waits.
    const started = Date.now()
    const clock = () => T0 + (Date.now() - started) * 400
    const r = rig({}, { fakeIngest: true, clock })
    await r.client.connect(r.spy)
    await until(() => r.client.liveSeries.length >= 20)
    const live = r.client.live
    expect(live?.hr).toBeGreaterThanOrEqual(25)
    expect(live?.hr).toBeLessThanOrEqual(230)
    await until(() => r.ingested.length > 0)
    const early = r.ingested.length
    await r.client.disconnect()
    expect(r.ingested.length).toBeGreaterThan(early)
    expect(r.ingested.every((call) => call.src === 'live')).toBe(true)
    const samples = r.ingested.flatMap((call) => call.samples)
    expect(samples.length).toBeGreaterThan(10)
    for (const s of samples) {
      expect(Number.isInteger(s.ts)).toBe(true)
      expect(s.hr === 0 || (s.hr >= 25 && s.hr <= 230)).toBe(true)
      for (const v of s.rr) expect(v >= 200 && v <= 2500).toBe(true)
    }
    // Live packets are switched on at connect and off again before leaving.
    const toggles = r.sim.writes.filter((w) => w.cmd === Cmd.TOGGLE_REALTIME_HR).map((w) => w.bytes[11])
    expect(toggles[0]).toBe(1)
    expect(toggles[toggles.length - 1]).toBe(0)
    expect(r.client.state).toBe('disconnected')
  })
})

/** A chest strap: the standard heart-rate and battery services and nothing else. */
class StrapTransport implements Transport {
  readonly id = 'strap-1'
  readonly name = 'Polar H10 0A1B2C3D'
  readonly generation = 'hrs' as const
  readonly wire = null
  connected = false
  readonly writes: Uint8Array[] = []
  private readonly handlers = new Map<TransportRole, NotifyHandler>()

  async connect() {
    this.connected = true
  }

  async disconnect() {
    this.connected = false
  }

  roles(): TransportRole[] {
    return ['heartRate', 'batteryLevel']
  }

  async read(role: TransportRole) {
    return role === 'batteryLevel' ? Uint8Array.of(91) : null
  }

  async subscribe(role: TransportRole, handler: NotifyHandler) {
    this.handlers.set(role, handler)
  }

  async write(_role: TransportRole, bytes: Uint8Array) {
    this.writes.push(bytes)
  }

  onDisconnect() {
    return () => undefined
  }

  /** One Heart Rate Measurement: 8-bit rate, skin contact detected, R-R words in 1/1024 s. */
  beat(hr: number, ...rr: number[]) {
    this.handlers.get('heartRate')?.(Uint8Array.from([0x16, hr, ...rr.flatMap((v) => [v & 0xff, v >> 8])]))
  }
}

describe('a standard heart-rate strap', () => {
  it('gives live heart rate, intervals and battery, is never written to, and has no history', async () => {
    const strap = new StrapTransport()
    const r = rig({}, { fakeIngest: true })
    expect(await r.client.connect(strap)).toBe('ready')
    expect(r.client).toMatchObject({ mode: 'heart-rate', battery: 91, error: null })
    expect(r.client.device).toMatchObject({ id: 'strap-1', generation: 'hrs', name: 'Polar H10 0A1B2C3D' })
    // 853 / 1024 s = 833 ms (Heart Rate Service 1.0, 3.1.1.3).
    strap.beat(72, 853)
    expect(r.client.live).toMatchObject({ hr: 72, rr: [833] })
    strap.beat(73, 840, 838)
    expect(r.client.live?.rr).toEqual([820, 818])
    expect(r.client.liveSeries.map((p) => p.hr)).toEqual([72, 73])
    const result = await r.client.syncNow()
    expect(result).toMatchObject({ outcome: 'refused', records: 0 })
    expect(result.message).toMatch(/only sends live heart rate/)
    expect(r.client.sync).toMatchObject({ running: false, message: result.message })
    await r.client.disconnect()
    expect(r.ingested.flatMap((batch) => batch.samples.map((s) => s.hr))).toEqual([72, 73])
    expect(r.ingested.every((batch) => batch.src === 'live')).toBe(true)
    expect(strap.writes).toEqual([])
    expect(await db.rawChunks.count()).toBe(0)
  })
})

describe('history download', () => {
  it('downloads everything, saving each batch before acknowledging it', async () => {
    const r = rig()
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(r.sim.backlogSeconds).toBe(0)

    // The order: before the n-th acknowledgement is written, n batches are in the database.
    const acks = r.spy.events.filter((e) => e.startsWith('ack:'))
    expect(acks.length).toBe(Math.ceil(HISTORY_SECONDS / 56))
    let saved = 0
    let acked = 0
    for (const event of r.spy.events) {
      if (event.startsWith('saved:')) saved += 1
      else {
        acked += 1
        expect(saved).toBeGreaterThanOrEqual(acked)
      }
    }
    r.spy.storedAtAck.forEach((count, i) => expect(count).toBeGreaterThanOrEqual(i + 1))
    // Every token is acknowledged exactly once.
    expect(new Set(acks).size).toBe(acks.length)

    const rows = await minuteRows()
    expect(rows).toHaveLength(10)
    for (const row of rows) {
      expect(row.src).toBe('history')
      expect(row.n).toBe(60)
      expect(row.hr).toBeGreaterThan(50)
      expect(row.hr).toBeLessThan(110)
      expect(row.motion).toBeGreaterThanOrEqual(0)
    }
    expect(result.minutes).toBe(10)
    expect(r.recomputed).toHaveLength(1)
    expect(r.recomputed[0]).toEqual(result.days)

    const chunks = await db.rawChunks.toArray()
    expect(chunks.filter((c) => c.kind === 'history').every((c) => c.processed === 1 && c.deviceId === 'test-band')).toBe(true)
    await until(() => (r.client.device?.lastSyncAt ?? 0) > 0)
    expect(r.client.device?.lastRecordTs).toBe(T0 / 1000 - 1)

    // Progress: running, growing, with an estimate from the band's data range, and a closing sentence.
    expect(r.progress[0]?.running).toBe(true)
    const last = r.progress[r.progress.length - 1]
    expect(last).toMatchObject({ running: false, records: HISTORY_SECONDS, from: (T0 / 1000 - HISTORY_SECONDS) * 1000, to: (T0 / 1000 - 1) * 1000 })
    // A finished download says only how much it brought in (the recompute here reports no finished night).
    expect(last?.message).toBe('Downloaded 10 minutes.')
    expect(last?.nightReady).toBe(false)
    const estimates = r.progress.filter((p) => p.remaining !== null)
    expect(estimates.length).toBeGreaterThan(0)
    for (const p of estimates) {
      expect(p.remaining?.fraction).toBeGreaterThanOrEqual(0)
      expect(p.remaining?.fraction).toBeLessThanOrEqual(1)
      expect(Number.isFinite(p.remaining?.pages)).toBe(true)
    }
    expect(r.client.state).toBe('ready')
    expect(r.sim.writes.every((w) => SAFE.has(w.cmd))).toBe(true)

    // A second sync finds nothing new and changes nothing.
    const again = await r.client.syncNow()
    expect(again).toMatchObject({ outcome: 'complete', records: 0 })
    expect(await minuteRows()).toEqual(rows)
  })

  it('survives a disconnect in the middle and resumes without duplicated or damaged minutes', async () => {
    const reference = await referenceRows()
    const r = rig({ faults: { dropLinkAfterRecords: 200 } })
    await r.client.connect(r.spy)
    const first = await r.client.syncNow()
    expect(first.outcome).toBe('link-lost')
    expect(first.records).toBe(200)
    await until(() => r.client.state === 'disconnected')
    expect(r.client.error).toMatch(/connection to the band was lost/)
    // Three whole batches were acknowledged; the band still holds the rest.
    expect(r.spy.events.filter((e) => e.startsWith('ack:'))).toHaveLength(3)
    expect(r.sim.backlogSeconds).toBe(HISTORY_SECONDS - 3 * 56)
    // What arrived is saved, the unfinished batch included.
    const savedFrames = (await db.rawChunks.toArray()).filter((c) => c.kind === 'history')
    expect(savedFrames).toHaveLength(4)

    expect(await r.client.reconnect()).toBe('ready')
    const second = await r.client.syncNow()
    expect(second.outcome).toBe('complete')
    // The interrupted batch is sent again from its start: 56 * 3 acknowledged, the rest now.
    expect(second.records).toBe(HISTORY_SECONDS - 3 * 56)
    expect(r.sim.backlogSeconds).toBe(0)
    expect(await minuteRows()).toEqual(reference)
  })

  it('a later sync completes the minute an earlier one ended in', async () => {
    // Reference: everything up to 10:01:30 in one download.
    const whole = rig({ historySeconds: 690 }, { clock: () => T0 + 90_000 })
    await whole.client.connect(whole.spy)
    expect((await whole.client.syncNow()).records).toBe(690)
    const reference = await minuteRows()
    await whole.client.disconnect()
    await clearDb()

    // The same history in two downloads, the first ending 30 s into a minute.
    let at = T0 + 30_000
    const r = rig({ historySeconds: 630 }, { clock: () => at })
    await r.client.connect(r.spy)
    expect((await r.client.syncNow()).records).toBe(630)
    expect((await minuteRows()).pop()?.n).toBe(30)
    at = T0 + 90_000
    expect((await r.client.syncNow()).records).toBe(60)
    expect(await minuteRows()).toEqual(reference)
  })

  it('does not acknowledge a batch with a damaged record, and fetches it again', async () => {
    const reference = await referenceRows()
    const r = rig({ faults: { corruptRecord: 100 } })
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(notes(r.log)).toContain('end of batch not acknowledged: a history record failed its checksum')
    expect(r.sim.writes.filter((w) => w.cmd === Cmd.ABORT_HISTORICAL_TRANSMITS)).toHaveLength(1)
    // Each batch acknowledged once: the damaged copy never was.
    const acks = r.spy.events.filter((e) => e.startsWith('ack:'))
    expect(acks).toHaveLength(Math.ceil(HISTORY_SECONDS / 56))
    expect(new Set(acks).size).toBe(acks.length)
    expect(await minuteRows()).toEqual(reference)
  })

  it('a band that stalls in the middle of a batch hits the idle timeout; nothing is acknowledged and what arrived is kept', async () => {
    const r = rig({ faults: { stallAfterRecords: 30 } })
    await r.client.connect(r.spy)
    const started = Date.now()
    const result = await r.client.syncNow()
    expect(Date.now() - started).toBeGreaterThanOrEqual(FAST.historyIdleMs - 20)
    expect(result.outcome).toBe('quiet')
    expect(result.records).toBe(30)
    expect(result.message).toMatch(/went quiet/)
    expect(r.spy.events.filter((e) => e.startsWith('ack:'))).toHaveLength(0)
    expect(r.sim.backlogSeconds).toBe(HISTORY_SECONDS)
    expect((await db.rawChunks.toArray()).filter((c) => c.kind === 'history')).toHaveLength(1)
    expect(r.client.state).toBe('ready')
  })

  it('acknowledges a short last batch whose end carries the same token as the batch before it', async () => {
    // At the live end of the history the band sends a short last batch; when it ends in the same
    // flash page as the batch before it, its end has the same token. It is that batch's own end, not
    // a repeat: the band repeats an end only until the next HISTORY_START (PROTOCOL.md 5.5).
    // The simulator's pages are 14 s: start 7 s into one, and let 1 s pass once the first batch is acknowledged.
    const t = (Math.floor(T0 / 14_000) * 14 + 7) * 1000
    let spy: SpyTransport | undefined
    const clock = () => t + (spy?.events.some((e) => e.startsWith('ack:')) ? 1000 : 0)
    const r = rig({ historySeconds: 56, recordsPerBatch: 56 }, { clock })
    spy = r.spy
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(57)
    const acks = r.spy.events.filter((e) => e.startsWith('ack:'))
    expect(acks).toHaveLength(2)
    expect(acks[1]).toBe(acks[0])
    // No wait for the idle watchdog, and no second request.
    expect(notes(r.log)).not.toMatch(/repeat of the end of batch|ending this transfer/)
    expect(r.sim.historyRequests).toHaveLength(1)
    expect(r.sim.backlogSeconds).toBe(0)
  })

  it('stops without acknowledging when a batch cannot be saved', async () => {
    const r = rig({}, { storage: { writeRawChunk: () => Promise.reject(new Error('QuotaExceededError')) } })
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('save-failed')
    expect(result.message).toMatch(/could not save/)
    expect(result.message).toMatch(/band still holds it/)
    expect(r.sim.writes.some((w) => w.cmd === Cmd.HISTORICAL_DATA_RESULT)).toBe(false)
    expect(r.sim.writes.some((w) => w.cmd === Cmd.ABORT_HISTORICAL_TRANSMITS)).toBe(true)
    expect(r.sim.backlogSeconds).toBe(HISTORY_SECONDS)
    expect(r.client.state).toBe('ready')
  })

  it('a dry run stores one batch and leaves everything on the band', async () => {
    const r = rig()
    await r.client.connect(r.spy)
    const result = await r.client.syncNow({ dryRun: true })
    expect(result.outcome).toBe('dry-run')
    expect(result.records).toBe(56)
    expect(r.sim.writes.some((w) => w.cmd === Cmd.HISTORICAL_DATA_RESULT)).toBe(false)
    expect(r.sim.backlogSeconds).toBe(HISTORY_SECONDS)
  })

  it('retries a failed acknowledgement write', async () => {
    const r = rig({ faults: { failAckWrites: 2 } })
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(notes(r.log)).toContain('acknowledgement attempt 2 failed')
  })

  it('keeps frames it cannot decode, says so, and carries on', async () => {
    const r = rig({ faults: { unknownFrames: true } })
    await r.client.connect(r.spy)
    await until(() => r.client.notice !== null)
    expect(r.client.notice).toMatch(/does not understand yet/)
    expect(r.client.notice).toMatch(/diagnostics log/)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS + 1)
    expect(notes(r.log)).toContain('1 records had a layout Ember does not know')
    await r.client.disconnect()
    expect((await db.rawChunks.toArray()).some((c) => c.kind === 'probe')).toBe(true)
  })

  it('notes the first history record of each version on a connection once, without its readings', async () => {
    const r = rig({ faults: { unknownFrames: true } })
    await r.client.connect(r.spy)
    expect((await r.client.syncNow()).outcome).toBe('complete')
    const text = notes(r.log)
    expect(text.match(/first history record of version 18 on this connection, \d+ bytes \(readings left out; the detailed log keeps them\)/g)).toHaveLength(1)
    expect(text.match(/first history record of version 24 on this connection/g)).toHaveLength(1)
  })
})

describe("a download ends whatever this device's storage does", () => {
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)

  /** writeRawChunk that works `n` times, then never finishes (IndexedDB that stopped answering). */
  function savesThenHangs(n: number): { writeRawChunk: BandStorage['writeRawChunk']; calls: () => number } {
    let calls = 0
    const writeRawChunk: BandStorage['writeRawChunk'] = (...args) => {
      calls += 1
      return calls > n ? never() : store.writeRawChunk(...args)
    }
    return { writeRawChunk, calls: () => calls }
  }

  it('a save that never finishes: the download stops after storageWaitMs, says why, and acknowledges nothing after it', async () => {
    const hang = savesThenHangs(1)
    const r = rig({}, { storage: { writeRawChunk: hang.writeRawChunk }, timings: { storageWaitMs: 300 } })
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('save-failed')
    expect(result.message).toMatch(/storage stopped answering/)
    expect(result.message).toMatch(/band still holds it/)
    expect(r.spy.events.filter((e) => e.startsWith('ack:'))).toHaveLength(1)
    expect(r.sim.backlogSeconds).toBe(HISTORY_SECONDS - 56)
    expect(r.client.sync.running).toBe(false)
    expect(r.client.state).toBe('ready')
  })

  for (const [exit, outcome] of [
    ['Stop is tapped', 'cancelled'],
    ['the link drops', 'link-lost'],
    ['another tab takes the band', 'handed-over'],
  ] as const) {
    it(`a save that never finishes, then ${exit}: the download ends at once (${outcome}) and acknowledges nothing more`, async () => {
      const hang = savesThenHangs(1)
      const r = rig({}, { storage: { writeRawChunk: hang.writeRawChunk }, timings: { storageWaitMs: 5000 } })
      await r.client.connect(r.spy)
      const download = r.client.syncNow()
      await until(() => hang.calls() >= 2)
      const started = Date.now()
      if (exit === 'Stop is tapped') await r.client.cancelSync()
      else if (exit === 'the link drops') r.sim.dropLink()
      else r.client.release('handed-over')
      const result = await download
      expect(Date.now() - started).toBeLessThan(2000)
      expect(result.outcome).toBe(outcome)
      expect(r.client.sync.running).toBe(false)
      expect(r.spy.events.filter((e) => e.startsWith('ack:'))).toHaveLength(1)
    })
  }

  it('reading the newest stored minute never answers: the download goes on after storageWaitMs, and Stop before then ends it at once', async () => {
    const r = rig({}, { storage: { loadHistoryTail: () => never() }, timings: { storageWaitMs: 300 } })
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(r.sim.backlogSeconds).toBe(0)
    expect(result.message).toMatch(/^Downloaded .* This device took too long to store part of it, so some readings may appear only after Ember is opened again\.$/)
    await r.client.disconnect()

    const s = rig({}, { storage: { loadHistoryTail: () => never() }, timings: { storageWaitMs: 5000 } })
    await s.client.connect(s.spy)
    const download = s.client.syncNow()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = Date.now()
    await s.client.cancelSync()
    expect((await download).outcome).toBe('cancelled')
    expect(Date.now() - started).toBeLessThan(1000)
    expect(s.sim.historyRequests).toHaveLength(0)
  })

  it('working out the health numbers never answers: the download ends after storageWaitMs and says so', async () => {
    let hang = true
    const r = rig({}, { recompute: async () => (hang ? never() : undefined), timings: { storageWaitMs: 300 } })
    await r.client.connect(r.spy)
    const result = await r.client.syncNow()
    // Disconnecting stores the live readings and works the numbers out again: not part of this test.
    hang = false
    expect(result.outcome).toBe('complete')
    expect(result.message).toMatch(/^Downloaded .* This device took too long to store part of it/)
    expect(r.client.sync.running).toBe(false)
    expect(notes(r.log)).toMatch(/working out the health numbers: this device's storage did not answer within 0 s/)
  })
})

describe('the allowlist', () => {
  it('refuses a forbidden command before anything is written', async () => {
    const r = rig()
    await r.client.connect(r.spy)
    const before = r.sim.writes.length
    await expect(r.client.sendCommand(Cmd.REBOOT_STRAP)).rejects.toBeInstanceOf(CommandRefusedError)
    await expect(r.client.sendCommand(Cmd.FORCE_TRIM, [0xfe, 0xfe, 0xfe, 0xfe])).rejects.toBeInstanceOf(CommandRefusedError)
    await expect(r.client.sendCommand(200)).rejects.toBeInstanceOf(CommandRefusedError)
    // Allowed commands that change the band cannot be sent by hand either.
    await expect(r.client.sendCommand(Cmd.HISTORICAL_DATA_RESULT, [1, 1, 0, 0, 0, 16, 0, 0, 0])).rejects.toBeInstanceOf(CommandRefusedError)
    await expect(r.client.sendCommand(Cmd.TOGGLE_GENERIC_HR_PROFILE, [1])).rejects.toBeInstanceOf(CommandRefusedError)
    expect(r.sim.writes.length).toBe(before)
    // A read-only command goes through and is answered.
    const reply = await r.client.sendCommand(Cmd.GET_BATTERY_LEVEL)
    expect(reply?.battery?.percent).toBe(68)
  })

  it('the last check before a write rejects every do-not-send opcode, even in a well-formed frame', () => {
    for (const entry of DO_NOT_SEND) {
      if (entry.cmd === null) continue
      const frame = encodeFrame('whoop5', { type: PacketType.COMMAND, seq: 1, cmd: entry.cmd, data: [0] })
      expect(() => assertSafeFrame('whoop5', frame)).toThrow(CommandRefusedError)
    }
    const response = encodeFrame('whoop5', { type: PacketType.COMMAND_RESPONSE, seq: 1, cmd: Cmd.GET_CLOCK, data: [0] })
    expect(() => assertSafeFrame('whoop5', response)).toThrow(CommandRefusedError)
    expect(() => assertSafeFrame('whoop5', Uint8Array.of(1, 2, 3))).toThrow(CommandRefusedError)
    expect(() => assertSafeFrame('whoop5', encodeFrame('whoop5', { type: PacketType.COMMAND, seq: 1, cmd: Cmd.GET_CLOCK, data: [0] }))).not.toThrow()
  })
})

describe('what the log keeps', () => {
  it('logs a diagnostics chunk by its size only, and never deframes it', async () => {
    const r = rig()
    const handlers = new Map<TransportRole, NotifyHandler>()
    const subscribe = r.spy.subscribe.bind(r.spy)
    r.spy.subscribe = (role, handler, options) => {
      handlers.set(role, handler)
      return subscribe(role, handler, options)
    }
    await r.client.connect(r.spy)
    // Synthetic bytes that start like a frame: they must not be read as one.
    handlers.get('diagnostics')?.(Uint8Array.of(0xaa, 0x01, 0xde, 0xad, 0xbe, 0xef, 0x10, 0x20))
    const text = r.log.export(T0)
    expect(text).toContain('NOTE  diagnostics chunk, 8 bytes (contents withheld: may include an identifier)')
    expect(text).not.toContain('deadbeef')
    expect(r.log.entries().some((e) => e.role === 'diagnostics')).toBe(false)
  })

  it('shows only the start of a notification it could not read, unless the detailed log is on', async () => {
    const r = rig()
    const handlers = new Map<TransportRole, NotifyHandler>()
    const subscribe = r.spy.subscribe.bind(r.spy)
    r.spy.subscribe = (role, handler, options) => {
      handlers.set(role, handler)
      return subscribe(role, handler, options)
    }
    await r.client.connect(r.spy)
    // Synthetic bytes that are no frame: 16 bytes shown, the 24 after them withheld.
    const unreadable = Uint8Array.from({ length: 40 }, (_, i) => (i < 16 ? 0x11 : 0xee))
    handlers.get('events')?.(unreadable)
    let text = r.log.export(T0)
    expect(text).toContain('[24 bytes withheld]')
    expect(text).not.toContain('eeee')
    r.log.setDetailed(true)
    handlers.get('events')?.(unreadable)
    text = r.log.export(T0)
    expect(text).toContain('eeee')
  })

  it('keeps history readings out unless the detailed log is on, and live heart rate to one line a minute', async () => {
    const r = rig()
    await r.client.connect(r.spy)
    await r.client.syncNow()
    await until(() => r.client.live !== null)
    const records = (log: BandLog) => log.entries().filter((e) => e.dir === 'rx' && /HISTORY v\d+/.test(e.text) && !/frames|records/.test(e.text))
    expect(records(r.log)).toEqual([])
    // Batch summaries carry the hex of their HISTORY_START, never of a record.
    const batches = r.log.entries().filter((e) => e.text.includes('[batch:'))
    expect(batches.length).toBeGreaterThan(0)
    for (const e of batches) expect(e.text).toMatch(/HISTORY_START/)
    // The clock of this rig stands still: one live line for the whole session.
    expect(r.log.entries().filter((e) => e.text.includes('one line a minute'))).toHaveLength(1)

    const detailed = rig()
    detailed.log.setDetailed(true, T0)
    await detailed.client.connect(detailed.spy)
    await detailed.client.syncNow()
    expect(records(detailed.log)).toHaveLength(3)
  })
})
