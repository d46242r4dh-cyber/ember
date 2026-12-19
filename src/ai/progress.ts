/**
 * What a running request is doing, in words a screen can show under its
 * spinner: the latest step ("Asking gemini-3.8-flash") and the time so far.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AiProviderId } from '@/lib/types'
import type { AiMoveOn, AiProgress } from './types'

/** Who sets a per-minute limit, as the sentence names it. */
const WHOSE: Record<AiProviderId, string> = { gemini: "Google's", groq: "Groq's", openrouter: "OpenRouter's", custom: "the service's" }

const LEFT_BECAUSE: Record<AiMoveOn, (model: string) => string> = {
  busy: (model) => `${model} is busy.`,
  slow: (model) => `${model} is slow.`,
  limit: (model) => `${model} has reached its free limit.`,
  unavailable: (model) => `${model} is not available.`,
  unreadable: (model) => `${model}'s answer could not be read.`,
}

/** One step in a short plain sentence: "Asking gemini-3.8-flash", "gemini-3.8-flash is busy. Trying gemini-3.6-flash." */
export function describeAiProgress(progress: AiProgress): string {
  switch (progress.step) {
    case 'models':
      return 'Finding the models your key can use'
    case 'asking':
      return `Asking ${progress.model}`
    case 'next':
      return `${LEFT_BECAUSE[progress.why](progress.model)} Trying ${progress.next}.`
    case 'waiting': {
      const seconds = Math.max(1, Math.ceil(progress.seconds))
      return `Waiting ${seconds} ${seconds === 1 ? 'second' : 'seconds'} for ${WHOSE[progress.provider]} per-minute limit`
    }
  }
}

/** Seconds after which the time so far is shown; before that a wait needs no explaining. */
export const SHOW_ELAPSED_AFTER_SEC = 5

/** "12 seconds so far", or '' for the first five seconds. */
export function elapsedText(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < SHOW_ELAPSED_AFTER_SEC) return ''
  return `${Math.floor(seconds)} seconds so far`
}

/** One request being waited on: pass `onProgress` to the AI call, and call `end` when it settles. */
export interface AiWaitHandle {
  onProgress: (progress: AiProgress) => void
  /** Stops the clock, unless a newer request has started since. */
  end: () => void
}

export interface AiWait {
  /** The latest step in words; '' before the first step and when nothing runs. */
  status: string
  /** Whole seconds since the request began; 0 when nothing runs. */
  seconds: number
  /** Start the clock for a new request. Steps from an earlier one are ignored from now on. */
  begin: () => AiWaitHandle
  /** Stop whatever is running (Cancel). */
  reset: () => void
}

/** The status sentence and the seconds so far of one request at a time, for a waiting screen. */
export function useAiWait(): AiWait {
  const [status, setStatus] = useState('')
  const [seconds, setSeconds] = useState(0)
  const current = useRef(0)
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  const stopClock = useCallback(() => {
    if (timer.current !== undefined) clearInterval(timer.current)
    timer.current = undefined
  }, [])

  const reset = useCallback(() => {
    current.current += 1
    stopClock()
    setStatus('')
    setSeconds(0)
  }, [stopClock])

  const begin = useCallback((): AiWaitHandle => {
    reset()
    const id = current.current
    const started = Date.now()
    // Counted from the clock, not from ticks, so a phone that paused the page shows the true time when it wakes.
    timer.current = setInterval(() => {
      if (current.current === id) setSeconds(Math.floor((Date.now() - started) / 1000))
    }, 250)
    return {
      onProgress: (progress) => {
        if (current.current === id) setStatus(describeAiProgress(progress))
      },
      end: () => {
        if (current.current === id) reset()
      },
    }
  }, [reset])

  useEffect(() => stopClock, [stopClock])

  return { status, seconds, begin, reset }
}
