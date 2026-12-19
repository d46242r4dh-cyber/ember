import { ageFromBirthYear } from '../dates'
import { clamp } from '../units'
import type { ActivityLevel, GoalType, MacroGrams, Profile, Sex } from '../types'

/** Energy in a kilogram of body-weight change (the usual planning figure; ~3,500 kcal per lb). */
export const KCAL_PER_KG = 7700

export const ACTIVITY_FACTOR: Record<ActivityLevel, number> = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
}

export const ACTIVITY_LABEL: Record<ActivityLevel, { title: string; description: string }> = {
  sedentary: { title: 'Mostly sitting', description: 'Desk job, little exercise' },
  light: { title: 'Lightly active', description: 'Exercise 1-3 days a week' },
  moderate: { title: 'Active', description: 'Exercise 3-5 days a week' },
  active: { title: 'Very active', description: 'Hard exercise 6-7 days a week' },
  very_active: { title: 'Athlete', description: 'Physical job or training twice a day' },
}

/** Lowest daily intake the app will suggest without the person overriding it. */
export const KCAL_FLOOR: Record<Sex, number> = { female: 1200, male: 1500 }

/** Fastest loss the app will plan for: 1% of body weight per week. */
export const MAX_LOSS_FRACTION_PER_WEEK = 0.01
/** Fastest gain the app will plan for: 0.5% of body weight per week. */
export const MAX_GAIN_FRACTION_PER_WEEK = 0.005

/** Resting energy expenditure, Mifflin-St Jeor (1990). */
export function bmrMifflin(sex: Sex, weightKg: number, heightCm: number, ageYears: number): number {
  return 10 * weightKg + 6.25 * heightCm - 5 * ageYears + (sex === 'male' ? 5 : -161)
}

/** Body-mass index, kg per square metre. 0 when the inputs are not usable. */
export function bmi(weightKg: number, heightCm: number): number {
  const m = heightCm / 100
  const value = m > 0 ? weightKg / (m * m) : 0
  return Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Weight used to size protein and fat. Body weight, capped at the weight that
 * corresponds to BMI 30 so that targets don't balloon for people with a lot to lose.
 */
export function referenceWeightKg(weightKg: number, heightCm: number): number {
  const m = heightCm / 100
  const cap = 30 * m * m
  return cap > 0 ? Math.min(weightKg, cap) : weightKg
}

export interface Targets {
  bmr: number
  /** Total daily energy expenditure used for the plan. */
  tdee: number
  tdeeSource: 'formula' | 'measured'
  /** Daily calorie target. */
  kcal: number
  proteinG: number
  carbsG: number
  fatG: number
  fiberG: number
  /** Planned daily surplus (+) or deficit (-). */
  dailyDeltaKcal: number
  /** Weekly change the plan should produce, signed (negative = loss). */
  expectedWeeklyChangeKg: number
  /** Why the plan differs from what was asked for, if it does. */
  limitedBy?: 'floor' | 'max-rate'
  /** True when the calorie target was set by hand. */
  customKcal: boolean
  customMacros: boolean
}

export interface TargetOptions {
  /** Expenditure measured from logged intake and weight trend; replaces the formula estimate. */
  measuredTdee?: number | null
  now?: number
}

const PROTEIN_PER_KG: Record<GoalType, number> = { lose: 2.0, maintain: 1.6, gain: 1.8 }
const FAT_ENERGY_SHARE = 0.27
const MIN_FAT_PER_KG = 0.6

/**
 * Macro targets for a calorie target. Protein is sized per kg of reference
 * weight (2.0 / 1.6 / 1.8 g for lose / maintain / gain, inside the 1.4-2.2 g/kg
 * range supported by Morton et al. 2018 and the ISSN position stand, Jäger et
 * al. 2017), fat is the larger of 0.6 g/kg and 27% of energy, each is capped
 * at 40% of energy, and carbohydrate takes what is left. Unusable inputs give
 * zeros, never NaN.
 */
export function macrosFor(kcalInput: number, goal: GoalType, weightKg: number, heightCm: number): MacroGrams {
  const kcal = Number.isFinite(kcalInput) && kcalInput > 0 ? kcalInput : 0
  const weight = Number.isFinite(weightKg) && weightKg > 0 ? weightKg : 0
  const ref = referenceWeightKg(weight, Number.isFinite(heightCm) ? heightCm : 0)
  let proteinG = PROTEIN_PER_KG[goal] * ref
  // Protein never takes more than 40% of energy; matters only at very low targets.
  proteinG = Math.min(proteinG, (0.4 * kcal) / 4)
  let fatG = Math.max(MIN_FAT_PER_KG * ref, (FAT_ENERGY_SHARE * kcal) / 9)
  fatG = Math.min(fatG, (0.4 * kcal) / 9)
  const carbsG = Math.max(0, (kcal - 4 * proteinG - 9 * fatG) / 4)
  return { proteinG: Math.round(proteinG), carbsG: Math.round(carbsG), fatG: Math.round(fatG) }
}

/** Plausible bounds for the inputs of the formulas; anything outside is clamped. */
const WEIGHT_RANGE_KG = [20, 400] as const
const HEIGHT_RANGE_CM = [100, 250] as const
const AGE_RANGE_YEARS = [10, 110] as const

/** The weight to plan for: the one given, else the profile's starting weight, clamped to a plausible range. */
function planningWeightKg(profile: Profile, weightKg: number): number {
  const usable = (v: number) => Number.isFinite(v) && v > 0
  const kg = usable(weightKg) ? weightKg : usable(profile.startWeightKg) ? profile.startWeightKg : 70
  return clamp(kg, WEIGHT_RANGE_KG[0], WEIGHT_RANGE_KG[1])
}

function activityFactor(activity: ActivityLevel): number {
  return ACTIVITY_FACTOR[activity] ?? ACTIVITY_FACTOR.sedentary
}

/** Mifflin-St Jeor resting expenditure for the profile at a weight, with inputs clamped to plausible ranges. */
export function formulaBmr(profile: Profile, weightKg: number, now?: number): number {
  const weight = planningWeightKg(profile, weightKg)
  const height = clamp(Number.isFinite(profile.heightCm) ? profile.heightCm : 170, HEIGHT_RANGE_CM[0], HEIGHT_RANGE_CM[1])
  const rawAge = ageFromBirthYear(profile.birthYear, now)
  const age = clamp(Number.isFinite(rawAge) ? rawAge : 35, AGE_RANGE_YEARS[0], AGE_RANGE_YEARS[1])
  return bmrMifflin(profile.sex, weight, height, age)
}

/**
 * Expenditure predicted from the profile alone: Mifflin-St Jeor resting
 * expenditure times the activity factor. The yardstick the measured value is
 * compared with.
 */
export function formulaTdee(profile: Profile, weightKg: number, now?: number): number {
  return formulaBmr(profile, weightKg, now) * activityFactor(profile.activity)
}

/**
 * Daily targets from the profile and current weight.
 * Rate requests are limited to a safe pace and a calorie floor; `limitedBy`
 * says when that happened so the UI can explain it.
 */
export function computeTargets(profile: Profile, weightInput: number, options: TargetOptions = {}): Targets {
  const weightKg = planningWeightKg(profile, weightInput)
  const bmr = formulaBmr(profile, weightKg, options.now)
  const formulaTdee = bmr * activityFactor(profile.activity)
  const requestedRate = Number.isFinite(profile.weeklyRateKg) ? Math.max(0, profile.weeklyRateKg) : 0
  const measured = options.measuredTdee
  const useMeasured = typeof measured === 'number' && Number.isFinite(measured) && measured > 800 && measured < 7000
  const tdee = useMeasured ? measured : formulaTdee

  let limitedBy: Targets['limitedBy']
  let weeklyKg = 0
  if (profile.goal === 'lose') {
    const max = weightKg * MAX_LOSS_FRACTION_PER_WEEK
    weeklyKg = -Math.min(requestedRate, max)
    if (requestedRate > max + 1e-9) limitedBy = 'max-rate'
  } else if (profile.goal === 'gain') {
    const max = weightKg * MAX_GAIN_FRACTION_PER_WEEK
    weeklyKg = Math.min(requestedRate, max)
    if (requestedRate > max + 1e-9) limitedBy = 'max-rate'
  }

  let dailyDelta = (weeklyKg * KCAL_PER_KG) / 7
  let kcal = tdee + dailyDelta
  const floor = KCAL_FLOOR[profile.sex]
  // Only a planned deficit can be "limited by the floor": someone whose
  // maintenance is already under it is simply given maintenance. A measured
  // burn under the floor is more often food that went unlogged than a body
  // that small, so it may not take the plan lower than the formula's
  // maintenance would; the plan then holds weight rather than claim a gain.
  if (kcal < floor && profile.goal === 'lose' && dailyDelta < 0) {
    kcal = Math.min(floor, useMeasured ? Math.max(tdee, formulaTdee) : tdee)
    dailyDelta = Math.min(0, kcal - tdee)
    weeklyKg = (dailyDelta * 7) / KCAL_PER_KG
    limitedBy = 'floor'
  }

  const override = profile.calorieTargetOverride
  const customKcal = typeof override === 'number' && Number.isFinite(override) && override > 0
  if (customKcal) {
    // A number the person typed is kept as typed (to the whole kcal), not rounded to the nearest 10.
    kcal = Math.round(override)
    dailyDelta = kcal - tdee
    weeklyKg = (dailyDelta * 7) / KCAL_PER_KG
    limitedBy = undefined
  } else {
    kcal = Math.round(kcal / 10) * 10
  }
  const customMacros = Boolean(profile.macroOverride)
  const macros = profile.macroOverride ? cleanMacros(profile.macroOverride) : macrosFor(kcal, profile.goal, weightKg, profile.heightCm)

  return {
    bmr: Math.round(bmr),
    tdee: Math.round(tdee),
    tdeeSource: useMeasured ? 'measured' : 'formula',
    kcal,
    proteinG: macros.proteinG,
    carbsG: macros.carbsG,
    fatG: macros.fatG,
    fiberG: Math.round((14 * kcal) / 1000),
    dailyDeltaKcal: Math.round(dailyDelta),
    // `|| 0` turns the -0 of a zero-rate loss plan into a plain 0.
    expectedWeeklyChangeKg: weeklyKg || 0,
    ...(limitedBy ? { limitedBy } : {}),
    customKcal,
    customMacros,
  }
}

/** Manual macro targets made safe to show: finite, non-negative, whole grams. */
function cleanMacros(m: MacroGrams): MacroGrams {
  const g = (v: number) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0)
  return { proteinG: g(m.proteinG), carbsG: g(m.carbsG), fatG: g(m.fatG) }
}

/** Maximum heart rate: the person's own value if known, else Tanaka (208 - 0.7 x age). */
export function maxHeartRate(profile: Pick<Profile, 'birthYear' | 'maxHrOverride'>, now?: number): number {
  if (profile.maxHrOverride && profile.maxHrOverride > 100) return profile.maxHrOverride
  return Math.round(208 - 0.7 * ageFromBirthYear(profile.birthYear, now))
}
