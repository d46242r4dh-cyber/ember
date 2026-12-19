/**
 * "Check key" says what is actually wrong (review finding ai-5).
 *
 * (a) Google answers 400 FAILED_PRECONDITION "User location is not supported
 *     for the API use." That is the region, not a wrong model name.
 * (b) A pasted key that carries a character an HTTP header cannot hold (a
 *     zero-width space, curly quotes) makes fetch() throw before anything is
 *     sent, which used to read as "could not reach the service". The key is
 *     now checked before any request and turned down as a key problem.
 */
import { describe, expect, it } from 'vitest'
import { testProvider } from './providers'
import { fakeFetch, jsonResponse, testDeps } from './test-helpers'

const MODELS = { models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'].map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })) }

describe('ai-5: Check key says what is actually wrong', () => {
  it('an unsupported region is not reported as a wrong model name', async () => {
    const { fetch } = fakeFetch((call) =>
      call.method === 'GET' ? jsonResponse(200, MODELS) : jsonResponse(400, { error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } }),
    )
    const result = await testProvider('gemini', { apiKey: 'test-key', model: '' }, testDeps(fetch))
    expect(result.ok).toBe(false)
    expect(result.message).not.toMatch(/model name/i)
    expect(result.message).toMatch(/region|country|location|where you are/i)
  })

  // A fetch that validates header values the way browsers do (Chromium: 0 requests leave the page; checked with Playwright).
  const browserLike = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    new Headers(init?.headers)
    return jsonResponse(200, MODELS)
  }) as typeof fetch

  it.each([
    ['a zero-width space inside the key', 'AIza\u200bSy-example-not-a-real-key'],
    ['curly quotes around the key', '\u201cAIzaSy-example-not-a-real-key\u201d'],
  ])('%s is reported as a problem with the key, not with the connection', async (_what, apiKey) => {
    const { fetch, calls } = fakeFetch((call) => browserLike(call.url, { headers: call.headers }))
    const result = await testProvider('gemini', { apiKey, model: '' }, testDeps(fetch))
    expect(result.ok).toBe(false)
    expect(result.message).not.toMatch(/connection/i)
    expect(result.message).toMatch(/key/i)
    // Nothing was sent with the broken key.
    expect(calls).toEqual([])
  })
})
