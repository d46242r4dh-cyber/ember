/**
 * The band session: a state machine that connects, runs the handshake of PROTOCOL.md
 * section 5, streams live heart rate and downloads stored history.
 *
 * The one rule that is never bent: a history batch is written to the database, and that write
 * has completed, before the acknowledgement that lets the band discard the batch is sent.
 * Nothing leaves this file for the band except frames built by commands.ts, and every frame is
 * checked against the allowlist once more on its way out.
 */
import { toISODate } from '@/lib/dates'
import { ingestSamples, recomputeHealth } from '@/lib/health/store'
import type { BandSample, ISODate } from '@/lib/types'
import { bytesToHex } from './bytes'
import { CHECK_LIVE_MS, buildBandCheck, newCheckFacts } from './check'
import type { BandCheck, CheckFacts } from './check'
import {
  CommandRefusedError,
  GEN5_HELLO_SEQ,
  abortHistory,
  ALARM_BUZZ_SECONDS,
  ALARM_BUZZ_SECONDS_FALLBACK,
  ackHistory,
  armAlarm,
  buildCommand,
  clearAlarm as clearAlarmFrame,
  doNotSend,
  framedBodyProblem,
  getBatteryLevel,
  getClock,
  getDataRange,
  hello,
  nextSeq,
  reportVersion,
  safeCommand,
  setClock,
  readAlarm,
  setRealtimeHr,
  startHistory,
  testBuzz as testBuzzFrame,
} from './commands'
import type { BuiltCommand, ClockOptions } from './commands'
import { Cmd, PacketType, commandName } from './constants'
import type { WhoopGeneration } from './constants'
import { SHARE_LOG, downloadEnding } from './endings'
import { Deframer, decodeFrame } from './framing'
import type { Frame, FrameProblem } from './framing'
import { heartRateSample, hrsRrUnit, parseBatteryLevel, parseDeviceInfoString, parseHeartRateMeasurement } from './hrs'
import { BandLog, bandLog } from './log'
import type { EntryOptions } from './log'
import { MAX_ALARM_LEAD_MS, MIN_ALARM_LEAD_MS, deviceZone, nextWakeInstant, wakeTimeText, wakeWords } from './alarmtime'
import type { TimeZoneLike } from './alarmtime'
import { ALARM_DETAIL_DURATION, ALARM_DETAIL_TIME_NOT_AHEAD, alarmClearConfirmed, alarmDetailWords, alarmReadMatches, alarmSetAccepted, buzzReplyKind, clockOffsetFor, parseFrame } from './parse'
import type { AlarmEventInfo, BandTime, DataRangeReply, HistoryEndMeta, ParseOptions, ParsedEvent, ParsedMetadata, ParsedResponse } from './parse'
import { PROFILES } from './profiles'
import * as bandStore from './store'
import { MinuteBatcher, cleanSample, decodeHistoryFrames } from './store'
import type { BandDeviceRecord, IngestFn, RecomputeFn } from './store'
import { patientTimeout } from './timers'
import type { PatientTimer } from './timers'
import { SIM_DEVICE_ID, TransportError, mapGattError, notOwnerError, refusedWithoutTap } from './transport'
import type { OverflowInfo, Transport, TransportErrorCode, TransportRole } from './transport'

export { SUSPEND_SLACK_MS, patientTimeout } from './timers'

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

/**
 * Why a running download is waiting before it asks the band (again). 'band-busy': the band is
 * still in an earlier transfer (one whose last batch was not confirmed), and ignores a new
 * request until it leaves that transfer, about 13 s after it began (PROTOCOL.md 5.5).
 * 'no-start': the band answered the request but did not start sending, so Ember asks again.
 */
export interface SyncWait {
  reason: 'band-busy' | 'no-start'
  /** Whole seconds until Ember asks, rounded up; updated about once a second. */
  seconds: number
  /** When Ember asks, epoch ms. */
  until: number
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
  /** Set while the download waits before asking the band; null otherwise. */
  wait: SyncWait | null
  /** How long this download has waited for the band in all, ms (0 when it never had to). */
  waitedMs: number
  /** How many times the band was asked for history in the current round, at most 3 (the start watchdog asks again). */
  requests: number
  /**
   * Set when the download has ended and the health numbers worked out from it finished last
   * night's sleep (the recompute stored a finished night for today that was not there before).
   */
  nightReady: boolean
  /** True for a download Ember started by itself after connecting (automatic sync); false for one the person started. */
  automatic: boolean
}

/**
 * What this client is doing with the band that must not be cut short; app updates wait for it
 * (src/app/work.ts). Each is true from its start to its end, whichever way it ends.
 */
export interface BandWork {
  /** A download runs: from the tap (or the automatic start), through its waits for the band, to its last save. Also while it waits for an alarm command to end. */
  download: boolean
  /** An alarm or buzz command waits for the band's answer. */
  alarm: boolean
  /** The band check of this connection still collects (the handshake, then until live heart rate arrives or 15 s have passed). */
  check: boolean
}

const NO_WORK: BandWork = { download: false, alarm: false, check: false }

/**
 * How a download ended. 'handed-over': another Ember tab took the band; this page stopped at
 * once, acknowledged nothing more and kept what it had stored. 'no-start': the band answered
 * every request of a round but never started sending (three requests, the last at least 15 s
 * after the first).
 */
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
  | 'handed-over'
  | 'no-start'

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
  /** Ember started this download by itself after connecting (automatic sync). It runs like any other; the log, the progress and the device record say so. */
  automatic?: boolean
}

/**
 * How a connection was made, for the log. 'chooser': the browser's device chooser, from a tap.
 * 'remembered': a band the browser already allowed, found again without the chooser, from a tap.
 * 'same-page': the band this page was connected to before, from a tap. 'automatic': Ember
 * reconnected by itself (page opened, page shown again, or the link dropped).
 */
export type ConnectVia = 'chooser' | 'remembered' | 'same-page' | 'automatic'

export interface ConnectOptions {
  /** Subscribe to everything and log it; write only the hello that first contact needs. */
  listenOnly?: boolean
  /**
   * How the connection is being made. With 'automatic', a failure before the handshake (the
   * link or the service lookup) ends in 'disconnected' with AUTO_FAILED instead of the red
   * error; handshake failures keep their own messages.
   */
  via?: ConnectVia
}

/** What happened when the last connection attempt failed; null after one that worked. */
export interface ConnectFailure {
  code: TransportErrorCode | 'unknown'
  /** Before the handshake (the link or the service lookup), or during it. */
  stage: 'link' | 'handshake'
  message: string
}

export interface BandEvents {
  state: { state: BandState; error: string | null; mode: BandMode | null; notice: string | null }
  device: BandDeviceRecord
  live: LiveReading
  battery: { percent: number; charging: boolean | null }
  sync: SyncProgress
  /**
   * The link dropped by itself (not disconnect(), not release()): the band went out of reach, or
   * a write failed because the link or its handles went stale. Sent at once, before the state
   * turns 'disconnected'. `working` is true when the connection had reached 'ready' (or was
   * downloading): only then is a quiet automatic reconnect worth trying.
   */
  linkLost: { working: boolean; syncing: boolean }
  /** An alarm or buzz event from the band (56, 57, 58, 59, 60, 100), live or inside a download. */
  alarm: AlarmEventNotice
  /** What this client is doing with the band changed (BandWork). */
  work: BandWork
  /** The band check of this connection changed; null when a new connection starts. */
  check: BandCheck | null
}

/** An alarm or buzz event from the band, with when it happened by the band's clock (PROTOCOL.md 3.11). */
export interface AlarmEventNotice extends AlarmEventInfo {
  /** The band's time stamp, unix seconds. The band clock was checked against this device when it connected. */
  bandUnix: number
  /** False when the band's time stamp is not believable (a lost clock). */
  plausible: boolean
  /** True when it came inside a history download: the band kept it from earlier. False when it came live. */
  stored: boolean
  /** When Ember received it, epoch ms. */
  at: number
}

/**
 * How setAlarm() ended (PROTOCOL.md 3.11). Screens branch on this, never on the sentence.
 * 'confirmed': the band accepted the alarm and reported exactly that time when read back.
 * 'accepted': the band accepted it, but reading it back did not show that time (or got no answer).
 * 'refused': the band said no; `detail` holds its reason code.
 * 'unknown': no answer within 10 s, or the link was lost: never taken as accepted.
 * 'unsupported': not a WHOOP 5.0 (a WHOOP 4.0 has no alarm in Ember).
 * 'blocked': Ember sent nothing; the sentence says why and what to do.
 */
export type AlarmSetOutcome = 'confirmed' | 'accepted' | 'refused' | 'unknown' | 'unsupported' | 'blocked'

export interface AlarmSetResult {
  outcome: AlarmSetOutcome
  /** The wake instant Ember sent, unix seconds (UTC); null when nothing was sent. */
  wakeUnix: number | null
  /** The band's reason code when it refused (10: the time was not later than its clock; 11: bad slot); null otherwise. */
  detail: number | null
  /** A plain sentence for the screen. */
  message: string
  /** When it ended, epoch ms. */
  at: number
}

/**
 * How clearAlarm() ended. 'cleared': the band confirmed it. 'not-confirmed': no confirmation, so
 * the alarm may still go off. 'unsupported' and 'blocked' as for setAlarm().
 */
export type AlarmClearOutcome = 'cleared' | 'not-confirmed' | 'unsupported' | 'blocked'

export interface AlarmClearResult {
  outcome: AlarmClearOutcome
  message: string
  at: number
}

/**
 * How testBuzz() ended. 'played': the band's final reply said the buzz played. 'sent': written,
 * but the band did not confirm the buzz. 'blocked': Ember sent nothing (not connected, near the
 * alarm time, battery below 20 %, and the other rules of setAlarm()). 'unsupported': not a WHOOP 5.0.
 */
export type BuzzOutcome = 'played' | 'sent' | 'unsupported' | 'blocked'

export interface BuzzResult {
  outcome: BuzzOutcome
  message: string
  at: number
}

export interface SetAlarmOptions {
  /** The search for the next wake time starts here (epoch ms) instead of now; never earlier than now. */
  notBefore?: number
  /** The time zone the wake time is in; this device's by default. */
  zone?: TimeZoneLike
}

export interface TestBuzzOptions {
  /** An alarm the caller knows is armed (unix seconds): no buzz within 10 minutes of it. */
  alarmAt?: number | null
}

/**
 * Who may use the band from this page (owner.ts). `owns` is asked immediately before every
 * write, acknowledgements included, and for every notification; `confirm` may first ask the
 * lock manager, when the page could have been suspended: as the write leaves the transport's
 * queue (its write guard), or just before the write for a transport without one. The default
 * lets every page use it.
 */
export interface BandOwnerGuard {
  owns(transport: Transport): boolean
  confirm(transport: Transport): boolean | Promise<boolean>
}

/**
 * Until when the band may still be in a history transfer, as every Ember page of this browser
 * last wrote it. On an iPhone all tabs share one link to the band (PROTOCOL.md 6.1), so a page
 * that takes the band from another tab, or opens right after one closed in the middle of a
 * download, waits this out before its first command. Kept per band; in a browser it is
 * localStorage, and in tests a fake that two pages share (none by default outside a browser).
 */
export interface BandBusyBoard {
  /** Milliseconds the band may still be in a transfer, as any page last wrote it; 0 when none. */
  left(bandId: string): number
  /** The band may be in a transfer for `ms` more. A later time already written (by any page) is kept. */
  extend(bandId: string, ms: number): void
  /** The band said its transfer was complete: it is in none now. */
  clear(bandId: string): void
}

const BUSY_KEY_PREFIX = 'ember-band:busy-until:'

/** The board kept in `storage` (localStorage in a browser), in wall-clock milliseconds. Never throws. */
export function storageBusyBoard(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, now: () => number = () => Date.now()): BandBusyBoard {
  const read = (bandId: string): number => {
    try {
      const value = Number(storage.getItem(BUSY_KEY_PREFIX + bandId))
      return Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }
  return {
    left: (bandId) => Math.max(0, read(bandId) - now()),
    extend: (bandId, ms) => {
      const until = Math.round(now() + Math.max(0, ms))
      if (until <= read(bandId)) return
      try {
        storage.setItem(BUSY_KEY_PREFIX + bandId, String(until))
      } catch {
        // Private browsing or a full store: this page still waits by itself.
      }
    },
    clear: (bandId) => {
      try {
        storage.removeItem(BUSY_KEY_PREFIX + bandId)
      } catch {
        // Nothing to clear.
      }
    },
  }
}

/** The band's key on the board. None for the built-in simulator: each page has its own, and a new one is never in a transfer. */
function boardKey(transport: Transport | null): string | null {
  return transport && transport.id !== SIM_DEVICE_ID ? transport.id : null
}

/** The browser's board (localStorage), or null where there is none. */
export function browserBusyBoard(): BandBusyBoard | null {
  try {
    return typeof localStorage === 'undefined' || localStorage === null ? null : storageBusyBoard(localStorage)
  } catch {
    return null
  }
}

/** Shown when an automatic reconnect could not reach the band before the handshake. */
export const AUTO_FAILED = 'Ember could not reach the band by itself. Hold it close and tap Reconnect.'

/**
 * Shown when the band was still in a history transfer for twice as long as one lasts after its
 * last batch, so Ember closed the link without sending it anything (PROTOCOL.md 5.3, 5.5).
 */
export const BAND_STILL_BUSY = 'The band is still busy with an earlier transfer, so Ember has not greeted it yet. Wait a minute, then tap Reconnect.'

/**
 * Shown when the browser refused an automatic reconnect because it did not come from a tap
 * (SecurityError or NotAllowedError). A tap on Reconnect needs no device chooser.
 */
export const AUTO_NEEDS_TAP = 'The browser only allows Bluetooth here after a tap. Tap Reconnect.'

/** Shown in a tab that handed the band over to another Ember tab. */
export const HANDED_OVER = 'Another Ember tab is using the band now. Use that tab, or tap Reconnect to use the band here.'

/** For the Trial download button: what it does, and the pause it leaves the band in (PROTOCOL.md 5.5). */
export const TRIAL_DOWNLOAD_HINT = 'Downloads one batch and leaves it on the band. The band then needs about 15 s before the next download.'

/**
 * Waits and retry counts. The defaults are the values of PROTOCOL.md 5.5; tests shorten them.
 * The band-busy and start-watchdog values come from the owner's log (WHOOP 5.0, firmware
 * 50.41.1.0): a band whose batch was not confirmed sends its end again four times, 2.5 s apart,
 * and leaves the transfer 12.5 s after the first end (12.7 to 13.0 s after the start); until
 * then a request is answered with success and starts nothing.
 */
export interface BandTimings {
  /** Reply to an ordinary command (5 s: Ember's own allowance, no source gives a figure). */
  replyMs: number
  /** GET_DATA_RANGE answers PENDING first; 10 s in total. */
  dataRangeMs: number
  /** Idle watchdog of a history transfer once it has started (60 s; NOOP found 20 s cut sessions short). */
  historyIdleMs: number
  liveFlushMs: number
  /** Least time between live heart-rate keep-alives (each one writes three console lines into the band's memory). */
  keepAliveMs: number
  /** Pause between the clock / data-range exchange and the first history request (NOOP: about 1.5 s). */
  preHistoryMs: number
  /** Pauses before the retries of a failed acknowledgement write (OpenStrap/edge). */
  ackRetryMs: readonly number[]
  /** After this long an unfinished frame is abandoned by the deframer. */
  partialFrameMs: number
  probeFlushMs: number
  /** After a transfer whose last end was not confirmed: the band is busy until that first end + this (12.5 s on the band, plus margin). */
  busyAfterEndMs: number
  /** The same when no end was seen: from the last HISTORY_START (the band left 12.7 to 13.0 s after it). */
  busyAfterStartMs: number
  /** The same when not even a start was seen: from the last request. */
  busyAfterRequestMs: number
  /** A history frame that arrives when no download asked for it (an end sent again, 2.5 s apart): the band is busy until it arrived + this. */
  strayFrameBusyMs: number
  /** After a request, how long to wait for HISTORY_START (it came within 0.12 s in the owner's log) before asking again. */
  startWatchdogMs: number
  /** Pause before asking again when nothing at all arrived after a request. */
  quietRetryMs: number
  /** Requests per round before giving up with 'no-start'. */
  maxRequests: number
  /** The last of those requests is sent no earlier than this after the first, so it falls after any earlier transfer's end. */
  lastRequestAfterMs: number
  /** Reply to an alarm command (66, 67, 69); one write, never retried. Default 10 s. */
  alarmReplyMs?: number
  /** Final reply to the test buzz (19), counted from the write; a PENDING reply before it is interim. Default 15 s. */
  buzzReplyMs?: number
  /** An alarm command is sent only when no history frame has arrived for this long. Default 5 s. */
  alarmQuietMs?: number
  /** The band check waits this long after the handshake for live heart rate to arrive. Default 15 s (CHECK_LIVE_MS). */
  checkLiveMs?: number
  /**
   * Longest wait for this device's storage during a download (a save, reading the newest stored
   * minute, the decoded samples, the recompute, pruning); then Ember waits for it no more. Default 30 s.
   */
  storageWaitMs?: number
}

const DEFAULT_ALARM_REPLY_MS = 10_000
const DEFAULT_BUZZ_REPLY_MS = 15_000
const DEFAULT_ALARM_QUIET_MS = 5000
const DEFAULT_STORAGE_WAIT_MS = 30_000

export const DEFAULT_TIMINGS: BandTimings = {
  replyMs: 5000,
  dataRangeMs: 10_000,
  historyIdleMs: 60_000,
  liveFlushMs: 30_000,
  keepAliveMs: 60_000,
  preHistoryMs: 1500,
  ackRetryMs: [200, 400, 600],
  partialFrameMs: 3000,
  probeFlushMs: 5000,
  busyAfterEndMs: 14_000,
  busyAfterStartMs: 15_000,
  busyAfterRequestMs: 15_000,
  strayFrameBusyMs: 4000,
  startWatchdogMs: 6000,
  quietRetryMs: 1500,
  maxRequests: 3,
  lastRequestAfterMs: 15_000,
  alarmReplyMs: DEFAULT_ALARM_REPLY_MS,
  buzzReplyMs: DEFAULT_BUZZ_REPLY_MS,
  alarmQuietMs: DEFAULT_ALARM_QUIET_MS,
  storageWaitMs: DEFAULT_STORAGE_WAIT_MS,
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
  /** Monotonic clock in ms, for the deframer's partial-frame timeout and the time the band stays busy. */
  monotonic: () => number
  log: BandLog
  storage: BandStorage
  timings: BandTimings
  /** Who may use the band from this page; every page by default. */
  owner: BandOwnerGuard
  /** Until when the band may be in a transfer, shared with the other pages; localStorage in a browser, none elsewhere. */
  busyBoard: BandBusyBoard | null
}

const EVERY_PAGE: BandOwnerGuard = { owns: () => true, confirm: () => true }

/** The band clock is set only when it is lost or more than this many seconds from the phone's. */
export const CLOCK_TOLERANCE_SECONDS = 5
/** How much live history the small chart gets. */
export const LIVE_SERIES_MS = 5 * 60_000
/** Raw frames stored as 'probe' per connection are capped at this many bytes. */
const PROBE_CAP_BYTES = 2_000_000
/** A save this device's storage did not finish within storageWaitMs: nothing after it was confirmed to the band. */
const STORAGE_STOPPED =
  "This device's storage stopped answering while Ember saved what the band sent, so the download stopped before the band was told to let go of it. Nothing is lost: the band still holds it. Close Ember, open it again and sync."
/** After Stop, a lost link, another tab taking the band or the page closing, a save still under way has this long to finish before the download ends without it. */
const STOP_SAVE_GRACE_MS = 1000
/** Added to how a download ended when storing its readings, or working out the health numbers, took longer than storageWaitMs. */
const STORAGE_SLOW = ' This device took too long to store part of it, so some readings may appear only after Ember is opened again.'
const MAX_ROUNDS = 2000
const TRY_AGAIN =
  'Quit the official WHOOP app completely (it holds the band even in the background), hold the band close to this device, switch Bluetooth off and on, and connect again. If the band has been lying unused, put it on its charger for a minute first.'

const VIA_WORDS: Readonly<Record<ConnectVia, string>> = {
  chooser: 'chosen in the device chooser',
  remembered: 'a band this browser already allowed, without the chooser',
  'same-page': 'the band of this page again',
  automatic: 'automatic reconnect',
}

/**
 * Throws unless `bytes` is one COMMAND frame whose opcode is on SAFE_COMMANDS for the
 * generation and whose body is exactly the shape the allowlist names (followed only by the
 * envelope's zero padding). The last check before any write to the band's command channel.
 */
export function assertSafeFrame(generation: WhoopGeneration, bytes: Uint8Array): void {
  const decoded = decodeFrame(generation, bytes)
  if (!decoded.ok) throw new CommandRefusedError(generation, -1, `not a valid frame (${decoded.reason})`)
  const frame = decoded.frame
  if (frame.type !== PacketType.COMMAND) throw new CommandRefusedError(generation, frame.cmd, 'only COMMAND frames may be written')
  if (doNotSend(generation, frame.cmd)) throw new CommandRefusedError(generation, frame.cmd, 'on the do-not-send list')
  if (!safeCommand(generation, frame.cmd)) throw new CommandRefusedError(generation, frame.cmd, 'not on the allowlist for this generation')
  const problem = framedBodyProblem(generation, frame.cmd, frame.data)
  if (problem) throw new CommandRefusedError(generation, frame.cmd, problem)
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
  /** Null until armed: the reply timer starts once the command has been written. */
  timer: PatientTimer | null
  /** Alarm and buzz commands only: hears a PENDING reply (interim) and the bytes of every reply, for the log. */
  heard?: (reply: ParsedResponse, bytes: Uint8Array) => void
}

/** A reply being waited for; its timer starts with arm(), after the write has gone out (h-sync-review.md 4.10). */
interface Expected {
  reply: Promise<ParsedResponse>
  arm(): void
}

interface Batch {
  /** True when this transfer's HISTORY_START opened the batch. */
  started: boolean
  frames: Frame[]
  bytes: number
  /** Why the batch must not be acknowledged: something was lost or damaged on the way. */
  damaged: string | null
  /** Distinct frames (by their bytes) from the data characteristic after the start, metadata left out: what packetCount counts. */
  counted: Set<string>
  /** Exact repeats of a frame already in the batch; neither kept nor counted. */
  repeats: number
}

/**
 * Where a round stands. 'waiting': nothing asked yet (the band may still be in an earlier
 * transfer); 'asked': SEND_HISTORICAL_DATA written, HISTORY_START not seen; 'flowing': the
 * transfer started, and the idle watchdog runs.
 */
type RoundPhase = 'waiting' | 'asked' | 'flowing'

interface SyncSession {
  epoch: number
  dryRun: boolean
  batch: Batch | null
  phase: RoundPhase
  /** Tokens (hex) of ends of started batches handled in this round; an end sent again is recognised by its token. */
  handled: Set<string>
  /** Tokens (hex) of ends that arrived without their start in this round; kept once, never acknowledged. */
  strays: Set<string>
  /** Saves and acknowledgements, strictly in order. */
  saveChain: Promise<void>
  /** Decoding and ingesting, behind the saves. */
  ingestChain: Promise<void>
  batcher: MinuteBatcher
  seen: Set<string>
  finish: ((outcome: SyncOutcome) => void) | null
  idleTimer: PatientTimer | undefined
  /** The wait before a request, or the start watchdog after it. */
  roundTimer: PatientTimer | undefined
  failure: { outcome: SyncOutcome; message: string } | null
  cancelled: boolean
  ackedInRound: number
  damageRetries: number
  /** Requests in this round, and when (monotonic ms) the first and the last went out. */
  requests: number
  /** Successful replies to those requests (a band still in an earlier transfer answers success and starts nothing). */
  answers: number
  firstAskedAt: number | null
  askedAt: number | null
  /** Earliest time (monotonic ms) of the next request, besides the band being busy. */
  retryAt: number
  /** An end of batch arrived without its start since the last request: the band is in another transfer. */
  strayEndSinceAsk: boolean
  /** When (monotonic ms) the last HISTORY_START of this round arrived. */
  startSeenAt: number | null
  /** When (monotonic ms) the first copy of the newest end that has not been confirmed arrived; null once confirmed. */
  unackedEndAt: number | null
  /** Times the phone reported data notifications lost (beacio overflow) while this download was asking or receiving. */
  overflows: number
  /** session.overflows at the last decision about acknowledging a batch. */
  overflowsCharged: number
  /** When (monotonic ms) the current wait began, for waitedMs, and why it is waiting. */
  waitStartedAt: number | null
  waitReason: SyncWait['reason']
  startedAt: number
  firstRemaining: number | null
  unknownRecords: number
  untimedRecords: number
  lastRecordUnix: number
  /** Started by Ember after connecting (automatic sync). */
  automatic: boolean
  /** The page was hidden at some time during this download (setPageVisible). */
  pageHidden: boolean
  /** The browser refused to keep the screen on during this download (noteWakeLock). */
  wakeLockRefused: boolean
  /** Called when the download is stopped from outside (Stop, link lost, another tab took the band, page closing): runSync then waits for a save still under way only STOP_SAVE_GRACE_MS more. */
  stop: () => void
  /** This device's storage did not answer within storageWaitMs during this download. */
  storageLate: boolean
}

const IDLE_PROGRESS: SyncProgress = { running: false, records: 0, batches: 0, bytes: 0, from: null, to: null, remaining: null, message: '', outcome: null, wait: null, waitedMs: 0, requests: 0, nightReady: false, automatic: false }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Live heart-rate lines in the log: at most one a minute (the owner's log, D8). */
const LIVE_LOG_EVERY_MS = 60_000
/** History records written to the log in full, at the start of a connection, when the detailed log is on. */
const RECORDS_LOGGED = 3
/**
 * A line that belongs to a download's flow (a batch, an acknowledgement and its reply): log.ts
 * keeps these apart, so a download of many hours never pushes the connection's notes out.
 */
const TRAFFIC: EntryOptions = { traffic: true }
/** Frames Ember cannot decode that are noted with the connection's notes; later ones during a download go with its traffic. */
const UNKNOWN_NOTED = 5
/** Bytes of a data-channel notification shown in the log when the deframer could not use it and the detailed log is off: the header, no readings. */
const DATA_HEAD_BYTES = 8
/** The same for any other channel: enough for the packet type and command, not for an identifier further in. */
const UNREAD_HEAD_BYTES = 16
/** Beats from the standard heart-rate service this recent mean the band is already streaming heart rate on its own. */
const STANDARD_BEATS_FRESH_MS = 10_000

/** Opcodes that only setAlarm(), clearAlarm() and testBuzz() send. */
const ALARM_OPCODES: ReadonlySet<number> = new Set([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME, Cmd.DISABLE_ALARM, Cmd.RUN_HAPTIC_PATTERN_MAVERICK])

/** The test buzz is refused below this battery level, percent. */
export const BUZZ_MIN_BATTERY = 20
/** The test buzz is refused this close (before or after) to an armed alarm: a running buzz can swallow the alarm. */
export const BUZZ_ALARM_GAP_MS = 10 * 60_000

/** Said with every alarm the band accepted. Never stronger (PROTOCOL.md 3.11). */
export const ALARM_CAVEAT = "Alarms on WHOOP 5.0 are experimental: Ember can't promise it will vibrate or wake you, so keep a phone alarm."
/** What the band does when its alarm goes off, and how to stop it (the 120-second record). */
export const ALARM_STOP_HINT = 'When it goes off, it keeps buzzing until you double-tap the band, for 2 minutes at most.'
/** The same for the 30-second record, set when the band refuses the 120-second one. */
export const ALARM_STOP_HINT_SHORT = 'When it goes off, it buzzes for up to about 30 seconds. Double-tap the band to stop it sooner.'
/** Said when the band refused the 120-second buzz and took the 30-second one. */
export const ALARM_SHORT_NOTE = "The band didn't take the 2-minute buzz, so Ember set the 30-second one that WHOOP's own app uses."
/** Why a WHOOP 4.0 gets no alarm. */
export const ALARM_UNSUPPORTED_WHOOP4 = "Ember's band alarm works only with a WHOOP 5.0. A WHOOP 4.0 is not supported."
/** Why a standard heart-rate strap gets no alarm. */
export const ALARM_UNSUPPORTED_OTHER = 'This heart-rate strap has no alarm that Ember can use.'
/** What setting the alarm needs first. */
export const ALARM_NEEDS_CONNECTION = 'Connect to the band to set its alarm.'
/** Advice for the alarm screen: the official app clears the band's alarm on its own (PROTOCOL.md 3.11). */
export const ALARM_OFFICIAL_APP_HINT = 'Opening the official WHOOP app may cancel this alarm.'

type AlarmAction = 'set' | 'clear' | 'buzz' | 'read'

/** Words for each alarm action in the sentences that say why Ember sent nothing. */
const ALARM_ACTION: Readonly<Record<AlarmAction, { connect: string; then: string }>> = {
  set: { connect: ALARM_NEEDS_CONNECTION, then: 'set the alarm' },
  clear: { connect: 'Connect to the band to clear its alarm.', then: 'clear the alarm' },
  buzz: { connect: 'Connect to the band to test its buzz.', then: 'test the buzz' },
  read: { connect: 'Connect to the band to read its alarm.', then: 'try again' },
}

/**
 * How to connect again while the band is still connected, then do `next`. The band screen shows
 * no Reconnect button while connected, only Disconnect under Advanced. After Disconnect it offers
 * whichever button connects again (Reconnect, or Connect where this browser can only find the
 * band through its chooser), so the sentence names no button for that step.
 */
function reconnectThen(next: string): string {
  return `Open Advanced, tap Disconnect, connect again, and then ${next}.`
}

/**
 * Why the alarm or the test buzz waits for a band clock that is right (the clock gate, PROTOCOL.md
 * 3.11), as found on this connection: off and would not take the time, a phone clock too wrong to
 * copy, or not read. A clock that would not take the time may well refuse it again on the next
 * connection, so that sentence does not send the person to reconnect for the alarm.
 */
function clockGateWords(action: 'set' | 'buzz', gate: 'off' | 'phone-wrong' | 'not-read'): string {
  const set = action === 'set'
  switch (gate) {
    case 'off':
      return set
        ? "The band's clock isn't right, and the band didn't take the time from this device, so Ember didn't set the alarm. Keep a phone alarm."
        : "The band's clock isn't right, and the band didn't take the time from this device, so Ember won't buzz the band. Ember tries to set the band's clock each time it connects."
    case 'phone-wrong':
      return `The clock of this device looks wrong, so Ember ${set ? "didn't set the alarm" : "won't buzz the band"}. Correct the date and time of this device. ${reconnectThen(ALARM_ACTION[action].then)}`
    case 'not-read':
      return `Ember couldn't check the band's clock on this connection, so it ${set ? "didn't set the alarm" : "won't buzz the band"}. ${reconnectThen(ALARM_ACTION[action].then)}`
  }
}

/** The band's alarm and buzz events, for the log. */
const ALARM_EVENT_WORDS: Readonly<Record<AlarmEventInfo['kind'], string>> = {
  'alarm-set': 'the band stored an alarm (56)',
  'alarm-ran': "the band's alarm ran (57)",
  'app-alarm-ran': 'an alarm started by an app ran (58)',
  'alarm-cleared': 'the band cleared its alarm (59)',
  'buzz-started': 'a buzz started (60)',
  'buzz-ended': 'a buzz ended (100)',
}

/** The answer to one alarm command: the final reply, none (timeout or link lost), or nothing sent. */
type AlarmAnswer = { kind: 'answer'; reply: ParsedResponse } | { kind: 'no-answer'; linkLost: boolean } | { kind: 'not-sent'; message: string }

/**
 * A frame that is part of a history transfer, whoever asked for it: records and metadata on any
 * channel, and events or console text on the data channel (where they come inside a batch).
 */
function isHistoryFrame(role: TransportRole, frame: Frame): boolean {
  switch (frame.type) {
    case PacketType.HISTORICAL_DATA:
    case PacketType.METADATA:
    case PacketType.PUFFIN_METADATA:
      return true
    case PacketType.EVENT:
    case PacketType.CONSOLE_LOGS:
      return role === 'data'
    default:
      return false
  }
}

function isoOf(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace('.000Z', 'Z')
}

/** What a deframer problem on the data characteristic means for the batch being received. */
function lossWords(problem: FrameProblem): string {
  switch (problem.reason) {
    case 'crc32':
      return problem.type === PacketType.HISTORICAL_DATA ? 'a history record failed its checksum' : `a frame of type ${problem.type ?? 'unknown'} failed its checksum`
    case 'timeout':
      return 'a frame was cut short'
    case 'garbage':
      return 'bytes that are not part of a frame arrived'
    case 'unknown-format':
      return 'a frame in an unknown format arrived'
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** The progress sentence while a download waits before asking the band. */
function waitSentence(reason: SyncWait['reason'], seconds: number, requests: number, maxRequests: number): string {
  if (reason === 'band-busy') return `Waiting for the band to finish an earlier transfer, about ${seconds} s…`
  return `The band has not started sending. Asking again (${requests + 1} of ${maxRequests}) in about ${seconds} s…`
}

/** Added to the closing sentence of a download that had to wait for the band. */
function waitedSentence(waitedMs: number): string {
  if (waitedMs < 500) return ''
  return ` The band was still finishing an earlier transfer, so Ember waited ${Math.round(waitedMs / 1000)} s before asking.`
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
    linkLost: new Set(),
    alarm: new Set(),
    work: new Set(),
    check: new Set(),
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
  private currentDevice: BandDeviceRecord | null = null
  /** The firmware the band reported on this connection, for log lines (the device record is saved asynchronously). */
  private connectionFirmware: string | null = null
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
  /** When the last live heart-rate line went into the log; one a minute at most. */
  private liveLoggedAt = -Infinity
  private historyLogged = 0
  /** History records that arrived outside a download on this connection (another app's or an earlier transfer's). */
  private outsideRecords = 0
  /** Frames Ember could not decode on this connection. */
  private unknownNoted = 0
  private failure: ConnectFailure | null = null
  private probeFrames: Uint8Array[] = []
  private probeBytes = 0
  private probeTimer: ReturnType<typeof setTimeout> | undefined
  private session: SyncSession | null = null
  private syncing: Promise<SyncResult> | null = null
  private deviceWrites: Promise<unknown> = Promise.resolve()
  /**
   * Until when (monotonic ms) the band is taken to be in an earlier transfer, during which it
   * ignores a new request (PROTOCOL.md 5.5). Kept across reconnects of this page.
   */
  private busyUntil = 0
  /** Set while the handshake waits for the band to leave a transfer, for the screen; null otherwise. */
  private handshakeWaiting: SyncWait | null = null
  /** How long (ms) this connection's handshake has waited for the band so far, all its waits together. */
  private handshakeWaitedMs = 0
  private unhookOverflow: (() => void) | null = null
  /** True while this page is visible and something on it shows live heart rate (setLiveWanted). */
  private liveWanted = true
  /** The hello reply's heart-rate broadcast flag, on this connection. */
  private helloHrBroadcast: boolean | null = null
  /** When (epoch ms) the standard heart-rate service last delivered a beat. */
  private lastStandardBeatAt = -Infinity
  /** The keep-alive decision last written to the log on this connection. */
  private keepAliveChoice: string | null = null
  /** History record versions already logged on this connection. */
  private versionsLogged = new Set<number>()
  /** The alarm or buzz command running now; a download waits for it, the keep-alive skips, and another alarm command is refused. */
  private alarmOp: Promise<unknown> | null = null
  /** A download asked for while an alarm command ran: it starts when that command has ended. */
  private syncAfterAlarm: Promise<SyncResult> | null = null
  /** When (monotonic ms) the last history frame arrived on this connection: an alarm command waits until it is alarmQuietMs old. */
  private lastHistoryFrameAt = -Infinity
  /**
   * The band clock on this connection, for the alarm's clock gate: 'right' read and within
   * CLOCK_TOLERANCE_SECONDS of this device (as it was, or once Ember set it); 'off' read, and
   * still off after Ember set it; 'phone-wrong' this device's own clock looked wrong, so Ember did
   * not copy it to the band; 'not-read' not read on this connection.
   */
  private clockGate: 'right' | 'off' | 'phone-wrong' | 'not-read' = 'not-read'
  /** The wake instant (unix s) of the last alarm this client sent that the band did not refuse; null after a confirmed clear. */
  private armedUnix: number | null = null
  /** What this client is doing with the band, as last announced with a 'work' event. */
  private workNow: BandWork = NO_WORK
  /** What the band check of this connection has learned; null before a WHOOP handshake started on this connection. */
  private checkFacts: CheckFacts | null = null
  /** The band check as last built and announced; null when there is none for this connection. */
  private checkNow: BandCheck | null = null
  /** True while the band check still collects. */
  private checkRunning = false
  /** Ends the band check's wait for live heart rate. */
  private checkTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether this page is visible, as the controller last said (setPageVisible). */
  private pageVisible = true
  /** Live heart rate was switched on by this connection's handshake: the check waits for it. */
  private checkLiveAsked = false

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
      owner: deps.owner ?? EVERY_PAGE,
      busyBoard: deps.busyBoard === undefined ? browserBusyBoard() : deps.busyBoard,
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

  get device(): BandDeviceRecord | null {
    return this.currentDevice
  }

  /** What this client is doing with the band right now; a change is announced with a 'work' event. */
  get work(): BandWork {
    return this.workNow
  }

  /**
   * The band check of this connection (or the last one), from what its handshake learned; null
   * before the first WHOOP handshake and while a new connection opens. A change is announced
   * with a 'check' event.
   */
  get check(): BandCheck | null {
    return this.checkNow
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

  /**
   * Set while the handshake waits, before its next command, for the band to leave a history
   * transfer (one this page or another Ember tab left open): about how many seconds are left.
   * Null otherwise. A change is announced with a 'state' event.
   */
  get handshakeWait(): SyncWait | null {
    return this.handshakeWaiting
  }

  /** True while a link to a band is open, whatever the state says (it stays open after a failed handshake). */
  get linkOpen(): boolean {
    return this.transport?.connected === true
  }

  /** The transport of the current or last connection, for reconnecting without the picker. */
  get knownTransport(): Transport | null {
    return this.lastTransport
  }

  /** Why the last connection attempt failed; null after one that worked, and before the first. */
  get lastFailure(): ConnectFailure | null {
    return this.failure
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

  private note(text: string, options?: EntryOptions): void {
    this.deps.log.note(text, this.deps.now(), options)
  }

  private setProgress(patch: Partial<SyncProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.emit('sync', this.progress)
  }

  private parseOptions(): ParseOptions {
    return { nowUnix: this.deps.now() / 1000, clockOffsetSeconds: this.clockOffset }
  }

  // -------------------------------------------------------------- device record

  private learnFirmware(text: string): void {
    this.connectionFirmware = text
    if (this.checkFacts && this.checkRunning) this.checkFacts.firmware = text
    this.deps.log.setContext({ firmware: text })
    this.updateDevice({ firmware: text })
  }

  private updateDevice(patch: Partial<Omit<BandDeviceRecord, 'id'>>): void {
    const transport = this.transport ?? this.lastTransport
    if (!transport) return
    const id = transport.id
    this.deviceWrites = this.deviceWrites
      .then(() => this.deps.storage.saveDevice(id, patch))
      .then((device) => {
        if ((this.transport ?? this.lastTransport)?.id !== id) return
        this.currentDevice = device
        this.emit('device', device)
        // The check's Last download row follows the record.
        const facts = this.checkFacts
        const last = device.lastDownload ?? null
        const synced = device.lastSyncAt ?? null
        if (facts && (last?.at !== facts.lastDownload?.at || last?.outcome !== facts.lastDownload?.outcome || synced !== facts.lastSyncAt)) {
          facts.lastDownload = last
          facts.lastSyncAt = synced
          this.publishCheck()
        }
      })
      .catch((error: unknown) => this.note(`could not save the device record: ${detailOf(error)}`))
  }

  private setBattery(percent: number | null | undefined, charging: boolean | null, source: string): void {
    const value = percentOf(percent ?? undefined)
    if (value === null) return
    if (source === 'standard battery service' && this.checkFacts) this.checkFacts.serviceBattery = value
    this.note(`battery ${value} % (${source})`)
    if (value === this.batteryPct) return
    this.batteryPct = value
    this.emit('battery', { percent: value, charging })
    this.updateDevice({ batteryPct: value })
  }

  // -------------------------------------------------------------- band work and the band check

  /** Announces what this client is doing with the band (BandWork), when that changed. */
  private noteWork(): void {
    const next: BandWork = {
      download: this.syncing !== null || this.syncAfterAlarm !== null,
      alarm: this.alarmOp !== null,
      check: this.checkRunning,
    }
    const was = this.workNow
    if (was.download === next.download && was.alarm === next.alarm && was.check === next.check) return
    this.workNow = next
    this.emit('work', next)
  }

  /**
   * Whether this page is visible, for the end-of-download sentence: a download during which the
   * page was hidden says so when it ends badly. The controller calls it on every change.
   */
  setPageVisible(visible: boolean): void {
    this.pageVisible = visible
    if (!visible && this.session) this.session.pageHidden = true
  }

  /** The browser refused to keep the screen on (the controller asks during a download), for the end-of-download sentence. */
  noteWakeLockRefused(): void {
    if (this.session) this.session.wakeLockRefused = true
  }

  /** A WHOOP handshake begins: the band check of this connection starts collecting. */
  private startCheck(wire: WhoopGeneration): void {
    this.stopCheckTimer()
    this.checkLiveAsked = false
    this.checkFacts = newCheckFacts(this.deps.now(), wire, this.currentDevice?.lastDownload ?? null, this.currentDevice?.lastSyncAt ?? null)
    this.checkFacts.firmware = this.connectionFirmware
    this.checkRunning = true
    this.publishCheck()
    this.noteWork()
  }

  private stopCheckTimer(): void {
    if (this.checkTimer !== undefined) clearTimeout(this.checkTimer)
    this.checkTimer = undefined
  }

  /** Rebuilds the check from what it has learned and announces it. */
  private publishCheck(): void {
    const facts = this.checkFacts
    if (!facts) return
    this.checkNow = buildBandCheck(facts, this.deps.now(), this.checkRunning)
    this.emit('check', this.checkNow)
  }

  /** Live heart rate arrived (the band's own packets or the standard service). */
  private liveArrived(): void {
    const facts = this.checkFacts
    if (!facts || !this.checkRunning || facts.live === 'arriving') return
    facts.live = 'arriving'
    // Waiting for it after the handshake: the check is complete.
    if (this.checkTimer !== undefined) this.finishCheck()
  }

  /**
   * The handshake reached 'ready': the check waits for live heart rate when it was switched on
   * and has not arrived yet (checkLiveMs at most), and is complete otherwise.
   */
  private checkHandshakeDone(epoch: number): void {
    const facts = this.checkFacts
    if (!facts || !this.checkRunning) return
    // The handshake's commands were answered.
    facts.commands = 'working'
    if (facts.live === 'arriving' || !this.checkLiveAsked) {
      this.finishCheck()
      return
    }
    this.publishCheck()
    this.checkTimer = setTimeout(() => {
      this.checkTimer = undefined
      if (epoch !== this.epoch || this.checkFacts !== facts) return
      if (facts.live !== 'arriving') facts.live = 'silent'
      this.finishCheck()
    }, this.deps.timings.checkLiveMs ?? CHECK_LIVE_MS)
  }

  /**
   * The check has learned what this connection can tell (or the connection ended first): one
   * log line, pinned into the log export's header as well, since a long download pushes the
   * handshake out of the log.
   */
  private finishCheck(): void {
    const facts = this.checkFacts
    if (!facts || !this.checkRunning) return
    this.stopCheckTimer()
    this.checkRunning = false
    this.publishCheck()
    const line = this.checkNow?.line
    if (line) {
      this.note(line)
      this.deps.log.setContext({ check: line })
    }
    this.noteWork()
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
      this.note(`${failure.code === 'not-owner' ? 'band' : 'device picker'}: ${detailOf(failure)}`)
      this.failure = { code: failure.code, stage: 'link', message: failure.message }
      const back = failure.code === 'cancelled' || failure.code === 'unsupported' || failure.code === 'not-owner'
      if (!this.linkOpen) this.setState(back ? before : 'error', failure.message)
      return this.currentState
    }
    return this.connect(transport, { via: 'chooser', ...options })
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
    this.liveLoggedAt = -Infinity
    this.historyLogged = 0
    this.outsideRecords = 0
    this.unknownNoted = 0
    this.probeBytes = 0
    this.versionsLogged.clear()
    this.keepAliveChoice = null
    this.helloHrBroadcast = null
    this.lastStandardBeatAt = -Infinity
    this.handshakeWaitedMs = 0
    this.handshakeWaiting = null
    this.lastHistoryFrameAt = -Infinity
    this.clockGate = 'not-read'
    this.connectionFirmware = null
    // The check of an earlier connection is finished (and logged) if it was not, and is no longer shown.
    this.finishCheck()
    this.checkFacts = null
    if (this.checkNow) {
      this.checkNow = null
      this.emit('check', null)
    }
    const via = options.via ?? 'same-page'
    // After a quiet reconnect the screen still shows how the last download ended (it may not have finished).
    if (via !== 'automatic') this.progress = IDLE_PROGRESS
    this.failure = null
    this.setState('connecting')
    this.unhook?.()
    this.unhook = transport.onDisconnect(() => this.onLinkLost(epoch))
    // Checked again inside the transport's queue, immediately before each write leaves it, the
    // way writeCommand checks: a page that was hidden asks the lock manager, so a write queued
    // before iOS suspended the page cannot go out for a tab that lost the band meanwhile.
    transport.setWriteGuard?.(() => {
      const owner = this.deps.owner
      if (this.transport !== transport || !owner.owns(transport)) return false
      const confirmed = owner.confirm(transport)
      if (typeof confirmed === 'boolean') return confirmed
      return confirmed.then((ok) => ok && this.transport === transport && owner.owns(transport))
    })
    transport.setNote?.((text) => this.note(text))
    this.unhookOverflow?.()
    this.unhookOverflow = transport.onOverflow?.((role, info) => {
      if (this.transport === transport) this.onOverflow(role, info)
    }) ?? null
    try {
      await transport.connect()
    } catch (error) {
      if (epoch !== this.epoch) return this.currentState
      const failure = error instanceof TransportError ? error : mapGattError(error, 'connecting to the band')
      // Not the red error card for an automatic attempt: nobody asked for it, and a tap on
      // Reconnect is all it takes. The browser refusing Bluetooth without a tap says so calmly (and
      // the automatic reconnect, which stops for the page on it, says the same); Bluetooth not
      // switched on for this site keeps its own steps.
      const message = via === 'automatic' && refusedWithoutTap(failure) ? AUTO_NEEDS_TAP : failure.message
      this.failure = { code: failure.code, stage: 'link', message }
      this.note(`connect failed (${via}): ${detailOf(error)}`)
      this.transport = null
      if (via === 'automatic') {
        this.setState('disconnected', failure.code === 'needs-tap' ? message : AUTO_FAILED)
      } else {
        this.setState('error', sentence(error, 'connecting to the band'))
      }
      return this.currentState
    }
    if (epoch !== this.epoch) {
      // Disconnect or Cancel came while the link was opening: nobody wants this link now (unless a
      // newer connection has started, which may be using the same device).
      if (!this.transport) void transport.disconnect().catch(() => undefined)
      return this.currentState
    }
    log.setContext({ deviceName: transport.name, generation: transport.generation })
    this.note(`connected to "${transport.name}" (${VIA_WORDS[via]}), generation ${transport.generation}, channels: ${transport.roles().join(', ')}`)
    this.updateDevice({ name: transport.name, generation: transport.generation, lastSeenAt: this.deps.now() })
    // The record is read back before anything else happens, so a screen never shows a connected band without a device.
    await this.deviceWrites
    if (epoch !== this.epoch) return this.currentState
    if (transport.wire) this.startCheck(transport.wire)
    this.setState('handshaking')
    try {
      if (transport.wire) await this.handshakeBand(transport, transport.wire, options.listenOnly === true, epoch)
      else await this.handshakeStrap(transport)
    } catch (error) {
      if (epoch !== this.epoch) return this.currentState
      if (error instanceof TransportError && error.code === 'busy') {
        // The band stayed in a transfer far longer than one lasts: nothing more is written to it.
        // The link closes without a write, and a tap on Reconnect tries again later.
        this.note(`handshake stopped without writing anything more: ${detailOf(error)}`)
        this.failure = { code: 'busy', stage: 'handshake', message: error.message }
        this.epoch += 1
        this.transport = null
        this.awaitingHello = false
        transport.setWriteGuard?.(() => false)
        await this.endSession()
        await transport.disconnect().catch((closeError: unknown) => this.note(`disconnect: ${detailOf(closeError)}`))
        this.setState('disconnected', error.message)
        return this.currentState
      }
      await this.handshakeFailed(transport, error)
      return this.currentState
    }
    if (epoch !== this.epoch) return this.currentState
    this.handshakeDoneAt = this.deps.now()
    this.startLiveFlush()
    this.checkHandshakeDone(epoch)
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
      if (this.bandBusy()) {
        // Nothing but acknowledgements and ABORT may reach a band that is still in a transfer
        // (PROTOCOL.md 5.3, 5.5). The link closes now; the next handshake sets live heart rate again.
        this.note('live heart rate left on: the band may still be in a history transfer, so nothing more is written; the link closes now')
      } else if (this.alarmOp) {
        // An alarm command is waiting for its answer: nothing else is written meanwhile, and closing ends it.
        this.note('live heart rate left on: an alarm command was still waiting for its answer; the link closes now')
      } else {
        try {
          // Leave the band as it was found: live packets off (PROTOCOL.md 5.6).
          await this.writeCommand(setRealtimeHr(transport.wire, this.takeSeq(), false))
        } catch (error) {
          this.note(`could not switch live heart rate off: ${detailOf(error)}`)
        }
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

  /**
   * Lets go of the band at once and writes nothing more to it, not even the live-heart-rate-off
   * command or an abort: another Ember tab took the band ('handed-over'), or the page is going
   * away ('page-closing', on pagehide). A running download ends; what it stored stays stored and
   * nothing more is acknowledged. The link is closed (gatt.disconnect()). Safe to call at any time.
   */
  release(why: 'handed-over' | 'page-closing'): void {
    const transport = this.transport
    const session = this.session
    const busy = transport !== null || this.currentState === 'connecting' || this.currentState === 'handshaking'
    // From here on every write is refused: the guard sees no transport and an older epoch.
    this.epoch += 1
    this.transport = null
    this.awaitingHello = false
    if (session) {
      session.failure ??= why === 'handed-over'
        ? { outcome: 'handed-over', message: 'Another Ember tab took over the band, so this download stopped. Everything received so far is saved; the band keeps the rest for the next download.' }
        : { outcome: 'link-lost', message: 'The page was closed during the download. Everything received so far is saved, and the next sync continues where the band left off.' }
      session.stop()
      this.finishRound(session, session.failure.outcome)
    }
    if (!busy) return
    this.note(why === 'handed-over' ? 'release: another Ember tab has the band; closing the link without writing anything' : 'pagehide: closing the link')
    if (transport) {
      transport.setWriteGuard?.(() => false)
      void transport.disconnect().catch((error: unknown) => this.note(`disconnect: ${detailOf(error)}`))
    }
    const ending = this.endSession()
    this.setState('disconnected', why === 'handed-over' ? HANDED_OVER : null)
    void ending
  }

  /**
   * The link is gone: the band dropped it, or a write failed because the link or its handles went
   * stale (`closeLink`: the handle is closed too, so the next connection looks everything up again).
   */
  private onLinkLost(epoch: number, why = 'the link dropped', closeLink = false): void {
    if (epoch !== this.epoch) return
    this.epoch += 1
    const newEpoch = this.epoch
    const state = this.currentState
    const wasError = state === 'error'
    const wasSyncing = state === 'syncing'
    const transport = this.transport
    const during = wasSyncing ? ' The download stopped; everything received so far is saved, and the next sync continues where the band left off.' : ''
    const lost = `The connection to the band was lost.${during} Hold the band close to this device and tap Reconnect.`
    this.note(why)
    // A connection attempt that loses its link on the way has failed, and connect() returns
    // without saying why (its epoch is gone): recorded here, so an automatic attempt can try once more.
    if (state === 'connecting' || state === 'handshaking') this.failure = { code: 'disconnected', stage: state === 'connecting' ? 'link' : 'handshake', message: lost }
    if (closeLink && transport) void transport.disconnect().catch(() => undefined)
    const session = this.session
    if (session) {
      session.stop()
      this.finishRound(session, 'link-lost')
    }
    this.emit('linkLost', { working: state === 'ready' || state === 'syncing', syncing: wasSyncing })
    void this.endSession().then(() => {
      // A connection started meanwhile (a quiet reconnect) is not this one's to end.
      if (newEpoch !== this.epoch) return
      if (this.transport === transport) this.transport = null
      // A failed handshake keeps its own message; a dropped link gets one.
      if (wasError) return
      this.setState('disconnected', lost)
    })
  }

  /** Everything that has to happen when a connection ends, however it ends. */
  private async endSession(): Promise<void> {
    // A check cut short says what it learned; a wait for live heart rate that was cut short is not a finding.
    this.finishCheck()
    if (this.liveTimer !== undefined) clearInterval(this.liveTimer)
    if (this.keepAliveTimer !== undefined) clearInterval(this.keepAliveTimer)
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer)
    this.liveTimer = undefined
    this.keepAliveTimer = undefined
    this.probeTimer = undefined
    this.unhook?.()
    this.unhook = null
    this.unhookOverflow?.()
    this.unhookOverflow = null
    for (const waiter of this.waiters.splice(0)) {
      waiter.timer?.cancel()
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

  /**
   * The only way a frame reaches the band's command channel. Nothing is written unless this
   * page owns the band (owner.ts): asked once more synchronously immediately before the write,
   * and by the transport as the write leaves its queue. A write that fails because the link or
   * its handles are gone ends the connection, so the next one starts with fresh handles.
   */
  private async writeCommand(built: BuiltCommand): Promise<void> {
    const transport = this.transport
    if (!transport || !transport.wire) throw new LinkLost()
    assertSafeFrame(transport.wire, built.bytes)
    const owner = this.deps.owner
    // A transport with a write guard asks the lock manager itself, as the write leaves its queue
    // (connect() installs the guard): asking here as well would only double the wait of a page
    // that was hidden. Without a guard the question is asked here.
    if (!transport.setWriteGuard) {
      const confirmed = owner.confirm(transport)
      if (confirmed !== true && !(await confirmed)) throw notOwnerError('writing to the band')
    }
    // Nothing is awaited between this check and the write.
    if (transport !== this.transport || !owner.owns(transport)) throw notOwnerError('writing to the band')
    const epoch = this.epoch
    // An acknowledgement is part of the download's traffic; every other command is kept with the notes.
    this.deps.log.frame('tx', 'commandWrite', built.bytes, this.deps.now(), built.cmd === Cmd.HISTORICAL_DATA_RESULT ? TRAFFIC : undefined)
    try {
      // With response, as every working client writes (PROTOCOL.md 1.1).
      await transport.write('commandWrite', built.bytes, true)
    } catch (error) {
      // The line above shows a write that was asked for; say when it never reached the band.
      if (error instanceof TransportError && error.code === 'not-owner') this.note(`the ${commandName(built.cmd)} write above was refused as it left the queue: this tab no longer has the band`)
      if (error instanceof TransportError && error.code === 'disconnected' && transport === this.transport) {
        this.onLinkLost(epoch, `a write failed, so the link or its handles are gone (${detailOf(error)}); closing it`, true)
      }
      throw error
    }
  }

  /** Registers the wait for a reply before its command is written; the timer starts with arm(). */
  private expect(cmd: number, seq: number, timeoutMs: number, heard?: Waiter['heard']): Expected {
    let waiter: Waiter | null = null
    const reply = new Promise<ParsedResponse>((resolve, reject) => {
      waiter = { cmd, seq, resolve, reject, timer: null }
      if (heard) waiter.heard = heard
      this.waiters.push(waiter)
    })
    const arm = (): void => {
      const w = waiter as Waiter | null
      // Answered or given up on already, or armed before.
      if (!w || w.timer || !this.waiters.includes(w)) return
      w.timer = patientTimeout(
        () => {
          this.waiters = this.waiters.filter((other) => other !== w)
          w.reject(new ReplyTimeout(`${commandName(cmd)} seq ${seq}`))
        },
        timeoutMs,
        this.deps.now,
      )
    }
    return { reply, arm }
  }

  private cancelWaiter(cmd: number, seq: number): void {
    for (const waiter of this.waiters.filter((w) => w.cmd === cmd && w.seq === seq)) {
      waiter.timer?.cancel()
      waiter.reject(new LinkLost())
    }
    this.waiters = this.waiters.filter((w) => !(w.cmd === cmd && w.seq === seq))
  }

  /**
   * Writes a command once and waits for its answer (a PENDING reply keeps waiting for the real
   * one). Never retries: step() does that for the handshake. `heard` (alarm commands) hears every
   * reply to this command, PENDING included, with its bytes.
   */
  private async request(built: BuiltCommand, timeoutMs: number, heard?: Waiter['heard']): Promise<ParsedResponse> {
    const expected = this.expect(built.cmd, built.seq, timeoutMs, heard)
    expected.reply.catch(() => undefined)
    try {
      await this.writeCommand(built)
    } catch (error) {
      this.cancelWaiter(built.cmd, built.seq)
      throw error
    }
    // The reply cannot come before the band has the command: the wait starts now.
    expected.arm()
    return expected.reply
  }

  /**
   * One handshake step: the command, a timeout, and one retry when the band did not answer or
   * the write failed for a passing reason. A FAILURE or UNSUPPORTED answer is returned, not
   * retried (PROTOCOL.md 5.5). Returns null when both attempts went unanswered.
   */
  private async step(label: string, build: (seq: number) => BuiltCommand, timeoutMs: number = this.deps.timings.replyMs): Promise<ParsedResponse | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Only acknowledgements and ABORT may reach a band in a transfer (PROTOCOL.md 5.3): an end
      // of batch heard since the last command (another tab's transfer, still running) means wait.
      await this.waitWhileBandBusy(this.epoch, 'next')
      try {
        return await this.request(build(this.takeSeq()), timeoutMs)
      } catch (error) {
        if (error instanceof LinkLost || error instanceof CommandRefusedError) throw error
        if (error instanceof TransportError && (error.code === 'security' || error.code === 'disconnected' || error.code === 'not-owner')) throw error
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
    // GET_ALARM_TIME is read-only, but every alarm command goes through the alarm methods and their rules.
    if (ALARM_OPCODES.has(cmd)) throw new CommandRefusedError(generation, cmd, 'alarm and buzz commands are sent only by setAlarm, clearAlarm and testBuzz')
    // Built first: an opcode off the allowlist is refused even with no band connected.
    const built = buildCommand(generation, cmd, nextSeq(this.seq), body)
    if (built.effect !== 'read') throw new CommandRefusedError(generation, cmd, 'only read-only commands may be sent by hand')
    if (!transport?.wire || !transport.connected) throw new TransportError('disconnected', 'sending a command', 'No band is connected, so there is nothing to send the command to.')
    if (this.session) throw new CommandRefusedError(generation, cmd, 'no other command may be sent while history is downloading')
    // The band may still be in an earlier transfer (one that ended without being confirmed).
    if (this.bandBusy()) throw new CommandRefusedError(generation, cmd, 'no command may be sent while the band is still in a history transfer; wait a few seconds')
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
        else {
          this.note(`standard battery service reads ${percent} %`)
          if (this.checkFacts && this.checkRunning) this.checkFacts.serviceBattery = percent
        }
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
        if (role === 'firmwareRevision' && !this.currentDevice?.firmware && !transport.wire) this.learnFirmware(text)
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
      // The band-busy time is kept across a reconnect, and another Ember tab may have left the band
      // in a transfer (PROTOCOL.md 5.5, 6.1): until it has passed the band gets nothing, not even the hello.
      await this.waitWhileBandBusy(epoch, attempt === 0 ? 'first' : 'next')
      const built = wire === 'whoop5' ? hello(wire) : hello(wire, this.takeSeq())
      if (wire === 'whoop5') this.seq = GEN5_HELLO_SEQ
      this.awaitingHello = true
      // The wait is registered first, so a quick reply is not missed; its timer starts once the
      // write has completed, because on an iPhone the write itself can take seconds (h-sync-review.md 4.10).
      const expected = this.expect(built.cmd, built.seq, t.replyMs)
      expected.reply.catch(() => undefined)
      try {
        await this.writeCommand(built)
      } catch (error) {
        this.cancelWaiter(built.cmd, built.seq)
        this.awaitingHello = false
        if (error instanceof TransportError && (error.code === 'security' || error.code === 'not-owner')) throw error
        if (attempt === 1 || (error instanceof TransportError && error.code === 'disconnected')) throw error
        this.note(`hello write failed, trying once more: ${detailOf(error)}`)
        continue
      }
      expected.arm()
      // Subscriptions made before the link was encrypted are dead: make them again (PROTOCOL.md 5.1 step 6).
      failedRoles = await this.subscribeAll(transport, wire, true)
      try {
        helloReply = await expected.reply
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
    const facts = this.checkFacts
    if (facts) {
      // The band answered on its command channel.
      facts.commands = 'working'
      if (info) {
        facts.helloBattery = info.batteryPercent ?? null
        facts.clockStopped = !info.clock.plausible
      }
    }
    if (helloReply.result !== 'success' || !info) {
      this.note(`hello reply: result ${helloReply.result}, ${helloReply.body.length} body bytes, shape not recognised`)
    } else {
      // Never the serial number or the key bytes (PROTOCOL.md 6.6).
      this.note(`hello: firmware ${info.firmware ?? 'not in reply'}, battery ${info.batteryPercent ?? '?'} %, charging ${info.charging}, band clock ${info.clock.plausible ? new Date(info.clock.unix * 1000).toISOString() : 'not set'}, on wrist ${info.wristOn ?? '?'}, heart-rate broadcast ${info.hrBroadcast ?? '?'}`)
      this.helloHrBroadcast = typeof info.hrBroadcast === 'boolean' ? info.hrBroadcast : null
      if (info.firmware) this.learnFirmware(info.firmware)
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
      if (version?.version) this.learnFirmware(version.version.harvard)
    }
    await this.syncClock(wire, info?.clock)
    const battery = await this.step('battery level', (seq) => getBatteryLevel(wire, seq))
    if (battery?.battery) this.setBattery(battery.battery.percent, null, `battery command, raw ${battery.battery.raw}`)
    const range = await this.step('data range', (seq) => getDataRange(wire, seq), t.dataRangeMs)
    if (range?.dataRange) {
      this.dataRange = range.dataRange
      const d = range.dataRange
      this.note(`data range: ${d.pagesBehind} pages waiting (trim ${d.trimPage}, write ${d.writePage}, capacity ${d.capacityPages}), oldest ${d.oldestUnix ?? 'unknown'}, newest ${d.newestUnix ?? 'unknown'}`)
      if (this.checkFacts) {
        this.checkFacts.pagesWaiting = d.pagesBehind
        this.checkFacts.newestUnix = d.newestUnix ?? null
      }
    } else {
      this.note(`data range: ${range ? `result ${range.result}, ${range.body.length} body bytes, layout not recognised` : 'no answer'}`)
    }
    const liveOn = await this.step('live heart rate', (seq) => setRealtimeHr(wire, seq, true))
    if (!liveOn || liveOn.result !== 'success') {
      this.note(`live heart rate: ${liveOn ? liveOn.result : 'no answer'}`)
      if (!heart) this.setNotice('The band connected but would not start live heart rate. History may still download; if it does not, share the diagnostics log.')
      if (this.checkFacts && this.checkFacts.live !== 'arriving') this.checkFacts.live = 'not-on'
    } else {
      this.checkLiveAsked = true
    }
    this.currentMode = 'full'
    this.keepAliveTimer = setInterval(() => this.keepAlive(wire), t.keepAliveMs)
  }

  /**
   * Whether this page shows live heart rate right now (it is visible and a screen on it shows the
   * reading). The controller sets it; a client on its own assumes it does. The keep-alive only
   * runs while it is true.
   */
  setLiveWanted(wanted: boolean): void {
    this.liveWanted = wanted
  }

  /**
   * Re-arms live heart rate (TOGGLE_REALTIME_HR on), at most every keepAliveMs. Each toggle writes
   * three console lines into the band's memory that every later download carries (the owner's
   * log), so it is sent only by the page that owns the band (writeCommand), only while the page
   * shows live heart rate, not while the standard heart-rate service delivers beats, and never
   * during or close to a history transfer (PROTOCOL.md 3.8, 5.3).
   */
  private keepAlive(wire: WhoopGeneration): void {
    if (this.currentState !== 'ready' || this.currentMode !== 'full' || this.session) return
    const now = this.deps.now()
    let skip: string | null = null
    if (!this.liveWanted) skip = 'not sent: nothing on a visible screen shows live heart rate'
    else if (this.helloHrBroadcast === true && now - this.lastStandardBeatAt < STANDARD_BEATS_FRESH_MS) skip = 'not sent: the standard heart-rate service is delivering beats'
    else if (this.bandBusy()) skip = 'not sent: the band is busy with a history transfer'
    else if (this.alarmOp) skip = 'not sent: an alarm command is waiting for its answer'
    const choice = skip ?? `live heart rate re-armed at most every ${Math.round(this.deps.timings.keepAliveMs / 1000)} s while this page shows it`
    if (choice !== this.keepAliveChoice) {
      this.keepAliveChoice = choice
      this.note(`keep-alive: ${choice}`)
    }
    if (skip) return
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
    // The band's sub-second count is in 1/32768 s; without it the offset is up to a second off (the owner's log).
    const bandUnix = (time: BandTime) => time.unixRaw + (Number.isFinite(time.subsec) ? time.subsec / 32768 : 0)
    let band = (await read()) ?? fromHello ?? null
    const off = band ? bandUnix(band) - phoneUnix() : null
    const facts = this.checkFacts
    if (facts && band) {
      facts.clockStopped = !band.plausible
      facts.clockOffsetSeconds = band.plausible ? off : null
    }
    if (band && band.plausible && off !== null && Math.abs(off) <= CLOCK_TOLERANCE_SECONDS) {
      this.note(`band clock is ${off.toFixed(1)} s from this device: left as it is`)
      this.clockGate = 'right'
      if (facts) facts.clockState = 'agrees'
      return
    }
    this.note(band ? `band clock is ${band.plausible ? `${(off ?? 0).toFixed(1)} s off` : 'not set'}: setting it` : 'band clock could not be read: setting it')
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
      this.clockGate = 'phone-wrong'
    }
    band = (await read()) ?? band
    if (!band) return
    if (band.plausible && Math.abs(bandUnix(band) - phoneUnix()) <= CLOCK_TOLERANCE_SECONDS) {
      this.note('band clock now agrees with this device')
      this.clockGate = 'right'
      if (facts) facts.clockState = 'set'
      return
    }
    if (this.clockGate !== 'phone-wrong') this.clockGate = 'off'
    // A band that will not take a clock counts from 1970: shift its timestamps instead (PROTOCOL.md 3.4).
    // A clock that is merely off is not shifted: its records keep the band's times (clockOffsetFor gives 0).
    this.clockOffset = clockOffsetFor(band.unixRaw, phoneUnix())
    if (facts) {
      facts.clockState = 'offset'
      facts.clockShifted = this.clockOffset !== 0
    }
    this.note(`band clock still ${band.plausible ? 'off' : 'not set'} after setting; decoding with an offset of ${this.clockOffset} s`)
    if (this.clockOffset !== 0) this.setNotice('The band would not take the time from this device. Ember is correcting its timestamps itself; older records may carry wrong times.')
  }

  /** Unknown territory: say so plainly, keep the link and the log going, and fall back to the standard heart-rate service. */
  private async handshakeFailed(transport: Transport, error: unknown): Promise<void> {
    this.awaitingHello = false
    this.note(`handshake failed: ${detailOf(error)}`)
    const facts = this.checkFacts
    if (facts && error instanceof TransportError) {
      // What the failure says about the command channel (the pairing wall, or no answer at all).
      if (error.code === 'security') facts.commands = 'refused'
      else if (error.code === 'timeout' && facts.commands !== 'working') facts.commands = 'no-reply'
    }
    this.finishCheck()
    const open = transport.connected
    let live = false
    if (open && transport.wire) {
      live = await this.subscribeStandard(transport).catch(() => false)
      if (live) this.currentMode = 'heart-rate'
    }
    if (!open) this.transport = null
    const base = sentence(error, 'introducing Ember to the band')
    const tail = open ? ` ${SHARE_LOG}${live ? ' Live heart rate may still appear, because the band offers it without pairing.' : ''}` : ''
    this.failure = { code: error instanceof TransportError ? error.code : 'unknown', stage: 'handshake', message: base }
    if (open) this.startLiveFlush()
    this.setState('error', base + tail)
  }

  // -------------------------------------------------------------- incoming

  private onChunk(role: TransportRole, chunk: Uint8Array): void {
    const transport = this.transport
    if (!transport?.wire) return
    // beacio gives every tab every notification: while another tab has the band, what arrives is
    // that tab's business. Not decoded, not logged, not kept as a probe.
    if (!this.deps.owner.owns(transport)) return
    if (role === 'diagnostics') {
      // The diagnostics channel carries the band's own crash-report chunks, not WHOOP frames, and
      // they can hold an identifier (PROTOCOL.md, the owner's first log): never deframed, never shown.
      this.note(`diagnostics chunk, ${chunk.length} bytes (contents withheld: may include an identifier)`)
      return
    }
    let deframer = this.deframers.get(role)
    if (!deframer) {
      deframer = new Deframer(transport.wire, { partialTimeoutMs: this.deps.timings.partialFrameMs })
      this.deframers.set(role, deframer)
    }
    const { frames, problems } = deframer.push(chunk, this.deps.monotonic())
    // Bytes Ember could not read are never logged whole unless the detailed log is on: on the data
    // channel they may hold history readings, elsewhere an identifier. While the hello reply is
    // awaited they may hold the serial number: only their start is kept even then.
    const hello = this.awaitingHello && role === 'commandResponse'
    const limit = hello ? 16 : this.deps.log.detailed ? undefined : role === 'data' ? DATA_HEAD_BYTES : UNREAD_HEAD_BYTES
    for (const problem of problems) {
      const head = limit === undefined ? problem.head : problem.head.subarray(0, limit)
      this.note(`${role}: ${problem.reason} at byte ${problem.offset}, ${problem.length} bytes${problem.type !== undefined ? `, packet type ${problem.type}` : ''}, starts ${bytesToHex(head)}`)
      // Whatever was lost on the data characteristic during a download may have been part of a
      // batch: that batch must not be acknowledged; the band sends it again (PROTOCOL.md 5.3 step 5).
      if (role === 'data') this.markLoss(lossWords(problem))
    }
    if (problems.length > 0 && !this.session) {
      this.deps.log.raw('rx', role, chunk, this.deps.now(), 'notification the deframer could not use in full', limit)
      this.probe(chunk, hello)
    }
    for (const frame of frames) this.onFrame(role, frame)
  }

  /** The phone dropped notifications before this page read them (beacio on an iPhone). */
  private onOverflow(role: TransportRole, info: OverflowInfo): void {
    const transport = this.transport
    if (!transport || !this.deps.owner.owns(transport)) return
    this.note(`${role}: the phone dropped ${info.lost ?? info.evicted ?? '?'} notifications before Ember could read them (queue ${info.capacity ?? '?'})`)
    // A batch comes only on the data characteristic (PROTOCOL.md 5.3).
    if (role !== 'data') return
    const session = this.session
    if (!session || session.phase === 'waiting') return
    // The event may come before or after the notifications around the loss, so it is charged to
    // the next decision about acknowledging a batch, whichever batch that is.
    session.overflows += 1
  }

  /** Marks the batch being received (or about to be, when its start was the part lost) as not to be acknowledged. */
  private markLoss(why: string): void {
    const session = this.session
    if (!session || session.phase === 'waiting') return
    const batch = (session.batch ??= this.newBatch(false))
    batch.damaged ??= why
  }

  private newBatch(started: boolean): Batch {
    return { started, frames: [], bytes: 0, damaged: null, counted: new Set(), repeats: 0 }
  }

  /** True while a round has asked the band for history (or the band started on its own): frames then belong to this download. */
  private downloading(session: SyncSession | null): session is SyncSession {
    return session !== null && session.phase !== 'waiting'
  }

  /** The band is in a transfer this page did not ask for (or no longer listens to): it ignores a request until it leaves it. */
  private strayFrame(): void {
    this.raiseBusy(this.deps.monotonic() + this.deps.timings.strayFrameBusyMs)
  }

  private bandBusy(): boolean {
    return this.deps.monotonic() < this.busyUntil
  }

  /** Raises the band-busy time to `until` (monotonic ms), and tells the other pages (the board). */
  private raiseBusy(until: number): void {
    if (until > this.busyUntil) this.busyUntil = until
    this.shareBusy(until - this.deps.monotonic())
  }

  /** Tells the other pages that the band may be in a transfer for `ms` more. */
  private shareBusy(ms: number): void {
    const id = boardKey(this.transport ?? this.lastTransport)
    if (id && ms > 0) this.deps.busyBoard?.extend(id, ms)
  }

  /** The longest the band stays in a transfer after the last thing Ember heard of it (PROTOCOL.md 5.5). */
  private busyLimitMs(): number {
    const t = this.deps.timings
    return Math.max(t.busyAfterEndMs, t.busyAfterStartMs, t.busyAfterRequestMs)
  }

  /**
   * Takes in what the other pages wrote on the board: the band may be in a transfer one of them
   * left open. Never more than one transfer's worth (a clock that jumped cannot hold the band up).
   * True when that made the band-busy time later.
   */
  private readBoard(): boolean {
    const board = this.deps.busyBoard
    const id = boardKey(this.transport)
    if (!board || !id) return false
    const left = Math.min(board.left(id), this.busyLimitMs())
    const until = this.deps.monotonic() + left
    if (left <= 0 || until <= this.busyUntil) return false
    this.busyUntil = until
    return true
  }

  /**
   * Another Ember tab had the band and may have left it in a transfer (it was downloading when
   * this page took the band): the band counts as busy for busyAfterStartMs from now, as after a
   * transfer whose end this page did not see (PROTOCOL.md 5.5). The handshake waits it out.
   */
  assumeBandBusy(why: string): void {
    const ms = this.deps.timings.busyAfterStartMs
    this.note(`the band counts as busy for ${(ms / 1000).toFixed(1)} s: ${why}`)
    this.raiseBusy(this.deps.monotonic() + ms)
  }

  /**
   * Resolves once the band-busy time has passed (a stray frame heard meanwhile extends it, and so
   * does what another page wrote on the board); throws LinkLost when this connection ends first.
   * Looks again at least once a second, so a timer an iPhone held back while the page was
   * suspended only makes the wait longer. A band that stays busy for twice the longest band-busy
   * time is not leaving its transfer (another app may be downloading over the same link): the
   * handshake then ends with BAND_STILL_BUSY and writes nothing.
   */
  private async waitWhileBandBusy(epoch: number, which: 'first' | 'next'): Promise<void> {
    let noted = false
    let from: number | null = null
    try {
      for (;;) {
        if (epoch !== this.epoch) throw new LinkLost()
        const fromBoard = this.readBoard()
        const mono = this.deps.monotonic()
        const left = this.busyUntil - mono
        if (left <= 0) return
        from ??= mono
        const waited = this.handshakeWaitedMs + (mono - from)
        if (waited >= 2 * this.busyLimitMs()) {
          throw new TransportError('busy', 'greeting the band', BAND_STILL_BUSY, `the band was still in a history transfer after ${(waited / 1000).toFixed(1)} s of waiting`)
        }
        if (!noted) {
          noted = true
          const why = fromBoard
            ? 'this tab or another Ember tab may have left the band in a history transfer'
            : which === 'first'
              ? 'the band may still be in the transfer the last connection left open'
              : 'the band is still in a history transfer'
          this.note(`waiting ${(left / 1000).toFixed(1)} s before the ${which} command: ${why}`)
        }
        this.setHandshakeWait(left)
        await sleep(Math.min(left, 1000))
      }
    } finally {
      if (from !== null) this.handshakeWaitedMs += this.deps.monotonic() - from
      this.setHandshakeWait(0)
    }
  }

  /** Tells the screen how long the handshake still waits for the band (0: it does not). */
  private setHandshakeWait(leftMs: number): void {
    const seconds = leftMs > 0 ? Math.ceil(leftMs / 1000) : 0
    if ((this.handshakeWaiting?.seconds ?? 0) === seconds) return
    this.handshakeWaiting = seconds > 0 ? { reason: 'band-busy', seconds, until: this.deps.now() + leftMs } : null
    this.emitState()
  }

  private onFrame(role: TransportRole, frame: Frame): void {
    const now = this.deps.now()
    const log = this.deps.log
    const session = this.session
    const downloading = this.downloading(session)
    // Any part of a history transfer, this page's or not: an alarm command waits until the band has been quiet for a while.
    if (isHistoryFrame(role, frame)) this.lastHistoryFrameAt = this.deps.monotonic()
    // The idle watchdog is re-armed by records, events and console text here, and by metadata
    // further down, where a repeated end of batch can be told apart (it must not keep a dead transfer alive).
    if (downloading && (frame.type === PacketType.HISTORICAL_DATA || frame.type === PacketType.EVENT || frame.type === PacketType.CONSOLE_LOGS)) {
      this.armIdle(session)
    }

    // History records are routed by type alone and decoded after they are stored. Their lines carry
    // heart-rate readings, so only the detailed log shows any; the batch summary stands for them.
    if (frame.type === PacketType.HISTORICAL_DATA) {
      this.logRecord(role, frame, now)
      if (downloading) this.appendToBatch(session, role, frame)
      else {
        // An earlier transfer still running, or another app's: the band ignores a request until it ends.
        this.strayFrame()
        this.outsideRecords += 1
        if (this.outsideRecords <= 3 || this.outsideRecords % 100 === 0) this.note(`a history record arrived outside a download (${this.outsideRecords} on this connection); kept as a probe frame`)
        this.probe(frame.bytes, false)
      }
      return
    }

    const parsed = parseFrame(frame, this.parseOptions())
    if (parsed.kind === 'realtime') {
      this.realtimeLogged += 1
      // One line a minute, so live heart rate neither fills the log nor pushes the handshake out of it.
      if (now - this.liveLoggedAt >= LIVE_LOG_EVERY_MS) {
        this.liveLoggedAt = now
        log.summary('rx', role, [frame.bytes], now, `[live packet ${this.realtimeLogged}; one line a minute]`)
      }
      this.lastRealtimeAt = now
      this.liveArrived()
      const stamped: BandSample = parsed.sample ?? { ts: Math.floor(now / 1000), hr: parsed.hrRaw, rr: parsed.rrRaw }
      this.onLiveSample(cleanSample(stamped, undefined), now)
      return
    }
    // What the data channel carries during a download (starts, ends, console text, events) and every
    // reply to an acknowledgement is the download's traffic; the band saying it is complete is a note.
    const traffic = (downloading && role === 'data' && !(parsed.kind === 'metadata' && parsed.meta === 'complete')) || (parsed.kind === 'response' && parsed.cmd === Cmd.HISTORICAL_DATA_RESULT)
    log.frame('rx', role, frame.bytes, now, traffic ? TRAFFIC : undefined)
    // Listening: every frame is kept, except the hello reply with its serial number and key bytes.
    if (this.listening && !(parsed.kind === 'response' && (parsed.cmd === Cmd.GET_HELLO || parsed.cmd === Cmd.GET_HELLO_HARVARD))) this.probe(frame.bytes, false)

    switch (parsed.kind) {
      case 'response': {
        if (parsed.result === 'pending') {
          // Interim: the real answer follows. Only an alarm command's wait hears it (the test buzz answers PENDING first).
          this.waiters.find((w) => w.heard && w.cmd === parsed.cmd && w.seq === parsed.originSeq)?.heard?.(parsed, frame.bytes)
          return
        }
        if (parsed.cmd === Cmd.SEND_HISTORICAL_DATA && parsed.result === 'success' && downloading) session.answers += 1
        const waiter = this.waiters.find((w) => w.cmd === parsed.cmd && w.seq === parsed.originSeq)
        if (!waiter) return
        waiter.heard?.(parsed, frame.bytes)
        waiter.timer?.cancel()
        this.waiters = this.waiters.filter((w) => w !== waiter)
        waiter.resolve(parsed)
        return
      }
      case 'event':
        if (parsed.battery) this.setBattery(parsed.battery.percent, parsed.battery.charging ?? null, 'battery event')
        if (parsed.alarm) this.onAlarmEvent(parsed, parsed.alarm, role === 'data', now)
        if (downloading && session.batch) this.appendToBatch(session, role, frame)
        return
      case 'metadata':
        this.onMetadata(session, role, frame, parsed)
        return
      case 'console':
        if (downloading && session.batch) this.appendToBatch(session, role, frame)
        return
      case 'other':
      case 'malformed':
        if (downloading && session.batch) this.appendToBatch(session, role, frame)
        this.unknownFrame(frame, parsed.kind === 'malformed' ? parsed.problem : `packet type ${parsed.typeName}`)
        return
      default:
        return
    }
  }

  private onMetadata(session: SyncSession | null, role: TransportRole, frame: Frame, parsed: ParsedMetadata): void {
    // HISTORY_START while a round waits to ask again: the band answered an earlier request of this round late.
    const lateStart = parsed.meta === 'start' && session !== null && session.phase === 'waiting' && session.requests > 0
    if (!this.downloading(session) && !lateStart) {
      // Nobody here asked for it: an earlier transfer is still running (an end is sent again until
      // the band gives up on it), and a request now would be ignored (PROTOCOL.md 5.5).
      this.strayFrame()
      if (parsed.meta === 'end') this.note(`an end of batch (${bytesToHex(parsed.token)}) arrived while no download was asking: the band is still in an earlier transfer; not acknowledged`)
      else this.note('history metadata arrived outside a download; ignored')
      return
    }
    if (!session) return
    if (parsed.meta === 'start') {
      this.transferStarted(session)
      const open = session.batch
      const first = open?.started && open.frames.length === 1 ? open.frames[0] : undefined
      if (open && first && sameBytes(first.bytes, frame.bytes)) {
        // The same start delivered twice.
        open.repeats += 1
        return
      }
      if (open && open.frames.length > 0) this.storeUnacknowledged(session, open, 'a new batch started before the previous one ended')
      const batch = this.newBatch(true)
      batch.frames.push(frame)
      batch.bytes += frame.bytes.length
      session.batch = batch
    } else if (parsed.meta === 'end') {
      this.onBatchEnd(session, parsed, frame)
    } else if (parsed.meta === 'complete') {
      if (session.batch && session.batch.frames.length > 0) this.storeUnacknowledged(session, session.batch, 'the band said it was done in the middle of a batch')
      session.batch = null
      // The band ends the transfer at once (PROTOCOL.md 5.4): no other page needs to wait for it.
      const id = boardKey(this.transport)
      if (id) this.deps.busyBoard?.clear(id)
      this.finishRound(session, 'complete')
    } else {
      this.armIdle(session)
      // Kept with the batch it came in (not counted: metadata is outside packetCount), else as a probe.
      if (session.batch) this.appendToBatch(session, role, frame, false)
      this.unknownFrame(frame, parsed.problem)
    }
  }

  /** HISTORY_START: the transfer this round asked for is running. From here the idle watchdog applies, not the start watchdog. */
  private transferStarted(session: SyncSession): void {
    const mono = this.deps.monotonic()
    if (session.phase !== 'flowing') {
      session.roundTimer?.cancel()
      session.roundTimer = undefined
      this.endWait(session, mono)
      session.phase = 'flowing'
      // An end without a start heard before this START belonged to the transfer the band has now
      // left (notifications of one characteristic arrive in order). This transfer may serve that
      // same batch again with the same token, and it must then be taken, not dropped as a repeat.
      session.strays.clear()
      session.strayEndSinceAsk = false
    }
    session.startSeenAt = mono
    // Should this page stop here (suspended, closed or taken), another page knows the band may still be in this transfer.
    this.shareBusy(this.deps.timings.busyAfterStartMs)
    this.armIdle(session)
  }

  /**
   * The first history record of each version on a connection is noted (a new version is worth
   * knowing about); with the detailed log on, the first few records and the first of each version
   * are logged in full.
   */
  private logRecord(role: TransportRole, frame: Frame, now: number): void {
    const log = this.deps.log
    // Inner byte 1 of a history record is its version (PROTOCOL.md 4.4).
    const version = frame.seq
    const firstOfVersion = !this.versionsLogged.has(version)
    if (firstOfVersion) this.versionsLogged.add(version)
    if (log.detailed && (this.historyLogged < RECORDS_LOGGED || firstOfVersion)) {
      this.historyLogged += 1
      log.frame('rx', role, frame.bytes, now)
    } else if (firstOfVersion) {
      this.note(`first history record of version ${version} on this connection, ${frame.bytes.length} bytes (readings left out; the detailed log keeps them)`)
    }
  }

  private unknownFrame(frame: Frame, why: string): void {
    this.unknownNoted += 1
    // Every batch of a download can carry one: after the first few of a connection they go with its traffic.
    this.note(`frame Ember cannot decode: ${why}`, this.unknownNoted > UNKNOWN_NOTED && this.downloading(this.session) ? TRAFFIC : undefined)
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
    if (!transport || !this.deps.owner.owns(transport)) return
    const now = this.deps.now()
    // R-R words are milliseconds on a WHOOP 5.0 and 1/1024 s everywhere else (PROTOCOL.md 4.6).
    const measurement = parseHeartRateMeasurement(chunk, hrsRrUnit(transport.wire ?? transport.generation))
    this.realtimeLogged += 1
    if (now - this.liveLoggedAt >= LIVE_LOG_EVERY_MS) {
      this.liveLoggedAt = now
      this.deps.log.raw('rx', 'heartRate', chunk, now, measurement ? `standard heart rate ${measurement.hrRaw} bpm, rr ${measurement.rrRaw.join(' ')}, contact ${measurement.contact} [one line a minute]` : 'standard heart rate, too short to read')
    }
    if (!measurement) return
    if (measurement.hrRaw > 0) {
      this.lastStandardBeatAt = now
      this.liveArrived()
    }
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

  // -------------------------------------------------------------- the band's alarm (WHOOP 5.0)

  /** True while an alarm command (set, clear or test buzz) waits for the band's answer. */
  get alarmBusy(): boolean {
    return this.alarmOp !== null
  }

  /**
   * Resolves once no alarm command waits for the band's answer (at once when none does; at most
   * 10 to 25 seconds). For the automatic sync and the band check, which send nothing meanwhile.
   * Never rejects.
   */
  alarmSettled(): Promise<void> {
    const op = this.alarmOp
    return op ? op.then(() => undefined, () => undefined) : Promise.resolve()
  }

  /**
   * How long (ms) an alarm command still has to wait for the band to leave a history transfer:
   * the band-busy time (this page's and the shared board's) and alarmQuietMs after the last
   * history frame. 0 when neither holds it up. A download running or waiting is not counted here.
   */
  alarmWaitMs(): number {
    this.readBoard()
    const mono = this.deps.monotonic()
    const quietMs = this.deps.timings.alarmQuietMs ?? DEFAULT_ALARM_QUIET_MS
    return Math.max(0, this.busyUntil - mono, this.lastHistoryFrameAt + quietMs - mono)
  }

  /**
   * The wake instant (unix seconds) of the last alarm this client sent that the band did not
   * refuse (accepted, or unanswered: it may be armed), until a confirmed clear; null otherwise.
   */
  get lastAlarmUnix(): number | null {
    return this.armedUnix
  }

  /**
   * Whether the band of this connection (or the last one) can take Ember's alarm: 'yes' for a
   * WHOOP 5.0 and the simulator, 'whoop4', 'other' for a standard heart-rate strap, 'unknown'
   * before the first connection.
   */
  get alarmSupport(): 'yes' | 'whoop4' | 'other' | 'unknown' {
    const transport = this.transport ?? this.lastTransport
    if (!transport) return 'unknown'
    if (transport.wire === 'whoop5') return 'yes'
    return transport.wire === 'whoop4' ? 'whoop4' : 'other'
  }

  /**
   * Why an alarm command may not be sent now, or null (PROTOCOL.md 3.11): it needs a WHOOP 5.0,
   * a ready connection in full mode that this tab owns, no download running or waiting, no
   * transfer the band may still be in (this page's, or another tab's on the shared board), no
   * history frame for alarmQuietMs, and no other alarm command (`inside`: asked by the running one);
   * to set the alarm or buzz, also a band clock this connection found right (the clock gate).
   * Uses the band-busy time the download code keeps; never aborts a transfer to make room.
   */
  private alarmBlock(action: AlarmAction, inside = false): { outcome: 'unsupported' | 'blocked'; message: string } | null {
    const words = ALARM_ACTION[action]
    const transport = this.transport
    if (transport && transport.wire !== 'whoop5') {
      return { outcome: 'unsupported', message: transport.wire === 'whoop4' ? ALARM_UNSUPPORTED_WHOOP4 : ALARM_UNSUPPORTED_OTHER }
    }
    const blocked = (message: string) => ({ outcome: 'blocked' as const, message })
    if (!transport || !transport.connected) return blocked(words.connect)
    // (A download asked for during an alarm command waits for it, so it does not count here.)
    if (this.currentState === 'syncing' || this.session || this.syncing) return blocked(`Wait for the download to finish, then ${words.then}.`)
    if (this.currentState === 'connecting' || this.currentState === 'handshaking') return blocked(`Wait for the band to finish connecting, then ${words.then}.`)
    if (this.currentState !== 'ready') return blocked(words.connect)
    if (this.currentMode === 'listen') return blocked(`Listen-only mode sends the band nothing. ${reconnectThen(words.then)}`)
    if (this.currentMode !== 'full') return blocked(`Ember could not finish greeting the band, so it sends it nothing more. ${reconnectThen(words.then)}`)
    if (!this.deps.owner.owns(transport)) return blocked(HANDED_OVER)
    if (!inside && this.alarmOp) return blocked('Ember is still waiting for the band to answer an earlier alarm command. Wait a few seconds, then try again.')
    this.readBoard()
    if (this.bandBusy() || this.handshakeWaiting) return blocked(`The band is still finishing a download. Wait a few seconds, then ${words.then}.`)
    const quietMs = this.deps.timings.alarmQuietMs ?? DEFAULT_ALARM_QUIET_MS
    if (this.deps.monotonic() - this.lastHistoryFrameAt < quietMs) return blocked(`The band is still sending history. Wait a few seconds, then ${words.then}.`)
    // The clock gate: the alarm is armed, and the test buzz sent, only when this connection read the
    // band clock and found it right. The buzz's distance from the band's alarm is measured on this
    // device's clock, which says nothing about when a band with a wrong clock runs its alarm. A
    // clear is never held back: it takes an alarm off a band whose clock is wrong.
    if ((action === 'set' || action === 'buzz') && (this.clockGate !== 'right' || this.clockOffset !== 0)) {
      return blocked(clockGateWords(action, this.clockGate === 'right' ? 'off' : this.clockGate))
    }
    return null
  }

  /** Runs one alarm operation; while it runs alarmBusy is true and every other alarm command is refused. */
  private runAlarmOp<T>(run: () => Promise<T>): Promise<T> {
    // Marked busy before the first byte goes out; the operation starts in the next microtask.
    const op: Promise<T> = Promise.resolve()
      .then(run)
      .finally(() => {
        if (this.alarmOp === op) this.alarmOp = null
        this.noteWork()
      })
    this.alarmOp = op
    this.noteWork()
    return op
  }

  /**
   * One alarm or buzz command: checked against the rules once more, written once, never retried,
   * resent or queued for later, and answered within `timeoutMs` of the write. Every reply is
   * logged with its bytes, and so is a missing one.
   */
  private async alarmCommand(action: AlarmAction, build: (seq: number) => BuiltCommand, timeoutMs: number, about: string): Promise<AlarmAnswer> {
    const block = this.alarmBlock(action, true)
    if (block) {
      this.note(`alarm: nothing sent (${action}): ${block.message}`)
      return { kind: 'not-sent', message: block.message }
    }
    let built: BuiltCommand
    try {
      built = build(this.takeSeq())
    } catch (error) {
      this.note(`alarm: nothing sent (${action}): ${detailOf(error)}`)
      return { kind: 'not-sent', message: 'Ember did not send that command to the band. Share the diagnostics log from this screen to get help.' }
    }
    const firmware = this.connectionFirmware ?? this.currentDevice?.firmware ?? 'unknown'
    const what = `${built.name} seq ${built.seq} ${about}, firmware ${firmware}, sent ${new Date(this.deps.now()).toISOString()}`
    try {
      const reply = await this.request(built, timeoutMs, (heard, bytes) => {
        if (heard.result === 'pending') this.note(`alarm: ${built.name} seq ${built.seq} answered PENDING (an interim answer), raw ${bytesToHex(bytes)}`)
        else this.note(`alarm: ${what}: answered ${heard.result} (result ${heard.resultCode}, body ${bytesToHex(heard.body)}), raw ${bytesToHex(bytes)}`)
      })
      return { kind: 'answer', reply }
    } catch (error) {
      if (error instanceof TransportError && error.code === 'not-owner') {
        this.note(`alarm: ${what}: not written, this tab no longer has the band`)
        return { kind: 'not-sent', message: HANDED_OVER }
      }
      const timedOut = error instanceof ReplyTimeout
      this.note(`alarm: ${what}: ${timedOut ? `no answer within ${timeoutMs / 1000} s` : `no answer: ${detailOf(error)}`}`)
      return { kind: 'no-answer', linkLost: !timedOut }
    }
  }

  /**
   * Arms the band's own alarm (WHOOP 5.0 only) for the next time this device's clock reads
   * `wake` ('HH:MM', 24-hour, in this device's time zone), at least 2 minutes and at most 26
   * hours ahead. Sends SET_ALARM_TIME once and, after an accepted reply, reads the alarm back
   * once (PROTOCOL.md 3.11). Sent only when the band clock was read on this connection and
   * agrees with this device: the time is never shifted to make up for a clock that is off.
   * Resolves, never rejects; see AlarmSetOutcome.
   */
  async setAlarm(wake: string, options: SetAlarmOptions = {}): Promise<AlarmSetResult> {
    const now = this.deps.now()
    const nothing = (outcome: 'unsupported' | 'blocked', message: string): AlarmSetResult => ({ outcome, wakeUnix: null, detail: null, message, at: now })
    // Every rule of alarmBlock, the clock gate included: nothing is sent unless this connection
    // found the band clock right, and the time is never shifted to make up for a clock that is off.
    const block = this.alarmBlock('set')
    if (block) return nothing(block.outcome, block.message)
    const zone = options.zone ?? deviceZone
    const from = Math.max(now, options.notBefore ?? now)
    const instant = nextWakeInstant(wake, from, zone)
    if (instant === null) return nothing('blocked', `Choose a wake time in hours and minutes, like ${wakeTimeText('06:30')}.`)
    if (instant - now < MIN_ALARM_LEAD_MS || instant - now > MAX_ALARM_LEAD_MS) {
      return nothing('blocked', 'That wake time is more than 26 hours away, so Ember did not set it yet.')
    }
    const wakeUnix = Math.round(instant / 1000)
    const words = wakeWords(instant, now, zone)
    return this.runAlarmOp(() => this.armAndReadBack(wakeUnix, words))
  }

  private async armAndReadBack(wakeUnix: number, words: string): Promise<AlarmSetResult> {
    const result = (outcome: AlarmSetOutcome, message: string, detail: number | null = null): AlarmSetResult => ({
      outcome,
      wakeUnix: outcome === 'blocked' ? null : wakeUnix,
      detail,
      message,
      at: this.deps.now(),
    })
    const replyMs = this.deps.timings.alarmReplyMs ?? DEFAULT_ALARM_REPLY_MS
    let set = await this.alarmCommand('set', (seq) => armAlarm('whoop5', seq, wakeUnix, ALARM_BUZZ_SECONDS), replyMs, `for ${isoOf(wakeUnix)} (${wakeUnix}), buzzing up to ${ALARM_BUZZ_SECONDS} s`)
    // Only documentation says the band takes 120 s (PROTOCOL.md 3.11). If it says the buzz length is
    // out of range, the 30-second record of WHOOP's own app is sent once instead, from the same tap.
    let short = false
    if (set.kind === 'answer' && !alarmSetAccepted(set.reply) && set.reply.alarm?.detail === ALARM_DETAIL_DURATION) {
      this.note(`alarm: the band refused a ${ALARM_BUZZ_SECONDS} s buzz (detail ${ALARM_DETAIL_DURATION}); sending the ${ALARM_BUZZ_SECONDS_FALLBACK} s record instead`)
      short = true
      set = await this.alarmCommand('set', (seq) => armAlarm('whoop5', seq, wakeUnix, ALARM_BUZZ_SECONDS_FALLBACK), replyMs, `for ${isoOf(wakeUnix)} (${wakeUnix}), buzzing up to ${ALARM_BUZZ_SECONDS_FALLBACK} s`)
    }
    if (set.kind === 'not-sent') return result('blocked', set.message)
    if (set.kind === 'no-answer') {
      // Never taken as accepted, but it may be armed: the test buzz keeps clear of it.
      this.armedUnix = wakeUnix
      return result(
        'unknown',
        set.linkLost
          ? "The connection was lost before the band answered, so Ember can't tell whether the alarm was set. Keep a phone alarm, and set the alarm again once the band is connected."
          : "The band didn't answer, so Ember can't tell whether the alarm was set. Keep a phone alarm, and set the alarm again while the band is connected.",
      )
    }
    const reply = set.reply
    if (!alarmSetAccepted(reply)) {
      const detail = reply.alarm?.detail ?? null
      if (reply.result === 'unsupported') {
        return result('refused', "The band answered that it doesn't support this alarm. Keep a phone alarm. Sharing the diagnostics log from this screen helps to find out why.", detail)
      }
      if (detail === ALARM_DETAIL_TIME_NOT_AHEAD) {
        // The band's clock is ahead of the time Ember checked on connecting: a new connection checks it again.
        return result('refused', `The band didn't take the alarm: ${alarmDetailWords(detail)}. Ember checks the band's clock when it connects. ${reconnectThen('set the alarm again')}`, detail)
      }
      return result('refused', `The band didn't take the alarm: ${alarmDetailWords(detail ?? undefined)}. Keep a phone alarm. Sharing the diagnostics log from this screen helps to find out why.`, detail)
    }
    this.armedUnix = wakeUnix
    const accepted = short ? `The band accepted an alarm for ${words}. ${ALARM_SHORT_NOTE}` : `The band accepted an alarm for ${words}.`
    const stop = short ? ALARM_STOP_HINT_SHORT : ALARM_STOP_HINT
    const read = await this.alarmCommand('read', (seq) => readAlarm('whoop5', seq), replyMs, `slot 1, expecting ${isoOf(wakeUnix)} (${wakeUnix})`)
    if (read.kind === 'answer' && alarmReadMatches(read.reply, wakeUnix)) return result('confirmed', `${accepted} ${ALARM_CAVEAT} ${stop}`)
    const reported = read.kind === 'answer' ? read.reply.alarm?.wakeUnix : undefined
    this.note(`alarm: read back unclear: ${read.kind === 'answer' ? `the band reported ${reported === undefined ? 'no time' : `${reported}`} with result ${read.reply.result}` : read.kind === 'no-answer' ? 'no answer' : 'not sent'}; the alarm counts as accepted, not confirmed`)
    return result('accepted', `${accepted} Ember couldn't read the alarm back. ${ALARM_CAVEAT} ${stop}`)
  }

  /**
   * Clears the band's alarm in slot 1 (DISABLE_ALARM 02 01, WHOOP 5.0 only), once. It does not stop
   * a buzz that is already running: a double tap on the band does. Resolves, never rejects.
   */
  async clearAlarm(): Promise<AlarmClearResult> {
    const now = this.deps.now()
    const block = this.alarmBlock('clear')
    if (block) return { outcome: block.outcome, message: block.message, at: now }
    return this.runAlarmOp(async (): Promise<AlarmClearResult> => {
      const replyMs = this.deps.timings.alarmReplyMs ?? DEFAULT_ALARM_REPLY_MS
      const answer = await this.alarmCommand('clear', (seq) => clearAlarmFrame('whoop5', seq), replyMs, 'slot 1')
      const at = this.deps.now()
      if (answer.kind === 'not-sent') return { outcome: 'blocked', message: answer.message, at }
      if (answer.kind === 'answer' && alarmClearConfirmed(answer.reply)) {
        this.armedUnix = null
        return { outcome: 'cleared', message: 'The band cleared its alarm. A buzz that is already running stops with a double tap on the band.', at }
      }
      return { outcome: 'not-confirmed', message: "The band didn't confirm that it cleared the alarm, so it may still go off. Keep the band connected and try again.", at }
    })
  }

  /**
   * One short buzz (WHOOP 5.0 only), to feel what the band does. Call it only from a tap. Refused
   * within 10 minutes of an armed alarm (this client's last one, or `alarmAt`), below 20 % battery
   * or when the battery is not known, and under every rule of setAlarm(), the clock gate included:
   * those 10 minutes are measured on this device's clock, so a band whose clock this connection did
   * not find right gets no buzz. A PENDING reply is interim; 'played' needs the final reply with
   * detail 5 within 15 s. Resolves, never rejects.
   */
  async testBuzz(options: TestBuzzOptions = {}): Promise<BuzzResult> {
    const now = this.deps.now()
    const block = this.alarmBlock('buzz')
    if (block) return { outcome: block.outcome, message: block.message, at: now }
    if (this.batteryPct === null) return { outcome: 'blocked', message: `Ember hasn't read the band's battery on this connection, so it won't buzz the band. ${reconnectThen('test the buzz')}`, at: now }
    if (this.batteryPct < BUZZ_MIN_BATTERY) return { outcome: 'blocked', message: `The band's battery is below ${BUZZ_MIN_BATTERY} %, so Ember won't buzz it. Charge the band, then try again.`, at: now }
    for (const armed of [this.armedUnix, options.alarmAt ?? null]) {
      if (armed !== null && Math.abs(armed * 1000 - now) <= BUZZ_ALARM_GAP_MS) {
        return { outcome: 'blocked', message: "The band's alarm is due within 10 minutes, so Ember won't buzz the band now: a buzz could get in the way of the alarm.", at: now }
      }
    }
    return this.runAlarmOp(async (): Promise<BuzzResult> => {
      const buzzMs = this.deps.timings.buzzReplyMs ?? DEFAULT_BUZZ_REPLY_MS
      const answer = await this.alarmCommand('buzz', (seq) => testBuzzFrame('whoop5', seq), buzzMs, 'one short buzz')
      const at = this.deps.now()
      if (answer.kind === 'not-sent') return { outcome: 'blocked', message: answer.message, at }
      if (answer.kind === 'answer' && buzzReplyKind(answer.reply) === 'played') return { outcome: 'played', message: 'The band played the test buzz.', at }
      return { outcome: 'sent', message: "Ember sent the test buzz, but the band didn't confirm the buzz.", at }
    })
  }

  /** An alarm or buzz event: logged in words (its bytes are in the line above) and handed to listeners. */
  private onAlarmEvent(event: ParsedEvent, info: AlarmEventInfo, stored: boolean, now: number): void {
    const time = event.time
    const when = time.plausible ? isoOf(time.unix) : `a time that is not believable (${time.unixRaw})`
    const cause = info.cause ? `, ended by ${info.cause}` : ''
    this.note(`alarm event: ${ALARM_EVENT_WORDS[info.kind]}${cause}, stamped ${when}${stored ? ', kept by the band and sent in a download' : ''}`)
    this.emit('alarm', { ...info, bandUnix: time.unix, plausible: time.plausible, stored, at: now })
  }

  // -------------------------------------------------------------- history download

  /**
   * Downloads the history the band holds, following PROTOCOL.md 5.3 and 5.4. Resolves when
   * the download has ended, however it ended; never rejects. A second call while one is
   * running returns the same promise.
   */
  syncNow(options: SyncOptions = {}): Promise<SyncResult> {
    if (this.syncing) return this.syncing
    const alarm = this.alarmOp
    if (alarm) {
      // An alarm command is waiting for its answer (10 to 15 s at most): the download starts after
      // it, if the connection is still there then (syncNow() checks again and says why not).
      if (this.syncAfterAlarm) return this.syncAfterAlarm
      this.note('download waits for the alarm command to finish')
      const waiting = alarm
        .catch(() => undefined)
        .then(() => {
          this.syncAfterAlarm = null
          const next = this.syncNow(options)
          this.noteWork()
          return next
        })
      this.syncAfterAlarm = waiting
      this.noteWork()
      return waiting
    }
    const refusal = this.syncRefusal()
    if (refusal) {
      this.setProgress({ ...IDLE_PROGRESS, message: refusal, outcome: 'refused' })
      return Promise.resolve({ outcome: 'refused', records: 0, batches: 0, bytes: 0, from: null, to: null, minutes: 0, days: [], message: refusal })
    }
    const run = this.runSync(options).finally(() => {
      this.syncing = null
      this.noteWork()
    })
    this.syncing = run
    this.noteWork()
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
    // A save still under way is not waited for, and nothing more is acknowledged (runSync).
    session.stop()
    // While the download is still waiting to ask for the first time in this round there is nothing to stop.
    if (session.phase !== 'waiting' || session.requests > 0) await this.abortTransfer('the download was cancelled')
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

  /** The idle watchdog: only once the transfer has started (before that the start watchdog applies). */
  private armIdle(session: SyncSession): void {
    session.idleTimer?.cancel()
    if (!session.finish || session.phase !== 'flowing') return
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
    session.roundTimer?.cancel()
    session.roundTimer = undefined
    const finish = session.finish
    session.finish = null
    if (!finish) return
    this.endWait(session, this.deps.monotonic())
    // Whatever was received of an unfinished batch is kept; the band still holds it and sends it again.
    if (session.batch && session.batch.frames.length > 0 && outcome !== 'complete') {
      this.storeUnacknowledged(session, session.batch, `the transfer ended (${outcome}) in the middle of a batch`)
    }
    session.batch = null
    if (outcome !== 'complete') this.noteBandBusy(session)
    session.phase = 'waiting'
    finish(outcome)
  }

  /**
   * A transfer that ended without the band saying it was complete leaves the band in it for a
   * while: an unconfirmed end is sent again for 10 s and the band leaves 12.5 s after the first
   * copy; a request before then is ignored (PROTOCOL.md 5.5). Kept across reconnects.
   */
  private noteBandBusy(session: SyncSession): void {
    const t = this.deps.timings
    const until =
      session.unackedEndAt !== null
        ? session.unackedEndAt + t.busyAfterEndMs
        : session.startSeenAt !== null
          ? session.startSeenAt + t.busyAfterStartMs
          : session.askedAt !== null
            ? session.askedAt + t.busyAfterRequestMs
            : null
    if (until !== null) this.raiseBusy(until)
  }

  /**
   * Adds a frame to the batch being received. Only the data characteristic carries a batch: a
   * live event on the events characteristic is not part of it and is not counted (PROTOCOL.md
   * 5.3). An exact repeat of a frame already in the batch is dropped. Metadata is kept but not
   * counted (`counted` false), like HISTORY_START and HISTORY_END.
   */
  private appendToBatch(session: SyncSession, role: TransportRole, frame: Frame, counted = true): void {
    if (role !== 'data') return
    // A record with no start before it (the start was lost) still belongs to a batch.
    const batch = (session.batch ??= this.newBatch(false))
    if (counted) {
      const key = bytesToHex(frame.bytes)
      if (batch.counted.has(key)) {
        batch.repeats += 1
        return
      }
      batch.counted.add(key)
    }
    batch.frames.push(frame)
    batch.bytes += frame.bytes.length
  }

  /** Saves a batch that will not be acknowledged, then decodes it like any other. */
  private storeUnacknowledged(session: SyncSession, batch: Batch, why: string): void {
    this.note(`keeping ${batch.frames.length} frames without acknowledging: ${why}`)
    session.saveChain = session.saveChain.then(async () => {
      const id = await this.saveBatch(session, batch)
      if (id !== null && this.session === session) this.queueIngest(session, batch, id)
    })
  }

  /**
   * Waits for one step of this device's storage during a download, at most storageWaitMs (time the
   * page spent suspended is not counted): IndexedDB can stop answering, and a download must end.
   * Resolves { late: true } when the step took longer (it may still finish on its own); passes a
   * rejection on.
   */
  private storageStep<T>(session: SyncSession, step: Promise<T>, what: string): Promise<{ late: false; value: T } | { late: true }> {
    const ms = this.deps.timings.storageWaitMs ?? DEFAULT_STORAGE_WAIT_MS
    let timer: PatientTimer | undefined
    const late = new Promise<{ late: true }>((resolve) => {
      timer = patientTimeout(
        () => {
          session.storageLate = true
          this.note(`${what}: this device's storage did not answer within ${Math.round(ms / 1000)} s; Ember stopped waiting for it`)
          resolve({ late: true })
        },
        ms,
        this.deps.now,
      )
    })
    return Promise.race([step.then((value) => ({ late: false as const, value })), late]).finally(() => timer?.cancel())
  }

  /** Writes a batch to rawChunks. Resolves with the chunk id once the write has completed, or null when it failed or did not finish in time. */
  private async saveBatch(session: SyncSession, batch: Batch): Promise<number | null> {
    const id = (this.transport ?? this.lastTransport)?.id
    if (!id || session.failure?.outcome === 'save-failed') return null
    try {
      const saved = await this.storageStep(session, this.deps.storage.writeRawChunk(id, 'history', batch.frames.map((frame) => frame.bytes), this.deps.now()), 'saving a batch')
      const noted = saved.late || this.clockOffset === 0 ? saved : await this.storageStep(session, this.deps.storage.noteClockOffset(id, saved.value, this.clockOffset), "noting the band clock's offset")
      if (saved.late || noted.late) {
        // Not known to be stored: never acknowledged. The band keeps the batch.
        session.failure ??= { outcome: 'save-failed', message: STORAGE_STOPPED }
        return null
      }
      return saved.value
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
    // The band sends an unanswered end again about every 2.5 s, and only until the next HISTORY_START
    // (PROTOCOL.md 5.5): an end that closes a batch started in this transfer is that batch's own end,
    // even with the token of the batch before it (two batches at the live end of the history can end
    // in the same flash page).
    if (!session.batch?.started && (session.handled.has(token) || session.strays.has(token))) {
      this.strayFrame()
      this.note(`repeat of the end of batch ${token}; already being handled`, TRAFFIC)
      return
    }
    const mono = this.deps.monotonic()
    const batch: Batch = session.batch ?? this.newBatch(false)
    batch.frames.push(frame)
    batch.bytes += frame.bytes.length
    session.batch = null
    if (!batch.started) {
      // An end with no start in this transfer: an earlier transfer's end sent again, or this
      // batch's start was lost. Its records are not known to be complete: kept, never acknowledged.
      // Its token is not remembered as handled, so the same batch is taken when it comes again whole (finding E2).
      session.strays.add(token)
      this.strayFrame()
      this.storeUnacknowledged(session, batch, 'an end of batch arrived without its start')
      if (session.phase === 'flowing') {
        // In the middle of this transfer: the start of this batch was lost. The band sends the end
        // again and then leaves the transfer; the batch is fetched again once it has.
        session.unackedEndAt = mono
        this.note('end of batch not acknowledged: its start did not arrive')
        this.finishRound(session, 'damaged')
      } else {
        session.strayEndSinceAsk = true
      }
      return
    }
    session.handled.add(token)
    session.unackedEndAt = mono
    // The band stays in this transfer until it has the acknowledgement, or 12.5 s after this end;
    // after an acknowledgement it goes on with the next batch. Another page that takes over meanwhile waits.
    this.shareBusy(this.deps.timings.busyAfterStartMs)
    this.armIdle(session)
    const epoch = session.epoch
    const received = batch.frames.length
    this.deps.log.summary('rx', 'data', batch.frames.map((f) => f.bytes), this.deps.now(), `[batch: ${received} frames received, band counted ${end.packetCount}]`, TRAFFIC)
    if (batch.repeats > 0) this.note(`batch: ${batch.repeats} exact repeats of frames already received were left out`, TRAFFIC)
    // packetCount is the number of frames strictly between HISTORY_START and HISTORY_END (the
    // owner's log: 34 of 34 batches). Fewer means something was lost (PROTOCOL.md 5.3); more loses nothing.
    const counted = batch.counted.size
    if (this.transport?.wire === 'whoop5') {
      if (counted < end.packetCount) batch.damaged ??= `${end.packetCount - counted} of the ${end.packetCount} frames the band counted did not arrive`
      else if (counted > end.packetCount) this.note(`batch: ${counted} frames arrived and the band counted ${end.packetCount}; nothing is missing`, TRAFFIC)
    } else if (counted !== end.packetCount) {
      this.note(`batch: ${counted} frames arrived and the band counted ${end.packetCount} (not checked on this generation)`, TRAFFIC)
    }

    session.saveChain = session.saveChain.then(async () => {
      // 1. Save. Nothing below runs until the write has completed.
      const chunkId = await this.saveBatch(session, batch)
      // The download ended while the save waited (Stop, link lost, another tab, page closing): nothing more is done with this batch.
      if (this.session !== session) return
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
      // The phone reported lost data notifications since the last decision: this batch may be the one that lost them.
      if (session.overflows > session.overflowsCharged) batch.damaged ??= 'the phone dropped notifications during the batch'
      session.overflowsCharged = session.overflows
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
          // Once the band has this it goes on with the next batch (or says it is complete): should
          // this page stop around now, another page knows the band may be in a transfer for one more batch.
          this.shareBusy(this.deps.timings.busyAfterStartMs)
          await this.writeCommand(ackHistory(transport.wire, this.takeSeq(), end))
          this.shareBusy(this.deps.timings.busyAfterStartMs)
          session.ackedInRound += 1
          session.damageRetries = 0
          session.unackedEndAt = null
          return
        } catch (error) {
          this.note(`acknowledgement attempt ${attempt + 1} failed: ${detailOf(error)}`)
          const delay = delays[attempt]
          // Another tab has the band: no acknowledgement may be sent from here again.
          const notOwner = error instanceof TransportError && error.code === 'not-owner'
          if (error instanceof CommandRefusedError || notOwner || delay === undefined || epoch !== this.epoch) break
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
      // The download ended without waiting for this (its storage stopped answering): it no longer counts.
      if (this.session !== session) return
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

  /**
   * One round: wait until the band is free, ask for history, and follow the transfer until it
   * ends. A band still in an earlier transfer answers a request with success and starts nothing
   * (PROTOCOL.md 5.5): if no HISTORY_START comes within startWatchdogMs the round asks again, at
   * most maxRequests times, and ends 'no-start' when none of them started anything.
   */
  private runRound(session: SyncSession, wire: WhoopGeneration): Promise<SyncOutcome> {
    return new Promise<SyncOutcome>((resolve) => {
      session.finish = resolve
      session.batch = null
      session.phase = 'waiting'
      session.handled.clear()
      session.strays.clear()
      session.ackedInRound = 0
      session.requests = 0
      session.answers = 0
      session.firstAskedAt = null
      session.askedAt = null
      session.retryAt = 0
      session.strayEndSinceAsk = false
      session.startSeenAt = null
      session.unackedEndAt = null
      // A loss reported in an earlier round belonged to that round's frames.
      session.overflowsCharged = session.overflows
      this.setProgress({ requests: 0 })
      this.askWhenFree(session, wire)
    })
  }

  /** Asks for history once the band is free; until then waits, says so, and looks again about once a second. */
  private askWhenFree(session: SyncSession, wire: WhoopGeneration): void {
    session.roundTimer = undefined
    if (!session.finish || session.phase !== 'waiting') return
    const t = this.deps.timings
    const mono = this.deps.monotonic()
    let at = Math.max(this.busyUntil, session.retryAt)
    if (session.firstAskedAt !== null && session.requests === t.maxRequests - 1) at = Math.max(at, session.firstAskedAt + t.lastRequestAfterMs)
    const left = at - mono
    if (left <= 0) {
      this.endWait(session, mono)
      this.ask(session, wire)
      return
    }
    const reason: SyncWait['reason'] = session.requests > 0 && !session.strayEndSinceAsk && this.busyUntil <= mono ? 'no-start' : 'band-busy'
    if (session.waitStartedAt === null) {
      session.waitStartedAt = mono
      session.waitReason = reason
      if (reason === 'band-busy') this.note(`the band is still in an earlier transfer and would ignore a request: waiting ${(left / 1000).toFixed(1)} s before asking`)
    }
    const seconds = Math.ceil(left / 1000)
    const previous = this.progress.wait
    if (!previous || previous.reason !== reason || previous.seconds !== seconds) {
      this.setProgress({ wait: { reason, seconds, until: this.deps.now() + left }, message: waitSentence(reason, seconds, session.requests, t.maxRequests) })
    }
    session.roundTimer = patientTimeout(() => this.askWhenFree(session, wire), Math.min(left, 1000), this.deps.now)
  }

  /** Ends a wait: adds it to the time this download waited for a busy band, and clears it from the progress. */
  private endWait(session: SyncSession, mono: number): void {
    const began = session.waitStartedAt
    if (began === null) return
    session.waitStartedAt = null
    const busy = session.waitReason === 'band-busy' ? Math.max(0, mono - began) : 0
    this.setProgress({ wait: null, waitedMs: this.progress.waitedMs + busy })
  }

  /** Writes SEND_HISTORICAL_DATA and starts the watch for HISTORY_START. */
  private ask(session: SyncSession, wire: WhoopGeneration): void {
    const t = this.deps.timings
    session.requests += 1
    const request = session.requests
    session.phase = 'asked'
    session.strayEndSinceAsk = false
    // An end seen before this request belongs to an earlier transfer; the same batch may now come
    // again with the same token, and must be taken (finding E2).
    session.handled.clear()
    session.strays.clear()
    if (request > 1) this.note(`asking for history again (${request} of ${t.maxRequests})`)
    this.setProgress({ requests: request, message: request === 1 ? 'Asking the band for its history…' : `Asking the band again (${request} of ${t.maxRequests})…` })
    // From here the band may be in a transfer, even if this page hears nothing more of it.
    this.shareBusy(t.busyAfterRequestMs)
    // The stream itself is the confirmation; the reply to this command is not waited for (PROTOCOL.md 5.3 step 1).
    this.writeCommand(startHistory(wire, this.takeSeq())).then(
      () => {
        const mono = this.deps.monotonic()
        session.firstAskedAt ??= mono
        session.askedAt = mono
        if (!session.finish || session.phase !== 'asked' || session.requests !== request) return
        session.roundTimer = patientTimeout(() => this.onStartWatchdog(session, wire, request), t.startWatchdogMs, this.deps.now)
      },
      (error: unknown) => {
        this.note(`could not ask for history: ${detailOf(error)}`)
        session.failure ??= { outcome: 'link-lost', message: sentence(error, 'asking the band for its history') }
        this.finishRound(session, 'link-lost')
      },
    )
  }

  /** No HISTORY_START after a request: the band answered and started nothing. Ask again, or give up. */
  private onStartWatchdog(session: SyncSession, wire: WhoopGeneration, request: number): void {
    session.roundTimer = undefined
    if (!session.finish || session.phase !== 'asked' || session.requests !== request) return
    const t = this.deps.timings
    const after = `${Math.round(t.startWatchdogMs / 1000)} s`
    if (session.strayEndSinceAsk) {
      // The band is sending the end of an earlier batch again: it is in that transfer until it gives up.
      this.note(`the band did not start a transfer within ${after} of request ${request} of ${t.maxRequests}; it is still sending the end of an earlier batch`)
    } else {
      this.note(`the band did not start a transfer within ${after} of request ${request} of ${t.maxRequests}, and sent nothing else`)
      session.retryAt = this.deps.monotonic() + t.quietRetryMs
    }
    if (request >= t.maxRequests) {
      this.finishRound(session, 'no-start')
      return
    }
    session.phase = 'waiting'
    this.askWhenFree(session, wire)
  }

  private async runSync(options: SyncOptions): Promise<SyncResult> {
    const transport = this.transport
    const wire = transport?.wire
    if (!transport || !wire) throw new LinkLost()
    const t = this.deps.timings
    const epoch = this.epoch
    const startedAt = this.deps.now()
    let stop: () => void = () => undefined
    const stopped = new Promise<void>((resolve) => {
      stop = resolve
    })
    // Stop, a lost link, another tab or the page closing: a save still under way is waited for only this much longer.
    const saveGrace = stopped.then(() => sleep(STOP_SAVE_GRACE_MS))
    const session: SyncSession = {
      epoch,
      dryRun: options.dryRun === true,
      batch: null,
      phase: 'waiting',
      handled: new Set(),
      strays: new Set(),
      saveChain: Promise.resolve(),
      ingestChain: Promise.resolve(),
      batcher: new MinuteBatcher('history', this.deps.ingest),
      seen: new Set(),
      finish: null,
      idleTimer: undefined,
      roundTimer: undefined,
      failure: null,
      cancelled: false,
      ackedInRound: 0,
      damageRetries: 0,
      requests: 0,
      answers: 0,
      firstAskedAt: null,
      askedAt: null,
      retryAt: 0,
      strayEndSinceAsk: false,
      startSeenAt: null,
      unackedEndAt: null,
      overflows: 0,
      overflowsCharged: 0,
      waitStartedAt: null,
      waitReason: 'band-busy',
      startedAt,
      firstRemaining: null,
      unknownRecords: 0,
      untimedRecords: 0,
      lastRecordUnix: 0,
      automatic: options.automatic === true,
      pageHidden: !this.pageVisible,
      wakeLockRefused: false,
      stop,
      storageLate: false,
    }
    this.session = session
    this.progress = { ...IDLE_PROGRESS, running: true, message: 'Asking the band for its history…', automatic: session.automatic }
    this.setState('syncing')
    this.emit('sync', this.progress)

    let outcome: SyncOutcome = 'link-lost'
    try {
      // The newest stored minute is completed, not overwritten, by what arrives now.
      const newest = this.deps.storage.loadHistoryTail(transport.id, this.parseOptions()).catch(() => [])
      const tail = await this.storageStep(session, Promise.race([newest, stopped.then(() => [])]), 'reading the newest stored minute')
      session.batcher.seed(tail.late ? [] : tail.value)
      const wait = t.preHistoryMs - (startedAt - this.handshakeDoneAt)
      if (wait > 0) await sleep(wait)
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (epoch !== this.epoch || session.cancelled) {
          outcome = session.failure?.outcome ?? (session.cancelled ? 'cancelled' : 'link-lost')
          break
        }
        outcome = await this.runRound(session, wire)
        await Promise.race([session.saveChain, saveGrace])
        if (session.failure) {
          outcome = session.failure.outcome
          break
        }
        if (outcome === 'damaged' && session.dryRun) {
          // A trial download asks once and keeps one batch, whole or not; the band keeps everything.
          await this.abortTransfer('dry run: one batch received and stored (it arrived incomplete), nothing acknowledged')
          outcome = 'dry-run'
          break
        }
        if (outcome === 'damaged' && session.damageRetries < 2 && epoch === this.epoch && !session.cancelled) {
          // The band keeps the batch and serves it again from its start once it has left this
          // transfer; the next round waits for that (PROTOCOL.md 5.5).
          session.damageRetries += 1
          await this.abortTransfer('a batch arrived incomplete or damaged; asking for it again once the band is ready')
          continue
        }
        // A quiet ending after progress is how a deep backlog often pauses: ask again (PROTOCOL.md 5.4).
        if (outcome === 'quiet' && session.ackedInRound > 0 && epoch === this.epoch) continue
        break
      }
      if (outcome === 'ack-failed') await transport.disconnect().catch(() => undefined)
    } catch (error) {
      this.note(`download stopped by an unexpected error: ${detailOf(error)}`)
      session.failure ??= { outcome: 'link-lost', message: sentence(error, 'downloading history') }
      outcome = session.failure.outcome
    }

    await Promise.race([session.saveChain.catch(() => undefined), saveGrace])
    await this.storageStep(
      session,
      session.ingestChain.catch((error: unknown) => this.note(`decoding stopped: ${detailOf(error)}`)),
      'storing the decoded history',
    )
    this.session = null
    // Storage that stopped answering is not waited for again: what was saved raw is decoded the next time Ember opens.
    if (!session.storageLate) {
      try {
        await this.storageStep(session, session.batcher.flush(true), 'storing the decoded samples')
      } catch (error) {
        this.note(`could not store decoded samples: ${detailOf(error)}; the raw frames are kept and will be decoded again later`)
      }
    }
    const totals = session.batcher.totals
    let nightReady = false
    try {
      if (totals.days.length > 0 && !session.storageLate) {
        const recomputed = await this.storageStep(session, this.deps.recompute(totals.days, this.deps.now()), 'working out the health numbers')
        // "Last night" is the night that ended today, by this device's calendar.
        const today = toISODate(this.deps.now())
        const nights = recomputed.late ? null : recomputed.value
        nightReady = typeof nights === 'object' && nights !== null && Array.isArray(nights.nights) && nights.nights.includes(today)
      }
    } catch (error) {
      this.note(`recomputing health numbers failed: ${detailOf(error)}`)
    }
    const finished = outcome === 'complete' || outcome === 'caught-up' || outcome === 'quiet'
    const endedAt = this.deps.now()
    const p = this.progress
    const patch: Partial<Omit<BandDeviceRecord, 'id'>> = {}
    if (finished) patch.lastSyncAt = endedAt
    // Only a download that got to the end of what the band holds counts for the automatic sync's
    // rules; one that went quiet sets lastSyncAt above but not this.
    if (!session.dryRun && (outcome === 'complete' || outcome === 'caught-up')) patch.fullSyncAt = endedAt
    if (session.lastRecordUnix > 0) patch.lastRecordTs = session.lastRecordUnix
    patch.lastDownload = { outcome, at: endedAt, records: p.records, ...(session.automatic ? { automatic: true } : {}) }
    this.updateDevice(patch)
    if (!session.storageLate) {
      await this.storageStep(session, this.deps.storage.pruneRawChunks(this.deps.now()), 'pruning raw frames').catch((error: unknown) => this.note(`pruning raw frames failed: ${detailOf(error)}`))
    }

    if (session.unknownRecords > 0) {
      this.note(`${session.unknownRecords} records had a layout Ember does not know; their raw frames are kept`)
      this.setNotice('Some of what your band sent is in a format Ember does not understand yet. Nothing is lost: it is kept on this device, and sharing the diagnostics log from this screen will help to decode it.')
    }
    if (session.untimedRecords > 0) this.note(`${session.untimedRecords} records carried a time that is not believable and gave no heart-rate sample`)
    // A finished download says only what it downloaded; the screen shows the wait beside it (SyncProgress.waitedMs).
    const done = (outcome === 'complete' || outcome === 'caught-up') && p.records > 0 && !session.failure
    const waited = done ? '' : waitedSentence(p.waitedMs)
    const ending = downloadEnding({
      outcome,
      records: p.records,
      from: p.from,
      to: p.to,
      requests: session.requests,
      answers: session.answers,
      remainingPages: p.remaining?.pages ?? null,
      check: this.checkNow,
      pageHidden: session.pageHidden,
      wakeLockRefused: session.wakeLockRefused,
      overflowed: session.overflows > 0,
      nightReady,
    })
    const message = (session.failure?.message ?? ending) + (session.storageLate && !session.failure ? STORAGE_SLOW : '') + waited
    this.note(
      `download ended: ${outcome}, ${p.records} records in ${p.batches} batches, ${p.bytes} bytes, ${totals.minutes} minute rows${p.waitedMs > 0 ? `, waited ${(p.waitedMs / 1000).toFixed(1)} s for the band` : ''}${session.automatic ? ', automatic' : ''}${session.pageHidden ? ', page hidden during it' : ''}${nightReady ? ", last night's sleep finished" : ''}`,
    )
    this.setProgress({ running: false, message, outcome, wait: null, remaining: finished && outcome !== 'quiet' ? null : p.remaining, nightReady })
    if (epoch === this.epoch && this.currentState === 'syncing') this.setState(outcome === 'ack-failed' ? 'disconnected' : 'ready', outcome === 'ack-failed' ? message : null)
    return { outcome, records: p.records, batches: p.batches, bytes: p.bytes, from: this.progress.from, to: this.progress.to, minutes: totals.minutes, days: totals.days, message }
  }
}
