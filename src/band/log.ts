/**
 * Diagnostics log of everything said to and by a band, from every Ember tab: each page writes
 * its own entries under its own short tab id, mirrored to the kv table in segments of its own
 * (tabs never overwrite each other), and the view and the export merge every tab's entries in
 * time order. exportLog() turns it into one block of text the person can copy or share.
 *
 * Privacy: the log holds what the band and Ember said and did, nothing about the person. The
 * body of a hello reply (serial number and device key material, PROTOCOL.md 6.6) is never kept,
 * diagnostics-channel chunks are never shown, history records appear only as one summary line
 * per batch unless the person switches on the detailed log, and live heart rate appears at most
 * once a minute (client.ts). The kv keys start with band:log:, which backups leave out.
 */
import { getKv, setKv } from '@/lib/settings'
import { db } from '@/lib/db'
import type { BandGeneration } from '@/lib/types'
import { bytesToHex } from './bytes'
import { Cmd, PacketType } from './constants'
import { describeFrame } from './describe'
import { HEADER_LENGTH, decodeFrame, detectGeneration } from './framing'
import { randomTabId } from './owner'
import { beacioOnPage } from './transport'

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
  /** The bytes in hex. Empty for states and notes, and for what is withheld; shortened for a hello reply. */
  hex: string
  /** The describeFrame line, or the message. */
  text: string
  /** The page that wrote the entry: a short random id per page load ('----' for entries from before tab ids). */
  tab: string
  /** The entry's number within its page, so entries with the same time keep the order they were written in. */
  n: number
}

/** What the export says about the device and the app. */
export interface LogContext {
  deviceName?: string
  generation?: BandGeneration
  firmware?: string
  model?: string
}

/** Where the mirror is kept; the kv table in the app, a plain map in tests. */
export interface LogStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  /** Every key that starts with `prefix`. */
  keys(prefix: string): Promise<string[]>
  remove(key: string): Promise<void>
}

export interface BandLogOptions {
  /** Entries kept in memory and shown, from every tab together. */
  capacity?: number
  /** Mirror to storage. Off for throwaway logs in tests. */
  persist?: boolean
  storage?: LogStorage
  /** How long new entries may wait before they are written to storage. */
  flushDelayMs?: number
  /** This page's id; a short random one by default. Tests give each simulated tab its own. */
  tab?: string
  /** Most entries kept in storage across every tab; the oldest segments are removed first. Twice the capacity by default. */
  storedLimit?: number
}

export const LOG_CAPACITY = 2000
const SEGMENT_ENTRIES = 250
const KEY_PREFIX = 'band:log:'
const CONTEXT_KEY = 'band:log:context'
const DETAILED_KEY = 'band:log:detailed'
const FLUSH_AFTER_ENTRIES = 100
/** Tab id given to entries stored before tab ids existed. */
const OLD_TAB = '----'
/** band:log:s:<time of the segment's first entry, 9 base-36 digits>:<tab>:<segment number> */
const SEGMENT_KEY = /^band:log:s:([0-9a-z]{9}):([0-9a-z]{1,16}):(\d{1,9})$/
/** The numbered slots of the log before tab ids (band:log:0 to band:log:8). */
const OLD_KEY = /^band:log:\d{1,4}$/

interface StoredSegment {
  v: 2
  tab: string
  k: number
  entries: LogEntry[]
}

const kvStorage: LogStorage = {
  get: (key) => getKv<unknown>(key, undefined),
  set: (key, value) => setKv(key, value),
  keys: async (prefix) => (await db.kv.where('key').startsWith(prefix).primaryKeys()).map(String),
  remove: (key) => db.kv.delete(key),
}

function segmentKey(first: number, tab: string, k: number): string {
  const time = Math.max(0, Math.floor(Number.isFinite(first) ? first : 0))
  return `${KEY_PREFIX}s:${time.toString(36).padStart(9, '0').slice(-9)}:${tab}:${k}`
}

/** Entries in time order; equal times by tab, then by the order each tab wrote them. */
function byTime(a: LogEntry, b: LogEntry): number {
  return a.t - b.t || (a.tab < b.tab ? -1 : a.tab > b.tab ? 1 : 0) || a.n - b.n
}

const DIRECTIONS: ReadonlySet<string> = new Set(['tx', 'rx', 'state', 'note'])

/** A stored entry, checked field by field: storage can hold anything. */
function readEntry(value: unknown, tab: string, n: number): LogEntry | null {
  if (typeof value !== 'object' || value === null) return null
  const e = value as Partial<LogEntry>
  if (typeof e.t !== 'number' || !Number.isFinite(e.t) || typeof e.dir !== 'string' || !DIRECTIONS.has(e.dir) || typeof e.text !== 'string' || typeof e.hex !== 'string') return null
  return {
    t: e.t,
    dir: e.dir,
    role: typeof e.role === 'string' ? e.role : '',
    len: typeof e.len === 'number' && Number.isFinite(e.len) ? e.len : 0,
    hex: e.hex,
    text: e.text,
    tab,
    n: typeof e.n === 'number' && Number.isInteger(e.n) ? e.n : n,
  }
}

/** The frame, decoded, when `bytes` is one whole frame of either generation. */
function decoded(bytes: Uint8Array): { generation: NonNullable<ReturnType<typeof detectGeneration>>; type: number; cmd: number } | null {
  const generation = detectGeneration(bytes)
  if (!generation) return null
  const result = decodeFrame(generation, bytes)
  return result.ok ? { generation, type: result.frame.type, cmd: result.frame.cmd } : null
}

/**
 * Hex of a frame for the log. A hello reply is cut after its result byte: what follows is the
 * serial number and device key material, which must not end up in a shared export.
 */
export function loggableHex(bytes: Uint8Array): { hex: string; withheld: number } {
  const frame = decoded(bytes)
  if (frame && frame.type === PacketType.COMMAND_RESPONSE && (frame.cmd === Cmd.GET_HELLO || frame.cmd === Cmd.GET_HELLO_HARVARD)) {
    const keep = Math.min(bytes.length, HEADER_LENGTH[frame.generation] + 5)
    return { hex: bytesToHex(bytes.subarray(0, keep)), withheld: bytes.length - keep }
  }
  return { hex: bytesToHex(bytes), withheld: 0 }
}

function isHistoryRecord(bytes: Uint8Array): boolean {
  return decoded(bytes)?.type === PacketType.HISTORICAL_DATA
}

function stamp(t: number): string {
  const iso = Number.isFinite(t) ? new Date(t).toISOString() : ''
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 23)}` : '????-??-?? ??:??:??.???'
}

/** Whether Safari's beacio extension is on the page (its own markers; h-sync-review.md 4.8). */
function bluetoothExtension(): string {
  const found = beacioOnPage()
  if (found === 'present') return 'beacio extension: present'
  if (found === 'installed') return 'beacio extension: installed, not active on this page'
  return 'beacio extension: not detected'
}

function environment(): { browser: string; platform: string; bluetooth: string; extension: string } {
  const nav = typeof navigator === 'undefined' ? undefined : navigator
  return {
    browser: nav?.userAgent ?? 'unknown',
    platform: nav?.platform || 'unknown',
    bluetooth: nav && 'bluetooth' in nav && nav.bluetooth ? (typeof nav.bluetooth.getDevices === 'function' ? 'available, can list remembered devices' : 'available') : 'not available',
    extension: bluetoothExtension(),
  }
}

/** The log of one page, merged with what every other tab stored. The app uses the shared `bandLog`; tests make their own. */
export class BandLog {
  readonly tabId: string
  private readonly capacity: number
  private readonly persist: boolean
  private readonly storage: LogStorage
  private readonly flushDelayMs: number
  private readonly segmentSize: number
  private readonly storedSegments: number
  /** This page's own entries, oldest first (the last `capacity`). */
  private own: LogEntry[] = []
  /** Entries other tabs (and earlier page loads) stored, as last read. */
  private others: LogEntry[] = []
  /** The merged view, in time order. Replaced, never changed in place. */
  private list: LogEntry[] = []
  /** Number of this page's next entry; entry n lives in segment floor(n / segmentSize). */
  private count = 0
  private readonly segmentKeys = new Map<number, string>()
  private dirty = new Set<number>()
  private pending = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private writing: Promise<void> = Promise.resolve()
  private loaded = false
  private context: LogContext = {}
  private detailedOn = false
  private listeners = new Set<() => void>()

  constructor(options: BandLogOptions = {}) {
    const capacity = options.capacity
    this.capacity = capacity !== undefined && Number.isInteger(capacity) && capacity > 0 ? capacity : LOG_CAPACITY
    this.persist = options.persist !== false
    this.storage = options.storage ?? kvStorage
    this.flushDelayMs = options.flushDelayMs ?? 2000
    this.tabId = options.tab && /^[0-9a-z]{1,16}$/.test(options.tab) ? options.tab : randomTabId()
    this.segmentSize = Math.min(SEGMENT_ENTRIES, this.capacity)
    const limit = options.storedLimit ?? this.capacity * 2
    this.storedSegments = Math.max(2, Math.ceil(limit / this.segmentSize))
  }

  /** The entries of every tab, oldest first. The array is replaced, never changed in place. */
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

  private changed(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /** What the export header says about the device. Merged into what is already known. */
  setContext(patch: LogContext): void {
    this.context = { ...this.context, ...patch }
    if (this.persist) void this.storage.set(CONTEXT_KEY, this.context).catch(() => undefined)
  }

  getContext(): LogContext {
    return this.context
  }

  /**
   * True when the person switched on the detailed log (Advanced): history records are then
   * logged with their readings. Off by default; kept on this device only.
   */
  get detailed(): boolean {
    return this.detailedOn
  }

  setDetailed(on: boolean, now: number = Date.now()): void {
    if (this.detailedOn === on) return
    this.detailedOn = on
    this.note(on ? 'detailed log switched on: the first history records of each connection are logged with their readings' : 'detailed log switched off', now)
    if (this.persist) void this.storage.set(DETAILED_KEY, on).catch(() => undefined)
    this.changed()
  }

  private add(partial: Omit<LogEntry, 'tab' | 'n'>): void {
    const entry: LogEntry = { ...partial, tab: this.tabId, n: this.count }
    this.count += 1
    const k = Math.floor(entry.n / this.segmentSize)
    if (!this.segmentKeys.has(k)) this.segmentKeys.set(k, segmentKey(entry.t, this.tabId, k))
    this.own.push(entry)
    if (this.own.length > this.capacity) this.own.splice(0, this.own.length - this.capacity)
    const last = this.list[this.list.length - 1]
    if (!last || byTime(last, entry) <= 0) {
      const next = this.list.length >= this.capacity ? this.list.slice(this.list.length - this.capacity + 1) : this.list.slice()
      next.push(entry)
      this.list = next
    } else {
      this.merge()
    }
    this.dirty.add(k)
    this.pending += 1
    this.changed()
    if (!this.persist) return
    if (this.pending >= Math.min(FLUSH_AFTER_ENTRIES, this.segmentSize)) void this.flush()
    else if (this.timer === undefined) {
      this.timer = setTimeout(() => void this.flush(), this.flushDelayMs)
      // In Node (tests) a waiting flush must not keep the process alive.
      const handle = this.timer as { unref?: () => void }
      if (typeof handle.unref === 'function') handle.unref()
    }
  }

  private merge(): void {
    const all = [...this.others, ...this.own].sort(byTime)
    this.list = all.length > this.capacity ? all.slice(all.length - this.capacity) : all
  }

  /** Logs one frame (or any bytes) with its describeFrame line. `now` is epoch ms. */
  frame(dir: 'tx' | 'rx', role: string, bytes: Uint8Array, now: number): void {
    if (!this.detailedOn && isHistoryRecord(bytes)) {
      // A history record carries heart-rate readings: kept out unless the detailed log is on.
      this.add({ t: now, dir, role, len: bytes.length, hex: '', text: 'history record (readings left out; the detailed log keeps them)' })
      return
    }
    const { hex, withheld } = loggableHex(bytes)
    const line = describeFrame(bytes, { nowUnix: now / 1000 })
    const text = withheld > 0 ? `${line} [${withheld} bytes withheld: serial number and device key]` : line
    this.add({ t: now, dir, role, len: bytes.length, hex, text })
  }

  /**
   * Logs bytes that are not known to be whole frames (a notification the deframer could not
   * use). `limit` shortens the hex, where the bytes may hold a serial number or readings.
   */
  raw(dir: 'tx' | 'rx', role: string, bytes: Uint8Array, now: number, text: string, limit?: number): void {
    const shown = limit !== undefined && limit < bytes.length ? bytes.subarray(0, Math.max(0, limit)) : bytes
    const cut = shown.length < bytes.length ? ` [${bytes.length - shown.length} bytes withheld]` : ''
    this.add({ t: now, dir, role, len: bytes.length, hex: bytesToHex(shown), text: text + cut })
  }

  /**
   * Logs a run of similar frames (a history batch, a live packet) as one entry: the
   * describeFrame summary (counts and times, no readings) and the hex of the first frame, which
   * for a history batch is its HISTORY_START. When the first frame is a record (its start was
   * lost) its hex is left out unless the detailed log is on. The raw frames of a history batch
   * are in the rawChunks table; printing each one would push the handshake out of the log.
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
    const withhold = !this.detailedOn && isHistoryRecord(first)
    const text = withhold && frames.length === 1 ? 'history record (readings left out; the detailed log keeps them)' : line
    this.add({ t: now, dir, role, len: total, hex: withhold ? '' : loggableHex(first).hex, text: note ? `${text} ${note}` : text })
  }

  /** Logs a state change of the client. */
  state(text: string, now: number): void {
    this.add({ t: now, dir: 'state', role: '', len: 0, hex: '', text })
  }

  /** Logs anything else worth knowing when diagnosing remotely: a decision, a timeout, an error text. */
  note(text: string, now: number): void {
    this.add({ t: now, dir: 'note', role: '', len: 0, hex: '', text })
  }

  /** Reads back what this browser stored: every tab's entries, the device context and the detailed-log switch. Later calls do nothing. */
  async load(): Promise<void> {
    if (this.loaded || !this.persist) return
    this.loaded = true
    try {
      const context = await this.storage.get(CONTEXT_KEY)
      if (typeof context === 'object' && context !== null) this.context = { ...(context as LogContext), ...this.context }
      const detailed = await this.storage.get(DETAILED_KEY)
      if (typeof detailed === 'boolean' && !this.detailedOn) this.detailedOn = detailed
      await this.readStored()
    } catch {
      // A log that cannot be read back is not worth failing a connection for.
    }
  }

  /**
   * Reads again what other tabs stored since, so the view and the export hold their newest
   * entries too. The controller calls it when the page starts and when it becomes visible.
   */
  async refresh(): Promise<void> {
    if (!this.persist) return
    try {
      await this.readStored()
    } catch {
      // Nothing new, then.
    }
  }

  private async readStored(): Promise<void> {
    const keys = await this.storage.keys(KEY_PREFIX)
    const others: LogEntry[] = []
    for (const key of keys.sort()) {
      const segment = SEGMENT_KEY.exec(key)
      const old = OLD_KEY.test(key)
      if (!segment && !old) continue
      // This page's own segments: memory is newer.
      if (segment?.[2] === this.tabId) continue
      const value = await this.storage.get(key)
      if (typeof value !== 'object' || value === null) continue
      const stored = value as { entries?: unknown; tab?: unknown }
      if (!Array.isArray(stored.entries)) continue
      const tab = segment ? segment[2] ?? OLD_TAB : OLD_TAB
      stored.entries.forEach((raw, i) => {
        const entry = readEntry(raw, tab, i)
        if (entry) others.push(entry)
      })
    }
    others.sort(byTime)
    this.others = others.length > this.capacity ? others.slice(others.length - this.capacity) : others
    this.merge()
    this.changed()
  }

  /** Writes what changed since the last flush to storage, then keeps storage within its limit. Resolves when it is stored. */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (!this.persist || this.dirty.size === 0) return this.writing
    const base = this.own[0]?.n ?? this.count
    const writes: { key: string; value: StoredSegment }[] = []
    for (const k of [...this.dirty].sort((a, b) => a - b)) {
      const key = this.segmentKeys.get(k)
      const entries = this.own.slice(Math.max(0, k * this.segmentSize - base), Math.max(0, (k + 1) * this.segmentSize - base))
      if (key && entries.length > 0) writes.push({ key, value: { v: 2, tab: this.tabId, k, entries } })
    }
    this.dirty = new Set()
    this.pending = 0
    const open = this.segmentKeys.get(Math.floor(Math.max(0, this.count - 1) / this.segmentSize))
    this.writing = this.writing.then(async () => {
      for (const write of writes) {
        try {
          await this.storage.set(write.key, write.value)
        } catch {
          // Storage full or closed: the log stays in memory.
        }
      }
      await this.prune(open)
    })
    return this.writing
  }

  /** Removes the oldest stored segments, of any tab, beyond the limit; never this page's open one. */
  private async prune(open: string | undefined): Promise<void> {
    try {
      const keys = (await this.storage.keys(KEY_PREFIX)).filter((key) => SEGMENT_KEY.test(key) || OLD_KEY.test(key))
      let excess = keys.length - this.storedSegments
      if (excess <= 0) return
      // The numbered slots from before tab ids are the oldest; segments sort by their first entry's time.
      const oldest = [...keys.filter((key) => OLD_KEY.test(key)), ...keys.filter((key) => SEGMENT_KEY.test(key)).sort()]
      for (const key of oldest) {
        if (excess <= 0) break
        if (key === open) continue
        await this.storage.remove(key)
        excess -= 1
      }
    } catch {
      // Pruning can wait for the next flush.
    }
  }

  /** Empties the log, in memory and in storage, for every tab. */
  async clear(): Promise<void> {
    this.own = []
    this.others = []
    this.list = []
    this.dirty = new Set()
    this.pending = 0
    this.segmentKeys.clear()
    this.changed()
    if (!this.persist) return
    await this.writing
    try {
      for (const key of await this.storage.keys(KEY_PREFIX)) {
        if (SEGMENT_KEY.test(key) || OLD_KEY.test(key)) await this.storage.remove(key)
      }
    } catch {
      // Nothing to do.
    }
  }

  /**
   * One block of text to copy or share: app version, browser and platform, the device's
   * advertised name, generation and firmware, the tabs the entries came from, then every state
   * change and frame of every tab, oldest first, times in UTC. `now` is epoch ms.
   */
  export(now: number): string {
    const env = environment()
    const version = import.meta.env?.VITE_APP_VERSION ?? 'unknown'
    const c = this.context
    const entries = [...this.list].sort(byTime)
    const perTab = new Map<string, number>()
    for (const e of entries) perTab.set(e.tab, (perTab.get(e.tab) ?? 0) + 1)
    const tabs = [...perTab].map(([tab, n]) => `${tab}${tab === this.tabId ? ' (this tab)' : tab === OLD_TAB ? ' (from before tab ids)' : ''} ${n}`).join(', ')
    const lines = [
      'Ember band diagnostics',
      `Exported: ${stamp(now)} UTC, from tab ${this.tabId}`,
      `App version: ${version}`,
      `Browser: ${env.browser}`,
      `Platform: ${env.platform}`,
      `Bluetooth: ${env.bluetooth}; ${env.extension}`,
      `Device name: ${c.deviceName ?? 'none yet'}`,
      `Generation: ${c.generation ?? 'unknown'}${c.model ? ` (model ${c.model})` : ''}`,
      `Firmware: ${c.firmware ?? 'unknown'}`,
      `Tabs seen (entries each): ${tabs || 'none'}`,
      `Entries: ${entries.length} of at most ${this.capacity}, oldest first, from every tab; the second column is the tab. TX = written to the band, RX = received from it.`,
      `Detailed log: ${this.detailedOn ? 'on' : 'off'}.`,
      'This log holds what the band sent and what Ember did, and no profile or account data. History records appear as one summary line per batch without their readings, and a notification Ember could not read shows only its first bytes, unless the detailed log was on; live heart rate appears at most once a minute; the band\'s diagnostics chunks and the serial number and key bytes of its hello reply are left out. The device name above contains the band serial number.',
      '----',
    ]
    for (const e of entries) {
      const head = `${stamp(e.t)} ${e.tab}`
      if (e.dir === 'state') lines.push(`${head} STATE ${e.text}`)
      else if (e.dir === 'note') lines.push(`${head} NOTE  ${e.text}`)
      else lines.push(`${head} ${e.dir === 'tx' ? 'TX' : 'RX'}    ${e.role} ${e.len} B ${e.hex} | ${e.text}`)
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
