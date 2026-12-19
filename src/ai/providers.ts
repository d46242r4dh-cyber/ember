import { getKv, getSettings, setKv, useSettings } from '@/lib/settings'
import type { AiProviderId, AiProviderSettings, Settings } from '@/lib/types'
import type { AiErrorDescription, ProviderInfo, ProviderTest } from './api'
import { geminiAdapter } from './gemini'
import { sleep, worse } from './http'
import { customAdapter, groqAdapter, openrouterAdapter } from './openai'
import { AiError, isAiError, type AdapterDeps, type AiAdapter, type AiMemory, type AiReply, type AiRequest } from './types'

/** What the settings screen shows about each provider. */
export const PROVIDER_INFO: Record<AiProviderId, ProviderInfo> = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    free: 'Free: roughly 20 photo estimates a day on the best model and several hundred on the lighter one. The count resets at midnight Pacific time.',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyHint: 'Starts with AIza or AQ.',
    steps: ['Open aistudio.google.com/apikey and sign in with a Google account.', 'Choose "Create API key".', 'Copy the key and paste it here.'],
    privacy:
      "On the free plan Google may use what you send to improve its products, and people may review it, so do not send photos you would not share. In the EEA, the UK and Switzerland, Google's terms require the paid plan.",
    needsBaseUrl: false,
  },
  groq: {
    id: 'groq',
    name: 'Groq',
    free: 'Free, with limits on how many requests you can make each minute and each day.',
    keyUrl: 'https://console.groq.com/keys',
    keyHint: 'Starts with gsk_',
    steps: ['Open console.groq.com/keys and sign in.', 'Create an API key.', 'Copy the key and paste it here.'],
    privacy: "What you send goes to Groq's servers under Groq's terms. Read its privacy policy before sending photos you would not share.",
    needsBaseUrl: false,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    free: 'Its free models allow about 50 requests a day.',
    keyUrl: 'https://openrouter.ai/keys',
    keyHint: 'Starts with sk-or-v1-',
    steps: [
      'Open openrouter.ai/keys and sign in.',
      'Create a key and copy it.',
      "In your OpenRouter account's privacy settings, allow free endpoints. The free models do not work without this.",
      'Paste the key here.',
    ],
    privacy:
      'OpenRouter passes what you send to the company that hosts the model. Its free models only work once you allow free endpoints in your privacy settings, which means accepting those hosts\' data terms; do not send photos you would not share.',
    needsBaseUrl: false,
  },
  custom: {
    id: 'custom',
    name: 'Custom (OpenAI-compatible)',
    free: 'Any OpenAI-compatible endpoint. Cost and limits depend on the service.',
    keyUrl: '',
    keyHint: 'The key the service gave you.',
    steps: [
      'Enter the base URL of the API, for example https://example.com/v1.',
      'Enter the model name exactly as the service lists it. The model must be able to read images.',
      'Paste the API key.',
      'The service has to accept requests from a web page (CORS); self-hosted servers often need that switched on.',
    ],
    privacy: "Requests go straight from this device to the address you enter, under that service's terms.",
    needsBaseUrl: true,
  },
}

/** One adapter per provider. */
export const ADAPTERS: Record<AiProviderId, AiAdapter> = {
  gemini: geminiAdapter,
  groq: groqAdapter,
  openrouter: openrouterAdapter,
  custom: customAdapter,
}

/** The AI layer's small persistent memory (blocked models, model lists), kept in the kv table under 'ai:' keys. */
export const kvMemory: AiMemory = {
  get: (key) => getKv<unknown>(key, undefined),
  set: (key, value) => setKv(key, value),
}

/** Everything runAi needs from outside, so tests can replace the network, the clock and the storage. */
export interface RunDeps extends AdapterDeps {
  getSettings: () => Promise<Settings>
  adapters: Record<AiProviderId, AiAdapter>
}

/** Seconds a single request may take before it is abandoned. Photo estimates with a long answer need most of a minute on a slow day. */
const TIMEOUT_MS = 60_000
/** The longest per-minute rate limit worth sitting out, in seconds. */
const MAX_WAIT_SEC = 20

function defaultDeps(): RunDeps {
  return {
    // Wrapped, not passed bare: browsers reject window.fetch called as a method of another object.
    fetch: (input, init) => globalThis.fetch(input, init),
    now: () => Date.now(),
    memory: kvMemory,
    timeoutMs: TIMEOUT_MS,
    getSettings,
    adapters: ADAPTERS,
  }
}

function hasWhatItNeeds(id: AiProviderId, config: AiProviderSettings | undefined): boolean {
  if (!config || typeof config.apiKey !== 'string' || !config.apiKey.trim()) return false
  if (id === 'custom') return Boolean(config.baseUrl?.trim()) && Boolean(config.model?.trim())
  return true
}

/** Providers that have what they need (a key; for custom also a base URL and a model), in the person's order. */
export function configuredProviders(settings: Settings): AiProviderId[] {
  const order = Array.isArray(settings.ai?.order) ? settings.ai.order : []
  return [...new Set(order)].filter((id) => hasWhatItNeeds(id, settings.ai.providers?.[id]))
}

/** True when at least one provider is ready to use. False while settings are still loading. */
export function isAiConfigured(settings: Settings | undefined): boolean {
  return settings !== undefined && configuredProviders(settings).length > 0
}

/** Live answer to "can photo estimates run?". Undefined while settings load. */
export function useAiConfigured(): boolean | undefined {
  const settings = useSettings()
  return settings === undefined ? undefined : isAiConfigured(settings)
}

function toAiError(error: unknown, provider: AiProviderId): AiError {
  return isAiError(error) ? error : new AiError('bad-response', 'Something went wrong reading the answer.', { provider })
}

/**
 * Run a request through the person's providers in their order, falling to the
 * next when one fails. Rejects with an AiError: 'no-key' when nothing is set
 * up, at once on 'aborted' and on 'blocked' (refused content is not shopped
 * around), otherwise with the most useful failure seen.
 */
export async function runAi(request: AiRequest, overrides: Partial<RunDeps> = {}): Promise<AiReply> {
  const deps: RunDeps = { ...defaultDeps(), ...overrides }
  if (request.signal?.aborted) throw new AiError('aborted', 'Cancelled.')
  const settings = await deps.getSettings()
  const ids = configuredProviders(settings)
  if (ids.length === 0) throw new AiError('no-key', 'No AI provider has a key yet.')

  // With a second provider to fall back on, an adapter should not sit out a rate limit; the wait happens here instead.
  const several = ids.length > 1
  const maxWaitSec = deps.maxWaitSec ?? MAX_WAIT_SEC
  const adapterDeps: AdapterDeps = several ? { ...deps, maxWaitSec: 0 } : deps
  const pause = deps.sleep ?? sleep

  for (let pass = 0; pass < 2; pass++) {
    let failure: AiError | undefined
    let soonest: AiError | undefined
    for (const id of ids) {
      try {
        return await deps.adapters[id].run(settings.ai.providers[id], request, adapterDeps)
      } catch (error) {
        const aiError = toAiError(error, id)
        if (aiError.kind === 'aborted' || aiError.kind === 'blocked') throw aiError
        if (aiError.kind === 'rate-limit' && (!soonest || (aiError.retryAfterSec ?? 60) < (soonest.retryAfterSec ?? 60))) soonest = aiError
        failure = worse(failure, aiError)
      }
    }
    if (failure?.kind === 'rate-limit' && soonest) failure = soonest
    const waitSec = failure?.kind === 'rate-limit' ? (failure.retryAfterSec ?? 60) : Number.POSITIVE_INFINITY
    if (pass === 0 && several && maxWaitSec > 0 && waitSec <= maxWaitSec) {
      await pause((waitSec + 1) * 1000, request.signal)
      continue
    }
    throw failure ?? new AiError('unavailable', 'No provider answered.')
  }
  throw new AiError('unavailable', 'No provider answered.')
}

const TEST_REQUEST: Omit<AiRequest, 'signal'> = {
  task: 'test',
  weight: 'light',
  system: 'This is a connection test. Answer with the JSON object {"ok": true}.',
  text: 'Reply with {"ok": true}.',
  images: [],
  schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  schemaName: 'connection_test',
  // Small, but with room for models that think before they answer.
  maxOutputTokens: 512,
  detail: 'medium',
}

function providerName(id: AiProviderId | undefined): string {
  if (id === 'custom') return 'The service'
  return id ? PROVIDER_INFO[id].name : 'The AI service'
}

function testFailureSentence(id: AiProviderId, error: AiError): string {
  const name = providerName(id)
  switch (error.kind) {
    case 'bad-key':
      return error.status === 404 ? 'OpenRouter is blocking its free models for this account until you allow free endpoints in its privacy settings.' : `${name} did not accept this key.`
    case 'needs-verification':
      return 'Google wants this account verified in AI Studio before the free plan works.'
    case 'rate-limit':
      return `The key works, but ${name === 'The service' ? 'the service' : name} is limiting requests right now, so try again in a minute.`
    case 'quota':
      return `The key works, but today's free allowance at ${name === 'The service' ? 'this service' : name} is already used up.`
    case 'network':
      return id === 'custom'
        ? 'The address could not be reached from this browser, so check the base URL and that the service allows requests from web pages (CORS).'
        : `${name} could not be reached, so check your connection and try again.`
    case 'blocked':
      return `${name} declined the test request.`
    case 'bad-response':
      return 'The key works, but the model\'s answer could not be read, so choose a different model.'
    case 'no-key':
      return id === 'custom' ? 'Enter the base URL, a model name and the key first.' : 'Paste a key first.'
    case 'aborted':
      return 'The test was cancelled.'
    case 'unavailable':
      return error.status === 404 || error.status === 400
        ? `${name} answered, but the model was not accepted, so check the model name.`
        : `${name} is not answering right now, so try again in a minute.`
  }
}

/**
 * Check one provider's settings by sending one tiny text-only request through
 * its adapter. Never rejects: the result says in one sentence what happened.
 */
export async function testProvider(id: AiProviderId, config: AiProviderSettings, overrides: Partial<RunDeps> = {}): Promise<ProviderTest> {
  const deps: RunDeps = { ...defaultDeps(), ...overrides, maxWaitSec: 0 }
  const adapter = deps.adapters[id]
  if (!hasWhatItNeeds(id, config)) return { ok: false, message: testFailureSentence(id, new AiError('no-key', 'Not set up.', { provider: id })) }
  const listModels = async (): Promise<string[] | undefined> => {
    try {
      const models = await adapter.listModels(config, deps)
      return models.length > 0 ? models : undefined
    } catch {
      return undefined
    }
  }
  try {
    const reply = await adapter.run(config, { ...TEST_REQUEST }, deps)
    const models = await listModels()
    return { ok: true, model: reply.model, ...(models ? { models } : {}), message: `${providerName(id)} answered with ${reply.model}.` }
  } catch (error) {
    const aiError = toAiError(error, id)
    // When the key itself is fine, the list of models helps the person pick one that works.
    const keyIsFine = aiError.kind === 'unavailable' || aiError.kind === 'bad-response' || aiError.kind === 'quota' || aiError.kind === 'rate-limit'
    const models = keyIsFine ? await listModels() : undefined
    return { ok: false, ...(models ? { models } : {}), message: testFailureSentence(id, aiError) }
  }
}

function waitPhrase(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.ceil(seconds))} seconds`
  if (seconds < 5400) return `about ${Math.round(seconds / 60)} minutes`
  return `about ${Math.round(seconds / 3600)} hours`
}

/**
 * Plain words for a failure: what happened and what to do next. Covers every
 * AiError kind, and anything else that might be thrown.
 */
export function describeAiError(error: unknown): AiErrorDescription {
  if (!isAiError(error)) {
    return { title: 'Something went wrong', body: 'An unexpected problem stopped this. Try again.', action: { label: 'Try again', kind: 'retry' } }
  }
  const name = providerName(error.provider)
  const settingsAction = { label: 'Open Settings', kind: 'open-ai-settings' } as const
  const retryAction = { label: 'Try again', kind: 'retry' } as const
  const wait = error.retryAfterSec !== undefined && Number.isFinite(error.retryAfterSec) && error.retryAfterSec > 0 ? error.retryAfterSec : undefined

  switch (error.kind) {
    case 'no-key':
      return {
        title: 'Add a free key to use photo estimates',
        body: 'Estimates are made by an AI service that you connect with your own free key. Setting one up in Settings takes about a minute.',
        action: settingsAction,
      }
    case 'bad-key':
      if (error.provider === 'openrouter' && error.status === 404) {
        return {
          title: 'OpenRouter is blocking its free models',
          body: 'Your OpenRouter privacy settings exclude free models. Allow free endpoints at openrouter.ai/settings/privacy, then try again.',
          action: retryAction,
        }
      }
      return {
        title: 'The key was not accepted',
        body: `${name} turned the key down. Check that it was pasted whole in Settings, or create a new one.`,
        action: settingsAction,
      }
    case 'needs-verification':
      return {
        title: 'Google wants to verify your account',
        body: 'The free plan will not work until the account is verified. Open Google AI Studio, follow its prompt, then try again.',
        action: retryAction,
      }
    case 'rate-limit': {
      const seconds = Math.max(1, Math.ceil(wait ?? 60))
      return {
        title: 'Too many requests right now',
        body: `The free plan allows a few each minute. Try again in ${waitPhrase(seconds)}.`,
        action: retryAction,
        retryAfterSec: seconds,
      }
    }
    case 'quota': {
      if (error.status === 402) {
        return {
          title: 'No credit left',
          body: `${name} says this account has no credit for this request. Add credit there, or add a second provider in Settings.`,
          action: settingsAction,
        }
      }
      const reset =
        error.provider === 'gemini'
          ? `It resets at midnight Pacific time${wait ? `, in ${waitPhrase(wait)}` : ''}.`
          : wait
            ? `It resets in ${waitPhrase(wait)}.`
            : 'It resets within a day.'
      return {
        title: "Today's free allowance is used up",
        body: `${name} has no free requests left for today. ${reset} To keep going now, add a second provider in Settings.`,
        action: settingsAction,
      }
    }
    case 'network':
      return {
        title: 'No connection to the service',
        body: "You're offline, or the service could not be reached. Your photo is kept; try again when you're back online.",
        action: retryAction,
      }
    case 'blocked':
      return {
        title: 'The service declined this one',
        body: `${name} refused the request under its content rules, so there is no estimate. Try a different photo, or enter it by hand.`,
      }
    case 'bad-response':
      return {
        title: 'The answer could not be read',
        body: 'The reply came back garbled or cut off. Trying again usually works.',
        action: retryAction,
      }
    case 'unavailable':
      if (error.provider === 'gemini' && error.status === 400 && /location|region|country/i.test(error.message)) {
        return {
          title: 'Not available where you are',
          body: "Google's free plan is not offered in your region. Add a different provider in Settings.",
          action: settingsAction,
        }
      }
      return {
        title: 'The service is not answering',
        body: `${name} is having trouble right now. Try again in a minute, or add a second provider in Settings.`,
        action: retryAction,
      }
    case 'aborted':
      return { title: 'Cancelled', body: 'The request was cancelled.' }
  }
}
