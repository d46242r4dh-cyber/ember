import { describe, expect, it } from 'vitest'
import { addDays } from '../dates'
import type { ISODate } from '../types'
import { BASELINE_ALPHA, baselineBefore, baselineStage, foldNight, isValidNight, restingHrForLoad, typicalRange, type Baseline, type NightVitals } from './baselines'
import { baselineLabel, EXPLANATIONS, explain, rangeStatus, recoveryStatus, sleepCaveat, sleepStatus, strainStatus, type HealthMetric } from './explain'
import { recoveryScore } from './recovery'
import { sleepConsistency, sleepNeedFor, sleepPerformance, strainSleepMin, SLEEP_NEED_BASELINE_MIN } from './sleepscore'
import { at, seeded } from './testkit'

const DAY: ISODate = '2026-06-20'
const night = (back: number, over: Partial<NightVitals> = {}): NightVitals => ({ date: addDays(DAY, -back), hrvMs: 50, restingHr: 55, asleepMin: 450, ...over })
/** A baseline of `n` identical nights at HRV 50 ms and resting heart rate 55. */
const steady = (n: number, over: Partial<NightVitals> = {}): Baseline | undefined => baselineBefore(Array.from({ length: n }, (_, i) => night(i + 1, over)), DAY)

describe('baselines', () => {
  it('weights a new night by 1 - 0.5^(1/7) = 0.0943', () => {
    expect(BASELINE_ALPHA).toBeCloseTo(0.0943, 4)
  })

  it('is seeded by the first valid night and moves halfway in seven nights', () => {
    let b = foldNight(undefined, night(30))
    expect(b).toMatchObject({ nights: 1, restingHr: 55, respRate: 15, respNights: 0 })
    expect(b?.lnHrv).toBeCloseTo(Math.log(50), 9)
    for (let i = 0; i < 7; i++) b = foldNight(b, night(29 - i, { restingHr: 65, hrvMs: 100 }))
    expect(b?.restingHr).toBeCloseTo(60, 6)
    expect(b?.lnHrv).toBeCloseTo((Math.log(50) + Math.log(100)) / 2, 6)
    expect(b?.nights).toBe(8)
  })

  it('ignores nights without HRV or resting heart rate, with implausible values, or under two hours of sleep', () => {
    const b = steady(5)
    expect(isValidNight(night(0))).toBe(true)
    for (const bad of [{ hrvMs: undefined }, { restingHr: undefined }, { asleepMin: 119 }, { asleepMin: undefined }, { hrvMs: 400 }, { hrvMs: 2 }, { restingHr: 20 }, { hrvMs: Number.NaN }]) {
      expect(isValidNight(night(0, bad))).toBe(false)
      expect(foldNight(b, night(0, bad))).toBe(b)
    }
  })

  it('scores tonight against the nights before it, never including tonight', () => {
    const history = [night(2), night(1), night(0, { hrvMs: 10, restingHr: 90 })]
    expect(baselineBefore(history, DAY)).toMatchObject({ nights: 2, restingHr: 55, lastDate: addDays(DAY, -1) })
    expect(baselineBefore([], DAY)).toBeUndefined()
  })

  it('replaces the breathing-rate seed with the first measured value', () => {
    const b = foldNight(foldNight(undefined, night(3)), night(2, { respRate: 13.5 }))
    expect(b).toMatchObject({ respRate: 13.5, respNights: 1 })
  })

  it('labels the baseline calibrating, provisional, trusted or stale', () => {
    expect(baselineStage(undefined, DAY)).toBe('calibrating')
    expect(baselineStage(steady(2), DAY)).toBe('calibrating')
    expect(baselineStage(steady(3), DAY)).toBe('provisional')
    expect(baselineStage(steady(13), DAY)).toBe('provisional')
    expect(baselineStage(steady(14), DAY)).toBe('trusted')
    expect(baselineStage(steady(14), addDays(DAY, 13))).toBe('trusted')
    expect(baselineStage(steady(14), addDays(DAY, 14))).toBe('stale')
  })

  it('uses the median of the last 14 resting heart rates for load, and 60 before the first night', () => {
    expect(restingHrForLoad([], DAY)).toBe(60)
    const history = Array.from({ length: 20 }, (_, i) => night(i, { restingHr: i < 14 ? 50 + (i % 3) : 80 }))
    expect(restingHrForLoad(history, DAY)).toBe(51)
    // Nights after the day in question do not count.
    expect(restingHrForLoad([night(0, { restingHr: 48 })], addDays(DAY, -1))).toBe(60)
  })

  it('gives a typical range from 3 nights with a bounded spread', () => {
    expect(typicalRange([55, 56], 'restingHr')).toBeUndefined()
    // Below five values the default spread applies: 3 bpm, or a log ratio of 0.15.
    expect(typicalRange([55, 55, 55], 'restingHr')).toEqual({ usual: 55, low: 52, high: 58, nights: 3 })
    const hrv = typicalRange([50, 50, 50], 'hrv')
    expect(hrv?.low).toBeCloseTo(50 * Math.exp(-0.15), 1)
    // A very quiet stretch cannot make the band tighter than 2 bpm.
    expect(typicalRange(Array(10).fill(55), 'restingHr')).toMatchObject({ low: 53, high: 57 })
    // A wild one cannot make it wider than 6.
    expect(typicalRange([40, 70, 45, 75, 50, 80, 42, 68], 'restingHr')).toMatchObject({ nights: 8 })
    const wide = typicalRange([40, 70, 45, 75, 50, 80, 42, 68], 'restingHr')
    expect((wide?.high ?? 0) - (wide?.low ?? 0)).toBeCloseTo(12, 6)
  })
})

describe('recoveryScore', () => {
  const onBaseline = { hrvMs: 50, restingHr: 55, asleepMin: 450 }

  it('reproduces the anchors of the formula: 73 at 100 % sleep and 50 at 60 % with every vital on baseline', () => {
    expect(recoveryScore({ ...onBaseline, sleepPerformance: 100 }, steady(20), DAY).score).toBe(73)
    expect(recoveryScore({ ...onBaseline, sleepPerformance: 60 }, steady(20), DAY).score).toBe(50)
    // Sleep performance counts up to 100 and no further.
    expect(recoveryScore({ ...onBaseline, sleepPerformance: 140 }, steady(20), DAY).score).toBe(73)
  })

  it('moves the right way for each input', () => {
    const base = recoveryScore({ ...onBaseline, sleepPerformance: 80 }, steady(20), DAY).score ?? 0
    const s = (over: object) => recoveryScore({ ...onBaseline, sleepPerformance: 80, ...over }, steady(20), DAY).score ?? 0
    expect(s({ hrvMs: 60 })).toBeGreaterThan(base)
    expect(s({ hrvMs: 40 })).toBeLessThan(base)
    expect(s({ restingHr: 62 })).toBeLessThan(base)
    expect(s({ restingHr: 50 })).toBeGreaterThan(base)
    // A 20 % drop in HRV alone costs about 0.7 in z, roughly 17 points mid-scale.
    const drop = recoveryScore({ ...onBaseline, hrvMs: 40, sleepPerformance: 60 }, steady(20), DAY)
    expect(drop.parts?.hrv).toBeCloseTo(3.188 * Math.log(0.8), 6)
    expect(50 - (drop.score ?? 0)).toBeGreaterThanOrEqual(15)
    expect(50 - (drop.score ?? 0)).toBeLessThanOrEqual(19)
  })

  it('gives no score until three earlier valid nights exist: the first score comes on the fourth', () => {
    for (const n of [0, 1, 2]) {
      const r = recoveryScore({ ...onBaseline, sleepPerformance: 90 }, steady(n), DAY)
      expect(r.score).toBeUndefined()
      expect(r.state).toBe('calibrating')
      expect(r.note).toBe(`Recovery calibrating (${n} of 3 nights).`)
    }
    const fourth = recoveryScore({ ...onBaseline, sleepPerformance: 90 }, steady(3), DAY)
    expect(fourth.score).toBeGreaterThan(0)
    expect(fourth.state).toBe('provisional')
    expect(recoveryScore({ ...onBaseline, sleepPerformance: 90 }, steady(14), DAY).state).toBe('ok')
    expect(recoveryScore({ ...onBaseline, sleepPerformance: 90 }, steady(14), addDays(DAY, 20)).state).toBe('stale')
  })

  it('gives no score when HRV or resting heart rate is missing or the sleep was under two hours', () => {
    const b = steady(20)
    expect(recoveryScore({ restingHr: 55, asleepMin: 450, sleepPerformance: 90 }, b, DAY)).toMatchObject({ state: 'insufficient_data' })
    expect(recoveryScore({ hrvMs: 50, asleepMin: 450, sleepPerformance: 90 }, b, DAY).score).toBeUndefined()
    expect(recoveryScore({ hrvMs: 50, restingHr: 55, asleepMin: 100, sleepPerformance: 90 }, b, DAY).score).toBeUndefined()
    expect(recoveryScore({ hrvMs: Number.NaN, restingHr: 55, asleepMin: 450 }, b, DAY).score).toBeUndefined()
    expect(recoveryScore({ hrvMs: 50, restingHr: 300, asleepMin: 450 }, b, DAY).score).toBeUndefined()
  })

  it('treats a missing breathing rate as a zero term and uses it when a baseline exists', () => {
    const plain = recoveryScore({ ...onBaseline, sleepPerformance: 80 }, steady(20), DAY)
    expect(plain.parts?.resp).toBe(0)
    // No measured breathing baseline yet: still zero, not a comparison with the 15 seed.
    expect(recoveryScore({ ...onBaseline, respRate: 18, sleepPerformance: 80 }, steady(20), DAY).score).toBe(plain.score)
    const withResp = steady(20, { respRate: 14 })
    const raised = recoveryScore({ ...onBaseline, respRate: 16, sleepPerformance: 80 }, withResp, DAY)
    expect(raised.parts?.resp).toBeCloseTo(-0.154, 6)
    expect(raised.score).toBeLessThan(plain.score ?? 0)
  })

  it('falls back to 85 % sleep and says so when sleep performance is unknown', () => {
    const r = recoveryScore(onBaseline, steady(20), DAY)
    expect(r.sleepIncluded).toBe(false)
    expect(r.note).toContain('Sleep not included.')
    expect(r.score).toBe(recoveryScore({ ...onBaseline, sleepPerformance: 85 }, steady(20), DAY).score)
  })

  it('stays within 1-99 and finite for any input', () => {
    const rand = seeded(77)
    const junk = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0, 1e9]
    const v = (ok: number) => (rand() < 0.15 ? (junk[Math.floor(rand() * junk.length)] ?? 0) : ok)
    for (let i = 0; i < 2000; i++) {
      const history = Array.from({ length: Math.floor(rand() * 25) }, (_, k) => night(k + 1, { hrvMs: v(20 + rand() * 100), restingHr: v(40 + rand() * 40), respRate: v(10 + rand() * 10), asleepMin: v(rand() * 600) }))
      const b = baselineBefore(history, DAY)
      if (b) expect([b.lnHrv, b.restingHr, b.respRate, b.nights].every(Number.isFinite)).toBe(true)
      const r = recoveryScore({ hrvMs: v(5 + rand() * 245), restingHr: v(30 + rand() * 90), respRate: v(4 + rand() * 36), sleepPerformance: v(rand() * 100), asleepMin: v(rand() * 600) }, b, DAY)
      if (r.score !== undefined) {
        expect(Number.isInteger(r.score)).toBe(true)
        expect(r.score).toBeGreaterThanOrEqual(1)
        expect(r.score).toBeLessThanOrEqual(99)
        expect(Object.values(r.parts ?? {}).every(Number.isFinite)).toBe(true)
      }
      expect(Number.isFinite(restingHrForLoad(history, DAY))).toBe(true)
    }
    expect(recoveryScore({ hrvMs: 250, restingHr: 30, sleepPerformance: 100, asleepMin: 600 }, steady(20, { hrvMs: 5, restingHr: 120 }), DAY).score).toBe(99)
    expect(recoveryScore({ hrvMs: 5, restingHr: 120, sleepPerformance: 0, asleepMin: 600 }, steady(20, { hrvMs: 250, restingHr: 30 }), DAY).score).toBe(1)
  })
})

describe('sleep need and performance', () => {
  it('adds about 5, 24 and 48 minutes after strain 6, 13 and 17', () => {
    expect(strainSleepMin(6)).toBeCloseTo(5.5, 0)
    expect(strainSleepMin(13)).toBeCloseTo(23.7, 0)
    expect(strainSleepMin(17)).toBeCloseTo(47.9, 0)
    expect(strainSleepMin(undefined)).toBe(0)
    expect(strainSleepMin(Number.NaN)).toBe(0)
  })

  it('starts from the default need and carries unmet need forward with decay', () => {
    expect(sleepNeedFor([], DAY)).toEqual({ needMin: SLEEP_NEED_BASELINE_MIN, baselineMin: 471, debtMin: 0, strainMin: 0, napCreditMin: 0 })
    // 100 minutes short last night: debt 0.296 x 100 = 29.6, need 471 + 0.946 x 29.6 = 499.
    const short = sleepNeedFor([{ date: addDays(DAY, -1), asleepMin: 371 }], DAY)
    expect(short.debtMin).toBe(30)
    expect(short.needMin).toBe(499)
    // The same shortfall two nights ago counts 0.375 times as much (last night met its raised need of 499).
    expect(sleepNeedFor([{ date: addDays(DAY, -2), asleepMin: 371 }, { date: addDays(DAY, -1), asleepMin: 499 }], DAY).debtMin).toBe(11)
    // A nap pays into the debt and lowers tonight's need; a hard day raises it.
    const napped = sleepNeedFor([{ date: addDays(DAY, -1), asleepMin: 471, napMin: 60, strain: 13 }], DAY)
    expect(napped.napCreditMin).toBe(51)
    expect(napped.strainMin).toBe(24)
    expect(napped.needMin).toBe(Math.round(471 + strainSleepMin(13) - 0.844 * 60))
    // Never below four hours.
    expect(sleepNeedFor([{ date: addDays(DAY, -1), asleepMin: 471, napMin: 600 }], DAY).needMin).toBe(240)
  })

  it('scores sleep as hours against need until four nights allow the consistency term', () => {
    expect(sleepPerformance(400, 471, 0.95)).toBe(85)
    expect(sleepPerformance(600, 471, 0.95)).toBe(100)
    // 100 - 0.456 x 0 - 0.584 x 10 - 0.271 x 20 = 88.74
    expect(sleepPerformance(480, 471, 0.9, 80)).toBe(89)
    expect(sleepPerformance(0, 471, 0, 0)).toBe(0)
    expect(sleepPerformance(Number.NaN, 471, 0.9)).toBeUndefined()
    expect(sleepPerformance(400, 0, 0.9)).toBeUndefined()
  })

  it('measures consistency over four consecutive nights on the local clock', () => {
    const same = [0, 1, 2, 3].map((back) => ({ date: addDays(DAY, -back), start: at(addDays(DAY, -back), 23, 0, -1), end: at(addDays(DAY, -back), 7) }))
    // Identical nights agree on every slot: 6.334 + 0.811 x 100 = 87.
    expect(sleepConsistency(same, DAY)).toBe(87)
    expect(sleepConsistency(same.slice(0, 3), DAY)).toBeUndefined()
    const shifted = same.map((n, i) => (i === 0 ? { ...n, start: at(DAY, 2), end: at(DAY, 10) } : n))
    const c = sleepConsistency(shifted, DAY) ?? 0
    // Six of 24 hours disagree: 6.334 + 0.811 x 75 = 67.
    expect(c).toBe(67)
  })
})

describe('sleep maths robustness', () => {
  it('never returns NaN or Infinity', () => {
    const rand = seeded(31)
    const junk = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -50, 0, 1e9]
    const v = (ok: number) => (rand() < 0.2 ? (junk[Math.floor(rand() * junk.length)] ?? 0) : ok)
    for (let i = 0; i < 500; i++) {
      const days = Array.from({ length: 12 }, (_, k) => ({ date: addDays(DAY, -k), asleepMin: v(rand() * 600), napMin: v(rand() * 90), strain: v(rand() * 21) }))
      const need = sleepNeedFor(days, DAY, v(471))
      expect(Object.values(need).every(Number.isFinite), JSON.stringify(need)).toBe(true)
      expect(need.needMin).toBeGreaterThanOrEqual(240)
      expect(need.needMin).toBeLessThanOrEqual(1500)
      const nights = [0, 1, 2, 3].map((back) => ({ date: addDays(DAY, -back), start: v(at(addDays(DAY, -back), 23, 0, -1)), end: v(at(addDays(DAY, -back), 7)) }))
      const c = sleepConsistency(nights, DAY)
      if (c !== undefined) expect(c >= 0 && c <= 100).toBe(true)
      const p = sleepPerformance(v(rand() * 600), v(need.needMin), v(rand()), c)
      if (p !== undefined) expect(p >= 0 && p <= 100).toBe(true)
    }
  })
})

describe('explanations and status helpers', () => {
  const metrics: HealthMetric[] = ['sleep', 'restingHr', 'hrv', 'respRate', 'strain', 'recovery', 'activeKcal']
  const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=[A-Z])/).length

  it('explains every metric in two sentences with a one-sentence caveat', () => {
    for (const m of metrics) {
      const e = explain(m)
      expect(e).toBe(EXPLANATIONS[m])
      expect(sentences(e.what), `${m}: ${e.what}`).toBe(2)
      expect(sentences(e.caveat), `${m}: ${e.caveat}`).toBe(1)
      expect(e.evidence.length).toBeGreaterThan(40)
      expect(e.title.length).toBeGreaterThan(0)
    }
  })

  it('says where the evidence is weak', () => {
    expect(explain('hrv').evidence).toMatch(/^Weak\./)
    expect(explain('hrv').evidence).toMatch(/too noisy/)
    expect(explain('hrv').caveat).toMatch(/not with other devices/)
    expect(explain('sleep').evidence).toMatch(/not against this band/)
    expect(explain('sleep').evidence).toMatch(/Naps .* unvalidated/)
    expect(explain('sleep').caveat).toMatch(/Lying still awake counts as sleep|lying still awake counts as sleep/)
    expect(explain('strain').caveat).toMatch(/under-counts strength training/)
    expect(explain('strain').evidence).toMatch(/agreement with WHOOP/)
    expect(explain('recovery').caveat).toMatch(/about 8 points/)
    expect(explain('recovery').evidence).toMatch(/not medical advice/)
    expect(explain('respRate').evidence).toMatch(/does not compute it yet/)
    expect(explain('activeKcal').evidence).toMatch(/single person/)
    expect(sleepCaveat({ method: 'hr-only', isNap: false })).toMatch(/Rough estimate from heart rate alone/)
    expect(sleepCaveat({ method: 'motion+hr', isNap: true })).toMatch(/Possible nap/)
    expect(sleepCaveat({ method: 'motion+hr', isNap: false })).toBe(explain('sleep').caveat)
  })

  it('bands recovery at 67 and 34', () => {
    expect(recoveryStatus(99)?.status).toBe('ready')
    expect(recoveryStatus(67)).toMatchObject({ status: 'ready', label: 'Ready' })
    expect(recoveryStatus(66)).toMatchObject({ status: 'moderate', label: 'Moderate' })
    expect(recoveryStatus(34)?.status).toBe('moderate')
    expect(recoveryStatus(33)).toMatchObject({ status: 'run-down', label: 'Run-down' })
    expect(recoveryStatus(1)?.status).toBe('run-down')
    expect(recoveryStatus(undefined)).toBeUndefined()
    expect(recoveryStatus(Number.NaN)).toBeUndefined()
  })

  it('labels strain, sleep, ranges and the baseline', () => {
    expect(strainStatus(9.9)?.status).toBe('light')
    expect(strainStatus(14)?.label).toBe('High')
    expect(strainStatus(undefined)).toBeUndefined()
    expect([85, 84, 70, 69].map((s) => sleepStatus(s)?.status)).toEqual(['optimal', 'sufficient', 'sufficient', 'poor'])
    const range = { usual: 55, low: 52, high: 58, nights: 10 }
    expect(rangeStatus(50, range)?.status).toBe('below')
    expect(rangeStatus(55, range)?.status).toBe('usual')
    expect(rangeStatus(60, range)?.status).toBe('above')
    expect(rangeStatus(60, undefined)).toBeUndefined()
    expect(baselineLabel('calibrating', 2)).toBe('Calibrating (2 of 3 nights)')
    expect(baselineLabel('trusted', 20)).toBe('Personal baseline')
  })
})
