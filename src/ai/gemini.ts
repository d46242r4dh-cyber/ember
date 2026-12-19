import type { AiProviderSettings } from '@/lib/types'
import { LIST_REQUEST, MODEL_LIST_MS, checkKeyCharacters, exchange, fingerprint, isFailure, msUntilPacificMidnight, tryModels, type Failure, type HttpResult } from './http'
import { extractJson, isRecord, list, num, str } from './json'
import { AiError, type AdapterDeps, type AiAdapter, type AiReply, type AiRequest } from './types'

const BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DAY_MS = 86_400_000

/**
 * Free-tier Gemini models that read images, best first, as published in
 * December 2026. The list is only a starting point: the key's real model list
 * is fetched at run time, newer Flash models are tried first, and models that
 * turn out to be missing or not free are skipped and remembered.
 */
export const GEMINI_MODELS: readonly string[] = [
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
]

/** Substrings of model ids that are not general image-understanding chat models. */
const NOT_VISION_CHAT = ['image', 'imagen', 'tts', 'audio', 'live', 'embedding', 'robotics', 'computer', 'veo', 'aqa', 'learnlm', 'gemma', 'nano-banana', 'lyria', 'search']

function flashVersion(id: string): number | null {
  const match = /^gemini-(\d+(?:\.\d+)?)-flash/.exec(id)
  return match ? Number(match[1]) : null
}

const NEWEST_KNOWN = Math.max(...GEMINI_MODELS.map((id) => flashVersion(id) ?? 0))

/**
 * Order the models to try. `available` is what the key can see (null when
 * unknown). Heavy jobs take the strongest model first; light jobs start with
 * the "lite" models, which have far larger daily allowances.
 */
export function orderGeminiModels(available: readonly string[] | null, chosen: string, weight: AiRequest['weight']): string[] {
  const known = available ? GEMINI_MODELS.filter((id) => available.includes(id)) : [...GEMINI_MODELS]
  const extras = (available ?? [])
    .filter((id) => !GEMINI_MODELS.includes(id) && flashVersion(id) !== null && !NOT_VISION_CHAT.some((bad) => id.includes(bad)))
    .sort((a, b) => (flashVersion(b) ?? 0) - (flashVersion(a) ?? 0) || a.length - b.length)
  const newer = extras.filter((id) => (flashVersion(id) ?? 0) > NEWEST_KNOWN)
  const older = extras.filter((id) => (flashVersion(id) ?? 0) <= NEWEST_KNOWN && (flashVersion(id) ?? 0) >= 3)
  let ordered = [...newer, ...known, ...older]
  if (weight === 'light') ordered = [...ordered.filter((id) => id.includes('lite')), ...ordered.filter((id) => !id.includes('lite'))]
  const first = chosen.trim().replace(/^models\//, '')
  if (first) ordered = [first, ...ordered.filter((id) => id !== first)]
  return [...new Set(ordered)]
}

export type GeminiVariant = 'legacy' | 'plain' | 'format' | 'json' | 'bare'
/**
 * Request shapes, in the order they are tried.
 *  - legacy: responseMimeType + responseJsonSchema, the structured-output
 *    fields the Gemini API documents and Google's SDK sends (checked against
 *    googleapis/js-genai, December 2026).
 *  - plain: the same without the thinking and resolution options, which some
 *    models refuse.
 *  - format: generationConfig.responseFormat, the list-valued field Google
 *    names as the successor of responseMimeType. The SDK still marks it as
 *    not supported by the Gemini API, so it comes after the fields that are
 *    known to work and is there for the day the older ones are switched off.
 *  - json: JSON mode with the schema in the prompt.
 *  - bare: plain text with the schema in the prompt.
 */
export const GEMINI_VARIANTS: readonly GeminiVariant[] = ['legacy', 'plain', 'format', 'json', 'bare']

function schemaHint(request: AiRequest): string {
  return `\n\nReply with one JSON object only, no other text, matching this JSON Schema:\n${JSON.stringify(request.schema)}`
}

/** The request body for one attempt. Exported for tests. */
export function buildGeminiBody(request: AiRequest, variant: GeminiVariant): Record<string, unknown> {
  const parts: Record<string, unknown>[] = request.images.map((image) => ({ inlineData: { mimeType: image.mime, data: image.base64 } }))
  parts.push({ text: request.text })
  const generationConfig: Record<string, unknown> = { maxOutputTokens: request.maxOutputTokens }
  let system = request.system
  if (variant === 'format') {
    generationConfig.responseFormat = [{ text: { mimeType: 'application/json', schema: request.schema } }]
  } else if (variant === 'legacy' || variant === 'plain') {
    generationConfig.responseMimeType = 'application/json'
    generationConfig.responseJsonSchema = request.schema
  } else {
    if (variant === 'json') generationConfig.responseMimeType = 'application/json'
    system += schemaHint(request)
  }
  if (variant === 'format' || variant === 'legacy') {
    generationConfig.thinkingConfig = { thinkingLevel: 'LOW' }
    if (request.images.length > 0) {
      generationConfig.mediaResolution = request.detail === 'high' ? 'MEDIA_RESOLUTION_HIGH' : 'MEDIA_RESOLUTION_MEDIUM'
    }
  }
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts }],
    generationConfig,
  }
}

function errorInfo(body: unknown): { message: string; status: string; reasons: string[]; quotaIds: string[]; quotaZero: boolean; retrySec: number | undefined } {
  // Some Google endpoints wrap the error object in an array.
  const root = Array.isArray(body) ? body[0] : body
  const error = isRecord(root) && isRecord(root.error) ? root.error : {}
  const details = list(error.details).filter(isRecord)
  const reasons = details.map((d) => str(d.reason)).filter(Boolean)
  const quotaIds: string[] = []
  let quotaZero = false
  let retrySec: number | undefined
  for (const detail of details) {
    for (const violation of list(detail.violations).filter(isRecord)) {
      quotaIds.push(str(violation.quotaId))
      if (str(violation.quotaValue) === '0') quotaZero = true
    }
    const delay = str(detail.retryDelay)
    if (delay) retrySec = num(delay, Number.NaN)
  }
  const message = str(error.message)
  if (retrySec === undefined || !Number.isFinite(retrySec)) {
    const inText = /retry in ([\d.]+)\s*s/i.exec(message)
    retrySec = inText ? Number(inText[1]) : undefined
  }
  if (/limit:\s*0\b/.test(message)) quotaZero = true
  return { message, status: str(error.status), reasons, quotaIds, quotaZero, retrySec }
}

/** Turn a non-2xx answer into a typed failure. Exported for tests. */
export function classifyGeminiFailure(result: HttpResult, now: number): Failure {
  const { status } = result
  const info = errorInfo(result.body)
  const provider = 'gemini' as const
  const keyProblem = info.reasons.some((r) => r === 'API_KEY_INVALID' || r === 'ACCESS_TOKEN_TYPE_UNSUPPORTED' || r === 'API_KEY_SERVICE_BLOCKED') || /api key not valid|api key expired|api key not found/i.test(info.message)

  if (info.reasons.includes('FREE_TIER_VERIFICATION_REQUIRED')) {
    return { error: new AiError('needs-verification', 'Google wants this account verified before the free tier works. Open AI Studio and follow its prompt.', { provider, status }) }
  }
  if (keyProblem || status === 401) {
    return { error: new AiError('bad-key', 'Google did not accept this API key.', { provider, status }) }
  }
  if (status === 403) {
    return { error: new AiError('bad-key', info.message || 'Google refused this API key for the Gemini API.', { provider, status }) }
  }
  if (status === 400 && info.status === 'FAILED_PRECONDITION') {
    // "User location is not supported for the API use": the free tier is not offered there, for any model.
    return { error: new AiError('unavailable', info.message || "Google's free plan is not available for this account or region.", { provider, status, code: 'region' }), stop: true }
  }
  if (status === 400) {
    return { error: new AiError('unavailable', info.message || 'The model rejected the request.', { provider, status }), nextVariant: true }
  }
  if (status === 404) {
    return { error: new AiError('unavailable', 'That model is not available for this key.', { provider, status }), blockMs: 7 * DAY_MS, blockWhy: 'not found' }
  }
  if (status === 429) {
    if (info.quotaZero) {
      return { error: new AiError('quota', 'That model is not included in the free tier.', { provider, status }), blockMs: 7 * DAY_MS, blockWhy: 'not free' }
    }
    if (info.quotaIds.some((id) => /PerDay/i.test(id))) {
      const untilReset = msUntilPacificMidnight(now)
      return { error: new AiError('quota', "Today's free allowance for this model is used up.", { provider, status, retryAfterSec: Math.ceil(untilReset / 1000) }), blockMs: untilReset, blockWhy: 'daily quota' }
    }
    const retryAfterSec = Math.max(1, Math.ceil(info.retrySec ?? result.retryAfterSec ?? 60))
    return { error: new AiError('rate-limit', 'Too many requests in the last minute.', { provider, status, retryAfterSec }) }
  }
  if (status >= 500) {
    // Overloaded or failing: the walk marks it busy for a few minutes and asks the next model.
    return { error: new AiError('unavailable', 'Google is having trouble with this model right now.', { provider, status, code: 'busy' }) }
  }
  return { error: new AiError('unavailable', info.message || `Unexpected answer (${status}).`, { provider, status }) }
}

const BLOCK_FINISH = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION'])

/** Read the JSON out of a 200 answer. Exported for tests. */
export function parseGeminiSuccess(body: unknown): unknown {
  const provider = 'gemini' as const
  if (!isRecord(body)) throw new AiError('bad-response', 'The answer was empty.', { provider })
  const feedback = isRecord(body.promptFeedback) ? str(body.promptFeedback.blockReason) : ''
  const candidate = list(body.candidates).find(isRecord)
  if (!candidate) {
    if (feedback) throw new AiError('blocked', "Google's safety filter declined this request.", { provider })
    throw new AiError('bad-response', 'The answer was empty.', { provider })
  }
  const finish = str(candidate.finishReason)
  const content = isRecord(candidate.content) ? candidate.content : {}
  const text = list(content.parts)
    .filter(isRecord)
    .filter((part) => part.thought !== true && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('')
  if (!text.trim()) {
    if (BLOCK_FINISH.has(finish)) throw new AiError('blocked', "Google's safety filter declined this request.", { provider })
    if (finish === 'MAX_TOKENS') throw new AiError('bad-response', 'The answer was cut off before it finished.', { provider })
    throw new AiError('bad-response', 'The answer was empty.', { provider })
  }
  const json = extractJson(text)
  if (!isRecord(json)) {
    if (BLOCK_FINISH.has(finish)) throw new AiError('blocked', "Google's safety filter declined this request.", { provider })
    throw new AiError('bad-response', finish === 'MAX_TOKENS' ? 'The answer was cut off before it finished.' : 'The answer was not in the expected format.', { provider })
  }
  return json
}

function headers(config: AiProviderSettings): Record<string, string> {
  return { 'x-goog-api-key': config.apiKey.trim(), 'Content-Type': 'application/json' }
}

async function fetchModelIds(config: AiProviderSettings, deps: AdapterDeps, signal: AbortSignal | undefined): Promise<string[]> {
  const ids: string[] = []
  let pageToken = ''
  for (let page = 0; page < 5; page++) {
    const url = `${BASE}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const read = await exchange(deps, 'gemini', LIST_REQUEST, url, { method: 'GET', headers: headers(config) }, signal, (result) =>
      result.status === 200 ? { body: isRecord(result.body) ? result.body : {} } : classifyGeminiFailure(result, deps.now()),
    )
    if (isFailure(read)) throw read.error
    for (const model of list(read.body.models).filter(isRecord)) {
      const methods = list(model.supportedGenerationMethods)
      if (methods.includes('generateContent')) ids.push(str(model.name).replace(/^models\//, ''))
    }
    pageToken = str(read.body.nextPageToken)
    if (!pageToken) break
  }
  return ids
}

function modelsCacheKey(config: AiProviderSettings): string {
  return `ai:models:gemini:${fingerprint(config.apiKey.trim())}`
}

/**
 * The key's model list, cached for half a day. Null when it cannot be fetched
 * for a reason that is not the key's fault, or not within ten seconds: the
 * built-in list is good enough to start with.
 */
async function availableModels(config: AiProviderSettings, deps: AdapterDeps, signal: AbortSignal | undefined): Promise<string[] | null> {
  const cacheKey = modelsCacheKey(config)
  try {
    const cached = (await deps.memory.get(cacheKey)) as { at: number; ids: string[] } | undefined
    if (cached && Array.isArray(cached.ids) && deps.now() - cached.at < DAY_MS / 2) return cached.ids
  } catch {
    // No cache; fetch below.
  }
  deps.run?.report({ step: 'models', provider: 'gemini' })
  try {
    const ids = await fetchModelIds(config, { ...deps, answerBy: deps.now() + MODEL_LIST_MS }, signal)
    void deps.memory.set(cacheKey, { at: deps.now(), ids }).catch(() => {})
    return ids
  } catch (error) {
    if (error instanceof AiError && ['bad-key', 'needs-verification', 'aborted', 'network', 'timeout'].includes(error.kind)) throw error
    return null
  }
}

function variantKey(model: string): string {
  return `ai:variant:gemini:${model}`
}

/** A 200 answer as a reply, or as the failure it turned out to be (refused, cut off, unreadable). */
function readReply(body: unknown, model: string): AiReply | Failure {
  try {
    return { json: parseGeminiSuccess(body), provider: 'gemini', model }
  } catch (error) {
    return { error: error instanceof AiError ? error : new AiError('bad-response', 'Something went wrong reading the answer.', { provider: 'gemini' }) }
  }
}

/** One model, walking the request shapes from the one that last worked for it. */
async function attempt(config: AiProviderSettings, request: AiRequest, model: string, deps: AdapterDeps): Promise<AiReply | Failure> {
  const remembered = await deps.memory.get(variantKey(model)).catch(() => undefined)
  const start = Math.max(0, GEMINI_VARIANTS.indexOf(remembered as GeminiVariant))
  let last: Failure | undefined
  for (const variant of GEMINI_VARIANTS.slice(start)) {
    const url = `${BASE}/models/${encodeURIComponent(model)}:generateContent`
    const outcome = await exchange(deps, 'gemini', { model, variant }, url, { method: 'POST', headers: headers(config), body: buildGeminiBody(request, variant) }, request.signal, (result) =>
      result.status === 200 ? readReply(result.body, model) : classifyGeminiFailure(result, deps.now()),
    )
    if (!isFailure(outcome)) {
      if (variant !== remembered) void deps.memory.set(variantKey(model), variant).catch(() => {})
      return outcome
    }
    last = outcome
    if (!last.nextVariant) break
  }
  return last ?? { error: new AiError('unavailable', 'No Gemini model answered.', { provider: 'gemini' }) }
}

export const geminiAdapter: AiAdapter = {
  id: 'gemini',

  async listModels(config, deps) {
    checkKeyCharacters('gemini', config.apiKey)
    const ids = await fetchModelIds(config, deps, undefined)
    void deps.memory.set(modelsCacheKey(config), { at: deps.now(), ids }).catch(() => {})
    return orderGeminiModels(ids, '', 'full')
  },

  async run(config, request, deps) {
    checkKeyCharacters('gemini', config.apiKey)
    const available = await availableModels(config, deps, request.signal)
    const ordered = orderGeminiModels(available, config.model, request.weight)
    if (ordered.length === 0) throw new AiError('unavailable', 'This key has no Gemini model that can read images.', { provider: 'gemini' })
    return tryModels(deps, 'gemini', fingerprint(config.apiKey.trim()), ordered, request, (model, modelDeps) => attempt(config, request, model, modelDeps))
  },
}
