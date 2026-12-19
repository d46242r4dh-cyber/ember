import { describe, expect, it } from 'vitest'
import { GEMINI_MODELS, GEMINI_VARIANTS, buildGeminiBody, classifyGeminiFailure, geminiAdapter, orderGeminiModels, parseGeminiSuccess } from './gemini'
import { blockedWhy, fingerprint, isBlocked, msUntilPacificMidnight } from './http'
import { fakeFetch, jsonResponse, testDeps, testRequest, type FakeCall } from './test-helpers'

const BASE = 'https://generativelanguage.googleapis.com/v1beta'
const KEY = 'AIzaSyTestKey'
const SCOPE = fingerprint(KEY)
const config = { apiKey: ` ${KEY} `, model: '' }
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0)

const ok = (json: unknown, extra: Record<string, unknown> = {}) =>
  jsonResponse(200, { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(json) }] }, finishReason: 'STOP' }], ...extra })

const modelList = (ids: string[]) =>
  jsonResponse(200, { models: ids.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent', 'countTokens'] })) })

/** Realistic error bodies, as the Gemini API sends them. */
const errors = {
  badKey: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] } },
  unknownField: { error: { code: 400, message: 'Invalid JSON payload received. Unknown name "responseFormat" at \'generation_config\': Cannot find field.', status: 'INVALID_ARGUMENT' } },
  location: { error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } },
  forbidden: { error: { code: 403, message: 'Generative Language API has not been used in project 123 before or it is disabled.', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } },
  notFound: { error: { code: 404, message: 'models/gemini-9-flash is not found for API version v1beta, or is not supported for generateContent.', status: 'NOT_FOUND' } },
  perDay: {
    error: {
      code: 429,
      message: 'You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash\nPlease retry in 34.07s.',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Learn more', url: 'https://ai.google.dev/gemini-api/docs/rate-limits' }] },
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaDimensions: { location: 'global', model: 'gemini-3.8-flash' }, quotaValue: '20' }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '34s' },
      ],
    },
  },
  perMinute: (delay: string) => ({
    error: {
      code: 429,
      message: `You exceeded your current quota. Please retry in ${delay}.`,
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '10' }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay },
      ],
    },
  }),
  notFree: { error: { code: 429, message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-hydrogen', status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '0' }] }] } },
  verify: { error: { code: 403, message: 'Verify your account to use the free tier.', status: 'PERMISSION_DENIED', details: [{ reason: 'FREE_TIER_VERIFICATION_REQUIRED' }] } },
  overloaded: { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } },
}

const modelOf = (call: FakeCall) => /models\/([^:]+):generateContent/.exec(call.url)?.[1] ?? ''
const config_ = (call: FakeCall) => ((call.body as { generationConfig: Record<string, unknown> }).generationConfig)

describe('orderGeminiModels', () => {
  it('uses the built-in order when the key\'s list is unknown, the person\'s choice first', () => {
    expect(orderGeminiModels(null, '', 'full')).toEqual([...GEMINI_MODELS])
    expect(orderGeminiModels(null, 'models/gemini-3.6-flash', 'full')[0]).toBe('gemini-3.6-flash')
    expect(orderGeminiModels(null, 'my-tuned-model', 'full')[0]).toBe('my-tuned-model')
    expect(new Set(orderGeminiModels(null, 'gemini-3.6-flash', 'full')).size).toBe(GEMINI_MODELS.length)
  })

  it('keeps only models the key can see, with newer Flash models ahead and unsuitable ones left out', () => {
    const available = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-4.2-flash', 'gemini-4.2-flash-lite', 'gemini-4.2-flash-image', 'gemini-4.2-flash-tts', 'gemini-2.5-flash', 'gemini-3.2-flash', 'text-embedding-004', 'gemini-4-pro']
    expect(orderGeminiModels(available, '', 'full')).toEqual(['gemini-4.2-flash', 'gemini-4.2-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.2-flash'])
  })

  it('puts the lite models first for light jobs', () => {
    const light = orderGeminiModels(null, '', 'light')
    expect(light.slice(0, 2)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'])
    expect(light).toHaveLength(GEMINI_MODELS.length)
  })
})

describe('buildGeminiBody', () => {
  const request = testRequest()

  it('always sends the system text, the picture, then the text', () => {
    for (const variant of GEMINI_VARIANTS) {
      const body = buildGeminiBody(request, variant) as { systemInstruction: { parts: { text: string }[] }; contents: unknown[] }
      expect(body.contents).toEqual([{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } }, { text: 'TEXT' }] }])
      expect(body.systemInstruction.parts[0]?.text.startsWith('SYSTEM')).toBe(true)
    }
  })

  it('tries the documented fields first', () => {
    expect(GEMINI_VARIANTS).toEqual(['legacy', 'plain', 'format', 'json', 'bare'])
  })

  it('format: the successor field, a list, with low thinking and high resolution', () => {
    expect(buildGeminiBody(request, 'format').generationConfig).toEqual({
      maxOutputTokens: 1000,
      responseFormat: [{ text: { mimeType: 'application/json', schema: request.schema } }],
      thinkingConfig: { thinkingLevel: 'LOW' },
      mediaResolution: 'MEDIA_RESOLUTION_HIGH',
    })
  })

  it('legacy: responseMimeType with responseJsonSchema, low thinking', () => {
    expect(buildGeminiBody(testRequest({ detail: 'medium' }), 'legacy').generationConfig).toEqual({
      maxOutputTokens: 1000,
      responseMimeType: 'application/json',
      responseJsonSchema: request.schema,
      thinkingConfig: { thinkingLevel: 'LOW' },
      mediaResolution: 'MEDIA_RESOLUTION_MEDIUM',
    })
  })

  it('plain: the same without the options some models refuse', () => {
    expect(buildGeminiBody(request, 'plain').generationConfig).toEqual({ maxOutputTokens: 1000, responseMimeType: 'application/json', responseJsonSchema: request.schema })
  })

  it('json and bare: the schema moves into the system text', () => {
    const json = buildGeminiBody(request, 'json') as { systemInstruction: { parts: { text: string }[] }; generationConfig: unknown }
    expect(json.generationConfig).toEqual({ maxOutputTokens: 1000, responseMimeType: 'application/json' })
    expect(json.systemInstruction.parts[0]?.text).toContain(JSON.stringify(request.schema))
    const bare = buildGeminiBody(request, 'bare') as { systemInstruction: { parts: { text: string }[] }; generationConfig: unknown }
    expect(bare.generationConfig).toEqual({ maxOutputTokens: 1000 })
    expect(bare.systemInstruction.parts[0]?.text).toContain(JSON.stringify(request.schema))
    for (const variant of ['legacy', 'plain', 'format'] as const) expect((buildGeminiBody(request, variant) as typeof bare).systemInstruction.parts[0]?.text).toBe('SYSTEM')
  })

  it('sends no resolution setting without a picture', () => {
    const body = buildGeminiBody(testRequest({ images: [] }), 'format') as { contents: { parts: unknown[] }[]; generationConfig: Record<string, unknown> }
    expect(body.generationConfig.mediaResolution).toBeUndefined()
    expect(body.contents[0]?.parts).toEqual([{ text: 'TEXT' }])
  })
})

describe('parseGeminiSuccess', () => {
  it('joins the text parts and leaves thought parts out', () => {
    const body = {
      candidates: [
        {
          content: { parts: [{ text: 'Let me think: {"wrong": true}', thought: true }, { text: '{"is_food": true,' }, { text: ' "items": []}' }, { thoughtSignature: 'abc' }] },
          finishReason: 'STOP',
        },
      ],
    }
    expect(parseGeminiSuccess(body)).toEqual({ is_food: true, items: [] })
  })

  it('reads fenced JSON', () => {
    expect(parseGeminiSuccess({ candidates: [{ content: { parts: [{ text: '```json\n{"a":1}\n```' }] }, finishReason: 'STOP' }] })).toEqual({ a: 1 })
  })

  it('reports a blocked prompt', () => {
    expect(() => parseGeminiSuccess({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: {} })).toThrowError(expect.objectContaining({ kind: 'blocked', provider: 'gemini' }))
    expect(() => parseGeminiSuccess({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, candidates: [] })).toThrowError(expect.objectContaining({ kind: 'blocked' }))
  })

  it('reports a blocked answer', () => {
    expect(() => parseGeminiSuccess({ candidates: [{ finishReason: 'SAFETY' }] })).toThrowError(expect.objectContaining({ kind: 'blocked' }))
    expect(() => parseGeminiSuccess({ candidates: [{ content: { parts: [{ text: '{"items": [' }] }, finishReason: 'RECITATION' }] })).toThrowError(expect.objectContaining({ kind: 'blocked' }))
  })

  it('reports a cut-off answer, with or without partial text', () => {
    const cutOff = expect.objectContaining({ kind: 'bad-response', message: expect.stringMatching(/cut off/) as unknown })
    expect(() => parseGeminiSuccess({ candidates: [{ content: { parts: [{ text: '{"items": [{"name": "ri' }] }, finishReason: 'MAX_TOKENS' }] })).toThrowError(cutOff)
    expect(() => parseGeminiSuccess({ candidates: [{ content: {}, finishReason: 'MAX_TOKENS' }] })).toThrowError(cutOff)
  })

  it('rejects empty answers, prose, and JSON that is not an object', () => {
    const bad = expect.objectContaining({ kind: 'bad-response' })
    expect(() => parseGeminiSuccess(undefined)).toThrowError(bad)
    expect(() => parseGeminiSuccess({})).toThrowError(bad)
    expect(() => parseGeminiSuccess({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] })).toThrowError(bad)
    expect(() => parseGeminiSuccess({ candidates: [{ content: { parts: [{ text: 'I could not see any food.' }] }, finishReason: 'STOP' }] })).toThrowError(bad)
    expect(() => parseGeminiSuccess({ candidates: [{ content: { parts: [{ text: '[1, 2]' }] }, finishReason: 'STOP' }] })).toThrowError(bad)
    expect(() => parseGeminiSuccess({ candidates: [{ content: { parts: [{ text: '"just a string"' }] }, finishReason: 'STOP' }] })).toThrowError(bad)
  })
})

describe('classifyGeminiFailure', () => {
  const classify = (status: number, body: unknown, retryAfterSec?: number) => classifyGeminiFailure({ status, body, retryAfterSec }, NOW)

  it('a rejected key is bad-key, whatever the status', () => {
    expect(classify(400, errors.badKey)).toMatchObject({ error: { kind: 'bad-key', status: 400, provider: 'gemini' } })
    expect(classify(400, errors.badKey).nextVariant).toBeUndefined()
    expect(classify(401, undefined).error.kind).toBe('bad-key')
    expect(classify(403, errors.forbidden).error).toMatchObject({ kind: 'bad-key', message: expect.stringMatching(/disabled/) as unknown })
    expect(classify(400, { error: { message: 'API key expired. Please renew the API key.', status: 'INVALID_ARGUMENT' } }).error.kind).toBe('bad-key')
  })

  it('an account that must be verified first', () => {
    expect(classify(403, errors.verify).error.kind).toBe('needs-verification')
  })

  it('a 400 about the request asks for the next request shape', () => {
    expect(classify(400, errors.unknownField)).toMatchObject({ error: { kind: 'unavailable' }, nextVariant: true })
    expect(classify(400, undefined)).toMatchObject({ nextVariant: true })
  })

  it('an unsupported region stops everything', () => {
    const failure = classify(400, errors.location)
    expect(failure).toMatchObject({ error: { kind: 'unavailable', status: 400 }, stop: true })
    expect(failure.nextVariant).toBeUndefined()
  })

  it('a missing model is skipped for a week', () => {
    expect(classify(404, errors.notFound)).toMatchObject({ error: { kind: 'unavailable' }, blockMs: 7 * 86_400_000, blockWhy: 'not found' })
  })

  it('a used-up day is quota until midnight Pacific', () => {
    const failure = classify(429, errors.perDay)
    const untilMidnight = msUntilPacificMidnight(NOW)
    expect(failure).toMatchObject({ error: { kind: 'quota', retryAfterSec: untilMidnight / 1000 }, blockMs: untilMidnight, blockWhy: 'daily quota' })
    // 12:00 UTC on 19 December is 04:00 in Los Angeles.
    expect(untilMidnight).toBe(20 * 3_600_000)
  })

  it('a model outside the free tier is quota, skipped for a week', () => {
    expect(classify(429, errors.notFree)).toMatchObject({ error: { kind: 'quota' }, blockMs: 7 * 86_400_000, blockWhy: 'not free' })
    expect(classify(429, { error: { message: 'Quota exceeded for metric: x, limit: 0, model: y' } })).toMatchObject({ blockWhy: 'not free' })
  })

  it('a per-minute limit is rate-limit with the wait Google names', () => {
    const failure = classify(429, errors.perMinute('12.4s'))
    expect(failure.error).toMatchObject({ kind: 'rate-limit', retryAfterSec: 13 })
    expect(failure.blockMs).toBeUndefined()
    expect(classify(429, { error: { message: 'Resource has been exhausted. Please retry in 7.5s.' } }).error.retryAfterSec).toBe(8)
    expect(classify(429, { error: { message: 'Resource has been exhausted.' } }, 9).error.retryAfterSec).toBe(9)
    expect(classify(429, undefined).error).toMatchObject({ kind: 'rate-limit', retryAfterSec: 60 })
    // Some Google endpoints wrap the error in an array.
    expect(classify(429, [errors.perMinute('3s')]).error.retryAfterSec).toBe(3)
  })

  it('server trouble and anything else is unavailable', () => {
    expect(classify(503, errors.overloaded)).toMatchObject({ error: { kind: 'unavailable', status: 503 } })
    expect(classify(500, undefined).error.kind).toBe('unavailable')
    expect(classify(413, { error: { message: 'Request payload size exceeds the limit.' } }).error).toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/exceeds/) as unknown })
  })
})

describe('geminiAdapter.run', () => {
  it('asks the first model with the key in a header, and returns its JSON', async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? modelList([...GEMINI_MODELS]) : ok({ is_food: true })))
    const deps = testDeps(fetch)
    const reply = await geminiAdapter.run(config, testRequest(), deps)
    expect(reply).toEqual({ json: { is_food: true }, provider: 'gemini', model: 'gemini-3.8-flash' })
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${BASE}/models?pageSize=1000`, `POST ${BASE}/models/gemini-3.8-flash:generateContent`])
    expect(calls[1]?.headers['x-goog-api-key']).toBe(KEY)
    expect(calls[1]?.url).not.toContain(KEY)
    expect(config_(calls[1] as FakeCall)).toMatchObject({ responseMimeType: 'application/json', responseJsonSchema: testRequest().schema, thinkingConfig: { thinkingLevel: 'LOW' } })
    expect(deps.memory.data.get('ai:variant:gemini:gemini-3.8-flash')).toBe('legacy')
  })

  it('caches the model list for twelve hours', async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? modelList([...GEMINI_MODELS]) : ok({})))
    const deps = testDeps(fetch)
    await geminiAdapter.run(config, testRequest(), deps)
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1)
    deps.clock.now += 12 * 3_600_000 + 1
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2)
  })

  it('follows the pages of the model list', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'POST') return ok({})
      return call.url.includes('pageToken=p2') ? modelList(['gemini-3.6-flash']) : jsonResponse(200, { models: [{ name: 'models/embedding-1', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'p2' })
    })
    const reply = await geminiAdapter.run(config, testRequest(), testDeps(fetch))
    expect(reply.model).toBe('gemini-3.6-flash')
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2)
  })

  it('works from the built-in list when the model list cannot be fetched', async () => {
    const { fetch } = fakeFetch((call) => (call.method === 'GET' ? jsonResponse(500, errors.overloaded) : ok({})))
    expect((await geminiAdapter.run(config, testRequest(), testDeps(fetch))).model).toBe('gemini-3.8-flash')
  })

  it('stops on a bad key without asking any model', async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse(400, errors.badKey))
    await expect(geminiAdapter.run(config, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key' })
    expect(calls).toHaveLength(1)
  })

  it('falls through the request shapes on HTTP 400 and remembers the one that worked', async () => {
    // A server that has dropped the older fields and takes only responseFormat.
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList([...GEMINI_MODELS])
      return config_(call).responseMimeType ? jsonResponse(400, errors.unknownField) : ok({ fine: true })
    })
    const deps = testDeps(fetch)
    const reply = await geminiAdapter.run(config, testRequest(), deps)
    expect(reply.model).toBe('gemini-3.8-flash')
    const posts = calls.filter((c) => c.method === 'POST')
    expect(posts.map((c) => Object.keys(config_(c)).sort().join(','))).toEqual([
      'maxOutputTokens,mediaResolution,responseJsonSchema,responseMimeType,thinkingConfig',
      'maxOutputTokens,responseJsonSchema,responseMimeType',
      'maxOutputTokens,mediaResolution,responseFormat,thinkingConfig',
    ])
    expect(deps.memory.data.get('ai:variant:gemini:gemini-3.8-flash')).toBe('format')

    // Next time it starts with the shape that worked.
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(4)
  })

  it('drops the thinking option for a model that refuses it', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList([...GEMINI_MODELS])
      return config_(call).thinkingConfig ? jsonResponse(400, { error: { code: 400, message: 'Thinking level is not supported for this model.', status: 'INVALID_ARGUMENT' } }) : ok({ fine: true })
    })
    const deps = testDeps(fetch)
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2)
    expect(deps.memory.data.get('ai:variant:gemini:gemini-3.8-flash')).toBe('plain')
  })

  it('reaches the prompt-only shapes when no structured field is accepted', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList([...GEMINI_MODELS])
      const generation = config_(call)
      return generation.responseMimeType || generation.responseFormat ? jsonResponse(400, errors.unknownField) : ok({ fine: true })
    })
    const deps = testDeps(fetch)
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(5)
    expect(deps.memory.data.get('ai:variant:gemini:gemini-3.8-flash')).toBe('bare')
  })

  it('gives up on a model after the last shape, and tries the next model', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList(['gemini-3.8-flash', 'gemini-3.6-flash'])
      return modelOf(call) === 'gemini-3.8-flash' ? jsonResponse(400, errors.unknownField) : ok({})
    })
    const reply = await geminiAdapter.run(config, testRequest(), testDeps(fetch))
    expect(reply.model).toBe('gemini-3.6-flash')
    expect(calls.filter((c) => modelOf(c) === 'gemini-3.8-flash')).toHaveLength(GEMINI_VARIANTS.length)
  })

  it('moves to the next model on 404 and skips the missing one for a week', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList([...GEMINI_MODELS])
      return modelOf(call) === 'gemini-3.8-flash' ? jsonResponse(404, errors.notFound) : ok({})
    })
    const deps = testDeps(fetch)
    expect((await geminiAdapter.run(config, testRequest(), deps)).model).toBe('gemini-4-hydrogen')
    expect(await isBlocked(deps, 'gemini', SCOPE, 'gemini-3.8-flash')).toBe(true)
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => modelOf(c) === 'gemini-3.8-flash')).toHaveLength(1)
    deps.clock.now += 7 * 86_400_000 + 1
    expect(await isBlocked(deps, 'gemini', SCOPE, 'gemini-3.8-flash')).toBe(false)
  })

  it('moves to the next model on a per-day quota and skips the used-up one until midnight Pacific', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList([...GEMINI_MODELS])
      return modelOf(call) === 'gemini-3.8-flash' ? jsonResponse(429, errors.perDay) : ok({})
    })
    const deps = testDeps(fetch)
    expect((await geminiAdapter.run(config, testRequest(), deps)).model).toBe('gemini-4-hydrogen')
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => modelOf(c) === 'gemini-3.8-flash')).toHaveLength(1)
    // The mark belongs to this key: another key starts clean.
    expect(await isBlocked(deps, 'gemini', fingerprint('AIzaOther'), 'gemini-3.8-flash')).toBe(false)
    deps.clock.now += 20 * 3_600_000 + 1
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => modelOf(c) === 'gemini-3.8-flash')).toHaveLength(2)
  })

  it('reports quota once the models it asked are used up, asks the rest next time, then only one model per request', async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? modelList([...GEMINI_MODELS]) : jsonResponse(429, errors.perDay)))
    const deps = testDeps(fetch)
    const posts = () => calls.filter((c) => c.method === 'POST').map(modelOf)
    await expect(geminiAdapter.run(config, testRequest(), deps)).rejects.toMatchObject({ kind: 'quota', provider: 'gemini', retryAfterSec: 20 * 3600 })
    // At most four models a request: every try uploads the photo again.
    expect(posts()).toEqual(GEMINI_MODELS.slice(0, 4))
    await expect(geminiAdapter.run(config, testRequest(), deps)).rejects.toMatchObject({ kind: 'quota' })
    expect(posts()).toEqual([...GEMINI_MODELS])
    await expect(geminiAdapter.run(config, testRequest(), deps)).rejects.toMatchObject({ kind: 'quota' })
    expect(posts()).toHaveLength(GEMINI_MODELS.length + 1)
  })

  it('skips a busy model for ten minutes, not longer', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList(['gemini-3.8-flash', 'gemini-3.6-flash'])
      return modelOf(call) === 'gemini-3.8-flash' ? jsonResponse(503, errors.overloaded) : ok({})
    })
    const deps = testDeps(fetch)
    expect((await geminiAdapter.run(config, testRequest(), deps)).model).toBe('gemini-3.6-flash')
    expect(await blockedWhy(deps, 'gemini', SCOPE, 'gemini-3.8-flash')).toBe('busy')
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => modelOf(c) === 'gemini-3.8-flash')).toHaveLength(1)
    deps.clock.now += 10 * 60_000 + 1
    await geminiAdapter.run(config, testRequest(), deps)
    expect(calls.filter((c) => modelOf(c) === 'gemini-3.8-flash')).toHaveLength(2)
  })

  it('turns down a key with characters no key has, without sending anything', async () => {
    const { fetch, calls } = fakeFetch(() => ok({}))
    for (const apiKey of ['AIza\u200bSy-zero-width-space', '\u201cAIzaSy-in-curly-quotes\u201d']) {
      await expect(geminiAdapter.run({ apiKey, model: '' }, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key', code: 'key-characters' })
      await expect(geminiAdapter.listModels({ apiKey, model: '' }, testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key', code: 'key-characters' })
    }
    expect(calls).toEqual([])
  })

  it('waits out a short per-minute limit once and tries again', async () => {
    let posts = 0
    const { fetch } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList(['gemini-3.8-flash', 'gemini-3.6-flash'])
      posts++
      return posts <= 2 ? jsonResponse(429, errors.perMinute(posts === 1 ? '12s' : '5s')) : ok({ after: 'wait' })
    })
    const deps = testDeps(fetch)
    const reply = await geminiAdapter.run(config, testRequest(), deps)
    expect(reply).toMatchObject({ json: { after: 'wait' }, model: 'gemini-3.8-flash' })
    // The shortest of the waits named, plus a second.
    expect(deps.slept).toEqual([6000])
  })

  it('does not wait for a long per-minute limit', async () => {
    const { fetch } = fakeFetch((call) => (call.method === 'GET' ? modelList(['gemini-3.8-flash']) : jsonResponse(429, errors.perMinute('41s'))))
    const deps = testDeps(fetch)
    await expect(geminiAdapter.run(config, testRequest(), deps)).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 41 })
    expect(deps.slept).toEqual([])
  })

  it('with one model used up for the day and another merely busy, waits for the busy one', async () => {
    let busy = true
    const { fetch } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList(['gemini-3.8-flash', 'gemini-3.6-flash'])
      if (modelOf(call) === 'gemini-3.8-flash') return jsonResponse(429, errors.perDay)
      if (busy) {
        busy = false
        return jsonResponse(429, errors.perMinute('3s'))
      }
      return ok({})
    })
    const deps = testDeps(fetch)
    expect((await geminiAdapter.run(config, testRequest(), deps)).model).toBe('gemini-3.6-flash')
    expect(deps.slept).toEqual([4000])
  })

  it('stops at a blocked answer instead of trying other models', async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? modelList([...GEMINI_MODELS]) : jsonResponse(200, { promptFeedback: { blockReason: 'SAFETY' } })))
    await expect(geminiAdapter.run(config, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'blocked' })
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })

  it('stops when the region is not supported, after one request', async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? modelList([...GEMINI_MODELS]) : jsonResponse(400, errors.location)))
    await expect(geminiAdapter.run(config, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'unavailable', status: 400, code: 'region' })
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })

  it('tries the next model after a garbled answer or a server error', async () => {
    const { fetch } = fakeFetch((call) => {
      if (call.method === 'GET') return modelList(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'])
      if (modelOf(call) === 'gemini-3.8-flash') return jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'Sorry, no JSON today.' }] }, finishReason: 'STOP' }] })
      if (modelOf(call) === 'gemini-3.6-flash') return jsonResponse(503, errors.overloaded)
      return ok({ third: true })
    })
    expect((await geminiAdapter.run(config, testRequest(), testDeps(fetch))).model).toBe('gemini-3.5-flash-lite')
  })

  it('a light job starts with a lite model; the person\'s choice still goes first', async () => {
    const { fetch } = fakeFetch((call) => (call.method === 'GET' ? modelList([...GEMINI_MODELS]) : ok({})))
    expect((await geminiAdapter.run(config, testRequest({ weight: 'light' }), testDeps(fetch))).model).toBe('gemini-3.5-flash-lite')
    expect((await geminiAdapter.run({ ...config, model: 'gemini-3.6-flash' }, testRequest({ weight: 'light' }), testDeps(fetch))).model).toBe('gemini-3.6-flash')
  })

  it('says so when the key has no usable model', async () => {
    const { fetch } = fakeFetch(() => modelList(['text-embedding-004']))
    await expect(geminiAdapter.run(config, testRequest(), testDeps(fetch))).rejects.toMatchObject({ kind: 'unavailable' })
  })

  it('passes a network failure and a cancellation straight up', async () => {
    const offline = fakeFetch(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(geminiAdapter.run(config, testRequest(), testDeps(offline.fetch))).rejects.toMatchObject({ kind: 'network' })
    const controller = new AbortController()
    controller.abort()
    await expect(geminiAdapter.run(config, testRequest({ signal: controller.signal }), testDeps(offline.fetch))).rejects.toMatchObject({ kind: 'aborted' })
  })
})

describe('geminiAdapter.listModels', () => {
  it('lists the key\'s usable models, best first', async () => {
    const { fetch } = fakeFetch(() => modelList(['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4.2-flash', 'imagen-5']))
    expect(await geminiAdapter.listModels(config, testDeps(fetch))).toEqual(['gemini-4.2-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])
  })

  it('rejects with bad-key for a bad key', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(400, errors.badKey))
    await expect(geminiAdapter.listModels(config, testDeps(fetch))).rejects.toMatchObject({ kind: 'bad-key' })
  })
})
