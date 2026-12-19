import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type AiProviderId, type AiProviderSettings, type Settings } from '@/lib/types'
import { PROVIDER_INFO, configuredProviders, describeAiError, isAiConfigured, kvMemory, runAi, testProvider, type RunDeps } from './providers'
import { fakeFetch, jsonResponse, memoryStore, testRequest } from './test-helpers'
import { AiError, type AiAdapter, type AiErrorKind, type AiReply } from './types'

const ALL_KINDS: AiErrorKind[] = ['no-key', 'bad-key', 'needs-verification', 'rate-limit', 'quota', 'network', 'blocked', 'bad-response', 'unavailable', 'aborted']
const IDS: AiProviderId[] = ['gemini', 'groq', 'openrouter', 'custom']

function settingsWith(providers: Partial<Record<AiProviderId, Partial<AiProviderSettings>>>, order: AiProviderId[] = IDS): Settings {
  const merged = structuredClone(DEFAULT_SETTINGS)
  merged.ai.order = order
  for (const id of IDS) merged.ai.providers[id] = { ...merged.ai.providers[id], ...providers[id] }
  return merged
}

type Outcome = AiReply | AiError | ((call: number) => AiReply | AiError)

/** Scripted adapters that record the order they were called in and the deps they were given. */
function scripted(outcomes: Partial<Record<AiProviderId, Outcome>>) {
  const called: AiProviderId[] = []
  const waits: (number | undefined)[] = []
  const counts: Partial<Record<AiProviderId, number>> = {}
  const adapters = {} as Record<AiProviderId, AiAdapter>
  for (const id of IDS) {
    adapters[id] = {
      id,
      run: async (_config, _request, deps) => {
        called.push(id)
        waits.push(deps.maxWaitSec)
        const n = (counts[id] = (counts[id] ?? 0) + 1)
        const outcome = outcomes[id] ?? new AiError('unavailable', 'not scripted', { provider: id })
        const result = typeof outcome === 'function' ? outcome(n) : outcome
        if (result instanceof AiError) throw result
        return result
      },
      listModels: async () => [`${id}-model-a`, `${id}-model-b`],
    }
  }
  return { adapters, called, waits }
}

function deps(settings: Settings, adapters: Record<AiProviderId, AiAdapter>, extra: Partial<RunDeps> = {}): Partial<RunDeps> & { slept: number[] } {
  const slept: number[] = []
  return {
    getSettings: async () => settings,
    adapters,
    memory: memoryStore(),
    now: () => 0,
    fetch: fakeFetch(() => jsonResponse(500, {})).fetch,
    sleep: async (ms) => {
      slept.push(ms)
    },
    slept,
    ...extra,
  }
}

const answer = (provider: AiProviderId): AiReply => ({ json: { from: provider }, provider, model: `${provider}-model` })
const err = (kind: AiErrorKind, provider: AiProviderId, retryAfterSec?: number) => new AiError(kind, kind, { provider, retryAfterSec })

describe('PROVIDER_INFO', () => {
  it('describes all four providers completely', () => {
    expect(Object.keys(PROVIDER_INFO).sort()).toEqual([...IDS].sort())
    for (const id of IDS) {
      const info = PROVIDER_INFO[id]
      expect(info.id).toBe(id)
      for (const text of [info.name, info.free, info.keyHint, info.privacy]) expect(text.length).toBeGreaterThan(3)
      expect(info.steps.length).toBeGreaterThanOrEqual(3)
      expect(info.steps.length).toBeLessThanOrEqual(5)
      expect(info.needsBaseUrl).toBe(id === 'custom')
    }
  })

  it('carries the facts people need', () => {
    expect(PROVIDER_INFO.gemini.name).toBe('Google Gemini')
    expect(PROVIDER_INFO.gemini.keyUrl).toBe('https://aistudio.google.com/apikey')
    expect(PROVIDER_INFO.gemini.keyHint).toMatch(/AIza.*AQ\./)
    expect(PROVIDER_INFO.gemini.free).toMatch(/20 photo estimates a day/)
    expect(PROVIDER_INFO.gemini.free).toMatch(/midnight Pacific/)
    expect(PROVIDER_INFO.gemini.privacy).toMatch(/EEA, the UK and Switzerland/)
    expect(PROVIDER_INFO.gemini.privacy).toMatch(/would not share/)
    expect(PROVIDER_INFO.groq.keyUrl).toBe('https://console.groq.com/keys')
    expect(PROVIDER_INFO.groq.keyHint).toMatch(/gsk_/)
    expect(PROVIDER_INFO.openrouter.keyUrl).toBe('https://openrouter.ai/keys')
    expect(PROVIDER_INFO.openrouter.keyHint).toMatch(/sk-or-v1-/)
    expect(PROVIDER_INFO.openrouter.free).toMatch(/50 requests a day/)
    expect(PROVIDER_INFO.openrouter.steps.join(' ')).toMatch(/free endpoints/)
    expect(PROVIDER_INFO.custom.keyUrl).toBe('')
  })
})

describe('configuredProviders and isAiConfigured', () => {
  it('is empty with no keys', () => {
    expect(configuredProviders(DEFAULT_SETTINGS)).toEqual([])
    expect(isAiConfigured(DEFAULT_SETTINGS)).toBe(false)
    expect(isAiConfigured(undefined)).toBe(false)
  })

  it('keeps the person\'s order and skips providers without a key', () => {
    const settings = settingsWith({ gemini: { apiKey: 'AIza1' }, openrouter: { apiKey: 'sk-or-v1-1' }, groq: { apiKey: '   ' } }, ['openrouter', 'groq', 'gemini', 'custom'])
    expect(configuredProviders(settings)).toEqual(['openrouter', 'gemini'])
    expect(isAiConfigured(settings)).toBe(true)
  })

  it('custom also needs a base URL and a model', () => {
    expect(configuredProviders(settingsWith({ custom: { apiKey: 'k' } }))).toEqual([])
    expect(configuredProviders(settingsWith({ custom: { apiKey: 'k', baseUrl: 'https://x.test/v1' } }))).toEqual([])
    expect(configuredProviders(settingsWith({ custom: { apiKey: 'k', model: 'm' } }))).toEqual([])
    expect(configuredProviders(settingsWith({ custom: { apiKey: 'k', baseUrl: 'https://x.test/v1', model: 'm' } }))).toEqual(['custom'])
  })

  it('ignores a provider listed twice', () => {
    expect(configuredProviders(settingsWith({ groq: { apiKey: 'gsk_1' } }, ['groq', 'groq', 'gemini']))).toEqual(['groq'])
  })
})

describe('kvMemory', () => {
  it('stores and returns values in the kv table, undefined when absent', async () => {
    expect(await kvMemory.get('ai:test:missing')).toBeUndefined()
    await kvMemory.set('ai:test:block', { until: 5, why: 'x' })
    expect(await kvMemory.get('ai:test:block')).toEqual({ until: 5, why: 'x' })
  })
})

describe('runAi', () => {
  const two = settingsWith({ gemini: { apiKey: 'AIza1' }, groq: { apiKey: 'gsk_1' } })
  const three = settingsWith({ gemini: { apiKey: 'AIza1' }, groq: { apiKey: 'gsk_1' }, openrouter: { apiKey: 'sk-or-v1-1' } })

  it('throws no-key when no provider has a key, without calling anything', async () => {
    const { adapters, called } = scripted({})
    await expect(runAi(testRequest(), deps(DEFAULT_SETTINGS, adapters))).rejects.toMatchObject({ kind: 'no-key' })
    expect(called).toEqual([])
  })

  it('returns the first provider\'s answer and asks nobody else', async () => {
    const { adapters, called } = scripted({ gemini: answer('gemini'), groq: answer('groq') })
    expect(await runAi(testRequest(), deps(two, adapters))).toEqual(answer('gemini'))
    expect(called).toEqual(['gemini'])
  })

  it('walks the person\'s order, skipping providers that are not set up', async () => {
    const settings = settingsWith({ gemini: { apiKey: 'AIza1' }, openrouter: { apiKey: 'sk-or-v1-1' }, custom: { apiKey: 'k' } }, ['custom', 'openrouter', 'groq', 'gemini'])
    const { adapters, called } = scripted({ openrouter: err('unavailable', 'openrouter'), gemini: answer('gemini') })
    expect((await runAi(testRequest(), deps(settings, adapters))).provider).toBe('gemini')
    expect(called).toEqual(['openrouter', 'gemini'])
  })

  it.each(['quota', 'rate-limit', 'bad-key', 'needs-verification', 'network', 'bad-response', 'unavailable'] as const)('falls to the next provider after %s', async (kind) => {
    const { adapters, called } = scripted({ gemini: err(kind, 'gemini', 300), groq: answer('groq') })
    expect((await runAi(testRequest(), deps(two, adapters))).provider).toBe('groq')
    expect(called).toEqual(['gemini', 'groq'])
  })

  it.each(['aborted', 'blocked'] as const)('stops at once on %s', async (kind) => {
    const { adapters, called } = scripted({ gemini: err(kind, 'gemini'), groq: answer('groq') })
    await expect(runAi(testRequest(), deps(two, adapters))).rejects.toMatchObject({ kind, provider: 'gemini' })
    expect(called).toEqual(['gemini'])
  })

  it('does not start when already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    const { adapters, called } = scripted({ gemini: answer('gemini') })
    await expect(runAi(testRequest({ signal: controller.signal }), deps(two, adapters))).rejects.toMatchObject({ kind: 'aborted' })
    expect(called).toEqual([])
  })

  it('reports the most useful failure when every provider fails', async () => {
    const outcome = async (gemini: AiErrorKind, groq: AiErrorKind, openrouter: AiErrorKind) => {
      const { adapters } = scripted({ gemini: err(gemini, 'gemini', 300), groq: err(groq, 'groq', 300), openrouter: err(openrouter, 'openrouter', 300) })
      const error = (await runAi(testRequest(), deps(three, adapters)).catch((e: unknown) => e)) as AiError
      return `${error.kind}@${error.provider}`
    }
    // A used-up day beats trouble and bad keys; a busy minute beats a used-up day, since waiting works.
    expect(await outcome('quota', 'unavailable', 'bad-key')).toBe('quota@gemini')
    expect(await outcome('bad-key', 'quota', 'unavailable')).toBe('quota@groq')
    expect(await outcome('quota', 'rate-limit', 'unavailable')).toBe('rate-limit@groq')
    expect(await outcome('rate-limit', 'quota', 'quota')).toBe('rate-limit@gemini')
    expect(await outcome('unavailable', 'bad-response', 'network')).toBe('bad-response@groq')
    expect(await outcome('bad-key', 'network', 'unavailable')).toBe('unavailable@openrouter')
    expect(await outcome('network', 'network', 'network')).toBe('network@openrouter')
    expect(await outcome('bad-key', 'bad-key', 'bad-key')).toBe('bad-key@openrouter')
  })

  it('wraps anything that is not an AiError as a bad response from that provider', async () => {
    const { adapters } = scripted({})
    adapters.gemini.run = async () => {
      throw new TypeError('boom')
    }
    const one = settingsWith({ gemini: { apiKey: 'AIza1' } })
    await expect(runAi(testRequest(), deps(one, adapters))).rejects.toMatchObject({ name: 'AiError', kind: 'bad-response', provider: 'gemini' })
  })

  it('with one provider, lets the adapter do its own waiting', async () => {
    const one = settingsWith({ gemini: { apiKey: 'AIza1' } })
    const { adapters, waits } = scripted({ gemini: err('rate-limit', 'gemini', 5) })
    const d = deps(one, adapters)
    await expect(runAi(testRequest(), d)).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 5 })
    expect(waits).toEqual([undefined])
    expect(d.slept).toEqual([])
  })

  it('with several providers, adapters do not wait; one short wait happens here, then a second pass', async () => {
    const { adapters, called, waits } = scripted({
      gemini: (n) => (n === 1 ? err('rate-limit', 'gemini', 12) : answer('gemini')),
      groq: err('rate-limit', 'groq', 4),
    })
    const d = deps(two, adapters)
    expect((await runAi(testRequest(), d)).provider).toBe('gemini')
    expect(called).toEqual(['gemini', 'groq', 'gemini'])
    expect(waits).toEqual([0, 0, 0])
    // The shortest wait named, plus a second.
    expect(d.slept).toEqual([5000])
  })

  it('does not wait for a long rate limit, and waits at most once', async () => {
    const long = scripted({ gemini: err('rate-limit', 'gemini', 50), groq: err('quota', 'groq') })
    const d1 = deps(two, long.adapters)
    await expect(runAi(testRequest(), d1)).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 50 })
    expect(d1.slept).toEqual([])

    const short = scripted({ gemini: err('rate-limit', 'gemini', 2), groq: err('rate-limit', 'groq', 9) })
    const d2 = deps(two, short.adapters)
    await expect(runAi(testRequest(), d2)).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 2, provider: 'gemini' })
    expect(short.called).toEqual(['gemini', 'groq', 'gemini', 'groq'])
    expect(d2.slept).toEqual([3000])
  })

  it('runs end to end through the real adapters with a fake fetch', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.includes('generativelanguage')) return jsonResponse(400, { error: { message: 'API key not valid. Please pass a valid API key.', details: [{ reason: 'API_KEY_INVALID' }] } })
      if (call.method === 'GET') return jsonResponse(200, { data: [{ id: 'qwen/qwen3.8-27b', active: true }] })
      return jsonResponse(200, { model: 'qwen/qwen3.8-27b', choices: [{ message: { content: '{"ok": true}' }, finish_reason: 'stop' }] })
    })
    const reply = await runAi(testRequest(), { getSettings: async () => two, fetch, memory: memoryStore(), now: () => 1 })
    expect(reply).toEqual({ json: { ok: true }, provider: 'groq', model: 'qwen/qwen3.8-27b' })
    expect(calls.map((c) => new URL(c.url).host)).toEqual(['generativelanguage.googleapis.com', 'api.groq.com', 'api.groq.com'])
  })
})

describe('testProvider', () => {
  const key = { apiKey: 'gsk_1', model: '' }

  it('sends one tiny text-only request through that provider and reports the model and the list', async () => {
    const { adapters, called } = scripted({ groq: answer('groq') })
    let seen: unknown
    const run = adapters.groq.run
    adapters.groq.run = async (config, request, d) => {
      seen = request
      return run(config, request, d)
    }
    const result = await testProvider('groq', key, deps(DEFAULT_SETTINGS, adapters))
    expect(result).toEqual({ ok: true, model: 'groq-model', models: ['groq-model-a', 'groq-model-b'], message: 'Groq answered with groq-model.' })
    expect(called).toEqual(['groq'])
    expect(seen).toMatchObject({ task: 'test', weight: 'light', images: [], schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } })
    expect((seen as { maxOutputTokens: number }).maxOutputTokens).toBeLessThanOrEqual(512)
  })

  it('does not call out when the settings are incomplete', async () => {
    const { adapters, called } = scripted({})
    expect(await testProvider('gemini', { apiKey: ' ', model: '' }, deps(DEFAULT_SETTINGS, adapters))).toEqual({ ok: false, message: 'Paste a key first.' })
    expect((await testProvider('custom', { apiKey: 'k', model: '', baseUrl: '' }, deps(DEFAULT_SETTINGS, adapters))).message).toMatch(/base URL/)
    expect(called).toEqual([])
  })

  it.each(ALL_KINDS)('never rejects and gives one plain sentence for %s', async (kind) => {
    for (const id of IDS) {
      const { adapters } = scripted({ [id]: err(kind, id) })
      const config = { apiKey: 'k', model: 'm', baseUrl: 'https://x.test/v1' }
      const result = await testProvider(id, config, deps(DEFAULT_SETTINGS, adapters))
      expect(result.ok).toBe(false)
      expect(result.model).toBeUndefined()
      expect(result.message).toMatch(/^[A-Z].*[^.]\.$/)
      // One sentence: no full stop followed by another sentence.
      expect(result.message).not.toMatch(/[.!?]\s+[A-Z]/)
    }
  })

  it('offers the model list when the key is fine but the model is not', async () => {
    const { adapters } = scripted({ groq: new AiError('unavailable', 'gone', { provider: 'groq', status: 404 }) })
    const result = await testProvider('groq', { apiKey: 'gsk_1', model: 'nope' }, deps(DEFAULT_SETTINGS, adapters))
    expect(result).toMatchObject({ ok: false, models: ['groq-model-a', 'groq-model-b'] })
    expect(result.message).toMatch(/model name/)
    const badKey = scripted({ groq: err('bad-key', 'groq') })
    expect((await testProvider('groq', key, deps(DEFAULT_SETTINGS, badKey.adapters))).models).toBeUndefined()
  })

  it('explains CORS when a custom address cannot be reached', async () => {
    const { adapters } = scripted({ custom: err('network', 'custom') })
    const result = await testProvider('custom', { apiKey: 'k', model: 'm', baseUrl: 'https://x.test/v1' }, deps(DEFAULT_SETTINGS, adapters))
    expect(result.message).toMatch(/CORS/)
  })

  it('works through a real adapter with a fake fetch', async () => {
    const { fetch, calls } = fakeFetch((call) =>
      call.method === 'GET' ? jsonResponse(200, { data: [{ id: 'qwen/qwen3.8-27b', active: true }] }) : jsonResponse(200, { model: 'qwen/qwen3.8-27b', choices: [{ message: { content: '{"ok": true}' }, finish_reason: 'stop' }] }),
    )
    const result = await testProvider('groq', key, { fetch, memory: memoryStore(), now: () => 1 })
    expect(result).toEqual({ ok: true, model: 'qwen/qwen3.8-27b', models: ['qwen/qwen3.8-27b'], message: 'Groq answered with qwen/qwen3.8-27b.' })
    const post = calls.find((c) => c.method === 'POST')
    expect((post?.body as { messages: { content: unknown }[] }).messages[1]?.content).toBe('Reply with {"ok": true}.')
  })
})

describe('describeAiError', () => {
  it.each(ALL_KINDS)('has a title and a body in plain words for %s', (kind) => {
    for (const provider of [...IDS, undefined]) {
      const d = describeAiError(new AiError(kind, 'internal detail', provider ? { provider } : {}))
      expect(d.title.length).toBeGreaterThan(4)
      expect(d.title.length).toBeLessThanOrEqual(48)
      expect(d.body.length).toBeGreaterThan(10)
      expect(`${d.title} ${d.body}`).not.toMatch(/undefined|NaN|internal detail|\b(?:HTTP|JSON|API)\b|\d{3} error/)
      if (d.action) expect(['open-ai-settings', 'retry']).toContain(d.action.kind)
    }
  })

  it('rate-limit: says when to try again and carries the wait', () => {
    const d = describeAiError(new AiError('rate-limit', 'x', { provider: 'gemini', retryAfterSec: 19.2 }))
    expect(d).toEqual({ title: 'Too many requests right now', body: 'The free plan allows a few each minute. Try again in 20 seconds.', action: { label: 'Try again', kind: 'retry' }, retryAfterSec: 20 })
    expect(describeAiError(new AiError('rate-limit', 'x')).retryAfterSec).toBe(60)
    expect(describeAiError(new AiError('rate-limit', 'x', { retryAfterSec: 600 })).body).toMatch(/about 10 minutes/)
    expect(describeAiError(new AiError('rate-limit', 'x', { retryAfterSec: Number.NaN })).retryAfterSec).toBe(60)
  })

  it('quota: says when it resets and suggests a second provider', () => {
    const gemini = describeAiError(new AiError('quota', 'x', { provider: 'gemini', retryAfterSec: 5 * 3600 }))
    expect(gemini.title).toBe("Today's free allowance is used up")
    expect(gemini.body).toBe('Google Gemini has no free requests left for today. It resets at midnight Pacific time, in about 5 hours. To keep going now, add a second provider in Settings.')
    expect(gemini.action).toEqual({ label: 'Open Settings', kind: 'open-ai-settings' })
    // A countdown of hours would be silly: no retryAfterSec for the screen to tick down.
    expect(gemini.retryAfterSec).toBeUndefined()
    expect(describeAiError(new AiError('quota', 'x', { provider: 'groq', retryAfterSec: 1800 })).body).toMatch(/resets in about 30 minutes/)
    expect(describeAiError(new AiError('quota', 'x', { provider: 'openrouter' })).body).toMatch(/resets within a day/)
    expect(describeAiError(new AiError('quota', 'x', { provider: 'openrouter', status: 402 })).title).toBe('No credit left')
  })

  it('no-key: points to Settings', () => {
    expect(describeAiError(new AiError('no-key', 'x'))).toMatchObject({ title: 'Add a free key to use photo estimates', action: { kind: 'open-ai-settings' } })
  })

  it('network: says the photo is kept and offers a retry', () => {
    const d = describeAiError(new AiError('network', 'x', { provider: 'groq' }))
    expect(d.body).toMatch(/^You're offline, or the service could not be reached\. Your photo is kept/)
    expect(d.action?.kind).toBe('retry')
  })

  it('bad-key: names the provider, and explains the OpenRouter privacy setting', () => {
    expect(describeAiError(new AiError('bad-key', 'x', { provider: 'groq', status: 401 }))).toMatchObject({ title: 'The key was not accepted', body: expect.stringMatching(/^Groq /) as unknown, action: { kind: 'open-ai-settings' } })
    const policy = describeAiError(new AiError('bad-key', 'x', { provider: 'openrouter', status: 404 }))
    expect(policy.body).toMatch(/free endpoints/)
    expect(policy.body).toMatch(/privacy/)
  })

  it('needs-verification, blocked, bad-response, unavailable and aborted each say what to do', () => {
    expect(describeAiError(new AiError('needs-verification', 'x', { provider: 'gemini' })).body).toMatch(/AI Studio/)
    const blocked = describeAiError(new AiError('blocked', 'x', { provider: 'gemini' }))
    expect(blocked.body).toMatch(/by hand/)
    expect(blocked.action).toBeUndefined()
    expect(describeAiError(new AiError('bad-response', 'x')).action?.kind).toBe('retry')
    expect(describeAiError(new AiError('unavailable', 'x', { provider: 'openrouter' })).body).toMatch(/^OpenRouter is having trouble/)
    expect(describeAiError(new AiError('unavailable', 'User location is not supported for the API use.', { provider: 'gemini', status: 400 })).title).toBe('Not available where you are')
    expect(describeAiError(new AiError('aborted', 'x')).action).toBeUndefined()
  })

  it('copes with things that are not AiErrors', () => {
    for (const thing of [new Error('boom'), 'a string', null, undefined, 42, { kind: 'quota' }]) {
      expect(describeAiError(thing)).toEqual({ title: 'Something went wrong', body: 'An unexpected problem stopped this. Try again.', action: { label: 'Try again', kind: 'retry' } })
    }
  })
})
