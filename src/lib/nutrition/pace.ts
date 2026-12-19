import { diffDays, isISODate } from '../dates'
import type { ISODate, WeightEntry } from '../types'
import { dailyWeights, MIN_WEIGH_INS_FOR_RATE } from './trend'

/*
 * The pace: how fast body weight is really changing, and how sure that is.
 *
 * A local linear trend Kalman filter. The true weight is taken to move along a
 * line whose slope (the pace) may drift slowly, and each weigh-in is the true
 * weight plus day-to-day scatter from water and food. Unlike the smoothed
 * trend the chart draws, it does not lag behind a steady change, so it reads
 * the right pace in the first weeks; and because it carries its own
 * uncertainty, a break from the scale widens that uncertainty instead of
 * bending the pace. The status and the measured goal date wait until the
 * uncertainty is small. The "too fast" warning may come earlier, but only for a
 * loss well over the limit (see isPaceOverLossLimit). All of them go on hold
 * when the last weigh-in is more than a week old.
 *
 * The settings come from simulating 2,000 to 4,000 people per case (paces
 * from -1 to +0.25 kg a week, losses of 1.3% to 2% a week, day-to-day scatter
 * of 0.5 and 0.8 kg, scatter that carries over from day to day and a monthly
 * water cycle of up to 0.75 kg, 2 to 7 weigh-ins a week, with and without a
 * break of 2-3 weeks). With them the pace is unbiased from the second week and
 * after breaks. Compared with the slope of the trend line, an on-plan person is
 * warned about losing too fast, or told Behind or Ahead, far less often from
 * about day 28 and no more often before, except on a few days in weeks 3 and 4
 * for people who weigh in every day with little scatter: up to 2 points more
 * often warned when the plan itself is at the 1% limit or a monthly water
 * cycle is strong, and up to 3.5 points more often told Behind or Ahead with a
 * water cycle or a plan of 0.25 kg a week. The price: a real loss of 1.3% a
 * week is flagged about as early for daily weighers (median day 20 to 25,
 * against 24), but 3 to 11 days later for those who weigh in 2 or 3 times a
 * week (median day 27 to 34), and later still around a break from the scale.
 */

/** Assumed scatter of one weigh-in around the true weight, kg. Rescaled by how well the weigh-ins fit (see NOISE_SCALE_*). */
const NOISE_KG = 0.7
/** How much the true pace may drift: kg a day per square root of a day. */
const PACE_DRIFT = 0.0025
/**
 * The same for the weight from day to day (weightLevels): four times as much,
 * so that the weight change across a few weeks follows a change of eating
 * inside them, such as a holiday week or a stricter plan, within a week or two.
 * The pace itself stays steadier, as its status and warnings should.
 */
const LEVEL_DRIFT = 0.01
/** Spread of the pace before there is any evidence, kg a week. */
const PRIOR_PACE_SD_KG = 1.5
/** Gaps between weigh-ins up to this many days are ordinary; every further day adds uncertainty. */
export const BREAK_DAYS = 7
/** Per day of a break beyond BREAK_DAYS: extra variance of the pace, (kg a day)^2, and of the weight, kg^2. */
const BREAK_PACE_VARIANCE = 0.00003
const BREAK_LEVEL_VARIANCE = 0.04
/** After a break longer than this the pace starts afresh from the next weigh-in. */
export const RESTART_DAYS = 60
/** A break that ended at most this many days ago still explains an unsure pace. */
const RECENT_BREAK_DAYS = 42
/** The scatter is learned from the fit: weight of the assumed value, in weigh-ins, and the bounds of the scale. */
const NOISE_SCALE_PRIOR = 6
const NOISE_SCALE_MIN = 0.6
const NOISE_SCALE_MAX = 3
/**
 * Scatter that carries over from one weigh-in to the next (water held for a few
 * days, a monthly cycle) makes each weigh-in worth less than the filter
 * assumes. The correlation of the surprises of consecutive weigh-ins is learned
 * from the fit, starting from none with the weight of this many weigh-ins, and
 * capped here; a correlation r widens the variance by (1 + r) / (1 - r), so at
 * most three times.
 */
const CARRY_OVER_PRIOR = 12
const CARRY_OVER_MAX = 0.5
/** The pace is confident when its standard deviation is at most this many kg a week ... */
export const CONFIDENT_PACE_SD_KG = 0.15
/** ... and it rests on at least this many weigh-in days spread over at least this many days. */
export const MIN_PACE_WEIGH_INS = MIN_WEIGH_INS_FOR_RATE
export const MIN_PACE_SPAN_DAYS = 10
/** "Too fast" needs the loss, less this many standard deviations, to be over the limit once the pace is confident (about 90% sure) ... */
export const TOO_FAST_Z = 1.28
/** ... and less this many before (about 98% sure), when the spread itself is still rough ... */
export const TOO_FAST_EARLY_Z = 2
/** ... with weigh-ins spread over at least this many days, the last of them at most BREAK_DAYS ago. */
export const TOO_FAST_MIN_SPAN_DAYS = 14
/** The rhythm of weigh-ins is the mean of up to this many of the latest gaps of a week or less ... */
const RHYTHM_GAPS = 10
/** ... and is known once there are this many. Until then no count of weigh-ins is given. */
const MIN_RHYTHM_GAPS = 3
/** Counts of weigh-ins still needed above this are not given. */
const MAX_WEIGH_INS_NEEDED = 60

/**
 * Why the pace is, or is not yet, good enough to compare with the plan:
 * - confident: it is;
 * - no-weigh-ins: there are none up to today;
 * - too-early: not enough weigh-ins yet, or they scatter too much for the time they cover;
 * - after-break: a break of more than a week from the scale ended recently and the pace is settling again;
 * - stale: the last weigh-in is more than a week old, so the pace is on hold, even one that was confident.
 */
export type PaceReason = 'confident' | 'no-weigh-ins' | 'too-early' | 'after-break' | 'stale'

export interface Pace {
  /** Best estimate of the change, kg per week (negative means losing); null before the second weigh-in day. */
  weeklyKg: number | null
  /** Standard deviation of that estimate, kg per week; null with weeklyKg. */
  sdWeeklyKg: number | null
  /** The filtered weight today, kg; null without weigh-ins. */
  levelKg: number | null
  /** True when the pace is known well enough to compare with the plan, and the last weigh-in is at most a week old. */
  confident: boolean
  reason: PaceReason
  /** Weigh-in days the estimate rests on (since the last restart). */
  weighIns: number
  /** Days from the first to the last of those weigh-ins. */
  spanDays: number
  /** Days since the last weigh-in; null without weigh-ins. */
  daysSinceWeighIn: number | null
  /**
   * About how many more weigh-ins, at the person's usual rhythm, until the pace
   * is confident. It counts down as weigh-ins come in: it changes only with a
   * weigh-in, and then to at most the count before less one, until a break
   * from the scale or a confident pace starts it afresh. It is worked out again
   * from all the weigh-ins on every read, so a weigh-in typed in for an earlier
   * day, or a changed reading, gives the count of that new history, which can
   * be higher. 0 when the count has run out and the pace
   * is still not confident; null when confident, without weigh-ins, before the
   * rhythm is known (three gaps of a week or less) and past 60.
   */
  weighInsNeeded: number | null
}

/** State of the filter: weight (kg), pace (kg a day) and their covariance. */
interface FilterState {
  level: number
  slope: number
  pll: number
  plb: number
  pbb: number
}

const NOISE_VARIANCE = NOISE_KG ** 2
const DRIFT_VARIANCE = PACE_DRIFT ** 2
const LEVEL_DRIFT_VARIANCE = LEVEL_DRIFT ** 2

/**
 * Carries the state `days` days forward, the pace drifting with variance
 * `drift` a day. Over a break longer than BREAK_DAYS both weight and pace grow
 * less certain.
 */
function predict(s: FilterState, days: number, drift = DRIFT_VARIANCE): FilterState {
  if (!(days > 0)) return s
  const g = days
  const extra = Math.max(0, g - BREAK_DAYS)
  return {
    level: s.level + g * s.slope,
    slope: s.slope,
    pll: s.pll + 2 * g * s.plb + g * g * s.pbb + (drift * (g - 1) * g * (2 * g - 1)) / 6 + BREAK_LEVEL_VARIANCE * extra,
    plb: s.plb + g * s.pbb + (drift * g * (g - 1)) / 2,
    pbb: s.pbb + drift * g + BREAK_PACE_VARIANCE * extra,
  }
}

/** Takes in one weigh-in. Returns the new state and the surprise of the reading, normalised by its expected spread (signed). */
function update(s: FilterState, kg: number): { state: FilterState; surprise: number } {
  const spread = s.pll + NOISE_VARIANCE
  const innovation = kg - s.level
  const gainLevel = s.pll / spread
  const gainSlope = s.plb / spread
  return {
    state: {
      level: s.level + gainLevel * innovation,
      slope: s.slope + gainSlope * innovation,
      pll: Math.max(1e-12, s.pll - gainLevel * s.pll),
      plb: s.plb - gainLevel * s.plb,
      pbb: Math.max(1e-14, s.pbb - gainSlope * s.plb),
    },
    surprise: innovation / Math.sqrt(spread),
  }
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** What the weigh-ins so far say about their scatter. */
interface Fit {
  /** Sum of the squared surprises, and how many there were. */
  squares: number
  updates: number
  /** For the correlation of consecutive surprises (breaks left out): the sum of their products, and of the mean of their squares. */
  products: number
  pairSquares: number
  /** The latest surprise; null before the second weigh-in. */
  last: number | null
}

/** How much the scatter differs from the assumed NOISE_KG, as a factor on its variance: learned from the fit, widened for scatter that carries over. */
function noiseScale(fit: Fit): number {
  const scatter = clamp((NOISE_SCALE_PRIOR + fit.squares) / (NOISE_SCALE_PRIOR + fit.updates), NOISE_SCALE_MIN, NOISE_SCALE_MAX)
  const carry = clamp(fit.products / (CARRY_OVER_PRIOR + fit.pairSquares), 0, CARRY_OVER_MAX)
  return (scatter * (1 + carry)) / (1 - carry)
}

/**
 * The scale a forecast of the weigh-ins still needed assumes: at least the
 * assumed scatter, and one standard error above the learned one, because the
 * scatter is learned from few weigh-ins early on and tends to be found larger
 * as they come in.
 */
function forecastScale(fit: Fit): number {
  return Math.max(1, noiseScale(fit)) * (1 + Math.sqrt(2 / (NOISE_SCALE_PRIOR + fit.updates)))
}

/** Standard deviation of the pace, kg a week. */
const paceSd = (s: FilterState, scale: number) => Math.sqrt(s.pbb * scale) * 7

const isConfident = (weighIns: number, spanDays: number, sdWeeklyKg: number) =>
  weighIns >= MIN_PACE_WEIGH_INS && spanDays >= MIN_PACE_SPAN_DAYS && sdWeeklyKg <= CONFIDENT_PACE_SD_KG

/**
 * The usual number of days between weigh-ins: the mean of the latest gaps of a
 * week or less up to weigh-in `last`, breaks left out. Null until
 * MIN_RHYTHM_GAPS of them are known. `at` holds each weigh-in's day number.
 */
function rhythmDays(at: readonly number[], last: number): number | null {
  let sum = 0
  let count = 0
  for (let i = last; i >= 1 && i > last - 6 * RHYTHM_GAPS && count < RHYTHM_GAPS; i--) {
    const gap = (at[i] ?? 0) - (at[i - 1] ?? 0)
    if (gap >= 1 && gap <= BREAK_DAYS) {
      sum += gap
      count++
    }
  }
  return count >= MIN_RHYTHM_GAPS ? clamp(Math.round(sum / count), 1, BREAK_DAYS) : null
}

/**
 * How many more weigh-ins, one every `gapDays` days from the next one due,
 * until the pace would be confident. Only the uncertainty is carried forward:
 * it does not depend on what the scale will say. The scatter is taken as at
 * least the assumed one, so a lucky run of quiet mornings does not promise too
 * few. Null when it takes more than `most`.
 */
function weighInsUntilConfident(
  posterior: FilterState,
  daysSinceLast: number,
  scale: number,
  gapDays: number,
  weighIns: number,
  spanDays: number,
  most: number = MAX_WEIGH_INS_NEEDED,
): number | null {
  let state = posterior
  let step = Math.max(gapDays, daysSinceLast)
  let span = spanDays
  for (let n = 1; n <= Math.min(most, MAX_WEIGH_INS_NEEDED); n++) {
    state = update(predict(state, step), state.level + step * state.slope).state
    span += step
    if (isConfident(weighIns + n, span, paceSd(state, scale))) return n
    step = gapDays
  }
  return null
}

/**
 * The count of weigh-ins still needed, as it stands after weigh-in `i`: the
 * forecast at the person's rhythm, but never more than the count after the
 * weigh-in before less one, so it never goes up from one weigh-in to the next
 * (a weigh-in added for an earlier day replays a different history). Null when the pace is
 * confident by then, and while no count has been given and the forecast has
 * none (the rhythm is not known yet, or it is past 60).
 */
function countAfter(before: number | null, state: FilterState, fit: Fit, at: readonly number[], i: number): number | null {
  const weighIns = i + 1
  const spanDays = at[i] ?? 0
  const scale = noiseScale(fit)
  if (isConfident(weighIns, spanDays, paceSd(state, scale))) return null
  // Once counting, only a forecast under the count less one can change it.
  const most = before === null ? MAX_WEIGH_INS_NEEDED : before - 1
  if (most < 1) return 0
  const gap = rhythmDays(at, i)
  const forecast = gap === null ? null : weighInsUntilConfident(state, 0, forecastScale(fit), gap, weighIns, spanDays, most)
  return before === null ? forecast : (forecast ?? most)
}

const NO_PACE: Pace = {
  weeklyKg: null,
  sdWeeklyKg: null,
  levelKg: null,
  confident: false,
  reason: 'no-weigh-ins',
  weighIns: 0,
  spanDays: 0,
  daysSinceWeighIn: null,
  weighInsNeeded: null,
}

/**
 * The pace of the weigh-ins up to and including `today`, with its uncertainty
 * and whether it is confident (a standard deviation of at most 0.15 kg a week,
 * from at least 4 weigh-in days spread over at least 10 days, the last of them
 * at most a week ago). Several
 * weigh-ins on one day count as their mean; order does not matter; weigh-ins
 * after today, and readings no adult could weigh, are left out. A break of more
 * than 60 days starts the pace afresh. Every number is finite.
 */
export function estimatePace(entries: readonly WeightEntry[], today: ISODate): Pace {
  if (!isISODate(today)) return NO_PACE
  const all = dailyWeights(entries).filter((d) => d.date <= today)
  const days = sinceRestart(all)
  const first = days[0]
  if (!first) return NO_PACE

  let state = startState(first.kg)
  const fit: Fit = { squares: 0, updates: 0, products: 0, pairSquares: 0, last: null }
  // Day numbers from the first weigh-in.
  const at = days.map((d) => diffDays(first.date, d.date))
  let count = countAfter(null, state, fit, at, 0)
  for (let i = 1; i < days.length; i++) {
    const day = days[i]
    if (!day) continue
    const gap = (at[i] ?? 0) - (at[i - 1] ?? 0)
    const next = update(predict(state, gap), day.kg)
    state = next.state
    fit.squares += next.surprise ** 2
    fit.updates++
    if (fit.last !== null && gap <= BREAK_DAYS) {
      fit.products += fit.last * next.surprise
      fit.pairSquares += (fit.last ** 2 + next.surprise ** 2) / 2
    }
    fit.last = next.surprise
    // A break from the scale starts the count afresh.
    count = countAfter(gap > BREAK_DAYS ? null : count, state, fit, at, i)
  }

  const last = days[days.length - 1] ?? first
  const scale = noiseScale(fit)
  const daysSinceWeighIn = diffDays(last.date, today)
  const now = predict(state, daysSinceWeighIn)
  const weeklyKg = now.slope * 7
  const sdWeeklyKg = paceSd(now, scale)
  const spanDays = diffDays(first.date, last.date)
  const weighIns = days.length
  if (!Number.isFinite(weeklyKg) || !Number.isFinite(sdWeeklyKg) || !Number.isFinite(now.level) || !Number.isFinite(scale)) {
    return { ...NO_PACE, reason: 'too-early', weighIns, spanDays, daysSinceWeighIn }
  }

  // More than a week after the last weigh-in the pace is on hold, however sure it was then: the
  // status, the date, the dashed line and the "too fast" warning all wait for the next weigh-in.
  const stale = daysSinceWeighIn > BREAK_DAYS
  const confident = !stale && isConfident(weighIns, spanDays, sdWeeklyKg)
  let reason: PaceReason = 'too-early'
  if (stale) reason = 'stale'
  else if (confident) reason = 'confident'
  else if (endsRecentBreak(all, today)) reason = 'after-break'

  // The count changes only with a weigh-in, so it holds still between them. It
  // starts here only when the pace was confident at the last weigh-in and the
  // days since have made it unsure again.
  let weighInsNeeded: number | null = null
  if (!confident && count !== null) weighInsNeeded = count
  else if (!confident) {
    const gap = rhythmDays(at, days.length - 1)
    weighInsNeeded = gap === null ? null : weighInsUntilConfident(state, daysSinceWeighIn, forecastScale(fit), gap, weighIns, spanDays)
  }

  const measured = weighIns >= 2
  return {
    weeklyKg: measured ? weeklyKg : null,
    sdWeeklyKg: measured ? sdWeeklyKg : null,
    levelKg: now.level,
    confident,
    reason,
    weighIns,
    spanDays,
    daysSinceWeighIn,
    weighInsNeeded,
  }
}

/** The daily weights since the last break of more than RESTART_DAYS days, after which the filter starts afresh. */
function sinceRestart<T extends { date: ISODate }>(all: readonly T[]): T[] {
  let start = 0
  for (let i = 1; i < all.length; i++) {
    const a = all[i - 1]
    const b = all[i]
    if (a && b && diffDays(a.date, b.date) > RESTART_DAYS) start = i
  }
  return all.slice(start)
}

/** The filter after its first weigh-in: that weight, give or take one reading's scatter, and no pace yet. */
const startState = (kg: number): FilterState => ({ level: kg, slope: 0, pll: NOISE_VARIANCE, plb: 0, pbb: (PRIOR_PACE_SD_KG / 7) ** 2 })

/**
 * The filter's weight on any day from the first weigh-in (since the last
 * restart) to `today`, read from every weigh-in up to today, those after the
 * day included (a Rauch-Tung-Striebel smoother over the pace's filter, with
 * the pace free to drift as fast as LEVEL_DRIFT). Like the pace it does not
 * lag a steady change, which the drawn trend does; unlike today's pace it
 * follows a change of pace between two days, so the difference between two
 * days is the weight change across them. Between weigh-ins the weight runs
 * straight from one to the next; after the last one it runs on at the pace
 * there. Null for other days. Several weigh-ins on one day count as their
 * mean, and the scatter learned from the fit does not move it.
 */
export function weightLevels(entries: readonly WeightEntry[], today: ISODate): (date: ISODate) => number | null {
  const none = () => null
  if (!isISODate(today)) return none
  const days = sinceRestart(dailyWeights(entries).filter((d) => d.date <= today))
  const first = days[0]
  if (!first) return none
  const at = days.map((d) => diffDays(first.date, d.date))

  // Forward: the state after each weigh-in, and the state predicted for each from the one before.
  const filtered: FilterState[] = [startState(first.kg)]
  const predicted: FilterState[] = [startState(first.kg)]
  for (let i = 1; i < days.length; i++) {
    const before = filtered[i - 1] ?? startState(first.kg)
    const next = predict(before, (at[i] ?? 0) - (at[i - 1] ?? 0), LEVEL_DRIFT_VARIANCE)
    predicted.push(next)
    filtered.push(update(next, days[i]?.kg ?? next.level).state)
  }

  // Backward: each state given every weigh-in. With P the covariance after weigh-in i, F the step
  // to weigh-in i + 1 and Pp the covariance predicted there, the gain is P F' Pp^-1.
  const last = days.length - 1
  const level = filtered.map((f) => f.level)
  const slope = filtered.map((f) => f.slope)
  for (let i = last - 1; i >= 0; i--) {
    const f = filtered[i]
    const p = predicted[i + 1]
    if (!f || !p) continue
    const g = (at[i + 1] ?? 0) - (at[i] ?? 0)
    const det = p.pll * p.pbb - p.plb * p.plb
    if (!(det > 0)) continue
    const m11 = f.pll + f.plb * g
    const m21 = f.plb + f.pbb * g
    const dl = (level[i + 1] ?? p.level) - p.level
    const ds = (slope[i + 1] ?? p.slope) - p.slope
    const smoothLevel = f.level + ((m11 * p.pbb - f.plb * p.plb) * dl + (f.plb * p.pll - m11 * p.plb) * ds) / det
    const smoothSlope = f.slope + ((m21 * p.pbb - f.pbb * p.plb) * dl + (f.pbb * p.pll - m21 * p.plb) * ds) / det
    if (Number.isFinite(smoothLevel) && Number.isFinite(smoothSlope)) {
      level[i] = smoothLevel
      slope[i] = smoothSlope
    }
  }

  return (date) => {
    if (!isISODate(date) || date > today || date < first.date) return null
    const d = diffDays(first.date, date)
    let k = 0
    while (k < last && (at[k + 1] ?? Number.POSITIVE_INFINITY) <= d) k++
    const kg =
      k === last
        ? (level[k] ?? first.kg) + (slope[k] ?? 0) * (d - (at[k] ?? 0))
        : (level[k] ?? first.kg) + (((level[k + 1] ?? first.kg) - (level[k] ?? first.kg)) * (d - (at[k] ?? 0))) / ((at[k + 1] ?? 1) - (at[k] ?? 0))
    return Number.isFinite(kg) ? kg : null
  }
}

/**
 * A gap is a break from the scale only after a habit of weighing in: at least
 * this many weigh-ins before it, enough for the rhythm to be known. Before
 * that (someone who has just set up and types in older weigh-ins) it is still
 * too early, not a break.
 */
const MIN_WEIGH_INS_BEFORE_BREAK = MIN_RHYTHM_GAPS + 1

/**
 * True when a gap of more than BREAK_DAYS between weigh-ins ended within the
 * last RECENT_BREAK_DAYS days, after at least MIN_WEIGH_INS_BEFORE_BREAK weigh-ins.
 */
function endsRecentBreak(days: readonly { date: ISODate }[], today: ISODate): boolean {
  for (let i = days.length - 1; i >= MIN_WEIGH_INS_BEFORE_BREAK; i--) {
    const a = days[i - 1]
    const b = days[i]
    if (!a || !b) continue
    if (diffDays(b.date, today) > RECENT_BREAK_DAYS) return false
    if (diffDays(a.date, b.date) > BREAK_DAYS) return true
  }
  return false
}

/** The pace to compare with the plan, kg per week: the estimate when it is confident, else null. */
export function confidentPaceKg(pace: Pace | null | undefined): number | null {
  return pace && pace.confident && pace.weeklyKg !== null && Number.isFinite(pace.weeklyKg) ? pace.weeklyKg : null
}

/**
 * True when weight is very likely coming off faster than `limitKgPerWeek`, from
 * at least 4 weigh-in days spread over at least 14 days, the last of them at
 * most a week ago (after that the pace is on hold, and so is the warning).
 * Once the pace is confident the loss less 1.28 standard deviations must still
 * be over the limit (about 90% sure); before that, the loss less 2 standard
 * deviations (about 98% sure), so only a loss well over the limit is caught
 * before there is a status, and a loss near the limit waits for more evidence
 * rather than raise a false alarm.
 */
export function isPaceOverLossLimit(pace: Pace | null | undefined, limitKgPerWeek: number): boolean {
  if (!pace || pace.weeklyKg === null || pace.sdWeeklyKg === null || !(limitKgPerWeek > 0)) return false
  if (pace.weighIns < MIN_PACE_WEIGH_INS || pace.spanDays < TOO_FAST_MIN_SPAN_DAYS) return false
  if (pace.daysSinceWeighIn === null || pace.daysSinceWeighIn > BREAK_DAYS) return false
  const z = pace.confident ? TOO_FAST_Z : TOO_FAST_EARLY_Z
  return -pace.weeklyKg - limitKgPerWeek > z * pace.sdWeeklyKg
}
