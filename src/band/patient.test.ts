import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { patientTimeout, SUSPEND_SLACK_MS } from './client'

describe('patientTimeout', () => {
  let wall = 0
  const now = () => wall
  /** Lets `ms` pass for timers and for the wall clock alike, as on a page that is running. */
  const run = (ms: number) => {
    wall += ms
    vi.advanceTimersByTime(ms)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    wall = 1_000_000
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('fires once, on time, while the page keeps running', () => {
    const fired = vi.fn()
    patientTimeout(fired, 5000, now)
    run(4999)
    expect(fired).not.toHaveBeenCalled()
    run(1)
    expect(fired).toHaveBeenCalledTimes(1)
    run(60_000)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('starts again once when it fires late, as after a page was suspended', () => {
    const fired = vi.fn()
    patientTimeout(fired, 5000, now)
    // Ten minutes pass on the wall clock while the page's timers stand still, then the page resumes.
    wall += 600_000
    vi.advanceTimersByTime(5000)
    expect(fired).not.toHaveBeenCalled()
    // The band now gets one more full window.
    run(4999)
    expect(fired).not.toHaveBeenCalled()
    run(1)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('gives up after the second window even if the page was suspended again', () => {
    const fired = vi.fn()
    patientTimeout(fired, 5000, now)
    wall += 600_000
    vi.advanceTimersByTime(5000)
    wall += 600_000
    vi.advanceTimersByTime(5000)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('treats a timer that is only a little late as on time', () => {
    const fired = vi.fn()
    patientTimeout(fired, 5000, now)
    wall += SUSPEND_SLACK_MS
    vi.advanceTimersByTime(5000)
    wall += 5000
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('can be cancelled before it fires and after it has started again', () => {
    const first = vi.fn()
    patientTimeout(first, 5000, now).cancel()
    run(10_000)
    expect(first).not.toHaveBeenCalled()

    const second = vi.fn()
    const timer = patientTimeout(second, 5000, now)
    wall += 600_000
    vi.advanceTimersByTime(5000)
    timer.cancel()
    run(10_000)
    expect(second).not.toHaveBeenCalled()
  })
})
