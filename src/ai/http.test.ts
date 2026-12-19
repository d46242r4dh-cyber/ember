import { describe, expect, it, vi } from 'vitest'
import {
  BUSY_MS,
  blockModel,
  blockedWhy,
  checkKeyCharacters,
  createRun,
  exchange,
  fingerprint,
  isBlocked,
  msUntilPacificMidnight,
  providerMessage,
  requestJson,
  retrySecondsFromText,
  sleep,
  tryModels,
  withTimeout,
  worse,
  type Failure,
} from './http'
import { fakeFetch, jsonResponse, testDeps } from './test-helpers'
import { AiError, type AdapterDeps, type AiLogEntry, type AiProgress, type AiReply, type AiRun } from './types'

const reply = (model: string): AiReply => ({ json: { ok: true }, provider: 'groq', model })
const fail = (kind: AiError['kind'], extra: Partial<Failure> = {}, retryAfterSec?: number): Failure => ({ error: new AiError(kind, kind, { provider: 'groq', retryAfterSec }), ...extra })
const noImages = { images: [], signal: undefined }

/** A fetch that never answers, until the request is aborted. */
function hanging() {
  return fakeFetch((call) => new Promise<Response>((_, reject) => call.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
}

/** A task with its progress steps and log entries collected. */
function recordedRun(deps: { now: () => number }, budgetMs = 45_000, extra: { maxModels?: number } = {}) {
  const steps: AiProgress[] = []
  const entries: AiLogEntry[] = []
  const run = createRun({ task: 'meal-text', started: deps.now(), budgetMs, onProgress: (p) => steps.push(p), log: (e) => entries.push(e), ...extra })
  return { run, steps, entries }
}

describe('requestJson', () => {
  it('returns status, parsed body and Retry-After, sending the body as JSON', async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse(429, { error: 'slow down' }, { 'Retry-After': '7' }))
    const result = await requestJson(testDeps(fetch), 'groq', 'https://x.test/a', { method: 'POST', headers: { A: 'b' }, body: { q: 1 } }, undefined)
    expect(result).toEqual({ status: 429, body: { error: 'slow down' }, retryAfterSec: 7 })
    expect(calls[0]).toMatchObject({ url: 'https://x.test/a', method: 'POST', headers: { A: 'b' }, body: { q: 1 } })
  })

  it('gives an undefined body for text that is not JSON and ignores a Retry-After date', async () => {
    const { fetch } = fakeFetch(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } }))
    expect(await requestJson(testDeps(fetch), 'groq', 'https://x.test', { method: 'GET', headers: {} }, undefined)).toEqual({ status: 502, body: undefined, retryAfterSec: undefined })
  })

  it('calls fetch as a plain function, never as a method of deps', async () => {
    let self: unknown = 'unset'
    const deps = testDeps(function (this: unknown) {
      self = this
      return Promise.resolve(jsonResponse(200, {}))
    } as typeof fetch)
    await requestJson(deps, 'groq', 'https://x.test', { method: 'GET', headers: {} }, undefined)
    expect(self).toBeUndefined()
  })

  it('turns a failed fetch into a network error', async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(requestJson(testDeps(fetch), 'groq', 'https://x.test', { method: 'GET', headers: {} }, undefined)).rejects.toMatchObject({ kind: 'network', provider: 'groq' })
  })

  it('gives up on a request that gets no answer in time: the model is slow, the connection is fine', async () => {
    const error = await requestJson(testDeps(hanging().fetch, { timeoutMs: 20 }), 'gemini', 'https://x.test', { method: 'GET', headers: {} }, undefined).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'unavailable', code: 'slow', provider: 'gemini' })
    expect((error as AiError).message).toBe('No answer within 1 second.')
  })

  it('keeps each request within the model\'s time and the task\'s deadline, and never sends with no time left', async () => {
    vi.useFakeTimers()
    try {
      const { fetch, calls } = hanging()
      const deps = testDeps(fetch, { timeoutMs: 60_000 })
      const run = createRun({ task: 'meal-text', started: deps.now(), budgetMs: 45_000 })

      // The model's own time (answerBy) runs out first: slow, and the task goes on.
      const slow = requestJson({ ...deps, run, answerBy: deps.now() + 27_000 }, 'gemini', 'https://x.test', { method: 'POST', headers: {} }, undefined).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(27_000)
      expect(await slow).toMatchObject({ kind: 'unavailable', code: 'slow', message: 'No answer within 27 seconds.' })

      // The task's deadline comes first: the task's own error, with the time it ran.
      deps.clock.now += 30_000
      const late = requestJson({ ...deps, run }, 'gemini', 'https://x.test', { method: 'POST', headers: {} }, undefined).catch((e: unknown) => e)
      deps.clock.now += 15_000
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await late).toMatchObject({ kind: 'timeout', afterSec: 45, provider: 'gemini' })
      expect(calls).toHaveLength(2)

      // Past the deadline nothing is sent.
      await expect(requestJson({ ...deps, run }, 'gemini', 'https://x.test', { method: 'POST', headers: {} }, undefined)).rejects.toMatchObject({ kind: 'timeout' })
      expect(calls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells a stop at the deadline from a cancel by the person', async () => {
    const { fetch } = hanging()
    let expired = false
    const deps = testDeps(fetch)
    const run = createRun({ task: 'label', started: deps.now(), budgetMs: 75_000, expired: () => expired })
    const controller = new AbortController()
    const pending = requestJson({ ...deps, run }, 'groq', 'https://x.test', { method: 'GET', headers: {} }, controller.signal).catch((e: unknown) => e)
    expired = true
    controller.abort()
    expect(await pending).toMatchObject({ kind: 'timeout', provider: 'groq' })
  })

  it('reports a cancelled request as aborted, before and during the call', async () => {
    const already = new AbortController()
    already.abort()
    const { fetch, calls } = fakeFetch((call) => new Promise<Response>((_, reject) => call.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
    await expect(requestJson(testDeps(fetch), 'groq', 'https://x.test', { method: 'GET', headers: {} }, already.signal)).rejects.toMatchObject({ kind: 'aborted' })
    expect(calls).toHaveLength(0)

    const during = new AbortController()
    const pending = requestJson(testDeps(fetch), 'groq', 'https://x.test', { method: 'GET', headers: {} }, during.signal)
    during.abort()
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' })
  })
})

describe('exchange', () => {
  const init = { method: 'POST' as const, headers: { 'x-goog-api-key': 'AIzaSy-secret-key-for-tests-0123' }, body: { contents: 'two eggs on toast' } }
  const judge = (result: { status: number }) => (result.status === 200 ? reply('m') : fail('unavailable', {}))

  it('keeps one log entry per request: what was asked, what came back, how long it took, and the provider\'s reason', async () => {
    const answers = [jsonResponse(200, { ok: true }), jsonResponse(503, { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } })]
    const { fetch } = fakeFetch((_call, i) => answers[i] ?? jsonResponse(500, {}))
    const deps = testDeps(fetch)
    const { run, entries } = recordedRun(deps)
    await exchange({ ...deps, run }, 'gemini', { model: 'gemini-3.8-flash', variant: 'legacy' }, 'https://x.test', init, undefined, judge)
    const busy = (result: { status: number }): Failure => ({ error: new AiError('unavailable', 'Google is having trouble.', { provider: 'gemini', status: result.status, code: 'busy' }) })
    await exchange({ ...deps, run }, 'gemini', { model: 'gemini-3.6-flash', variant: 'plain' }, 'https://x.test', init, undefined, busy)
    expect(entries).toEqual([
      { at: deps.now(), task: 'meal-text', provider: 'gemini', model: 'gemini-3.8-flash', variant: 'legacy', status: 200, failure: null, ms: 0, outcome: 'answered', reason: '' },
      { at: deps.now(), task: 'meal-text', provider: 'gemini', model: 'gemini-3.6-flash', variant: 'plain', status: 503, failure: null, ms: 0, outcome: 'busy', reason: 'The model is overloaded. Please try again later.' },
    ])
    // Never the key, the prompt or the answer.
    expect(JSON.stringify(entries)).not.toMatch(/secret|eggs|"ok"/)
  })

  it('logs requests that got no answer, but not ones that were never sent', async () => {
    const offline = testDeps(fakeFetch(() => Promise.reject(new TypeError('Failed to fetch'))).fetch)
    const { run, entries } = recordedRun(offline)
    await expect(exchange({ ...offline, run }, 'groq', { model: 'm', variant: 'strict' }, 'https://x.test', init, undefined, judge)).rejects.toMatchObject({ kind: 'network' })
    expect(entries[0]).toMatchObject({ status: null, failure: 'network', outcome: 'offline' })

    const slow = testDeps(hanging().fetch, { timeoutMs: 10 })
    const second = recordedRun(slow)
    await expect(exchange({ ...slow, run: second.run }, 'groq', { model: 'm', variant: 'strict' }, 'https://x.test', init, undefined, judge)).rejects.toMatchObject({ code: 'slow' })
    expect(second.entries[0]).toMatchObject({ status: null, failure: 'timeout', outcome: 'timed out', reason: 'No answer within 1 second.' })

    const cancelled = new AbortController()
    cancelled.abort()
    const third = recordedRun(offline)
    await expect(exchange({ ...offline, run: third.run }, 'groq', { model: 'm', variant: 'strict' }, 'https://x.test', init, cancelled.signal, judge)).rejects.toMatchObject({ kind: 'aborted' })
    expect(third.entries).toEqual([])
  })

  it('logs what the judge made of the answer, also when it throws', async () => {
    const deps = testDeps(fakeFetch(() => jsonResponse(200, { candidates: [] })).fetch)
    const { run, entries } = recordedRun(deps)
    const refused = () => {
      throw new AiError('blocked', "Google's safety filter declined this request.", { provider: 'gemini' })
    }
    await expect(exchange({ ...deps, run }, 'gemini', { model: 'm', variant: 'json' }, 'https://x.test', init, undefined, refused)).rejects.toMatchObject({ kind: 'blocked' })
    expect(entries[0]).toMatchObject({ status: 200, outcome: 'blocked by the safety filter', reason: "Google's safety filter declined this request." })
  })

  it('does nothing extra outside a task', async () => {
    const deps = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    expect(await exchange(deps, 'groq', { model: 'm', variant: 'strict' }, 'https://x.test', init, undefined, () => 'read')).toBe('read')
  })

  it('reads the provider\'s reason from the error shapes providers use, never from a successful answer', () => {
    expect(providerMessage([{ error: { message: 'Wrapped in an array.' } }], 400)).toBe('Wrapped in an array.')
    expect(providerMessage({ error: 'Plain string.' }, 401)).toBe('Plain string.')
    expect(providerMessage({ error: { status: 'UNAVAILABLE' } }, 503)).toBe('UNAVAILABLE')
    expect(providerMessage({ message: 'Root message.' }, 404)).toBe('Root message.')
    expect(providerMessage({ detail: 'Not Found' }, 404)).toBe('Not Found')
    expect(providerMessage({ message: 'the whole answer' }, 200)).toBe('')
    expect(providerMessage(undefined, 502)).toBe('')
  })
})

describe('time limits', () => {
  it('withTimeout settles with the promise, or with the fallback when it is too slow', async () => {
    await expect(withTimeout(Promise.resolve(1), 50, () => 2)).resolves.toBe(1)
    await expect(withTimeout(Promise.reject(new Error('no')), 50, () => 2)).rejects.toThrow('no')
    await expect(withTimeout(new Promise<number>(() => {}), 5, () => 2)).resolves.toBe(2)
    await expect(
      withTimeout(new Promise<number>(() => {}), 5, () => {
        throw new Error('too slow')
      }),
    ).rejects.toThrow('too slow')
  })

  it('a key with characters no key has is turned down before anything is sent', () => {
    expect(() => checkKeyCharacters('gemini', 'AIzaSy-fine_key-0123456789')).not.toThrow()
    expect(() => checkKeyCharacters('gemini', '  AIzaSy-pasted-with-spaces  ')).not.toThrow()
    for (const key of ['AIza\u200bSy-zero-width', '\u201cAIzaSy-curly\u201d', 'AIza Sy-inner-space', 'gsk_\u00a0nbsp']) {
      let error: unknown
      try {
        checkKeyCharacters('groq', key)
      } catch (e) {
        error = e
      }
      expect(error).toMatchObject({ kind: 'bad-key', code: 'key-characters', provider: 'groq' })
    }
  })
})

describe('small helpers', () => {
  it('sleep resolves, and rejects as aborted when cancelled', async () => {
    await expect(sleep(1, undefined)).resolves.toBeUndefined()
    const controller = new AbortController()
    const pending = sleep(10_000, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('fingerprint is stable, short and differs between keys', () => {
    expect(fingerprint('AIzaSyExample')).toMatch(/^[0-9a-f]{8}$/)
    expect(fingerprint('AIzaSyExample')).toBe(fingerprint('AIzaSyExample'))
    expect(fingerprint('a')).not.toBe(fingerprint('b'))
  })

  it('msUntilPacificMidnight counts to the next midnight in Los Angeles', () => {
    // 2026-12-19 20:00 UTC is 12:00 PST: twelve hours to go.
    expect(msUntilPacificMidnight(Date.UTC(2026, 11, 19, 20, 0, 0))).toBe(12 * 3_600_000)
    // 2026-07-01 06:59:30 UTC is 23:59:30 PDT: never less than a minute.
    expect(msUntilPacificMidnight(Date.UTC(2026, 6, 1, 6, 59, 30))).toBe(60_000)
    // 2026-07-01 07:00 UTC is midnight PDT: a full day.
    expect(msUntilPacificMidnight(Date.UTC(2026, 6, 1, 7, 0, 0))).toBe(24 * 3_600_000)
  })

  it('retrySecondsFromText reads the waits providers write', () => {
    expect(retrySecondsFromText('Rate limit reached. Please try again in 7.2s. Need more tokens?')).toBeCloseTo(7.2)
    expect(retrySecondsFromText('please try again in 1m26.4s')).toBeCloseTo(86.4)
    expect(retrySecondsFromText('Try again in 2h3m')).toBe(7380)
    expect(retrySecondsFromText('retry in 450ms')).toBeCloseTo(0.45)
    expect(retrySecondsFromText('Please retry after 30 seconds')).toBe(30)
    expect(retrySecondsFromText('Please retry shortly')).toBeUndefined()
    expect(retrySecondsFromText('')).toBeUndefined()
  })

  it('worse keeps the failure most worth showing', () => {
    const e = (kind: AiError['kind']) => new AiError(kind, kind)
    expect(worse(undefined, e('unavailable')).kind).toBe('unavailable')
    expect(worse(e('quota'), e('rate-limit')).kind).toBe('rate-limit')
    expect(worse(e('rate-limit'), e('quota')).kind).toBe('rate-limit')
    expect(worse(e('quota'), e('unavailable')).kind).toBe('quota')
    expect(worse(e('unavailable'), e('bad-response')).kind).toBe('bad-response')
    expect(worse(e('bad-key'), e('unavailable')).kind).toBe('unavailable')
    expect(worse(e('unavailable'), e('bad-key')).kind).toBe('unavailable')
    // Equal rank: the later one.
    const later = e('quota')
    expect(worse(e('quota'), later)).toBe(later)
  })

  it('blocks expire with the clock and are kept per key', async () => {
    const deps = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    await blockModel(deps, 'gemini', 'key1', 'm', 1000, 'daily quota')
    expect(await isBlocked(deps, 'gemini', 'key1', 'm')).toBe(true)
    expect(await blockedWhy(deps, 'gemini', 'key1', 'm')).toBe('daily quota')
    expect(await isBlocked(deps, 'gemini', 'key2', 'm')).toBe(false)
    expect(await isBlocked(deps, 'groq', 'key1', 'm')).toBe(false)
    deps.clock.now += 1001
    expect(await isBlocked(deps, 'gemini', 'key1', 'm')).toBe(false)
  })

  it('a memory that throws never breaks blocking', async () => {
    const deps = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch, {
      memory: { get: () => Promise.reject(new Error('db closed')), set: () => Promise.reject(new Error('db closed')) },
    })
    await expect(blockModel(deps, 'groq', 's', 'm', 1000, 'x')).resolves.toBeUndefined()
    expect(await isBlocked(deps, 'groq', 's', 'm')).toBe(false)
  })
})

describe('tryModels', () => {
  const deps = () => testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)

  it('returns the first answer and stops there', async () => {
    const tried: string[] = []
    const out = await tryModels(deps(), 'groq', 's', ['a', 'b', 'c'], noImages, async (model) => {
      tried.push(model)
      return model === 'b' ? reply(model) : fail('unavailable')
    })
    expect(out.model).toBe('b')
    expect(tried).toEqual(['a', 'b'])
  })

  it('remembers a block and skips that model next time', async () => {
    const d = deps()
    const tried: string[] = []
    const attempt = async (model: string) => {
      tried.push(model)
      return model === 'a' ? fail('quota', { blockMs: 60_000, blockWhy: 'daily quota' }) : reply(model)
    }
    await tryModels(d, 'groq', 's', ['a', 'b'], noImages, attempt)
    await tryModels(d, 'groq', 's', ['a', 'b'], noImages, attempt)
    expect(tried).toEqual(['a', 'b', 'b'])
    d.clock.now += 60_001
    await tryModels(d, 'groq', 's', ['a', 'b'], noImages, attempt)
    expect(tried).toEqual(['a', 'b', 'b', 'a', 'b'])
  })

  it('keeps a picture-only block away from text requests', async () => {
    const d = deps()
    const withImages = { images: [{ mime: 'image/jpeg', base64: 'QQ==' }], signal: undefined }
    const tried: string[] = []
    const attempt = async (model: string) => {
      tried.push(model)
      return model === 'a' && tried.length === 1 ? fail('unavailable', { blockMs: 60_000, blockWhy: 'no images', blockImagesOnly: true }) : reply(model)
    }
    expect((await tryModels(d, 'groq', 's', ['a', 'b'], withImages, attempt)).model).toBe('b')
    expect((await tryModels(d, 'groq', 's', ['a', 'b'], withImages, attempt)).model).toBe('b')
    expect((await tryModels(d, 'groq', 's', ['a', 'b'], noImages, attempt)).model).toBe('a')
  })

  it('when everything is marked used up, probes one model rather than all', async () => {
    const d = deps()
    await blockModel(d, 'groq', 's', 'a', 60_000, 'not found')
    await blockModel(d, 'groq', 's', 'b', 60_000, 'daily quota')
    await blockModel(d, 'groq', 's', 'c', 60_000, 'daily quota')
    const tried: string[] = []
    const error = await tryModels(d, 'groq', 's', ['a', 'b', 'c'], noImages, async (model) => {
      tried.push(model)
      return fail('quota')
    }).catch((e: unknown) => e)
    // 'a' does not exist, so the probe goes to the first model that a new day could have freed.
    expect(tried).toEqual(['b'])
    expect(error).toMatchObject({ kind: 'quota' })
  })

  it.each(['bad-key', 'needs-verification', 'network', 'blocked', 'aborted'] as const)('stops at once on %s', async (kind) => {
    const tried: string[] = []
    const error = await tryModels(deps(), 'groq', 's', ['a', 'b'], noImages, async (model) => {
      tried.push(model)
      return fail(kind)
    }).catch((e: unknown) => e)
    expect(tried).toEqual(['a'])
    expect(error).toMatchObject({ kind })
  })

  it('stops when the failure says no other model can help, and when an attempt throws a stop kind', async () => {
    const tried: string[] = []
    await expect(
      tryModels(deps(), 'openrouter', 's', ['a', 'b'], noImages, async (model) => {
        tried.push(model)
        return fail('quota', { stop: true })
      }),
    ).rejects.toMatchObject({ kind: 'quota' })
    expect(tried).toEqual(['a'])
    await expect(
      tryModels(deps(), 'groq', 's', ['a', 'b'], noImages, async () => {
        throw new AiError('network', 'offline')
      }),
    ).rejects.toMatchObject({ kind: 'network' })
  })

  it('treats an unexpected exception as a bad response and moves on', async () => {
    const out = await tryModels(deps(), 'groq', 's', ['a', 'b'], noImages, async (model) => {
      if (model === 'a') throw new TypeError('boom')
      return reply(model)
    })
    expect(out.model).toBe('b')
  })

  it('sits out one short rate limit, then tries the open models again', async () => {
    const d = deps()
    const tried: string[] = []
    const out = await tryModels(d, 'groq', 's', ['a', 'b'], noImages, async (model) => {
      tried.push(model)
      if (tried.length === 1) return fail('quota', { blockMs: 60_000, blockWhy: 'daily quota' })
      if (tried.length === 2) return fail('rate-limit', {}, 4)
      return reply(model)
    })
    expect(d.slept).toEqual([5000])
    // 'a' was marked used up in the first pass and is not asked again.
    expect(tried).toEqual(['a', 'b', 'b'])
    expect(out.model).toBe('b')
  })

  it('does not wait for a long rate limit, or at all when told not to, and reports the shortest wait', async () => {
    const d = deps()
    const long = await tryModels(d, 'groq', 's', ['a', 'b'], noImages, async (model) => fail('rate-limit', {}, model === 'a' ? 45 : 90)).catch((e: unknown) => e)
    expect(long).toMatchObject({ kind: 'rate-limit', retryAfterSec: 45 })
    expect(d.slept).toEqual([])

    const impatient = testDeps(d.fetch, { maxWaitSec: 0 })
    await expect(tryModels(impatient, 'groq', 's', ['a'], noImages, async () => fail('rate-limit', {}, 2))).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 2 })
    expect(impatient.slept).toEqual([])
  })

  it('waits only once', async () => {
    const d = deps()
    let calls = 0
    await expect(
      tryModels(d, 'groq', 's', ['a'], noImages, async () => {
        calls++
        return fail('rate-limit', {}, 3)
      }),
    ).rejects.toMatchObject({ kind: 'rate-limit' })
    expect(calls).toBe(2)
    expect(d.slept).toEqual([4000])
  })

  it('never tries more models than the cap, and fails cleanly with none', async () => {
    const tried: string[] = []
    await tryModels(deps(), 'groq', 's', ['a', 'b', 'c', 'd'], noImages, async (model) => {
      tried.push(model)
      return fail('unavailable')
    }, 2).catch(() => {})
    expect(tried).toEqual(['a', 'b'])
    await expect(tryModels(deps(), 'groq', 's', [], noImages, async (model) => reply(model))).rejects.toMatchObject({ kind: 'unavailable' })
  })

  it('asks at most four models by default', async () => {
    const tried: string[] = []
    await tryModels(deps(), 'groq', 's', ['a', 'b', 'c', 'd', 'e', 'f'], noImages, async (model) => {
      tried.push(model)
      return fail('unavailable')
    }).catch(() => {})
    expect(tried).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('tryModels within a task', () => {
  const busy = (model: string): Failure => ({ error: new AiError('unavailable', `${model} busy`, { provider: 'gemini', status: 503, code: 'busy' }) })
  const slow = (): Failure => ({ error: new AiError('unavailable', 'No answer within 27 seconds.', { provider: 'gemini', code: 'slow' }) })

  it('marks a busy or silent model as busy for ten minutes and moves on to the next', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    const tried: string[] = []
    const attempt = async (model: string) => {
      tried.push(model)
      return model === 'a' ? busy(model) : model === 'b' ? slow() : reply(model)
    }
    expect((await tryModels({ ...d, run: recordedRun(d).run }, 'gemini', 's', ['a', 'b', 'c'], noImages, attempt)).model).toBe('c')
    expect(await blockedWhy(d, 'gemini', 's', 'a')).toBe('busy')
    expect(await blockedWhy(d, 'gemini', 's', 'b')).toBe('busy')
    // The next tap goes straight to the model that answered.
    await tryModels({ ...d, run: recordedRun(d).run }, 'gemini', 's', ['a', 'b', 'c'], noImages, attempt)
    expect(tried).toEqual(['a', 'b', 'c', 'c'])
    // Ten minutes later they are asked again.
    d.clock.now += BUSY_MS + 1
    await tryModels({ ...d, run: recordedRun(d).run }, 'gemini', 's', ['a', 'b', 'c'], noImages, attempt)
    expect(tried.slice(4)).toEqual(['a', 'b', 'c'])
  })

  it('gives the first model at most 60% of the time and later models the rest of it', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    const { run } = recordedRun(d, 45_000)
    const given: (number | undefined)[] = []
    await tryModels({ ...d, run }, 'gemini', 's', ['a', 'b'], noImages, async (model, modelDeps: AdapterDeps) => {
      given.push(modelDeps.answerBy === undefined ? undefined : modelDeps.answerBy - run.started)
      d.clock.now += 27_000
      return model === 'a' ? slow() : reply(model)
    })
    expect(given).toEqual([27_000, 45_000])
  })

  it('stops with the task\'s own error when too little time is left to ask another model', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    const { run } = recordedRun(d, 45_000)
    const tried: string[] = []
    const error = await tryModels({ ...d, run }, 'gemini', 's', ['a', 'b', 'c'], noImages, async (model) => {
      tried.push(model)
      d.clock.now += 41_000
      return busy(model)
    }).catch((e: unknown) => e)
    expect(tried).toEqual(['a'])
    expect(error).toMatchObject({ kind: 'timeout', afterSec: 41, provider: 'gemini' })
  })

  it('asks at most the task\'s allowance of new models, keeping some for the providers still to come', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    const { run } = recordedRun(d)
    run.reserve = 1
    const tried: string[] = []
    const attempt = async (model: string) => {
      tried.push(model)
      return busy(model)
    }
    await expect(tryModels({ ...d, run }, 'gemini', 's', ['a', 'b', 'c', 'd'], noImages, attempt)).rejects.toMatchObject({ code: 'busy' })
    expect(tried).toEqual(['a', 'b', 'c'])
    run.reserve = 0
    await expect(tryModels({ ...d, run }, 'groq', 's', ['x', 'y'], noImages, attempt)).rejects.toMatchObject({ code: 'busy' })
    expect(tried).toEqual(['a', 'b', 'c', 'x'])
    expect(run.asked.size).toBe(4)
  })

  it('says what it is doing: which model it asks, why it moved on, and how long it waits', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    const { run, steps } = recordedRun(d)
    let calls = 0
    await tryModels({ ...d, run }, 'gemini', 's', ['a', 'b', 'c'], noImages, async (model) => {
      calls++
      if (calls === 1) return busy(model)
      if (calls === 2) return fail('rate-limit', {}, 3)
      if (calls === 3) return fail('quota', { blockMs: 60_000, blockWhy: 'daily quota' })
      return reply(model)
    })
    expect(steps).toEqual([
      { step: 'asking', provider: 'gemini', model: 'a' },
      { step: 'next', provider: 'gemini', model: 'a', why: 'busy', next: 'b' },
      { step: 'next', provider: 'gemini', model: 'b', why: 'limit', next: 'c' },
      { step: 'waiting', provider: 'gemini', seconds: 4 },
      { step: 'asking', provider: 'gemini', model: 'b' },
    ])
    expect(d.slept).toEqual([4000])
  })

  it('does not sit out a rate limit that would run past the deadline', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch)
    const { run } = recordedRun(d, 45_000)
    d.clock.now += 30_000
    await expect(tryModels({ ...d, run }, 'gemini', 's', ['a'], noImages, async () => fail('rate-limit', {}, 15))).rejects.toMatchObject({ kind: 'rate-limit', retryAfterSec: 15 })
    expect(d.slept).toEqual([])
  })

  it('turns a wait cut short by the deadline into the task\'s own error', async () => {
    const d = testDeps(fakeFetch(() => jsonResponse(200, {})).fetch, {
      sleep: async () => {
        throw new AiError('aborted', 'Cancelled.')
      },
    })
    const run: AiRun = { ...recordedRun(d).run, expired: () => true }
    await expect(tryModels({ ...d, run }, 'gemini', 's', ['a'], noImages, async () => fail('rate-limit', {}, 2))).rejects.toMatchObject({ kind: 'timeout' })
  })
})
