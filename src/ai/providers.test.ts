import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AiProviderId, type AiProviderSettings, type Settings } from '@/lib/types'
import { GEMINI_MODELS } from './gemini'
import type { AiLogStore } from './log'
import { PROVIDER_INFO, configuredProviders, describeAiError, guardedMemory, isAiConfigured, kvMemory, runAi, testProvider, type RunDeps } from './providers'
import { fakeFetch, jsonResponse, memoryStore, testRequest, type FakeCall } from './test-helpers'
import { AiError, type AiAdapter, type AiErrorKind, type AiLogEntry, type AiProgress, type AiReply } from './types'

const ALL_KINDS: AiErrorKind[] = ['no-key', 'bad-key', 'needs-verification', 'rate-limit', 'quota', 'network', 'blocked', 'bad-response', 'unavailable', 'timeout', 'storage', 'aborted']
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

  it('never waits more than three seconds on the device store: a slow read is a miss, a slow write is dropped', async () => {
    vi.useFakeTimers()
    try {
      const hung = guardedMemory({ get: () => new Promise(() => {}), set: () => new Promise(() => {}) })
      let read: unknown = 'pending'
      let written = false
      void hung.get('ai:x').then((value) => (read = value))
      void hung.set('ai:x', 1).then(() => (written = true))
      await vi.advanceTimersByTimeAsync(2_999)
      expect([read, written]).toEqual(['pending', false])
      await vi.advanceTimersByTimeAsync(1)
      expect([read, written]).toEqual([undefined, true])
    } finally {
      vi.useRealTimers()
    }
  })
})

/** A log store held in memory. */
function memoryLog(): AiLogStore & { entries: () => AiLogEntry[] } {
  let value: AiLogEntry[] = []
  return {
    entries: () => value,
    read: async () => value,
    write: async (entries) => {
      value = entries
    },
  }
}

describe('runAi keeps to its time', () => {
  const KEY = 'AIzaSyDeadlineTest0123456789abcdef'
  const gemini = settingsWith({ gemini: { apiKey: KEY } }, ['gemini'])
  const listOfModels = () => jsonResponse(200, { models: GEMINI_MODELS.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })) })
  const overloaded = () => jsonResponse(503, { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } })
  const modelOf = (call: FakeCall) => /models\/([^:]+):generateContent/.exec(call.url)?.[1] ?? ''

  /** A fetch on the fake clock: `answer` says after how long to answer, and with what; no response means never. */
  function timedFetch(answer: (call: FakeCall) => { after: number; response?: () => Response }) {
    return fakeFetch(
      (call) =>
        new Promise<Response>((resolve, reject) => {
          const { after, response } = answer(call)
          const timer = response ? setTimeout(() => resolve(response()), after) : undefined
          call.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new DOMException('aborted', 'AbortError'))
          })
        }),
    )
  }

  function setup(fetch: typeof globalThis.fetch, settings: Settings = gemini) {
    const steps: AiProgress[] = []
    const log = memoryLog()
    const deps: Partial<RunDeps> = { getSettings: async () => settings, fetch, memory: memoryStore(), now: () => Date.now(), logStore: log }
    return { steps, log, deps, onProgress: (p: AiProgress) => steps.push(p) }
  }

  /** Runs `pending` on the fake clock and says when, in whole seconds from now, it settled. */
  async function settle<T>(pending: Promise<T>, limitSec: number): Promise<{ value: T | undefined; error: unknown; atSec: number }> {
    const start = Date.now()
    let done = false
    let value: T | undefined
    let error: unknown
    pending.then(
      (v) => {
        done = true
        value = v
      },
      (e: unknown) => {
        done = true
        error = e
      },
    )
    for (let s = 0; s < limitSec * 4 && !done; s++) await vi.advanceTimersByTimeAsync(250)
    return { value, error, atSec: Math.round((Date.now() - start) / 1000) }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('when every model answers 503 after 8 seconds: asks four models, says so as it goes, and fails well inside 45 seconds', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const { fetch, calls } = timedFetch((call) => (call.method === 'GET' ? { after: 300, response: listOfModels } : { after: 8_000, response: overloaded }))
    const { steps, log, deps, onProgress } = setup(fetch)
    const { error, atSec } = await settle(runAi({ ...testRequest({ task: 'meal-text', images: [], text: 'two eggs on toast' }), onProgress }, deps), 60)

    expect(error).toMatchObject({ kind: 'unavailable', code: 'busy', provider: 'gemini' })
    expect(atSec).toBeLessThanOrEqual(33)
    const asked = calls.filter((c) => c.method === 'POST').map(modelOf)
    expect(asked).toEqual(GEMINI_MODELS.slice(0, 4))
    expect(steps).toEqual([
      { step: 'models', provider: 'gemini' },
      { step: 'asking', provider: 'gemini', model: asked[0] },
      { step: 'next', provider: 'gemini', model: asked[0], why: 'busy', next: asked[1] },
      { step: 'next', provider: 'gemini', model: asked[1], why: 'busy', next: asked[2] },
      { step: 'next', provider: 'gemini', model: asked[2], why: 'busy', next: asked[3] },
    ])
    expect(describeAiError(error).secondAction?.kind).toBe('open-ai-settings')

    // One log entry per request, the list of models included; never the key or the description.
    await vi.advanceTimersByTimeAsync(10)
    const entries = log.entries()
    expect(entries.map((e) => [e.model || 'list', e.status, e.outcome])).toEqual([['list', 200, 'answered'], ...asked.map((m) => [m, 503, 'busy'])])
    expect(entries.every((e) => e.task === 'meal-text')).toBe(true)
    expect(entries[1]).toMatchObject({ variant: 'legacy', ms: 8_000, reason: 'The model is overloaded. Please try again later.' })
    expect(JSON.stringify(entries)).not.toMatch(new RegExp(`${KEY}|eggs`))

    // The busy models are left alone on the next tap.
    calls.length = 0
    await settle(runAi(testRequest({ task: 'meal-text', images: [] }), deps), 60)
    expect(calls.filter((c) => c.method === 'POST').map(modelOf)).toEqual(GEMINI_MODELS.slice(4))
  })

  it('a model that never answers gets 60% of the time; the next one the rest; then the task stops at 45 seconds with its own error', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const { fetch, calls } = timedFetch((call) => (call.method === 'GET' ? { after: 0, response: listOfModels } : { after: 0 }))
    const { steps, log, deps, onProgress } = setup(fetch)
    const { error, atSec } = await settle(runAi({ ...testRequest({ task: 'meal-text', images: [] }), onProgress }, deps), 60)

    expect(error).toMatchObject({ kind: 'timeout', afterSec: 45, provider: 'gemini' })
    expect(atSec).toBe(45)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2)
    expect(steps.at(-1)).toMatchObject({ step: 'next', why: 'slow' })
    expect(describeAiError(error).body).toBe(
      "Google's free models were slow or busy, so Ember stopped after 45 seconds. Try again in a minute, or choose a faster “flash-lite” model in Settings, Photo estimates.",
    )
    await vi.advanceTimersByTimeAsync(10)
    expect(log.entries().slice(1).map((e) => [e.failure, e.outcome, Math.round(e.ms / 1000)])).toEqual([
      ['timeout', 'timed out', 27],
      ['timeout', 'timed out', 18],
    ])
  })

  it('a photo gets 75 seconds: 45 for the first model, the rest for the next', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const { fetch, calls } = timedFetch((call) => (call.method === 'GET' ? { after: 0, response: listOfModels } : { after: 0 }))
    const { deps } = setup(fetch)
    const { error, atSec } = await settle(runAi(testRequest({ task: 'meal-photo' }), deps), 90)
    expect(error).toMatchObject({ kind: 'timeout', afterSec: 75 })
    expect(atSec).toBe(75)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2)
  })

  it('stops at the deadline even when something inside never settles', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const { adapters } = scripted({})
    adapters.gemini.run = () => new Promise(() => {})
    const { error, atSec } = await settle(runAi(testRequest({ task: 'coach', images: [] }), { ...deps(gemini, adapters), now: () => Date.now() }), 60)
    expect(error).toMatchObject({ kind: 'timeout', afterSec: 45, provider: 'gemini' })
    expect(atSec).toBe(45)
  })

  it('asks for a reload when the settings cannot be read within five seconds', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const { adapters, called } = scripted({ gemini: answer('gemini') })
    const { error, atSec } = await settle(runAi(testRequest(), { ...deps(gemini, adapters), getSettings: () => new Promise(() => {}) }), 60)
    expect(error).toMatchObject({ kind: 'storage' })
    expect(atSec).toBe(5)
    expect(called).toEqual([])
    expect(describeAiError(error).action?.kind).toBe('reload')
  })

  it('a cancel is a cancel, not a timeout', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const { fetch } = timedFetch((call) => (call.method === 'GET' ? { after: 0, response: listOfModels } : { after: 0 }))
    const controller = new AbortController()
    const pending = runAi(testRequest({ task: 'meal-text', images: [], signal: controller.signal }), setup(fetch).deps)
    await vi.advanceTimersByTimeAsync(3_000)
    controller.abort()
    const { error, atSec } = await settle(pending, 10)
    expect(error).toMatchObject({ kind: 'aborted' })
    expect(atSec).toBe(0)
  })

  it('with two providers, keeps a model for the second one and asks four models at most', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    const both = settingsWith({ gemini: { apiKey: KEY }, groq: { apiKey: 'gsk_deadline_test' } }, ['gemini', 'groq'])
    const { fetch, calls } = timedFetch((call) => {
      if (call.url.includes('groq.com') && call.method === 'GET') return { after: 0, response: () => jsonResponse(200, { data: [{ id: 'qwen/qwen3.8-27b' }, { id: 'meta-llama/llama-4-scout-17b-16e-instruct' }] }) }
      if (call.method === 'GET') return { after: 0, response: listOfModels }
      return { after: 1_000, response: overloaded }
    })
    const { steps, deps: d, onProgress } = setup(fetch, both)
    const { error } = await settle(runAi({ ...testRequest({ task: 'meal-text', images: [] }), onProgress }, d), 60)
    expect(error).toMatchObject({ kind: 'unavailable' })
    const posts = calls.filter((c) => c.method === 'POST').map((c) => new URL(c.url).host)
    expect(posts).toEqual(['generativelanguage.googleapis.com', 'generativelanguage.googleapis.com', 'generativelanguage.googleapis.com', 'api.groq.com'])
    // The move from one provider to the next is told like any other.
    expect(steps).toContainEqual({ step: 'next', provider: 'groq', model: GEMINI_MODELS[2], why: 'busy', next: 'qwen/qwen3.8-27b' })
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

  it('says what it is doing and gives up within 45 seconds, like any request without a picture', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 19, 12, 0, 0) })
    try {
      const { fetch, calls } = fakeFetch((call) => new Promise<Response>((_, reject) => call.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
      const steps: AiProgress[] = []
      let result: unknown
      void testProvider('gemini', { apiKey: 'AIzaSyCheckKeyTest0123456789', model: '' }, { fetch, memory: memoryStore(), now: () => Date.now(), logStore: memoryLog(), onProgress: (p) => steps.push(p) }).then((r) => (result = r))
      await vi.advanceTimersByTimeAsync(44_000)
      expect(result).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(result).toEqual({ ok: false, message: 'Google Gemini did not answer within 45 seconds, so try again in a minute.' })
      // The list of models (10 seconds at most), then two models: the first for 27 seconds, the second until the deadline.
      expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'POST'])
      expect(steps.map((s) => s.step)).toEqual(['models', 'asking', 'next'])
    } finally {
      vi.useRealTimers()
    }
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
      for (const action of [d.action, d.secondAction]) if (action) expect(['open-ai-settings', 'retry', 'reload']).toContain(action.kind)
      if (d.secondAction) expect(d.secondAction.kind).not.toBe(d.action?.kind)
    }
  })

  it('timeout: says the free models were slow or busy, when Ember stopped, and offers a retry and Settings', () => {
    const d = describeAiError(new AiError('timeout', 'Stopped after 45 seconds.', { provider: 'gemini', afterSec: 45 }))
    expect(d).toEqual({
      title: "Google's free models are slow right now",
      body: "Google's free models were slow or busy, so Ember stopped after 45 seconds. Try again in a minute, or choose a faster “flash-lite” model in Settings, Photo estimates.",
      action: { label: 'Try again', kind: 'retry' },
      secondAction: { label: 'Open Settings', kind: 'open-ai-settings' },
    })
    expect(describeAiError(new AiError('timeout', 'x', { provider: 'groq', afterSec: 75 })).body).toBe(
      "Groq's free models were slow or busy, so Ember stopped after 75 seconds. Try again in a minute, or choose another model in Settings, Photo estimates.",
    )
  })

  it('busy: the same advice when every model asked was busy before the time ran out', () => {
    const d = describeAiError(new AiError('unavailable', 'x', { provider: 'gemini', status: 503, code: 'busy' }))
    expect(d.title).toBe("Google's free models are busy right now")
    expect(d.body).toMatch(/^Google's free models were slow or busy just now\. Try again in a minute, or choose a faster “flash-lite” model in Settings, Photo estimates\.$/)
    expect([d.action?.kind, d.secondAction?.kind]).toEqual(['retry', 'open-ai-settings'])
    expect(describeAiError(new AiError('unavailable', 'x', { provider: 'gemini', code: 'slow' })).title).toBe("Google's free models are busy right now")
  })

  it('storage: asks for a reload of the page', () => {
    const d = describeAiError(new AiError('storage', 'x'))
    expect(d.body).toMatch(/Reloading the page/)
    expect(d.action).toEqual({ label: 'Reload', kind: 'reload' })
  })

  it('a key with stray characters is a key problem, fixed in Settings', () => {
    const d = describeAiError(new AiError('bad-key', 'x', { provider: 'gemini', code: 'key-characters' }))
    expect(d.body).toMatch(/curly quotes or a hidden space/)
    expect(d.action?.kind).toBe('open-ai-settings')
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

  it('network: says nothing is lost and offers a retry', () => {
    const d = describeAiError(new AiError('network', 'x', { provider: 'groq' }))
    expect(d.body).toMatch(/^You're offline, or the service could not be reached\. Nothing is lost/)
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
