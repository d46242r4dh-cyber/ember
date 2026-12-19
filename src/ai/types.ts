import type { AiProviderId, AiProviderSettings } from '@/lib/types'

/** The subset of JSON Schema that every supported provider accepts. */
export type JsonSchema =
  | { type: 'object'; properties: Record<string, JsonSchema>; required: string[]; description?: string }
  | { type: 'array'; items: JsonSchema; description?: string }
  | { type: 'string'; enum?: string[]; description?: string }
  | { type: 'number'; description?: string }
  | { type: 'boolean'; description?: string }

export interface AiImage {
  /** e.g. image/jpeg */
  mime: string
  /** Base64 without a data: prefix. */
  base64: string
}

export type AiTaskName = 'meal-photo' | 'meal-text' | 'meal-refine' | 'label' | 'exercise-photo' | 'coach' | 'test'

export interface AiRequest {
  /** Names the job in logs and picks the model order ('light' jobs use the smaller models first). */
  task: AiTaskName
  weight: 'full' | 'light'
  system: string
  text: string
  images: AiImage[]
  schema: JsonSchema
  /** Name for the schema, required by OpenAI-style APIs. */
  schemaName: string
  maxOutputTokens: number
  /** How much image detail the model should look at. Labels need 'high'. */
  detail: 'medium' | 'high'
  signal?: AbortSignal
  /** Told about each step while the request runs, so a screen can say what is happening. Must not throw; anything it throws is ignored. */
  onProgress?: (progress: AiProgress) => void
}

/** Why the walk left a model for the next one. */
export type AiMoveOn = 'busy' | 'slow' | 'limit' | 'unavailable' | 'unreadable'

/** One step of a running request, in the order they happen. describeAiProgress (./progress) puts it in words. */
export type AiProgress =
  /** Fetching the list of models the key can use. Skipped while the list is cached. */
  | { step: 'models'; provider: AiProviderId }
  /** Sending the request to a model. */
  | { step: 'asking'; provider: AiProviderId; model: string }
  /** `model` did not help (busy, slow, out of allowance...); `next` is being asked now. */
  | { step: 'next'; provider: AiProviderId; model: string; why: AiMoveOn; next: string }
  /** Sitting out a per-minute limit before asking again. */
  | { step: 'waiting'; provider: AiProviderId; seconds: number }

/** What became of one logged HTTP request, in words. */
export type AiLogOutcome =
  | 'answered'
  | 'busy'
  | 'timed out'
  | 'rate limited'
  | 'daily limit'
  | 'not available'
  | 'key refused'
  | 'offline'
  | 'cancelled'
  | 'blocked by the safety filter'
  | 'unreadable answer'

/**
 * One HTTP request to an AI provider, as kept in the request log (kv 'ai:log').
 * Never holds the key, the prompt, the description, the photo or the answer.
 */
export interface AiLogEntry {
  /** When the request was sent, epoch milliseconds. */
  at: number
  task: AiTaskName
  provider: AiProviderId
  /** The model asked; empty for the list of models. */
  model: string
  /** The request shape (a variant name), or 'list' for the list of models. */
  variant: string
  /** HTTP status of the answer, or null when none came back. */
  status: number | null
  /** Why no answer came back ('network', 'timeout', 'aborted'), or null when one did. */
  failure: string | null
  /** Milliseconds from sending to the answer or the failure. */
  ms: number
  outcome: AiLogOutcome
  /** A short reason: the provider's own error message when there was one. At most 200 characters. */
  reason: string
}

export interface AiReply {
  /** The parsed JSON the model returned. Untrusted: validate before use. */
  json: unknown
  provider: AiProviderId
  model: string
}

export type AiErrorKind =
  /** No provider has a key yet. */
  | 'no-key'
  /** The provider rejected the key. */
  | 'bad-key'
  /** The provider wants the account verified before the free tier works. */
  | 'needs-verification'
  /** Too many requests right now; try again shortly. */
  | 'rate-limit'
  /** The free allowance for today is used up. */
  | 'quota'
  /** The request never reached the provider (offline, blocked, or the provider does not allow browser calls). */
  | 'network'
  /** The provider refused the content. */
  | 'blocked'
  /** The reply could not be understood. */
  | 'bad-response'
  /** The model or service is not available. */
  | 'unavailable'
  /** The whole task ran out of time (models slow or busy); `afterSec` says how long it ran. */
  | 'timeout'
  /** The device's own storage did not answer in time; reloading the page usually fixes it. */
  | 'storage'
  | 'aborted'

/** A finer reason inside a kind, for the words shown. */
export type AiErrorCode =
  /** The service answered that the model is overloaded or failing (5xx). */
  | 'busy'
  /** The model gave no answer within its share of the time. */
  | 'slow'
  /** The pasted key holds characters no key has (curly quotes, invisible spaces). Nothing was sent. */
  | 'key-characters'
  /** The provider does not offer its free plan where the person is. */
  | 'region'

export class AiError extends Error {
  readonly kind: AiErrorKind
  readonly provider: AiProviderId | undefined
  /** Seconds until a retry is worthwhile, when the provider said. */
  readonly retryAfterSec: number | undefined
  /** HTTP status, when there was one. */
  readonly status: number | undefined
  readonly code: AiErrorCode | undefined
  /** For 'timeout': whole seconds the task ran before it was stopped. */
  readonly afterSec: number | undefined

  constructor(kind: AiErrorKind, message: string, extra: { provider?: AiProviderId; retryAfterSec?: number; status?: number; code?: AiErrorCode; afterSec?: number } = {}) {
    super(message)
    this.name = 'AiError'
    this.kind = kind
    this.provider = extra.provider
    this.retryAfterSec = extra.retryAfterSec
    this.status = extra.status
    this.code = extra.code
    this.afterSec = extra.afterSec
  }
}

export function isAiError(error: unknown): error is AiError {
  return error instanceof AiError
}

/** What one provider must be able to do. */
export interface AiAdapter {
  id: AiProviderId
  /** Run the request, trying this provider's models in a sensible order. */
  run(config: AiProviderSettings, request: AiRequest, deps: AdapterDeps): Promise<AiReply>
  /** Model ids this key can use for image understanding, best first. Throws AiError. */
  listModels(config: AiProviderSettings, deps: AdapterDeps): Promise<string[]>
}

export interface AdapterDeps {
  fetch: typeof fetch
  now: () => number
  /** Small persistent memory for "this model is used up today" style facts. */
  memory: AiMemory
  /** Milliseconds before one request is abandoned (at most; a task's deadline can cut it shorter). */
  timeoutMs: number
  /** Waits between attempts; tests pass a fake. Defaults to a real timer (sleep in ./http). */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
  /**
   * The longest per-minute rate limit an adapter will sit out before one retry,
   * in seconds. Defaults to 20; 0 means never wait (the caller has another provider to try).
   */
  maxWaitSec?: number
  /** The task this request belongs to: its deadline, progress and log. Set by runAi and testProvider; absent when an adapter is called on its own. */
  run?: AiRun
  /** Latest time (deps.now() clock) the model being asked may answer by; set by tryModels and for the list of models. */
  answerBy?: number
}

/**
 * One task in flight, one tap: everything it may ask is bounded by `deadline`.
 * Created by runAi and testProvider and shared by every request of the task.
 */
export interface AiRun {
  task: AiTaskName
  /** When the task started and when it must be done, on the deps.now() clock. */
  started: number
  deadline: number
  budgetMs: number
  /** True once the deadline has passed and the task was stopped. */
  expired(): boolean
  /** Models asked so far in this task, as "provider model". */
  asked: Set<string>
  /** The most models one task may ask, whatever the number of providers. */
  maxModels: number
  /** Models to leave for the providers still to come. */
  reserve: number
  /** The model the walk just left and why, so the next one asked can say "X is busy. Trying Y." */
  leaving: { model: string; why: AiMoveOn } | undefined
  /** Pass a step to the caller's onProgress. Never throws. */
  report(progress: AiProgress): void
  /** Keep one request in the log, fire and forget: never slows or breaks the request. */
  log(entry: Omit<AiLogEntry, 'task'>): void
}

export interface AiMemory {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}
