import { describe, expect, it } from 'vitest'
import { MINUTE_MS } from '@/lib/dates'
import type { HrMinute, Workout } from '@/lib/types'
import { addBandHeartRate, bandHeartRate, needsBandHeartRate } from './band'

const START = new Date(2026, 11, 18, 19, 0).getTime()
const END = START + 60 * MINUTE_MS

/** A minute row at `minute` minutes after START. */
function row(minute: number, hr: number, extra: Partial<HrMinute> = {}): HrMinute {
  return { t: START + minute * MINUTE_MS, hr, hrMin: hr - 10, hrMax: hr + 12, n: 60, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: -1, src: 'history', ...extra }
}

const rows = (from: number, to: number, hr: (minute: number) => number): HrMinute[] => Array.from({ length: to - from }, (_, i) => row(from + i, hr(from + i)))

describe('bandHeartRate', () => {
  it('averages hr and takes the highest hrMax over the minutes inside the window', () => {
    // Minutes 0-39 at 140 bpm, minutes 40-59 at 170: mean (40 x 140 + 20 x 170) / 60 = 150; highest hrMax 170 + 12.
    const list = rows(0, 60, (m) => (m < 40 ? 140 : 170))
    expect(bandHeartRate(list, START, END)).toEqual({ avgHr: 150, maxHr: 182, minutes: 60 })
  })

  it('leaves out minutes outside the window and minutes worn for under 10 seconds', () => {
    const list = [
      ...rows(0, 40, () => 150),
      row(-1, 60), // the minute before the start
      row(60, 60), // the minute the session ended
      row(41, 199, { n: 9, hrMax: 220 }), // a few seconds of a loose strap
      row(42, 0, { n: 0, hrMax: 0 }), // off the wrist
    ]
    expect(bandHeartRate(list, START, END)).toEqual({ avgHr: 150, maxHr: 162, minutes: 40 })
  })

  it('needs rows for at least half of the session', () => {
    expect(bandHeartRate(rows(0, 29, () => 150), START, END)).toBeNull()
    expect(bandHeartRate(rows(0, 30, () => 150), START, END)).toEqual({ avgHr: 150, maxHr: 162, minutes: 30 })
    expect(bandHeartRate([], START, END)).toBeNull()
    expect(bandHeartRate(undefined, START, END)).toBeNull()
  })

  it('rounds to whole beats and never reports a maximum under the average', () => {
    const list = [...rows(0, 30, () => 141), row(30, 142, { hrMax: 0 })]
    const result = bandHeartRate(list, START, START + 31 * MINUTE_MS)
    expect(result?.avgHr).toBe(141)
    expect(result?.maxHr).toBe(153)
    expect(bandHeartRate(rows(0, 30, () => 150).map((r) => ({ ...r, hrMax: Number.NaN })), START, START + 30 * MINUTE_MS)?.maxHr).toBe(150)
  })

  it('returns null for a window that is empty, reversed or not a number', () => {
    const list = rows(0, 60, () => 150)
    expect(bandHeartRate(list, END, START)).toBeNull()
    expect(bandHeartRate(list, START, START)).toBeNull()
    expect(bandHeartRate(list, Number.NaN, END)).toBeNull()
  })
})

describe('adding the band to a finished workout', () => {
  const finished: Workout = { id: 'w', date: '2026-12-18', startedAt: START, endedAt: END, title: 'Hockey game', exercises: [], kcal: 800, createdAt: START, updatedAt: END }

  it('only adds to finished workouts without a heart rate', () => {
    expect(needsBandHeartRate(finished)).toBe(true)
    expect(needsBandHeartRate({ ...finished, endedAt: undefined })).toBe(false)
    expect(needsBandHeartRate({ ...finished, avgHr: 120 })).toBe(false)
  })

  it('stores the heart rate and the new estimate', () => {
    expect(addBandHeartRate(finished, { avgHr: 150.4, maxHr: 182 }, 845.6)).toEqual({ ...finished, avgHr: 150, maxHr: 182, kcal: 846 })
  })

  it('keeps the stored estimate when there is no new one', () => {
    expect(addBandHeartRate(finished, { avgHr: 150, maxHr: 182 }, 0).kcal).toBe(800)
    expect(addBandHeartRate(finished, { avgHr: 150, maxHr: Number.NaN }, Number.NaN)).toMatchObject({ avgHr: 150, maxHr: 150, kcal: 800 })
  })

  it('returns the same object, so nothing is written, for a workout in progress, one with a heart rate, or a second time', () => {
    const live = { ...finished, endedAt: undefined }
    expect(addBandHeartRate(live, { avgHr: 150, maxHr: 182 }, 900)).toBe(live)
    const measured = { ...finished, avgHr: 120, maxHr: 160 }
    expect(addBandHeartRate(measured, { avgHr: 150, maxHr: 182 }, 900)).toBe(measured)
    const once = addBandHeartRate(finished, { avgHr: 150, maxHr: 182 }, 900)
    expect(addBandHeartRate(once, { avgHr: 155, maxHr: 190 }, 950)).toBe(once)
    expect(addBandHeartRate(finished, { avgHr: 0, maxHr: 0 }, 900)).toBe(finished)
  })
})
