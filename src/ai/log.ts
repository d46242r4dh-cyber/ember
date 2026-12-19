/**
 * The request log: the last 50 HTTP requests to AI providers, kept on the
 * device in the kv table under 'ai:log' (an 'ai:' key, so never part of a
 * backup), for working out afterwards why a request on the phone was slow or
 * failed. An entry says when, which job, which provider, model and request
 * shape, what came back and how long it took. It never holds the key, the
 * prompt, the description, the photo or the answer, and every text in it is
 * scrubbed of anything that looks like a key.
 */
import { useMemo } from 'react'
import { getKv, setKv, useKv } from '@/lib/settings'
import type { AiProviderId } from '@/lib/types'
import { withTimeout } from './http'
import type { AiLogEntry, AiLogOutcome, AiTaskName } from './types'

export const AI_LOG_KEY = 'ai:log'
/** How many requests are kept. */
export const AI_LOG_LIMIT = 50
/** The longest reason kept, in characters. */
export const AI_LOG_REASON_MAX = 200
/** How long one read or write of the log may take before it is given up. */
const STORE_TIMEOUT_MS = 3_000

/** The job each request belonged to, as the log says it. */
export const AI_TASK_WORDS: Record<AiTaskName, string> = {
  'meal-photo': 'Meal photo',
  'meal-text': 'Described meal',
  'meal-refine': 'Correction',
  label: 'Nutrition label',
  'exercise-photo': 'Machine photo',
  coach: 'Coach note',
  test: 'Key check',
}

const OUTCOMES: ReadonlySet<string> = new Set<AiLogOutcome>([
  'answered',
  'busy',
  'timed out',
  'rate limited',
  'daily limit',
  'not available',
  'key refused',
  'offline',
  'cancelled',
  'blocked by the safety filter',
  'unreadable answer',
])
const PROVIDERS: ReadonlySet<string> = new Set<AiProviderId>(['gemini', 'groq', 'openrouter', 'custom'])
const TASKS: ReadonlySet<string> = new Set(Object.keys(AI_TASK_WORDS))

// ---------------------------------------------------------------- scrubbing

/** Strings that look like keys: Google (AIza..., AQ....), Groq (gsk_...), OpenAI-style (sk-...), and any bearer token. */
const KEY_LIKE: readonly RegExp[] = [/AIza[0-9A-Za-z_-]{20,}/g, /\bAQ\.[0-9A-Za-z_-]{20,}/g, /\bgsk_[0-9A-Za-z_-]+/g, /\bsk-[0-9A-Za-z_-]+/g]
const BEARER = /\b(bearer)\s+[^\s"',;]+/gi

/**
 * `text` with the given secrets (the person's keys) and anything that looks
 * like a key replaced by "[key]". Secrets shorter than four characters are
 * not matched on their own, so a stray one-letter key cannot garble the text;
 * the patterns still apply.
 */
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    const trimmed = typeof secret === 'string' ? secret.trim() : ''
    if (trimmed.length >= 4) out = out.split(trimmed).join('[key]')
  }
  for (const pattern of KEY_LIKE) out = out.replace(pattern, '[key]')
  return out.replace(BEARER, (_match, word: string) => `${word} [key]`)
}

function cleanText(text: unknown, secrets: readonly string[], max = Number.POSITIVE_INFINITY): string {
  const one = scrubSecrets(typeof text === 'string' ? text : '', secrets).replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one
}

/** An entry fit to keep: every text scrubbed and on one line, the reason cut to 200 characters, the time whole. */
export function cleanLogEntry(entry: AiLogEntry, secrets: readonly string[] = []): AiLogEntry {
  return {
    at: Math.round(entry.at),
    task: entry.task,
    provider: entry.provider,
    model: cleanText(entry.model, secrets, 120),
    variant: cleanText(entry.variant, secrets, 40),
    status: typeof entry.status === 'number' && Number.isFinite(entry.status) ? Math.round(entry.status) : null,
    failure: entry.failure === null ? null : cleanText(entry.failure, secrets, 40),
    ms: Math.max(0, Math.round(Number.isFinite(entry.ms) ? entry.ms : 0)),
    outcome: entry.outcome,
    reason: cleanText(entry.reason, secrets, AI_LOG_REASON_MAX),
  }
}

function isEntry(value: unknown): value is AiLogEntry {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return (
    typeof e.at === 'number' &&
    typeof e.task === 'string' &&
    TASKS.has(e.task) &&
    typeof e.provider === 'string' &&
    PROVIDERS.has(e.provider) &&
    typeof e.model === 'string' &&
    typeof e.variant === 'string' &&
    (e.status === null || typeof e.status === 'number') &&
    (e.failure === null || typeof e.failure === 'string') &&
    typeof e.ms === 'number' &&
    typeof e.outcome === 'string' &&
    OUTCOMES.has(e.outcome) &&
    typeof e.reason === 'string'
  )
}

/** The well-formed entries of a stored log, oldest first. Anything else is dropped. */
export function readLogEntries(value: unknown): AiLogEntry[] {
  return Array.isArray(value) ? value.filter(isEntry) : []
}

// ---------------------------------------------------------------- storage

/** Where the log is kept. Both calls may reject; a rejected read means "unknown", never "empty". */
export interface AiLogStore {
  read(): Promise<unknown>
  write(entries: AiLogEntry[]): Promise<void>
}

/**
 * The kv table, with a time limit on each call: an iPhone can leave IndexedDB
 * hanging after the page has been in the background, and the log must never
 * wait on it. A read that times out rejects, so the entry is dropped rather
 * than the log overwritten.
 */
export const kvLogStore: AiLogStore = {
  read: () => withTimeout(getKv<unknown>(AI_LOG_KEY, []), STORE_TIMEOUT_MS, () => Promise.reject(new Error('The log could not be read in time.'))),
  write: (entries) => withTimeout(setKv(AI_LOG_KEY, entries), STORE_TIMEOUT_MS, () => Promise.reject(new Error('The log could not be written in time.'))),
}

/** Every change to the log goes through this chain, one at a time, so requests that finish together are all kept. */
let chain: Promise<void> = Promise.resolve()

function queue(change: () => Promise<void>): Promise<void> {
  const next = chain.then(change).catch(() => {})
  chain = next
  return next
}

/**
 * Add one request to the log. Meant to be fired and forgotten: it never
 * rejects, and when the store does not answer the entry is simply dropped.
 */
export function appendAiLog(entry: AiLogEntry, store: AiLogStore = kvLogStore): Promise<void> {
  const clean = cleanLogEntry(entry)
  return queue(async () => {
    const kept = readLogEntries(await store.read())
    await store.write([...kept, clean].slice(-AI_LOG_LIMIT))
  })
}

/** Empty the log. Resolves with what was in it, for an Undo; with nothing when the store did not answer. */
export async function clearAiLog(store: AiLogStore = kvLogStore): Promise<AiLogEntry[]> {
  let removed: AiLogEntry[] = []
  await queue(async () => {
    const kept = readLogEntries(await store.read())
    await store.write([])
    removed = kept
  })
  return removed
}

/** Put back entries taken out by clearAiLog, ahead of anything logged since. */
export function restoreAiLog(entries: readonly AiLogEntry[], store: AiLogStore = kvLogStore): Promise<void> {
  return queue(async () => {
    const since = readLogEntries(await store.read())
    await store.write([...readLogEntries(entries), ...since].slice(-AI_LOG_LIMIT))
  })
}

/** The log as it is stored, oldest first; live, so a screen updates as requests are made. Undefined while loading. */
export function useAiLog(): AiLogEntry[] | undefined {
  const value = useKv<unknown>(AI_LOG_KEY, [])
  return useMemo(() => (value === undefined ? undefined : readLogEntries(value)), [value])
}

// ---------------------------------------------------------------- words

const pad = (n: number) => String(n).padStart(2, '0')

function stamp(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** "8.0 s" */
export function logSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`
}

/** Whose list of models a list request fetched. */
const LIST_WORDS: Record<AiProviderId, string> = {
  gemini: "Google's list of models",
  groq: "Groq's list of models",
  openrouter: "OpenRouter's list of models",
  custom: "The service's list of models",
}

/** One request as a screen lists it, in plain words. */
export interface AiLogLine {
  /** Stays the same for this request while the log grows. */
  key: string
  at: number
  /** The model asked, or whose list of models was fetched. */
  what: string
  /** "Answered", "Busy", "Timed out", … */
  outcome: string
  /** good for an answer, plain for a request the person cancelled, warn for every failure. */
  tone: 'good' | 'warn' | 'plain'
  /** "8.0 s" */
  seconds: string
  /** The job it was for: "Described meal". */
  task: string
}

/** The latest `count` requests of a stored log (oldest first), newest first, in words for a screen. */
export function recentAiRequests(entries: readonly AiLogEntry[], count = 10): AiLogLine[] {
  const seen = new Map<number, number>()
  const lines = readLogEntries(entries).map((e): AiLogLine => {
    const twin = seen.get(e.at) ?? 0
    seen.set(e.at, twin + 1)
    return {
      key: `${e.at}.${twin}`,
      at: e.at,
      what: e.model || LIST_WORDS[e.provider],
      outcome: `${e.outcome.charAt(0).toUpperCase()}${e.outcome.slice(1)}`,
      tone: e.outcome === 'answered' ? 'good' : e.outcome === 'cancelled' ? 'plain' : 'warn',
      seconds: logSeconds(e.ms),
      task: AI_TASK_WORDS[e.task],
    }
  })
  return count > 0 ? lines.slice(-count).reverse() : []
}

/**
 * The log as plain text for sharing, newest first, one line per request:
 * time | job | provider model (shape) | HTTP status or failure | time taken | outcome | reason.
 * Scrubbed once more on the way out, with the keys the caller passes.
 */
export function formatAiLog(entries: readonly AiLogEntry[], options: { version?: string; secrets?: readonly string[] } = {}): string {
  const rows = readLogEntries(entries)
  if (rows.length === 0) return 'Ember AI requests: none yet'
  const secrets = options.secrets ?? []
  const lines = [`Ember AI requests, newest first: ${rows.length}`]
  if (options.version) lines.push(`Version ${options.version}`)
  lines.push('')
  for (const e of [...rows].reverse()) {
    const what = e.model ? `${e.provider} ${e.model} (${e.variant})` : `${e.provider} list of models`
    const answer = e.status !== null ? `HTTP ${e.status}` : (e.failure ?? 'no answer')
    const parts = [stamp(e.at), AI_TASK_WORDS[e.task], what, answer, logSeconds(e.ms), e.outcome]
    if (e.reason) parts.push(e.reason)
    lines.push(scrubSecrets(parts.join(' | '), secrets))
  }
  return lines.join('\n')
}
