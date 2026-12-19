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

function checkClockBody(secondsAt: number, length: number): (data: Uint8Array) => string | null {
  return (data) => {
    if (data.length !== length) return `body must be ${length} bytes`
    const seconds = u32le(data, secondsAt)
    if (seconds < MIN_PLAUSIBLE_UNIX || seconds >= MAX_PLAUSIBLE_UNIX) return 'clock value is outside 2023-11-14..2100'
    if (u16le(data, secondsAt + 4) >= SUBSEC_PER_SECOND) return 'sub-second field must be below 32768'
    return null
  }
}

/**
 * Words a history acknowledgement must never carry. 0xFEFEFEFE (twice) is what the official
 * app's "erase device" sends with FORCE_TRIM, 0xFDFDFDFD resets the pointers, 0xFFFFFFFF is
 * the band's "no page" sentinel. A real end-of-batch token never contains them.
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
    body: '[unix seconds u32 LE][sub-seconds u16 LE, 1/32768 s][00 00]',
    check: checkClockBody(0, 8),
    reply: 'response',
  },
  {
    cmd: Cmd.GET_CLOCK,
    name: 'GET_CLOCK',
    generations: BOTH,
    effect: 'read',
    body: '[00]',
    check: exactly([0x00]),
    reply: 'response',
  },
  {
    cmd: Cmd.TOGGLE_GENERIC_HR_PROFILE,
    name: 'TOGGLE_GENERIC_HR_PROFILE',
    generations: BOTH,
    effect: 'persistent',
    body: '[01] enable or [00] disable the standard Heart Rate service broadcast (0x2A37); the band remembers it',
    check: exactly([0x00], [0x01]),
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
    cmd: Cmd.GET_ADVERTISING_NAME,
    name: 'GET_ADVERTISING_NAME',
    generations: ['whoop5'],
    effect: 'read',
    body: '[01]',
    check: exactly([0x01]),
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
    check: (data) => (data[0] !== 0x01 ? 'first byte must be 01' : checkClockBody(1, 7)(data)),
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
]

export interface DoNotSendEntry {
  /** Opcode, or null when no source publishes one (the row is then a reminder, and every unknown opcode is refused anyway). */
  cmd: number | null
  name: string
  /** Why writing it would hurt. */
  reason: string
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
  { cmd: Cmd.SET_ALARM_TIME, name: 'SET_ALARM_TIME', reason: 'stores an alarm on the band' },
  { cmd: Cmd.RUN_ALARM, name: 'RUN_ALARM', reason: 'fires the alarm and clears the stored alarm record' },
  { cmd: Cmd.DISABLE_ALARM, name: 'DISABLE_ALARM', reason: 'deletes stored alarms' },
  { cmd: Cmd.RUN_HAPTICS_PATTERN, name: 'RUN_HAPTICS_PATTERN', reason: 'buzzes the band; not needed to read data' },
  { cmd: Cmd.RUN_HAPTIC_PATTERN_MAVERICK, name: 'RUN_HAPTIC_PATTERN_MAVERICK', reason: 'buzzes the band; not needed to read data' },
  { cmd: Cmd.SELECT_WRIST, name: 'SELECT_WRIST', reason: 'stored wrist setting' },
  { cmd: Cmd.ENTER_HIGH_FREQ_SYNC, name: 'ENTER_HIGH_FREQ_SYNC', reason: 'one project saw history stop arriving after sending it' },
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

/** The sequence number to use after `seq`: plus one, wrapping from 255 to 0, as every source does. */
export function nextSeq(seq: number): number {
  return Number.isInteger(seq) ? (seq + 1) & 0xff : 0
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
): BuiltCommand {
  if (generation !== 'whoop4' && generation !== 'whoop5') {
    throw new CommandRefusedError(generation, cmd, 'unknown generation')
  }
  const banned = DO_NOT_SEND.find((entry) => entry.cmd === cmd)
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
  const bytes = encodeFrame(generation, { type: PacketType.COMMAND, seq, cmd, data: body })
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
}

/** Asks the band for its clock. */
export function getClock(generation: WhoopGeneration, seq: number, options: ClockOptions = {}): BuiltCommand {
  return options.variant === 'new'
    ? buildCommand(generation, Cmd.GET_CLOCK_NEW, seq, [0x01])
    : buildCommand(generation, Cmd.GET_CLOCK, seq, [0x00])
}

/**
 * Sets the band's clock to `unixMs` (milliseconds since 1970-01-01 UTC, i.e. Date.now() taken
 * by the caller just before writing). The band counts seconds since the Unix epoch plus a
 * sub-second count in 1/32768 s. Refuses times outside 2023-11-14..2100 so a broken phone
 * clock can never be written to the band.
 */
export function setClock(generation: WhoopGeneration, seq: number, unixMs: number, options: ClockOptions = {}): BuiltCommand {
  const cmd = options.variant === 'new' ? Cmd.SET_CLOCK_NEW : Cmd.SET_CLOCK
  if (!Number.isFinite(unixMs)) throw new CommandRefusedError(generation, cmd, 'clock value is not a finite number')
  // WHOOP 4.0: three projects send three different bytes after the seconds (five zeros, a
  // sub-second count, a single 01). Only the all-zero form is shown acknowledged in a capture
  // from a real band, so the WHOOP 4.0 clock is set to the nearest whole second with zeros after it.
  const wholeSecondsOnly = generation === 'whoop4'
  const seconds = wholeSecondsOnly ? Math.round(unixMs / 1000) : Math.floor(unixMs / 1000)
  if (seconds < MIN_PLAUSIBLE_UNIX || seconds >= MAX_PLAUSIBLE_UNIX) {
    throw new CommandRefusedError(generation, cmd, 'clock value is outside 2023-11-14..2100')
  }
  const millis = wholeSecondsOnly ? 0 : unixMs - seconds * 1000
  const subsec = Math.min(SUBSEC_PER_SECOND - 1, Math.max(0, Math.round((millis * SUBSEC_PER_SECOND) / 1000)))
  const time = [seconds & 0xff, (seconds >>> 8) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 24) & 0xff, subsec & 0xff, subsec >>> 8]
  return options.variant === 'new'
    ? buildCommand(generation, cmd, seq, [0x01, ...time])
    : buildCommand(generation, cmd, seq, [...time, 0x00, 0x00])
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
 * Switches the standard Heart Rate service broadcast (0x2A37) on or off. The band remembers
 * this across connections and reboots, so only send it when the person asks for it.
 * Shown working in official-app captures of a WHOOP 4.0; listed as supported but not
 * demonstrated on a WHOOP 5.0 (see PROTOCOL.md 3.9).
 */
export function setHrBroadcast(generation: WhoopGeneration, seq: number, on: boolean): BuiltCommand {
  return buildCommand(generation, Cmd.TOGGLE_GENERIC_HR_PROFILE, seq, [on ? 0x01 : 0x00])
}

/** Asks for the name the band advertises (the owner may have renamed it). */
export function getAdvertisingName(generation: WhoopGeneration, seq: number): BuiltCommand {
  return generation === 'whoop5'
    ? buildCommand(generation, Cmd.GET_ADVERTISING_NAME, seq, [0x01])
    : buildCommand(generation, Cmd.GET_ADVERTISING_NAME_HARVARD, seq, [0x00])
}
