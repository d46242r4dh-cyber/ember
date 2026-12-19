import type { AiProviderId } from '@/lib/types'
import { AiError, type AdapterDeps } from './types'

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
    const response = await deps.fetch(url, {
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
    const retryAfterSec = retryHeader && Number.isFinite(Number(retryHeader)) ? Number(retryHeader) : undefined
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

/** Remember that a model should be skipped until a time (used up for the day, not on the free tier, removed). */
export async function blockModel(deps: AdapterDeps, provider: AiProviderId, model: string, forMs: number, why: string): Promise<void> {
  const block: Block = { until: deps.now() + forMs, why }
  await deps.memory.set(`ai:block:${provider}:${model}`, block).catch(() => {})
}

export async function isBlocked(deps: AdapterDeps, provider: AiProviderId, model: string): Promise<boolean> {
  try {
    const block = (await deps.memory.get(`ai:block:${provider}:${model}`)) as Block | undefined
    return Boolean(block && typeof block.until === 'number' && block.until > deps.now())
  } catch {
    return false
  }
}

/** Keep the more useful of two failures to show the person when every model failed. */
export function worse(a: AiError | undefined, b: AiError): AiError {
  if (!a) return b
  const rank: Record<string, number> = { quota: 5, 'rate-limit': 4, blocked: 3, 'bad-response': 2, unavailable: 1 }
  return (rank[b.kind] ?? 0) >= (rank[a.kind] ?? 0) ? b : a
}
