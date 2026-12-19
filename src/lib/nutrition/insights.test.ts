import { describe, expect, it } from 'vitest'
import { addDays, formatMonthDay, startOfDayMs } from '../dates'
import { slotForTime } from '../queries'
import type { ISODate, MealEntry, Nutrients, Profile, WeightEntry } from '../types'
import { formatKcal, formatWeight } from '../units'
import type { TdeeEstimate } from './adaptive'
import {
  belowFloor,
  buildInsights,
  connectBand,
  goalProgress,
  INSIGHT_RULES,
  insightDays,
  logFirstMeal,
  lossOverLimit,
  losingTooFast,
  lowReadiness,
  MAX_TITLE_LENGTH,
  overTarget,
  pickProteinFoods,
  proteinGap,
  recentIntake,
  shortSleep,
  stalled,
  streakMilestone,
  tdeeAdjusted,
  trainingConsistent,
  weighInDue,
  workoutNudge,
  type Insight,
  type InsightDay,
  type InsightInput,
} from './insights'
import { confidentPaceKg, estimatePace } from './pace'
import { projectGoal, type GoalStatus, type Projection } from './projection'
import { computeTargets, KCAL_FLOOR } from './targets'
import { weightTrend, type TrendPoint } from './trend'

const NOW = new Date(2026, 5, 15, 9).getTime()
const TODAY: ISODate = '2026-06-15'
const ago = (n: number): ISODate => addDays(TODAY, -n)

const PROFILE: Profile = {
  id: 'me',
  sex: 'male',
  birthYear: 1996,
  heightCm: 180,
  startWeightKg: 85,
  activity: 'moderate',
  units: 'metric',
  goal: 'lose',
  targetWeightKg: 75,
  weeklyRateKg: 0.5,
  createdAt: startOfDayMs(ago(30)),
  updatedAt: 0,
}

/** For the 80 kg profile above: BMR 1780, formula expenditure 2759, target 2210 kcal, protein 160 g. */
const TARGETS = computeTargets(PROFILE, 80, { now: NOW })
const FORMULA_TDEE = 2759

const food = (kcal: number, proteinG = 0): Nutrients => ({ kcal, proteinG, carbsG: 0, fatG: 0 })

/** The 14 days before today, each logged at the given energy (null means nothing logged), listed from yesterday backwards. */
function days(...kcals: (number | null)[]): InsightDay[] {
  return kcals.map((kcal, i) => ({ date: ago(i + 1), totals: food(kcal ?? 0), logged: kcal !== null })).reverse()
}

/** A trend with a weigh-in every day, ending today at `endKg` after moving `perWeekKg` a week. */
function trendOf(endKg: number, perWeekKg: number, length = 30): TrendPoint[] {
  return Array.from({ length }, (_, i) => {
    const kg = endKg - (perWeekKg / 7) * (length - 1 - i)
    return { date: ago(length - 1 - i), kg, trendKg: kg }
  })
}

function projection(status: GoalStatus, patch: Partial<Projection> = {}): Projection {
  return { remainingKg: 5, doneFraction: 0.5, plannedDate: null, projectedDate: null, status, weeksLeftPlanned: null, weeksLeftProjected: null, ...patch }
}

/** A quiet day on which no rule has anything to say. */
function input(patch: Partial<InsightInput> = {}): InsightInput {
  return {
    today: TODAY,
    hourNow: 9,
    profile: PROFILE,
    targets: TARGETS,
    todayTotals: food(0),
    recentDays: days(...Array.from({ length: 14 }, () => 2200)),
    trend: trendOf(80, -0.2),
    weeklyRateKg: -0.2,
    projection: projection('behind'),
    tdeeEstimate: null,
    adaptiveTargets: true,
    lastWeighInDaysAgo: 0,
    workoutsLast7Days: 2,
    lastWorkoutDaysAgo: 1,
    readiness: 70,
    sleepMinLastNight: 450,
    streak: { current: 5, best: 9 },
    hasBand: true,
    ...patch,
  }
}

const estimate = (tdee: number, confidence: TdeeEstimate['confidence'] = 'high'): TdeeEstimate =>
  ({ tdee, confidence, windowDays: 28, completeDays: 26, weighIns: 20, meanIntakeKcal: 2200, trendChangeKg: -1, from: ago(28), to: ago(1) })

const BANNED = /\b(cheat\w*|bad|guilt\w*|junk|naughty)\b/i
/** Advice the app must never give: making up for food by skipping meals or exercising it off. */
const COMPENSATION = /\b(skip\w*|burn (it )?off|make up for|compensat\w*|earn\w*|work it off|punish\w*)\b/i

/** Everything the brief demands of the copy, checked on one insight. */
function expectGoodCopy(insight: Insight): void {
  const text = `${insight.title} | ${insight.body} | ${insight.action?.label ?? ''}`
  expect(insight.id).toMatch(/^[a-z][a-z-]+$/)
  expect(insight.title.length, insight.title).toBeLessThanOrEqual(MAX_TITLE_LENGTH)
  expect(insight.title.length).toBeGreaterThan(0)
  expect(insight.title, 'sentence case').toMatch(/^[A-Z0-9]/)
  expect(insight.title.slice(1), 'sentence case').not.toMatch(/ [A-Z][a-z]+ [A-Z][a-z]/)
  expect(insight.title).not.toMatch(/[.!]$/)
  expect(insight.body).toMatch(/\.$/)
  // One or two sentences: a full stop followed by a space or the end.
  expect((insight.body.match(/[.?](\s|$)/g) ?? []).length, insight.body).toBeLessThanOrEqual(2)
  expect(text).not.toMatch(/NaN|Infinity|undefined|null|\[object/)
  expect(text).not.toContain('!')
  expect(text).not.toContain('–')
  expect(text).not.toMatch(BANNED)
  expect(text).not.toMatch(COMPENSATION)
  expect(text).not.toMatch(/ {2}|\( | \)| \.| ,/)
  if (insight.action) expect(insight.action.label.length).toBeGreaterThan(0)
}

/** Runs a rule and, when it speaks, checks the copy. */
function run(rule: (i: InsightInput) => Insight | null, i: InsightInput): Insight | null {
  const insight = rule(i)
  if (insight) expectGoodCopy(insight)
  return insight
}

describe('the quiet day used as a baseline', () => {
  it('has nothing to say', () => {
    expect(TARGETS).toMatchObject({ bmr: 1780, tdee: FORMULA_TDEE, kcal: 2210, proteinG: 160 })
    expect(buildInsights(input())).toEqual([])
  })
})

describe('a. first meal', () => {
  it.each([
    ['09:00, nothing logged', { hourNow: 9 }, false],
    ['10:00, nothing logged', { hourNow: 10 }, true],
    ['23:00, nothing logged', { hourNow: 23 }, true],
    ['10:00, a meal logged', { hourNow: 10, todayTotals: food(420, 30) }, false],
    ['10:00, only protein logged', { hourNow: 10, todayTotals: food(0, 20) }, false],
    ['10:00, today marked as logged with empty totals', { hourNow: 10, recentDays: [{ date: TODAY, totals: food(0), logged: true }] }, false],
    ['10:00, yesterday logged but not today', { hourNow: 10, recentDays: days(2200) }, true],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(logFirstMeal, input(patch)) !== null).toBe(fires)
  })

  it('names today\'s targets', () => {
    const i = run(logFirstMeal, input({ hourNow: 11 }))
    expect(i).toMatchObject({ id: 'log-first-meal', tone: 'info', action: { kind: 'log-meal' } })
    expect(i?.body).toContain(`${formatKcal(2210)} kcal`)
    expect(i?.body).toContain('160 g of protein')
  })
})

describe('b. protein gap', () => {
  // Target 160 g and 2210 kcal: the gap must exceed 56 g while under 884 kcal are left.
  it.each([
    ['14:00, big gap', 14, 60, 1500, false],
    ['15:00, big gap, little room', 15, 60, 1500, true],
    ['gap of exactly 35% of the target', 18, 104, 1500, false],
    ['gap just over 35%', 18, 103, 1500, true],
    ['exactly 40% of calories left', 18, 60, 1326, false],
    ['just under 40% of calories left', 18, 60, 1327, true],
    ['nothing eaten yet', 18, 0, 0, false],
    ['protein target already met', 18, 170, 2000, false],
    ['calories already over target', 20, 60, 2500, true],
  ])('%s', (_label, hourNow, proteinG, kcal, fires) => {
    expect(run(proteinGap, input({ hourNow, todayTotals: food(kcal, proteinG) })) !== null).toBe(fires)
  })

  it('says how much is left and sizes the foods to it', () => {
    const i = run(proteinGap, input({ hourNow: 16, todayTotals: food(1500, 101.4) }))
    // 59 g to go: a scoop of whey (24) and a chicken breast (35)
    expect(i).toMatchObject({ id: 'protein-gap', tone: 'info', title: '59 g of protein still to go today', action: { kind: 'log-meal' } })
    expect(i?.body).toBe(`You are at 101 of 160 g of protein, with 59 g to go and about ${formatKcal(710)} kcal left. A scoop of whey (about 24 g) and a chicken breast (about 35 g) would cover it.`)
  })

  it('is honest when two foods do not cover the gap', () => {
    const i = run(proteinGap, input({ hourNow: 16, todayTotals: food(1500, 40) }))
    expect(i?.body).toContain('120 g to go')
    expect(i?.body).toContain('A tin of tuna (about 25 g) and a chicken breast (about 35 g) would cover about 60 g of it.')
  })

  it('suggests a single food when the day\'s calories are nearly used up', () => {
    const i = run(proteinGap, input({ hourNow: 20, todayTotals: food(2100, 90) }))
    expect(i?.body).toContain('A chicken breast (about 35 g) would cover about 35 g of it.')
    expect(run(proteinGap, input({ hourNow: 20, todayTotals: food(2400, 90) }))?.body).not.toContain('kcal left')
  })

  it.each([
    [20, ['200 g of Greek yogurt']],
    [22, ['200 g of Greek yogurt']],
    [24, ['a scoop of whey']],
    [30, ['a tin of tuna']],
    [35, ['a chicken breast']],
    [45, ['200 g of Greek yogurt', 'a tin of tuna']],
    [50, ['a scoop of whey', 'a tin of tuna']],
    [58, ['a scoop of whey', 'a chicken breast']],
    [60, ['a tin of tuna', 'a chicken breast']],
    [140, ['a tin of tuna', 'a chicken breast']],
  ])('pickProteinFoods(%d g)', (gap, names) => {
    expect(pickProteinFoods(gap).map((f) => f.name)).toEqual(names)
  })

  it('pickProteinFoods handles one food and odd input', () => {
    expect(pickProteinFoods(140, 1).map((f) => f.name)).toEqual(['a chicken breast'])
    expect(pickProteinFoods(Number.NaN)).toHaveLength(1)
    expect(pickProteinFoods(-10)).toHaveLength(1)
  })
})

describe('recentIntake', () => {
  it('averages complete days before today inside the span', () => {
    // BMR 1780: a day counts from 1068 kcal.
    const recentDays = [...days(2000, 2400, 500, null, 1068, 1067, 2600, 9000), { date: TODAY, totals: food(5000), logged: true }]
    expect(recentIntake(input({ recentDays }), 7)).toEqual({ days: 4, meanKcal: (2000 + 2400 + 1068 + 2600) / 4 })
    expect(recentIntake(input({ recentDays }), 14)?.days).toBe(5)
    expect(recentIntake(input({ recentDays: [] }), 7)).toBeNull()
    expect(recentIntake(input({ recentDays: days(Number.NaN, 20_000) }), 7)).toBeNull()
  })
})

describe('c. intake over target while losing', () => {
  // Target 2210 kcal: 10% over is 2431.
  it.each([
    ['exactly 10% over', { recentDays: days(2431, 2431, 2431, 2431) }, false],
    ['just more than 10% over', { recentDays: days(2440, 2440, 2440, 2440) }, true],
    ['only three complete days', { recentDays: days(2700, 2700, 2700) }, false],
    ['four complete days among seven', { recentDays: days(2700, null, 2700, 400, 2700, null, 2700) }, true],
    ['high days older than a week do not count', { recentDays: days(2200, 2200, 2200, 2200, 2200, 2200, 2200, 3500, 3500, 3500, 3500) }, false],
    ['today does not count', { recentDays: [...days(2200, 2200, 2200, 2200), { date: TODAY, totals: food(6000), logged: true }] }, false],
    ['goal is to maintain', { recentDays: days(2700, 2700, 2700, 2700), profile: { ...PROFILE, goal: 'maintain' } }, false],
    ['goal is to gain', { recentDays: days(2700, 2700, 2700, 2700), profile: { ...PROFILE, goal: 'gain' } }, false],
    ['weight is on track anyway', { recentDays: days(2700, 2700, 2700, 2700), projection: projection('on-track') }, false],
    ['weight is ahead of plan', { recentDays: days(2700, 2700, 2700, 2700), projection: projection('ahead') }, false],
    ['stalled', { recentDays: days(2700, 2700, 2700, 2700), projection: projection('stalled') }, true],
    ['no weight data yet', { recentDays: days(2700, 2700, 2700, 2700), projection: projection('no-data') }, true],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(overTarget, input(patch)) !== null).toBe(fires)
  })

  it('states the overshoot, what it means per week, and both options', () => {
    const i = run(overTarget, input({ recentDays: days(2440, 2440, 2440, 2440, 2440) }))
    expect(i).toMatchObject({ id: 'over-target', tone: 'info', action: { kind: 'open-targets' } })
    // 230 kcal a day is 230 x 7 / 7700 = 0.21 kg a week
    expect(i?.body).toContain(`averaged ${formatKcal(2440)} kcal, about 230 above your ${formatKcal(2210)} kcal target`)
    expect(i?.body).toContain(`${formatWeight(0.21, 'metric', 2)} a week`)
    expect(i?.body).toContain('trim a little')
    expect(i?.body).toContain('accept a slower pace')
  })

  it('uses pounds for someone on imperial units', () => {
    const i = run(overTarget, input({ recentDays: days(2440, 2440, 2440, 2440), profile: { ...PROFILE, units: 'imperial' } }))
    expect(i?.body).toContain('0.5 lb a week')
    expect(i?.body).not.toContain(' kg')
  })

  it('never asks anyone to trim toward a target that is under the calorie floor', () => {
    const profile: Profile = { ...PROFILE, calorieTargetOverride: 1000 }
    const targets = computeTargets(profile, 80, { now: NOW })
    expect(targets.kcal).toBe(1000)
    expect(overTarget(input({ profile, targets, recentDays: days(1400, 1400, 1400, 1400) }))).toBeNull()
  })
})

describe('d. losing too fast', () => {
  // Trend at 80 kg: 1% is 0.8 kg a week.
  it.each([
    ['losing exactly 1% a week', { weeklyRateKg: -0.8 }, false],
    ['losing just over 1% a week', { weeklyRateKg: -0.81 }, true],
    ['losing 1.5 kg a week', { weeklyRateKg: -1.5 }, true],
    ['no measured rate', { weeklyRateKg: null }, false],
    ['gaining', { weeklyRateKg: 1.2 }, false],
    ['rate is NaN', { weeklyRateKg: Number.NaN }, false],
    ['no trend: falls back to the starting weight (85 kg)', { weeklyRateKg: -0.84, trend: [] }, false],
    ['no trend, over 1% of the starting weight', { weeklyRateKg: -0.86, trend: [] }, true],
    ['also for a maintenance goal', { weeklyRateKg: -1, profile: { ...PROFILE, goal: 'maintain' } }, true],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(losingTooFast, input(patch)) !== null).toBe(fires)
  })

  it('warns with the numbers and suggests eating more', () => {
    const i = run(losingTooFast, input({ weeklyRateKg: -1.1 }))
    expect(i).toMatchObject({ id: 'losing-too-fast', tone: 'warn', action: { kind: 'open-targets' } })
    // It speaks of the weigh-ins: the trend line drawn on Progress moves at a different rate.
    expect(i?.body).toContain(`Your weigh-ins show you losing about ${formatWeight(1.1, 'metric', 2)} a week`)
    expect(i?.body).not.toMatch(/trend/i)
    expect(i?.body).toContain(`(${formatWeight(0.8, 'metric', 2)})`)
    // 0.3 kg a week over the limit is 330 kcal a day, rounded up to 350
    expect(i?.body).toContain('Eating about 350 kcal more a day')
  })

  it.each([
    [-0.81, 100],
    [-0.95, 200],
    [-1.5, 500],
    [-4, 500],
  ])('sizes the suggestion between 100 and 500 kcal: %d kg a week', (rate, extra) => {
    expect(run(losingTooFast, input({ weeklyRateKg: rate }))?.body).toContain(`about ${extra} kcal more a day`)
  })

  it.each([
    ['gain', 'while your goal is to gain'],
    ['maintain', 'while your goal is to keep your weight'],
  ] as const)('names a goal to %s and does not offer a slower loss as the way back', (goal, words) => {
    const i = run(losingTooFast, input({ weeklyRateKg: -1.1, profile: { ...PROFILE, goal } }))
    expect(i).toMatchObject({ id: 'losing-too-fast', tone: 'warn', title: 'Weight is coming off too fast', action: { kind: 'open-targets' } })
    expect(i?.body).toBe(
      `Your weigh-ins show you losing about ${formatWeight(1.1, 'metric', 2)} a week ${words}, more than 1% of your body weight (${formatWeight(0.8, 'metric', 2)}). Eating more would protect your muscle and energy; your targets show how much.`,
    )
    expect(i?.body).not.toMatch(/bring it back to a pace/)
  })

  it('uses pounds for someone on imperial units', () => {
    const i = run(losingTooFast, input({ weeklyRateKg: -1.1, profile: { ...PROFILE, units: 'imperial' } }))
    expect(i?.body).toContain('losing about 2.4 lb a week')
    expect(i?.body).toContain('(1.8 lb)')
  })

  it('gives the goal card the same figures, and none when it does not warn', () => {
    const over = lossOverLimit(input({ weeklyRateKg: -1.1 }))
    expect(over?.lossKg).toBeCloseTo(1.1, 9)
    expect(over?.limitKg).toBeCloseTo(0.8, 9)
    expect(lossOverLimit(input({ weeklyRateKg: -0.7 }))).toBeNull()
    expect(lossOverLimit(input({ weeklyRateKg: null }))).toBeNull()
  })

  it('says nothing once the last weigh-in is more than a week old, as the pace is on hold', () => {
    // Three weeks of losing 2 kg a week, ending today or eight days ago.
    const weighIns = (lastAgo: number): WeightEntry[] =>
      Array.from({ length: 22 }, (_, i) => ({ id: `w${i}`, date: ago(lastAgo + 21 - i), time: 0, kg: Math.round((84 - (2 / 7) * i) * 10) / 10 }))
    const fresh = estimatePace(weighIns(0), TODAY)
    const stale = estimatePace(weighIns(8), TODAY)
    expect(run(losingTooFast, input({ pace: fresh }))).not.toBeNull()
    expect(stale).toMatchObject({ reason: 'stale', daysSinceWeighIn: 8 })
    expect(run(losingTooFast, input({ pace: stale }))).toBeNull()
    expect(lossOverLimit(input({ pace: stale }))).toBeNull()
  })
})

describe('e. intake below the calorie floor', () => {
  // Male: floor 1500 kcal. A day counts as complete from 1068 kcal.
  it.each([
    ['average exactly at the floor', { recentDays: days(1500, 1500, 1500, 1500) }, false],
    ['average just under the floor', { recentDays: days(1499, 1499, 1499, 1499) }, true],
    ['only three complete days', { recentDays: days(1200, 1200, 1200) }, false],
    ['four complete days', { recentDays: days(1200, 1200, 1200, 1200) }, true],
    ['half-logged days are not evidence of under-eating', { recentDays: days(600, 400, 900, 700, 500, 300) }, false],
    ['half-logged days are left out of the average', { recentDays: days(1600, 1600, 1600, 1600, 300, 300, 300) }, false],
    ['low days older than a week do not count', { recentDays: days(1800, 1800, 1800, 1800, 1800, 1800, 1800, 1100, 1100, 1100, 1100) }, false],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(belowFloor, input(patch)) !== null).toBe(fires)
  })

  it('uses the floor for the person\'s sex', () => {
    const profile: Profile = { ...PROFILE, sex: 'female', heightCm: 165 }
    const targets = computeTargets(profile, 60, { now: NOW })
    const at = (kcal: number) => run(belowFloor, input({ profile, targets, recentDays: days(kcal, kcal, kcal, kcal) }))
    expect(at(1300)).toBeNull()
    expect(at(1200)).toBeNull()
    expect(at(1199)?.body).toContain(`under the ${formatKcal(1200)} kcal this app treats as a minimum`)
  })

  it('warns and points toward the target, never below the floor', () => {
    const i = run(belowFloor, input({ recentDays: days(1300, 1250, 1350, 1300, 1300) }))
    expect(i).toMatchObject({ id: 'below-floor', tone: 'warn', action: { kind: 'log-meal' } })
    expect(i?.body).toContain(`averaged ${formatKcal(1300)} kcal over the last 5 days of full logging`)
    expect(i?.body).toContain(`toward your ${formatKcal(2210)} kcal target`)

    // A target set by hand under the floor is named as what needs raising, never as an amount to eat.
    const profile: Profile = { ...PROFILE, calorieTargetOverride: 1000 }
    const low = run(belowFloor, input({ profile, targets: computeTargets(profile, 80, { now: NOW }), recentDays: days(1300, 1300, 1300, 1300) }))
    expect(low).toMatchObject({ title: 'Intake is below a safe minimum', action: { kind: 'open-targets' } })
    expect(low?.body).toBe(
      `Your logged intake averaged ${formatKcal(1300)} kcal over the last 4 days of full logging, and your target is set at ${formatKcal(1000)} kcal, both under the ${formatKcal(1500)} kcal this app treats as a minimum. If those logs are complete, raising both to at least ${formatKcal(1500)} kcal will protect your energy and muscle.`,
    )
    expect(low?.body).not.toMatch(/(toward|up to) your/)
    if (low) expectGoodCopy(low)
  })

  describe('when the app\'s own plan is under the floor because maintenance is', () => {
    // 48 kg, 152 cm, 65, mostly sitting: BMR 944, maintenance 1133, so the plan to lose is 1130 kcal.
    const profile: Profile = { ...PROFILE, sex: 'female', birthYear: 1961, heightCm: 152, startWeightKg: 48, activity: 'sedentary', targetWeightKg: 45, weeklyRateKg: 0.25 }
    const targets = computeTargets(profile, 48, { now: NOW })
    const at = (...kcals: number[]) => run(belowFloor, input({ profile, targets, recentDays: days(...kcals) }))

    it('is the plan the test expects', () => {
      expect(targets).toMatchObject({ kcal: 1130, limitedBy: 'floor', customKcal: false })
    })

    it('stays quiet while she eats her plan', () => {
      expect(at(1130, 1130, 1130, 1130, 1130, 1130, 1130)).toBeNull()
      expect(at(1180, 1150, 1130, 1140)).toBeNull()
    })

    it('still warns below the plan, names the plan, and never asks for more than the plan', () => {
      const i = at(900, 900, 900, 900)
      expect(i).toMatchObject({ id: 'below-floor', tone: 'warn', title: 'Intake is below your plan', action: { kind: 'log-meal' } })
      expect(i?.body).toBe(
        `Your logged intake averaged 900 kcal over the last 4 days of full logging, under your plan of ${formatKcal(1130)} kcal, which is already below the ${formatKcal(1200)} kcal this app usually treats as a minimum. If those logs are complete, eating up to your plan will protect your energy and muscle.`,
      )
      expect(i?.body).not.toMatch(/to at least|toward your/)
      if (i) expectGoodCopy(i)
    })

    it('holds a target set by hand under the floor to the floor, as before', () => {
      const own: Profile = { ...profile, calorieTargetOverride: 1130 }
      expect(run(belowFloor, input({ profile: own, targets: computeTargets(own, 48, { now: NOW }), recentDays: days(1130, 1130, 1130, 1130) }))).not.toBeNull()
    })
  })

  describe('a day with breakfast, lunch and dinner logged is complete, whatever its total', () => {
    // 62 kg woman of 24: BMR 1370, so a day under 822 kcal is "half-logged" by energy alone. Her plan is 1,330 kcal.
    const profile: Profile = { ...PROFILE, sex: 'female', birthYear: 2002, heightCm: 165, startWeightKg: 62, activity: 'light', targetWeightKg: 55 }
    const targets = computeTargets(profile, 62, { now: NOW })
    /** Days of three logged main meals at the given totals (null: nothing logged), from yesterday back. */
    const meals = (...kcals: (number | null)[]): InsightDay[] => days(...kcals).map((d) => ({ ...d, mainMeals: d.logged }))

    it('warns someone who logs three small meals a day', () => {
      const i = run(belowFloor, input({ profile, targets, recentDays: meals(750, 750, 750, 750, 750, 750, 750) }))
      expect(i).toMatchObject({ id: 'below-floor', tone: 'warn' })
      expect(i?.body).toContain(`averaged 750 kcal over the last 7 days of full logging, under the ${formatKcal(1200)} kcal`)
      expect(i?.body).toContain(`toward your ${formatKcal(targets.kcal)} kcal target`)
      if (i) expectGoodCopy(i)
    })

    it('stays silent for the same totals when a main meal is missing', () => {
      const partial = days(750, 750, 750, 750, 750, 750, 750).map((d) => ({ ...d, mainMeals: false }))
      expect(run(belowFloor, input({ profile, targets, recentDays: partial }))).toBeNull()
      // Scattered 300-900 kcal days with meals missing stay silent, as before.
      expect(run(belowFloor, input({ profile, targets, recentDays: days(600, 400, 900, 700, 500, 300) }))).toBeNull()
    })

    it('counts a three-meal day beside days that reach the energy mark', () => {
      const mixed = [...meals(700, 700), ...days(1300, 1300)].map((d, i) => ({ ...d, date: ago(4 - i) }))
      expect(recentIntake(input({ profile, targets, recentDays: mixed }), 7)).toEqual({ days: 4, meanKcal: 1000 })
      // A three-meal day with no energy at all, or a typing mistake, is still left out.
      const odd = [...meals(0, 12_000), ...days(1300, 1300)].map((d, i) => ({ ...d, date: ago(4 - i) }))
      expect(recentIntake(input({ profile, targets, recentDays: odd }), 7)).toEqual({ days: 2, meanKcal: 1300 })
    })

    it('needs four complete days, as before', () => {
      expect(run(belowFloor, input({ profile, targets, recentDays: meals(750, 750, 750) }))).toBeNull()
      expect(run(belowFloor, input({ profile, targets, recentDays: meals(750, 750, 750, 750) }))).not.toBeNull()
    })

    it('uses the same days for intake over target and a flat trend', () => {
      // Over target (2,210 kcal for this man): four big days alone average 2,600, but with three
      // three-meal days of 1,000 kcal the week averages 1,914, under the target.
      const week = [...days(2600, 2600, 2600, 2600), ...meals(1000, 1000, 1000)].map((d, i) => ({ ...d, date: ago(7 - i) }))
      expect(run(overTarget, input({ recentDays: week }))).toBeNull()
      expect(run(overTarget, input({ recentDays: week.map((d) => ({ ...d, mainMeals: false })) }))).not.toBeNull()
      // A flat trend: seven three-meal days count toward the seven complete days the rule needs.
      const flat = input({ trend: trendOf(82, 0.02), weeklyRateKg: 0.02, projection: projection('stalled'), recentDays: meals(1000, 1000, 1000, 1000, 1000, 1000, 1000) })
      expect(run(stalled, flat)?.body).toContain(`logs average ${formatKcal(1000)} kcal`)
      expect(run(stalled, { ...flat, recentDays: days(1000, 1000, 1000, 1000, 1000, 1000, 1000) })).toBeNull()
    })
  })
})

describe('insightDays: a main meal is a meal, wherever the clock filed it', () => {
  // The man above: resting energy 1,780 kcal, so a main meal counts from 178 kcal.
  const bmr = TARGETS.bmr
  /** A meal logged as it is eaten, at hh:mm, n days ago, filed where the app files it by default. */
  const at = (daysAgo: number, hour: number, minute: number, kcal: number, extra: Partial<MealEntry> = {}): MealEntry => {
    const date = ago(daysAgo)
    const time = startOfDayMs(date) + (hour * 60 + minute) * 60_000
    return { id: `m${daysAgo}-${hour}${minute}`, date, time, slot: slotForTime(time), title: 'Food', items: [], totals: food(kcal, 20), createdAt: time, updatedAt: time, ...extra }
  }
  const full = (meals: MealEntry[]) => insightDays(meals, ago(1), ago(1), bmr)[0]?.mainMeals

  it('is the threshold the tests expect', () => {
    expect(bmr).toBe(1780)
  })

  it('does not let a snack the clock filed as dinner stand in for a forgotten dinner', () => {
    expect(slotForTime(at(1, 17, 30, 150).time)).toBe('dinner')
    expect(full([at(1, 8, 0, 400), at(1, 12, 30, 450), at(1, 17, 30, 150)])).toBe(false)
    expect(full([at(1, 8, 0, 400), at(1, 12, 30, 450), at(1, 16, 30, 150)])).toBe(false)
    // A real dinner, or a small one beside a snack, makes the day full.
    expect(full([at(1, 8, 0, 400), at(1, 12, 30, 450), at(1, 19, 0, 300)])).toBe(true)
    expect(full([at(1, 8, 0, 400), at(1, 12, 30, 450), at(1, 17, 30, 150), at(1, 19, 30, 100)])).toBe(true)
  })

  it('counts a late lunch the clock filed as a snack', () => {
    expect(slotForTime(at(1, 15, 15, 250).time)).toBe('snack')
    expect(full([at(1, 8, 0, 200), at(1, 15, 15, 250), at(1, 19, 0, 300)])).toBe(true)
    expect(full([at(1, 8, 0, 200), at(1, 13, 0, 250), at(1, 19, 0, 300)])).toBe(true)
    // A snack eaten later than that, or one logged for the day afterwards, is still a snack.
    expect(full([at(1, 8, 0, 200), at(1, 22, 30, 250), at(1, 19, 0, 300)])).toBe(false)
    const addedNextMorning = at(1, 15, 30, 250, { createdAt: startOfDayMs(ago(0)) + 9 * 3_600_000 })
    expect(full([at(1, 8, 0, 200), addedNextMorning, at(1, 19, 0, 300)])).toBe(false)
  })

  it('does not count a snack typed in later the same day as lunch: it stays a snack', () => {
    const time = startOfDayMs(ago(1)) + (15 * 60 + 30) * 60_000
    // Typed in at 21:00 for 15:30.
    const typedLater = at(1, 15, 30, 250, { createdAt: startOfDayMs(ago(1)) + 21 * 3_600_000 })
    expect(full([at(1, 8, 0, 200), typedLater, at(1, 19, 0, 300)])).toBe(false)
    // Saved within half an hour of eating it, as it was eaten: still a late lunch.
    const savedSoon = at(1, 15, 30, 250, { createdAt: time + 25 * 60_000 })
    expect(full([at(1, 8, 0, 200), savedSoon, at(1, 19, 0, 300)])).toBe(true)
    // An hour later is no longer "as it was eaten".
    const savedLater = at(1, 15, 30, 250, { createdAt: time + 60 * 60_000 })
    expect(full([at(1, 8, 0, 200), savedLater, at(1, 19, 0, 300)])).toBe(false)
  })

  it('trusts a slot chosen by hand, and adds up the meals logged under it', () => {
    const lunch = { slot: 'lunch' as const }
    expect(full([at(1, 8, 0, 200), at(1, 9, 0, 100, lunch), at(1, 9, 5, 100, lunch), at(1, 19, 0, 300)])).toBe(true)
    expect(full([at(1, 8, 0, 200), at(1, 9, 0, 100, lunch), at(1, 19, 0, 300)])).toBe(false)
  })

  it('without a resting energy, any energy in each main meal counts', () => {
    const meals = [at(1, 8, 0, 40), at(1, 12, 30, 40), at(1, 19, 0, 40)]
    expect(insightDays(meals, ago(1), ago(1))[0]?.mainMeals).toBe(true)
    expect(insightDays(meals.slice(0, 2), ago(1), ago(1))[0]?.mainMeals).toBe(false)
  })
})

describe('f. stalled with a logged deficit', () => {
  // Formula expenditure 2759 kcal: a 200 kcal deficit means logs averaging 2559 or less.
  const stalledDay = (patch: Partial<InsightInput> = {}): InsightInput => input({
    trend: trendOf(82, 0.02),
    weeklyRateKg: 0.02,
    projection: projection('stalled'),
    recentDays: days(...Array.from({ length: 13 }, () => 2300)),
    ...patch,
  })

  it.each([
    ['flat for a month with a clear logged deficit', {}, true],
    ['deficit of exactly 200 kcal', { recentDays: days(...Array.from({ length: 13 }, () => 2559)) }, true],
    ['deficit of 199 kcal', { recentDays: days(...Array.from({ length: 13 }, () => 2560)) }, false],
    ['logs show no deficit', { recentDays: days(...Array.from({ length: 13 }, () => 2800)) }, false],
    ['only 20 days of trend', { trend: trendOf(82, 0.02, 20) }, false],
    ['exactly 21 days of trend', { trend: trendOf(82, 0.02, 21) }, true],
    ['only six complete days of logging', { recentDays: days(2300, 2300, 2300, 2300, 2300, 2300) }, false],
    ['seven complete days of logging', { recentDays: days(2300, 2300, 2300, 2300, 2300, 2300, 2300) }, true],
    ['last weigh-in eight days ago', { lastWeighInDaysAgo: 8 }, false],
    ['last weigh-in a week ago', { lastWeighInDaysAgo: 7 }, true],
    ['never weighed in', { lastWeighInDaysAgo: null }, false],
    ['trend is still moving', { weeklyRateKg: -0.1 }, false],
    ['no measured rate', { weeklyRateKg: null }, false],
    ['projection says behind, not stalled', { projection: projection('behind') }, false],
    ['goal is to gain', { profile: { ...PROFILE, goal: 'gain' } }, false],
    ['goal is to maintain', { profile: { ...PROFILE, goal: 'maintain' } }, false],
    ['too few weigh-ins in the last three weeks', { trend: trendOf(82, 0.02).map((p, i) => (i % 10 === 0 ? p : { ...p, kg: null })) }, false],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(stalled, stalledDay(patch)) !== null).toBe(fires)
  })

  it('suggests checking the logging, with the numbers, and never eating less', () => {
    const i = run(stalled, stalledDay())
    expect(i).toMatchObject({ id: 'stalled', tone: 'info', action: { kind: 'open-progress' } })
    expect(i?.body).toContain(`held near ${formatWeight(82, 'metric')} for three weeks`)
    expect(i?.body).toContain(`logs average ${formatKcal(2300)} kcal, about 459 under the ${formatKcal(2759)} kcal the formula says you burn`)
    expect(i?.body).toContain('cooking oils, drinks and weekends')
    expect(i?.body).not.toMatch(/eat less|cut|reduce|lower|fewer/i)
    expect(i?.body).not.toContain('your own data')
  })

  it('mentions the measured expenditure when there is one', () => {
    const i = run(stalled, stalledDay({ tdeeEstimate: estimate(2320, 'low') }))
    expect(i?.body).toContain(`your own data puts your daily burn nearer ${formatKcal(2320)} kcal.`)
  })
})

describe('g. measured expenditure differs from the formula', () => {
  // Formula 2759 kcal: 8% is 220.7 kcal.
  const adjusted = computeTargets(PROFILE, 80, { now: NOW, measuredTdee: 2950 })

  it.each([
    ['7.97% higher', { tdeeEstimate: estimate(2979), targets: adjusted }, false],
    ['8.01% higher', { tdeeEstimate: estimate(2980), targets: adjusted }, true],
    ['8.01% lower', { tdeeEstimate: estimate(2538), targets: adjusted }, true],
    ['7.97% lower', { tdeeEstimate: estimate(2539), targets: adjusted }, false],
    ['medium confidence', { tdeeEstimate: estimate(3100, 'medium'), targets: adjusted }, true],
    ['low confidence', { tdeeEstimate: estimate(3100, 'low'), targets: adjusted }, false],
    ['no estimate', { tdeeEstimate: null, targets: adjusted }, false],
    ['adaptive targets on but the plan is still on the formula', { tdeeEstimate: estimate(3100) }, false],
    ['adaptive targets off', { tdeeEstimate: estimate(3100), adaptiveTargets: false }, true],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(tdeeAdjusted, input(patch)) !== null).toBe(fires)
  })

  it('gives both numbers and says the targets moved', () => {
    const i = run(tdeeAdjusted, input({ tdeeEstimate: estimate(3000), targets: adjusted }))
    expect(i).toMatchObject({ id: 'tdee-adjusted', tone: 'info', title: 'You burn more than the formula predicts', action: { kind: 'open-targets' } })
    expect(i?.body).toBe(`Your logs and weight trend over the last 28 days put your daily burn at about ${formatKcal(3000)} kcal, against ${formatKcal(2759)} kcal from the formula. Your plan now works from ${formatKcal(2950)} kcal, and your targets have moved with it.`)
  })

  it('says so when the measured value is lower', () => {
    const targets = computeTargets(PROFILE, 80, { now: NOW, measuredTdee: 2500 })
    expect(run(tdeeAdjusted, input({ tdeeEstimate: estimate(2450), targets }))?.title).toBe('You burn less than the formula predicts')
  })

  it('says the targets could follow when adaptive targets are off', () => {
    const i = run(tdeeAdjusted, input({ tdeeEstimate: estimate(3000), adaptiveTargets: false }))
    expect(i?.body).toContain('Adaptive targets are off, so your plan still uses the formula; you can turn them on in your targets.')
    expect(i?.body).not.toContain('moved')
  })

  it('does not claim a manual calorie target moved', () => {
    const profile: Profile = { ...PROFILE, calorieTargetOverride: 2000 }
    const targets = computeTargets(profile, 80, { now: NOW, measuredTdee: 2950 })
    const i = run(tdeeAdjusted, input({ profile, targets, tdeeEstimate: estimate(3000) }))
    expect(i?.body).toContain(`Your calorie target is set by hand, so it stays at ${formatKcal(2000)} kcal.`)
  })
})

describe('h. weigh-in due', () => {
  it.each([
    ['today', 0, false],
    ['three days ago', 3, false],
    ['four days ago', 4, true],
    ['three weeks ago', 21, true],
    ['never', null, true],
    ['NaN', Number.NaN, false],
    ['negative', -2, false],
  ])('last weigh-in %s', (_label, lastWeighInDaysAgo, fires) => {
    expect(run(weighInDue, input({ lastWeighInDaysAgo })) !== null).toBe(fires)
  })

  it('says how long it has been', () => {
    const i = run(weighInDue, input({ lastWeighInDaysAgo: 6 }))
    expect(i).toMatchObject({ id: 'weigh-in-due', tone: 'info', title: 'No weigh-in for 6 days', action: { kind: 'log-weight' } })
    expect(i?.body).toContain('Your last weigh-in was 6 days ago.')
    expect(run(weighInDue, input({ lastWeighInDaysAgo: null }))?.title).toBe('Add a weigh-in to start your trend')
  })
})

describe('i. goal progress', () => {
  it.each([
    ['reached', { projection: projection('reached', { remainingKg: 0, doneFraction: 1 }) }, 'You reached your goal weight'],
    ['ahead', { projection: projection('ahead'), weeklyRateKg: -0.7 }, 'Ahead of plan'],
    ['on track', { projection: projection('on-track'), weeklyRateKg: -0.5 }, 'On track for your goal'],
    ['behind', { projection: projection('behind') }, null],
    ['stalled', { projection: projection('stalled') }, null],
    ['wrong way', { projection: projection('wrong-way') }, null],
    ['no data', { projection: projection('no-data') }, null],
    ['ahead, but losing faster than 1% a week', { projection: projection('ahead'), weeklyRateKg: -0.9 }, null],
    ['on track, but losing faster than 1% a week', { projection: projection('on-track'), weeklyRateKg: -0.9 }, null],
    ['on track without a measured rate', { projection: projection('on-track'), weeklyRateKg: null }, null],
    ['on track without a trend', { projection: projection('on-track'), trend: [] }, null],
    ['reached without a target on the profile', { projection: projection('reached'), profile: { ...PROFILE, targetWeightKg: undefined } }, null],
    ['gaining ahead of plan within 0.5% a week', { projection: projection('ahead'), weeklyRateKg: 0.4, profile: { ...PROFILE, goal: 'gain' } }, 'Ahead of plan'],
    ['gaining faster than 0.5% a week', { projection: projection('ahead'), weeklyRateKg: 0.45, profile: { ...PROFILE, goal: 'gain' } }, null],
  ] as [string, Partial<InsightInput>, string | null][])('%s', (_label, patch, title) => {
    const i = run(goalProgress, input(patch))
    expect(i?.title ?? null).toBe(title)
    if (i) expect(i).toMatchObject({ id: 'goal-progress', tone: 'good' })
  })

  it('gives the pace and the projected date', () => {
    const projected = addDays(TODAY, 70)
    const i = run(goalProgress, input({ projection: projection('on-track', { projectedDate: projected }), weeklyRateKg: -0.5 }))
    expect(i?.body).toBe(`Your trend is moving ${formatWeight(0.5, 'metric', 2)} a week, in line with your plan. At this pace you reach ${formatWeight(75, 'metric')} around ${formatMonthDay(projected)}.`)
    expect(i?.action?.kind).toBe('open-progress')
  })

  it('compares with the plan when ahead and adds the year for a date next year', () => {
    const projected = addDays(TODAY, 250)
    const i = run(goalProgress, input({ projection: projection('ahead', { projectedDate: projected }), weeklyRateKg: -0.7 }))
    expect(i?.body).toContain(`moving ${formatWeight(0.7, 'metric', 2)} a week against a planned ${formatWeight(0.5, 'metric', 2)}.`)
    expect(i?.body).toContain(`around ${formatMonthDay(projected)} 2027.`)
  })

  it('leaves the date out when there is none', () => {
    const i = run(goalProgress, input({ projection: projection('on-track'), weeklyRateKg: -0.5 }))
    expect(i?.body).toBe(`Your trend is moving ${formatWeight(0.5, 'metric', 2)} a week, in line with your plan.`)
  })

  it('tells someone who reached the goal where they are', () => {
    const i = run(goalProgress, input({ trend: trendOf(74.9, -0.3), projection: projection('reached') }))
    expect(i?.body).toContain(`Your trend is at ${formatWeight(74.9, 'metric')}, which meets your ${formatWeight(75, 'metric')} goal.`)
    expect(i?.action?.kind).toBe('open-targets')
  })

  it('tells someone maintaining how close they are, in their units', () => {
    // As setup and goal settings store it: the weight being kept is the target.
    const profile: Profile = { ...PROFILE, goal: 'maintain', targetWeightKg: 85, units: 'imperial' }
    const i = run(goalProgress, input({ profile, trend: trendOf(85.4, 0), weeklyRateKg: 0, projection: projection('on-track') }))
    expect(i?.title).toBe('Holding steady')
    expect(i?.body).toBe('Your trend is at 188.3 lb, 0.9 lb from the 187.4 lb you set out to hold.')
    const exact = run(goalProgress, input({ profile, trend: trendOf(85, 0), weeklyRateKg: null, projection: projection('on-track') }))
    expect(exact?.body).toBe('Your trend is at 187.4 lb, right at the 187.4 lb you set out to hold.')
  })

  it('measures someone who switched to maintain after reaching a goal against the weight they keep, not where they started', () => {
    const profile: Profile = { ...PROFILE, goal: 'maintain', startWeightKg: 86, targetWeightKg: 77.5 }
    const i = run(goalProgress, input({ profile, trend: trendOf(77.6, 0), weeklyRateKg: 0, projection: projection('on-track') }))
    expect(i?.body).toBe(`Your trend is at ${formatWeight(77.6, 'metric')}, ${formatWeight(0.1, 'metric')} from the ${formatWeight(77.5, 'metric')} you set out to hold.`)
  })
})

describe('j. training', () => {
  it.each([
    ['yesterday', { lastWorkoutDaysAgo: 1 }, false],
    ['three days ago', { lastWorkoutDaysAgo: 3 }, false],
    ['four days ago', { lastWorkoutDaysAgo: 4 }, true],
    ['four days ago, readiness 39', { lastWorkoutDaysAgo: 4, readiness: 39 }, false],
    ['four days ago, readiness 40', { lastWorkoutDaysAgo: 4, readiness: 40 }, true],
    ['four days ago, no readiness data', { lastWorkoutDaysAgo: 4, readiness: null }, true],
    ['four days ago, no band at all', { lastWorkoutDaysAgo: 4, readiness: undefined }, true],
    ['never trained with the app', { lastWorkoutDaysAgo: null }, false],
  ] as [string, Partial<InsightInput>, boolean][])('nudge: last workout %s', (_label, patch, fires) => {
    expect(run(workoutNudge, input(patch)) !== null).toBe(fires)
  })

  it('says how long it has been', () => {
    const i = run(workoutNudge, input({ lastWorkoutDaysAgo: 5 }))
    expect(i).toMatchObject({ id: 'workout-nudge', tone: 'info', title: 'No workout for 5 days', action: { kind: 'start-workout' } })
    expect(i?.body).toContain('Your last workout was 5 days ago.')
  })

  it.each([
    ['two workouts', { workoutsLast7Days: 2 }, false],
    ['three workouts', { workoutsLast7Days: 3 }, true],
    ['six workouts', { workoutsLast7Days: 6 }, true],
    ['three workouts, the last four days ago', { workoutsLast7Days: 3, lastWorkoutDaysAgo: 4 }, false],
    ['NaN', { workoutsLast7Days: Number.NaN }, false],
  ] as [string, Partial<InsightInput>, boolean][])('praise: %s', (_label, patch, fires) => {
    expect(run(trainingConsistent, input(patch)) !== null).toBe(fires)
  })

  it('counts the workouts', () => {
    const i = run(trainingConsistent, input({ workoutsLast7Days: 4 }))
    expect(i).toMatchObject({ id: 'training-consistent', tone: 'good', title: '4 workouts in the last 7 days' })
    expect(i?.body).toContain('You trained 4 times in the last 7 days.')
  })
})

describe('k. recovery', () => {
  it.each([
    [0, true],
    [39, true],
    [39.9, true],
    [40, false],
    [85, false],
    [null, false],
    [undefined, false],
    [Number.NaN, false],
    [-5, false],
  ])('readiness %s', (readiness, fires) => {
    expect(run(lowReadiness, input({ readiness })) !== null).toBe(fires)
  })

  it('suggests an easier day with the number', () => {
    const i = run(lowReadiness, input({ readiness: 32 }))
    expect(i).toMatchObject({ id: 'low-readiness', tone: 'info', action: { kind: 'open-recover' } })
    expect(i?.body).toContain('Your readiness is 32 out of 100.')
    expect(i?.body).toContain('easier day')
  })

  it.each([
    [359, true],
    [200, true],
    [360, false],
    [480, false],
    [0, false],
    [null, false],
    [undefined, false],
    [Number.NaN, false],
  ])('sleep of %s minutes', (sleepMinLastNight, fires) => {
    expect(run(shortSleep, input({ sleepMinLastNight })) !== null).toBe(fires)
  })

  it('says how long the night was and what that does', () => {
    const i = run(shortSleep, input({ sleepMinLastNight: 320 }))
    expect(i).toMatchObject({ id: 'short-sleep', tone: 'info', title: 'Short night: 5 h 20 min of sleep', action: { kind: 'open-recover' } })
    expect(i?.body).toContain('You slept 5 h 20 min last night.')
    expect(i?.body).toMatch(/appetite.*recovery/)
  })
})

describe('l. streak milestones', () => {
  it.each([
    [0, false], [6, false], [7, true], [8, false], [14, true], [15, false], [30, true], [60, true], [99, false], [100, true], [101, false], [Number.NaN, false],
  ])('a streak of %d days', (current, fires) => {
    expect(run(streakMilestone, input({ streak: { current, best: Math.max(current || 0, 20) } })) !== null).toBe(fires)
  })

  it('compares with the best run', () => {
    const record = run(streakMilestone, input({ streak: { current: 30, best: 30 } }))
    expect(record).toMatchObject({ id: 'streak-milestone', tone: 'good', title: '30 days of logging in a row' })
    expect(record?.body).toBe('You have logged your meals 30 days running, your longest run so far.')
    expect(run(streakMilestone, input({ streak: { current: 14, best: 45 } }))?.body).toBe('You have logged your meals 14 days running. Your longest run so far is 45 days.')
  })
})

describe('m. band', () => {
  const createdDaysAgo = (n: number): Profile => ({ ...PROFILE, createdAt: startOfDayMs(ago(n)) + 3_600_000 })

  it.each([
    ['no band after six days', { hasBand: false, profile: createdDaysAgo(6) }, false],
    ['no band after a week', { hasBand: false, profile: createdDaysAgo(7) }, true],
    ['no band after a month', { hasBand: false }, true],
    ['band connected', { hasBand: true }, false],
    ['profile without a creation time', { hasBand: false, profile: { ...PROFILE, createdAt: 0 } }, false],
    ['profile with a broken creation time', { hasBand: false, profile: { ...PROFILE, createdAt: Number.NaN } }, false],
  ] as [string, Partial<InsightInput>, boolean][])('%s', (_label, patch, fires) => {
    expect(run(connectBand, input(patch)) !== null).toBe(fires)
  })

  it('is a single low-key note', () => {
    const i = run(connectBand, input({ hasBand: false }))
    expect(i).toMatchObject({ id: 'connect-band', tone: 'info', action: { kind: 'connect-band' } })
    expect(i?.body).toContain('for 30 days')
    expect(i?.body).toContain('sleep and heart-rate tracking')
  })
})

describe('buildInsights', () => {
  /** A day on which many rules fire at once. */
  const busy = (patch: Partial<InsightInput> = {}): InsightInput => input({
    hourNow: 17,
    todayTotals: food(1600, 50),
    recentDays: days(1300, 1300, 1300, 1300, 1300),
    weeklyRateKg: -1.2,
    lastWeighInDaysAgo: 5,
    lastWorkoutDaysAgo: 6,
    readiness: 55,
    sleepMinLastNight: 300,
    streak: { current: 7, best: 7 },
    hasBand: false,
    ...patch,
  })

  it('puts warnings first, then things to do, then good news', () => {
    const all = buildInsights(busy(), 20)
    expect(all.map((i) => i.id)).toEqual([
      'below-floor', 'losing-too-fast', 'protein-gap', 'short-sleep', 'weigh-in-due', 'workout-nudge', 'connect-band', 'streak-milestone',
    ])
    expect(all.map((i) => i.tone)).toEqual(['warn', 'warn', 'info', 'info', 'info', 'info', 'info', 'good'])
    all.forEach(expectGoodCopy)
  })

  it('returns three by default and respects the limit', () => {
    expect(buildInsights(busy()).map((i) => i.id)).toEqual(['below-floor', 'losing-too-fast', 'protein-gap'])
    expect(buildInsights(busy(), 1).map((i) => i.id)).toEqual(['below-floor'])
    expect(buildInsights(busy(), 0)).toEqual([])
    expect(buildInsights(busy(), -3)).toEqual([])
    expect(buildInsights(busy(), 2.9)).toHaveLength(2)
    expect(buildInsights(busy(), Number.NaN)).toHaveLength(3)
  })

  it('shows good news when nothing needs attention', () => {
    const good = buildInsights(input({ projection: projection('on-track', { projectedDate: addDays(TODAY, 70) }), weeklyRateKg: -0.5, workoutsLast7Days: 4, streak: { current: 14, best: 14 } }))
    expect(good.map((i) => i.id)).toEqual(['goal-progress', 'streak-milestone', 'training-consistent'])
    expect(good.every((i) => i.tone === 'good')).toBe(true)
  })

  it('is deterministic and does not change its input', () => {
    const i = busy()
    const before = JSON.stringify(i)
    expect(buildInsights(i, 20)).toEqual(buildInsights(i, 20))
    expect(JSON.stringify(i)).toBe(before)
  })

  it('gives every rule a stable id of its own', () => {
    expect(INSIGHT_RULES).toHaveLength(15)
    const ids = buildInsights(busy(), 20).map((i) => i.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('does not cheer a pace it also warns about', () => {
    const ids = buildInsights(busy({ projection: projection('ahead') }), 20).map((i) => i.id)
    expect(ids).toContain('losing-too-fast')
    expect(ids).not.toContain('goal-progress')
  })

  it('survives input that is missing whole parts', () => {
    const broken = { today: TODAY, hourNow: 12 } as unknown as InsightInput
    expect(buildInsights(broken)).toEqual([])
  })
})

// ---------------------------------------------------------------- property-style checks

/** Small seeded generator (mulberry32), so a failure can be reproduced from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A random but plausible day in the life of a random person. With `hostile`, some numbers are replaced by junk. */
function randomInput(seed: number, hostile: boolean): InsightInput {
  const r = rng(seed)
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(r() * items.length)] as T
  const between = (min: number, max: number) => min + r() * (max - min)
  const junk = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1e12]
  /** A number that is occasionally junk in hostile mode. */
  const n = (value: number) => (hostile && r() < 0.12 ? pick(junk) : value)
  const maybe = <T,>(value: T, chance = 0.25): T | null => (r() < chance ? null : value)

  const today = addDays('2026-01-01', Math.floor(between(0, 700)))
  const goal = pick(['lose', 'maintain', 'gain'] as const)
  const startKg = between(45, 160)
  const profile: Profile = {
    id: 'me',
    sex: pick(['male', 'female'] as const),
    birthYear: Math.floor(between(1940, 2010)),
    heightCm: n(between(145, 205)),
    startWeightKg: n(startKg),
    activity: pick(['sedentary', 'light', 'moderate', 'active', 'very_active'] as const),
    units: pick(['metric', 'imperial'] as const),
    goal,
    ...(r() < 0.8 ? { targetWeightKg: n(startKg + between(-25, 15)) } : {}),
    weeklyRateKg: n(between(0, 1.5)),
    ...(r() < 0.2 ? { calorieTargetOverride: n(between(700, 4500)) } : {}),
    ...(r() < 0.1 ? { macroOverride: { proteinG: n(between(40, 250)), carbsG: n(between(50, 500)), fatG: n(between(20, 150)) } } : {}),
    createdAt: n(startOfDayMs(addDays(today, -Math.floor(between(0, 400))))),
    updatedAt: 0,
  }

  const weighInCount = Math.floor(between(0, 60))
  const drift = between(-0.2, 0.15)
  const weights = Array.from({ length: weighInCount }, (_, i) => {
    const daysAgo = Math.floor(between(0, 90))
    return { id: `w${i}`, date: addDays(today, -daysAgo), time: 0, kg: n(startKg - drift * (90 - daysAgo) + between(-1, 1)) }
  })
  const trend = weightTrend(weights, { until: today })
  // As the coach does it: the confident pace, with its uncertainty for the "too fast" rule. One in
  // five inputs gets a made-up pace instead, taken as exact.
  const pace = estimatePace(weights, today)
  const measuredRate = confidentPaceKg(pace)
  const rate = r() < 0.2 ? n(between(-2.5, 2)) : measuredRate
  const currentKg = trend[trend.length - 1]?.trendKg ?? startKg
  const tdeeEstimate: TdeeEstimate | null = maybe({
    tdee: n(Math.round(between(1100, 4500))),
    confidence: pick(['low', 'medium', 'high'] as const),
    windowDays: Math.floor(between(14, 29)),
    completeDays: Math.floor(between(10, 28)),
    weighIns: Math.floor(between(5, 28)),
    meanIntakeKcal: Math.round(between(1000, 4000)),
    trendChangeKg: between(-3, 3),
    from: addDays(today, -28),
    to: addDays(today, -1),
  }, 0.5)
  const adaptiveTargets = r() < 0.7
  const targets = computeTargets(profile, n(currentKg), { now: startOfDayMs(today), measuredTdee: adaptiveTargets && tdeeEstimate ? tdeeEstimate.tdee : null })
  const projected = projectGoal({
    goal,
    startKg: profile.startWeightKg,
    currentKg,
    ...(profile.targetWeightKg !== undefined ? { targetKg: profile.targetWeightKg } : {}),
    plannedWeeklyKg: Math.abs(targets.expectedWeeklyChangeKg),
    actualWeeklyKg: rate,
    today,
  })

  const intakeLevel = between(700, 4200)
  const recentDays: InsightDay[] = Array.from({ length: 14 }, (_, i) => {
    const logged = r() < 0.8
    const kcal = logged ? n(Math.max(0, intakeLevel + between(-600, 600))) : 0
    // Every third day of a seed in two has its three main meals logged.
    const mainMeals = logged && seed % 2 === 0 && i % 3 === 0
    return { date: addDays(today, i - 13), totals: { kcal, proteinG: n(kcal / 20), carbsG: kcal / 10, fatG: kcal / 30 }, logged, mainMeals }
  })
  const eatenToday = r() < 0.3 ? 0 : between(0, 4000)
  const current = pick([0, 1, 3, 7, 14, 30, 60, 100, Math.floor(between(0, 400))])

  return {
    today,
    hourNow: n(Math.floor(between(0, 24))),
    profile,
    targets,
    todayTotals: { kcal: n(eatenToday), proteinG: n(eatenToday / between(10, 40)), carbsG: eatenToday / 10, fatG: eatenToday / 30 },
    recentDays,
    trend,
    weeklyRateKg: rate,
    ...(rate === measuredRate ? { pace } : {}),
    projection: projected,
    tdeeEstimate,
    adaptiveTargets,
    lastWeighInDaysAgo: maybe(n(Math.floor(between(0, 40)))),
    workoutsLast7Days: n(Math.floor(between(0, 9))),
    lastWorkoutDaysAgo: maybe(n(Math.floor(between(0, 30)))),
    readiness: pick([undefined, null, n(between(0, 100))]),
    sleepMinLastNight: pick([undefined, null, n(between(120, 600))]),
    streak: { current: n(current), best: n(current + Math.floor(between(0, 50))) },
    hasBand: r() < 0.5,
  }
}

describe('buildInsights: property-style checks', () => {
  const RUNS = 1500
  const seen = new Set<string>()

  it.each([
    ['plausible', false],
    ['partly junk', true],
  ])('never throws and never shows a broken number, for %s inputs', (_label, hostile) => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const i = randomInput(seed, hostile)
      // Each rule on its own, without the safety net inside buildInsights.
      for (const rule of INSIGHT_RULES) {
        let insight: Insight | null = null
        expect(() => { insight = rule(i) }, `seed ${seed}`).not.toThrow()
        if (insight) expectGoodCopy(insight)
      }
      const all = buildInsights(i, 20)
      const top = buildInsights(i)
      expect(top).toEqual(all.slice(0, 3))
      expect(buildInsights(i, 20)).toEqual(all)
      const order = { warn: 0, info: 1, good: 2 }
      all.forEach((insight, k) => {
        expectGoodCopy(insight)
        seen.add(insight.id)
        const previous = all[k - 1]
        if (previous) expect(order[previous.tone]).toBeLessThanOrEqual(order[insight.tone])
      })
      expect(new Set(all.map((x) => x.id)).size).toBe(all.length)
    }
  })

  it('exercised every rule along the way', () => {
    expect([...seen].sort()).toEqual([
      'below-floor', 'connect-band', 'goal-progress', 'log-first-meal', 'losing-too-fast', 'low-readiness', 'over-target', 'protein-gap',
      'short-sleep', 'stalled', 'streak-milestone', 'tdee-adjusted', 'training-consistent', 'weigh-in-due', 'workout-nudge',
    ])
  })

  it('never suggests eating below the floor or losing faster than 1% a week', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const i = randomInput(seed, false)
      const floor = KCAL_FLOOR[i.profile.sex]
      for (const insight of buildInsights(i, 20)) {
        // No rule tells anyone to eat less, except "trim a little toward the target" for a target at or above the floor.
        const text = `${insight.title} ${insight.body}`
        if (insight.id === 'over-target') expect(i.targets.kcal).toBeGreaterThanOrEqual(floor)
        else expect(text, `seed ${seed}`).not.toMatch(/\b(trim|eat less|eating less|cut back|cut down|reduce|restrict\w*|fasting)\b/i)
        expect(text).not.toMatch(/\b(lose|losing) (weight )?(faster|more quickly)|speed up/i)
        if (insight.id === 'below-floor') {
          const aims = [...insight.body.matchAll(/(?:toward your|to at least) ([\d,.\s]+) kcal/g)].map((m) => Number((m[1] ?? '').replace(/[^\d]/g, '')))
          const plan = i.targets.kcal
          if (plan > 0 && plan < floor && !i.targets.customKcal) {
            // The app's own plan is under the floor: the card names the plan and asks for no more than it.
            expect(aims, `seed ${seed}`).toEqual([])
            expect(insight.body).toContain(`under your plan of ${formatKcal(plan)} kcal`)
            expect(insight.body).toContain('eating up to your plan')
          } else {
            expect(aims.length, `seed ${seed}`).toBe(1)
            for (const aim of aims) expect(aim).toBeGreaterThanOrEqual(floor)
          }
        }
      }
    }
  })
})
