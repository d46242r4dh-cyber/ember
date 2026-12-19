import type { AiProviderId } from '@/lib/types'
import { isRecord, str } from './json'
import {
  AiError,
  type AdapterDeps,
  type AiErrorKind,
  type AiLogEntry,
  type AiLogOutcome,
  type AiMoveOn,
  type AiProgress,
  type AiReply,
  type AiRequest,
  type AiRun,
  type AiTaskName,
} from './types'

export interface HttpResult {
  status: number
  /** Parsed JSON body, or undefined when the body was not JSON. */
  body: unknown
  /** Value of the Retry-After header in seconds, when readable. */
  retryAfterSec: number | undefined
}

// ---------------------------------------------------------------- time

/** The most models one tap may ask, across every provider: each try uploads the request again and costs the person time. */
export const MAX_MODELS = 4
/** How long a model that answered "overloaded" (5xx), or nothing within its time, is skipped. */
export const BUSY_MS = 10 * 60_000
/** A model is only asked with at least this much of the task's time left. */
export const MIN_TRY_MS = 5_000
/** The first model asked may use at most this share of the task's time, so a second model still has a chance. */
export const FIRST_MODEL_SHARE = 0.6
/** How long fetching a list of models may take before the built-in list is used instead. */
export const MODEL_LIST_MS = 10_000
/** A request is not sent with less than this left for its model: no model answers that fast. */
const MIN_SEND_MS = 1_000

/**
 * Settles like `promise`, unless it takes longer than `ms`: then settles with
 * what `onTimeout` returns or throws. `promise` is left to finish on its own.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      Promise.resolve().then(onTimeout).then(resolve, reject)
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export interface RunOptions {
  task: AiTaskName
  /** deps.now() when the task started. */
  started: number
  budgetMs: number
  maxModels?: number
  onProgress?: (progress: AiProgress) => void
  /** Keeps one finished request; see AiRun.log. */
  log?: (entry: AiLogEntry) => void
  /** True once the task has been stopped at its deadline. */
  expired?: () => boolean
}

/** The shared state of one task (one tap): its deadline, the models asked so far, progress and log. */
export function createRun(options: RunOptions): AiRun {
  const { task, started, budgetMs } = options
  return {
    task,
    started,
    budgetMs,
    deadline: started + budgetMs,
    expired: options.expired ?? (() => false),
    asked: new Set<string>(),
    maxModels: options.maxModels ?? MAX_MODELS,
    reserve: 0,
    leaving: undefined,
    report(progress) {
      try {
        options.onProgress?.(progress)
      } catch {
        // A screen that fails to show a step must not stop the request.
      }
    },
    log(entry) {
      try {
        options.log?.({ ...entry, task })
      } catch {
        // The log never gets in the way.
      }
    },
  }
}

/** The task ran out of time. One clear error, whatever was going on at that moment. */
export function deadlineError(run: AiRun, provider: AiProviderId | undefined, now: number): AiError {
  const afterSec = Math.max(1, Math.round((now - run.started) / 1000))
  return new AiError('timeout', `Stopped after ${afterSec} seconds.`, { provider, afterSec })
}

/** One model gave no answer within its share of the time: treated as busy, and the walk moves on. */
export function slowAnswer(provider: AiProviderId, ms: number): AiError {
  const seconds = Math.max(1, Math.round(ms / 1000))
  return new AiError('unavailable', `No answer within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`, { provider, code: 'slow' })
}

/** Errors raised before anything was sent: nothing to log. */
const unsent = new WeakSet<object>()

function notSent(error: AiError): AiError {
  unsent.add(error)
  return error
}

function stopped(deps: AdapterDeps, provider: AiProviderId): AiError {
  return deps.run?.expired() ? deadlineError(deps.run, provider, deps.now()) : new AiError('aborted', 'Cancelled.', { provider })
}

/**
 * One HTTP exchange with a provider. Never throws for an HTTP status. Throws
 * AiError 'aborted' when cancelled, 'network' when the request did not
 * complete (offline, DNS, blocked by CORS), 'timeout' when the task's
 * deadline passed, and 'unavailable' with code 'slow' when the model gave no
 * answer within its own time (deps.answerBy, at most deps.timeoutMs).
 */
export async function requestJson(
  deps: AdapterDeps,
  provider: AiProviderId,
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown },
  signal: AbortSignal | undefined,
): Promise<HttpResult> {
  if (signal?.aborted) throw notSent(stopped(deps, provider))
  const run = deps.run
  const now = deps.now()
  let limit = deps.timeoutMs
  let cause: 'own' | 'model' | 'deadline' = 'own'
  if (deps.answerBy !== undefined && deps.answerBy - now < limit) {
    limit = deps.answerBy - now
    cause = 'model'
  }
  if (run && run.deadline - now <= limit) {
    limit = run.deadline - now
    cause = 'deadline'
  }
  if (cause !== 'own' && limit < MIN_SEND_MS) {
    if (cause === 'deadline' && run) throw notSent(deadlineError(run, provider, now))
    throw notSent(new AiError('unavailable', 'There was no time left to ask this model.', { provider }))
  }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, limit)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    // Called as a plain function: browsers reject window.fetch invoked as a method of another object.
    const doFetch = deps.fetch
    const response = await doFetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    })
    const text = await response.text()
    let body: unknown
    try {
      body = text ? (JSON.parse(text) as unknown) : undefined
    } catch {
      body = undefined
    }
    const retryHeader = response.headers.get('retry-after')
    const retryNumber = retryHeader ? Number(retryHeader) : Number.NaN
    const retryAfterSec = Number.isFinite(retryNumber) && retryNumber >= 0 ? retryNumber : undefined
    return { status: response.status, body, retryAfterSec }
  } catch (error) {
    if (timedOut) {
      if (cause === 'deadline' && run) throw deadlineError(run, provider, deps.now())
      throw slowAnswer(provider, limit)
    }
    if (signal?.aborted) throw stopped(deps, provider)
    if (error instanceof AiError) throw error
    throw new AiError('network', 'Could not reach the AI service. Check the connection and try again.', { provider })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

// ---------------------------------------------------------------- the log

/** The provider's own words about a failure, from an error body; '' when it gave none. */
export function providerMessage(body: unknown, status: number): string {
  const root = Array.isArray(body) ? body[0] : body
  if (!isRecord(root)) return ''
  const error = root.error
  if (typeof error === 'string') return error.trim()
  if (isRecord(error)) return str(error.message) || str(error.status) || str(error.type)
  // A successful answer is never quoted: it holds the reply.
  if (status >= 200 && status < 300) return ''
  return str(root.message) || str(root.detail)
}

/** What became of one request, in the log's words. */
export function logOutcome(error: AiError | undefined, failure?: Failure): AiLogOutcome {
  if (!error) return 'answered'
  if (error.code === 'slow' || error.kind === 'timeout') return 'timed out'
  if (error.code === 'busy') return 'busy'
  switch (error.kind) {
    case 'rate-limit':
      return 'rate limited'
    case 'quota':
      return failure?.blockWhy === 'not free' ? 'not available' : 'daily limit'
    case 'bad-key':
    case 'needs-verification':
    case 'no-key':
      return 'key refused'
    case 'network':
      return 'offline'
    case 'aborted':
      return 'cancelled'
    case 'blocked':
      return 'blocked by the safety filter'
    case 'bad-response':
      return 'unreadable answer'
    default:
      return 'not available'
  }
}

function transportFailure(error: AiError): string {
  if (error.kind === 'network') return 'network'
  if (error.kind === 'timeout' || error.code === 'slow') return 'timeout'
  if (error.kind === 'aborted') return 'aborted'
  return error.kind
}

function record(deps: AdapterDeps, provider: AiProviderId, what: { model: string; variant: string }, at: number, result: HttpResult | undefined, failure: Failure | undefined, thrown: unknown): void {
  const run = deps.run
  if (!run) return
  const error = failure?.error ?? (thrown === undefined ? undefined : thrown instanceof AiError ? thrown : new AiError('bad-response', 'Something went wrong reading the answer.', { provider }))
  run.log({
    at,
    provider,
    model: what.model,
    variant: what.variant,
    status: result ? result.status : null,
    failure: !result && error ? transportFailure(error) : null,
    ms: Math.max(0, deps.now() - at),
    outcome: logOutcome(error, failure),
    reason: error ? (result ? providerMessage(result.body, result.status) : '') || error.message : '',
  })
}

/**
 * One logged request: send it, let `judge` read the answer (a reply, a
 * Failure, or anything else; it may throw an AiError), keep one entry in the
 * task's log, and return what `judge` made of it. Requests that never left
 * (cancelled before, no time left) are not logged.
 */
export async function exchange<T>(
  deps: AdapterDeps,
  provider: AiProviderId,
  what: { model: string; variant: string },
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown },
  signal: AbortSignal | undefined,
  judge: (result: HttpResult) => T | Promise<T>,
): Promise<T> {
  const at = deps.now()
  let result: HttpResult | undefined
  try {
    result = await requestJson(deps, provider, url, init, signal)
    const judged = await judge(result)
    record(deps, provider, what, at, result, isFailure(judged) ? judged : undefined, undefined)
    return judged
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && unsent.has(error))) record(deps, provider, what, at, result, undefined, error)
    throw error
  }
}

/** What the log calls a request for the list of models. */
export const LIST_REQUEST = { model: '', variant: 'list' } as const

// ---------------------------------------------------------------- keys

/**
 * A key that holds characters no key has (curly quotes, an invisible space
 * picked up when copying) cannot even be put in a request header: fetch
 * throws before anything is sent, which looks like a lost connection. Say
 * what is really wrong instead.
 */
export function checkKeyCharacters(provider: AiProviderId, apiKey: string): void {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (key && !/^[\x21-\x7E]+$/.test(key)) {
    throw notSent(new AiError('bad-key', 'The key holds characters that no key has.', { provider, code: 'key-characters' }))
  }
}

// ---------------------------------------------------------------- helpers

/** Resolves after `ms`, or rejects with AiError('aborted') if the signal fires first. */
export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiError('aborted', 'Cancelled.'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AiError('aborted', 'Cancelled.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Short stable fingerprint of a secret, for cache keys. Not reversible to the key. */
export function fingerprint(secret: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < secret.length; i++) {
    h ^= secret.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** Milliseconds until the next midnight in US Pacific time, when Google's daily free quotas reset. */
export function msUntilPacificMidnight(now: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date(now))
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
    const elapsed = (part('hour') % 24) * 3600 + part('minute') * 60 + part('second')
    return Math.max(60_000, (86_400 - elapsed) * 1000)
  } catch {
    return 6 * 3_600_000
  }
}

// ---------------------------------------------------------------- blocks

interface Block {
  until: number
  why: string
}

function blockKey(provider: AiProviderId, scope: string, model: string): string {
  return `ai:block:${provider}:${scope}:${model}`
}

/**
 * Remember that a model should be skipped until a time (used up for the day,
 * not on the free tier, removed, busy). `scope` is the fingerprint of the key
 * the fact was learned with, so a new key starts with a clean slate.
 */
export async function blockModel(deps: AdapterDeps, provider: AiProviderId, scope: string, model: string, forMs: number, why: string): Promise<void> {
  if (!(forMs > 0)) return
  const block: Block = { until: deps.now() + forMs, why }
  await deps.memory.set(blockKey(provider, scope, model), block).catch(() => {})
}

/** Why a model is being skipped right now, or null when it is not. */
export async function blockedWhy(deps: AdapterDeps, provider: AiProviderId, scope: string, model: string): Promise<string | null> {
  try {
    const block = (await deps.memory.get(blockKey(provider, scope, model))) as Block | undefined
    if (block && typeof block.until === 'number' && block.until > deps.now()) return typeof block.why === 'string' ? block.why : ''
    return null
  } catch {
    return null
  }
}

/** True while a model is marked to be skipped. */
export async function isBlocked(deps: AdapterDeps, provider: AiProviderId, scope: string, model: string): Promise<boolean> {
  return (await blockedWhy(deps, provider, scope, model)) !== null
}

const RANK: Partial<Record<AiErrorKind, number>> = { 'rate-limit': 5, quota: 4, blocked: 3, 'bad-response': 2, unavailable: 1 }

/**
 * Keep the more useful of two failures to show the person when every model or
 * provider failed. A per-minute limit outranks a used-up daily allowance:
 * when one model is merely busy, "try again in a moment" is the true answer.
 */
export function worse(a: AiError | undefined, b: AiError): AiError {
  if (!a) return b
  return (RANK[b.kind] ?? 0) >= (RANK[a.kind] ?? 0) ? b : a
}

/** What an adapter learned from one failed attempt with one model. */
export interface Failure {
  error: AiError
  /** Try the next request shape with the same model. */
  nextVariant?: boolean
  /** Skip straight to the request shapes that carry the schema in the prompt. */
  promptVariant?: boolean
  /** Skip this model for this long. */
  blockMs?: number
  blockWhy?: string
  /** The block applies only to requests that carry a picture. */
  blockImagesOnly?: boolean
  /** No other model of this provider can do better (the account, not the model, is the problem). */
  stop?: boolean
}

/** True when a value is a Failure rather than a reply. */
export function isFailure(value: unknown): value is Failure {
  return typeof value === 'object' && value !== null && 'error' in value && (value as { error: unknown }).error instanceof AiError
}

const STOP_KINDS: ReadonlySet<AiErrorKind> = new Set<AiErrorKind>(['aborted', 'bad-key', 'needs-verification', 'network', 'blocked', 'no-key', 'timeout', 'storage'])
/** Blocks that a fresh day does not lift, so probing them is pointless. */
const LASTING_BLOCKS = new Set(['not found', 'not free', 'no images'])
const IMAGE_SUFFIX = '#image'

/** Why the walk left a model, for the words under the spinner. */
function whyLeft(error: AiError): AiMoveOn {
  if (error.code === 'slow') return 'slow'
  if (error.code === 'busy') return 'busy'
  if (error.kind === 'rate-limit' || error.kind === 'quota') return 'limit'
  if (error.kind === 'bad-response') return 'unreadable'
  return 'unavailable'
}

/** Say which model is being asked; after a model that did not help, say that too. */
function announce(run: AiRun, provider: AiProviderId, model: string): void {
  const left = run.leaving
  run.leaving = undefined
  run.report(left && left.model !== model ? { step: 'next', provider, model: left.model, why: left.why, next: model } : { step: 'asking', provider, model })
}

/**
 * Walk a provider's models in order until one answers (at most `maxModels`
 * of them, and within a task at most the task's allowance). Skips models that
 * are marked as used up, missing or busy, remembers new such marks, stops at
 * once on failures another model cannot fix (a bad key, no connection,
 * refused content, the task's deadline), and sits out one short per-minute
 * rate limit before a second pass when the deadline leaves room for it.
 *
 * Within a task (deps.run) the first model asked may use at most 60% of the
 * task's time and later ones the rest; a model that answers "overloaded" or
 * not at all in its time is skipped for ten minutes.
 */
export async function tryModels(
  deps: AdapterDeps,
  provider: AiProviderId,
  scope: string,
  ordered: readonly string[],
  request: Pick<AiRequest, 'images' | 'signal'>,
  attempt: (model: string, deps: AdapterDeps) => Promise<AiReply | Failure>,
  maxModels = MAX_MODELS,
): Promise<AiReply> {
  const run = deps.run
  const hasImages = request.images.length > 0
  const why = async (model: string): Promise<string | null> => {
    const whole = await blockedWhy(deps, provider, scope, model)
    if (whole !== null || !hasImages) return whole
    return blockedWhy(deps, provider, scope, model + IMAGE_SUFFIX)
  }

  const reasons = await Promise.all(ordered.map(why))
  let models: string[] = []
  let probe: string | undefined
  ordered.forEach((model, index) => {
    const reason = reasons[index] ?? null
    if (reason === null) models.push(model)
    else if (probe === undefined && !LASTING_BLOCKS.has(reason)) probe = model
  })
  // Everything is marked as used up. The marks may be stale (a new plan, a reset), so ask one model, not all of them.
  if (models.length === 0) models = ordered.slice(0, 1).map((first) => probe ?? first)
  if (models.length === 0) throw new AiError('unavailable', 'There is no model to ask.', { provider })
  // Every try uploads the request again, so a bad day must not turn into dozens of calls.
  models = models.slice(0, Math.max(1, maxModels))

  const maxWaitSec = deps.maxWaitSec ?? 20
  const pause = deps.sleep ?? sleep
  for (let pass = 0; pass < 2; pass++) {
    let failure: AiError | undefined
    let soonest: AiError | undefined
    /** Asked in this pass and not marked to be skipped: worth asking again after a wait. */
    const open: string[] = []
    for (const model of models) {
      let modelDeps = deps
      if (run) {
        const id = `${provider} ${model}`
        // The task's allowance of models is spent (some is kept for the providers still to come).
        if (!run.asked.has(id) && run.asked.size >= run.maxModels - run.reserve) break
        const now = deps.now()
        if (run.deadline - now < MIN_TRY_MS) throw deadlineError(run, provider, now)
        const first = run.asked.size === 0
        run.asked.add(id)
        modelDeps = { ...deps, answerBy: first ? Math.min(run.deadline, now + FIRST_MODEL_SHARE * run.budgetMs) : run.deadline }
        announce(run, provider, model)
      }
      let outcome: AiReply | Failure
      try {
        outcome = await attempt(model, modelDeps)
      } catch (error) {
        outcome = { error: error instanceof AiError ? error : new AiError('bad-response', 'Something went wrong reading the answer.', { provider }) }
      }
      if (!isFailure(outcome)) return outcome
      const error = outcome.error
      const busy = error.code === 'busy' || error.code === 'slow'
      const blockMs = outcome.blockMs ?? (busy ? BUSY_MS : undefined)
      if (blockMs) {
        // Not awaited: a slow device store must not hold up the next model.
        void blockModel(deps, provider, scope, outcome.blockImagesOnly ? model + IMAGE_SUFFIX : model, blockMs, outcome.blockWhy ?? (busy ? 'busy' : ''))
      } else {
        open.push(model)
      }
      if (outcome.stop || STOP_KINDS.has(error.kind)) throw error
      if (error.kind === 'rate-limit' && (!soonest || (error.retryAfterSec ?? 60) < (soonest.retryAfterSec ?? 60))) soonest = error
      failure = worse(failure, error)
      if (run) run.leaving = { model, why: whyLeft(error) }
    }
    // Report the shortest wait: that is when a retry first has a chance.
    if (failure?.kind === 'rate-limit' && soonest) failure = soonest
    const waitSec = failure?.kind === 'rate-limit' ? (failure.retryAfterSec ?? 60) : Number.POSITIVE_INFINITY
    const waitMs = (waitSec + 1) * 1000
    const fits = !run || deps.now() + waitMs + MIN_TRY_MS <= run.deadline
    // Every open model was busy for a moment: one short wait is better than failing.
    if (pass === 0 && maxWaitSec > 0 && waitSec <= maxWaitSec && open.length > 0 && fits) {
      if (run) {
        run.leaving = undefined
        run.report({ step: 'waiting', provider, seconds: waitSec + 1 })
      }
      try {
        await pause(waitMs, request.signal)
      } catch (error) {
        if (run?.expired()) throw deadlineError(run, provider, deps.now())
        throw error
      }
      models = open
      continue
    }
    throw failure ?? new AiError('unavailable', 'No model answered.', { provider })
  }
  throw new AiError('unavailable', 'No model answered.', { provider })
}

/**
 * Seconds to wait, read from provider prose such as "Please try again in
 * 7.2s", "try again in 1m26.4s" or "retry in 450ms". Undefined when the text
 * names no wait.
 */
export function retrySecondsFromText(text: string): number | undefined {
  const match = /(?:try again|retry)(?: after| in)?\s+(?:about\s+)?((?:\d+(?:\.\d+)?\s*(?:ms|h|m|s)\s*)+)/i.exec(text)
  if (!match?.[1]) return undefined
  let seconds = 0
  for (const part of match[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi)) {
    const value = Number(part[1])
    const unit = (part[2] ?? '').toLowerCase()
    seconds += unit === 'ms' ? value / 1000 : unit === 'h' ? value * 3600 : unit === 'm' ? value * 60 : value
  }
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}
