/**
 * D1: one Ember tab owns the band. Two controllers in one process, against one fake lock table
 * and one fake BroadcastChannel, each with its own page and its own view of the same band.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { HANDED_OVER } from './client'
import type { BandTimings } from './client'
import { Cmd } from './constants'
import { BandLog } from './log'
import { saveDevice } from './store'
import { ChannelHub, FakeRealBand, FakeTab, LockHub, isAck, tabEnv } from './tabkit'
import { BandController } from './useBand'

const TIMINGS: BandTimings = { replyMs: 200, dataRangeMs: 300, historyIdleMs: 300, liveFlushMs: 1000, keepAliveMs: 60_000, preHistoryMs: 0, ackRetryMs: [5], partialFrameMs: 100, probeFlushMs: 20, busyAfterEndMs: 250, busyAfterStartMs: 300, busyAfterRequestMs: 300, strayFrameBusyMs: 80, startWatchdogMs: 200, quietRetryMs: 20, maxRequests: 3, lastRequestAfterMs: 300 }
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()

interface Tab {
  c: BandController
  page: FakeTab
  band: FakeRealBand
  log: BandLog
  picks: number
}

const made: BandController[] = []

/** `releaseDelayMs`: a lock manager in another process, which frees a released lock a moment later. */
function world(options: { releaseDelayMs?: number } = {}) {
  const locks = new LockHub(options)
  const channels = new ChannelHub()
  const open = (id: string, options: { timings?: Partial<BandTimings>; historySeconds?: number; visible?: boolean } = {}): Tab => {
    const page = new FakeTab(id)
    page.visible = options.visible ?? true
    const band = new FakeRealBand({ now: () => T0, historySeconds: options.historySeconds ?? 300, batchDelayMs: 0, liveIntervalMs: 15, recordsPerBatch: 20 })
    const log = new BandLog({ persist: false, tab: id })
    const tab = { page, band, log, picks: 0 } as Tab
    tab.c = new BandController({
      support: 'ok',
      autoStart: false,
      page: page.page,
      ownership: tabEnv(page, locks, channels),
      pick: async () => {
        tab.picks += 1
        return band
      },
      remembered: async () => ({ transport: band, reason: 'id', granted: 1 }),
      autoTimings: { linkLostWaitMs: 10, gapsMs: [0, 0, 0] },
      clientDeps: { now: () => T0, timings: { ...TIMINGS, ...options.timings }, log, recompute: async () => undefined },
    })
    made.push(tab.c)
    return tab
  }
  return { locks, channels, open }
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

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) {
    c.client.release('page-closing')
    c.dispose()
  }
  await settle(20)
})

describe('one tab owns the band', () => {
  it('lets only one of two tabs that open at the same moment connect', async () => {
    await saveDevice('band-1', { name: 'WHOOP 5AG0000001', generation: 'whoop5', lastSeenAt: T0 })
    const w = world()
    const a = w.open('aaaa')
    const b = w.open('bbbb')
    await Promise.all([a.c.start(), b.c.start()])
    await settle(50)
    const ready = [a, b].filter((t) => t.c.getSnapshot().state === 'ready')
    expect(ready).toHaveLength(1)
    const winner = ready[0] as Tab
    const loser = winner === a ? b : a
    expect(winner.c.getSnapshot().owner).toBe('this-tab')
    expect(loser.c.getSnapshot().owner).toBe('other-tab')
    expect(w.locks.holderId).toBe(winner === a ? 'aaaa' : 'bbbb')
    // The other tab keeps quiet: no link of its own, nothing written, and no attempt to take the band back.
    expect(loser.band.connected).toBe(false)
    const written = loser.band.commands.length
    loser.page.show()
    await settle(100)
    expect(loser.band.commands.length).toBe(written)
    expect(loser.c.getSnapshot().auto).toMatchObject({ possible: false, reason: 'other-tab' })
    // Neither opened the device chooser.
    expect(a.picks + b.picks).toBe(0)
  })

  it('hands the band over when another tab asks, and writes nothing more', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    expect(a.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    await settle(20)
    expect(b.c.getSnapshot().owner).toBe('other-tab')
    b.page.visible = true
    const written = a.band.commands.length

    await b.c.actions.reconnect()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab', error: null })
    expect(noted(b, 'band: the other Ember tab handed the band over')).toBe(true)
    expect(a.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: HANDED_OVER, owner: 'other-tab' })
    expect(noted(a, 'release: another Ember tab has the band; closing the link without writing anything')).toBe(true)
    // Not even live heart rate off: the link was closed without a write.
    expect(a.band.commands.length).toBe(written)
    expect(a.band.connected).toBe(false)
    expect(w.locks.holderId).toBe('bbbb')
    // The tab that handed over does not take the band back by itself.
    a.page.hide()
    a.page.show()
    await settle(50)
    expect(a.band.connects).toBe(1)
    expect(a.c.getSnapshot().auto.reason).toBe('other-tab')
  })

  it('keeps the band while downloading; "Use the band here" takes it, and the old owner sends nothing more, not even a queued acknowledgement', async () => {
    const w = world()
    const a = w.open('aaaa', { historySeconds: 600, timings: { historyIdleMs: 5000 } })
    await a.c.actions.connect()
    // The first acknowledgement waits behind another Bluetooth step.
    a.band.holdWhen = isAck
    const sync = a.c.actions.syncNow()
    await until(() => a.band.heldCmds.length > 0)
    expect(a.c.getSnapshot().state).toBe('syncing')
    const stored = await db.rawChunks.count()
    expect(stored).toBeGreaterThan(0)

    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    await until(() => b.c.getSnapshot().otherTabDownloading)
    await b.c.actions.reconnect()
    expect(b.c.getSnapshot().error).toMatch(/^Another Ember tab is downloading history from the band/)
    expect(b.c.getSnapshot().state).not.toBe('ready')
    expect(b.band.connects).toBe(0)
    expect(a.c.getSnapshot()).toMatchObject({ state: 'syncing', owner: 'this-tab' })
    expect(noted(a, 'this tab is downloading')).toBe(true)

    await b.c.actions.useBandHere()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab', error: null })
    await until(() => a.c.getSnapshot().owner === 'other-tab')
    // The waiting acknowledgement now leaves the queue: the guard stops it.
    a.band.open()
    await sync
    expect(a.band.refusedCmds.filter(isAck)).toHaveLength(1)
    expect(a.band.commands.filter(isAck)).toHaveLength(0)
    expect(a.c.getSnapshot().sync).toMatchObject({ running: false, outcome: 'handed-over' })
    expect(a.c.getSnapshot().sync.message).toMatch(/^Another Ember tab took over the band, so this download stopped/)
    expect(a.c.getSnapshot().error).toBe(HANDED_OVER)
    // What it stored stays stored.
    expect(await db.rawChunks.count()).toBeGreaterThanOrEqual(stored)
    const written = a.band.commands.length
    await settle(100)
    expect(a.band.commands.length).toBe(written)
  })

  it('"Use the band here" from a tab that is downloading waits for the transfer that tab left open before its first write (IPH-2)', async () => {
    const w = world()
    const a = w.open('aaaa', { historySeconds: 600, timings: { historyIdleMs: 5000 } })
    await a.c.actions.connect()
    // A batch has arrived and its acknowledgement has not gone out: the band is in the transfer.
    a.band.holdWhen = isAck
    const sync = a.c.actions.syncNow()
    await until(() => a.band.heldCmds.length > 0)

    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    await until(() => b.c.getSnapshot().otherTabDownloading)
    let firstWriteAt: number | null = null
    const write = b.band.write.bind(b.band)
    b.band.write = (role, bytes, withResponse) => {
      firstWriteAt ??= performance.now()
      return write(role, bytes, withResponse)
    }
    // What the screen is told while it waits.
    const waits: number[] = []
    b.c.subscribe(() => {
      const wait = b.c.getSnapshot().handshakeWait
      if (wait) waits.push(wait.seconds)
    })
    const tapped = performance.now()
    await b.c.actions.useBandHere()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab', error: null, handshakeWait: null })
    // On an iPhone both tabs share one link: the hello waits out the band-busy time after a start (PROTOCOL.md 5.5).
    expect((firstWriteAt ?? 0) - tapped).toBeGreaterThanOrEqual(TIMINGS.busyAfterStartMs - 5)
    expect(noted(b, 'the band counts as busy for 0.3 s: this tab took the band from another Ember tab that was downloading')).toBe(true)
    expect(noted(b, 'before the first command')).toBe(true)
    expect(waits.length).toBeGreaterThan(0)
    a.band.open()
    await sync
    expect(a.band.commands.filter(isAck)).toHaveLength(0)
  })

  it('a tab that takes the band from an idle tab does not wait', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    const tapped = performance.now()
    await b.c.actions.useBandHere()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    expect(performance.now() - tapped).toBeLessThan(TIMINGS.busyAfterStartMs)
    expect(noted(b, 'the band counts as busy')).toBe(false)
  })

  it('asks the lock manager once per write from a page that was hidden, and says in the log when a write was refused as it left the queue (D4)', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    const asked = () => w.locks.queries.get('aaaa') ?? 0
    // Hidden but still running: each write asks the lock manager, once, as it leaves the queue.
    a.page.hide()
    let before = asked()
    let written = a.band.commands.length
    await a.c.client.sendCommand(Cmd.GET_BATTERY_LEVEL)
    expect(a.band.commands.length).toBe(written + 1)
    expect(asked() - before).toBe(1)
    // iOS suspends the page, and another tab takes the band; then an old timer of the first tab writes.
    a.page.suspend()
    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    await b.c.actions.reconnect()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    before = asked()
    written = a.band.commands.length
    await expect(a.c.client.sendCommand(Cmd.GET_BATTERY_LEVEL)).rejects.toMatchObject({ code: 'not-owner' })
    expect(a.band.commands.length).toBe(written)
    expect(asked() - before).toBe(1)
    expect(a.band.refusedCmds).toEqual([Cmd.GET_BATTERY_LEVEL])
    expect(noted(a, 'the GET_BATTERY_LEVEL write above was refused as it left the queue: this tab no longer has the band')).toBe(true)
    a.page.resume()
  })

  it('takes the band from a tab that cannot answer, and that tab writes nothing when it runs again', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    // The person switches to another app: iOS suspends the page.
    a.page.hide()
    a.page.suspend()
    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    await b.c.actions.reconnect()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    expect(noted(b, 'did not answer within 0.1 s (a suspended tab cannot); taking it')).toBe(true)
    expect(w.locks.holderId).toBe('bbbb')

    // The first tab runs again, and an old timer fires before the news that the band was taken.
    const written = a.band.commands.length
    await expect(a.c.client.sendCommand(Cmd.GET_BATTERY_LEVEL)).rejects.toMatchObject({ code: 'not-owner' })
    expect(a.band.commands.length).toBe(written)
    expect(a.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: HANDED_OVER, owner: 'other-tab' })
    expect(noted(a, 'the lock manager says another tab holds the band')).toBe(true)
    a.page.resume()
    a.page.show()
    await settle(50)
    expect(a.band.commands.length).toBe(written)
    expect(b.c.getSnapshot().state).toBe('ready')
  })

  it('a tab whose band was taken while it was suspended writes nothing when it runs again, also after the tab that took it has let go', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    a.page.hide()
    a.page.suspend()
    // A new tab reconnects: the suspended tab cannot answer, so it takes the band; then its own
    // connection fails, and it lets go again. The first tab's link is still up.
    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    b.band.failConnect = new Error('Connection attempt failed.')
    await b.c.actions.reconnect()
    expect(b.c.getSnapshot().state).not.toBe('ready')
    await settle(20)
    expect(w.locks.holderId).toBeNull()

    // The first tab runs again, and an old timer fires before the news that the band was taken.
    const written = a.band.commands.length
    await expect(a.c.client.sendCommand(Cmd.GET_BATTERY_LEVEL)).rejects.toMatchObject({ code: 'not-owner' })
    expect(a.band.commands.length).toBe(written)
    expect(noted(a, 'the lock manager lists no tab holding the band')).toBe(true)
    expect(a.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: HANDED_OVER })
  })

  it('does not let an acknowledgement queued before iOS suspended the tab reach the band once another tab has it', async () => {
    const w = world()
    const a = w.open('aaaa', { historySeconds: 600, timings: { historyIdleMs: 5000 } })
    await a.c.actions.connect()
    // The first acknowledgement waits behind another Bluetooth step.
    a.band.holdWhen = isAck
    const sync = a.c.actions.syncNow()
    await until(() => a.band.heldCmds.length > 0)
    // The person switches away in the middle of the download, and iOS suspends the tab.
    a.page.hide()
    a.page.suspend()
    const b = w.open('bbbb', { visible: false })
    await b.c.start()
    b.page.visible = true
    await b.c.actions.reconnect()
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    expect(w.locks.holderId).toBe('bbbb')

    // The first tab runs again: the step ahead of the acknowledgement finishes before the news of the steal arrives.
    a.band.open()
    await settle(30)
    expect(a.band.commands.filter(isAck)).toHaveLength(0)
    expect(a.band.refusedCmds.filter(isAck)).toHaveLength(1)
    a.page.resume()
    a.page.show()
    await sync.catch(() => undefined)
    await settle(30)
    expect(a.band.commands.filter(isAck)).toHaveLength(0)
    expect(w.locks.holderId).toBe('bbbb')
    expect(b.c.getSnapshot().state).toBe('ready')
  })

  it('an idle tab hands the band to a tab that opens, also when the lock manager frees the lock a moment late', async () => {
    await saveDevice('band-1', { name: 'WHOOP 5AG0000001', generation: 'whoop5', lastSeenAt: T0 - 60_000 })
    const w = world({ releaseDelayMs: 15 })
    const a = w.open('aaaa')
    await a.c.start()
    expect(a.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    a.page.hide()

    const b = w.open('bbbb')
    await b.c.start()
    await settle(5)
    await until(() => !b.c.getSnapshot().auto.running)
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab', error: null })
    expect(noted(b, 'not taking it')).toBe(false)
    expect(a.c.getSnapshot()).toMatchObject({ state: 'disconnected', error: HANDED_OVER, owner: 'other-tab' })
    expect(w.locks.holderId).toBe('bbbb')
  })

  it('closes the link without writing on pagehide and lets go of the band; the reloaded page reconnects by itself', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    const written = a.band.commands.length
    a.page.pageHide()
    expect(a.band.connected).toBe(false)
    await settle(20)
    expect(a.band.commands.length).toBe(written)
    expect(w.locks.holderId).toBeNull()
    expect(noted(a, 'pagehide: closing the link')).toBe(true)

    // The reloaded page: a new tab id in the same browser.
    const again = w.open('cccc')
    await again.c.start()
    expect(again.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab', error: null })
    expect(again.picks).toBe(0)
    expect(noted(again, '(automatic reconnect)')).toBe(true)
    expect(w.locks.holderId).toBe('cccc')
  })

  it('lets go of the band once it is no longer connected, so another tab gets it at once', async () => {
    const w = world()
    const a = w.open('aaaa')
    await a.c.actions.connect()
    expect(w.locks.holderId).toBe('aaaa')
    await a.c.actions.disconnect()
    await settle(20)
    expect(w.locks.holderId).toBeNull()
    expect(a.c.getSnapshot().owner).toBe('none')
    const b = w.open('bbbb')
    await b.c.actions.connect()
    expect(b.c.getSnapshot().state).toBe('ready')
    expect(noted(b, 'handed the band over')).toBe(false)
    // The simulator needs no claim on the band.
    await b.c.actions.disconnect()
    await a.c.actions.connectSimulator({ now: () => T0, historySeconds: 60, batchDelayMs: 0, liveIntervalMs: 15 })
    expect(a.c.getSnapshot().state).toBe('ready')
    await settle(20)
    expect(w.locks.holderId).toBeNull()
  })
})
