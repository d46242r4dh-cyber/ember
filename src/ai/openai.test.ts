import { describe, expect, it } from 'vitest'
import { fingerprint, isBlocked } from './http'
import { strictSchema } from './json'
import {
  OPENAI_VARIANTS,
  buildOpenAiBody,
  classifyOpenAiFailure,
  customAdapter,
  groqAdapter,
  looksLikeVisionModel,
  openAiBaseUrl,
  openrouterAdapter,
  orderOpenAiModels,
  parseModelList,
  parseOpenAiSuccess,
} from './openai'
import { fakeFetch, jsonResponse, testDeps, testRequest, type FakeCall } from './test-helpers'

const GROQ = 'https://api.groq.com/openai/v1'
const OPENROUTER = 'https://openrouter.ai/api/v1'
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0)
const groqConfig = { apiKey: ' gsk_test ', model: '' }
const orConfig = { apiKey: 'sk-or-v1-test', model: '' }

const ok = (json: unknown, model = '', extra: Record<string, unknown> = {}) =>
  jsonResponse(200, { id: 'chatcmpl-1', model, choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(json) }, finish_reason: 'stop', ...extra }] })

const groqModels = jsonResponse.bind(null, 200, {
  object: 'list',
  data: [
    { id: 'llama-3.3-70b-versatile', object: 'model', active: true },
    { id: 'whisper-large-v3', object: 'model', active: true },
    { id: 'qwen/qwen3.8-27b', object: 'model', active: true },
    { id: 'meta-llama/llama-4-scout-17b-16e-instruct', object: 'model', active: true },
    { id: 'meta-llama/llama-guard-4-12b', object: 'model', active: true },
    { id: 'old/llava-1.5', object: 'model', active: false },
    { id: 'openai/gpt-oss-120b', object: 'model', active: true },
  ],
})

const openrouterModels = jsonResponse.bind(null, 200, {
  data: [
    { id: 'openai/gpt-9', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['structured_outputs'] },
    { id: 'meta/llama-5-8b:free', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: [] },
    { id: 'google/gemma-4-27b-it:free', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['temperature'] },
    { id: 'nvidia/nemotron-3.5-super-vl:free', architecture: { input_modalities: ['image', 'text'], output_modalities: ['text'] }, supported_parameters: ['structured_outputs', 'response_format'] },
    { id: 'mistral/pixtral-13b:free', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['structured_outputs'] },
    { id: 'black-forest/flux:free', architecture: { input_modalities: ['text'], output_modalities: ['image'] } },
  ],
})

/** Realistic error bodies. */
const errors = {
  groqBadKey: { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } },
  groqNotFound: { error: { message: 'The model `qwen/qwen3.8-27b` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' } },
  groqDecommissioned: { error: { message: 'The model `llama-3.2-90b-vision-preview` has been decommissioned and is no longer supported. Please refer to https://console.groq.com/docs/deprecations for a recommendation on which model to use instead.', type: 'invalid_request_error', code: 'model_decommissioned' } },
  groqPerMinute: { error: { message: 'Rate limit reached for model `qwen/qwen3.8-27b` in organization `org_01` service tier `on_demand` on tokens per minute (TPM): Limit 6000, Used 5800, Requested 900. Please try again in 7.2s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing', type: 'tokens', code: 'rate_limit_exceeded' } },
  groqPerDay: { error: { message: 'Rate limit reached for model `qwen/qwen3.8-27b` in organization `org_01` service tier `on_demand` on requests per day (RPD): Limit 1000, Used 1000, Requested 1. Please try again in 1m26.4s.', type: 'requests', code: 'rate_limit_exceeded' } },
  groqJsonFailed: { error: { message: "Failed to generate JSON. Please adjust your prompt. See 'failed_generation' for more details.", type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: '{"ok": tru' } },
  groqNoSchema: { error: { message: 'This model does not support response format `json_schema`. See supported models at https://console.groq.com/docs/structured-outputs', type: 'invalid_request_error', param: 'response_format' } },
  groqNoImages: { error: { message: "'messages.1' : for 'role:user' the following must be satisfied[('messages.1.content' : value must be a string)]", type: 'invalid_request_error' } },
  groqTooLarge: { error: { message: 'Request too large for model `x` on tokens per minute (TPM): Limit 6000, Requested 9211, please reduce your message size and try again.', type: 'tokens', code: 'rate_limit_exceeded' } },
  orDataPolicy: { error: { message: 'No endpoints found matching your data policy (Free model publication). Configure: https://openrouter.ai/settings/privacy', code: 404 } },
  orNoModel: { error: { message: 'No endpoints found for nvidia/nemotron-3.5-super-vl:free.', code: 404 } },
  orNoParams: { error: { message: 'No endpoints found that can handle the requested parameters. To learn more about provider routing, visit: https://openrouter.ai/docs/provider-routing', code: 404 } },
  orNoImageInput: { error: { message: 'No endpoints found that support image input', code: 404 } },
  orPerDay: { error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429, metadata: { headers: { 'X-RateLimit-Limit': '50', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(NOW + 6 * 3_600_000) } } } },
  orPerMinute: { error: { message: 'Rate limit exceeded: free-models-per-min. ', code: 429 } },
  orUpstream: { error: { message: 'Provider returned error', code: 429, metadata: { raw: 'google/gemma-4-27b-it:free is temporarily rate-limited upstream. Please retry shortly, or add your own key to accumulate your rate limits', provider_name: 'Chutes' } } },
  orNoCredit: { error: { message: 'Insufficient credits. Add more using https://openrouter.ai/settings/credits', code: 402 } },
  orNoAuth: { error: { message: 'No auth credentials found', code: 401 } },
  orModerated: { error: { message: 'Input was flagged by moderation', code: 403, metadata: { reasons: ['violence'], flagged_input: '...' } } },
  orBadGateway: { error: { message: 'Provider returned error', code: 502, metadata: { raw: 'upstream connect error', provider_name: 'X' } } },
}

const bodyOf = (call: FakeCall | undefined) => (call?.body ?? {}) as Record<string, unknown> & { model: string; messages: { role: string; content: unknown }[]; response_format?: { type: string; json_schema?: { strict: boolean } } }
const posts = (calls: FakeCall[]) => calls.filter((c) => c.method === 'POST')

describe('openAiBaseUrl', () => {
  it('knows the hosted providers and tidies a custom address', () => {
    expect(openAiBaseUrl('groq', groqConfig)).toBe(GROQ)
    expect(openAiBaseUrl('openrouter', orConfig)).toBe(OPENROUTER)
    expect(openAiBaseUrl('custom', { apiKey: 'k', model: 'm', baseUrl: ' https://example.com/v1/ ' })).toBe('https://example.com/v1')
    expect(openAiBaseUrl('custom', { apiKey: 'k', model: 'm', baseUrl: 'https://example.com/v1/chat/completions' })).toBe('https://example.com/v1')
    expect(openAiBaseUrl('custom', { apiKey: 'k', model: 'm', baseUrl: 'http://localhost:11434/v1/chat/completions/' })).toBe('http://localhost:11434/v1')
    expect(openAiBaseUrl('custom', { apiKey: 'k', model: 'm' })).toBe('')
  })
})

describe('model lists', () => {
  it('spots vision models by name', () => {
    for (const id of ['llama-3.2-90b-vision-preview', 'qwen/qwen3.8-27b', 'Qwen2.5-VL-72B', 'llava-v1.6', 'mistral/pixtral-13b', 'meta-llama/llama-4-scout-17b-16e-instruct']) expect(looksLikeVisionModel(id)).toBe(true)
    for (const id of ['llama-3.3-70b-versatile', 'whisper-large-v3', 'meta-llama/llama-guard-4-12b', 'openai/gpt-oss-120b']) expect(looksLikeVisionModel(id)).toBe(false)
  })

  it('reads a Groq list: active chat models only', async () => {
    const entries = parseModelList('groq', await groqModels().json())
    expect(entries.map((e) => e.id)).toEqual(['llama-3.3-70b-versatile', 'qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct', 'openai/gpt-oss-120b'])
    expect(entries.filter((e) => e.vision).map((e) => e.id)).toEqual(['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct'])
  })

  it('reads an OpenRouter list: free text-answering models, vision from the stated modalities', async () => {
    const entries = parseModelList('openrouter', await openrouterModels().json())
    expect(entries).toEqual([
      { id: 'meta/llama-5-8b:free', vision: false, structured: false },
      { id: 'google/gemma-4-27b-it:free', vision: true, structured: false },
      { id: 'nvidia/nemotron-3.5-super-vl:free', vision: true, structured: true },
      { id: 'mistral/pixtral-13b:free', vision: true, structured: true },
    ])
  })

  it('survives a list that is not a list', () => {
    expect(parseModelList('groq', undefined)).toEqual([])
    expect(parseModelList('groq', { data: 'nope' })).toEqual([])
    expect(parseModelList('custom', [{ id: 'a' }, { nope: 1 }, 'x'])).toEqual([{ id: 'a', vision: false, structured: false }])
  })

  it('orders Groq models: choice, default, other vision models; chat models too when there is no picture', async () => {
    const entries = parseModelList('groq', await groqModels().json())
    expect(orderOpenAiModels('groq', entries, '', true)).toEqual(['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct'])
    expect(orderOpenAiModels('groq', entries, ' my/model ', true)).toEqual(['my/model', 'qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct'])
    expect(orderOpenAiModels('groq', entries, '', false)).toEqual(['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile'])
    // The default is dropped when the key's list is known and does not have it.
    expect(orderOpenAiModels('groq', entries.filter((e) => e.id !== 'qwen/qwen3.8-27b'), '', true)).toEqual(['meta-llama/llama-4-scout-17b-16e-instruct'])
    expect(orderOpenAiModels('groq', null, '', true)).toEqual(['qwen/qwen3.8-27b'])
  })

  it('orders OpenRouter models: the free router, the named default, then other free vision models', async () => {
    const entries = parseModelList('openrouter', await openrouterModels().json())
    expect(orderOpenAiModels('openrouter', entries, '', true)).toEqual(['openrouter/free', 'nvidia/nemotron-3.5-super-vl:free', 'mistral/pixtral-13b:free', 'google/gemma-4-27b-it:free'])
    expect(orderOpenAiModels('openrouter', entries, '', false).at(-1)).toBe('meta/llama-5-8b:free')
    expect(orderOpenAiModels('openrouter', null, '', true)).toEqual(['openrouter/free', 'nvidia/nemotron-3.5-super-vl:free'])
  })

  it('custom uses the chosen model only', () => {
    expect(orderOpenAiModels('custom', null, ' llava ', true)).toEqual(['llava'])
    expect(orderOpenAiModels('custom', null, '', true)).toEqual([])
  })
})

describe('buildOpenAiBody', () => {
  const request = testRequest()

  it('sends a system message, then text and one data-URL part per picture', () => {
    const two = testRequest({ images: [{ mime: 'image/jpeg', base64: 'QUJD' }, { mime: 'image/png', base64: 'REVG' }] })
    const body = bodyOf({ body: buildOpenAiBody('groq', two, 'm1', 'strict') } as FakeCall)
    expect(body.model).toBe('m1')
    expect(body.max_tokens).toBe(1000)
    expect(body.temperature).toBe(0.2)
    expect(body.messages.map((m) => m.role)).toEqual(['system', 'user'])
    expect(body.messages[1]?.content).toEqual([
      { type: 'text', text: 'TEXT' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD', detail: 'high' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,REVG', detail: 'high' } },
    ])
  })

  it('sends plain string content without pictures, and no detail hint at medium detail', () => {
    expect(bodyOf({ body: buildOpenAiBody('groq', testRequest({ images: [] }), 'm', 'strict') } as FakeCall).messages[1]?.content).toBe('TEXT')
    const medium = bodyOf({ body: buildOpenAiBody('groq', testRequest({ detail: 'medium' }), 'm', 'strict') } as FakeCall)
    expect(medium.messages[1]?.content).toEqual([{ type: 'text', text: 'TEXT' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }])
  })

  it('strict and schema: a json_schema response format, strictness differing', () => {
    for (const [variant, strict] of [['strict', true], ['schema', false]] as const) {
      const body = buildOpenAiBody('groq', request, 'm', variant)
      expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'test_schema', strict, schema: strictSchema(request.schema) } })
      expect(bodyOf({ body } as FakeCall).messages[0]?.content).toBe('SYSTEM\n\nReply with one JSON object only, no other text.')
    }
  })

  it('json-object and prompt: the schema is appended to the system prompt', () => {
    const jsonObject = buildOpenAiBody('groq', request, 'm', 'json-object')
    expect(jsonObject.response_format).toEqual({ type: 'json_object' })
    expect(bodyOf({ body: jsonObject } as FakeCall).messages[0]?.content).toContain(JSON.stringify(request.schema))
    const prompt = buildOpenAiBody('groq', request, 'm', 'prompt')
    expect('response_format' in prompt).toBe(false)
    expect(bodyOf({ body: prompt } as FakeCall).messages[0]?.content).toContain(JSON.stringify(request.schema))
  })

  it('asks OpenRouter to route only to hosts that honour the format, except in the last variant', () => {
    expect(OPENAI_VARIANTS.map((variant) => buildOpenAiBody('openrouter', request, 'm', variant).provider)).toEqual([{ require_parameters: true }, { require_parameters: true }, { require_parameters: true }, undefined])
    expect(buildOpenAiBody('groq', request, 'm', 'strict').provider).toBeUndefined()
  })
})

describe('parseOpenAiSuccess', () => {
  const choice = (message: Record<string, unknown>, finish = 'stop') => ({ model: 'answering/model', choices: [{ message, finish_reason: finish }] })

  it('reads string content and the answering model', () => {
    expect(parseOpenAiSuccess('groq', choice({ content: '{"a": 1}' }))).toEqual({ json: { a: 1 }, model: 'answering/model' })
  })

  it('reads content given as parts, and skips reasoning', () => {
    const parts = [{ type: 'reasoning', text: '{"draft": true}' }, { type: 'text', text: '{"a":' }, { type: 'text', text: ' 2}' }]
    expect(parseOpenAiSuccess('openrouter', choice({ content: parts })).json).toEqual({ a: 2 })
    expect(parseOpenAiSuccess('groq', choice({ content: '<think>\nhmm {"x": 1}\n</think>\n\n```json\n{"a": 3}\n```' })).json).toEqual({ a: 3 })
  })

  it('a cut-off reply is a bad response that says so', () => {
    expect(() => parseOpenAiSuccess('groq', choice({ content: '{"items": [{"name": "ri' }, 'length'))).toThrowError(expect.objectContaining({ kind: 'bad-response', message: expect.stringMatching(/cut off/) as unknown }))
    expect(() => parseOpenAiSuccess('groq', choice({ content: '{"a": 1}' }, 'length'))).toThrowError(expect.objectContaining({ kind: 'bad-response' }))
  })

  it('a refusal or a content filter is blocked', () => {
    expect(() => parseOpenAiSuccess('groq', choice({ content: null, refusal: "I'm sorry, I can't help with that." }))).toThrowError(expect.objectContaining({ kind: 'blocked', provider: 'groq' }))
    expect(() => parseOpenAiSuccess('openrouter', choice({ content: '' }, 'content_filter'))).toThrowError(expect.objectContaining({ kind: 'blocked' }))
  })

  it('empty, prose and non-object answers are bad responses', () => {
    const bad = expect.objectContaining({ kind: 'bad-response' })
    expect(() => parseOpenAiSuccess('groq', undefined)).toThrowError(bad)
    expect(() => parseOpenAiSuccess('groq', { choices: [] })).toThrowError(bad)
    expect(() => parseOpenAiSuccess('groq', choice({ content: null }))).toThrowError(bad)
    expect(() => parseOpenAiSuccess('groq', choice({ content: 'Here is your meal!' }))).toThrowError(bad)
    expect(() => parseOpenAiSuccess('groq', choice({ content: '[1, 2, 3]' }))).toThrowError(bad)
  })

  it('an error inside the choice is unavailable', () => {
    expect(() => parseOpenAiSuccess('openrouter', { choices: [{ error: { code: 502, message: 'Upstream failed' }, message: { content: '' } }] })).toThrowError(expect.objectContaining({ kind: 'unavailable' }))
  })
})

describe('classifyOpenAiFailure', () => {
  const classify = (provider: 'groq' | 'openrouter' | 'custom', status: number, body: unknown, retryAfterSec?: number, hasImages = true) => classifyOpenAiFailure(provider, { status, body, retryAfterSec }, NOW, hasImages)

  it('401 and 403 are bad-key', () => {
    expect(classify('groq', 401, errors.groqBadKey)).toMatchObject({ error: { kind: 'bad-key', provider: 'groq', status: 401 } })
    expect(classify('openrouter', 401, errors.orNoAuth).error.kind).toBe('bad-key')
    expect(classify('custom', 403, { detail: 'Forbidden' }).error.kind).toBe('bad-key')
  })

  it('a moderation 403 is blocked, not a key problem', () => {
    expect(classify('openrouter', 403, errors.orModerated).error.kind).toBe('blocked')
  })

  it("OpenRouter's data-policy 404 is bad-key with the fix, and stops", () => {
    const failure = classify('openrouter', 404, errors.orDataPolicy)
    expect(failure).toMatchObject({ error: { kind: 'bad-key', status: 404 }, stop: true })
    expect(failure.error.message).toMatch(/privacy settings/)
    expect(failure.error.message).toMatch(/free endpoints/)
    expect(failure.blockMs).toBeUndefined()
  })

  it('402 is quota and stops', () => {
    expect(classify('openrouter', 402, errors.orNoCredit)).toMatchObject({ error: { kind: 'quota', status: 402 }, stop: true })
  })

  it('a missing or retired model is blocked for a week', () => {
    const week = 7 * 86_400_000
    expect(classify('groq', 404, errors.groqNotFound)).toMatchObject({ error: { kind: 'unavailable' }, blockMs: week, blockWhy: 'not found' })
    expect(classify('groq', 400, errors.groqDecommissioned)).toMatchObject({ error: { kind: 'unavailable' }, blockMs: week, blockWhy: 'not found' })
    expect(classify('openrouter', 404, errors.orNoModel)).toMatchObject({ blockMs: week, blockWhy: 'not found' })
    expect(classify('custom', 404, undefined).error.message).toMatch(/base URL/)
  })

  it('429 with a per-minute limit is rate-limit with the wait', () => {
    expect(classify('groq', 429, errors.groqPerMinute, 8).error).toMatchObject({ kind: 'rate-limit', retryAfterSec: 8 })
    // Without a readable Retry-After header the wait comes from the message.
    expect(classify('groq', 429, errors.groqPerMinute).error).toMatchObject({ kind: 'rate-limit', retryAfterSec: 8 })
    expect(classify('openrouter', 429, errors.orPerMinute).error).toMatchObject({ kind: 'rate-limit', retryAfterSec: 30 })
    expect(classify('openrouter', 429, errors.orUpstream).error.kind).toBe('rate-limit')
    expect(classify('custom', 429, undefined).error).toMatchObject({ kind: 'rate-limit', retryAfterSec: 30 })
  })

  it('429 with a daily or free limit is quota', () => {
    const groq = classify('groq', 429, errors.groqPerDay)
    expect(groq).toMatchObject({ error: { kind: 'quota', retryAfterSec: 87 }, blockMs: 87_000, blockWhy: 'daily quota' })
    expect(groq.stop).toBeUndefined()
    const openrouter = classify('openrouter', 429, errors.orPerDay)
    // The account's free requests are spent: no other free model can help. The reset time comes from the body.
    expect(openrouter).toMatchObject({ error: { kind: 'quota', retryAfterSec: 6 * 3600 }, stop: true })
    expect(classify('custom', 429, { error: { message: 'You exceeded your current quota, please check your plan and billing details.', code: 'insufficient_quota' } })).toMatchObject({ error: { kind: 'quota' }, blockMs: 3_600_000 })
  })

  it('a request too large for the model moves on without a block', () => {
    const failure = classify('groq', 413, errors.groqTooLarge)
    expect(failure.error.kind).toBe('unavailable')
    expect(failure.blockMs).toBeUndefined()
    expect(failure.nextVariant).toBeUndefined()
    expect(classify('custom', 400, { error: { message: "This model's maximum context length is 4096 tokens." } }).nextVariant).toBeUndefined()
  })

  it('a 400 or 422 about the response format asks for the next request shape', () => {
    expect(classify('groq', 400, errors.groqNoSchema)).toMatchObject({ error: { kind: 'unavailable' }, nextVariant: true })
    expect(classify('groq', 400, errors.groqJsonFailed)).toMatchObject({ nextVariant: true })
    expect(classify('custom', 422, { detail: [{ loc: ['body', 'response_format', 'type'], msg: "Input should be 'text' or 'json_object'" }] })).toMatchObject({ nextVariant: true })
    expect(classify('custom', 400, { error: { message: 'Unrecognized request argument supplied: strict' } })).toMatchObject({ nextVariant: true })
  })

  it("OpenRouter's \"no host can do this format\" jumps to the prompt variants", () => {
    const failure = classify('openrouter', 404, errors.orNoParams)
    expect(failure).toMatchObject({ error: { kind: 'unavailable' }, promptVariant: true })
    expect(failure.blockMs).toBeUndefined()
  })

  it('a model that cannot read pictures is blocked for picture requests only', () => {
    expect(classify('groq', 400, errors.groqNoImages)).toMatchObject({ error: { kind: 'unavailable' }, blockMs: 7 * 86_400_000, blockImagesOnly: true, blockWhy: 'no images' })
    expect(classify('openrouter', 404, errors.orNoImageInput)).toMatchObject({ blockImagesOnly: true })
    expect(classify('groq', 400, { error: { message: 'invalid image data' } })).toMatchObject({ error: { kind: 'bad-response' } })
  })

  it('5xx and timeouts upstream are unavailable, and mean the model is busy', () => {
    expect(classify('openrouter', 502, errors.orBadGateway).error).toMatchObject({ kind: 'unavailable', status: 502, code: 'busy' })
    expect(classify('groq', 503, undefined).error).toMatchObject({ kind: 'unavailable', code: 'busy' })
    expect(classify('openrouter', 408, { error: { message: 'Timed out', code: 408 } }).error).toMatchObject({ kind: 'unavailable', code: 'busy' })
    expect(classify('custom', 418, { message: "I'm a teapot" }).error).toMatchObject({ kind: 'unavailable', message: "I'm a teapot" })
  })
})

describe('groqAdapter.run', () => {
  const respond = (handler: (call: FakeCall) => Response) => fakeFetch((call) => (call.method === 'GET' ? groqModels() : handler(call)))

  it('lists the models, then posts to chat/completions with a bearer key', async () => {
    const { fetch, calls } = respond(() => ok({ is_food: true }, 'qwen/qwen3.8-27b'))
    const deps = testDeps(fetch)
    const reply = await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(reply).toEqual({ json: { is_food: true }, provider: 'groq', model: 'qwen/qwen3.8-27b' })
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${GROQ}/models`, `POST ${GROQ}/chat/completions`])
    expect(calls[1]?.headers.Authorization).toBe('Bearer gsk_test')
    expect(bodyOf(calls[1]).response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } })
    expect(deps.memory.data.get('ai:variant:groq:qwen/qwen3.8-27b')).toBe('strict')
    expect(deps.memory.data.has(`ai:models:groq:${fingerprint('gsk_test')}`)).toBe(true)
  })

  it('caches the model list for twelve hours, per key', async () => {
    const { fetch, calls } = respond(() => ok({}))
    const deps = testDeps(fetch)
    await groqAdapter.run(groqConfig, testRequest(), deps)
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1)
    await groqAdapter.run({ apiKey: 'gsk_other', model: '' }, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2)
    deps.clock.now += 12 * 3_600_000 + 1
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(3)
  })

  it("puts the person's model first", async () => {
    const { fetch, calls } = respond(() => ok({}))
    await groqAdapter.run({ ...groqConfig, model: 'meta-llama/llama-4-scout-17b-16e-instruct' }, testRequest(), testDeps(fetch))
    expect(bodyOf(posts(calls)[0]).model).toBe('meta-llama/llama-4-scout-17b-16e-instruct')
  })

  it('falls through the response-format variants on 400 and remembers the one that worked', async () => {
    const { fetch, calls } = respond((call) => {
      const format = bodyOf(call).response_format
      if (format?.type === 'json_schema') return jsonResponse(400, errors.groqNoSchema)
      return ok({ fine: true })
    })
    const deps = testDeps(fetch)
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(posts(calls).map((c) => bodyOf(c).response_format?.type ?? 'none')).toEqual(['json_schema', 'json_schema', 'json_object'])
    expect(posts(calls).map((c) => bodyOf(c).response_format?.json_schema?.strict)).toEqual([true, false, undefined])
    expect(deps.memory.data.get('ai:variant:groq:qwen/qwen3.8-27b')).toBe('json-object')
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(posts(calls)).toHaveLength(4)
    expect(bodyOf(posts(calls)[3]).response_format).toEqual({ type: 'json_object' })
  })

  it('reaches the last variant, with no response_format at all', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).response_format ? jsonResponse(422, { error: { message: 'response_format is not supported' } }) : ok({})))
    await groqAdapter.run(groqConfig, testRequest(), testDeps(fetch))
    expect(posts(calls)).toHaveLength(4)
    expect('response_format' in bodyOf(posts(calls)[3])).toBe(false)
  })

  it('asks again with the schema in the prompt when a schema-constrained answer is not JSON', async () => {
    const { fetch, calls } = respond((call) =>
      bodyOf(call).response_format?.type === 'json_schema' ? jsonResponse(200, { choices: [{ message: { content: 'It looks like a tasty bowl of rice.' }, finish_reason: 'stop' }] }) : ok({ fixed: true }),
    )
    const deps = testDeps(fetch)
    const reply = await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(reply.json).toEqual({ fixed: true })
    expect(posts(calls).map((c) => bodyOf(c).response_format?.type)).toEqual(['json_schema', 'json_object'])
    expect(deps.memory.data.get('ai:variant:groq:qwen/qwen3.8-27b')).toBe('json-object')
  })

  it('moves to the next model when a model is gone, and skips it for a week', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).model === 'qwen/qwen3.8-27b' ? jsonResponse(404, errors.groqNotFound) : ok({}, bodyOf(call).model)))
    const deps = testDeps(fetch)
    expect((await groqAdapter.run(groqConfig, testRequest(), deps)).model).toBe('meta-llama/llama-4-scout-17b-16e-instruct')
    expect(await isBlocked(deps, 'groq', fingerprint('gsk_test'), 'qwen/qwen3.8-27b')).toBe(true)
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(posts(calls).filter((c) => bodyOf(c).model === 'qwen/qwen3.8-27b')).toHaveLength(1)
    deps.clock.now += 7 * 86_400_000 + 1
    expect(await isBlocked(deps, 'groq', fingerprint('gsk_test'), 'qwen/qwen3.8-27b')).toBe(false)
  })

  it('treats a decommissioned model (HTTP 400) the same way, without trying other variants', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).model === 'qwen/qwen3.8-27b' ? jsonResponse(400, errors.groqDecommissioned) : ok({})))
    await groqAdapter.run(groqConfig, testRequest(), testDeps(fetch))
    expect(posts(calls).map((c) => bodyOf(c).model)).toEqual(['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct'])
  })

  it('moves on when a model has used its day, and comes back when the limit lifts', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).model === 'qwen/qwen3.8-27b' ? jsonResponse(429, errors.groqPerDay) : ok({}, bodyOf(call).model)))
    const deps = testDeps(fetch)
    expect((await groqAdapter.run(groqConfig, testRequest(), deps)).model).toBe('meta-llama/llama-4-scout-17b-16e-instruct')
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(posts(calls).filter((c) => bodyOf(c).model === 'qwen/qwen3.8-27b')).toHaveLength(1)
    deps.clock.now += 88_000
    await groqAdapter.run(groqConfig, testRequest(), deps).catch(() => {})
    expect(posts(calls).filter((c) => bodyOf(c).model === 'qwen/qwen3.8-27b')).toHaveLength(2)
  })

  it('waits out a short per-minute limit once, using the Retry-After header', async () => {
    let n = 0
    const { fetch } = respond(() => (++n <= 2 ? jsonResponse(429, errors.groqPerMinute, { 'Retry-After': n === 1 ? '9' : '3' }) : ok({ after: 'wait' })))
    const deps = testDeps(fetch)
    expect((await groqAdapter.run(groqConfig, testRequest(), deps)).json).toEqual({ after: 'wait' })
    expect(deps.slept).toEqual([4000])
  })

  it('reports a long per-minute limit without waiting', async () => {
    const { fetch } = respond(() => jsonResponse(429, { error: { message: 'Rate limit reached on requests per minute (RPM). Please try again in 48s.' } }))
    const deps = testDeps(fetch)
    await expect(groqAdapter.run(groqConfig, testRequest(), deps)).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 48, provider: 'groq' })
    expect(deps.slept).toEqual([])
  })

  it('stops on a bad key at the model list, before any chat call', async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse(401, errors.groqBadKey))
    await expect(groqAdapter.run(groqConfig, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key' })
    expect(calls).toHaveLength(1)
  })

  it('carries on from the default model when the list cannot be fetched', async () => {
    const { fetch } = fakeFetch((call) => (call.method === 'GET' ? jsonResponse(503, {}) : ok({})))
    expect((await groqAdapter.run(groqConfig, testRequest(), testDeps(fetch))).model).toBe('qwen/qwen3.8-27b')
  })

  it('stops at a refusal; moves on after a cut-off answer or a server error', async () => {
    const refusal = respond(() => jsonResponse(200, { choices: [{ message: { content: null, refusal: 'No.' }, finish_reason: 'stop' }] }))
    await expect(groqAdapter.run(groqConfig, testRequest(), testDeps(refusal.fetch))).rejects.toMatchObject({ kind: 'blocked' })
    expect(posts(refusal.calls)).toHaveLength(1)

    const cutOff = respond((call) => (bodyOf(call).model === 'qwen/qwen3.8-27b' ? jsonResponse(200, { choices: [{ message: { content: '{"a": ' }, finish_reason: 'length' }] }) : ok({ whole: true })))
    expect((await groqAdapter.run(groqConfig, testRequest(), testDeps(cutOff.fetch))).json).toEqual({ whole: true })
    expect(posts(cutOff.calls)).toHaveLength(2)

    const all = respond(() => jsonResponse(500, { error: { message: 'Internal Server Error' } }))
    await expect(groqAdapter.run(groqConfig, testRequest(), testDeps(all.fetch))).rejects.toMatchObject({ kind: 'unavailable', status: 500 })
  })

  it('skips a model that answered 5xx for ten minutes', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).model === 'qwen/qwen3.8-27b' ? jsonResponse(503, { error: { message: 'Service Unavailable' } }) : ok({}, bodyOf(call).model)))
    const deps = testDeps(fetch)
    await groqAdapter.run(groqConfig, testRequest(), deps)
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(posts(calls).filter((c) => bodyOf(c).model === 'qwen/qwen3.8-27b')).toHaveLength(1)
    deps.clock.now += 10 * 60_000 + 1
    await groqAdapter.run(groqConfig, testRequest(), deps)
    expect(posts(calls).filter((c) => bodyOf(c).model === 'qwen/qwen3.8-27b')).toHaveLength(2)
  })

  it('turns down a key with characters no key has, without sending anything', async () => {
    const { fetch, calls } = respond(() => ok({}))
    await expect(groqAdapter.run({ apiKey: 'gsk_\u200btest', model: '' }, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key', code: 'key-characters' })
    await expect(openrouterAdapter.listModels({ apiKey: '\u201csk-or-v1-test\u201d', model: '' }, testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key', code: 'key-characters' })
    expect(calls).toEqual([])
  })

  it('remembers that a model cannot read pictures, but still uses it for text', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).model === 'qwen/qwen3.8-27b' && Array.isArray(bodyOf(call).messages[1]?.content) ? jsonResponse(400, errors.groqNoImages) : ok({}, bodyOf(call).model)))
    const deps = testDeps(fetch)
    expect((await groqAdapter.run(groqConfig, testRequest(), deps)).model).toBe('meta-llama/llama-4-scout-17b-16e-instruct')
    expect((await groqAdapter.run(groqConfig, testRequest(), deps)).model).toBe('meta-llama/llama-4-scout-17b-16e-instruct')
    expect(posts(calls).filter((c) => bodyOf(c).model === 'qwen/qwen3.8-27b')).toHaveLength(1)
    expect((await groqAdapter.run(groqConfig, testRequest({ images: [] }), deps)).model).toBe('qwen/qwen3.8-27b')
  })

  it('uses other chat models for a request without pictures', async () => {
    const { fetch, calls } = respond((call) => (looksLikeVisionModel(bodyOf(call).model) ? jsonResponse(503, {}) : ok({}, bodyOf(call).model)))
    expect((await groqAdapter.run(groqConfig, testRequest({ images: [] }), testDeps(fetch))).model).toBe('openai/gpt-oss-120b')
    expect(bodyOf(posts(calls)[0]).messages[1]?.content).toBe('TEXT')
  })

  it('passes network failures and cancellation straight up', async () => {
    const offline = fakeFetch(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(groqAdapter.run(groqConfig, testRequest(), testDeps(offline.fetch))).rejects.toMatchObject({ kind: 'network', provider: 'groq' })
    const controller = new AbortController()
    controller.abort()
    await expect(groqAdapter.run(groqConfig, testRequest({ signal: controller.signal }), testDeps(offline.fetch))).rejects.toMatchObject({ kind: 'aborted' })
  })
})

describe('openrouterAdapter.run', () => {
  const respond = (handler: (call: FakeCall) => Response) => fakeFetch((call) => (call.method === 'GET' ? openrouterModels() : handler(call)))

  it('starts with the free router and reports the model that really answered', async () => {
    const { fetch, calls } = respond(() => ok({ a: 1 }, 'google/gemma-4-27b-it:free'))
    const reply = await openrouterAdapter.run(orConfig, testRequest(), testDeps(fetch))
    expect(reply).toEqual({ json: { a: 1 }, provider: 'openrouter', model: 'google/gemma-4-27b-it:free' })
    expect(posts(calls)[0]?.url).toBe(`${OPENROUTER}/chat/completions`)
    expect(bodyOf(posts(calls)[0]).model).toBe('openrouter/free')
    expect(posts(calls)[0]?.headers.Authorization).toBe('Bearer sk-or-v1-test')
  })

  it('walks router, named default, then other free vision models', async () => {
    const { fetch, calls } = respond(() => jsonResponse(502, errors.orBadGateway))
    await expect(openrouterAdapter.run(orConfig, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'unavailable' })
    expect(posts(calls).map((c) => bodyOf(c).model)).toEqual(['openrouter/free', 'nvidia/nemotron-3.5-super-vl:free', 'mistral/pixtral-13b:free', 'google/gemma-4-27b-it:free'])
  })

  it('stops at the data-policy 404 with a bad-key error that names the fix', async () => {
    const { fetch, calls } = respond(() => jsonResponse(404, errors.orDataPolicy))
    const deps = testDeps(fetch)
    const error = await openrouterAdapter.run(orConfig, testRequest(), deps).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'bad-key', provider: 'openrouter', status: 404 })
    expect(posts(calls)).toHaveLength(1)
    // The account is the problem, not the model: nothing is marked as missing.
    expect([...deps.memory.data.keys()].filter((key) => key.startsWith('ai:block:'))).toEqual([])
  })

  it('stops when the free requests for the day are spent', async () => {
    const { fetch, calls } = respond(() => jsonResponse(429, errors.orPerDay))
    await expect(openrouterAdapter.run(orConfig, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'quota', retryAfterSec: 6 * 3600 })
    expect(posts(calls)).toHaveLength(1)
  })

  it('moves to the next model when one is rate-limited upstream', async () => {
    const { fetch } = respond((call) => (bodyOf(call).model === 'openrouter/free' ? jsonResponse(429, errors.orUpstream) : ok({}, bodyOf(call).model)))
    expect((await openrouterAdapter.run(orConfig, testRequest(), testDeps(fetch))).model).toBe('nvidia/nemotron-3.5-super-vl:free')
  })

  it('jumps to the prompt variants when no host honours the response format', async () => {
    const { fetch, calls } = respond((call) => (bodyOf(call).provider ? jsonResponse(404, errors.orNoParams) : ok({ plain: true })))
    const deps = testDeps(fetch)
    expect((await openrouterAdapter.run(orConfig, testRequest(), deps)).json).toEqual({ plain: true })
    expect(posts(calls).map((c) => bodyOf(c).response_format?.type ?? 'none')).toEqual(['json_schema', 'json_object', 'none'])
    expect(deps.memory.data.get('ai:variant:openrouter:openrouter/free')).toBe('prompt')
    expect([...deps.memory.data.keys()].filter((key) => key.startsWith('ai:block:'))).toEqual([])
  })

  it('reads an error object delivered with HTTP 200', async () => {
    const { fetch } = respond((call) => (bodyOf(call).model === 'openrouter/free' ? jsonResponse(200, errors.orPerMinute) : ok({}, bodyOf(call).model)))
    const deps = testDeps(fetch, { maxWaitSec: 0 })
    expect((await openrouterAdapter.run(orConfig, testRequest(), deps)).model).toBe('nvidia/nemotron-3.5-super-vl:free')
    const all = respond(() => jsonResponse(200, errors.orPerMinute))
    await expect(openrouterAdapter.run(orConfig, testRequest(), testDeps(all.fetch, { maxWaitSec: 0 }))).rejects.toMatchObject({ kind: 'rate-limit' })
  })

  it('a moderation refusal is blocked and stops', async () => {
    const { fetch, calls } = respond(() => jsonResponse(403, errors.orModerated))
    await expect(openrouterAdapter.run(orConfig, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'blocked' })
    expect(posts(calls)).toHaveLength(1)
  })
})

describe('customAdapter', () => {
  const config = { apiKey: 'secret', model: 'llava:13b', baseUrl: 'https://llm.example.com/v1/chat/completions' }

  it('posts to the address given, with the chosen model only and no model list', async () => {
    const { fetch, calls } = fakeFetch(() => ok({ ok: true }))
    const reply = await customAdapter.run(config, testRequest(), testDeps(fetch))
    expect(reply).toEqual({ json: { ok: true }, provider: 'custom', model: 'llava:13b' })
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://llm.example.com/v1/chat/completions'])
    expect(calls[0]?.headers.Authorization).toBe('Bearer secret')
  })

  it('needs a base URL and a model', async () => {
    const { fetch, calls } = fakeFetch(() => ok({}))
    await expect(customAdapter.run({ ...config, baseUrl: ' ' }, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'no-key' })
    await expect(customAdapter.run({ ...config, model: '' }, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'no-key' })
    expect(calls).toHaveLength(0)
  })

  it('still asks its one model after it was marked missing (the address may have been fixed)', async () => {
    let fixed = false
    const { fetch, calls } = fakeFetch(() => (fixed ? ok({}) : new Response('<html>Not Found</html>', { status: 404 })))
    const deps = testDeps(fetch)
    await expect(customAdapter.run(config, testRequest(), deps)).rejects.toMatchObject({ kind: 'unavailable', status: 404 })
    fixed = true
    await expect(customAdapter.run(config, testRequest(), deps)).resolves.toMatchObject({ model: 'llava:13b' })
    expect(calls).toHaveLength(2)
  })

  it('falls through every variant on unexplained 400s from an unknown server', async () => {
    const { fetch, calls } = fakeFetch((call) => (bodyOf(call).response_format ? jsonResponse(400, { error: 'bad request' }) : ok({})))
    await customAdapter.run(config, testRequest(), testDeps(fetch))
    expect(calls).toHaveLength(4)
  })

  it('lists every model of the service, likely vision models first', async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse(200, { data: [{ id: 'mistral:7b' }, { id: 'llava:13b' }, { id: 'nomic-embed-text' }, { id: 'qwen3-vl:8b' }] }))
    expect(await customAdapter.listModels(config, testDeps(fetch))).toEqual(['llava:13b', 'qwen3-vl:8b', 'mistral:7b'])
    expect(calls[0]?.url).toBe('https://llm.example.com/v1/models')
  })
})

describe('listModels', () => {
  it('Groq: vision models, default first; rejects on a bad key', async () => {
    const good = fakeFetch(() => groqModels())
    expect(await groqAdapter.listModels(groqConfig, testDeps(good.fetch))).toEqual(['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct'])
    const bad = fakeFetch(() => jsonResponse(401, errors.groqBadKey))
    await expect(groqAdapter.listModels(groqConfig, testDeps(bad.fetch))).rejects.toMatchObject({ kind: 'bad-key' })
  })

  it('OpenRouter: the free router, then free vision models', async () => {
    const { fetch } = fakeFetch(() => openrouterModels())
    expect(await openrouterAdapter.listModels(orConfig, testDeps(fetch))).toEqual(['openrouter/free', 'nvidia/nemotron-3.5-super-vl:free', 'mistral/pixtral-13b:free', 'google/gemma-4-27b-it:free'])
  })
})
