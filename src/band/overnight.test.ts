/**
 * A connection that lasts the night: the phone locks with Ember open and the band stays connected.
 * In the morning, once Ember is in front again, it downloads by itself; a daily alarm whose time
 * has passed is renewed once on that same connection, after any download, and never twice for
 * the same alarm time, however it ends.
 * Synthetic data only; times are local, so the file runs in any time zone.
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

const MINUTE = 60_000
/** 22:00 local, the evening before. */
const NIGHT = new Date(2026, 11, 19, 22, 0).getTime()
/** 06:30 local the next morning, and the morning after. */
const WAKE = new Date(2026, 11, 20, 6, 30).getTime()
const NEXT = new Date(2026, 11, 21, 6, 30).getTime()
const AFTER_NEXT = new Date(2026, 11, 22, 6, 30).getTime()
/** How long after the alarm time the re-arm runs on a connection that lasts (DEFAULT_ALARM_TIMINGS.afterAlarmMs). */
const AFTER_ALARM = 10 * MINUTE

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

function rig() {
  const band = new FakeRealBand({ now: () => wall, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 15, recordsPerBatch: 20, stoppedRecordingAt: NIGHT + 3 * MINUTE })
  const tab = new FakeTab('aaaa')
  tab.visible = true
  const log = new BandLog({ persist: false })
  const c = new BandController({
    support: 'ok',
    autoStart: false,
    ownership: null,
    page: tab.page,
    pick: async () => band,
    remembered: async () => ({ transport: null, reason: 'none-granted', granted: 0 }),
    autoSyncStore: { get: async () => true, set: async () => undefined },
    alarmTimings: { rearmWaitMs: 150 },
    clientDeps: { now: () => wall, timings: TIMINGS, log, recompute: async () => undefined },
  })
  made.push(c)
  c.subscribe(() => undefined)
  const sent = (from: number, cmd: number) => band.commands.slice(from).filter((x) => x === cmd).length
  return { c, band, tab, sent, notes: () => log.entries().map((e) => e.text).join('\n') }
}

/** Tonight: connect, set a daily 06:30 alarm, then the first download by hand, which finishes. */
async function evening(r: ReturnType<typeof rig>): Promise<void> {
  await r.c.actions.connect()
  expect(r.c.getSnapshot().autoSync.skipped).toBe('never-completed')
  expect((await r.c.actions.setAlarm('06:30', 'daily')).outcome).toBe('confirmed')
  expect(r.band.sim.alarm).toBe(WAKE / 1000)
  wall += MINUTE
  await r.c.actions.syncNow()
  await until(() => r.c.getSnapshot().device?.fullSyncAt === wall)
  // The first re-arm of the connection has had its turn (the alarm was just set by hand).
  await sleep(400)
}

beforeEach(async () => {
  wall = NIGHT
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) {
    await c.actions.disconnect().catch(() => undefined)
    c.dispose()
  }
})

describe('a connection that lasts the night', () => {
  it('says after the first download that Ember downloads by itself from the next connection', async () => {
    const r = rig()
    await evening(r)
    expect(r.c.getSnapshot().autoSync).toEqual({
      enabled: true,
      running: false,
      skipped: 'first-finished',
      message: 'A download you started has finished, so Ember downloads by itself from the next time it connects.',
    })
    expect(r.notes()).toContain('automatic download: a download the person started has finished; Ember downloads by itself from the next connection')
  }, 20_000)

  it('downloads by itself once Ember is in front again in the morning, then renews the daily alarm once', async () => {
    const r = rig()
    await evening(r)

    // The phone locks with Ember open; the link stays up all night.
    r.tab.hide()
    await sleep(50)
    // 06:30: the band rings and reports it while connected (event 57). Nothing is sent to it then.
    wall = WAKE
    const ring = r.band.commands.length
    r.band.sim.checkAlarm()
    await until(() => r.c.getSnapshot().alarm.lastRan?.at === WAKE)
    expect(r.band.sim.alarm).toBeNull()
    await sleep(200)
    expect(r.sent(ring, Cmd.SET_ALARM_TIME)).toBe(0)

    // 07:05: Ember is in front again, on the same connection.
    wall = WAKE + 35 * MINUTE
    const before = r.band.commands.length
    r.tab.show()
    expect(r.c.getSnapshot().state).toBe('ready')
    expect(r.c.getSnapshot().autoSync.running).toBe(true)
    await until(() => r.c.getSnapshot().alarm.last?.action === 'renew')
    const sent = r.band.commands.slice(before)
    const set = sent.indexOf(Cmd.SET_ALARM_TIME)
    // The download first, every history request and acknowledgement of it; then the alarm, read back once.
    expect(r.sent(before, Cmd.SEND_HISTORICAL_DATA)).toBeGreaterThan(0)
    expect(sent.lastIndexOf(Cmd.SEND_HISTORICAL_DATA)).toBeLessThan(set)
    expect(sent.lastIndexOf(Cmd.HISTORICAL_DATA_RESULT)).toBeLessThan(set)
    expect(sent.slice(set)).toEqual([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME])
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    // Tomorrow's 06:30, set although the alarm was set by hand on this connection last night.
    expect(r.band.sim.alarm).toBe(NEXT / 1000)
    expect(r.c.getSnapshot().alarm.band).toMatchObject({ state: 'confirmed', wakeAt: NEXT })
    expect(r.c.getSnapshot().alarm.asked).toEqual({ time: '06:30', repeat: 'daily', enabled: true })
    expect(r.notes()).toContain('alarm: renewing the daily alarm for 06:30 (the download ended)')

    // Once for that alarm time: another download, and Ember in front again, send no more alarm commands.
    const later = r.band.commands.length
    wall += 20 * MINUTE
    await r.c.actions.syncNow()
    await r.c.afterDownload()
    r.tab.hide()
    r.tab.show()
    await sleep(300)
    expect(r.sent(later, Cmd.SET_ALARM_TIME)).toBe(0)
  }, 30_000)

  it('still downloads by itself when the renewal for the passed alarm time starts just before Ember is in front again', async () => {
    const r = rig()
    await evening(r)
    r.tab.hide()
    await sleep(50)

    // 06:39:58: the band reports that its 06:30 alarm ran; the renewal is due at 06:40.
    wall = WAKE + AFTER_ALARM - 2000
    r.band.sim.checkAlarm()
    await until(() => r.c.getSnapshot().alarm.lastRan?.at === WAKE)
    const before = r.band.commands.length
    // As the phone wakes the page, the renewal's timer runs first: its command is on its way to
    // the band (held here) when Ember is in front again.
    r.band.holdWhen = (cmd) => cmd === Cmd.SET_ALARM_TIME
    wall += 3000
    await until(() => r.band.heldCmds.includes(Cmd.SET_ALARM_TIME))
    r.tab.show()
    expect(r.c.getSnapshot().autoSync.skipped).not.toBe('alarm')
    r.band.open()

    // The renewal ends, then the download Ember decided on coming back in front runs.
    await until(() => r.c.getSnapshot().alarm.last?.action === 'renew')
    await until(() => r.c.getSnapshot().sync.outcome === 'complete' && r.c.getSnapshot().sync.automatic === true)
    expect(r.notes()).not.toContain('automatic download: not starting (alarm)')
    expect(r.band.sim.alarm).toBe(NEXT / 1000)
    const sent = r.band.commands.slice(before)
    expect(sent.indexOf(Cmd.GET_ALARM_TIME)).toBeLessThan(sent.indexOf(Cmd.SEND_HISTORICAL_DATA))
    // Once for that alarm time: the end of the download sends no more alarm commands.
    await r.c.afterDownload()
    await sleep(300)
    expect(r.sent(before, Cmd.SET_ALARM_TIME)).toBe(1)
  }, 30_000)

  it('renews by itself 10 minutes after the alarm time while Ember stays open, and only once for that time when the band does not answer', async () => {
    const r = rig()
    await evening(r)
    const start = r.band.commands.length

    // The band reports at 06:39:58 that its 06:30 alarm ran: the re-arm waits until 06:40.
    wall = WAKE + AFTER_ALARM - 2000
    r.band.sim.checkAlarm()
    await until(() => r.c.getSnapshot().alarm.lastRan?.at === WAKE)
    await sleep(100)
    expect(r.sent(start, Cmd.SET_ALARM_TIME)).toBe(0)
    wall += 3000
    await until(() => r.c.getSnapshot().alarm.last?.action === 'renew')
    expect(r.sent(start, Cmd.SET_ALARM_TIME)).toBe(1)
    expect(r.band.sim.alarm).toBe(NEXT / 1000)
    expect(r.notes()).toContain('alarm: renewing the daily alarm for 06:30 (the alarm time passed)')
    // No download ran for it.
    expect(r.sent(start, Cmd.SEND_HISTORICAL_DATA)).toBe(0)

    // The next morning, still connected, the band does not answer the renewal.
    const next = r.band.commands.length
    r.band.sim.faults.alarmSilent = 1
    wall = NEXT + AFTER_ALARM - 2000
    r.band.sim.checkAlarm()
    await until(() => r.c.getSnapshot().alarm.lastRan?.at === NEXT)
    wall += 3000
    await until(() => r.c.getSnapshot().alarm.notice !== null)
    expect(r.c.getSnapshot().alarm.notice).toMatch(/^The band didn't answer when Ember renewed the daily alarm for .+, so it may not go off\. Keep a phone alarm\.$/)
    expect(r.sent(next, Cmd.SET_ALARM_TIME)).toBe(1)
    // Never again for that alarm time on this connection: not after a download, not when Ember is in front again.
    wall += 20 * MINUTE
    await r.c.actions.syncNow()
    await r.c.afterDownload()
    r.tab.hide()
    r.tab.show()
    await sleep(300)
    expect(r.sent(next, Cmd.SET_ALARM_TIME)).toBe(1)
    expect(r.band.sim.alarm).not.toBe(AFTER_NEXT / 1000)

    // A new connection renews it as before.
    await r.c.actions.disconnect()
    wall += MINUTE
    await r.c.actions.reconnect()
    await until(() => r.c.getSnapshot().alarm.last?.action === 'renew' && r.c.getSnapshot().alarm.band.wakeAt === AFTER_NEXT)
    expect(r.band.sim.alarm).toBe(AFTER_NEXT / 1000)
  }, 30_000)
})
