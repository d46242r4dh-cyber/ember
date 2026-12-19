import type { AiLogEntry } from '@/ai'
import { setKv, updateAiProvider, updateProfile, updateSettings } from '@/lib/settings'
import type { AiProviderId, AiProviderSettings } from '@/lib/types'
import { checkRecordKey, keyTag, type CheckRecord } from './AiSection'

/**
 * Development-only states for the Settings pages, written into the local
 * database so the pages can be looked at as they are with keys, check results
 * and an older backup, none of which exist in a fresh browser:
 *
 *   #/settings/ai?fixture=ai-ready
 *   #/settings/ai?fixture=ai-log      a described meal that met four busy models, then one that worked
 *
 * This module is loaded only when import.meta.env.DEV is true (see
 * SettingsScreen), so it is not part of a production build. The keys below are
 * made up.
 */

async function provider(id: AiProviderId, config: AiProviderSettings, check?: Pick<CheckRecord, 'ok' | 'message' | 'models'>): Promise<void> {
  await updateAiProvider(id, config)
  if (check) {
    const record: CheckRecord = { ...check, at: Date.now() - 26 * 60_000, keyTag: keyTag(config), forModel: config.model }
    await setKv(checkRecordKey(id), record)
  }
}

/** One request in the request log, `secondsAgo` before now: a busy answer from gemini-3.8-flash unless told otherwise. */
function logged(secondsAgo: number, extra: Partial<AiLogEntry> = {}): AiLogEntry {
  return {
    at: Date.now() - secondsAgo * 1000,
    task: 'meal-text',
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    variant: 'legacy',
    status: 503,
    failure: null,
    ms: 8000,
    outcome: 'busy',
    reason: 'The model is overloaded. Please try again later.',
    ...extra,
  }
}

const FIXTURES: Record<string, () => Promise<void>> = {
  'ai-ready': async () => {
    await provider(
      'gemini',
      { apiKey: 'AIzaSyD-example-key-0000000000000000000', model: '' },
      { ok: true, message: 'Google Gemini answered with gemini-2.5-flash.', models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'] },
    )
    await provider('groq', { apiKey: 'gsk_example0000000000000000', model: '' }, { ok: false, message: "The key works, but today's free allowance at Groq is already used up." })
    await provider('custom', { apiKey: 'sk-example', model: '', baseUrl: '' })
  },
  'ai-open': async () => {
    await provider('gemini', { apiKey: 'AIzaSyD-example-key-0000000000000000000', model: 'gemini-2.5-flash' }, { ok: true, message: 'Google Gemini answered with gemini-2.5-flash.', models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'] })
  },
  'ai-log': async () => {
    await provider('gemini', { apiKey: 'AIzaSyD-example-key-0000000000000000000', model: '' }, { ok: true, message: 'Google Gemini answered with gemini-3.5-flash-lite.' })
    // Oldest first, as the log is kept.
    await setKv('ai:log', [
      logged(26 * 3600, { task: 'meal-photo', status: 200, ms: 6400, outcome: 'answered', reason: '' }),
      logged(130, { model: '', variant: 'list', status: 200, ms: 420, outcome: 'answered', reason: '' }),
      logged(129, { ms: 8012 }),
      logged(121, { model: 'gemini-4-hydrogen', ms: 8034 }),
      logged(113, { model: 'gemini-3.6-flash', status: null, failure: 'timeout', ms: 9800, outcome: 'timed out', reason: 'No answer within 10 seconds.' }),
      logged(103, { model: 'gemini-3.5-flash-lite', ms: 8020 }),
      logged(40, { model: 'gemini-3.1-flash-lite', status: 200, ms: 3120, outcome: 'answered', reason: '' }),
    ] satisfies AiLogEntry[])
  },
  'backup-old': async () => {
    await updateSettings({ lastBackupAt: Date.now() - 9 * 86_400_000 })
  },
  'by-hand': async () => {
    await updateProfile({ calorieTargetOverride: 1400, macroOverride: { proteinG: 150, carbsG: 120, fatG: 45 } })
  },
  'floor': async () => {
    await updateProfile({ sex: 'female', birthYear: 1966, heightCm: 155, startWeightKg: 58, activity: 'sedentary', weeklyRateKg: 0.75, targetWeightKg: 52 })
  },
}

export async function applySettingsFixture(name: string): Promise<void> {
  if (!import.meta.env.DEV) return
  await FIXTURES[name]?.()
}
