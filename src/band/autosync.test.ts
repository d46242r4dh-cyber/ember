/**
 * The automatic download after connecting (h-sync-review.md 4.2, as adapted for Ember): when a
 * connection becomes ready in the tab that owns the band, BandController starts a normal
 * download by itself, but only when the switch is on, a download the person started has finished
 * on this band before, the last finished one is at least 15 minutes old, and nothing else runs (a
 * download or its wait, a trial, an alarm command). The daily alarm re-arm waits for it.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { getKv } from '@/lib/settings'
import type { BandTimings } from './client'
import { Cmd } from './constants'
import { BandLog } from './log'
import { saveDevice } from './store'
import type { DownloadNote } from './store'
import { ChannelHub, FakeRealBand, FakeTab, LockHub, tabEnv } from './tabkit'
import { AUTO_SYNC_KEY, BandController } from './useBand'
import type { AutoSyncStore, AutoSyncTimings } from './useBand'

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

/** 10:00 local on a fixed day. */
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE

let wall = T0
const made: BandController[] = []

interface Rig {
  c: BandController
  band: FakeRealBand
  page: FakeTab
  log: BandLog
  /** The switch as its store keeps it (null: never set). */
  flag: { on: boolean | null }
  notes: () => string
}

function newBand(): FakeRealBand {
  return new FakeRealBand({ now: () => wall, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 200, recordsPerBatch: 20 })
}

/** One page with the band. `kv`: the switch is kept where the app keeps it (kv band:autoSync). */
function rig(options: { band?: FakeRealBand; on?: boolean | null; kv?: boolean; timings?: Partial<AutoSyncTimings> } = {}): Rig {
  const band = options.band ?? newBand()
  const page = new FakeTab('aaaa')
  const log = new BandLog({ persist: false })
  const flag = { on: options.on ?? null }
  const store: AutoSyncStore = {
    get: async () => flag.on,
    set: async (on) => {
      flag.on = on
    },
  }
  const c = new BandController({
    support: 'ok',
    autoStart: false,
    ownership: null,
    page: page.page,
    pick: async () => band,
    // A new page finds no band by itself here: these tests connect by tapping.
    remembered: async () => ({ transport: null, reason: 'none-granted', granted: 0 }),
    ...(options.kv ? {} : { autoSyncStore: store }),
    ...(options.timings ? { autoSyncTimings: options.timings } : {}),
    alarmTimings: { rearmWaitMs: 150 },
    clientDeps: { now: () => wall, timings: TIMINGS, log, recompute: async () => undefined },
  })
  made.push(c)
  return { c, band, page, log, flag, notes: () => log.entries().map((e) => e.text).join('\n') }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(5)
  }
}

/** What a download the person started leaves on the band's record when it has finished. */
function finishedAt(at: number, lastDownload: DownloadNote = { outcome: 'complete', at, records: 120 }): Promise<unknown> {
  return saveDevice('band-1', { name: 'WHOOP 5AG0000001', generation: 'whoop5', lastSeenAt: at, fullSyncAt: at, lastDownload })
}

/** History requests that reached the band, from command number `from` on. */
function asked(band: FakeRealBand, from = 0): number {
  return band.commands.slice(from).filter((cmd) => cmd === Cmd.SEND_HISTORICAL_DATA).length
}

/** Acknowledgements of history batches that reached the band, from command number `from` on. */
function acked(band: FakeRealBand, from = 0): number {
  return band.commands.slice(from).filter((cmd) => cmd === Cmd.HISTORICAL_DATA_RESULT).length
}

/** Runs `run` once, right after the next connection is ready (the controller has heard of it first): a tap at that moment. */
function atReady(c: BandController, run: () => void): void {
  const stop = c.client.on('state', ({ state }) => {
    if (state !== 'ready') return
    stop()
    queueMicrotask(run)
  })
}

/** Resolves once no download runs or is about to start by itself, and no alarm command waits. */
async function settled(c: BandController): Promise<void> {
  await until(() => !c.getSnapshot().autoSync.running && !c.client.work.download && !c.client.work.alarm && !c.client.sync.running)
}

function skips(r: Rig, why: string): number {
  return r.notes().split('\n').filter((line) => line === `automatic download: not starting (${why})`).length
}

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

describe('the automatic download after connecting', () => {
  it('waits for a download the person started to finish, then downloads by itself once the last one is 15 minutes old', async () => {
    const r = rig()
    await r.c.actions.connect()
    // Nothing has finished from this band yet: the person starts the first download.
    expect(r.c.getSnapshot().autoSync).toEqual({
      enabled: true,
      running: false,
      skipped: 'never-completed',
      message: 'Ember downloads by itself once a download you started has finished. Start the first one yourself and keep Ember open in front until it ends.',
    })
    await sleep(150)
    expect(asked(r.band)).toBe(0)
    // A trial does not count: it acknowledges nothing.
    await r.c.actions.syncNow({ dryRun: true })
    await until(() => r.c.getSnapshot().device?.lastDownload?.outcome === 'dry-run')
    expect(r.c.getSnapshot().device?.fullSyncAt).toBeUndefined()
    await r.c.actions.syncNow()
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: false })
    await until(() => r.c.getSnapshot().device?.fullSyncAt === T0)
    await r.c.actions.disconnect()

    // 14 minutes later: too soon.
    wall = T0 + 14 * MINUTE
    let from = r.band.commands.length
    await r.c.actions.reconnect()
    expect(r.c.getSnapshot().autoSync).toEqual({ enabled: true, running: false, skipped: 'recent', message: 'The last download finished less than 15 minutes ago.' })
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
    expect(skips(r, 'recent')).toBe(1)
    await r.c.actions.disconnect()

    // 16 minutes after it: a normal download, by itself.
    wall = T0 + 16 * MINUTE
    from = r.band.commands.length
    await r.c.actions.reconnect()
    expect(r.c.getSnapshot().autoSync).toEqual({ enabled: true, running: true, skipped: null, message: null })
    await settled(r.c)
    expect(asked(r.band, from)).toBeGreaterThan(0)
    // Never a trial: the batches were acknowledged.
    expect(acked(r.band, from)).toBeGreaterThan(0)
    expect(r.c.getSnapshot().sync).toMatchObject({ running: false, outcome: 'complete', automatic: true })
    expect(r.c.getSnapshot().sync.message).toMatch(/^Downloaded .+\.$/)
    expect(r.c.getSnapshot().autoSync).toEqual({ enabled: true, running: false, skipped: null, message: null })
    expect(r.notes()).toContain('automatic download: starting (last full download 0.3 h ago)')
    expect(r.notes()).toMatch(/download ended: complete, .*, automatic/)
    await until(() => r.c.getSnapshot().device?.fullSyncAt === T0 + 16 * MINUTE)
    expect(r.c.getSnapshot().device?.lastDownload).toMatchObject({ outcome: 'complete', at: T0 + 16 * MINUTE, automatic: true })

    // Right after it, the next connection is too soon again.
    await r.c.actions.disconnect()
    from = r.band.commands.length
    await r.c.actions.reconnect()
    expect(r.c.getSnapshot().autoSync.skipped).toBe('recent')
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
  })

  it('downloads nothing by itself while the switch is off, and keeps the switch in kv band:autoSync', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig({ kv: true })
    expect(r.c.getSnapshot().autoSync.enabled).toBe(true)
    r.c.actions.setAutoSync(false)
    expect(r.c.getSnapshot().autoSync).toMatchObject({ enabled: false, running: false })
    await r.c.actions.connect()
    expect(r.c.getSnapshot().autoSync).toEqual({ enabled: false, running: false, skipped: 'off', message: 'Automatic download is off, so Ember downloads only when you ask.' })
    await sleep(150)
    expect(asked(r.band)).toBe(0)
    expect(await getKv(AUTO_SYNC_KEY, null)).toEqual({ on: false, changedAt: expect.any(Number) })
    expect(r.notes()).toContain('automatic download: switched off')

    // Another page reads the switch back as it was left, and downloads once it is on again.
    const next = rig({ kv: true, band: newBand() })
    await next.c.start()
    expect(next.c.getSnapshot().autoSync.enabled).toBe(false)
    next.c.actions.setAutoSync(true)
    // The first acknowledgement waits behind another Bluetooth step, so the download is surely running below.
    next.band.holdWhen = (cmd) => cmd === Cmd.HISTORICAL_DATA_RESULT
    await next.c.actions.connect()
    expect(next.c.getSnapshot().autoSync).toMatchObject({ enabled: true, running: true, skipped: null })
    await until(() => next.band.heldCmds.length > 0)
    // Switching it off while the download runs does not stop the download (Cancel does).
    next.c.actions.setAutoSync(false)
    next.band.open()
    await settled(next.c)
    expect(next.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    expect(await getKv(AUTO_SYNC_KEY, null)).toMatchObject({ on: false })
  })

  it('never starts a second download: not beside one the person started, its wait for the band, or a trial', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig()

    // The person taps Download the moment the band connects.
    atReady(r.c, () => void r.c.actions.syncNow())
    await r.c.actions.connect()
    await settled(r.c)
    expect(r.c.getSnapshot().autoSync).toMatchObject({ running: false, skipped: 'busy', message: 'A download was already running.' })
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: false })
    expect(skips(r, 'busy')).toBe(1)

    // The person's download waits for the band to leave an earlier transfer.
    await r.c.actions.disconnect()
    wall += 20 * MINUTE
    let waited = false
    const stop = r.c.client.on('sync', (p) => {
      if (p.wait) waited = true
    })
    atReady(r.c, () => {
      r.c.client.assumeBandBusy('an earlier transfer may still be running')
      void r.c.actions.syncNow()
    })
    await r.c.actions.reconnect()
    await settled(r.c)
    stop()
    expect(waited).toBe(true)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: false })
    expect(skips(r, 'busy')).toBe(2)

    // A trial: it acknowledges nothing, and no download starts by itself after it on that connection.
    await r.c.actions.disconnect()
    wall += 20 * MINUTE
    const from = r.band.commands.length
    atReady(r.c, () => void r.c.actions.syncNow({ dryRun: true }))
    await r.c.actions.reconnect()
    await settled(r.c)
    await sleep(200)
    expect(r.c.getSnapshot().sync.outcome).toBe('dry-run')
    expect(acked(r.band, from)).toBe(0)
    expect(skips(r, 'busy')).toBe(3)
    expect(r.notes()).not.toContain('automatic download: starting')
  })

  it('never starts while an alarm command waits for the band, nor after it on that connection', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig()
    // The person taps Test buzz the moment the band connects.
    atReady(r.c, () => void r.c.client.testBuzz())
    await r.c.actions.connect()
    await settled(r.c)
    expect(r.band.commands).toContain(Cmd.RUN_HAPTIC_PATTERN_MAVERICK)
    expect(r.c.getSnapshot().autoSync).toMatchObject({ running: false, skipped: 'alarm', message: 'The band was busy with an alarm command.' })
    await sleep(200)
    expect(asked(r.band)).toBe(0)
  })

  it('starts nothing on a connection that ends first, and waits for Ember to be in front again', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig()
    atReady(r.c, () => r.band.sim.dropLink())
    await r.c.actions.connect()
    await until(() => r.c.getSnapshot().autoSync.skipped !== null)
    expect(r.c.getSnapshot().autoSync).toEqual({ enabled: true, running: false, skipped: 'connection-ended', message: 'The connection ended before the download could start.' })
    expect(asked(r.band)).toBe(0)
    // Nothing was asked for, so nothing was refused on screen either.
    expect(r.c.getSnapshot().sync.outcome).toBeNull()

    // The page went to the background while the band connected.
    const hidden = rig()
    const stop = hidden.c.client.on('state', ({ state }) => {
      if (state !== 'handshaking') return
      stop()
      hidden.page.hide()
    })
    await hidden.c.actions.connect()
    expect(hidden.c.getSnapshot().autoSync).toMatchObject({
      running: false,
      skipped: 'hidden',
      message: 'Ember was not in front when the band connected. It downloads once you come back to it, if the band is still connected.',
    })
    await sleep(150)
    expect(asked(hidden.band)).toBe(0)
    // Back in front with the band still connected: the rules are checked again, and it downloads.
    hidden.page.show()
    expect(hidden.c.getSnapshot().autoSync).toMatchObject({ running: true, skipped: null })
    await settled(hidden.c)
    expect(hidden.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    // Once per connection: hidden and shown again, nothing more starts.
    const from = hidden.band.commands.length
    hidden.page.hide()
    hidden.page.show()
    await sleep(150)
    expect(asked(hidden.band, from)).toBe(0)
  })

  it('downloads once Ember is back in front when it went to the background just after the band connected', async () => {
    await finishedAt(T0 - 9 * HOUR)
    const r = rig()
    // The page goes to the background a moment after the connection is ready, before the download's second look at the rules.
    atReady(r.c, () => r.page.hide())
    await r.c.actions.connect()
    await until(() => r.c.getSnapshot().autoSync.skipped !== null)
    expect(r.c.getSnapshot().autoSync).toMatchObject({
      running: false,
      skipped: 'hidden',
      message: 'Ember was not in front when the band connected. It downloads once you come back to it, if the band is still connected.',
    })
    expect(asked(r.band)).toBe(0)
    // Back in front with the band still connected: it downloads, as it said.
    r.page.show()
    expect(r.c.getSnapshot().autoSync).toMatchObject({ running: true, skipped: null })
    await settled(r.c)
    expect(asked(r.band)).toBeGreaterThan(0)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
  })

  it('downloads again by itself on a connection that lasted while Ember was in the background for 15 minutes or more', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig()
    await r.c.actions.connect()
    await settled(r.c)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    // In the background for 14 minutes: nothing more.
    let from = r.band.commands.length
    r.page.hide()
    wall += 14 * MINUTE
    r.page.show()
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
    // For 16 minutes, the band still connected: the rules are checked again, and it downloads.
    from = r.band.commands.length
    r.page.hide()
    wall += 16 * MINUTE
    r.page.show()
    expect(r.c.getSnapshot().autoSync.running).toBe(true)
    await settled(r.c)
    expect(asked(r.band, from)).toBeGreaterThan(0)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
  })

  it('says what holds now once a download ends on the connection: the next connection downloads by itself', async () => {
    // The last download ran into trouble 20 minutes ago: the next one is the person's.
    await finishedAt(T0 - 2 * HOUR, { outcome: 'ack-failed', at: T0 - 20 * MINUTE, records: 40 })
    const r = rig()
    await r.c.actions.connect()
    expect(r.c.getSnapshot().autoSync.skipped).toBe('trouble')
    await r.c.actions.syncNow()
    await until(() => r.c.getSnapshot().device?.lastDownload?.outcome === 'complete')
    // "The last download ran into trouble" no longer holds: the one that just finished is the last.
    expect(r.c.getSnapshot().autoSync).toMatchObject({ skipped: 'recent', message: 'The last download finished less than 15 minutes ago.' })

    // A band with no finished download: a trial changes nothing, a download that finishes does.
    await r.c.actions.disconnect()
    await db.devices.clear()
    const fresh = rig({ band: newBand() })
    await fresh.c.actions.connect()
    expect(fresh.c.getSnapshot().autoSync.skipped).toBe('never-completed')
    await fresh.c.actions.syncNow({ dryRun: true })
    await until(() => fresh.c.getSnapshot().device?.lastDownload?.outcome === 'dry-run')
    expect(fresh.c.getSnapshot().autoSync.skipped).toBe('never-completed')
    await until(() => fresh.c.client.alarmWaitMs() <= 0 && !fresh.c.client.work.download)
    await fresh.c.actions.syncNow()
    await until(() => fresh.c.getSnapshot().device?.fullSyncAt !== undefined)
    expect(fresh.c.getSnapshot().autoSync).toEqual({
      enabled: true,
      running: false,
      skipped: 'first-finished',
      message: 'A download you started has finished, so Ember downloads by itself from the next time it connects.',
    })
    // And the next connection does, once the last one is 15 minutes old.
    await fresh.c.actions.disconnect()
    wall += 16 * MINUTE
    await fresh.c.actions.reconnect()
    expect(fresh.c.getSnapshot().autoSync).toMatchObject({ running: true, skipped: null })
    await settled(fresh.c)
  })

  it('leaves the next download to the person for an hour after one that ran into trouble', async () => {
    await finishedAt(T0 - 2 * HOUR, { outcome: 'ack-failed', at: T0 - 20 * MINUTE, records: 40 })
    const r = rig()
    await r.c.actions.connect()
    expect(r.c.getSnapshot().autoSync).toMatchObject({ skipped: 'trouble', message: 'The last download ran into trouble less than an hour ago, so Ember leaves the next one to you.' })
    await sleep(150)
    expect(asked(r.band)).toBe(0)
    await r.c.actions.disconnect()

    wall = T0 + 41 * MINUTE
    await r.c.actions.reconnect()
    expect(r.c.getSnapshot().autoSync.running).toBe(true)
    await settled(r.c)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
  })

  it('never downloads by itself in listen-only mode or from the demo band', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig()
    await r.c.actions.listenOnly()
    expect(r.c.getSnapshot().autoSync).toMatchObject({ skipped: 'not-band', message: 'Ember downloads by itself only from a WHOOP band connected normally.' })
    await sleep(150)
    expect(asked(r.band)).toBe(0)
    await r.c.actions.disconnect()
    await r.c.actions.connectSimulator({ now: () => wall, historySeconds: 60 })
    expect(r.c.getSnapshot().autoSync.skipped).toBe('not-band')
    await sleep(150)
    expect(r.c.getSnapshot().sync.running).toBe(false)
  })

  it('tells the daily alarm re-arm a download is coming, and calls it once the download has ended, however it ended', async () => {
    await finishedAt(T0 - HOUR)
    const r = rig()
    const calls: string[] = []
    const expectDownload = r.c.expectDownload.bind(r.c)
    const afterDownload = r.c.afterDownload.bind(r.c)
    vi.spyOn(r.c, 'expectDownload').mockImplementation(() => {
      calls.push('expect')
      expectDownload()
    })
    vi.spyOn(r.c, 'afterDownload').mockImplementation(() => {
      calls.push(`after: downloading ${r.c.client.work.download}, ${r.c.client.sync.outcome}`)
      return afterDownload()
    })
    await r.c.actions.connect()
    await settled(r.c)
    await until(() => calls.length === 2)
    expect(calls).toEqual(['expect', 'after: downloading false, complete'])

    // The link drops in the middle of the next one.
    await r.c.actions.disconnect()
    wall += 20 * MINUTE
    r.band.sim.faults.dropLinkAfterRecords = 300
    await r.c.actions.reconnect()
    await settled(r.c)
    await until(() => calls.length === 4)
    expect(calls.slice(2)).toEqual(['expect', 'after: downloading false, link-lost'])
    expect(r.c.getSnapshot().autoSync.running).toBe(false)

    // One that never started still says so.
    delete r.band.sim.faults.dropLinkAfterRecords
    wall += 20 * MINUTE
    atReady(r.c, () => r.band.sim.dropLink())
    await r.c.actions.reconnect()
    await until(() => calls.length === 6)
    expect(calls.slice(4)).toEqual(['expect', 'after: downloading false, null'])
    expect(r.c.getSnapshot().autoSync.skipped).toBe('connection-ended')
  })

  it('renews the daily alarm after the automatic download, never during it', async () => {
    const r = rig()
    await r.c.actions.connect()
    await r.c.actions.syncNow()
    // The band takes alarm commands once it has left the transfer.
    await until(() => r.c.client.alarmWaitMs() <= 0)
    expect((await r.c.actions.setAlarm('10:05', 'daily')).outcome).toBe('confirmed')
    await r.c.actions.disconnect()

    wall = T0 + 20 * MINUTE
    const before = r.band.commands.length
    await r.c.actions.reconnect()
    expect(r.c.getSnapshot().autoSync.running).toBe(true)
    await until(() => r.c.getSnapshot().alarm.last?.action === 'renew')
    const after = r.band.commands.slice(before)
    const set = after.indexOf(Cmd.SET_ALARM_TIME)
    expect(set).toBeGreaterThan(0)
    expect(after.lastIndexOf(Cmd.SEND_HISTORICAL_DATA)).toBeLessThan(set)
    expect(after.lastIndexOf(Cmd.HISTORICAL_DATA_RESULT)).toBeLessThan(set)
    expect(after.slice(set)).toEqual([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME])
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    expect(r.notes()).toContain('alarm: renewing the daily alarm for 10:05 (the download ended)')
  })
})

describe('the hourly download while the band stays connected', () => {
  // Looks every 20 ms here instead of every minute; the hour is measured on the band's clock (wall).
  const TICK = { tickMs: 20 }

  it('downloads again by itself once the last download is an hour old, while Ember stays in front', async () => {
    await finishedAt(T0 - 2 * HOUR)
    const r = rig({ timings: TICK })
    await r.c.actions.connect()
    await settled(r.c)
    await until(() => r.c.getSnapshot().device?.fullSyncAt === T0)
    // 59 minutes on, still connected: not yet.
    let from = r.band.commands.length
    wall = T0 + 59 * MINUTE
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
    // An hour on: a normal download by itself, on the same connection.
    wall = T0 + 61 * MINUTE
    await until(() => asked(r.band, from) > 0)
    await settled(r.c)
    expect(acked(r.band, from)).toBeGreaterThan(0)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    expect(r.notes()).toContain('automatic download: hourly, on a connection that lasted (last download 1.0 h ago)')
    await until(() => r.c.getSnapshot().device?.fullSyncAt === T0 + 61 * MINUTE)
    // Not again within the hour after it, and again after that.
    from = r.band.commands.length
    wall = T0 + 119 * MINUTE
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
    wall = T0 + 122 * MINUTE
    await until(() => asked(r.band, from) > 0)
    await settled(r.c)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
  })

  it('counts the hour from the last download however it ended, so one the person just ran is not followed by another at once', async () => {
    await finishedAt(T0 - 2 * HOUR)
    const r = rig({ timings: TICK })
    await r.c.actions.connect()
    await settled(r.c)
    await until(() => r.c.getSnapshot().device?.fullSyncAt === T0)
    // 50 minutes on, the person runs a trial: it acknowledges nothing, so the last finished download stays the one at T0.
    wall = T0 + 50 * MINUTE
    await r.c.actions.syncNow({ dryRun: true })
    await until(() => r.c.getSnapshot().device?.lastDownload?.outcome === 'dry-run')
    await settled(r.c)
    expect(r.c.getSnapshot().device).toMatchObject({ fullSyncAt: T0, lastDownload: { outcome: 'dry-run', at: T0 + 50 * MINUTE } })
    // An hour after the last finished one, but not after the last one: nothing yet.
    const from = r.band.commands.length
    wall = T0 + 61 * MINUTE
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
    // An hour after the trial: it downloads.
    wall = T0 + 111 * MINUTE
    await until(() => asked(r.band, from) > 0)
    await settled(r.c)
    expect(r.c.getSnapshot().sync).toMatchObject({ automatic: true })
  })

  it('waits for Ember to be in front when the hour comes while it is in the background', async () => {
    await finishedAt(T0 - 2 * HOUR)
    const r = rig({ timings: TICK })
    await r.c.actions.connect()
    await settled(r.c)
    await until(() => r.c.getSnapshot().device?.fullSyncAt === T0)
    const from = r.band.commands.length
    wall = T0 + 55 * MINUTE
    r.page.hide()
    wall = T0 + 61 * MINUTE
    await sleep(150)
    expect(asked(r.band, from)).toBe(0)
    // Back in front after 6 minutes away (less than the 15 that count by themselves): the hour has come, so it downloads.
    r.page.show()
    expect(r.c.getSnapshot().autoSync.running).toBe(true)
    await settled(r.c)
    expect(asked(r.band, from)).toBeGreaterThan(0)
    expect(r.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
  })

  it('downloads nothing hourly while the switch is off or before a download the person started has finished, and says nothing new', async () => {
    await finishedAt(T0 - 2 * HOUR)
    const off = rig({ timings: TICK, on: false })
    await off.c.actions.connect()
    await until(() => off.c.getSnapshot().autoSync.skipped !== null)
    expect(off.c.getSnapshot().autoSync.skipped).toBe('off')
    wall = T0 + 3 * HOUR
    await sleep(150)
    expect(asked(off.band)).toBe(0)
    expect(skips(off, 'off')).toBe(1)
    await off.c.actions.disconnect()

    await db.devices.clear()
    const fresh = rig({ band: newBand(), timings: TICK })
    await fresh.c.actions.connect()
    expect(fresh.c.getSnapshot().autoSync.skipped).toBe('never-completed')
    wall += 3 * HOUR
    await sleep(150)
    expect(asked(fresh.band)).toBe(0)
    expect(fresh.c.getSnapshot().autoSync.skipped).toBe('never-completed')
    expect(skips(fresh, 'never-completed')).toBe(1)
  })
})

describe('the automatic download with two tabs', () => {
  it('runs only in the tab that has the band; the other tab asks the band for nothing', async () => {
    await finishedAt(T0 - HOUR)
    const locks = new LockHub()
    const channels = new ChannelHub()
    const open = (id: string) => {
      const page = new FakeTab(id)
      const band = newBand()
      const log = new BandLog({ persist: false, tab: id })
      const c = new BandController({
        support: 'ok',
        autoStart: false,
        page: page.page,
        ownership: tabEnv(page, locks, channels),
        pick: async () => band,
        remembered: async () => ({ transport: band, reason: 'id', granted: 1 }),
        autoTimings: { linkLostWaitMs: 10, gapsMs: [0, 0, 0] },
        clientDeps: { now: () => wall, timings: TIMINGS, log, recompute: async () => undefined },
      })
      made.push(c)
      return { c, band, page }
    }
    const a = open('aaaa')
    const b = open('bbbb')
    // Both open at the same moment and reconnect by themselves: one gets the band.
    await Promise.all([a.c.start(), b.c.start()])
    await until(() => [a, b].some((t) => t.c.getSnapshot().sync.outcome === 'complete'))
    const [owner, other] = a.c.getSnapshot().owner === 'this-tab' ? [a, b] : [b, a]
    expect(owner.c.getSnapshot().sync).toMatchObject({ outcome: 'complete', automatic: true })
    await until(() => owner.c.getSnapshot().device?.fullSyncAt === T0)
    expect(acked(owner.band)).toBeGreaterThan(0)
    // The other tab may have begun to connect and handed the band over when asked (it was not
    // downloading): it asked for no history, acknowledged nothing, and its link is closed.
    expect(other.c.getSnapshot().owner).toBe('other-tab')
    expect(asked(other.band)).toBe(0)
    expect(acked(other.band)).toBe(0)
    expect(other.band.connected).toBe(false)
    expect(other.c.getSnapshot().autoSync.running).toBe(false)
    expect([null, 'connection-ended']).toContain(other.c.getSnapshot().autoSync.skipped)
    const quiet = other.band.commands.length
    await sleep(200)
    expect(other.band.commands.length).toBe(quiet)

    // Later the person taps Reconnect in the other tab: it gets the band, and the download that
    // just finished is too recent for another one.
    await other.c.actions.reconnect()
    expect(other.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    expect(other.c.getSnapshot().autoSync.skipped).toBe('recent')
    const written = owner.band.commands.length
    await sleep(200)
    // The tab that handed the band over sends nothing more, and the new one asks for no history.
    expect(owner.band.commands.length).toBe(written)
    expect(asked(other.band)).toBe(0)
  })
})
