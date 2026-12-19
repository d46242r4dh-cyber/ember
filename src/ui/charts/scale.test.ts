import { describe, expect, it } from 'vitest'
import {
  areaPath,
  barPath,
  cleanPoints,
  dotsPath,
  extent,
  fitLabels,
  indexTicks,
  invertScale,
  lastPoint,
  linePath,
  linearScale,
  nearestIndex,
  niceScale,
  niceStep,
  pointAt,
  resolveYDomain,
  segmentLayout,
  shares,
  thinPoints,
  ticksWithin,
  timeTicks,
  unionXs,
  type Point,
} from './scale'

const id = (v: number) => v
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Every number in a path string must be finite. */
function expectCleanPath(d: string) {
  expect(d).not.toMatch(/NaN|Infinity|undefined/)
}

describe('linearScale', () => {
  it('maps a domain onto a range, including reversed pixel ranges', () => {
    const s = linearScale([0, 10], [100, 0])
    expect(s(0)).toBe(100)
    expect(s(10)).toBe(0)
    expect(s(2.5)).toBe(75)
  })

  it('handles negative ranges', () => {
    const s = linearScale([-20, -10], [0, 200])
    expect(s(-20)).toBe(0)
    expect(s(-15)).toBe(100)
    expect(s(-10)).toBe(200)
  })

  it('puts everything in the middle when the domain has no width', () => {
    const s = linearScale([5, 5], [0, 80])
    expect(s(5)).toBe(40)
    expect(s(999)).toBe(40)
  })

  it('never returns NaN or Infinity', () => {
    expect(linearScale([0, 10], [0, 100])(Number.NaN)).toBe(0)
    expect(linearScale([0, 10], [0, 100])(Number.POSITIVE_INFINITY)).toBe(0)
    expect(linearScale([Number.NaN, 10], [20, 100])(5)).toBe(20)
    expect(Number.isFinite(linearScale([0, Number.POSITIVE_INFINITY], [0, 100])(5))).toBe(true)
  })

  it('inverts', () => {
    const inv = invertScale([0, 10], [100, 300])
    expect(inv(200)).toBe(5)
  })
})

describe('extent', () => {
  it('ignores nulls and non-finite values', () => {
    expect(extent([3, null, Number.NaN, -2, undefined, 9, Number.POSITIVE_INFINITY])).toEqual([-2, 9])
  })

  it('is null for empty or all-null data', () => {
    expect(extent([])).toBeNull()
    expect(extent([null, undefined, Number.NaN])).toBeNull()
  })

  it('accepts a single value', () => {
    expect(extent([4])).toEqual([4, 4])
  })
})

describe('niceStep', () => {
  it('lands on 1, 2 or 5 times a power of ten', () => {
    expect(niceStep(10, 5)).toBe(2)
    expect(niceStep(100, 3)).toBe(50)
    expect(niceStep(0.9, 3)).toBeCloseTo(0.5)
    expect(niceStep(7, 3)).toBe(5)
  })

  it('falls back to 1 for nonsense', () => {
    expect(niceStep(0, 4)).toBe(1)
    expect(niceStep(-5, 4)).toBe(1)
    expect(niceStep(Number.NaN, 4)).toBe(1)
    expect(niceStep(10, 0)).toBe(1)
  })
})

describe('niceScale', () => {
  it('widens to round numbers with at most four ticks', () => {
    const s = niceScale(81.3, 86.2)
    expect(s.ticks.length).toBeLessThanOrEqual(4)
    expect(s.min).toBeLessThanOrEqual(81.3)
    expect(s.max).toBeGreaterThanOrEqual(86.2)
    expect(s.ticks[0]).toBe(s.min)
    expect(s.ticks[s.ticks.length - 1]).toBe(s.max)
    expect(s.ticks).toEqual([80, 85, 90])
  })

  it('gives clean decimals', () => {
    const s = niceScale(0.12, 0.58)
    for (const t of s.ticks) expect(String(t).length).toBeLessThanOrEqual(4)
    expect(s.ticks).toEqual([0, 0.2, 0.4, 0.6])
  })

  it('respects maxTicks for any range', () => {
    const cases: [number, number][] = [
      [0, 1],
      [0, 2240],
      [48, 171],
      [-37, 12],
      [-900, -100],
      [0.001, 0.0042],
      [1e6, 9.7e6],
      [59.5, 60.5],
    ]
    for (const [lo, hi] of cases) {
      for (const max of [2, 3, 4, 5, 6]) {
        const s = niceScale(lo, hi, max)
        expect(s.ticks.length).toBeGreaterThanOrEqual(2)
        expect(s.ticks.length).toBeLessThanOrEqual(max)
        expect(s.min).toBeLessThanOrEqual(lo)
        expect(s.max).toBeGreaterThanOrEqual(hi)
        for (const t of s.ticks) expect(Number.isFinite(t)).toBe(true)
      }
    }
  })

  it('handles negative ranges', () => {
    const s = niceScale(-37, -4)
    expect(s.min).toBe(-40)
    expect(s.max).toBe(0)
    expect(s.ticks).toEqual([-40, -20, 0])
  })

  it('opens a flat series instead of dividing by zero', () => {
    const flat = niceScale(70, 70)
    expect(flat.min).toBeLessThan(70)
    expect(flat.max).toBeGreaterThan(70)
    expect(flat.ticks).toContain(70)

    const zero = niceScale(0, 0)
    expect(zero.min).toBe(0)
    expect(zero.max).toBe(1)

    const negative = niceScale(-5, -5)
    expect(negative.min).toBeLessThan(-5)
    expect(negative.max).toBeGreaterThan(-5)
    expect(negative.max).toBeLessThanOrEqual(0)
  })

  it('never lets a flat positive series dip below zero', () => {
    expect(niceScale(0.4, 0.4).min).toBeGreaterThanOrEqual(0)
  })

  it('survives non-finite and reversed input', () => {
    const a = niceScale(Number.NaN, Number.NaN)
    expect(a.ticks.every(Number.isFinite)).toBe(true)
    const b = niceScale(10, 2)
    expect(b.min).toBeLessThanOrEqual(2)
    expect(b.max).toBeGreaterThanOrEqual(10)
    const c = niceScale(Number.NEGATIVE_INFINITY, 50)
    expect(c.ticks.every(Number.isFinite)).toBe(true)
  })
})

describe('ticksWithin', () => {
  it('stays inside the bounds', () => {
    expect(ticksWithin(40, 190, 4)).toEqual([50, 100, 150])
    expect(ticksWithin(0, 21, 4)).toEqual([0, 10, 20])
  })

  it('uses the finest round step that fits', () => {
    expect(ticksWithin(45.5, 67.5, 4)).toEqual([50, 55, 60, 65])
    expect(ticksWithin(79.5, 86.8, 4)).toEqual([80, 82, 84, 86])
    expect(ticksWithin(-0.37, -0.04, 4)).toEqual([-0.3, -0.2, -0.1])
    for (const [lo, hi] of [[0, 1], [0, 2650], [-900, -100], [0.001, 0.0042], [1e6, 9.7e6]] as const) {
      const ticks = ticksWithin(lo, hi, 4)
      expect(ticks.length).toBeGreaterThanOrEqual(2)
      expect(ticks.length).toBeLessThanOrEqual(4)
      for (const t of ticks) {
        expect(t).toBeGreaterThanOrEqual(lo)
        expect(t).toBeLessThanOrEqual(hi)
      }
    }
  })

  it('handles a point, a reversed range and bad input', () => {
    expect(ticksWithin(5, 5)).toEqual([5])
    expect(ticksWithin(10, 0, 3)).toEqual([0, 5, 10])
    expect(ticksWithin(Number.NaN, 4)).toEqual([])
  })
})

describe('resolveYDomain', () => {
  it('fits the data by default, with a little headroom and round ticks inside', () => {
    const s = resolveYDomain([82.1, 84.6, null, 83.3])
    expect(s.min).toBeLessThan(82.1)
    expect(s.min).toBeGreaterThan(81)
    expect(s.max).toBeGreaterThan(84.6)
    expect(s.max).toBeLessThan(86)
    expect(s.ticks).toEqual([82, 83, 84])
    expect(s.ticks.length).toBeLessThanOrEqual(4)
  })

  it('does not let headroom push a positive axis below zero or a negative one above it', () => {
    expect(resolveYDomain([1, 40]).min).toBe(0)
    expect(resolveYDomain([-40, -1]).max).toBe(0)
  })

  it('allows one extra tick rather than leaving only two', () => {
    expect(resolveYDomain([7.1, 8.1, 5.8], 'from-zero').ticks).toEqual([0, 2, 4, 6, 8])
    expect(resolveYDomain([1850, 2630, 2240], 'from-zero').ticks).toEqual([0, 1000, 2000])
    expect(resolveYDomain([52, 171], [40, 188]).ticks).toEqual([50, 100, 150])
  })

  it('keeps a flat series readable', () => {
    const s = resolveYDomain([54, 54, 54])
    expect(s.min).toBeLessThan(54)
    expect(s.max).toBeGreaterThan(54)
    expect(s.ticks.length).toBeGreaterThanOrEqual(2)
  })

  it('anchors at zero when asked, for positive and for negative data', () => {
    expect(resolveYDomain([1800, 2400], 'from-zero').min).toBe(0)
    const negative = resolveYDomain([-300, -120], 'from-zero')
    expect(negative.max).toBe(0)
    expect(negative.min).toBeLessThanOrEqual(-300)
  })

  it('uses explicit bounds as given, in either order', () => {
    const s = resolveYDomain([1, 2, 3], [40, 200])
    expect([s.min, s.max]).toEqual([40, 200])
    expect(s.ticks.every((t) => t >= 40 && t <= 200)).toBe(true)
    expect(resolveYDomain([], [200, 40]).min).toBe(40)
  })

  it('falls back to the data when explicit bounds are unusable', () => {
    const s = resolveYDomain([10, 20], [Number.NaN, 5])
    expect(s.min).toBeLessThanOrEqual(10)
    expect(s.max).toBeGreaterThanOrEqual(20)
  })

  it('gives 0..1 for empty and all-null data, and a real axis for all zeros', () => {
    for (const values of [[], [null, null]]) {
      const s = resolveYDomain(values)
      expect([s.min, s.max]).toEqual([0, 1])
    }
    const zeros = resolveYDomain([0, 0, 0], 'from-zero')
    expect(zeros.min).toBe(0)
    expect(zeros.max).toBeGreaterThan(0)
  })
})

describe('timeTicks', () => {
  const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m, d, h, min).getTime()

  it('marks a day at 6-hour boundaries from local midnight', () => {
    const t0 = local(2026, 11, 19)
    const t = timeTicks(t0, local(2026, 11, 20))
    expect(t.unit).toBe('hour')
    expect(t.step).toBe(6)
    expect(t.ticks.map((ms) => new Date(ms).getHours())).toEqual([0, 6, 12, 18, 0])
    for (const ms of t.ticks) expect(new Date(ms).getMinutes()).toBe(0)
  })

  it('keeps hour ticks on multiples of the step when the range starts mid-hour', () => {
    const t = timeTicks(local(2026, 11, 18, 22, 47), local(2026, 11, 19, 7, 5))
    expect(t.unit).toBe('hour')
    for (const ms of t.ticks) {
      const d = new Date(ms)
      expect(d.getMinutes()).toBe(0)
      expect(d.getHours() % t.step).toBe(0)
    }
    expect(t.ticks.length).toBeGreaterThanOrEqual(3)
    expect(t.ticks.length).toBeLessThanOrEqual(5)
  })

  it('uses round minutes for a workout', () => {
    const t = timeTicks(local(2026, 11, 19, 17, 3), local(2026, 11, 19, 17, 58))
    expect(t.unit).toBe('minute')
    for (const ms of t.ticks) expect(new Date(ms).getMinutes() % t.step).toBe(0)
    expect(t.ticks.length).toBeLessThanOrEqual(5)
    expect(t.ticks.length).toBeGreaterThanOrEqual(2)
  })

  it('marks six weeks on Mondays at local midnight', () => {
    const t = timeTicks(local(2026, 10, 8), local(2026, 11, 19))
    expect(t.unit).toBe('week')
    expect(t.ticks.length).toBeGreaterThanOrEqual(2)
    expect(t.ticks.length).toBeLessThanOrEqual(5)
    for (const ms of t.ticks) {
      const d = new Date(ms)
      expect(d.getDay()).toBe(1)
      expect(d.getHours()).toBe(0)
    }
  })

  it('keeps two-week ticks on the same Mondays as the window slides', () => {
    const a = timeTicks(local(2026, 10, 8), local(2026, 11, 19)).ticks
    const b = timeTicks(local(2026, 10, 9), local(2026, 11, 20)).ticks
    const shared = a.filter((ms) => b.includes(ms))
    expect(shared.length).toBeGreaterThanOrEqual(Math.min(a.length, b.length) - 1)
  })

  it('marks a week at midnights', () => {
    const t = timeTicks(local(2026, 11, 14), local(2026, 11, 18))
    expect(t.unit).toBe('day')
    expect(t.step).toBe(1)
    expect(t.ticks).toHaveLength(5)
    for (const ms of t.ticks) expect(new Date(ms).getHours()).toBe(0)
  })

  it('marks several months on month starts and years on 1 January', () => {
    const months = timeTicks(local(2026, 7, 20), local(2026, 11, 19))
    expect(months.unit).toBe('month')
    for (const ms of months.ticks) expect(new Date(ms).getDate()).toBe(1)
    expect(months.ticks).toHaveLength(4)

    const years = timeTicks(local(2019, 5, 1), local(2026, 11, 19))
    expect(years.unit).toBe('year')
    for (const ms of years.ticks) {
      const d = new Date(ms)
      expect([d.getMonth(), d.getDate()]).toEqual([0, 1])
    }
  })

  it('stays within the range, ascending, without duplicates and within the limit', () => {
    const spans = [20 * 60_000, 3 * HOUR, 9 * HOUR, DAY, 3 * DAY, 14 * DAY, 30 * DAY, 42 * DAY, 90 * DAY, 200 * DAY, 400 * DAY, 2000 * DAY]
    const starts = [local(2026, 2, 27, 13, 20), local(2026, 9, 24, 0, 0), local(2026, 11, 19, 7, 31), local(2024, 1, 28, 23, 0)]
    for (const t0 of starts) {
      for (const span of spans) {
        for (const max of [3, 5]) {
          const t = timeTicks(t0, t0 + span, max)
          expect(t.ticks.length).toBeLessThanOrEqual(max)
          for (let i = 0; i < t.ticks.length; i++) {
            const tick = t.ticks[i] ?? Number.NaN
            expect(tick).toBeGreaterThanOrEqual(t0)
            expect(tick).toBeLessThanOrEqual(t0 + span)
            if (i > 0) expect(tick).toBeGreaterThan(t.ticks[i - 1] ?? Number.NaN)
          }
        }
      }
    }
  })

  it('gives at least one tick for every span from a few hours up', () => {
    const t0 = new Date(2026, 4, 3, 9, 10).getTime()
    for (const span of [4 * HOUR, DAY, 7 * DAY, 30 * DAY, 42 * DAY, 365 * DAY]) {
      expect(timeTicks(t0, t0 + span).ticks.length).toBeGreaterThanOrEqual(1)
    }
  })

  it('handles a zero-width range, a reversed range and bad input', () => {
    const midnight = local(2026, 11, 19)
    expect(timeTicks(midnight, midnight).ticks).toEqual([midnight])
    expect(timeTicks(midnight + 1234, midnight + 1234).ticks).toEqual([])
    expect(timeTicks(local(2026, 11, 20), local(2026, 11, 19)).ticks.length).toBe(5)
    expect(timeTicks(Number.NaN, 5).ticks).toEqual([])
  })
})

describe('indexTicks', () => {
  it('uses whole numbers only', () => {
    expect(indexTicks(0, 4)).toEqual([0, 1, 2, 3, 4])
    expect(indexTicks(0, 11)).toEqual([0, 5, 10])
    expect(indexTicks(0, 29, 5)).toEqual([0, 10, 20])
    expect(indexTicks(-0.5, 0.5)).toEqual([0])
  })

  it('handles empty and bad ranges', () => {
    expect(indexTicks(0.2, 0.8)).toEqual([])
    expect(indexTicks(Number.NaN, 3)).toEqual([])
    expect(indexTicks(3, 3)).toEqual([3])
  })
})

describe('nearestIndex', () => {
  const xs = [0, 10, 20, 30, 100]

  it('finds the closest value', () => {
    expect(nearestIndex(xs, -5)).toBe(0)
    expect(nearestIndex(xs, 4)).toBe(0)
    expect(nearestIndex(xs, 6)).toBe(1)
    expect(nearestIndex(xs, 64)).toBe(3)
    expect(nearestIndex(xs, 66)).toBe(4)
    expect(nearestIndex(xs, 1e9)).toBe(4)
  })

  it('breaks ties toward the earlier value', () => {
    expect(nearestIndex(xs, 5)).toBe(0)
  })

  it('handles empty, single and non-finite input', () => {
    expect(nearestIndex([], 3)).toBe(-1)
    expect(nearestIndex([7], -100)).toBe(0)
    expect(nearestIndex(xs, Number.NaN)).toBe(0)
  })

  it('agrees with a linear scan on a dense series', () => {
    const dense = Array.from({ length: 1440 }, (_, i) => i * 60_000)
    for (const target of [0, 59_999, 30_001, 43_170_500, 86_340_000, 90_000_000]) {
      let best = 0
      for (let i = 1; i < dense.length; i++) if (Math.abs((dense[i] ?? 0) - target) < Math.abs((dense[best] ?? 0) - target)) best = i
      expect(nearestIndex(dense, target)).toBe(best)
    }
  })
})

describe('cleanPoints, unionXs, pointAt, lastPoint', () => {
  it('returns clean sorted input untouched', () => {
    const points: Point[] = [
      { x: 1, y: 2 },
      { x: 2, y: null },
      { x: 3, y: 4 },
    ]
    expect(cleanPoints(points)).toBe(points)
  })

  it('sorts, drops bad x and turns bad y into gaps', () => {
    const cleaned = cleanPoints([
      { x: 3, y: 1 },
      { x: Number.NaN, y: 5 },
      { x: 1, y: Number.POSITIVE_INFINITY },
      { x: 2, y: 7 },
    ])
    expect(cleaned).toEqual([
      { x: 1, y: null },
      { x: 2, y: 7 },
      { x: 3, y: 1 },
    ])
  })

  it('merges x positions that carry a value', () => {
    expect(
      unionXs([
        [
          { x: 1, y: 1 },
          { x: 3, y: null },
          { x: 5, y: 2 },
        ],
        [
          { x: 5, y: 9 },
          { x: 2, y: 9 },
        ],
        [],
      ]),
    ).toEqual([1, 2, 5])
    expect(unionXs([[{ x: 1, y: 1 }, { x: 3, y: null }, { x: Number.NaN, y: null }]], true)).toEqual([1, 3])
    expect(unionXs([])).toEqual([])
  })

  it('finds the value at an x, within a tolerance, skipping gaps', () => {
    const points: Point[] = [
      { x: 0, y: 10 },
      { x: 10, y: null },
      { x: 20, y: 30 },
      { x: 30, y: 40 },
    ]
    expect(pointAt(points, 20)).toEqual({ x: 20, y: 30 })
    expect(pointAt(points, 21)).toBeNull()
    expect(pointAt(points, 21, 2)).toEqual({ x: 20, y: 30 })
    expect(pointAt(points, 10, 3)).toBeNull()
    expect(pointAt(points, 26, 100)).toEqual({ x: 30, y: 40 })
    expect(pointAt([], 5, 100)).toBeNull()
    expect(pointAt(points, Number.NaN, 100)).toBeNull()
    expect(pointAt([{ x: 4, y: 1 }], 4)).toEqual({ x: 4, y: 1 })
  })

  it('finds the last point with a value', () => {
    expect(lastPoint([{ x: 1, y: 5 }, { x: 2, y: 6 }, { x: 3, y: null }])).toEqual({ x: 2, y: 6 })
    expect(lastPoint([{ x: 1, y: null }])).toBeNull()
    expect(lastPoint([])).toBeNull()
  })
})

describe('thinPoints', () => {
  const dense: Point[] = Array.from({ length: 86_400 }, (_, i) => ({ x: i, y: 60 + 40 * Math.sin(i / 700) + (i === 40_000 ? 90 : 0) }))

  it('leaves sparse series alone', () => {
    const few: Point[] = [{ x: 0, y: 1 }, { x: 1, y: 2 }]
    expect(thinPoints(few, 0, 1, 300)).toBe(few)
    expect(thinPoints(dense, 0, 0, 300)).toBe(dense)
  })

  it('keeps the outline: same extent, the spike, the ends, far fewer points', () => {
    const thin = thinPoints(dense, 0, 86_399, 300)
    expect(thin.length).toBeLessThanOrEqual(300 * 4)
    expect(extent(thin.map((p) => p.y))).toEqual(extent(dense.map((p) => p.y)))
    expect(thin[0]).toBe(dense[0])
    expect(thin[thin.length - 1]).toBe(dense[dense.length - 1])
    expect(thin.some((p) => p.x === 40_000)).toBe(true)
    for (let i = 1; i < thin.length; i++) expect(thin[i]?.x ?? 0).toBeGreaterThanOrEqual(thin[i - 1]?.x ?? 0)
  })

  it('keeps gaps', () => {
    const withGap = dense.map((p) => (p.x >= 20_000 && p.x < 30_000 ? { x: p.x, y: null } : p))
    const thin = thinPoints(withGap, 0, 86_399, 300)
    const nulls = thin.filter((p) => p.y === null)
    expect(nulls).toHaveLength(1)
    const d = linePath(thin, id, id)
    expect(d.match(/M/g)).toHaveLength(2)
  })
})

describe('linePath', () => {
  it('is empty for no data and all-null data', () => {
    expect(linePath([], id, id)).toBe('')
    expect(linePath([{ x: 1, y: null }, { x: 2, y: null }], id, id)).toBe('')
  })

  it('draws a lone point as a zero-length segment', () => {
    expect(linePath([{ x: 5, y: 7 }], id, id)).toBe('M5,7L5,7')
  })

  it('lifts the pen at gaps', () => {
    const d = linePath(
      [
        { x: 0, y: 1 },
        { x: 1, y: 2 },
        { x: 2, y: null },
        { x: 3, y: 4 },
        { x: 4, y: null },
        { x: 5, y: 6 },
        { x: 6, y: 7 },
      ],
      id,
      id,
    )
    expect(d).toBe('M0,1L1,2M3,4L3,4M5,6L6,7')
  })

  it('rounds to a tenth of a pixel and skips non-finite values', () => {
    const d = linePath([{ x: 0.123, y: 9.987 }, { x: 1, y: Number.NaN }, { x: 2, y: -0.01 }], id, id)
    expect(d).toBe('M0.1,10L0.1,10M2,0L2,0')
    expectCleanPath(d)
  })

  it('draws all-equal values as a flat line through a zero-width scale', () => {
    const sy = linearScale([5, 5], [100, 0])
    const d = linePath([{ x: 0, y: 5 }, { x: 10, y: 5 }], id, sy)
    expect(d).toBe('M0,50L10,50')
  })
})

describe('areaPath', () => {
  it('closes each run down to the baseline', () => {
    const d = areaPath(
      [
        { x: 0, y: 1 },
        { x: 1, y: 2 },
        { x: 2, y: null },
        { x: 3, y: 4 },
        { x: 4, y: 5 },
      ],
      id,
      id,
      10,
    )
    expect(d).toBe('M0,10L0,1L1,2L1,10ZM3,10L3,4L4,5L4,10Z')
  })

  it('has nothing to fill for empty data or a single point', () => {
    expect(areaPath([], id, id, 10)).toBe('')
    expect(areaPath([{ x: 1, y: 2 }], id, id, 10)).toBe('')
    expectCleanPath(areaPath([{ x: 1, y: 2 }, { x: 2, y: 3 }], id, id, Number.NaN))
  })
})

describe('dotsPath', () => {
  it('draws one circle per value and none for gaps', () => {
    const d = dotsPath([{ x: 10, y: 10 }, { x: 20, y: null }, { x: 30, y: 5 }], id, id, 3)
    expect(d.match(/M/g)).toHaveLength(2)
    expect(d.startsWith('M7,10a3,3')).toBe(true)
    expectCleanPath(d)
  })

  it('is empty for no data or no radius', () => {
    expect(dotsPath([], id, id, 3)).toBe('')
    expect(dotsPath([{ x: 1, y: 1 }], id, id, 0)).toBe('')
    expect(dotsPath([{ x: 1, y: 1 }], id, id, Number.NaN)).toBe('')
  })
})

describe('barPath', () => {
  it('rounds the data end and keeps the baseline square', () => {
    const d = barPath(10, 12, 100, 40, 4)
    expect(d).toBe('M10,100V44A4,4 0 0,1 14,40H18A4,4 0 0,1 22,44V100Z')
  })

  it('rounds the bottom of a negative bar', () => {
    const d = barPath(10, 12, 100, 130, 4)
    expect(d).toBe('M10,100V126A4,4 0 0,0 14,130H18A4,4 0 0,0 22,126V100Z')
  })

  it('shrinks the radius for short and narrow bars', () => {
    expect(barPath(0, 12, 100, 98, 4)).toContain('A2,2')
    expect(barPath(0, 4, 100, 50, 4)).toContain('A2,2')
  })

  it('draws nothing for a zero-height bar or bad input', () => {
    expect(barPath(0, 12, 100, 100, 4)).toBe('')
    expect(barPath(0, 0, 100, 50, 4)).toBe('')
    expect(barPath(Number.NaN, 12, 100, 50, 4)).toBe('')
    expect(barPath(0, 12, 100, Number.POSITIVE_INFINITY, 4)).toBe('')
  })
})

describe('shares', () => {
  it('adds up to exactly 100', () => {
    expect(shares([1, 1, 1])).toEqual([34, 33, 33])
    expect(shares([528, 1012, 603])).toEqual([25, 47, 28])
    for (const values of [[1, 2, 3, 4, 5, 6, 7], [0.1, 0.1, 99.8], [3, 0, 3, 0, 3]]) {
      expect(shares(values).reduce((a, b) => a + b, 0)).toBe(100)
    }
  })

  it('treats negative and non-finite parts as zero and survives an empty whole', () => {
    expect(shares([5, -3, Number.NaN, 5])).toEqual([50, 0, 0, 50])
    expect(shares([0, 0])).toEqual([0, 0])
    expect(shares([])).toEqual([])
    expect(shares([7])).toEqual([100])
  })
})

describe('segmentLayout', () => {
  it('fills the width with gaps between parts', () => {
    const boxes = segmentLayout([1, 1, 2], 104, 2, 3)
    expect(boxes.map((b) => b.width)).toEqual([25, 25, 50])
    expect(boxes.map((b) => b.x)).toEqual([0, 27, 54])
    const last = boxes[2]
    expect((last?.x ?? 0) + (last?.width ?? 0)).toBe(104)
  })

  it('gives zero parts no width and no gap', () => {
    const boxes = segmentLayout([3, 0, 1], 102, 2, 3)
    expect(boxes.map((b) => b.width)).toEqual([75, 0, 25])
    expect(boxes[2]?.x).toBe(77)
  })

  it('keeps a sliver visible and still ends at the full width', () => {
    const boxes = segmentLayout([1000, 1, 1000], 204, 2, 3)
    expect(boxes[1]?.width).toBe(3)
    const end = (boxes[2]?.x ?? 0) + (boxes[2]?.width ?? 0)
    expect(end).toBeCloseTo(204)
    expect(boxes[0]?.width).toBeCloseTo(98.5)
  })

  it('handles a single part, an empty whole, no room and bad input', () => {
    expect(segmentLayout([5], 100)).toEqual([{ x: 0, width: 100 }])
    expect(segmentLayout([0, 0], 100).every((b) => b.width === 0)).toBe(true)
    expect(segmentLayout([], 100)).toEqual([])
    expect(segmentLayout([1, 2], 0).every((b) => b.width === 0)).toBe(true)
    const cramped = segmentLayout([1, 1, 1, 1], 5, 2, 3)
    for (const b of cramped) {
      expect(Number.isFinite(b.x)).toBe(true)
      expect(b.width).toBeGreaterThanOrEqual(0)
    }
    expect(segmentLayout([Number.NaN, -4, 2], 50)).toEqual([
      { x: 0, width: 0 },
      { x: 0, width: 0 },
      { x: 0, width: 50 },
    ])
  })
})

describe('fitLabels', () => {
  it('keeps every label when they fit, pushed inside the limits', () => {
    const kept = fitLabels(
      [
        { center: 0, width: 30 },
        { center: 100, width: 30 },
        { center: 200, width: 30 },
      ],
      200,
    )
    expect([...kept.entries()]).toEqual([
      [0, 0],
      [1, 85],
      [2, 170],
    ])
  })

  it('thins out colliding labels, always keeping the last', () => {
    const labels = Array.from({ length: 14 }, (_, i) => ({ center: 10 + i * 20, width: 24 }))
    const kept = fitLabels(labels, 280)
    expect(kept.has(13)).toBe(true)
    const xs = [...kept.entries()].sort((a, b) => a[0] - b[0])
    for (let i = 1; i < xs.length; i++) {
      const [, x] = xs[i] ?? [0, 0]
      const [, previous] = xs[i - 1] ?? [0, 0]
      expect(x - (previous + 24)).toBeGreaterThanOrEqual(8)
    }
    expect(kept.size).toBe(7)
  })

  it('handles no labels and a single label wider than the axis', () => {
    expect(fitLabels([], 100).size).toBe(0)
    expect(fitLabels([{ center: 50, width: 400 }], 100).get(0)).toBe(0)
  })
})
