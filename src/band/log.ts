/**
 * Diagnostics log of everything said to and by a band: a ring buffer of the last 2,000
 * entries, kept in memory and mirrored to the kv table in batches so that it survives a
 * reload. exportLog() turns it into one block of text the person can copy or share to get help.
 *
 * Privacy: the log holds what the band sent and nothing about the person. The body of a hello
 * reply (serial number and device key material, PROTOCOL.md 6.6) is never kept.
 */
import { getKv, setKv } from '@/lib/settings'
import type { BandGeneration } from '@/lib/types'
import { bytesToHex } from './bytes'
import { Cmd, PacketType } from './constants'
import { describeFrame } from './describe'
import { HEADER_LENGTH, decodeFrame, detectGeneration } from './framing'

/** 'tx' = written to the band, 'rx' = received, 'state' = a state change of the client, 'note' = anything else worth knowing. */
export type LogDirection = 'tx' | 'rx' | 'state' | 'note'

export interface LogEntry {
  /** Epoch ms. */
  t: number
  dir: LogDirection
  /** Characteristic role, or '' for states and notes. */
  role: string
  /** Bytes on the wire. */
  len: number
  /** The bytes in hex. Empty for states and notes; shortened only for a hello reply and for summarised history batches. */
  hex: string
  /** The describeFrame line, or the message. */
  text: string
}

/** What the export says about the device and the app. */
export interface LogContext {
  deviceName?: string
  generation?: BandGeneration
  firmware?: string
  model?: string
}

/** Where the mirror is kept; the kv table in the app, a plain object in tests. */
export interface LogStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface BandLogOptions {
  capacity?: number
  /** Mirror to storage. Off for throwaway logs in tests. */
  persist?: boolean
  storage?: LogStorage
  /** How long new entries may wait before they are written to storage. */
  flushDelayMs?: number
}

export const LOG_CAPACITY = 2000
const SEGMENT_ENTRIES = 250
const KEY_PREFIX = 'band:log:'
const CONTEXT_KEY = 'band:log:context'
const FLUSH_AFTER_ENTRIES = 100

interface StoredSegment {
  id: number
  entries: LogEntry[]
}

const kvStorage: LogStorage = {
  get: (key) => getKv<unknown>(key, undefined),
  set: (key, value) => setKv(key, value),
}

function isEntry(value: unknown): value is LogEntry {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Partial<LogEntry>
  return typeof e.t === 'number' && Number.isFinite(e.t) && typeof e.dir === 'string' && typeof e.text === 'string' && typeof e.hex === 'string'
}

function isSegment(value: unknown): value is StoredSegment {
  if (typeof value !== 'object' || value === null) return false
  const s = value as Partial<StoredSegment>
  return typeof s.id === 'number' && Number.isInteger(s.id) && s.id >= 0 && Array.isArray(s.entries)
}

/**
 * Hex of a frame for the log. A hello reply is cut after its result byte: what follows is the
 * serial number and device key material, which must not end up in a shared export.
 */
export function loggableHex(bytes: Uint8Array): { hex: string; withheld: number } {
  const generation = detectGeneration(bytes)
  if (generation) {
    const decoded = decodeFrame(generation, bytes)
    if (decoded.ok && decoded.frame.type === PacketType.COMMAND_RESPONSE && (decoded.frame.cmd === Cmd.GET_HELLO || decoded.frame.cmd === Cmd.GET_HELLO_HARVARD)) {
      const keep = Math.min(bytes.length, HEADER_LENGTH[generation] + 5)
      return { hex: bytesToHex(bytes.subarray(0, keep)), withheld: bytes.length - keep }
    }
  }
  return { hex: bytesToHex(bytes), withheld: 0 }
}

function stamp(t: number): string {
  const iso = Number.isFinite(t) ? new Date(t).toISOString() : ''
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 23)}` : '????-??-?? ??:??:??.???'
}

function environment(): { browser: string; platform: string; bluetooth: string } {
  const nav = typeof navigator === 'undefined' ? undefined : navigator
  return {
    browser: nav?.userAgent ?? 'unknown',
    platform: nav?.platform || 'unknown',
    bluetooth: nav && 'bluetooth' in nav && nav.bluetooth ? (typeof nav.bluetooth.getDevices === 'function' ? 'available, can list remembered devices' : 'available') : 'not available',
  }
}

/** The ring buffer. The app uses the shared `bandLog`; tests make their own. */
export class BandLog {
  private readonly capacity: number
  private readonly persist: boolean
  private readonly storage: LogStorage
  private readonly flushDelayMs: number
  private list: LogEntry[] = []
  /** Count of entries ever added; entry i of the lifetime lives in segment floor(i / 250). */
  private total = 0
  private dirty = new Set<number>()
  private pending = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private writing: Promise<void> = Promise.resolve()
  private loaded = false
  private context: LogContext = {}
  private listeners = new Set<() => void>()

  constructor(options: BandLogOptions = {}) {
    const capacity = options.capacity
    this.capacity = capacity !== undefined && Number.isInteger(capacity) && capacity > 0 ? capacity : LOG_CAPACITY
    this.persist = options.persist !== false
    this.storage = options.storage ?? kvStorage
    this.flushDelayMs = options.flushDelayMs ?? 2000
  }

  /** The entries, oldest first. The array is replaced, never changed in place. */
  entries(): readonly LogEntry[] {
    return this.list
  }

  /** Calls `listener` after every change; returns the unsubscribe function. For a diagnostics screen. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** What the export header says about the device. Merged into what is already known. */
  setContext(patch: LogContext): void {
    this.context = { ...this.context, ...patch }
    if (this.persist) void this.storage.set(CONTEXT_KEY, this.context).catch(() => undefined)
  }

  getContext(): LogContext {
    return this.context
  }

  private add(entry: LogEntry): void {
    const next = this.list.length >= this.capacity ? this.list.slice(this.list.length - this.capacity + 1) : this.list.slice()
    next.push(entry)
    this.list = next
    this.dirty.add(Math.floor(this.total / SEGMENT_ENTRIES))
    this.total += 1
    this.pending += 1
    for (const listener of [...this.listeners]) listener()
    if (!this.persist) return
    if (this.pending >= FLUSH_AFTER_ENTRIES) void this.flush()
    else if (this.timer === undefined) {
      this.timer = setTimeout(() => void this.flush(), this.flushDelayMs)
      // In Node (tests) a waiting flush must not keep the process alive.
      const handle = this.timer as { unref?: () => void }
      if (typeof handle.unref === 'function') handle.unref()
    }
  }

  /** Logs one frame (or any bytes) with its describeFrame line. `now` is epoch ms. */
  frame(dir: 'tx' | 'rx', role: string, bytes: Uint8Array, now: number): void {
    const { hex, withheld } = loggableHex(bytes)
    const line = describeFrame(bytes, { nowUnix: now / 1000 })
    const text = withheld > 0 ? `${line} [${withheld} bytes withheld: serial number and device key]` : line
    this.add({ t: now, dir, role, len: bytes.length, hex, text })
  }

  /**
   * Logs bytes that are not known to be whole frames (a notification the deframer could not
   * use). `limit` shortens the hex, for the one case where the bytes may hold a serial number.
   */
  raw(dir: 'tx' | 'rx', role: string, bytes: Uint8Array, now: number, text: string, limit?: number): void {
    const shown = limit !== undefined && limit < bytes.length ? bytes.subarray(0, Math.max(0, limit)) : bytes
    const cut = shown.length < bytes.length ? ` [${bytes.length - shown.length} bytes withheld]` : ''
    this.add({ t: now, dir, role, len: bytes.length, hex: bytesToHex(shown), text: text + cut })
  }

  /**
   * Logs a run of similar frames (a history batch, thinned-out live packets) as one entry:
   * the describeFrame summary and the hex of the first frame only. The raw frames of a history
   * batch are in the rawChunks table; printing each one would push the handshake out of the log.
   */
  summary(dir: 'tx' | 'rx', role: string, frames: readonly Uint8Array[], now: number, note = ''): void {
    const first = frames[0]
    if (!first) return
    let total = 0
    for (const frame of frames) total += frame.length
    const joined = new Uint8Array(total)
    let at = 0
    for (const frame of frames) {
      joined.set(frame, at)
      at += frame.length
    }
    const line = frames.length === 1 ? describeFrame(first, { nowUnix: now / 1000 }) : `${describeFrame(joined, { nowUnix: now / 1000 })} [hex of the first of ${frames.length} frames]`
    this.add({ t: now, dir, role, len: total, hex: loggableHex(first).hex, text: note ? `${line} ${note}` : line })
  }

  /** Logs a state change of the client. */
  state(text: string, now: number): void {
    this.add({ t: now, dir: 'state', role: '', len: 0, hex: '', text })
  }

  /** Logs anything else worth knowing when diagnosing remotely: a decision, a timeout, an error text. */
  note(text: string, now: number): void {
    this.add({ t: now, dir: 'note', role: '', len: 0, hex: '', text })
  }

  /** Reads back what an earlier page load stored. Safe to call more than once; later calls do nothing. */
  async load(): Promise<void> {
    if (this.loaded || !this.persist) return
    this.loaded = true
    try {
      const slots = Math.ceil(this.capacity / SEGMENT_ENTRIES) + 1
      const segments: StoredSegment[] = []
      for (let slot = 0; slot < slots; slot++) {
        const value = await this.storage.get(`${KEY_PREFIX}${slot}`)
        if (isSegment(value)) segments.push({ id: value.id, entries: value.entries.filter(isEntry) })
      }
      const context = await this.storage.get(CONTEXT_KEY)
      if (typeof context === 'object' && context !== null) this.context = { ...(context as LogContext), ...this.context }
      segments.sort((a, b) => a.id - b.id)
      const last = segments[segments.length - 1]
      if (!last) return
      const stored: LogEntry[] = []
      for (const segment of segments) stored.push(...segment.entries)
      // Entries added before load() finished come after the stored ones and start a fresh segment.
      const added = this.list
      this.list = [...stored, ...added].slice(-this.capacity)
      this.total = (last.id + 1) * SEGMENT_ENTRIES
      this.dirty = new Set()
      if (added.length > 0) {
        for (let i = 0; i < added.length; i++) this.dirty.add(Math.floor((this.total + i) / SEGMENT_ENTRIES))
        this.total += added.length
      }
      for (const listener of [...this.listeners]) listener()
    } catch {
      // A log that cannot be read back is not worth failing a connection for.
    }
  }

  /** Writes what changed since the last flush to storage. Resolves when it is stored. */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (!this.persist || this.dirty.size === 0) return this.writing
    const ids = [...this.dirty]
    this.dirty = new Set()
    this.pending = 0
    const slots = Math.ceil(this.capacity / SEGMENT_ENTRIES) + 1
    const firstKept = this.total - this.list.length
    const snapshot = this.list
    this.writing = this.writing.then(async () => {
      for (const id of ids) {
        const from = id * SEGMENT_ENTRIES - firstKept
        const entries = snapshot.slice(Math.max(0, from), Math.max(0, from + SEGMENT_ENTRIES))
        try {
          await this.storage.set(`${KEY_PREFIX}${id % slots}`, { id, entries } satisfies StoredSegment)
        } catch {
          // Storage full or closed: the log stays in memory.
        }
      }
    })
    return this.writing
  }

  /** Empties the log, in memory and in storage. */
  async clear(): Promise<void> {
    this.list = []
    this.dirty = new Set()
    this.pending = 0
    for (const listener of [...this.listeners]) listener()
    if (!this.persist) return
    const slots = Math.ceil(this.capacity / SEGMENT_ENTRIES) + 1
    await this.writing
    for (let slot = 0; slot < slots; slot++) {
      try {
        await this.storage.set(`${KEY_PREFIX}${slot}`, null)
      } catch {
        // Nothing to do.
      }
    }
  }

  /**
   * One block of text to copy or share: app version, browser and platform, the device's
   * advertised name, generation and firmware, then every state change and frame, oldest
   * first, times in UTC. `now` is epoch ms.
   */
  export(now: number): string {
    const env = environment()
    const version = import.meta.env?.VITE_APP_VERSION ?? 'unknown'
    const c = this.context
    const lines = [
      'Ember band diagnostics',
      `Exported: ${stamp(now)} UTC`,
      `App version: ${version}`,
      `Browser: ${env.browser}`,
      `Platform: ${env.platform}`,
      `Bluetooth: ${env.bluetooth}`,
      `Device name: ${c.deviceName ?? 'none yet'}`,
      `Generation: ${c.generation ?? 'unknown'}${c.model ? ` (model ${c.model})` : ''}`,
      `Firmware: ${c.firmware ?? 'unknown'}`,
      `Entries: ${this.list.length} of at most ${this.capacity}, oldest first. TX = written to the band, RX = received from it.`,
      'This log holds what the band sent and what Ember did. It holds no heart-rate history, no profile and no account data; the device name above contains the band serial number.',
      '----',
    ]
    for (const e of this.list) {
      if (e.dir === 'state') lines.push(`${stamp(e.t)} STATE ${e.text}`)
      else if (e.dir === 'note') lines.push(`${stamp(e.t)} NOTE  ${e.text}`)
      else lines.push(`${stamp(e.t)} ${e.dir === 'tx' ? 'TX' : 'RX'}    ${e.role} ${e.len} B ${e.hex} | ${e.text}`)
    }
    return lines.join('\n')
  }
}

/** The app's one log. */
export const bandLog = new BandLog()

/** The shared log as one text block for copying or sharing. `now` is epoch ms. */
export function exportLog(now: number = Date.now()): string {
  return bandLog.export(now)
}
