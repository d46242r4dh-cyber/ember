import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db'
import { getSettings } from '../settings'
import type { Profile } from '../types'
import { loadMeasuredTdee } from './adaptive'
import { computeTargets, type Targets } from './targets'

export interface TargetsState {
  profile: Profile
  /** Weight the targets were sized for: the latest weigh-in, or the starting weight. */
  weightKg: number
  targets: Targets
}

/**
 * Current weight and daily targets for the person; null when there is no
 * profile yet. With adaptive targets on, the plan uses the expenditure measured
 * from logged meals and the weight trend (blended with the formula, see
 * adaptive.ts) as soon as there is enough data.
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
 * Live targets, recomputed whenever the profile, weigh-ins, meals or settings
 * change. `undefined` while loading, `null` when there is no profile yet.
 */
export function useTargets(): TargetsState | null | undefined {
  return useLiveQuery(() => loadTargets(), [])
}
