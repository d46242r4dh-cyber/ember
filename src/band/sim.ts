/**
 * A simulated WHOOP 5.0 behind the Transport interface: it answers the handshake, streams
 * live heart rate once a second, reports its battery and serves stored history in batches,
 * all through real frames built with the core's encoders, so the client parses them exactly
 * as it would a band's. It powers the demo mode and the tests, and can be told to misbehave.
 *
 * Nothing here was learned from a real band beyond what PROTOCOL.md records; the simulator
 * follows that document, it does not prove it.
 */
import type { BandGeneration } from '@/lib/types'
import { viewOf } from './bytes'
import { Cmd, EventId, MetadataType, PacketType, ResultCode } from './constants'
import type { WhoopGeneration } from './constants'
import { decodeFrame, encodeFrame, wrapInner } from './framing'
import { SIM_DEVICE_ID, TransportError, mapGattError, stepName } from './transport'
import type { NotifyHandler, SubscribeOptions, Transport, TransportRole } from './transport'

/** Ways the simulated band can misbehave. Each numbered fault fires once and then clears itself. */
export interface SimFaults {
  /** The first write is refused as an unpaired link would refuse it (the bonding wall). */
  refuseBond?: boolean
  /** The band accepts the hello and never answers anything. */
  silent?: boolean
  /** Drop the link after this many history records of the current connection were sent. */
  dropLinkAfterRecords?: number
  /** Damage the history record with this number (counted from 1 per connection) on the air. */
  corruptRecord?: number
  /** Stop sending in the middle of a batch after this many records; the link stays up. */
  stallAfterRecords?: number
  /** Send packets the decoder does not know: a raw type-43 packet and a version-24 history record. */
  unknownFrames?: boolean
  /** Reject this many acknowledgement writes. */
  failAckWrites?: number
  /** Answer this many SEND_HISTORICAL_DATA with success and start nothing, as a band busy elsewhere does. */
  ignoreHistoryRequests?: number
  /** Lose the history record with this number (counted from 1 per connection) on the air: counted in packetCount, never delivered. */
  loseRecord?: number
  /** Deliver the history record with this number (counted from 1 per connection) twice, byte for byte. */
  repeatRecord?: number
  /** Leave this many alarm and buzz commands (66, 67, 69, 19) unanswered. */
  alarmSilent?: number
  /** Refuse the next SET_ALARM_TIME with this detail code (10: time not later than the clock; 11: bad slot), once. */
  alarmRefuse?: number
  /** Refuse every alarm whose buzz lasts longer than 30 s with detail 4, as a band that only takes the official app's record would. */
  alarmShortOnly?: boolean
  /** What the next GET_ALARM_TIME reports instead of the stored alarm: another time, or an empty slot. Once. */
  alarmReadBack?: 'other-time' | 'empty'
  /** Drop the link when the next alarm or buzz command arrives, before answering it. */
  dropLinkOnAlarm?: boolean
  /** The test buzz answers PENDING and starts, but its final reply never comes. Once. */
  buzzNoFinal?: boolean
}

export interface SimOptions {
  /** Clock, epoch ms. */
  now?: () => number
  /** How much history the band holds when created, in seconds. Default: two days. */
  historySeconds?: number
  /** Records per batch; a real WHOOP 5.0 sends about 56 (PROTOCOL.md 5.3). */
  recordsPerBatch?: number
  /** Time between live heart-rate packets. */
  liveIntervalMs?: number
  /** Pause between history batches, so a demo download can be watched. */
  batchDelayMs?: number
  /**
   * How often an unacknowledged end of batch is sent again (2.5 s on a WHOOP 5.0). The band sends
   * it four more times and leaves the transfer one interval after the last (PROTOCOL.md 5.5).
   */
  endRepeatMs?: number
  /** Console lines the band mixes into each batch on the data characteristic (counted in packetCount, as on a real band). Default 0. */
  consoleLinesPerBatch?: number
  seed?: number
  batteryPct?: number
  /** Band clock minus true time, in seconds, until SET_CLOCK corrects it. */
  clockErrorSeconds?: number
  /** The sub-second count (1/32768 s) GET_CLOCK reports on top of that, until SET_CLOCK zeroes it. Default 0. */
  clockSubsec?: number
  /** Whether the standard heart-rate broadcast (0x2A37) is switched on. Off on the simulated band by default. */
  hrBroadcast?: boolean
  /** How long the test buzz runs before its final reply, ms (about 1.2 s on a real band). */
  buzzMs?: number
  /**
   * True time (epoch ms) from which the band recorded nothing, as when it ran flat: its history
   * ends there and the data range's newest page is from then. Default: it records until now.
   */
  stoppedRecordingAt?: number
  faults?: SimFaults
}

/** What one write to the simulated band was, for tests and spies. */
export interface SimWrite {
  role: TransportRole
  bytes: Uint8Array
  /** Opcode when the bytes were a valid command frame, otherwise -1. */
  cmd: number
  seq: number
}

const WIRE: WhoopGeneration = 'whoop5'
const SERIAL = '5AGSIM0001'
const FIRMWARE: readonly [number, number, number, number] = [50, 42, 1, 0]
/** Largest notification with the MTU of 247 a real band negotiates (PROTOCOL.md 2.4). */
const NOTIFY_BYTES = 244
const CAPACITY_PAGES = 131072
/** A WHOOP 5.0 fills a 4096-byte page about every 14 s (PROTOCOL.md 5.7). */
const SECONDS_PER_PAGE = 14
const INDEX_BASE = 1_700_000_000

// ---------------------------------------------------------------- the simulated person

function hash(n: number, seed: number): number {
  let x = (Math.imul(n | 0, 0x9e3779b1) ^ Math.imul((seed + 1) | 0, 0x85ebca6b)) >>> 0
  x ^= x >>> 15
  x = Math.imul(x, 0x2c1b3c6d) >>> 0
  x ^= x >>> 12
  x = Math.imul(x, 0x297a2d39) >>> 0
  x ^= x >>> 15
  return (x >>> 0) / 4294967296
}

/** Smooth noise in -1..1 that changes over about `period` seconds. */
function smooth(t: number, period: number, seed: number): number {
  const x = t / period
  const i = Math.floor(x)
  const f = x - i
  const u = f * f * (3 - 2 * f)
  return (hash(i, seed) * (1 - u) + hash(i + 1, seed) * u) * 2 - 1
}

/** Roughly normal, mean 0, standard deviation 1: the sum of three uniform draws. */
function bell(n: number, seed: number): number {
  return (hash(n, seed) + hash(n, seed + 7) + hash(n, seed + 13) - 1.5) * 2
}

export interface SimSecond {
  /** Heart rate the band reports; 0 when it has no reading. */
  hr: number
  rr: number[]
  accel: [number, number, number]
  worn: boolean
  /** 0 still, 1 walking, 2 running. */
  activity: number
  asleep: boolean
}

/**
 * The simulated band's running step count: about 7,100 steps spread over the hours awake, and 150
 * a minute during the workout, wrapping like the real one. A pure function of the time, so a
 * record that is sent twice is identical both times.
 */
export function simulatedStepCount(unix: number, workoutDay: number): number {
  const date = new Date(unix * 1000)
  const second = date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds()
  const day = Math.floor((unix - date.getTimezoneOffset() * 60) / 86400)
  const awake = Math.min(59_400, Math.max(0, second - 24_300))
  const training = day > workoutDay ? 3000 : day === workoutDay ? Math.min(3000, Math.max(0, second - 63_000)) : 0
  return Math.floor((day * 59_400 + awake) * 0.12 + training * 2.5) & 0xffff
}

/**
 * The simulated wearer at one second: asleep from 23:15 to 06:45 local time with a low, slowly
 * moving heart rate and a still wrist; awake at 60 to 85 bpm; one 50-minute workout on
 * `workoutDay` at 17:30; the band off the wrist for a shower every morning and for a
 * half-hour charge on even days. A pure function of the time, so a batch that is sent twice
 * is identical both times.
 */
export function simulatedSecond(unix: number, seed: number, workoutDay: number): SimSecond {
  const date = new Date(unix * 1000)
  const hour = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600
  const day = Math.floor((unix - date.getTimezoneOffset() * 60) / 86400)
  const asleep = hour >= 23.25 || hour < 6.75
  const shower = hour >= 7.2 && hour < 7.45
  const charging = day % 2 === 0 && hour >= 13 && hour < 13.5
  const workout = day === workoutDay && hour >= 17.5 && hour < 18.34
  const worn = !(shower || charging)
  const slow = smooth(unix, 240, seed)
  const fast = smooth(unix, 17, seed + 3)

  let hr: number
  let rrSd: number
  let shake: number
  let activity = 0
  if (asleep) {
    const progress = ((hour + 24 - 23.25) % 24) / 7.5
    hr = 56 - 6 * Math.sin(Math.PI * Math.min(1, progress)) + 3 * slow + fast
    rrSd = 32
    shake = 0.002
  } else if (workout) {
    const progress = (hour - 17.5) / 0.84
    const effort = progress < 0.15 ? progress / 0.15 : progress > 0.9 ? (1 - progress) / 0.1 : 1
    hr = 98 + 54 * effort + 10 * slow * effort + 3 * fast
    rrSd = 6
    shake = 0.25
    activity = effort > 0.5 ? 2 : 1
  } else {
    const busy = Math.max(0, smooth(unix, 900, seed + 5))
    hr = 70 + 9 * slow + 3 * fast + 12 * busy
    rrSd = 18
    shake = 0.02 + 0.06 * busy
    activity = busy > 0.6 ? 1 : 0
  }
  hr = Math.round(Math.min(185, Math.max(42, hr)))

  // Beats ending in this second: on average hr / 60 of them.
  const perSecond = hr / 60
  const beats = Math.min(4, Math.max(0, Math.floor((unix + 1) * perSecond) - Math.floor(unix * perSecond)))
  const rr: number[] = []
  for (let k = 0; k < beats; k++) {
    rr.push(Math.round(Math.min(2000, Math.max(300, 60000 / hr + rrSd * bell(unix * 4 + k, seed + 21)))))
  }

  // Gravity: a posture held for about forty minutes asleep and ten awake, plus movement.
  const posture = Math.floor(unix / (asleep ? 2400 : 600))
  const tilt = worn ? hash(posture, seed + 31) * Math.PI : 0
  const turn = worn ? hash(posture, seed + 37) * 2 * Math.PI : 0
  const still = worn ? shake : 0.001
  const accel: [number, number, number] = [
    Math.sin(tilt) * Math.cos(turn) + still * bell(unix, seed + 41),
    Math.sin(tilt) * Math.sin(turn) + still * bell(unix, seed + 43),
    Math.cos(tilt) + still * bell(unix, seed + 47),
  ]

  if (!worn) {
    // A band takes a few seconds to notice it left the wrist and reports ghost beats meanwhile.
    const sinceOff = shower ? (hour - 7.2) * 3600 : (hour - 13) * 3600
    return { hr: sinceOff < 20 ? 61 : 0, rr: [], accel, worn: false, activity: 0, asleep: false }
  }
  return { hr, rr, accel, worn, activity, asleep }
}

// ---------------------------------------------------------------- frame builders

function fromBand(type: number, seq: number, third: number, data: readonly number[] | Uint8Array): Uint8Array {
  return encodeFrame(WIRE, { type, seq: seq & 0xff, cmd: third & 0xff, data }, { direction: 'fromBand' })
}

function u32(value: number): number[] {
  const v = value >>> 0
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]
}

function u16(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff]
}

/** A version-18 history record (PROTOCOL.md 4.4): 112 inner bytes, 124 on the wire. */
function summaryRecord(unix: number, second: SimSecond, stepCount: number): Uint8Array {
  const inner = new Uint8Array(112)
  const view = viewOf(inner)
  inner[0] = PacketType.HISTORICAL_DATA
  inner[1] = 18
  view.setUint32(3, unix - INDEX_BASE, true)
  view.setUint32(7, unix, true)
  inner[14] = second.hr
  inner[15] = second.rr.length
  second.rr.forEach((value, i) => view.setUint16(16 + 2 * i, value, true))
  inner[25] = second.worn ? 0x00 : 0x10
  inner[29] = second.hr
  view.setFloat32(33, second.activity * 0.2, true)
  view.setFloat32(37, second.accel[0], true)
  view.setFloat32(41, second.accel[1], true)
  view.setFloat32(45, second.accel[2], true)
  view.setUint16(49, stepCount, true)
  inner[55] = second.activity
  view.setInt16(61, 301, true)
  view.setInt16(63, 305, true)
  view.setUint16(65, second.worn ? 3350 : 2400, true)
  inner[73] = (second.asleep ? 2 : second.activity === 0 ? 1 : 0) << 4
  inner[98] = second.worn ? 120 : 0
  inner[99] = second.worn ? 118 : 0
  inner[100] = second.worn ? 40 : 128
  inner[101] = second.worn ? 38 : 128
  return wrapInner(WIRE, inner, { direction: 'fromBand' })
}

/** A history record of a version the decoder does not know. */
function strangeRecord(unix: number): Uint8Array {
  const inner = new Uint8Array(40)
  const view = viewOf(inner)
  inner[0] = PacketType.HISTORICAL_DATA
  inner[1] = 24
  // Its own counter range, so it is not taken for a repeat of the summary record of the same second.
  view.setUint32(3, ((unix - INDEX_BASE) | 0x80000000) >>> 0, true)
  view.setUint32(7, unix, true)
  for (let i = 13; i < inner.length; i++) inner[i] = (i * 37) & 0xff
  return wrapInner(WIRE, inner, { direction: 'fromBand' })
}

function pageOf(unix: number): number {
  return Math.floor(unix / SECONDS_PER_PAGE) % CAPACITY_PAGES
}

type Action = { kind: 'notify'; role: TransportRole; chunk: Uint8Array } | { kind: 'drop' }

/** Times the band sends an unacknowledged end of batch again before it gives up (PROTOCOL.md 5.5). */
export const SIM_END_REPEATS = 4

interface OpenBatch {
  token: Uint8Array
  /** First second after the batch: where the trim pointer goes once it is acknowledged. */
  next: number
  /** Frames strictly between HISTORY_START and HISTORY_END, the band's packetCount. */
  count: number
  repeats: number
  /** Events the band kept while no one listened, sent in this batch; let go of when it is acknowledged. */
  kept: Uint8Array[]
}

/** The alarm record's bytes after the wake time (PROTOCOL.md 3.11) for a buzz of up to `seconds`, as GET_ALARM_TIME reports them. */
function alarmTail(seconds: number): number[] {
  return [0x00, 0x00, 0x2f, 0x98, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, seconds, 0x00]
}
/** Offset of the duration byte in the alarm record. */
const ALARM_DURATION_AT = 19
/** The only buzz body the simulated band plays (the test buzz). */
const BUZZ_BODY = [0x01, 0x2f, 0x98, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
/** Longest wait setTimeout takes. */
const MAX_TIMER_MS = 2_147_483_647

/**
 * A transfer ("dump") as a WHOOP 5.0 runs it (PROTOCOL.md 5.5): one batch at a time; an
 * unacknowledged end is sent again every endRepeatMs, four times, and one interval after the last
 * the band leaves the transfer. Until then a new SEND_HISTORICAL_DATA is answered with success
 * and starts nothing. ABORT stops further batches only.
 */
interface Dump {
  open: OpenBatch | null
  /** ABORT arrived: no further batch is sent in this transfer. */
  stopped: boolean
}

/** The simulated band. One instance keeps its history position across reconnects, like a band does. */
export class SimTransport implements Transport {
  readonly id = SIM_DEVICE_ID
  readonly name = `WHOOP ${SERIAL}`
  readonly generation: BandGeneration = 'sim'
  readonly wire: WhoopGeneration = WIRE
  /** Every write received, oldest first (the last 5,000). */
  readonly writes: SimWrite[] = []
  faults: SimFaults

  private readonly now: () => number
  private readonly seed: number
  private readonly recordsPerBatch: number
  private readonly liveIntervalMs: number
  private readonly batchDelayMs: number
  private readonly endRepeatMs: number
  private readonly consoleLines: number
  private readonly workoutDay: number
  private batteryPct: number
  private clockError: number
  private clockSubsec: number
  private hrBroadcast: boolean
  /** Oldest second the band still holds (its trim position). */
  private trimUnix: number
  private linked = false
  private bonded = false
  private subs = new Map<TransportRole, { handler: NotifyHandler; live: boolean }>()
  private disconnectHandlers = new Set<() => void>()
  private outbox: Action[] = []
  private pumping = false
  private bandSeq = 0
  private liveTimer: ReturnType<typeof setInterval> | undefined
  private repeatTimer: ReturnType<typeof setTimeout> | undefined
  private batchTimer: ReturnType<typeof setTimeout> | undefined
  /** The transfer the band is in, or null. */
  private dump: Dump | null = null
  /** Every SEND_HISTORICAL_DATA, and whether it started a transfer, for tests. */
  readonly historyRequests: { at: number; started: boolean }[] = []
  private recordsSent = 0
  private strangeSent = false
  /** Bumped on every connect and disconnect, so work queued for an old link is dropped. */
  private epoch = 0
  /** Alarm slot 1: the wake time by the band's clock (unix s), or null. Kept across connections, like a band does. */
  private alarmUnix: number | null = null
  /** How long the stored alarm buzzes at most, seconds (byte 19 of its record). */
  private alarmSeconds = 120
  private alarmTimer: ReturnType<typeof setTimeout> | undefined
  /** Events that happened while nothing listened; the next history batch carries them. */
  private keptEvents: Uint8Array[] = []
  private readonly buzzMs: number
  /** The second from which the band recorded nothing (true time), or null while it records. */
  private readonly stoppedUnix: number | null

  constructor(options: SimOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.seed = options.seed ?? 7
    this.recordsPerBatch = Math.max(1, Math.floor(options.recordsPerBatch ?? 56))
    this.liveIntervalMs = Math.max(1, options.liveIntervalMs ?? 1000)
    this.batchDelayMs = Math.max(0, options.batchDelayMs ?? 2)
    this.endRepeatMs = Math.max(1, options.endRepeatMs ?? 2500)
    this.consoleLines = Math.max(0, Math.floor(options.consoleLinesPerBatch ?? 0))
    this.batteryPct = Math.min(100, Math.max(0, options.batteryPct ?? 68))
    this.clockError = Math.trunc(options.clockErrorSeconds ?? 0)
    this.clockSubsec = Math.min(32767, Math.max(0, Math.trunc(options.clockSubsec ?? 0)))
    this.hrBroadcast = options.hrBroadcast === true
    this.buzzMs = Math.max(0, options.buzzMs ?? 1200)
    this.faults = { ...options.faults }
    const nowUnix = Math.floor(this.now() / 1000)
    const history = Math.max(0, Math.floor(options.historySeconds ?? 2 * 86400))
    this.stoppedUnix = options.stoppedRecordingAt === undefined ? null : Math.floor(options.stoppedRecordingAt / 1000)
    this.trimUnix = Math.min(nowUnix - history, this.stoppedUnix ?? Infinity)
    // The one workout falls on the day before the newest data.
    const yesterday = new Date((nowUnix - 86400) * 1000)
    this.workoutDay = Math.floor((nowUnix - 86400 - yesterday.getTimezoneOffset() * 60) / 86400)
  }

  get connected(): boolean {
    return this.linked
  }

  /** Seconds of history the band still holds. */
  get backlogSeconds(): number {
    return Math.max(0, this.recordedUntil() - this.trimUnix)
  }

  /** The end of what the band has recorded (true time, unix s): now, or when it stopped recording. */
  private recordedUntil(): number {
    return Math.min(this.nowUnix(), this.stoppedUnix ?? Infinity)
  }

  /** True while the band is in a transfer: a new SEND_HISTORICAL_DATA would start nothing. */
  get inTransfer(): boolean {
    return this.dump !== null
  }

  private nowUnix(): number {
    return Math.floor(this.now() / 1000)
  }

  private bandUnix(): number {
    return this.nowUnix() + this.clockError
  }

  /** The wake time in alarm slot 1 by the band's clock (unix s), or null when the slot is empty. */
  get alarm(): number | null {
    return this.alarmUnix
  }

  /** Moves the band's clock by `seconds`, as a band whose clock jumped (a test of the alarm rules). */
  jumpClock(seconds: number): void {
    this.clockError += Math.trunc(seconds)
    this.checkAlarm()
  }

  /**
   * Runs the alarm if the band's clock has reached it: event 57 (the alarm ran) and event 60 (a
   * buzz started), then the slot is empty. Called by a timer, and by tests that move the clock.
   * With nothing listening, the events are kept for the next history batch.
   */
  checkAlarm(): void {
    const wake = this.alarmUnix
    if (wake === null || this.bandUnix() < wake) {
      this.armAlarmTimer()
      return
    }
    this.alarmUnix = null
    this.armAlarmTimer()
    this.stampedEvent(EventId.STRAP_DRIVEN_ALARM_EXECUTED, [0x01], wake)
    this.stampedEvent(EventId.HAPTICS_FIRED, [0x01], wake)
  }

  /** Sets the timer that runs the alarm when the band's clock reaches it. */
  private armAlarmTimer(): void {
    if (this.alarmTimer !== undefined) clearTimeout(this.alarmTimer)
    this.alarmTimer = undefined
    const wake = this.alarmUnix
    if (wake === null) return
    const ms = Math.min(MAX_TIMER_MS, Math.max(0, (wake - this.bandUnix()) * 1000))
    const timer = setTimeout(() => this.checkAlarm(), ms)
    // A band's alarm must not keep a test run alive.
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
    this.alarmTimer = timer
  }

  async connect(): Promise<void> {
    await Promise.resolve()
    this.epoch += 1
    this.linked = true
    this.bonded = false
    this.subs.clear()
    this.outbox = []
    this.recordsSent = 0
    this.dump = null
  }

  private stopTimers(): void {
    if (this.liveTimer !== undefined) clearInterval(this.liveTimer)
    if (this.repeatTimer !== undefined) clearTimeout(this.repeatTimer)
    if (this.batchTimer !== undefined) clearTimeout(this.batchTimer)
    this.liveTimer = undefined
    this.repeatTimer = undefined
    this.batchTimer = undefined
  }

  private teardown(): void {
    this.epoch += 1
    this.stopTimers()
    this.linked = false
    this.bonded = false
    this.dump = null
    this.outbox = []
    this.subs.clear()
  }

  async disconnect(): Promise<void> {
    this.teardown()
  }

  /** Drops the link as if the band went out of range. */
  dropLink(): void {
    if (!this.linked) return
    this.teardown()
    for (const handler of [...this.disconnectHandlers]) handler()
  }

  roles(): TransportRole[] {
    return ['commandWrite', 'commandResponse', 'events', 'data', 'diagnostics', 'heartRate', 'batteryLevel', 'firmwareRevision']
  }

  onDisconnect(handler: () => void): () => void {
    this.disconnectHandlers.add(handler)
    return () => {
      this.disconnectHandlers.delete(handler)
    }
  }

  async subscribe(role: TransportRole, handler: NotifyHandler, _options: SubscribeOptions = {}): Promise<void> {
    await Promise.resolve()
    if (!this.linked) throw new TransportError('disconnected', 'subscribing', 'While asking the simulated band for its data, the link was down.')
    const standard = role === 'heartRate' || role === 'batteryLevel'
    // As on a WHOOP 5.0: a subscription to the custom service made before the link is encrypted is dead (PROTOCOL.md 5.1).
    this.subs.set(role, { handler, live: standard || this.bonded })
  }

  async read(role: TransportRole): Promise<Uint8Array | null> {
    await Promise.resolve()
    if (role === 'batteryLevel') return Uint8Array.of(Math.round(this.batteryPct))
    if (role === 'firmwareRevision') return new TextEncoder().encode(FIRMWARE.join('.'))
    return null
  }

  async write(role: TransportRole, bytes: Uint8Array, _withResponse: boolean): Promise<void> {
    await Promise.resolve()
    if (!this.linked) throw new TransportError('disconnected', 'writing', 'While writing to the simulated band, the link was down.')
    const decoded = decodeFrame(WIRE, bytes)
    const frame = decoded.ok && decoded.frame.type === PacketType.COMMAND ? decoded.frame : null
    this.writes.push({ role, bytes: bytes.slice(), cmd: frame ? frame.cmd : -1, seq: frame ? frame.seq : -1 })
    if (this.writes.length > 5000) this.writes.shift()
    if (role !== 'commandWrite' || !frame) return
    if (this.faults.refuseBond) {
      // What a browser throws at the bonding wall, mapped the way the real transport maps it.
      throw mapGattError(Object.assign(new Error('GATT operation failed: Insufficient Authentication (simulated)'), { name: 'NetworkError' }), stepName('write', role))
    }
    if (frame.cmd === Cmd.HISTORICAL_DATA_RESULT && (this.faults.failAckWrites ?? 0) > 0) {
      this.faults.failAckWrites = (this.faults.failAckWrites ?? 1) - 1
      throw new TransportError('failed', 'writing', 'GATT operation failed for unknown reason (simulated).')
    }
    this.bonded = true
    if (this.faults.silent) return
    this.handle(frame.cmd, frame.seq, frame.data)
  }

  // -------------------------------------------------------------- outgoing

  private nextSeq(): number {
    this.bandSeq = (this.bandSeq + 1) & 0xff
    return this.bandSeq
  }

  /** Queues bytes for a characteristic, cut into notifications the size a real link carries. */
  private emit(role: TransportRole, bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length; at += NOTIFY_BYTES) {
      this.outbox.push({ kind: 'notify', role, chunk: bytes.slice(at, at + NOTIFY_BYTES) })
    }
    this.pump()
  }

  private pump(): void {
    if (this.pumping) return
    this.pumping = true
    const epoch = this.epoch
    setTimeout(() => {
      this.pumping = false
      if (epoch !== this.epoch) return
      const actions = this.outbox
      this.outbox = []
      for (const action of actions) {
        if (epoch !== this.epoch) return
        if (action.kind === 'drop') {
          this.dropLink()
          return
        }
        const sub = this.subs.get(action.role)
        if (sub?.live) sub.handler(action.chunk)
      }
      if (this.outbox.length > 0) this.pump()
    }, 0)
  }

  private respond(cmd: number, originSeq: number, result: number, body: readonly number[] = []): void {
    this.emit('commandResponse', fromBand(PacketType.COMMAND_RESPONSE, this.nextSeq(), cmd, [originSeq, result, ...body]))
  }

  private event(id: number, payload: readonly number[]): void {
    this.stampedEvent(id, payload, this.bandUnix())
  }

  /** An event stamped `unix` by the band's clock: sent live, or, with no link, kept for the next history batch. */
  private stampedEvent(id: number, payload: readonly number[], unix: number): void {
    const frame = fromBand(PacketType.EVENT, this.nextSeq(), id, [0, ...u32(unix), ...u16(0), ...u16(payload.length), ...payload])
    if (this.linked) this.emit('events', frame)
    else this.keptEvents.push(frame)
  }

  private metadata(metaType: number, count: number, token: readonly number[]): Uint8Array {
    return fromBand(PacketType.METADATA, this.nextSeq(), metaType, [...u32(this.bandUnix()), ...u16(0), ...u32(count), ...token])
  }

  /** A console line (type 50, PROTOCOL.md 4.5 layout): invented text, as the band's own log lines are mixed into its batches. */
  private consoleLine(n: number): Uint8Array {
    const text = [...new TextEncoder().encode(`sim: line ${n}`)]
    return fromBand(PacketType.CONSOLE_LOGS, this.nextSeq(), 2, [0, ...u32(this.bandUnix()), ...u16(0), ...u16(text.length + 1), 1, ...text])
  }

  // -------------------------------------------------------------- commands

  private handle(cmd: number, seq: number, body: Uint8Array): void {
    switch (cmd) {
      case Cmd.GET_HELLO: {
        const reply = new Uint8Array(104)
        const view = viewOf(reply)
        reply[0] = 1
        view.setUint32(1, Math.round(this.batteryPct * 10), true)
        view.setUint32(6, this.bandUnix(), true)
        reply.set(new TextEncoder().encode(SERIAL), 14)
        reply[91] = FIRMWARE[0]
        reply[92] = FIRMWARE[1]
        reply[93] = FIRMWARE[2]
        view.setUint32(94, FIRMWARE[3], true)
        reply[101] = this.hrBroadcast ? 1 : 0
        reply[102] = 1
        this.respond(cmd, seq, ResultCode.SUCCESS, [...reply])
        // [0] revision, [1..2] tenths of a percent, [5..6] millivolts, [10] charging (PROTOCOL.md 4.1).
        const battery = new Uint8Array(11)
        battery[0] = 1
        viewOf(battery).setUint16(1, Math.round(this.batteryPct * 10), true)
        viewOf(battery).setUint16(5, 3500 + Math.round(this.batteryPct * 7), true)
        this.event(EventId.BATTERY_LEVEL, [...battery])
        if (this.faults.unknownFrames) this.emit('data', fromBand(PacketType.REALTIME_RAW_DATA, this.nextSeq(), 0, [1, 2, 3, 4, 5, 6, 7, 8, 9]))
        return
      }
      case Cmd.SET_CLOCK: {
        if (body.length >= 4) this.clockError = viewOf(body).getUint32(0, true) - this.nowUnix()
        this.clockSubsec = 0
        this.respond(cmd, seq, ResultCode.SUCCESS)
        return
      }
      case Cmd.GET_CLOCK:
        this.respond(cmd, seq, ResultCode.SUCCESS, [...u32(this.bandUnix()), ...u32(this.clockSubsec)])
        return
      case Cmd.GET_BATTERY_LEVEL:
        this.respond(cmd, seq, ResultCode.SUCCESS, u32(Math.round(this.batteryPct)))
        return
      case Cmd.GET_ADVERTISING_NAME: {
        const text = [...new TextEncoder().encode(this.name)]
        this.respond(cmd, seq, ResultCode.SUCCESS, [1, text.length, ...text])
        return
      }
      case Cmd.GET_DATA_RANGE: {
        this.respond(cmd, seq, ResultCode.PENDING)
        const reply = new Uint8Array(65)
        const view = viewOf(reply)
        reply[0] = 1
        view.setUint32(5, pageOf(this.trimUnix), true)
        view.setUint32(9, pageOf(this.recordedUntil()), true)
        view.setUint32(13, pageOf(this.trimUnix), true)
        view.setUint32(17, 16, true)
        view.setUint32(21, CAPACITY_PAGES, true)
        view.setUint32(33, this.trimUnix + this.clockError, true)
        view.setUint32(57, this.recordedUntil() + this.clockError, true)
        this.respond(cmd, seq, ResultCode.SUCCESS, [...reply])
        return
      }
      case Cmd.TOGGLE_REALTIME_HR: {
        if (this.liveTimer !== undefined) clearInterval(this.liveTimer)
        this.liveTimer = undefined
        if (body[0] === 1) this.liveTimer = setInterval(() => this.sendLive(), this.liveIntervalMs)
        this.respond(cmd, seq, ResultCode.SUCCESS)
        return
      }
      case Cmd.TOGGLE_GENERIC_HR_PROFILE:
        this.hrBroadcast = body[0] === 1
        this.respond(cmd, seq, ResultCode.SUCCESS)
        return
      case Cmd.SEND_HISTORICAL_DATA: {
        // Always "success", whether or not anything starts (the owner's log, PROTOCOL.md 5.5).
        this.respond(cmd, seq, ResultCode.SUCCESS)
        const ignore = (this.faults.ignoreHistoryRequests ?? 0) > 0
        if (ignore) this.faults.ignoreHistoryRequests = (this.faults.ignoreHistoryRequests ?? 1) - 1
        const started = !ignore && this.dump === null
        this.historyRequests.push({ at: this.now(), started })
        if (!started) return
        this.dump = { open: null, stopped: false }
        this.sendBatch()
        return
      }
      case Cmd.HISTORICAL_DATA_RESULT: {
        const dump = this.dump
        const open = dump?.open
        const token = body.subarray(1, 9)
        if (!dump || !open || body[0] !== 1 || token.length !== 8 || !token.every((value, i) => value === open.token[i])) {
          this.respond(cmd, seq, ResultCode.FAILURE)
          return
        }
        // From here the band has let go of the batch: it will never be served again.
        this.trimUnix = open.next
        this.keptEvents = this.keptEvents.filter((frame) => !open.kept.includes(frame))
        dump.open = null
        if (this.repeatTimer !== undefined) clearTimeout(this.repeatTimer)
        this.repeatTimer = undefined
        this.respond(cmd, seq, ResultCode.SUCCESS)
        if (dump.stopped) {
          this.dump = null
          return
        }
        const epoch = this.epoch
        this.batchTimer = setTimeout(() => {
          if (epoch === this.epoch && this.dump === dump && !dump.stopped) this.sendBatch()
        }, this.batchDelayMs)
        return
      }
      case Cmd.ABORT_HISTORICAL_TRANSMITS: {
        // Stops further batches only: an unacknowledged end is still sent again, and the band
        // leaves the transfer when it would have anyway (the owner's log, PROTOCOL.md 3.7).
        const dump = this.dump
        if (dump) {
          dump.stopped = true
          if (this.batchTimer !== undefined) clearTimeout(this.batchTimer)
          this.batchTimer = undefined
          if (!dump.open) this.dump = null
        }
        this.respond(cmd, seq, ResultCode.SUCCESS)
        return
      }
      case Cmd.SET_ALARM_TIME:
      case Cmd.GET_ALARM_TIME:
      case Cmd.DISABLE_ALARM:
      case Cmd.RUN_HAPTIC_PATTERN_MAVERICK:
        this.handleAlarm(cmd, seq, body)
        return
      default:
        // Includes the 146 / 147 clock pair, which no client has been seen to use.
        this.respond(cmd, seq, ResultCode.UNSUPPORTED)
    }
  }

  /**
   * The band's alarm and buzz, as PROTOCOL.md 3.11 describes a WHOOP 5.0: one alarm in slot 1,
   * refused with detail 10 when its time is not later than the band's clock, reported by
   * GET_ALARM_TIME, cleared by DISABLE_ALARM [02 01]; events 56 on set and 59 on clear. The buzz
   * answers PENDING, sends event 60, then the final reply with detail 5 and event 100.
   */
  private handleAlarm(cmd: number, seq: number, body: Uint8Array): void {
    if (this.faults.dropLinkOnAlarm) {
      this.faults.dropLinkOnAlarm = false
      this.outbox.push({ kind: 'drop' })
      this.pump()
      return
    }
    if ((this.faults.alarmSilent ?? 0) > 0) {
      this.faults.alarmSilent = (this.faults.alarmSilent ?? 1) - 1
      return
    }
    switch (cmd) {
      case Cmd.SET_ALARM_TIME: {
        const seconds = body[ALARM_DURATION_AT] ?? 0
        if (body.length < 21 || body[0] !== 0x04 || !alarmTail(seconds).every((value, i) => body[6 + i] === value)) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x04, 0x02])
          return
        }
        // With overall repeat 7 a WHOOP 5.0 takes 30 to 120 s [B: NOOP]; this one may take only 30.
        if (seconds < 30 || seconds > (this.faults.alarmShortOnly ? 30 : 120)) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x04, 0x04])
          return
        }
        if (body[1] !== 0x01) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x04, 0x0b])
          return
        }
        const refuse = this.faults.alarmRefuse
        if (refuse !== undefined) {
          this.faults.alarmRefuse = undefined
          this.respond(cmd, seq, ResultCode.FAILURE, [0x04, refuse])
          return
        }
        const wake = viewOf(body).getUint32(2, true)
        if (wake <= this.bandUnix()) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x04, 0x0a])
          return
        }
        this.alarmUnix = wake
        this.alarmSeconds = seconds
        this.armAlarmTimer()
        this.respond(cmd, seq, ResultCode.SUCCESS, [0x04, 0x01])
        this.event(EventId.STRAP_DRIVEN_ALARM_SET, [0x01, ...u32(wake)])
        return
      }
      case Cmd.GET_ALARM_TIME: {
        if (body[0] !== 0x04 || body[1] !== 0x01) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x04, 0x0b])
          return
        }
        const fault = this.faults.alarmReadBack
        this.faults.alarmReadBack = undefined
        let wake = this.alarmUnix ?? 0
        if (fault === 'other-time') wake += 3600
        if (fault === 'empty') wake = 0
        this.respond(cmd, seq, ResultCode.SUCCESS, [0x04, wake === 0 ? 0x00 : 0x01, ...u32(wake), ...alarmTail(this.alarmSeconds)])
        return
      }
      case Cmd.DISABLE_ALARM: {
        if (body[0] !== 0x02 || body[1] !== 0x01) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x02])
          return
        }
        this.alarmUnix = null
        this.armAlarmTimer()
        this.respond(cmd, seq, ResultCode.SUCCESS, [0x02])
        this.event(EventId.STRAP_DRIVEN_ALARM_DISABLED, [0x01])
        return
      }
      default: {
        if (body.length < BUZZ_BODY.length || !BUZZ_BODY.every((value, i) => body[i] === value)) {
          this.respond(cmd, seq, ResultCode.FAILURE, [0x01, 0x02])
          return
        }
        this.respond(cmd, seq, ResultCode.PENDING, [0x01, 0x01])
        this.event(EventId.HAPTICS_FIRED, [0x01])
        const silent = this.faults.buzzNoFinal === true
        this.faults.buzzNoFinal = false
        const epoch = this.epoch
        setTimeout(() => {
          if (epoch !== this.epoch) return
          if (!silent) this.respond(cmd, seq, ResultCode.SUCCESS, [0x01, 0x05])
          // [revision][cause]: 0, the buzz ran its course.
          this.event(EventId.HAPTICS_TERMINATED, [0x01, 0x00])
        }, this.buzzMs)
      }
    }
  }

  private sendLive(): void {
    if (!this.linked) return
    const second = simulatedSecond(this.nowUnix(), this.seed, this.workoutDay)
    const rr = second.rr.flatMap((value) => u16(value))
    const inner = Uint8Array.from([PacketType.REALTIME_DATA, this.nextSeq(), ...u32(this.bandUnix()), ...u16(0), second.hr, second.rr.length, ...rr])
    this.emit('data', wrapInner(WIRE, inner, { direction: 'fromBand' }))
    if (this.hrBroadcast) {
      // Standard Heart Rate Measurement: flags (contact supported and detected, R-R present), u8 heart rate, R-R in ms as a WHOOP 5.0 sends them.
      this.emit('heartRate', Uint8Array.from([0x16, second.hr, ...rr]))
    }
  }

  private sendBatch(): void {
    const dump = this.dump
    if (!this.linked || !dump || dump.stopped) return
    const nowUnix = this.recordedUntil()
    const from = this.trimUnix
    if (from >= nowUnix) {
      // "Dump complete": the band leaves the transfer itself, and a new request starts at once.
      this.dump = null
      this.emit('data', this.metadata(MetadataType.HISTORY_COMPLETE, 0, [0, 0, 0, 0, 0, 0, 0, 0]))
      return
    }
    const to = Math.min(nowUnix, from + this.recordsPerBatch)
    this.emit('data', this.metadata(MetadataType.HISTORY_START, 0, [0, 0, 0, 0, 0, 0, 0, 0]))
    // packetCount: every frame the band sends strictly between HISTORY_START and HISTORY_END (PROTOCOL.md 4.2).
    let count = 0
    // Events the band kept while nobody listened (an alarm that ran overnight) come inside the batch.
    const kept = [...this.keptEvents]
    for (const frame of kept) {
      count += 1
      this.emit('data', frame)
    }
    let lines = 0
    const line = (): void => {
      lines += 1
      count += 1
      this.emit('data', this.consoleLine(lines))
    }
    if (this.consoleLines > 0) line()
    for (let unix = from; unix < to; unix++) {
      // The band's own clock stamps the record; the wearer is simulated at the true time.
      let frame = summaryRecord(unix + this.clockError, simulatedSecond(unix, this.seed, this.workoutDay), simulatedStepCount(unix, this.workoutDay))
      this.recordsSent += 1
      count += 1
      if (this.faults.corruptRecord === this.recordsSent) {
        this.faults.corruptRecord = undefined
        frame = frame.slice()
        frame[40] = (frame[40] ?? 0) ^ 0x5a
      }
      if (this.faults.loseRecord === this.recordsSent) {
        // Sent and counted by the band, lost on the way.
        this.faults.loseRecord = undefined
      } else {
        this.emit('data', frame)
        if (this.faults.repeatRecord === this.recordsSent) {
          this.faults.repeatRecord = undefined
          this.emit('data', frame)
        }
      }
      if (this.faults.unknownFrames && !this.strangeSent) {
        this.strangeSent = true
        count += 1
        this.emit('data', strangeRecord(unix + this.clockError))
      }
      if (this.faults.dropLinkAfterRecords === this.recordsSent) {
        this.faults.dropLinkAfterRecords = undefined
        this.outbox.push({ kind: 'drop' })
        this.pump()
        return
      }
      if (this.faults.stallAfterRecords === this.recordsSent) {
        this.faults.stallAfterRecords = undefined
        // No end follows; the band gives the transfer up as it would an unacknowledged one.
        this.armExit(SIM_END_REPEATS + 1)
        return
      }
      if (this.consoleLines > 1 && lines < this.consoleLines && (unix - from + 1) % Math.ceil((to - from) / this.consoleLines) === 0) line()
    }
    while (lines < this.consoleLines) line()
    const token = Uint8Array.from([...u32(pageOf(to)), ...u32(16)])
    dump.open = { token, next: to, count, repeats: 0, kept }
    this.emit('data', this.metadata(MetadataType.HISTORY_END, count, [...token]))
    this.armRepeat(dump)
  }

  /**
   * An unacknowledged end of batch is sent again every endRepeatMs, four times, each a new frame
   * (new sequence number and time, the same token and count); one interval after the last the
   * band leaves the transfer (PROTOCOL.md 5.5).
   */
  private armRepeat(dump: Dump): void {
    if (this.repeatTimer !== undefined) clearTimeout(this.repeatTimer)
    const epoch = this.epoch
    this.repeatTimer = setTimeout(() => {
      const open = dump.open
      if (epoch !== this.epoch || this.dump !== dump || !open) return
      if (open.repeats >= SIM_END_REPEATS) {
        // "Historical Dump Exit": the batch stays on the band and is served again by the next transfer.
        this.dump = null
        return
      }
      open.repeats += 1
      this.emit('data', this.metadata(MetadataType.HISTORY_END, open.count, [...open.token]))
      this.armRepeat(dump)
    }, this.endRepeatMs)
  }

  /** Leaves the transfer after `intervals` end-repeat intervals, with nothing sent meanwhile. */
  private armExit(intervals: number): void {
    const dump = this.dump
    if (this.repeatTimer !== undefined) clearTimeout(this.repeatTimer)
    const epoch = this.epoch
    this.repeatTimer = setTimeout(() => {
      if (epoch === this.epoch && this.dump === dump) this.dump = null
    }, this.endRepeatMs * intervals)
  }
}
