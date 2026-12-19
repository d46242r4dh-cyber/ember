import { addDays, ageFromBirthYear, diffDays, fromISODate } from '@/lib/dates'
import { ACTIVITY_FACTOR, bmi, computeTargets, KCAL_FLOOR, MAX_GAIN_FRACTION_PER_WEEK, MAX_LOSS_FRACTION_PER_WEEK, type Targets } from '@/lib/nutrition/targets'
import type { ActivityLevel, GoalType, ISODate, Profile, Sex, UnitSystem } from '@/lib/types'
import { formatHeight, formatKcal, formatNumber, formatWeight, KG_PER_LB, kgToLb, round, weightUnit } from '@/lib/units'

/**
 * The reasoning behind the setup steps and the goal page in Settings, kept
 * free of React so it can be tested: plausible ranges, the three paces, what
 * a pace leads to, and the sentences that explain a plan.
 */

// ---------------------------------------------------------------- the answers being collected

export type PaceId = 'gentle' | 'steady' | 'faster'

/** What setup has collected so far. Metric throughout; null means not answered yet. */
export interface SetupDraft {
  units: UnitSystem
  sex: Sex | null
  birthYear: number | null
  heightCm: number | null
  weightKg: number | null
  activity: ActivityLevel | null
  goal: GoalType | null
  targetWeightKg: number | null
  pace: PaceId
}

/** A profile as it is handed to saveProfile. */
export type ProfileInput = Omit<Profile, 'id' | 'createdAt' | 'updatedAt'>

export function emptyDraft(units: UnitSystem): SetupDraft {
  return { units, sex: null, birthYear: null, heightCm: null, weightKg: null, activity: null, goal: null, targetWeightKg: null, pace: 'steady' }
}

// ---------------------------------------------------------------- plausible ranges

/**
 * What the forms accept. Wide enough for any adult or teenager, narrow enough
 * to catch a slipped digit or a value typed in the wrong unit. The energy
 * formula itself clamps to wider bounds (see targets.ts).
 */
export const BODY_LIMITS = {
  minAge: 13,
  maxAge: 100,
  minHeightCm: 120,
  maxHeightCm: 230,
  minWeightKg: 30,
  maxWeightKg: 300,
} as const

const usable = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v)

/** What is wrong with a year of birth, or undefined when it is fine. */
export function birthYearError(year: number | null, now: number): string | undefined {
  if (!usable(year)) return 'Enter the year you were born, for example 1990.'
  const thisYear = new Date(now).getFullYear()
  if (!Number.isInteger(year) || year < thisYear - BODY_LIMITS.maxAge || year > thisYear) return `Enter a year between ${thisYear - BODY_LIMITS.maxAge} and ${thisYear - BODY_LIMITS.minAge}.`
  if (year > thisYear - BODY_LIMITS.minAge) return `The plan is built for people aged ${BODY_LIMITS.minAge} and over.`
  return undefined
}

export function heightError(cm: number | null, units: UnitSystem): string | undefined {
  if (!usable(cm)) return 'Enter your height.'
  if (cm < BODY_LIMITS.minHeightCm || cm > BODY_LIMITS.maxHeightCm) {
    return `Enter a height between ${formatHeight(BODY_LIMITS.minHeightCm, units)} and ${formatHeight(BODY_LIMITS.maxHeightCm, units)}.`
  }
  return undefined
}

function weightRange(units: UnitSystem): string {
  const low = units === 'imperial' ? Math.ceil(kgToLb(BODY_LIMITS.minWeightKg)) : BODY_LIMITS.minWeightKg
  const high = units === 'imperial' ? Math.floor(kgToLb(BODY_LIMITS.maxWeightKg)) : BODY_LIMITS.maxWeightKg
  return `${low} and ${high} ${weightUnit(units)}`
}

export function weightError(kg: number | null, units: UnitSystem): string | undefined {
  if (!usable(kg)) return 'Enter your current weight.'
  if (kg < BODY_LIMITS.minWeightKg || kg > BODY_LIMITS.maxWeightKg) return `Enter a weight between ${weightRange(units)}.`
  return undefined
}

/** What is wrong with a target weight for this goal, or undefined. Maintaining needs no target. */
export function targetWeightError(goal: GoalType | null, targetKg: number | null, currentKg: number | null, units: UnitSystem): string | undefined {
  if (goal !== 'lose' && goal !== 'gain') return undefined
  if (!usable(targetKg)) return 'Enter the weight you are aiming for.'
  if (targetKg < BODY_LIMITS.minWeightKg || targetKg > BODY_LIMITS.maxWeightKg) return `Enter a weight between ${weightRange(units)}.`
  if (!usable(currentKg)) return undefined
  // Compare as shown, so 80.0 against 80.0 is never "below" because of a hidden decimal.
  const shown = (kg: number) => round(units === 'imperial' ? kgToLb(kg) : kg, 1)
  if (goal === 'lose' && shown(targetKg) >= shown(currentKg)) return `To lose weight, the target has to be below your current ${formatWeight(currentKg, units)}.`
  if (goal === 'gain' && shown(targetKg) <= shown(currentKg)) return `To gain weight, the target has to be above your current ${formatWeight(currentKg, units)}.`
  return undefined
}

/**
 * A quiet note when a weight-loss target is under BMI 18.5, the lower edge of
 * the range the World Health Organization classes as normal weight (18.5 to
 * 24.9). It informs; it does not block.
 */
export function targetWeightNote(goal: GoalType | null, targetKg: number | null, heightCm: number | null): string | undefined {
  if (goal !== 'lose' || !usable(targetKg) || !usable(heightCm)) return undefined
  const value = bmi(targetKg, heightCm)
  if (value <= 0 || value >= 18.5) return undefined
  return `At your height that is a body-mass index of ${formatNumber(value, 1)}. The World Health Organization counts under 18.5 as underweight.`
}

export interface AboutErrors {
  sex?: string
  birthYear?: string
  height?: string
  weight?: string
}

export function aboutErrors(draft: SetupDraft, now: number): AboutErrors {
  const errors: AboutErrors = {}
  if (draft.sex === null) errors.sex = 'Choose one, so the energy formula can be worked out.'
  const year = birthYearError(draft.birthYear, now)
  if (year) errors.birthYear = year
  const height = heightError(draft.heightCm, draft.units)
  if (height) errors.height = height
  const weight = weightError(draft.weightKg, draft.units)
  if (weight) errors.weight = weight
  return errors
}

export interface GoalErrors {
  goal?: string
  target?: string
}

export function goalErrors(draft: SetupDraft): GoalErrors {
  const errors: GoalErrors = {}
  if (draft.goal === null) errors.goal = 'Choose what you want your weight to do.'
  const target = targetWeightError(draft.goal, draft.targetWeightKg, draft.weightKg, draft.units)
  if (target) errors.target = target
  return errors
}

// ---------------------------------------------------------------- paces

export interface PaceOption {
  id: PaceId
  title: string
  /** Requested change per week in kg, always positive. */
  rateKg: number
}

/**
 * The three paces on offer, in round numbers of the person's own unit. For
 * loss they sit inside the 0.5 to 2 lb (about 0.25 to 0.9 kg) a week that
 * public-health guidance describes as gradual, steady loss (CDC, NHS). For
 * gain they are smaller, because faster gain is mostly fat; the app's own
 * ceiling is 0.5% of body weight a week (targets.ts).
 */
const PACE_RATES: Record<'lose' | 'gain', Record<UnitSystem, Record<PaceId, number>>> = {
  lose: {
    metric: { gentle: 0.25, steady: 0.5, faster: 0.75 },
    imperial: { gentle: 0.5 * KG_PER_LB, steady: 1 * KG_PER_LB, faster: 1.5 * KG_PER_LB },
  },
  gain: {
    metric: { gentle: 0.1, steady: 0.25, faster: 0.4 },
    imperial: { gentle: 0.25 * KG_PER_LB, steady: 0.5 * KG_PER_LB, faster: 0.75 * KG_PER_LB },
  },
}

const PACE_TITLE: Record<PaceId, string> = { gentle: 'Gentle', steady: 'Steady', faster: 'Faster' }
const PACE_IDS: readonly PaceId[] = ['gentle', 'steady', 'faster']

/** The paces to offer for a goal; none when maintaining. */
export function paceOptions(goal: GoalType | null, units: UnitSystem): PaceOption[] {
  if (goal !== 'lose' && goal !== 'gain') return []
  return PACE_IDS.map((id) => ({ id, title: PACE_TITLE[id], rateKg: PACE_RATES[goal][units][id] }))
}

/** Requested weekly rate in kg for a pace; 0 when maintaining. */
export function paceRateKg(goal: GoalType | null, units: UnitSystem, pace: PaceId): number {
  return goal === 'lose' || goal === 'gain' ? PACE_RATES[goal][units][pace] : 0
}

/**
 * The pace a stored weekly rate corresponds to, or null when it is none of
 * them. A rate chosen in one unit system is still recognised after switching
 * to the other (0.5 kg and 1 lb a week are both "Steady").
 */
export function matchPace(goal: GoalType | null, rateKg: number): PaceId | null {
  if ((goal !== 'lose' && goal !== 'gain') || !usable(rateKg)) return null
  const rates = PACE_RATES[goal]
  return PACE_IDS.find((id) => Math.abs(rates.metric[id] - rateKg) < 0.005 || Math.abs(rates.imperial[id] - rateKg) < 0.005) ?? null
}

/** A weekly rate in the person's units: "0.5 kg", "1 lb", "0.41 kg". */
export function formatRate(kg: number, units: UnitSystem): string {
  const value = Math.abs(units === 'imperial' ? kgToLb(kg) : kg)
  if (!Number.isFinite(value)) return `– ${weightUnit(units)}`
  return `${formatNumber(round(value, 2), 2)} ${weightUnit(units)}`
}

// ---------------------------------------------------------------- from answers to a plan

/**
 * The profile these answers describe, or null while something is missing or
 * implausible. With `allowMissingTarget` a missing or impossible target weight
 * is left out instead, so a pace can be previewed before the target is typed.
 */
export function profileFromDraft(draft: SetupDraft, now: number, options: { allowMissingTarget?: boolean } = {}): ProfileInput | null {
  const { sex, birthYear, heightCm, weightKg, activity, goal } = draft
  if (sex === null || activity === null || goal === null) return null
  if (!usable(birthYear) || !usable(heightCm) || !usable(weightKg)) return null
  if (birthYearError(birthYear, now) || heightError(heightCm, draft.units) || weightError(weightKg, draft.units)) return null
  const targetProblem = targetWeightError(goal, draft.targetWeightKg, weightKg, draft.units) !== undefined
  if (targetProblem && !options.allowMissingTarget) return null
  const startWeightKg = round(weightKg, 2)
  // Someone maintaining is holding the weight they start at.
  const targetWeightKg = goal === 'maintain' ? startWeightKg : targetProblem || !usable(draft.targetWeightKg) ? undefined : round(draft.targetWeightKg, 2)
  return {
    sex,
    birthYear,
    heightCm: round(heightCm, 1),
    startWeightKg,
    activity,
    units: draft.units,
    goal,
    ...(targetWeightKg !== undefined ? { targetWeightKg } : {}),
    weeklyRateKg: paceRateKg(goal, draft.units, draft.pace),
  }
}

export interface PlanPreview {
  targets: Targets
  /** What was asked for, kg per week, positive. */
  requestedRateKg: number
  /** What the plan delivers after the guardrails, kg per week, positive. */
  effectiveRateKg: number
  /** The day the target weight is reached at the effective rate; null when there is no target, no change, or it is over five years away. */
  arrival: ISODate | null
}

/** Longest projection shown; beyond this a date means nothing (the same horizon as projection.ts). */
const MAX_ARRIVAL_WEEKS = 260

/** The day a steady weekly change reaches the target, or null when it never does within five years. */
export function arrivalDate(currentKg: number, targetKg: number | undefined, weeklyChangeKg: number, today: ISODate): ISODate | null {
  if (!usable(currentKg) || !usable(targetKg) || !usable(weeklyChangeKg)) return null
  const toGo = targetKg - currentKg
  if (Math.abs(toGo) < 0.05 || Math.abs(weeklyChangeKg) < 0.005) return null
  if (Math.sign(toGo) !== Math.sign(weeklyChangeKg)) return null
  const weeks = toGo / weeklyChangeKg
  if (weeks > MAX_ARRIVAL_WEEKS) return null
  return addDays(today, Math.ceil(weeks * 7))
}

/** The plan a profile leads to at a given weight, with what the guardrails changed. */
export function previewPlan(profile: ProfileInput, weightKg: number, now: number, today: ISODate, measuredTdee?: number | null): PlanPreview {
  const targets = computeTargets({ ...profile, id: 'me', createdAt: 0, updatedAt: 0 }, weightKg, { now, measuredTdee: measuredTdee ?? null })
  const requestedRateKg = profile.goal === 'maintain' || !usable(profile.weeklyRateKg) ? 0 : Math.max(0, profile.weeklyRateKg)
  const effectiveRateKg = Math.abs(targets.expectedWeeklyChangeKg)
  const arrival = profile.goal === 'maintain' ? null : arrivalDate(weightKg, profile.targetWeightKg, targets.expectedWeeklyChangeKg, today)
  return { targets, requestedRateKg, effectiveRateKg, arrival }
}

const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long' })

/** A date said loosely, because the arithmetic behind it is loose: "mid-March", "late June 2028". */
export function roughDate(date: ISODate, today: ISODate): string {
  const d = fromISODate(date)
  const day = d.getDate()
  const part = day <= 10 ? 'early ' : day <= 20 ? 'mid-' : 'late '
  const farOff = diffDays(today, date) > 300
  return `${part}${monthFormat.format(d)}${farOff ? ` ${d.getFullYear()}` : ''}`
}

/** One line on where a pace leads: "0.5 kg a week, about 1,900 kcal a day, there by mid-March". */
export function paceSummary(preview: PlanPreview, units: UnitSystem, today: ISODate): string {
  const kcal = `about ${formatKcal(preview.targets.kcal)} kcal a day`
  if (preview.effectiveRateKg < 0.005) return `${kcal}, which would hold your weight where it is`
  const parts = [`${formatRate(preview.effectiveRateKg, units)} a week`, kcal]
  if (preview.arrival) parts.push(`there by ${roughDate(preview.arrival, today)}`)
  return parts.join(', ')
}

/**
 * When a guardrail changed the plan, what was adjusted and why, in one or two
 * sentences. Null when the plan is what was asked for.
 */
export function limitMessage(preview: PlanPreview, profile: Pick<ProfileInput, 'sex' | 'goal'>, weightKg: number, units: UnitSystem): string | null {
  const { targets, requestedRateKg, effectiveRateKg } = preview
  if (targets.limitedBy === 'floor') {
    const floor = `${formatKcal(KCAL_FLOOR[profile.sex])} kcal a day`
    if (effectiveRateKg < 0.005) {
      return `Your body uses about ${roughKcal(targets.tdee)} kcal a day, and the app does not plan below ${floor}, so this plan holds your weight instead of lowering it. A higher activity level, if it is true, leaves more room.`
    }
    return `The app does not plan below ${floor}, so the target stops there. At that intake the pace is about ${formatRate(effectiveRateKg, units)} a week instead of ${formatRate(requestedRateKg, units)}.`
  }
  if (targets.limitedBy === 'max-rate') {
    const losing = profile.goal === 'lose'
    const share = losing ? MAX_LOSS_FRACTION_PER_WEEK : MAX_GAIN_FRACTION_PER_WEEK
    return `The app plans for ${losing ? 'losing' : 'gaining'} at most ${formatNumber(share * 100, 1)}% of body weight a week, which is ${formatRate(weightKg * share, units)} at your weight, so the pace was slowed from ${formatRate(requestedRateKg, units)} to ${formatRate(effectiveRateKg, units)} a week.`
  }
  return null
}

/** An estimate said to the nearest 10 kcal, which is all the precision it has. */
function roughKcal(kcal: number): string {
  return formatKcal(Math.round(kcal / 10) * 10)
}

/** Two or three sentences on how the calorie target was worked out and that it adapts. */
export function planExplanation(preview: PlanPreview, profile: Pick<ProfileInput, 'goal' | 'activity'>, units: UnitSystem): string[] {
  const { targets, effectiveRateKg } = preview
  const sentences: string[] = []
  if (targets.tdeeSource === 'measured') {
    sentences.push(`Your food logs and weigh-ins put what your body uses at about ${roughKcal(targets.tdee)} kcal a day.`)
  } else {
    const factor = ACTIVITY_FACTOR[profile.activity] ?? ACTIVITY_FACTOR.sedentary
    sentences.push(
      `Your body uses about ${roughKcal(targets.tdee)} kcal a day: ${roughKcal(targets.bmr)} at rest, from the Mifflin-St Jeor formula, times ${formatNumber(factor, 2)} for how active you are.`,
    )
  }
  const delta = Math.abs(targets.dailyDeltaKcal)
  if (targets.customKcal) {
    sentences.push(`You set the target of ${formatKcal(targets.kcal)} kcal by hand${delta >= 10 ? `, which is ${formatKcal(delta)} kcal ${targets.dailyDeltaKcal < 0 ? 'under' : 'over'} that` : ''}.`)
  } else if (profile.goal === 'maintain' || delta < 10 || effectiveRateKg < 0.005) {
    sentences.push('The target matches that, to hold your weight where it is.')
  } else {
    sentences.push(`Eating ${formatKcal(delta)} kcal ${targets.dailyDeltaKcal < 0 ? 'under' : 'over'} that should ${targets.dailyDeltaKcal < 0 ? 'take off' : 'add'} about ${formatRate(effectiveRateKg, units)} a week.`)
  }
  if (targets.tdeeSource !== 'measured') {
    sentences.push('This is a starting estimate. As weigh-ins and food logs come in, Ember works out what you really use and adjusts the target.')
  }
  return sentences
}

/** Age in whole years for a year of birth; null when the year is not usable. */
export function ageFor(birthYear: number | null, now: number): number | null {
  return usable(birthYear) ? ageFromBirthYear(birthYear, now) : null
}
