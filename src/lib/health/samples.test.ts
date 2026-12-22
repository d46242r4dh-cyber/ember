import { describe, expect, it } from 'vitest'
import type { BandSample, HrMinute } from '../types'
import { aggregateMinutes, cleanBeats, diffAutocorrelation, mergeMinute, normaliseSamples, rmssd, sameMinute, STEP_MAX_JUMP, stepsBetween, successiveDiffs } from './samples'
import { gauss, seeded, synthSamples } from './testkit'

const T0 = 1_780_000_020 // a whole minute, unix seconds

/** One sample per second with the given beat intervals, heart rate 60 unless said otherwise. */
function beats(rrPerSecond: number[][], hr = 60, start = T0): BandSample[] {
  return rrPerSecond.map((rr, i) => ({ ts: start + i, hr, rr }))
}

const finiteRow = (row: HrMinute) => Object.values(row).every((v) => typeof v === 'string' || Number.isFinite(v))

describe('cleanBeats', () => {
  it('keeps ordinary beats', () => {
    const out = cleanBeats(beats([[1000], [1010], [990], [1005]]))
    expect(out.map((b) => b.ok)).toEqual([true, true, true, true])
  })

  it('drops the 500 ms filler below 100 bpm but keeps a real 500 ms beat at 120 bpm', () => {
    expect(cleanBeats(beats([[1000], [500], [1000]], 60)).map((b) => b.ok)).toEqual([true, false, true])
    expect(cleanBeats(beats([[500], [500], [500, 500]], 120)).every((b) => b.ok)).toBe(true)
  })

  it('rejects intervals outside 300-2000 ms', () => {
    const out = cleanBeats(beats([[1000], [250], [1000], [2100], [1000]]))
    expect(out.map((b) => b.ok)).toEqual([true, false, true, false, true])
  })

  it('rejects a beat whose implied rate is more than 35 bpm from the heart rate', () => {
    // 1000 ms is 60 bpm; the band says 120.
    expect(cleanBeats(beats([[1000], [1000]], 120)).some((b) => b.ok)).toBe(false)
  })

  it('rejects an ectopic beat more than 20 % from the median of its neighbours', () => {
    const out = cleanBeats(beats([[1000], [1000], [1300], [1000], [1000]]))
    expect(out.map((b) => b.ok)).toEqual([true, true, false, true, true])
  })

  it('rejects beats from seconds without a heart rate', () => {
    expect(cleanBeats(beats([[1000], [1000]], 0)).some((b) => b.ok)).toBe(false)
  })
})

describe('successiveDiffs and rmssd', () => {
  it('never takes a difference across a rejected beat', () => {
    const cleaned = cleanBeats(beats([[1000], [1040], [1300], [1000], [1020]]))
    const diffs = successiveDiffs(cleaned)
    expect(diffs.map((d) => d.d)).toEqual([40, 20])
  })

  it('never takes a difference across a gap of 3 s or more', () => {
    const a = beats([[1000], [1010]])
    const b = beats([[1020], [1030]], 60, T0 + 5)
    expect(successiveDiffs(cleanBeats([...a, ...b])).map((d) => d.d)).toEqual([10, 10])
  })

  it('computes sqrt(mean(d^2))', () => {
    expect(rmssd([{ ts: 1, d: 30 }, { ts: 2, d: -40 }])).toBeCloseTo(Math.sqrt((900 + 1600) / 2), 9)
    expect(rmssd([])).toBeUndefined()
  })

  it('reports a strongly negative autocorrelation for pure timing noise and needs 30 differences', () => {
    const rand = seeded(7)
    // Constant true interval plus independent timing error on each beat edge.
    const edges = Array.from({ length: 400 }, () => 10 * gauss(rand))
    const rr = edges.slice(1).map((e, i) => 1000 + e - (edges[i] ?? 0))
    const diffs = rr.slice(1).map((v, i) => ({ ts: i, d: v - (rr[i] ?? 0) }))
    const r = diffAutocorrelation(diffs)
    expect(r).toBeLessThan(-0.5)
    expect(r).toBeGreaterThanOrEqual(-1)
    expect(diffAutocorrelation(diffs.slice(0, 29))).toBeUndefined()
  })
})

describe('normaliseSamples', () => {
  it('sorts, floors timestamps, uses each second once and zeroes unusable heart rates', () => {
    const out = normaliseSamples([
      { ts: T0 + 2, hr: 61, rr: [] },
      { ts: T0, hr: 60, rr: [1000] },
      { ts: T0, hr: 99, rr: [600] },
      { ts: T0 + 1.7, hr: Number.NaN, rr: [Number.NaN, -5, 990] },
      { ts: Number.NaN, hr: 60, rr: [] },
      { ts: T0 + 3, hr: 400, rr: [], accel: [Number.NaN, 0, 1] },
    ])
    expect(out.map((s) => s.ts)).toEqual([T0, T0 + 1, T0 + 2, T0 + 3])
    expect(out.map((s) => s.hr)).toEqual([60, 0, 61, 0])
    expect(out[1]?.rr).toEqual([990])
    expect(out[3]?.accel).toBeUndefined()
  })
})

describe('aggregateMinutes', () => {
  it('returns nothing for no samples', () => {
    expect(aggregateMinutes([], 'history')).toEqual([])
  })

  it('gives one row per minute that has a sample, keyed by the start of the minute in ms', () => {
    const samples: BandSample[] = [
      { ts: T0 + 5, hr: 60, rr: [] },
      { ts: T0 + 6, hr: 70, rr: [] },
      { ts: T0 + 185, hr: 80, rr: [] },
    ]
    const rows = aggregateMinutes(samples, 'live')
    expect(rows.map((r) => r.t)).toEqual([T0 * 1000, (T0 + 180) * 1000])
    expect(rows[0]).toMatchObject({ hr: 65, hrMin: 60, hrMax: 70, n: 2, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: -1, src: 'live' })
  })

  it('counts only on-wrist seconds and stores zeros for a minute off the wrist', () => {
    const off = Array.from({ length: 60 }, (_, i): BandSample => ({ ts: T0 + i, hr: 0, rr: [], accel: [0, 0, 1] }))
    const mixed = Array.from({ length: 60 }, (_, i): BandSample => ({ ts: T0 + 60 + i, hr: i < 20 ? 0 : 66, rr: [] }))
    const rows = aggregateMinutes([...off, ...mixed], 'history')
    expect(rows[0]).toMatchObject({ hr: 0, hrMin: 0, hrMax: 0, n: 0, motion: 0 })
    expect(rows[1]).toMatchObject({ hr: 66, n: 40 })
  })

  it('reports movement in milli-g and -1 when it is unknown', () => {
    const moving = Array.from({ length: 60 }, (_, i): BandSample => ({ ts: T0 + i, hr: 70, rr: [], accel: [i % 2 === 0 ? 0 : 0.03, 0, 1] }))
    const few = Array.from({ length: 60 }, (_, i): BandSample => ({ ts: T0 + 60 + i, hr: 70, rr: [], ...(i < 15 ? { accel: [0.01 * i, 0, 1] as [number, number, number] } : {}) }))
    const zeros = Array.from({ length: 60 }, (_, i): BandSample => ({ ts: T0 + 120 + i, hr: 70, rr: [], accel: [0, 0, 0] }))
    const rows = aggregateMinutes([...moving, ...few, ...zeros], 'history')
    expect(rows[0]?.motion).toBeCloseTo(30, 5)
    // Fewer than 20 values, and an all-zero vector, are unknown rather than still.
    expect(rows[1]?.motion).toBe(-1)
    expect(rows[2]?.motion).toBe(-1)
  })

  it('uses a record sent twice only once', () => {
    const night = synthSamples(T0 * 1000, [{ minutes: 3, hr: 55, move: 'still', rmssd: 40 }], 3)
    const once = aggregateMinutes(night, 'history')
    const twice = aggregateMinutes([...night, ...night], 'history')
    expect(twice).toEqual(once)
  })

  it('stores sums from which RMSSD pools exactly as from the beats themselves', () => {
    const night = synthSamples(T0 * 1000, [{ minutes: 10, hr: 54, move: 'still', rmssd: 45 }], 11)
    const rows = aggregateMinutes(night, 'history')
    const direct = rmssd(successiveDiffs(cleanBeats(night))) ?? 0
    const ssd = rows.reduce((s, r) => s + r.rrSsd, 0)
    const n = rows.reduce((s, r) => s + r.rrSsdN, 0)
    expect(rows).toHaveLength(10)
    expect(Math.sqrt(ssd / n)).toBeCloseTo(direct, 1)
    // The generator aims for 45 ms; the cleaner must not distort it.
    expect(direct).toBeGreaterThan(40)
    expect(direct).toBeLessThan(50)
    // Beats account for the elapsed time: coverage near 1.
    const beatMs = rows.reduce((s, r) => s + r.rrN * r.rrMean, 0)
    expect(beatMs / (600 * 1000)).toBeGreaterThan(0.95)
    expect(beatMs / (600 * 1000)).toBeLessThan(1.05)
  })

  it('never lets NaN or Infinity out, whatever comes in', () => {
    const rand = seeded(99)
    const junk = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1e12]
    const pick = (ok: number) => (rand() < 0.2 ? (junk[Math.floor(rand() * junk.length)] ?? 0) : ok)
    const samples: BandSample[] = Array.from({ length: 3000 }, (_, i) => {
      const s: BandSample = { ts: pick(T0 + Math.floor(rand() * 900)), hr: pick(40 + rand() * 120), rr: Array.from({ length: Math.floor(rand() * 4) }, () => pick(300 + rand() * 1200)) }
      if (i % 3 !== 0) s.accel = [pick(rand()), pick(rand()), pick(rand())]
      return s
    })
    const rows = aggregateMinutes(samples, 'history')
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(finiteRow(row), JSON.stringify(row)).toBe(true)
      expect(row.n).toBeLessThanOrEqual(60)
      expect(row.hrMin).toBeLessThanOrEqual(row.hrMax)
      expect(row.rrSsd).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('mergeMinute', () => {
  const row = (over: Partial<HrMinute>): HrMinute => ({ t: 0, hr: 60, hrMin: 58, hrMax: 62, n: 60, rrN: 60, rrSsd: 1000, rrSsdN: 59, rrMean: 1000, motion: 4, src: 'history', ...over })

  it('lets the row with more seconds win', () => {
    expect(mergeMinute(row({ n: 20, hr: 70 }), row({ n: 60, hr: 61, src: 'live' })).hr).toBe(61)
    expect(mergeMinute(row({ n: 60, hr: 61, src: 'live' }), row({ n: 20, hr: 70 })).hr).toBe(61)
  })

  it('prefers history on equal coverage, whichever comes first', () => {
    const live = row({ src: 'live', hr: 70 })
    const history = row({ src: 'history', hr: 61 })
    expect(mergeMinute(live, history).src).toBe('history')
    expect(mergeMinute(history, live).src).toBe('history')
  })

  it('keeps the movement of the other row when the winner has none', () => {
    const merged = mergeMinute(row({ n: 60, motion: -1, src: 'live' }), row({ n: 30, motion: 7 }))
    expect(merged).toMatchObject({ n: 60, src: 'live', motion: 7 })
  })

  it('is stable when the same row arrives again', () => {
    const a = row({ n: 60, motion: -1, src: 'live' })
    const once = mergeMinute(row({ n: 30, motion: 7 }), a)
    expect(sameMinute(mergeMinute(once, a), once)).toBe(true)
  })
})

describe('steps', () => {
  /** One sample per second from `start`, each with the given running count (null: the second has none). */
  const counted = (counts: (number | null)[], start = T0): BandSample[] => counts.map((c, i) => ({ ts: start + i, hr: 80, rr: [], ...(c === null ? {} : { stepCount: c }) }))
  const stepsOf = (samples: BandSample[]) => aggregateMinutes(samples, 'history').map((row) => row.steps)

  it('adds up what the running count rises by, not the count itself', () => {
    expect(stepsOf(counted([5000, 5000, 5002, 5004, 5004, 5017]))).toEqual([17])
    expect(stepsOf(counted([5000, 5000, 5000]))).toEqual([0])
  })

  it('counts on when the count wraps at 65536', () => {
    expect(stepsBetween(65_530, 10)).toBe(16)
    expect(stepsOf(counted([65_534, 65_535, 1, 2]))).toEqual([4])
  })

  it('takes a count that starts again, or jumps, for what it is', () => {
    expect(stepsBetween(4000, 0)).toBe(0)
    expect(stepsBetween(100, 100 + STEP_MAX_JUMP)).toBe(STEP_MAX_JUMP)
    expect(stepsBetween(100, 101 + STEP_MAX_JUMP)).toBe(0)
    expect(stepsOf(counted([4000, 4002, 0, 1, 3]))).toEqual([5])
  })

  it('books steps to the minute of the later second', () => {
    const samples = counted([10, 12], T0 + 59)
    expect(stepsOf(samples)).toEqual([0, 2])
  })

  it('does not compare across a gap or a second without a count', () => {
    expect(stepsOf([...counted([10, 12]), ...counted([30, 31], T0 + 20)])).toEqual([3])
    expect(stepsOf(counted([10, 12, null, 30, 31]))).toEqual([3])
  })

  it('says nothing about steps when the band sends no count, or an impossible one', () => {
    expect(aggregateMinutes(beats([[1000], [1000]]), 'live')[0]).not.toHaveProperty('steps')
    for (const bad of [-1, 65_536, 1.5, Number.NaN]) expect(aggregateMinutes(counted([bad, bad]), 'history')[0]).not.toHaveProperty('steps')
  })

  it('keeps the higher count when two rows of a minute meet, whichever wins', () => {
    const [full] = aggregateMinutes(counted(Array.from({ length: 60 }, (_, i) => 100 + i)), 'history') as [HrMinute]
    const [part] = aggregateMinutes(counted([140, 142]), 'history') as [HrMinute]
    const live: HrMinute = { ...full, src: 'live' }
    delete live.steps
    expect(full.steps).toBe(59)
    expect(mergeMinute(full, part).steps).toBe(59)
    expect(mergeMinute(part, full).steps).toBe(59)
    expect(mergeMinute(live, part)).toMatchObject({ src: 'live', steps: 2 })
    expect(mergeMinute(live, live)).not.toHaveProperty('steps')
    // No heart rate all minute: both rows cover 0 seconds and the later one wins.
    expect(mergeMinute({ ...full, n: 0 }, { ...part, n: 0 }).steps).toBe(59)
    expect(sameMinute(full, { ...full, steps: 60 })).toBe(false)
  })
})
