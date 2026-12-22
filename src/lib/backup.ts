import { db } from './db'
import { isISODate, toISODate, todayISO } from './dates'
import { base64ToBytes, bytesToBase64 } from './images'
import { DEFAULT_SETTINGS, type AiProviderId, type HrMinute, type ISODate } from './types'

/**
 * Backups: one JSON file holding everything the app has stored on this device,
 * so it can be kept somewhere safe or moved to another phone or browser.
 *
 *   { app: 'ember', version: 1, exportedAt: <epoch ms>, tables: { <table>: [rows], ... } }
 *
 * - Every table is included except `rawChunks` (undecoded band frames, which
 *   are large and only useful to the device that received them).
 * - `photos[].data` is the JPEG as base64 instead of a buffer.
 * - `hrMinutes` is written in a compact form, { columns: [...], rows: [[...]] },
 *   because a year of minute rows is half a million records. A plain array of
 *   objects is accepted on import as well.
 * - API keys are never written: every `apiKey` in the settings is blanked.
 * - kv entries whose key starts with 'ai:' or 'off:' are caches and are left out,
 *   and so is the band's diagnostics log ('band:log:'), which is large and names the band.
 */

export const BACKUP_APP = 'ember'
export const BACKUP_VERSION = 1

/** The tables a backup holds, in the order they are written. */
export const BACKUP_TABLES = [
  'profile',
  'meals',
  'savedFoods',
  'water',
  'exercises',
  'workouts',
  'weights',
  'photos',
  'kv',
  'devices',
  'hrMinutes',
  'sleeps',
  'dailyHealth',
] as const

export type BackupTable = (typeof BACKUP_TABLES)[number]
export type ImportMode = 'merge' | 'replace'

/** A problem with a backup file, worded for the person: what is wrong and what to do. */
export class BackupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupError'
  }
}

export interface BackupSummary {
  /** When the file was written, epoch ms. */
  exportedAt: number
  /** Records per table. */
  counts: Record<BackupTable, number>
  /** All records together. */
  total: number
  /** First and last calendar day that any dated record falls on; null when there are none. */
  firstDay: ISODate | null
  lastDay: ISODate | null
  hasProfile: boolean
  /** The profile's name, when the backup has one. */
  profileName?: string
}

export interface ImportCounts {
  /** Records that were not on this device before. */
  added: number
  /** Records on this device that the backup's copy replaced. */
  updated: number
  /** Records in the backup that were skipped because this device's copy was kept. */
  kept: number
}

export interface ImportResult extends ImportCounts {
  mode: ImportMode
  tables: Record<BackupTable, ImportCounts>
}

type Row = Record<string, unknown>

const SETTINGS_KEY = 'settings'
const CACHE_PREFIXES = ['ai:', 'off:', 'band:log:'] as const
const HR_COLUMNS = ['t', 'hr', 'hrMin', 'hrMax', 'n', 'rrN', 'rrSsd', 'rrSsdN', 'rrMean', 'motion', 'src', 'steps'] as const satisfies readonly (keyof HrMinute)[]
/** Files above this size must start like an Ember backup before they are read into memory. */
const LARGE_FILE_BYTES = 64 * 1024 * 1024
const NOT_A_BACKUP = 'This file is not an Ember backup. Choose a file that was made with "Export a backup" in this app; its name starts with ember-backup.'

const PRIMARY_KEY: Record<BackupTable, string> = {
  profile: 'id',
  meals: 'id',
  savedFoods: 'id',
  water: 'id',
  exercises: 'id',
  workouts: 'id',
  weights: 'id',
  photos: 'id',
  kv: 'key',
  devices: 'id',
  hrMinutes: 't',
  sleeps: 'id',
  dailyHealth: 'date',
}

/** What each table's records are called when a damaged one has to be named. */
const TABLE_NOUN: Record<BackupTable, string> = {
  profile: 'the profile',
  meals: 'a meal',
  savedFoods: 'a saved meal',
  water: 'a water entry',
  exercises: 'a custom exercise',
  workouts: 'a workout',
  weights: 'a weigh-in',
  photos: 'a photo',
  kv: 'a setting',
  devices: 'a band',
  hrMinutes: 'a heart-rate record',
  sleeps: 'a sleep',
  dailyHealth: 'a daily health summary',
}

const isObject = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isCacheKey = (key: string) => CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))

/** The least a record must have for the app to show it without falling over. */
const VALID: Record<BackupTable, (r: Row) => boolean> = {
  profile: (r) =>
    r.id === 'me' &&
    (r.sex === 'male' || r.sex === 'female') &&
    isNumber(r.birthYear) &&
    isNumber(r.heightCm) &&
    isNumber(r.startWeightKg) &&
    isNumber(r.weeklyRateKg) &&
    (r.units === 'metric' || r.units === 'imperial') &&
    (r.goal === 'lose' || r.goal === 'maintain' || r.goal === 'gain') &&
    isText(r.activity),
  meals: (r) => isText(r.id) && isISODate(r.date) && isNumber(r.time) && isText(r.slot) && typeof r.title === 'string' && Array.isArray(r.items) && isObject(r.totals) && isNumber(r.totals.kcal),
  savedFoods: (r) => isText(r.id) && typeof r.name === 'string' && Array.isArray(r.items) && isObject(r.totals) && isNumber(r.totals.kcal),
  water: (r) => isText(r.id) && isISODate(r.date) && isNumber(r.ml),
  exercises: (r) => isText(r.id) && typeof r.name === 'string' && Array.isArray(r.primaryMuscles),
  workouts: (r) => isText(r.id) && isISODate(r.date) && isNumber(r.startedAt) && Array.isArray(r.exercises),
  weights: (r) => isText(r.id) && isISODate(r.date) && isNumber(r.time) && isNumber(r.kg) && r.kg > 0,
  photos: (r) => isText(r.id) && typeof r.data === 'string' && typeof r.mime === 'string',
  kv: (r) => isText(r.key),
  devices: (r) => isText(r.id) && typeof r.name === 'string',
  hrMinutes: (r) => isNumber(r.t) && isNumber(r.hr),
  sleeps: (r) => isText(r.id) && isISODate(r.date) && isNumber(r.start) && isNumber(r.end),
  dailyHealth: (r) => isISODate(r.date),
}

const num = (v: unknown): number => (isNumber(v) ? v : 0)

/**
 * How recent a record is, for merging. Tables without an entry have no usable
 * timestamp, so on a clash the copy already on this device is kept.
 */
const FRESHNESS: Partial<Record<BackupTable, (r: Row) => number>> = {
  profile: (r) => num(r.updatedAt),
  meals: (r) => num(r.updatedAt),
  workouts: (r) => num(r.updatedAt),
  savedFoods: (r) => Math.max(num(r.lastUsed), num(r.createdAt)),
  dailyHealth: (r) => num(r.computedAt),
  devices: (r) => Math.max(num(r.lastSeenAt), num(r.lastSyncAt)),
  // The minute with more seconds of data is the more complete one.
  hrMinutes: (r) => num(r.n),
}

// ---------------------------------------------------------------- export

/** "ember-backup-2026-12-19.json" */
export function backupFileName(now: number = Date.now()): string {
  return `ember-backup-${todayISO(now)}.json`
}

/** A copy of a stored value with every `apiKey` emptied, at any depth. */
function withoutApiKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutApiKeys)
  if (!isObject(value)) return value
  const out: Row = {}
  for (const [key, inner] of Object.entries(value)) out[key] = key === 'apiKey' ? '' : withoutApiKeys(inner)
  return out
}

function photoBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return new Uint8Array(0)
}

/** JSON for an array, in pieces, so that a large table never has to exist as one string. */
function arrayParts(rows: readonly unknown[], perPiece = 200): string[] {
  const parts: string[] = ['[']
  for (let i = 0; i < rows.length; i += perPiece) {
    if (i > 0) parts.push(',')
    parts.push(JSON.stringify(rows.slice(i, i + perPiece)).slice(1, -1))
  }
  parts.push(']')
  return parts
}

/**
 * Everything on this device as one JSON file (see the top of this file for the
 * format). Read in a single transaction, so the copy is consistent. API keys
 * are left out.
 */
export async function exportBackup(now: number = Date.now()): Promise<Blob> {
  const tables = BACKUP_TABLES.map((name) => db.table<Row>(name))
  const data = await db.transaction('r', tables, () => Promise.all(tables.map((table) => table.toArray())))

  const parts: string[] = [`{"app":${JSON.stringify(BACKUP_APP)},"version":${BACKUP_VERSION},"exportedAt":${Math.round(now)},"tables":{`]
  BACKUP_TABLES.forEach((name, index) => {
    const rows = data[index] ?? []
    parts.push(`${index > 0 ? ',' : ''}${JSON.stringify(name)}:`)
    if (name === 'hrMinutes') {
      parts.push(`{"columns":${JSON.stringify(HR_COLUMNS)},"rows":`, ...arrayParts(rows.map((row) => HR_COLUMNS.map((column) => row[column] ?? (column === 'steps' ? null : 0))), 2000), '}')
    } else if (name === 'photos') {
      parts.push(...arrayParts(rows.map((row) => ({ ...row, data: bytesToBase64(photoBytes(row.data)) })), 1))
    } else if (name === 'kv') {
      const kept = rows.filter((row) => isText(row.key) && !isCacheKey(row.key))
      parts.push(...arrayParts(kept.map((row) => (row.key === SETTINGS_KEY ? { ...row, value: withoutApiKeys(row.value) } : row))))
    } else {
      parts.push(...arrayParts(rows))
    }
  })
  parts.push('}}')
  return new Blob(parts, { type: 'application/json' })
}

// ---------------------------------------------------------------- reading a file

interface ParsedBackup {
  exportedAt: number
  /** Rows as they were written: photos still carry base64. */
  tables: Record<BackupTable, Row[]>
}

function damaged(table: BackupTable): BackupError {
  return new BackupError(`This backup is damaged: ${TABLE_NOUN[table]} in it cannot be read. Nothing was changed. Export a new backup from the other device and try again.`)
}

function expandHrMinutes(value: unknown): unknown {
  if (!isObject(value) || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return value
  const columns = value.columns.filter((c): c is string => typeof c === 'string')
  if (columns.length !== value.columns.length) return null
  return value.rows.map((cells: unknown) => {
    if (!Array.isArray(cells)) return null
    const row: Row = {}
    columns.forEach((column, i) => {
      // A minute without a step count is written as null: unknown, not 0 steps.
      if (column === 'steps' && !isNumber(cells[i])) return
      row[column] = cells[i]
    })
    return row
  })
}

/** Read and check a backup file without touching the database. Throws BackupError. */
async function readBackup(file: Blob): Promise<ParsedBackup> {
  if (!(file instanceof Blob) || file.size === 0) throw new BackupError('This file is empty. Choose a file that was made with "Export a backup".')
  if (file.size > LARGE_FILE_BYTES) {
    const head = await file.slice(0, 256).text()
    if (!/^\s*\{\s*"app"\s*:\s*"ember"/.test(head)) throw new BackupError(NOT_A_BACKUP)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    throw new BackupError(NOT_A_BACKUP)
  }
  if (!isObject(parsed) || parsed.app !== BACKUP_APP || !isObject(parsed.tables)) throw new BackupError(NOT_A_BACKUP)
  const version = parsed.version
  if (!isNumber(version) || !Number.isInteger(version) || version < 1) throw new BackupError(NOT_A_BACKUP)
  if (version > BACKUP_VERSION) {
    throw new BackupError('This backup was made with a newer version of Ember. Update the app on this device, then import the file again.')
  }

  const tables = {} as Record<BackupTable, Row[]>
  for (const name of BACKUP_TABLES) {
    const raw = name === 'hrMinutes' ? expandHrMinutes(parsed.tables[name]) : parsed.tables[name]
    if (raw === undefined) {
      tables[name] = []
      continue
    }
    if (!Array.isArray(raw)) throw damaged(name)
    const valid = VALID[name]
    const key = PRIMARY_KEY[name]
    const seen = new Map<unknown, Row>()
    for (const row of raw as unknown[]) {
      if (!isObject(row) || !valid(row)) throw damaged(name)
      // Caches from another device are of no use here, even if a file carries them.
      if (name === 'kv' && isCacheKey(row.key as string)) continue
      seen.set(row[key], row)
    }
    tables[name] = [...seen.values()]
  }
  if (tables.profile.length > 1) throw damaged('profile')
  return { exportedAt: isNumber(parsed.exportedAt) ? parsed.exportedAt : 0, tables }
}

/**
 * What a backup file holds (records per table, the days it covers), without
 * importing anything. Rejects with a BackupError when the file is not a usable
 * Ember backup.
 */
export async function describeBackup(file: Blob): Promise<BackupSummary> {
  const backup = await readBackup(file)
  const counts = {} as Record<BackupTable, number>
  let total = 0
  for (const name of BACKUP_TABLES) {
    counts[name] = backup.tables[name].length
    total += counts[name]
  }
  let firstDay: ISODate | null = null
  let lastDay: ISODate | null = null
  const see = (day: ISODate) => {
    if (firstDay === null || day < firstDay) firstDay = day
    if (lastDay === null || day > lastDay) lastDay = day
  }
  for (const name of ['meals', 'water', 'workouts', 'weights', 'sleeps', 'dailyHealth'] as const) {
    for (const row of backup.tables[name]) see(row.date as ISODate)
  }
  for (const row of backup.tables.hrMinutes) see(toISODate(row.t as number))
  const profile = backup.tables.profile[0]
  return {
    exportedAt: backup.exportedAt,
    counts,
    total,
    firstDay,
    lastDay,
    hasProfile: profile !== undefined,
    ...(profile && isText(profile.name) ? { profileName: profile.name } : {}),
  }
}

// ---------------------------------------------------------------- import

function decodePhoto(row: Row): Row {
  try {
    const bytes = base64ToBytes(row.data as string)
    return { ...row, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }
  } catch {
    throw damaged('photos')
  }
}

/**
 * The settings to store after an import. Everything comes from the backup
 * except what ties this device to an AI service: API keys always stay as they
 * are here (a backup never carries them), and so does the custom provider's
 * address and model, so that an imported file can never point a stored key, or
 * the person's photos, at a different server.
 */
function settingsForImport(fromFile: unknown, onDevice: unknown): Row {
  const file = isObject(fromFile) ? fromFile : {}
  const fileAi = isObject(file.ai) ? file.ai : {}
  const fileProviders = isObject(fileAi.providers) ? fileAi.providers : {}
  const localAi = isObject(onDevice) && isObject(onDevice.ai) ? onDevice.ai : {}
  const localProviders = isObject(localAi.providers) ? localAi.providers : {}

  const providers: Row = {}
  for (const id of Object.keys(DEFAULT_SETTINGS.ai.providers) as AiProviderId[]) {
    const local = isObject(localProviders[id]) ? localProviders[id] : {}
    const incoming = isObject(fileProviders[id]) ? fileProviders[id] : {}
    const text = (v: unknown) => (typeof v === 'string' ? v : '')
    providers[id] =
      id === 'custom'
        ? { apiKey: text(local.apiKey), model: text(local.model), baseUrl: text(local.baseUrl) }
        : { apiKey: text(local.apiKey), model: text(incoming.model) }
  }
  const order = Array.isArray(fileAi.order) ? fileAi.order.filter((id) => typeof id === 'string') : DEFAULT_SETTINGS.ai.order
  return { ...file, ai: { order, providers } }
}

/**
 * Bring a backup file into this device's database, in one transaction: either
 * all of it is applied or nothing is.
 *
 * - 'replace' erases what is here and stores the backup's records instead.
 * - 'merge' adds what is missing; where both sides have a record, the one with
 *   the newer `updatedAt` (or the table's equivalent) is kept, and where a
 *   table has no timestamp the copy already here is kept. Settings on this
 *   device are left alone. The exception is a profile set up here after the
 *   backup was made (a new phone, or the Home Screen app beside a Safari tab,
 *   where setup is the only way in): it only stands in for the person's own,
 *   so the backup's profile and settings take its place, as with 'replace'.
 *
 * In both modes API keys stored on this device are never changed, and raw band
 * frames and caches, which a backup does not hold, are left as they are.
 * Rejects with a BackupError, worded for the person, when the file is not a
 * usable Ember backup.
 */
export async function importBackup(file: Blob, mode: ImportMode): Promise<ImportResult> {
  if (mode !== 'merge' && mode !== 'replace') throw new BackupError('Choose whether to merge the backup or replace what is here.')
  // All reading and decoding happens before the transaction opens: IndexedDB
  // transactions close as soon as code waits for anything else.
  const backup = await readBackup(file)
  const incoming = { ...backup.tables, photos: backup.tables.photos.map(decodePhoto) }

  const result: ImportResult = { mode, added: 0, updated: 0, kept: 0, tables: {} as Record<BackupTable, ImportCounts> }
  const tables = BACKUP_TABLES.map((name) => db.table<Row>(name))

  await db.transaction('rw', tables, async () => {
    // Read before the profile table is merged: a profile first saved after the backup was written is a stand-in.
    const here = mode === 'merge' ? await db.profile.get('me') : undefined
    const standIn = here !== undefined && backup.exportedAt > 0 && num(here.createdAt) > backup.exportedAt
    for (const name of BACKUP_TABLES) {
      const table = db.table<Row>(name)
      const key = PRIMARY_KEY[name]
      const counts: ImportCounts = { added: 0, updated: 0, kept: 0 }
      let rows = incoming[name]

      if (name === 'kv') {
        const localSettings = await db.kv.get(SETTINGS_KEY)
        if (mode === 'merge' && localSettings && !(standIn && rows.some((row) => row.key === SETTINGS_KEY))) {
          // Settings have no timestamp: the ones on this device win.
          rows = rows.filter((row) => row.key !== SETTINGS_KEY)
          if (rows.length !== incoming.kv.length) counts.kept += 1
        } else {
          const fromFile = rows.find((row) => row.key === SETTINGS_KEY)
          rows = rows.filter((row) => row.key !== SETTINGS_KEY)
          if (fromFile || localSettings) {
            const value = settingsForImport(fromFile?.value, localSettings?.value)
            await db.kv.put({ key: SETTINGS_KEY, value })
            if (localSettings) counts.updated += 1
            else counts.added += 1
          }
        }
      }

      if (mode === 'replace') {
        if (name === 'kv') await db.kv.filter((row) => !isCacheKey(row.key) && row.key !== SETTINGS_KEY).delete()
        else await table.clear()
        await table.bulkPut(rows)
        counts.added += rows.length
      } else {
        const existing = await table.bulkGet(rows.map((row) => row[key] as string | number))
        const fresh = FRESHNESS[name]
        const winners: Row[] = []
        rows.forEach((row, i) => {
          const current = existing[i]
          if (current === undefined) {
            winners.push(row)
            counts.added += 1
          } else if ((fresh && fresh(row) > fresh(current)) || (name === 'profile' && standIn)) {
            winners.push(row)
            counts.updated += 1
          } else {
            counts.kept += 1
          }
        })
        await table.bulkPut(winners)
      }

      result.tables[name] = counts
      result.added += counts.added
      result.updated += counts.updated
      result.kept += counts.kept
    }
  })
  return result
}
