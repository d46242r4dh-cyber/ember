import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from './db'
import { startOfDayMs } from './dates'
import { ingestSamples, recomputeHealth } from './health/store'
import { hasBandData } from './queries'
import type { BandSample, ISODate } from './types'

const DAY: ISODate = '2026-06-10'
const HOUR = 3_600_000

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.dailyHealth.clear(), db.sleeps.clear(), db.profile.clear()])
})

describe('hasBandData', () => {
  it('is false on a device the band has left nothing on', async () => {
    expect(await hasBandData()).toBe(false)
  })

  it('counts minute rows: a first download that ends before 04:00 makes no day summary yet (IPH-5)', async () => {
    // Two hours of history in the night, downloaded at 03:05, before there is a finished night.
    const from = startOfDayMs(DAY) + HOUR
    const samples: BandSample[] = Array.from({ length: 720 }, (_, i) => ({ ts: Math.floor((from + i * 10_000) / 1000), hr: 58 + (i % 5), rr: [] }))
    const ingested = await ingestSamples(samples, 'history')
    expect(ingested.minutes).toBeGreaterThan(100)
    await recomputeHealth(ingested.days, startOfDayMs(DAY) + 3 * HOUR + 5 * 60_000)
    // What the Recover tab counted before: nothing, so it showed "Connect your band".
    expect((await db.dailyHealth.count()) + (await db.sleeps.count())).toBe(0)
    expect(await hasBandData()).toBe(true)
  })

  it('counts a day summary or a sleep without minute rows', async () => {
    await db.dailyHealth.put({ date: DAY, restingHr: 54, hrvMs: 60, sleepMin: 440, sleepScore: 85, computedAt: 0 })
    expect(await hasBandData()).toBe(true)
  })
})
