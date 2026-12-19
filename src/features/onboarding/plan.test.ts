import { describe, expect, it } from 'vitest'
import { todayISO } from '@/lib/dates'
import { ACTIVITY_LABEL, KCAL_FLOOR } from '@/lib/nutrition/targets'
import type { ActivityLevel, GoalType, UnitSystem } from '@/lib/types'
import { KG_PER_LB, lbToKg } from '@/lib/units'
import {
  aboutErrors,
  arrivalDate,
  birthYearError,
  emptyDraft,
  formatRate,
  goalErrors,
  heightError,
  limitMessage,
  matchPace,
  paceOptions,
  paceRateKg,
  paceSummary,
  planExplanation,
  previewPlan,
  profileFromDraft,
  roughDate,
  targetWeightError,
  targetWeightNote,
  weightError,
  type PaceId,
  type SetupDraft,
} from './plan'

const NOW = new Date(2026, 11, 19, 9, 0).getTime()
const TODAY = todayISO(NOW)

const FILLED: SetupDraft = {
  units: 'metric',
  sex: 'male',
  birthYear: 1996,
  heightCm: 178,
  weightKg: 86,
  activity: 'moderate',
  goal: 'lose',
  targetWeightKg: 79,
  pace: 'steady',
}

describe('plausible ranges', () => {
  it('accepts ordinary answers', () => {
    expect(aboutErrors(FILLED, NOW)).toEqual({})
    expect(goalErrors(FILLED)).toEqual({})
  })

  it('asks for everything that is missing', () => {
    const errors = aboutErrors(emptyDraft('metric'), NOW)
    expect(Object.keys(errors).sort()).toEqual(['birthYear', 'height', 'sex', 'weight'])
    expect(goalErrors(emptyDraft('metric')).goal).toBeDefined()
  })

  it('checks the year of birth', () => {
    expect(birthYearError(null, NOW)).toMatch(/year you were born/)
    expect(birthYearError(1990, NOW)).toBeUndefined()
    expect(birthYearError(2013, NOW)).toBeUndefined()
    expect(birthYearError(1926, NOW)).toBeUndefined()
    expect(birthYearError(1925, NOW)).toMatch(/between 1926 and 2013/)
    expect(birthYearError(2014, NOW)).toMatch(/13 and over/)
    expect(birthYearError(2027, NOW)).toMatch(/between/)
    expect(birthYearError(96, NOW)).toMatch(/between/)
    expect(birthYearError(1990.5, NOW)).toMatch(/between/)
    expect(birthYearError(Number.NaN, NOW)).toBeDefined()
  })

  it('checks height and weight in the person\'s units', () => {
    expect(heightError(178, 'metric')).toBeUndefined()
    expect(heightError(17.8, 'metric')).toBe('Enter a height between 120 cm and 230 cm.')
    expect(heightError(300, 'imperial')).toBe('Enter a height between 3 ft 11 in and 7 ft 7 in.')
    expect(heightError(null, 'metric')).toBe('Enter your height.')
    expect(weightError(86, 'metric')).toBeUndefined()
    expect(weightError(8.6, 'metric')).toBe('Enter a weight between 30 and 300 kg.')
    expect(weightError(lbToKg(700), 'imperial')).toBe('Enter a weight between 67 and 661 lb.')
    expect(weightError(Number.POSITIVE_INFINITY, 'metric')).toBeDefined()
  })

  it('needs a target on the right side of the current weight', () => {
    expect(targetWeightError('maintain', null, 86, 'metric')).toBeUndefined()
    expect(targetWeightError(null, null, 86, 'metric')).toBeUndefined()
    expect(targetWeightError('lose', null, 86, 'metric')).toMatch(/aiming for/)
    expect(targetWeightError('lose', 79, 86, 'metric')).toBeUndefined()
    expect(targetWeightError('lose', 86, 86, 'metric')).toMatch(/below your current 86 kg/)
    expect(targetWeightError('lose', 90, 86, 'metric')).toMatch(/below/)
    expect(targetWeightError('gain', 80, 86, 'metric')).toMatch(/above your current 86 kg/)
    expect(targetWeightError('gain', 90, 86, 'metric')).toBeUndefined()
    expect(targetWeightError('lose', 12, 86, 'metric')).toMatch(/between 30 and 300 kg/)
    // 189.6 lb typed against a current 189.6 lb must not pass because of hidden decimals.
    expect(targetWeightError('lose', lbToKg(189.6) - 0.001, lbToKg(189.6), 'imperial')).toMatch(/below your current 189.6 lb/)
  })

  it('notes a loss target under BMI 18.5 without blocking it', () => {
    expect(targetWeightNote('lose', 79, 178)).toBeUndefined()
    expect(targetWeightNote('lose', 55, 178)).toMatch(/17\.4.*underweight/)
    expect(targetWeightNote('gain', 55, 178)).toBeUndefined()
    expect(targetWeightNote('lose', null, 178)).toBeUndefined()
    expect(targetWeightNote('lose', 55, null)).toBeUndefined()
    expect(targetWeightError('lose', 55, 86, 'metric')).toBeUndefined()
  })
})

describe('paces', () => {
  it('offers three round paces in the person\'s unit, and none for maintaining', () => {
    expect(paceOptions('lose', 'metric').map((o) => [o.title, o.rateKg])).toEqual([['Gentle', 0.25], ['Steady', 0.5], ['Faster', 0.75]])
    expect(paceOptions('lose', 'imperial').map((o) => formatRate(o.rateKg, 'imperial'))).toEqual(['0.5 lb', '1 lb', '1.5 lb'])
    expect(paceOptions('gain', 'metric').map((o) => formatRate(o.rateKg, 'metric'))).toEqual(['0.1 kg', '0.25 kg', '0.4 kg'])
    expect(paceOptions('gain', 'imperial').map((o) => formatRate(o.rateKg, 'imperial'))).toEqual(['0.25 lb', '0.5 lb', '0.75 lb'])
    expect(paceOptions('maintain', 'metric')).toEqual([])
    expect(paceOptions(null, 'metric')).toEqual([])
    expect(paceRateKg('maintain', 'metric', 'faster')).toBe(0)
    expect(paceRateKg('lose', 'imperial', 'steady')).toBeCloseTo(KG_PER_LB, 10)
  })

  it('recognises a stored rate as its pace, whichever unit it was chosen in', () => {
    expect(matchPace('lose', 0.5)).toBe('steady')
    expect(matchPace('lose', KG_PER_LB)).toBe('steady')
    expect(matchPace('lose', 0.75)).toBe('faster')
    expect(matchPace('lose', 1.5 * KG_PER_LB)).toBe('faster')
    expect(matchPace('gain', 0.25)).toBe('steady')
    expect(matchPace('gain', 0.1)).toBe('gentle')
    // 0.25 kg is "Gentle" for losing and "Steady" for gaining.
    expect(matchPace('lose', 0.25)).toBe('gentle')
    expect(matchPace('lose', 0.6)).toBeNull()
    expect(matchPace('lose', 1.2)).toBeNull()
    expect(matchPace('lose', 0)).toBeNull()
    expect(matchPace('maintain', 0)).toBeNull()
    expect(matchPace(null, 0.5)).toBeNull()
    expect(matchPace('lose', Number.NaN)).toBeNull()
    for (const goal of ['lose', 'gain'] as const) {
      for (const units of ['metric', 'imperial'] as const) {
        for (const option of paceOptions(goal, units)) expect(matchPace(goal, option.rateKg)).toBe(option.id)
      }
    }
  })

  it('formats rates without stray digits', () => {
    expect(formatRate(0.5, 'metric')).toBe('0.5 kg')
    expect(formatRate(-0.5, 'metric')).toBe('0.5 kg')
    expect(formatRate(0.4132, 'metric')).toBe('0.41 kg')
    expect(formatRate(KG_PER_LB, 'imperial')).toBe('1 lb')
    expect(formatRate(Number.NaN, 'metric')).toBe('– kg')
  })
})

describe('profileFromDraft', () => {
  it('builds the profile to save', () => {
    expect(profileFromDraft(FILLED, NOW)).toEqual({
      sex: 'male',
      birthYear: 1996,
      heightCm: 178,
      startWeightKg: 86,
      activity: 'moderate',
      units: 'metric',
      goal: 'lose',
      targetWeightKg: 79,
      weeklyRateKg: 0.5,
    })
  })

  it('gives someone maintaining a zero rate and their own weight as the target', () => {
    const profile = profileFromDraft({ ...FILLED, goal: 'maintain', targetWeightKg: 60, pace: 'faster' }, NOW)
    expect(profile).toMatchObject({ goal: 'maintain', weeklyRateKg: 0, targetWeightKg: 86 })
  })

  it('keeps what was typed in pounds and feet without drift', () => {
    const profile = profileFromDraft({ ...FILLED, units: 'imperial', weightKg: lbToKg(189.6), targetWeightKg: lbToKg(175), heightCm: 177.8 }, NOW)!
    expect(profile.startWeightKg).toBe(86)
    expect(profile.targetWeightKg).toBe(79.38)
    expect(profile.heightCm).toBe(177.8)
    expect(profile.weeklyRateKg).toBeCloseTo(KG_PER_LB, 10)
  })

  it('is null until every answer is there and plausible', () => {
    expect(profileFromDraft(emptyDraft('metric'), NOW)).toBeNull()
    for (const patch of [{ sex: null }, { birthYear: null }, { heightCm: null }, { weightKg: null }, { activity: null }, { goal: null }, { targetWeightKg: null }, { targetWeightKg: 95 }, { weightKg: 8 }, { heightCm: 17 }, { birthYear: 2020 }, { weightKg: Number.NaN }] as Partial<SetupDraft>[]) {
      expect(profileFromDraft({ ...FILLED, ...patch }, NOW), JSON.stringify(patch)).toBeNull()
    }
  })
})

describe('previewPlan', () => {
  const profile = profileFromDraft(FILLED, NOW)!

  it('describes the plan that was asked for when no guardrail applies', () => {
    const preview = previewPlan(profile, 86, NOW, TODAY)
    expect(preview.targets.limitedBy).toBeUndefined()
    expect(preview.requestedRateKg).toBe(0.5)
    expect(preview.effectiveRateKg).toBeCloseTo(0.5, 6)
    // 7 kg at 0.5 kg a week is 14 weeks.
    expect(preview.arrival).toBe('2027-03-27')
    expect(paceSummary(preview, 'metric', TODAY)).toBe(`0.5 kg a week, about ${preview.targets.kcal.toLocaleString()} kcal a day, there by late March`)
    expect(limitMessage(preview, profile, 86, 'metric')).toBeNull()
  })

  it('says so when the calorie floor slows the plan', () => {
    const small = profileFromDraft({ ...FILLED, sex: 'female', birthYear: 1966, heightCm: 155, weightKg: 58, activity: 'sedentary', targetWeightKg: 52, pace: 'faster' }, NOW)!
    const preview = previewPlan(small, 58, NOW, TODAY)
    expect(preview.targets.limitedBy).toBe('floor')
    expect(preview.targets.kcal).toBe(Math.min(KCAL_FLOOR.female, preview.targets.tdee))
    expect(preview.effectiveRateKg).toBeLessThan(preview.requestedRateKg)
    const message = limitMessage(preview, small, 58, 'metric')!
    expect(message).toContain('1,200 kcal a day')
    if (preview.effectiveRateKg >= 0.005) {
      expect(message).toContain(`instead of 0.75 kg`)
      expect(paceSummary(preview, 'metric', TODAY)).toContain(formatRate(preview.effectiveRateKg, 'metric'))
    }
  })

  it('says so when the plan cannot produce a loss at all', () => {
    const tiny = profileFromDraft({ ...FILLED, sex: 'female', birthYear: 1940, heightCm: 140, weightKg: 40, activity: 'sedentary', targetWeightKg: 38, pace: 'gentle' }, NOW)!
    const preview = previewPlan(tiny, 40, NOW, TODAY)
    expect(preview.targets.tdee).toBeLessThan(KCAL_FLOOR.female)
    expect(preview.effectiveRateKg).toBe(0)
    expect(preview.arrival).toBeNull()
    expect(paceSummary(preview, 'metric', TODAY)).toMatch(/hold your weight where it is/)
    expect(limitMessage(preview, tiny, 40, 'metric') ?? '').not.toMatch(/NaN|Infinity|undefined/)
  })

  it('says so when the maximum rate slows the plan', () => {
    const light = profileFromDraft({ ...FILLED, weightKg: 62, targetWeightKg: 58, activity: 'very_active', pace: 'faster' }, NOW)!
    const preview = previewPlan(light, 62, NOW, TODAY)
    expect(preview.targets.limitedBy).toBe('max-rate')
    expect(preview.effectiveRateKg).toBeCloseTo(0.62, 6)
    expect(limitMessage(preview, light, 62, 'metric')).toBe(
      'The app plans for losing at most 1% of body weight a week, which is 0.62 kg at your weight, so the pace was slowed from 0.75 kg to 0.62 kg a week.',
    )
    const gain = profileFromDraft({ ...FILLED, goal: 'gain', weightKg: 60, targetWeightKg: 65, pace: 'faster' }, NOW)!
    const gainPreview = previewPlan(gain, 60, NOW, TODAY)
    expect(gainPreview.targets.limitedBy).toBe('max-rate')
    expect(limitMessage(gainPreview, gain, 60, 'metric')).toMatch(/gaining at most 0\.5% of body weight a week, which is 0\.3 kg at your weight.*from 0\.4 kg to 0\.3 kg a week/)
    expect(gainPreview.arrival).not.toBeNull()
  })

  it('gives no date when maintaining', () => {
    const maintain = profileFromDraft({ ...FILLED, goal: 'maintain' }, NOW)!
    const preview = previewPlan(maintain, 86, NOW, TODAY)
    expect(preview.arrival).toBeNull()
    expect(preview.requestedRateKg).toBe(0)
    expect(preview.targets.kcal).toBe(Math.round(preview.targets.tdee / 10) * 10)
  })

  it('explains the plan in two or three sentences', () => {
    const lose = planExplanation(previewPlan(profile, 86, NOW, TODAY), profile, 'metric')
    expect(lose).toHaveLength(3)
    expect(lose[0]).toMatch(/Mifflin-St Jeor formula, times 1\.55/)
    expect(lose[1]).toMatch(/Eating 550 kcal under that should take off about 0\.5 kg a week\./)
    expect(lose[2]).toMatch(/adjusts the target/)

    const maintain = profileFromDraft({ ...FILLED, goal: 'maintain' }, NOW)!
    expect(planExplanation(previewPlan(maintain, 86, NOW, TODAY), maintain, 'metric')[1]).toMatch(/hold your weight/)

    const gain = profileFromDraft({ ...FILLED, goal: 'gain', targetWeightKg: 90 }, NOW)!
    expect(planExplanation(previewPlan(gain, 86, NOW, TODAY), gain, 'imperial')[1]).toMatch(/over that should add about 0\.55 lb a week/)

    const measured = planExplanation(previewPlan(profile, 86, NOW, TODAY, 2900), profile, 'metric')
    expect(measured).toHaveLength(2)
    expect(measured[0]).toMatch(/food logs and weigh-ins.*2,900 kcal/)

    const byHand = { ...profile, calorieTargetOverride: 1837 }
    expect(planExplanation(previewPlan(byHand, 86, NOW, TODAY), byHand, 'metric')[1]).toMatch(/You set the target of 1,837 kcal by hand/)
  })

  it('never lets NaN, Infinity or undefined into a sentence', () => {
    const goals: GoalType[] = ['lose', 'maintain', 'gain']
    const activities = Object.keys(ACTIVITY_LABEL) as ActivityLevel[]
    const unitsList: UnitSystem[] = ['metric', 'imperial']
    const paces: PaceId[] = ['gentle', 'steady', 'faster']
    let checked = 0
    for (const goal of goals) for (const activity of activities) for (const units of unitsList) for (const pace of paces) {
      for (const sex of ['female', 'male'] as const) for (const weightKg of [30, 41, 58, 86, 140, 300]) for (const heightCm of [120, 160, 195, 230]) for (const birthYear of [1926, 1975, 2013]) {
        const targetWeightKg = goal === 'lose' ? Math.max(30, weightKg - 12) : weightKg + 12
        const draft: SetupDraft = { units, sex, birthYear, heightCm, weightKg, activity, goal, targetWeightKg: goal === 'lose' && weightKg === 30 ? null : targetWeightKg, pace }
        const profile = profileFromDraft(draft, NOW)
        if (!profile) continue
        const preview = previewPlan(profile, weightKg, NOW, TODAY)
        const text = [paceSummary(preview, units, TODAY), limitMessage(preview, profile, weightKg, units) ?? '', ...planExplanation(preview, profile, units)].join(' ')
        expect(text, JSON.stringify(draft)).not.toMatch(/NaN|Infinity|undefined|null|–/)
        expect(Number.isFinite(preview.targets.kcal) && preview.targets.kcal > 0).toBe(true)
        expect(preview.effectiveRateKg).toBeGreaterThanOrEqual(0)
        expect(preview.effectiveRateKg).toBeLessThanOrEqual(preview.requestedRateKg + 1e-9)
        if (goal === 'lose' && !preview.targets.customKcal) expect(preview.targets.kcal).toBeGreaterThanOrEqual(Math.min(KCAL_FLOOR[sex], Math.round(preview.targets.tdee / 10) * 10))
        checked += 1
      }
    }
    expect(checked).toBeGreaterThan(5000)
  })
})

describe('arrival dates', () => {
  it('counts whole days at a steady rate', () => {
    expect(arrivalDate(86, 79, -0.5, '2026-12-19')).toBe('2027-03-27')
    expect(arrivalDate(60, 62, 0.25, '2026-12-19')).toBe('2027-02-13')
    expect(arrivalDate(80, 79.9, -0.5, '2026-12-19')).toBe('2026-12-21')
  })

  it('is null when there is nothing to project', () => {
    expect(arrivalDate(86, undefined, -0.5, TODAY)).toBeNull()
    expect(arrivalDate(86, 86, -0.5, TODAY)).toBeNull()
    expect(arrivalDate(86, 79, 0, TODAY)).toBeNull()
    expect(arrivalDate(86, 79, 0.5, TODAY)).toBeNull()
    expect(arrivalDate(86, 90, -0.5, TODAY)).toBeNull()
    expect(arrivalDate(Number.NaN, 79, -0.5, TODAY)).toBeNull()
    // 150 kg at 0.25 kg a week is 600 weeks, past the five-year horizon.
    expect(arrivalDate(300, 150, -0.25, TODAY)).toBeNull()
  })

  it('says dates loosely, adding the year when it is far off', () => {
    const month = (iso: string) => new Intl.DateTimeFormat(undefined, { month: 'long' }).format(new Date(`${iso}T12:00:00`))
    expect(roughDate('2027-03-05', '2026-12-19')).toBe(`early ${month('2027-03-05')}`)
    expect(roughDate('2027-03-15', '2026-12-19')).toBe(`mid-${month('2027-03-15')}`)
    expect(roughDate('2027-03-27', '2026-12-19')).toBe(`late ${month('2027-03-27')}`)
    expect(roughDate('2028-06-25', '2026-12-19')).toBe(`late ${month('2028-06-25')} 2028`)
  })
})
