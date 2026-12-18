import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db'
import { getSettings } from '../settings'
import type { Profile } from '../types'
import { computeTargets, type Targets } from './targets'

export interface TargetsState {
  profile: Profile
  /** Weight the targets were sized for: the latest weigh-in, or the starting weight. */
  weightKg: number
  targets: Targets
}

/**
 * Current weight and daily targets for the person, recomputed whenever the
 * profile, weigh-ins or settings change. `undefined` while loading, `null`
 * when there is no profile yet.
 */
export async function loadTargets(now: number = Date.now()): Promise<TargetsState | null> {
  const profile = await db.profile.get('me')
  if (!profile) return null
  const last = await db.weights.orderBy('time').last()
  const weightKg = last?.kg ?? profile.startWeightKg
  const settings = await getSettings()
  const measuredTdee = settings.adaptiveTargets ? await loadMeasuredTdee(now) : null
  return { profile, weightKg, targets: computeTargets(profile, weightKg, { measuredTdee, now }) }
}

/**
 * Expenditure measured from intake and weight trend, when there is enough data.
 * Replaced by the adaptive module; until then the formula estimate is used.
 */
async function loadMeasuredTdee(_now: number): Promise<number | null> {
  return null
}

export function useTargets(): TargetsState | null | undefined {
  return useLiveQuery(() => loadTargets(), [])
}
