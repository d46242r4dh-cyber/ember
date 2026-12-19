import { describe, expect, it } from 'vitest'
import type { ActivityLevel, Profile } from '../types'
import {
  ACTIVITY_FACTOR,
  ACTIVITY_LABEL,
  bmi,
  bmrMifflin,
  computeTargets,
  formulaBmr,
  formulaTdee,
  KCAL_FLOOR,
  KCAL_PER_KG,
  macrosFor,
  MAX_GAIN_FRACTION_PER_WEEK,
  MAX_LOSS_FRACTION_PER_WEEK,
  maxHeartRate,
  referenceWeightKg,
} from './targets'

/** Mid-2026, so someone born in 1996 is 30. */
const NOW = new Date(2026, 5, 15, 12).getTime()

function profile(patch: Partial<Profile> = {}): Profile {
  return {
    id: 'me',
    sex: 'male',
    birthYear: 1996,
    heightCm: 180,
    startWeightKg: 80,
    activity: 'moderate',
    units: 'metric',
    goal: 'maintain',
    weeklyRateKg: 0,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

describe('bmrMifflin', () => {
  it.each([
    // 10 x kg + 6.25 x cm - 5 x age + 5 (male) or - 161 (female)
    ['male', 80, 180, 30, 1780],
    ['female', 60, 165, 30, 1320.25],
    ['male', 100, 190, 45, 1967.5],
    ['female', 70, 170, 50, 1351.5],
  ] as const)('%s %d kg %d cm %d y -> %d kcal', (sex, kg, cm, age, expected) => {
    expect(bmrMifflin(sex, kg, cm, age)).toBeCloseTo(expected, 6)
  })

  it('differs by 166 kcal between the sexes, all else equal', () => {
    expect(bmrMifflin('male', 70, 170, 40) - bmrMifflin('female', 70, 170, 40)).toBe(166)
  })
})

describe('activity factors', () => {
  it('are the standard multipliers', () => {
    expect(ACTIVITY_FACTOR).toEqual({ sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9 })
  })

  it.each(Object.keys(ACTIVITY_FACTOR) as ActivityLevel[])('scale expenditure for %s', (activity) => {
    const t = computeTargets(profile({ activity }), 80, { now: NOW })
    expect(t.bmr).toBe(1780)
    expect(t.tdee).toBe(Math.round(1780 * ACTIVITY_FACTOR[activity]))
    expect(t.tdeeSource).toBe('formula')
    expect(ACTIVITY_LABEL[activity].title.length).toBeGreaterThan(0)
  })

  it('formulaTdee is resting expenditure times the factor', () => {
    expect(formulaBmr(profile(), 80, NOW)).toBe(1780)
    expect(formulaTdee(profile(), 80, NOW)).toBeCloseTo(2759, 6)
  })
})

describe('bmi and reference weight', () => {
  it('computes BMI', () => {
    expect(bmi(80, 180)).toBeCloseTo(24.69, 2)
    expect(bmi(80, 0)).toBe(0)
    expect(bmi(Number.NaN, 180)).toBe(0)
  })

  it('caps the reference weight at BMI 30', () => {
    expect(referenceWeightKg(80, 180)).toBe(80)
    expect(referenceWeightKg(130, 180)).toBeCloseTo(97.2, 6)
    expect(referenceWeightKg(97.2, 180)).toBeCloseTo(97.2, 6)
  })
})

describe('computeTargets: goals and rate limits', () => {
  it('maintains at expenditure, rounded to 10 kcal, whatever rate is stored', () => {
    const t = computeTargets(profile({ weeklyRateKg: 0.5 }), 80, { now: NOW })
    expect(t.kcal).toBe(2760)
    expect(t.dailyDeltaKcal).toBe(0)
    expect(t.expectedWeeklyChangeKg).toBe(0)
    expect(t.limitedBy).toBeUndefined()
    expect(t.customKcal).toBe(false)
    expect(t.customMacros).toBe(false)
  })

  it('plans a deficit of 7700 kcal per kg for a loss goal', () => {
    const t = computeTargets(profile({ goal: 'lose', weeklyRateKg: 0.5 }), 80, { now: NOW })
    expect(KCAL_PER_KG).toBe(7700)
    expect(t.dailyDeltaKcal).toBe(-550)
    expect(t.kcal).toBe(2210)
    expect(t.expectedWeeklyChangeKg).toBeCloseTo(-0.5, 9)
    expect(t.limitedBy).toBeUndefined()
  })

  it('limits loss to 1% of body weight per week', () => {
    expect(MAX_LOSS_FRACTION_PER_WEEK).toBe(0.01)
    const t = computeTargets(profile({ goal: 'lose', weeklyRateKg: 1.5 }), 80, { now: NOW })
    expect(t.expectedWeeklyChangeKg).toBeCloseTo(-0.8, 9)
    expect(t.dailyDeltaKcal).toBe(-880)
    expect(t.kcal).toBe(1880)
    expect(t.limitedBy).toBe('max-rate')
  })

  it('does not flag a loss rate exactly at the limit', () => {
    const t = computeTargets(profile({ goal: 'lose', weeklyRateKg: 0.8 }), 80, { now: NOW })
    expect(t.expectedWeeklyChangeKg).toBeCloseTo(-0.8, 9)
    expect(t.limitedBy).toBeUndefined()
  })

  it('limits gain to 0.5% of body weight per week', () => {
    expect(MAX_GAIN_FRACTION_PER_WEEK).toBe(0.005)
    const limited = computeTargets(profile({ goal: 'gain', weeklyRateKg: 0.5 }), 80, { now: NOW })
    expect(limited.expectedWeeklyChangeKg).toBeCloseTo(0.4, 9)
    expect(limited.dailyDeltaKcal).toBe(440)
    expect(limited.kcal).toBe(3200)
    expect(limited.limitedBy).toBe('max-rate')

    const within = computeTargets(profile({ goal: 'gain', weeklyRateKg: 0.25 }), 80, { now: NOW })
    expect(within.expectedWeeklyChangeKg).toBeCloseTo(0.25, 9)
    expect(within.dailyDeltaKcal).toBe(275)
    expect(within.limitedBy).toBeUndefined()
  })

  it('treats a negative or broken rate as zero', () => {
    for (const weeklyRateKg of [-1, Number.NaN, Number.POSITIVE_INFINITY * 0]) {
      const t = computeTargets(profile({ goal: 'lose', weeklyRateKg }), 80, { now: NOW })
      expect(t.kcal).toBe(2760)
      expect(t.expectedWeeklyChangeKg).toBe(0)
      expect(t.limitedBy).toBeUndefined()
    }
  })
})

describe('computeTargets: calorie floors', () => {
  it('floors are 1200 kcal for women and 1500 for men', () => {
    expect(KCAL_FLOOR).toEqual({ female: 1200, male: 1500 })
  })

  it('stops a woman\'s target at 1200 kcal and reports the slower pace', () => {
    const p = profile({ sex: 'female', heightCm: 165, activity: 'sedentary', goal: 'lose', weeklyRateKg: 0.6 })
    const t = computeTargets(p, 60, { now: NOW })
    // BMR 1320.25, TDEE 1584.3; the requested 660 kcal deficit would land at 924.
    expect(t.kcal).toBe(1200)
    expect(t.limitedBy).toBe('floor')
    expect(t.dailyDeltaKcal).toBe(-384)
    expect(t.expectedWeeklyChangeKg).toBeCloseTo((-384.3 * 7) / 7700, 6)
  })

  it('stops a man\'s target at 1500 kcal', () => {
    const p = profile({ heightCm: 165, activity: 'sedentary', goal: 'lose', weeklyRateKg: 0.6 })
    const t = computeTargets(p, 60, { now: NOW })
    expect(t.kcal).toBe(1500)
    expect(t.limitedBy).toBe('floor')
  })

  it('reports the floor rather than the rate limit when both apply', () => {
    const p = profile({ sex: 'female', heightCm: 165, activity: 'sedentary', goal: 'lose', weeklyRateKg: 2 })
    expect(computeTargets(p, 60, { now: NOW }).limitedBy).toBe('floor')
  })

  it('never plans a deficit below the floor across a sweep of people', () => {
    for (const sex of ['female', 'male'] as const) {
      for (let kg = 40; kg <= 160; kg += 15) {
        for (const activity of Object.keys(ACTIVITY_FACTOR) as ActivityLevel[]) {
          for (const weeklyRateKg of [0, 0.25, 0.5, 1, 2]) {
            const t = computeTargets(profile({ sex, activity, goal: 'lose', weeklyRateKg, heightCm: 165 }), kg, { now: NOW })
            // At or above the floor, unless maintenance itself is lower (then no deficit is planned at all).
            expect(t.kcal).toBeGreaterThanOrEqual(Math.min(KCAL_FLOOR[sex], Math.round(t.tdee / 10) * 10))
            expect(-t.expectedWeeklyChangeKg).toBeLessThanOrEqual(kg * MAX_LOSS_FRACTION_PER_WEEK + 1e-9)
            expect(t.kcal).toBeLessThanOrEqual(t.tdee + 5)
          }
        }
      }
    }
  })

  it('gives maintenance, not a surplus, to someone whose expenditure is under the floor', () => {
    const p = profile({ sex: 'female', birthYear: 1946, heightCm: 150, activity: 'sedentary', goal: 'lose', weeklyRateKg: 0.3 })
    // BMR 776.5, TDEE 931.8
    const t = computeTargets(p, 40, { now: NOW })
    expect(t.kcal).toBe(930)
    expect(t.dailyDeltaKcal).toBe(0)
    expect(t.limitedBy).toBe('floor')
  })

  it('does not claim the floor limited a plan that asked for no deficit', () => {
    const p = profile({ sex: 'female', birthYear: 1946, heightCm: 150, activity: 'sedentary', goal: 'lose', weeklyRateKg: 0 })
    const t = computeTargets(p, 40, { now: NOW })
    expect(t.kcal).toBe(930)
    expect(t.limitedBy).toBeUndefined()
  })

  it('does not apply the floor to maintenance or gain', () => {
    const p = profile({ sex: 'female', birthYear: 1946, heightCm: 150, activity: 'sedentary' })
    expect(computeTargets(p, 40, { now: NOW }).kcal).toBe(930)
    expect(computeTargets({ ...p, goal: 'gain', weeklyRateKg: 0.1 }, 40, { now: NOW }).kcal).toBe(1040)
  })
})

describe('computeTargets: manual overrides', () => {
  it('uses a manual calorie target exactly as typed and clears limitedBy', () => {
    const p = profile({ goal: 'lose', weeklyRateKg: 2, calorieTargetOverride: 1837 })
    const t = computeTargets(p, 80, { now: NOW })
    expect(t.kcal).toBe(1837)
    expect(t.customKcal).toBe(true)
    expect(t.limitedBy).toBeUndefined()
    expect(t.dailyDeltaKcal).toBe(1837 - 2759)
    expect(t.expectedWeeklyChangeKg).toBeCloseTo(((1837 - 2759) * 7) / 7700, 9)
    expect(t.fiberG).toBe(26)
  })

  it('ignores an override that is not a positive number', () => {
    for (const calorieTargetOverride of [0, -500, Number.NaN]) {
      const t = computeTargets(profile({ calorieTargetOverride }), 80, { now: NOW })
      expect(t.customKcal).toBe(false)
      expect(t.kcal).toBe(2760)
    }
  })

  it('uses manual macros as given', () => {
    const t = computeTargets(profile({ macroOverride: { proteinG: 150, carbsG: 300, fatG: 70 } }), 80, { now: NOW })
    expect(t).toMatchObject({ proteinG: 150, carbsG: 300, fatG: 70, customMacros: true, kcal: 2760 })
  })

  it('cleans broken manual macros instead of passing them on', () => {
    const t = computeTargets(profile({ macroOverride: { proteinG: Number.NaN, carbsG: -5, fatG: 70.4 } }), 80, { now: NOW })
    expect(t).toMatchObject({ proteinG: 0, carbsG: 0, fatG: 70 })
  })
})

describe('macrosFor', () => {
  it.each([
    ['lose', 2.0, 160],
    ['maintain', 1.6, 128],
    ['gain', 1.8, 144],
  ] as const)('sizes protein for %s at %d g per kg', (goal, _perKg, expected) => {
    expect(macrosFor(2800, goal, 80, 180).proteinG).toBe(expected)
  })

  it('splits 2210 kcal for an 80 kg person losing weight', () => {
    // protein 160 g; fat max(48, 0.27 x 2210 / 9 = 66.3); carbs take the remaining 973 kcal
    expect(macrosFor(2210, 'lose', 80, 180)).toEqual({ proteinG: 160, fatG: 66, carbsG: 243 })
  })

  it('sizes protein and fat on the BMI-30 weight for heavier people', () => {
    const m = macrosFor(2800, 'lose', 130, 180)
    expect(m.proteinG).toBe(194) // 2.0 x 97.2
    expect(m.fatG).toBe(84) // 27% of energy beats 0.6 x 97.2 = 58
  })

  it('uses 0.6 g of fat per kg when that is more than 27% of energy', () => {
    // 0.6 x 90 = 54 g; 27% of 1500 kcal is 45 g; the 40% cap is 66.7 g
    expect(macrosFor(1500, 'maintain', 90, 180).fatG).toBe(54)
  })

  it('uses 27% of energy for fat when that is more', () => {
    expect(macrosFor(3000, 'maintain', 70, 180).fatG).toBe(90)
  })

  it('caps protein and fat at 40% of energy each', () => {
    // 1200 kcal, 90 kg: protein 180 -> 120 g (480 kcal); fat 54 -> 53.3 g (480 kcal); carbs get the last 240 kcal
    expect(macrosFor(1200, 'lose', 90, 180)).toEqual({ proteinG: 120, fatG: 53, carbsG: 60 })
  })

  it('adds up to the calorie target within rounding', () => {
    for (const kcal of [1200, 1500, 1880, 2210, 2760, 3200, 4000]) {
      for (const goal of ['lose', 'maintain', 'gain'] as const) {
        const m = macrosFor(kcal, goal, 80, 180)
        expect(Math.abs(4 * m.proteinG + 4 * m.carbsG + 9 * m.fatG - kcal)).toBeLessThanOrEqual(9)
      }
    }
  })

  it('gives zeros, not NaN or negatives, for unusable input', () => {
    for (const args of [[0, 80, 180], [-500, 80, 180], [Number.NaN, 80, 180], [2000, Number.NaN, 180], [2000, 80, Number.NaN]] as const) {
      const m = macrosFor(args[0], 'lose', args[1], args[2])
      for (const v of Object.values(m)) {
        expect(Number.isFinite(v)).toBe(true)
        expect(v).toBeGreaterThanOrEqual(0)
      }
    }
    expect(macrosFor(-500, 'lose', 80, 180)).toEqual({ proteinG: 0, carbsG: 0, fatG: 0 })
  })
})

describe('computeTargets: fibre', () => {
  it.each([
    [{ goal: 'lose', weeklyRateKg: 0.5 }, 2210, 31],
    [{}, 2760, 39],
    [{ calorieTargetOverride: 1000 }, 1000, 14],
  ] as const)('is 14 g per 1000 kcal', (patch, kcal, fiberG) => {
    const t = computeTargets(profile(patch), 80, { now: NOW })
    expect(t.kcal).toBe(kcal)
    expect(t.fiberG).toBe(fiberG)
  })
})

describe('computeTargets: measured expenditure', () => {
  it('replaces the formula value and keeps BMR', () => {
    const t = computeTargets(profile({ goal: 'lose', weeklyRateKg: 0.5 }), 80, { now: NOW, measuredTdee: 2500 })
    expect(t.tdee).toBe(2500)
    expect(t.tdeeSource).toBe('measured')
    expect(t.bmr).toBe(1780)
    expect(t.kcal).toBe(1950)
    expect(t.dailyDeltaKcal).toBe(-550)
  })

  it.each([null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, 800, 7000, 12000, -2000])('ignores an unusable measured value (%s)', (measuredTdee) => {
    const t = computeTargets(profile(), 80, { now: NOW, measuredTdee })
    expect(t.tdee).toBe(2759)
    expect(t.tdeeSource).toBe('formula')
  })

  it('still applies the floor when the measured value is low', () => {
    const p = profile({ sex: 'female', heightCm: 165, goal: 'lose', weeklyRateKg: 0.5 })
    const t = computeTargets(p, 60, { now: NOW, measuredTdee: 1500 })
    expect(t.kcal).toBe(1200)
    expect(t.limitedBy).toBe('floor')
    expect(t.dailyDeltaKcal).toBe(-300)
  })

  it('does not let a measured burn under the floor take a plan to lose under it', () => {
    // 60 kg, 160 cm, 30, mostly sitting: maintenance 1537 by the formula. Logs of 1,100 kcal at a flat weight measure about 1,160.
    const p = profile({ sex: 'female', heightCm: 160, activity: 'sedentary', goal: 'lose', weeklyRateKg: 0.5 })
    const t = computeTargets(p, 60, { now: NOW, measuredTdee: 1160 })
    expect(t).toMatchObject({ kcal: 1200, tdee: 1160, tdeeSource: 'measured', limitedBy: 'floor', dailyDeltaKcal: 0, expectedWeeklyChangeKg: 0 })
  })

  it('goes under the floor on a measured burn only as far as the formula maintenance does', () => {
    // 48 kg, 152 cm, 65, mostly sitting: BMR 944, maintenance 1133 by the formula, under the floor.
    const p = profile({ sex: 'female', birthYear: 1961, heightCm: 152, activity: 'sedentary', goal: 'lose', weeklyRateKg: 0.25 })
    expect(computeTargets(p, 48, { now: NOW }).kcal).toBe(1130)
    const t = computeTargets(p, 48, { now: NOW, measuredTdee: 892 })
    expect(t).toMatchObject({ kcal: 1130, tdee: 892, limitedBy: 'floor', dailyDeltaKcal: 0, expectedWeeklyChangeKg: 0 })
  })

  it('leaves maintenance and gain on the measured burn, as before', () => {
    const p = profile({ sex: 'female', heightCm: 160, activity: 'sedentary' })
    expect(computeTargets(p, 60, { now: NOW, measuredTdee: 1160 }).kcal).toBe(1160)
    expect(computeTargets({ ...p, goal: 'gain', weeklyRateKg: 0.1 }, 60, { now: NOW, measuredTdee: 1160 }).kcal).toBe(1270)
  })
})

describe('computeTargets: input hardening', () => {
  it('falls back to the starting weight when the weight is unusable', () => {
    for (const weight of [Number.NaN, 0, -70, Number.POSITIVE_INFINITY]) {
      expect(computeTargets(profile(), weight, { now: NOW }).bmr).toBe(1780)
    }
  })

  it('never returns NaN or Infinity, whatever the profile holds', () => {
    const broken = profile({ heightCm: Number.NaN, birthYear: Number.NaN, startWeightKg: Number.NaN, weeklyRateKg: Number.NaN, goal: 'lose' })
    for (const weight of [Number.NaN, 5, 80, 5000]) {
      const t = computeTargets(broken, weight, { now: NOW })
      for (const value of Object.values(t)) {
        if (typeof value === 'number') expect(Number.isFinite(value)).toBe(true)
      }
      expect(t.kcal).toBeGreaterThan(0)
    }
  })
})

describe('maxHeartRate', () => {
  it('estimates from age with Tanaka (208 - 0.7 x age)', () => {
    expect(maxHeartRate({ birthYear: 1996 }, NOW)).toBe(187)
    expect(maxHeartRate({ birthYear: 1966 }, NOW)).toBe(166)
  })

  it('prefers a known value over 100', () => {
    expect(maxHeartRate({ birthYear: 1996, maxHrOverride: 195 }, NOW)).toBe(195)
    expect(maxHeartRate({ birthYear: 1996, maxHrOverride: 90 }, NOW)).toBe(187)
  })
})
