import { addDays, DAY_MS, diffDays, formatDay, formatMonthDay, fromISODate, isISODate } from '@/lib/dates'
import type { GoalStatus, Projection } from '@/lib/nutrition/projection'
import { isPlausibleWeighIn, MAX_PLAUSIBLE_KG, MIN_PLAUSIBLE_KG } from '@/lib/nutrition/trend'
import type { GoalType, ISODate, Nutrients, UnitSystem, WeightEntry } from '@/lib/types'
import { clamp, formatKcal, formatNumber, formatWeight, kgToLb, weightUnit, weightValue } from '@/lib/units'
import type { TagTone } from '@/ui'

/*
 * The pure parts of the Progress tab: which days a chart range covers, how a
 * status, a pace or a date is put into words, and the eating averages.
 * Nothing here reads the clock or the database.
 */

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

// ---------------------------------------------------------------- chart range

export type ChartRange = '1m' | '3m' | 'all'

export const RANGE_OPTIONS: readonly { value: ChartRange; label: string }[] = [
  { value: '1m', label: '1 month' },
  { value: '3m', label: '3 months' },
  { value: 'all', label: 'All' },
]

/** Days a range reaches back from today; null means everything. */
export const RANGE_DAYS: Record<ChartRange, number | null> = { '1m': 30, '3m': 90, all: null }

/** First day a range shows when it ends today; null when the range has no start. */
export function rangeStart(range: ChartRange, today: ISODate): ISODate | null {
  const days = RANGE_DAYS[range]
  return days === null || !isISODate(today) ? null : addDays(today, -days)
}

/** The points of a daily series that fall inside the range ending today. Later days are left out. */
export function filterRange<T extends { date: ISODate }>(points: readonly T[], range: ChartRange, today: ISODate): T[] {
  if (!isISODate(today)) return []
  const start = rangeStart(range, today)
  return points.filter((p) => p.date <= today && (start === null || p.date >= start))
}

/** How far past today the dashed projection is drawn: a third of the range, between 10 and 60 days. */
export function projectionHorizonDays(range: ChartRange, shownDays: number): number {
  const base = RANGE_DAYS[range] ?? (finite(shownDays) ? shownDays : 0)
  return clamp(Math.round(base / 3), 10, 60)
}

/** A pace beyond this is a fitting artefact of the first few weigh-ins, not a body; the projection is capped at it. */
export const MAX_PROJECTED_RATE_KG_PER_WEEK = 2

/**
 * The trend carried forward at the measured pace: one point per day from today,
 * for `horizonDays` days or until it meets the goal weight, whichever is first.
 * Empty when there is no measured pace. A straight line: it says where this
 * pace leads, not what will happen.
 */
export function projectionLine(input: {
  today: ISODate
  /** Today's trend weight. */
  fromKg: number
  /** Measured pace, signed; null when not known yet. */
  weeklyRateKg: number | null
  targetKg?: number | undefined
  horizonDays: number
}): { date: ISODate; kg: number }[] {
  const { today, fromKg, targetKg } = input
  if (!isISODate(today) || !finite(fromKg) || !finite(input.weeklyRateKg) || fromKg <= MIN_PLAUSIBLE_KG || fromKg >= MAX_PLAUSIBLE_KG) return []
  const perDay = clamp(input.weeklyRateKg, -MAX_PROJECTED_RATE_KG_PER_WEEK, MAX_PROJECTED_RATE_KG_PER_WEEK) / 7
  const days = finite(input.horizonDays) ? clamp(Math.floor(input.horizonDays), 1, 366) : 1
  const target = finite(targetKg) && targetKg > 0 ? targetKg : null
  // Already at or past the goal in the direction of travel: nothing to project toward.
  const headingToTarget = target !== null && Math.sign(target - fromKg) === Math.sign(perDay) && perDay !== 0
  const out = [{ date: today, kg: fromKg }]
  for (let i = 1; i <= days; i++) {
    let kg = fromKg + perDay * i
    const arrived = headingToTarget && target !== null && (perDay < 0 ? kg <= target : kg >= target)
    if (arrived && target !== null) kg = target
    out.push({ date: addDays(today, i), kg: clamp(kg, MIN_PLAUSIBLE_KG, MAX_PLAUSIBLE_KG) })
    if (arrived) break
  }
  return out
}

// ---------------------------------------------------------------- goal status in words

export interface StatusWords {
  label: string
  /** Tag tone; undefined is the neutral tag. */
  tone: TagTone | undefined
}

/**
 * A goal status in plain words. For a goal to lose or gain, standing still is
 * "Holding steady"; for a maintenance goal that same phrase is the good state.
 * Being ahead gets no praise colour: faster is not always better.
 */
export function statusWords(status: GoalStatus, goal: GoalType): StatusWords {
  if (goal === 'maintain') {
    if (status === 'on-track') return { label: 'Holding steady', tone: 'good' }
    if (status === 'behind') return { label: 'Heading back', tone: undefined }
    if (status === 'wrong-way') return { label: 'Moving away', tone: 'warn' }
    return { label: 'Too early to tell', tone: undefined }
  }
  switch (status) {
    case 'reached':
      return { label: 'Reached', tone: 'good' }
    case 'on-track':
      return { label: 'On track', tone: 'good' }
    case 'ahead':
      return { label: 'Ahead', tone: 'ember' }
    case 'behind':
      return { label: 'Behind', tone: 'warn' }
    case 'stalled':
      return { label: 'Holding steady', tone: 'warn' }
    case 'wrong-way':
      return { label: 'Moving away', tone: 'warn' }
    default:
      return { label: 'Too early to tell', tone: undefined }
  }
}

// ---------------------------------------------------------------- dates and paces in words

/** Beyond this many days a projected day of the month would be false precision; the month and year are given instead. */
export const DAY_PRECISION_LIMIT_DAYS = 300

/**
 * A projected day in words, as precise as a projection deserves: "around
 * 14 March" within about ten months (the year is then unambiguous), "around
 * March 2028" beyond that, "today" when it is not in the future.
 */
export function aroundDate(date: ISODate, today: ISODate, locale?: string): string {
  if (!isISODate(date) || !isISODate(today)) return 'at a date not known yet'
  const days = diffDays(today, date)
  if (days <= 0) return 'today'
  const options: Intl.DateTimeFormatOptions = days <= DAY_PRECISION_LIMIT_DAYS ? { day: 'numeric', month: 'long' } : { month: 'long', year: 'numeric' }
  return `around ${new Intl.DateTimeFormat(locale, options).format(fromISODate(date))}`
}

/** "−0.4", "+0.2", "0.0": a signed figure with a real minus sign, never "-0.0". */
export function formatSigned(value: number, digits = 1): string {
  if (!finite(value)) return '–'
  const f = 10 ** digits
  const rounded = Math.round(Math.abs(value) * f) / f
  if (rounded === 0) return formatNumber(0, digits)
  return `${value < 0 ? '\u2212' : '+'}${formatNumber(rounded, digits)}`
}

/** The measured weekly pace as a signed figure in the person's unit; "–" when it is not known yet. */
export function paceFigure(weeklyRateKg: number | null, units: UnitSystem): string {
  if (!finite(weeklyRateKg)) return '–'
  return formatSigned(units === 'imperial' ? kgToLb(weeklyRateKg) : weeklyRateKg, units === 'imperial' ? 1 : 2)
}

/** "0.5 kg a week" for a planned pace (always positive). */
export function plannedPaceWords(weeklyKg: number, units: UnitSystem): string {
  const value = units === 'imperial' ? kgToLb(Math.abs(weeklyKg)) : Math.abs(weeklyKg)
  return `${formatNumber(value, units === 'imperial' ? 1 : 2)} ${weightUnit(units)} a week`
}

export interface GoalOutlook {
  /** The one sentence about where this is heading. */
  headline: string
  /** A quieter second line: the plan, or what to do next. */
  detail?: string
}

/**
 * What the goal card says under the ring: the projected date in words when the
 * trend is heading to the goal, and otherwise why there is no date yet.
 */
export function goalOutlook(input: {
  goal: GoalType
  projection: Projection
  /** The weight being maintained (maintenance goals) in kg. */
  startKg: number
  /** Planned pace after the app's limits, kg per week, 0 or more. */
  plannedWeeklyKg: number
  units: UnitSystem
  today: ISODate
  /** Days with a weigh-in so far. */
  weighInDays: number
  locale?: string
}): GoalOutlook {
  const { goal, projection, units, today, locale } = input
  if (goal === 'maintain') {
    const kept = formatWeight(input.startKg, units)
    if (projection.status === 'no-data' || input.weighInDays === 0) return { headline: `Weigh in to see how close you are to ${kept}.` }
    if (projection.status === 'on-track') return { headline: `Within 1% of ${kept}, the weight you are keeping.` }
    if (projection.status === 'behind') return { headline: `Outside the 1% band around ${kept}, and heading back toward it.` }
    return { headline: `Outside the 1% band around ${kept}.`, detail: 'A small change to your calorie target brings it back. Review it in goal settings.' }
  }

  const planned = finite(input.plannedWeeklyKg) && input.plannedWeeklyKg > 0 ? input.plannedWeeklyKg : 0
  const plan =
    projection.plannedDate && planned > 0
      ? `Your plan of ${plannedPaceWords(planned, units)} gets there ${aroundDate(projection.plannedDate, today, locale)}.`
      : undefined
  const withPlan = (headline: string): GoalOutlook => (plan ? { headline, detail: plan } : { headline })

  switch (projection.status) {
    case 'reached':
      return { headline: 'You are at your goal weight.', detail: 'Set a new goal, or switch to keeping this weight, in goal settings.' }
    case 'no-data': {
      const need = Math.max(1, 4 - Math.max(0, Math.floor(input.weighInDays)))
      const headline =
        input.weighInDays <= 0
          ? 'Log your weight to start the trend. A pace and a date appear after about ten days.'
          : input.weighInDays < 4
            ? `Weigh in on ${need} more ${need === 1 ? 'day' : 'days'} and keep going for about ten days to see your pace.`
            : 'A few more days of weigh-ins and your pace and a date appear here.'
      return withPlan(headline)
    }
    case 'stalled':
      return withPlan('The trend is flat, so there is no date yet.')
    case 'wrong-way':
      return withPlan('The trend is moving away from the goal, so there is no date yet.')
    default:
      if (!projection.projectedDate) return withPlan('On this pace the goal is more than five years away.')
      return withPlan(`On this pace: ${aroundDate(projection.projectedDate, today, locale)}`)
  }
}

// ---------------------------------------------------------------- eating

/** One day of logged food, as produced by totalsByDay. */
export interface DayIntake {
  date: ISODate
  totals: Nutrients
  logged: boolean
}

export interface EatingAverage {
  /** Days the mean is taken over. */
  days: number
  kcal: number
  proteinG: number
  /** First and last day used. */
  from: ISODate
  to: ISODate
}

export interface EatingOptions {
  /** A day counts from this much energy; days under it are treated as half-logged. Default 0. */
  minKcal?: number
  /** How many calendar days before today are searched. Default: twice `count`. */
  lookbackDays?: number
}

/** A day logged above this is a typing mistake rather than a day of eating (the same bound adaptive.ts uses). */
export const MAX_DAY_KCAL = 10_000

function usableDays(days: readonly DayIntake[], today: ISODate, lookbackDays: number): DayIntake[] {
  if (!isISODate(today)) return []
  const from = addDays(today, -Math.max(1, Math.floor(lookbackDays)))
  return days
    .filter((d) => d.logged && d.date >= from && d.date < today && finite(d.totals.kcal) && d.totals.kcal > 0 && d.totals.kcal <= MAX_DAY_KCAL)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

/**
 * Mean calories and protein of the most recent `count` logged days before
 * today (plain arithmetic mean). Today is left out because it is not finished;
 * days under `minKcal` are left out because a forgotten dinner would read as
 * under-eating. Null when no day qualifies.
 */
export function eatingAverage(days: readonly DayIntake[], count: number, today: ISODate, options: EatingOptions = {}): EatingAverage | null {
  const n = finite(count) ? Math.max(1, Math.floor(count)) : 1
  const minKcal = finite(options.minKcal) && options.minKcal > 0 ? options.minKcal : 0
  const lookback = finite(options.lookbackDays) ? options.lookbackDays : n * 2
  const used = usableDays(days, today, lookback)
    .filter((d) => d.totals.kcal >= minKcal)
    .slice(0, n)
  const newest = used[0]
  const oldest = used[used.length - 1]
  if (!newest || !oldest) return null
  const kcal = used.reduce((sum, d) => sum + d.totals.kcal, 0) / used.length
  const protein = used.reduce((sum, d) => sum + (finite(d.totals.proteinG) && d.totals.proteinG > 0 ? d.totals.proteinG : 0), 0) / used.length
  if (!finite(kcal) || !finite(protein)) return null
  return { days: used.length, kcal, proteinG: protein, from: oldest.date, to: newest.date }
}

/** Logged days before today, inside the lookback, that are under `minKcal` and so left out of the averages. */
export function partlyLoggedDays(days: readonly DayIntake[], today: ISODate, minKcal: number, lookbackDays: number): number {
  if (!finite(minKcal) || minKcal <= 0) return 0
  return usableDays(days, today, lookbackDays).filter((d) => d.totals.kcal < minKcal).length
}

/** A mean within this many kcal of the target reads as on target; logging is not more exact than that. */
export const ON_TARGET_KCAL = 50

/** "About 120 kcal under your target", "About 60 kcal over your target", or "Right on your target". */
export function againstTarget(meanKcal: number, targetKcal: number): string {
  if (!finite(meanKcal) || !finite(targetKcal) || targetKcal <= 0) return ''
  const delta = meanKcal - targetKcal
  if (Math.abs(delta) < ON_TARGET_KCAL) return 'Right on your target'
  const rounded = Math.round(Math.abs(delta) / 10) * 10
  return `About ${formatKcal(rounded)} kcal ${delta < 0 ? 'under' : 'over'} your target`
}

/** "5 days" / "1 day" */
export function daysWords(n: number): string {
  const count = finite(n) ? Math.max(0, Math.round(n)) : 0
  return `${formatNumber(count)} ${count === 1 ? 'day' : 'days'}`
}

// ---------------------------------------------------------------- energy

/** How sure a measured burn is, as a short name and one sentence saying why. */
export function confidenceWords(confidence: 'low' | 'medium' | 'high'): { label: string; tone: TagTone | undefined; why: string } {
  if (confidence === 'high') return { label: 'Solid estimate', tone: 'good', why: 'Four weeks of nearly complete logging and regular weigh-ins.' }
  if (confidence === 'medium') return { label: 'Fair estimate', tone: undefined, why: 'Three weeks or more of mostly complete logging.' }
  return { label: 'Rough estimate', tone: 'warn', why: 'A short or patchy stretch of logging, so read it as a rough guide.' }
}

/**
 * What is still missing before the daily burn can be measured, with the
 * counts so far. The thresholds are the ones adaptive.ts applies.
 */
export function burnNeeds(
  have: { completeDays: number; weighInDays: number },
  need: { completeDays: number; weighInDays: number } = { completeDays: 10, weighInDays: 5 },
): string {
  const food = Math.max(0, Math.floor(finite(have.completeDays) ? have.completeDays : 0))
  const weighIns = Math.max(0, Math.floor(finite(have.weighInDays) ? have.weighInDays : 0))
  const lead = `Log food on ${need.completeDays} days and weigh in ${need.weighInDays} times to measure your real burn.`
  if (food === 0 && weighIns === 0) return lead
  if (food >= need.completeDays && weighIns >= need.weighInDays) {
    return 'Nearly there: the weigh-ins need to span at least ten days and the logged days need to cover most of two weeks.'
  }
  return `${lead} So far: ${daysWords(food)} of food, ${formatNumber(weighIns)} ${weighIns === 1 ? 'weigh-in' : 'weigh-ins'}.`
}

// ---------------------------------------------------------------- weigh-ins

/** A reading this far from a neighbouring one (as a fraction) is checked with the person before saving. */
export const JUMP_FRACTION = 0.05

/** Bounds a weigh-in must sit inside, in the person's unit, as whole numbers for the error message. */
export function weightBounds(units: UnitSystem): { min: number; max: number } {
  if (units === 'metric') return { min: MIN_PLAUSIBLE_KG, max: MAX_PLAUSIBLE_KG }
  return { min: Math.ceil(kgToLb(MIN_PLAUSIBLE_KG)), max: Math.floor(kgToLb(MAX_PLAUSIBLE_KG) / 10) * 10 }
}

/** Why a typed weight cannot be saved, or null when it can. */
export function weighInError(kg: number | null, date: ISODate, today: ISODate, units: UnitSystem): string | null {
  const { min, max } = weightBounds(units)
  if (kg === null || !finite(kg)) return 'Enter your weight.'
  if (!isISODate(date)) return 'Choose the day of this weigh-in.'
  if (date > today) return 'Choose today or an earlier day.'
  if (!isPlausibleWeighIn({ date, kg })) return `Enter a weight between ${formatNumber(min)} and ${formatNumber(max)} ${weightUnit(units)}.`
  return null
}

/** Past the first day, the allowance grows by this fraction of body weight per week: the app's own ceiling for a safe loss (1% a week). */
export const JUMP_GROWTH_PER_WEEK = 0.01
/** The allowance never passes this, however long the gap. */
export const MAX_JUMP_FRACTION = 0.25

/** How far (as a fraction) a reading may sit from one `gapDays` away before it is questioned. */
export function allowedJump(gapDays: number): number {
  const gap = finite(gapDays) ? Math.max(0, Math.abs(gapDays)) : 0
  return Math.min(MAX_JUMP_FRACTION, JUMP_FRACTION + (JUMP_GROWTH_PER_WEEK * Math.max(0, gap - 1)) / 7)
}

/**
 * The weigh-in that makes a new reading look like a typing mistake: the one
 * closest in time, when the new reading differs from it by more than 5% within
 * a day (5% of 80 kg is 4 kg, more than water and food move a body in a day),
 * plus 1% for each further week between them. Null when the reading is
 * believable or there is nothing to compare with. The answer is a question to
 * the person, never a refusal.
 */
export function suspiciousJump(kg: number, time: number, others: readonly WeightEntry[]): WeightEntry | null {
  if (!finite(kg) || !finite(time)) return null
  let nearest: WeightEntry | null = null
  for (const entry of others) {
    if (!isPlausibleWeighIn(entry) || !finite(entry.time)) continue
    if (!nearest || Math.abs(entry.time - time) < Math.abs(nearest.time - time)) nearest = entry
  }
  if (!nearest) return null
  const gapDays = Math.abs(nearest.time - time) / DAY_MS
  return Math.abs(kg - nearest.kg) / nearest.kg > allowedJump(gapDays) ? nearest : null
}

/** The latest weigh-in before a moment, or undefined. */
export function previousWeighIn(entries: readonly WeightEntry[], time: number, excludeId?: string): WeightEntry | undefined {
  let best: WeightEntry | undefined
  for (const entry of entries) {
    if (entry.id === excludeId || !(entry.time < time)) continue
    if (!best || entry.time > best.time) best = entry
  }
  return best
}

const weekdayFormats = new Map<string, Intl.DateTimeFormat>()

function weekdayName(date: ISODate, locale?: string): string {
  const key = locale ?? ''
  let fmt = weekdayFormats.get(key)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { weekday: 'long' })
    weekdayFormats.set(key, fmt)
  }
  return fmt.format(fromISODate(date))
}

/** "earlier today", "yesterday", "Thursday" (within the last week) or "3 Dec": an earlier day as it is called today. */
export function sinceWords(date: ISODate, today: ISODate, locale?: string): string {
  const days = diffDays(date, today)
  if (days <= 0) return 'earlier today'
  if (days === 1) return 'yesterday'
  if (days < 7) return weekdayName(date, locale)
  return formatMonthDay(date)
}

/** "today", "yesterday" or "Thu, 17 Dec": a day inside a sentence. */
export function dayInSentence(date: ISODate, today: ISODate): string {
  const days = diffDays(date, today)
  if (days === 0) return 'today'
  if (days === 1) return 'yesterday'
  return formatDay(date, today)
}

/**
 * The toast after saving a weigh-in: the saved weight and the change since the
 * previous one, in the person's unit. "Saved 82.1 kg. Down 0.3 kg since Thursday."
 * `first` says there are no other weigh-ins at all; a backdated entry that is
 * merely the earliest gets the plain "Saved" line.
 */
export function savedWeighInMessage(
  entry: Pick<WeightEntry, 'kg'>,
  previous: Pick<WeightEntry, 'kg' | 'date'> | undefined,
  units: UnitSystem,
  today: ISODate,
  options: { first?: boolean; locale?: string } = {},
): string {
  const saved = `Saved ${formatWeight(entry.kg, units)}.`
  if (!previous || !finite(previous.kg)) return options.first ? `${saved} Your first weigh-in.` : saved
  // Compare what the person sees, so 82.14 after 82.06 reads as "no change", not "up 0.1".
  const delta = weightValue(entry.kg, units) - weightValue(previous.kg, units)
  const when = sinceWords(previous.date, today, options.locale)
  const rounded = Math.round(Math.abs(delta) * 10) / 10
  if (rounded === 0) return `${saved} No change since ${when}.`
  return `${saved} ${delta < 0 ? 'Down' : 'Up'} ${formatNumber(rounded, 1)} ${weightUnit(units)} since ${when}.`
}

/** Epoch ms of a local day and an "HH:MM" clock time; falls back to noon when the time is not valid. */
export function dayTimeMs(date: ISODate, clock: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(clock.trim())
  const h = match ? Number(match[1]) : 12
  const m = match ? Number(match[2]) : 0
  const valid = h >= 0 && h <= 23 && m >= 0 && m <= 59
  const base = fromISODate(date)
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), valid ? h : 12, valid ? m : 0).getTime()
}

/** "07:05" for a moment, in local time, as a time input wants it. */
export function clockOf(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ---------------------------------------------------------------- training

/** 12,450 -> "12k", 2,450 -> "2.5k", 800 -> "800": a short figure for an axis tick. */
export function compactNumber(value: number): string {
  if (!finite(value)) return '–'
  const abs = Math.abs(value)
  if (abs < 1000) return formatNumber(Math.round(value))
  return `${formatNumber(value / 1000, abs < 10_000 ? 1 : 0)}k`
}

/** Mean of a list, 0 when it is empty. */
export function mean(values: readonly number[]): number {
  const usable = values.filter(finite)
  return usable.length === 0 ? 0 : usable.reduce((a, b) => a + b, 0) / usable.length
}
