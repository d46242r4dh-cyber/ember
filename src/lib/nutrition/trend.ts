import { addDays, diffDays, isISODate } from '../dates'
import type { ISODate, WeightEntry } from '../types'

/** One calendar day of the weight chart. */
export interface TrendPoint {
  date: ISODate
  /** That day's weigh-in (the mean when there were several), or null. */
  kg: number | null
  /** Smoothed weight: what the scale would say without day-to-day water and food noise. */
  trendKg: number
}

export interface TrendOptions {
  /** Per-day smoothing constant, 0 < alpha <= 1. Default 0.1. */
  alpha?: number
  /** Last day of the series. Defaults to the day of the last weigh-in; later weigh-ins are left out. */
  until?: ISODate
}

/** Per-day smoothing constant of the trend: 0.1, the value used in The Hacker's Diet (John Walker). */
export const TREND_ALPHA = 0.1

/** Weigh-ins at or outside these bounds are treated as typing mistakes and ignored. */
export const MIN_PLAUSIBLE_KG = 20
export const MAX_PLAUSIBLE_KG = 400

/** Fewest weigh-ins a rate may be read from. */
export const MIN_WEIGH_INS_FOR_RATE = 4

/** True for a weigh-in that could be a real adult body weight on a real calendar day. */
export function isPlausibleWeighIn(entry: Pick<WeightEntry, 'date' | 'kg'>): boolean {
  return Number.isFinite(entry.kg) && entry.kg > MIN_PLAUSIBLE_KG && entry.kg < MAX_PLAUSIBLE_KG && isISODate(entry.date)
}

/** Mean of the plausible weigh-ins of each day, oldest day first. */
export function dailyWeights(entries: readonly WeightEntry[]): { date: ISODate; kg: number }[] {
  const byDay = new Map<ISODate, { sum: number; n: number }>()
  for (const e of entries) {
    if (!isPlausibleWeighIn(e)) continue
    const day = byDay.get(e.date)
    if (day) {
      day.sum += e.kg
      day.n += 1
    } else {
      byDay.set(e.date, { sum: e.kg, n: 1 })
    }
  }
  return [...byDay.entries()]
    .map(([date, { sum, n }]) => ({ date, kg: sum / n }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

function usableAlpha(alpha: number | undefined): number {
  return typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha <= 1 ? alpha : TREND_ALPHA
}

/**
 * The body-weight trend: one point per calendar day from the first weigh-in
 * to the last (or to `until`), for the chart and for every calculation that
 * needs "what the person really weighs".
 *
 * The trend is an exponentially weighted moving average (The Hacker's Diet)
 * that is honest about gaps: a weigh-in that comes d days after the previous
 * one is blended in with weight 1 - (1 - alpha)^d, which is exactly what d
 * daily steps toward that reading would give. The first weigh-in seeds the
 * trend; days without a weigh-in carry it forward unchanged.
 */
export function weightTrend(entries: readonly WeightEntry[], options: TrendOptions = {}): TrendPoint[] {
  const alpha = usableAlpha(options.alpha)
  const until = options.until !== undefined && isISODate(options.until) ? options.until : undefined
  const days = dailyWeights(entries).filter((d) => until === undefined || d.date <= until)
  const first = days[0]
  const last = days[days.length - 1]
  if (!first || !last) return []
  const end = until ?? last.date

  const byDate = new Map(days.map((d) => [d.date, d.kg]))
  const out: TrendPoint[] = []
  let trend = first.kg
  let lastWeighIn = first.date
  const total = diffDays(first.date, end)
  for (let i = 0; i <= total; i++) {
    const date = i === 0 ? first.date : addDays(first.date, i)
    const kg = byDate.get(date) ?? null
    if (kg !== null && i > 0) {
      const gap = Math.max(1, diffDays(lastWeighIn, date))
      trend += (1 - (1 - alpha) ** gap) * (kg - trend)
      lastWeighIn = date
    }
    out.push({ date, kg, trendKg: trend })
  }
  return out
}

/**
 * How fast the trend is moving, in kg per week (negative means losing): the
 * slope of an ordinary least-squares line through the trend values of the last
 * `windowDays` days. Null when there are fewer than `minDays` days of trend or
 * fewer than 4 weigh-ins inside the window, because a rate read from less than
 * that is mostly noise.
 *
 * The trend lags a steady change by about (1 - alpha) / alpha = 9 days, so in
 * the first few weeks after the first weigh-in this understates the true rate,
 * and for two weeks after a break from the scale it overstates it. That is why
 * the app's pace, status, goal dates and warnings come from estimatePace
 * (pace.ts) instead. This stays as the slope of the drawn line, which the
 * tests compare the pace with.
 */
export function weeklyRateKg(trend: readonly TrendPoint[], windowDays = 21, minDays = 10): number | null {
  const size = Number.isFinite(windowDays) ? Math.max(2, Math.floor(windowDays)) : 21
  const need = Number.isFinite(minDays) ? Math.max(2, Math.floor(minDays)) : 10
  const window = trend.slice(-size).filter((p) => Number.isFinite(p.trendKg))
  if (window.length < need) return null
  if (window.filter((p) => p.kg !== null).length < MIN_WEIGH_INS_FOR_RATE) return null

  // Points are one per day, so the index is the day number.
  const n = window.length
  const meanX = (n - 1) / 2
  const meanY = window.reduce((sum, p) => sum + p.trendKg, 0) / n
  let sxy = 0
  let sxx = 0
  window.forEach((p, i) => {
    sxy += (i - meanX) * (p.trendKg - meanY)
    sxx += (i - meanX) ** 2
  })
  if (sxx <= 0) return null
  const perWeek = (sxy / sxx) * 7
  return Number.isFinite(perWeek) ? perWeek : null
}

/** The current trend weight, or null when there are no weigh-ins yet. */
export function latestTrendKg(trend: readonly TrendPoint[]): number | null {
  const last = trend[trend.length - 1]
  return last && Number.isFinite(last.trendKg) ? last.trendKg : null
}

/** The trend weight on a given day, or null when the series does not cover it. */
export function trendOn(trend: readonly TrendPoint[], date: ISODate): number | null {
  const first = trend[0]
  if (!first) return null
  const point = trend[diffDays(first.date, date)]
  return point && point.date === date ? point.trendKg : null
}
