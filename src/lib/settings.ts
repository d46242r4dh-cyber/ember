import { useLiveQuery } from 'dexie-react-hooks'
import { db } from './db'
import { DEFAULT_SETTINGS, type AiProviderId, type AiSettings, type Profile, type Settings } from './types'

const SETTINGS_KEY = 'settings'

const AI_PROVIDER_IDS: readonly AiProviderId[] = ['gemini', 'groq', 'openrouter', 'custom']

function mergeAi(stored: unknown): AiSettings {
  const a = (stored && typeof stored === 'object' ? stored : {}) as Partial<AiSettings>
  const providers = {} as AiSettings['providers']
  for (const id of AI_PROVIDER_IDS) {
    providers[id] = { ...DEFAULT_SETTINGS.ai.providers[id], ...(a.providers?.[id] ?? {}) }
  }
  const known = Array.isArray(a.order) ? a.order.filter((id): id is AiProviderId => AI_PROVIDER_IDS.includes(id)) : []
  const order = [...new Set([...known, ...DEFAULT_SETTINGS.ai.order])]
  return { order, providers }
}

function mergeSettings(stored: unknown): Settings {
  const s = (stored && typeof stored === 'object' ? stored : {}) as Partial<Settings>
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    ai: mergeAi(s.ai),
  }
}

export async function getSettings(): Promise<Settings> {
  const row = await db.kv.get(SETTINGS_KEY)
  return mergeSettings(row?.value)
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  return db.transaction('rw', db.kv, async () => {
    const current = await getSettings()
    const next = mergeSettings({ ...current, ...patch })
    await db.kv.put({ key: SETTINGS_KEY, value: next })
    return next
  })
}

/** Change one AI provider's key, model or base URL without touching the others. */
export async function updateAiProvider(id: AiProviderId, patch: Partial<AiSettings['providers'][AiProviderId]>): Promise<Settings> {
  return db.transaction('rw', db.kv, async () => {
    const current = await getSettings()
    const providers = { ...current.ai.providers, [id]: { ...current.ai.providers[id], ...patch } }
    const next = mergeSettings({ ...current, ai: { ...current.ai, providers } })
    await db.kv.put({ key: SETTINGS_KEY, value: next })
    return next
  })
}

/** Live settings. `undefined` while the first read is in flight. */
export function useSettings(): Settings | undefined {
  return useLiveQuery(() => getSettings(), [])
}

/** Time (ms) before which the backup reminder on Today stays quiet. */
export const BACKUP_REMIND_KEY = 'backup:remindAfter'

export async function getKv<T>(key: string, fallback: T): Promise<T> {
  const row = await db.kv.get(key)
  return row === undefined ? fallback : (row.value as T)
}

export async function setKv<T>(key: string, value: T): Promise<void> {
  await db.kv.put({ key, value })
}

export function useKv<T>(key: string, fallback: T): T | undefined {
  return useLiveQuery(() => getKv(key, fallback), [key])
}

// ---------------------------------------------------------------- profile

export async function getProfile(): Promise<Profile | undefined> {
  return db.profile.get('me')
}

export async function saveProfile(profile: Omit<Profile, 'id' | 'createdAt' | 'updatedAt'> & Partial<Pick<Profile, 'createdAt'>>): Promise<Profile> {
  const now = Date.now()
  const existing = await db.profile.get('me')
  const next: Profile = {
    ...profile,
    id: 'me',
    createdAt: existing?.createdAt ?? profile.createdAt ?? now,
    updatedAt: now,
  }
  await db.profile.put(next)
  return next
}

export async function updateProfile(patch: Partial<Omit<Profile, 'id' | 'createdAt'>>): Promise<Profile | undefined> {
  return db.transaction('rw', db.profile, async () => {
    const existing = await db.profile.get('me')
    if (!existing) return undefined
    const next: Profile = { ...existing, ...patch, id: 'me', updatedAt: Date.now() }
    await db.profile.put(next)
    return next
  })
}

/**
 * Live profile. `undefined` while loading, `null` when the person hasn't set one up yet.
 */
export function useProfile(): Profile | null | undefined {
  return useLiveQuery(async () => (await db.profile.get('me')) ?? null, [])
}
