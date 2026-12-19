import { addDays } from '../dates'
import { clamp } from '../units'
import type { ISODate } from '../types'
import { isNum } from './stats'
import type { TimeSpan } from './sleep'

/**
 * Sleep need, sleep debt, consistency and sleep performance (the "sleep
 * score", 0-100, that the recovery formula takes as an input).
 * Source: research notes, decision table row 10, and the project it cites,
 * scandolo openwhoop (docs/algorithms.md "Sleep need, debt, performance,
 * consistency"; constants from its calibration.ts, fitted to WHOOP exports
 * of 7 people). The formulas are restated here, not copied.
 */

/** Default sleep need before debt, strain and naps: 7 h 51 min. A default, not a measurement of this person. */
export const SLEEP_NEED_BASELINE_MIN = 471
/** The need never drops below 4 h. */
export const SLEEP_NEED_FLOOR_MIN = 240
const NEED_DEBT = 0.946
const NEED_NAPS = 0.844
const NEED_STRAIN_A = 3.439
const NEED_STRAIN_B = 0.159
const DEBT_WEIGHT = 0.296
const DEBT_DECAY = 0.375
const DEBT_NIGHTS = 5
const PERF_SUFFICIENCY = 0.456
const PERF_EFFICIENCY = 0.584
const PERF_CONSISTENCY = 0.271
const CONSISTENCY_INTERCEPT = 6.334
const CONSISTENCY_AGREEMENT = 0.811

const minutesOrZero = (v: number | undefined) => (isNum(v) && v > 0 ? v : 0)

/** Extra sleep a day's strain asks for, minutes: 3.439 x (e^(0.159 x strain) - 1). About 5 min after strain 6, 24 after 13, 48 after 17. */
export function strainSleepMin(dayStrain: number | undefined): number {
  const s = clamp(minutesOrZero(dayStrain), 0, 21)
  return NEED_STRAIN_A * (Math.exp(NEED_STRAIN_B * s) - 1)
}

/** What one calendar day contributes to the sleep maths. All optional: a day without the band is simply unknown. */
export interface SleepDay {
  date: ISODate
  /** Minutes asleep in the main sleep the person woke from on this day. */
  asleepMin?: number
  /** Minutes asleep in naps on this day. */
  napMin?: number
  /** The day's strain, 0-21. */
  strain?: number
}

export interface SleepNeed {
  /** Total need for the night, minutes. */
  needMin: number
  baselineMin: number
  /** Unmet need carried over from the last five nights, minutes (before its 0.946 weight). */
  debtMin: number
  /** Minutes added for the previous day's strain. */
  strainMin: number
  /** Minutes taken off for the previous day's naps. */
  napCreditMin: number
}

/**
 * Sleep need for the night someone wakes from on `date`:
 * need = baseline + 0.946 x debt + strain term of the day before - 0.844 x that day's naps,
 * debt = max(0, 0.296 x sum over the five nights before of 0.375^(k-1) x (need - asleep - naps)).
 * Earlier needs are rebuilt by walking forward from ten days back, so nothing
 * has to be stored. A night without data adds no debt (unknown is not zero sleep).
 */
export function sleepNeedFor(days: readonly SleepDay[], date: ISODate, baselineMin: number = SLEEP_NEED_BASELINE_MIN): SleepNeed {
  const base = clamp(isNum(baselineMin) ? baselineMin : SLEEP_NEED_BASELINE_MIN, 300, 660)
  const byDate = new Map<ISODate, SleepDay>()
  for (const d of days) byDate.set(d.date, d)
  const needs = new Map<ISODate, number>()
  let result: SleepNeed = { needMin: base, baselineMin: base, debtMin: 0, strainMin: 0, napCreditMin: 0 }
  for (let back = 10; back >= 0; back--) {
    const day = addDays(date, -back)
    let debt = 0
    for (let k = 1; k <= DEBT_NIGHTS; k++) {
      const past = addDays(day, -k)
      const info = byDate.get(past)
      const need = needs.get(past)
      if (!info || need === undefined || !isNum(info.asleepMin)) continue
      debt += DEBT_WEIGHT * DEBT_DECAY ** (k - 1) * (need - minutesOrZero(info.asleepMin) - minutesOrZero(info.napMin))
    }
    debt = Math.max(0, debt)
    const before = byDate.get(addDays(day, -1))
    const strainMin = strainSleepMin(before?.strain)
    const napCreditMin = NEED_NAPS * minutesOrZero(before?.napMin)
    const needMin = Math.max(SLEEP_NEED_FLOOR_MIN, base + NEED_DEBT * debt + strainMin - napCreditMin)
    needs.set(day, needMin)
    result = { needMin: Math.round(needMin), baselineMin: base, debtMin: Math.round(debt), strainMin: Math.round(strainMin), napCreditMin: Math.round(napCreditMin) }
  }
  return result
}

/**
 * Sleep consistency, 0-100: how often the asleep/awake state at a given clock
 * time is the same across four nights, on 5-minute slots of the local 24-hour
 * clock, mapped as 6.334 + 0.811 x agreement % (WHOOP's published definition,
 * scale fitted by scandolo). `nights` are the main sleeps of `date` and the
 * three days before, any order; undefined unless all four exist.
 */
export function sleepConsistency(nights: readonly (TimeSpan & { date: ISODate })[], date: ISODate): number | undefined {
  const four: (TimeSpan & { date: ISODate })[] = []
  for (let back = 0; back < 4; back++) {
    const night = nights.find((n) => n.date === addDays(date, -back) && isNum(n.start) && isNum(n.end) && n.end > n.start)
    if (!night) return undefined
    four.push(night)
  }
  let same = 0
  for (let slot = 0; slot < 288; slot++) {
    let asleep = 0
    for (const night of four) {
      // The same clock time on the wake day and on the evening before; built from calendar
      // fields so that 23- and 25-hour days do not shift the slots.
      const onWakeDay = slotTimeMs(night.date, 0, slot)
      const onEveBefore = slotTimeMs(night.date, -1, slot)
      if ((onWakeDay >= night.start && onWakeDay < night.end) || (onEveBefore >= night.start && onEveBefore < night.end)) asleep += 1
    }
    if (asleep === 0 || asleep === four.length) same += 1
  }
  return Math.round(clamp(CONSISTENCY_INTERCEPT + CONSISTENCY_AGREEMENT * ((100 * same) / 288), 0, 100))
}

/** Epoch ms of a 5-minute slot of the local clock on a calendar day. */
function slotTimeMs(date: ISODate, dayOffset: number, slot: number): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + dayOffset, 0, slot * 5).getTime()
}

/**
 * Sleep performance, 0-100. With a consistency figure (four nights of history):
 * 100 - 0.456 x (100 - sufficiency) - 0.584 x (100 - efficiency %) - 0.271 x (100 - consistency),
 * the fit to WHOOP's 2025 definition. Without one: sufficiency alone,
 * min(100, asleep / need), WHOOP's definition until 2025.
 * Undefined when the inputs are unusable.
 */
export function sleepPerformance(asleepMin: number, needMin: number, efficiency: number, consistency?: number): number | undefined {
  if (!isNum(asleepMin) || !isNum(needMin) || asleepMin < 0 || needMin <= 0) return undefined
  const sufficiency = Math.min(100, (100 * asleepMin) / needMin)
  if (!isNum(consistency) || !isNum(efficiency)) return Math.round(sufficiency)
  const eff = clamp(efficiency, 0, 1) * 100
  const cons = clamp(consistency, 0, 100)
  return Math.round(clamp(100 - PERF_SUFFICIENCY * (100 - sufficiency) - PERF_EFFICIENCY * (100 - eff) - PERF_CONSISTENCY * (100 - cons), 0, 100))
}
