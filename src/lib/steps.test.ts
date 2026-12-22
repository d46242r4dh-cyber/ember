import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { exportBackup, importBackup } from './backup'
import { MINUTE_MS, startOfDayMs } from './dates'
import { db } from './db'
import { recomputeHealth } from './health/store'
import { averageSteps, loadSteps, removeTypedSteps, saveTypedSteps, stepGoalOf, stepsByDay, stepsSourceLine, validSteps } from './steps'
import { DEFAULT_SETTINGS, type HrMinute, type ISODate } from './types'

const DAY: ISODate = '2026-06-10'
const NOW = startOfDayMs(DAY) + 20 * 60 * MINUTE_MS

function minute(date: ISODate, atMin: number, steps?: number): HrMinute {
  return { t: startOfDayMs(date) + atMin * MINUTE_MS, hr: 80, hrMin: 78, hrMax: 82, n: 60, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: 0, motion: 50, ...(steps === undefined ? {} : { steps }), src: 'history' }
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

describe('the band count of a day', () => {
  it('runs from midnight to midnight, whatever the sleeps are', async () => {
    await db.hrMinutes.bulkPut([minute('2026-06-09', 1439, 7), minute(DAY, 0, 11), minute(DAY, 600, 100), minute(DAY, 1439, 13), minute('2026-06-11', 0, 17)])
    await recomputeHealth(['2026-06-09', DAY, '2026-06-11'], NOW)
    expect((await loadSteps('2026-06-09', '2026-06-11')).map((d) => d.steps)).toEqual([7, 124, 17])
  })

  it('is absent, not 0, when the band sent none', async () => {
    await db.hrMinutes.bulkPut([minute(DAY, 600), minute(DAY, 601)])
    await recomputeHealth([DAY], NOW)
    expect(await db.dailyHealth.get(DAY)).not.toHaveProperty('steps')
    expect(await loadSteps(DAY, DAY)).toEqual([{ date: DAY, steps: null, source: null, band: null }])
  })

  it('appears on a day already summarised once its minutes gain a count, and then stays put', async () => {
    await db.hrMinutes.put(minute(DAY, 600))
    await recomputeHealth([DAY], NOW)
    await db.hrMinutes.put(minute(DAY, 600, 90))
    await recomputeHealth([DAY], NOW + 1)
    const row = await db.dailyHealth.get(DAY)
    expect(row?.steps).toBe(90)
    await recomputeHealth([DAY], NOW + 2)
    expect(await db.dailyHealth.get(DAY)).toEqual(row)
  })
})

describe('typed counts', () => {
  it('stand in for the band until they are removed', async () => {
    await db.hrMinutes.put(minute(DAY, 600, 90))
    await recomputeHealth([DAY], NOW)
    await saveTypedSteps(DAY, 8123.4)
    expect(await loadSteps(DAY, DAY)).toEqual([{ date: DAY, steps: 8123, source: 'typed', band: 90 }])
    expect(await removeTypedSteps(DAY)).toBe(8123)
    expect(await loadSteps(DAY, DAY)).toEqual([{ date: DAY, steps: 90, source: 'band', band: 90 }])
    expect(await removeTypedSteps(DAY)).toBeNull()
  })

  it('work without a band, 0 included', async () => {
    await saveTypedSteps(DAY, 0)
    expect((await loadSteps(DAY, DAY))[0]).toMatchObject({ steps: 0, source: 'typed', band: null })
  })

  it('are refused when they cannot be a day of steps', async () => {
    for (const bad of [-1, 200_001, Number.NaN, Number.POSITIVE_INFINITY]) await expect(saveTypedSteps(DAY, bad)).rejects.toThrow(RangeError)
    await expect(saveTypedSteps('today', 10)).rejects.toThrow(RangeError)
    expect(await db.kv.count()).toBe(0)
  })

  it('are carried by a backup and merged day by day', async () => {
    await saveTypedSteps('2026-06-09', 5000)
    await saveTypedSteps(DAY, 6000)
    const file = await exportBackup(NOW)
    await db.kv.clear()
    await saveTypedSteps(DAY, 7000)
    await importBackup(file, 'merge')
    expect((await loadSteps('2026-06-09', DAY)).map((d) => d.steps)).toEqual([5000, 7000])
  })

  it('ignore a stored value that is not one', async () => {
    await db.kv.bulkPut([{ key: `steps:day:${DAY}`, value: null }, { key: 'steps:day:2026-06-09', value: { steps: 'many' } }])
    expect((await loadSteps('2026-06-09', DAY)).map((d) => d.steps)).toEqual([null, null])
  })
})

describe('the arithmetic', () => {
  it('gives every day of the span an entry, oldest first', () => {
    const days = stepsByDay('2026-06-08', DAY, [{ date: DAY, steps: 10 }], new Map([['2026-06-09', 20]]))
    expect(days.map((d) => [d.date, d.steps, d.source])).toEqual([['2026-06-08', null, null], ['2026-06-09', 20, 'typed'], [DAY, 10, 'band']])
  })

  it('averages the days that have a count', () => {
    const days = stepsByDay('2026-06-08', DAY, [{ date: DAY, steps: 10 }], new Map([['2026-06-09', 21]]))
    expect(averageSteps(days)).toBe(16)
    expect(averageSteps([])).toBeNull()
  })

  it('says where a count comes from', () => {
    const day = { date: DAY, steps: 5000, source: 'band', band: 5000 } as const
    expect(stepsSourceLine(day, true, '2:05 PM')).toBe('Counted by your band, up to 2:05 PM.')
    expect(stepsSourceLine(day, false, '2:05 PM')).toBe('Counted by your band.')
    expect(stepsSourceLine({ ...day, steps: 0, band: 0 }, true, '2:05 PM')).toMatch(/^Your band reports no steps so far today\. If you walked/)
    expect(stepsSourceLine({ ...day, source: 'typed', band: 900 }, true, null)).toBe('You typed this in, so later steps are not added to it. Your band counted 900.')
    expect(stepsSourceLine({ ...day, steps: 0, source: 'typed', band: null }, false, null)).toBe('You typed this in.')
    expect(stepsSourceLine({ ...day, steps: null, source: null, band: null }, true, null)).toMatch(/^No count yet/)
  })

  it('keeps the goal usable whatever is stored', () => {
    expect(stepGoalOf(8000)).toBe(8000)
    expect(stepGoalOf(10)).toBe(1000)
    expect(stepGoalOf(1e9)).toBe(50_000)
    for (const bad of [undefined, null, '9000', 0, -5, Number.NaN]) expect(stepGoalOf(bad)).toBe(DEFAULT_SETTINGS.stepGoal)
    expect(validSteps('5')).toBeNull()
  })
})
