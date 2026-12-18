import { ageFromBirthYear } from '../dates'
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

export function bmi(weightKg: number, heightCm: number): number {
  const m = heightCm / 100
  return m > 0 ? weightKg / (m * m) : 0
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

export function macrosFor(kcal: number, goal: GoalType, weightKg: number, heightCm: number): MacroGrams {
  const ref = referenceWeightKg(weightKg, heightCm)
  let proteinG = PROTEIN_PER_KG[goal] * ref
  // Protein never takes more than 40% of energy; matters only at very low targets.
  proteinG = Math.min(proteinG, (0.4 * kcal) / 4)
  let fatG = Math.max(MIN_FAT_PER_KG * ref, (FAT_ENERGY_SHARE * kcal) / 9)
  fatG = Math.min(fatG, (0.4 * kcal) / 9)
  const carbsG = Math.max(0, (kcal - 4 * proteinG - 9 * fatG) / 4)
  return { proteinG: Math.round(proteinG), carbsG: Math.round(carbsG), fatG: Math.round(fatG) }
}

/**
 * Daily targets from the profile and current weight.
 * Rate requests are limited to a safe pace and a calorie floor; `limitedBy`
 * says when that happened so the UI can explain it.
 */
export function computeTargets(profile: Profile, weightKg: number, options: TargetOptions = {}): Targets {
  const age = ageFromBirthYear(profile.birthYear, options.now)
  const bmr = bmrMifflin(profile.sex, weightKg, profile.heightCm, age)
  const formulaTdee = bmr * ACTIVITY_FACTOR[profile.activity]
  const measured = options.measuredTdee
  const useMeasured = typeof measured === 'number' && Number.isFinite(measured) && measured > 800 && measured < 7000
  const tdee = useMeasured ? measured : formulaTdee

  let limitedBy: Targets['limitedBy']
  let weeklyKg = 0
  if (profile.goal === 'lose') {
    const max = weightKg * MAX_LOSS_FRACTION_PER_WEEK
    weeklyKg = -Math.min(Math.max(0, profile.weeklyRateKg), max)
    if (profile.weeklyRateKg > max + 1e-9) limitedBy = 'max-rate'
  } else if (profile.goal === 'gain') {
    const max = weightKg * MAX_GAIN_FRACTION_PER_WEEK
    weeklyKg = Math.min(Math.max(0, profile.weeklyRateKg), max)
    if (profile.weeklyRateKg > max + 1e-9) limitedBy = 'max-rate'
  }

  let dailyDelta = (weeklyKg * KCAL_PER_KG) / 7
  let kcal = tdee + dailyDelta
  const floor = KCAL_FLOOR[profile.sex]
  if (kcal < floor && profile.goal === 'lose') {
    kcal = Math.min(floor, tdee)
    dailyDelta = kcal - tdee
    weeklyKg = (dailyDelta * 7) / KCAL_PER_KG
    limitedBy = 'floor'
  }

  const customKcal = typeof profile.calorieTargetOverride === 'number' && profile.calorieTargetOverride > 0
  if (customKcal) {
    kcal = profile.calorieTargetOverride as number
    dailyDelta = kcal - tdee
    weeklyKg = (dailyDelta * 7) / KCAL_PER_KG
    limitedBy = undefined
  }

  kcal = Math.round(kcal / 10) * 10
  const customMacros = Boolean(profile.macroOverride)
  const macros = profile.macroOverride ?? macrosFor(kcal, profile.goal, weightKg, profile.heightCm)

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
    expectedWeeklyChangeKg: weeklyKg,
    ...(limitedBy ? { limitedBy } : {}),
    customKcal,
    customMacros,
  }
}

/** Maximum heart rate: the person's own value if known, else Tanaka (208 - 0.7 x age). */
export function maxHeartRate(profile: Pick<Profile, 'birthYear' | 'maxHrOverride'>, now?: number): number {
  if (profile.maxHrOverride && profile.maxHrOverride > 100) return profile.maxHrOverride
  return Math.round(208 - 0.7 * ageFromBirthYear(profile.birthYear, now))
}
