/**
 * The band's transfer lifecycle, as a WHOOP 5.0 runs it (PROTOCOL.md 5.5), against the failures
 * seen on the owner's band. Everything here is synthetic: the simulator reproduces only the
 * timing pattern (an unconfirmed end of batch is sent again every interval R, four times, and
 * the band leaves the transfer one interval after the last; a request inside that window is
 * answered with success and starts nothing). The client runs with its real timing constants
 * scaled to the same pace, R standing for 2.5 s. The live heart-rate keep-alive is here too:
 * it must stay out of the way of a transfer.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { bytesToHex } from './bytes'
import { BandClient, DEFAULT_TIMINGS } from './client'
import type { BandOwnerGuard, BandTimings, SyncProgress, SyncResult } from './client'
import { startHistory } from './commands'
import { Cmd, PacketType } from './constants'
import { Deframer, decodeFrame } from './framing'
import { BandLog } from './log'
import { parseFrame } from './parse'
import type { Parsed } from './parse'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import * as store from './store'
import type { NotifyHandler, OverflowInfo, SubscribeOptions, Transport, TransportRole } from './transport'

const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const HISTORY_SECONDS = 600
/** 600 records in batches of 56. */
const BATCHES = Math.ceil(HISTORY_SECONDS / 56)
/** The band's end-of-batch repeat interval on the owner's WHOOP 5.0. */
const BAND_R = 2500

/** The client's constants (DEFAULT_TIMINGS) at the pace of a band whose repeat interval is `r` ms. */
function scaled(r: number, overrides: Partial<BandTimings> = {}): BandTimings {
  const k = r / BAND_R
  const d = DEFAULT_TIMINGS
  const at = (ms: number) => Math.round(ms * k)
  return {
    replyMs: 300,
    dataRangeMs: 600,
    historyIdleMs: at(d.historyIdleMs),
    liveFlushMs: 1000,
    keepAliveMs: 600_000,
    preHistoryMs: 0,
    ackRetryMs: [5, 5, 5],
    partialFrameMs: 100,
    probeFlushMs: 20,
    busyAfterEndMs: at(d.busyAfterEndMs),
    busyAfterStartMs: at(d.busyAfterStartMs),
    busyAfterRequestMs: at(d.busyAfterRequestMs),
    strayFrameBusyMs: at(d.strayFrameBusyMs),
    startWatchdogMs: at(d.startWatchdogMs),
    quietRetryMs: at(d.quietRetryMs),
    maxRequests: d.maxRequests,
    lastRequestAfterMs: at(d.lastRequestAfterMs),
    ...overrides,
  }
}

interface Seen {
  /** performance.now() when the client wrote it or was about to hear it. */
  at: number
  what: 'send' | 'ack' | 'abort' | 'start' | 'end' | 'complete' | 'record'
  token?: string
}

/**
 * The simulator seen from the client's side: what the client wrote (requests, acknowledgements,
 * aborts) and the history frames it heard, in the order it heard them. `keepLink`: connecting
 * while the simulator is already linked reuses the link, as a page reloaded on the same beacio
 * link does, so the band stays in whatever transfer it was in.
 */
class Recorder implements Transport {
  readonly id = 'dump-band'
  readonly seen: Seen[] = []
  /** Every command written, and whether the band was in a transfer when it reached it. */
  readonly commands: { at: number; cmd: number; inTransfer: boolean }[] = []
  /** Called for each data frame before the client hears it. */
  onData: ((parsed: Parsed) => void) | null = null
  /**
   * Return true to hold a data notification back until deliverHeld(): one delivered late, as
   * iOS delivers them to a page it held back. The simulator sends each frame in a notification of its own.
   */
  hold: ((parsed: Parsed | null) => boolean) | null = null
  /** Called once a command has reached the band. */
  afterWrite: ((cmd: number) => void) | null = null
  readonly sim: SimTransport
  private readonly keepLink: boolean
  private readonly deframer = new Deframer('whoop5')
  private readonly overflowHandlers = new Set<(role: TransportRole, info: OverflowInfo) => void>()
  private readonly held: { handler: NotifyHandler; chunk: Uint8Array }[] = []

  constructor(sim: SimTransport, keepLink = false) {
    this.sim = sim
    this.keepLink = keepLink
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

  async connect() {
    if (this.keepLink && this.sim.connected) return
    await this.sim.connect()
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

  onDisconnect(handler: () => void) {
    return this.sim.onDisconnect(handler)
  }

  subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions) {
    return this.sim.subscribe(
      role,
      (chunk) => {
        if (role === 'data' && this.hold) {
          const decoded = decodeFrame('whoop5', chunk)
          if (this.hold(decoded.ok ? parseFrame(decoded.frame) : null)) {
            this.held.push({ handler, chunk })
            return
          }
        }
        if (role === 'data') this.observe(chunk)
        handler(chunk)
      },
      options,
    )
  }

  /** Hands every held notification to the client now, in order. */
  deliverHeld(): void {
    for (const { handler, chunk } of this.held.splice(0)) {
      this.observe(chunk)
      handler(chunk)
    }
  }

  onOverflow(handler: (role: TransportRole, info: OverflowInfo) => void) {
    this.overflowHandlers.add(handler)
    return () => {
      this.overflowHandlers.delete(handler)
    }
  }

  /** What beacio does when its queue for a characteristic overflowed. */
  overflow(role: TransportRole, info: OverflowInfo): void {
    for (const handler of [...this.overflowHandlers]) handler(role, info)
  }

  async write(role: TransportRole, bytes: Uint8Array, withResponse: boolean) {
    const decoded = decodeFrame('whoop5', bytes)
    const command = decoded.ok && decoded.frame.type === PacketType.COMMAND ? decoded.frame : null
    if (command) {
      const at = performance.now()
      this.commands.push({ at, cmd: command.cmd, inTransfer: this.sim.inTransfer })
      if (command.cmd === Cmd.SEND_HISTORICAL_DATA) this.seen.push({ at, what: 'send' })
      if (command.cmd === Cmd.ABORT_HISTORICAL_TRANSMITS) this.seen.push({ at, what: 'abort' })
      if (command.cmd === Cmd.HISTORICAL_DATA_RESULT) this.seen.push({ at, what: 'ack', token: bytesToHex(command.data.subarray(1, 9)) })
    }
    await this.sim.write(role, bytes, withResponse)
    if (command) this.afterWrite?.(command.cmd)
  }

  private observe(chunk: Uint8Array): void {
    for (const frame of this.deframer.push(chunk).frames) {
      const parsed = parseFrame(frame)
      const at = performance.now()
      if (parsed.kind === 'history') this.seen.push({ at, what: 'record' })
      if (parsed.kind === 'metadata' && parsed.meta === 'start') this.seen.push({ at, what: 'start' })
      if (parsed.kind === 'metadata' && parsed.meta === 'end') this.seen.push({ at, what: 'end', token: bytesToHex(parsed.token) })
      if (parsed.kind === 'metadata' && parsed.meta === 'complete') this.seen.push({ at, what: 'complete' })
      this.onData?.(parsed)
    }
  }

  count(what: Seen['what'], from = 0): number {
    return this.seen.slice(from).filter((s) => s.what === what).length
  }
}

interface Rig {
  sim: SimTransport
  band: Recorder
  client: BandClient
  log: BandLog
  progress: SyncProgress[]
  timings: BandTimings
}

const made: BandClient[] = []

function rig(r: number, simOptions: SimOptions = {}, options: { timings?: Partial<BandTimings>; keepLink?: boolean; owner?: BandOwnerGuard } = {}): Rig {
  const sim = new SimTransport({ now: () => T0, historySeconds: HISTORY_SECONDS, liveIntervalMs: 15, batchDelayMs: 0, endRepeatMs: r, ...simOptions })
  const band = new Recorder(sim, options.keepLink)
  const log = new BandLog({ persist: false })
  const timings = scaled(r, options.timings)
  const client = new BandClient({ now: () => T0, log, timings, recompute: async () => undefined, ...(options.owner ? { owner: options.owner } : {}) })
  const progress: SyncProgress[] = []
  client.on('sync', (p) => progress.push(p))
  made.push(client)
  return { sim, band, client, log, progress, timings }
}

function notes(log: BandLog): string {
  return log
    .entries()
    .map((e) => e.text)
    .join('\n')
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(2)
  }
}

/**
 * Every acknowledgement written from `from` on answers an end of batch the band sent in the
 * transfer the client asked for: after a HISTORY_START it heard, and the end just before it.
 * Returns the acknowledged tokens.
 */
function acksOfOwnTransfer(band: Recorder, from: number): string[] {
  const seen = band.seen.slice(from)
  const firstStart = seen.findIndex((s) => s.what === 'start')
  const tokens: string[] = []
  seen.forEach((s, i) => {
    if (s.what !== 'ack') return
    expect(firstStart, 'an acknowledgement before the transfer started').toBeGreaterThanOrEqual(0)
    expect(i, 'an acknowledgement before the transfer started').toBeGreaterThan(firstStart)
    // The end it answers: the newest end heard before it, inside a started batch.
    let end = -1
    for (let j = i - 1; j > firstStart; j--) {
      if (seen[j]?.what === 'end') {
        end = j
        break
      }
    }
    expect(end, 'an acknowledgement with no end of batch before it').toBeGreaterThan(firstStart)
    let start = -1
    for (let j = end - 1; j >= firstStart; j--) {
      if (seen[j]?.what === 'start') {
        start = j
        break
      }
    }
    expect(start, 'an acknowledged end without its start').toBeGreaterThanOrEqual(firstStart)
    expect(s.token).toBe(seen[end]?.token)
    tokens.push(s.token ?? '')
  })
  return tokens
}

async function historyChunks() {
  return (await db.rawChunks.toArray()).filter((c) => c.kind === 'history')
}

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const client of made.splice(0)) await client.disconnect()
})

describe('a download after a Trial download', () => {
  async function trialThenSync(r: number, gapMs: number): Promise<{ rig: Rig; result: SyncResult; from: number }> {
    const t = rig(r)
    expect(await t.client.connect(t.band)).toBe('ready')
    const trial = await t.client.syncNow({ dryRun: true })
    expect(trial.outcome).toBe('dry-run')
    expect(t.band.count('ack')).toBe(0)
    // The band keeps the batch and is still in that transfer: it sends the end again and leaves it 5 R after the first.
    const firstEnd = t.band.seen.find((s) => s.what === 'end')
    if (!firstEnd) throw new Error('the trial heard no end of batch')
    await sleep(Math.max(0, firstEnd.at + gapMs - performance.now()))
    const from = t.band.seen.length
    const result = await t.client.syncNow()
    return { rig: t, result, from }
  }

  it('2 s after it: waits for the band to leave the trial transfer, then downloads everything and acknowledges only its own batches', async () => {
    const r = 100
    const { rig: t, result, from } = await trialThenSync(r, (2000 * r) / BAND_R)
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    // It waited and said so while it did; a finished download then says only how much it brought in.
    expect(t.progress.some((p) => p.running && p.wait?.reason === 'band-busy' && p.wait.seconds >= 1)).toBe(true)
    expect(t.client.sync.waitedMs).toBeGreaterThan(0)
    expect(t.client.sync.wait).toBeNull()
    expect(result.message).toMatch(/^Downloaded \d+ minutes\.$/)
    // The trial's end was sent again during the wait and was never acknowledged.
    const firstStart = t.band.seen.findIndex((s, i) => i >= from && s.what === 'start')
    expect(t.band.seen.slice(from, firstStart).some((s) => s.what === 'end')).toBe(true)
    const tokens = acksOfOwnTransfer(t.band, from)
    expect(tokens).toHaveLength(BATCHES)
    expect(new Set(tokens).size).toBe(BATCHES)
    expect(notes(t.log)).toMatch(/arrived while no download was asking: the band is still in an earlier transfer; not acknowledged/)
    expect(t.sim.backlogSeconds).toBe(0)
  })

  it('12.4 s after it: still waits the last moment, then completes', async () => {
    const r = 160
    const { rig: t, result, from } = await trialThenSync(r, (12_400 * r) / BAND_R)
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(t.progress.some((p) => p.running && p.wait?.reason === 'band-busy')).toBe(true)
    // Nothing was asked before the band left the trial transfer (12.5 s after its first end).
    const firstEnd = t.band.seen.find((s) => s.what === 'end')
    const firstSend = t.band.seen.slice(from).find((s) => s.what === 'send')
    expect((firstSend?.at ?? 0) - (firstEnd?.at ?? 0)).toBeGreaterThanOrEqual((12_500 * r) / BAND_R)
    const tokens = acksOfOwnTransfer(t.band, from)
    expect(new Set(tokens).size).toBe(BATCHES)
    expect(t.sim.backlogSeconds).toBe(0)
  })

  it("acknowledges the trial's batch when the band serves it again, even after a late copy of its end arrived between the request and the start", async () => {
    const r = 100
    const t = rig(r)
    await t.client.connect(t.band)
    expect((await t.client.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    const trialToken = t.band.seen.find((s) => s.what === 'end')?.token
    expect(trialToken).toBeTruthy()
    // The trial's fifth and last copy of its end reaches the page late: right after the next
    // request, before the transfer that request starts (iOS delivered notifications seconds late).
    let copies = 1
    t.band.hold = (parsed) => {
      if (parsed?.kind !== 'metadata' || parsed.meta !== 'end' || bytesToHex(parsed.token) !== trialToken) return false
      copies += 1
      if (copies < 5) return false
      t.band.hold = null
      return true
    }
    t.band.afterWrite = (cmd) => {
      if (cmd === Cmd.SEND_HISTORICAL_DATA) t.band.deliverHeld()
    }
    await sleep((2000 * r) / BAND_R)
    const from = t.band.seen.length
    const result = await t.client.syncNow()

    expect(copies).toBe(5)
    // The band had left the trial's transfer when asked, and served the trial's batch again (same token) first.
    expect(t.sim.historyRequests.map((q) => q.started)).toEqual([true, true])
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(notes(t.log)).not.toMatch(/repeat of the end of batch [0-9a-f]+; already being handled/)
    const tokens = acksOfOwnTransfer(t.band, from)
    expect(tokens).toHaveLength(BATCHES)
    expect(new Set(tokens).size).toBe(BATCHES)
    expect(tokens[0]).toBe(trialToken)
    expect(t.sim.backlogSeconds).toBe(0)
  })
})

describe('nothing but acknowledgements and ABORT while the band is in a transfer', () => {
  const intoTransfer = (t: Rig, from = 0) => t.band.commands.slice(from).filter((c) => c.inTransfer && c.cmd !== Cmd.HISTORICAL_DATA_RESULT && c.cmd !== Cmd.ABORT_HISTORICAL_TRANSMITS)

  it('Disconnect right after a Trial download writes nothing into the transfer the trial left open', async () => {
    const t = rig(100)
    await t.client.connect(t.band)
    expect((await t.client.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    expect(t.sim.inTransfer).toBe(true)
    const from = t.band.commands.length
    await t.client.disconnect()
    expect(t.band.commands.slice(from)).toEqual([])
    expect(notes(t.log)).toMatch(/live heart rate left on: the band may still be in a history transfer, so nothing more is written/)
    expect(t.client.state).toBe('disconnected')
  })

  it('Disconnect in the middle of a download: the ABORT, then nothing more while the band is still in the transfer', async () => {
    const t = rig(100)
    await t.client.connect(t.band)
    let records = 0
    let stopping: Promise<void> | null = null
    // Disconnect is tapped while the second batch streams in.
    t.band.onData = (parsed) => {
      if (parsed.kind === 'history' && ++records === 70) stopping = t.client.disconnect()
    }
    await t.client.syncNow().catch(() => undefined)
    await stopping
    expect(records).toBeGreaterThanOrEqual(70)
    const abort = t.band.commands.findIndex((c) => c.cmd === Cmd.ABORT_HISTORICAL_TRANSMITS)
    expect(abort).toBeGreaterThan(0)
    expect(t.band.commands.slice(abort + 1).filter((c) => c.inTransfer)).toEqual([])
    expect(intoTransfer(t)).toEqual([])
  })

  it('a reconnect while the band may still be in the transfer the last link left open waits before its first command', async () => {
    const r = 100
    const t = rig(r)
    await t.client.connect(t.band)
    expect((await t.client.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    const firstEnd = t.band.seen.find((s) => s.what === 'end')
    if (!firstEnd) throw new Error('the trial heard no end of batch')
    // The link drops with the band still in the trial's transfer, and the page reconnects at once.
    t.sim.dropLink()
    await until(() => t.client.state === 'disconnected')
    const from = t.band.commands.length
    expect(await t.client.connect(t.band)).toBe('ready')
    const first = t.band.commands[from]
    if (!first) throw new Error('nothing was written after the reconnect')
    // Not even the hello until the band-busy time after the trial's first end has passed.
    expect(first.at - firstEnd.at).toBeGreaterThanOrEqual(t.timings.busyAfterEndMs - 5)
    expect(notes(t.log)).toMatch(/waiting \d+\.\d s before the first command: the band may still be in the transfer the last connection left open/)
    // And then a download works as usual.
    const result = await t.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(intoTransfer(t)).toEqual([])
  })
})

describe('a band still in an earlier transfer', () => {
  it('never acknowledges an end of batch from it that arrives during a new request, and does not sit out the idle watchdog', async () => {
    const r = 100
    const t = rig(r, {}, { keepLink: true })
    // An earlier page asked for history on this link and went away without confirming the batch.
    await t.sim.connect()
    await t.sim.write('commandWrite', startHistory('whoop5', 7).bytes, true)
    await until(() => t.sim.inTransfer)
    await sleep(10)
    // A fresh page on the same link: it has seen nothing of that transfer.
    expect(await t.client.connect(t.band)).toBe('ready')
    const began = performance.now()
    const result = await t.client.syncNow()
    const took = performance.now() - began

    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    const sends = t.band.seen.filter((s) => s.what === 'send')
    const firstStart = t.band.seen.findIndex((s) => s.what === 'start')
    // The first request was answered and ignored; the earlier transfer's end came during it.
    expect(t.sim.historyRequests[1]?.started).toBe(false)
    expect(t.band.seen.slice(0, firstStart).some((s) => s.what === 'end')).toBe(true)
    expect(t.band.seen.findIndex((s) => s.what === 'end')).toBeGreaterThan(t.band.seen.indexOf(sends[0] as Seen))
    const tokens = acksOfOwnTransfer(t.band, 0)
    expect(new Set(tokens).size).toBe(BATCHES)
    expect(notes(t.log)).toMatch(/keeping 1 frames without acknowledging: an end of batch arrived without its start/)
    expect(notes(t.log)).toMatch(/did not start a transfer within .* of request 1 of 3; it is still sending the end of an earlier batch/)
    // No 60 s silence: the watchdog for a running transfer never fired, and the whole download took a fraction of it.
    expect(notes(t.log)).not.toMatch(/nothing from the band for/)
    expect(took).toBeLessThan(t.timings.historyIdleMs)
    expect(sends.length).toBeLessThanOrEqual(3)
  })

  it('asks three times when the band answers and starts nothing, then says what it saw and nothing more', async () => {
    const r = 50
    const t = rig(r, { faults: { ignoreHistoryRequests: 3 } })
    await t.client.connect(t.band)
    const result = await t.client.syncNow()

    expect(result.outcome).toBe('no-start')
    expect(result.records).toBe(0)
    expect(t.sim.historyRequests.map((q) => q.started)).toEqual([false, false, false])
    const sends = t.band.seen.filter((s) => s.what === 'send')
    expect(sends).toHaveLength(3)
    // The last request falls after any earlier transfer would have ended.
    expect((sends[2]?.at ?? 0) - (sends[0]?.at ?? 0)).toBeGreaterThanOrEqual(t.timings.lastRequestAfterMs)
    expect(t.progress.some((p) => p.running && p.wait?.reason === 'no-start')).toBe(true)
    expect(t.progress.some((p) => p.running && p.requests === 3)).toBe(true)
    expect(t.band.count('ack')).toBe(0)
    expect(result.message).toBe(
      'Ember asked the band for its history 3 times. The band answered but did not start sending. About 11 minutes of recording are waiting on the band (an estimate). It may still be finishing an earlier transfer, or another app may be connected to it. Wait a minute and sync again. If it happens again, share the diagnostics log from this screen.',
    )
    expect(result.message).not.toMatch(/membership|subscription|firmware|official|update/i)
    expect(t.client.sync).toMatchObject({ running: false, outcome: 'no-start', wait: null })

    // The next sync works (the band was only busy).
    const again = await t.client.syncNow()
    expect(again.outcome).toBe('complete')
    expect(again.records).toBe(HISTORY_SECONDS)
  })
})

describe('a batch that arrived incomplete', () => {
  it('is kept but not acknowledged when a frame the band counted is missing, and is fetched again once the band has left the transfer', async () => {
    const r = 100
    const t = rig(r, { faults: { loseRecord: 5 } })
    await t.client.connect(t.band)
    const result = await t.client.syncNow()

    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(notes(t.log)).toMatch(/end of batch not acknowledged: 1 of the 56 frames the band counted did not arrive/)
    expect(notes(t.log)).toMatch(/stopping the transfer: a batch arrived incomplete or damaged; asking for it again once the band is ready/)
    const sends = t.band.seen.filter((s) => s.what === 'send')
    const firstEnd = t.band.seen.find((s) => s.what === 'end')
    // The second request waited until the band had left the first transfer.
    expect((sends[1]?.at ?? 0) - (firstEnd?.at ?? 0)).toBeGreaterThanOrEqual(t.timings.busyAfterEndMs)
    // Every batch acknowledged once, each in a transfer the client asked for; the damaged one only when it came again whole.
    const secondTransfer = t.band.seen.indexOf(sends[1] as Seen)
    expect(t.band.seen.slice(0, secondTransfer).some((s) => s.what === 'ack')).toBe(false)
    const tokens = acksOfOwnTransfer(t.band, secondTransfer)
    expect(tokens).toHaveLength(BATCHES)
    expect(new Set(tokens).size).toBe(BATCHES)
    expect(t.sim.backlogSeconds).toBe(0)
  })

  it('ends a Trial download after one request, as the Trial download row promises, and acknowledges nothing (D3)', async () => {
    const r = 100
    const t = rig(r, { faults: { loseRecord: 5 } })
    await t.client.connect(t.band)
    const started = performance.now()
    const result = await t.client.syncNow({ dryRun: true })
    const took = performance.now() - started

    expect(result.outcome).toBe('dry-run')
    expect(result.message).toMatch(/^Trial download: /)
    // One request, one batch kept (incomplete), nothing confirmed: the band still holds everything.
    expect(t.sim.historyRequests).toHaveLength(1)
    expect(t.band.count('send')).toBe(1)
    expect(t.band.count('ack')).toBe(0)
    expect(t.band.count('abort')).toBe(1)
    expect(notes(t.log)).toMatch(/end of batch not acknowledged: 1 of the 56 frames the band counted did not arrive/)
    expect(notes(t.log)).toMatch(/dry run: one batch received and stored \(it arrived incomplete\), nothing acknowledged/)
    expect((await historyChunks()).length).toBeGreaterThan(0)
    // No waiting for the band to leave the transfer and no second request: done within a few R.
    expect(took).toBeLessThan(5 * r)
    expect(t.client.state).toBe('ready')
    expect(t.sim.backlogSeconds).toBe(HISTORY_SECONDS)
  })

  it('is not acknowledged when the phone reports lost notifications during it', async () => {
    const r = 100
    const t = rig(r)
    let records = 0
    t.band.onData = (parsed) => {
      if (parsed.kind !== 'history') return
      records += 1
      if (records === 10) t.band.overflow('data', { lost: 1, capacity: 256 })
    }
    await t.client.connect(t.band)
    const result = await t.client.syncNow()

    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(notes(t.log)).toMatch(/data: the phone dropped 1 notifications before Ember could read them \(queue 256\)/)
    expect(notes(t.log)).toMatch(/end of batch not acknowledged: the phone dropped notifications during the batch/)
    const sends = t.band.seen.filter((s) => s.what === 'send')
    const secondTransfer = t.band.seen.indexOf(sends[1] as Seen)
    expect(secondTransfer).toBeGreaterThan(0)
    expect(t.band.seen.slice(0, secondTransfer).some((s) => s.what === 'ack')).toBe(false)
    expect(new Set(acksOfOwnTransfer(t.band, secondTransfer)).size).toBe(BATCHES)
  })

  it('counts a frame delivered twice once, keeps one copy, and acknowledges the batch', async () => {
    const r = 100
    const t = rig(r, { faults: { repeatRecord: 7 } })
    await t.client.connect(t.band)
    const result = await t.client.syncNow()

    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(HISTORY_SECONDS)
    expect(notes(t.log)).toMatch(/batch: 1 exact repeats of frames already received were left out/)
    expect(notes(t.log)).not.toMatch(/not acknowledged/)
    expect(t.band.count('send')).toBe(1)
    const tokens = acksOfOwnTransfer(t.band, 0)
    expect(tokens).toHaveLength(BATCHES)
    // The first batch as stored: its start, 56 records and its end; the repeat left out.
    const first = (await historyChunks()).sort((a, b) => (a.id ?? 0) - (b.id ?? 0))[0]
    expect(first?.frames).toBe(58)
    expect(store.decodeChunk(first ?? { bytes: new Uint8Array() }).records).toBe(56)
  })
})

describe('the band taken by another tab in the middle of a download', () => {
  it('writes nothing more to the band and keeps nothing that arrived after it lost the band', async () => {
    const r = 100
    let owned = true
    const owner: BandOwnerGuard = { owns: () => owned, confirm: () => owned }
    const t = rig(r, {}, { owner })
    let records = 0
    let writesAtSteal = -1
    let recordsBeforeSteal = 0
    t.band.onData = (parsed) => {
      if (parsed.kind !== 'history') return
      records += 1
      if (records !== 60) return
      // Another tab takes the band: from now on this page is not the owner, and is told so a moment later.
      owned = false
      writesAtSteal = t.sim.writes.length
      recordsBeforeSteal = records - 1
      setTimeout(() => t.client.release('handed-over'), 0)
    }
    await t.client.connect(t.band)
    const result = await t.client.syncNow()
    await sleep(50)

    expect(result.outcome).toBe('handed-over')
    expect(result.message).toMatch(/^Another Ember tab took over the band, so this download stopped/)
    expect(writesAtSteal).toBeGreaterThan(0)
    expect(t.sim.writes.length).toBe(writesAtSteal)
    // The first batch was confirmed before; the second never was.
    expect(t.band.count('ack')).toBe(1)
    // Stored history holds what arrived before the steal and nothing after it.
    const stored = (await historyChunks()).reduce((sum, chunk) => sum + store.decodeChunk(chunk).records, 0)
    expect(stored).toBe(recordsBeforeSteal)
  })
})

describe('the live heart-rate keep-alive', () => {
  const keepAlives = (t: Rig, from: number) => t.sim.writes.slice(from).filter((w) => w.cmd === Cmd.TOGGLE_REALTIME_HR).length

  it('is sent only while something on a visible page shows live heart rate, and no more often than keepAliveMs', async () => {
    const t = rig(100, {}, { timings: { keepAliveMs: 40 } })
    await t.client.connect(t.band)
    let from = t.sim.writes.length
    const began = performance.now()
    await sleep(170)
    const sent = keepAlives(t, from)
    expect(sent).toBeGreaterThanOrEqual(2)
    expect(sent).toBeLessThanOrEqual(Math.floor((performance.now() - began) / 40) + 1)
    expect(notes(t.log)).toMatch(/keep-alive: live heart rate re-armed at most every/)

    t.client.setLiveWanted(false)
    await sleep(60)
    from = t.sim.writes.length
    await sleep(170)
    expect(keepAlives(t, from)).toBe(0)
    expect(notes(t.log)).toMatch(/keep-alive: not sent: nothing on a visible screen shows live heart rate/)
  })

  it('is not sent while the standard heart-rate service delivers beats', async () => {
    const t = rig(100, { hrBroadcast: true }, { timings: { keepAliveMs: 40 } })
    await t.client.connect(t.band)
    const from = t.sim.writes.length
    await sleep(170)
    expect(keepAlives(t, from)).toBe(0)
    expect(notes(t.log)).toMatch(/keep-alive: not sent: the standard heart-rate service is delivering beats/)
  })

  it('is not sent while the band is still in a transfer, and resumes once it has left it', async () => {
    const r = 100
    const t = rig(r, {}, { timings: { keepAliveMs: 40 } })
    await t.client.connect(t.band)
    expect((await t.client.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    const firstEnd = t.band.seen.find((s) => s.what === 'end')
    const from = t.sim.writes.length
    // Until the band has left the trial transfer (5 R after its first end, the client waits 5.6 R): nothing.
    await sleep(Math.max(0, (firstEnd?.at ?? 0) + 4.5 * r - performance.now()))
    expect(keepAlives(t, from)).toBe(0)
    expect(notes(t.log)).toMatch(/keep-alive: not sent: the band is busy with a history transfer/)
    await until(() => keepAlives(t, from) > 0, 3000)
    expect(t.sim.inTransfer).toBe(false)
  })

  it('is refused by a hand-sent command too while the band is in a transfer', async () => {
    const t = rig(100)
    await t.client.connect(t.band)
    expect((await t.client.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    await expect(t.client.sendCommand(Cmd.GET_BATTERY_LEVEL)).rejects.toThrow(/no command may be sent while the band is still in a history transfer/)
  })
})
