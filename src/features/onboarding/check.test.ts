import { describe, expect, it } from 'vitest'
import { testProvider, type ProviderTest } from '@/ai'
import type { AiLogStore } from '@/ai/log'
import { fakeFetch, memoryStore } from '@/ai/test-helpers'
import { CHECK_FAILED, keyChecker, type KeyTest } from './check'

const WORKS: ProviderTest = { ok: true, model: 'gemini-test', message: 'Google Gemini answered with gemini-test.' }

/** A check that answers only when told to, and remembers the signal it was given. */
function heldTest() {
  const signals: AbortSignal[] = []
  const answers: ((result: ProviderTest) => void)[] = []
  const test: KeyTest = (_key, options) => {
    signals.push(options.signal)
    return new Promise<ProviderTest>((resolve) => answers.push(resolve))
  }
  return { test, signals, answer: (i: number, result: ProviderTest) => answers[i]?.(result) }
}

const memoryLog = (): AiLogStore => {
  let entries: unknown = []
  return { read: async () => entries, write: async (next) => void (entries = next) }
}

describe('checking a key during setup', () => {
  it('gives the answer of a check that runs to the end', async () => {
    const held = heldTest()
    const checker = keyChecker(held.test)
    const result = checker.check('AIza-key')
    expect(checker.running()).toBe(true)
    held.answer(0, WORKS)
    expect(await result).toEqual(WORKS)
    expect(checker.running()).toBe(false)
    expect(held.signals[0]?.aborted).toBe(false)
  })

  it('cancels the request when the check is stopped, and drops its answer', async () => {
    const held = heldTest()
    const checker = keyChecker(held.test)
    const result = checker.check('AIza-key')
    checker.stop()
    expect(held.signals[0]?.aborted).toBe(true)
    expect(checker.running()).toBe(false)
    held.answer(0, WORKS)
    expect(await result).toBeNull()
  })

  it('stops the check before when another one starts', async () => {
    const held = heldTest()
    const checker = keyChecker(held.test)
    const first = checker.check('AIza-old')
    const second = checker.check('AIza-new')
    expect(held.signals[0]?.aborted).toBe(true)
    held.answer(0, WORKS)
    held.answer(1, { ok: false, message: 'Google Gemini did not accept this key.' })
    expect(await first).toBeNull()
    expect(await second).toEqual({ ok: false, message: 'Google Gemini did not accept this key.' })
  })

  it('says the check could not run when it fails outright', async () => {
    const checker = keyChecker(async () => {
      throw new Error('offline')
    })
    expect(await checker.check('AIza-key')).toEqual({ ok: false, message: CHECK_FAILED })
    checker.stop()
  })

  it('aborts the network request itself, through the real check', async () => {
    let started: () => void = () => undefined
    const reached = new Promise<void>((resolve) => (started = resolve))
    const { fetch, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          started()
          call.signal?.addEventListener('abort', () => reject(new DOMException('The request was stopped.', 'AbortError')))
        }),
    )
    const checker = keyChecker((key, options) => testProvider('gemini', { apiKey: key, model: '' }, { ...options, fetch, memory: memoryStore(), now: () => Date.now(), logStore: memoryLog() }))
    const result = checker.check('AIzaSyNotARealKeyOnlyForThisTest01234')
    await reached
    checker.stop()
    expect(await result).toBeNull()
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((call) => call.signal?.aborted === true)).toBe(true)
  })
})
