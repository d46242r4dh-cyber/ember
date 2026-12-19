import { describe, expect, it } from 'vitest'
import { MINUTE_MS } from '../dates'
import type { HrMinute } from '../types'
import { activeKcalFor, energyBody, isPartialDay, keytelKcalPerMin, loadWeight, strainBand, strainFor, strainFromLoad, workoutStrain, type EnergyBody } from './strain'
import { seeded, synthMinutes } from './testkit'
import { heartZones, reserveFraction, safeHrRange, timeInZones, zoneOf } from './zones'

const MAX = 190
const REST = 50
/** Heart rate at a share of this person's reserve. */
const hrAt = (share: number) => REST + share * (MAX - REST)
const T0 = 1_780_000_020_000

function flat(minutes: number, hr: number, start = T0): HrMinute[] {
  return synthMinutes(start, [{ minutes, hr, move: 'none' }]).map((r) => ({ ...r, hr }))
}

describe('heart-rate zones', () => {
  it('start at 50/60/70/80/90 % of heart-rate reserve', () => {
    const zones = heartZones(MAX, REST)
    expect(zones.map((z) => z.minHr)).toEqual([120, 134, 148, 162, 176])
    expect(zones.map((z) => z.maxHr)).toEqual([133, 147, 161, 175, 190])
    expect(zones.map((z) => z.cssVar)).toEqual(['--zone-1', '--zone-2', '--zone-3', '--zone-4', '--zone-5'])
    expect(zones.every((z) => z.name.length > 0 && z.feel.length > 0)).toBe(true)
  })

  it('assigns heart rates to zones', () => {
    expect(zoneOf(100, MAX, REST)).toBe(0)
    expect(zoneOf(120, MAX, REST)).toBe(1)
    expect(zoneOf(147, MAX, REST)).toBe(2)
    expect(zoneOf(148, MAX, REST)).toBe(3)
    expect(zoneOf(170, MAX, REST)).toBe(4)
    expect(zoneOf(200, MAX, REST)).toBe(5)
    expect(zoneOf(Number.NaN, MAX, REST)).toBe(0)
  })

  it('assumes a resting heart rate of 60 until one is known and survives nonsense inputs', () => {
    expect(heartZones(180)[0]?.minHr).toBe(120)
    expect(safeHrRange(Number.NaN, Number.NaN)).toEqual({ maxHr: 180, restingHr: 60 })
    expect(safeHrRange(40, 200)).toEqual({ maxHr: 120, restingHr: 100 })
    expect(Number.isFinite(reserveFraction(150, 150, 150))).toBe(true)
  })

  it('adds up time in zones from minute rows', () => {
    const rows = [...flat(30, hrAt(0.3)), ...flat(20, hrAt(0.55), T0 + 30 * MINUTE_MS), ...flat(10, hrAt(0.95), T0 + 50 * MINUTE_MS)]
    rows.push({ ...rows[0]!, t: T0 + 60 * MINUTE_MS, hr: 0, n: 0 })
    rows.push({ ...rows[0]!, t: T0 + 61 * MINUTE_MS, hr: hrAt(0.75), n: 30 })
    const time = timeInZones(rows, MAX, REST)
    expect(time.below).toBe(30)
    expect(time.zones).toEqual([20, 0, 0.5, 0, 10])
    expect(time.total).toBe(60.5)
  })
})

describe('strain', () => {
  it('weights each share of reserve as the fitted table says', () => {
    expect(loadWeight(0.1)).toBe(0)
    expect(loadWeight(0.2)).toBe(0)
    expect(loadWeight(0.3)).toBeCloseTo(0.1575, 6)
    expect(loadWeight(0.4)).toBeCloseTo(0.315, 6)
    expect(loadWeight(0.49)).toBeCloseTo(0.315, 6)
    expect(loadWeight(0.5)).toBe(1)
    expect(loadWeight(0.69)).toBe(1)
    expect(loadWeight(0.75)).toBe(1.693)
    expect(loadWeight(0.85)).toBe(4.92)
    expect(loadWeight(0.95)).toBe(10.827)
    expect(loadWeight(1.4)).toBe(10.827)
    expect(loadWeight(Number.NaN)).toBe(0)
  })

  it('maps load through the log curve with a soft cap and stays within 0-21', () => {
    expect(strainFromLoad(0)).toBe(0)
    expect(strainFromLoad(-5)).toBe(0)
    expect(strainFromLoad(Number.NaN)).toBe(0)
    // 4.279 x ln(1 + 101.58 / 6.959) = 11.755
    expect(strainFromLoad(60 * 1.693)).toBe(11.8)
    // Below the cap the plain log curve applies.
    expect(strainFromLoad(300)).toBe(Math.round(4.279 * Math.log(1 + 300 / 6.959) * 10) / 10)
    // 24 hours at maximum would be 33 on the plain curve; the cap holds it at 21.
    expect(strainFromLoad(1440 * 10.827)).toBe(21)
    expect(strainFromLoad(1e12)).toBe(21)
    let prev = 0
    for (let load = 0; load < 20000; load += 37) {
      const s = strainFromLoad(load)
      expect(s).toBeGreaterThanOrEqual(prev)
      expect(s).toBeLessThanOrEqual(21)
      prev = s
    }
  })

  it('lands an hour of steady running near 12, as WHOOP publishes', () => {
    const run = strainFor(flat(60, hrAt(0.75)), MAX, REST)
    expect(run.strain).toBe(11.8)
    expect(run.load).toBeCloseTo(101.58, 2)
    expect(run.wornMin).toBe(60)
    expect(run.readings).toBe(3600)
  })

  it('adds loads, not strain numbers, and ignores time without a heart rate', () => {
    const a = flat(40, hrAt(0.85))
    const b = flat(40, hrAt(0.6), T0 + 60 * MINUTE_MS)
    const off = flat(600, 0, T0 + 120 * MINUTE_MS).map((r) => ({ ...r, n: 0 }))
    const both = strainFor([...a, ...b, ...off], MAX, REST)
    expect(both.load).toBeCloseTo(strainFor(a, MAX, REST).load + strainFor(b, MAX, REST).load, 6)
    expect(both.strain).toBeLessThan(strainFor(a, MAX, REST).strain + strainFor(b, MAX, REST).strain)
    expect(both.wornMin).toBe(80)
    expect(strainFor([], MAX, REST)).toEqual({ strain: 0, load: 0, wornMin: 0, readings: 0 })
  })

  it('reads lower when the maximum heart rate is set too high', () => {
    // 165 bpm is zone 3 with a maximum of 206 but zone 4 with 190.
    const rows = flat(60, 165)
    expect(strainFor(rows, 206, REST).strain).toBeLessThan(strainFor(rows, 190, REST).strain)
  })

  it('gives a workout a strain only with 10 minutes and 600 readings', () => {
    const rows = flat(45, hrAt(0.85))
    const whole = workoutStrain(rows, T0, T0 + 45 * MINUTE_MS, MAX, REST)
    expect(whole?.strain).toBe(Math.round(4.279 * Math.log(1 + (45 * 4.92) / 6.959) * 10) / 10)
    expect(workoutStrain(rows, T0, T0 + 9 * MINUTE_MS, MAX, REST)).toBeUndefined()
    const thin = rows.slice(0, 15).map((r) => ({ ...r, n: 30 }))
    expect(workoutStrain(thin, T0, T0 + 15 * MINUTE_MS, MAX, REST)).toBeUndefined()
    expect(workoutStrain(rows, Number.NaN, T0, MAX, REST)).toBeUndefined()
  })

  it('names the bands and flags a partial day', () => {
    expect([4, 10, 13.9, 14, 18, 20.5].map(strainBand)).toEqual(['light', 'moderate', 'moderate', 'high', 'all-out', 'all-out'])
    expect(isPartialDay(1200, 1440)).toBe(true)
    expect(isPartialDay(1224, 1440)).toBe(false)
    expect(isPartialDay(10, 0)).toBe(true)
  })
})

describe('active energy', () => {
  const man: EnergyBody = { sex: 'male', weightKg: 80, heightCm: 180, ageYears: 36 }
  const woman: EnergyBody = { sex: 'female', weightKg: 62, heightCm: 168, ageYears: 30 }

  it('implements the Keytel 2005 equation for both sexes', () => {
    expect(keytelKcalPerMin(man, 150)).toBeCloseTo((-55.0969 + 0.6309 * 150 + 0.1988 * 80 + 0.2017 * 36) / 4.184, 9)
    expect(keytelKcalPerMin(woman, 150)).toBeCloseTo((-20.4022 + 0.4472 * 150 - 0.1263 * 62 + 0.074 * 30) / 4.184, 9)
  })

  it('counts only time at or above 35 % of reserve, net of the basal rate, scaled 0.612', () => {
    // Keytel 14.987 kcal/min, Mifflin-St Jeor 1750 kcal/day = 1.215 kcal/min: 0.612 x 13.771 x 60 = 505.7
    expect(activeKcalFor(flat(60, 150), man, 183, 52)).toBe(506)
    // 90 bpm is 29 % of reserve: nothing.
    expect(activeKcalFor(flat(600, 90), man, 183, 52)).toBe(0)
    // Off the wrist adds nothing; half-covered minutes add half.
    expect(activeKcalFor(flat(60, 150).map((r) => ({ ...r, n: 30 })), man, 183, 52)).toBe(253)
    expect(activeKcalFor(flat(60, 150), woman, 190, 55)).toBeGreaterThan(150)
  })

  it('gives no number without complete body data', () => {
    expect(activeKcalFor(flat(60, 150), undefined, 183, 52)).toBeUndefined()
    const now = new Date(2026, 5, 1).getTime()
    expect(energyBody(undefined, 80, now)).toBeUndefined()
    expect(energyBody({ sex: 'male', birthYear: 1990, heightCm: 180 }, Number.NaN, now)).toBeUndefined()
    expect(energyBody({ sex: 'male', birthYear: 1990, heightCm: 0 }, 80, now)).toBeUndefined()
    expect(energyBody({ sex: 'male', birthYear: 1990, heightCm: 180 }, 80, now)).toEqual(man)
    // Implausible but finite values are clamped rather than trusted.
    expect(energyBody({ sex: 'female', birthYear: 1990, heightCm: 900 }, 5, now)).toMatchObject({ weightKg: 25, heightCm: 250 })
  })
})

describe('robustness', () => {
  it('never returns NaN or Infinity', () => {
    const rand = seeded(5)
    const junk = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -40, 0, 1e9]
    const v = (ok: number) => (rand() < 0.15 ? (junk[Math.floor(rand() * junk.length)] ?? 0) : ok)
    const body: EnergyBody = { sex: 'female', weightKg: 60, heightCm: 165, ageYears: 40 }
    for (let round = 0; round < 200; round++) {
      const rows: HrMinute[] = Array.from({ length: 50 }, (_, i) => ({ t: T0 + i * MINUTE_MS, hr: v(40 + rand() * 160), hrMin: 0, hrMax: 0, n: v(rand() * 60), rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: -1, src: 'live' }))
      const maxHr = v(150 + rand() * 60)
      const rest = v(40 + rand() * 40)
      const s = strainFor(rows, maxHr, rest)
      const kcal = activeKcalFor(rows, body, maxHr, rest)
      const zones = timeInZones(rows, maxHr, rest)
      const numbers = [s.strain, s.load, s.wornMin, s.readings, kcal ?? 0, zones.below, zones.total, ...zones.zones, ...heartZones(maxHr, rest).flatMap((z) => [z.minHr, z.maxHr])]
      expect(numbers.every(Number.isFinite), JSON.stringify(numbers)).toBe(true)
      expect(s.strain).toBeGreaterThanOrEqual(0)
      expect(s.strain).toBeLessThanOrEqual(21)
      expect(kcal).toBeGreaterThanOrEqual(0)
    }
  })
})
