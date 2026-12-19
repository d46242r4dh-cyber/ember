import { addDays, diffDays, formatDuration, formatMonthDay, isISODate, toISODate } from '../dates'
import type { ISODate, Nutrients, Profile, UnitSystem } from '../types'
import { formatKcal, formatNumber, formatWeight } from '../units'
import type { TdeeEstimate } from './adaptive'
import { completeDayMinKcal, isCompleteDay, type LoggedDay } from './fullDay'
import { isPaceOverLossLimit, type Pace } from './pace'
import { keptWeightKg, STALL_RATE_KG_PER_WEEK, type Projection } from './projection'
import type { Streak } from './streaks'
import { ACTIVITY_FACTOR, KCAL_FLOOR, KCAL_PER_KG, MAX_GAIN_FRACTION_PER_WEEK, MAX_LOSS_FRACTION_PER_WEEK, type Targets } from './targets'
import { latestTrendKg, MIN_WEIGH_INS_FOR_RATE, type TrendPoint } from './trend'

export type InsightTone = 'good' | 'info' | 'warn'
export type InsightActionKind = 'log-meal' | 'log-weight' | 'start-workout' | 'open-progress' | 'open-targets' | 'connect-band' | 'open-recover'

export interface Insight {
  /** Stable per rule, so the UI can key, dismiss or snooze it. */
  id: string
  tone: InsightTone
  /** 48 characters or fewer, sentence case, states the point. */
  title: string
  /** One or two plain sentences with the actual numbers. */
  body: string
  action?: { label: string; kind: InsightActionKind }
}

/** One day of logged food, as produced by insightDays (or totalsByDay, without mainMeals). */
export type InsightDay = LoggedDay

// The full-day rule lives in fullDay.ts, shared with the Eating card and the measured burn.
export { isCompleteDay, LATE_LUNCH_HOURS, loggedDays as insightDays, MAIN_MEALS, MEAL_MIN_BMR_FRACTION } from './fullDay'

export interface InsightInput {
  today: ISODate
  /** Local hour of the day, 0 to 23. */
  hourNow: number
  profile: Profile
  targets: Targets
  todayTotals: Nutrients
  /** The last 14 days, from insightDays. Today may be included; it is never used for averages. */
  recentDays: readonly InsightDay[]
  trend: readonly TrendPoint[]
  /** Measured pace, signed (negative means losing), once it is confident; null until then. */
  weeklyRateKg: number | null
  /**
   * The pace with its uncertainty (estimatePace). The "too fast" warning uses
   * it when given; without it weeklyRateKg is taken as exact.
   */
  pace?: Pace | null
  /** The result of projectGoal. */
  projection: Projection
  tdeeEstimate: TdeeEstimate | null
  /** The setting: whether targets follow measured expenditure. */
  adaptiveTargets: boolean
  lastWeighInDaysAgo: number | null
  workoutsLast7Days: number
  lastWorkoutDaysAgo: number | null
  /** 0 to 100. */
  readiness?: number | null
  sleepMinLastNight?: number | null
  /** The meal-logging streak. */
  streak: Streak
  hasBand: boolean
}

/** A coaching rule: looks at the day and either has something to say or does not. */
export type InsightRule = (input: InsightInput) => Insight | null

// ---------------------------------------------------------------- thresholds

/** Rule a: the first-meal nudge starts at this hour. */
export const FIRST_MEAL_NUDGE_HOUR = 10
/** Rule b: the protein nudge starts at this hour, when this share of protein is still open and under this share of calories is left. */
export const PROTEIN_GAP_HOUR = 15
export const PROTEIN_GAP_FRACTION = 0.35
export const PROTEIN_GAP_KCAL_LEFT_FRACTION = 0.4
/** Rules c and e: averages need at least this many completely logged days out of the last 7. */
export const MIN_DAYS_FOR_AVERAGE = 4
/** Rule c: average intake this far over the target counts as over. */
export const OVER_TARGET_FRACTION = 0.1
/** Rule f: a flat trend needs this many days of history, a deficit of this size in the logs, and this many complete days out of 14. */
export const STALL_DAYS = 21
export const STALL_MIN_LOGGED_DEFICIT_KCAL = 200
export const STALL_MIN_COMPLETE_DAYS = 7
/** Rule g: measured and formula expenditure differ by more than this. */
export const TDEE_DIFFERENCE_FRACTION = 0.08
/** Rules h and j: days without a weigh-in or a workout before a nudge. */
export const WEIGH_IN_NUDGE_DAYS = 4
export const WORKOUT_NUDGE_DAYS = 4
/** Rule j: this many workouts in 7 days earns a note. */
export const WORKOUTS_FOR_PRAISE = 3
/** Rule k: readiness under this is low; sleep under this many minutes is short. */
export const LOW_READINESS = 40
export const SHORT_SLEEP_MIN = 360
/** Rule l: logging streaks that get a note. */
export const STREAK_MILESTONES: readonly number[] = [7, 14, 30, 60, 100]
/** Rule m: days of use before the band is mentioned. */
export const BAND_NOTE_AFTER_DAYS = 7

// ---------------------------------------------------------------- helpers

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const pos = (v: unknown): v is number => fin(v) && v > 0
const num = (v: unknown): number => (fin(v) ? v : 0)

const unitsOf = (profile: Profile): UnitSystem => (profile.units === 'imperial' ? 'imperial' : 'metric')

/** A body weight in the person's units: "82.4 kg" / "181.7 lb". */
const weightText = (kg: number, units: UnitSystem) => formatWeight(kg, units, 1)

/** A weekly pace in the person's units, with enough digits to mean something: "0.45 kg" / "1 lb". */
const paceText = (kg: number, units: UnitSystem) => formatWeight(Math.abs(kg), units, units === 'metric' ? 2 : 1)

const kcalText = (kcal: number) => `${formatKcal(kcal)} kcal`

const daysText = (n: number) => `${formatNumber(n)} ${n === 1 ? 'day' : 'days'}`

/** "14 Mar", with the year added when it is not this year. */
function dateText(date: ISODate, today: ISODate): string {
  const sameYear = date.slice(0, 4) === today.slice(0, 4)
  return sameYear ? formatMonthDay(date) : `${formatMonthDay(date)} ${date.slice(0, 4)}`
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** The person's current weight for rate limits: the trend, else the profile's starting weight. */
function currentWeightKg(input: InsightInput): number | null {
  const trend = latestTrendKg(input.trend)
  if (pos(trend)) return trend
  return pos(input.profile.startWeightKg) ? input.profile.startWeightKg : null
}

/** Expenditure the formula predicts for this person (resting expenditure x activity factor). */
function formulaTdeeOf(input: InsightInput): number | null {
  const factor = ACTIVITY_FACTOR[input.profile.activity]
  const value = input.targets.bmr * (fin(factor) ? factor : ACTIVITY_FACTOR.sedentary)
  return pos(value) ? value : null
}

/** True when something has been logged today. */
function hasLoggedToday(input: InsightInput): boolean {
  const t = input.todayTotals
  if (num(t.kcal) > 0 || num(t.proteinG) > 0 || num(t.carbsG) > 0 || num(t.fatG) > 0) return true
  return input.recentDays.some((d) => d.date === input.today && d.logged)
}

/**
 * Mean logged energy of the completely logged days among the `span` days
 * before today (see isCompleteDay). Today is left out because it is not
 * finished, and half-logged days are left out because they would read as
 * under-eating. The same days count for the safe minimum, for intake over
 * target and for a flat trend.
 */
export function recentIntake(input: InsightInput, span: number): { days: number; meanKcal: number } | null {
  if (!isISODate(input.today)) return null
  const from = addDays(input.today, -span)
  const minKcal = completeDayMinKcal(input.targets.bmr)
  const kcals = input.recentDays
    .filter((d) => d.date >= from && d.date < input.today && isCompleteDay(d, minKcal))
    .map((d) => d.totals.kcal)
  if (kcals.length === 0) return null
  return { days: kcals.length, meanKcal: kcals.reduce((a, b) => a + b, 0) / kcals.length }
}

/**
 * True when weight is coming off faster than the app's limit of 1% of body
 * weight per week. With the pace's uncertainty at hand (input.pace) only when
 * that is very likely (see isPaceOverLossLimit); otherwise weeklyRateKg is
 * taken as exact.
 */
function isLosingTooFast(input: InsightInput): boolean {
  const weight = currentWeightKg(input)
  if (weight === null) return false
  const limit = weight * MAX_LOSS_FRACTION_PER_WEEK
  if (input.pace !== undefined) return isPaceOverLossLimit(input.pace, limit)
  return fin(input.weeklyRateKg) && -input.weeklyRateKg > limit + 1e-9
}

/** The loss per week the "too fast" warning speaks of: the pace estimate when there is one. */
function measuredLossKg(input: InsightInput): number | null {
  const weekly = input.pace !== undefined ? input.pace?.weeklyKg : input.weeklyRateKg
  return fin(weekly) ? -weekly : null
}

/** The figures of the "too fast" warning: the loss it measured and the limit of 1% of body weight, kg a week. */
export interface LossOverLimit {
  lossKg: number
  limitKg: number
}

/**
 * The figures of the "too fast" warning when it applies (see isLosingTooFast),
 * else null. The goal card on Progress shows the same, so the two agree.
 */
export function lossOverLimit(input: InsightInput): LossOverLimit | null {
  const weight = currentWeightKg(input)
  const loss = measuredLossKg(input)
  if (weight === null || loss === null || !isLosingTooFast(input)) return null
  return { lossKg: loss, limitKg: weight * MAX_LOSS_FRACTION_PER_WEEK }
}

// ---------------------------------------------------------------- a. first meal

/** Rule a: nothing logged yet today and it is 10:00 or later. */
export const logFirstMeal: InsightRule = (input) => {
  if (!(num(input.hourNow) >= FIRST_MEAL_NUDGE_HOUR) || hasLoggedToday(input)) return null
  const { kcal, proteinG } = input.targets
  const targets = pos(kcal) && pos(proteinG) ? ` Today's targets are ${kcalText(kcal)} and ${formatNumber(proteinG)} g of protein.` : ''
  return {
    id: 'log-first-meal',
    tone: 'info',
    title: 'Nothing logged yet today',
    body: `Log your first meal when you have a moment.${targets}`,
    action: { label: 'Log a meal', kind: 'log-meal' },
  }
}

// ---------------------------------------------------------------- b. protein gap

/** Everyday protein sources and roughly how much protein one serving gives. */
export const PROTEIN_FOODS: readonly { name: string; proteinG: number }[] = [
  { name: '200 g of Greek yogurt', proteinG: 20 },
  { name: 'a scoop of whey', proteinG: 24 },
  { name: 'a tin of tuna', proteinG: 25 },
  { name: 'a chicken breast', proteinG: 35 },
]

/**
 * One or two foods whose protein comes closest to the gap. Ties go to the
 * shorter list, then to the order of PROTEIN_FOODS, so the answer is stable.
 */
export function pickProteinFoods(gapG: number, maxFoods = 2): { name: string; proteinG: number }[] {
  const options: { name: string; proteinG: number }[][] = PROTEIN_FOODS.map((f) => [f])
  if (maxFoods >= 2) {
    PROTEIN_FOODS.forEach((a, i) => PROTEIN_FOODS.slice(i + 1).forEach((b) => options.push([a, b])))
  }
  const gap = num(gapG)
  let best = options[0] ?? []
  let bestMiss = Infinity
  for (const option of options) {
    const miss = Math.abs(option.reduce((sum, f) => sum + f.proteinG, 0) - gap)
    if (miss < bestMiss) {
      best = option
      bestMiss = miss
    }
  }
  return best
}

/**
 * Rule b: from 15:00, when more than 35% of the protein target is still open
 * while less than 40% of the day's calories are left. Names foods sized to the gap.
 */
export const proteinGap: InsightRule = (input) => {
  const { targets, todayTotals } = input
  if (!(num(input.hourNow) >= PROTEIN_GAP_HOUR) || !pos(targets.proteinG) || !pos(targets.kcal)) return null
  const eaten = Math.max(0, num(todayTotals.proteinG))
  const left = targets.proteinG - eaten
  const kcalLeft = targets.kcal - Math.max(0, num(todayTotals.kcal))
  if (!(left > PROTEIN_GAP_FRACTION * targets.proteinG) || !(kcalLeft < PROTEIN_GAP_KCAL_LEFT_FRACTION * targets.kcal)) return null

  const leftG = Math.round(left)
  // With little room left in the day, one food is enough of a suggestion.
  const foods = pickProteinFoods(leftG, kcalLeft >= 250 ? 2 : 1)
  const covered = foods.reduce((sum, f) => sum + f.proteinG, 0)
  const list = foods.map((f) => `${f.name} (about ${f.proteinG} g)`).join(' and ')
  const cover = covered >= 0.9 * leftG ? 'would cover it' : `would cover about ${covered} g of it`
  const room = kcalLeft >= 50 ? ` and about ${kcalText(kcalLeft)} left` : ''
  return {
    id: 'protein-gap',
    tone: 'info',
    title: `${formatNumber(leftG)} g of protein still to go today`,
    body: `You are at ${formatNumber(Math.round(eaten))} of ${formatNumber(targets.proteinG)} g of protein, with ${formatNumber(leftG)} g to go${room}. ${capitalise(list)} ${cover}.`,
    action: { label: 'Log a meal', kind: 'log-meal' },
  }
}

// ---------------------------------------------------------------- c. over target

/**
 * Rule c: the goal is to lose and intake over the last 7 days (at least 4 of
 * them completely logged) averages more than 10% over the target. Says what the
 * difference means per week and offers both ways forward. Silent while the
 * weight is on track anyway, and when the target itself is under the calorie
 * floor, where "trim toward the target" would be advice to under-eat.
 */
export const overTarget: InsightRule = (input) => {
  const { targets, profile, projection } = input
  if (profile.goal !== 'lose' || !pos(targets.kcal) || targets.kcal < KCAL_FLOOR[profile.sex]) return null
  if (projection.status === 'reached' || projection.status === 'ahead' || projection.status === 'on-track') return null
  const intake = recentIntake(input, 7)
  if (!intake || intake.days < MIN_DAYS_FOR_AVERAGE) return null
  const over = intake.meanKcal - targets.kcal
  if (!(over > OVER_TARGET_FRACTION * targets.kcal)) return null
  const perWeekKg = (over * 7) / KCAL_PER_KG
  return {
    id: 'over-target',
    tone: 'info',
    title: 'Intake is running above target',
    body: `Over your last ${daysText(intake.days)} of full logging you averaged ${kcalText(intake.meanKcal)}, about ${formatKcal(over)} above your ${kcalText(targets.kcal)} target, which slows your loss by roughly ${paceText(perWeekKg, unitsOf(profile))} a week. You can trim a little toward the target, or keep eating this way and accept a slower pace; either works.`,
    action: { label: 'Review targets', kind: 'open-targets' },
  }
}

// ---------------------------------------------------------------- d. losing too fast

/**
 * Rule d: the measured pace is a loss of more than 1% of body weight per week
 * (with the pace's uncertainty: very likely more, see isLosingTooFast).
 * For a goal to lose, suggests eating more, by roughly the energy of the excess
 * (7700 kcal per kg), rounded up to 50 and kept between 100 and 500 kcal a day.
 * For a goal to gain or to keep a weight, a slower loss is not the aim, so it
 * names the goal and points at the targets instead. The figure is the pace
 * measured from the weigh-ins, not the slope of the trend line the chart
 * draws, so the card says so.
 */
export const losingTooFast: InsightRule = (input) => {
  const over = lossOverLimit(input)
  if (!over) return null
  const units = unitsOf(input.profile)
  const losing = `Your weigh-ins show you losing about ${paceText(over.lossKg, units)} a week`
  const limit = `more than 1% of your body weight (${paceText(over.limitKg, units)})`
  const goal = input.profile.goal
  if (goal === 'gain' || goal === 'maintain') {
    return {
      id: 'losing-too-fast',
      tone: 'warn',
      title: 'Weight is coming off too fast',
      body: `${losing} while your goal is to ${goal === 'gain' ? 'gain' : 'keep your weight'}, ${limit}. Eating more would protect your muscle and energy; your targets show how much.`,
      action: { label: 'Review targets', kind: 'open-targets' },
    }
  }
  const extra = Math.min(500, Math.max(100, Math.ceil(((over.lossKg - over.limitKg) * KCAL_PER_KG) / 7 / 50) * 50))
  return {
    id: 'losing-too-fast',
    tone: 'warn',
    title: 'Weight is coming off too fast',
    body: `${losing}, ${limit}. Eating about ${kcalText(extra)} more a day would bring it back to a pace that is easier on your muscle and energy.`,
    action: { label: 'Review targets', kind: 'open-targets' },
  }
}

// ---------------------------------------------------------------- e. below the floor

/**
 * Rule e: logged intake over the last 7 days (at least 4 complete days)
 * averages under the calorie floor for the person's sex. Suggests raising it.
 * When the app's own plan is under the floor (the person's maintenance is),
 * eating that plan is not under-eating, so the rule only speaks below the
 * plan, and then names the plan as the amount to eat up to: never more than
 * the plan the app itself made. A target set by hand is held to the floor, and
 * when it is under the floor the card says so and points at the target.
 */
export const belowFloor: InsightRule = (input) => {
  const floor = KCAL_FLOOR[input.profile.sex]
  const target = input.targets.kcal
  const custom = input.targets.customKcal === true
  const limit = pos(target) && !custom ? Math.min(floor, target) : floor
  const intake = recentIntake(input, 7)
  if (!pos(floor) || !intake || intake.days < MIN_DAYS_FOR_AVERAGE || !(intake.meanKcal < limit)) return null
  const logged = `Your logged intake averaged ${kcalText(intake.meanKcal)} over the last ${daysText(intake.days)} of full logging`
  if (pos(target) && target < floor && !custom) {
    return {
      id: 'below-floor',
      tone: 'warn',
      title: 'Intake is below your plan',
      body: `${logged}, under your plan of ${kcalText(target)}, which is already below the ${kcalText(floor)} this app usually treats as a minimum. If those logs are complete, eating up to your plan will protect your energy and muscle.`,
      action: { label: 'Log a meal', kind: 'log-meal' },
    }
  }
  if (pos(target) && target < floor) {
    return {
      id: 'below-floor',
      tone: 'warn',
      title: 'Intake is below a safe minimum',
      body: `${logged}, and your target is set at ${kcalText(target)}, both under the ${kcalText(floor)} this app treats as a minimum. If those logs are complete, raising both to at least ${kcalText(floor)} will protect your energy and muscle.`,
      action: { label: 'Review targets', kind: 'open-targets' },
    }
  }
  const aim = pos(target) && target > floor ? `toward your ${kcalText(target)} target` : `to at least ${kcalText(floor)}`
  return {
    id: 'below-floor',
    tone: 'warn',
    title: 'Intake is below a safe minimum',
    body: `${logged}, under the ${kcalText(floor)} this app treats as a minimum. If those logs are complete, raising your intake ${aim} will protect your energy and muscle.`,
    action: { label: 'Log a meal', kind: 'log-meal' },
  }
}

// ---------------------------------------------------------------- f. stalled

/**
 * Rule f: the goal is to lose, the trend has been flat (under 0.1 kg per week
 * over at least three weeks of trend, with recent weigh-ins) and the logs of
 * the last 14 days (at least 7 complete) sit 200 kcal or more under what the
 * formula says the person burns. The usual cause is food that was not logged,
 * so that is what it suggests checking; it never suggests eating less.
 */
export const stalled: InsightRule = (input) => {
  const { profile, trend } = input
  if (profile.goal !== 'lose' || input.projection.status !== 'stalled') return null
  if (!fin(input.weeklyRateKg) || Math.abs(input.weeklyRateKg) >= STALL_RATE_KG_PER_WEEK) return null
  if (trend.length < STALL_DAYS || trend.slice(-STALL_DAYS).filter((p) => p.kg !== null).length < MIN_WEIGH_INS_FOR_RATE) return null
  if (!fin(input.lastWeighInDaysAgo) || input.lastWeighInDaysAgo > 7) return null
  const weight = latestTrendKg(trend)
  const formula = formulaTdeeOf(input)
  const intake = recentIntake(input, 14)
  if (!pos(weight) || formula === null || !intake || intake.days < STALL_MIN_COMPLETE_DAYS) return null
  const deficit = formula - intake.meanKcal
  if (!(deficit >= STALL_MIN_LOGGED_DEFICIT_KCAL)) return null
  const measured = input.tdeeEstimate && pos(input.tdeeEstimate.tdee)
    ? `; your own data puts your daily burn nearer ${kcalText(input.tdeeEstimate.tdee)}`
    : ''
  return {
    id: 'stalled',
    tone: 'info',
    title: 'Trend has been flat for three weeks',
    body: `Your trend has held near ${weightText(weight, unitsOf(profile))} for three weeks while your logs average ${kcalText(intake.meanKcal)}, about ${formatKcal(deficit)} under the ${kcalText(formula)} the formula says you burn. It is worth checking for things that slip past the log, such as cooking oils, drinks and weekends${measured}.`,
    action: { label: 'See progress', kind: 'open-progress' },
  }
}

// ---------------------------------------------------------------- g. measured expenditure

/**
 * Rule g: expenditure measured with medium or high confidence differs from the
 * formula by more than 8%. Gives both numbers and says what happened to the
 * targets: adjusted, held by a manual calorie target, or still on the formula
 * because adaptive targets are off.
 */
export const tdeeAdjusted: InsightRule = (input) => {
  const { tdeeEstimate: estimate, targets } = input
  const formula = formulaTdeeOf(input)
  if (!estimate || estimate.confidence === 'low' || !pos(estimate.tdee) || formula === null) return null
  if (!(Math.abs(estimate.tdee - formula) / formula > TDEE_DIFFERENCE_FRACTION)) return null

  let outcome: string
  if (!input.adaptiveTargets) {
    outcome = 'Adaptive targets are off, so your plan still uses the formula; you can turn them on in your targets.'
  } else if (targets.tdeeSource !== 'measured' || !pos(targets.tdee)) {
    return null
  } else if (targets.customKcal) {
    outcome = `Your calorie target is set by hand, so it stays at ${kcalText(targets.kcal)}.`
  } else {
    outcome = `Your plan now works from ${kcalText(targets.tdee)}, and your targets have moved with it.`
  }
  const days = pos(estimate.windowDays) ? ` over the last ${daysText(estimate.windowDays)}` : ''
  return {
    id: 'tdee-adjusted',
    tone: 'info',
    title: estimate.tdee > formula ? 'You burn more than the formula predicts' : 'You burn less than the formula predicts',
    body: `Your logs and weight trend${days} put your daily burn at about ${kcalText(estimate.tdee)}, against ${kcalText(formula)} from the formula. ${outcome}`,
    action: { label: 'Review targets', kind: 'open-targets' },
  }
}

// ---------------------------------------------------------------- h. weigh-in

/** Rule h: no weigh-in for 4 days or more, or none at all yet. */
export const weighInDue: InsightRule = (input) => {
  const days = input.lastWeighInDaysAgo
  const action = { label: 'Log weight', kind: 'log-weight' } as const
  if (days === null) {
    return {
      id: 'weigh-in-due',
      tone: 'info',
      title: 'Add a weigh-in to start your trend',
      body: 'A weigh-in a few mornings a week is enough for the trend line and the calorie estimate to work.',
      action,
    }
  }
  if (!fin(days) || days < WEIGH_IN_NUDGE_DAYS) return null
  const n = Math.floor(days)
  return {
    id: 'weigh-in-due',
    tone: 'info',
    title: `No weigh-in for ${daysText(n)}`,
    body: `Your last weigh-in was ${daysText(n)} ago. Stepping on the scale a few mornings a week keeps the trend and your calorie estimate current.`,
    action,
  }
}

// ---------------------------------------------------------------- i. goal progress

/**
 * Rule i: the goal is reached, ahead of plan or on track. A short note with
 * the projected date. Silent when the pace is faster than the app's limits
 * (rule d speaks instead), because that is not something to cheer.
 */
export const goalProgress: InsightRule = (input) => {
  const { profile, projection, today } = input
  const units = unitsOf(profile)
  const weight = latestTrendKg(input.trend)
  if (!pos(weight)) return null
  const target = profile.targetWeightKg

  if (projection.status === 'reached') {
    if (!pos(target)) return null
    return {
      id: 'goal-progress',
      tone: 'good',
      title: 'You reached your goal weight',
      body: `Your trend is at ${weightText(weight, units)}, which meets your ${weightText(target, units)} goal. Switching the goal to maintain will set targets for holding it.`,
      action: { label: 'Review targets', kind: 'open-targets' },
    }
  }
  if (projection.status !== 'ahead' && projection.status !== 'on-track') return null
  const action = { label: 'See progress', kind: 'open-progress' } as const

  if (profile.goal === 'maintain') {
    const kept = keptWeightKg(profile)
    if (!pos(kept)) return null
    const drift = Math.abs(weight - kept)
    const where = weightText(drift, units) === weightText(0, units) ? 'right at' : `${weightText(drift, units)} from`
    return {
      id: 'goal-progress',
      tone: 'good',
      title: 'Holding steady',
      body: `Your trend is at ${weightText(weight, units)}, ${where} the ${weightText(kept, units)} you set out to hold.`,
      action,
    }
  }

  const rate = input.weeklyRateKg
  if (!fin(rate) || isLosingTooFast(input)) return null
  if (profile.goal === 'gain' && rate > weight * MAX_GAIN_FRACTION_PER_WEEK + 1e-9) return null
  const planned = Math.abs(num(input.targets.expectedWeeklyChangeKg))
  const ahead = projection.status === 'ahead'
  const pace = ahead && planned > 0
    ? `Your trend is moving ${paceText(rate, units)} a week against a planned ${paceText(planned, units)}.`
    : `Your trend is moving ${paceText(rate, units)} a week, in line with your plan.`
  const date = projection.projectedDate
  const arrival = pos(target) && date !== null && isISODate(date) && isISODate(today)
    ? ` At this pace you reach ${weightText(target, units)} around ${dateText(date, today)}.`
    : ''
  return {
    id: 'goal-progress',
    tone: 'good',
    title: ahead ? 'Ahead of plan' : 'On track for your goal',
    body: `${pace}${arrival}`,
    action,
  }
}

// ---------------------------------------------------------------- j. training

const readinessIsLow = (input: InsightInput) => fin(input.readiness) && input.readiness < LOW_READINESS

/**
 * Rule j, nudge: the last workout was 4 days ago or more, unless readiness is
 * low today. Silent for someone who has never logged a workout: there is
 * nothing to get back to.
 */
export const workoutNudge: InsightRule = (input) => {
  const days = input.lastWorkoutDaysAgo
  if (!fin(days) || days < WORKOUT_NUDGE_DAYS || readinessIsLow(input)) return null
  const n = Math.floor(days)
  return {
    id: 'workout-nudge',
    tone: 'info',
    title: `No workout for ${daysText(n)}`,
    body: `Your last workout was ${daysText(n)} ago. A short session today keeps the habit going; it does not need to be a hard one.`,
    action: { label: 'Start a workout', kind: 'start-workout' },
  }
}

/** Rule j, praise: three or more workouts in the last 7 days (and no nudge due). */
export const trainingConsistent: InsightRule = (input) => {
  const n = Math.floor(num(input.workoutsLast7Days))
  if (n < WORKOUTS_FOR_PRAISE) return null
  if (fin(input.lastWorkoutDaysAgo) && input.lastWorkoutDaysAgo >= WORKOUT_NUDGE_DAYS) return null
  return {
    id: 'training-consistent',
    tone: 'good',
    title: `${formatNumber(n)} workouts in the last 7 days`,
    body: `You trained ${formatNumber(n)} times in the last 7 days. That is a steady rhythm, and the rest days in between are part of it.`,
  }
}

// ---------------------------------------------------------------- k. recovery

/** Rule k, readiness: under 40 out of 100. Suggests an easier day. */
export const lowReadiness: InsightRule = (input) => {
  const r = input.readiness
  if (!fin(r) || r < 0 || r >= LOW_READINESS) return null
  return {
    id: 'low-readiness',
    tone: 'info',
    title: 'Readiness is low today',
    body: `Your readiness is ${formatNumber(Math.round(r))} out of 100. An easier day, such as a walk or light mobility work, will serve you better than a hard session.`,
    action: { label: 'See recovery', kind: 'open-recover' },
  }
}

/** Rule k, sleep: under 6 hours last night. Says what short sleep does to appetite and recovery. */
export const shortSleep: InsightRule = (input) => {
  const minutes = input.sleepMinLastNight
  if (!fin(minutes) || minutes < 1 || minutes >= SHORT_SLEEP_MIN) return null
  const slept = formatDuration(minutes)
  return {
    id: 'short-sleep',
    tone: 'info',
    title: `Short night: ${slept} of sleep`,
    body: `You slept ${slept} last night. Short sleep tends to raise appetite and slow recovery, so feeling hungrier or flatter in training today is to be expected.`,
    action: { label: 'See recovery', kind: 'open-recover' },
  }
}

// ---------------------------------------------------------------- l. streak

/** Rule l: the logging streak is exactly 7, 14, 30, 60 or 100 days. */
export const streakMilestone: InsightRule = (input) => {
  const current = input.streak.current
  if (!fin(current) || !STREAK_MILESTONES.includes(current)) return null
  const best = input.streak.best
  const body = fin(best) && best > current
    ? `You have logged your meals ${current} days running. Your longest run so far is ${daysText(best)}.`
    : `You have logged your meals ${current} days running, your longest run so far.`
  return { id: 'streak-milestone', tone: 'good', title: `${current} days of logging in a row`, body }
}

// ---------------------------------------------------------------- m. band

/** Rule m: no band connected after at least a week of use. A single low-priority note. */
export const connectBand: InsightRule = (input) => {
  if (input.hasBand || !pos(input.profile.createdAt) || !isISODate(input.today)) return null
  const days = diffDays(toISODate(input.profile.createdAt), input.today)
  if (!fin(days) || days < BAND_NOTE_AFTER_DAYS) return null
  return {
    id: 'connect-band',
    tone: 'info',
    title: 'A band adds sleep and heart rate',
    body: `You have been using the app for ${daysText(days)}. Connecting a heart-rate band would add sleep and heart-rate tracking to what you see here.`,
    action: { label: 'Connect a band', kind: 'connect-band' },
  }
}

// ---------------------------------------------------------------- the coach

/**
 * Every rule, in priority order within its tone: what can be acted on today
 * comes first, observations about the plan after, housekeeping last.
 */
export const INSIGHT_RULES: readonly InsightRule[] = [
  // warn
  belowFloor,
  losingTooFast,
  // info
  logFirstMeal,
  proteinGap,
  lowReadiness,
  shortSleep,
  weighInDue,
  workoutNudge,
  overTarget,
  stalled,
  tdeeAdjusted,
  connectBand,
  // good
  goalProgress,
  streakMilestone,
  trainingConsistent,
]

const TONE_ORDER: Record<InsightTone, number> = { warn: 0, info: 1, good: 2 }

/** Longest title the UI has room for. */
export const MAX_TITLE_LENGTH = 48

/** Last line of defence: nothing with a broken number or an overlong title reaches the screen. */
function presentable(insight: Insight): boolean {
  const text = `${insight.title} ${insight.body} ${insight.action?.label ?? ''}`
  return insight.title.length <= MAX_TITLE_LENGTH && !/NaN|Infinity|undefined/.test(text)
}

/**
 * The coach: the few most useful things to tell the person right now, most
 * important first (warnings, then things to do or know, then good news; within
 * a tone, in the order of INSIGHT_RULES). Pure and deterministic: the same
 * input always gives the same list. A rule that fails on unexpected data is
 * skipped rather than taking the screen down with it.
 */
export function buildInsights(input: InsightInput, limit = 3): Insight[] {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 3
  const found: { insight: Insight; order: number }[] = []
  INSIGHT_RULES.forEach((rule, order) => {
    try {
      const insight = rule(input)
      if (insight && presentable(insight)) found.push({ insight, order })
    } catch {
      // Skip the rule; the others still have something to say.
    }
  })
  return found
    .sort((a, b) => TONE_ORDER[a.insight.tone] - TONE_ORDER[b.insight.tone] || a.order - b.order)
    .slice(0, max)
    .map((f) => f.insight)
}
