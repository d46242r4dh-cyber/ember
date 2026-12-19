/**
 * The daily alarm after a time-zone change: a daily 06:30 set in Denver rings there, then the
 * phone is in London (7 hours east). That evening the automatic re-arm arms 06:30 London time,
 * the next morning there, rather than leaving the band without an alarm. The process moves to
 * Europe/London midway (TZ), and back afterwards. Synthetic data only.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import type { BandTimings } from './client'
import { Cmd } from './constants'
import { BandLog } from './log'
import { FakeRealBand, FakeTab } from './tabkit'
import { BandController } from './useBand'

const TIMINGS: BandTimings = {
  replyMs: 200,
  dataRangeMs: 300,
  historyIdleMs: 300,
  liveFlushMs: 1000,
  keepAliveMs: 60_000,
  preHistoryMs: 0,
  ackRetryMs: [5],
  partialFrameMs: 100,
  probeFlushMs: 20,
  busyAfterEndMs: 250,
  busyAfterStartMs: 300,
  busyAfterRequestMs: 300,
  strayFrameBusyMs: 80,
  startWatchdogMs: 200,
  quietRetryMs: 20,
  maxRequests: 3,
  lastRequestAfterMs: 300,
  alarmReplyMs: 200,
  buzzReplyMs: 300,
  alarmQuietMs: 60,
  checkLiveMs: 100,
}

// 2026-12-19 22:00 MST; 2026-12-20 06:30 MST = 13:30 UTC; 2026-12-20 22:00 GMT; 2026-12-21 06:30 GMT.
const NIGHT = Date.UTC(2026, 11, 20, 5, 0)
const WAKE = Date.UTC(2026, 11, 20, 13, 30)
const LONDON_EVENING = Date.UTC(2026, 11, 20, 22, 0)
const LONDON_MORNING = Date.UTC(2026, 11, 21, 6, 30)
const MINUTE = 60_000
const ORIGINAL_TZ = process.env.TZ

let wall = NIGHT
const made: BandController[] = []
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(5)
  }
}

function page(band: FakeRealBand, autoStart: boolean) {
  const tab = new FakeTab('aaaa')
  tab.visible = true
  const log = new BandLog({ persist: false })
  const c = new BandController({
    support: 'ok',
    autoStart,
    ownership: null,
    page: tab.page,
    pick: async () => band,
    remembered: async () => ({ transport: band, reason: 'id', granted: 1 }),
    alarmTimings: { rearmWaitMs: 150 },
    clientDeps: { now: () => wall, timings: TIMINGS, log, recompute: async () => undefined },
  })
  made.push(c)
  c.subscribe(() => undefined)
  return { c, tab, notes: () => log.entries().map((e) => e.text).join('\n') }
}

function restoreZone(): void {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
}

beforeEach(async () => {
  wall = NIGHT
  process.env.TZ = 'America/Denver'
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) {
    await c.actions.disconnect().catch(() => undefined)
    c.dispose()
  }
  restoreZone()
})

describe('the daily alarm after flying east', () => {
  it('Denver to London: the evening re-arm arms the first London morning', async () => {
    expect(new Date(WAKE).getTimezoneOffset()).toBe(420)
    const band = new FakeRealBand({ now: () => wall, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 15, recordsPerBatch: 20, stoppedRecordingAt: NIGHT + 3 * MINUTE })
    const night = page(band, false)
    await night.c.actions.connect()
    const set = await night.c.actions.setAlarm('06:30', 'daily')
    expect(set).toMatchObject({ outcome: 'confirmed', wakeUnix: WAKE / 1000 })
    wall += MINUTE
    await night.c.actions.syncNow()
    await until(() => night.c.getSnapshot().device?.fullSyncAt === wall)
    await sleep(400)
    night.tab.hide()
    night.tab.pageHide(false)
    await sleep(50)
    night.c.dispose()

    // The band rings at 06:30 Denver time; by the evening the phone is in London.
    wall = WAKE
    band.sim.checkAlarm()
    process.env.TZ = 'Europe/London'
    expect(new Date(LONDON_EVENING).getTimezoneOffset()).toBe(0)

    // 22:00 in London: the page opens, reconnects, downloads, then renews the daily alarm.
    wall = LONDON_EVENING
    const before = band.commands.length
    const evening = page(band, true)
    await until(() => evening.c.getSnapshot().alarm.last?.action === 'renew')
    const sent = band.commands.slice(before)
    expect(sent.filter((cmd) => cmd === Cmd.SET_ALARM_TIME).length).toBe(1)
    expect(band.sim.alarm).toBe(LONDON_MORNING / 1000)
    expect(evening.c.getSnapshot().alarm.band).toMatchObject({ state: 'confirmed', wakeAt: LONDON_MORNING })
    expect(evening.c.getSnapshot().alarm.notice).toBeNull()
    expect(evening.notes()).not.toContain('more than 26 hours away')
  }, 30_000)
})
