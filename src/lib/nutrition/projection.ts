import { addDays, isISODate } from '../dates'
import type { GoalType, ISODate, Profile } from '../types'

export type GoalStatus = 'reached' | 'ahead' | 'on-track' | 'behind' | 'stalled' | 'wrong-way' | 'no-data'

export interface ProjectionInput {
  goal: GoalType
  /** Weight when the goal was set. */
  startKg: number
  /** Current trend weight (not the last raw weigh-in). */
  currentKg: number
  targetKg?: number
  /** Planned pace in kg per week, 0 or more, after the app's safety limits. */
  plannedWeeklyKg: number
  /** Measured pace in kg per week, signed (negative means losing); null until it is known well enough to compare with the plan. */
  actualWeeklyKg: number | null
  today: ISODate
}

export interface Projection {
  /** Kilograms still to go to the target, 0 or more. For a maintenance goal: how far the trend is from the starting weight. */
  remainingKg: number
  /** Progress from start to target, 0 to 1. For a maintenance goal: 1 while on track, else 0. */
  doneFraction: number
  /** Day the target is reached at the planned pace. */
  plannedDate: ISODate | null
  /** Day the target is reached at the measured pace; null when not moving toward it or there is no pace yet. */
  projectedDate: ISODate | null
  status: GoalStatus
  weeksLeftPlanned: number | null
  weeksLeftProjected: number | null
}

/** Within this distance of the target the goal counts as reached: it would show as "0.0 kg to go". */
export const REACHED_TOLERANCE_KG = 0.05
/** A pace under this many kg per week is indistinguishable from standing still. */
export const STALL_RATE_KG_PER_WEEK = 0.1
/** "On track" means the measured pace is within this fraction of the planned pace. */
export const ON_TRACK_TOLERANCE = 0.3
/** A maintenance goal is on track within this fraction of the starting weight. */
export const MAINTAIN_BAND_FRACTION = 0.01
/** Dates further away than this are not projected; they would be guesses. */
export const MAX_PROJECTION_WEEKS = 260

const EPS = 1e-9

const usableWeight = (kg: number | undefined): kg is number => typeof kg === 'number' && Number.isFinite(kg) && kg > 0

/**
 * The weight a maintenance goal holds: the target stored with the goal (setup
 * and goal settings store the weight of the day the goal became "maintain"),
 * else the starting weight. Someone who switches to maintain after reaching a
 * goal keeps their new weight, not the one they started from.
 */
export function keptWeightKg(profile: Pick<Profile, 'startWeightKg' | 'targetWeightKg'>): number {
  return usableWeight(profile.targetWeightKg) ? profile.targetWeightKg : profile.startWeightKg
}

function eta(remainingKg: number, rateKgPerWeek: number, today: ISODate): { weeks: number; date: ISODate } | null {
  if (!(rateKgPerWeek > 0) || !isISODate(today)) return null
  const weeks = remainingKg / rateKgPerWeek
  if (!Number.isFinite(weeks) || weeks > MAX_PROJECTION_WEEKS) return null
  return { weeks, date: addDays(today, Math.ceil(weeks * 7 - EPS)) }
}

const NOTHING = { plannedDate: null, projectedDate: null, weeksLeftPlanned: null, weeksLeftProjected: null } as const

/**
 * Where the goal stands and when it will be reached, at the planned pace and
 * at the pace actually measured from the weight trend.
 *
 * Status, for a goal to lose or gain (first rule that matches):
 * - reached: there is a target and the trend is at it, past it, or within 0.05 kg of it;
 * - no-data: there is no measured pace yet;
 * - wrong-way: moving away from the goal at 0.1 kg per week or more;
 * - on-track: there is a planned pace and the pace toward the goal is within 30% of it (0.7x to 1.3x, inclusive);
 * - stalled: the absolute pace is under 0.1 kg per week;
 * - on-track: moving toward the goal and no pace was planned to compare with;
 * - ahead: the pace toward the goal is more than 1.3x the plan;
 * - behind: the pace toward the goal is under 0.7x the plan.
 * Being ahead is not always good news: the coach warns separately when weight
 * is coming off faster than is safe.
 *
 * For a maintenance goal the status comes from the distance to the starting
 * weight: on-track within 1% of it; beyond that, behind when the trend is
 * heading back toward it at 0.1 kg per week or more, no-data while there is no
 * measured pace to tell the direction, otherwise wrong-way.
 *
 * Dates are rounded up to whole days and left null beyond five years.
 * Without usable weights everything is empty and the status is no-data.
 */
export function projectGoal(input: ProjectionInput): Projection {
  const { goal, startKg, currentKg, today } = input
  if (!usableWeight(startKg) || !usableWeight(currentKg)) {
    return { remainingKg: 0, doneFraction: 0, status: 'no-data', ...NOTHING }
  }
  const actual = typeof input.actualWeeklyKg === 'number' && Number.isFinite(input.actualWeeklyKg) ? input.actualWeeklyKg : null

  if (goal === 'maintain') {
    const drift = currentKg - startKg
    const onTrack = Math.abs(drift) <= startKg * MAINTAIN_BAND_FRACTION + EPS
    // Heading back means moving against the drift.
    const returning = actual !== null && -Math.sign(drift) * actual >= STALL_RATE_KG_PER_WEEK - EPS
    const status: GoalStatus = onTrack ? 'on-track' : returning ? 'behind' : actual === null ? 'no-data' : 'wrong-way'
    return { remainingKg: Math.abs(drift), doneFraction: onTrack ? 1 : 0, status, ...NOTHING }
  }

  // +1 when the goal is to gain, -1 when it is to lose; "toward" quantities are positive in the goal's direction.
  const dir = goal === 'gain' ? 1 : -1
  const planned = Number.isFinite(input.plannedWeeklyKg) && input.plannedWeeklyKg > 0 ? input.plannedWeeklyKg : 0
  const toward = actual === null ? null : dir * actual
  const target = usableWeight(input.targetKg) ? input.targetKg : null

  const distance = target === null ? 0 : dir * (target - currentKg)
  const reached = target !== null && distance < REACHED_TOLERANCE_KG
  const remainingKg = reached ? 0 : Math.max(0, distance)

  let doneFraction = 0
  if (reached) {
    doneFraction = 1
  } else if (target !== null) {
    const total = dir * (target - startKg)
    doneFraction = total > 0 ? Math.min(1, Math.max(0, (dir * (currentKg - startKg)) / total)) : 0
  }

  let status: GoalStatus
  if (reached) status = 'reached'
  else if (toward === null) status = 'no-data'
  else if (toward <= -STALL_RATE_KG_PER_WEEK + EPS) status = 'wrong-way'
  else if (planned > 0 && toward >= planned * (1 - ON_TRACK_TOLERANCE) - EPS && toward <= planned * (1 + ON_TRACK_TOLERANCE) + EPS) status = 'on-track'
  else if (Math.abs(toward) < STALL_RATE_KG_PER_WEEK - EPS) status = 'stalled'
  else if (planned <= 0) status = 'on-track'
  else status = toward > planned ? 'ahead' : 'behind'

  if (reached || target === null) return { remainingKg, doneFraction, status, ...NOTHING }

  const plannedEta = eta(remainingKg, planned, today)
  const moving = status === 'ahead' || status === 'on-track' || status === 'behind'
  const projectedEta = moving && toward !== null ? eta(remainingKg, toward, today) : null
  return {
    remainingKg,
    doneFraction,
    status,
    plannedDate: plannedEta?.date ?? null,
    projectedDate: projectedEta?.date ?? null,
    weeksLeftPlanned: plannedEta?.weeks ?? null,
    weeksLeftProjected: projectedEta?.weeks ?? null,
  }
}
