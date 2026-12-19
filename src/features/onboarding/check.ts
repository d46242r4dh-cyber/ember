import { testProvider, type AiProgress, type ProviderTest } from '@/ai'

/** Sends the check for one key: the real one asks Google Gemini, tests pass their own. */
export type KeyTest = (key: string, options: { signal: AbortSignal; onProgress?: (progress: AiProgress) => void }) => Promise<ProviderTest>

const askGemini: KeyTest = (key, options) => testProvider('gemini', { apiKey: key, model: '' }, options)

export const CHECK_FAILED = 'The check could not run. Make sure you are online, then try again.'

/**
 * Setup's "Check key", one check at a time. Each check has its own
 * AbortController: stopping it (the person typed another key, went back,
 * moved on or left the page) cancels its request, and its answer is dropped,
 * so nothing keeps running for a step that is no longer on screen.
 */
export interface KeyChecker {
  /** Check `key`, stopping any check still running. Resolves with the outcome, or null when this check was stopped first. */
  check: (key: string, onProgress?: (progress: AiProgress) => void) => Promise<ProviderTest | null>
  /** Stop the running check, if there is one. */
  stop: () => void
  /** True while a check is running. */
  running: () => boolean
}

export function keyChecker(test: KeyTest = askGemini): KeyChecker {
  let current: AbortController | null = null

  const stop = () => {
    current?.abort()
    current = null
  }

  const check = async (key: string, onProgress?: (progress: AiProgress) => void): Promise<ProviderTest | null> => {
    stop()
    const controller = new AbortController()
    current = controller
    let result: ProviderTest
    try {
      result = await test(key, onProgress ? { signal: controller.signal, onProgress } : { signal: controller.signal })
    } catch {
      result = { ok: false, message: CHECK_FAILED }
    }
    if (current === controller) current = null
    return controller.signal.aborted ? null : result
  }

  return { check, stop, running: () => current !== null }
}
