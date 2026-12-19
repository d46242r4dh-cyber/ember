/**
 * Ember pages that share one link to the band, as every tab of an iPhone does (PROTOCOL.md 6.1).
 * A page that takes the band from a page that stopped in the middle of a download, or opens
 * while the band is still in a transfer another page left open, writes nothing but
 * acknowledgements and ABORT into that transfer (PROTOCOL.md 5.3). The pages share the band-busy
 * board, which is localStorage in a browser and a Map here. Synthetic only: the simulator, with
 * the client's timings scaled to an end-repeat interval R (2.5 s on the owner's band).
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { bytesToHex } from './bytes'
import { BAND_STILL_BUSY, BandClient, DEFAULT_TIMINGS, storageBusyBoard } from './client'
import type { BandBusyBoard, BandTimings } from './client'
import { Cmd, PacketType } from './constants'
import { Deframer, decodeFrame } from './framing'
import { BandLog } from './log'
import { parseFrame } from './parse'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import * as store from './store'
import type { NotifyHandler, SubscribeOptions, Transport, TransportRole } from './transport'

const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
/** The band's end-of-batch repeat interval on the owner's WHOOP 5.0. */
const BAND_R = 2500
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The client's constants (DEFAULT_TIMINGS) at the pace of a band whose repeat interval is `r` ms. */
function scaled(r: number): BandTimings {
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
  }
}

/** localStorage as every tab of one browser sees it. */
function sharedStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const items = new Map<string, string>()
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value)
    },
    removeItem: (key) => {
      items.delete(key)
    },
  }
}

/**
 * What one page sees of the band that all pages share: closing the page leaves the link up, so
 * the band stays in whatever transfer it is in. A suspended page writes nothing (its writes wait
 * for ever) and hears nothing.
 */
class Port implements Transport {
  readonly id = 'shared-band'
  /** Every command that reached the band from this page, and whether the band was in a transfer then. */
  readonly commands: { at: number; cmd: number; inTransfer: boolean; token?: string }[] = []
  /** History END tokens this page heard. */
  readonly ends: string[] = []
  suspended = false
  /** Called before a command is written (it may suspend the page). */
  beforeWrite: ((cmd: number) => void) | null = null
  /** How long a command takes to reach the band (a slow write on an iPhone); none by default. */
  delay: ((cmd: number) => number) | null = null
  private readonly deframer = new Deframer('whoop5')

  constructor(readonly sim: SimTransport) {}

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
    if (!this.sim.connected) await this.sim.connect()
  }

  async disconnect() {
    // The link belongs to the browser, not to this page.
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
        if (this.suspended) return
        if (role === 'data') {
          for (const frame of this.deframer.push(chunk).frames) {
            const parsed = parseFrame(frame)
            if (parsed.kind === 'metadata' && parsed.meta === 'end') this.ends.push(bytesToHex(parsed.token))
          }
        }
        handler(chunk)
      },
      options,
    )
  }

  async write(role: TransportRole, bytes: Uint8Array, withResponse: boolean) {
    const decoded = decodeFrame('whoop5', bytes)
    const command = decoded.ok && decoded.frame.type === PacketType.COMMAND ? decoded.frame : null
    if (command) this.beforeWrite?.(command.cmd)
    if (this.suspended) await new Promise(() => undefined)
    const delay = command ? (this.delay?.(command.cmd) ?? 0) : 0
    if (delay > 0) await sleep(delay)
    if (command) {
      const token = command.cmd === Cmd.HISTORICAL_DATA_RESULT ? bytesToHex(command.data.subarray(1, 9)) : undefined
      this.commands.push({ at: performance.now(), cmd: command.cmd, inTransfer: this.sim.inTransfer, token })
    }
    await this.sim.write(role, bytes, withResponse)
  }
}

/** A command that reached the band in a transfer, other than an acknowledgement or ABORT: never allowed. */
const intoTransfer = (c: { cmd: number; inTransfer: boolean }) => c.inTransfer && c.cmd !== Cmd.HISTORICAL_DATA_RESULT && c.cmd !== Cmd.ABORT_HISTORICAL_TRANSMITS

/** Storage that records when each history batch was durably written, by the END tokens it holds. */
function spyStorage() {
  const stored: { at: number; tokens: string[] }[] = []
  const storage = {
    saveDevice: store.saveDevice,
    loadHistoryTail: store.loadHistoryTail,
    pruneRawChunks: store.pruneRawChunks,
    noteClockOffset: store.noteClockOffset,
    writeRawChunk: async (...args: Parameters<typeof store.writeRawChunk>) => {
      const id = await store.writeRawChunk(...args)
      if (args[1] === 'history') {
        const tokens: string[] = []
        for (const bytes of args[2]) {
          const d = decodeFrame('whoop5', bytes)
          if (!d.ok) continue
          const p = parseFrame(d.frame)
          if (p.kind === 'metadata' && p.meta === 'end') tokens.push(bytesToHex(p.token))
        }
        stored.push({ at: performance.now(), tokens })
      }
      return id
    },
  }
  return { storage, stored }
}

/** Every acknowledgement confirms a batch already stored. */
function expectStoredBeforeAck(port: Port, stored: { at: number; tokens: string[] }[]): void {
  for (const ack of port.commands.filter((c) => c.cmd === Cmd.HISTORICAL_DATA_RESULT)) {
    expect(stored.some((s) => s.tokens.includes(ack.token ?? '') && s.at <= ack.at), `acknowledgement ${ack.token} before its batch was stored`).toBe(true)
  }
}

const made: BandClient[] = []

/** One Ember page: its own client, log and storage spy, and the board it shares with the others (or none). */
function page(r: number, board: BandBusyBoard | null) {
  const log = new BandLog({ persist: false })
  const { storage, stored } = spyStorage()
  const timings = scaled(r)
  const c = new BandClient({ now: () => T0, log, timings, recompute: async () => undefined, storage, busyBoard: board })
  made.push(c)
  return { c, log, stored, timings }
}

function sim(r: number, options: SimOptions = {}) {
  return new SimTransport({ now: () => T0, historySeconds: 600, liveIntervalMs: 15, batchDelayMs: 0, endRepeatMs: r, ...options })
}

function notes(log: BandLog): string {
  return log
    .entries()
    .map((e) => e.text)
    .join('\n')
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(2)
  }
}

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) c.release('page-closing')
  await sleep(20)
})

describe('the band-busy board', () => {
  it('keeps the latest time any page wrote, per band, until the band says it is complete', () => {
    let now = 1000
    const board = storageBusyBoard(sharedStorage(), () => now)
    expect(board.left('band-1')).toBe(0)
    board.extend('band-1', 15_000)
    // A shorter time written later does not shorten it.
    board.extend('band-1', 4000)
    expect(board.left('band-1')).toBe(15_000)
    expect(board.left('band-2')).toBe(0)
    now += 10_000
    expect(board.left('band-1')).toBe(5000)
    board.extend('band-1', 14_000)
    expect(board.left('band-1')).toBe(14_000)
    board.clear('band-1')
    expect(board.left('band-1')).toBe(0)
    now += 60_000
    board.extend('band-1', 1000)
    now += 2000
    expect(board.left('band-1')).toBe(0)
  })

  it('leaves the built-in simulator off the board: each page has its own, and a new one is never in a transfer', async () => {
    const r = 100
    const band = sim(r)
    const board = storageBusyBoard(sharedStorage())
    const t = page(r, board)
    expect(await t.c.connect(band)).toBe('ready')
    expect((await t.c.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    expect(band.inTransfer).toBe(true)
    expect(board.left(band.id)).toBe(0)
  })

  it('never throws, whatever the storage does', () => {
    const broken = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {
        throw new Error('SecurityError')
      },
    }
    const board = storageBusyBoard(broken)
    expect(() => board.extend('band-1', 1000)).not.toThrow()
    expect(board.left('band-1')).toBe(0)
    expect(() => board.clear('band-1')).not.toThrow()
    const garbage = storageBusyBoard({ getItem: () => 'not a number', setItem: () => undefined, removeItem: () => undefined })
    expect(garbage.left('band-1')).toBe(0)
  })
})

describe('pages that share one link to the band (D1, IPH-2)', () => {
  it('a page that takes the band from a page suspended in the middle of a download writes nothing into that transfer, then downloads the rest', async () => {
    const r = 120
    const band = sim(r)
    const board = storageBusyBoard(sharedStorage())
    const a = page(r, board)
    const pa = new Port(band)
    expect(await a.c.connect(pa)).toBe('ready')
    // After two acknowledged batches iOS suspends the page: its third acknowledgement never goes out.
    let acks = 0
    pa.beforeWrite = (cmd) => {
      if (cmd === Cmd.HISTORICAL_DATA_RESULT && ++acks > 2) pa.suspended = true
    }
    void a.c.syncNow()
    await until(() => pa.suspended)
    expect(band.inTransfer).toBe(true)
    // The next page took the band (the suspended page could not answer) and connects over the same
    // link at once, as its automatic reconnect does: here just after one of the band's re-sent ends.
    const b = page(r, board)
    const pb = new Port(band)
    await sleep(r / 2)
    expect(band.inTransfer).toBe(true)
    expect(await b.c.connect(pb)).toBe('ready')
    expect(pb.commands.filter(intoTransfer)).toEqual([])
    expect(notes(b.log)).toMatch(/waiting \d+\.\d s before the first command: this tab or another Ember tab may have left the band in a history transfer/)
    // It waited for the band, not for ever: no longer than one transfer's worth.
    const result = await b.c.syncNow()
    expect(result.outcome).toBe('complete')
    expect(pb.commands.filter(intoTransfer)).toEqual([])
    expectStoredBeforeAck(pb, b.stored)
    expectStoredBeforeAck(pa, a.stored)
    expect(band.backlogSeconds).toBe(0)
  })

  it('a page that opens while the band is still in the transfer of another page’s Trial download waits before its hello', async () => {
    const r = 150
    const band = sim(r)
    const board = storageBusyBoard(sharedStorage())
    const o = page(r, board)
    const po = new Port(band)
    expect(await o.c.connect(po)).toBe('ready')
    expect((await o.c.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    expect(band.inTransfer).toBe(true)
    // That page is closed; the band goes on sending the unconfirmed end of batch.
    o.c.release('page-closing')
    const heard = po.ends.length
    await until(() => po.ends.length > heard)
    const t = page(r, board)
    const pt = new Port(band)
    expect(await t.c.connect(pt)).toBe('ready')
    expect(pt.commands.filter(intoTransfer)).toEqual([])
    expect(pt.commands.length).toBeGreaterThan(0)
    expect(notes(t.log)).toMatch(/waiting \d+\.\d s before the first command: this tab or another Ember tab may have left the band in a history transfer/)
    // The trial left the band everything: the next download gets all of it.
    const result = await t.c.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.records).toBe(600)
    expectStoredBeforeAck(pt, t.stored)
  })

  it('waits before every command of the handshake, not only the hello, once it hears that the band is in a transfer', async () => {
    const r = 150
    const band = sim(r)
    // No board (a browser without storage): nothing tells this page about the other page's transfer before its hello.
    const o = page(r, null)
    const po = new Port(band)
    expect(await o.c.connect(po)).toBe('ready')
    expect((await o.c.syncNow({ dryRun: true })).outcome).toBe('dry-run')
    o.c.release('page-closing')
    const heard = po.ends.length
    await until(() => po.ends.length > heard)
    // The hello takes 1.5 R to reach the band, as a write on an iPhone can: meanwhile the band sends its end again.
    const t = page(r, null)
    const pt = new Port(band)
    pt.delay = (cmd) => (cmd === Cmd.GET_HELLO ? 1.5 * r : 0)
    expect(await t.c.connect(pt)).toBe('ready')
    // Only the hello, which nothing could have held back, reached the band inside the transfer.
    expect(pt.commands.filter(intoTransfer).map((c) => c.cmd)).toEqual([Cmd.GET_HELLO])
    expect(pt.commands.length).toBeGreaterThan(3)
    expect(notes(t.log)).toMatch(/waiting \d+\.\d s before the next command: the band is still in a history transfer/)
  })

  it('tells the other pages while the band may be in a transfer, and stops once the band says it is complete', async () => {
    const r = 100
    const band = sim(r)
    const board = storageBusyBoard(sharedStorage())
    const t = page(r, board)
    const pt = new Port(band)
    expect(await t.c.connect(pt)).toBe('ready')
    expect(board.left(pt.id)).toBe(0)
    const left: number[] = []
    pt.beforeWrite = (cmd) => {
      if (cmd === Cmd.HISTORICAL_DATA_RESULT) left.push(board.left(pt.id))
    }
    const result = await t.c.syncNow()
    expect(result.outcome).toBe('complete')
    // While the band sent batches, another page would have waited; once it said it was complete, none waits.
    expect(left.length).toBeGreaterThan(5)
    expect(left.every((ms) => ms > 0 && ms <= t.timings.busyAfterStartMs)).toBe(true)
    expect(board.left(pt.id)).toBe(0)
  })
})

describe('a band that stays busy (D2, IPH-3)', () => {
  it('says how long the greeting waits, and gives up calmly, without a write, after twice the longest band-busy time', async () => {
    const r = 100
    const band = sim(r)
    // Another page (or app) keeps writing that the band is busy: the board never runs out.
    const board: BandBusyBoard = { left: () => 60_000, extend: () => undefined, clear: () => undefined }
    const t = page(r, board)
    const pt = new Port(band)
    const waits: number[] = []
    t.c.on('state', () => {
      const wait = t.c.handshakeWait
      if (wait) waits.push(wait.seconds)
    })
    const started = performance.now()
    expect(await t.c.connect(pt)).toBe('disconnected')
    const took = performance.now() - started
    const longest = Math.max(t.timings.busyAfterEndMs, t.timings.busyAfterStartMs, t.timings.busyAfterRequestMs)
    expect(took).toBeGreaterThanOrEqual(2 * longest - 50)
    expect(took).toBeLessThan(2 * longest + 1500)
    expect(t.c.error).toBe(BAND_STILL_BUSY)
    expect(pt.commands).toEqual([])
    // The screen was told, and is told again when the wait is over.
    expect(waits.length).toBeGreaterThan(0)
    expect(waits.every((s) => s >= 1)).toBe(true)
    expect(t.c.handshakeWait).toBeNull()
    expect(notes(t.log)).toMatch(/handshake stopped without writing anything more: .*the band was still in a history transfer after \d+\.\d s of waiting/)
  })

  it('a band that leaves its transfer in time is greeted, and the wait is cleared for the screen', async () => {
    const r = 100
    const band = sim(r)
    const board = storageBusyBoard(sharedStorage())
    const t = page(r, board)
    const pt = new Port(band)
    board.extend(pt.id, 450)
    const waits: number[] = []
    t.c.on('state', () => {
      const wait = t.c.handshakeWait
      if (wait) waits.push(wait.seconds)
    })
    const started = performance.now()
    expect(await t.c.connect(pt)).toBe('ready')
    expect(performance.now() - started).toBeGreaterThanOrEqual(400)
    expect(waits).toContain(1)
    expect(t.c.handshakeWait).toBeNull()
  })
})
