import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db'
import { addDays, diffDays, todayISO } from '../dates'
import { dayTotals } from '../queries'
import { getSettings } from '../settings'
import type { ISODate } from '../types'
import { loadTdeeEstimate, type TdeeEstimate } from './adaptive'
import { buildInsights, insightDays, lossOverLimit, type Insight, type InsightInput, type LossOverLimit } from './insights'
import { confidentPaceKg, estimatePace, type Pace } from './pace'
import { keptWeightKg, projectGoal, type Projection } from './projection'
import { loggingStreak, weighInStreak, type Streak } from './streaks'
import type { Targets } from './targets'
import { dailyWeights, latestTrendKg, weightTrend, type TrendPoint } from './trend'
import { loadTargets } from './useTargets'

/** Everything the coach worked out, for the screens that show it. */
export interface CoachState {
  insights: Insight[]
  targets: Targets
  /** Daily weight trend from the first weigh-in to today. */
  trend: TrendPoint[]
  /** The measured pace, kg per week, once it is confident enough to compare with the plan; null until then. */
  weeklyRateKg: number | null
  /** The pace with its uncertainty, and why it is not confident yet when it is not. */
  pace: Pace
  /**
   * The figures of the "too fast" warning when it applies, else null. Set
   * whether or not the warning is among the insights shown, so the goal card
   * can say the same.
   */
  tooFast: LossOverLimit | null
  projection: Projection
  tdeeEstimate: TdeeEstimate | null
  loggingStreak: Streak
  weighInStreak: Streak
  /** What buildInsights was given, for anyone who wants to run single rules. */
  input: InsightInput
}

/**
 * Reads the person's data and runs the whole coach: trend, pace, projection,
 * measured expenditure, streaks and the insights to show. Null when there is
 * no profile yet. "Last 7 days" of workouts means today and the six days before.
 * The projection's status and measured date use the pace only once it is
 * confident; before that the status is no-data and the plan's date stands.
 * The "too fast" warning may come before that, for a loss well over the limit
 * (see isPaceOverLossLimit); tooFast carries its figures to the goal card.
 */
export async function loadCoach(now: number = Date.now(), limit = 3): Promise<CoachState | null> {
  const state = await loadTargets(now)
  if (!state) return null
  const { profile, targets } = state
  const settings = await getSettings()
  const today = todayISO(now)

  const weights = await db.weights.toArray()
  const trend = weightTrend(weights, { until: today })
  // Status and goal date use the pace only once it is confident; the "too fast" warning may use it earlier (see pace.ts).
  const pace = estimatePace(weights, today)
  const rate = confidentPaceKg(pace)
  const weighInDays = dailyWeights(weights).map((d) => d.date).filter((d) => d <= today)
  const lastWeighIn = weighInDays[weighInDays.length - 1]

  const meals = await db.meals.where('date').between(addDays(today, -14), today, true, true).toArray()
  const mealDays = (await db.meals.orderBy('date').uniqueKeys()) as ISODate[]
  const tdeeEstimate = await loadTdeeEstimate(now)

  const workoutsLast7Days = await db.workouts.where('date').between(addDays(today, -6), today, true, true).count()
  const lastWorkout = await db.workouts.where('date').belowOrEqual(today).last()
  const health = await db.dailyHealth.get(today)
  const hasBand = (await db.devices.count()) > 0

  const projection = projectGoal({
    goal: profile.goal,
    // For a maintenance goal the projection measures the distance from the weight being kept.
    startKg: profile.goal === 'maintain' ? keptWeightKg(profile) : profile.startWeightKg,
    currentKg: latestTrendKg(trend) ?? state.weightKg,
    ...(profile.targetWeightKg !== undefined ? { targetKg: profile.targetWeightKg } : {}),
    // The pace the plan actually delivers, after the rate limits and the calorie floor.
    plannedWeeklyKg: Math.abs(targets.expectedWeeklyChangeKg),
    actualWeeklyKg: rate,
    today,
  })
  const streak = loggingStreak(mealDays, today)

  const input: InsightInput = {
    today,
    hourNow: new Date(now).getHours(),
    profile,
    targets,
    todayTotals: dayTotals(meals.filter((m) => m.date === today)),
    recentDays: insightDays(meals, addDays(today, -14), addDays(today, -1), targets.bmr),
    trend,
    weeklyRateKg: rate,
    pace,
    projection,
    tdeeEstimate,
    adaptiveTargets: settings.adaptiveTargets,
    lastWeighInDaysAgo: lastWeighIn ? diffDays(lastWeighIn, today) : null,
    workoutsLast7Days,
    lastWorkoutDaysAgo: lastWorkout ? Math.max(0, diffDays(lastWorkout.date, today)) : null,
    readiness: health?.readiness ?? null,
    sleepMinLastNight: health?.sleepMin ?? null,
    streak,
    hasBand,
  }
  return {
    insights: buildInsights(input, limit),
    targets,
    trend,
    weeklyRateKg: rate,
    pace,
    tooFast: lossOverLimit(input),
    projection,
    tdeeEstimate,
    loggingStreak: streak,
    weighInStreak: weighInStreak(weighInDays, today),
    input,
  }
}

/**
 * Live coach state, recomputed whenever the data it reads changes. `undefined`
 * while loading, `null` when there is no profile yet. The clock is read when
 * the query runs, so time-of-day nudges refresh with the next change or mount.
 */
export function useCoach(limit = 3): CoachState | null | undefined {
  return useLiveQuery(() => loadCoach(Date.now(), limit), [limit])
}
