/**
 * Decoders for what a WHOOP band sends: command responses, events, history metadata, live
 * heart-rate packets and stored history records. Input is a checksum-verified Frame from
 * framing.ts; output is plain data. Nothing here throws on band data: a packet that is too
 * short or of an unknown kind comes back labelled as such.
 *
 * All offsets in this file are INNER offsets (inner[0] is the packet type). The inner packet
 * is laid out the same on both generations; a WHOOP 5.0 frame offset is inner + 8, a
 * WHOOP 4.0 frame offset is inner + 4.
 *
 * Units and gates, with the source of each:
 *  - Timestamps are Unix seconds plus a sub-second count in 1/32768 s. A timestamp is accepted
 *    from 2023-11-14 (1 700 000 000) to 2100, and, when the caller passes the current time,
 *    no more than 48 h ahead of it (OpenStrap's window and NOOP's future skew). A band whose
 *    clock was lost stamps 1970/71; such records are returned without a BandSample.
 *  - Heart rate is accepted from 25 to 230 bpm; anything else becomes 0, and 0 itself is the
 *    band's "no reading / off the wrist" (OpenStrap's gate).
 *  - Beat-to-beat intervals are accepted from 200 to 2500 ms, at most 4 per record; a record
 *    that claims more than 4 is given none (OpenStrap's gate).
 *  - R-R unit: the words in live packets and history records are already MILLISECONDS on both
 *    generations. For WHOOP 5.0 two projects first read them as 1/1024 s; both later measured
 *    against wall-clock time (0.999 as ms versus 0.976 as 1/1024 s over hours of data) and
 *    corrected to ms. The raw words are kept in `rrRaw` in case this is ever revisited.
 *  - Gravity / acceleration components are accepted when finite and within 16 g.
 *  - WHOOP 5.0 skin temperature is raw / 100 in deg C, accepted from 5 to 45 (NOOP's gate).
 *    WHOOP 4.0 skin temperature is a raw sensor count with no published conversion; it is
 *    passed through raw only.
 */
import type { BandSample } from '@/lib/types'
import { asciiOf, viewOf } from './bytes'
import { MAX_PLAUSIBLE_UNIX, MIN_PLAUSIBLE_UNIX, SUBSEC_PER_SECOND, endTokenProblem } from './commands'
import { Cmd, EventId, MetadataType, PacketType, ResultCode, commandName, eventName, packetTypeName } from './constants'
import type { WhoopGeneration } from './constants'
import type { Frame } from './framing'

/** Seconds a band timestamp may be ahead of the phone before it is distrusted (NOOP's future skew). */
export const FUTURE_SKEW_SECONDS = 48 * 3600
/** Heart-rate gate in bpm. */
export const MIN_HR_BPM = 25
export const MAX_HR_BPM = 230
/** Beat-to-beat interval gate in ms. */
export const MIN_RR_MS = 200
export const MAX_RR_MS = 2500
/** Most intervals one live packet or one history record can carry. */
export const MAX_RR_PER_RECORD = 4
/** Largest believable acceleration component, in g. */
export const MAX_ACCEL_G = 16
/** WHOOP 5.0 skin temperature gate, deg C. */
export const MIN_SKIN_TEMP_C = 5
export const MAX_SKIN_TEMP_C = 45

export interface ParseOptions {
  /** Current time in Unix seconds. When given, timestamps more than 48 h ahead of it are rejected. */
  nowUnix?: number
  /**
   * Seconds to add to every band timestamp before it is judged and reported. For a WHOOP 4.0
   * whose clock was lost: offset = phone time - band time, taken from one GET_CLOCK reply.
   */
  clockOffsetSeconds?: number
}

/** A value the decoder refused, so the caller can count and show what was dropped. */
export interface Rejection {
  field: 'timestamp' | 'hr' | 'rr' | 'rrCount' | 'accel' | 'skinTemp' | 'auxTemp'
  value: number
  why: string
}

/** A band timestamp after the optional clock offset. */
export interface BandTime {
  /** Unix seconds (offset applied). */
  unix: number
  /** Unix seconds exactly as the band sent them. */
  unixRaw: number
  /** Sub-second count, 1/32768 s. */
  subsec: number
  /** False when the time is outside the accepted window (clock lost, or in the future). */
  plausible: boolean
}

interface ParsedBase {
  generation: WhoopGeneration
  /** Packet type, inner[0]. */
  type: number
  typeName: string
  /** inner[1]. A band-side counter on most packets; the record version on history records. */
  seq: number
}

/** A COMMAND frame (host to band). Decoded so logs and describeFrame can show what was written. */
export interface ParsedCommand extends ParsedBase {
  kind: 'command'
  cmd: number
  name: string
  /** Bytes after the opcode, including zero padding. */
  body: Uint8Array
}

/** The band's clock as reported by GET_CLOCK. `plausible: false` means it was lost and must be set. */
export type ClockReply = BandTime

export interface BatteryReply {
  /** 0..100, or undefined when the raw value is not believable. */
  percent: number | undefined
  /** The raw number the band sent (tenths of a percent on WHOOP 4.0, whole percent on WHOOP 5.0). */
  raw: number
}

export interface HelloReply {
  revision: number
  /** 0..100 with one decimal. */
  batteryPercent: number | undefined
  charging: boolean
  /** The band's clock when it answered. `plausible: false` means the clock must be set before history is useful. */
  clock: BandTime
  /** Serial number; also the tail of the default advertised name. */
  serial: string | undefined
  /** WHOOP 5.0 only: "major.minor.build.suffix", e.g. "50.42.1.0". */
  firmware: string | undefined
  /** WHOOP 5.0 only: whether the standard Heart Rate broadcast is switched on. */
  hrBroadcast: boolean | undefined
  /** WHOOP 5.0 only: whether the band thinks it is on a wrist. */
  wristOn: boolean | undefined
}

export interface VersionReply {
  /** Main processor firmware, e.g. "41.16.6.0". */
  harvard: string
  /** Bluetooth processor firmware, e.g. "17.2.2.0". */
  boylston: string
}

export interface DataRangeReply {
  revision: number
  /** Page the band would read next. */
  readPage: number
  /** Page the band is writing now (newest data). */
  writePage: number
  /** Page up to which history has been acknowledged (oldest data a transfer will serve). */
  trimPage: number
  /** Times the ring has wrapped. */
  wrapCount: number
  /** Ring size in 4096-byte pages (131072 on every WHOOP 5.0 seen). */
  capacityPages: number
  /** Pages between trim and write: how much history is waiting. */
  pagesBehind: number
  /** Timestamp of the oldest page still on the band, when the band reports a usable one. */
  oldestUnix: number | undefined
  /** Timestamp of the newest written page, when the band reports a usable one. */
  newestUnix: number | undefined
}

/** A COMMAND_RESPONSE. Value fields are only set when the result is SUCCESS and the body has the known shape. */
export interface ParsedResponse extends ParsedBase {
  kind: 'response'
  cmd: number
  name: string
  /** Sequence number of the command this answers. Match replies on (cmd, originSeq). */
  originSeq: number
  resultCode: number
  /** 'pending' means the real answer follows in a second response. */
  result: 'failure' | 'success' | 'pending' | 'unsupported' | 'unknown'
  /** Bytes after the result code, including zero padding. A hello body holds a device key: never log it. */
  body: Uint8Array
  clock?: ClockReply
  battery?: BatteryReply
  hello?: HelloReply
  version?: VersionReply
  dataRange?: DataRangeReply
  advertisingName?: string
  /** Set on every reply to a WHOOP 5.0 alarm command (66, 67, 69) or the buzz (19), whatever the result. */
  alarm?: AlarmReplyFields
}

/**
 * What a reply to one of the WHOOP 5.0 alarm commands (66, 67, 69) or the buzz (19) carries,
 * read without judging it. The judging is in alarmSetAccepted(), alarmReadMatches(),
 * alarmClearConfirmed() and buzzReplyKind() (PROTOCOL.md 3.11).
 */
export interface AlarmReplyFields {
  /** body[0]. A revision number; SET_ALARM_TIME answers 3 or 4 depending on the source, so it is never judged there. */
  revision: number | undefined
  /** body[1]. A detail code for SET_ALARM_TIME and the buzz; for GET_ALARM_TIME the slot or an "active" flag (sources differ). */
  detail: number | undefined
  /** GET_ALARM_TIME only: the u32 at body[2..5], the stored wake time, when the body holds it. */
  wakeUnix?: number
}

/** The band's own alarm and buzz events (PROTOCOL.md 3.11). */
export type AlarmEventKind =
  /** 56 STRAP_DRIVEN_ALARM_SET: the band stored an alarm. Can arrive tens of seconds late. */
  | 'alarm-set'
  /** 57 STRAP_DRIVEN_ALARM_EXECUTED: the band's alarm ran (the band then clears the slot). */
  | 'alarm-ran'
  /** 58 APP_DRIVEN_ALARM_EXECUTED: an alarm run on an app's command (RUN_ALARM, which Ember never sends). */
  | 'app-alarm-ran'
  /** 59 STRAP_DRIVEN_ALARM_DISABLED: the stored alarm was cleared. */
  | 'alarm-cleared'
  /** 60 HAPTICS_FIRED: a buzz started. */
  | 'buzz-started'
  /** 100 HAPTICS_TERMINATED: a buzz ended; `cause` says why. */
  | 'buzz-ended'

/** Why a buzz ended (event 100, payload byte 1). */
export type BuzzEndCause = 'expired' | 'error' | 'double-tap' | 'undefined' | 'unknown'

export interface AlarmEventInfo {
  kind: AlarmEventKind
  /** 100 only. */
  cause?: BuzzEndCause
  /** 100 only: the raw cause byte, when the payload holds one. */
  causeCode?: number
}

export interface BatteryEvent {
  /** 0..100 with one decimal. */
  percent: number | undefined
  millivolts: number | undefined
  /** From payload byte 10; undefined when that byte is neither 0 nor 1. */
  charging: boolean | undefined
}

export interface ParsedEvent extends ParsedBase {
  kind: 'event'
  /** Event number, inner[2]. */
  id: number
  /** inner[3]: zero on every real frame seen; either the high byte of the id or a separate field. */
  byte3: number
  name: string
  time: BandTime
  payload: Uint8Array
  /** Set on BATTERY_LEVEL (3) events. */
  battery?: BatteryEvent
  /** Set on the alarm and buzz events: 56, 57, 58, 59, 60 and 100. */
  alarm?: AlarmEventInfo
}

interface MetaBase extends ParsedBase {
  kind: 'metadata'
  metaType: number
  /** Undefined on the short form that carries no timestamp. */
  time: BandTime | undefined
}

/** HISTORY_START: a batch of history records follows. */
export interface HistoryStartMeta extends MetaBase {
  meta: 'start'
}

/** HISTORY_END: the batch is over. Store it, then acknowledge with exactly `token`. */
export interface HistoryEndMeta extends MetaBase {
  meta: 'end'
  /** The 8 bytes the acknowledgement must carry, copied from the frame (inner 13..20). */
  token: Uint8Array
  /** First word of the token: the page the band will trim to once acknowledged. */
  trimPage: number
  /** Second word of the token: the ring's wrap count on WHOOP 5.0. */
  wrapWord: number
  /** u32 at inner 9. OpenStrap reads it as the number of packets in the batch; not verified here. */
  packetCount: number
  /**
   * Null for a normal token; otherwise why ackHistory() will refuse it. A band with nothing
   * (more) to hand over sends 0xFFFFFFFF as the trim word: keep what arrived, do not acknowledge, stop.
   */
  tokenProblem: string | null
}

/** HISTORY_COMPLETE: nothing more to send. Stop; do not acknowledge. */
export interface HistoryCompleteMeta extends MetaBase {
  meta: 'complete'
}

export interface UnknownMeta extends MetaBase {
  meta: 'unknown'
  problem: string
}

export type ParsedMetadata = HistoryStartMeta | HistoryEndMeta | HistoryCompleteMeta | UnknownMeta

/** REALTIME_DATA (40): one live heart-rate packet, about once a second while the stream is on. */
export interface ParsedRealtime extends ParsedBase {
  kind: 'realtime'
  time: BandTime
  /** Heart rate byte as sent. */
  hrRaw: number
  /** Interval words as sent (ms). */
  rrRaw: number[]
  /** Unit of `rrRaw`; see the note at the top of the file. */
  rrUnit: 'ms'
  /** Gated values stamped with the band's time. Absent when that time is implausible; the caller may then stamp `hrRaw` with its own clock. */
  sample: BandSample | undefined
  rejected: Rejection[]
}

/** The 13 bytes every history record starts with. */
export interface RecordHeader {
  version: number
  /** inner[2]. WHOOP 5.0: bit 7 set on 25 Hz optical records. */
  flags: number
  /**
   * Running record counter; consecutive records of one version differ by 1. Use (version, index,
   * unix) to drop repeats: records of another version can share the counter and time (PROTOCOL.md 5.3).
   */
  index: number
  time: BandTime
}

/** Fields a history record can carry beyond BandSample. All optional: each layout fills what it has. */
export interface BandExtras {
  /** Heart rate byte as sent, before the 25..230 gate. */
  hrRaw?: number
  /** Interval words as sent (ms), before the 200..2500 gate. */
  rrRaw?: number[]
  /**
   * Wear flag. WHOOP 5.0: false when the band's off-wrist bit is set or both optical baselines
   * read zero, true otherwise. WHOOP 4.0: false when the skin-contact byte is 0. Undefined = unknown.
   * Heart rate is NOT altered by this flag.
   */
  worn?: boolean
  /** WHOOP 5.0: skin temperature in deg C (raw / 100), only when inside 5..45. */
  skinTempC?: number
  /** Skin temperature word as sent (WHOOP 5.0: centi-degrees C; WHOOP 4.0: sensor counts, no conversion known). */
  skinTempRaw?: number
  /** WHOOP 5.0: two auxiliary temperatures in deg C (raw / 10), each only when inside 0..60. */
  auxTempC?: [number | undefined, number | undefined]
  /**
   * WHOOP 5.0: byte the band fills during sleep with either an SpO2 percentage or a status code.
   * Raw, not a medical reading.
   */
  spo2Raw?: number
  /** `spo2Raw` when it is 70..100 (the range two projects read as percent), else undefined. A candidate, not validated here. */
  spo2Candidate?: number
  /** WHOOP 4.0: raw red and infrared words named after the SpO2 channel by one source. Not a percentage. */
  spo2Red?: number
  spo2Ir?: number
  /** WHOOP 4.0 raw optical words. */
  ppgGreen?: number
  ppgRedIr?: number
  /** WHOOP 4.0: skin-contact byte (0 = off the wrist). */
  skinContact?: number
  /** WHOOP 4.0 raw words named by one source: ambient light, LED drive, respiration, signal quality. */
  ambient?: number
  ledDrive?: [number, number]
  respRaw?: number
  signalQuality?: number
  /** WHOOP 4.0: second gravity vector in g. */
  gravity2?: [number, number, number]
  /** WHOOP 5.0: signal-processing status bits (bit 4 = off wrist). */
  signalFlags?: number
  /** WHOOP 5.0: heart-rate quality bits, meaning not published. */
  hrQualityFlags?: number
  /** WHOOP 5.0: second heart-rate estimate. */
  hrAlt?: number
  /** WHOOP 5.0: movement energy in g. */
  dynamicAccelG?: number
  /** WHOOP 5.0: the band's own running step counter (wraps at 65536). */
  stepCounter?: number
  /** WHOOP 5.0: cadence-like word, meaning not settled. */
  cadence?: number
  /** WHOOP 5.0: 0 still, 1 walking, 2 running. */
  activity?: number
  /** WHOOP 5.0: the band's coarse rest state. It is a motion/rest envelope, not sleep staging. */
  bandState?: 'wake' | 'still' | 'sleep' | 'up'
  /** WHOOP 5.0: three status words, meaning not published. */
  statusWords?: [number, number, number]
  /** WHOOP 5.0: optical baselines (0 and 0 = off the wrist) and amplitudes (128 and 128 = no quality). */
  opticalBaseline?: [number, number]
  opticalAmplitude?: [number, number]
  /** Optical bursts (WHOOP 5.0 v26, WHOOP 4.0 v25): 25 reconstructed raw samples. */
  opticalSamples?: number[]
  /** WHOOP 5.0 v26: burst counter. */
  burstCounter?: number
  /** WHOOP 5.0 v20: up to five blocks of raw optical samples from two sensor slots. */
  opticalBlocks?: { count: number; slotA: number[]; slotB: number[] }[]
  /** Motion records (WHOOP 5.0 v21, WHOOP 4.0 v10): raw accelerometer counts per axis, 4096 counts = 1 g. */
  accelRaw?: { x: number[]; y: number[]; z: number[] }
  /** Motion records: raw gyroscope counts per axis (WHOOP 5.0: 32768 counts = 2000 deg/s; WHOOP 4.0 scale not published). */
  gyroRaw?: { x: number[]; y: number[]; z: number[] }
  /** WHOOP 5.0 v22: which of the six research layouts this is. */
  researchTag?: number
}

export type RecordLayout = 'summary' | 'raw-optical' | 'motion' | 'research' | 'optical-burst'

/** A history record whose layout is known. */
export interface KnownRecord {
  unknown: false
  version: number
  /** Inner length in bytes. */
  length: number
  layout: RecordLayout
  header: RecordHeader
  /** One second of heart data. Only on records that carry heart rate and have a plausible timestamp. */
  sample: BandSample | undefined
  extra: BandExtras
  rejected: Rejection[]
}

/** A history record this module cannot decode. Keep the raw frame; a later version may read it. */
export interface UnknownRecord {
  unknown: true
  version: number
  /** Inner length in bytes. */
  length: number
  /** 'version' = no layout known for this version; 'length' = known version but too short for its layout. */
  why: 'version' | 'length'
  /** Present when the 13 header bytes are there. */
  header: RecordHeader | undefined
}

export type HistoryRecord = KnownRecord | UnknownRecord

export interface ParsedHistory extends ParsedBase {
  kind: 'history'
  record: HistoryRecord
}

/** CONSOLE_LOGS (50): a piece of the band's own log text. Pieces split lines anywhere; join them in order. */
export interface ParsedConsole extends ParsedBase {
  kind: 'console'
  time: BandTime | undefined
  text: string
}

/** A packet type this module does not decode (raw streams, battery-pack packets, and so on). */
export interface ParsedOther extends ParsedBase {
  kind: 'other'
}

/** A packet of a known type that is too short for its fixed fields. */
export interface ParsedMalformed extends ParsedBase {
  kind: 'malformed'
  problem: string
}

export type Parsed =
  | ParsedCommand
  | ParsedResponse
  | ParsedEvent
  | ParsedMetadata
  | ParsedRealtime
  | ParsedHistory
  | ParsedConsole
  | ParsedOther
  | ParsedMalformed

const LE = true

function bandTime(unixRaw: number, subsec: number, options: ParseOptions): BandTime {
  const offset = Number.isFinite(options.clockOffsetSeconds) ? Math.trunc(options.clockOffsetSeconds ?? 0) : 0
  const unix = unixRaw + offset
  const now = options.nowUnix
  const latest =
    now !== undefined && Number.isFinite(now) ? Math.min(MAX_PLAUSIBLE_UNIX, now + FUTURE_SKEW_SECONDS) : MAX_PLAUSIBLE_UNIX
  return { unix, unixRaw, subsec, plausible: unix >= MIN_PLAUSIBLE_UNIX && unix < latest }
}

function timeRejection(time: BandTime, rejected: Rejection[]): void {
  if (time.plausible) return
  rejected.push({
    field: 'timestamp',
    value: time.unix,
    why: time.unix < MIN_PLAUSIBLE_UNIX ? 'before 2023-11-14: the band clock is not set' : 'too far in the future',
  })
}

/** Applies the 25..230 bpm gate. 0 is the band's own "no reading" and is not a rejection. */
function gateHr(raw: number, rejected: Rejection[]): number {
  if (raw === 0) return 0
  if (raw < MIN_HR_BPM || raw > MAX_HR_BPM) {
    rejected.push({ field: 'hr', value: raw, why: `outside ${MIN_HR_BPM}..${MAX_HR_BPM} bpm` })
    return 0
  }
  return raw
}

/** Reads up to four interval words and applies the count and 200..2500 ms gates. */
function readRr(view: DataView, countAt: number, firstAt: number, rejected: Rejection[]): { raw: number[]; rr: number[] } {
  const count = view.getUint8(countAt)
  if (count > MAX_RR_PER_RECORD) {
    rejected.push({ field: 'rrCount', value: count, why: `claims more than ${MAX_RR_PER_RECORD} intervals` })
    return { raw: [], rr: [] }
  }
  const raw: number[] = []
  const rr: number[] = []
  for (let i = 0; i < count; i++) {
    const at = firstAt + 2 * i
    if (at + 2 > view.byteLength) break
    const value = view.getUint16(at, LE)
    raw.push(value)
    if (value >= MIN_RR_MS && value <= MAX_RR_MS) rr.push(value)
    else rejected.push({ field: 'rr', value, why: `outside ${MIN_RR_MS}..${MAX_RR_MS} ms` })
  }
  return { raw, rr }
}

/** Reads three little-endian floats as a vector in g; undefined (and reported) unless all are finite and within 16 g. */
function readVector(view: DataView, at: number, rejected: Rejection[] | null): [number, number, number] | undefined {
  if (at + 12 > view.byteLength) return undefined
  const x = view.getFloat32(at, LE)
  const y = view.getFloat32(at + 4, LE)
  const z = view.getFloat32(at + 8, LE)
  for (const value of [x, y, z]) {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_ACCEL_G) {
      rejected?.push({ field: 'accel', value: Number.isFinite(value) ? value : 0, why: 'not finite or beyond 16 g' })
      return undefined
    }
  }
  return [x, y, z]
}

function i16Run(view: DataView, at: number, count: number): number[] {
  const out: number[] = []
  for (let i = 0; i < count && at + 2 * i + 2 <= view.byteLength; i++) out.push(view.getInt16(at + 2 * i, LE))
  return out
}

function i32Run(view: DataView, at: number, count: number): number[] {
  const out: number[] = []
  for (let i = 0; i < count && at + 4 * i + 4 <= view.byteLength; i++) out.push(view.getInt32(at + 4 * i, LE))
  return out
}

function mean(values: readonly number[]): number {
  let sum = 0
  for (const value of values) sum += value
  return values.length > 0 ? sum / values.length : 0
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

// ---------------------------------------------------------------- command responses

const RESULT_WORDS: Readonly<Record<number, ParsedResponse['result']>> = {
  [ResultCode.FAILURE]: 'failure',
  [ResultCode.SUCCESS]: 'success',
  [ResultCode.PENDING]: 'pending',
  [ResultCode.UNSUPPORTED]: 'unsupported',
}

/** Tenths of a percent to percent, or undefined when the raw value cannot be a battery level. */
function tenthsToPercent(raw: number): number | undefined {
  return raw <= 1000 ? round1(raw / 10) : undefined
}

function cleanSerial(bytes: Uint8Array): string | undefined {
  const text = asciiOf(bytes)
  return /^[A-Za-z0-9][A-Za-z0-9 _-]{3,}$/.test(text) ? text : undefined
}

/**
 * Hello reply body. The first 25 bytes are the same on both generations:
 *   [0] revision  [1..4] battery, tenths of a percent  [5] bit 0 = charging
 *   [6..9] unix seconds  [10..13] sub-seconds  [14..24] serial, NUL-terminated
 * WHOOP 5.0 continues (OpenStrap's fixed map, revision 1, 104+ bytes): [25..48] and [49..78]
 * device key material (never decoded or logged here), [91] [92] [93] firmware major, minor,
 * build, [94..97] u32 suffix, [101] heart-rate broadcast on, [102] on wrist.
 */
function parseHello(generation: WhoopGeneration, body: Uint8Array, options: ParseOptions): HelloReply | undefined {
  if (body.length < 25) return undefined
  const view = viewOf(body)
  const full = generation === 'whoop5' && body.length >= 104
  return {
    revision: view.getUint8(0),
    batteryPercent: tenthsToPercent(view.getUint32(1, LE)),
    charging: (view.getUint8(5) & 0x01) !== 0,
    clock: bandTime(view.getUint32(6, LE), view.getUint32(10, LE) & 0xffff, options),
    serial: cleanSerial(body.subarray(14, 25)),
    firmware: full
      ? `${view.getUint8(91)}.${view.getUint8(92)}.${view.getUint8(93)}.${view.getUint32(94, LE)}`
      : undefined,
    hrBroadcast: full ? view.getUint8(101) !== 0 : undefined,
    wristOn: full ? view.getUint8(102) === 1 : undefined,
  }
}

/** WHOOP 4.0 version reply: [0] revision, then two versions of four u32 each ("harvard" at 1, "boylston" at 17). */
function parseVersion(body: Uint8Array): VersionReply | undefined {
  if (body.length < 33) return undefined
  const view = viewOf(body)
  const four = (at: number) => [0, 4, 8, 12].map((d) => view.getUint32(at + d, LE)).join('.')
  return { harvard: four(1), boylston: four(17) }
}

/**
 * GET_DATA_RANGE final body (65 bytes, revision 1), all u32 LE:
 *   [1] ring boundary  [5] read page  [9] write page  [13] trim page  [17] wrap count
 *   [21] capacity in pages  [33] oldest clock  [57] newest clock
 * Backlog formula as in the official app: write - trim, wrapping through capacity.
 * Shown on WHOOP 5.0 (589 real replies in one project's corpus). Whether a WHOOP 4.0 uses the
 * same layout is not established, so the same sanity checks decide for both.
 */
function parseDataRange(body: Uint8Array): DataRangeReply | undefined {
  if (body.length < 65) return undefined
  const view = viewOf(body)
  const revision = view.getUint8(0)
  const readPage = view.getUint32(5, LE)
  const writePage = view.getUint32(9, LE)
  const trimPage = view.getUint32(13, LE)
  const capacityPages = view.getUint32(21, LE)
  if (revision !== 1 || capacityPages === 0 || capacityPages > 0x00ffffff) return undefined
  if (writePage >= capacityPages || trimPage >= capacityPages) return undefined
  const usable = (unix: number) => (unix >= MIN_PLAUSIBLE_UNIX && unix < MAX_PLAUSIBLE_UNIX ? unix : undefined)
  return {
    revision,
    readPage,
    writePage,
    trimPage,
    wrapCount: view.getUint32(17, LE),
    capacityPages,
    pagesBehind: writePage >= trimPage ? writePage - trimPage : writePage + (capacityPages - trimPage),
    oldestUnix: usable(view.getUint32(33, LE)),
    newestUnix: usable(view.getUint32(57, LE)),
  }
}

/** Advertising-name reply: [0] revision, [1] length, then ASCII. Seen on WHOOP 4.0; assumed for WHOOP 5.0. */
function parseAdvertisingName(body: Uint8Array): string | undefined {
  if (body.length < 3) return undefined
  const length = body[1] ?? 0
  if (length === 0 || 2 + length > body.length) return undefined
  const text = asciiOf(body.subarray(2, 2 + length))
  return text.length > 0 ? text : undefined
}

function parseResponse(frame: Frame, base: ParsedBase, options: ParseOptions): ParsedResponse | ParsedMalformed {
  const inner = frame.inner
  if (inner.length < 5) return { ...base, kind: 'malformed', problem: 'response shorter than 5 bytes' }
  const cmd = inner[2] ?? 0
  const resultCode = inner[4] ?? 0
  const body = inner.subarray(5)
  const out: ParsedResponse = {
    ...base,
    kind: 'response',
    cmd,
    name: commandName(cmd),
    originSeq: inner[3] ?? 0,
    resultCode,
    result: RESULT_WORDS[resultCode] ?? 'unknown',
    body,
  }
  // Alarm replies matter whatever the result: a refusal carries its reason in the detail byte.
  if (frame.generation === 'whoop5' && ALARM_REPLY_CMDS.has(cmd)) out.alarm = alarmReplyFields(cmd, body)
  if (resultCode !== ResultCode.SUCCESS) return out
  const view = viewOf(body)
  switch (cmd) {
    case Cmd.GET_CLOCK:
      // [u32 seconds][u32 sub-seconds] on both generations (49 real WHOOP 5.0 replies in one corpus).
      if (body.length >= 6) out.clock = bandTime(view.getUint32(0, LE), view.getUint16(4, LE), options)
      break
    case Cmd.GET_CLOCK_NEW:
      // [revision 1][u32 seconds][u16 sub-seconds]
      if (body.length >= 7 && view.getUint8(0) === 1) {
        out.clock = bandTime(view.getUint32(1, LE), view.getUint16(5, LE), options)
      }
      break
    case Cmd.GET_BATTERY_LEVEL:
      if (body.length >= 2) {
        if (frame.generation === 'whoop4') {
          // u16, tenths of a percent (whoomp, openwhoop).
          const raw = view.getUint16(0, LE)
          out.battery = { raw, percent: tenthsToPercent(raw) }
        } else {
          // Whole percent in the first byte (NOOP, one real reply: 47). Tenths would make that reply 4.7 %.
          const raw = body.length >= 4 ? view.getUint32(0, LE) : view.getUint16(0, LE)
          out.battery = { raw, percent: raw <= 100 ? raw : undefined }
        }
      }
      break
    case Cmd.GET_HELLO:
    case Cmd.GET_HELLO_HARVARD:
      out.hello = parseHello(frame.generation, body, options)
      break
    case Cmd.REPORT_VERSION_INFO:
      out.version = parseVersion(body)
      break
    case Cmd.GET_DATA_RANGE:
      out.dataRange = parseDataRange(body)
      break
    case Cmd.GET_ADVERTISING_NAME:
    case Cmd.GET_ADVERTISING_NAME_HARVARD:
      out.advertisingName = parseAdvertisingName(body)
      break
    default:
      break
  }
  return out
}

// ---------------------------------------------------------------- the band's alarm (WHOOP 5.0)

/** Opcodes whose replies carry AlarmReplyFields (WHOOP 5.0 only: on a WHOOP 4.0, 19 is a sensor stream). */
const ALARM_REPLY_CMDS: ReadonlySet<number> = new Set([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME, Cmd.DISABLE_ALARM, Cmd.RUN_HAPTIC_PATTERN_MAVERICK])

function alarmReplyFields(cmd: number, body: Uint8Array): AlarmReplyFields {
  const fields: AlarmReplyFields = { revision: body[0], detail: body[1] }
  if (cmd === Cmd.GET_ALARM_TIME && body.length >= 6) fields.wakeUnix = viewOf(body).getUint32(2, LE)
  return fields
}

/** SET_ALARM_TIME detail: the alarm is valid. */
export const ALARM_DETAIL_VALID = 1
/** SET_ALARM_TIME detail: the buzz length was out of range (30 to 120 s with overall repeat 7). */
export const ALARM_DETAIL_DURATION = 4
/** SET_ALARM_TIME detail: the time was not later than the band's own clock. */
export const ALARM_DETAIL_TIME_NOT_AHEAD = 10
/** SET_ALARM_TIME detail: the slot was out of range. */
export const ALARM_DETAIL_BAD_SLOT = 11
/** Buzz detail on the final reply: the pattern played. */
export const BUZZ_DETAIL_PLAYED = 5

/**
 * What the detail byte of a SET_ALARM_TIME reply means, in plain words. Codes from NOOP's
 * documentation and the OpenStrap and goose enums; only the layout, not every code, is shown
 * against a real WHOOP 5.0 (PROTOCOL.md 3.11).
 */
export function alarmDetailWords(detail: number | undefined): string {
  switch (detail) {
    case ALARM_DETAIL_VALID:
      return 'the alarm is valid'
    case 2:
      return 'the band did not accept the buzz pattern'
    case 3:
      return 'the band did not accept the repeat count'
    case ALARM_DETAIL_DURATION:
      return 'the band did not accept the buzz length'
    case ALARM_DETAIL_TIME_NOT_AHEAD:
      return "the time was not later than the band's own clock"
    case ALARM_DETAIL_BAD_SLOT:
      return 'the band did not accept the alarm slot'
    case 12:
      return 'the band did not accept the last byte of the alarm'
    case undefined:
      return 'the band gave no reason'
    default:
      return `the band gave reason ${detail}, which Ember does not know`
  }
}

/**
 * SET_ALARM_TIME (66): true only for result SUCCESS with detail (body[1]) 1. body[0] is a
 * revision that reads 3 or 4 depending on the source, so it is ignored. Anything else, including
 * detail 1 with result FAILURE, is not an acceptance.
 */
export function alarmSetAccepted(reply: ParsedResponse): boolean {
  return reply.cmd === Cmd.SET_ALARM_TIME && reply.resultCode === ResultCode.SUCCESS && reply.body.length >= 2 && reply.body[1] === ALARM_DETAIL_VALID
}

/**
 * GET_ALARM_TIME (67): true only when the band reports slot 1 armed for exactly `sentUnix`:
 * result SUCCESS, at least 6 body bytes, body[0] = 4, body[1] = 1 and the u32 at body[2..5]
 * equal to the time Ember sent. Anything else means "Ember could not read the alarm back",
 * never "there is no alarm": sources disagree on what byte 1 is, and no real WHOOP 5.0 reply
 * to this command is published.
 */
export function alarmReadMatches(reply: ParsedResponse, sentUnix: number): boolean {
  if (reply.cmd !== Cmd.GET_ALARM_TIME || reply.resultCode !== ResultCode.SUCCESS || reply.body.length < 6) return false
  if (reply.body[0] !== 0x04 || reply.body[1] !== 0x01) return false
  return viewOf(reply.body).getUint32(2, LE) === sentUnix
}

/** DISABLE_ALARM (69): true only for result SUCCESS with body[0] = 2 (the reply a real WHOOP 5.0 gave the official app). */
export function alarmClearConfirmed(reply: ParsedResponse): boolean {
  return reply.cmd === Cmd.DISABLE_ALARM && reply.resultCode === ResultCode.SUCCESS && reply.body.length >= 1 && reply.body[0] === 0x02
}

/**
 * RUN_HAPTIC_PATTERN_MAVERICK (19): 'interim' for a PENDING reply (the real answer follows),
 * 'played' for a final SUCCESS with detail (body[1]) 5, 'unconfirmed' for any other final reply.
 */
export function buzzReplyKind(reply: ParsedResponse): 'interim' | 'played' | 'unconfirmed' {
  if (reply.resultCode === ResultCode.PENDING) return 'interim'
  if (reply.resultCode === ResultCode.SUCCESS && reply.body.length >= 2 && reply.body[1] === BUZZ_DETAIL_PLAYED) return 'played'
  return 'unconfirmed'
}

const ALARM_EVENTS: Readonly<Record<number, AlarmEventKind>> = {
  [EventId.STRAP_DRIVEN_ALARM_SET]: 'alarm-set',
  [EventId.STRAP_DRIVEN_ALARM_EXECUTED]: 'alarm-ran',
  [EventId.APP_DRIVEN_ALARM_EXECUTED]: 'app-alarm-ran',
  [EventId.STRAP_DRIVEN_ALARM_DISABLED]: 'alarm-cleared',
  [EventId.HAPTICS_FIRED]: 'buzz-started',
  [EventId.HAPTICS_TERMINATED]: 'buzz-ended',
}

/** Event 100 payload byte 1 (NOOP's documentation; my-whoop saw events 60 and 100 about 1.2 s apart). */
const BUZZ_END_CAUSES: Readonly<Record<number, BuzzEndCause>> = { 0: 'expired', 1: 'error', 2: 'double-tap', 255: 'undefined' }

// ---------------------------------------------------------------- events, console, metadata

/**
 * EVENT: [48][seq][event id u8][byte 3][unix u32][sub-seconds u16][payload length u16][payload].
 * BATTERY_LEVEL payload: [0] revision, [1..2] tenths of a percent, [5..6] millivolts, [10] charging.
 *
 * Source disagreement: OpenStrap reads the id as a u16 at inner 2..3 and the two battery
 * numbers as u32; the schema LeonardSEO derived from the official app reads a u8 id at inner 2
 * and u16 numbers. Byte 3 and the upper halves are zero in every real frame seen, and no known
 * id or reading needs more than the narrow width, so the narrow reading is right under both
 * and is used here. Byte 3 is passed through as `byte3`.
 */
function parseEvent(frame: Frame, base: ParsedBase, options: ParseOptions): ParsedEvent | ParsedMalformed {
  const inner = frame.inner
  if (inner.length < 12) return { ...base, kind: 'malformed', problem: 'event shorter than 12 bytes' }
  const view = viewOf(inner)
  const id = view.getUint8(2)
  const declared = view.getUint16(10, LE)
  const payload = inner.subarray(12, Math.min(inner.length, 12 + declared))
  const out: ParsedEvent = {
    ...base,
    kind: 'event',
    id,
    byte3: view.getUint8(3),
    name: eventName(id),
    time: bandTime(view.getUint32(4, LE), view.getUint16(8, LE), options),
    payload,
  }
  if (id === EventId.BATTERY_LEVEL && payload.length >= 9) {
    const p = viewOf(payload)
    const millivolts = p.getUint16(5, LE)
    const flag = payload.length >= 11 ? p.getUint8(10) : 0xff
    out.battery = {
      percent: tenthsToPercent(p.getUint16(1, LE)),
      // A single lithium cell: anything outside 2.5..5 V is not a reading.
      millivolts: millivolts >= 2500 && millivolts <= 5000 ? millivolts : undefined,
      charging: flag === 1 ? true : flag === 0 ? false : undefined,
    }
  }
  const alarmKind = ALARM_EVENTS[id]
  if (alarmKind) {
    out.alarm = { kind: alarmKind }
    if (alarmKind === 'buzz-ended' && payload.length >= 2) {
      const code = payload[1] ?? 0
      out.alarm.causeCode = code
      out.alarm.cause = BUZZ_END_CAUSES[code] ?? 'unknown'
    }
  }
  return out
}

/**
 * CONSOLE_LOGS: an event-shaped packet (id 2) whose payload is a piece of log text. The
 * payload starts with one control byte (0x01) on every frame seen; one source reads the text
 * from the first payload byte instead. Both are covered by skipping a leading control byte.
 */
function parseConsole(frame: Frame, base: ParsedBase, options: ParseOptions): ParsedConsole {
  const inner = frame.inner
  if (inner.length < 12) return { ...base, kind: 'console', time: undefined, text: '' }
  const view = viewOf(inner)
  const declared = view.getUint16(10, LE)
  let payload = inner.subarray(12, Math.min(inner.length, 12 + declared))
  if (payload.length > 0 && (payload[0] ?? 0) < 0x20 && payload[0] !== 0x0a) payload = payload.subarray(1)
  let text = ''
  for (let i = 0; i < payload.length; i++) {
    const c = payload[i] ?? 0
    if (c === 0) break
    text += c === 0x0a || (c >= 0x20 && c < 0x7f) ? String.fromCharCode(c) : '?'
  }
  return { ...base, kind: 'console', time: bandTime(view.getUint32(4, LE), view.getUint16(8, LE), options), text }
}

/**
 * METADATA: [49 or 56][seq][meta type][unix u32][sub-seconds u16][u32][token: 8 bytes]...
 * The token of a HISTORY_END (inner 13..20) is [u32 trim page][u32 second word]; the
 * acknowledgement echoes those 8 bytes unchanged. A short form with only the first three bytes exists.
 */
function parseMetadata(frame: Frame, base: ParsedBase, options: ParseOptions): ParsedMetadata {
  const inner = frame.inner
  const metaType = inner[2] ?? 0
  const view = viewOf(inner)
  const time = inner.length >= 9 ? bandTime(view.getUint32(3, LE), view.getUint16(7, LE), options) : undefined
  const meta = { ...base, kind: 'metadata' as const, metaType, time }
  if (metaType === MetadataType.HISTORY_START) return { ...meta, meta: 'start' }
  if (metaType === MetadataType.HISTORY_COMPLETE) return { ...meta, meta: 'complete' }
  if (metaType === MetadataType.HISTORY_END) {
    if (inner.length < 21) return { ...meta, meta: 'unknown', problem: 'HISTORY_END too short to hold its 8-byte token' }
    const token = inner.slice(13, 21)
    return {
      ...meta,
      meta: 'end',
      token,
      trimPage: view.getUint32(13, LE),
      wrapWord: view.getUint32(17, LE),
      packetCount: view.getUint32(9, LE),
      tokenProblem: endTokenProblem(token),
    }
  }
  return { ...meta, meta: 'unknown', problem: `metadata type ${metaType} is not known` }
}

// ---------------------------------------------------------------- live heart rate

/**
 * REALTIME_DATA: [40][seq][unix u32][sub-seconds u16][heart rate u8][interval count u8][up to 4 x u16 ms]...
 * Same inner layout on both generations.
 */
function parseRealtime(frame: Frame, base: ParsedBase, options: ParseOptions): ParsedRealtime | ParsedMalformed {
  const inner = frame.inner
  if (inner.length < 10) return { ...base, kind: 'malformed', problem: 'live packet shorter than 10 bytes' }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  const time = bandTime(view.getUint32(2, LE), view.getUint16(6, LE), options)
  timeRejection(time, rejected)
  const hrRaw = view.getUint8(8)
  const hr = gateHr(hrRaw, rejected)
  const intervals = readRr(view, 9, 10, rejected)
  return {
    ...base,
    kind: 'realtime',
    time,
    hrRaw,
    rrRaw: intervals.raw,
    rrUnit: 'ms',
    sample: time.plausible ? { ts: time.unix, hr, rr: hr === 0 ? [] : intervals.rr } : undefined,
    rejected,
  }
}

// ---------------------------------------------------------------- history records

const HEADER_BYTES = 13

function recordHeader(inner: Uint8Array, options: ParseOptions): RecordHeader | undefined {
  if (inner.length < HEADER_BYTES) return undefined
  const view = viewOf(inner)
  return {
    version: view.getUint8(1),
    flags: view.getUint8(2),
    index: view.getUint32(3, LE),
    time: bandTime(view.getUint32(7, LE), view.getUint16(11, LE), options),
  }
}

function known(
  header: RecordHeader,
  inner: Uint8Array,
  layout: RecordLayout,
  rejected: Rejection[],
  extra: BandExtras,
  sample?: BandSample,
): KnownRecord {
  return { unknown: false, version: header.version, length: inner.length, layout, header, sample, extra, rejected }
}

function heartSample(
  header: RecordHeader,
  hr: number,
  rr: number[],
  accel: [number, number, number] | undefined,
): BandSample | undefined {
  if (!header.time.plausible) return undefined
  const sample: BandSample = { ts: header.time.unix, hr, rr: hr === 0 ? [] : rr }
  if (accel) sample.accel = accel
  return sample
}

/** Rebuilds an optical burst: a first sample followed by 24 signed differences. */
function burstSamples(view: DataView, firstAt: number): number[] {
  const samples = [view.getInt32(firstAt, LE)]
  for (const delta of i16Run(view, firstAt + 4, 24)) samples.push((samples[samples.length - 1] ?? 0) + delta)
  return samples
}

const BAND_STATES = ['wake', 'still', 'sleep', 'up'] as const

/**
 * WHOOP 5.0 version 18: the once-a-second summary (124-byte frame, 112-byte inner).
 *   14 heart rate   15 interval count   16.. four u16 ms   25 signal flags (bit 4 = off wrist)
 *   28 quality flags   29 second heart rate   33 f32 movement (g)   37/41/45 f32 gravity x, y, z (g)
 *   49 u16 step counter   51 u16 cadence-like   55 activity   61/63 i16 temperatures (/10 deg C)
 *   65 u16 skin temperature (/100 deg C)   67/69/71 u16 status   73 state (bits 4-5)
 *   74 SpO2 byte   98/99 optical baselines   100/101 optical amplitudes
 */
function parseGen5Summary(header: RecordHeader, inner: Uint8Array): HistoryRecord {
  if (inner.length < 102) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  const hrRaw = view.getUint8(14)
  const hr = gateHr(hrRaw, rejected)
  const intervals = readRr(view, 15, 16, rejected)
  const gravity = readVector(view, 37, rejected)
  const signalFlags = view.getUint8(25)
  const baseline: [number, number] = [view.getUint8(98), view.getUint8(99)]
  const skinTempRaw = view.getUint16(65, LE)
  const skinTempC = skinTempRaw / 100
  const skinOk = skinTempC >= MIN_SKIN_TEMP_C && skinTempC <= MAX_SKIN_TEMP_C
  if (!skinOk && skinTempRaw !== 0) rejected.push({ field: 'skinTemp', value: skinTempC, why: 'outside 5..45 deg C' })
  const aux = (at: number): number | undefined => {
    const value = view.getInt16(at, LE) / 10
    if (value >= 0 && value <= 60) return round1(value)
    rejected.push({ field: 'auxTemp', value, why: 'outside 0..60 deg C' })
    return undefined
  }
  const movement = view.getFloat32(33, LE)
  const spo2Raw = view.getUint8(74)
  const extra: BandExtras = {
    hrRaw,
    rrRaw: intervals.raw,
    // Two wear channels: the band's own bit, and optical baselines that read zero together off the
    // wrist. One real off-wrist record had the bit clear and only the baselines dead, so either vetoes.
    worn: !((signalFlags & 0x10) !== 0 || (baseline[0] === 0 && baseline[1] === 0)),
    skinTempRaw,
    auxTempC: [aux(61), aux(63)],
    spo2Raw,
    signalFlags,
    hrQualityFlags: view.getUint8(28),
    hrAlt: view.getUint8(29),
    stepCounter: view.getUint16(49, LE),
    cadence: view.getUint16(51, LE),
    activity: view.getUint8(55),
    bandState: BAND_STATES[(view.getUint8(73) >> 4) & 0x03],
    statusWords: [view.getUint16(67, LE), view.getUint16(69, LE), view.getUint16(71, LE)],
    opticalBaseline: baseline,
    opticalAmplitude: [view.getUint8(100), view.getUint8(101)],
  }
  if (skinOk) extra.skinTempC = round2(skinTempC)
  if (spo2Raw >= 70 && spo2Raw <= 100) extra.spo2Candidate = spo2Raw
  if (Number.isFinite(movement) && movement >= 0 && movement <= MAX_ACCEL_G) extra.dynamicAccelG = movement
  const sample = heartSample(header, hr, intervals.rr, gravity)
  if (sample) sample.stepCount = extra.stepCounter
  return known(header, inner, 'summary', rejected, extra, sample)
}

/**
 * WHOOP 5.0 version 20: raw optical (2140-byte frame). Five blocks of 422 bytes from inner 18;
 * per block [0] sample count (0..50), [21..] 50 x i32 slot A, [221..] 50 x i32 slot B.
 */
function parseGen5RawOptical(header: RecordHeader, inner: Uint8Array): HistoryRecord {
  if (inner.length < 18 + 5 * 422) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  const opticalBlocks = [0, 1, 2, 3, 4].map((n) => {
    const at = 18 + n * 422
    const count = Math.min(50, view.getUint8(at))
    return { count, slotA: i32Run(view, at + 21, count), slotB: i32Run(view, at + 221, count) }
  })
  return known(header, inner, 'raw-optical', rejected, { opticalBlocks })
}

/**
 * WHOOP 5.0 version 21: motion (1244-byte frame). u16 accel count at 16, 100 x i16 per axis at
 * 20 / 220 / 420; u16 gyro count at 622, 100 x i16 per axis at 632 / 832 / 1032.
 * Scales used by the sources: 4096 counts per g, 32768 counts per 2000 deg/s, 100 Hz.
 */
function parseGen5Motion(header: RecordHeader, inner: Uint8Array): HistoryRecord {
  if (inner.length < 1232) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  const accelCount = Math.min(100, view.getUint16(16, LE))
  const gyroCount = Math.min(100, view.getUint16(622, LE))
  const extra: BandExtras = {
    accelRaw: { x: i16Run(view, 20, accelCount), y: i16Run(view, 220, accelCount), z: i16Run(view, 420, accelCount) },
    gyroRaw: { x: i16Run(view, 632, gyroCount), y: i16Run(view, 832, gyroCount), z: i16Run(view, 1032, gyroCount) },
  }
  return known(header, inner, 'motion', rejected, extra)
}

/** WHOOP 5.0 version 22: research telemetry in six tagged layouts (tag at inner 13). Carries no heart rate; only labelled. */
function parseGen5Research(header: RecordHeader, inner: Uint8Array): HistoryRecord {
  if (inner.length < 14) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  return known(header, inner, 'research', rejected, { researchTag: inner[13] ?? 0 })
}

/**
 * Optical burst: WHOOP 5.0 version 26 (88-byte frame) and WHOOP 4.0 version 25 (84-byte frame)
 * share the encoding: i32 first sample at inner 15, then 24 x i16 differences. WHOOP 5.0 also
 * has a u16 burst counter at 13. No heart rate and no usable motion in these records.
 */
function parseOpticalBurst(header: RecordHeader, inner: Uint8Array, withCounter: boolean): HistoryRecord {
  if (inner.length < 67) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  const extra: BandExtras = { opticalSamples: burstSamples(view, 15) }
  if (withCounter) extra.burstCounter = view.getUint16(13, LE)
  return known(header, inner, 'optical-burst', rejected, extra)
}

/**
 * WHOOP 4.0 versions 12 and 24: the once-a-second summary (96- and 104-byte frames).
 *   17 heart rate   18 interval count   19.. four u16 ms   29 u16 green   31 u16 red/IR
 *   36/40/44 f32 gravity x, y, z (g)   51 skin contact   52/56/60 f32 second vector
 *   64 u16 red   66 u16 IR   68 u16 skin temperature (raw)   70 u16 ambient   72/74 u16 LED drive
 *   76 u16 respiration (raw)   78 u16 signal quality
 * Heart rate, intervals and gravity are confirmed by vectors from four sources; the names of
 * the raw words after 48 follow one source (OpenStrap) and are passed through unscaled.
 */
function parseGen4Summary(header: RecordHeader, inner: Uint8Array): HistoryRecord {
  if (inner.length < 48) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  const hrRaw = view.getUint8(17)
  const hr = gateHr(hrRaw, rejected)
  const intervals = readRr(view, 18, 19, rejected)
  const gravity = readVector(view, 36, rejected)
  const extra: BandExtras = {
    hrRaw,
    rrRaw: intervals.raw,
    ppgGreen: view.getUint16(29, LE),
    ppgRedIr: view.getUint16(31, LE),
  }
  if (inner.length >= 80) {
    const skinContact = view.getUint8(51)
    extra.skinContact = skinContact
    extra.worn = skinContact !== 0
    const second = readVector(view, 52, null)
    if (second) extra.gravity2 = second
    extra.spo2Red = view.getUint16(64, LE)
    extra.spo2Ir = view.getUint16(66, LE)
    extra.skinTempRaw = view.getUint16(68, LE)
    extra.ambient = view.getUint16(70, LE)
    extra.ledDrive = [view.getUint16(72, LE), view.getUint16(74, LE)]
    extra.respRaw = view.getUint16(76, LE)
    extra.signalQuality = view.getUint16(78, LE)
  }
  return known(header, inner, 'summary', rejected, extra, heartSample(header, hr, intervals.rr, gravity))
}

/**
 * WHOOP 4.0 version 10: summary header plus 100 Hz motion (1928-byte frame). Heart rate and
 * intervals as in version 12; 100 x i16 LE per axis: accelerometer at inner 85 / 285 / 485,
 * gyroscope at 688 / 888 / 1088.
 * Source disagreement: openwhoop reads these words big-endian at other offsets and divides by
 * 1875, which gives a resting magnitude near 2.2 g on its own test frames; the little-endian
 * reading at 4096 counts per g (OpenStrap, NOOP) gives 1.0 g and is used here.
 * The record's acceleration is the mean of its 100 accelerometer samples, in g.
 */
function parseGen4Motion(header: RecordHeader, inner: Uint8Array): HistoryRecord {
  if (inner.length < 1288) return { unknown: true, version: header.version, length: inner.length, why: 'length', header }
  const view = viewOf(inner)
  const rejected: Rejection[] = []
  timeRejection(header.time, rejected)
  const hrRaw = view.getUint8(17)
  const hr = gateHr(hrRaw, rejected)
  const intervals = readRr(view, 18, 19, rejected)
  const accelRaw = { x: i16Run(view, 85, 100), y: i16Run(view, 285, 100), z: i16Run(view, 485, 100) }
  const gyroRaw = { x: i16Run(view, 688, 100), y: i16Run(view, 888, 100), z: i16Run(view, 1088, 100) }
  const accel: [number, number, number] = [mean(accelRaw.x) / 4096, mean(accelRaw.y) / 4096, mean(accelRaw.z) / 4096]
  const extra: BandExtras = { hrRaw, rrRaw: intervals.raw, accelRaw, gyroRaw }
  return known(header, inner, 'motion', rejected, extra, heartSample(header, hr, intervals.rr, accel))
}

/**
 * Decodes the inner packet of a HISTORICAL_DATA (47) frame. Never throws: an unknown version
 * or a record too short for its layout comes back as `{ unknown: true, version, length }`.
 *
 * Known layouts: WHOOP 5.0 versions 18, 20, 21, 22 (label only) and 26; WHOOP 4.0 versions
 * 10, 12, 24 and 25. Not decoded: WHOOP 5.0 versions 16 and 17 (WHOOP MG ECG), and 24 and 25,
 * for which no source has a layout shown against a real band.
 */
export function parseHistoryRecord(generation: WhoopGeneration, inner: Uint8Array, options: ParseOptions = {}): HistoryRecord {
  const version = inner[1] ?? 0
  const header = recordHeader(inner, options)
  if (!header) return { unknown: true, version, length: inner.length, why: 'length', header: undefined }
  try {
    if (generation === 'whoop5') {
      if (version === 18) return parseGen5Summary(header, inner)
      if (version === 20) return parseGen5RawOptical(header, inner)
      if (version === 21) return parseGen5Motion(header, inner)
      if (version === 22) return parseGen5Research(header, inner)
      if (version === 26) return parseOpticalBurst(header, inner, true)
    } else {
      if (version === 12 || version === 24) return parseGen4Summary(header, inner)
      if (version === 10) return parseGen4Motion(header, inner)
      if (version === 25) return parseOpticalBurst(header, inner, false)
    }
  } catch {
    // A read past the end means the record is shorter than its layout; report it, never throw.
    return { unknown: true, version, length: inner.length, why: 'length', header }
  }
  return { unknown: true, version, length: inner.length, why: 'version', header }
}

// ---------------------------------------------------------------- entry points

/**
 * Decodes one verified frame into plain data. Never throws; a packet that is too short for
 * its type comes back as `kind: 'malformed'`, an undecoded type as `kind: 'other'`.
 */
export function parseFrame(frame: Frame, options: ParseOptions = {}): Parsed {
  const base: ParsedBase = {
    generation: frame.generation,
    type: frame.type,
    typeName: packetTypeName(frame.type),
    seq: frame.seq,
  }
  try {
    switch (frame.type) {
      case PacketType.COMMAND:
        return { ...base, kind: 'command', cmd: frame.cmd, name: commandName(frame.cmd), body: frame.data }
      case PacketType.COMMAND_RESPONSE:
        return parseResponse(frame, base, options)
      case PacketType.EVENT:
        return parseEvent(frame, base, options)
      case PacketType.CONSOLE_LOGS:
        return parseConsole(frame, base, options)
      case PacketType.METADATA:
      case PacketType.PUFFIN_METADATA:
        return parseMetadata(frame, base, options)
      case PacketType.REALTIME_DATA:
        return parseRealtime(frame, base, options)
      case PacketType.HISTORICAL_DATA:
        return { ...base, kind: 'history', record: parseHistoryRecord(frame.generation, frame.inner, options) }
      default:
        return { ...base, kind: 'other' }
    }
  } catch (error) {
    return { ...base, kind: 'malformed', problem: error instanceof Error ? error.message : 'could not be read' }
  }
}

/** The BandSample inside a parsed live packet or history record, if it has one. */
export function bandSampleOf(parsed: Parsed): BandSample | undefined {
  if (parsed.kind === 'realtime') return parsed.sample
  if (parsed.kind === 'history' && !parsed.record.unknown) return parsed.record.sample
  return undefined
}

/**
 * Seconds to add to a band's timestamps so they line up with the phone: for a band whose
 * clock was lost (it then counts from 1970). `bandUnix` comes from a GET_CLOCK or hello reply,
 * `phoneUnix` is the phone's time when that reply arrived. Returns 0 when the band clock is
 * already plausible, because a sane clock must not be "corrected" by transport delay.
 */
export function clockOffsetFor(bandUnix: number, phoneUnix: number): number {
  if (!Number.isFinite(bandUnix) || !Number.isFinite(phoneUnix)) return 0
  if (bandUnix >= MIN_PLAUSIBLE_UNIX) return 0
  return Math.trunc(phoneUnix - bandUnix)
}

/** Converts a sub-second count (1/32768 s) to milliseconds, clamped to 0..999. */
export function subsecToMs(subsec: number): number {
  if (!Number.isFinite(subsec)) return 0
  return Math.min(999, Math.max(0, Math.floor((subsec * 1000) / SUBSEC_PER_SECOND)))
}
