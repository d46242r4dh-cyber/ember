import { describe, expect, it } from 'vitest'
import type { ExerciseDef, SetEntry } from '@/lib/types'
import { lbToKg, round } from '@/lib/units'
import {
  BAR_KG,
  BAR_LB_KG,
  bestSet,
  estimate1RM,
  estimateHockeyKcal,
  estimateWorkoutKcal,
  exerciseVolumeKg,
  findRecords,
  isAssisted,
  keytelKcalPerMin,
  lastPerformance,
  estimateGolfKcal,
  GOLF_TRANSPORT_MET,
  golfMet,
  GOLF_IDS,
  golfHolesOf,
  isGolfTransport,
  MET_GOLF,
  MET_ICE_HOCKEY_GAME,
  MET_ICE_HOCKEY_PRACTICE,
  plateBreakdown,
  PLATES_KG,
  PLATES_LB_KG,
  progressionStep,
  setVolumeKg,
  standardPlates,
  suggestNext,
  warmupSets,
  weeklyTraining,
  workoutVolumeKg,
} from './strength'
import { exercise, set, workout } from './testing'

describe('estimate1RM', () => {
  it('uses Epley for 2 to 12 reps', () => {
    expect(estimate1RM(100, 5)).toBeCloseTo(116.667, 3)
    expect(estimate1RM(100, 2)).toBeCloseTo(106.667, 3)
    expect(estimate1RM(100, 12)).toBeCloseTo(140, 6)
    expect(estimate1RM(60, 10)).toBeCloseTo(80, 6)
  })

  it('returns the weight itself for a single', () => {
    expect(estimate1RM(142.5, 1)).toBe(142.5)
  })

  it('gives no estimate above 12 reps or for input that is not a real set', () => {
    expect(estimate1RM(100, 13)).toBeNull()
    expect(estimate1RM(100, 30)).toBeNull()
    expect(estimate1RM(0, 5)).toBeNull()
    expect(estimate1RM(-20, 5)).toBeNull()
    expect(estimate1RM(100, 0)).toBeNull()
    expect(estimate1RM(100, -1)).toBeNull()
    expect(estimate1RM(Number.NaN, 5)).toBeNull()
    expect(estimate1RM(100, Number.NaN)).toBeNull()
    expect(estimate1RM(Number.POSITIVE_INFINITY, 5)).toBeNull()
  })

  it('rounds fractional reps down', () => {
    expect(estimate1RM(100, 5.9)).toBeCloseTo(116.667, 3)
    expect(estimate1RM(100, 12.5)).toBeCloseTo(140, 6)
  })
})

describe('volume', () => {
  it('counts completed working sets only', () => {
    expect(setVolumeKg(set(100, 5))).toBe(500)
    expect(setVolumeKg(set(100, 5, { warmup: true }))).toBe(0)
    expect(setVolumeKg(set(100, 5, { done: false }))).toBe(0)
    expect(setVolumeKg(set(0, 12))).toBe(0)
    expect(setVolumeKg(set(Number.NaN, 5))).toBe(0)
    expect(setVolumeKg(set(100, Number.NaN))).toBe(0)
    expect(setVolumeKg(set(-10, 5))).toBe(0)
  })

  it('sums over an exercise and a workout', () => {
    const bench = exercise('bench', [set(40, 10, { warmup: true }), set(100, 5), set(100, 5), set(100, 4, { done: false })])
    const curl = exercise('curl', [set(12.5, 10), set(12.5, 9)])
    expect(exerciseVolumeKg(bench)).toBe(1000)
    expect(exerciseVolumeKg(curl)).toBe(237.5)
    expect(workoutVolumeKg(workout('2026-12-01', [bench, curl]))).toBe(1237.5)
    expect(workoutVolumeKg(workout('2026-12-01', []))).toBe(0)
  })
})

describe('bestSet', () => {
  it('picks the highest estimated 1RM', () => {
    const sets = [set(100, 5), set(110, 3), set(90, 9)]
    const best = bestSet(sets)
    expect(best?.set).toBe(sets[1])
    expect(best?.e1rmKg).toBeCloseTo(121, 6)
  })

  it('prefers the heavier set on a tie', () => {
    const sets = [set(90, 10), set(100, 6)]
    expect(bestSet(sets)?.set).toBe(sets[1])
    expect(bestSet([...sets].reverse())?.set).toBe(sets[1])
  })

  it('ranks sets without an estimate below sets with one', () => {
    const sets = [set(60, 15), set(50, 5)]
    expect(bestSet(sets)?.set).toBe(sets[1])
    const high = [set(50, 20), set(60, 15)]
    expect(bestSet(high)).toEqual({ set: high[1], e1rmKg: null })
    const bodyweight = [set(0, 8), set(0, 12)]
    expect(bestSet(bodyweight)?.set).toBe(bodyweight[1])
  })

  it('ignores warm-ups and unfinished sets', () => {
    expect(bestSet([set(200, 1, { warmup: true }), set(200, 1, { done: false })])).toBeNull()
    expect(bestSet([])).toBeNull()
  })
})

describe('findRecords', () => {
  const first = workout('2026-12-01', [exercise('bench', [set(100, 5), set(100, 5), set(90, 8)])])

  it('finds weight, estimated 1RM, rep and volume records against earlier workouts', () => {
    const s6 = set(100, 6)
    const today = workout('2026-12-08', [exercise('bench', [set(60, 10, { warmup: true }), s6, set(102.5, 4), set(90, 8)])])
    const found = findRecords([first, today], today)
    expect(found).toHaveLength(1)
    expect(found[0]?.exerciseId).toBe('bench')
    expect(found[0]?.firstTime).toBe(false)
    const byKind = Object.fromEntries((found[0]?.records ?? []).map((r) => [r.kind, r]))
    expect(byKind.weight).toMatchObject({ value: 102.5, previous: 100, reps: 4 })
    expect(byKind.e1rm).toMatchObject({ value: 120, previous: 116.67, weightKg: 100, reps: 6, setId: s6.id })
    expect(byKind.reps).toMatchObject({ value: 6, previous: 5, weightKg: 100 })
    expect(byKind.volume).toMatchObject({ value: 1730, previous: 1720 })
    expect(found[0]?.records.filter((r) => r.kind === 'reps')).toHaveLength(1)
  })

  it('gives assisted machines no load records: more help makes a set easier, not heavier', () => {
    const assisted = (kg: number, reps = 8) => exercise('ember_assisted_pull_up_machine', [set(kg, reps), set(kg, reps), set(kg, reps)], { name: 'Assisted Pull-Up Machine' })
    const before = workout('2026-12-01', [assisted(40)])
    expect(findRecords([before], workout('2026-12-04', [assisted(50)]))).toEqual([])
    expect(findRecords([before], workout('2026-12-04', [assisted(30)]))).toEqual([])
    // More reps with the same help is still a record.
    expect(findRecords([before], workout('2026-12-04', [assisted(40, 10)]))[0]?.records.map((r) => r.kind)).toEqual(['reps'])
  })

  it('holds assisted rep records against sets with the same help or less, which were the harder ones', () => {
    const machine = (sets: SetEntry[]) => exercise('ember_assisted_pull_up_machine', sets, { name: 'Assisted Pull-Up Machine' })
    const before = workout('2026-12-01', [machine([set(30, 10), set(40, 8)])])
    // 9 reps with 35 kg of help is easier than the 10 done with 30 kg: no record.
    expect(findRecords([before], workout('2026-12-04', [machine([set(35, 9)])]))).toEqual([])
    // 11 reps with 30 kg of help beats the 10 done with that help.
    const better = findRecords([before], workout('2026-12-04', [machine([set(30, 11), set(40, 11)])]))
    expect(better[0]?.records.map((r) => [r.kind, r.weightKg, r.reps, r.previous])).toEqual([['reps', 30, 11, 10]])
  })

  it('reports nothing when nothing was beaten', () => {
    const today = workout('2026-12-08', [exercise('bench', [set(100, 5), set(90, 8)])])
    expect(findRecords([first], today)).toEqual([])
  })

  it('marks a first session and gives its records no previous value', () => {
    const today = workout('2026-12-08', [exercise('squat', [set(80, 5), set(60, 10)])])
    const found = findRecords([first], today)
    expect(found[0]?.firstTime).toBe(true)
    expect(found[0]?.records.map((r) => r.kind).sort()).toEqual(['e1rm', 'volume', 'weight'])
    for (const r of found[0]?.records ?? []) expect(r.previous).toBeNull()
  })

  it('counts reps for bodyweight exercises from the first time', () => {
    const one = workout('2026-12-01', [exercise('pullup', [set(0, 8), set(0, 6)])])
    expect(findRecords([], one)[0]?.records).toEqual([expect.objectContaining({ kind: 'reps', value: 8, previous: null })])
    const two = workout('2026-12-03', [exercise('pullup', [set(0, 9)])])
    expect(findRecords([one], two)[0]?.records).toEqual([expect.objectContaining({ kind: 'reps', value: 9, previous: 8 })])
    const three = workout('2026-12-05', [exercise('pullup', [set(0, 9)])])
    expect(findRecords([one, two], three)).toEqual([])
  })

  it('does not call fewer reps at a lighter weight a rep record', () => {
    const today = workout('2026-12-08', [exercise('bench', [set(95, 5)])])
    expect(findRecords([first], today)).toEqual([])
    const more = workout('2026-12-08', [exercise('bench', [set(95, 6)])])
    expect(findRecords([first], more)[0]?.records).toEqual([expect.objectContaining({ kind: 'reps', value: 6, previous: 5, weightKg: 95 })])
  })

  it('ignores later workouts, the workout itself, warm-ups and unfinished sets in history', () => {
    const later = workout('2026-12-20', [exercise('bench', [set(200, 10)])])
    const noise = workout('2026-11-20', [exercise('bench', [set(200, 10, { warmup: true }), set(200, 10, { done: false })])])
    const today = workout('2026-12-08', [exercise('bench', [set(102.5, 5)])])
    const kinds = findRecords([first, later, noise, today], today)[0]?.records.map((r) => r.kind)
    expect(kinds).toContain('weight')
    expect(kinds).toContain('e1rm')
  })

  it('merges an exercise that appears twice and skips exercises with no completed sets', () => {
    const today = workout('2026-12-08', [
      exercise('bench', [set(100, 5), set(100, 5)]),
      exercise('bench', [set(100, 5), set(90, 8)]),
      exercise('row', [set(60, 8, { done: false })]),
    ])
    const found = findRecords([first], today)
    expect(found).toHaveLength(1)
    expect(found[0]?.records).toEqual([expect.objectContaining({ kind: 'volume', value: 2220, previous: 1720 })])
  })
})

describe('lastPerformance', () => {
  const a = workout('2026-12-01', [exercise('bench', [set(40, 10, { warmup: true }), set(100, 5)])])
  const b = workout('2026-12-05', [exercise('bench', [set(100, 5, { done: false })]), exercise('squat', [set(120, 5)])])
  const c = workout('2026-12-08', [exercise('bench', [set(102.5, 5)]), exercise('bench', [set(102.5, 4)])])
  const history = [b, c, a]

  it('returns the completed sets of the most recent earlier workout with the exercise', () => {
    const last = lastPerformance(history, 'bench', c.startedAt + 1)
    expect(last).toMatchObject({ workoutId: c.id, date: '2026-12-08' })
    expect(last?.sets.map((s) => s.reps)).toEqual([5, 4])
  })

  it('only looks before the given moment and skips workouts where nothing was completed', () => {
    const last = lastPerformance(history, 'bench', c.startedAt)
    expect(last?.workoutId).toBe(a.id)
    expect(last?.sets).toHaveLength(2)
    expect(last?.sets[0]?.warmup).toBe(true)
  })

  it('returns null when there is nothing', () => {
    expect(lastPerformance(history, 'bench', a.startedAt)).toBeNull()
    expect(lastPerformance(history, 'curl', Date.UTC(2030, 0, 1))).toBeNull()
    expect(lastPerformance([], 'bench', Date.UTC(2030, 0, 1))).toBeNull()
  })
})

describe('suggestNext', () => {
  const sets = (weightKg: number, ...reps: number[]): SetEntry[] => reps.map((r) => set(weightKg, r))

  it('adds weight and resets to the bottom of the range when every set hit the top', () => {
    const next = suggestNext(sets(60, 12, 12, 12), { units: 'metric', equipment: 'barbell' })
    expect(next).toMatchObject({ weightKg: 62.5, reps: 8 })
    expect(next?.reason).toContain('2.5 kg')
  })

  it('keeps the weight and asks for one more rep otherwise', () => {
    const next = suggestNext(sets(60, 12, 11, 10), { units: 'metric', equipment: 'barbell' })
    expect(next).toMatchObject({ weightKg: 60, reps: 11 })
    expect(next?.reason).toContain('60 kg')
    expect(suggestNext(sets(60, 12, 12, 11), { units: 'metric' })).toMatchObject({ weightKg: 60, reps: 12 })
    expect(suggestNext(sets(60, 5, 5), { units: 'metric' })).toMatchObject({ weightKg: 60, reps: 6 })
  })

  it('steps by 5 lb in imperial units', () => {
    const next = suggestNext(sets(lbToKg(135), 12, 12), { units: 'imperial', equipment: 'barbell' })
    expect(next?.weightKg).toBeCloseTo(lbToKg(140), 3)
    expect(next?.reps).toBe(8)
    expect(next?.reason).toContain('5 lb')
    expect(next?.reason).toContain('135 lb')
  })

  it('halves the step for dumbbells and isolation lifts', () => {
    expect(suggestNext(sets(20, 12, 12), { units: 'metric', equipment: 'dumbbell' })?.weightKg).toBe(21.25)
    expect(suggestNext(sets(30, 12, 12), { units: 'metric', equipment: 'cable', mechanic: 'isolation' })?.weightKg).toBe(31.25)
    expect(suggestNext(sets(lbToKg(40), 12, 12), { units: 'imperial', equipment: 'Dumbbells' })?.weightKg).toBeCloseTo(lbToKg(42.5), 3)
    expect(progressionStep({ units: 'metric', equipment: 'machine' })).toEqual({ value: 2.5, unit: 'kg', kg: 2.5 })
    expect(progressionStep({ units: 'imperial', equipment: 'dumbbell' }).kg).toBeCloseTo(1.134, 3)
  })

  it('uses the given rep range, and the default for a broken one', () => {
    expect(suggestNext(sets(100, 8, 8), { units: 'metric', repRange: [5, 8] })).toMatchObject({ weightKg: 102.5, reps: 5 })
    expect(suggestNext(sets(100, 8, 6), { units: 'metric', repRange: [5, 8] })).toMatchObject({ weightKg: 100, reps: 7 })
    expect(suggestNext(sets(100, 12, 12), { units: 'metric', repRange: [12, 8] })).toMatchObject({ weightKg: 102.5, reps: 8 })
    expect(suggestNext(sets(100, 12, 12), { units: 'metric', repRange: [Number.NaN, 8] })).toMatchObject({ weightKg: 102.5, reps: 8 })
  })

  it('ignores warm-ups and unfinished sets, and works from the weight most sets used', () => {
    const last = [set(40, 10, { warmup: true }), set(100, 5), set(80, 12), set(80, 12), set(80, 3, { done: false })]
    expect(suggestNext(last, { units: 'metric' })).toMatchObject({ weightKg: 82.5, reps: 8 })
  })

  it('progresses bodyweight sets in reps only', () => {
    expect(suggestNext(sets(0, 10, 8), { units: 'metric', equipment: 'body only' })).toMatchObject({ weightKg: 0, reps: 9 })
    expect(suggestNext(sets(0, 12, 12), { units: 'metric' })).toMatchObject({ weightKg: 0, reps: 13 })
  })

  it('returns null when there is nothing to go on', () => {
    expect(suggestNext([], { units: 'metric' })).toBeNull()
    expect(suggestNext([set(60, 10, { done: false }), set(60, 10, { warmup: true })], { units: 'metric' })).toBeNull()
    expect(suggestNext([set(Number.NaN, 10)], { units: 'metric' })).toBeNull()
  })
})

describe('plateBreakdown', () => {
  it('loads a standard kg bar', () => {
    expect(plateBreakdown(100, BAR_KG, PLATES_KG)).toEqual({ perSideKg: [25, 15], totalKg: 100, exact: true, deltaKg: 0 })
    expect(plateBreakdown(142.5, BAR_KG, PLATES_KG).perSideKg).toEqual([25, 25, 10, 1.25])
    expect(plateBreakdown(20, BAR_KG, PLATES_KG)).toEqual({ perSideKg: [], totalKg: 20, exact: true, deltaKg: 0 })
  })

  it('loads a standard lb bar', () => {
    const { barKg, platesKg } = standardPlates('imperial')
    expect(barKg).toBe(BAR_LB_KG)
    const b225 = plateBreakdown(lbToKg(225), barKg, platesKg)
    expect(b225.exact).toBe(true)
    expect(b225.perSideKg.map((p) => round(p / lbToKg(1), 1))).toEqual([45, 45])
    const b185 = plateBreakdown(lbToKg(185), barKg, platesKg)
    expect(b185.exact).toBe(true)
    expect(b185.perSideKg.map((p) => round(p / lbToKg(1), 1))).toEqual([45, 25])
    expect(platesKg).toEqual(PLATES_LB_KG)
    expect(standardPlates('metric')).toEqual({ barKg: 20, platesKg: [...PLATES_KG] })
  })

  it('gives the closest loadable weight when the target cannot be hit', () => {
    expect(plateBreakdown(61, BAR_KG, PLATES_KG)).toEqual({ perSideKg: [20], totalKg: 60, exact: false, deltaKg: -1 })
    expect(plateBreakdown(62, BAR_KG, PLATES_KG)).toEqual({ perSideKg: [20, 1.25], totalKg: 62.5, exact: false, deltaKg: 0.5 })
    expect(plateBreakdown(61.25, BAR_KG, PLATES_KG).totalKg).toBe(60)
    expect(plateBreakdown(15, BAR_KG, PLATES_KG)).toEqual({ perSideKg: [], totalKg: 20, exact: false, deltaKg: 5 })
  })

  it('is right for plate sets where largest-first fails', () => {
    expect(plateBreakdown(80, 20, [20, 15])).toMatchObject({ perSideKg: [15, 15], exact: true })
    expect(plateBreakdown(50, 20, [15, 20])).toMatchObject({ perSideKg: [15], exact: true })
    expect(plateBreakdown(50, 0, [10])).toMatchObject({ perSideKg: [10, 10], totalKg: 40, exact: false })
  })

  it('uses as few plates as possible', () => {
    expect(plateBreakdown(220, BAR_KG, PLATES_KG).perSideKg).toEqual([25, 25, 25, 25])
    expect(plateBreakdown(60, BAR_KG, PLATES_KG).perSideKg).toEqual([20])
  })

  it('survives bad input', () => {
    expect(plateBreakdown(Number.NaN, BAR_KG, PLATES_KG)).toMatchObject({ perSideKg: [], totalKg: 20 })
    expect(plateBreakdown(100, Number.NaN, PLATES_KG)).toMatchObject({ perSideKg: [25, 25], totalKg: 100, exact: true })
    expect(plateBreakdown(100, BAR_KG, [])).toMatchObject({ perSideKg: [], totalKg: 20, exact: false })
    expect(plateBreakdown(100, BAR_KG, [Number.NaN, -5, 0, 20])).toMatchObject({ perSideKg: [20, 20], exact: true })
    const huge = plateBreakdown(1e9, BAR_KG, PLATES_KG)
    expect(Number.isFinite(huge.totalKg)).toBe(true)
    expect(huge.totalKg).toBe(1020)
  })
})

describe('warmupSets', () => {
  it('ramps from the empty bar to just under the working weight', () => {
    expect(warmupSets(100, 20)).toEqual([
      { weightKg: 20, reps: 10, percent: 20 },
      { weightKg: 50, reps: 5, percent: 50 },
      { weightKg: 70, reps: 3, percent: 70 },
      { weightKg: 85, reps: 2, percent: 85 },
    ])
  })

  it('drops steps that collapse for light working weights', () => {
    expect(warmupSets(30, 20).map((s) => [s.weightKg, s.reps])).toEqual([[20, 10], [25, 2]])
    expect(warmupSets(22.5, 20).map((s) => [s.weightKg, s.reps])).toEqual([[20, 10], [20, 5]])
  })

  it('works without a bar', () => {
    expect(warmupSets(40, 0).map((s) => [s.weightKg, s.reps])).toEqual([[20, 8], [27.5, 4], [35, 2]])
  })

  it('returns nothing when there is nothing to ramp up to', () => {
    expect(warmupSets(20, 20)).toEqual([])
    expect(warmupSets(15, 20)).toEqual([])
    expect(warmupSets(5, 0)).toEqual([])
    expect(warmupSets(0, 20)).toEqual([])
    expect(warmupSets(Number.NaN, 20)).toEqual([])
  })

  it('always gives two to four ascending sets below the working weight for a loaded bar', () => {
    for (let work = 22.5; work <= 300; work += 2.5) {
      const sets = warmupSets(work, 20)
      expect(sets.length).toBeGreaterThanOrEqual(2)
      expect(sets.length).toBeLessThanOrEqual(4)
      for (let i = 0; i < sets.length; i++) {
        const s = sets[i]
        expect(s?.weightKg).toBeGreaterThanOrEqual(20)
        expect(s?.weightKg).toBeLessThan(work)
        if (i > 0) expect(s?.weightKg).toBeGreaterThanOrEqual(sets[i - 1]?.weightKg ?? 0)
      }
    }
  })

  it('rounds to the given step', () => {
    const step = lbToKg(5)
    for (const s of warmupSets(lbToKg(225), lbToKg(45), step)) expect(Math.abs(s.weightKg - Math.round(s.weightKg / step) * step)).toBeLessThan(0.001)
  })
})

describe('estimateWorkoutKcal', () => {
  it('uses 3.5 MET x kg x hours without a heart rate', () => {
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80 })).toBe(280)
    expect(estimateWorkoutKcal({ durationMin: 45, bodyWeightKg: 65 })).toBe(171)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, effort: 'vigorous' })).toBe(480)
  })

  it('reproduces the Keytel equation', () => {
    expect(keytelKcalPerMin(140, 80, 30, 'male')).toBeCloseTo(13.1893, 3)
    expect(keytelKcalPerMin(140, 65, 30, 'female')).toBeCloseTo(8.6559, 3)
  })

  it('averages the MET and heart-rate figures when heart rate, sex and age are known', () => {
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 140, sex: 'male', ageYears: 30 })).toBe(536)
    expect(estimateWorkoutKcal({ durationMin: 45, bodyWeightKg: 65, avgHr: 140, sex: 'female', ageYears: 30 })).toBe(280)
  })

  it('falls back to MET alone when the heart-rate equation cannot be used', () => {
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 140, ageYears: 30 })).toBe(280)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 140, sex: 'male' })).toBe(280)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 70, sex: 'male', ageYears: 30 })).toBe(280)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: Number.NaN, sex: 'male', ageYears: 30 })).toBe(280)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 400, sex: 'male', ageYears: 30 })).toBe(280)
  })

  it('clamps the result to 2-8 MET', () => {
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 190, sex: 'male', ageYears: 30 })).toBe(640)
    // A light woman at a low heart rate: the heart-rate figure is small but the result stays above 2 MET.
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 100, avgHr: 90, sex: 'female', ageYears: 20 })).toBeGreaterThanOrEqual(200)
  })

  it('clamps input and never returns NaN, Infinity or a fraction', () => {
    expect(estimateWorkoutKcal({ durationMin: 0, bodyWeightKg: 80 })).toBe(0)
    expect(estimateWorkoutKcal({ durationMin: -5, bodyWeightKg: 80 })).toBe(0)
    expect(estimateWorkoutKcal({ durationMin: Number.NaN, bodyWeightKg: 80 })).toBe(0)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 0 })).toBe(0)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: Number.POSITIVE_INFINITY })).toBe(0)
    expect(estimateWorkoutKcal({ durationMin: 6000, bodyWeightKg: 80 })).toBe(1680)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 900 })).toBe(1050)
    for (const sex of ['male', 'female'] as const) {
      for (let hr = 40; hr <= 230; hr += 10) {
        for (const kg of [35, 60, 90, 150, 280]) {
          for (const age of [10, 16, 40, 89, 120]) {
            const kcal = estimateWorkoutKcal({ durationMin: 50, bodyWeightKg: kg, avgHr: hr, sex, ageYears: age })
            expect(Number.isInteger(kcal)).toBe(true)
            expect(kcal).toBeGreaterThanOrEqual(Math.floor(2 * kg * (50 / 60)))
            expect(kcal).toBeLessThanOrEqual(Math.ceil(8 * kg * (50 / 60)))
          }
        }
      }
    }
  })
})

describe('estimateHockeyKcal', () => {
  it('uses the Compendium ice hockey values: 10.0 MET for a game, 8.0 for a practice', () => {
    expect(MET_ICE_HOCKEY_GAME).toBe(10)
    expect(MET_ICE_HOCKEY_PRACTICE).toBe(8)
    // 10 x 80 kg x 1 h, 8 x 80 x 1, 10 x 75 x 1.5.
    expect(estimateHockeyKcal({ session: 'game', durationMin: 60, bodyWeightKg: 80 })).toBe(800)
    expect(estimateHockeyKcal({ session: 'practice', durationMin: 60, bodyWeightKg: 80 })).toBe(640)
    expect(estimateHockeyKcal({ session: 'game', durationMin: 90, bodyWeightKg: 75 })).toBe(1125)
  })

  it('averages with the Keytel figure exactly as the lifting estimate does', () => {
    // Keytel for an 80 kg man of 30 at 140 bpm: 13.1893 kcal/min x 60 = 791.36.
    expect(estimateHockeyKcal({ session: 'game', durationMin: 60, bodyWeightKg: 80, avgHr: 140, sex: 'male', ageYears: 30 })).toBe(796) // (800 + 791.36) / 2
    expect(estimateHockeyKcal({ session: 'practice', durationMin: 60, bodyWeightKg: 80, avgHr: 140, sex: 'male', ageYears: 30 })).toBe(716) // (640 + 791.36) / 2
    // A woman of 30, 65 kg, at 140 bpm for 45 minutes: (8 x 65 x 0.75 + 8.6559 x 45) / 2 = (390 + 389.52) / 2.
    expect(estimateHockeyKcal({ session: 'practice', durationMin: 45, bodyWeightKg: 65, avgHr: 140, sex: 'female', ageYears: 30 })).toBe(390)
    // Without sex, age or a believable heart rate: the MET figure alone.
    expect(estimateHockeyKcal({ session: 'game', durationMin: 60, bodyWeightKg: 80, avgHr: 140 })).toBe(800)
    expect(estimateHockeyKcal({ session: 'game', durationMin: 60, bodyWeightKg: 80, avgHr: 60, sex: 'male', ageYears: 30 })).toBe(800)
  })

  it('lets heart rate lift a session up to a quarter above its MET, past the lifting ceiling', () => {
    // 165 bpm: Keytel 1017.5 kcal, blended 908.8, inside the bounds.
    expect(estimateHockeyKcal({ session: 'game', durationMin: 60, bodyWeightKg: 80, avgHr: 165, sex: 'male', ageYears: 30 })).toBe(909)
    // 190 bpm: blended 1021.9, held at 12.5 MET x 80 kg = 1000; the same heart rate in the gym stops at 8 MET (640).
    expect(estimateHockeyKcal({ session: 'game', durationMin: 60, bodyWeightKg: 80, avgHr: 190, sex: 'male', ageYears: 30 })).toBe(1000)
    expect(estimateWorkoutKcal({ durationMin: 60, bodyWeightKg: 80, avgHr: 190, sex: 'male', ageYears: 30 })).toBe(640)
    // A practice at 175 bpm: blended 874.0, held at 10 MET x 80 kg = 800, the game's own value.
    expect(estimateHockeyKcal({ session: 'practice', durationMin: 60, bodyWeightKg: 80, avgHr: 175, sex: 'male', ageYears: 30 })).toBe(800)
  })

  it('stays within half to 1.25 times its MET and never returns NaN or a fraction', () => {
    expect(estimateHockeyKcal({ session: 'game', durationMin: 0, bodyWeightKg: 80 })).toBe(0)
    expect(estimateHockeyKcal({ session: 'practice', durationMin: 60, bodyWeightKg: Number.NaN })).toBe(0)
    for (const session of ['game', 'practice'] as const) {
      const met = session === 'game' ? 10 : 8
      for (const sex of ['male', 'female'] as const) {
        for (let hr = 40; hr <= 230; hr += 10) {
          for (const kg of [35, 60, 90, 150]) {
            const kcal = estimateHockeyKcal({ session, durationMin: 60, bodyWeightKg: kg, avgHr: hr, sex, ageYears: 30 })
            expect(Number.isInteger(kcal)).toBe(true)
            expect(kcal).toBeGreaterThanOrEqual(Math.floor(0.5 * met * kg))
            expect(kcal).toBeLessThanOrEqual(Math.ceil(1.25 * met * kg))
          }
        }
      }
    }
  })
})

describe('estimateGolfKcal', () => {
  it('uses the Compendium golf value, 4.5 MET', () => {
    expect(MET_GOLF).toBe(4.5)
    // 4.5 x 80 kg x 2 h, 4.5 x 80 x 4, 4.5 x 70 x 4.5.
    expect(estimateGolfKcal({ durationMin: 120, bodyWeightKg: 80 })).toBe(720)
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80 })).toBe(1440)
    expect(estimateGolfKcal({ durationMin: 270, bodyWeightKg: 70 })).toBe(1418)
  })

  it('averages with the Keytel figure, kept between half and 1.5 times 4.5 MET', () => {
    // Keytel for an 80 kg man of 30 at 100 bpm: 7.1578 kcal/min x 240 = 1717.9; (1440 + 1717.9) / 2.
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, avgHr: 100, sex: 'male', ageYears: 30 })).toBe(1579)
    // 150 bpm for 4 hours: blended 2477.1, held at 6.75 MET x 80 kg x 4 h = 2160.
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, avgHr: 150, sex: 'male', ageYears: 30 })).toBe(2160)
    expect(estimateGolfKcal({ durationMin: 0, bodyWeightKg: 80 })).toBe(0)
    for (let hr = 40; hr <= 230; hr += 10) {
      const kcal = estimateGolfKcal({ durationMin: 120, bodyWeightKg: 80, avgHr: hr, sex: 'female', ageYears: 40 })
      expect(Number.isInteger(kcal)).toBe(true)
      expect(kcal).toBeGreaterThanOrEqual(360)
      expect(kcal).toBeLessThanOrEqual(1080)
    }
  })

  it('uses the Compendium value for how the round was played', () => {
    expect(GOLF_TRANSPORT_MET).toEqual({ carried: 4.3, pushed: 4.5, cart: 3.5 })
    // 4.3 x 80 x 4, 4.5 x 80 x 4, 3.5 x 80 x 4; unknown is golf, general (4.5).
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, transport: 'carried' })).toBe(1376)
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, transport: 'pushed' })).toBe(1440)
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, transport: 'cart' })).toBe(1120)
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, transport: null })).toBe(1440)
    expect(golfMet('cart')).toBe(3.5)
    expect(golfMet(undefined)).toBe(MET_GOLF)
    expect(golfMet('jogged' as never)).toBe(MET_GOLF)
    expect(isGolfTransport('pushed')).toBe(true)
    expect(isGolfTransport('walked')).toBe(false)
    // In a cart at 100 bpm: (1120 + 1717.9) / 2 = 1419; the bounds follow the cart's 3.5 (1.75 to 5.25 MET).
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, avgHr: 100, sex: 'male', ageYears: 30, transport: 'cart' })).toBe(1419)
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, avgHr: 150, sex: 'male', ageYears: 30, transport: 'cart' })).toBe(1680)
    // Carrying the bag, the ceiling is 1.5 x 4.3 = 6.45 MET: 6.45 x 80 x 4 = 2064.
    expect(estimateGolfKcal({ durationMin: 240, bodyWeightKg: 80, avgHr: 150, sex: 'male', ageYears: 30, transport: 'carried' })).toBe(2064)
  })

  it('tells the two golf entries apart from everything else', () => {
    expect(golfHolesOf(GOLF_IDS[9])).toBe(9)
    expect(golfHolesOf(GOLF_IDS[18])).toBe(18)
    expect(golfHolesOf('ember_ice_hockey_game')).toBeNull()
    expect(golfHolesOf(undefined)).toBeNull()
  })
})

describe('weeklyTraining', () => {
  // 2026-12-19 is a Saturday; its week starts on Monday 2026-12-14.
  const today = '2026-12-19'
  const treadmill = exercise('Running_Treadmill', [set(0, 0, { durationSec: 1200 })], { primaryMuscles: ['quadriceps'] })
  const workouts = [
    workout('2026-12-15', [exercise('bench', [set(40, 10, { warmup: true }), set(100, 5), set(100, 5), set(100, 5), set(100, 5, { done: false })], { primaryMuscles: ['chest'] })]),
    workout('2026-12-19', [treadmill]),
    workout('2026-12-13', [exercise('deadlift', [set(140, 5), set(140, 5)], { primaryMuscles: ['glutes', 'hamstrings', 'quadriceps'] })]),
    workout('2026-11-29', [exercise('bench', [set(100, 5)], { primaryMuscles: ['chest'] })]),
    workout('2026-12-21', [exercise('bench', [set(100, 5)], { primaryMuscles: ['chest'] })]),
    workout('not-a-date', [exercise('bench', [set(100, 5)], { primaryMuscles: ['chest'] })]),
  ]

  it('groups by weeks starting on Monday, oldest first', () => {
    const weeks = weeklyTraining(workouts, 3, today)
    expect(weeks.map((w) => w.weekStart)).toEqual(['2026-11-30', '2026-12-07', '2026-12-14'])
    expect(weeks.map((w) => w.sessions)).toEqual([0, 1, 2])
    expect(weeks.map((w) => w.volumeKg)).toEqual([0, 1400, 1500])
    expect(weeks.map((w) => w.sets)).toEqual([0, 2, 4])
  })

  it('counts completed working sets per directly trained muscle group', () => {
    const [, previous, current] = weeklyTraining(workouts, 3, today)
    expect(previous?.setsByGroup).toMatchObject({ glutes: 2, hamstrings: 2, quads: 2, chest: 0, back: 0 })
    expect(current?.setsByGroup).toMatchObject({ chest: 3, quads: 1, full_body: 0 })
  })

  it('files cardio under full body when given the catalogue', () => {
    const catalog: ExerciseDef[] = [{ id: 'Running_Treadmill', name: 'Running, Treadmill', primaryMuscles: ['quadriceps'], category: 'cardio' }]
    const current = weeklyTraining(workouts, 1, today, catalog)[0]
    expect(current?.setsByGroup).toMatchObject({ chest: 3, quads: 0, full_body: 1 })
  })

  it('returns empty weeks when there are no workouts, and nothing for a bad date', () => {
    const weeks = weeklyTraining([], 2, today)
    expect(weeks).toHaveLength(2)
    expect(weeks[1]).toMatchObject({ weekStart: '2026-12-14', sessions: 0, volumeKg: 0, sets: 0 })
    expect(Object.values(weeks[1]?.setsByGroup ?? {}).every((n) => n === 0)).toBe(true)
    expect(weeklyTraining(workouts, 4, '2026-13-40')).toEqual([])
    expect(weeklyTraining(workouts, 0, today)).toHaveLength(1)
    expect(weeklyTraining(workouts, Number.NaN, today)).toHaveLength(1)
  })

  it('handles the week of a daylight-saving change and a year boundary', () => {
    expect(weeklyTraining([], 2, '2027-01-02').map((w) => w.weekStart)).toEqual(['2026-12-21', '2026-12-28'])
    expect(weeklyTraining([], 3, '2026-03-30').map((w) => w.weekStart)).toEqual(['2026-03-16', '2026-03-23', '2026-03-30'])
  })
})

describe('isAssisted', () => {
  it('knows the machines and bands where the load is help', () => {
    expect(isAssisted({ name: 'Assisted Pull-Up Machine', exerciseId: 'ember_assisted_pull_up_machine' })).toBe(true)
    expect(isAssisted({ name: 'Assisted Dip Machine' })).toBe(true)
    expect(isAssisted({ name: 'Band Assisted Pull-Up', exerciseId: 'Band_Assisted_Pull-Up' })).toBe(true)
    expect(isAssisted({ name: 'Pull-up', exerciseId: 'ember_assisted_pull_up_machine' })).toBe(true)
    expect(isAssisted({ name: 'Unassisted pull-up' })).toBe(false)
    expect(isAssisted({ name: 'Bench press', exerciseId: 'bench' })).toBe(false)
    expect(isAssisted({})).toBe(false)
  })
})
