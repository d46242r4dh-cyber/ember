/**
 * What the band layer keeps in the database: the device record, the raw frames exactly as
 * received (written before the band is told it may discard them), and the way back from raw
 * frames to minute rows when a decoder is fixed later.
 */
import { db } from '@/lib/db'
import { DAY_MS, toISODate } from '@/lib/dates'
import { ingestSamples, recomputeHealth } from '@/lib/health/store'
import type { IngestResult, RecomputeResult } from '@/lib/health/store'
import { getKv, setKv } from '@/lib/settings'
import type { BandDevice, BandSample, ISODate, RawChunk } from '@/lib/types'
import { concatBytes } from './bytes'
import type { WhoopGeneration } from './constants'
import { splitFrames } from './framing'
import type { Frame } from './framing'
import { MAX_HR_BPM, MAX_RR_MS, MAX_RR_PER_RECORD, MIN_HR_BPM, MIN_RR_MS, parseFrame } from './parse'
import type { ParseOptions } from './parse'
import { GENERATION_PROBE_ORDER } from './profiles'
import { SIM_DEVICE_ID } from './transport'

export type IngestFn = (samples: readonly BandSample[], src: 'history' | 'live') => Promise<IngestResult>
/**
 * Recomputes the health numbers of the given days. It may say which nights of sleep it finished
 * (RecomputeResult); a function that says nothing is read as having finished none.
 */
export type RecomputeFn = (days: readonly ISODate[], now?: number) => Promise<RecomputeResult | void>

/** Processed raw chunks are dropped after this many days; until then a decoder fix can still recover them. */
export const RAW_KEEP_DAYS = 14

const OFFSETS_KEY = 'band:clockOffsets'
const SIM_RANGE_KEY = 'band:simRange'

// ---------------------------------------------------------------- device record

function cleanBattery(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.round(Math.min(100, Math.max(0, value)))
}

function cleanTime(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

/** How a download ended, as the device record keeps it (BandDeviceRecord.lastDownload). */
export interface DownloadNote {
  /** The download's outcome, in the band client's words: 'complete', 'quiet', 'link-lost', 'dry-run', ... */
  outcome: string
  /** When it ended, epoch ms. */
  at: number
  /** History records it received. */
  records: number
  /** True when Ember started it by itself after connecting (automatic sync). */
  automatic?: boolean
}

/**
 * The device record as the band layer keeps it: BandDevice and what automatic sync and the band
 * check need, in the same database row (a backup keeps a device row as it is).
 */
export interface BandDeviceRecord extends BandDevice {
  /**
   * When a download (not a trial) last ended complete or caught up, epoch ms: the band had
   * nothing more to send. Not lastSyncAt, which a download that went quiet also sets.
   */
  fullSyncAt?: number
  /** How the last download ended, whatever the outcome. */
  lastDownload?: DownloadNote
}

const OUTCOME_WORD = /^[a-z][a-z-]{0,19}$/

function cleanDownload(value: DownloadNote | undefined): DownloadNote | undefined {
  if (!value || typeof value.outcome !== 'string' || !OUTCOME_WORD.test(value.outcome)) return undefined
  const at = cleanTime(value.at)
  if (at === undefined) return undefined
  const records = Number.isFinite(value.records) && value.records > 0 ? Math.floor(value.records) : 0
  return { outcome: value.outcome, at, records, ...(value.automatic === true ? { automatic: true } : {}) }
}

/** The stored record of a band, if it was ever connected. */
export function loadDevice(id: string): Promise<BandDeviceRecord | undefined> {
  return db.devices.get(id)
}

/** Id of the sample band that demo data stores (src/lib/demo.ts). It is never connected to. */
export const SAMPLE_DEVICE_ID = 'demo-band'

/** True for a band Ember really talked to (WHOOP 4.0, WHOOP 5.0, a heart-rate strap), not the simulator or the sample band. */
export function isRealDevice(device: Pick<BandDevice, 'id' | 'generation'>): boolean {
  return device.id !== SIM_DEVICE_ID && device.id !== SAMPLE_DEVICE_ID && (device.generation === 'whoop4' || device.generation === 'whoop5' || device.generation === 'hrs')
}

function deviceRank(device: BandDevice): number {
  if (isRealDevice(device)) return 0
  return device.generation === 'sim' || device.id === SIM_DEVICE_ID || device.id === SAMPLE_DEVICE_ID ? 2 : 1
}

/**
 * The order bands are shown and chosen in: real bands first, then anything not identified, then
 * the simulator and the sample band; within each, the most recently seen first.
 */
export function compareDevices(a: BandDevice, b: BandDevice): number {
  return deviceRank(a) - deviceRank(b) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0)
}

/**
 * The band Ember means by "your band": the most recently seen real band, or else the most
 * recently seen of the rest. Loading sample data after a real band was used never makes the
 * sample band the one Reconnect goes to. Null when there is none.
 */
export function preferredDevice<T extends BandDevice>(devices: readonly T[]): T | null {
  return [...devices].sort(compareDevices)[0] ?? null
}

/** Every band on record, in the order of compareDevices: real bands first, the most recently seen first. */
export async function listDevices(): Promise<BandDeviceRecord[]> {
  const rows: BandDeviceRecord[] = await db.devices.toArray()
  return rows.sort(compareDevices)
}

/**
 * Creates or updates a device record. Only the given fields change; the battery is clamped to
 * 0..100, times that are not real numbers are ignored, and lastRecordTs only ever moves forward.
 */
export async function saveDevice(id: string, patch: Partial<Omit<BandDeviceRecord, 'id'>>): Promise<BandDeviceRecord> {
  return db.transaction('rw', db.devices, async () => {
    const old: BandDeviceRecord | undefined = await db.devices.get(id)
    const next: BandDeviceRecord = { id, name: old?.name ?? 'Band', generation: old?.generation ?? 'unknown', ...old }
    const full = cleanTime(patch.fullSyncAt)
    if (full !== undefined) next.fullSyncAt = full
    const download = cleanDownload(patch.lastDownload)
    if (download !== undefined) next.lastDownload = download
    if (typeof patch.name === 'string' && patch.name.trim() !== '') next.name = patch.name.trim().slice(0, 64)
    if (patch.generation !== undefined) next.generation = patch.generation
    if (typeof patch.firmware === 'string' && patch.firmware !== '') next.firmware = patch.firmware.slice(0, 40)
    const battery = cleanBattery(patch.batteryPct)
    if (battery !== undefined) next.batteryPct = battery
    const seen = cleanTime(patch.lastSeenAt)
    if (seen !== undefined) next.lastSeenAt = seen
    const synced = cleanTime(patch.lastSyncAt)
    if (synced !== undefined) next.lastSyncAt = synced
    const record = cleanTime(patch.lastRecordTs)
    if (record !== undefined) next.lastRecordTs = Math.max(next.lastRecordTs ?? 0, record)
    await db.devices.put(next)
    return next
  })
}

/** Removes a device record and its raw frames. Minute rows already decoded from it stay. */
export async function forgetDevice(id: string): Promise<void> {
  await db.transaction('rw', db.devices, db.rawChunks, async () => {
    await db.devices.delete(id)
    await db.rawChunks.where('deviceId').equals(id).delete()
  })
  const offsets = await getKv<ClockOffsetNote[]>(OFFSETS_KEY, [])
  if (Array.isArray(offsets) && offsets.some((o) => o.deviceId === id)) await setKv(OFFSETS_KEY, offsets.filter((o) => o.deviceId !== id))
}

/** True when a real band (not the simulator or sample data) is on record. */
export async function hasRealDevice(): Promise<boolean> {
  const rows = await db.devices.toArray()
  return rows.some(isRealDevice)
}

// ---------------------------------------------------------------- simulated data

interface SimRange {
  from: number
  to: number
}

/** Remembers which minutes the simulator filled, so they can be taken out again. Times are epoch ms. */
export async function noteSimulatedRange(from: number, to: number): Promise<void> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return
  const old = await getKv<SimRange | null>(SIM_RANGE_KEY, null)
  const next: SimRange = old && Number.isFinite(old.from) && Number.isFinite(old.to) ? { from: Math.min(old.from, from), to: Math.max(old.to, to) } : { from, to }
  if (!old || old.from !== next.from || old.to !== next.to) await setKv(SIM_RANGE_KEY, next)
}

/**
 * Takes out everything the simulator put in: every simulated device record (the simulator's and
 * the sample band of demo data) with its raw frames, and the minute rows in the range the
 * simulator filled, then recomputes those days. Called before a real band is connected, so
 * simulated heart rates can never be merged with real ones. Returns the days touched.
 */
export async function purgeSimulatedData(recompute: RecomputeFn = recomputeHealth, now: number = Date.now()): Promise<ISODate[]> {
  const simulated = (await db.devices.toArray()).filter((d) => d.generation === 'sim' || d.id === SIM_DEVICE_ID || d.id === SAMPLE_DEVICE_ID).map((d) => d.id)
  for (const id of new Set([SIM_DEVICE_ID, ...simulated])) await forgetDevice(id)
  const range = await getKv<SimRange | null>(SIM_RANGE_KEY, null)
  if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) return []
  const keys = await db.hrMinutes.where('t').between(range.from, range.to, true, false).primaryKeys()
  const days = [...new Set(keys.map((t) => toISODate(t)))].sort()
  await db.hrMinutes.bulkDelete(keys)
  await setKv(SIM_RANGE_KEY, null)
  if (days.length > 0) await recompute(days, now)
  return days
}

// ---------------------------------------------------------------- raw chunks

/**
 * Writes one chunk of raw frames and resolves with its id only when the transaction has
 * committed. This is the write the history acknowledgement waits for (PROTOCOL.md 5.3 step 5),
 * so it asks IndexedDB for strict durability: by default Chrome reports a transaction as
 * complete before the bytes are flushed to disk, and an acknowledged batch cannot be fetched again.
 */
export async function writeRawChunk(deviceId: string, kind: RawChunk['kind'], frames: readonly Uint8Array[], receivedAt: number): Promise<number> {
  // A 'probe' chunk has nothing to decode into minute rows, so it starts its 14 days at once.
  const processed: 0 | 1 = kind === 'probe' ? 1 : 0
  if (frames.length === 0) throw new Error('writeRawChunk: nothing to write')
  // One tight copy: storing a view would store the whole buffer it points into.
  const chunk: Omit<RawChunk, 'id'> = { deviceId, receivedAt, kind, bytes: concatBytes(...frames), frames: frames.length, processed }
  if (!db.isOpen()) await db.open()
  const idb = db.backendDB()
  return new Promise<number>((resolve, reject) => {
    let key: number | undefined
    let tx: IDBTransaction
    try {
      tx = idb.transaction('rawChunks', 'readwrite', { durability: 'strict' })
    } catch (error) {
      reject(error instanceof Error ? error : new Error('could not open a storage transaction'))
      return
    }
    const fail = () => reject(tx.error ?? new Error('the storage transaction was aborted'))
    tx.oncomplete = () => (typeof key === 'number' ? resolve(key) : reject(new Error('storage did not return a key for the chunk')))
    tx.onerror = fail
    tx.onabort = fail
    const request = tx.objectStore('rawChunks').add(chunk)
    request.onsuccess = () => {
      key = typeof request.result === 'number' ? request.result : undefined
    }
  })
}

/** Marks chunks as decoded into minute rows. From then on the 14-day clock of pruneRawChunks applies to them. */
export async function markChunksProcessed(ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return
  await db.rawChunks.where(':id').anyOf([...ids]).modify({ processed: 1 })
}

/**
 * The cap on raw storage: drops processed chunks received more than `keepDays` days ago
 * ('probe' chunks count as processed from the start). Processed chunks of the simulator go at
 * once. Unprocessed history is never dropped: it may be the only copy. Returns how many went.
 */
export async function pruneRawChunks(now: number, keepDays: number = RAW_KEEP_DAYS): Promise<number> {
  const days = Number.isFinite(keepDays) ? Math.max(0, keepDays) : RAW_KEEP_DAYS
  const cutoff = now - days * DAY_MS
  // Keys only: reading the chunks themselves would pull megabytes through memory.
  const processed = new Set(await db.rawChunks.where('processed').equals(1).primaryKeys())
  const old = await db.rawChunks.where('receivedAt').below(cutoff).primaryKeys()
  const simulated = await db.rawChunks.where('deviceId').equals(SIM_DEVICE_ID).primaryKeys()
  const doomed = [...new Set([...old, ...simulated])].filter((id) => processed.has(id))
  if (doomed.length > 0) await db.rawChunks.bulkDelete(doomed)
  return doomed.length
}

/** How much raw data is kept, for a storage line on the band screen. */
export async function rawStorageStats(): Promise<{ chunks: number; unprocessed: number; oldestAt: number | null }> {
  const chunks = await db.rawChunks.count()
  const unprocessed = await db.rawChunks.where('processed').equals(0).count()
  const first = await db.rawChunks.orderBy('receivedAt').first()
  return { chunks, unprocessed, oldestAt: first?.receivedAt ?? null }
}

// ---------------------------------------------------------------- clock offsets

interface ClockOffsetNote {
  deviceId: string
  /** First chunk id written with this offset in force. */
  fromChunk: number
  offsetSeconds: number
}

/**
 * Remembers that chunks from `fromChunk` on were recorded by a band whose clock was lost
 * (PROTOCOL.md 3.4), so reprocessRawChunks can apply the same correction. An offset of 0 ends
 * an earlier note.
 */
export async function noteClockOffset(deviceId: string, fromChunk: number, offsetSeconds: number): Promise<void> {
  if (!Number.isFinite(offsetSeconds) || !Number.isInteger(fromChunk)) return
  const notes = await getKv<ClockOffsetNote[]>(OFFSETS_KEY, [])
  const list = Array.isArray(notes) ? notes : []
  const mine = list.filter((n) => n.deviceId === deviceId)
  const last = mine[mine.length - 1]
  const offset = Math.trunc(offsetSeconds)
  if ((last?.offsetSeconds ?? 0) === offset) return
  await setKv(OFFSETS_KEY, [...list, { deviceId, fromChunk, offsetSeconds: offset }].slice(-200))
}

function offsetFor(notes: readonly ClockOffsetNote[], deviceId: string, chunkId: number): number {
  let offset = 0
  for (const note of notes) if (note.deviceId === deviceId && note.fromChunk <= chunkId) offset = note.offsetSeconds
  return offset
}

// ---------------------------------------------------------------- decoding

/** What one run of frames decoded to. */
export interface DecodedFrames {
  samples: BandSample[]
  /** History records seen, decodable or not. */
  records: number
  /** Records whose layout the core does not know (kept raw; a later decoder may read them). */
  unknownRecords: number
  /** Known records that gave no sample because their timestamp was not believable. */
  untimedRecords: number
  /** (index, band time) of every record, for dropping repeats (PROTOCOL.md 5.3). */
  keys: string[]
  /** Unix seconds of the first and last sample; 0 when there is none. */
  firstUnix: number
  lastUnix: number
}

/**
 * The last gate before a sample may reach the health store. The decoder already applies the
 * ranges of PROTOCOL.md 4.7 (heart rate 25..230 bpm, intervals 200..2500 ms, at most 4 per
 * record); this repeats them so that nothing else can slip through, and applies the wear rule:
 * a record the band marks as off the wrist (its flag, or both optical baselines dead, PROTOCOL.md
 * 4.4) carries heart rate 0 and no intervals, which is what BandSample means by "off the wrist".
 */
export function cleanSample(sample: BandSample, worn: boolean | undefined): BandSample | null {
  if (!Number.isFinite(sample.ts) || sample.ts <= 0) return null
  const hrOk = worn !== false && Number.isFinite(sample.hr) && sample.hr >= MIN_HR_BPM && sample.hr <= MAX_HR_BPM
  const rr = hrOk && Array.isArray(sample.rr) ? sample.rr.filter((v) => Number.isFinite(v) && v >= MIN_RR_MS && v <= MAX_RR_MS).slice(0, MAX_RR_PER_RECORD) : []
  const out: BandSample = { ts: Math.floor(sample.ts), hr: hrOk ? Math.round(sample.hr) : 0, rr }
  const a = sample.accel
  if (a && a.every((v) => Number.isFinite(v))) out.accel = [a[0], a[1], a[2]]
  // Off the wrist the band may still count the steps of whoever carries it; those are not taken.
  if (worn !== false && sample.stepCount !== undefined && Number.isFinite(sample.stepCount)) out.stepCount = sample.stepCount
  return out
}

/** Decodes history frames into cleaned samples. Frames of other types are skipped. Never throws. */
export function decodeHistoryFrames(frames: readonly Frame[], options: ParseOptions = {}): DecodedFrames {
  const out: DecodedFrames = { samples: [], records: 0, unknownRecords: 0, untimedRecords: 0, keys: [], firstUnix: 0, lastUnix: 0 }
  for (const frame of frames) {
    const parsed = parseFrame(frame, options)
    if (parsed.kind !== 'history') continue
    out.records += 1
    const record = parsed.record
    // The version belongs in the key: a version 26 record carries the same counter and time as the
    // version 18 record of that moment (the owner's log), and is not a repeat of it.
    if (record.header) out.keys.push(`${record.header.version}:${record.header.index}:${record.header.time.unixRaw}`)
    if (record.unknown) {
      out.unknownRecords += 1
      continue
    }
    if (!record.sample) {
      if (record.layout === 'summary') out.untimedRecords += 1
      continue
    }
    const sample = cleanSample(record.sample, record.extra.worn)
    if (!sample) continue
    out.samples.push(sample)
    if (out.firstUnix === 0 || sample.ts < out.firstUnix) out.firstUnix = sample.ts
    if (sample.ts > out.lastUnix) out.lastUnix = sample.ts
  }
  return out
}

/**
 * Decodes a stored chunk. The generation is read from the frames' own envelope: WHOOP 5.0 is
 * tried first, because its 16-bit header check is the stronger one (as describeFrame does).
 */
export function decodeChunk(chunk: Pick<RawChunk, 'bytes'>, options: ParseOptions = {}): DecodedFrames & { generation: WhoopGeneration | null; frames: number; damaged: number } {
  for (const generation of GENERATION_PROBE_ORDER) {
    const split = splitFrames(generation, chunk.bytes)
    if (split.frames.length === 0) continue
    return { ...decodeHistoryFrames(split.frames, options), generation, frames: split.frames.length, damaged: split.problems.length }
  }
  return { ...decodeHistoryFrames([]), generation: null, frames: 0, damaged: chunk.bytes.length > 0 ? 1 : 0 }
}

// ---------------------------------------------------------------- minute batching

/** Seconds of already stored samples repeated at the start of the next flush (the health store pairs beats at most 3 s apart). */
const CONTEXT_SECONDS = 5

/**
 * Collects samples and hands them to the health store in whole minutes.
 *
 * ingestSamples expects the samples of a minute to arrive together (the fuller row wins, rows
 * are not added up), but a history batch or a 30-second live flush ends in the middle of a
 * minute. So the newest minute is held back until a later one has started, or until the
 * final flush. Chunk ids given to add() are marked processed once all their samples are stored.
 */
export class MinuteBatcher {
  private readonly src: 'history' | 'live'
  private readonly ingest: IngestFn
  private pending: BandSample[] = []
  /** The last few seconds already stored, passed along again so the next flush can see across the join. */
  private context: BandSample[] = []
  private chunks: { id: number; lastMinute: number }[] = []
  private seeds: BandSample[] = []
  private seedContext: BandSample[] = []
  private seedMinute = -1
  private readonly days = new Set<ISODate>()
  private fromMs = 0
  private toMs = 0
  private readonly minutes = new Set<number>()

  constructor(src: 'history' | 'live', ingest: IngestFn) {
    this.src = src
    this.ingest = ingest
  }

  /** Seconds waiting to be stored. */
  get size(): number {
    return this.pending.length
  }

  /** Minute rows written so far, the days they changed and the range covered (epoch ms; 0 when nothing yet). */
  get totals(): { minutes: number; days: ISODate[]; from: number; to: number } {
    return { minutes: this.minutes.size, days: [...this.days].sort(), from: this.fromMs, to: this.toMs }
  }

  /**
   * Gives the batcher what is already stored of the newest minute, plus the few seconds before
   * it (loadHistoryTail). If new seconds of that minute arrive, the stored ones are combined
   * with them so the row is completed instead of losing to the fuller one; if not, they are
   * only the context for what follows. On their own they are never stored again.
   */
  seed(tail: readonly BandSample[]): void {
    let newest = -1
    for (const sample of tail) newest = Math.max(newest, Math.floor(sample.ts / 60))
    this.seedMinute = newest
    this.seeds = tail.filter((s) => Math.floor(s.ts / 60) === newest)
    this.seedContext = tail.filter((s) => Math.floor(s.ts / 60) < newest)
  }

  /** Adds samples; `chunkId` is the raw chunk they were decoded from, if any. */
  add(samples: readonly BandSample[], chunkId?: number): void {
    let last = -1
    for (const sample of samples) {
      this.pending.push(sample)
      last = Math.max(last, Math.floor(sample.ts / 60))
    }
    if (chunkId !== undefined) this.chunks.push({ id: chunkId, lastMinute: last })
    if (this.seeds.length === 0) return
    const known = new Set(this.seeds.map((s) => Math.floor(s.ts)))
    if (samples.some((s) => Math.floor(s.ts / 60) === this.seedMinute && !known.has(Math.floor(s.ts)))) {
      // New seconds of the stored minute: recompute it whole, with the seconds before it as context.
      this.pending.push(...this.seeds)
      this.context = this.seedContext
      this.seeds = []
    } else if (last > this.seedMinute) {
      // The stored minute is complete as far as the band is concerned: it is only context now.
      let newest = 0
      for (const sample of this.seeds) newest = Math.max(newest, sample.ts)
      if (this.context.length === 0) this.context = this.seeds.filter((s) => s.ts > newest - CONTEXT_SECONDS)
      this.seeds = []
    }
  }

  /**
   * Stores every complete minute (all of them when `final`). On a storage error the samples
   * are dropped from memory and their chunks stay unprocessed, so reprocessRawChunks can
   * bring them back; the error is rethrown.
   */
  async flush(final: boolean): Promise<void> {
    let open = -1
    for (const sample of this.pending) open = Math.max(open, Math.floor(sample.ts / 60))
    const ready = final ? this.pending : this.pending.filter((s) => Math.floor(s.ts / 60) < open)
    const kept = final ? [] : this.pending.filter((s) => Math.floor(s.ts / 60) >= open)
    const done = this.chunks.filter((c) => final || c.lastMinute < open)
    const waiting = this.chunks.filter((c) => !final && c.lastMinute >= open)
    this.pending = kept
    this.chunks = waiting
    if (ready.length > 0) {
      // Beat-to-beat differences and movement are measured between neighbouring seconds, so the
      // seconds just before this flush go along. Their own minute is already stored in full and
      // wins over the few seconds repeated here (the fuller row is kept).
      const context = this.context
      let newest = 0
      for (const sample of ready) newest = Math.max(newest, sample.ts)
      this.context = ready.filter((s) => s.ts > newest - CONTEXT_SECONDS)
      const result = await this.ingest(context.length > 0 ? [...context, ...ready] : ready, this.src)
      for (const sample of ready) this.minutes.add(Math.floor(sample.ts / 60))
      for (const day of result.days) this.days.add(day)
      if (result.minutes > 0) {
        this.fromMs = this.fromMs === 0 ? result.from : Math.min(this.fromMs, result.from)
        this.toMs = Math.max(this.toMs, result.to)
      }
    }
    await markChunksProcessed(done.map((c) => c.id))
  }
}

/**
 * The samples of the newest minute in a device's stored history and the few seconds before
 * it, for MinuteBatcher.seed(): a sync that starts in the middle of that minute then completes
 * the stored row instead of losing to it.
 */
export async function loadHistoryTail(deviceId: string, options: ParseOptions = {}): Promise<BandSample[]> {
  // The newest six history chunks: probe chunks written in between must not push them out.
  const recent = await db.rawChunks.where('deviceId').equals(deviceId).reverse().filter((chunk) => chunk.kind === 'history').limit(6).toArray()
  const bySecond = new Map<number, BandSample>()
  for (const chunk of recent.reverse()) {
    if (chunk.kind !== 'history') continue
    for (const sample of decodeChunk(chunk, options).samples) if (!bySecond.has(sample.ts)) bySecond.set(sample.ts, sample)
  }
  let newest = -1
  for (const ts of bySecond.keys()) newest = Math.max(newest, Math.floor(ts / 60))
  const from = newest * 60 - CONTEXT_SECONDS
  return [...bySecond.values()].filter((s) => s.ts >= from).sort((a, b) => a.ts - b.ts)
}

// ---------------------------------------------------------------- reprocessing

export interface ReprocessOptions {
  /** Only this device's chunks. */
  deviceId?: string
  /** Only chunks not yet decoded (what a crash in the middle of a sync leaves behind). Default: every chunk. */
  onlyUnprocessed?: boolean
  ingest?: IngestFn
  recompute?: RecomputeFn
  /** Epoch ms. */
  now?: number
  onProgress?: (done: number, total: number) => void
  /** Awaited before each page of chunks: a long run in the background waits here while something else needs the band's storage. */
  pause?: () => Promise<void>
}

export interface ReprocessResult {
  chunks: number
  frames: number
  records: number
  samples: number
  unknownRecords: number
  /** Chunks in which some bytes were not a valid frame. */
  damagedChunks: number
  minutes: number
  days: ISODate[]
}

/**
 * Decodes stored history chunks again and stores the result, so that a decoder fix can recover
 * data that was saved before it. Safe to run at any time and more than once: minute rows are
 * merged, never added up. Chunks of the simulator are skipped unless asked for by id.
 */
export async function reprocessRawChunks(options: ReprocessOptions = {}): Promise<ReprocessResult> {
  const ingest = options.ingest ?? ingestSamples
  const recompute = options.recompute ?? recomputeHealth
  const now = options.now ?? Date.now()
  const result: ReprocessResult = { chunks: 0, frames: 0, records: 0, samples: 0, unknownRecords: 0, damagedChunks: 0, minutes: 0, days: [] }
  const notes = await getKv<ClockOffsetNote[]>(OFFSETS_KEY, [])
  const offsets = Array.isArray(notes) ? notes : []
  const ids = options.onlyUnprocessed ? await db.rawChunks.where('processed').equals(0).primaryKeys() : await db.rawChunks.orderBy(':id').primaryKeys()
  ids.sort((a, b) => a - b)
  const batcher = new MinuteBatcher('history', ingest)
  const PAGE = 40
  for (let at = 0; at < ids.length; at += PAGE) {
    if (options.pause) await options.pause()
    const page = await db.rawChunks.bulkGet(ids.slice(at, at + PAGE))
    for (const chunk of page) {
      if (!chunk || chunk.id === undefined || chunk.kind !== 'history') continue
      if (options.deviceId !== undefined ? chunk.deviceId !== options.deviceId : chunk.deviceId === SIM_DEVICE_ID) continue
      // The plausibility window is judged against when the chunk arrived, not against today.
      const decoded = decodeChunk(chunk, { nowUnix: chunk.receivedAt / 1000, clockOffsetSeconds: offsetFor(offsets, chunk.deviceId, chunk.id) })
      result.chunks += 1
      result.frames += decoded.frames
      result.records += decoded.records
      result.samples += decoded.samples.length
      result.unknownRecords += decoded.unknownRecords
      if (decoded.damaged > 0) result.damagedChunks += 1
      batcher.add(decoded.samples, chunk.id)
    }
    if (batcher.size > 1800) await batcher.flush(false)
    options.onProgress?.(Math.min(ids.length, at + PAGE), ids.length)
  }
  await batcher.flush(true)
  const totals = batcher.totals
  result.minutes = totals.minutes
  result.days = totals.days
  if (totals.days.length > 0) {
    if (options.pause) await options.pause()
    await recompute(totals.days, now)
  }
  return result
}
