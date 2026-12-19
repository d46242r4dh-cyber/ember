import type { ProviderTest } from '@/ai'
import { lbToKg } from '@/lib/units'
import type { SetupDraft } from './plan'

/**
 * Development-only starting points for setup, so every step can be looked at
 * without typing through the ones before it:
 *
 *   #/?step=goal&fixture=filled
 *
 * Returns null in a production build, where the data below is dropped.
 */

export type StepId = 'welcome' | 'about' | 'activity' | 'goal' | 'plan' | 'ai' | 'done'

export const STEP_ORDER: readonly StepId[] = ['welcome', 'about', 'activity', 'goal', 'plan', 'ai', 'done']

export interface OnboardingFixture {
  step: StepId
  draft?: SetupDraft
  key?: string
  check?: ProviderTest
  /** Show the step as it looks after Continue was pressed with answers missing. */
  showErrors?: boolean
}

const FILLED: SetupDraft = { units: 'metric', sex: 'male', birthYear: 1996, heightCm: 178, weightKg: 86, activity: 'moderate', goal: 'lose', targetWeightKg: 79, pace: 'steady' }

const DRAFTS: Record<string, SetupDraft> = {
  filled: FILLED,
  imperial: { ...FILLED, units: 'imperial', heightCm: 177.8, weightKg: lbToKg(189.6), targetWeightKg: lbToKg(175) },
  floor: { units: 'metric', sex: 'female', birthYear: 1966, heightCm: 155, weightKg: 58, activity: 'sedentary', goal: 'lose', targetWeightKg: 52, pace: 'faster' },
  'max-rate': { ...FILLED, weightKg: 62, targetWeightKg: 58, activity: 'very_active', pace: 'faster' },
  gain: { ...FILLED, weightKg: 64, goal: 'gain', targetWeightKg: 70, pace: 'steady' },
  maintain: { ...FILLED, goal: 'maintain', targetWeightKg: null },
  'no-goal': { ...FILLED, goal: null, targetWeightKg: null },
  low: { ...FILLED, targetWeightKg: 55 },
}

const CHECKS: Record<string, { key: string; check: ProviderTest }> = {
  'key-ok': { key: 'AIzaSyD-example-key-0000000000000000000', check: { ok: true, model: 'gemini-2.5-flash', models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'], message: 'Google Gemini answered with gemini-2.5-flash.' } },
  'key-bad': { key: 'AIzaSyD-example-key-0000000000000000000', check: { ok: false, message: 'Google Gemini did not accept this key.' } },
}

export function onboardingFixture(query: URLSearchParams): OnboardingFixture | null {
  if (!import.meta.env.DEV) return null
  const step = query.get('step') as StepId | null
  const name = query.get('fixture') ?? ''
  if (!step && !name) return null
  const ai = CHECKS[name]
  return {
    step: step && STEP_ORDER.includes(step) ? step : 'welcome',
    draft: DRAFTS[name] ?? (ai ? FILLED : undefined),
    ...(ai ?? {}),
    ...(query.get('errors') ? { showErrors: true } : {}),
  }
}
