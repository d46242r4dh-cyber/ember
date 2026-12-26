import { db } from '../db'
import { addDays, HOUR_MS, isISODate, MINUTE_MS, startOfDayMs, toISODate } from '../dates'
import { maxHeartRate } from '../nutrition/targets'
import type { BandSample, DailyHealth, HrMinute, ISODate, Profile, SleepSession, WeightEntry } from '../types'
import { baselineBefore, restingHrForLoad, type NightVitals } from './baselines'
import { recoveryScore } from './recovery'
import { aggregateMinutes, mergeMinute, sameMinute } from './samples'
import { detectNaps, detectNight, manualSleep, type TimeSpan } from './sleep'
import { sleepConsistency, sleepNeedFor, sleepPerformance, type SleepDay } from './sleepscore'
import { localTimeMs } from './stats'
import { activeKcalFor, energyBody, strainFor } from './strain'

/**
 * Storage for the health maths: band samples in, minute rows, sleeps and
 * daily summaries out. Everything lives in the app's one database.
 */

export interface IngestResult {
  /** Minute rows the samples aggregated to. */
  minutes: number
  /** Start of the first minute and end of the last, epoch ms; 0 when there were no samples. */
  from: number
  to: number
  /** Local days on which a stored row was added or changed, oldest first. */
  days: ISODate[]
}

/**
 * Store a burst of band samples as minute rows, merged with what is already
 * there (history can arrive late and overlap live data or itself). Samples for
 * a minute are expected to arrive together: the fuller row wins, rows are not
 * added up. Returns the local days that changed; pass them to recomputeHealth.
 */
export async function ingestSamples(samples: readonly BandSample[], src: 'history' | 'live'): Promise<IngestResult> {
  const rows = aggregateMinutes(samples, src)
  const first = rows[0]
  const last = rows[rows.length - 1]
  if (!first || !last) return { minutes: 0, from: 0, to: 0, days: [] }
  const days = new Set<ISODate>()
  await db.transaction('rw', db.hrMinutes, async () => {
    const stored = await db.hrMinutes.bulkGet(rows.map((r) => r.t))
    const changed: HrMinute[] = []
    rows.forEach((row, i) => {
      const old = stored[i]
      const next = old ? mergeMinute(old, row) : row
      if (old && sameMinute(old, next)) return
      changed.push(next)
      days.add(toISODate(next.t))
    })
    if (changed.length > 0) await db.hrMinutes.bulkPut(changed)
  })
  return { minutes: rows.length, from: first.t, to: last.t + MINUTE_MS, days: [...days].sort() }
}

/** Stored minute rows whose minute starts inside [from, to), oldest first. */
export function loadMinutes(from: number, to: number): Promise<HrMinute[]> {
  return db.hrMinutes.where('t').between(from, to, true, false).toArray()
}

/** Delete minute rows older than `keepDays` full days before today; returns how many went. Sleeps and daily summaries stay. */
export async function pruneOldMinutes(keepDays = 400, now: number = Date.now()): Promise<number> {
  const days = Number.isFinite(keepDays) ? Math.max(1, Math.floor(keepDays)) : 400
  const cutoff = startOfDayMs(addDays(toISODate(now), -days))
  return db.hrMinutes.where('t').below(cutoff).delete()
}

/** How far changed baselines are carried forward. */
const FLOW_FORWARD_DAYS = 14
/** How much history the baselines are rebuilt from: older nights weigh under 0.1 % at a 7-night half-life. */
const HISTORY_DAYS = 120
/** A day without a main sleep runs 04:00 to 04:00 local (openvitals scores.py). */
const DAY_START_HOUR = 4

const isAuto = (s: SleepSession) => s.method !== 'manual'

/** The main sleep among a day's sessions: the person's own entry if there is one, else the detected one. */
function mainOf(sessions: readonly SleepSession[]): SleepSession | undefined {
  const mains = sessions.filter((s) => !s.isNap)
  return mains.find((s) => s.method === 'manual') ?? mains[0]
}

/** kv keys of spans the person said were no nap: { start, end }. */
export const NOT_NAP_PREFIX = 'nap:not:'

const overlapMs = (a: TimeSpan, b: TimeSpan) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start))
/** Whether `other` covers more than half of `span`. */
const mostlyIn = (span: TimeSpan, other: TimeSpan) => overlapMs(span, other) * 2 > span.end - span.start

/**
 * Store a nap with the person's times, in place of the nap `replaces` and of
 * detected naps it overlaps. `nap` is null when a main sleep or another nap the
 * person marked is there already. Pass `days` to recomputeHealth.
 */
export async function putNap(start: number, end: number, replaces?: string): Promise<{ nap: SleepSession | null; days: ISODate[] }> {
  return db.transaction('rw', db.hrMinutes, db.sleeps, async () => {
    const date = toISODate(end)
    const span = { start: Math.floor(start / MINUTE_MS) * MINUTE_MS, end: Math.ceil(end / MINUTE_MS) * MINUTE_MS }
    const old = replaces === undefined ? undefined : await db.sleeps.get(replaces)
    const near = (await db.sleeps.where('date').between(addDays(date, -1), addDays(date, 1), true, true).toArray()).filter((s) => s.id !== old?.id && overlapMs(s, span) > 0)
    if (near.some((s) => !s.isNap || !isAuto(s))) return { nap: null, days: [] }
    const found = manualSleep(await loadMinutes(span.start, span.end), date, span.start, span.end, true, `nap-by-hand:${span.start}`)
    if (!found) return { nap: null, days: [] }
    await db.sleeps.bulkDelete([...near.map((s) => s.id), ...(old ? [old.id] : [])])
    await db.sleeps.put(found.session)
    return { nap: found.session, days: [...new Set([date, ...near.map((s) => s.date), ...(old ? [old.date] : [])])] }
  })
}

/**
 * Recompute sleeps and daily summaries for the given local days and the day
 * after each (a night belongs to the day of waking), then let changed
 * baselines flow forward for up to 14 days. Earlier results for those days are
 * replaced; sleeps the person entered by hand are kept and only re-measured.
 * Running it again with the same data changes nothing. Says which nights of
 * sleep this run finished (RecomputeResult).
 */
export async function recomputeHealth(days: readonly ISODate[], now: number = Date.now()): Promise<RecomputeResult> {
  const targets = new Set<ISODate>()
  for (const d of days) {
    if (!isISODate(d)) continue
    targets.add(d)
    targets.add(addDays(d, 1))
  }
  const nights: ISODate[] = []
  if (targets.size === 0) return { nights }
  const ordered = [...targets].sort()

  await db.transaction('rw', [db.hrMinutes, db.sleeps, db.dailyHealth, db.profile, db.weights, db.kv], async () => {
    const notNaps = (await db.kv.where('key').startsWith(NOT_NAP_PREFIX).toArray())
      .map((row) => row.value as Partial<TimeSpan> | null)
      .filter((span): span is TimeSpan => typeof span?.start === 'number' && typeof span.end === 'number')
    // Phase A: find the sleeps of each target day.
    const summaryDays = new Set<ISODate>(ordered)
    for (const day of ordered) {
      const rows = await loadMinutes(localTimeMs(day, -1, 10), localTimeMs(day, 1, 14))
      const stored = await db.sleeps.where('date').equals(day).toArray()
      const before = mainOf(stored)
      const manualMain = stored.find((s) => s.method === 'manual' && !s.isNap)

      const fresh: SleepSession[] = []
      const taken: TimeSpan[] = stored.filter((s) => !isAuto(s)).map((s) => ({ start: s.start, end: s.end }))
      // Naps the person marked keep their times; the band may have brought more to measure them by.
      const marked = stored.filter((s) => s.isNap && !isAuto(s))
      for (const nap of marked) {
        const again = manualSleep(rows, day, nap.start, nap.end, true, nap.id)
        if (again) fresh.push(again.session)
      }
      if (manualMain) {
        const again = manualSleep(rows, day, manualMain.start, manualMain.end, false, manualMain.id)
        if (again) fresh.push(again.session)
      } else {
        const seen = detectNight(rows, day, now)
        // A long nap the person marked, today or the evening before, is not the night.
        const earlier = (await db.sleeps.where('date').equals(addDays(day, -1)).toArray()).filter((s) => s.isNap && !isAuto(s))
        const night = seen && ![...earlier, ...marked].some((nap) => mostlyIn(seen.session, nap)) ? seen : null
        if (night) taken.push({ start: night.session.start, end: night.session.end })
        // An unfinished night is not stored: its numbers would be scored on half a night.
        if (night?.finished) fresh.push(night.session)
        // A finished night where there was none before: this run produced it.
        if (night?.finished && !before) nights.push(day)
      }
      // Tonight's sleep, however far it has got, is not a nap of today.
      const upcoming = detectNight(rows, addDays(day, 1), now)
      if (upcoming) taken.push({ start: upcoming.session.start, end: upcoming.session.end })
      for (const nap of detectNaps(rows, day, taken)) if (!notNaps.some((span) => mostlyIn(nap.session, span))) fresh.push(nap.session)

      const freshIds = new Set(fresh.map((s) => s.id))
      const stale = stored.filter((s) => isAuto(s) && !freshIds.has(s.id)).map((s) => s.id)
      if (stale.length > 0) await db.sleeps.bulkDelete(stale)
      for (const session of fresh) {
        const old = stored.find((s) => s.id === session.id)
        const next = old?.score !== undefined && session.score === undefined ? { ...session, score: old.score } : session
        if (!old || !sameSession(old, next)) await db.sleeps.put(next)
      }

      // A detected nap from an earlier run that this main sleep now covers is gone.
      const main = mainOf(fresh)
      if (main) {
        const near = await db.sleeps.where('start').between(main.start - 6 * HOUR_MS, main.end, true, false).toArray()
        for (const s of near) {
          if (s.id === main.id || !s.isNap || !isAuto(s) || s.end <= main.start) continue
          await db.sleeps.delete(s.id)
          summaryDays.add(s.date)
        }
      }
      // The day before ends when this night begins, so a moved bedtime changes it too.
      if ((before?.start ?? -1) !== (main?.start ?? -1)) summaryDays.add(addDays(day, -1))
    }

    // Phase B: daily summaries, oldest first, so each day sees the baselines of the days before.
    const firstDay = [...summaryDays].sort()[0] ?? ordered[0] ?? ''
    const lastDay = ordered[ordered.length - 1] ?? firstDay
    const history = new Map<ISODate, DailyHealth>()
    for (const row of await db.dailyHealth.where('date').between(addDays(firstDay, -HISTORY_DAYS), addDays(lastDay, FLOW_FORWARD_DAYS), true, true).toArray()) history.set(row.date, row)
    const profile = await db.profile.get('me')
    const weights = (await db.weights.toArray()).sort((a, b) => a.time - b.time)

    let vitalsChanged = false
    for (const day of [...summaryDays].sort()) {
      if (await summariseDay(day, history, profile, weights, now)) vitalsChanged = true
    }
    if (!vitalsChanged) return
    for (let i = 1; i <= FLOW_FORWARD_DAYS; i++) {
      const day = addDays(lastDay, i)
      if (history.has(day)) await summariseDay(day, history, profile, weights, now)
    }
  })
  return { nights }
}

/** What recomputeHealth finished. */
export interface RecomputeResult {
  /** The days (each night belongs to the day of waking) that now have a finished night of sleep stored where there was none before this run. */
  nights: ISODate[]
}

function sameSession(a: SleepSession, b: SleepSession): boolean {
  return (
    a.id === b.id &&
    a.date === b.date &&
    a.start === b.start &&
    a.end === b.end &&
    a.inBedMin === b.inBedMin &&
    a.asleepMin === b.asleepMin &&
    a.efficiency === b.efficiency &&
    a.awakenings === b.awakenings &&
    a.restingHr === b.restingHr &&
    a.hrvMs === b.hrvMs &&
    a.respRate === b.respRate &&
    a.score === b.score &&
    a.isNap === b.isNap &&
    a.method === b.method
  )
}

function sameDaily(a: DailyHealth, b: DailyHealth): boolean {
  return (
    a.date === b.date &&
    a.restingHr === b.restingHr &&
    a.hrvMs === b.hrvMs &&
    a.respRate === b.respRate &&
    a.sleepMin === b.sleepMin &&
    a.sleepScore === b.sleepScore &&
    a.strain === b.strain &&
    a.readiness === b.readiness &&
    a.activeKcal === b.activeKcal &&
    a.wornMin === b.wornMin &&
    a.steps === b.steps
  )
}

/** Steps the band counted over these minutes; undefined when none of them carries a count. */
function stepsIn(rows: readonly HrMinute[]): number | undefined {
  let total: number | undefined
  for (const row of rows) if (row.steps !== undefined) total = (total ?? 0) + row.steps
  return total
}

const nightOf = (row: DailyHealth): NightVitals => ({
  date: row.date,
  ...(row.hrvMs !== undefined ? { hrvMs: row.hrvMs } : {}),
  ...(row.restingHr !== undefined ? { restingHr: row.restingHr } : {}),
  ...(row.respRate !== undefined ? { respRate: row.respRate } : {}),
  ...(row.sleepMin !== undefined ? { asleepMin: row.sleepMin } : {}),
})

/**
 * Write the DailyHealth row of one day from its stored sleeps and minute rows.
 * Returns true when the stored row changed. Must run inside recomputeHealth's
 * transaction; `history` holds the rows of earlier days and is kept up to date.
 */
async function summariseDay(day: ISODate, history: Map<ISODate, DailyHealth>, profile: Profile | undefined, weights: readonly WeightEntry[], now: number): Promise<boolean> {
  const sessions = await db.sleeps.where('date').between(addDays(day, -10), addDays(day, 1), true, true).toArray()
  const onDay = (d: ISODate) => sessions.filter((s) => s.date === d)
  const main = mainOf(onDay(day))
  const nextMain = mainOf(onDay(addDays(day, 1)))

  // The day's cycle: from this main sleep's onset to the next one's (research notes 2.5),
  // 04:00 to 04:00 local where a sleep is missing.
  const cycleStart = main?.start ?? localTimeMs(day, 0, DAY_START_HOUR)
  const cycleEnd = Math.max(cycleStart, nextMain?.start ?? localTimeMs(day, 1, DAY_START_HOUR))
  const rows = await loadMinutes(cycleStart, cycleEnd)
  const wornMin = rows.filter((r) => r.n > 0).length

  const next: DailyHealth = { date: day, computedAt: now }
  if (main) {
    // Vitals come from the main sleep only. Without one, nothing is called a resting heart rate.
    if (main.restingHr !== undefined) next.restingHr = main.restingHr
    if (main.hrvMs !== undefined) next.hrvMs = main.hrvMs
    if (main.respRate !== undefined) next.respRate = main.respRate
    next.sleepMin = main.asleepMin
  }
  if (wornMin > 0) next.wornMin = wornMin

  // Steps run from midnight to midnight, as a phone counts them, not from sleep to sleep.
  const steps = stepsIn(await loadMinutes(startOfDayMs(day), startOfDayMs(addDays(day, 1))))
  if (steps !== undefined) next.steps = steps

  const nights: NightVitals[] = [...history.values()].filter((r) => r.date !== day).map(nightOf)
  nights.push(nightOf(next))

  if (profile && wornMin > 0) {
    const dayMs = startOfDayMs(day)
    const maxHr = maxHeartRate(profile, dayMs)
    const restingHr = restingHrForLoad(nights, day)
    // Below 85 % coverage this is a lower bound; wornMin lets the screen say "partial day".
    next.strain = strainFor(rows, maxHr, restingHr).strain
    const dayEnd = startOfDayMs(addDays(day, 1))
    let weightKg = profile.startWeightKg
    for (const w of weights) if (w.time < dayEnd) weightKg = w.kg
    const kcal = activeKcalFor(rows, energyBody(profile, weightKg, dayMs), maxHr, restingHr)
    if (kcal !== undefined) next.activeKcal = kcal
  }

  if (main) {
    const napMinOn = (d: ISODate) => onDay(d).reduce((sum, s) => (s.isNap ? sum + s.asleepMin : sum), 0)
    const sleepDays: SleepDay[] = []
    for (let back = 0; back <= 10; back++) {
      const d = addDays(day, -back)
      const past = d === day ? next : history.get(d)
      sleepDays.push({ date: d, napMin: napMinOn(d), ...(past?.sleepMin !== undefined ? { asleepMin: past.sleepMin } : {}), ...(past?.strain !== undefined ? { strain: past.strain } : {}) })
    }
    const need = sleepNeedFor(sleepDays, day)
    const mains: (TimeSpan & { date: ISODate })[] = []
    for (let back = 0; back < 4; back++) {
      const m = mainOf(onDay(addDays(day, -back)))
      if (m) mains.push({ date: m.date, start: m.start, end: m.end })
    }
    const score = sleepPerformance(main.asleepMin, need.needMin, main.efficiency, sleepConsistency(mains, day))
    if (score !== undefined) next.sleepScore = score
    if (main.score !== score) await db.sleeps.put({ ...main, ...(score !== undefined ? { score } : {}) })

    const recovery = recoveryScore(
      { asleepMin: main.asleepMin, ...(next.hrvMs !== undefined ? { hrvMs: next.hrvMs } : {}), ...(next.restingHr !== undefined ? { restingHr: next.restingHr } : {}), ...(next.respRate !== undefined ? { respRate: next.respRate } : {}), ...(score !== undefined ? { sleepPerformance: score } : {}) },
      baselineBefore(nights, day),
      day,
    )
    if (recovery.score !== undefined) next.readiness = recovery.score
  }

  const old = await db.dailyHealth.get(day)
  if (!main && wornMin === 0 && !next.steps) {
    history.delete(day)
    if (!old) return false
    await db.dailyHealth.delete(day)
    return true
  }
  if (old && sameDaily(old, next)) {
    history.set(day, old)
    return false
  }
  await db.dailyHealth.put(next)
  history.set(day, next)
  return true
}
