/**
 * The band alarm as the screen uses it: BandController keeps what the person asked for in kv
 * 'band:alarm', re-arms a daily alarm once per connection after the download, turns a one-time
 * alarm off after its time (or on the band's report that it ran), changes the repeat of an alarm
 * that is on without sending anything, and reports event 57 only for an alarm it armed.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { getKv, setKv } from '@/lib/settings'
import { DAILY_REARM_GAP_MS, nextWakeInstant } from './alarmtime'
import { ALARM_CAVEAT, ALARM_NEEDS_CONNECTION, ALARM_STOP_HINT, ALARM_UNSUPPORTED_WHOOP4 } from './client'
import type { BandTimings } from './client'
import { Cmd } from './constants'
import { BandLog } from './log'
import { saveDevice } from './store'
import { FakeRealBand, FakeTab } from './tabkit'
import { ALARM_KEY, BandController } from './useBand'
import type { BandAlarmSnapshot, StoredBandAlarm } from './useBand'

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
}

/** 10:00 local on a fixed day. */
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const MINUTE = 60_000

/** A time as this device writes it ("6:30 AM" in en-US), worked out apart from the code under test. */
const shown = (ms: number) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(ms)

let wall = T0
const made: BandController[] = []

interface Rig {
  c: BandController
  band: FakeRealBand
  page: FakeTab
  notes: () => string
  /** SET_ALARM_TIME frames that reached the band. */
  sets: () => number
  /** Every alarm section the screen would have seen. */
  seen: BandAlarmSnapshot[]
}

function rig(options: { band?: FakeRealBand; rearmWaitMs?: number } = {}): Rig {
  const band = options.band ?? new FakeRealBand({ now: () => wall, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 15 })
  const page = new FakeTab('aaaa')
  page.visible = true
  const log = new BandLog({ persist: false })
  const c = new BandController({
    support: 'ok',
    autoStart: false,
    ownership: null,
    page: page.page,
    pick: async () => band,
    alarmTimings: { rearmWaitMs: options.rearmWaitMs ?? 150 },
    clientDeps: { now: () => wall, timings: TIMINGS, log, recompute: async () => undefined },
  })
  made.push(c)
  const seen: BandAlarmSnapshot[] = []
  c.subscribe(() => seen.push(c.getSnapshot().alarm))
  return {
    c,
    band,
    page,
    seen,
    notes: () =>
      log
        .entries()
        .map((e) => e.text)
        .join('\n'),
    sets: () => band.commands.filter((cmd) => cmd === Cmd.SET_ALARM_TIME).length,
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(5)
  }
}

function at(hhmm: string, from = T0): number {
  const instant = nextWakeInstant(hhmm, from)
  if (instant === null) throw new Error(`no instant for ${hhmm}`)
  return instant
}

const stored = () => getKv<StoredBandAlarm | null>(ALARM_KEY, null)

beforeEach(async () => {
  wall = T0
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) {
    await c.actions.disconnect()
    c.dispose()
  }
})

describe('the band alarm in the controller', () => {
  it('needs a connection, then keeps what the person asked for and what the band said in kv band:alarm', async () => {
    const r = rig()
    expect(r.c.getSnapshot().alarm).toMatchObject({ supported: 'unknown', reason: ALARM_NEEDS_CONNECTION, asked: null, band: { state: 'none' } })
    // Without a connection nothing is sent and nothing changes.
    expect(await r.c.actions.setAlarm('06:30', 'daily')).toMatchObject({ outcome: 'blocked', message: 'Connect to the band to set its alarm.' })
    expect(r.c.getSnapshot().alarm.last).toMatchObject({ action: 'set', outcome: 'blocked', message: 'Connect to the band to set its alarm.' })
    expect(await stored()).toBeNull()

    await r.c.actions.connect()
    expect(r.c.getSnapshot().alarm).toMatchObject({ supported: 'yes', reason: null })
    const result = await r.c.actions.setAlarm('06:30', 'daily')
    expect(result.outcome).toBe('confirmed')
    const wake = at('06:30')
    expect(await stored()).toEqual({ time: '06:30', repeat: 'daily', enabled: true, deviceId: 'band-1', armedAt: wake, armedState: 'confirmed', armedWhen: T0, armedBefore: null, ranAt: null })
    const alarm = r.c.getSnapshot().alarm
    expect(alarm).toMatchObject({ asked: { time: '06:30', repeat: 'daily', enabled: true }, band: { state: 'confirmed', wakeAt: wake, at: T0 }, busy: false, lastRan: null, notice: null })
    expect(alarm.last).toMatchObject({ action: 'set', outcome: 'confirmed', message: `The band accepted an alarm for ${shown(wake)} tomorrow. ${ALARM_CAVEAT} ${ALARM_STOP_HINT}` })
    // The screen saw it busy while the band answered.
    expect(r.seen.some((a) => a.busy)).toBe(true)

    // Turned off: kept, with what the band said.
    expect((await r.c.actions.clearAlarm()).outcome).toBe('cleared')
    expect(await stored()).toMatchObject({ time: '06:30', enabled: false, armedAt: wake, armedState: 'cleared' })
    expect(r.c.getSnapshot().alarm).toMatchObject({ asked: { enabled: false }, band: { state: 'cleared' } })
    // A refusal is kept as what the band said, next to what the person asked for.
    r.band.sim.faults.alarmRefuse = 11
    const refused = await r.c.actions.setAlarm('07:00', 'once')
    expect(refused.outcome).toBe('refused')
    expect(await stored()).toMatchObject({ time: '07:00', repeat: 'once', enabled: true, armedAt: at('07:00'), armedState: 'refused' })
    // Nothing is armed again by itself on this connection: the person set it by hand.
    await sleep(300)
    expect(r.sets()).toBe(2)
  })

  it('re-arms a daily alarm once per connection, after the download of that connection', async () => {
    const r = rig()
    await r.c.actions.connect()
    expect((await r.c.actions.setAlarm('10:05', 'daily')).outcome).toBe('confirmed')
    const first = at('10:05')
    await r.c.actions.disconnect()

    // The alarm runs at 10:05 while Ember is closed; the person opens it at 10:07.
    wall = T0 + 7 * MINUTE
    r.band.sim.checkAlarm()
    expect(r.band.sim.alarm).toBeNull()
    await r.c.actions.reconnect()
    const before = r.band.commands.length
    await r.c.actions.syncNow()
    await until(() => r.c.getSnapshot().alarm.last?.action === 'renew')
    const after = r.band.commands.slice(before)
    const set = after.indexOf(Cmd.SET_ALARM_TIME)
    // After every history request and acknowledgement of the download, then read back once.
    expect(after).toContain(Cmd.HISTORICAL_DATA_RESULT)
    expect(after.lastIndexOf(Cmd.SEND_HISTORICAL_DATA)).toBeLessThan(set)
    expect(after.lastIndexOf(Cmd.HISTORICAL_DATA_RESULT)).toBeLessThan(set)
    expect(after.slice(set)).toEqual([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME])
    expect(r.sets()).toBe(2)

    // Tomorrow's 10:05, never a second one the same day.
    const next = at('10:05', first + DAILY_REARM_GAP_MS)
    expect(next - first).toBe(24 * 3_600_000)
    expect(r.band.sim.alarm).toBe(next / 1000)
    expect(await stored()).toMatchObject({ time: '10:05', repeat: 'daily', enabled: true, armedAt: next, armedState: 'confirmed', armedBefore: first })
    expect(r.c.getSnapshot().alarm.last).toMatchObject({ action: 'renew', outcome: 'confirmed', message: `The band accepted an alarm for ${shown(next)} tomorrow. ${ALARM_CAVEAT} ${ALARM_STOP_HINT}` })
    // The download brought the band's report that the alarm ran.
    expect(r.c.getSnapshot().alarm.lastRan).toEqual({ at: first, message: `The band reported that its alarm ran at ${shown(first)}.` })
    expect(r.notes()).toContain('alarm: renewing the daily alarm for 10:05 (the download ended)')

    // Once per connection: another download does not arm it again.
    await r.c.actions.syncNow()
    await r.c.afterDownload()
    await sleep(300)
    expect(r.sets()).toBe(2)

    // A connection with no download: the re-arm runs by itself a moment after it is ready, for the same instant.
    await r.c.actions.disconnect()
    await r.c.actions.reconnect()
    await until(() => r.sets() === 3)
    await until(() => r.c.getSnapshot().alarm.band.at === wall && !r.c.getSnapshot().alarm.busy)
    expect(r.band.sim.alarm).toBe(next / 1000)
    expect(r.notes()).toContain('alarm: renewing the daily alarm for 10:05 (no download started)')
  })

  it('lets the automatic sync hold the re-arm until its download has ended', async () => {
    const r = rig({ rearmWaitMs: 80 })
    await r.c.actions.connect()
    await r.c.actions.setAlarm('10:05', 'daily')
    await r.c.actions.disconnect()
    wall = T0 + 7 * MINUTE
    await r.c.actions.reconnect()
    r.c.expectDownload()
    await sleep(300)
    expect(r.sets()).toBe(1)
    await r.c.afterDownload()
    expect(r.sets()).toBe(2)
    expect(r.band.sim.alarm).toBe(at('10:05', T0 + 7 * MINUTE) / 1000)
    await r.c.afterDownload()
    expect(r.sets()).toBe(2)
  })

  it('leaves a short notice and changes nothing else when the re-arm fails', async () => {
    const r = rig()
    await r.c.actions.connect()
    await r.c.actions.setAlarm('10:05', 'daily')
    const kept = await stored()
    const last = r.c.getSnapshot().alarm.last
    await r.c.actions.disconnect()
    wall = T0 + 7 * MINUTE
    r.band.sim.faults.alarmSilent = 1
    await r.c.actions.reconnect()
    await until(() => r.c.getSnapshot().alarm.notice !== null)
    expect(r.c.getSnapshot().alarm.notice).toBe(`The band didn't answer when Ember renewed the daily alarm for ${shown(at('10:05'))}, so it may not go off. Keep a phone alarm.`)
    expect(await stored()).toEqual(kept)
    expect(r.c.getSnapshot().alarm.last).toBe(last)
    expect(r.c.getSnapshot().alarm.asked).toEqual({ time: '10:05', repeat: 'daily', enabled: true })
    // Written once, never again on this connection.
    await sleep(300)
    expect(r.sets()).toBe(2)
  })

  it('turns a one-time alarm off once its time has passed, and never arms it again', async () => {
    const r = rig()
    await r.c.actions.connect()
    await r.c.actions.setAlarm('10:05', 'once')
    expect(r.c.getSnapshot().alarm.asked).toEqual({ time: '10:05', repeat: 'once', enabled: true })
    await r.c.actions.disconnect()
    wall = T0 + 6 * MINUTE
    await r.c.actions.reconnect()
    await until(() => r.c.getSnapshot().alarm.asked?.enabled === false)
    await sleep(300)
    expect(await stored()).toMatchObject({ repeat: 'once', enabled: false })
    expect(r.notes()).toContain('alarm: the time of the one-time alarm has passed; it is off now')
    expect(r.sets()).toBe(1)
  })

  it('keeps a new one-time alarm on when the band reports that the alarm before it ran', async () => {
    const r = rig()
    await r.c.actions.connect()
    expect((await r.c.actions.setAlarm('10:03', 'once')).outcome).toBe('confirmed')
    await r.c.actions.disconnect()
    // The 10:03 alarm runs while Ember is closed; the band keeps event 57 for its next download.
    wall = T0 + 4 * MINUTE
    r.band.sim.checkAlarm()
    expect(r.band.sim.alarm).toBeNull()
    await r.c.actions.reconnect()
    await until(() => r.c.getSnapshot().alarm.asked?.enabled === false)
    // A new one-time alarm for 10:30, set by hand before the download.
    expect((await r.c.actions.setAlarm('10:30', 'once')).outcome).toBe('confirmed')
    const wake = at('10:30', wall)
    expect(r.band.sim.alarm).toBe(wake / 1000)
    // The download brings the band's report that the 10:03 alarm ran: shown, and nothing else changes.
    await r.c.actions.syncNow()
    await until(() => r.c.getSnapshot().alarm.lastRan !== null)
    await sleep(50)
    expect(r.c.getSnapshot().alarm.lastRan?.at).toBe(at('10:03'))
    expect(r.band.sim.alarm).toBe(wake / 1000)
    expect(r.c.getSnapshot().alarm.asked).toEqual({ time: '10:30', repeat: 'once', enabled: true })
    expect(await stored()).toMatchObject({ time: '10:30', repeat: 'once', enabled: true, armedAt: wake, armedBefore: at('10:03'), ranAt: at('10:03') })
  })

  it("turns a one-time alarm off on the band's report that this very alarm ran", async () => {
    const r = rig()
    await r.c.actions.connect()
    expect((await r.c.actions.setAlarm('10:03', 'once')).outcome).toBe('confirmed')
    await r.c.actions.disconnect()
    // The band's report arrives with the next download, while this device's clock still reads 10:02:30.
    wall = T0 + 3 * MINUTE
    r.band.sim.checkAlarm()
    wall = T0 + 2.5 * MINUTE
    await r.c.actions.reconnect()
    await r.c.actions.syncNow()
    await until(() => r.c.getSnapshot().alarm.lastRan !== null)
    await until(() => r.c.getSnapshot().alarm.asked?.enabled === false)
    expect(await stored()).toMatchObject({ time: '10:03', repeat: 'once', enabled: false, ranAt: at('10:03') })
  })

  it('changes the repeat of an alarm that is on here only, sends nothing, and the daily re-arm follows it', async () => {
    const r = rig()
    // Nothing is on, and nothing is connected: nothing changes.
    expect(await r.c.actions.setAlarmRepeat('daily')).toBe(false)
    await r.c.actions.connect()
    expect(await r.c.actions.setAlarmRepeat('daily')).toBe(false)
    expect(await stored()).toBeNull()

    expect((await r.c.actions.setAlarm('10:05', 'once')).outcome).toBe('confirmed')
    const first = at('10:05')
    const sent = r.band.commands.length
    expect(await r.c.actions.setAlarmRepeat('once')).toBe(false)
    expect(await r.c.actions.setAlarmRepeat('daily')).toBe(true)
    // Kept here, with what the band said unchanged; nothing written to the band for it.
    expect(r.c.getSnapshot().alarm).toMatchObject({ asked: { time: '10:05', repeat: 'daily', enabled: true }, band: { state: 'confirmed', wakeAt: first } })
    expect(await stored()).toMatchObject({ time: '10:05', repeat: 'daily', enabled: true, armedAt: first, armedState: 'confirmed' })
    expect(r.band.commands.length).toBe(sent)
    expect(r.notes()).toContain('alarm: repeat changed by hand to daily (nothing sent to the band)')
    // Nor by the re-arm on this connection: the person changed the alarm by hand on it.
    await sleep(300)
    expect(r.sets()).toBe(1)

    // The alarm runs at 10:05; on the next connection Ember sets tomorrow's, as for any daily alarm.
    await r.c.actions.disconnect()
    wall = T0 + 7 * MINUTE
    r.band.sim.checkAlarm()
    await r.c.actions.reconnect()
    await until(() => r.sets() === 2)
    await until(() => r.c.getSnapshot().alarm.band.wakeAt === first + 24 * 3_600_000)

    // Back to once: the band keeps tomorrow's alarm, and it turns off here once that has passed.
    expect(await r.c.actions.setAlarmRepeat('once')).toBe(true)
    expect(r.c.getSnapshot().alarm.asked).toEqual({ time: '10:05', repeat: 'once', enabled: true })
    expect(r.sets()).toBe(2)
    await r.c.actions.disconnect()
    expect(await r.c.actions.setAlarmRepeat('daily')).toBe(false)
    expect(r.c.getSnapshot().alarm.asked?.repeat).toBe('once')
  })

  it('sends the same alarm again by hand (Set again), and never by itself for it', async () => {
    const r = rig()
    await r.c.actions.connect()
    expect((await r.c.actions.setAlarm('06:30', 'daily')).outcome).toBe('confirmed')
    // Nothing more is sent by itself on this connection, whatever the official WHOOP app may have done since.
    await sleep(300)
    expect(r.sets()).toBe(1)
    // A tap on Set again: the same alarm once more, with its read-back, under the same rules.
    const before = r.band.commands.length
    expect((await r.c.actions.setAlarm('06:30', 'daily')).outcome).toBe('confirmed')
    expect(r.band.commands.slice(before).filter((cmd) => cmd === Cmd.SET_ALARM_TIME || cmd === Cmd.GET_ALARM_TIME)).toEqual([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME])
    expect(r.sets()).toBe(2)
    expect(r.band.sim.alarm).toBe(at('06:30') / 1000)
    expect(await stored()).toMatchObject({ time: '06:30', repeat: 'daily', enabled: true, armedAt: at('06:30'), armedState: 'confirmed' })
  })

  it('reports that the alarm ran only for an event 57 stamped at or after an alarm Ember armed', async () => {
    const band = new FakeRealBand({ now: () => wall, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 15 })
    const r = rig({ band })
    await r.c.actions.connect()
    await r.c.actions.setAlarm('10:03', 'daily')
    await r.c.actions.disconnect()
    // The alarm runs at 10:03; meanwhile this device's record says Ember armed 10:05 (another visit set it).
    wall = T0 + 4 * MINUTE
    band.sim.checkAlarm()
    const record = await stored()
    if (!record) throw new Error('no record')
    await setKv(ALARM_KEY, { ...record, armedAt: at('10:05'), armedBefore: null })
    r.c.dispose()
    const later = rig({ band })
    await later.c.start()
    await later.c.actions.connect()
    await later.c.actions.syncNow()
    await until(() => later.notes().includes("alarm event: the band's alarm ran (57)"))
    await sleep(50)
    expect(later.c.getSnapshot().alarm.lastRan).toBeNull()
    expect(later.notes()).toContain('alarm: the band reported that an alarm ran, at a time that matches no alarm Ember set; not shown')
    expect((await stored())?.ranAt).toBeNull()
  })

  it('keeps a test buzz 10 minutes away from an alarm set on an earlier visit', async () => {
    const band = new FakeRealBand({ now: () => wall, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 15 })
    const r = rig({ band })
    await r.c.actions.connect()
    await r.c.actions.setAlarm('10:08', 'once')
    await r.c.actions.disconnect()
    r.c.dispose()
    // A new visit: its client never armed anything, the record did.
    const later = rig({ band })
    await later.c.start()
    await later.c.actions.connect()
    const buzz = await later.c.actions.testBuzz()
    expect(buzz).toMatchObject({ outcome: 'blocked', message: "The band's alarm is due within 10 minutes, so Ember won't buzz the band now: a buzz could get in the way of the alarm." })
    expect(later.c.getSnapshot().alarm.last).toMatchObject({ action: 'buzz', outcome: 'blocked' })
    expect(band.commands).not.toContain(Cmd.RUN_HAPTIC_PATTERN_MAVERICK)
  })

  it('never carries an alarm to another band, and says a WHOOP 4.0 has none', async () => {
    await setKv(ALARM_KEY, { time: '10:05', repeat: 'daily', enabled: true, deviceId: 'another-band', armedAt: null, armedState: 'confirmed', armedWhen: null, armedBefore: null, ranAt: null })
    const r = rig()
    await r.c.start()
    await r.c.actions.connect()
    await sleep(400)
    expect(r.sets()).toBe(0)
    expect(r.c.getSnapshot().alarm).toMatchObject({ supported: 'yes', asked: null, band: { state: 'none' } })

    await db.devices.clear()
    await saveDevice('band-4', { name: 'WHOOP 4A0000001', generation: 'whoop4', lastSeenAt: T0 })
    const whoop4 = rig()
    await whoop4.c.start()
    expect(whoop4.c.getSnapshot().alarm).toMatchObject({ supported: 'no', reason: ALARM_UNSUPPORTED_WHOOP4 })
  })
})
