/**
 * Command frames this app may write to a WHOOP band, and the commands it must never write.
 *
 * Everything goes through buildCommand(), which refuses any opcode that is not on the
 * SAFE_COMMANDS allowlist for the generation and any body that does not have the exact shape
 * the allowlist names. The named builders below are the only intended callers. This file
 * builds bytes; it does not send them.
 *
 * Body layouts are after the three inner bytes [35][seq][opcode]. Evidence for each one is in
 * PROTOCOL.md section 3.
 */
import { Cmd, PacketType, commandName } from './constants'
import type { WhoopGeneration } from './constants'
import { encodeFrame } from './framing'

/** What a command does to the band, from least to most lasting. */
export type CommandEffect =
  /** Reads something; changes nothing. */
  | 'read'
  /** Changes behaviour until the connection ends or the opposite command is sent. */
  | 'session'
  /** Changes something the band keeps: its clock, a stored setting, or which history it still holds. */
  | 'persistent'

export interface SafeCommand {
  cmd: number
  name: string
  generations: readonly WhoopGeneration[]
  effect: CommandEffect
  /** Exact body shape buildCommand() accepts, in words. */
  body: string
  /** Returns null when the body is acceptable, otherwise what is wrong with it. */
  check: (data: Uint8Array) => string | null
  /** What the band answers with. 'pending-then-response' = a PENDING(2) response may come before the real one. */
  reply: 'response' | 'pending-then-response'
}

const BOTH: readonly WhoopGeneration[] = ['whoop4', 'whoop5']

/** Earliest and latest clock this module will set or accept: 2023-11-14 to 2100-01-01 (OpenStrap's plausibility window). */
export const MIN_PLAUSIBLE_UNIX = 1_700_000_000
export const MAX_PLAUSIBLE_UNIX = 4_102_444_800

/** Sub-second units of every WHOOP timestamp: 1/32768 s (a 32.768 kHz watch crystal). */
export const SUBSEC_PER_SECOND = 32768

function exactly(...allowed: readonly (readonly number[])[]): (data: Uint8Array) => string | null {
  return (data) => {
    for (const option of allowed) {
      if (option.length === data.length && option.every((value, i) => value === data[i])) return null
    }
    const shown = allowed.map((option) => `[${option.map((v) => v.toString(16).padStart(2, '0')).join(' ')}]`)
    return `body must be ${shown.join(' or ')}`
  }
}

function u32le(data: Uint8Array, at: number): number {
  return ((data[at] ?? 0) | ((data[at + 1] ?? 0) << 8) | ((data[at + 2] ?? 0) << 16) | ((data[at + 3] ?? 0) << 24)) >>> 0
}

function u16le(data: Uint8Array, at: number): number {
  return (data[at] ?? 0) | ((data[at + 1] ?? 0) << 8)
}

function clockSecondsProblem(data: Uint8Array, secondsAt: number): string | null {
  const seconds = u32le(data, secondsAt)
  return seconds < MIN_PLAUSIBLE_UNIX || seconds >= MAX_PLAUSIBLE_UNIX ? 'clock value is outside 2023-11-14..2100' : null
}

/** SET_CLOCK (10): seconds and four zero bytes, the only shape shown accepted by real bands of both generations. */
function checkClassicClockBody(data: Uint8Array): string | null {
  if (data.length !== 8) return 'body must be 8 bytes'
  if (u32le(data, 4) !== 0) return 'the four bytes after the seconds must be zero'
  return clockSecondsProblem(data, 0)
}

/** SET_CLOCK_NEW (146): revision 1, seconds, sub-seconds. */
function checkNewClockBody(data: Uint8Array): string | null {
  if (data.length !== 7) return 'body must be 7 bytes'
  if (data[0] !== 0x01) return 'first byte must be 01'
  if (u16le(data, 5) >= SUBSEC_PER_SECOND) return 'sub-second field must be below 32768'
  return clockSecondsProblem(data, 1)
}

/**
 * Words a history acknowledgement must never carry. 0xFEFEFEFE (twice) is what the official
 * app's "erase device" sends with FORCE_TRIM and 0xFDFDFDFD resets the pointers; no batch end
 * seen in any capture holds either. 0xFFFFFFFF is the band's "no valid page" sentinel: NOOP
 * reports a WHOOP 5.0 sending it as the trim word when it has nothing (more) to hand over.
 *
 * Source disagreement: NOOP acknowledges such an end like any other. This module refuses to,
 * because nothing shows what the band does with an acknowledged sentinel and not acknowledging
 * loses nothing (there is no real page to release). The caller treats an end whose token is
 * refused as "caught up": keep what arrived, send no acknowledgement, stop. See PROTOCOL.md 5.4.
 */
const FORBIDDEN_TOKEN_WORDS: readonly number[] = [0xffffffff, 0xfefefefe, 0xfdfdfdfd]

/** Explains why an 8-byte end-of-batch token is not acceptable, or returns null when it is. */
export function endTokenProblem(token: Uint8Array): string | null {
  if (token.length !== 8) return 'the end-of-batch token is exactly 8 bytes'
  const first = u32le(token, 0)
  const second = u32le(token, 4)
  if (FORBIDDEN_TOKEN_WORDS.includes(first) || FORBIDDEN_TOKEN_WORDS.includes(second)) {
    return 'token holds a sentinel word (0xFFFFFFFF, 0xFEFEFEFE or 0xFDFDFDFD) that would erase or reset history'
  }
  return null
}

function checkAckBody(data: Uint8Array): string | null {
  if (data.length !== 9) return 'body must be [01] followed by the 8-byte end-of-batch token'
  if (data[0] !== 0x01) return 'first byte must be 01 (batch stored)'
  return endTokenProblem(data.subarray(1))
}

/** The alarm slot Ember uses. Slot 1 is the one shown working on a WHOOP 5.0; slot 0 is refused there. */
export const ALARM_SLOT = 1

/** Bytes 0 and 1 of the WHOOP 5.0 alarm record (SET_ALARM_TIME, 66): revision 4, slot 1. */
const ALARM_RECORD_HEAD: readonly number[] = [0x04, ALARM_SLOT]

/**
 * The longest the alarm buzzes, in seconds, unless a double tap on the band stops it first: the
 * owner asked for an alarm that keeps buzzing until they double-tap the band. With overall repeat
 * 7 the band takes 30 to 120 s; 120 rests on documentation only (PROTOCOL.md 3.11).
 */
export const ALARM_BUZZ_SECONDS = 120
/** The duration of the official app's captured record (30 s): set instead when the band refuses 120. */
export const ALARM_BUZZ_SECONDS_FALLBACK = 30
/** The two durations Ember ever sends. */
const ALARM_DURATIONS: readonly number[] = [ALARM_BUZZ_SECONDS, ALARM_BUZZ_SECONDS_FALLBACK]
/** Offset of the duration byte in the record. */
const ALARM_DURATION_AT = 19

/**
 * Bytes 6 to 20 of the WHOOP 5.0 alarm record, after the wake time: sub-seconds 00 00, the
 * effects 2F 98 and six zeros, effect loop 00 00, overall repeat 07, the duration (78, 120 s; or
 * 1E, 30 s, as in the official app's record), last byte 00. PROTOCOL.md 3.11 has the evidence.
 */
function alarmRecordTail(seconds: number): number[] {
  return [0x00, 0x00, 0x2f, 0x98, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, seconds, 0x00]
}

/** Length of the WHOOP 5.0 alarm record. The 20-byte spelling (without the last 00) is refused. */
export const ALARM_RECORD_LENGTH = 21

/** GET_ALARM_TIME (67) on a WHOOP 5.0: revision 4, slot 1. */
const READ_ALARM_BODY: readonly number[] = [0x04, ALARM_SLOT]
/** DISABLE_ALARM (69) on a WHOOP 5.0: revision 2, slot 1. Never 02 FF (all slots): no reply to it was ever logged. */
const CLEAR_ALARM_BODY: readonly number[] = [0x02, ALARM_SLOT]
/** RUN_HAPTIC_PATTERN_MAVERICK (19) on a WHOOP 5.0: revision 1, effects 2F 98, effect loop 0, overall repeat 0: a short buzz. */
const TEST_BUZZ_BODY: readonly number[] = [0x01, 0x2f, 0x98, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]

/** SET_ALARM_TIME (66), WHOOP 5.0: every byte fixed except the wake time, which must be a plausible clock value. */
function checkAlarmRecord(data: Uint8Array): string | null {
  if (data.length !== ALARM_RECORD_LENGTH) return `body must be the ${ALARM_RECORD_LENGTH}-byte alarm record`
  for (let i = 0; i < ALARM_RECORD_HEAD.length; i++) {
    if (data[i] !== ALARM_RECORD_HEAD[i]) return 'body must start with 04 01 (revision 4, slot 1)'
  }
  const tail = alarmRecordTail(ALARM_BUZZ_SECONDS)
  for (let i = 0; i < tail.length; i++) {
    const at = 6 + i
    const ok = at === ALARM_DURATION_AT ? ALARM_DURATIONS.includes(data[at] ?? -1) : data[at] === tail[i]
    if (!ok) return 'bytes 6 to 20 must be 00 00 2f 98 00 00 00 00 00 00 00 00 07, then 78 (120 s) or 1e (30 s), then 00 (the wake pattern)'
  }
  return clockSecondsProblem(data, 2)
}

/**
 * The only commands this module will frame. Anything else, including every opcode nobody has
 * named yet, is refused by buildCommand().
 */
export const SAFE_COMMANDS: readonly SafeCommand[] = [
  {
    cmd: Cmd.TOGGLE_REALTIME_HR,
    name: 'TOGGLE_REALTIME_HR',
    generations: BOTH,
    effect: 'session',
    body: '[01] start or [00] stop the 1 Hz REALTIME_DATA (40) stream',
    check: exactly([0x00], [0x01]),
    reply: 'response',
  },
  {
    cmd: Cmd.REPORT_VERSION_INFO,
    name: 'REPORT_VERSION_INFO',
    generations: ['whoop4'],
    effect: 'read',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.SET_CLOCK,
    name: 'SET_CLOCK',
    generations: BOTH,
    effect: 'persistent',
    body: '[unix seconds u32 LE][00 00 00 00]',
    check: checkClassicClockBody,
    reply: 'response',
  },
  {
    cmd: Cmd.GET_CLOCK,
    name: 'GET_CLOCK',
    generations: BOTH,
    effect: 'read',
    body: '[00], or nothing (the same bytes once padded; differs only in an unpadded WHOOP 4.0 frame)',
    check: exactly([0x00], []),
    reply: 'response',
  },
  {
    cmd: Cmd.ABORT_HISTORICAL_TRANSMITS,
    name: 'ABORT_HISTORICAL_TRANSMITS',
    generations: BOTH,
    effect: 'session',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.SEND_HISTORICAL_DATA,
    name: 'SEND_HISTORICAL_DATA',
    generations: BOTH,
    effect: 'session',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.HISTORICAL_DATA_RESULT,
    name: 'HISTORICAL_DATA_RESULT',
    generations: BOTH,
    effect: 'persistent',
    body: '[01][8-byte token copied from the HISTORY_END metadata]; lets the band discard that batch',
    check: checkAckBody,
    reply: 'response',
  },
  {
    cmd: Cmd.GET_BATTERY_LEVEL,
    name: 'GET_BATTERY_LEVEL',
    generations: BOTH,
    effect: 'read',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.GET_DATA_RANGE,
    name: 'GET_DATA_RANGE',
    generations: BOTH,
    effect: 'read',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'pending-then-response',
  },
  {
    cmd: Cmd.GET_HELLO_HARVARD,
    name: 'GET_HELLO_HARVARD',
    generations: ['whoop4'],
    effect: 'read',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.GET_ADVERTISING_NAME_HARVARD,
    name: 'GET_ADVERTISING_NAME_HARVARD',
    generations: ['whoop4'],
    effect: 'read',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.GET_HELLO,
    name: 'GET_HELLO',
    generations: ['whoop5'],
    effect: 'read',
    body: '[01]',
    check: exactly([0x01]),
    reply: 'pending-then-response',
  },
  {
    cmd: Cmd.SET_CLOCK_NEW,
    name: 'SET_CLOCK_NEW',
    generations: ['whoop5'],
    effect: 'persistent',
    body: '[01][unix seconds u32 LE][sub-seconds u16 LE, 1/32768 s]',
    check: checkNewClockBody,
    reply: 'response',
  },
  {
    cmd: Cmd.GET_CLOCK_NEW,
    name: 'GET_CLOCK_NEW',
    generations: ['whoop5'],
    effect: 'read',
    body: '[01]',
    check: exactly([0x01]),
    reply: 'response',
  },
  // The band's own alarm, WHOOP 5.0 only, allowed because the owner asked for it (PROTOCOL.md 3.11).
  {
    cmd: Cmd.SET_ALARM_TIME,
    name: 'SET_ALARM_TIME',
    generations: ['whoop5'],
    effect: 'persistent',
    body: '[04 01][wake time u32 LE, unix seconds UTC][00 00 2f 98 00 00 00 00 00 00 00 00 07][78 or 1e][00]: slot 1, the wake pattern buzzing for up to 120 s (or 30 s), 21 bytes',
    check: checkAlarmRecord,
    reply: 'response',
  },
  {
    cmd: Cmd.GET_ALARM_TIME,
    name: 'GET_ALARM_TIME',
    generations: ['whoop5'],
    effect: 'read',
    body: '[04 01] (revision 4, slot 1)',
    check: exactly(READ_ALARM_BODY),
    reply: 'response',
  },
  {
    cmd: Cmd.DISABLE_ALARM,
    name: 'DISABLE_ALARM',
    generations: ['whoop5'],
    effect: 'persistent',
    body: '[02 01] (revision 2, slot 1); never [02 ff]',
    check: exactly(CLEAR_ALARM_BODY),
    reply: 'response',
  },
  {
    cmd: Cmd.RUN_HAPTIC_PATTERN_MAVERICK,
    name: 'RUN_HAPTIC_PATTERN_MAVERICK',
    generations: ['whoop5'],
    effect: 'session',
    body: '[01 2f 98 00 00 00 00 00 00 00 00 00]: a short buzz; stores nothing',
    check: exactly(TEST_BUZZ_BODY),
    reply: 'pending-then-response',
  },
]

export interface DoNotSendEntry {
  /** Opcode, or null when no source publishes one (the row is then a reminder, and every unknown opcode is refused anyway). */
  cmd: number | null
  name: string
  /** Why writing it would hurt. */
  reason: string
  /**
   * The generations the entry refuses. Absent: both. Only the WHOOP 5.0 alarm opcodes, which
   * the allowlist names in one exact shape for a WHOOP 5.0, are listed for WHOOP 4.0 alone.
   */
  generations?: readonly WhoopGeneration[]
}

/**
 * Commands that exist on the band and must never be written by this app. buildCommand()
 * refuses them with the reason given here (they are also simply absent from SAFE_COMMANDS).
 */
export const DO_NOT_SEND: readonly DoNotSendEntry[] = [
  { cmd: Cmd.FORGET_BONDS, name: 'FORGET_BONDS', reason: 'erases the pairing; the band then needs pairing mode again' },
  {
    cmd: Cmd.FORCE_TRIM,
    name: 'FORCE_TRIM',
    reason: 'force-trims history: with 0xFEFEFEFE words it is the official "erase device", with 0xFDFDFDFD it resets the pointers',
  },
  { cmd: Cmd.REBOOT_STRAP, name: 'REBOOT_STRAP', reason: 'reboots the band' },
  { cmd: Cmd.POWER_CYCLE_STRAP, name: 'POWER_CYCLE_STRAP', reason: 'power-cycles the band' },
  {
    cmd: Cmd.SET_READ_POINTER,
    name: 'SET_READ_POINTER',
    reason: 'moves the history read pointer; the next transfer and the official app then start somewhere else',
  },
  { cmd: Cmd.START_FIRMWARE_LOAD, name: 'START_FIRMWARE_LOAD', reason: 'starts a firmware load' },
  { cmd: Cmd.LOAD_FIRMWARE_DATA, name: 'LOAD_FIRMWARE_DATA', reason: 'writes firmware data' },
  { cmd: Cmd.PROCESS_FIRMWARE_IMAGE, name: 'PROCESS_FIRMWARE_IMAGE', reason: 'installs a firmware image' },
  { cmd: Cmd.ENTER_BLE_DFU, name: 'ENTER_BLE_DFU', reason: 'drops the band into its firmware-update bootloader' },
  { cmd: Cmd.VERIFY_FIRMWARE_IMAGE, name: 'VERIFY_FIRMWARE_IMAGE', reason: 'part of the firmware-update sequence' },
  { cmd: Cmd.START_FIRMWARE_LOAD_NEW, name: 'START_FIRMWARE_LOAD_NEW', reason: 'starts a firmware load (WHOOP 5.0 update trio)' },
  { cmd: Cmd.LOAD_FIRMWARE_DATA_NEW, name: 'LOAD_FIRMWARE_DATA_NEW', reason: 'writes firmware data (WHOOP 5.0 update trio)' },
  {
    cmd: Cmd.PROCESS_FIRMWARE_IMAGE_NEW,
    name: 'PROCESS_FIRMWARE_IMAGE_NEW',
    reason: 'installs a firmware image (WHOOP 5.0 update trio)',
  },
  {
    cmd: null,
    name: 'SHIP_MODE',
    reason:
      'puts the band into its shipping sleep; no source publishes the opcode (only events 37-39 show the state exists), so it stays unreachable because every opcode off the allowlist is refused',
  },
  { cmd: Cmd.RESET_FUEL_GAUGE, name: 'RESET_FUEL_GAUGE', reason: 'resets the battery gauge calibration' },
  { cmd: Cmd.CALIBRATE_CAPSENSE, name: 'CALIBRATE_CAPSENSE', reason: 'recalibrates wear detection' },
  { cmd: Cmd.RESET_CAPSENSE, name: 'RESET_CAPSENSE', reason: 'resets wear detection' },
  { cmd: Cmd.SET_DEVICE_CONFIG_VALUE, name: 'SET_DEVICE_CONFIG_VALUE', reason: 'writes a stored device setting' },
  { cmd: Cmd.SET_FF_VALUE, name: 'SET_FF_VALUE', reason: 'writes a stored feature flag' },
  { cmd: Cmd.SET_SIGNAL_PROCESSING_CONFIG, name: 'SET_SIGNAL_PROCESSING_CONFIG', reason: 'changes how the band computes heart rate' },
  { cmd: Cmd.SET_AFE_PARAMETERS, name: 'SET_AFE_PARAMETERS', reason: 'changes the optical sensor front end' },
  { cmd: Cmd.SET_LED_DRIVE, name: 'SET_LED_DRIVE', reason: 'changes LED current' },
  { cmd: Cmd.SET_TIA_GAIN, name: 'SET_TIA_GAIN', reason: 'changes sensor gain' },
  { cmd: Cmd.SET_BIAS_OFFSET, name: 'SET_BIAS_OFFSET', reason: 'changes sensor bias' },
  { cmd: Cmd.SET_ADVERTISING_NAME_HARVARD, name: 'SET_ADVERTISING_NAME_HARVARD', reason: 'renames the band (WHOOP 4.0)' },
  { cmd: Cmd.SET_ADVERTISING_NAME, name: 'SET_ADVERTISING_NAME', reason: 'renames the band (WHOOP 5.0)' },
  { cmd: Cmd.WEAR_DETECT_OVERRIDE, name: 'WEAR_DETECT_OVERRIDE', reason: 'overrides wear detection' },
  { cmd: Cmd.SET_LED_ACCESSIBILITY, name: 'SET_LED_ACCESSIBILITY', reason: 'stored LED setting' },
  {
    cmd: Cmd.TOGGLE_PERSISTENT_R20,
    name: 'TOGGLE_PERSISTENT_R20',
    reason: 'makes the band save raw optical data permanently: LEDs stay on, battery drains, history fills about 15 times faster',
  },
  {
    cmd: Cmd.TOGGLE_PERSISTENT_R21,
    name: 'TOGGLE_PERSISTENT_R21',
    reason: 'makes the band save raw motion data permanently: battery drain and a much shorter history',
  },
  { cmd: Cmd.START_CERTIFICATE_TRANSFER, name: 'START_CERTIFICATE_TRANSFER', reason: 'device authorisation; a wrong write may lock data access' },
  { cmd: Cmd.LOAD_CERTIFICATE, name: 'LOAD_CERTIFICATE', reason: 'device authorisation' },
  { cmd: Cmd.VERIFY_CERTIFICATE, name: 'VERIFY_CERTIFICATE', reason: 'device authorisation' },
  { cmd: Cmd.PROCESS_CERTIFICATE, name: 'PROCESS_CERTIFICATE', reason: 'device authorisation' },
  { cmd: Cmd.LOCK_DEVICE, name: 'LOCK_DEVICE', reason: 'locks the device' },
  {
    cmd: Cmd.SEND_R10_R11_REALTIME,
    name: 'SEND_R10_R11_REALTIME',
    reason: 'starts a raw sensor flood (about 1.9 kB/s on a WHOOP 4.0) that the band keeps up across connections',
  },
  { cmd: Cmd.START_RAW_DATA, name: 'START_RAW_DATA', reason: 'starts raw data collection' },
  {
    cmd: Cmd.SET_ALARM_TIME,
    name: 'SET_ALARM_TIME',
    generations: ['whoop4'],
    reason: 'stores an alarm on the band; Ember sets the alarm of a WHOOP 5.0 only, in one exact shape (PROTOCOL.md 3.11)',
  },
  {
    cmd: Cmd.RUN_ALARM,
    name: 'RUN_ALARM',
    reason: 'plays the alarm now and deletes the stored alarm in slot 1, so it would erase the alarm Ember set; on a WHOOP 4.0 its buzz runs about 24 s and nothing stops it',
  },
  {
    cmd: Cmd.DISABLE_ALARM,
    name: 'DISABLE_ALARM',
    generations: ['whoop4'],
    reason: 'deletes stored alarms; Ember clears the alarm of a WHOOP 5.0 only, with [02 01] (PROTOCOL.md 3.11)',
  },
  {
    cmd: Cmd.SET_SMART_ALARM_HAPTICS_PATTERN,
    name: 'SET_SMART_ALARM_HAPTICS_PATTERN',
    reason: 'stores the buzz pattern of the smart alarm, a stored setting; a WHOOP 5.0 answers UNSUPPORTED',
  },
  {
    cmd: Cmd.GET_SMART_ALARM_HAPTICS_PATTERN,
    name: 'GET_SMART_ALARM_HAPTICS_PATTERN',
    reason: 'not needed: reads the smart-alarm buzz pattern, and a WHOOP 5.0 answers UNSUPPORTED',
  },
  {
    cmd: Cmd.RUN_HAPTICS_PATTERN,
    name: 'RUN_HAPTICS_PATTERN',
    reason: 'a WHOOP 4.0 buzz that can run until the band is tapped; a real WHOOP MG answers UNSUPPORTED; Ember buzzes only a WHOOP 5.0, with opcode 19',
  },
  {
    cmd: Cmd.RUN_HAPTIC_PATTERN_MAVERICK,
    name: 'RUN_HAPTIC_PATTERN_MAVERICK',
    generations: ['whoop4'],
    reason: 'on a WHOOP 4.0 opcode 19 is SET_R7_REALTIME_STREAM, a raw sensor stream, not a buzz',
  },
  {
    cmd: Cmd.STOP_HAPTICS,
    name: 'STOP_HAPTICS',
    reason: 'not needed and unsafe: on a WHOOP 5.0 it can race and swallow a buzz, a WHOOP 4.0 answers UNSUPPORTED; a double tap on the band stops a running buzz',
  },
  { cmd: Cmd.SELECT_WRIST, name: 'SELECT_WRIST', reason: 'stored wrist setting' },
  { cmd: Cmd.ENTER_HIGH_FREQ_SYNC, name: 'ENTER_HIGH_FREQ_SYNC', reason: 'one project saw history stop arriving after sending it' },
  {
    cmd: Cmd.TOGGLE_GENERIC_HR_PROFILE,
    name: 'TOGGLE_GENERIC_HR_PROFILE',
    reason: 'a stored setting: switches the standard Heart Rate broadcast on or off and the band keeps it; Ember reads that broadcast but never needs to change it (PROTOCOL.md 3.2)',
  },
  {
    cmd: Cmd.GET_ADVERTISING_NAME,
    name: 'GET_ADVERTISING_NAME',
    reason: 'a WHOOP 5.0 project reports that body 01 reboots the band and body 00 is refused; Ember does not need the name (PROTOCOL.md 3.2)',
  },
]

/** Thrown by buildCommand() and the builders when a command or its body is not allowed. Nothing was framed. */
export class CommandRefusedError extends Error {
  readonly cmd: number
  readonly generation: WhoopGeneration

  constructor(generation: WhoopGeneration, cmd: number, why: string) {
    super(`refused ${commandName(cmd)} (${cmd}) for ${generation}: ${why}`)
    this.name = 'CommandRefusedError'
    this.cmd = cmd
    this.generation = generation
  }
}

/** A command frame ready to be written, with what the caller needs to match the reply. */
export interface BuiltCommand {
  generation: WhoopGeneration
  name: string
  cmd: number
  /** Sequence number in the frame; the band echoes it as "origin seq" in its response. */
  seq: number
  /** The complete frame. Write it to the commandWrite characteristic with response. */
  bytes: Uint8Array
  effect: CommandEffect
  reply: SafeCommand['reply']
}

/** The allowlist entry for an opcode on a generation, or undefined when it may not be sent. */
export function safeCommand(generation: WhoopGeneration, cmd: number): SafeCommand | undefined {
  return SAFE_COMMANDS.find((entry) => entry.cmd === cmd && entry.generations.includes(generation))
}

/** The do-not-send entry that refuses an opcode on a generation, or undefined. */
export function doNotSend(generation: WhoopGeneration, cmd: number): DoNotSendEntry | undefined {
  return DO_NOT_SEND.find((entry) => entry.cmd === cmd && (entry.generations ?? BOTH).includes(generation))
}

/**
 * The last check of a framed body: returns null when `data` (a decoded frame's bytes after the
 * opcode, envelope padding included) is the body the allowlist names for `cmd`, followed by at
 * most three zero bytes of padding; otherwise what is wrong. A frame that buildCommand() made
 * always passes.
 */
export function framedBodyProblem(generation: WhoopGeneration, cmd: number, data: Uint8Array): string | null {
  const entry = safeCommand(generation, cmd)
  if (!entry) return 'not on the allowlist for this generation'
  let problem: string | null = 'body is empty'
  for (let padding = 0; padding <= Math.min(3, data.length); padding++) {
    if (padding > 0 && data[data.length - padding] !== 0) break
    problem = entry.check(data.subarray(0, data.length - padding))
    if (problem === null) return null
  }
  return problem
}

/** The sequence number to use after `seq`: plus one, wrapping from 255 to 0, as every source does. */
export function nextSeq(seq: number): number {
  return Number.isInteger(seq) ? (seq + 1) & 0xff : 0
}

export interface BuildOptions {
  /**
   * WHOOP 4.0 only: false leaves the inner packet unpadded. Only the two clock commands come
   * out differently (every other allowed body already fills a multiple of four); see
   * ClockOptions.whoop4Form. A WHOOP 5.0 frame is always padded.
   */
  pad?: boolean
}

/**
 * Frames one command, or throws CommandRefusedError. Refuses opcodes on DO_NOT_SEND, opcodes
 * not on SAFE_COMMANDS for the generation, and bodies that are not exactly the shape the
 * allowlist names. This is the only place in the module that produces a COMMAND frame.
 */
export function buildCommand(
  generation: WhoopGeneration,
  cmd: number,
  seq: number,
  data: Uint8Array | readonly number[] = [0x00],
  options: BuildOptions = {},
): BuiltCommand {
  if (generation !== 'whoop4' && generation !== 'whoop5') {
    throw new CommandRefusedError(generation, cmd, 'unknown generation')
  }
  const banned = doNotSend(generation, cmd)
  if (banned) throw new CommandRefusedError(generation, cmd, `on the do-not-send list: ${banned.reason}`)
  const entry = safeCommand(generation, cmd)
  if (!entry) throw new CommandRefusedError(generation, cmd, 'not on the allowlist for this generation')
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xff) {
    throw new CommandRefusedError(generation, cmd, 'sequence number must be a whole number from 0 to 255')
  }
  const body = data instanceof Uint8Array ? data : Uint8Array.from(data)
  if (!(data instanceof Uint8Array) && data.some((v) => !Number.isInteger(v) || v < 0 || v > 0xff)) {
    throw new CommandRefusedError(generation, cmd, 'body holds a value that is not a byte')
  }
  const problem = entry.check(body)
  if (problem) throw new CommandRefusedError(generation, cmd, problem)
  const bytes = encodeFrame(generation, { type: PacketType.COMMAND, seq, cmd, data: body }, { pad: options.pad !== false })
  return { generation, name: entry.name, cmd, seq, bytes, effect: entry.effect, reply: entry.reply }
}

/** Sequence number of the fixed first frame a WHOOP 5.0 client writes. */
export const GEN5_HELLO_SEQ = 1

/**
 * The hello. WHOOP 5.0: GET_HELLO (145) with body 01; with the default seq 1 this is byte for
 * byte the "client hello" every working client writes first. WHOOP 4.0: GET_HELLO_HARVARD (35), body 00.
 */
export function hello(generation: WhoopGeneration, seq: number = generation === 'whoop5' ? GEN5_HELLO_SEQ : 0): BuiltCommand {
  return generation === 'whoop5'
    ? buildCommand(generation, Cmd.GET_HELLO, seq, [0x01])
    : buildCommand(generation, Cmd.GET_HELLO_HARVARD, seq, [0x00])
}

/** WHOOP 4.0 only: asks for the firmware versions. A WHOOP 5.0 carries its version in the hello reply. */
export function reportVersion(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.REPORT_VERSION_INFO, seq, [0x00])
}

export interface ClockOptions {
  /**
   * 'classic' (default) uses opcodes 10 / 11, which two projects show working on a real
   * WHOOP 5.0 and which are the only ones a WHOOP 4.0 has. 'new' uses the WHOOP 5.0 pair
   * 146 / 147 that the official app's command table lists as current. See PROTOCOL.md 3.4.
   */
  variant?: 'classic' | 'new'
  /**
   * WHOOP 4.0 only; ignored on a WHOOP 5.0. 'aligned' (default) is the shape seen in captures
   * of the official app: the inner packet padded to a multiple of four. 'short' leaves it
   * unpadded (GET_CLOCK with no body, SET_CLOCK ending right after its eight bytes). NOOP
   * reports that firmware 41.17.x only acts on the aligned shape and newer WHOOP 4.0 firmware
   * only on the short one, and sends both; each is ignored by the other firmware. See PROTOCOL.md 3.4.
   */
  whoop4Form?: 'aligned' | 'short'
}

function shortForm(generation: WhoopGeneration, options: ClockOptions): boolean {
  return generation === 'whoop4' && options.whoop4Form === 'short'
}

/** Asks the band for its clock. */
export function getClock(generation: WhoopGeneration, seq: number, options: ClockOptions = {}): BuiltCommand {
  if (options.variant === 'new') return buildCommand(generation, Cmd.GET_CLOCK_NEW, seq, [0x01])
  return shortForm(generation, options)
    ? buildCommand(generation, Cmd.GET_CLOCK, seq, [], { pad: false })
    : buildCommand(generation, Cmd.GET_CLOCK, seq, [0x00])
}

/**
 * Sets the band's clock to `unixMs` (milliseconds since 1970-01-01 UTC, i.e. Date.now() taken
 * by the caller just before writing). The band counts seconds since the Unix epoch plus a
 * sub-second count in 1/32768 s.
 *
 * The default opcode (10) is given the nearest whole second followed by zeros, so the band's
 * clock can be up to half a second off: that is the only shape shown accepted by real bands
 * (NOOP on a WHOOP 5.0, a capture of the official app on a WHOOP 4.0). One description lists
 * a sub-second count in the two bytes after the seconds; nothing shows a band taking one, so
 * it is not sent. The 'new' opcode (146) carries seconds and sub-seconds as its layout says.
 * Refuses times outside 2023-11-14..2100 so a broken phone clock can never be written to the band.
 */
export function setClock(generation: WhoopGeneration, seq: number, unixMs: number, options: ClockOptions = {}): BuiltCommand {
  const modern = options.variant === 'new'
  const cmd = modern ? Cmd.SET_CLOCK_NEW : Cmd.SET_CLOCK
  if (!Number.isFinite(unixMs)) throw new CommandRefusedError(generation, cmd, 'clock value is not a finite number')
  const seconds = modern ? Math.floor(unixMs / 1000) : Math.round(unixMs / 1000)
  if (seconds < MIN_PLAUSIBLE_UNIX || seconds >= MAX_PLAUSIBLE_UNIX) {
    throw new CommandRefusedError(generation, cmd, 'clock value is outside 2023-11-14..2100')
  }
  const time = [seconds & 0xff, (seconds >>> 8) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 24) & 0xff]
  if (!modern) return buildCommand(generation, cmd, seq, [...time, 0, 0, 0, 0], { pad: !shortForm(generation, options) })
  const millis = unixMs - seconds * 1000
  const subsec = Math.min(SUBSEC_PER_SECOND - 1, Math.max(0, Math.round((millis * SUBSEC_PER_SECOND) / 1000)))
  return buildCommand(generation, cmd, seq, [0x01, ...time, subsec & 0xff, subsec >>> 8])
}

/** Asks for the battery level over the custom service. */
export function getBatteryLevel(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.GET_BATTERY_LEVEL, seq, [0x00])
}

/** Asks how much history the band holds and how far behind the reader is. */
export function getDataRange(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.GET_DATA_RANGE, seq, [0x00])
}

/** Asks the band to start (or continue) sending stored history from its trim position. */
export function startHistory(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.SEND_HISTORICAL_DATA, seq, [0x00])
}

/**
 * Acknowledges one history batch. `end` is the parsed HISTORY_END metadata (parse.ts); its
 * 8-byte token is copied unchanged, never rebuilt from numbers. Only call this after the
 * batch's raw frames are safely stored: the band may discard everything up to the token.
 */
export function ackHistory(generation: WhoopGeneration, seq: number, end: { token: Uint8Array }): BuiltCommand {
  const token = end.token
  const problem = token instanceof Uint8Array ? endTokenProblem(token) : 'missing end-of-batch token'
  if (problem) throw new CommandRefusedError(generation, Cmd.HISTORICAL_DATA_RESULT, problem)
  const body = new Uint8Array(9)
  body[0] = 0x01
  body.set(token, 1)
  return buildCommand(generation, Cmd.HISTORICAL_DATA_RESULT, seq, body)
}

/** Stops a running history transfer. It does not trim anything. */
export function abortHistory(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.ABORT_HISTORICAL_TRANSMITS, seq, [0x00])
}

/** Starts or stops the band's own 1 Hz live heart-rate packets (type 40) on the data characteristic. */
export function setRealtimeHr(generation: WhoopGeneration, seq: number, on: boolean): BuiltCommand {
  return buildCommand(generation, Cmd.TOGGLE_REALTIME_HR, seq, [on ? 0x01 : 0x00])
}

/**
 * WHOOP 4.0 only: asks for the name the band advertises (GET_ADVERTISING_NAME_HARVARD, 76).
 * On a WHOOP 5.0 the request (141) is refused: one project reports that it reboots the band
 * (PROTOCOL.md 3.2), so it throws CommandRefusedError there.
 */
export function getAdvertisingName(generation: WhoopGeneration, seq: number): BuiltCommand {
  return generation === 'whoop5'
    ? buildCommand(generation, Cmd.GET_ADVERTISING_NAME, seq, [0x01])
    : buildCommand(generation, Cmd.GET_ADVERTISING_NAME_HARVARD, seq, [0x00])
}

/**
 * WHOOP 5.0 only: stores a one-shot alarm in slot 1 for `unixSeconds`, the absolute UTC unix
 * second of the local wake instant (2026-12-20 06:30 at UTC-7 is 13:30:00Z, 1797773400). The
 * record is the official app's wake pattern with sub-seconds 00 00 (PROTOCOL.md 3.11), buzzing
 * for up to `seconds` (120, or 30 as in the official app's record) unless a double tap on the
 * band stops it. The band refuses a time not later than its own clock; the caller checks the
 * time is ahead. Throws CommandRefusedError for a WHOOP 4.0, for a time that is not a whole,
 * plausible second, and for any other duration.
 */
export function armAlarm(generation: WhoopGeneration, seq: number, unixSeconds: number, seconds: number = ALARM_BUZZ_SECONDS): BuiltCommand {
  if (!Number.isInteger(unixSeconds)) throw new CommandRefusedError(generation, Cmd.SET_ALARM_TIME, 'wake time must be a whole unix second')
  if (unixSeconds < MIN_PLAUSIBLE_UNIX || unixSeconds >= MAX_PLAUSIBLE_UNIX) {
    throw new CommandRefusedError(generation, Cmd.SET_ALARM_TIME, 'wake time is outside 2023-11-14..2100')
  }
  if (!ALARM_DURATIONS.includes(seconds)) throw new CommandRefusedError(generation, Cmd.SET_ALARM_TIME, 'the buzz lasts 120 or 30 seconds, nothing else')
  const time = [unixSeconds & 0xff, (unixSeconds >>> 8) & 0xff, (unixSeconds >>> 16) & 0xff, (unixSeconds >>> 24) & 0xff]
  return buildCommand(generation, Cmd.SET_ALARM_TIME, seq, [...ALARM_RECORD_HEAD, ...time, ...alarmRecordTail(seconds)])
}

/** WHOOP 5.0 only: asks what alarm slot 1 holds (GET_ALARM_TIME, body 04 01). Reads only. */
export function readAlarm(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.GET_ALARM_TIME, seq, READ_ALARM_BODY)
}

/**
 * WHOOP 5.0 only: deletes the alarm in slot 1 (DISABLE_ALARM, body 02 01). It does not stop a
 * buzz that is already running: a double tap on the band does.
 */
export function clearAlarm(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.DISABLE_ALARM, seq, CLEAR_ALARM_BODY)
}

/**
 * WHOOP 5.0 only: one short buzz (RUN_HAPTIC_PATTERN_MAVERICK, 19). On a WHOOP 4.0 opcode 19
 * is a sensor stream, so it throws CommandRefusedError there. Stores nothing.
 */
export function testBuzz(generation: WhoopGeneration, seq: number): BuiltCommand {
  return buildCommand(generation, Cmd.RUN_HAPTIC_PATTERN_MAVERICK, seq, TEST_BUZZ_BODY)
}
