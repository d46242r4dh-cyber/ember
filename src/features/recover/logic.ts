/**
 * The Recover tab's own arithmetic and wording, kept free of React and of the
 * database so it can be tested: how a night is drawn, what a day's heart rate
 * looks like, how the recovery inputs are laid out, and the short sentences
 * about time and downloads. The health maths itself lives in src/lib/health.
 */
import type { SupportHint } from '@/band/transport'
import { DAY_MS, HOUR_MS, MINUTE_MS, addDays, startOfDayMs } from '@/lib/dates'
import { baselineBefore, baselineStage, typicalRange, type Baseline, type BaselineStage, type NightVitals } from '@/lib/health/baselines'
import { RECOVERY_INTERCEPT, recoveryScore, type RecoveryResult } from '@/lib/health/recovery'
import { HR_MIN_READINGS, LOW_HR_MIN_MINUTES, MOVEMENT_WEIGHTS, RACING_ABOVE_LOW, RHR_RANGE, STILL_THRESHOLD_MG, TURNING_OVER_MAX_MIN, UNKNOWN_FILL_MAX_MIN } from '@/lib/health/sleep'
import { isNum, median, percentile } from '@/lib/health/stats'
import type { HeartZone, ZoneTime } from '@/lib/health/zones'
import type { BandGeneration, DailyHealth, HrMinute, ISODate, SleepSession } from '@/lib/types'
import { clamp, formatNumber } from '@/lib/units'
import { linePath, linearScale, type Point } from '@/ui/charts/scale'

// ---------------------------------------------------------------- time in words

/** How long ago something happened: "just now", "12 min ago", "3 h ago", "yesterday", "4 days ago". Empty when unknown. */
export function formatAgo(at: number | undefined | null, now: number): string {
  if (!isNum(at) || !isNum(now) || at <= 0) return ''
  const min = Math.floor(Math.max(0, now - at) / MINUTE_MS)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** A stretch of time in its two largest units: "3 days, 2 hours", "2 hours, 10 minutes", "12 minutes". */
export function formatSpan(ms: number): string {
  if (!isNum(ms) || ms < MINUTE_MS) return 'less than a minute'
  const totalMin = Math.round(ms / MINUTE_MS)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const minutes = totalMin % 60
  if (days > 0) return hours > 0 ? `${plural(days, 'day')}, ${plural(hours, 'hour')}` : plural(days, 'day')
  if (hours > 0) return minutes > 0 ? `${plural(hours, 'hour')}, ${plural(minutes, 'minute')}` : plural(hours, 'hour')
  return plural(minutes, 'minute')
}

const dayTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const timeOnly = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

/** Two moments as a range: "Fri 14:00 to Sat 09:30", or "Fri 14:00 to 16:30" inside one day. Empty when either is unknown. */
export function formatRange(from: number | null, to: number | null): string {
  if (!isNum(from) || !isNum(to)) return ''
  const a = Math.min(from, to)
  const b = Math.max(from, to)
  const sameDay = startOfDayMs(dateKey(a)) === startOfDayMs(dateKey(b))
  return `${dayTime.format(new Date(a))} to ${(sameDay ? timeOnly : dayTime).format(new Date(b))}`
}

function dateKey(ms: number): ISODate {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 432 -> "7:12", the way the dials print hours. */
export function hoursClock(minutes: number): string {
  const m = isNum(minutes) ? Math.max(0, Math.round(minutes)) : 0
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`
}

/** "about 40 s left", "about 3 min left", "almost done": how long a download still needs. Empty when unknown. */
export function formatEta(seconds: number | null | undefined): string {
  if (!isNum(seconds) || seconds < 0) return ''
  if (seconds < 3) return 'almost done'
  if (seconds < 50) return `about ${Math.max(5, Math.round(seconds / 5) * 5)} s left`
  return `about ${Math.max(1, Math.round(seconds / 60))} min left`
}

// ---------------------------------------------------------------- the band in words

/** The band's model in plain words. */
export function generationLabel(generation: BandGeneration | undefined): string {
  switch (generation) {
    case 'whoop4':
      return 'WHOOP 4.0 band'
    case 'whoop5':
      return 'WHOOP 5.0 or MG band'
    case 'hrs':
      return 'Heart-rate strap, live heart rate only'
    case 'sim':
      return 'Simulated band, sample data'
    default:
      return 'Unknown model'
  }
}

/** Development only: the support hint named by the `as` query parameter (ios, ios-home, ios-other, ok, desktop, http), or null. */
export function supportOverride(value: string | null | undefined): SupportHint | null {
  switch (value) {
    case 'ok':
      return 'ok'
    case 'ios':
      return 'ios-needs-extension'
    case 'ios-home':
      return 'ios-home-screen'
    case 'ios-other':
      return 'ios-other-browser'
    case 'desktop':
      return 'unsupported-browser'
    case 'http':
      return 'insecure-context'
    default:
      return null
  }
}

/** The part of the sync progress this module reads. */
export interface SyncView {
  running: boolean
  records: number
  from: number | null
  to: number | null
  message: string
  /** How the last download ended, in the band client's words (complete, caught-up, dry-run, cancelled, quiet, ...). */
  outcome?: string | null
}

export interface SyncSummary {
  tone: 'good' | 'info' | 'warn'
  title: string
  detail?: string
}

const SYNC_TROUBLE = /dropped|damaged|could not save|went quiet|did not send|stopped accepting/i

/**
 * How the last download ended, for the band screen: one plain headline and,
 * where it helps, the band module's own sentence underneath. Null while a
 * download runs and before the first one.
 */
/** For a caller that has only the sentence: the kind of ending it describes. */
function outcomeOfSentence(message: string): string | null {
  if (message.startsWith('Up to date')) return 'complete'
  if (message.startsWith('Trial download')) return 'dry-run'
  return SYNC_TROUBLE.test(message) ? 'quiet' : null
}

export function syncSummary(sync: SyncView): SyncSummary | null {
  if (sync.running || !sync.message) return null
  const records = isNum(sync.records) ? Math.max(0, Math.round(sync.records)) : 0
  const outcome = sync.outcome ?? outcomeOfSentence(sync.message)
  const sentence = (prefix: RegExp) => sync.message.replace(prefix, '').replace(/^./, (c) => c.toUpperCase())
  switch (outcome) {
    case 'complete':
    case 'caught-up': {
      if (records > 0 && isNum(sync.from) && isNum(sync.to)) {
        const range = formatRange(sync.from, sync.to)
        return {
          tone: 'good',
          title: `Downloaded ${formatSpan(Math.abs(sync.to - sync.from))}. Sleep and recovery are updated.`,
          detail: `${formatNumber(records)} ${records === 1 ? 'record' : 'records'}${range ? `, ${range}` : ''}.`,
        }
      }
      return { tone: 'info', title: 'Already up to date.', detail: sentence(/^Up to date:\s*/) }
    }
    case 'dry-run':
      return { tone: 'good', title: 'The trial download worked.', detail: sentence(/^Trial download:\s*/) }
    case 'cancelled':
    case 'refused':
    case null:
      return { tone: 'info', title: sync.message }
    default:
      return { tone: 'warn', title: 'The download did not finish.', detail: sync.message }
  }
}

/** "1,240 records, Fri 14:00 to Sat 09:30" while a download runs. */
export function syncProgressLine(sync: SyncView): string {
  const records = isNum(sync.records) ? Math.max(0, Math.round(sync.records)) : 0
  if (records === 0) return 'Waiting for the first records'
  const range = formatRange(sync.from, sync.to)
  return `${formatNumber(records)} ${records === 1 ? 'record' : 'records'}${range ? `, ${range}` : ''}`
}

// ---------------------------------------------------------------- a night

export interface NightSpan {
  start: number
  end: number
  state: 'asleep' | 'awake'
}

export interface NightTimeline {
  spans: NightSpan[]
  /** Share of the night's minutes that have movement data, 0..1. */
  coverage: number
}

type MinuteState = 'asleep' | 'awake' | 'unknown'

/**
 * Asleep and awake stretches between a sleep's start and end, for the night's
 * timeline. It repeats the minute classification of the sleep detector
 * (src/lib/health/sleep.ts steps 1 to 4: weighted movement score under 20 mg,
 * not while the heart rate runs 30 bpm over the night's low, gaps of up to 10
 * minutes filled, stirrings of up to 2 minutes ignored) over the stored
 * session's window, so it can differ by a minute or two from the totals the
 * detector stored. Null when under half of the night has movement data: a
 * night found from heart rate alone, or one whose minute rows are gone.
 */
export function nightTimeline(minutes: readonly HrMinute[], session: Pick<SleepSession, 'start' | 'end'>): NightTimeline | null {
  if (!isNum(session.start) || !isNum(session.end) || session.end <= session.start) return null
  const size = Math.min(24 * 60, Math.round((session.end - session.start) / MINUTE_MS))
  if (size < 10) return null
  const mv: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const hr: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  let known = 0
  for (const row of minutes) {
    if (!isNum(row.t)) continue
    const i = Math.floor((row.t - session.start) / MINUTE_MS)
    if (i < 0 || i >= size) continue
    const worn = isNum(row.n) && row.n > 0
    if (worn && isNum(row.motion) && row.motion >= 0) {
      if (mv[i] === undefined) known += 1
      mv[i] = row.motion
    }
    if (worn && row.n >= HR_MIN_READINGS && isNum(row.hr) && row.hr > 0) hr[i] = row.hr
  }
  const coverage = known / size
  if (coverage < 0.5) return null

  const stillHr: number[] = []
  for (let i = 0; i < size; i++) {
    const m = mv[i]
    const h = hr[i]
    if (m !== undefined && m < STILL_THRESHOLD_MG && h !== undefined) stillHr.push(h)
  }
  const low = stillHr.length >= LOW_HR_MIN_MINUTES ? percentile(stillHr, 5) : undefined

  const states: MinuteState[] = new Array<MinuteState>(size).fill('unknown')
  for (let m = 0; m < size; m++) {
    if (mv[m] === undefined) continue
    let num = 0
    let den = 0
    for (let k = 0; k < MOVEMENT_WEIGHTS.length; k++) {
      const v = mv[m - 4 + k]
      const w = MOVEMENT_WEIGHTS[k] ?? 0
      if (v !== undefined) {
        num += w * v
        den += w
      }
    }
    const score = den > 0 ? num / den : Infinity
    let racing = false
    if (low !== undefined) {
      const near: number[] = []
      for (let j = m - 2; j <= m + 2; j++) {
        const h = hr[j]
        if (h !== undefined) near.push(h)
      }
      const mid = median(near)
      racing = mid !== undefined && mid > low + RACING_ABOVE_LOW
    }
    states[m] = score < STILL_THRESHOLD_MG && !racing ? 'asleep' : 'awake'
  }

  const smooth = (from: MinuteState, maxLen: number, needSame: boolean) => {
    const runs = runsOf(states)
    for (let i = 1; i < runs.length - 1; i++) {
      const run = runs[i]
      const before = runs[i - 1]
      const after = runs[i + 1]
      if (!run || !before || !after || run.state !== from || run.len > maxLen) continue
      if (needSame ? before.state !== 'unknown' && before.state === after.state : before.state === 'asleep' && after.state === 'asleep') {
        for (let j = run.start; j < run.start + run.len; j++) states[j] = before.state
      }
    }
  }
  smooth('unknown', UNKNOWN_FILL_MAX_MIN, true)
  smooth('awake', TURNING_OVER_MAX_MIN, false)

  const spans: NightSpan[] = []
  for (const run of runsOf(states)) {
    if (run.state === 'unknown') continue
    spans.push({ start: session.start + run.start * MINUTE_MS, end: session.start + (run.start + run.len) * MINUTE_MS, state: run.state })
  }
  return { spans, coverage: Math.round(coverage * 1000) / 1000 }
}

function runsOf(states: readonly MinuteState[]): { state: MinuteState; start: number; len: number }[] {
  const runs: { state: MinuteState; start: number; len: number }[] = []
  states.forEach((state, i) => {
    const last = runs[runs.length - 1]
    if (last && last.state === state) last.len += 1
    else runs.push({ state, start: i, len: 1 })
  })
  return runs
}

/**
 * The night's lowest heart rate: the lowest 5-minute average between two
 * moments, the same rule the sleep detector uses for its `lowestHr` (openvitals
 * metrics.py: at least 200 readings in the window; whole bpm; 30 to 100 bpm).
 * Undefined when no window qualifies.
 */
export function lowestSustainedHr(minutes: readonly HrMinute[], start: number, end: number): number | undefined {
  if (!isNum(start) || !isNum(end) || end <= start) return undefined
  const size = Math.min(24 * 60, Math.round((end - start) / MINUTE_MS))
  const rows: (HrMinute | undefined)[] = new Array<HrMinute | undefined>(size).fill(undefined)
  for (const row of minutes) {
    if (!isNum(row.t)) continue
    const i = Math.floor((row.t - start) / MINUTE_MS)
    if (i >= 0 && i < size) rows[i] = row
  }
  let lowest = Infinity
  for (let i = 0; i + 5 <= size; i++) {
    const first = rows[i]
    const last = rows[i + 4]
    if (!first || !last || !(first.n > 0) || !(last.n > 0)) continue
    let sum = 0
    let n = 0
    for (let j = i; j < i + 5; j++) {
      const row = rows[j]
      if (!row || !isNum(row.n) || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
      const seconds = Math.min(row.n, 60)
      sum += row.hr * seconds
      n += seconds
    }
    if (n >= 200) lowest = Math.min(lowest, sum / n)
  }
  return Number.isFinite(lowest) && lowest >= RHR_RANGE[0] && lowest <= RHR_RANGE[1] ? Math.round(lowest) : undefined
}

// ---------------------------------------------------------------- a day of heart rate

export interface DayHeart {
  /** One point per bucket across the whole calendar day; y is null where the band gave no reading. */
  points: { x: number; y: number | null }[]
  /** Mean over the readings, highest and lowest minute peaks; undefined without readings. */
  average?: number
  highest?: number
  lowest?: number
  /** Minutes with a reading. */
  wornMin: number
}

/**
 * A calendar day's heart rate for the line chart: the mean of each
 * `bucketMin`-minute stretch (weighted by on-wrist seconds), with a gap where
 * the band was off the wrist or not recording.
 */
export function dayHeart(minutes: readonly HrMinute[], date: ISODate, bucketMin = 5): DayHeart {
  const from = startOfDayMs(date)
  const to = startOfDayMs(addDays(date, 1))
  const step = clamp(Math.round(isNum(bucketMin) ? bucketMin : 5), 1, 60) * MINUTE_MS
  // A day is 23 to 25 hours long; the buckets follow the real length.
  const count = Math.max(1, Math.ceil((to - from) / step))
  const sums = new Array<number>(count).fill(0)
  const weights = new Array<number>(count).fill(0)
  let total = 0
  let seconds = 0
  let highest = -Infinity
  let lowest = Infinity
  let wornMin = 0
  for (const row of minutes) {
    if (!isNum(row.t) || row.t < from || row.t >= to) continue
    if (!isNum(row.n) || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
    const n = Math.min(row.n, 60)
    const i = Math.min(count - 1, Math.floor((row.t - from) / step))
    sums[i] = (sums[i] ?? 0) + row.hr * n
    weights[i] = (weights[i] ?? 0) + n
    total += row.hr * n
    seconds += n
    wornMin += 1
    highest = Math.max(highest, isNum(row.hrMax) && row.hrMax > 0 ? row.hrMax : row.hr)
    lowest = Math.min(lowest, isNum(row.hrMin) && row.hrMin > 0 ? row.hrMin : row.hr)
  }
  const points = sums.map((sum, i) => {
    const w = weights[i] ?? 0
    return { x: from + i * step + step / 2, y: w > 0 ? Math.round((sum / w) * 10) / 10 : null }
  })
  const out: DayHeart = { points, wornMin }
  if (seconds > 0) {
    out.average = Math.round(total / seconds)
    out.highest = Math.round(highest)
    out.lowest = Math.round(lowest)
  }
  return out
}

export interface ZoneBand {
  y0: number
  y1: number
  label: string
  color: string
}

/** The five zones as horizontal bands for the heart-rate chart, each from its lower edge to the next zone's. */
export function zoneBands(zones: readonly HeartZone[]): ZoneBand[] {
  return zones.map((zone, i) => {
    const next = zones[i + 1]
    return { y0: zone.minHr, y1: next ? next.minHr : zone.maxHr, label: `Zone ${zone.zone}`, color: `var(${zone.cssVar})` }
  })
}

export interface ZoneSegment {
  id: string
  label: string
  value: number
  color: string
}

/** Minutes in each zone as parts of one bar, named "Zone 2, easy". */
export function zoneSegments(time: ZoneTime, zones: readonly HeartZone[]): ZoneSegment[] {
  return zones.map((zone, i) => {
    const value = time.zones[i]
    return {
      id: `zone-${zone.zone}`,
      label: `Zone ${zone.zone}, ${zone.name.toLowerCase()}`,
      value: isNum(value) && value > 0 ? Math.round(value) : 0,
      color: `var(${zone.cssVar})`,
    }
  })
}

// ---------------------------------------------------------------- trends

export type TrendKey = 'restingHr' | 'hrvMs' | 'sleepMin'

export interface Trend {
  /** One point per day from `from` to `to`; null on days without a value. */
  points: { x: number; y: number | null }[]
  /** Days with a value. */
  count: number
  /** The newest value in the span, and its day. */
  latest?: number
  /** The person's usual value over the span; undefined below three readings. */
  usual?: number
}

/**
 * Thirty days (or any span) of one nightly value with the person's usual
 * level. For resting heart rate and HRV the usual level is `typicalRange` from
 * the health module (median of the valid nights; HRV on a log scale); for sleep
 * duration it is the plain median of the nights in the span.
 */
export function trend(rows: readonly DailyHealth[], from: ISODate, to: ISODate, key: TrendKey): Trend {
  const byDate = new Map<ISODate, number>()
  for (const row of rows) {
    const v = row[key]
    if (isNum(v) && v > 0 && row.date >= from && row.date <= to) byDate.set(row.date, v)
  }
  const points: { x: number; y: number | null }[] = []
  const values: number[] = []
  // At most a year, so a bad range cannot spin.
  for (let d = from, i = 0; d <= to && i < 366; d = addDays(d, 1), i++) {
    const v = byDate.get(d)
    // Noon keeps a point clear of the midnight ticks on either side.
    points.push({ x: startOfDayMs(d) + 12 * HOUR_MS, y: v ?? null })
    if (v !== undefined) values.push(v)
  }
  const out: Trend = { points, count: values.length }
  const latest = values[values.length - 1]
  if (latest !== undefined) out.latest = latest
  if (key === 'sleepMin') {
    const mid = values.length >= 3 ? median(values) : undefined
    if (mid !== undefined) out.usual = Math.round(mid)
  } else {
    const range = typicalRange(values, key === 'hrvMs' ? 'hrv' : 'restingHr')
    if (range) out.usual = range.usual
  }
  return out
}

// ---------------------------------------------------------------- how recovery was reached

/** A daily summary as the baselines see it. */
export function nightOf(row: DailyHealth): NightVitals {
  return {
    date: row.date,
    ...(row.hrvMs !== undefined ? { hrvMs: row.hrvMs } : {}),
    ...(row.restingHr !== undefined ? { restingHr: row.restingHr } : {}),
    ...(row.respRate !== undefined ? { respRate: row.respRate } : {}),
    ...(row.sleepMin !== undefined ? { asleepMin: row.sleepMin } : {}),
  }
}

export type RecoveryEffect = 'raises' | 'lowers' | 'neutral' | 'not-used'

export interface RecoveryInputRow {
  key: 'hrv' | 'restingHr' | 'respRate' | 'sleep'
  label: string
  /** Last night's value with its unit, or "–". */
  value: string
  /** What it is compared with, e.g. "baseline 64 ms"; empty when there is nothing to compare with. */
  against: string
  effect: RecoveryEffect
}

export interface RecoveryBreakdown {
  result: RecoveryResult
  baseline: Baseline | undefined
  stage: BaselineStage
  rows: RecoveryInputRow[]
  /**
   * The score this night's sleep alone would give with HRV, resting heart rate
   * and breathing exactly at baseline: 100 / (1 + e^-(-1.5 + 2.494 x sleep)).
   */
  sleepOnlyScore?: number
}

/** A term under a tenth of a logit moves the score by about 2 points at most: shown as "about usual". */
const NEUTRAL_LOGIT = 0.1

/**
 * The inputs of a day's recovery score next to the baseline each was measured
 * against, and which way each pushed. It runs the health module's own
 * `recoveryScore` against `baselineBefore` over the earlier days in `history`,
 * the same call the store makes, so the rows explain the stored score.
 */
export function recoveryBreakdown(day: DailyHealth | null | undefined, history: readonly DailyHealth[], date: ISODate): RecoveryBreakdown {
  const baseline = baselineBefore(history.filter((row) => row.date < date).map(nightOf), date)
  const stage = baselineStage(baseline, date)
  const result = recoveryScore(
    {
      ...(day?.sleepMin !== undefined ? { asleepMin: day.sleepMin } : {}),
      ...(day?.hrvMs !== undefined ? { hrvMs: day.hrvMs } : {}),
      ...(day?.restingHr !== undefined ? { restingHr: day.restingHr } : {}),
      ...(day?.respRate !== undefined ? { respRate: day.respRate } : {}),
      ...(day?.sleepScore !== undefined ? { sleepPerformance: day.sleepScore } : {}),
    },
    baseline,
    date,
  )
  const parts = result.parts
  const effect = (z: number | undefined): RecoveryEffect => (z === undefined || !isNum(z) ? 'not-used' : z > NEUTRAL_LOGIT ? 'raises' : z < -NEUTRAL_LOGIT ? 'lowers' : 'neutral')
  const show = (v: number | undefined, digits: number, unit: string) => (isNum(v) ? `${formatNumber(v, digits)} ${unit}` : '–')

  const baseHrv = baseline ? Math.exp(baseline.lnHrv) : undefined
  const respUsed = Boolean(parts) && isNum(day?.respRate) && (baseline?.respNights ?? 0) > 0
  const rows: RecoveryInputRow[] = [
    {
      key: 'hrv',
      label: 'Heart-rate variability',
      value: show(day?.hrvMs, 0, 'ms'),
      against: isNum(baseHrv) ? `baseline ${formatNumber(baseHrv, 0)} ms` : '',
      effect: effect(parts?.hrv),
    },
    {
      key: 'restingHr',
      label: 'Resting heart rate',
      value: show(day?.restingHr, 0, 'bpm'),
      against: baseline ? `baseline ${formatNumber(baseline.restingHr, 0)} bpm` : '',
      effect: effect(parts?.restingHr),
    },
    {
      key: 'respRate',
      label: 'Breathing rate',
      value: show(day?.respRate, 1, 'breaths/min'),
      against: respUsed && baseline ? `baseline ${formatNumber(baseline.respRate, 1)}` : '',
      effect: respUsed ? effect(parts?.resp) : 'not-used',
    },
    {
      key: 'sleep',
      label: 'Sleep score',
      value: isNum(day?.sleepScore) ? `${formatNumber(day.sleepScore, 0)} of 100` : '–',
      against: '',
      // The sleep term is measured against the 60 % at which it cancels the formula's constant.
      effect: parts && result.sleepIncluded ? effect(RECOVERY_INTERCEPT + parts.sleep) : 'not-used',
    },
  ]
  const out: RecoveryBreakdown = { result, baseline, stage, rows }
  if (parts) {
    const alone = 100 / (1 + Math.exp(-(RECOVERY_INTERCEPT + parts.sleep)))
    if (Number.isFinite(alone)) out.sleepOnlyScore = Math.round(clamp(alone, 1, 99))
  }
  return out
}

/** The words for an input's effect on the score. */
export function effectLabel(effect: RecoveryEffect): string {
  switch (effect) {
    case 'raises':
      return 'Raises the score'
    case 'lowers':
      return 'Lowers the score'
    case 'neutral':
      return 'About usual'
    default:
      return 'Not used'
  }
}

/** First and last day of the trend span ending on `date`. */
export function trendSpan(date: ISODate, days = 30): { from: ISODate; to: ISODate } {
  const n = clamp(Math.round(isNum(days) ? days : 30), 2, 366)
  return { from: addDays(date, -(n - 1)), to: date }
}

/** Epoch ms of the first and last moment a day's minute rows can carry. */
export function dayBounds(date: ISODate): { from: number; to: number } {
  const from = startOfDayMs(date)
  const to = startOfDayMs(addDays(date, 1))
  return { from, to: to > from ? to : from + DAY_MS }
}

/**
 * The y range of the day's heart-rate chart: the readings with a little room.
 * Once the day comes within 20 bpm of zone 1 the range reaches into it, so the
 * zone bands show; on a quieter day the line keeps the whole plot instead of
 * being pressed flat under empty zones. Whole fives; never inverted.
 */
export function heartDomain(day: Pick<DayHeart, 'points'>, zones: readonly HeartZone[]): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  for (const p of day.points) {
    if (p.y === null || !isNum(p.y)) continue
    lo = Math.min(lo, p.y)
    hi = Math.max(hi, p.y)
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [40, 180]
  const zoneOne = zones[0]?.minHr
  const top = isNum(zoneOne) && hi >= zoneOne - 20 ? Math.max(hi + 6, zoneOne + 6) : hi + 6
  const min = clamp(Math.floor((lo - 6) / 5) * 5, 25, 200)
  const max = clamp(Math.ceil(top / 5) * 5, min + 20, 240)
  return [min, max]
}

/** The main sleep among a day's sessions, chosen as the health store does: the person's own entry, else the first that is not a nap. */
export function mainSleep<T extends Pick<SleepSession, 'isNap' | 'method'>>(sessions: readonly T[]): T | undefined {
  const mains = sessions.filter((s) => !s.isNap)
  return mains.find((s) => s.method === 'manual') ?? mains[0]
}

// ---------------------------------------------------------------- the live line

export interface LiveLine {
  /** SVG path of the heart-rate line; empty when there is nothing to draw. */
  path: string
  /** Where the newest reading sits, in pixels. */
  end: { x: number; y: number } | null
}

/** The live line shows this long a stretch, ending now. */
export const LIVE_WINDOW_MS = 5 * MINUTE_MS
/** The line's y range is never narrower than this, so one beat more or less does not look like a cliff. */
export const LIVE_MIN_SPAN_BPM = 24

/**
 * The last minutes of live heart rate as a line that scrolls with the clock:
 * x runs from up to five minutes ago (at least one) to `now`, y covers the
 * readings and at least 24 bpm. Readings of 0 (off the wrist, settling) and gaps of more than five
 * seconds lift the pen.
 */
export function liveLine(series: readonly { t: number; hr: number }[], now: number, width: number, height: number): LiveLine {
  if (!isNum(now) || !isNum(width) || !isNum(height) || width <= 8 || height <= 8) return { path: '', end: null }
  const oldest = series.find((p) => isNum(p.t))?.t ?? now
  // The window grows from one minute to five as readings come in, so a fresh connection is not a speck at the edge.
  const from = Math.max(now - LIVE_WINDOW_MS, Math.min(oldest, now - MINUTE_MS))
  const points = series.filter((p) => isNum(p.t) && isNum(p.hr) && p.t >= from && p.t <= now + 2000)
  const values = points.filter((p) => p.hr > 0).map((p) => p.hr)
  if (values.length === 0) return { path: '', end: null }
  let lo = Math.min(...values)
  let hi = Math.max(...values)
  const short = LIVE_MIN_SPAN_BPM - (hi - lo)
  if (short > 0) {
    lo -= short / 2
    hi += short / 2
  }
  const pad = 4
  const sx = linearScale([from, now], [pad, width - pad])
  const sy = linearScale([lo, hi], [height - pad, pad])
  const drawn: Point[] = []
  let last: number | null = null
  for (const p of points) {
    // A pause in the readings is a gap in the line, not a straight stroke across it.
    if (last !== null && p.t - last > 5000) drawn.push({ x: (last + p.t) / 2, y: null })
    drawn.push({ x: Math.min(p.t, now), y: p.hr > 0 ? p.hr : null })
    last = p.t
  }
  let end: LiveLine['end'] = null
  for (let i = drawn.length - 1; i >= 0; i--) {
    const p = drawn[i]
    if (p && p.y !== null) {
      end = { x: Math.round(sx(p.x) * 10) / 10, y: Math.round(sy(p.y) * 10) / 10 }
      break
    }
  }
  return { path: linePath(drawn, sx, sy), end }
}
