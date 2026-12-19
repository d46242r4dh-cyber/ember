import { describe, expect, it } from 'vitest'
import { MINUTE_MS } from '../dates'
import type { HrMinute, ISODate } from '../types'
import { aggregateMinutes } from './samples'
import { detectNaps, detectNight, manualSleep, nightWindow, type DetectedSleep } from './sleep'
import { at, gauss, planDay, seeded, synthMinutes, synthSamples, type Stretch } from './testkit'

const DAY: ISODate = '2026-06-10'
const LATER = at(DAY, 20)

const minutesOff = (actual: number, expected: number) => Math.abs(actual - expected) / MINUTE_MS

function rowsFor(plan: Parameters<typeof planDay>[1], seed = 1): HrMinute[] {
  const { startMs, stretches } = planDay(DAY, plan)
  return synthMinutes(startMs, stretches, seed)
}

function allFinite(found: DetectedSleep): boolean {
  return [...Object.values(found.session), ...Object.values(found.vitals)].every((v) => typeof v !== 'number' || Number.isFinite(v))
}

describe('detectNight with movement and heart rate', () => {
  it('finds a quiet night where the heart rate dips and movement stops', () => {
    const night = detectNight(rowsFor({ bedtime: 23, wake: 7, sleepHr: 52, rmssd: 45 }), DAY, LATER)
    expect(night).not.toBeNull()
    const s = night!.session
    // The source reports about 7 min error at onset; clean synthetic data should do better.
    expect(minutesOff(s.start, at(DAY, 23, 0, -1))).toBeLessThanOrEqual(5)
    expect(minutesOff(s.end, at(DAY, 7))).toBeLessThanOrEqual(5)
    expect(s).toMatchObject({ id: `sleep:${DAY}`, date: DAY, isNap: false, method: 'motion+hr', awakenings: 0 })
    expect(s.inBedMin).toBeGreaterThanOrEqual(470)
    expect(s.asleepMin).toBeGreaterThanOrEqual(470)
    expect(s.asleepMin).toBeLessThanOrEqual(s.inBedMin)
    expect(s.efficiency).toBeGreaterThan(0.97)
    expect(s.efficiency).toBeLessThanOrEqual(1)
    // Resting heart rate is the sleeping median; HRV the mean of 5-minute windows.
    expect(s.restingHr).toBe(52)
    expect(s.hrvMs).toBeGreaterThan(42)
    expect(s.hrvMs).toBeLessThan(48)
    expect(night!.vitals.lowestHr).toBeLessThanOrEqual(52)
    expect(night!.vitals.lowestHr).toBeGreaterThanOrEqual(49)
    expect(night!.vitals.hrvWindows).toBeGreaterThanOrEqual(90)
    expect(night!.vitals.hrvConfidence).toBe(0.95)
    expect(night!.vitals.hrCoverage).toBe(1)
    // Breathing rate cannot be computed from minute rows.
    expect(s.respRate).toBeUndefined()
    expect(night!.vitals.respRate).toBeUndefined()
    expect(night!.finished).toBe(true)
    expect(night!.confidence).toBe('normal')
    // No hypnogram of any kind.
    expect(Object.keys(s).some((k) => /stage|deep|rem|light/i.test(k))).toBe(false)
  })

  it('counts the wake-ups of a restless night and takes them off the time asleep', () => {
    const stirs = [
      { after: 100, minutes: 15 },
      { after: 220, minutes: 20 },
      { after: 350, minutes: 10 },
    ]
    const night = detectNight(rowsFor({ stirs }, 4), DAY, LATER)!
    expect(night.session.awakenings).toBe(3)
    expect(night.session.inBedMin).toBeGreaterThanOrEqual(470)
    // 45 min awake; the movement score smears each edge by a few minutes.
    expect(night.session.asleepMin).toBeGreaterThanOrEqual(480 - 45 - 20)
    expect(night.session.asleepMin).toBeLessThanOrEqual(480 - 45 + 5)
    expect(night.session.efficiency).toBeLessThan(0.93)
    expect(night.session.efficiency).toBeGreaterThan(0.85)
    // Windows with an awake minute are left out of the HRV, so it stays at the sleeping level.
    expect(night.session.hrvMs).toBeGreaterThan(41)
    expect(night.session.hrvMs).toBeLessThan(49)
    expect(night.session.restingHr).toBe(52)
  })

  it('treats one or two restless minutes as turning over', () => {
    const night = detectNight(rowsFor({ stirs: [{ after: 200, minutes: 1 }] }, 5), DAY, LATER)!
    expect(night.session.awakenings).toBe(0)
  })

  it('keeps a night together across a short hole in the data and does not count unknown time as sleep', () => {
    const start = at(DAY, 18, 0, -1)
    const plan = (hole: number): Stretch[] => [
      { minutes: 300, hr: 76, move: 'awake', rmssd: 25 },
      { minutes: 200, hr: 52, move: 'still', rmssd: 45 },
      { minutes: hole, hr: 52, move: 'still', missing: true },
      { minutes: 280 - hole, hr: 52, move: 'still', rmssd: 45 },
      { minutes: 300, hr: 76, move: 'awake', rmssd: 25 },
    ]
    const short = detectNight(synthMinutes(start, plan(8), 6), DAY, LATER)!
    expect(short.session.inBedMin).toBeGreaterThanOrEqual(475)
    expect(short.session.asleepMin).toBeGreaterThanOrEqual(475)

    const long = detectNight(synthMinutes(start, plan(40), 6), DAY, LATER)!
    expect(long.session.inBedMin).toBeGreaterThanOrEqual(475)
    expect(long.session.asleepMin).toBeGreaterThanOrEqual(430)
    expect(long.session.asleepMin).toBeLessThanOrEqual(442)
    expect(long.session.awakenings).toBe(0)
  })

  it('does not mistake a band lying off the wrist for sleep', () => {
    const start = at(DAY, 18, 0, -1)
    const rows = synthMinutes(start, [
      { minutes: 240, hr: 76, move: 'awake' },
      { minutes: 600, hr: 0, move: 'still', worn: false },
      { minutes: 240, hr: 76, move: 'awake' },
    ])
    expect(detectNight(rows, DAY, LATER)).toBeNull()
    expect(detectNaps(rows, DAY, [])).toEqual([])
  })

  it('holds back a night that may still be going on', () => {
    const { startMs, stretches } = planDay(DAY, {})
    const untilSix = synthMinutes(startMs, stretches).filter((r) => r.t < at(DAY, 6))
    const early = detectNight(untilSix, DAY, at(DAY, 6, 5))
    expect(early?.finished).toBe(false)
    // Half an hour of data after waking settles it, and so does the clock passing 14:00.
    const untilEight = synthMinutes(startMs, stretches).filter((r) => r.t < at(DAY, 8))
    expect(detectNight(untilEight, DAY, at(DAY, 8, 5))?.finished).toBe(true)
    expect(detectNight(untilSix, DAY, at(DAY, 14, 1))?.finished).toBe(true)
  })

  it('does not call less than two hours a night, and returns null without data', () => {
    const start = at(DAY, 18, 0, -1)
    const rows = synthMinutes(start, [
      { minutes: 400, hr: 76, move: 'awake' },
      { minutes: 90, hr: 54, move: 'still' },
      { minutes: 400, hr: 76, move: 'awake' },
    ])
    expect(detectNight(rows, DAY, LATER)).toBeNull()
    expect(detectNight([], DAY, LATER)).toBeNull()
  })

  it('searches 18:00 the evening before to 14:00 on the wake date', () => {
    const w = nightWindow(DAY)
    expect(w.from).toBe(at(DAY, 18, 0, -1))
    expect(w.to).toBe(at(DAY, 14))
  })

  it('gives no heart-rate numbers when heart rate covers less than 85 % of the sleep', () => {
    const start = at(DAY, 18, 0, -1)
    const rows = synthMinutes(start, [
      { minutes: 300, hr: 76, move: 'awake', rmssd: 25 },
      { minutes: 480, hr: 52, move: 'still', rmssd: 45 },
      { minutes: 300, hr: 76, move: 'awake', rmssd: 25 },
    ]).map((r, i) => (i >= 300 && i < 780 && i % 4 === 0 ? { ...r, n: 5, rrN: 0, rrSsd: 0, rrSsdN: 0 } : r))
    const night = detectNight(rows, DAY, LATER)!
    expect(night.vitals.hrCoverage).toBeLessThan(0.85)
    expect(night.session.restingHr).toBeUndefined()
    expect(night.vitals.lowestHr).toBeUndefined()
  })

  it('withholds HRV when beats were stored twice or there are too few clean windows', () => {
    const base = rowsFor({})
    const doubled = base.map((r) => ({ ...r, rrN: r.rrN * 2 }))
    expect(detectNight(doubled, DAY, LATER)!.session.hrvMs).toBeUndefined()
    const sparse = base.map((r) => ({ ...r, rrSsdN: 2, rrSsd: 2 * 45 * 45 }))
    expect(detectNight(sparse, DAY, LATER)!.session.hrvMs).toBeUndefined()
  })
})

describe('detectNight from per-second samples', () => {
  it('finds the same night after aggregation to minute rows', () => {
    const start = at(DAY, 21, 0, -1)
    const samples = synthSamples(
      start,
      [
        { minutes: 120, hr: 78, move: 'awake', rmssd: 25 },
        { minutes: 450, hr: 54, move: 'still', rmssd: 50 },
        { minutes: 90, hr: 78, move: 'awake', rmssd: 25 },
      ],
      21,
    )
    const night = detectNight(aggregateMinutes(samples, 'history'), DAY, LATER)!
    expect(minutesOff(night.session.start, at(DAY, 23, 0, -1))).toBeLessThanOrEqual(5)
    expect(minutesOff(night.session.end, at(DAY, 6, 30))).toBeLessThanOrEqual(5)
    expect(night.session.restingHr).toBe(54)
    expect(night.session.hrvMs).toBeGreaterThan(45)
    expect(night.session.hrvMs).toBeLessThan(55)
  })
})

describe('detectNight from heart rate alone', () => {
  it('finds the long low-heart-rate run and marks it low confidence', () => {
    const night = detectNight(rowsFor({ accel: false, awakeHr: 78, sleepHr: 54 }, 8), DAY, LATER)!
    expect(night.session.method).toBe('hr-only')
    expect(night.confidence).toBe('low')
    expect(minutesOff(night.session.start, at(DAY, 23, 0, -1))).toBeLessThanOrEqual(10)
    expect(minutesOff(night.session.end, at(DAY, 7))).toBeLessThanOrEqual(10)
    expect(night.session.asleepMin).toBeGreaterThanOrEqual(465)
    expect(night.session.restingHr).toBe(54)
    expect(allFinite(night)).toBe(true)
  })

  it('counts a long rise of the heart rate inside the run as a wake-up', () => {
    // The threshold is 0.9 x the daytime median (78), so the rise has to go above about 70.
    const rows = synthMinutes(
      at(DAY, 18, 0, -1),
      [
        { minutes: 300, hr: 78, move: 'none' },
        { minutes: 200, hr: 54, move: 'none' },
        { minutes: 20, hr: 80, move: 'none' },
        { minutes: 260, hr: 54, move: 'none' },
        { minutes: 300, hr: 78, move: 'none' },
      ],
      9,
    )
    const night = detectNight(rows, DAY, LATER)!
    expect(night.session.awakenings).toBe(1)
    expect(night.session.asleepMin).toBeLessThanOrEqual(470)
    expect(night.session.asleepMin).toBeGreaterThanOrEqual(445)
  })

  it('returns nothing without day/night contrast or with a run under two hours', () => {
    const start = at(DAY, 22, 0, -1)
    // A night-only recording: nothing to compare the night with.
    expect(detectNight(synthMinutes(start, [{ minutes: 540, hr: 55, move: 'none' }]), DAY, LATER)).toBeNull()
    // A flat day: no dip of 8 bpm.
    expect(detectNight(synthMinutes(at(DAY, 18, 0, -1), [{ minutes: 1200, hr: 70, move: 'none' }]), DAY, LATER)).toBeNull()
    // A 90-minute dip.
    const short = synthMinutes(at(DAY, 18, 0, -1), [
      { minutes: 400, hr: 78, move: 'none' },
      { minutes: 90, hr: 55, move: 'none' },
      { minutes: 400, hr: 78, move: 'none' },
    ])
    expect(detectNight(short, DAY, LATER)).toBeNull()
  })

  it('falls back to the 30th percentile when there is no daytime heart rate to compare with', () => {
    // Worn from 21:00 only: no afternoon data, so the threshold comes from the window itself.
    const rows = synthMinutes(
      at(DAY, 21, 0, -1),
      [
        { minutes: 120, hr: 78, move: 'none' },
        { minutes: 480, hr: 54, move: 'none' },
        { minutes: 360, hr: 78, move: 'none' },
      ],
      10,
    )
    const night = detectNight(rows, DAY, LATER)!
    expect(night.session.method).toBe('hr-only')
    expect(minutesOff(night.session.start, at(DAY, 23, 0, -1))).toBeLessThanOrEqual(20)
    expect(minutesOff(night.session.end, at(DAY, 7))).toBeLessThanOrEqual(20)
    // The fallback threshold sits inside the sleeping range; that alone must not read as waking.
    expect(night.session.awakenings).toBe(0)
    expect(night.session.asleepMin).toBe(night.session.inBedMin)
  })

  it('defers a dip that has not ended yet', () => {
    const { startMs, stretches } = planDay(DAY, { accel: false, awakeHr: 78, sleepHr: 54 })
    const untilFive = synthMinutes(startMs, stretches).filter((r) => r.t < at(DAY, 5))
    expect(detectNight(untilFive, DAY, at(DAY, 5, 1))?.finished).toBe(false)
  })
})

describe('detectNaps', () => {
  it('finds an afternoon nap with a lowered heart rate, outside the main sleep', () => {
    const rows = rowsFor({ nap: { hour: 14, minutes: 45, hr: 58 } }, 12)
    const night = detectNight(rows, DAY, LATER)!
    const naps = detectNaps(rows, DAY, [night.session])
    expect(naps).toHaveLength(1)
    const nap = naps[0]!.session
    expect(nap).toMatchObject({ isNap: true, date: DAY, method: 'motion+hr' })
    expect(minutesOff(nap.start, at(DAY, 14))).toBeLessThanOrEqual(5)
    expect(nap.asleepMin).toBeGreaterThanOrEqual(40)
    expect(nap.asleepMin).toBeLessThanOrEqual(50)
    expect(naps[0]!.confidence).toBe('low')
    // The night is still the main sleep.
    expect(night.session.inBedMin).toBeGreaterThan(400)
  })

  it('does not call sitting still a nap when the heart rate stays at its waking level', () => {
    const rows = rowsFor({ nap: { hour: 14, minutes: 45, hr: 74 } }, 13)
    const night = detectNight(rows, DAY, LATER)!
    expect(detectNaps(rows, DAY, [night.session])).toEqual([])
  })

  it('treats a short still spell soon after waking as the tail of the night', () => {
    const rows = rowsFor({ wake: 7, nap: { hour: 8.25, minutes: 40, hr: 56 } }, 14)
    const night = detectNight(rows, DAY, LATER)!
    expect(minutesOff(night.session.end, at(DAY, 7))).toBeLessThanOrEqual(5)
    expect(detectNaps(rows, DAY, [night.session])).toEqual([])
  })

  it('does not report a nap that has no data after it yet', () => {
    const { startMs, stretches } = planDay(DAY, { nap: { hour: 14, minutes: 45, hr: 58 } })
    const rows = synthMinutes(startMs, stretches).filter((r) => r.t < at(DAY, 14, 50))
    const night = detectNight(rows, DAY, at(DAY, 14, 50))!
    expect(detectNaps(rows, DAY, [night.session])).toEqual([])
  })
})

describe('manualSleep', () => {
  it('measures the vitals over the times the person set', () => {
    const rows = rowsFor({})
    const start = at(DAY, 23, 30, -1)
    const end = at(DAY, 6, 30)
    const found = manualSleep(rows, DAY, start, end)!
    expect(found.session).toMatchObject({ method: 'manual', start, end, inBedMin: 420, isNap: false, restingHr: 52 })
    expect(found.session.asleepMin).toBeGreaterThanOrEqual(415)
    expect(manualSleep(rows, DAY, end, start)).toBeNull()
    expect(manualSleep(rows, DAY, Number.NaN, end)).toBeNull()
  })

  it('counts the whole span as asleep when there is nothing to judge it by', () => {
    const found = manualSleep([], DAY, at(DAY, 23, 0, -1), at(DAY, 7))!
    expect(found.session).toMatchObject({ inBedMin: 480, asleepMin: 480, efficiency: 1, awakenings: 0 })
    expect(found.session.restingHr).toBeUndefined()
  })
})

describe('robustness', () => {
  it('never returns NaN or Infinity for random and broken rows', () => {
    const rand = seeded(2024)
    const junk = [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1e9]
    for (let round = 0; round < 40; round++) {
      const start = at(DAY, 18, 0, -1)
      const rows: HrMinute[] = []
      for (let i = 0; i < 1200; i++) {
        if (rand() < 0.1) continue
        const v = (ok: number) => (rand() < 0.03 ? (junk[Math.floor(rand() * junk.length)] ?? 0) : ok)
        const asleep = i > 250 + round * 5 && i < 700
        rows.push({
          t: start + i * MINUTE_MS,
          hr: v(asleep ? 52 + 3 * gauss(rand) : 60 + 40 * rand()),
          hrMin: 50,
          hrMax: 90,
          n: v(Math.floor(rand() * 61)),
          rrN: v(Math.floor(rand() * 70)),
          rrSsd: v(rand() * 200000),
          rrSsdN: v(Math.floor(rand() * 70)),
          rrMean: v(700 + rand() * 500),
          motion: v(rand() < 0.2 ? -1 : asleep ? rand() * 12 : rand() * 200),
          src: 'history',
        })
      }
      const night = detectNight(rows, DAY, LATER)
      const found = [...(night ? [night] : []), ...detectNaps(rows, DAY, night ? [night.session] : []), ...[manualSleep(rows, DAY, start, start + 500 * MINUTE_MS)].filter((x) => x !== null)]
      for (const f of found) {
        expect(allFinite(f), JSON.stringify(f)).toBe(true)
        expect(f.session.efficiency).toBeGreaterThanOrEqual(0)
        expect(f.session.efficiency).toBeLessThanOrEqual(1)
        expect(f.session.asleepMin).toBeLessThanOrEqual(f.session.inBedMin)
        expect(f.session.end).toBeGreaterThan(f.session.start)
      }
    }
  })
})
