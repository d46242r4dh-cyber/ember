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

export interface AiRequest {
  /** Names the job in logs and picks the model order ('light' jobs use the smaller models first). */
  task: 'meal-photo' | 'meal-text' | 'meal-refine' | 'label' | 'exercise-photo' | 'coach' | 'test'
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
  | 'aborted'

export class AiError extends Error {
  readonly kind: AiErrorKind
  readonly provider: AiProviderId | undefined
  /** Seconds until a retry is worthwhile, when the provider said. */
  readonly retryAfterSec: number | undefined
  /** HTTP status, when there was one. */
  readonly status: number | undefined

  constructor(kind: AiErrorKind, message: string, extra: { provider?: AiProviderId; retryAfterSec?: number; status?: number } = {}) {
    super(message)
    this.name = 'AiError'
    this.kind = kind
    this.provider = extra.provider
    this.retryAfterSec = extra.retryAfterSec
    this.status = extra.status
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
  /** Milliseconds before one attempt is abandoned. */
  timeoutMs: number
  /** Waits between attempts; tests pass a fake. Defaults to a real timer (sleep in ./http). */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
  /**
   * The longest per-minute rate limit an adapter will sit out before one retry,
   * in seconds. Defaults to 20; 0 means never wait (the caller has another provider to try).
   */
  maxWaitSec?: number
}

export interface AiMemory {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}
