import type { AiProviderId, AiProviderSettings } from '@/lib/types'
import { LIST_REQUEST, MODEL_LIST_MS, checkKeyCharacters, exchange, fingerprint, isFailure, retrySecondsFromText, tryModels, type Failure, type HttpResult } from './http'
import { extractJson, isRecord, list, num, str, strictSchema } from './json'
import { AiError, type AdapterDeps, type AiAdapter, type AiReply, type AiRequest } from './types'

/** The providers that speak the OpenAI chat-completions dialect. */
export type OpenAiProviderId = Exclude<AiProviderId, 'gemini'>

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

const BASE_URLS: Record<Exclude<OpenAiProviderId, 'custom'>, string> = {
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
}

const NAMES: Record<OpenAiProviderId, string> = { groq: 'Groq', openrouter: 'OpenRouter', custom: 'The service' }

/**
 * Models tried first when the person has not chosen one, as published in
 * December 2026. Only a starting point: the key's real model list is fetched
 * at run time and models that turn out to be missing are skipped and remembered.
 */
export const OPENAI_DEFAULT_MODELS: Record<OpenAiProviderId, readonly string[]> = {
  groq: ['qwen/qwen3.8-27b'],
  openrouter: ['openrouter/free', 'nvidia/nemotron-3.5-super-vl:free'],
  custom: [],
}

/** Substrings of a model id that suggest it reads images. */
const VISION_HINTS = ['vision', 'vl', 'llava', 'qwen', 'pixtral', 'llama-4']
/** Substrings of model ids that are not chat models at all. */
const NOT_CHAT = ['whisper', 'tts', 'guard', 'embed', 'rerank', 'moderation', 'speech', 'audio', 'orpheus', 'playai', 'transcri', 'image-gen', 'diffusion']

/** True when a model id suggests the model reads images. */
export function looksLikeVisionModel(id: string): boolean {
  const lower = id.toLowerCase()
  return VISION_HINTS.some((hint) => lower.includes(hint)) && !NOT_CHAT.some((bad) => lower.includes(bad))
}

/** The API root for a provider, without a trailing slash. Empty when the custom provider has none. Exported for tests. */
export function openAiBaseUrl(provider: OpenAiProviderId, config: AiProviderSettings): string {
  if (provider !== 'custom') return BASE_URLS[provider]
  return (config.baseUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/+$/, '')
}

// ---------------------------------------------------------------- models

/** What is remembered about one model from the provider's list. */
export interface ModelEntry {
  id: string
  /** Reads images. */
  vision: boolean
  /** Advertises schema-constrained output (OpenRouter says; elsewhere unknown and false). */
  structured: boolean
}

/** Read a GET /models answer into entries. Exported for tests. */
export function parseModelList(provider: OpenAiProviderId, body: unknown): ModelEntry[] {
  const rows = isRecord(body) ? list(body.data) : list(body)
  const entries: ModelEntry[] = []
  for (const row of rows.filter(isRecord)) {
    const id = str(row.id)
    if (!id || row.active === false) continue
    const lower = id.toLowerCase()
    if (NOT_CHAT.some((bad) => lower.includes(bad))) continue
    if (provider === 'openrouter') {
      const architecture = isRecord(row.architecture) ? row.architecture : {}
      const inputs = list(architecture.input_modalities).map((m) => str(m))
      const outputs = list(architecture.output_modalities).map((m) => str(m))
      // Only the free models are of interest, and only ones that answer in text.
      if (!id.endsWith(':free') || (outputs.length > 0 && !outputs.includes('text'))) continue
      const vision = inputs.length > 0 ? inputs.includes('image') : /image/.test(str(architecture.modality).split('->')[0] ?? '')
      const supported = list(row.supported_parameters).map((p) => str(p))
      entries.push({ id, vision, structured: supported.includes('structured_outputs') })
    } else {
      entries.push({ id, vision: looksLikeVisionModel(id), structured: false })
    }
  }
  return entries
}

function modelsCacheKey(provider: OpenAiProviderId, config: AiProviderSettings): string {
  const secret = provider === 'custom' ? `${openAiBaseUrl(provider, config)}|${config.apiKey.trim()}` : config.apiKey.trim()
  return `ai:models:${provider}:${fingerprint(secret)}`
}

function scopeOf(provider: OpenAiProviderId, config: AiProviderSettings): string {
  return fingerprint(provider === 'custom' ? `${openAiBaseUrl(provider, config)}|${config.apiKey.trim()}` : config.apiKey.trim())
}

function headers(config: AiProviderSettings): Record<string, string> {
  const key = config.apiKey.trim()
  return { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' }
}

async function fetchModels(provider: OpenAiProviderId, config: AiProviderSettings, deps: AdapterDeps, signal: AbortSignal | undefined): Promise<ModelEntry[]> {
  const base = openAiBaseUrl(provider, config)
  if (!base) throw new AiError('no-key', 'The custom provider needs a base URL.', { provider })
  const read = await exchange(deps, provider, LIST_REQUEST, `${base}/models`, { method: 'GET', headers: headers(config) }, signal, (result) =>
    result.status >= 200 && result.status < 300 ? { entries: parseModelList(provider, result.body) } : classifyOpenAiFailure(provider, result, deps.now(), false),
  )
  if (isFailure(read)) throw read.error
  void deps.memory.set(modelsCacheKey(provider, config), { at: deps.now(), entries: read.entries }).catch(() => {})
  return read.entries
}

/**
 * The provider's model list, cached for half a day. Null when it cannot be
 * fetched for a reason that is not the key's fault, or not within ten seconds.
 */
async function knownModels(provider: OpenAiProviderId, config: AiProviderSettings, deps: AdapterDeps, signal: AbortSignal | undefined): Promise<ModelEntry[] | null> {
  try {
    const cached = (await deps.memory.get(modelsCacheKey(provider, config))) as { at: number; entries: ModelEntry[] } | undefined
    if (cached && Array.isArray(cached.entries) && typeof cached.at === 'number' && deps.now() - cached.at < DAY_MS / 2 && deps.now() >= cached.at) return cached.entries
  } catch {
    // No cache; fetch below.
  }
  deps.run?.report({ step: 'models', provider })
  try {
    return await fetchModels(provider, config, { ...deps, answerBy: deps.now() + MODEL_LIST_MS }, signal)
  } catch (error) {
    if (error instanceof AiError && ['bad-key', 'aborted', 'network', 'no-key', 'timeout'].includes(error.kind)) throw error
    return null
  }
}

/** Billions of parameters named in a model id ("…-70b-…"), as a rough measure of strength; 0 when unnamed. */
function sizeInId(id: string): number {
  const match = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?:[^a-z0-9]|$)/i.exec(id)
  return match ? Number(match[1]) : 0
}

/**
 * Order the models to try. The person's choice always goes first; then the
 * defaults (when the list is known, only those the key can see); then listed
 * models that read images; and, for requests without a picture, any other
 * chat model, largest first. Exported for tests.
 */
export function orderOpenAiModels(provider: OpenAiProviderId, entries: readonly ModelEntry[] | null, chosen: string, needsVision: boolean): string[] {
  const first = chosen.trim()
  if (provider === 'custom') return first ? [first] : []
  const listed = new Set((entries ?? []).map((entry) => entry.id))
  // 'openrouter/free' is a router, not a ':free' model, so it never shows in the filtered list.
  const defaults = OPENAI_DEFAULT_MODELS[provider].filter((id) => entries === null || listed.has(id) || id === 'openrouter/free')
  const byStrength = (a: ModelEntry, b: ModelEntry) => Number(b.structured) - Number(a.structured) || sizeInId(b.id) - sizeInId(a.id)
  const vision = (entries ?? []).filter((entry) => entry.vision).sort(byStrength)
  const others = needsVision ? [] : (entries ?? []).filter((entry) => !entry.vision).sort(byStrength)
  const ordered = [...defaults, ...vision.map((entry) => entry.id), ...others.map((entry) => entry.id)]
  return [...new Set(first ? [first, ...ordered] : ordered)]
}

// ---------------------------------------------------------------- request

export type OpenAiVariant = 'strict' | 'schema' | 'json-object' | 'prompt'
/**
 * Request shapes, strictest first: a schema the service must enforce, the
 * same schema as a hint, JSON mode with the schema in the prompt, and plain
 * text with the schema in the prompt.
 */
export const OPENAI_VARIANTS: readonly OpenAiVariant[] = ['strict', 'schema', 'json-object', 'prompt']
const FIRST_PROMPT_VARIANT = OPENAI_VARIANTS.indexOf('json-object')

function schemaHint(request: AiRequest): string {
  return `\n\nReply with one JSON object only, no other text, matching this JSON Schema:\n${JSON.stringify(request.schema)}`
}

/** The request body for one attempt. Exported for tests. */
export function buildOpenAiBody(provider: OpenAiProviderId, request: AiRequest, model: string, variant: OpenAiVariant): Record<string, unknown> {
  const inPrompt = variant === 'json-object' || variant === 'prompt'
  const system = inPrompt ? request.system + schemaHint(request) : `${request.system}\n\nReply with one JSON object only, no other text.`
  const content: unknown =
    request.images.length === 0
      ? request.text
      : [
          { type: 'text', text: request.text },
          ...request.images.map((image) => ({
            type: 'image_url',
            image_url: { url: `data:${image.mime};base64,${image.base64}`, ...(request.detail === 'high' ? { detail: 'high' } : {}) },
          })),
        ]
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content },
    ],
    max_tokens: request.maxOutputTokens,
    temperature: 0.2,
  }
  if (variant === 'strict' || variant === 'schema') {
    const strict = variant === 'strict'
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: request.schemaName, strict, schema: strictSchema(request.schema) },
    }
  } else if (variant === 'json-object') {
    body.response_format = { type: 'json_object' }
  }
  // Without this OpenRouter may route to a host that silently ignores response_format.
  if (provider === 'openrouter' && variant !== 'prompt') body.provider = { require_parameters: true }
  return body
}

// ---------------------------------------------------------------- failures

function errorText(body: unknown): { message: string; code: string; all: string; resetAtMs: number | undefined } {
  const root = isRecord(body) ? body : {}
  const error = root.error
  let message = ''
  let code = ''
  let extra = ''
  let resetAtMs: number | undefined
  if (typeof error === 'string') {
    message = error
  } else if (isRecord(error)) {
    message = str(error.message)
    code = `${str(error.code)} ${str(error.type)} ${str(error.param)}`.trim()
    if (isRecord(error.metadata)) {
      extra = str(error.metadata.raw)
      const limitHeaders = isRecord(error.metadata.headers) ? error.metadata.headers : {}
      const reset = num(limitHeaders['X-RateLimit-Reset'], Number.NaN)
      if (Number.isFinite(reset) && reset > 0) resetAtMs = reset
    }
  }
  if (!message) message = str(root.message) || str(root.detail)
  return { message, code, all: `${message} ${code} ${extra}`.toLowerCase(), resetAtMs }
}

const FORMAT_WORDS = /response_format|response format|json_schema|json schema|json_object|json mode|json_validate_failed|failed to generate json|structured output|additionalproperties|\bschema\b|\bstrict\b|requested parameters|require_parameters/

/**
 * Turn a non-2xx answer (or a 2xx answer that carries an error object) into a
 * typed failure. Exported for tests.
 */
export function classifyOpenAiFailure(provider: OpenAiProviderId, result: HttpResult, now: number, hasImages: boolean): Failure {
  const { status } = result
  const info = errorText(result.body)
  const name = NAMES[provider]
  const fail = (kind: AiError['kind'], message: string, retryAfterSec?: number) => new AiError(kind, message, { provider, status, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) })

  if (status === 401) return { error: fail('bad-key', `${name} did not accept this API key.`) }
  if (status === 403) {
    if (/moderation|flagged|content policy|safety/.test(info.all)) return { error: fail('blocked', `${name} declined this request under its content rules.`) }
    return { error: fail('bad-key', info.message || `${name} refused this API key.`) }
  }
  if (status === 402) {
    return { error: fail('quota', `${name} says this account has no credit left for this request.`), stop: true }
  }
  if (status === 404 && /data policy|privacy/.test(info.all)) {
    return {
      error: fail('bad-key', "OpenRouter's privacy settings for this account exclude its free models. Open openrouter.ai/settings/privacy and allow free endpoints, then try again."),
      stop: true,
    }
  }
  if ((status === 404 || status === 400 || status === 422) && FORMAT_WORDS.test(info.all) && /no endpoints/.test(info.all)) {
    // OpenRouter: no host of this model honours the response format that was asked for.
    return { error: fail('unavailable', 'This model cannot follow the requested answer format.'), promptVariant: true }
  }
  if (status === 404 && hasImages && /image|vision|multimodal/.test(info.all)) {
    return { error: fail('unavailable', 'This model cannot read pictures.'), blockMs: 7 * DAY_MS, blockWhy: 'no images', blockImagesOnly: true }
  }
  const modelGone = /model_not_found|model_decommissioned|does not exist|decommissioned|no longer (?:supported|available)|deprecated|unknown model|invalid model|not a valid model|no endpoints found|model .{0,80}not found|no such model/.test(info.all)
  if (status === 404 || ((status === 400 || status === 422) && modelGone)) {
    const message = provider === 'custom' && !modelGone ? 'Nothing answered at that address. Check the base URL and the model name.' : 'That model is not available for this key.'
    return { error: fail('unavailable', message), blockMs: 7 * DAY_MS, blockWhy: 'not found' }
  }
  if (status === 429) {
    const fromText = retrySecondsFromText(info.all)
    const untilResetSec = info.resetAtMs !== undefined && info.resetAtMs > now ? Math.ceil((info.resetAtMs - now) / 1000) : undefined
    const perMinute = /per[- ]min|\(rpm\)|\(tpm\)|per[- ]second/.test(info.all)
    if (!perMinute && /per[- ]day|\(rpd\)|\(tpd\)|\bdaily\b|free[- ]tier|free-models-per-day|quota|insufficient|credit/.test(info.all)) {
      const waitSec = untilResetSec ?? (fromText !== undefined ? Math.ceil(fromText) : result.retryAfterSec !== undefined ? Math.ceil(result.retryAfterSec) : undefined)
      const error = fail('quota', `Today's free allowance at ${name === 'The service' ? 'this service' : name} is used up.`, waitSec)
      // OpenRouter counts its free requests per account, so no other free model can help.
      if (provider === 'openrouter' && /free-models-per-day/.test(info.all)) return { error, stop: true }
      // Groq's daily limits are per model and roll over a 24-hour window; without a stated wait, look again in an hour.
      return { error, blockMs: Math.min(DAY_MS, Math.max(60_000, waitSec !== undefined ? waitSec * 1000 : HOUR_MS)), blockWhy: 'daily quota' }
    }
    const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterSec ?? fromText ?? 30))
    return { error: fail('rate-limit', 'Too many requests in the last minute.', retryAfterSec) }
  }
  if (status === 413 || ((status === 400 || status === 422) && /too large|too long|context length|context window|maximum context|too many tokens|reduce the length/.test(info.all))) {
    return { error: fail('unavailable', 'The request is too large for this model.') }
  }
  if (status === 400 || status === 422) {
    if (!FORMAT_WORDS.test(info.all) && hasImages) {
      if (/invalid image|image data|decode|corrupt|could not process|unable to process|failed to (?:load|fetch|read)/.test(info.all)) {
        return { error: fail('bad-response', `${name} could not read this photo.`) }
      }
      if (/image|vision|multimodal|multi-modal|content.{0,24}must be a string/.test(info.all)) {
        return { error: fail('unavailable', 'This model cannot read pictures.'), blockMs: 7 * DAY_MS, blockWhy: 'no images', blockImagesOnly: true }
      }
    }
    // About the answer format, or not understood: the next, looser request shape may pass.
    return { error: fail('unavailable', info.message || 'The model rejected the request.'), nextVariant: true }
  }
  if (status >= 500 || status === 408) {
    // Overloaded or failing: the walk marks it busy for a few minutes and asks the next model.
    return { error: new AiError('unavailable', `${name} is having trouble with this model right now.`, { provider, status, code: 'busy' }) }
  }
  return { error: fail('unavailable', info.message || `Unexpected answer (${status}).`) }
}

/** Marks a reply that came back whole but was not the JSON object asked for. */
class UnparsedReply extends AiError {}

/**
 * Read the JSON object and the answering model out of a 2xx answer. Throws
 * AiError 'blocked' for a refusal and 'bad-response' for an answer that was
 * cut off, empty or not JSON. Exported for tests.
 */
export function parseOpenAiSuccess(provider: OpenAiProviderId, body: unknown): { json: unknown; model: string } {
  if (!isRecord(body)) throw new AiError('bad-response', 'The answer was empty.', { provider })
  const choice = list(body.choices).find(isRecord)
  if (!choice) throw new AiError('bad-response', 'The answer was empty.', { provider })
  if (isRecord(choice.error)) {
    throw new AiError('unavailable', str(choice.error.message) || `${NAMES[provider]} is having trouble with this model right now.`, { provider })
  }
  const message = isRecord(choice.message) ? choice.message : {}
  const finish = str(choice.finish_reason)
  if (finish === 'content_filter' || str(message.refusal)) {
    throw new AiError('blocked', `${NAMES[provider]} declined this request under its content rules.`, { provider })
  }
  if (finish === 'length') throw new AiError('bad-response', 'The answer was cut off before it finished.', { provider })
  const content = message.content
  const text =
    typeof content === 'string'
      ? content
      : list(content)
          .filter(isRecord)
          .filter((part) => typeof part.text === 'string' && part.type !== 'reasoning' && part.type !== 'thinking')
          .map((part) => part.text as string)
          .join('')
  if (!text.trim()) throw new AiError('bad-response', 'The answer was empty.', { provider })
  const json = extractJson(text)
  if (!isRecord(json)) throw new UnparsedReply('bad-response', 'The answer was not in the expected format.', { provider })
  return { json, model: str(body.model) }
}

// ---------------------------------------------------------------- adapter

function variantKey(provider: OpenAiProviderId, model: string): string {
  return `ai:variant:${provider}:${model}`
}

/** A whole answer (2xx) that could not be used: refused, cut off, empty or not JSON. */
interface UnusableAnswer extends Failure {
  unusable: true
}

/** Read one answer: a reply, a failure the provider reported, or a whole answer that could not be used. */
function judge(provider: OpenAiProviderId, result: HttpResult, model: string, now: number, hasImages: boolean): AiReply | Failure | UnusableAnswer {
  const ok = result.status >= 200 && result.status < 300
  const body = result.body
  if (ok && !(isRecord(body) && body.error !== undefined && body.error !== null && list(body.choices).length === 0)) {
    try {
      const parsed = parseOpenAiSuccess(provider, body)
      return { json: parsed.json, provider, model: parsed.model || model }
    } catch (error) {
      return { error: error instanceof AiError ? error : new AiError('bad-response', 'Something went wrong reading the answer.', { provider }), unusable: true }
    }
  }
  // Some services answer 200 with an error object inside; its code is the real status.
  const inner = ok && isRecord(body) && isRecord(body.error) ? num(body.error.code, 502) : result.status
  return classifyOpenAiFailure(provider, { ...result, status: inner >= 400 && inner < 600 ? inner : ok ? 502 : result.status }, now, hasImages)
}

/** One model, walking the request shapes from the one that last worked for it. */
async function attempt(provider: OpenAiProviderId, config: AiProviderSettings, request: AiRequest, model: string, deps: AdapterDeps): Promise<AiReply | Failure> {
  const url = `${openAiBaseUrl(provider, config)}/chat/completions`
  const remembered = await deps.memory.get(variantKey(provider, model)).catch(() => undefined)
  let index = Math.max(0, OPENAI_VARIANTS.indexOf(remembered as OpenAiVariant))
  const hasImages = request.images.length > 0
  let last: Failure | undefined
  while (index < OPENAI_VARIANTS.length) {
    const variant = OPENAI_VARIANTS[index] ?? 'prompt'
    const outcome = await exchange(deps, provider, { model, variant }, url, { method: 'POST', headers: headers(config), body: buildOpenAiBody(provider, request, model, variant) }, request.signal, (result) =>
      judge(provider, result, model, deps.now(), hasImages),
    )
    if (!isFailure(outcome)) {
      if (variant !== remembered) void deps.memory.set(variantKey(provider, model), variant).catch(() => {})
      return outcome
    }
    if ('unusable' in outcome) {
      last = { error: outcome.error }
      // The schema was probably ignored: ask again with the schema spelled out in the prompt.
      if (outcome.error instanceof UnparsedReply && index < FIRST_PROMPT_VARIANT) {
        index = FIRST_PROMPT_VARIANT
        continue
      }
      break
    }
    last = outcome
    if (last.promptVariant && index < FIRST_PROMPT_VARIANT) index = FIRST_PROMPT_VARIANT
    else if ((last.nextVariant || last.promptVariant) && index < OPENAI_VARIANTS.length - 1) index++
    else break
  }
  return last ?? { error: new AiError('unavailable', 'No model answered.', { provider }) }
}

/** An adapter for one of the OpenAI-compatible providers. */
export function createOpenAiAdapter(provider: OpenAiProviderId): AiAdapter {
  return {
    id: provider,

    async listModels(config, deps) {
      checkKeyCharacters(provider, config.apiKey)
      const entries = await fetchModels(provider, config, deps, undefined)
      if (provider !== 'custom') return orderOpenAiModels(provider, entries, '', true)
      // An unknown service: show everything, with the models that look able to read images first.
      return [...new Set([...entries.filter((entry) => entry.vision), ...entries].map((entry) => entry.id))]
    },

    async run(config, request, deps) {
      if (!openAiBaseUrl(provider, config)) throw new AiError('no-key', 'The custom provider needs a base URL.', { provider })
      if (provider === 'custom' && !config.model.trim()) throw new AiError('no-key', 'The custom provider needs a model name.', { provider })
      checkKeyCharacters(provider, config.apiKey)
      const entries = provider === 'custom' ? null : await knownModels(provider, config, deps, request.signal)
      const ordered = orderOpenAiModels(provider, entries, config.model, request.images.length > 0)
      if (ordered.length === 0) throw new AiError('unavailable', `${NAMES[provider]} offers this key no model that can read images.`, { provider })
      return tryModels(deps, provider, scopeOf(provider, config), ordered, request, (model, modelDeps) => attempt(provider, config, request, model, modelDeps))
    },
  }
}

export const groqAdapter: AiAdapter = createOpenAiAdapter('groq')
export const openrouterAdapter: AiAdapter = createOpenAiAdapter('openrouter')
export const customAdapter: AiAdapter = createOpenAiAdapter('custom')
