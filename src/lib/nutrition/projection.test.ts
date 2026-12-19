import { describe, expect, it } from 'vitest'
import { addDays } from '../dates'
import type { ISODate } from '../types'
import { keptWeightKg, projectGoal, type GoalStatus, type ProjectionInput } from './projection'

const TODAY: ISODate = '2026-03-01'

function lose(patch: Partial<ProjectionInput> = {}): ProjectionInput {
  return { goal: 'lose', startKg: 90, currentKg: 85, targetKg: 80, plannedWeeklyKg: 0.5, actualWeeklyKg: -0.5, today: TODAY, ...patch }
}

function gain(patch: Partial<ProjectionInput> = {}): ProjectionInput {
  return { goal: 'gain', startKg: 60, currentKg: 62, targetKg: 65, plannedWeeklyKg: 0.25, actualWeeklyKg: 0.25, today: TODAY, ...patch }
}

describe('projectGoal: progress', () => {
  it('reports what is left and how far along the person is', () => {
    const p = projectGoal(lose())
    expect(p.remainingKg).toBeCloseTo(5, 9)
    expect(p.doneFraction).toBeCloseTo(0.5, 9)
    expect(p.status).toBe('on-track')
  })

  it.each([
    ['at the start', 90, 0],
    ['above the start', 92, 0],
    ['a quarter done', 87.5, 0.25],
    ['nearly there', 80.5, 0.95],
    ['at the target', 80, 1],
    ['past the target', 78, 1],
  ])('clamps doneFraction to 0..1: %s', (_label, currentKg, expected) => {
    expect(projectGoal(lose({ currentKg })).doneFraction).toBeCloseTo(expected, 9)
  })

  it('works in the other direction for a gain goal', () => {
    const p = projectGoal(gain())
    expect(p.remainingKg).toBeCloseTo(3, 9)
    expect(p.doneFraction).toBeCloseTo(0.4, 9)
    expect(p.status).toBe('on-track')
  })

  it('has no progress to report for a target that is not ahead of the start', () => {
    const p = projectGoal(lose({ startKg: 80, currentKg: 86, targetKg: 85 }))
    expect(p.remainingKg).toBeCloseTo(1, 9)
    expect(p.doneFraction).toBe(0)
  })
})

describe('projectGoal: dates', () => {
  it('projects the planned and the measured date', () => {
    const p = projectGoal(lose({ actualWeeklyKg: -0.4 }))
    expect(p.weeksLeftPlanned).toBeCloseTo(10, 9)
    expect(p.plannedDate).toBe(addDays(TODAY, 70))
    expect(p.weeksLeftProjected).toBeCloseTo(12.5, 9)
    expect(p.projectedDate).toBe(addDays(TODAY, 88)) // 87.5 days, rounded up
  })

  it('has no planned date without a planned pace', () => {
    for (const plannedWeeklyKg of [0, -0.5, Number.NaN]) {
      const p = projectGoal(lose({ plannedWeeklyKg }))
      expect(p.plannedDate).toBeNull()
      expect(p.weeksLeftPlanned).toBeNull()
      expect(p.projectedDate).toBe(addDays(TODAY, 70))
    }
  })

  it.each([
    ['no pace yet', null],
    ['standing still', 0],
    ['crawling toward the goal', -0.05],
    ['moving away', 0.3],
  ])('has no projected date when %s', (_label, actualWeeklyKg) => {
    const p = projectGoal(lose({ actualWeeklyKg }))
    expect(p.projectedDate).toBeNull()
    expect(p.weeksLeftProjected).toBeNull()
    expect(p.plannedDate).toBe(addDays(TODAY, 70))
  })

  it('does not project further than five years', () => {
    const p = projectGoal(lose({ startKg: 200, currentKg: 200, targetKg: 60, plannedWeeklyKg: 0.5, actualWeeklyKg: -0.5 }))
    expect(p.weeksLeftPlanned).toBeNull()
    expect(p.plannedDate).toBeNull()
    expect(p.projectedDate).toBeNull()
    expect(p.status).toBe('on-track')
    const within = projectGoal(lose({ startKg: 200, currentKg: 200, targetKg: 70, plannedWeeklyKg: 0.5 }))
    expect(within.weeksLeftPlanned).toBeCloseTo(260, 9)
    expect(within.plannedDate).toBe(addDays(TODAY, 1820))
  })

  it('has no dates without a target, but still a status', () => {
    const p = projectGoal(lose({ targetKg: undefined, actualWeeklyKg: -0.2 }))
    expect(p).toEqual({ remainingKg: 0, doneFraction: 0, plannedDate: null, projectedDate: null, status: 'behind', weeksLeftPlanned: null, weeksLeftProjected: null })
  })

  it('has no dates for a malformed today', () => {
    const p = projectGoal(lose({ today: 'soon' }))
    expect(p.plannedDate).toBeNull()
    expect(p.projectedDate).toBeNull()
    expect(p.status).toBe('on-track')
  })
})

describe('projectGoal: status for a loss goal (planned 0.5 kg a week)', () => {
  const cases: [label: string, actualWeeklyKg: number | null, status: GoalStatus][] = [
    ['no measured pace', null, 'no-data'],
    ['NaN pace', Number.NaN, 'no-data'],
    ['gaining 0.3', 0.3, 'wrong-way'],
    ['gaining exactly 0.1', 0.1, 'wrong-way'],
    ['gaining 0.09', 0.09, 'stalled'],
    ['flat', 0, 'stalled'],
    ['losing 0.09', -0.09, 'stalled'],
    ['losing exactly 0.1', -0.1, 'behind'],
    ['losing 0.34', -0.34, 'behind'],
    ['losing exactly 70% of plan', -0.35, 'on-track'],
    ['losing at plan', -0.5, 'on-track'],
    ['losing exactly 130% of plan', -0.65, 'on-track'],
    ['losing 0.66', -0.66, 'ahead'],
    ['losing 1.2', -1.2, 'ahead'],
  ]
  it.each(cases)('%s -> %s', (_label, actualWeeklyKg, status) => {
    expect(projectGoal(lose({ actualWeeklyKg })).status).toBe(status)
  })
})

describe('projectGoal: status for a gain goal (planned 0.25 kg a week)', () => {
  const cases: [label: string, actualWeeklyKg: number | null, status: GoalStatus][] = [
    ['losing 0.2', -0.2, 'wrong-way'],
    ['flat', 0.02, 'stalled'],
    ['gaining 0.12', 0.12, 'behind'],
    ['gaining 0.2', 0.2, 'on-track'],
    ['gaining 0.32', 0.32, 'on-track'],
    ['gaining 0.4', 0.4, 'ahead'],
  ]
  it.each(cases)('%s -> %s', (_label, actualWeeklyKg, status) => {
    expect(projectGoal(gain({ actualWeeklyKg })).status).toBe(status)
  })
})

describe('projectGoal: other status rules', () => {
  it('counts a slow plan that is being met as on track, not stalled', () => {
    expect(projectGoal(lose({ plannedWeeklyKg: 0.1, actualWeeklyKg: -0.08 })).status).toBe('on-track')
    expect(projectGoal(lose({ plannedWeeklyKg: 0.1, actualWeeklyKg: -0.06 })).status).toBe('stalled')
  })

  it('is on track when moving toward the goal with no planned pace', () => {
    expect(projectGoal(lose({ plannedWeeklyKg: 0, actualWeeklyKg: -0.3 })).status).toBe('on-track')
    expect(projectGoal(lose({ plannedWeeklyKg: 0, actualWeeklyKg: 0 })).status).toBe('stalled')
  })

  it.each([
    ['exactly at the target', 80, 'reached'],
    ['past it', 79, 'reached'],
    ['0.04 kg away', 80.04, 'reached'],
    ['0.06 kg away', 80.06, 'on-track'],
  ] as const)('reached: %s', (_label, currentKg, status) => {
    const p = projectGoal(lose({ currentKg }))
    expect(p.status).toBe(status)
    if (status === 'reached') {
      expect(p).toMatchObject({ remainingKg: 0, doneFraction: 1, plannedDate: null, projectedDate: null, weeksLeftPlanned: null, weeksLeftProjected: null })
    }
  })

  it('is reached whatever the scale is doing now', () => {
    expect(projectGoal(lose({ currentKg: 79.5, actualWeeklyKg: 0.4 })).status).toBe('reached')
    expect(projectGoal(lose({ currentKg: 79.5, actualWeeklyKg: null })).status).toBe('reached')
    expect(projectGoal(gain({ currentKg: 65.2, actualWeeklyKg: null })).status).toBe('reached')
  })

  it('reports no data for unusable weights', () => {
    for (const patch of [{ startKg: Number.NaN }, { currentKg: 0 }, { currentKg: Number.POSITIVE_INFINITY }, { startKg: -80 }]) {
      expect(projectGoal(lose(patch))).toEqual({ remainingKg: 0, doneFraction: 0, plannedDate: null, projectedDate: null, status: 'no-data', weeksLeftPlanned: null, weeksLeftProjected: null })
    }
  })

  it('ignores an unusable target', () => {
    expect(projectGoal(lose({ targetKg: Number.NaN })).plannedDate).toBeNull()
    expect(projectGoal(lose({ targetKg: 0 })).status).toBe('on-track')
  })
})

describe('projectGoal: maintenance', () => {
  const maintain = (currentKg: number, actualWeeklyKg: number | null = null): ProjectionInput =>
    ({ goal: 'maintain', startKg: 80, currentKg, plannedWeeklyKg: 0, actualWeeklyKg, today: TODAY })

  it.each([
    ['at the starting weight', 80, null, 'on-track'],
    ['0.8 kg up, exactly 1%', 80.8, null, 'on-track'],
    ['0.8 kg down, exactly 1%', 79.2, null, 'on-track'],
    // Outside the band with no confident pace, the direction is not known yet: no "moving away".
    ['0.9 kg up, no pace', 80.9, null, 'no-data'],
    ['2 kg down, no pace', 78, null, 'no-data'],
    ['2 kg up and still rising', 82, 0.3, 'wrong-way'],
    ['2 kg up and flat', 82, 0, 'wrong-way'],
    ['2 kg up and coming back', 82, -0.2, 'behind'],
    ['2 kg down and coming back', 78, 0.2, 'behind'],
    ['2 kg down and still falling', 78, -0.2, 'wrong-way'],
    ['inside the band, whatever the pace', 80.5, 0.6, 'on-track'],
  ] as const)('%s -> %s', (_label, currentKg, pace, status) => {
    expect(projectGoal(maintain(currentKg, pace)).status).toBe(status)
  })

  it('reports the drift and no dates', () => {
    const p = projectGoal(maintain(81.5, 0.2))
    expect(p.remainingKg).toBeCloseTo(1.5, 9)
    expect(p.doneFraction).toBe(0)
    expect(p).toMatchObject({ plannedDate: null, projectedDate: null, weeksLeftPlanned: null, weeksLeftProjected: null })
    expect(projectGoal(maintain(80.3)).doneFraction).toBe(1)
  })

  it('keeps the weight stored with the goal, else the starting weight', () => {
    expect(keptWeightKg({ startWeightKg: 86, targetWeightKg: 77.5 })).toBe(77.5)
    expect(keptWeightKg({ startWeightKg: 86 })).toBe(86)
    expect(keptWeightKg({ startWeightKg: 86, targetWeightKg: Number.NaN })).toBe(86)
    expect(keptWeightKg({ startWeightKg: 86, targetWeightKg: 0 })).toBe(86)
  })
})

describe('projectGoal: numbers are always finite', () => {
  it('holds over a sweep of inputs', () => {
    const values = [Number.NaN, -1, 0, 0.05, 0.5, 60, 80, 80.04, 100, Number.POSITIVE_INFINITY]
    for (const goal of ['lose', 'maintain', 'gain'] as const) {
      for (const startKg of values) for (const currentKg of values) for (const targetKg of [undefined, ...values]) {
        for (const actualWeeklyKg of [null, Number.NaN, -2, -0.1, 0, 0.0001, 3]) {
          const p = projectGoal({ goal, startKg, currentKg, targetKg, plannedWeeklyKg: 0.5, actualWeeklyKg, today: TODAY })
          expect(Number.isFinite(p.remainingKg) && p.remainingKg >= 0).toBe(true)
          expect(p.doneFraction >= 0 && p.doneFraction <= 1).toBe(true)
          for (const weeks of [p.weeksLeftPlanned, p.weeksLeftProjected]) expect(weeks === null || (Number.isFinite(weeks) && weeks >= 0)).toBe(true)
          for (const date of [p.plannedDate, p.projectedDate]) expect(date === null || /^\d{4}-\d{2}-\d{2}$/.test(date)).toBe(true)
        }
      }
    }
  })
})
