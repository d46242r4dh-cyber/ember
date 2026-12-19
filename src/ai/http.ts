import type { AiProviderId } from '@/lib/types'
import { AiError, type AdapterDeps, type AiErrorKind, type AiReply, type AiRequest } from './types'

export interface HttpResult {
  status: number
  /** Parsed JSON body, or undefined when the body was not JSON. */
  body: unknown
  /** Value of the Retry-After header in seconds, when readable. */
  retryAfterSec: number | undefined
}

/**
 * One HTTP exchange with a provider. Never throws for an HTTP status; throws
 * AiError('aborted') when cancelled, and AiError('network') when the request
 * did not complete (offline, DNS, blocked by CORS, or timed out).
 */
export async function requestJson(
  deps: AdapterDeps,
  provider: AiProviderId,
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown },
  signal: AbortSignal | undefined,
): Promise<HttpResult> {
  if (signal?.aborted) throw new AiError('aborted', 'Cancelled.', { provider })
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, deps.timeoutMs)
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
    if (signal?.aborted) throw new AiError('aborted', 'Cancelled.', { provider })
    if (timedOut) throw new AiError('network', 'The AI service took too long to answer.', { provider })
    if (error instanceof AiError) throw error
    throw new AiError('network', 'Could not reach the AI service. Check the connection and try again.', { provider })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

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

interface Block {
  until: number
  why: string
}

function blockKey(provider: AiProviderId, scope: string, model: string): string {
  return `ai:block:${provider}:${scope}:${model}`
}

/**
 * Remember that a model should be skipped until a time (used up for the day,
 * not on the free tier, removed). `scope` is the fingerprint of the key the
 * fact was learned with, so a new key starts with a clean slate.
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
export function isFailure(value: AiReply | Failure): value is Failure {
  return 'error' in value
}

const STOP_KINDS: ReadonlySet<AiErrorKind> = new Set<AiErrorKind>(['aborted', 'bad-key', 'needs-verification', 'network', 'blocked', 'no-key'])
/** Blocks that a fresh day does not lift, so probing them is pointless. */
const LASTING_BLOCKS = new Set(['not found', 'not free', 'no images'])
const IMAGE_SUFFIX = '#image'

/**
 * Walk a provider's models in order until one answers (at most `maxModels` of them). Skips models that are
 * marked as used up or missing, remembers new such marks, stops at once on
 * failures another model cannot fix (a bad key, no connection, refused
 * content), and sits out one short per-minute rate limit before a second pass.
 */
export async function tryModels(
  deps: AdapterDeps,
  provider: AiProviderId,
  scope: string,
  ordered: readonly string[],
  request: Pick<AiRequest, 'images' | 'signal'>,
  attempt: (model: string) => Promise<AiReply | Failure>,
  maxModels = 8,
): Promise<AiReply> {
  const hasImages = request.images.length > 0
  const why = async (model: string): Promise<string | null> => {
    const whole = await blockedWhy(deps, provider, scope, model)
    if (whole !== null || !hasImages) return whole
    return blockedWhy(deps, provider, scope, model + IMAGE_SUFFIX)
  }

  let models: string[] = []
  let probe: string | undefined
  for (const model of ordered) {
    const reason = await why(model)
    if (reason === null) models.push(model)
    else if (probe === undefined && !LASTING_BLOCKS.has(reason)) probe = model
  }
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
    const skip = new Set<string>()
    for (const model of models) {
      let outcome: AiReply | Failure
      try {
        outcome = await attempt(model)
      } catch (error) {
        outcome = { error: error instanceof AiError ? error : new AiError('bad-response', 'Something went wrong reading the answer.', { provider }) }
      }
      if (!isFailure(outcome)) return outcome
      const error = outcome.error
      if (outcome.blockMs) {
        await blockModel(deps, provider, scope, outcome.blockImagesOnly ? model + IMAGE_SUFFIX : model, outcome.blockMs, outcome.blockWhy ?? '')
        skip.add(model)
      }
      if (outcome.stop || STOP_KINDS.has(error.kind)) throw error
      if (error.kind === 'rate-limit' && (!soonest || (error.retryAfterSec ?? 60) < (soonest.retryAfterSec ?? 60))) soonest = error
      failure = worse(failure, error)
    }
    // Report the shortest wait: that is when a retry first has a chance.
    if (failure?.kind === 'rate-limit' && soonest) failure = soonest
    const waitSec = failure?.kind === 'rate-limit' ? (failure.retryAfterSec ?? 60) : Number.POSITIVE_INFINITY
    const rest = models.filter((model) => !skip.has(model))
    // Every open model was busy for a moment: one short wait is better than failing.
    if (pass === 0 && maxWaitSec > 0 && waitSec <= maxWaitSec && rest.length > 0) {
      await pause((waitSec + 1) * 1000, request.signal)
      models = rest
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
