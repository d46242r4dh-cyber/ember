import type { ISODate } from '../types'

/** True for a real, finite number. */
export function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** Median of the finite values; undefined when there are none. */
export function median(values: readonly number[]): number | undefined {
  return percentile(values, 50)
}

/** Percentile (0-100) with linear interpolation between ranks; undefined when there are no finite values. */
export function percentile(values: readonly number[], p: number): number | undefined {
  const sorted = values.filter(isNum).sort((a, b) => a - b)
  if (sorted.length === 0) return undefined
  const rank = (Math.min(100, Math.max(0, p)) / 100) * (sorted.length - 1)
  const lo = Math.floor(rank)
  const hi = Math.ceil(rank)
  const a = sorted[lo] ?? 0
  const b = sorted[hi] ?? a
  return a + (b - a) * (rank - lo)
}

/** Mean of the finite values; undefined when there are none. */
export function mean(values: readonly number[]): number | undefined {
  let sum = 0
  let n = 0
  for (const v of values) {
    if (isNum(v)) {
      sum += v
      n += 1
    }
  }
  return n > 0 ? sum / n : undefined
}

/** Median of values that each count `weight` times (weights <= 0 are ignored). */
export function weightedMedian(pairs: readonly { value: number; weight: number }[]): number | undefined {
  const usable = pairs.filter((p) => isNum(p.value) && isNum(p.weight) && p.weight > 0).sort((a, b) => a.value - b.value)
  let total = 0
  for (const p of usable) total += p.weight
  if (total <= 0) return undefined
  let seen = 0
  for (const p of usable) {
    seen += p.weight
    if (seen >= total / 2) return p.value
  }
  return usable[usable.length - 1]?.value
}

/**
 * Epoch ms of a local wall-clock hour on a calendar day, `dayOffset` days away.
 * Built from calendar fields, so it stays right on 23- and 25-hour days.
 */
export function localTimeMs(date: ISODate, dayOffset: number, hour: number): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + dayOffset, hour).getTime()
}
