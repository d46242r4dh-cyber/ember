import { describe, expect, it } from 'vitest'
import { blockModel, blockedWhy, fingerprint, isBlocked, msUntilPacificMidnight, requestJson, retrySecondsFromText, sleep, tryModels, worse, type Failure } from './http'
import { fakeFetch, jsonResponse, testDeps } from './test-helpers'
import { AiError, type AiReply } from './types'

const reply = (model: string): AiReply => ({ json: { ok: true }, provider: 'groq', model })
const fail = (kind: AiError['kind'], extra: Partial<Failure> = {}, retryAfterSec?: number): Failure => ({ error: new AiError(kind, kind, { provider: 'groq', retryAfterSec }), ...extra })
const noImages = { images: [], signal: undefined }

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

  it('times out as a network error', async () => {
    const { fetch } = fakeFetch((call) => new Promise<Response>((_, reject) => call.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
    const error = await requestJson(testDeps(fetch, { timeoutMs: 20 }), 'gemini', 'https://x.test', { method: 'GET', headers: {} }, undefined).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'network', provider: 'gemini' })
    expect((error as AiError).message).toMatch(/too long/)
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
})
