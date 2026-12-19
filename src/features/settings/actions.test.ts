import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderTest } from '@/ai'
import { CHECK_FAILED } from '@/features/onboarding/check'
import { checkAndSave, SAVE_GRACE_MS, SHARE_UNAVAILABLE, shareText } from './actions'

const WORKS: ProviderTest = { ok: true, model: 'gemini-test', message: 'Google Gemini answered with gemini-test.' }

afterEach(() => {
  vi.useRealTimers()
})

describe('Check key saves the key and says when it could not', () => {
  it('reports the check and a save that worked', async () => {
    expect(await checkAndSave(async () => WORKS, async () => undefined)).toEqual({ result: WORKS, saved: true })
  })

  it('reports a save the phone refused, with the check’s own answer', async () => {
    const outcome = await checkAndSave(async () => WORKS, () => Promise.reject(new Error('QuotaExceededError')))
    expect(outcome).toEqual({ result: WORKS, saved: false })
  })

  it('reports a save that threw before it started', async () => {
    const outcome = await checkAndSave(async () => WORKS, () => {
      throw new Error('DatabaseClosedError')
    })
    expect(outcome.saved).toBe(false)
  })

  it('sends the check without waiting for the save', async () => {
    const order: string[] = []
    let finishSave: () => void = () => undefined
    const outcome = checkAndSave(
      async () => {
        order.push('check')
        return WORKS
      },
      () =>
        new Promise<void>((resolve) => {
          order.push('save')
          finishSave = resolve
        }),
    )
    await Promise.resolve()
    expect(order).toEqual(['save', 'check'])
    finishSave()
    expect(await outcome).toEqual({ result: WORKS, saved: true })
  })

  it('gives a save that hangs a few seconds after the check, then reports it as not saved', async () => {
    vi.useFakeTimers()
    let done = false
    const outcome = checkAndSave(async () => WORKS, () => new Promise<void>(() => undefined)).then((value) => {
      done = true
      return value
    })
    await vi.advanceTimersByTimeAsync(SAVE_GRACE_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await outcome).toEqual({ result: WORKS, saved: false })
  })

  it('says the check could not run when it fails outright, and still reports the save', async () => {
    const outcome = await checkAndSave(() => Promise.reject(new TypeError('Failed to fetch')), async () => undefined)
    expect(outcome).toEqual({ result: { ok: false, message: CHECK_FAILED }, saved: true })
  })
})

describe('Share log', () => {
  const data = { title: 'Ember AI requests', text: 'log' }

  it('opens the share sheet straight away, inside the tap', () => {
    const calls: ShareData[] = []
    void shareText(data, async (shared) => {
      calls.push(shared)
    })
    // Nothing awaited before the call: Safari opens the sheet only for a tap it can see.
    expect(calls).toEqual([data])
  })

  it('treats closing the sheet as nothing to report', async () => {
    expect(await shareText(data, async () => undefined)).toBe('shared')
    expect(await shareText(data, () => Promise.reject(new DOMException('Share canceled', 'AbortError')))).toBe('closed')
  })

  it('reports any other failure, so the page can point to Copy log instead of copying outside the tap', async () => {
    expect(await shareText(data, () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')))).toBe('unavailable')
    expect(await shareText(data, () => Promise.reject(new TypeError('Not shareable')))).toBe('unavailable')
    expect(SHARE_UNAVAILABLE).toBe('Sharing is not available here. Use Copy log instead.')
  })
})
