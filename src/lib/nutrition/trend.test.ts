import { describe, expect, it } from 'vitest'
import { addDays } from '../dates'
import type { ISODate, WeightEntry } from '../types'
import { dailyWeights, isPlausibleWeighIn, latestTrendKg, trendOn, weeklyRateKg, weightTrend, type TrendPoint } from './trend'

const D0: ISODate = '2026-03-01'

function w(dayOffset: number, kg: number, id = `w${dayOffset}-${kg}`): WeightEntry {
  return { id, date: addDays(D0, dayOffset), time: dayOffset * 86_400_000, kg }
}

/** A trend series built by hand: one point per day, with a weigh-in on the days listed (all days by default). */
function series(trendKg: readonly number[], weighInDays?: readonly number[]): TrendPoint[] {
  return trendKg.map((t, i) => ({ date: addDays(D0, i), trendKg: t, kg: !weighInDays || weighInDays.includes(i) ? t : null }))
}

describe('weightTrend', () => {
  it('is empty without weigh-ins', () => {
    expect(weightTrend([])).toEqual([])
  })

  it('seeds the trend with the first weigh-in', () => {
    expect(weightTrend([w(0, 80)])).toEqual([{ date: D0, kg: 80, trendKg: 80 }])
  })

  it('moves a tenth of the way to each daily weigh-in', () => {
    const t = weightTrend([w(0, 80), w(1, 81), w(2, 81)])
    expect(t.map((p) => p.trendKg)).toEqual([80, expect.closeTo(80.1, 9), expect.closeTo(80.19, 9)])
    expect(t.map((p) => p.kg)).toEqual([80, 81, 81])
  })

  it('gives one point per calendar day and carries the trend through gaps', () => {
    const t = weightTrend([w(0, 80), w(3, 82)])
    expect(t.map((p) => p.date)).toEqual([D0, addDays(D0, 1), addDays(D0, 2), addDays(D0, 3)])
    expect(t.map((p) => p.kg)).toEqual([80, null, null, 82])
    expect(t[1]?.trendKg).toBe(80)
    expect(t[2]?.trendKg).toBe(80)
    // weight 1 - 0.9^3 = 0.271 after a three-day gap
    expect(t[3]?.trendKg).toBeCloseTo(80 + 0.271 * 2, 9)
  })

  it('treats a gap like that many daily steps toward the same reading', () => {
    const gapped = weightTrend([w(0, 80), w(5, 83)])
    const daily = weightTrend([w(0, 80), w(1, 83), w(2, 83), w(3, 83), w(4, 83), w(5, 83)])
    expect(latestTrendKg(gapped)).toBeCloseTo(latestTrendKg(daily) ?? 0, 9)
  })

  it('weights a reading after a long gap almost fully', () => {
    const t = weightTrend([w(0, 80), w(60, 75)])
    expect(latestTrendKg(t)).toBeCloseTo(75, 1)
  })

  it('uses the mean of several weigh-ins on one day', () => {
    const t = weightTrend([w(0, 80, 'a'), w(0, 81, 'b'), w(1, 82, 'c'), w(1, 84, 'd')])
    expect(t.map((p) => p.kg)).toEqual([80.5, 83])
    expect(t[1]?.trendKg).toBeCloseTo(80.75, 9)
  })

  it('does not depend on the order of the entries', () => {
    const entries = [w(0, 80), w(2, 79.5), w(3, 79.8), w(7, 79)]
    expect(weightTrend([...entries].reverse())).toEqual(weightTrend(entries))
  })

  it('stays between the smallest and largest weigh-in', () => {
    const kgs = [80, 82.5, 79, 81, 78.4, 80.2, 77.9]
    const t = weightTrend(kgs.map((kg, i) => w(i * 2, kg)))
    for (const p of t) {
      expect(p.trendKg).toBeGreaterThanOrEqual(77.9)
      expect(p.trendKg).toBeLessThanOrEqual(82.5)
    }
  })

  it.each([
    ['20 kg', 20],
    ['under 20 kg', 3],
    ['400 kg', 400],
    ['over 400 kg', 800],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a negative number', -80],
  ])('ignores an impossible weigh-in: %s', (_label, kg) => {
    const t = weightTrend([w(0, 80), w(1, kg), w(2, 81)])
    expect(t.map((p) => p.kg)).toEqual([80, null, 81])
    expect(t[2]?.trendKg).toBeCloseTo(80 + 0.19, 9)
    expect(weightTrend([w(0, kg)])).toEqual([])
  })

  it('accepts weigh-ins just inside the bounds and ignores malformed dates', () => {
    expect(isPlausibleWeighIn({ date: D0, kg: 20.1 })).toBe(true)
    expect(isPlausibleWeighIn({ date: D0, kg: 399.9 })).toBe(true)
    expect(isPlausibleWeighIn({ date: '2026-02-30', kg: 80 })).toBe(false)
    expect(isPlausibleWeighIn({ date: 'yesterday', kg: 80 })).toBe(false)
    expect(dailyWeights([{ id: 'x', date: 'nope', time: 0, kg: 80 }, w(0, 81)])).toEqual([{ date: D0, kg: 81 }])
  })

  it('extends to `until`, carrying the trend forward', () => {
    const t = weightTrend([w(0, 80), w(1, 81)], { until: addDays(D0, 4) })
    expect(t).toHaveLength(5)
    expect(t[4]).toEqual({ date: addDays(D0, 4), kg: null, trendKg: t[1]?.trendKg })
  })

  it('stops at `until` and leaves later weigh-ins out', () => {
    const t = weightTrend([w(0, 80), w(1, 81), w(5, 90)], { until: addDays(D0, 2) })
    expect(t.map((p) => p.kg)).toEqual([80, 81, null])
    expect(weightTrend([w(3, 80)], { until: D0 })).toEqual([])
  })

  it('honours a custom smoothing constant and falls back to 0.1 for a bad one', () => {
    expect(weightTrend([w(0, 80), w(1, 82)], { alpha: 0.5 })[1]?.trendKg).toBeCloseTo(81, 9)
    expect(weightTrend([w(0, 80), w(1, 82)], { alpha: 1 })[1]?.trendKg).toBeCloseTo(82, 9)
    for (const alpha of [0, -1, 2, Number.NaN]) {
      expect(weightTrend([w(0, 80), w(1, 82)], { alpha })[1]?.trendKg).toBeCloseTo(80.2, 9)
    }
  })

  it('follows a steady loss at the same rate once it has settled', () => {
    // 0.1 kg a day for 80 days: the trend lags by (1 - alpha) / alpha = 9 days but moves at the same speed.
    const t = weightTrend(Array.from({ length: 80 }, (_, i) => w(i, 90 - 0.1 * i)))
    expect(weeklyRateKg(t)).toBeCloseTo(-0.7, 2)
    expect((latestTrendKg(t) ?? 0) - (90 - 0.1 * 79)).toBeCloseTo(0.9, 2)
  })
})

describe('weeklyRateKg', () => {
  it('is the slope of the trend, per week', () => {
    expect(weeklyRateKg(series(Array.from({ length: 21 }, (_, i) => 80 - 0.1 * i)))).toBeCloseTo(-0.7, 9)
    expect(weeklyRateKg(series(Array.from({ length: 21 }, (_, i) => 60 + 0.05 * i)))).toBeCloseTo(0.35, 9)
    expect(weeklyRateKg(series(Array.from({ length: 21 }, () => 70)))).toBeCloseTo(0, 9)
  })

  it('fits a least-squares line rather than joining the end points', () => {
    // A zig-zag has no slope; for 70, 70, 73, 73 least squares gives 1.2 kg a day where the end points would say 1.0.
    expect(weeklyRateKg(series([70, 73, 70, 73, 70]), 21, 2)).toBeCloseTo(0, 9)
    expect(weeklyRateKg(series([70, 70, 73, 73]), 21, 2)).toBeCloseTo(((3 * 1.5 + 3 * 0.5) / 5) * 7, 9)
  })

  it('looks only at the last windowDays days', () => {
    const steepThenFlat = [...Array.from({ length: 30 }, (_, i) => 90 - 0.5 * i), ...Array.from({ length: 21 }, () => 75)]
    expect(weeklyRateKg(series(steepThenFlat))).toBeCloseTo(0, 9)
    expect(weeklyRateKg(series(steepThenFlat), 7)).toBeNull() // 7 days of trend is under minDays
    expect(weeklyRateKg(series(steepThenFlat), 7, 7)).toBeCloseTo(0, 9)
  })

  it.each([
    [9, null],
    [10, -0.7],
    [11, -0.7],
  ])('needs at least minDays days of trend: %d days', (days, expected) => {
    const rate = weeklyRateKg(series(Array.from({ length: days }, (_, i) => 80 - 0.1 * i)))
    if (expected === null) expect(rate).toBeNull()
    else expect(rate).toBeCloseTo(expected, 9)
  })

  it.each([
    [[0, 10, 20], null],
    [[0, 7, 14, 20], -0.7],
    [[17, 18, 19, 20], -0.7],
  ])('needs at least 4 weigh-ins inside the window: days %j', (weighInDays, expected) => {
    const rate = weeklyRateKg(series(Array.from({ length: 21 }, (_, i) => 80 - 0.1 * i), weighInDays))
    if (expected === null) expect(rate).toBeNull()
    else expect(rate).toBeCloseTo(expected, 9)
  })

  it('does not count weigh-ins that fell out of the window', () => {
    const t = series(Array.from({ length: 40 }, (_, i) => 80 - 0.1 * i), [0, 1, 2, 3, 4, 5, 30, 39])
    expect(weeklyRateKg(t)).toBeNull()
  })

  it('is null for an empty trend and never NaN', () => {
    expect(weeklyRateKg([])).toBeNull()
    expect(weeklyRateKg(series(Array.from({ length: 21 }, () => Number.NaN)))).toBeNull()
    expect(weeklyRateKg(series(Array.from({ length: 21 }, (_, i) => 80 - 0.1 * i)), Number.NaN, Number.NaN)).toBeCloseTo(-0.7, 9)
  })
})

describe('latestTrendKg and trendOn', () => {
  it('reads the last and a given day', () => {
    const t = weightTrend([w(0, 80), w(1, 81), w(4, 82)])
    expect(latestTrendKg(t)).toBe(t[4]?.trendKg)
    expect(trendOn(t, addDays(D0, 1))).toBeCloseTo(80.1, 9)
    expect(trendOn(t, addDays(D0, 2))).toBeCloseTo(80.1, 9)
    expect(trendOn(t, addDays(D0, -1))).toBeNull()
    expect(trendOn(t, addDays(D0, 5))).toBeNull()
    expect(trendOn(t, 'not-a-date')).toBeNull()
  })

  it('is null without a trend', () => {
    expect(latestTrendKg([])).toBeNull()
    expect(trendOn([], D0)).toBeNull()
  })
})
