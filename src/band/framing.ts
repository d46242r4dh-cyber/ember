/**
 * The two WHOOP envelopes: building a frame from fields, and cutting a notification stream
 * back into checksum-verified frames. Bytes in, bytes out; nothing here touches Bluetooth.
 *
 * WHOOP 4.0 ("whoop4"):
 *   [0]      0xAA
 *   [1..2]   length u16 LE = inner length + 4
 *   [3]      CRC-8 over bytes 1..2
 *   [4..]    inner packet: [type][seq][cmd][body...]
 *   [last 4] CRC-32 LE over the inner packet            (frame length = length field + 4)
 *
 * WHOOP 5.0 / MG ("whoop5"):
 *   [0]      0xAA
 *   [1]      0x01 format
 *   [2..3]   declared u16 LE = padded inner length + 4
 *   [4..5]   destination, source: 00 01 on what the host writes, 01 00 on what the band sends
 *   [6..7]   CRC-16/MODBUS LE over bytes 0..5
 *   [8..]    inner packet, zero-padded to a multiple of 4
 *   [last 4] CRC-32 LE over the padded inner packet     (frame length = declared + 8)
 *
 * The inner packet is the same on both generations, so everything in parse.ts works on
 * inner offsets. A notification is not a frame: one frame can span many notifications and one
 * notification can hold the end of one frame and the start of the next.
 */
import type { WhoopGeneration } from './constants'
import { crc16Modbus, crc32, crc8 } from './crc'

/** Start-of-frame byte of both generations. */
export const SOF = 0xaa
/** Format byte (byte 1) of the only WHOOP 5.0 envelope this module understands. */
export const GEN5_FORMAT = 0x01

/** Envelope bytes in front of the inner packet. */
export const HEADER_LENGTH: Readonly<Record<WhoopGeneration, number>> = { whoop4: 4, whoop5: 8 }

/**
 * Largest frame the deframer will wait for. The largest frames seen in the sources are 2140
 * bytes (WHOOP 5.0 raw optical record) and 1928 bytes (WHOOP 4.0 IMU record); OpenStrap caps
 * both at 4096, the research reassembler caps WHOOP 5.0 at 8192. A header that claims more
 * is treated as garbage.
 */
export const MAX_FRAME_BYTES: Readonly<Record<WhoopGeneration, number>> = { whoop4: 4096, whoop5: 8192 }

/** Smallest complete frame: three inner bytes on WHOOP 4.0, one padded inner word on WHOOP 5.0. */
export const MIN_FRAME_BYTES: Readonly<Record<WhoopGeneration, number>> = { whoop4: 11, whoop5: 16 }

/** Which way a WHOOP 5.0 frame travels, read from header bytes 4..5. WHOOP 4.0 frames carry no marker. */
export type FrameDirection = 'toBand' | 'fromBand' | 'unknown'

/** The fields every command-style inner packet starts with. */
export interface FrameFields {
  /** Packet type, inner byte 0 (35 = COMMAND). */
  type: number
  /** Sequence number, inner byte 1, 0..255. */
  seq: number
  /** Command opcode, inner byte 2. */
  cmd: number
  /** Body after the opcode. */
  data?: Uint8Array | readonly number[]
}

export interface EncodeOptions {
  /** WHOOP 5.0 header bytes 4..5. Defaults to 'toBand' (00 01); 'fromBand' (01 00) is for simulators and tests. */
  direction?: Exclude<FrameDirection, 'unknown'>
  /**
   * WHOOP 4.0 only: zero-pad the inner packet to a multiple of 4, as the official app does
   * (default true). WHOOP 5.0 frames are always padded. See PROTOCOL.md 2.1 for the evidence.
   */
  pad?: boolean
}

/** One complete, checksum-verified frame. */
export interface Frame {
  generation: WhoopGeneration
  /** The whole frame exactly as it was on the wire, envelope included. This is what to store. */
  bytes: Uint8Array
  /** The inner packet (a view into `bytes`): type, seq, cmd, body and any zero padding. */
  inner: Uint8Array
  /** Inner byte 0. */
  type: number
  /** Inner byte 1. */
  seq: number
  /** Inner byte 2: opcode, record version, metadata type or low byte of the event id, depending on `type`. */
  cmd: number
  /** Inner bytes from 3 on (a view into `bytes`). Includes the envelope's zero padding. */
  data: Uint8Array
  /** WHOOP 5.0: from header bytes 4..5. WHOOP 4.0: always 'unknown'. Never used to accept or reject a frame. */
  direction: FrameDirection
}

/** Something the deframer had to skip. None of these throw; they are returned beside the frames. */
export interface FrameProblem {
  /**
   * garbage        : bytes that are not part of any frame were discarded (also the tail of a frame whose check failed)
   * crc32          : a frame with a valid header failed its body checksum; its bytes were not delivered
   * unknown-format : WHOOP 5.0 header with a valid CRC-16 but a format byte other than 1; not decoded
   * timeout        : an unfinished frame was abandoned because the stream paused longer than partialTimeoutMs;
   *                  the search restarts one byte later and what is then skipped is also reported as garbage
   */
  reason: 'garbage' | 'crc32' | 'unknown-format' | 'timeout'
  /** Position in the stream (bytes pushed since construction or reset) where the trouble starts. */
  offset: number
  /** Bytes discarded (garbage), bytes that were waiting (timeout) or the length the frame claimed (crc32, unknown-format). */
  length: number
  /** Up to 32 leading bytes, for the log. */
  head: Uint8Array
  /** crc32 only: checksum stored in the frame. */
  stored?: number
  /** crc32 only: checksum computed over the received bytes. */
  computed?: number
  /** crc32 only: packet type the failed frame claimed (47 = a history record was lost). */
  type?: number
}

export interface DeframeResult {
  frames: Frame[]
  problems: FrameProblem[]
}

/** Running totals of one Deframer, for diagnostics screens and tests. */
export interface DeframerStats {
  /** Bytes pushed in. */
  bytesIn: number
  /** Frames delivered. */
  frames: number
  /** Start-of-frame candidates rejected (bad header or bad body checksum). Matches "resyncs" in the research vectors. */
  resyncs: number
  /** Frames with a valid header whose CRC-32 failed. */
  crcFailures: number
  /** Bytes thrown away. */
  droppedBytes: number
  /** Unfinished frames abandoned by the timeout. */
  timeouts: number
}

export interface DeframerOptions {
  /** Upper bound on one frame; defaults to MAX_FRAME_BYTES for the generation. */
  maxFrameBytes?: number
  /**
   * When set, and push() is given clock readings, an unfinished frame is abandoned if more
   * than this many milliseconds passed since the previous push. Without it a frame cut short
   * by a lost notification blocks the stream until enough later bytes arrive to fail its checksum.
   */
  partialTimeoutMs?: number
}

const PROBLEM_HEAD_BYTES = 32

function isByte(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xff
}

function toBytes(data: Uint8Array | readonly number[] | undefined): Uint8Array {
  if (data === undefined) return new Uint8Array(0)
  if (data instanceof Uint8Array) return data
  for (const value of data) if (!isByte(value)) throw new RangeError('encodeFrame: data holds a value that is not a byte')
  return Uint8Array.from(data)
}

/**
 * Wraps an already built inner packet in the envelope of a generation. Used by encodeFrame and
 * by tests and simulators that need frames whose inner packet is not [type][seq][cmd][body].
 */
export function wrapInner(generation: WhoopGeneration, inner: Uint8Array, options: EncodeOptions = {}): Uint8Array {
  const pad = generation === 'whoop5' || options.pad !== false
  const innerLength = pad ? Math.ceil(inner.length / 4) * 4 : inner.length
  const header = HEADER_LENGTH[generation]
  const total = header + innerLength + 4
  if (inner.length < 3) throw new RangeError('wrapInner: an inner packet needs at least type, seq and cmd')
  if (total > MAX_FRAME_BYTES[generation]) throw new RangeError(`wrapInner: frame of ${total} bytes is too long`)
  const out = new Uint8Array(total)
  out[0] = SOF
  if (generation === 'whoop4') {
    const length = innerLength + 4
    out[1] = length & 0xff
    out[2] = (length >>> 8) & 0xff
    out[3] = crc8(out, 1, 3)
  } else {
    const declared = innerLength + 4
    const fromBand = options.direction === 'fromBand'
    out[1] = GEN5_FORMAT
    out[2] = declared & 0xff
    out[3] = (declared >>> 8) & 0xff
    out[4] = fromBand ? 0x01 : 0x00
    out[5] = fromBand ? 0x00 : 0x01
    const check = crc16Modbus(out, 0, 6)
    out[6] = check & 0xff
    out[7] = (check >>> 8) & 0xff
  }
  out.set(inner, header)
  const sum = crc32(out, header, header + innerLength)
  const at = header + innerLength
  out[at] = sum & 0xff
  out[at + 1] = (sum >>> 8) & 0xff
  out[at + 2] = (sum >>> 16) & 0xff
  out[at + 3] = (sum >>> 24) & 0xff
  return out
}

/** Builds one complete frame for a generation from packet type, sequence number, opcode and body. */
export function encodeFrame(generation: WhoopGeneration, fields: FrameFields, options: EncodeOptions = {}): Uint8Array {
  if (!isByte(fields.type) || !isByte(fields.seq) || !isByte(fields.cmd)) {
    throw new RangeError('encodeFrame: type, seq and cmd must be whole numbers from 0 to 255')
  }
  const data = toBytes(fields.data)
  const inner = new Uint8Array(3 + data.length)
  inner[0] = fields.type
  inner[1] = fields.seq
  inner[2] = fields.cmd
  inner.set(data, 3)
  return wrapInner(generation, inner, options)
}

function u16At(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
}

function u32At(bytes: Uint8Array, at: number): number {
  return (u16At(bytes, at) | (u16At(bytes, at + 2) << 16)) >>> 0
}

interface HeaderCheck {
  /** 'ok' with the total frame length, 'bad' for not-a-header, 'format' for a valid WHOOP 5.0 header of another format. */
  verdict: 'ok' | 'bad' | 'format'
  total: number
}

/** Checks the envelope header that starts at `at`. Needs HEADER_LENGTH bytes to be present. */
function checkHeader(generation: WhoopGeneration, bytes: Uint8Array, at: number, maxFrameBytes: number): HeaderCheck {
  if (bytes[at] !== SOF) return { verdict: 'bad', total: 0 }
  if (generation === 'whoop4') {
    const length = u16At(bytes, at + 1)
    const total = length + 4
    if (crc8(bytes, at + 1, at + 3) !== bytes[at + 3]) return { verdict: 'bad', total }
    if (total < MIN_FRAME_BYTES.whoop4 || total > maxFrameBytes) return { verdict: 'bad', total }
    return { verdict: 'ok', total }
  }
  const declared = u16At(bytes, at + 2)
  const total = declared + 8
  if (crc16Modbus(bytes, at, at + 6) !== u16At(bytes, at + 6)) return { verdict: 'bad', total }
  if (bytes[at + 1] !== GEN5_FORMAT) return { verdict: 'format', total }
  if (total < MIN_FRAME_BYTES.whoop5 || total > maxFrameBytes) return { verdict: 'bad', total }
  return { verdict: 'ok', total }
}

function directionOf(generation: WhoopGeneration, bytes: Uint8Array): FrameDirection {
  if (generation !== 'whoop5') return 'unknown'
  if (bytes[4] === 0x00 && bytes[5] === 0x01) return 'toBand'
  if (bytes[4] === 0x01 && bytes[5] === 0x00) return 'fromBand'
  return 'unknown'
}

/** Builds the Frame object for bytes that already passed both checks. `bytes` must be owned by the frame. */
function frameOf(generation: WhoopGeneration, bytes: Uint8Array): Frame {
  const header = HEADER_LENGTH[generation]
  const inner = bytes.subarray(header, bytes.length - 4)
  return {
    generation,
    bytes,
    inner,
    type: inner[0] ?? 0,
    seq: inner[1] ?? 0,
    cmd: inner[2] ?? 0,
    data: inner.subarray(3),
    direction: directionOf(generation, bytes),
  }
}

/** Result of checking one buffer that should hold exactly one frame. */
export type DecodeResult = { ok: true; frame: Frame } | { ok: false; reason: string }

/**
 * Checks a buffer that should be exactly one frame of the given generation and returns it.
 * Returns a reason instead of throwing when the start byte, length, header check or body check is wrong.
 */
export function decodeFrame(generation: WhoopGeneration, bytes: Uint8Array): DecodeResult {
  const header = HEADER_LENGTH[generation]
  if (bytes.length < MIN_FRAME_BYTES[generation]) return { ok: false, reason: `too short (${bytes.length} bytes)` }
  if (bytes[0] !== SOF) return { ok: false, reason: 'does not start with 0xAA' }
  const check = checkHeader(generation, bytes, 0, Math.max(MAX_FRAME_BYTES[generation], bytes.length))
  if (check.verdict === 'format') return { ok: false, reason: `unknown format byte ${bytes[1] ?? 0}` }
  if (check.verdict === 'bad') return { ok: false, reason: 'header checksum or length field is wrong' }
  if (check.total !== bytes.length) {
    return { ok: false, reason: `length field says ${check.total} bytes, buffer has ${bytes.length}` }
  }
  const stored = u32At(bytes, bytes.length - 4)
  const computed = crc32(bytes, header, bytes.length - 4)
  if (stored !== computed) return { ok: false, reason: 'body checksum (CRC-32) is wrong' }
  return { ok: true, frame: frameOf(generation, bytes.slice()) }
}

/**
 * Tells which generation's envelope a complete frame uses by trying both header checks
 * (WHOOP 5.0 first: its 16-bit check is the stronger one). Returns null when neither fits.
 * This is for labelling stored bytes; a live connection knows its generation from the GATT service.
 */
export function detectGeneration(bytes: Uint8Array): WhoopGeneration | null {
  if (bytes.length >= MIN_FRAME_BYTES.whoop5 && decodeFrame('whoop5', bytes).ok) return 'whoop5'
  if (bytes.length >= MIN_FRAME_BYTES.whoop4 && decodeFrame('whoop4', bytes).ok) return 'whoop4'
  return null
}

/**
 * Streaming reassembler for one notification stream. Use one instance per characteristic
 * (a frame never continues on another characteristic) and call reset() on every reconnect.
 *
 * Rules, all taken from how the working clients reassemble:
 *  - bytes in front of a start byte are dropped;
 *  - the header check must pass before the length field is trusted;
 *  - a frame is delivered only when its CRC-32 matches;
 *  - after any failed check exactly one byte is skipped and the search restarts, so a frame
 *    that begins inside a damaged one is still found (never skip by the damaged frame's length).
 */
export class Deframer {
  readonly generation: WhoopGeneration
  readonly stats: DeframerStats = { bytesIn: 0, frames: 0, resyncs: 0, crcFailures: 0, droppedBytes: 0, timeouts: 0 }
  private readonly maxFrameBytes: number
  private readonly partialTimeoutMs: number
  private buffer = new Uint8Array(1024)
  private start = 0
  private end = 0
  /** Stream offset of buffer[start]. */
  private offset = 0
  private lastPushMs: number | undefined

  constructor(generation: WhoopGeneration, options: DeframerOptions = {}) {
    this.generation = generation
    const max = options.maxFrameBytes
    this.maxFrameBytes =
      max !== undefined && Number.isFinite(max) && max >= MIN_FRAME_BYTES[generation]
        ? Math.min(Math.trunc(max), 0xffff + 8)
        : MAX_FRAME_BYTES[generation]
    const timeout = options.partialTimeoutMs
    this.partialTimeoutMs = timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout : 0
  }

  /** Bytes held back because they are the start of a frame that is not complete yet. */
  get pendingBytes(): number {
    return this.end - this.start
  }

  /** Forgets any unfinished frame. Call on disconnect; totals in `stats` are kept. */
  reset(): void {
    this.start = 0
    this.end = 0
    this.offset = 0
    this.lastPushMs = undefined
  }

  /**
   * Feeds one notification (any size, including empty) and returns the frames it completed
   * plus anything that had to be skipped. `nowMs` is only used for the optional partial-frame timeout.
   */
  push(chunk: Uint8Array, nowMs?: number): DeframeResult {
    const frames: Frame[] = []
    const problems: FrameProblem[] = []
    const garbage = { offset: 0, length: 0, head: [] as number[] }
    const flushGarbage = () => {
      if (garbage.length === 0) return
      problems.push({ reason: 'garbage', offset: garbage.offset, length: garbage.length, head: Uint8Array.from(garbage.head) })
      garbage.length = 0
      garbage.head = []
    }
    const drop = (count: number) => {
      if (count <= 0) return
      if (garbage.length === 0) garbage.offset = this.offset
      for (let i = 0; i < count && garbage.head.length < PROBLEM_HEAD_BYTES; i++) {
        garbage.head.push(this.buffer[this.start + i] ?? 0)
      }
      garbage.length += count
      this.stats.droppedBytes += count
      this.start += count
      this.offset += count
    }

    if (
      this.partialTimeoutMs > 0 &&
      nowMs !== undefined &&
      this.lastPushMs !== undefined &&
      this.pendingBytes > 0 &&
      nowMs - this.lastPushMs > this.partialTimeoutMs
    ) {
      // Abandon the unfinished frame but keep what follows its first byte: when the "frame" was
      // really garbage that happened to pass the header check, a real frame may start inside it.
      const pending = this.pendingBytes
      problems.push({
        reason: 'timeout',
        offset: this.offset,
        length: pending,
        head: this.buffer.slice(this.start, this.start + Math.min(pending, PROBLEM_HEAD_BYTES)),
      })
      this.stats.timeouts += 1
      this.stats.resyncs += 1
      drop(1)
    }
    if (nowMs !== undefined) this.lastPushMs = nowMs

    this.append(chunk)
    this.stats.bytesIn += chunk.length
    const header = HEADER_LENGTH[this.generation]

    for (;;) {
      const sof = this.buffer.indexOf(SOF, this.start)
      if (sof < 0 || sof >= this.end) {
        drop(this.end - this.start)
        break
      }
      drop(sof - this.start)
      const available = this.end - this.start
      if (available < header) break
      const check = checkHeader(this.generation, this.buffer, this.start, this.maxFrameBytes)
      if (check.verdict !== 'ok') {
        if (check.verdict === 'format') {
          flushGarbage()
          problems.push({
            reason: 'unknown-format',
            offset: this.offset,
            length: check.total,
            head: this.buffer.slice(this.start, this.start + Math.min(available, PROBLEM_HEAD_BYTES)),
          })
        }
        this.stats.resyncs += 1
        drop(1)
        continue
      }
      if (available < check.total) break
      const bodyEnd = this.start + check.total - 4
      const stored = u32At(this.buffer, bodyEnd)
      const computed = crc32(this.buffer, this.start + header, bodyEnd)
      if (stored !== computed) {
        flushGarbage()
        problems.push({
          reason: 'crc32',
          offset: this.offset,
          length: check.total,
          head: this.buffer.slice(this.start, this.start + Math.min(check.total, PROBLEM_HEAD_BYTES)),
          stored,
          computed,
          type: this.buffer[this.start + header] ?? 0,
        })
        this.stats.crcFailures += 1
        this.stats.resyncs += 1
        drop(1)
        continue
      }
      flushGarbage()
      frames.push(frameOf(this.generation, this.buffer.slice(this.start, this.start + check.total)))
      this.stats.frames += 1
      this.start += check.total
      this.offset += check.total
    }
    flushGarbage()
    if (this.start === this.end) {
      this.start = 0
      this.end = 0
    }
    return { frames, problems }
  }

  /** Appends to the internal buffer, sliding the unread part to the front or growing when needed. */
  private append(chunk: Uint8Array): void {
    if (chunk.length === 0) return
    const pending = this.end - this.start
    if (this.end + chunk.length > this.buffer.length) {
      const needed = pending + chunk.length
      if (needed <= this.buffer.length) {
        this.buffer.copyWithin(0, this.start, this.end)
      } else {
        let size = this.buffer.length
        while (size < needed) size *= 2
        const grown = new Uint8Array(size)
        grown.set(this.buffer.subarray(this.start, this.end))
        this.buffer = grown
      }
      this.start = 0
      this.end = pending
    }
    this.buffer.set(chunk, this.end)
    this.end += chunk.length
  }
}

/**
 * Splits a buffer that holds whole frames back to back (for example a stored RawChunk) into
 * frames. Convenience over Deframer for data that is already complete.
 */
export function splitFrames(generation: WhoopGeneration, bytes: Uint8Array): DeframeResult {
  const deframer = new Deframer(generation)
  const result = deframer.push(bytes)
  if (deframer.pendingBytes > 0) {
    result.problems.push({
      reason: 'garbage',
      offset: bytes.length - deframer.pendingBytes,
      length: deframer.pendingBytes,
      head: bytes.slice(bytes.length - deframer.pendingBytes, bytes.length - deframer.pendingBytes + PROBLEM_HEAD_BYTES),
    })
  }
  return result
}
