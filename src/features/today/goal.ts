import type { GoalType } from '@/lib/types'

/**
 * How far the weight on the Today tile still is from the goal, kg, 0 or more.
 * It follows the goal's direction: someone already under a goal to lose (or
 * over a goal to gain) has nothing left to go. For a weight being kept it is
 * the distance either way.
 */
export function kgToGo(goal: GoalType, currentKg: number, goalKg: number): number {
  if (goal === 'lose') return Math.max(0, currentKg - goalKg)
  if (goal === 'gain') return Math.max(0, goalKg - currentKg)
  return Math.abs(currentKg - goalKg)
}
