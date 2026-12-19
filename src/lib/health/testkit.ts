/** Synthetic band data for this folder's tests. Not imported by the app. */
import { addDays, MINUTE_MS } from '../dates'
import type { BandSample, HrMinute, ISODate } from '../types'

/** Seeded random numbers in [0, 1): mulberry32. The same seed always gives the same data. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A standard normal draw (Box-Muller). */
export function gauss(rand: () => number): number {
  const u = Math.max(rand(), 1e-12)
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand())
}

/** Epoch ms of a local wall-clock time on a calendar day. */
export function at(date: ISODate, hour: number, minute = 0, dayOffset = 0): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + dayOffset, hour, minute).getTime()
}

/** How the wrist moves in a stretch: 'still' (asleep), 'awake' (ordinary fidgeting), 'active' (exercise), 'none' (no accelerometer). */
export type Movement = 'still' | 'awake' | 'active' | 'none'

export interface Stretch {
  minutes: number
  /** Mean heart rate, bpm. */
  hr: number
  move: Movement
  /** RMSSD to aim for, ms; 0 or absent means no beat intervals. */
  rmssd?: number
  /** False: the band lies off the wrist (heart rate 0, no beats, accelerometer still running). */
  worn?: boolean
  /** True: nothing was recorded at all. */
  missing?: boolean
}

const MOVE_SD_G: Record<Exclude<Movement, 'none'>, number> = { still: 0.002, awake: 0.03, active: 0.2 }

/**
 * Per-second samples for a sequence of stretches starting at `startMs`.
 * Beats are laid end to end with successive differences drawn so that their
 * RMSSD comes out near the target.
 */
export function synthSamples(startMs: number, stretches: readonly Stretch[], seed = 1): BandSample[] {
  const rand = seeded(seed)
  const out: BandSample[] = []
  let ts = Math.floor(startMs / 1000)
  for (const s of stretches) {
    const seconds = Math.round(s.minutes * 60)
    if (s.missing) {
      ts += seconds
      continue
    }
    const worn = s.worn !== false
    const meanRr = 60000 / s.hr
    const sd = (s.rmssd ?? 0) / Math.SQRT2
    let beatClock = 0
    let nextRr = meanRr
    for (let i = 0; i < seconds; i++) {
      const sample: BandSample = { ts: ts + i, hr: worn ? Math.round(s.hr + 1.5 * gauss(rand)) : 0, rr: [] }
      if (worn && sd > 0) {
        while (beatClock + nextRr <= (i + 1) * 1000) {
          beatClock += nextRr
          sample.rr.push(Math.round(nextRr))
          nextRr = Math.max(320, meanRr + sd * gauss(rand))
        }
      }
      if (s.move !== 'none') {
        const k = worn ? MOVE_SD_G[s.move] : MOVE_SD_G.still
        sample.accel = [0.1 + k * gauss(rand), 0.2 + k * gauss(rand), 0.97 + k * gauss(rand)]
      }
      out.push(sample)
    }
    ts += seconds
  }
  return out
}

const MOVE_MG: Record<Exclude<Movement, 'none'>, [number, number]> = { still: [5, 1.5], awake: [70, 20], active: [350, 80] }

/** Minute rows for the same kind of sequence, built directly (fast enough for weeks of data). `startMs` must be on a whole minute. */
export function synthMinutes(startMs: number, stretches: readonly Stretch[], seed = 1): HrMinute[] {
  const rand = seeded(seed)
  const out: HrMinute[] = []
  let t = Math.floor(startMs / MINUTE_MS) * MINUTE_MS
  for (const s of stretches) {
    for (let i = 0; i < s.minutes; i++, t += MINUTE_MS) {
      if (s.missing) continue
      const worn = s.worn !== false
      const hr = worn ? Math.round((s.hr + 1.2 * gauss(rand)) * 10) / 10 : 0
      const beats = worn && (s.rmssd ?? 0) > 0 ? Math.round(hr) : 0
      const diffs = Math.max(0, beats - 1)
      const rmssd = (s.rmssd ?? 0) * (1 + 0.05 * gauss(rand))
      let motion = -1
      if (s.move !== 'none') {
        const [mid, sd] = worn ? MOVE_MG[s.move] : MOVE_MG.still
        motion = Math.round(Math.max(mid / 3, mid + sd * gauss(rand)) * 100) / 100
      }
      out.push({
        t,
        hr,
        hrMin: worn ? Math.round(hr - 3) : 0,
        hrMax: worn ? Math.round(hr + 3) : 0,
        n: worn ? 60 : 0,
        rrN: beats,
        rrSsd: Math.round(rmssd * rmssd * diffs * 10) / 10,
        rrSsdN: diffs,
        rrMean: beats > 0 ? Math.round(600000 / hr) / 10 : 0,
        motion,
        src: 'history',
      })
    }
  }
  return out
}

export interface DayPlan {
  /** Clock time of falling asleep the evening before, as hours after midnight of the previous day (23 = 23:00, 24.5 = 00:30). */
  bedtime?: number
  /** Clock time of waking, hours. */
  wake?: number
  sleepHr?: number
  awakeHr?: number
  rmssd?: number
  /** Awake spells during the night: minutes after falling asleep and length. */
  stirs?: readonly { after: number; minutes: number }[]
  /** A workout: start hour, length and heart rate. */
  workout?: { hour: number; minutes: number; hr: number }
  /** A nap: start hour, length and heart rate. */
  nap?: { hour: number; minutes: number; hr: number }
  /** Movement source; 'none' for a strap without accelerometer. */
  accel?: boolean
}

/**
 * One person-day as stretches: from 18:00 on the day before `date` to 18:00 on
 * `date`, with the night in between. Bedtime must be after 18:00, the workout
 * and the nap before 18:00, so consecutive days never overlap.
 */
export function planDay(date: ISODate, plan: DayPlan = {}): { startMs: number; stretches: Stretch[] } {
  const bedtime = plan.bedtime ?? 23
  const wake = plan.wake ?? 7
  const sleepHr = plan.sleepHr ?? 52
  const awakeHr = plan.awakeHr ?? 74
  const rmssd = plan.rmssd ?? 45
  const accel = plan.accel !== false
  const awakeMove: Movement = accel ? 'awake' : 'none'
  const stillMove: Movement = accel ? 'still' : 'none'
  const startMs = at(date, 18, 0, -1)
  const stretches: Stretch[] = []
  const minutesBetween = (a: number, b: number) => Math.round((b - a) / MINUTE_MS)
  const onset = at(date, 0, Math.round(bedtime * 60), -1)
  const wakeMs = at(date, 0, Math.round(wake * 60))

  stretches.push({ minutes: minutesBetween(startMs, onset), hr: awakeHr, move: awakeMove, rmssd: 25 })
  let asleepFor = 0
  const total = minutesBetween(onset, wakeMs)
  for (const stir of [...(plan.stirs ?? [])].sort((a, b) => a.after - b.after)) {
    if (stir.after > asleepFor) stretches.push({ minutes: stir.after - asleepFor, hr: sleepHr, move: stillMove, rmssd })
    stretches.push({ minutes: stir.minutes, hr: sleepHr + 14, move: awakeMove, rmssd: 25 })
    asleepFor = stir.after + stir.minutes
  }
  if (total > asleepFor) stretches.push({ minutes: total - asleepFor, hr: sleepHr, move: stillMove, rmssd })

  // The waking day up to 18:00.
  let clock = wakeMs
  const awakeUntil = (ms: number) => {
    const minutes = minutesBetween(clock, ms)
    if (minutes > 0) stretches.push({ minutes, hr: awakeHr, move: awakeMove, rmssd: 25 })
    clock = Math.max(clock, ms)
  }
  const events: { startMs: number; stretch: Stretch }[] = []
  if (plan.workout) events.push({ startMs: at(date, 0, Math.round(plan.workout.hour * 60)), stretch: { minutes: plan.workout.minutes, hr: plan.workout.hr, move: accel ? 'active' : 'none', rmssd: 8 } })
  if (plan.nap) events.push({ startMs: at(date, 0, Math.round(plan.nap.hour * 60)), stretch: { minutes: plan.nap.minutes, hr: plan.nap.hr, move: stillMove, rmssd } })
  for (const e of events.sort((a, b) => a.startMs - b.startMs)) {
    awakeUntil(e.startMs)
    stretches.push(e.stretch)
    clock += e.stretch.minutes * MINUTE_MS
  }
  awakeUntil(at(date, 18))
  return { startMs, stretches }
}

/** Minute rows for several consecutive person-days ending with `lastDate` (18:00 to 18:00 each). */
export function planDays(lastDate: ISODate, plans: readonly DayPlan[], seed = 1): HrMinute[] {
  const rows: HrMinute[] = []
  plans.forEach((plan, i) => {
    const { startMs, stretches } = planDay(addDays(lastDate, i - (plans.length - 1)), plan)
    rows.push(...synthMinutes(startMs, stretches, seed + i))
  })
  return rows
}
