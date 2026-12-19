import { describe, expect, it } from 'vitest'
import { addDays, diffDays, formatDay, formatMonthDay } from '@/lib/dates'
import type { Projection } from '@/lib/nutrition/projection'
import type { ISODate, Nutrients, WeightEntry } from '@/lib/types'
import { lbToKg } from '@/lib/units'
import {
  againstTarget,
  allowedJump,
  aroundDate,
  burnNeeds,
  clockOf,
  compactNumber,
  confidenceWords,
  dayTimeMs,
  dayInSentence,
  daysWords,
  eatingAverage,
  filterRange,
  formatSigned,
  goalOutlook,
  goalPaceStat,
  mean,
  paceFigure,
  partlyLoggedDays,
  plannedPaceWords,
  previousWeighIn,
  projectionHorizonDays,
  projectionLine,
  rangeStart,
  savedWeighInMessage,
  sinceWords,
  statusWords,
  suspiciousJump,
  weighInError,
  weightBounds,
  type DayIntake,
} from './logic'

const TODAY: ISODate = '2026-12-19'
const MINUS = '\u2212'

function nutrients(kcal: number, proteinG = 100): Nutrients {
  return { kcal, proteinG, carbsG: 0, fatG: 0 }
}

/** Days ending today; `kcals[0]` is today, `kcals[1]` yesterday, and so on. null means nothing logged. */
function intake(kcals: (number | null)[], protein = 100): DayIntake[] {
  return kcals
    .map((kcal, i) => ({ date: addDays(TODAY, -i), totals: nutrients(kcal ?? 0, kcal === null ? 0 : protein), logged: kcal !== null }))
    .reverse()
}

function weighIn(date: ISODate, kg: number, hour = 7, id = `${date}-${hour}`): WeightEntry {
  const [y, m, d] = date.split('-').map(Number)
  return { id, date, time: new Date(y ?? 2026, (m ?? 1) - 1, d ?? 1, hour).getTime(), kg }
}

function projection(patch: Partial<Projection>): Projection {
  return { remainingKg: 3, doneFraction: 0.5, plannedDate: null, projectedDate: null, status: 'on-track', weeksLeftPlanned: null, weeksLeftProjected: null, ...patch }
}

describe('chart range', () => {
  const points = [-120, -91, -90, -31, -30, -1, 0, 1].map((n) => ({ date: addDays(TODAY, n), n }))

  it('starts 30 and 90 days back, and has no start for all', () => {
    expect(rangeStart('1m', TODAY)).toBe('2026-11-19')
    expect(rangeStart('3m', TODAY)).toBe('2026-09-20')
    expect(rangeStart('all', TODAY)).toBeNull()
  })

  it('keeps the days inside the range, both ends included, and drops days after today', () => {
    expect(filterRange(points, '1m', TODAY).map((p) => p.n)).toEqual([-30, -1, 0])
    expect(filterRange(points, '3m', TODAY).map((p) => p.n)).toEqual([-90, -31, -30, -1, 0])
    expect(filterRange(points, 'all', TODAY).map((p) => p.n)).toEqual([-120, -91, -90, -31, -30, -1, 0])
  })

  it('returns nothing for an empty series or a malformed today', () => {
    expect(filterRange([], '1m', TODAY)).toEqual([])
    expect(filterRange(points, '1m', 'not-a-day')).toEqual([])
  })

  it('draws the projection a third of the range ahead, within 10 to 60 days', () => {
    expect(projectionHorizonDays('1m', 30)).toBe(10)
    expect(projectionHorizonDays('3m', 12)).toBe(30)
    expect(projectionHorizonDays('all', 6)).toBe(10)
    expect(projectionHorizonDays('all', 120)).toBe(40)
    expect(projectionHorizonDays('all', 900)).toBe(60)
    expect(projectionHorizonDays('all', Number.NaN)).toBe(10)
  })
})

describe('projectionLine', () => {
  it('is empty without a measured pace or a usable weight', () => {
    expect(projectionLine({ today: TODAY, fromKg: 82, weeklyRateKg: null, horizonDays: 10 })).toEqual([])
    expect(projectionLine({ today: TODAY, fromKg: Number.NaN, weeklyRateKg: -0.5, horizonDays: 10 })).toEqual([])
    expect(projectionLine({ today: TODAY, fromKg: 82, weeklyRateKg: Number.POSITIVE_INFINITY, horizonDays: 10 })).toEqual([])
  })

  it('carries the pace forward one point per day', () => {
    const line = projectionLine({ today: TODAY, fromKg: 82, weeklyRateKg: -0.7, horizonDays: 14 })
    expect(line).toHaveLength(15)
    expect(line[0]).toEqual({ date: TODAY, kg: 82 })
    expect(line[7]?.date).toBe('2026-12-26')
    expect(line[7]?.kg).toBeCloseTo(81.3, 6)
    expect(line[14]?.kg).toBeCloseTo(80.6, 6)
  })

  it('stops at the goal weight on the day it is met', () => {
    const line = projectionLine({ today: TODAY, fromKg: 80, weeklyRateKg: -0.7, targetKg: 79.5, horizonDays: 30 })
    expect(line[line.length - 1]).toEqual({ date: addDays(TODAY, 5), kg: 79.5 })
    expect(line.every((p) => p.kg >= 79.5)).toBe(true)
  })

  it('does not stop at a goal it is moving away from', () => {
    const line = projectionLine({ today: TODAY, fromKg: 80, weeklyRateKg: 0.7, targetKg: 79, horizonDays: 7 })
    expect(line).toHaveLength(8)
    expect(line[7]?.kg).toBeCloseTo(80.7, 6)
  })

  it('caps an implausible pace at 2 kg a week and never leaves finite, plausible weights', () => {
    const line = projectionLine({ today: TODAY, fromKg: 82, weeklyRateKg: -40, horizonDays: 7 })
    expect(line[7]?.kg).toBeCloseTo(80, 6)
    const long = projectionLine({ today: TODAY, fromKg: 21, weeklyRateKg: -2, horizonDays: 9999 })
    expect(long.length).toBeLessThanOrEqual(367)
    expect(long.every((p) => Number.isFinite(p.kg) && p.kg >= 20 && p.kg <= 400)).toBe(true)
  })
})

describe('statusWords', () => {
  it('names each status of a goal to lose or gain in plain words', () => {
    expect(statusWords('on-track', 'lose').label).toBe('On track')
    expect(statusWords('ahead', 'lose').label).toBe('Ahead')
    expect(statusWords('behind', 'gain').label).toBe('Behind')
    expect(statusWords('stalled', 'lose').label).toBe('Holding steady')
    expect(statusWords('wrong-way', 'gain').label).toBe('Moving away')
    expect(statusWords('reached', 'lose').label).toBe('Reached')
    expect(statusWords('no-data', 'lose').label).toBe('Too early to tell')
  })

  it('uses status colours only with meaning: good for on track and reached, a caution for off plan', () => {
    expect(statusWords('on-track', 'lose').tone).toBe('good')
    expect(statusWords('reached', 'gain').tone).toBe('good')
    expect(statusWords('behind', 'lose').tone).toBe('warn')
    expect(statusWords('stalled', 'lose').tone).toBe('warn')
    expect(statusWords('wrong-way', 'lose').tone).toBe('warn')
    expect(statusWords('ahead', 'lose').tone).not.toBe('good')
    expect(statusWords('no-data', 'lose').tone).toBeUndefined()
  })

  it('reads a maintenance goal the other way round: steady is the good state', () => {
    expect(statusWords('on-track', 'maintain')).toEqual({ label: 'Holding steady', tone: 'good' })
    expect(statusWords('behind', 'maintain').label).toBe('Heading back')
    expect(statusWords('wrong-way', 'maintain')).toEqual({ label: 'Moving away', tone: 'warn' })
    expect(statusWords('no-data', 'maintain').label).toBe('Too early to tell')
  })

  it('says "Too fast" while the coach warns that weight is coming off too fast, whatever the status', () => {
    for (const status of ['no-data', 'on-track', 'ahead', 'behind'] as const) expect(statusWords(status, 'lose', true)).toEqual({ label: 'Too fast', tone: 'warn' })
    // A goal already reached stays reached.
    expect(statusWords('reached', 'lose', true).label).toBe('Reached')
    expect(statusWords('no-data', 'lose', false).label).toBe('Too early to tell')
  })

  it('says "Moving away", not "Too fast", for a goal to gain or to keep a weight while weight falls fast', () => {
    // "Too fast" would read as gaining too fast.
    for (const status of ['no-data', 'wrong-way'] as const) expect(statusWords(status, 'gain', true)).toEqual({ label: 'Moving away', tone: 'warn' })
    for (const status of ['no-data', 'on-track', 'behind', 'wrong-way'] as const) expect(statusWords(status, 'maintain', true)).toEqual({ label: 'Moving away', tone: 'warn' })
    expect(statusWords('reached', 'gain', true).label).toBe('Reached')
  })
})

describe('aroundDate', () => {
  it('gives day and month within about ten months', () => {
    expect(aroundDate('2027-03-14', TODAY, 'en-GB')).toBe('around 14 March')
    expect(aroundDate('2026-12-20', TODAY, 'en-GB')).toBe('around 20 December')
    expect(aroundDate(addDays(TODAY, 300), TODAY, 'en-GB')).toBe('around 15 October')
  })

  it('gives month and year beyond that, where a day would be false precision', () => {
    expect(aroundDate(addDays(TODAY, 301), TODAY, 'en-GB')).toBe('around October 2027')
    expect(aroundDate('2028-03-14', TODAY, 'en-GB')).toBe('around March 2028')
  })

  it('says today for a date that is not in the future, and never throws on junk', () => {
    expect(aroundDate(TODAY, TODAY, 'en-GB')).toBe('today')
    expect(aroundDate('2026-12-01', TODAY, 'en-GB')).toBe('today')
    expect(aroundDate('soon', TODAY, 'en-GB')).toBe('at a date not known yet')
  })
})

describe('signed figures and paces', () => {
  it('uses a real minus sign, a plus sign, and no sign for zero', () => {
    expect(formatSigned(-0.44)).toBe(`${MINUS}0.4`)
    expect(formatSigned(0.25)).toBe('+0.3')
    expect(formatSigned(-0.04)).toBe('0')
    expect(formatSigned(0)).toBe('0')
    expect(formatSigned(Number.NaN)).toBe('–')
  })

  it('shows the measured pace in the person unit', () => {
    expect(paceFigure(-0.5, 'metric')).toBe(`${MINUS}0.5`)
    expect(paceFigure(-0.45, 'metric')).toBe(`${MINUS}0.45`)
    expect(paceFigure(-0.5, 'imperial')).toBe(`${MINUS}1.1`)
    expect(paceFigure(null, 'metric')).toBe('–')
  })

  it('shows the rough pace of a "too fast" warning before the measured pace is confident, and names it so', () => {
    const fast = { lossKg: 1.05, limitKg: 0.79 }
    expect(goalPaceStat(-0.46, null, -0.5)).toEqual({ label: 'Pace', weeklyKg: -0.46 })
    expect(goalPaceStat(-1.02, fast, -0.5)).toEqual({ label: 'Pace', weeklyKg: -1.02 })
    expect(goalPaceStat(null, fast, -0.5)).toEqual({ label: 'Rough pace', weeklyKg: -1.05 })
    expect(paceFigure(goalPaceStat(null, fast, -0.5).weeklyKg, 'metric')).toBe(`${MINUS}1.05`)
    expect(goalPaceStat(null, null, -0.5)).toEqual({ label: 'Planned pace', weeklyKg: -0.5 })
    expect(goalPaceStat(null, null, 0)).toEqual({ label: 'Pace', weeklyKg: null })
  })

  it('words a planned pace without a sign', () => {
    expect(plannedPaceWords(0.5, 'metric')).toBe('0.5 kg a week')
    expect(plannedPaceWords(-0.5, 'imperial')).toBe('1.1 lb a week')
  })
})

describe('goalOutlook', () => {
  const base = { goal: 'lose' as const, startKg: 86, plannedWeeklyKg: 0.5, units: 'metric' as const, today: TODAY, weighInDays: 20, locale: 'en-GB' }

  it('gives the projected date in words, with the plan beside it', () => {
    const out = goalOutlook({ ...base, projection: projection({ projectedDate: '2027-03-14', plannedDate: '2027-02-26' }) })
    expect(out.headline).toBe('On this pace: around 14 March')
    expect(out.detail).toBe('Your plan of 0.5 kg a week gets there around 26 February.')
  })

  it('says why there is no date when the trend is flat or moving away', () => {
    expect(goalOutlook({ ...base, projection: projection({ status: 'stalled' }) }).headline).toBe('The trend is flat, so there is no date yet.')
    expect(goalOutlook({ ...base, projection: projection({ status: 'wrong-way' }) }).headline).toBe('The trend is moving away from the goal, so there is no date yet.')
    expect(goalOutlook({ ...base, projection: projection({ status: 'behind', projectedDate: null }) }).headline).toBe('On this pace the goal is more than five years away.')
  })

  it('tells a new person the first step, and counts down the weigh-ins still needed', () => {
    const none = goalOutlook({ ...base, weighInDays: 0, pace: { reason: 'no-weigh-ins', weighInsNeeded: null, daysSinceWeighIn: null }, projection: projection({ status: 'no-data', plannedDate: '2027-03-27' }) })
    expect(none.headline).toBe('Log your weight to start the trend. With regular weigh-ins your pace shows within about a month.')
    expect(none.detail).toBe('Your plan of 0.5 kg a week gets there around 27 March.')
    const early = (weighInsNeeded: number | null) =>
      goalOutlook({ ...base, weighInDays: 3, pace: { reason: 'too-early', weighInsNeeded, daysSinceWeighIn: 1 }, projection: projection({ status: 'no-data', plannedDate: '2027-03-27' }) })
    expect(early(9)).toEqual({ headline: 'Too early to tell your pace: about 9 more weigh-ins.', detail: 'Your plan of 0.5 kg a week gets there around 27 March.' })
    expect(early(1).headline).toBe('Too early to tell your pace: one more weigh-in.')
    expect(early(null).headline).toBe('Too early to tell your pace: keep weighing in for a few more weeks.')
    // Without a pace to go by, the words still never promise a pace after ten days.
    expect(goalOutlook({ ...base, weighInDays: 6, projection: projection({ status: 'no-data' }) }).headline).toBe('Too early to tell your pace: keep weighing in for a few more weeks.')
    expect(goalOutlook({ ...base, weighInDays: 0, projection: projection({ status: 'no-data' }) }).headline).toMatch(/^Log your weight to start the trend/)
  })

  it('says when the pace is settling after a break, or on hold since the last weigh-in', () => {
    const after = goalOutlook({ ...base, pace: { reason: 'after-break', weighInsNeeded: 4, daysSinceWeighIn: 0 }, projection: projection({ status: 'no-data', plannedDate: '2027-03-27' }) })
    expect(after).toEqual({ headline: 'Settling after a break from the scale: about 4 more weigh-ins until your pace shows again.', detail: 'Your plan of 0.5 kg a week gets there around 27 March.' })
    expect(goalOutlook({ ...base, pace: { reason: 'after-break', weighInsNeeded: null, daysSinceWeighIn: 0 }, projection: projection({ status: 'no-data' }) }).headline)
      .toBe('Settling after a break from the scale: a few more weeks of weigh-ins and your pace shows again.')
    expect(goalOutlook({ ...base, pace: { reason: 'stale', weighInsNeeded: 3, daysSinceWeighIn: 12 }, projection: projection({ status: 'no-data' }) }).headline)
      .toBe('Your last weigh-in was 12 days ago, so your pace is on hold until you weigh in again.')
  })

  it('counts no further once the count has run out, and says it is taking longer', () => {
    const ranOut = goalOutlook({ ...base, pace: { reason: 'too-early', weighInsNeeded: 0, daysSinceWeighIn: 0 }, projection: projection({ status: 'no-data', plannedDate: '2027-03-27' }) })
    expect(ranOut).toEqual({ headline: 'Too early to tell your pace: it is taking more weigh-ins than expected, so keep weighing in.', detail: 'Your plan of 0.5 kg a week gets there around 27 March.' })
    expect(goalOutlook({ ...base, pace: { reason: 'after-break', weighInsNeeded: 0, daysSinceWeighIn: 0 }, projection: projection({ status: 'no-data' }) }).headline)
      .toBe('Settling after a break from the scale: it is taking more weigh-ins than expected, so keep weighing in.')
  })

  it('agrees with the coach\'s "too fast" warning instead of saying it is too early to tell', () => {
    const fast = { lossKg: 1.05, limitKg: 0.79 }
    const early = { reason: 'too-early' as const, weighInsNeeded: 4, daysSinceWeighIn: 0 }
    expect(goalOutlook({ ...base, pace: early, tooFast: fast, projection: projection({ status: 'no-data', plannedDate: '2027-03-27' }) })).toEqual({
      headline: 'Losing faster than 1% of your weight a week.',
      detail: 'An exact pace and a goal date need about 4 more weigh-ins.',
    })
    expect(goalOutlook({ ...base, pace: { ...early, weighInsNeeded: null }, tooFast: fast, projection: projection({ status: 'no-data' }) }).detail).toBe('An exact pace and a goal date need a few more weigh-ins.')
    expect(goalOutlook({ ...base, pace: { ...early, weighInsNeeded: 0 }, tooFast: fast, projection: projection({ status: 'no-data' }) }).detail).toBe('An exact pace and a goal date need more weigh-ins.')
    expect(goalOutlook({ ...base, goal: 'maintain', startKg: 82, pace: early, tooFast: fast, projection: projection({ status: 'no-data', remainingKg: 1.2 }) }).detail).toBe('An exact pace needs about 4 more weigh-ins.')
    // While weight falls, a goal to gain has no date to come.
    expect(goalOutlook({ ...base, goal: 'gain', pace: early, tooFast: fast, projection: projection({ status: 'no-data' }) }).detail).toBe('An exact pace needs about 4 more weigh-ins.')
    // With a confident pace, a goal to gain or to keep a weight is told what the pace is, not "that is".
    expect(goalOutlook({ ...base, goal: 'gain', tooFast: fast, projection: projection({ status: 'wrong-way', plannedDate: '2027-03-27' }) })).toEqual({
      headline: 'The trend is moving away from the goal, so there is no date yet.',
      detail: 'You are losing more than 1% of your weight a week, which is hard on muscle and energy.',
    })
    expect(goalOutlook({ ...base, goal: 'maintain', startKg: 82, tooFast: fast, projection: projection({ status: 'on-track', remainingKg: 0.5 }) })).toEqual({
      headline: 'Within 1% of 82 kg, the weight you are keeping.',
      detail: 'You are losing more than 1% of your weight a week, which is hard on muscle and energy.',
    })
    // With a confident pace the date stays, and the second line says why it is a concern.
    expect(goalOutlook({ ...base, tooFast: fast, projection: projection({ status: 'ahead', projectedDate: '2027-02-18', plannedDate: '2027-03-27' }) })).toEqual({
      headline: 'On this pace: around 18 February',
      detail: 'That is more than 1% of your weight a week, which is hard on muscle and energy.',
    })
    // Nothing changes without a warning, before any weigh-in, or at the goal.
    expect(goalOutlook({ ...base, pace: early, tooFast: null, projection: projection({ status: 'no-data' }) }).headline).toBe('Too early to tell your pace: about 4 more weigh-ins.')
    expect(goalOutlook({ ...base, weighInDays: 0, tooFast: fast, projection: projection({ status: 'no-data' }) }).headline).toMatch(/^Log your weight/)
    expect(goalOutlook({ ...base, tooFast: fast, projection: projection({ status: 'reached', remainingKg: 0, doneFraction: 1 }) }).headline).toBe('You are at your goal weight.')
  })

  it('marks a reached goal and points to the next decision', () => {
    const out = goalOutlook({ ...base, projection: projection({ status: 'reached', remainingKg: 0, doneFraction: 1 }) })
    expect(out.headline).toBe('You are at your goal weight.')
    expect(out.detail).toMatch(/goal settings/)
  })

  it('describes a maintenance goal by its distance from the kept weight', () => {
    const keep = { ...base, goal: 'maintain' as const, startKg: 82, plannedWeeklyKg: 0 }
    expect(goalOutlook({ ...keep, projection: projection({ status: 'on-track' }) }).headline).toBe('Within 1% of 82 kg, the weight you are keeping.')
    expect(goalOutlook({ ...keep, projection: projection({ status: 'behind' }) }).headline).toMatch(/heading back/)
    expect(goalOutlook({ ...keep, projection: projection({ status: 'wrong-way' }) }).detail).toMatch(/goal settings/)
    expect(goalOutlook({ ...keep, weighInDays: 0, projection: projection({ status: 'on-track' }) }).headline).toMatch(/^Weigh in/)
    // Outside the band before the pace can tell the direction: the distance, and how long until the direction is known.
    const unsure = goalOutlook({ ...keep, pace: { reason: 'too-early', weighInsNeeded: 5, daysSinceWeighIn: 0 }, projection: projection({ status: 'no-data', remainingKg: 1.2 }) })
    expect(unsure).toEqual({ headline: 'Outside the 1% band around 82 kg.', detail: 'Too early to tell your pace: about 5 more weigh-ins.' })
    expect(goalOutlook({ ...keep, projection: projection({ status: 'no-data', remainingKg: 0 }) }).headline).toMatch(/^Weigh in/)
  })

  it('leaves the plan out when there is no planned pace', () => {
    expect(goalOutlook({ ...base, plannedWeeklyKg: 0, projection: projection({ projectedDate: '2027-03-14', plannedDate: null }) }).detail).toBeUndefined()
    expect(goalOutlook({ ...base, plannedWeeklyKg: Number.NaN, projection: projection({ projectedDate: '2027-03-14', plannedDate: '2027-02-26' }) }).detail).toBeUndefined()
  })
})

describe('eatingAverage', () => {
  it('is null with nothing logged, or only today logged', () => {
    expect(eatingAverage([], 7, TODAY)).toBeNull()
    expect(eatingAverage(intake([1800]), 7, TODAY)).toBeNull()
    expect(eatingAverage(intake([null, null, null]), 7, TODAY)).toBeNull()
  })

  it('averages the most recent logged days and leaves today out', () => {
    // today 900 (unfinished), then 2000, 2200, gap, 1800
    const avg = eatingAverage(intake([900, 2000, 2200, null, 1800], 120), 7, TODAY)
    expect(avg).toEqual({ days: 3, kcal: 2000, proteinG: 120, from: addDays(TODAY, -4), to: addDays(TODAY, -1) })
  })

  it('takes only the latest `count` logged days', () => {
    const days = intake([null, 2100, 2100, 2100, 2100, 2100, 2100, 2100, 1400, 1400, 1400])
    expect(eatingAverage(days, 7, TODAY)?.kcal).toBe(2100)
    expect(eatingAverage(days, 7, TODAY)?.days).toBe(7)
    expect(eatingAverage(days, 14, TODAY)?.days).toBe(10)
    expect(eatingAverage(days, 14, TODAY)?.kcal).toBeCloseTo((7 * 2100 + 3 * 1400) / 10, 6)
  })

  it('skips gaps: unlogged days are not zeros', () => {
    expect(eatingAverage(intake([null, 2000, null, null, 2400]), 7, TODAY)?.kcal).toBe(2200)
  })

  it('does not reach further back than twice the count, unless told to', () => {
    const old = intake([null, ...Array<null>(14).fill(null), 2000, 2000])
    expect(eatingAverage(old, 7, TODAY)).toBeNull()
    expect(eatingAverage(old, 7, TODAY, { lookbackDays: 28 })?.days).toBe(2)
    expect(eatingAverage(old, 14, TODAY)?.days).toBe(2)
  })

  it('leaves half-logged days out when given a minimum, and counts them', () => {
    const days = intake([null, 2000, 450, 2200, 300])
    expect(eatingAverage(days, 7, TODAY)?.kcal).toBeCloseTo((2000 + 450 + 2200 + 300) / 4, 6)
    expect(eatingAverage(days, 7, TODAY, { minKcal: 1000 })).toMatchObject({ days: 2, kcal: 2100 })
    expect(partlyLoggedDays(days, TODAY, 1000, 14)).toBe(2)
    expect(partlyLoggedDays(days, TODAY, 0, 14)).toBe(0)
  })

  it('ignores impossible days and never returns NaN', () => {
    const days: DayIntake[] = [
      { date: addDays(TODAY, -1), totals: nutrients(Number.NaN), logged: true },
      { date: addDays(TODAY, -2), totals: nutrients(25_000), logged: true },
      { date: addDays(TODAY, -3), totals: nutrients(2000, Number.NaN), logged: true },
      { date: addDays(TODAY, -4), totals: nutrients(2400, 80), logged: true },
    ]
    const avg = eatingAverage(days, 7, TODAY)
    expect(avg).toMatchObject({ days: 2, kcal: 2200, proteinG: 40 })
    // A junk count is read as one day; the two-day lookback then holds only the unusable days.
    expect(eatingAverage(days, Number.NaN, TODAY)).toBeNull()
    expect(eatingAverage(days, Number.NaN, TODAY, { lookbackDays: 7 })).toMatchObject({ days: 1, kcal: 2000, proteinG: 0 })
  })

  it('accepts days in any order', () => {
    const shuffled = [...intake([null, 1000, 2000, 3000])].reverse()
    expect(eatingAverage(shuffled, 2, TODAY)).toMatchObject({ days: 2, kcal: 1500, from: addDays(TODAY, -2), to: addDays(TODAY, -1) })
  })
})

describe('eating in words', () => {
  it('compares a mean with the target, rounded to 10 kcal', () => {
    expect(againstTarget(2000, 2130)).toBe('About 130 kcal under your target')
    expect(againstTarget(2194, 2130)).toBe('About 60 kcal over your target')
    expect(againstTarget(2170, 2130)).toBe('Right on your target')
    expect(againstTarget(2081, 2130)).toBe('Right on your target')
  })

  it('says nothing without a usable target', () => {
    expect(againstTarget(2000, 0)).toBe('')
    expect(againstTarget(Number.NaN, 2000)).toBe('')
  })

  it('counts days with the right plural', () => {
    expect(daysWords(1)).toBe('1 day')
    expect(daysWords(7)).toBe('7 days')
    expect(daysWords(0)).toBe('0 days')
    expect(daysWords(Number.NaN)).toBe('0 days')
  })
})

describe('energy in words', () => {
  it('names each confidence level and says why', () => {
    expect(confidenceWords('high').label).toBe('Solid estimate')
    expect(confidenceWords('medium').label).toBe('Fair estimate')
    expect(confidenceWords('low').label).toBe('Rough estimate')
    expect(confidenceWords('low').why).toMatch(/rough guide/)
  })

  it('says what is still needed to measure the burn, with the counts so far', () => {
    expect(burnNeeds({ completeDays: 0, weighInDays: 0 })).toBe('Log food on 10 days and weigh in 5 times to measure your real burn.')
    expect(burnNeeds({ completeDays: 2, weighInDays: 3 })).toBe('Log food on 10 days and weigh in 5 times to measure your real burn. So far: 2 days of food, 3 weigh-ins.')
    expect(burnNeeds({ completeDays: 1, weighInDays: 1 })).toMatch(/So far: 1 day of food, 1 weigh-in\.$/)
    expect(burnNeeds({ completeDays: 12, weighInDays: 6 })).toMatch(/^Nearly there/)
    expect(burnNeeds({ completeDays: Number.NaN, weighInDays: -3 })).toBe('Log food on 10 days and weigh in 5 times to measure your real burn.')
  })
})

describe('weigh-in checks', () => {
  it('bounds a weigh-in in the person unit', () => {
    expect(weightBounds('metric')).toEqual({ min: 20, max: 400 })
    expect(weightBounds('imperial')).toEqual({ min: 45, max: 880 })
  })

  it('explains what is wrong with a value that cannot be saved', () => {
    expect(weighInError(null, TODAY, TODAY, 'metric')).toBe('Enter your weight.')
    expect(weighInError(Number.NaN, TODAY, TODAY, 'metric')).toBe('Enter your weight.')
    expect(weighInError(8, TODAY, TODAY, 'metric')).toBe('Enter a weight between 20 and 400 kg.')
    expect(weighInError(lbToKg(900), TODAY, TODAY, 'imperial')).toBe('Enter a weight between 45 and 880 lb.')
    expect(weighInError(82, addDays(TODAY, 1), TODAY, 'metric')).toBe('Choose today or an earlier day.')
    expect(weighInError(82, '', TODAY, 'metric')).toBe('Choose the day of this weigh-in.')
    expect(weighInError(82, TODAY, TODAY, 'metric')).toBeNull()
    expect(weighInError(82, addDays(TODAY, -400), TODAY, 'metric')).toBeNull()
  })

  it('questions a reading more than 5% from one a day away, and only then', () => {
    const yesterday = weighIn(addDays(TODAY, -1), 80)
    const now = weighIn(TODAY, 0, 7).time
    expect(suspiciousJump(84.1, now, [yesterday])).toBe(yesterday)
    expect(suspiciousJump(75.9, now, [yesterday])).toBe(yesterday)
    expect(suspiciousJump(84, now, [yesterday])).toBeNull()
    expect(suspiciousJump(76, now, [yesterday])).toBeNull()
  })

  it('allows 1% more for each further week between the two readings, up to 25%', () => {
    expect(allowedJump(0)).toBeCloseTo(0.05, 9)
    expect(allowedJump(1)).toBeCloseTo(0.05, 9)
    expect(allowedJump(8)).toBeCloseTo(0.06, 9)
    expect(allowedJump(29)).toBeCloseTo(0.09, 9)
    expect(allowedJump(5000)).toBe(0.25)
    expect(allowedJump(Number.NaN)).toBeCloseTo(0.05, 9)
    const now = weighIn(TODAY, 0, 7).time
    const lastWeek = weighIn(addDays(TODAY, -8), 80)
    // 6% is allowed after eight days: 84.7 passes, 85 does not.
    expect(suspiciousJump(84.7, now, [lastWeek])).toBeNull()
    expect(suspiciousJump(85, now, [lastWeek])).toBe(lastWeek)
    // Two days after 84 kg, 72.6 kg is a slipped digit, not a body.
    expect(suspiciousJump(72.6, now, [weighIn(addDays(TODAY, -2), 84)])).not.toBeNull()
    // After a year away, a 20% change is taken at face value.
    expect(suspiciousJump(96, now, [weighIn(addDays(TODAY, -365), 80)])).toBeNull()
  })

  it('has nothing to question on a first weigh-in or a value that is not a number', () => {
    const now = weighIn(TODAY, 0, 7).time
    expect(suspiciousJump(86, now, [])).toBeNull()
    expect(suspiciousJump(Number.NaN, now, [weighIn(TODAY, 80, 6)])).toBeNull()
  })

  it('compares with the reading closest in time and ignores implausible ones', () => {
    const earlier = weighIn(addDays(TODAY, -1), 80, 7)
    const sameDay = weighIn(TODAY, 86, 6)
    const junk = weighIn(TODAY, 800, 7, 'junk')
    const at = weighIn(TODAY, 0, 8).time
    // 80.5 is fine against yesterday's 80 but 6% from this morning's 86, which is nearer.
    expect(suspiciousJump(80.5, at, [earlier, sameDay, junk])).toBe(sameDay)
    expect(suspiciousJump(85, at, [earlier, sameDay, junk])).toBeNull()
  })

  it('finds the weigh-in before a moment, leaving out the one being replaced', () => {
    const a = weighIn(addDays(TODAY, -3), 81)
    const b = weighIn(addDays(TODAY, -1), 80.5)
    const c = weighIn(TODAY, 80, 7, 'today')
    const at = weighIn(TODAY, 0, 9).time
    expect(previousWeighIn([b, c, a], at)).toBe(c)
    expect(previousWeighIn([b, c, a], at, 'today')).toBe(b)
    expect(previousWeighIn([b, c, a], a.time)).toBeUndefined()
    expect(previousWeighIn([], at)).toBeUndefined()
  })
})

describe('the toast after saving a weigh-in', () => {
  it('says how long ago the previous weigh-in was', () => {
    expect(sinceWords(TODAY, TODAY, 'en-GB')).toBe('earlier today')
    expect(sinceWords(addDays(TODAY, -1), TODAY, 'en-GB')).toBe('yesterday')
    // 2026-12-19 is a Saturday.
    expect(sinceWords(addDays(TODAY, -2), TODAY, 'en-GB')).toBe('Thursday')
    expect(sinceWords(addDays(TODAY, -6), TODAY, 'en-GB')).toBe('Sunday')
    expect(sinceWords(addDays(TODAY, -7), TODAY, 'en-GB')).toBe(formatMonthDay(addDays(TODAY, -7)))
  })

  it('gives the change since the previous weigh-in in the person unit', () => {
    const entry = { kg: 82.1 }
    const en = { locale: 'en-GB' }
    expect(savedWeighInMessage(entry, { kg: 82.4, date: addDays(TODAY, -2) }, 'metric', TODAY, en)).toBe('Saved 82.1 kg. Down 0.3 kg since Thursday.')
    expect(savedWeighInMessage(entry, { kg: 81.6, date: addDays(TODAY, -1) }, 'metric', TODAY, en)).toBe('Saved 82.1 kg. Up 0.5 kg since yesterday.')
    expect(savedWeighInMessage(entry, { kg: 82.6, date: addDays(TODAY, -1) }, 'imperial', TODAY, en)).toBe('Saved 181 lb. Down 1.1 lb since yesterday.')
    expect(savedWeighInMessage(entry, { kg: 82.6, date: TODAY }, 'metric', TODAY, en)).toBe('Saved 82.1 kg. Down 0.5 kg since earlier today.')
  })

  it('says no change when the figures shown are the same', () => {
    expect(savedWeighInMessage({ kg: 82.14 }, { kg: 82.06, date: addDays(TODAY, -1) }, 'metric', TODAY)).toBe('Saved 82.1 kg. No change since yesterday.')
  })

  it('marks a first weigh-in, but not a backdated one that is merely the earliest', () => {
    expect(savedWeighInMessage({ kg: 82.1 }, undefined, 'metric', TODAY, { first: true })).toBe('Saved 82.1 kg. Your first weigh-in.')
    expect(savedWeighInMessage({ kg: 82.1 }, undefined, 'metric', TODAY)).toBe('Saved 82.1 kg.')
    expect(savedWeighInMessage({ kg: 82.1 }, { kg: Number.NaN, date: TODAY }, 'metric', TODAY)).toBe('Saved 82.1 kg.')
  })

  it('names a day inside a sentence without capitalising today', () => {
    expect(dayInSentence(TODAY, TODAY)).toBe('today')
    expect(dayInSentence(addDays(TODAY, -1), TODAY)).toBe('yesterday')
    expect(dayInSentence(addDays(TODAY, -2), TODAY)).toBe(formatDay(addDays(TODAY, -2), TODAY))
  })
})

describe('day and clock helpers', () => {
  it('joins a local day and a clock time, and reads the clock back', () => {
    const ms = dayTimeMs(TODAY, '07:05')
    const d = new Date(ms)
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 11, 19, 7, 5])
    expect(clockOf(ms)).toBe('07:05')
  })

  it('falls back to noon for a time that is not valid', () => {
    expect(new Date(dayTimeMs(TODAY, '')).getHours()).toBe(12)
    expect(new Date(dayTimeMs(TODAY, '25:00')).getHours()).toBe(12)
    expect(diffDays(TODAY, '2026-12-19')).toBe(0)
  })
})

describe('training figures', () => {
  it('shortens large volumes for an axis', () => {
    expect(compactNumber(800)).toBe('800')
    expect(compactNumber(2450)).toBe('2.5k')
    expect(compactNumber(12_450)).toBe('12k')
    expect(compactNumber(Number.NaN)).toBe('–')
  })

  it('takes a mean that is 0 for an empty list and skips junk', () => {
    expect(mean([])).toBe(0)
    expect(mean([4, 3, 5])).toBe(4)
    expect(mean([4, Number.NaN, 2])).toBe(3)
  })
})
