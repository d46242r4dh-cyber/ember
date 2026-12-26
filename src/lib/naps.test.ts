import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { MINUTE_MS } from './dates'
import { db } from './db'
import { recomputeHealth } from './health/store'
import { at, planDays } from './health/testkit'
import { NapError, napLength, napProblem, napSpan, removeNap, saveNap } from './naps'
import type { ISODate } from './types'

const DAY: ISODate = '2026-06-10'
const BEFORE: ISODate = '2026-06-09'
const NOW = at(DAY, 20)
const naps = async () => (await db.sleeps.orderBy('start').toArray()).filter((s) => s.isNap)
const main = () => db.sleeps.get(`sleep:${BEFORE}`)

/** Two days; a 45-minute nap at 14:00 on the first, when `nap`. */
async function seed(nap: boolean): Promise<void> {
  await db.hrMinutes.bulkPut(planDays(DAY, [{ awakeHr: 82, ...(nap ? { nap: { hour: 14, minutes: 45, hr: 58 } } : {}) }, { awakeHr: 82 }], 100))
}

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

describe('a nap the person marks', () => {
  it('is measured from the band: time lying awake is not sleep', async () => {
    await seed(true)
    const nap = await saveNap(at(BEFORE, 13, 30), at(BEFORE, 14, 45), undefined, NOW)
    expect(nap).toMatchObject({ date: BEFORE, isNap: true, method: 'manual', inBedMin: 75 })
    expect(nap.asleepMin).toBeGreaterThanOrEqual(38)
    expect(nap.asleepMin).toBeLessThanOrEqual(52)
    // In place of the one the band's data suggests, not beside it.
    expect(await naps()).toHaveLength(1)
  })

  it('counts whole until the band has synced, and is measured then', async () => {
    const nap = await saveNap(at(BEFORE, 13, 30), at(BEFORE, 14, 45), undefined, NOW)
    expect(nap.asleepMin).toBe(75)
    await seed(true)
    await recomputeHealth([BEFORE], NOW)
    const [measured, ...rest] = await naps()
    expect(rest).toEqual([])
    expect(measured).toMatchObject({ id: nap.id, start: nap.start, end: nap.end })
    expect(measured?.asleepMin).toBeLessThanOrEqual(52)
    const rows = await db.sleeps.toArray()
    await recomputeHealth([BEFORE], NOW)
    expect(await db.sleeps.toArray()).toEqual(rows)
  })

  it('leaves the night alone, and a long one is not taken for it', async () => {
    await seed(false)
    await recomputeHealth([BEFORE, DAY], NOW)
    const night = await main()
    const today = await db.dailyHealth.get(BEFORE)
    expect(night).toBeDefined()
    await saveNap(at(BEFORE, 14), at(BEFORE, 14, 30), undefined, NOW)
    expect(await main()).toEqual(night)
    expect(await db.dailyHealth.get(BEFORE)).toEqual(today)

    await Promise.all(db.tables.map((table) => table.clear()))
    // Only an afternoon of data: three still hours that end inside the hours searched for a night.
    await db.hrMinutes.bulkPut(planDays(DAY, [{ awakeHr: 82, nap: { hour: 9, minutes: 180, hr: 58 } }], 100).filter((r) => r.t >= at(DAY, 8)))
    await saveNap(at(DAY, 9), at(DAY, 12), undefined, NOW)
    expect((await db.sleeps.toArray()).map((s) => s.isNap)).toEqual([true])
  })

  it('lowers the sleep needed the next night', async () => {
    const plans = Array.from({ length: 6 }, (_, i) => ({ awakeHr: 82, wake: 5, ...(i === 4 ? { nap: { hour: 13, minutes: 120, hr: 58 } } : {}) }))
    await db.hrMinutes.bulkPut(planDays(DAY, plans, 100))
    await recomputeHealth(['2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08', BEFORE, DAY], NOW)
    for (const found of await naps()) await removeNap(found, NOW)
    const without = (await db.dailyHealth.get(DAY))?.sleepScore ?? 0
    expect(without).toBeGreaterThan(0)
    await saveNap(at(BEFORE, 13), at(BEFORE, 15), undefined, NOW)
    expect((await db.dailyHealth.get(DAY))?.sleepScore ?? 0).toBeGreaterThan(without)
  })

  it('is refused over the night or another marked nap, and moves when edited', async () => {
    await seed(false)
    await recomputeHealth([BEFORE], NOW)
    await expect(saveNap(at(BEFORE, 3), at(BEFORE, 4), undefined, NOW)).rejects.toMatchObject({ problem: 'overlap' })
    const nap = await saveNap(at(BEFORE, 14), at(BEFORE, 15), undefined, NOW)
    await expect(saveNap(at(BEFORE, 14, 30), at(BEFORE, 15, 30), undefined, NOW)).rejects.toBeInstanceOf(NapError)
    await saveNap(at(BEFORE, 14, 30), at(BEFORE, 15, 30), nap.id, NOW)
    expect((await naps()).map((n) => n.start)).toEqual([at(BEFORE, 14, 30)])
  })
})

describe('a possible nap', () => {
  it('becomes the person\'s own when kept', async () => {
    await seed(true)
    await recomputeHealth([BEFORE], NOW)
    const [found] = await naps()
    if (!found) throw new Error('no nap found')
    await saveNap(found.start, found.end, found.id, NOW)
    expect(await naps()).toMatchObject([{ start: found.start, end: found.end, method: 'manual' }])
  })

  it('stays away once it was no nap, until that is undone', async () => {
    await seed(true)
    await recomputeHealth([BEFORE], NOW)
    const [found] = await naps()
    if (!found) throw new Error('no nap found')
    const undo = await removeNap(found, NOW)
    await recomputeHealth([BEFORE], NOW)
    expect(await naps()).toEqual([])
    await undo()
    expect(await naps()).toEqual([found])
  })

  it('does not trip over a damaged note about one', async () => {
    await seed(true)
    await db.kv.bulkPut([{ key: 'nap:not:1', value: null }, { key: 'nap:not:2', value: {} }])
    await recomputeHealth([BEFORE], NOW)
    expect(await naps()).toHaveLength(1)
  })
})

describe('times', () => {
  it('reads clock times on the day of waking', () => {
    expect(napSpan(DAY, '14:05', '14:40')).toEqual({ start: at(DAY, 14, 5), end: at(DAY, 14, 40) })
    expect(napSpan(DAY, '23:40', '00:20')).toEqual({ start: at(BEFORE, 23, 40), end: at(DAY, 0, 20) })
    expect(napSpan(DAY, '', '14:40')).toBeNull()
  })

  it('says what cannot be a nap', () => {
    expect(napProblem(NOW - 30 * MINUTE_MS, NOW, NOW)).toBeNull()
    expect(napProblem(NOW, NOW, NOW)).toBe('too-short')
    expect(napProblem(NOW, NOW + MINUTE_MS, NOW)).toBe('future')
    expect(napProblem(NOW - 361 * MINUTE_MS, NOW, NOW)).toBe('too-long')
    expect(napLength({ asleepMin: 32, inBedMin: 45 })).toBe('32 min of 45 min')
    expect(napLength({ asleepMin: 45, inBedMin: 45 })).toBe('45 min')
  })
})
