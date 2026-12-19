/*
 * Pure geometry for the charts: scales, ticks, nearest-point search and SVG
 * path builders. Nothing here touches the DOM or the clock, so all of it is
 * unit-tested in Node. Every function is total: bad input (NaN, Infinity,
 * empty arrays, reversed ranges) gives a safe, finite result.
 */

/** One sample of a series. A null y is a gap in the data. */
export interface Point {
  x: number
  y: number | null
}

/** Maps a data value to a pixel position. */
export type Scale = (value: number) => number

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Rounds a pixel coordinate to one decimal so path strings stay short. */
function px(v: number): string {
  const r = Math.round(v * 10) / 10
  return Object.is(r, -0) ? '0' : String(r)
}

/**
 * Linear scale from a data domain to a pixel range. A zero-width or invalid
 * domain maps everything to the middle of the range; a non-finite input maps
 * to the start of the range, so NaN never reaches an SVG attribute.
 */
export function linearScale(domain: readonly [number, number], range: readonly [number, number]): Scale {
  const [d0, d1] = domain
  const [r0, r1] = range
  const span = d1 - d0
  if (!isNum(d0) || !isNum(d1) || !isNum(r0) || !isNum(r1)) return () => (isNum(r0) ? r0 : 0)
  if (span === 0) return () => (r0 + r1) / 2
  const k = (r1 - r0) / span
  return (value) => (isNum(value) ? r0 + (value - d0) * k : r0)
}

/** The inverse of linearScale: pixel position back to a data value. */
export function invertScale(domain: readonly [number, number], range: readonly [number, number]): Scale {
  return linearScale(range, domain)
}

/** Smallest and largest finite value, or null when there is none. */
export function extent(values: Iterable<number | null | undefined>): [number, number] | null {
  let min = Infinity
  let max = -Infinity
  for (const v of values) {
    if (!isNum(v)) continue
    if (v < min) min = v
    if (v > max) max = v
  }
  return min <= max ? [min, max] : null
}

/**
 * A "nice" step for about `count` intervals across `span`: 1, 2 or 5 times a
 * power of ten (the classic Heckbert rule, as used by d3-scale's ticks).
 */
export function niceStep(span: number, count: number): number {
  if (!isNum(span) || span <= 0 || !isNum(count) || count < 1) return 1
  const raw = span / count
  const power = Math.pow(10, Math.floor(Math.log10(raw)))
  const fraction = raw / power
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10
  return nice * power
}

export interface NiceScale {
  /** Domain widened outward to whole steps. */
  min: number
  max: number
  step: number
  /** Tick values from min to max inclusive, at most `maxTicks` of them. */
  ticks: number[]
}

/** Removes binary noise such as 0.30000000000000004 from a tick value. */
function tidy(value: number, step: number): number {
  const digits = Math.max(0, Math.min(12, 2 - Math.floor(Math.log10(Math.abs(step) || 1))))
  const f = Math.pow(10, digits)
  const r = Math.round(value * f) / f
  return Object.is(r, -0) ? 0 : r
}

/**
 * Round axis for the values min..max: the domain is widened to whole steps and
 * carries at most `maxTicks` ticks (default 4). Equal or missing values still
 * give a usable axis: a lone value v gets a little room either side.
 */
export function niceScale(min: number, max: number, maxTicks = 4): NiceScale {
  let lo = isNum(min) ? min : isNum(max) ? max : 0
  let hi = isNum(max) ? max : lo
  if (lo > hi) [lo, hi] = [hi, lo]
  if (lo === hi) {
    // A flat series: open the axis by about 5% of the value, or 0..1 at zero.
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.05
    const floorAtZero = lo >= 0 && lo - pad < 0
    lo = floorAtZero ? 0 : lo - pad
    hi = hi + pad
  }
  const wanted = Math.max(2, Math.floor(maxTicks))
  let step = niceStep(hi - lo, wanted - 1)
  for (let guard = 0; guard < 12; guard++) {
    const start = Math.floor(lo / step + 1e-9) * step
    const end = Math.ceil(hi / step - 1e-9) * step
    const count = Math.round((end - start) / step) + 1
    if (count <= wanted) {
      const ticks: number[] = []
      for (let i = 0; i < count; i++) ticks.push(tidy(start + i * step, step))
      return { min: tidy(start, step), max: tidy(end, step), step, ticks }
    }
    // The next rung of the 1-2-5 ladder.
    step = niceStep(step * 1.01, 1)
  }
  return { min: lo, max: hi, step: hi - lo, ticks: [lo, hi] }
}

/**
 * Round tick values inside min..max without widening the domain: the finest
 * 1-2-5 step that gives at most `maxTicks` ticks (default 4).
 */
export function ticksWithin(min: number, max: number, maxTicks = 4): number[] {
  if (!isNum(min) || !isNum(max)) return []
  if (min > max) [min, max] = [max, min]
  if (min === max) return [min]
  const wanted = Math.max(2, Math.floor(maxTicks))
  // Start a few rungs too fine and climb the ladder until the ticks fit.
  let step = niceStep(max - min, wanted * 3)
  for (let guard = 0; guard < 16; guard++) {
    const first = Math.ceil(min / step - 1e-9)
    const last = Math.floor(max / step + 1e-9)
    if (last - first + 1 <= wanted) {
      const ticks: number[] = []
      for (let i = first; i <= last; i++) ticks.push(tidy(i * step, step))
      return ticks
    }
    step = niceStep(step * 1.01, 1)
  }
  return [min, max]
}

/** How a y domain is asked for: explicit bounds, tight around the data, or anchored at zero. */
export type YDomain = readonly [number, number] | 'fit' | 'from-zero'

/**
 * Resolves a y domain and its ticks from the data. 'fit' hugs the values with
 * 8% of headroom either side (never crossing zero because of it), 'from-zero'
 * does the same but anchors the axis at zero, and explicit bounds are used as
 * given. Ticks are round numbers inside the domain; the domain itself is not
 * stretched to the next round number, so the data fills the plot. There are
 * at most `maxTicks` ticks, or one more when that would otherwise leave two.
 */
export function resolveYDomain(values: Iterable<number | null | undefined>, mode: YDomain = 'fit', maxTicks = 4): NiceScale {
  const within = (lo: number, hi: number): NiceScale | null => {
    let ticks = ticksWithin(lo, hi, maxTicks)
    // Two ticks leave most of the plot unmarked (0 and 5 under a bar at 8): allow one more.
    if (ticks.length < 3) {
      const more = ticksWithin(lo, hi, maxTicks + 1)
      if (more.length > ticks.length) ticks = more
    }
    if (ticks.length < 2) return null
    return { min: lo, max: hi, step: (ticks[1] ?? hi) - (ticks[0] ?? lo), ticks }
  }
  if (typeof mode !== 'string') {
    const a = mode[0]
    const b = mode[1]
    if (isNum(a) && isNum(b) && a !== b) {
      const lo = Math.min(a, b)
      const hi = Math.max(a, b)
      return within(lo, hi) ?? { min: lo, max: hi, step: hi - lo, ticks: [lo, hi] }
    }
  }
  const range = extent(values)
  if (!range) return niceScale(0, 1, maxTicks)
  let [lo, hi] = range
  if (mode === 'from-zero') {
    lo = Math.min(0, lo)
    hi = Math.max(0, hi)
    if (lo === 0 && hi === 0) hi = 1
  }
  if (lo === hi) return niceScale(lo, hi, maxTicks)
  const pad = (hi - lo) * 0.08
  const min = lo >= 0 ? Math.max(0, lo - pad) : lo - pad
  const max = hi <= 0 ? Math.min(0, hi + pad) : hi + pad
  return within(min, max) ?? niceScale(lo, hi, maxTicks)
}

// ---------------------------------------------------------------- time ticks

export type TimeUnit = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year'

export interface TimeTicks {
  /** The boundary the ticks fall on; pick a label format from it. */
  unit: TimeUnit
  /** Every how many units. */
  step: number
  /** Epoch milliseconds, ascending, all inside the requested range. */
  ticks: number[]
}

const TIME_LADDER: readonly (readonly [TimeUnit, number])[] = [
  ['minute', 1],
  ['minute', 5],
  ['minute', 15],
  ['minute', 30],
  ['hour', 1],
  ['hour', 2],
  ['hour', 3],
  ['hour', 6],
  ['hour', 12],
  ['day', 1],
  ['day', 2],
  ['week', 1],
  ['week', 2],
  ['month', 1],
  ['month', 3],
  ['month', 6],
  ['year', 1],
  ['year', 2],
  ['year', 5],
  ['year', 10],
  ['year', 20],
  ['year', 50],
  ['year', 100],
]

/** Whole local calendar days since a fixed Monday (5 Jan 1970), immune to daylight-saving shifts. */
function localDayNumber(d: Date): number {
  return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1970, 0, 5)) / 86_400_000)
}

/** Ticks of one unit and step inside t0..t1, or null as soon as there are more than `limit`. */
function ticksFor(unit: TimeUnit, step: number, t0: number, t1: number, limit: number): number[] | null {
  const out: number[] = []
  const start = new Date(t0)
  const y = start.getFullYear()
  const m = start.getMonth()
  const d = start.getDate()
  // i counts candidate boundaries from an aligned origin at or before t0.
  let at: (i: number) => number
  if (unit === 'minute') {
    // Minutes and hours are counted from local midnight so 6-hour ticks land on 0, 6, 12, 18.
    at = (i) => new Date(y, m, d, 0, i * step).getTime()
  } else if (unit === 'hour') {
    at = (i) => new Date(y, m, d, i * step).getTime()
  } else if (unit === 'day') {
    const offset = ((localDayNumber(start) % step) + step) % step
    at = (i) => new Date(y, m, d - offset + i * step).getTime()
  } else if (unit === 'week') {
    const dayNumber = localDayNumber(start)
    const sinceMonday = ((dayNumber % 7) + 7) % 7
    const week = (dayNumber - sinceMonday) / 7
    const offsetWeeks = ((week % step) + step) % step
    at = (i) => new Date(y, m, d - sinceMonday - offsetWeeks * 7 + i * 7 * step).getTime()
  } else if (unit === 'month') {
    const index = y * 12 + m
    const first = index - (((index % step) + step) % step)
    at = (i) => new Date(Math.floor((first + i * step) / 12), (((first + i * step) % 12) + 12) % 12, 1).getTime()
  } else {
    const first = y - (((y % step) + step) % step)
    at = (i) => new Date(first + i * step, 0, 1).getTime()
  }
  let previous = -Infinity
  for (let i = 0; i < 100_000; i++) {
    const t = at(i)
    if (!isNum(t) || t > t1) break
    // A daylight-saving jump can repeat or skip a wall-clock hour; never emit a tick twice.
    if (t >= t0 && t > previous) {
      out.push(t)
      previous = t
      if (out.length > limit) return null
    }
  }
  return out
}

/**
 * Tick positions for a time axis from t0 to t1 (epoch ms), on boundaries a
 * person recognises in LOCAL time: round minutes, 1/2/3/6/12-hour marks counted
 * from midnight, midnights, Mondays, month starts and new years. Picks the
 * finest rung that gives at most `maxTicks` ticks (default 5).
 */
export function timeTicks(t0: number, t1: number, maxTicks = 5): TimeTicks {
  if (!isNum(t0) || !isNum(t1)) return { unit: 'day', step: 1, ticks: [] }
  if (t0 > t1) [t0, t1] = [t1, t0]
  const limit = Math.max(1, Math.floor(maxTicks))
  const span = t1 - t0
  for (const [unit, step] of TIME_LADDER) {
    // Skip rungs that are certainly too fine before generating anything: a span holds at
    // least floor(span / longest unit) boundaries (months up to 31 days, years up to 366).
    const longest = unit === 'minute' ? 60_000 : unit === 'hour' ? 3_600_000 : unit === 'day' ? 90_000_000 : unit === 'week' ? 608_400_000 : unit === 'month' ? 2_682_000_000 : 31_626_000_000
    if (Math.floor(span / (longest * step)) > limit) continue
    const ticks = ticksFor(unit, step, t0, t1, limit)
    if (ticks) return { unit, step, ticks }
  }
  return { unit: 'year', step: 100, ticks: [] }
}

/** Whole-number tick positions for an index axis from i0 to i1, at most `maxTicks` of them. */
export function indexTicks(i0: number, i1: number, maxTicks = 5): number[] {
  if (!isNum(i0) || !isNum(i1)) return []
  if (i0 > i1) [i0, i1] = [i1, i0]
  const first = Math.ceil(i0 - 1e-9)
  const last = Math.floor(i1 + 1e-9)
  if (last < first) return []
  if (last === first) return [first === 0 ? 0 : first]
  const limit = Math.max(1, Math.floor(maxTicks))
  let step = Math.max(1, Math.round(niceStep(Math.max(1, last - first), limit)))
  for (let guard = 0; guard < 12; guard++) {
    const start = Math.ceil(first / step) * step
    const out: number[] = []
    for (let v = start; v <= last; v += step) out.push(v === 0 ? 0 : v)
    if (out.length <= limit) return out
    const next = Math.max(1, Math.round(niceStep(step * 1.01, 1)))
    step = next === step ? step * 2 : next
  }
  return [first, last]
}

// ---------------------------------------------------------------- search

/**
 * Index of the value nearest to `target` in an ascending array, by binary
 * search; -1 for an empty array. Ties go to the earlier value.
 */
export function nearestIndex(sorted: ArrayLike<number>, target: number): number {
  const n = sorted.length
  if (n === 0) return -1
  if (!isNum(target)) return 0
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if ((sorted[mid] ?? 0) <= target) lo = mid
    else hi = mid
  }
  const a = sorted[lo] ?? 0
  const b = sorted[hi] ?? 0
  return Math.abs(b - target) < Math.abs(target - a) ? hi : lo
}

/**
 * The points of a series that can be drawn (finite x), sorted by x. The input
 * is returned untouched when it is already clean and in order.
 */
export function cleanPoints(points: readonly Point[]): readonly Point[] {
  let ordered = true
  let previous = -Infinity
  for (const p of points) {
    if (!isNum(p.x) || (p.y !== null && !isNum(p.y)) || p.x < previous) {
      ordered = false
      break
    }
    previous = p.x
  }
  if (ordered) return points
  return points
    .filter((p) => isNum(p.x))
    .map((p) => (p.y === null || isNum(p.y) ? p : { x: p.x, y: null }))
    .sort((a, b) => a.x - b.x)
}

/**
 * Sorted, de-duplicated x positions that carry a value in at least one series.
 * With `includeGaps`, positions whose only entries are gaps (null y) are kept too.
 */
export function unionXs(series: readonly (readonly Point[])[], includeGaps = false): number[] {
  const all: number[] = []
  for (const points of series) for (const p of points) if (isNum(p.x) && (includeGaps || isNum(p.y))) all.push(p.x)
  all.sort((a, b) => a - b)
  const out: number[] = []
  for (const x of all) if (out.length === 0 || out[out.length - 1] !== x) out.push(x)
  return out
}

/**
 * The point of a series (sorted by x) that sits at `x`, give or take
 * `tolerance` in data units; null when the series has no value there.
 */
export function pointAt(points: readonly Point[], x: number, tolerance = 0): Point | null {
  const n = points.length
  if (n === 0 || !isNum(x)) return null
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if ((points[mid]?.x ?? 0) <= x) lo = mid
    else hi = mid
  }
  let best: Point | null = null
  let bestDistance = Infinity
  // Look a few points either side so a gap (null y) next to x does not hide a real neighbour.
  for (let i = Math.max(0, lo - 2); i <= Math.min(n - 1, hi + 2); i++) {
    const p = points[i]
    if (!p || !isNum(p.y)) continue
    const distance = Math.abs(p.x - x)
    if (distance <= tolerance && distance < bestDistance) {
      best = p
      bestDistance = distance
    }
  }
  return best
}

/** The last point of a series that has a value, or null. */
export function lastPoint(points: readonly Point[]): Point | null {
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]
    if (p && isNum(p.x) && isNum(p.y)) return p
  }
  return null
}

// ---------------------------------------------------------------- thinning

/**
 * Thins a dense series for drawing: within each of `buckets` equal slices of
 * x0..x1 only the first, lowest, highest and last values are kept, so peaks
 * and troughs survive and the outline looks the same. Gaps are preserved.
 * Returns the input when it is already sparse enough.
 */
export function thinPoints(points: readonly Point[], x0: number, x1: number, buckets: number): readonly Point[] {
  const n = points.length
  const count = Math.floor(buckets)
  if (!isNum(x0) || !isNum(x1) || x1 <= x0 || !isNum(count) || count < 1 || n <= count * 4) return points
  const out: Point[] = []
  const width = (x1 - x0) / count
  let bucket = -1
  let first: Point | null = null
  let low: Point | null = null
  let high: Point | null = null
  let last: Point | null = null
  const flush = () => {
    if (!first || !low || !high || !last) return
    const picked = [first, low, high, last].sort((a, b) => a.x - b.x)
    for (const p of picked) if (out[out.length - 1] !== p) out.push(p)
    first = low = high = last = null
  }
  for (const p of points) {
    if (!isNum(p.x)) continue
    if (!isNum(p.y)) {
      flush()
      bucket = -1
      // One null is enough to break the line.
      if (out.length > 0 && out[out.length - 1]?.y !== null) out.push({ x: p.x, y: null })
      continue
    }
    const b = Math.min(count - 1, Math.max(0, Math.floor((p.x - x0) / width)))
    if (b !== bucket) {
      flush()
      bucket = b
    }
    if (!first) first = p
    if (!low || (p.y as number) < (low.y as number)) low = p
    if (!high || (p.y as number) > (high.y as number)) high = p
    last = p
  }
  flush()
  return out
}

// ---------------------------------------------------------------- paths

/**
 * SVG path for a line through the points. A null (or non-finite) y lifts the
 * pen; a lone point between gaps becomes a zero-length segment, which round
 * line caps draw as a dot. Returns '' when there is nothing to draw.
 */
export function linePath(points: readonly Point[], sx: Scale, sy: Scale): string {
  let d = ''
  let run = 0
  let startX = ''
  let startY = ''
  const closeRun = () => {
    if (run === 1) d += `L${startX},${startY}`
    run = 0
  }
  for (const p of points) {
    if (!isNum(p.x) || !isNum(p.y)) {
      closeRun()
      continue
    }
    const x = px(sx(p.x))
    const y = px(sy(p.y))
    if (run === 0) {
      d += `M${x},${y}`
      startX = x
      startY = y
    } else {
      d += `L${x},${y}`
    }
    run++
  }
  closeRun()
  return d
}

/**
 * SVG path for the filled area between a line and a horizontal baseline (in
 * pixels). Each run between gaps is closed separately; runs of one point have
 * no area and are skipped.
 */
export function areaPath(points: readonly Point[], sx: Scale, sy: Scale, baselineY: number): string {
  const base = px(isNum(baselineY) ? baselineY : 0)
  let d = ''
  let run: string[] = []
  let firstX = ''
  let lastX = ''
  const closeRun = () => {
    if (run.length >= 2) d += `M${firstX},${base}L${run.join('L')}L${lastX},${base}Z`
    run = []
  }
  for (const p of points) {
    if (!isNum(p.x) || !isNum(p.y)) {
      closeRun()
      continue
    }
    const x = px(sx(p.x))
    if (run.length === 0) firstX = x
    lastX = x
    run.push(`${x},${px(sy(p.y))}`)
  }
  closeRun()
  return d
}

/** One SVG path holding a circle of radius r at every point that has a value. */
export function dotsPath(points: readonly Point[], sx: Scale, sy: Scale, r: number): string {
  const radius = isNum(r) && r > 0 ? r : 0
  if (radius === 0) return ''
  const rr = px(radius)
  const dd = px(radius * 2)
  let d = ''
  for (const p of points) {
    if (!isNum(p.x) || !isNum(p.y)) continue
    d += `M${px(sx(p.x) - radius)},${px(sy(p.y))}a${rr},${rr} 0 1,0 ${dd},0a${rr},${rr} 0 1,0 -${dd},0Z`
  }
  return d
}

/**
 * SVG path for a vertical bar standing on a baseline: the data end is rounded
 * by `radius`, the baseline end is square. `yValue` may be above or below
 * `yBase` (a negative bar hangs down and is rounded at the bottom).
 */
export function barPath(x: number, width: number, yBase: number, yValue: number, radius: number): string {
  if (!isNum(x) || !isNum(width) || !isNum(yBase) || !isNum(yValue) || width <= 0) return ''
  const height = Math.abs(yBase - yValue)
  if (height === 0) return ''
  const r = Math.max(0, Math.min(isNum(radius) ? radius : 0, width / 2, height))
  const up = yValue < yBase
  const x0 = px(x)
  const x1 = px(x + width)
  const b = px(yBase)
  if (r === 0) return `M${x0},${b}V${px(yValue)}H${x1}V${b}Z`
  const rr = px(r)
  const shoulder = px(up ? yValue + r : yValue - r)
  const sweep = up ? 1 : 0
  return `M${x0},${b}V${shoulder}A${rr},${rr} 0 0,${sweep} ${px(x + r)},${px(yValue)}H${px(x + width - r)}A${rr},${rr} 0 0,${sweep} ${x1},${shoulder}V${b}Z`
}

// ---------------------------------------------------------------- parts of a whole

/**
 * Whole-number percentages for the parts of a total that add up to exactly
 * 100 (largest-remainder method). Negative and non-finite parts count as zero;
 * all-zero input gives all zeros.
 */
export function shares(values: readonly number[]): number[] {
  const clean = values.map((v) => (isNum(v) && v > 0 ? v : 0))
  const total = clean.reduce((sum, v) => sum + v, 0)
  if (total <= 0) return clean.map(() => 0)
  const exact = clean.map((v) => (v / total) * 100)
  const out = exact.map((v) => Math.floor(v))
  let left = 100 - out.reduce((sum, v) => sum + v, 0)
  const order = exact.map((v, i) => ({ i, rest: v - Math.floor(v) })).sort((a, b) => b.rest - a.rest || a.i - b.i)
  for (const { i } of order) {
    if (left <= 0) break
    out[i] = (out[i] ?? 0) + 1
    left--
  }
  return out
}

export interface SegmentBox {
  x: number
  width: number
}

/**
 * Lays the parts of a whole along `width` pixels with `gap` pixels between
 * neighbours. Widths are proportional to the values, except that a part
 * greater than zero is never thinner than `minWidth` (so it stays visible and
 * tappable); the difference is taken from the larger parts. Parts at zero get
 * zero width and no gap.
 */
export function segmentLayout(values: readonly number[], width: number, gap = 2, minWidth = 3): SegmentBox[] {
  const clean = values.map((v) => (isNum(v) && v > 0 ? v : 0))
  const shown = clean.filter((v) => v > 0).length
  const total = clean.reduce((sum, v) => sum + v, 0)
  const w = isNum(width) && width > 0 ? width : 0
  if (shown === 0 || total <= 0 || w === 0) return clean.map(() => ({ x: 0, width: 0 }))
  const g = Math.max(0, isNum(gap) ? gap : 0)
  const usable = Math.max(0, w - g * (shown - 1))
  const floor = Math.min(Math.max(0, isNum(minWidth) ? minWidth : 0), usable / shown)
  // Parts below the floor are pinned to it; the rest share what is left in proportion.
  const pinned = clean.map(() => false)
  for (let guard = 0; guard < clean.length; guard++) {
    let freeTotal = 0
    let pinnedCount = 0
    clean.forEach((v, i) => {
      if (v <= 0) return
      if (pinned[i]) pinnedCount++
      else freeTotal += v
    })
    const freeWidth = usable - pinnedCount * floor
    let changed = false
    clean.forEach((v, i) => {
      if (v > 0 && !pinned[i] && freeTotal > 0 && (v / freeTotal) * freeWidth < floor) {
        pinned[i] = true
        changed = true
      }
    })
    if (!changed) {
      let x = 0
      return clean.map((v, i) => {
        if (v <= 0) return { x, width: 0 }
        const segment = pinned[i] ? floor : freeTotal > 0 ? (v / freeTotal) * freeWidth : 0
        const box = { x, width: segment }
        x += segment + g
        return box
      })
    }
  }
  return clean.map(() => ({ x: 0, width: 0 }))
}

// ---------------------------------------------------------------- labels

export interface LabelBox {
  /** Where the label wants its centre, in pixels. */
  center: number
  width: number
}

/**
 * Places axis labels along 0..limit without collisions. Each label is centred
 * on its tick but pushed inside the limits; when neighbours would touch
 * (closer than `gap`), every second, third... label is kept instead, counting
 * back from the last one (the most recent value matters most). Returns the
 * left edge of each kept label, by index.
 */
export function fitLabels(labels: readonly LabelBox[], limit: number, gap = 8): Map<number, number> {
  const out = new Map<number, number>()
  const n = labels.length
  if (n === 0 || !isNum(limit)) return out
  const left = (label: LabelBox) => Math.max(0, Math.min(limit - label.width, label.center - label.width / 2))
  for (let every = 1; every <= n; every++) {
    out.clear()
    let ok = true
    let previousRight = -Infinity
    for (let i = (n - 1) % every; i < n; i += every) {
      const label = labels[i]
      if (!label || !isNum(label.center) || !isNum(label.width)) continue
      const x = left(label)
      if (x < previousRight + gap) {
        ok = false
        break
      }
      out.set(i, x)
      previousRight = x + label.width
    }
    if (ok) return out
  }
  return out
}
