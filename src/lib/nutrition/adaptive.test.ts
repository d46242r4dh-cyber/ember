import { describe, expect, it } from 'vitest'
import { addDays } from '../dates'
import type { ISODate, WeightEntry } from '../types'
import { blendTdee, completeDayMinKcal, estimateTdee, tdeeConfidence, type IntakeDay, type TdeeEstimate } from './adaptive'
import { estimatePace } from './pace'

const TODAY: ISODate = '2026-06-15'
const ago = (n: number): ISODate => addDays(TODAY, -n)

/**
 * A person whose true expenditure is `tdee` and who eats `intakeKcal` every day:
 * weight moves by (intake - tdee) / 7700 kg a day. Weigh-ins on every
 * `weighEvery`-th day for `historyDays` days up to and including today.
 */
function scenario(options: { tdee?: number; intakeKcal?: number; historyDays?: number; loggedDays?: number; weighEvery?: number; startKg?: number } = {}) {
  const { tdee = 2500, intakeKcal = 2000, historyDays = 70, loggedDays = 28, weighEvery = 1, startKg = 90 } = options
  const perDay = (intakeKcal - tdee) / 7700
  const weights: WeightEntry[] = []
  for (let n = historyDays; n >= 0; n -= weighEvery) {
    weights.push({ id: `w${n}`, date: ago(n), time: 0, kg: startKg + perDay * (historyDays - n) })
  }
  const intake: IntakeDay[] = Array.from({ length: loggedDays }, (_, i) => ({ date: ago(i + 1), kcal: intakeKcal }))
  return { today: TODAY, weights, intake }
}

/**
 * A person whose eating changes from day to day (`intakeOf(days ago)`), weighed
 * every morning with no scatter: each day's energy balance moves the next
 * morning's weight. Logs the last 28 days. `real` is the weight change across
 * those 28 days.
 */
function changing(intakeOf: (daysAgo: number) => number, tdee = 2500, historyDays = 70) {
  const weights: WeightEntry[] = []
  let kg = 90
  for (let n = historyDays; n >= 0; n--) {
    weights.push({ id: `w${n}`, date: ago(n), time: 0, kg })
    kg += (intakeOf(n) - tdee) / 7700
  }
  const intake: IntakeDay[] = Array.from({ length: 28 }, (_, i) => ({ date: ago(i + 1), kcal: intakeOf(i + 1) }))
  const first = weights.find((w) => w.date === ago(28))?.kg ?? 0
  const last = weights[weights.length - 1]?.kg ?? 0
  return { input: { today: TODAY, weights, intake }, real: last - first }
}

/** The change across the 28 days that today's pace alone would give (what the burn used before). */
const paceTimesDays = (weights: readonly WeightEntry[]) => ((estimatePace(weights, TODAY).weeklyKg ?? 0) / 7) * 28

/** Replace the logged energy of some days (given as days ago); null removes the day. */
function withDays(intake: readonly IntakeDay[], changes: Record<number, number | null>): IntakeDay[] {
  const byDate = new Map(Object.entries(changes).map(([n, kcal]) => [ago(Number(n)), kcal]))
  return intake
    .map((d) => (byDate.has(d.date) ? { date: d.date, kcal: byDate.get(d.date) ?? null } : d))
    .filter((d): d is IntakeDay => d.kcal !== null)
}

describe('estimateTdee: the energy balance', () => {
  it('recovers the expenditure of someone losing weight', () => {
    const e = estimateTdee(scenario({ tdee: 2500, intakeKcal: 2000 }))
    expect(e).not.toBeNull()
    expect(Math.abs((e?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(15)
    expect(e).toMatchObject({ windowDays: 28, completeDays: 28, weighIns: 29, meanIntakeKcal: 2000, from: ago(28), to: ago(1), confidence: 'high' })
    expect(e?.trendChangeKg).toBeCloseTo((-500 * 28) / 7700, 1)
  })

  it('recovers the expenditure of someone gaining weight', () => {
    const e = estimateTdee(scenario({ tdee: 2500, intakeKcal: 2900 }))
    expect(Math.abs((e?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(15)
    expect(e?.trendChangeKg).toBeGreaterThan(0)
  })

  it('equals mean intake when weight is stable', () => {
    expect(estimateTdee(scenario({ tdee: 2300, intakeKcal: 2300 }))?.tdee).toBe(2300)
  })

  it('is the documented formula: mean intake - trend change x 7700 / days', () => {
    const e = estimateTdee(scenario({ tdee: 2800, intakeKcal: 2100, weighEvery: 2 }))
    expect(e).not.toBeNull()
    if (!e) return
    expect(Math.abs(e.tdee - (e.meanIntakeKcal - (e.trendChangeKg * 7700) / e.windowDays))).toBeLessThanOrEqual(1)
  })

  it('does not count today, which is not finished', () => {
    const s = scenario()
    const withToday = estimateTdee({ ...s, intake: [...s.intake, { date: TODAY, kcal: 350 }] })
    expect(withToday).toEqual(estimateTdee(s))
  })

  it('adds up several entries for the same day', () => {
    const s = scenario()
    const split = s.intake.flatMap((d) => [{ date: d.date, kcal: 1200 }, { date: d.date, kcal: 800 }])
    expect(estimateTdee({ ...s, intake: split })).toEqual(estimateTdee(s))
  })

  it('reads the loss in full while the weigh-ins are young, and still says so with lower confidence', () => {
    // Weigh-ins start with the window. The smoothed trend would still be catching up with the scale
    // here (it understated this burn by about 140 kcal); the measured pace does not lag.
    const e = estimateTdee(scenario({ historyDays: 28 }))
    expect(e).not.toBeNull()
    expect(Math.abs((e?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(25)
    expect(e?.confidence).toBe('medium')
  })

  it('does not overstate the burn after a break from the scale', () => {
    // Three weeks without weighing in, ending ten days ago; the loss went on at the same pace throughout.
    // The smoothed trend would jump at the first weigh-in back and read about 90 kcal too much burn.
    const s = scenario({ tdee: 2500, intakeKcal: 2000, historyDays: 70 })
    const weights = s.weights.filter((w) => !(w.date >= ago(31) && w.date < ago(10)))
    const e = estimateTdee({ ...s, weights })
    expect(e).not.toBeNull()
    expect(Math.abs((e?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(25)
  })
})

describe('estimateTdee: eating that changes inside the window', () => {
  // The review's cases: today's pace times the days pairs the window's mean intake with the pace at its end.
  it.each([
    ['a holiday week at +1,000 kcal in the middle of the window', (n: number) => (n >= 14 && n <= 20 ? 2950 : 1950), 40],
    ['a plan made stricter two weeks ago', (n: number) => (n <= 14 ? 1400 : 1950), 70],
    ['a deficit started three weeks ago after a week at maintenance', (n: number) => (n <= 21 ? 1950 : 2500), 60],
  ])('takes the weight change across the window itself: %s', (_label, intakeOf, within) => {
    const { input, real } = changing(intakeOf)
    const e = estimateTdee(input)
    expect(e).not.toBeNull()
    if (!e) return
    expect(e.windowDays).toBe(28)
    expect(Math.abs(e.tdee - 2500)).toBeLessThanOrEqual(within)
    // Closer to the real change than today's pace times the days, which read 140 to 175 kcal off here.
    expect(Math.abs(e.trendChangeKg - real)).toBeLessThan(Math.abs(paceTimesDays(input.weights) - real))
    expect(Math.abs(e.trendChangeKg - real)).toBeLessThanOrEqual(0.25)
  })

  it('reads a steady loss exactly, as before', () => {
    const { input, real } = changing(() => 1950)
    const e = estimateTdee(input)
    expect(e?.tdee).toBe(2500)
    expect(e?.trendChangeKg).toBeCloseTo(real, 2)
  })
})

describe('estimateTdee: complete days', () => {
  it('leaves half-logged days out of the mean instead of letting them drag it down', () => {
    const s = scenario()
    const e = estimateTdee({ ...s, intake: withDays(s.intake, { 3: 300, 8: 450, 12: 0, 17: 700, 20: null }) })
    expect(e?.completeDays).toBe(23)
    expect(e?.meanIntakeKcal).toBe(2000)
    expect(Math.abs((e?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(15)
    expect(e?.confidence).toBe('medium')
  })

  it.each([
    ['60% of BMR when BMR is known', { bmr: 1700 }, 1019, 27],
    ['exactly 60% of BMR counts', { bmr: 1700 }, 1020, 28],
    ['800 kcal when BMR is unknown', {}, 799, 27],
    ['exactly 800 kcal counts', { bmr: null }, 800, 28],
    ['800 kcal when BMR is not a number', { bmr: Number.NaN }, 799, 27],
    ['an explicit threshold wins', { bmr: 1700, minDayKcal: 500 }, 600, 28],
    ['an explicit threshold can be stricter', { minDayKcal: 1500 }, 1400, 27],
  ] as const)('threshold: %s', (_label, options, dayKcal, completeDays) => {
    const s = scenario()
    const e = estimateTdee({ ...s, ...options, intake: withDays(s.intake, { 5: dayKcal }) })
    expect(e?.completeDays).toBe(completeDays)
  })

  it('ignores a day logged at an impossible amount', () => {
    const s = scenario()
    const e = estimateTdee({ ...s, intake: withDays(s.intake, { 5: 25_000 }) })
    expect(e?.completeDays).toBe(27)
    expect(e?.meanIntakeKcal).toBe(2000)
  })

  it('counts a day with its three main meals as complete whatever its total, as the coach does', () => {
    // Someone who eats 750 kcal a day across three meals, under 60% of a 1,364 kcal resting energy.
    const s = scenario({ tdee: 1300, intakeKcal: 750 })
    const flagged = s.intake.map((d) => ({ ...d, mainMeals: true }))
    const e = estimateTdee({ ...s, bmr: 1364, intake: flagged })
    expect(e?.completeDays).toBe(28)
    expect(e?.meanIntakeKcal).toBe(750)
    expect(Math.abs((e?.tdee ?? 0) - 1300)).toBeLessThanOrEqual(15)
    // Without the main meals the same days read as half-logged, and there is nothing to measure.
    expect(estimateTdee({ ...s, bmr: 1364 })).toBeNull()
    // A day over 10,000 kcal is a typing mistake even with its main meals.
    const typo = estimateTdee({ ...s, bmr: 1364, intake: flagged.map((d) => (d.date === ago(5) ? { ...d, kcal: 25_000 } : d)) })
    expect(typo?.completeDays).toBe(27)
  })

  it('completeDayMinKcal documents the default', () => {
    expect(completeDayMinKcal(1500)).toBe(900)
    expect(completeDayMinKcal()).toBe(800)
    expect(completeDayMinKcal(null)).toBe(800)
    expect(completeDayMinKcal(-5)).toBe(800)
  })
})

describe('estimateTdee: requirements', () => {
  it.each([
    [13, null],
    [14, 14],
    [20, 20],
    [28, 28],
    [40, 28],
  ])('needs a window of at least 14 days and uses at most 28: %d days logged', (loggedDays, windowDays) => {
    const e = estimateTdee(scenario({ loggedDays }))
    if (windowDays === null) expect(e).toBeNull()
    else expect(e?.windowDays).toBe(windowDays)
  })

  it('is limited by how long the person has been weighing in', () => {
    expect(estimateTdee(scenario({ historyDays: 13 }))).toBeNull()
    expect(estimateTdee(scenario({ historyDays: 14 }))?.windowDays).toBe(14)
    expect(estimateTdee(scenario({ historyDays: 20 }))?.windowDays).toBe(20)
  })

  it('needs at least 10 complete days', () => {
    const s = scenario({ loggedDays: 14 })
    expect(estimateTdee({ ...s, intake: withDays(s.intake, { 2: null, 4: null, 6: null, 8: null }) })?.completeDays).toBe(10)
    expect(estimateTdee({ ...s, intake: withDays(s.intake, { 2: null, 4: null, 6: null, 8: null, 10: null }) })).toBeNull()
  })

  it('needs complete days on at least 60% of the window', () => {
    const s = scenario()
    // Every other day over 28 days is 14 of 28: half.
    const everyOther = s.intake.filter((_, i) => i % 2 === 0)
    expect(estimateTdee({ ...s, intake: everyOther })).toBeNull()
    // Dropping one day in three leaves 19 of 28: 68%.
    const twoInThree = s.intake.filter((_, i) => i % 3 !== 2)
    expect(estimateTdee({ ...s, intake: twoInThree })?.completeDays).toBe(19)
  })

  it('falls back to a shorter window when the longest one is too patchy', () => {
    const s = scenario({ loggedDays: 14 })
    // One stray day four weeks ago, nothing for two weeks, then 14 full days.
    const e = estimateTdee({ ...s, intake: [...s.intake, { date: ago(28), kcal: 2000 }] })
    // 14 of 23 days is the longest window with 60% coverage.
    expect(e).toMatchObject({ windowDays: 23, completeDays: 14, from: ago(23) })
    expect(Math.abs((e?.tdee ?? 0) - 2500)).toBeLessThanOrEqual(15)
  })

  it.each([
    ['5 weigh-ins spread over 24 days', [28, 22, 16, 10, 4], true],
    ['4 weigh-ins', [28, 20, 12, 4], false],
    ['5 weigh-ins inside 9 days', [28, 27, 25, 22, 19], false],
    ['5 weigh-ins over exactly 10 days', [28, 26, 24, 21, 18], true],
  ])('weigh-ins: %s', (_label, daysAgo, ok) => {
    const s = scenario()
    // One early weigh-in gives the trend a start before the window.
    const weights = [60, ...daysAgo].map((n) => ({ id: `w${n}`, date: ago(n), time: 0, kg: 90 - 0.05 * (60 - n) }))
    expect(estimateTdee({ ...s, weights }) !== null).toBe(ok)
  })

  it('returns null without weigh-ins, without intake, or for a malformed day', () => {
    const s = scenario()
    expect(estimateTdee({ ...s, weights: [] })).toBeNull()
    expect(estimateTdee({ ...s, intake: [] })).toBeNull()
    expect(estimateTdee({ ...s, today: 'today' })).toBeNull()
  })

  it('discards a result that is not a plausible expenditure', () => {
    // 9,000 kcal a day at a steady weight would mean burning 9,000.
    expect(estimateTdee(scenario({ tdee: 9000, intakeKcal: 9000 }))).toBeNull()
    // Eating 900 kcal while the scale climbs 200 g a day cannot be explained by expenditure.
    const s = scenario({ tdee: 900, intakeKcal: 900 })
    const climbing = s.weights.map((w, i) => ({ ...w, kg: 60 + 0.2 * i }))
    expect(estimateTdee({ ...s, weights: climbing, minDayKcal: 500 })).toBeNull()
  })

  it('ignores impossible weigh-ins and never returns NaN', () => {
    const s = scenario()
    const noisy = [...s.weights, { id: 'x', date: ago(3), time: 0, kg: Number.NaN }, { id: 'y', date: ago(9), time: 0, kg: 900 }]
    const e = estimateTdee({ ...s, weights: noisy, intake: [...s.intake, { date: ago(2), kcal: Number.NaN }] })
    expect(e).toEqual(estimateTdee(s))
    for (const v of Object.values(e ?? {})) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true)
  })
})

describe('tdeeConfidence', () => {
  it.each([
    // window, complete days, weigh-ins, trend settled -> confidence
    [28, 28, 28, true, 'high'],
    [28, 24, 8, true, 'high'], // 85.7% complete, 8 weigh-ins: just enough
    [28, 23, 28, true, 'medium'], // 82% complete
    [28, 28, 7, true, 'medium'], // too few weigh-ins for high
    [27, 27, 27, true, 'medium'], // not a full 28 days
    [21, 15, 5, true, 'medium'], // 71% complete
    [21, 14, 5, true, 'low'], // 67% complete
    [20, 20, 20, true, 'low'], // under 21 days
    [14, 14, 14, true, 'low'],
    [28, 28, 28, false, 'medium'], // young trend: one level down
    [21, 21, 21, false, 'low'],
    [14, 14, 14, false, 'low'],
  ] as const)('%d days, %d complete, %d weigh-ins, settled %s -> %s', (windowDays, completeDays, weighIns, settled, expected) => {
    expect(tdeeConfidence(windowDays, completeDays, weighIns, settled)).toBe(expected)
  })

  it('grows with the data in real scenarios', () => {
    expect(estimateTdee(scenario({ loggedDays: 14 }))?.confidence).toBe('low')
    expect(estimateTdee(scenario({ loggedDays: 21 }))?.confidence).toBe('medium')
    expect(estimateTdee(scenario({ loggedDays: 28 }))?.confidence).toBe('high')
    expect(estimateTdee(scenario({ loggedDays: 28, weighEvery: 5 }))?.confidence).toBe('medium')
    expect(estimateTdee(scenario({ loggedDays: 28, historyDays: 41 }))?.confidence).toBe('medium')
    expect(estimateTdee(scenario({ loggedDays: 28, historyDays: 42 }))?.confidence).toBe('high')
  })
})

describe('blendTdee', () => {
  const estimate = (tdee: number, confidence: TdeeEstimate['confidence']): TdeeEstimate =>
    ({ tdee, confidence, windowDays: 28, completeDays: 28, weighIns: 28, meanIntakeKcal: 2000, trendChangeKg: 0, from: ago(28), to: ago(1) })

  it.each([
    ['low', 0.35, 2570],
    ['medium', 0.6, 2620],
    ['high', 0.85, 2670],
  ] as const)('leans %s-confidence estimates %d of the way to the measured value', (confidence, _weight, expected) => {
    expect(blendTdee(2500, estimate(2700, confidence))).toBeCloseTo(expected, 6)
  })

  it('is the formula value without an estimate', () => {
    expect(blendTdee(2500, null)).toBe(2500)
    expect(blendTdee(2500, undefined)).toBe(2500)
  })

  it.each([
    ['far below', 1200, 'high', 1875],
    ['far above', 4500, 'high', 3125],
    ['exactly at the lower limit after mixing', 1250, 'low', 2062.5],
    ['low confidence, far below', 500, 'low', 1875],
    ['just inside', 2000, 'high', 2075],
  ] as const)('never moves more than 25%% from the formula: %s', (_label, measured, confidence, expected) => {
    expect(blendTdee(2500, estimate(measured, confidence))).toBeCloseTo(expected, 6)
  })

  it('stays within the band for any measured value', () => {
    for (const confidence of ['low', 'medium', 'high'] as const) {
      for (let measured = 0; measured <= 9000; measured += 250) {
        const blended = blendTdee(2400, estimate(measured, confidence))
        expect(blended).toBeGreaterThanOrEqual(1800)
        expect(blended).toBeLessThanOrEqual(3000)
      }
    }
  })

  it('never returns NaN', () => {
    expect(blendTdee(Number.NaN, estimate(2300, 'high'))).toBe(2300)
    expect(blendTdee(Number.NaN, null)).toBe(0)
    expect(blendTdee(0, null)).toBe(0)
    expect(blendTdee(2500, estimate(Number.NaN, 'high'))).toBe(2500)
  })
})
