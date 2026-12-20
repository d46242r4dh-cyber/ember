import { describe, expect, it } from 'vitest'
import { MINUTE_MS } from '../dates'
import type { HrMinute } from '../types'
import { STAGES, STAGE_TRANSITIONS, estimateStages, viterbi, type SleepStage, type WakeSpan } from './stages'
import { gauss, seeded } from './testkit'

/** How each stage looks in minute rows: heart rate against the night's drifting baseline, spread within the minute, RMSSD and movement. */
const LOOK: Record<SleepStage, { hr: number; noise: number; range: number; rmssd: number; motion: number }> = {
  deep: { hr: -3, noise: 0.4, range: 2, rmssd: 72, motion: 3 },
  light: { hr: 0, noise: 0.9, range: 4, rmssd: 50, motion: 6 },
  rem: { hr: 4, noise: 2.5, range: 9, rmssd: 30, motion: 4 },
  awake: { hr: 13, noise: 3, range: 14, rmssd: 25, motion: 80 },
}

/** Four sleep cycles of about 90 minutes: deep early, REM growing late, one awakening. */
const PLAN: readonly [SleepStage, number][] = [
  ['awake', 10],
  ['light', 20],
  ['deep', 40],
  ['light', 20],
  ['rem', 12],
  ['light', 20],
  ['deep', 30],
  ['light', 25],
  ['rem', 18],
  ['awake', 8],
  ['light', 30],
  ['deep', 12],
  ['light', 25],
  ['rem', 25],
  ['light', 35],
  ['rem', 32],
  ['light', 15],
  ['awake', 10],
]

const START = new Date(2026, 11, 18, 23, 0).getTime()

interface Night {
  rows: HrMinute[]
  truth: SleepStage[]
  wake: WakeSpan[]
  session: { start: number; end: number }
}

function night(options: { seed?: number; withRr?: boolean; dropHr?: number } = {}): Night {
  const rand = seeded(options.seed ?? 7)
  const truth = PLAN.flatMap(([stage, minutes]) => new Array<SleepStage>(minutes).fill(stage))
  const rows: HrMinute[] = truth.map((stage, i) => {
    const look = LOOK[stage]
    // The night's own slow fall in heart rate, 56 down to 49 bpm, which must not be read as deep sleep.
    const base = 56 - (7 * i) / truth.length
    const hr = Math.round((base + look.hr + look.noise * gauss(rand)) * 10) / 10
    const rmssd = look.rmssd * (1 + 0.12 * gauss(rand))
    const beats = Math.round(hr)
    const diffs = options.withRr === false ? 0 : beats - 1
    const dropped = options.dropHr !== undefined && rand() < options.dropHr
    return {
      t: START + i * MINUTE_MS,
      hr: dropped ? 0 : hr,
      hrMin: dropped ? 0 : Math.round(hr - look.range / 2),
      hrMax: dropped ? 0 : Math.round(hr + look.range / 2),
      n: dropped ? 4 : 60,
      rrN: diffs > 0 ? beats : 0,
      rrSsd: diffs > 0 ? Math.round(rmssd * rmssd * diffs) : 0,
      rrSsdN: diffs,
      rrMean: beats > 0 ? 60000 / hr : 0,
      motion: Math.max(0.5, look.motion * (1 + 0.3 * gauss(rand))),
      src: 'history',
    }
  })
  const wake: WakeSpan[] = []
  truth.forEach((stage, i) => {
    const state = stage === 'awake' ? 'awake' : 'asleep'
    const last = wake[wake.length - 1]
    const t = START + i * MINUTE_MS
    if (last && last.state === state) last.end = t + MINUTE_MS
    else wake.push({ start: t, end: t + MINUTE_MS, state })
  })
  return { rows, truth, wake, session: { start: START, end: START + truth.length * MINUTE_MS } }
}

function stageAt(spans: readonly { start: number; end: number; stage: SleepStage }[], t: number): SleepStage | undefined {
  return spans.find((s) => s.start <= t && t < s.end)?.stage
}

describe('estimateStages', () => {
  it('recovers a textbook night: most minutes right, deep and REM found where they are', () => {
    const n = night()
    const result = estimateStages(n.rows, n.session, n.wake)
    expect(result).not.toBeNull()
    if (!result) return
    let right = 0
    const hit: Record<SleepStage, number> = { deep: 0, rem: 0, light: 0, awake: 0 }
    const all: Record<SleepStage, number> = { deep: 0, rem: 0, light: 0, awake: 0 }
    n.truth.forEach((stage, i) => {
      const got = stageAt(result.spans, START + i * MINUTE_MS)
      all[stage] += 1
      if (got === stage) {
        right += 1
        hit[stage] += 1
      }
    })
    expect(right / n.truth.length).toBeGreaterThan(0.75)
    expect(hit.deep / all.deep).toBeGreaterThan(0.6)
    expect(hit.rem / all.rem).toBeGreaterThan(0.6)
    expect(result.usedHrv).toBe(true)
  })

  it('keeps the awake minutes the detector found, and adds up to the night', () => {
    const n = night()
    const result = estimateStages(n.rows, n.session, n.wake)
    if (!result) throw new Error('no stages')
    const awake = n.truth.filter((s) => s === 'awake').length
    expect(result.minutes.awake).toBe(awake)
    expect(result.asleepMin).toBe(n.truth.length - awake)
    expect(result.minutes.deep + result.minutes.rem + result.minutes.light).toBe(result.asleepMin)
    // Spans run in order without overlapping.
    for (let i = 1; i < result.spans.length; i++) expect(result.spans[i]?.start).toBeGreaterThanOrEqual(result.spans[i - 1]?.end ?? 0)
    // Every minute the detector called awake is awake, and no other is.
    n.truth.forEach((stage, i) => {
      const got = stageAt(result.spans, START + i * MINUTE_MS)
      expect(got === 'awake').toBe(stage === 'awake')
    })
  })

  it('puts no REM in the first half hour after falling asleep', () => {
    const n = night({ seed: 11 })
    const result = estimateStages(n.rows, n.session, n.wake)
    if (!result) throw new Error('no stages')
    const onset = START + 10 * MINUTE_MS
    for (let t = onset; t < onset + 30 * MINUTE_MS; t += MINUTE_MS) expect(stageAt(result.spans, t)).not.toBe('rem')
  })

  it('gives typical shares on the textbook night', () => {
    const result = estimateStages(night().rows, night().session, night().wake)
    if (!result) throw new Error('no stages')
    const share = (s: SleepStage) => result.minutes[s] / result.asleepMin
    expect(share('deep')).toBeGreaterThan(0.1)
    expect(share('deep')).toBeLessThan(0.35)
    expect(share('rem')).toBeGreaterThan(0.12)
    expect(share('rem')).toBeLessThan(0.4)
    expect(share('light')).toBeGreaterThan(0.3)
  })

  it('still stages a night without beat intervals, from heart rate and movement', () => {
    const n = night({ withRr: false })
    const result = estimateStages(n.rows, n.session, n.wake)
    if (!result) throw new Error('no stages')
    expect(result.usedHrv).toBe(false)
    expect(result.minutes.deep).toBeGreaterThan(0)
    expect(result.minutes.rem).toBeGreaterThan(0)
  })

  it('is the same every time for the same night', () => {
    const n = night()
    expect(estimateStages(n.rows, n.session, n.wake)).toEqual(estimateStages(n.rows, n.session, n.wake))
  })

  it('gives nothing for a short sleep, a night mostly without heart rate, or no asleep minutes', () => {
    const n = night()
    expect(estimateStages(n.rows, { start: START, end: START + 100 * MINUTE_MS }, n.wake)).toBeNull()
    const sparse = night({ dropHr: 0.45 })
    expect(estimateStages(sparse.rows, sparse.session, sparse.wake)).toBeNull()
    expect(estimateStages(n.rows, n.session, [])).toBeNull()
    expect(estimateStages(n.rows, n.session, [{ start: START, end: n.session.end, state: 'awake' }])).toBeNull()
    expect(estimateStages([], { start: START, end: START - 1 }, n.wake)).toBeNull()
  })
})

describe('viterbi', () => {
  it('rows of the transition table add up to 1', () => {
    for (const row of STAGE_TRANSITIONS) expect(row.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9)
    expect(STAGE_TRANSITIONS).toHaveLength(STAGES.length)
  })

  it('smooths a one-minute blip inside a long run', () => {
    const light = [-2, -2, 0, -1e9]
    const blip = [0.5, -2, 0, -1e9]
    const path = viterbi([light, light, light, blip, light, light, light])
    expect(path.every((s) => s === 2)).toBe(true)
  })

  it('follows strong evidence', () => {
    const deep = [3, -3, 0, -1e9]
    const path = viterbi(new Array(20).fill(deep))
    expect(path.every((s) => s === 0)).toBe(true)
    expect(viterbi([])).toEqual([])
  })
})
