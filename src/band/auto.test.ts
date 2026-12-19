/**
 * D5 and D6: Ember reconnects by itself where the browser allows it, and quietly once after a
 * link drops; never with the device chooser, never to the simulator, never after Disconnect.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { getKv } from '@/lib/settings'
import { AUTO_FAILED, AUTO_NEEDS_TAP } from './client'
import type { BandTimings } from './client'
import { Cmd } from './constants'
import { BandLog } from './log'
import { SAMPLE_DEVICE_ID, saveDevice } from './store'
import { ChannelHub, FakeRealBand, FakeTab, LockHub, tabEnv } from './tabkit'
import { SIM_DEVICE_ID } from './transport'
import type { RememberResult } from './transport'
import { BandController, DEFAULT_AUTO_TIMINGS } from './useBand'
import type { AutoTimings, BandSnapshot } from './useBand'

const TIMINGS: BandTimings = { replyMs: 200, dataRangeMs: 300, historyIdleMs: 300, liveFlushMs: 1000, keepAliveMs: 60_000, preHistoryMs: 0, ackRetryMs: [5], partialFrameMs: 100, probeFlushMs: 20, busyAfterEndMs: 250, busyAfterStartMs: 300, busyAfterRequestMs: 300, strayFrameBusyMs: 80, startWatchdogMs: 200, quietRetryMs: 20, maxRequests: 3, lastRequestAfterMs: 300 }
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const NAME = 'WHOOP 5AG0000001'

function domError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

interface Tab {
  c: BandController
  page: FakeTab
  band: FakeRealBand
  log: BandLog
  picks: number
  lookups: number
  /** What the browser's list of allowed devices gives; the band itself by default. */
  remember: () => Promise<RememberResult>
  /** Every snapshot the screen would have seen. */
  seen: BandSnapshot[]
}

const made: BandController[] = []
const locks = { hub: new LockHub(), channels: new ChannelHub() }

function open(id = 'aaaa', options: { timings?: Partial<BandTimings>; auto?: Partial<AutoTimings>; visible?: boolean } = {}): Tab {
  const page = new FakeTab(id)
  page.visible = options.visible ?? true
  const band = new FakeRealBand({ now: () => T0, historySeconds: 300, batchDelayMs: 0, liveIntervalMs: 15, recordsPerBatch: 20, name: NAME })
  const log = new BandLog({ persist: false, tab: id })
  const tab = { page, band, log, picks: 0, lookups: 0, seen: [] } as unknown as Tab
  tab.remember = async () => ({ transport: band, reason: 'id', granted: 1 })
  tab.c = new BandController({
    support: 'ok',
    autoStart: false,
    page: page.page,
    ownership: tabEnv(page, locks.hub, locks.channels),
    pick: async () => {
      tab.picks += 1
      return band
    },
    remembered: async () => {
      tab.lookups += 1
      return tab.remember()
    },
    autoTimings: { linkLostWaitMs: 10, gapsMs: [0, 0, 0], ...options.auto },
    clientDeps: { now: () => T0, timings: { ...TIMINGS, ...options.timings }, log, recompute: async () => undefined },
  })
  tab.c.subscribe(() => tab.seen.push(tab.c.getSnapshot()))
  made.push(tab.c)
  return tab
}

function noted(tab: Tab, text: string): boolean {
  return tab.log.entries().some((e) => e.text.includes(text))
}

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await settle(5)
  }
}

/** Waits for the automatic attempt under way, if any, to end. */
async function autoDone(tab: Tab): Promise<void> {
  await settle(5)
  await until(() => !tab.c.getSnapshot().auto.running)
}

async function storeBand(): Promise<void> {
  await saveDevice('band-1', { name: NAME, generation: 'whoop5', lastSeenAt: T0 - 60_000 })
}

beforeEach(async () => {
  locks.hub = new LockHub()
  locks.channels = new ChannelHub()
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) {
    c.client.release('page-closing')
    c.dispose()
  }
  await settle(20)
})

describe('automatic reconnect', () => {
  it('reconnects to the stored band when the page opens, without the chooser, and logs it as automatic', async () => {
    await storeBand()
    const t = open()
    await t.c.start()
    expect(t.c.getSnapshot()).toMatchObject({ state: 'ready', error: null, owner: 'this-tab' })
    expect(t.c.getSnapshot().auto).toEqual({ running: false, possible: true, reason: null, message: null, enabled: true })
    expect(t.picks).toBe(0)
    expect(t.lookups).toBe(1)
    expect(noted(t, 'auto-reconnect (page-open): attempt 1 of 3 in 10 minutes')).toBe(true)
    expect(noted(t, 'auto-reconnect (page-open): remembered bands: 1 granted, stored band found')).toBe(true)
    expect(noted(t, `connected to "${NAME}" (automatic reconnect)`)).toBe(true)
    // While it ran, the screen could say so.
    expect(t.seen.some((s) => s.auto.running)).toBe(true)
  })

  it('tries again when the page becomes visible or is shown again from the back-forward cache', async () => {
    await storeBand()
    const t = open('aaaa', { visible: false })
    await t.c.start()
    // A hidden page does not reconnect.
    expect(t.c.getSnapshot().state).toBe('idle')
    expect(t.band.connects).toBe(0)
    t.page.show()
    await autoDone(t)
    expect(t.c.getSnapshot().state).toBe('ready')
    expect(noted(t, 'auto-reconnect (visible): attempt 1 of 3')).toBe(true)

    // Into the back-forward cache: the link is closed without a write; back again: reconnected by itself.
    const written = t.band.commands.length
    t.page.pageHide(true)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    expect(t.band.commands.length).toBe(written)
    t.page.pageShow(true)
    await autoDone(t)
    expect(t.c.getSnapshot().state).toBe('ready')
    expect(noted(t, 'auto-reconnect (pageshow): attempt 2 of 3')).toBe(true)
    expect(t.picks).toBe(0)
  })

  it('is off after Disconnect, also after a reload, until the person connects by hand', async () => {
    await storeBand()
    const t = open()
    await t.c.start()
    expect(t.c.getSnapshot().state).toBe('ready')
    await t.c.actions.disconnect()
    expect(await getKv('band:auto:band-1', null)).toMatchObject({ on: false })
    expect(t.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'off', enabled: false, message: 'Automatic reconnect is off until you connect again.' })
    t.page.hide()
    t.page.show()
    await settle(50)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    expect(t.band.connects).toBe(1)

    const reloaded = open('bbbb')
    await reloaded.c.start()
    expect(reloaded.c.getSnapshot().state).toBe('idle')
    expect(reloaded.lookups).toBe(1)
    expect(reloaded.band.connects).toBe(0)
    expect(noted(reloaded, 'auto-reconnect (page-open): not trying (off)')).toBe(true)

    // A tap on Reconnect switches it on again.
    await reloaded.c.actions.reconnect()
    expect(reloaded.c.getSnapshot().state).toBe('ready')
    expect(await getKv('band:auto:band-1', null)).toMatchObject({ on: true })
    expect(reloaded.c.getSnapshot().auto).toMatchObject({ possible: true, enabled: true })
  })

  it('is off after Forget', async () => {
    await storeBand()
    const t = open()
    await t.c.start()
    await t.c.actions.forget()
    expect(await getKv('band:auto:band-1', null)).toMatchObject({ on: false })
    expect(t.c.getSnapshot()).toMatchObject({ state: 'idle', device: null })
    expect(t.c.getSnapshot().auto.reason).toBe('no-band')
  })

  it('never connects the simulator or the sample band by itself', async () => {
    await saveDevice(SIM_DEVICE_ID, { name: 'WHOOP 5AG0000000', generation: 'sim', lastSeenAt: T0 })
    await saveDevice(SAMPLE_DEVICE_ID, { name: 'Sample band', generation: 'sim', lastSeenAt: T0 })
    const t = open()
    await t.c.start()
    t.page.hide()
    t.page.show()
    t.page.pageShow(true)
    await settle(50)
    expect(t.c.getSnapshot().state).toBe('idle')
    expect(t.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'no-band' })
    expect(t.lookups).toBe(0)
    expect(t.picks).toBe(0)
    // And after the simulator was used here, it does not come back by itself either.
    await t.c.actions.connectSimulator({ now: () => T0, historySeconds: 60, batchDelayMs: 0, liveIntervalMs: 15 })
    const link = t.c.client.knownTransport
    await t.c.client.disconnect()
    t.page.hide()
    t.page.show()
    await settle(50)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    expect(t.c.client.knownTransport).toBe(link)
    expect(t.picks).toBe(0)
  })

  it('stops for the page when the browser cannot list allowed bands, or does not list this one', async () => {
    await storeBand()
    const missing = open('aaaa')
    missing.remember = async () => ({ transport: null, reason: 'no-getDevices', granted: null })
    await missing.c.start()
    expect(missing.c.getSnapshot()).toMatchObject({ state: 'idle', error: null })
    expect(missing.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'no-getDevices' })
    expect(noted(missing, 'remembered bands: this browser cannot list them (no getDevices)')).toBe(true)
    missing.page.hide()
    missing.page.show()
    await settle(30)
    expect(missing.lookups).toBe(1)

    const notListed = open('bbbb')
    notListed.remember = async () => ({ transport: null, reason: 'no-match', granted: 2 })
    await notListed.c.start()
    expect(notListed.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'not-granted' })
    expect(noted(notListed, 'remembered bands: 2 granted, stored band not found')).toBe(true)

    const empty = open('cccc')
    empty.remember = async () => ({ transport: null, reason: 'none-granted', granted: 0 })
    await empty.c.start()
    expect(empty.c.getSnapshot().auto.reason).toBe('not-granted')
    expect(missing.picks + notListed.picks + empty.picks).toBe(0)
  })

  it('tries again later when listing the allowed bands threw, within the limit of 3 attempts in 10 minutes', async () => {
    await storeBand()
    const t = open()
    t.remember = () => Promise.reject(domError('NotAllowedError', 'getDevices failed'))
    await t.c.start()
    expect(noted(t, 'remembered bands: getDevices failed (NotAllowedError)')).toBe(true)
    expect(t.c.getSnapshot().auto).toMatchObject({ possible: true, reason: null })
    for (let i = 0; i < 4; i++) {
      t.page.hide()
      t.page.show()
      await autoDone(t)
    }
    expect(t.lookups).toBe(3)
    expect(t.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'attempts-used' })
    expect(t.c.getSnapshot().auto.message).toMatch(/Tap Reconnect/)
    // A tap still works, and is not counted.
    t.remember = async () => ({ transport: t.band, reason: 'id', granted: 1 })
    await t.c.actions.reconnect()
    expect(t.c.getSnapshot().state).toBe('ready')
  })

  it('waits between attempts', async () => {
    await storeBand()
    const t = open('aaaa', { auto: { gapsMs: [0, 20_000, 120_000] } })
    t.remember = async () => ({ transport: null, reason: 'error', granted: null, error: 'UnknownError' })
    await t.c.start()
    t.page.hide()
    t.page.show()
    await autoDone(t)
    expect(t.lookups).toBe(1)
    expect(noted(t, 'auto-reconnect (visible): not trying, the last attempt was 0 s ago')).toBe(true)
  })

  it('stops for the page on a SecurityError, says calmly to tap Reconnect, and a tap works again', async () => {
    await storeBand()
    const t = open()
    t.band.failConnect = domError('SecurityError', "Failed to execute 'requestDevice' on 'Bluetooth': Must be handling a user gesture to show a permission request.")
    await t.c.start()
    expect(t.c.getSnapshot().state).toBe('disconnected')
    // Not the transport's "Tap the Connect button yourself": Reconnect needs no chooser, and the
    // screen shows this sentence without the list of things to try (logic.test.ts).
    expect(t.c.getSnapshot().error).toBe(AUTO_NEEDS_TAP)
    expect(t.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'needs-tap', message: AUTO_NEEDS_TAP })
    expect(noted(t, 'auto-reconnect: stopped for this page (needs-tap)')).toBe(true)
    t.page.hide()
    t.page.show()
    await settle(50)
    expect(t.band.connects).toBe(1)
    await t.c.actions.reconnect()
    expect(t.c.getSnapshot().state).toBe('ready')
    expect(t.c.getSnapshot().auto.possible).toBe(true)
    expect(t.picks).toBe(0)
  })

  it('says it could not reach the band, without the red error, when an attempt fails', async () => {
    await storeBand()
    const t = open()
    t.band.failConnect = domError('NetworkError', 'Connection failed for unknown reason.')
    await t.c.start()
    expect(t.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: AUTO_FAILED })
    expect(t.c.getSnapshot().auto).toMatchObject({ running: false, possible: true })
  })

  it('Cancel while the link is still opening ends the attempt on screen at once, and the link that opens late is closed', async () => {
    await storeBand()
    const t = open()
    t.band.slowConnect = true
    const started = t.c.start()
    await until(() => t.band.connects === 1)
    expect(t.c.getSnapshot().auto.running).toBe(true)
    // Cancel on the "Reconnecting to your band" card.
    await t.c.actions.disconnect()
    expect(t.c.getSnapshot().auto.running).toBe(false)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    // The link opens seconds later: nobody wants it now.
    t.band.finishConnect()
    await started
    await until(() => t.c.getSnapshot().owner === 'none')
    expect(t.band.connected).toBe(false)
    expect(t.band.commands).toEqual([])
    expect(t.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: null })
    expect(t.c.getSnapshot().auto).toMatchObject({ running: false, possible: false, reason: 'off' })
    expect(locks.hub.holderId).toBeNull()
  })

  it('runs only in a tab that can have the band: not while another tab downloads', async () => {
    await storeBand()
    const a = open('aaaa')
    await a.c.start()
    expect(a.c.getSnapshot().state).toBe('ready')
    a.band.holdWhen = (cmd) => cmd === Cmd.HISTORICAL_DATA_RESULT
    const sync = a.c.actions.syncNow()
    await until(() => a.band.heldCmds.length > 0)

    const b = open('bbbb', { visible: false })
    await b.c.start()
    await until(() => b.c.getSnapshot().otherTabDownloading)
    b.page.show()
    await settle(50)
    expect(b.band.connects).toBe(0)
    expect(b.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'other-tab' })
    expect(a.c.getSnapshot().state).toBe('syncing')
    a.band.open()
    await sync
  })
})

describe('a quiet reconnect after the link or its handles go stale', () => {
  it('follows a NetworkError on the keep-alive with one quiet reconnect, with fresh discovery', async () => {
    await storeBand()
    const t = open('aaaa', { timings: { keepAliveMs: 30 } })
    // A screen on the visible page shows live heart rate: only then is the keep-alive sent.
    t.c.wantLive()
    await t.c.start()
    expect(t.c.getSnapshot().state).toBe('ready')
    const before = t.seen.length
    t.band.failNextWrite = domError('NetworkError', 'Extension reconnecting - please retry')
    await until(() => t.band.connects === 2 && t.c.getSnapshot().state === 'ready')
    expect(noted(t, 'a write failed, so the link or its handles are gone')).toBe(true)
    expect(noted(t, 'auto-reconnect (link-lost): attempt 2 of 3')).toBe(true)
    expect(noted(t, 'auto-reconnect (link-lost): reconnecting to the band this page used before')).toBe(true)
    // The old link was closed first, so connect() looked everything up again.
    expect(t.band.disconnects).toBeGreaterThanOrEqual(1)
    // No banner while it ran.
    expect(t.seen.slice(before).every((s) => s.error === null)).toBe(true)
    expect(t.seen.slice(before).some((s) => s.auto.running && s.state === 'disconnected')).toBe(true)
    expect(t.picks).toBe(0)
  })

  it('follows a NetworkError on a command the same way', async () => {
    await storeBand()
    const t = open()
    await t.c.start()
    t.band.failNextWrite = domError('NetworkError', 'Extension reconnecting - please retry')
    await expect(t.c.client.sendCommand(Cmd.GET_BATTERY_LEVEL)).rejects.toMatchObject({ code: 'disconnected' })
    await until(() => t.band.connects === 2 && t.c.getSnapshot().state === 'ready')
    expect(t.c.getSnapshot().error).toBeNull()
  })

  it('shows the lost connection only when the quiet attempt fails', async () => {
    await storeBand()
    const t = open()
    await t.c.start()
    const before = t.seen.length
    t.band.failConnect = domError('NetworkError', 'Connection failed for unknown reason.')
    t.band.sim.dropLink()
    await until(() => t.band.connects === 2)
    await autoDone(t)
    expect(t.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: AUTO_FAILED })
    const during = t.seen.slice(before, -1)
    expect(during.length).toBeGreaterThan(0)
    expect(during.every((s) => s.error === null)).toBe(true)
    // One quiet attempt, not a loop.
    await settle(100)
    expect(t.band.connects).toBe(2)
  })

  it('tries once more, quietly, when the first write of the page-open attempt meets "Extension reconnecting"', async () => {
    await storeBand()
    const t = open()
    t.band.failNextWrite = domError('NetworkError', 'Extension reconnecting - please retry')
    await t.c.start()
    await autoDone(t)
    expect(t.c.getSnapshot()).toMatchObject({ state: 'ready', error: null, owner: 'this-tab' })
    expect(t.band.connects).toBe(2)
    // No sentence at any moment, so no warning and no list of things to try.
    expect(t.seen.every((s) => s.error === null)).toBe(true)
    expect(noted(t, 'auto-reconnect (page-open): the link dropped during the attempt (handshake); trying once more')).toBe(true)
    expect(noted(t, 'auto-reconnect (page-open): attempt 2 of 3 in 10 minutes')).toBe(true)
    expect(t.picks).toBe(0)
  })

  it('shows the lost connection only when that second attempt fails too, and tries no more', async () => {
    await storeBand()
    const t = open()
    t.band.failNextWrite = domError('NetworkError', 'Extension reconnecting - please retry')
    t.band.failWrites = 2
    await t.c.start()
    await autoDone(t)
    await settle(50)
    expect(t.band.connects).toBe(2)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    expect(t.c.getSnapshot().error).toMatch(/^The connection to the band was lost\. Hold the band close to this device and tap Reconnect\.$/)
    expect(t.seen.filter((s) => s.auto.running).every((s) => s.error === null)).toBe(true)
    // A tap works.
    await t.c.actions.reconnect()
    expect(t.c.getSnapshot()).toMatchObject({ state: 'ready', error: null })
    expect(t.picks).toBe(0)
  })

  it('reconnects quietly when the link goes stale soon after the page-open reconnect, with the real waits between attempts (IPH-1)', async () => {
    await storeBand()
    const t = open('aaaa', { auto: { ...DEFAULT_AUTO_TIMINGS, linkLostWaitMs: 10 } })
    await t.c.start()
    expect(t.c.getSnapshot().state).toBe('ready')
    const before = t.seen.length
    // A second later the extension is still settling: the next command meets "Extension reconnecting".
    t.band.failNextWrite = domError('NetworkError', 'Extension reconnecting - please retry')
    await expect(t.c.client.sendCommand(Cmd.GET_BATTERY_LEVEL)).rejects.toMatchObject({ code: 'disconnected' })
    await until(() => t.band.connects === 2 && t.c.getSnapshot().state === 'ready')
    // The connection worked since the last attempt, so the 20 s gap after a first attempt does not apply.
    expect(noted(t, 'auto-reconnect (link-lost): attempt 2 of 3 in 10 minutes')).toBe(true)
    expect(noted(t, 'not trying, the last attempt was')).toBe(false)
    expect(t.seen.slice(before).every((s) => s.error === null)).toBe(true)
    expect(t.picks).toBe(0)
  })

  it('still spaces out attempts that keep failing', async () => {
    await storeBand()
    const t = open('aaaa', { auto: { ...DEFAULT_AUTO_TIMINGS, linkLostWaitMs: 10 } })
    t.band.failConnect = domError('NetworkError', 'Connection failed for unknown reason.')
    await t.c.start()
    expect(t.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: AUTO_FAILED })
    t.page.hide()
    t.page.show()
    await autoDone(t)
    expect(t.band.connects).toBe(1)
    expect(noted(t, 'auto-reconnect (visible): not trying, the last attempt was 0 s ago')).toBe(true)
  })

  it('after 3 attempts in 10 minutes says the connection was lost and that the attempts are used up, so the screen keeps it calm (IPH-1)', async () => {
    await storeBand()
    const t = open('aaaa', { auto: { ...DEFAULT_AUTO_TIMINGS, linkLostWaitMs: 10 } })
    await t.c.start()
    for (const connects of [2, 3]) {
      t.band.sim.dropLink()
      await until(() => t.band.connects === connects && t.c.getSnapshot().state === 'ready')
    }
    t.band.sim.dropLink()
    await settle(100)
    expect(t.band.connects).toBe(3)
    expect(noted(t, 'auto-reconnect (link-lost): not trying (attempts-used)')).toBe(true)
    // What the screen reads: the lost connection, and why Ember did not try (logic.test.ts shows it calmly, with Reconnect).
    const s = t.c.getSnapshot()
    expect(s.state).toBe('disconnected')
    expect(s.error).toMatch(/^The connection to the band was lost\. Hold the band close to this device and tap Reconnect\.$/)
    expect(s.auto).toMatchObject({ running: false, reason: 'attempts-used' })
    // A tap works.
    await t.c.actions.reconnect()
    expect(t.c.getSnapshot()).toMatchObject({ state: 'ready', error: null })
    expect(t.picks).toBe(0)
  })

  it('waits until a hidden page is visible again', async () => {
    await storeBand()
    const t = open()
    await t.c.start()
    t.page.hide()
    t.band.sim.dropLink()
    await settle(50)
    expect(t.band.connects).toBe(1)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    t.page.show()
    await until(() => t.c.getSnapshot().state === 'ready')
    expect(noted(t, 'auto-reconnect (link-lost): attempt 2 of 3')).toBe(true)
  })

  it('leaves a dropped simulator alone', async () => {
    const t = open()
    await t.c.start()
    await t.c.actions.connectSimulator({ now: () => T0, historySeconds: 60, batchDelayMs: 0, liveIntervalMs: 15 })
    const sim = t.c.client.knownTransport as unknown as { dropLink(): void }
    sim.dropLink()
    await settle(60)
    expect(t.c.getSnapshot().state).toBe('disconnected')
    expect(t.c.getSnapshot().error).toMatch(/The connection to the band was lost/)
    expect(t.picks + t.lookups).toBe(0)
  })
})
