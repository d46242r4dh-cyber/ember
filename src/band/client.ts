/**
 * The band session: a state machine that connects, runs the handshake of PROTOCOL.md
 * section 5, streams live heart rate and downloads stored history.
 *
 * The one rule that is never bent: a history batch is written to the database, and that write
 * has completed, before the acknowledgement that lets the band discard the batch is sent.
 * Nothing leaves this file for the band except frames built by commands.ts, and every frame is
 * checked against the allowlist once more on its way out.
 */
import { ingestSamples, recomputeHealth } from '@/lib/health/store'
import type { BandDevice, BandSample, ISODate } from '@/lib/types'
import { bytesToHex } from './bytes'
import {
  CommandRefusedError,
  DO_NOT_SEND,
  GEN5_HELLO_SEQ,
  abortHistory,
  ackHistory,
  buildCommand,
  getBatteryLevel,
  getClock,
  getDataRange,
  hello,
  nextSeq,
  reportVersion,
  safeCommand,
  setClock,
  setRealtimeHr,
  startHistory,
} from './commands'
import type { BuiltCommand, ClockOptions } from './commands'
import { Cmd, PacketType, commandName } from './constants'
import type { WhoopGeneration } from './constants'
import { Deframer, decodeFrame } from './framing'
import type { Frame } from './framing'
import { heartRateSample, hrsRrUnit, parseBatteryLevel, parseDeviceInfoString, parseHeartRateMeasurement } from './hrs'
import { BandLog, bandLog } from './log'
import { clockOffsetFor, parseFrame } from './parse'
import type { BandTime, DataRangeReply, HistoryEndMeta, ParseOptions, ParsedResponse } from './parse'
import { PROFILES } from './profiles'
import * as bandStore from './store'
import { MinuteBatcher, cleanSample, decodeHistoryFrames } from './store'
import type { IngestFn, RecomputeFn } from './store'
import { TransportError, mapGattError } from './transport'
import type { Transport, TransportRole } from './transport'

export type BandState = 'idle' | 'requesting' | 'connecting' | 'handshaking' | 'ready' | 'syncing' | 'disconnected' | 'error'

/**
 * What the open connection can do. 'full': live heart rate and history. 'heart-rate': live
 * heart rate only (a standard strap, or a band whose handshake failed but whose standard
 * heart-rate service works). 'listen': nothing is asked of the band; everything it sends is logged.
 */
export type BandMode = 'full' | 'heart-rate' | 'listen'

export interface LiveReading {
  /** Beats per minute; 0 when the band has no reading (off the wrist, or still settling). */
  hr: number
  /** Beat-to-beat intervals in ms that came with this reading. */
  rr: number[]
  /** When it arrived, epoch ms. */
  at: number
}

export interface SyncRemaining {
  /** 4096-byte pages the band still holds for us. */
  pages: number
  /** 0..1, how much of the backlog seen at the start is done. */
  fraction: number
  /** Estimated seconds left at the rate so far; null until there is a rate. */
  seconds: number | null
}

export interface SyncProgress {
  running: boolean
  /** History records received in this download (repeats not counted). */
  records: number
  batches: number
  bytes: number
  /** Time range the received records cover so far, epoch ms; null before the first one. */
  from: number | null
  to: number | null
  /** Only when the band reported how much it holds. */
  remaining: SyncRemaining | null
  /** A plain sentence about where the download stands or how it ended. */
  message: string
  /** How the last download ended; null while one runs and before the first. Screens branch on this, not on the sentence. */
  outcome: SyncOutcome | null
}

export type SyncOutcome =
  | 'complete'
  | 'caught-up'
  | 'quiet'
  | 'link-lost'
  | 'cancelled'
  | 'dry-run'
  | 'save-failed'
  | 'damaged'
  | 'ack-failed'
  | 'refused'

export interface SyncResult {
  outcome: SyncOutcome
  records: number
  batches: number
  bytes: number
  from: number | null
  to: number | null
  /** Minute rows written to the health store. */
  minutes: number
  days: ISODate[]
  message: string
}

export interface SyncOptions {
  /** Receive and store one batch, then stop without acknowledging: the band keeps everything (PROTOCOL.md 5.3, open question 4). */
  dryRun?: boolean
}

export interface ConnectOptions {
  /** Subscribe to everything and log it; write only the hello that first contact needs. */
  listenOnly?: boolean
}

export interface BandEvents {
  state: { state: BandState; error: string | null; mode: BandMode | null; notice: string | null }
  device: BandDevice
  live: LiveReading
  battery: { percent: number; charging: boolean | null }
  sync: SyncProgress
}

/** Waits and retry counts. The defaults are the values of PROTOCOL.md 5.5; tests shorten them. */
export interface BandTimings {
  /** Reply to an ordinary command (5 s: Ember's own allowance, no source gives a figure). */
  replyMs: number
  /** GET_DATA_RANGE answers PENDING first; 10 s in total. */
  dataRangeMs: number
  /** Idle watchdog of a history transfer (60 s; NOOP found 20 s cut sessions short). */
  historyIdleMs: number
  liveFlushMs: number
  /** NOOP re-arms live heart rate every 30 s as a keep-alive. */
  keepAliveMs: number
  /** Pause between the clock / data-range exchange and the first history request (NOOP: about 1.5 s). */
  preHistoryMs: number
  /** Pauses before the retries of a failed acknowledgement write (OpenStrap/edge). */
  ackRetryMs: readonly number[]
  /** After this long an unfinished frame is abandoned by the deframer. */
  partialFrameMs: number
  probeFlushMs: number
}

export const DEFAULT_TIMINGS: BandTimings = {
  replyMs: 5000,
  dataRangeMs: 10_000,
  historyIdleMs: 60_000,
  liveFlushMs: 30_000,
  keepAliveMs: 30_000,
  preHistoryMs: 1500,
  ackRetryMs: [200, 400, 600],
  partialFrameMs: 3000,
  probeFlushMs: 5000,
}

/** The storage functions the client uses; replaceable in tests. */
export interface BandStorage {
  saveDevice: typeof bandStore.saveDevice
  writeRawChunk: typeof bandStore.writeRawChunk
  loadHistoryTail: typeof bandStore.loadHistoryTail
  pruneRawChunks: typeof bandStore.pruneRawChunks
  noteClockOffset: typeof bandStore.noteClockOffset
}

export interface BandClientDeps {
  ingest: IngestFn
  recompute: RecomputeFn
  /** Wall clock, epoch ms. */
  now: () => number
  /** Monotonic clock in ms, for the deframer's partial-frame timeout. */
  monotonic: () => number
  log: BandLog
  storage: BandStorage
  timings: BandTimings
}

/** The band clock is set only when it is lost or more than this many seconds from the phone's. */
export const CLOCK_TOLERANCE_SECONDS = 5
/** How much live history the small chart gets. */
export const LIVE_SERIES_MS = 5 * 60_000
/** Raw frames stored as 'probe' per connection are capped at this many bytes. */
const PROBE_CAP_BYTES = 2_000_000
const MAX_ROUNDS = 2000
const SHARE_LOG = 'The connection is being recorded: open the diagnostics log on this screen and share it to get help.'

const TRY_AGAIN =
  'Quit the official WHOOP app completely (it holds the band even in the background), hold the band close to this device, switch Bluetooth off and on, and connect again. If the band has been lying unused, put it on its charger for a minute first.'

/**
 * Throws unless `bytes` is one COMMAND frame whose opcode is on SAFE_COMMANDS for the
 * generation. The last check before any write to the band's command channel.
 */
export function assertSafeFrame(generation: WhoopGeneration, bytes: Uint8Array): void {
  const decoded = decodeFrame(generation, bytes)
  if (!decoded.ok) throw new CommandRefusedError(generation, -1, `not a valid frame (${decoded.reason})`)
  const frame = decoded.frame
  if (frame.type !== PacketType.COMMAND) throw new CommandRefusedError(generation, frame.cmd, 'only COMMAND frames may be written')
  if (DO_NOT_SEND.some((entry) => entry.cmd === frame.cmd)) throw new CommandRefusedError(generation, frame.cmd, 'on the do-not-send list')
  if (!safeCommand(generation, frame.cmd)) throw new CommandRefusedError(generation, frame.cmd, 'not on the allowlist for this generation')
}

class ReplyTimeout extends Error {
  constructor(what: string) {
    super(`no reply to ${what}`)
    this.name = 'ReplyTimeout'
  }
}

class LinkLost extends Error {
  constructor() {
    super('the link dropped')
    this.name = 'LinkLost'
  }
}

interface Waiter {
  cmd: number
  seq: number
  resolve: (reply: ParsedResponse) => void
  reject: (error: Error) => void
  timer: PatientTimer
}

interface Batch {
  /** True when this transfer's HISTORY_START opened the batch. */
  started: boolean
  frames: Frame[]
  bytes: number
  /** Why the batch must not be acknowledged, when a record was lost on the air. */
  damaged: string | null
}

interface SyncSession {
  epoch: number
  dryRun: boolean
  batch: Batch | null
  /** Token (hex) of the end of batch being stored or already answered; repeats of it are ignored. */
  lastToken: string | null
  /** Saves and acknowledgements, strictly in order. */
  saveChain: Promise<void>
  /** Decoding and ingesting, behind the saves. */
  ingestChain: Promise<void>
  batcher: MinuteBatcher
  seen: Set<string>
  finish: ((outcome: SyncOutcome) => void) | null
  idleTimer: PatientTimer | undefined
  failure: { outcome: SyncOutcome; message: string } | null
  cancelled: boolean
  ackedInRound: number
  damageRetries: number
  startedAt: number
  firstRemaining: number | null
  unknownRecords: number
  untimedRecords: number
  lastRecordUnix: number
}

const IDLE_PROGRESS: SyncProgress = { running: false, records: 0, batches: 0, bytes: 0, from: null, to: null, remaining: null, message: '', outcome: null }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** How late a timer may fire before the page is taken to have been suspended in the meantime. */
export const SUSPEND_SLACK_MS = 4000

interface PatientTimer {
  cancel(): void
}

/**
 * A timeout that does not count time the page spent suspended. A phone stops a page's timers
 * while the browser is in the background or the screen is locked. When the page comes back, an
 * overdue timer fires at once, before the notifications that queued up meanwhile are delivered.
 * So a timer that fires much later than asked starts again, once, instead of giving up on a
 * band that was never silent. `now` is the wall clock, which keeps running while timers do not.
 */
export function patientTimeout(run: () => void, ms: number, now: () => number): PatientTimer {
  let handle: ReturnType<typeof setTimeout>
  const arm = (mayRestart: boolean): void => {
    const armedAt = now()
    handle = setTimeout(() => {
      if (mayRestart && now() - armedAt > ms + SUSPEND_SLACK_MS) arm(false)
      else run()
    }, ms)
  }
  arm(true)
  return { cancel: () => clearTimeout(handle) }
}

function sentence(error: unknown, attempting: string): string {
  if (error instanceof TransportError) return error.message
  if (error instanceof CommandRefusedError) return `Ember refused to send a command while ${attempting}: ${error.message}.`
  return mapGattError(error, attempting).message
}

function detailOf(error: unknown): string {
  if (error instanceof TransportError) return `${error.code}: ${error.detail || error.message}`
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function percentOf(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value))) : null
}

/** The session with one band. The app uses the shared instance from index.ts. */
export class BandClient {
  private readonly deps: BandClientDeps
  private readonly listeners: { [K in keyof BandEvents]: Set<(event: BandEvents[K]) => void> } = {
    state: new Set(),
    device: new Set(),
    live: new Set(),
    battery: new Set(),
    sync: new Set(),
  }
  private transport: Transport | null = null
  private lastTransport: Transport | null = null
  private unhook: (() => void) | null = null
  /** Bumped whenever a connection starts or ends; anything begun under an older number stops. */
  private epoch = 0
  private currentState: BandState = 'idle'
  private currentError: string | null = null
  private currentMode: BandMode | null = null
  private currentNotice: string | null = null
  private currentDevice: BandDevice | null = null
  private batteryPct: number | null = null
  private liveReading: LiveReading | null = null
  private series: { t: number; hr: number }[] = []
  private progress: SyncProgress = IDLE_PROGRESS
  private seq = 0
  private deframers = new Map<TransportRole, Deframer>()
  private waiters: Waiter[] = []
  private clockOffset = 0
  private clockVariant: 'classic' | 'new' = 'classic'
  private dataRange: DataRangeReply | null = null
  private handshakeDoneAt = 0
  private awaitingHello = false
  private listening = false
  private liveBatcher: MinuteBatcher
  private liveTimer: ReturnType<typeof setInterval> | undefined
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined
  private lastRealtimeAt = 0
  private realtimeLogged = 0
  private historyLogged = 0
  private probeFrames: Uint8Array[] = []
  private probeBytes = 0
  private probeTimer: ReturnType<typeof setTimeout> | undefined
  private session: SyncSession | null = null
  private syncing: Promise<SyncResult> | null = null
  private deviceWrites: Promise<unknown> = Promise.resolve()

  constructor(deps: Partial<BandClientDeps> = {}) {
    this.deps = {
      ingest: deps.ingest ?? ingestSamples,
      recompute: deps.recompute ?? recomputeHealth,
      now: deps.now ?? (() => Date.now()),
      monotonic: deps.monotonic ?? (() => (typeof performance === 'undefined' ? Date.now() : performance.now())),
      log: deps.log ?? bandLog,
      storage: deps.storage ?? {
        saveDevice: bandStore.saveDevice,
        writeRawChunk: bandStore.writeRawChunk,
        loadHistoryTail: bandStore.loadHistoryTail,
        pruneRawChunks: bandStore.pruneRawChunks,
        noteClockOffset: bandStore.noteClockOffset,
      },
      timings: { ...DEFAULT_TIMINGS, ...deps.timings },
    }
    this.liveBatcher = new MinuteBatcher('live', this.deps.ingest)
  }

  // -------------------------------------------------------------- reading the client

  get state(): BandState {
    return this.currentState
  }

  /** A plain sentence about what went wrong, or null. Can be set in 'idle', 'disconnected' and 'error'. */
  get error(): string | null {
    return this.currentError
  }

  get mode(): BandMode | null {
    return this.currentMode
  }

  /** Something the person should know that is not a failure (for example: data Ember cannot decode yet). */
  get notice(): string | null {
    return this.currentNotice
  }

  get device(): BandDevice | null {
    return this.currentDevice
  }

  get battery(): number | null {
    return this.batteryPct
  }

  get live(): LiveReading | null {
    return this.liveReading
  }

  /** About the last five minutes of live heart rate, oldest first. The array is replaced, never changed in place. */
  get liveSeries(): readonly { t: number; hr: number }[] {
    return this.series
  }

  get sync(): SyncProgress {
    return this.progress
  }

  /** True while a link to a band is open, whatever the state says (it stays open after a failed handshake). */
  get linkOpen(): boolean {
    return this.transport?.connected === true
  }

  /** The transport of the current or last connection, for reconnecting without the picker. */
  get knownTransport(): Transport | null {
    return this.lastTransport
  }

  /** Subscribes to one kind of event; returns the unsubscribe function. */
  on<K extends keyof BandEvents>(type: K, handler: (event: BandEvents[K]) => void): () => void {
    const set = this.listeners[type]
    set.add(handler)
    return () => {
      set.delete(handler)
    }
  }

  private emit<K extends keyof BandEvents>(type: K, event: BandEvents[K]): void {
    for (const handler of [...this.listeners[type]]) {
      try {
        handler(event)
      } catch {
        // A listener that throws must not break the session.
      }
    }
  }

  private setState(state: BandState, error: string | null = null): void {
    const changed = state !== this.currentState
    this.currentState = state
    this.currentError = error
    if (state === 'idle' || state === 'disconnected') this.currentMode = null
    if (changed || error) this.deps.log.state(error ? `${state}: ${error}` : state, this.deps.now())
    this.emitState()
  }

  private emitState(): void {
    this.emit('state', { state: this.currentState, error: this.currentError, mode: this.currentMode, notice: this.currentNotice })
  }

  private setNotice(message: string): void {
    if (this.currentNotice === message) return
    this.currentNotice = message
    this.deps.log.note(`notice: ${message}`, this.deps.now())
    this.emitState()
  }

  private note(text: string): void {
    this.deps.log.note(text, this.deps.now())
  }

  private setProgress(patch: Partial<SyncProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.emit('sync', this.progress)
  }

  private parseOptions(): ParseOptions {
    return { nowUnix: this.deps.now() / 1000, clockOffsetSeconds: this.clockOffset }
  }

  // -------------------------------------------------------------- device record

  private updateDevice(patch: Partial<Omit<BandDevice, 'id'>>): void {
    const transport = this.transport ?? this.lastTransport
    if (!transport) return
    const id = transport.id
    this.deviceWrites = this.deviceWrites
      .then(() => this.deps.storage.saveDevice(id, patch))
      .then((device) => {
        if ((this.transport ?? this.lastTransport)?.id !== id) return
        this.currentDevice = device
        this.emit('device', device)
      })
      .catch((error: unknown) => this.note(`could not save the device record: ${detailOf(error)}`))
  }

  private setBattery(percent: number | null | undefined, charging: boolean | null, source: string): void {
    const value = percentOf(percent ?? undefined)
    if (value === null) return
    this.note(`battery ${value} % (${source})`)
    if (value === this.batteryPct) return
    this.batteryPct = value
    this.emit('battery', { percent: value, charging })
    this.updateDevice({ batteryPct: value })
  }

  // -------------------------------------------------------------- connecting

  /**
   * Shows the browser's device picker (through `pick`, which must be called from a tap) and
   * connects to what the person chose. Resolves with the state reached; never rejects.
   */
  async connectVia(pick: () => Promise<Transport>, options: ConnectOptions = {}): Promise<BandState> {
    if (this.currentState === 'requesting' || this.currentState === 'connecting' || this.currentState === 'handshaking') return this.currentState
    const before = this.linkOpen ? this.currentState : this.currentState === 'idle' ? 'idle' : 'disconnected'
    if (!this.linkOpen) this.setState('requesting')
    let transport: Transport
    try {
      transport = await pick()
    } catch (error) {
      const failure = error instanceof TransportError ? error : mapGattError(error, 'choosing a band')
      this.note(`device picker: ${detailOf(failure)}`)
      if (!this.linkOpen) this.setState(failure.code === 'cancelled' || failure.code === 'unsupported' ? before : 'error', failure.message)
      return this.currentState
    }
    return this.connect(transport, options)
  }

  /** Connects to a transport and runs the handshake. Resolves with the state reached; never rejects. */
  async connect(transport: Transport, options: ConnectOptions = {}): Promise<BandState> {
    if (this.transport) await this.disconnect()
    const epoch = ++this.epoch
    const log = this.deps.log
    this.transport = transport
    this.lastTransport = transport
    this.currentNotice = null
    this.currentMode = null
    this.batteryPct = null
    this.liveReading = null
    this.series = []
    this.dataRange = null
    this.clockOffset = 0
    this.clockVariant = 'classic'
    this.seq = 0
    this.listening = options.listenOnly === true
    this.deframers.clear()
    this.realtimeLogged = 0
    this.historyLogged = 0
    this.probeBytes = 0
    this.progress = IDLE_PROGRESS
    this.setState('connecting')
    this.unhook?.()
    this.unhook = transport.onDisconnect(() => this.onLinkLost(epoch))
    try {
      await transport.connect()
    } catch (error) {
      if (epoch !== this.epoch) return this.currentState
      this.note(`connect failed: ${detailOf(error)}`)
      this.transport = null
      this.setState('error', sentence(error, 'connecting to the band'))
      return this.currentState
    }
    if (epoch !== this.epoch) return this.currentState
    log.setContext({ deviceName: transport.name, generation: transport.generation })
    this.note(`connected to "${transport.name}", generation ${transport.generation}, channels: ${transport.roles().join(', ')}`)
    this.updateDevice({ name: transport.name, generation: transport.generation, lastSeenAt: this.deps.now() })
    // The record is read back before anything else happens, so a screen never shows a connected band without a device.
    await this.deviceWrites
    if (epoch !== this.epoch) return this.currentState
    this.setState('handshaking')
    try {
      if (transport.wire) await this.handshakeBand(transport, transport.wire, options.listenOnly === true, epoch)
      else await this.handshakeStrap(transport)
    } catch (error) {
      if (epoch !== this.epoch) return this.currentState
      await this.handshakeFailed(transport, error)
      return this.currentState
    }
    if (epoch !== this.epoch) return this.currentState
    this.handshakeDoneAt = this.deps.now()
    this.startLiveFlush()
    this.setState('ready')
    return this.currentState
  }

  /** Connects again to the band of the last connection, without the picker. Resolves with the state reached. */
  async reconnect(options: ConnectOptions = {}): Promise<BandState> {
    const transport = this.lastTransport
    if (!transport) {
      this.setState(this.currentState === 'idle' ? 'idle' : 'disconnected', 'There is no band to reconnect to yet. Tap Connect and choose your band.')
      return this.currentState
    }
    return this.connect(transport, options)
  }

  /** Subscribes, logs, and writes only the hello that first contact needs (PROTOCOL.md 5.1 step 5). */
  listenOnly(transport: Transport): Promise<BandState> {
    return this.connect(transport, { listenOnly: true })
  }

  /** Ends the session: stops live heart rate, stores what is buffered and closes the link. */
  async disconnect(): Promise<void> {
    const transport = this.transport
    if (!transport) {
      if (this.currentState !== 'idle') this.setState('disconnected')
      return
    }
    if (this.session && !this.session.cancelled) await this.cancelSync()
    if (this.syncing) await this.syncing.catch(() => undefined)
    if (transport.connected && transport.wire && this.currentMode === 'full') {
      try {
        // Leave the band as it was found: live packets off (PROTOCOL.md 5.6).
        await this.writeCommand(setRealtimeHr(transport.wire, this.takeSeq(), false))
      } catch (error) {
        this.note(`could not switch live heart rate off: ${detailOf(error)}`)
      }
    }
    this.epoch += 1
    await this.endSession()
    try {
      await transport.disconnect()
    } catch (error) {
      this.note(`disconnect: ${detailOf(error)}`)
    }
    this.transport = null
    this.setState('disconnected')
  }

  /** Forgets the band of the last connection: after this, reconnect() has nothing to connect to. */
  async forget(): Promise<void> {
    await this.disconnect()
    this.lastTransport = null
    this.currentDevice = null
    this.batteryPct = null
    this.liveReading = null
    this.series = []
    this.currentNotice = null
    this.progress = IDLE_PROGRESS
    this.setState('idle')
  }

  private onLinkLost(epoch: number): void {
    if (epoch !== this.epoch) return
    this.epoch += 1
    const wasError = this.currentState === 'error'
    const wasSyncing = this.currentState === 'syncing'
    this.note('the link dropped')
    const session = this.session
    if (session) this.finishRound(session, 'link-lost')
    void this.endSession().then(() => {
      this.transport = null
      // A failed handshake keeps its own message; a dropped link gets one.
      if (wasError) return
      const during = wasSyncing ? ' The download stopped; everything received so far is saved, and the next sync continues where the band left off.' : ''
      this.setState('disconnected', `The connection to the band was lost.${during} Hold the band close to this device and tap Reconnect.`)
    })
  }

  /** Everything that has to happen when a connection ends, however it ends. */
  private async endSession(): Promise<void> {
    if (this.liveTimer !== undefined) clearInterval(this.liveTimer)
    if (this.keepAliveTimer !== undefined) clearInterval(this.keepAliveTimer)
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer)
    this.liveTimer = undefined
    this.keepAliveTimer = undefined
    this.probeTimer = undefined
    this.unhook?.()
    this.unhook = null
    for (const waiter of this.waiters.splice(0)) {
      waiter.timer.cancel()
      waiter.reject(new LinkLost())
    }
    for (const deframer of this.deframers.values()) deframer.reset()
    this.liveReading = null
    this.updateDevice({ lastSeenAt: this.deps.now() })
    await this.flushProbe()
    await this.flushLive(true)
    await this.deps.log.flush().catch(() => undefined)
  }

  // -------------------------------------------------------------- writing

  private takeSeq(): number {
    this.seq = nextSeq(this.seq)
    return this.seq
  }

  /** The only way a frame reaches the band's command channel. */
  private async writeCommand(built: BuiltCommand): Promise<void> {
    const transport = this.transport
    if (!transport || !transport.wire) throw new LinkLost()
    assertSafeFrame(transport.wire, built.bytes)
    this.deps.log.frame('tx', 'commandWrite', built.bytes, this.deps.now())
    // With response, as every working client writes (PROTOCOL.md 1.1).
    await transport.write('commandWrite', built.bytes, true)
  }

  private expect(cmd: number, seq: number, timeoutMs: number): Promise<ParsedResponse> {
    return new Promise<ParsedResponse>((resolve, reject) => {
      const waiter: Waiter = {
        cmd,
        seq,
        resolve,
        reject,
        timer: patientTimeout(
          () => {
            this.waiters = this.waiters.filter((w) => w !== waiter)
            reject(new ReplyTimeout(`${commandName(cmd)} seq ${seq}`))
          },
          timeoutMs,
          this.deps.now,
        ),
      }
      this.waiters.push(waiter)
    })
  }

  private cancelWaiter(cmd: number, seq: number): void {
    for (const waiter of this.waiters.filter((w) => w.cmd === cmd && w.seq === seq)) {
      waiter.timer.cancel()
      waiter.reject(new LinkLost())
    }
    this.waiters = this.waiters.filter((w) => !(w.cmd === cmd && w.seq === seq))
  }

  /** Writes a command and waits for its answer (a PENDING reply keeps waiting for the real one). */
  private async request(built: BuiltCommand, timeoutMs: number): Promise<ParsedResponse> {
    const reply = this.expect(built.cmd, built.seq, timeoutMs)
    reply.catch(() => undefined)
    try {
      await this.writeCommand(built)
    } catch (error) {
      this.cancelWaiter(built.cmd, built.seq)
      throw error
    }
    return reply
  }

  /**
   * One handshake step: the command, a timeout, and one retry when the band did not answer or
   * the write failed for a passing reason. A FAILURE or UNSUPPORTED answer is returned, not
   * retried (PROTOCOL.md 5.5). Returns null when both attempts went unanswered.
   */
  private async step(label: string, build: (seq: number) => BuiltCommand, timeoutMs: number = this.deps.timings.replyMs): Promise<ParsedResponse | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.request(build(this.takeSeq()), timeoutMs)
      } catch (error) {
        if (error instanceof LinkLost || error instanceof CommandRefusedError) throw error
        if (error instanceof TransportError && (error.code === 'security' || error.code === 'disconnected')) throw error
        this.note(`${label}: attempt ${attempt + 1} of 2 failed (${detailOf(error)})`)
      }
    }
    return null
  }

  /**
   * Sends one read-only command by hand, for the diagnostics screen. Anything that is not on
   * SAFE_COMMANDS is refused before a single byte is written, and so is every allowed command
   * that changes the band (clock, broadcast, history acknowledgement).
   */
  async sendCommand(cmd: number, body: readonly number[] = [0x00]): Promise<ParsedResponse | null> {
    const transport = this.transport
    const generation: WhoopGeneration = transport?.wire ?? 'whoop5'
    // Built first: an opcode off the allowlist is refused even with no band connected.
    const built = buildCommand(generation, cmd, nextSeq(this.seq), body)
    if (built.effect !== 'read') throw new CommandRefusedError(generation, cmd, 'only read-only commands may be sent by hand')
    if (!transport?.wire || !transport.connected) throw new TransportError('disconnected', 'sending a command', 'No band is connected, so there is nothing to send the command to.')
    if (this.session) throw new CommandRefusedError(generation, cmd, 'no other command may be sent while history is downloading')
    this.seq = built.seq
    try {
      return await this.request(built, this.deps.timings.replyMs)
    } catch (error) {
      if (error instanceof ReplyTimeout) return null
      throw error
    }
  }

  // -------------------------------------------------------------- handshake

  private async subscribeAll(transport: Transport, wire: WhoopGeneration, renew: boolean): Promise<string[]> {
    const failed: string[] = []
    const offered = new Set(transport.roles())
    for (const role of PROFILES[wire].subscribeOrder) {
      if (!offered.has(role)) continue
      try {
        await transport.subscribe(role, (chunk) => this.onChunk(role, chunk), { renew })
      } catch (error) {
        this.note(`subscribe ${role}${renew ? ' (after the first write)' : ''} failed: ${detailOf(error)}`)
        // A failed diagnostics subscription must not abort the connection (PROTOCOL.md 1.1).
        if (PROFILES[wire].characteristics[role].required) failed.push(role)
        if (error instanceof TransportError && error.code === 'disconnected') throw error
      }
    }
    return failed
  }

  private async subscribeStandard(transport: Transport): Promise<boolean> {
    const offered = new Set(transport.roles())
    let heart = false
    if (offered.has('heartRate')) {
      try {
        await transport.subscribe('heartRate', (chunk) => this.onHeartRate(chunk))
        heart = true
      } catch (error) {
        this.note(`subscribe heartRate failed: ${detailOf(error)}`)
      }
    }
    if (offered.has('batteryLevel')) {
      try {
        await transport.subscribe('batteryLevel', (chunk) => this.setBattery(parseBatteryLevel(chunk), null, 'standard battery service'))
      } catch (error) {
        this.note(`subscribe batteryLevel failed: ${detailOf(error)}`)
      }
    }
    return heart
  }

  private async readStandard(transport: Transport, useBattery: boolean): Promise<void> {
    try {
      const level = await transport.read('batteryLevel')
      const percent = level ? parseBatteryLevel(level) : null
      if (percent !== null) {
        // A WHOOP 4.0 may report a constant 100 here (PROTOCOL.md 1.2), so a band's own reply is preferred.
        if (useBattery) this.setBattery(percent, null, 'standard battery service')
        else this.note(`standard battery service reads ${percent} %`)
      }
    } catch (error) {
      this.note(`read batteryLevel failed: ${detailOf(error)}`)
    }
    for (const role of ['firmwareRevision', 'modelNumber', 'hardwareRevision'] as const) {
      try {
        const value = await transport.read(role)
        if (!value) continue
        const text = parseDeviceInfoString(value).slice(0, 40)
        this.note(`${role}: ${text}`)
        if (role === 'modelNumber') this.deps.log.setContext({ model: text })
        if (role === 'firmwareRevision' && !this.currentDevice?.firmware && !transport.wire) {
          this.deps.log.setContext({ firmware: text })
          this.updateDevice({ firmware: text })
        }
      } catch (error) {
        this.note(`read ${role} failed: ${detailOf(error)}`)
      }
    }
  }

  /** A standard heart-rate strap: live heart rate and intervals, battery when offered, no history. */
  private async handshakeStrap(transport: Transport): Promise<void> {
    const heart = await this.subscribeStandard(transport)
    if (!heart) {
      throw new TransportError('missing', 'subscribing to heart rate', `The device connected but would not send its heart rate. ${TRY_AGAIN}`)
    }
    await this.readStandard(transport, true)
    this.currentMode = 'heart-rate'
  }

  private async handshakeBand(transport: Transport, wire: WhoopGeneration, listen: boolean, epoch: number): Promise<void> {
    const t = this.deps.timings
    // Before the first write a WHOOP 5.0 may refuse these, or accept them and never use them (PROTOCOL.md 5.1 step 4).
    await this.subscribeAll(transport, wire, false)

    // The first write with response is what makes the phone and the band encrypt the link.
    let helloReply: ParsedResponse | null = null
    let failedRoles: string[] = []
    for (let attempt = 0; attempt < 2 && !helloReply; attempt++) {
      const built = wire === 'whoop5' ? hello(wire) : hello(wire, this.takeSeq())
      if (wire === 'whoop5') this.seq = GEN5_HELLO_SEQ
      this.awaitingHello = true
      const reply = this.expect(built.cmd, built.seq, t.replyMs)
      reply.catch(() => undefined)
      try {
        await this.writeCommand(built)
      } catch (error) {
        this.cancelWaiter(built.cmd, built.seq)
        this.awaitingHello = false
        if (error instanceof TransportError && error.code === 'security') throw error
        if (attempt === 1 || (error instanceof TransportError && error.code === 'disconnected')) throw error
        this.note(`hello write failed, trying once more: ${detailOf(error)}`)
        continue
      }
      // Subscriptions made before the link was encrypted are dead: make them again (PROTOCOL.md 5.1 step 6).
      failedRoles = await this.subscribeAll(transport, wire, true)
      try {
        helloReply = await reply
      } catch (error) {
        if (error instanceof LinkLost) throw error
        this.note(`no hello reply on attempt ${attempt + 1} of 2`)
      }
    }
    this.awaitingHello = false
    if (epoch !== this.epoch) throw new LinkLost()
    if (failedRoles.length > 0) {
      throw new TransportError('security', 'subscribing to the band', `The band would not send on its ${failedRoles.join(' and ')} channel, which usually means it did not accept this device as paired. ${TRY_AGAIN} If that does not help, put the band in pairing mode (tap it firmly and repeatedly on the sensor side until the lights flash blue) and connect again.`)
    }
    if (!helloReply) {
      throw new TransportError('timeout', 'waiting for the band to answer the first command', `The band connected but did not answer Ember's first question. ${TRY_AGAIN}`)
    }
    const info = helloReply.hello
    if (helloReply.result !== 'success' || !info) {
      this.note(`hello reply: result ${helloReply.result}, ${helloReply.body.length} body bytes, shape not recognised`)
    } else {
      // Never the serial number or the key bytes (PROTOCOL.md 6.6).
      this.note(`hello: firmware ${info.firmware ?? 'not in reply'}, battery ${info.batteryPercent ?? '?'} %, charging ${info.charging}, band clock ${info.clock.plausible ? new Date(info.clock.unix * 1000).toISOString() : 'not set'}, on wrist ${info.wristOn ?? '?'}, heart-rate broadcast ${info.hrBroadcast ?? '?'}`)
      if (info.firmware) {
        this.deps.log.setContext({ firmware: info.firmware })
        this.updateDevice({ firmware: info.firmware })
      }
      this.setBattery(info.batteryPercent, info.charging, 'hello reply')
    }
    const heart = await this.subscribeStandard(transport)
    await this.readStandard(transport, false)
    if (listen) {
      this.currentMode = 'listen'
      this.setNotice('Listening only: Ember asked the band nothing beyond its first hello and is recording everything the band sends. Share the diagnostics log when you have seen enough.')
      return
    }

    if (wire === 'whoop4') {
      const version = await this.step('firmware version', (seq) => reportVersion(wire, seq))
      if (version?.version) {
        this.deps.log.setContext({ firmware: version.version.harvard })
        this.updateDevice({ firmware: version.version.harvard })
      }
    }
    await this.syncClock(wire, info?.clock)
    const battery = await this.step('battery level', (seq) => getBatteryLevel(wire, seq))
    if (battery?.battery) this.setBattery(battery.battery.percent, null, `battery command, raw ${battery.battery.raw}`)
    const range = await this.step('data range', (seq) => getDataRange(wire, seq), t.dataRangeMs)
    if (range?.dataRange) {
      this.dataRange = range.dataRange
      const d = range.dataRange
      this.note(`data range: ${d.pagesBehind} pages waiting (trim ${d.trimPage}, write ${d.writePage}, capacity ${d.capacityPages}), oldest ${d.oldestUnix ?? 'unknown'}, newest ${d.newestUnix ?? 'unknown'}`)
    } else {
      this.note(`data range: ${range ? `result ${range.result}, ${range.body.length} body bytes, layout not recognised` : 'no answer'}`)
    }
    const liveOn = await this.step('live heart rate', (seq) => setRealtimeHr(wire, seq, true))
    if (!liveOn || liveOn.result !== 'success') {
      this.note(`live heart rate: ${liveOn ? liveOn.result : 'no answer'}`)
      if (!heart) this.setNotice('The band connected but would not start live heart rate. History may still download; if it does not, share the diagnostics log.')
    }
    this.currentMode = 'full'
    this.keepAliveTimer = setInterval(() => this.keepAlive(wire), t.keepAliveMs)
  }

  /** NOOP re-arms live heart rate every 30 s while connected; never during a history transfer (PROTOCOL.md 5.3). */
  private keepAlive(wire: WhoopGeneration): void {
    if (this.currentState !== 'ready' || this.currentMode !== 'full' || this.session) return
    const built = setRealtimeHr(wire, this.takeSeq(), true)
    this.request(built, this.deps.timings.replyMs).catch((error: unknown) => this.note(`keep-alive: ${detailOf(error)}`))
  }

  /**
   * Reads the band clock and sets it only when it is lost or more than 5 s from the phone's.
   * PROTOCOL.md 3.4 and 5.1 step 8: a WHOOP 5.0 without a clock discards sensor data, so a
   * client that only reads still has to set it; a clock that is already right is left alone,
   * because SET_CLOCK is a lasting change and the phone's clock is not better than a good one.
   */
  private async syncClock(wire: WhoopGeneration, fromHello: BandTime | undefined): Promise<void> {
    const read = async (): Promise<BandTime | null> => {
      const forms: ClockOptions[] = wire === 'whoop4' ? [{}, { whoop4Form: 'short' }] : this.clockVariant === 'new' ? [{ variant: 'new' }] : [{}, { variant: 'new' }]
      for (const form of forms) {
        const reply = await this.step('read clock', (seq) => getClock(wire, seq, form))
        if (reply?.result === 'success' && reply.clock) {
          if (form.variant === 'new') this.clockVariant = 'new'
          return reply.clock
        }
        this.note(`read clock (${form.variant ?? form.whoop4Form ?? 'classic'}): ${reply ? reply.result : 'no answer'}`)
      }
      return null
    }
    const phoneUnix = () => this.deps.now() / 1000
    let band = (await read()) ?? fromHello ?? null
    const off = band ? band.unixRaw - phoneUnix() : null
    if (band && band.plausible && off !== null && Math.abs(off) <= CLOCK_TOLERANCE_SECONDS) {
      this.note(`band clock is ${off.toFixed(1)} s from this device: left as it is`)
      return
    }
    this.note(band ? `band clock is ${band.plausible ? `${(off ?? 0).toFixed(0)} s off` : 'not set'}: setting it` : 'band clock could not be read: setting it')
    try {
      const forms: ClockOptions[] = wire === 'whoop4' ? [{}, { whoop4Form: 'short' }] : [{ variant: this.clockVariant }]
      for (const form of forms) {
        // Firmware 41.17.x acts on the padded shape, newer WHOOP 4.0 firmware on the short one; each ignores the other.
        const reply = await this.step('set clock', (seq) => setClock(wire, seq, this.deps.now(), form))
        this.note(`set clock (${form.variant ?? form.whoop4Form ?? 'classic'}): ${reply ? reply.result : 'no answer'}`)
      }
    } catch (error) {
      if (!(error instanceof CommandRefusedError)) throw error
      // setClock refuses a phone clock outside 2023..2100 rather than write it to the band.
      this.note(`clock not set: ${error.message}`)
      this.setNotice('The clock of this device looks wrong, so Ember did not copy it to the band. Check the date and time of this device.')
    }
    band = (await read()) ?? band
    if (!band) return
    if (band.plausible && Math.abs(band.unixRaw - phoneUnix()) <= CLOCK_TOLERANCE_SECONDS) {
      this.note('band clock now agrees with this device')
      return
    }
    // A band that will not take a clock counts from 1970: shift its timestamps instead (PROTOCOL.md 3.4).
    this.clockOffset = clockOffsetFor(band.unixRaw, phoneUnix())
    this.note(`band clock still ${band.plausible ? 'off' : 'not set'} after setting; decoding with an offset of ${this.clockOffset} s`)
    if (this.clockOffset !== 0) this.setNotice('The band would not take the time from this device. Ember is correcting its timestamps itself; older records may carry wrong times.')
  }

  /** Unknown territory: say so plainly, keep the link and the log going, and fall back to the standard heart-rate service. */
  private async handshakeFailed(transport: Transport, error: unknown): Promise<void> {
    this.awaitingHello = false
    this.note(`handshake failed: ${detailOf(error)}`)
    const open = transport.connected
    let live = false
    if (open && transport.wire) {
      live = await this.subscribeStandard(transport).catch(() => false)
      if (live) this.currentMode = 'heart-rate'
    }
    if (!open) this.transport = null
    const base = sentence(error, 'introducing Ember to the band')
    const tail = open ? ` ${SHARE_LOG}${live ? ' Live heart rate may still appear, because the band offers it without pairing.' : ''}` : ''
    if (open) this.startLiveFlush()
    this.setState('error', base + tail)
  }

  // -------------------------------------------------------------- incoming

  private onChunk(role: TransportRole, chunk: Uint8Array): void {
    const transport = this.transport
    if (!transport?.wire) return
    let deframer = this.deframers.get(role)
    if (!deframer) {
      deframer = new Deframer(transport.wire, { partialTimeoutMs: this.deps.timings.partialFrameMs })
      this.deframers.set(role, deframer)
    }
    const { frames, problems } = deframer.push(chunk, this.deps.monotonic())
    for (const problem of problems) {
      this.note(`${role}: ${problem.reason} at byte ${problem.offset}, ${problem.length} bytes${problem.type !== undefined ? `, packet type ${problem.type}` : ''}, starts ${bytesToHex(problem.head)}`)
      const batch = this.session?.batch
      // A lost history record: the batch must not be acknowledged, the band will send it again (PROTOCOL.md 5.3 step 5).
      if (batch && ((problem.reason === 'crc32' && problem.type === PacketType.HISTORICAL_DATA) || problem.reason === 'timeout')) {
        batch.damaged = problem.reason === 'crc32' ? 'a history record failed its checksum' : 'a frame was cut short'
      }
    }
    if (problems.length > 0 && !this.session) {
      // While the hello reply is awaited the bytes may hold the serial number: only their start is kept.
      this.deps.log.raw('rx', role, chunk, this.deps.now(), 'notification the deframer could not use in full', this.awaitingHello && role === 'commandResponse' ? 16 : undefined)
      this.probe(chunk, role === 'commandResponse' && this.awaitingHello)
    }
    for (const frame of frames) this.onFrame(role, frame)
  }

  private onFrame(role: TransportRole, frame: Frame): void {
    const now = this.deps.now()
    const log = this.deps.log
    const session = this.session
    // The idle watchdog is re-armed by records, events and console text here, and by metadata
    // further down, where a repeated end of batch can be told apart (it must not keep a dead transfer alive).
    if (session && (frame.type === PacketType.HISTORICAL_DATA || frame.type === PacketType.EVENT || frame.type === PacketType.CONSOLE_LOGS)) {
      this.armIdle(session)
    }

    // History records are routed by type alone and decoded after they are stored.
    if (frame.type === PacketType.HISTORICAL_DATA) {
      if (this.historyLogged < 3) {
        this.historyLogged += 1
        log.frame('rx', role, frame.bytes, now)
      }
      if (session) this.appendToBatch(session, frame)
      else {
        this.note('a history record arrived outside a download; kept as a probe frame')
        this.probe(frame.bytes, false)
      }
      return
    }

    const parsed = parseFrame(frame, this.parseOptions())
    if (parsed.kind === 'realtime') {
      this.realtimeLogged += 1
      // The first packets in full, then one in thirty, so live heart rate cannot push the handshake out of the log.
      if (this.realtimeLogged <= 5) log.frame('rx', role, frame.bytes, now)
      else if (this.realtimeLogged % 30 === 0) log.summary('rx', role, [frame.bytes], now, `[live packet ${this.realtimeLogged}; 29 of every 30 are not logged]`)
      this.lastRealtimeAt = now
      const stamped: BandSample = parsed.sample ?? { ts: Math.floor(now / 1000), hr: parsed.hrRaw, rr: parsed.rrRaw }
      this.onLiveSample(cleanSample(stamped, undefined), now)
      return
    }
    log.frame('rx', role, frame.bytes, now)
    // Listening: every frame is kept, except the hello reply with its serial number and key bytes.
    if (this.listening && !(parsed.kind === 'response' && (parsed.cmd === Cmd.GET_HELLO || parsed.cmd === Cmd.GET_HELLO_HARVARD))) this.probe(frame.bytes, false)

    switch (parsed.kind) {
      case 'response': {
        if (parsed.result === 'pending') return
        const waiter = this.waiters.find((w) => w.cmd === parsed.cmd && w.seq === parsed.originSeq)
        if (!waiter) return
        waiter.timer.cancel()
        this.waiters = this.waiters.filter((w) => w !== waiter)
        waiter.resolve(parsed)
        return
      }
      case 'event':
        if (parsed.battery) this.setBattery(parsed.battery.percent, parsed.battery.charging ?? null, 'battery event')
        if (session?.batch) this.appendToBatch(session, frame)
        return
      case 'metadata':
        if (!session) {
          this.note('history metadata arrived outside a download; ignored')
          return
        }
        if (parsed.meta === 'start') {
          this.armIdle(session)
          if (session.batch && session.batch.frames.length > 0) this.storeUnacknowledged(session, session.batch, 'a new batch started before the previous one ended')
          session.batch = { started: true, frames: [frame], bytes: frame.bytes.length, damaged: null }
        } else if (parsed.meta === 'end') {
          this.onBatchEnd(session, parsed, frame)
        } else if (parsed.meta === 'complete') {
          if (session.batch && session.batch.frames.length > 0) this.storeUnacknowledged(session, session.batch, 'the band said it was done in the middle of a batch')
          session.batch = null
          this.finishRound(session, 'complete')
        } else {
          this.armIdle(session)
          this.appendToBatch(session, frame)
          this.unknownFrame(frame, parsed.problem)
        }
        return
      case 'console':
        if (session?.batch) this.appendToBatch(session, frame)
        return
      case 'other':
      case 'malformed':
        if (session?.batch) this.appendToBatch(session, frame)
        this.unknownFrame(frame, parsed.kind === 'malformed' ? parsed.problem : `packet type ${parsed.typeName}`)
        return
      default:
        return
    }
  }

  private unknownFrame(frame: Frame, why: string): void {
    this.note(`frame Ember cannot decode: ${why}`)
    if (!this.session?.batch && !this.listening) this.probe(frame.bytes, false)
    this.setNotice('Your band sent data Ember does not understand yet. Nothing is lost: it is kept on this device, and sharing the diagnostics log from this screen will help to decode it.')
  }

  /** Keeps bytes the core could not use as a 'probe' chunk, written in small batches and capped per connection. */
  private probe(bytes: Uint8Array, sensitive: boolean): void {
    if (sensitive || this.probeBytes + bytes.length > PROBE_CAP_BYTES) return
    this.probeBytes += bytes.length
    this.probeFrames.push(bytes.slice())
    if (this.probeFrames.length >= 64) void this.flushProbe()
    else if (this.probeTimer === undefined) this.probeTimer = setTimeout(() => void this.flushProbe(), this.deps.timings.probeFlushMs)
  }

  private async flushProbe(): Promise<void> {
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer)
    this.probeTimer = undefined
    const frames = this.probeFrames
    const id = (this.transport ?? this.lastTransport)?.id
    if (frames.length === 0 || !id) return
    this.probeFrames = []
    try {
      await this.deps.storage.writeRawChunk(id, 'probe', frames, this.deps.now())
    } catch (error) {
      this.note(`could not store probe frames: ${detailOf(error)}`)
    }
  }

  // -------------------------------------------------------------- live heart rate

  private onHeartRate(chunk: Uint8Array): void {
    const transport = this.transport
    if (!transport) return
    const now = this.deps.now()
    // R-R words are milliseconds on a WHOOP 5.0 and 1/1024 s everywhere else (PROTOCOL.md 4.6).
    const measurement = parseHeartRateMeasurement(chunk, hrsRrUnit(transport.wire ?? transport.generation))
    this.realtimeLogged += 1
    if (this.realtimeLogged <= 5 || this.realtimeLogged % 30 === 0) {
      this.deps.log.raw('rx', 'heartRate', chunk, now, measurement ? `standard heart rate ${measurement.hrRaw} bpm, rr ${measurement.rrRaw.join(' ')}, contact ${measurement.contact}` : 'standard heart rate, too short to read')
    }
    if (!measurement) return
    // The band's own live packets are preferred while they flow; the standard service is the fallback.
    if (now - this.lastRealtimeAt < 3000) return
    const sample = heartRateSample(measurement, now / 1000)
    if (!sample) return
    this.onLiveSample(cleanSample(sample, measurement.contact === 'not-detected' ? false : undefined), now)
  }

  private onLiveSample(sample: BandSample | null, now: number): void {
    if (!sample) return
    this.liveReading = { hr: sample.hr, rr: sample.rr, at: now }
    const cutoff = now - LIVE_SERIES_MS
    this.series = [...this.series.filter((point) => point.t >= cutoff), { t: now, hr: sample.hr }]
    this.liveBatcher.add([sample])
    this.emit('live', this.liveReading)
  }

  private startLiveFlush(): void {
    if (this.liveTimer !== undefined) clearInterval(this.liveTimer)
    this.liveTimer = setInterval(() => void this.flushLive(false), this.deps.timings.liveFlushMs)
  }

  /** Hands buffered live samples to the health store: whole minutes every 30 s, everything when the session ends. */
  private async flushLive(final: boolean): Promise<void> {
    const batcher = this.liveBatcher
    if (final) this.liveBatcher = new MinuteBatcher('live', this.deps.ingest)
    try {
      await batcher.flush(final)
      if (final) {
        const days = batcher.totals.days
        if (days.length > 0) await this.deps.recompute(days, this.deps.now())
      }
    } catch (error) {
      this.note(`could not store live heart rate: ${detailOf(error)}`)
    }
  }

  // -------------------------------------------------------------- history download

  /**
   * Downloads the history the band holds, following PROTOCOL.md 5.3 and 5.4. Resolves when
   * the download has ended, however it ended; never rejects. A second call while one is
   * running returns the same promise.
   */
  syncNow(options: SyncOptions = {}): Promise<SyncResult> {
    if (this.syncing) return this.syncing
    const refusal = this.syncRefusal()
    if (refusal) {
      this.setProgress({ ...IDLE_PROGRESS, message: refusal, outcome: 'refused' })
      return Promise.resolve({ outcome: 'refused', records: 0, batches: 0, bytes: 0, from: null, to: null, minutes: 0, days: [], message: refusal })
    }
    const run = this.runSync(options).finally(() => {
      this.syncing = null
    })
    this.syncing = run
    return run
  }

  private syncRefusal(): string | null {
    const transport = this.transport
    if (!transport || !transport.connected || this.currentState !== 'ready') {
      return this.currentState === 'error' ? 'History cannot be downloaded until the band has answered the handshake. Reconnect and try again.' : 'Connect to your band first; history is downloaded over the open connection.'
    }
    if (this.currentMode === 'listen') return 'Listen-only mode asks the band for nothing. Reconnect normally to download history.'
    if (!transport.wire || this.currentMode !== 'full') return 'This device only sends live heart rate; it has no stored history to download.'
    return null
  }

  /** Stops a running download. The band keeps everything that was not acknowledged. */
  async cancelSync(): Promise<void> {
    const session = this.session
    if (!session || session.cancelled) return
    session.cancelled = true
    await this.abortTransfer('the download was cancelled')
    this.finishRound(session, 'cancelled')
  }

  private async abortTransfer(why: string): Promise<void> {
    const transport = this.transport
    if (!transport?.wire || !transport.connected) return
    this.note(`stopping the transfer: ${why}`)
    try {
      await this.writeCommand(abortHistory(transport.wire, this.takeSeq()))
    } catch (error) {
      this.note(`could not stop the transfer: ${detailOf(error)}`)
    }
  }

  private armIdle(session: SyncSession): void {
    session.idleTimer?.cancel()
    if (!session.finish) return
    session.idleTimer = patientTimeout(
      () => {
        this.note(`nothing from the band for ${Math.round(this.deps.timings.historyIdleMs / 1000)} s: ending this transfer`)
        this.finishRound(session, 'quiet')
      },
      this.deps.timings.historyIdleMs,
      this.deps.now,
    )
  }

  private finishRound(session: SyncSession, outcome: SyncOutcome): void {
    session.idleTimer?.cancel()
    session.idleTimer = undefined
    const finish = session.finish
    session.finish = null
    if (!finish) return
    // Whatever was received of an unfinished batch is kept; the band still holds it and sends it again.
    if (session.batch && session.batch.frames.length > 0 && outcome !== 'complete') {
      this.storeUnacknowledged(session, session.batch, `the transfer ended (${outcome}) in the middle of a batch`)
    }
    session.batch = null
    finish(outcome)
  }

  private appendToBatch(session: SyncSession, frame: Frame): void {
    // A record with no start before it (the start was lost) still belongs to a batch.
    session.batch ??= { started: false, frames: [], bytes: 0, damaged: null }
    session.batch.frames.push(frame)
    session.batch.bytes += frame.bytes.length
  }

  /** Saves a batch that will not be acknowledged, then decodes it like any other. */
  private storeUnacknowledged(session: SyncSession, batch: Batch, why: string): void {
    this.note(`keeping ${batch.frames.length} frames without acknowledging: ${why}`)
    session.saveChain = session.saveChain.then(async () => {
      const id = await this.saveBatch(session, batch)
      if (id !== null) this.queueIngest(session, batch, id)
    })
  }

  /** Writes a batch to rawChunks. Resolves with the chunk id once the write has completed, or null when it failed. */
  private async saveBatch(session: SyncSession, batch: Batch): Promise<number | null> {
    const id = (this.transport ?? this.lastTransport)?.id
    if (!id || session.failure?.outcome === 'save-failed') return null
    try {
      const chunkId = await this.deps.storage.writeRawChunk(id, 'history', batch.frames.map((frame) => frame.bytes), this.deps.now())
      if (this.clockOffset !== 0) await this.deps.storage.noteClockOffset(id, chunkId, this.clockOffset)
      return chunkId
    } catch (error) {
      this.note(`saving a batch failed: ${detailOf(error)}`)
      session.failure = {
        outcome: 'save-failed',
        message: 'Ember could not save what the band sent, so it stopped the download before telling the band to let go of anything. Nothing is lost: the band still holds it. Free some storage on this device (or leave private browsing) and sync again.',
      }
      return null
    }
  }

  private onBatchEnd(session: SyncSession, end: HistoryEndMeta, frame: Frame): void {
    const token = bytesToHex(end.token)
    if (session.lastToken === token) {
      // The band repeats an unanswered end about every 2.5 s (PROTOCOL.md 5.5).
      this.note(`repeat of the end of batch ${token}; already being handled`)
      return
    }
    session.lastToken = token
    this.armIdle(session)
    const batch: Batch = session.batch ?? { started: false, frames: [], bytes: 0, damaged: null }
    batch.frames.push(frame)
    batch.bytes += frame.bytes.length
    session.batch = null
    if (!batch.started) {
      // An end with no start in this transfer may belong to a batch from before it was (re)started:
      // its records are not known to be stored, so the band must keep them.
      this.storeUnacknowledged(session, batch, 'an end of batch arrived without its start')
      return
    }
    const epoch = session.epoch
    const received = batch.frames.length
    this.deps.log.summary('rx', 'data', batch.frames.map((f) => f.bytes), this.deps.now(), `[batch: ${received} frames received, band counted ${end.packetCount}]`)

    session.saveChain = session.saveChain.then(async () => {
      // 1. Save. Nothing below runs until the write has completed.
      const chunkId = await this.saveBatch(session, batch)
      if (chunkId === null) {
        await this.abortTransfer('saving failed')
        this.finishRound(session, 'save-failed')
        return
      }
      this.queueIngest(session, batch, chunkId)
      this.setProgress({ batches: this.progress.batches + 1, bytes: this.progress.bytes + batch.bytes, remaining: this.remainingAfter(session, end) })

      // 2. Decide whether the band may let go of the batch (PROTOCOL.md 5.3 step 5).
      if (end.tokenProblem) {
        this.note(`end of batch not acknowledged: ${end.tokenProblem}`)
        this.finishRound(session, 'caught-up')
        return
      }
      if (batch.damaged) {
        this.note(`end of batch not acknowledged: ${batch.damaged}`)
        this.finishRound(session, 'damaged')
        return
      }
      const transport = this.transport
      if (epoch !== this.epoch || !transport?.wire || !transport.connected) {
        this.note('end of batch not acknowledged: the connection that received it is gone')
        return
      }
      if (session.cancelled || session.failure) return
      if (session.dryRun) {
        await this.abortTransfer('dry run: one batch received and stored, nothing acknowledged')
        this.finishRound(session, 'dry-run')
        return
      }

      // 3. Acknowledge with the band's own token, unchanged.
      const delays = this.deps.timings.ackRetryMs
      for (let attempt = 0; ; attempt++) {
        try {
          await this.writeCommand(ackHistory(transport.wire, this.takeSeq(), end))
          session.ackedInRound += 1
          session.damageRetries = 0
          return
        } catch (error) {
          this.note(`acknowledgement attempt ${attempt + 1} failed: ${detailOf(error)}`)
          const delay = delays[attempt]
          if (error instanceof CommandRefusedError || delay === undefined || epoch !== this.epoch) break
          await sleep(delay)
          if (epoch !== this.epoch) break
        }
      }
      if (epoch !== this.epoch) return
      session.failure = { outcome: 'ack-failed', message: 'The band stopped accepting Ember\'s confirmations, so the download was stopped and the connection closed. Everything received is saved. Hold the band close, reconnect and sync again.' }
      this.finishRound(session, 'ack-failed')
    })
  }

  private remainingAfter(session: SyncSession, end: HistoryEndMeta): SyncRemaining | null {
    const range = this.dataRange
    if (!range || end.tokenProblem || end.trimPage >= range.capacityPages) return null
    // Pages between the band's new trim position and where it was writing at connect, through the ring (PROTOCOL.md 3.6).
    const pages = range.writePage >= end.trimPage ? range.writePage - end.trimPage : range.writePage + (range.capacityPages - end.trimPage)
    if (pages > range.pagesBehind && pages > range.capacityPages / 2) return { pages: 0, fraction: 1, seconds: 0 }
    session.firstRemaining ??= Math.max(pages, range.pagesBehind)
    const first = session.firstRemaining
    const fraction = first > 0 ? Math.min(1, Math.max(0, 1 - pages / first)) : 1
    const elapsed = (this.deps.now() - session.startedAt) / 1000
    const done = first - pages
    const seconds = done > 0 && elapsed > 0 ? Math.round((elapsed * pages) / done) : null
    return { pages, fraction, seconds: seconds !== null && Number.isFinite(seconds) ? seconds : null }
  }

  private queueIngest(session: SyncSession, batch: Batch, chunkId: number): void {
    session.ingestChain = session.ingestChain.then(async () => {
      const decoded = decodeHistoryFrames(batch.frames, this.parseOptions())
      let fresh = 0
      for (const key of decoded.keys) {
        if (session.seen.has(key)) continue
        session.seen.add(key)
        fresh += 1
      }
      session.unknownRecords += decoded.unknownRecords
      session.untimedRecords += decoded.untimedRecords
      session.lastRecordUnix = Math.max(session.lastRecordUnix, decoded.lastUnix)
      session.batcher.add(decoded.samples, chunkId)
      const from = decoded.firstUnix > 0 ? decoded.firstUnix * 1000 : null
      const to = decoded.lastUnix > 0 ? decoded.lastUnix * 1000 : null
      this.setProgress({
        records: this.progress.records + fresh,
        from: from === null ? this.progress.from : this.progress.from === null ? from : Math.min(this.progress.from, from),
        to: to === null ? this.progress.to : this.progress.to === null ? to : Math.max(this.progress.to, to),
      })
      if (session.batcher.size >= 600) {
        try {
          await session.batcher.flush(false)
        } catch (error) {
          this.note(`could not store decoded samples: ${detailOf(error)}; the raw frames are kept and will be decoded again later`)
        }
      }
    })
  }

  private runRound(session: SyncSession, wire: WhoopGeneration): Promise<SyncOutcome> {
    return new Promise<SyncOutcome>((resolve) => {
      session.finish = resolve
      session.batch = null
      session.lastToken = null
      session.ackedInRound = 0
      this.armIdle(session)
      // The stream itself is the confirmation; the reply to this command is not waited for (PROTOCOL.md 5.3 step 1).
      this.writeCommand(startHistory(wire, this.takeSeq())).catch((error: unknown) => {
        this.note(`could not ask for history: ${detailOf(error)}`)
        session.failure ??= { outcome: 'link-lost', message: sentence(error, 'asking the band for its history') }
        this.finishRound(session, 'link-lost')
      })
    })
  }

  private async runSync(options: SyncOptions): Promise<SyncResult> {
    const transport = this.transport
    const wire = transport?.wire
    if (!transport || !wire) throw new LinkLost()
    const t = this.deps.timings
    const epoch = this.epoch
    const startedAt = this.deps.now()
    const session: SyncSession = {
      epoch,
      dryRun: options.dryRun === true,
      batch: null,
      lastToken: null,
      saveChain: Promise.resolve(),
      ingestChain: Promise.resolve(),
      batcher: new MinuteBatcher('history', this.deps.ingest),
      seen: new Set(),
      finish: null,
      idleTimer: undefined,
      failure: null,
      cancelled: false,
      ackedInRound: 0,
      damageRetries: 0,
      startedAt,
      firstRemaining: null,
      unknownRecords: 0,
      untimedRecords: 0,
      lastRecordUnix: 0,
    }
    this.session = session
    this.progress = { ...IDLE_PROGRESS, running: true, message: 'Asking the band for its history…' }
    this.setState('syncing')
    this.emit('sync', this.progress)

    let outcome: SyncOutcome = 'link-lost'
    try {
      // The newest stored minute is completed, not overwritten, by what arrives now.
      session.batcher.seed(await this.deps.storage.loadHistoryTail(transport.id, this.parseOptions()).catch(() => []))
      const wait = t.preHistoryMs - (startedAt - this.handshakeDoneAt)
      if (wait > 0) await sleep(wait)
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (epoch !== this.epoch || session.cancelled) {
          outcome = session.cancelled ? 'cancelled' : 'link-lost'
          break
        }
        outcome = await this.runRound(session, wire)
        await session.saveChain
        if (session.failure) {
          outcome = session.failure.outcome
          break
        }
        if (outcome === 'damaged' && session.damageRetries < 2 && epoch === this.epoch) {
          // Ask again: the band sends the unacknowledged batch from the start.
          session.damageRetries += 1
          await this.abortTransfer('a record was damaged on the way; asking for the batch again')
          continue
        }
        // A quiet ending after progress is how a deep backlog often pauses: ask again at once (PROTOCOL.md 5.4).
        if (outcome === 'quiet' && session.ackedInRound > 0 && epoch === this.epoch) continue
        break
      }
      if (outcome === 'ack-failed') await transport.disconnect().catch(() => undefined)
    } catch (error) {
      this.note(`download stopped by an unexpected error: ${detailOf(error)}`)
      session.failure ??= { outcome: 'link-lost', message: sentence(error, 'downloading history') }
      outcome = session.failure.outcome
    }

    await session.saveChain.catch(() => undefined)
    await session.ingestChain.catch((error: unknown) => this.note(`decoding stopped: ${detailOf(error)}`))
    this.session = null
    try {
      await session.batcher.flush(true)
    } catch (error) {
      this.note(`could not store decoded samples: ${detailOf(error)}; the raw frames are kept and will be decoded again later`)
    }
    const totals = session.batcher.totals
    try {
      if (totals.days.length > 0) await this.deps.recompute(totals.days, this.deps.now())
    } catch (error) {
      this.note(`recomputing health numbers failed: ${detailOf(error)}`)
    }
    const finished = outcome === 'complete' || outcome === 'caught-up' || outcome === 'quiet'
    const patch: Partial<Omit<BandDevice, 'id'>> = {}
    if (finished) patch.lastSyncAt = this.deps.now()
    if (session.lastRecordUnix > 0) patch.lastRecordTs = session.lastRecordUnix
    if (finished || session.lastRecordUnix > 0) this.updateDevice(patch)
    await this.deps.storage.pruneRawChunks(this.deps.now()).catch((error: unknown) => this.note(`pruning raw frames failed: ${detailOf(error)}`))

    if (session.unknownRecords > 0) {
      this.note(`${session.unknownRecords} records had a layout Ember does not know; their raw frames are kept`)
      this.setNotice('Some of what your band sent is in a format Ember does not understand yet. Nothing is lost: it is kept on this device, and sharing the diagnostics log from this screen will help to decode it.')
    }
    if (session.untimedRecords > 0) this.note(`${session.untimedRecords} records carried a time that is not believable and gave no heart-rate sample`)
    const p = this.progress
    const message = session.failure?.message ?? this.outcomeMessage(outcome, p.records)
    this.note(`download ended: ${outcome}, ${p.records} records in ${p.batches} batches, ${p.bytes} bytes, ${totals.minutes} minute rows`)
    this.setProgress({ running: false, message, outcome, remaining: finished && outcome !== 'quiet' ? null : p.remaining })
    if (epoch === this.epoch && this.currentState === 'syncing') this.setState(outcome === 'ack-failed' ? 'disconnected' : 'ready', outcome === 'ack-failed' ? message : null)
    return { outcome, records: p.records, batches: p.batches, bytes: p.bytes, from: this.progress.from, to: this.progress.to, minutes: totals.minutes, days: totals.days, message }
  }

  private outcomeMessage(outcome: SyncOutcome, records: number): string {
    const got = records === 1 ? '1 record' : `${records} records`
    switch (outcome) {
      case 'complete':
      case 'caught-up':
        return records > 0 ? `Up to date: ${got} downloaded.` : 'Up to date: the band had nothing new. If you expected history, the band may not have been recording (flat battery or a lost clock); wear it for a while and sync again.'
      case 'quiet':
        return records > 0 ? `The band went quiet after ${got}. Everything received is saved; sync again to fetch the rest.` : `The band did not send any history. ${TRY_AGAIN} ${SHARE_LOG}`
      case 'link-lost':
        return `The connection dropped during the download. ${got} received so far are saved, and the next sync continues where the band left off. Hold the band close and reconnect.`
      case 'cancelled':
        return `Download stopped. ${got} received so far are saved; the band keeps the rest.`
      case 'dry-run':
        return `Trial download: ${got} received and saved. Nothing was confirmed to the band, so it still holds everything.`
      case 'damaged':
        return `Part of the download kept arriving damaged, so Ember did not confirm it and the band still holds it. ${got} are saved. Hold the band closer to this device, away from other Bluetooth devices, and sync again.`
      case 'save-failed':
        return 'Ember could not save what the band sent and stopped the download. The band still holds it. Free some storage on this device and sync again.'
      case 'ack-failed':
        return 'The band stopped accepting confirmations. Everything received is saved. Reconnect and sync again.'
      case 'refused':
        return 'History cannot be downloaded right now.'
    }
  }
}
