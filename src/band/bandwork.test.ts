/**
 * Band work (src/app/work.ts): an app update waits while this tab downloads (its waits for the
 * band included), runs an alarm command or checks the band after connecting. The report ends on
 * every way out: finished, failed, cancelled, link lost, the band taken by another tab, or the
 * page going away for good.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { holdMessage } from '@/app/updates'
import { subscribeWork, unfinishedWork } from '@/app/work'
import type { Work } from '@/app/work'
import { db } from '@/lib/db'
import type { BandTimings, BandWork, SyncOutcome } from './client'
import { MetadataType, PacketType } from './constants'
import { decodeFrame, encodeFrame } from './framing'
import { BandLog } from './log'
import type { SimOptions } from './sim'
import * as store from './store'
import { ChannelHub, FakeRealBand, FakeTab, LockHub, tabEnv } from './tabkit'
import type { NotifyHandler, OverflowInfo, SubscribeOptions, TransportRole } from './transport'
import { BandController } from './useBand'
import type { BandControllerOptions } from './useBand'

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
const IDLE: BandWork = { download: false, alarm: false, check: false }

const made: BandController[] = []

/** Band work reports as the app's registry would see them. */
interface WorkTrace {
  /** Reports open now (never more than one per page). */
  open: number
  opened: number
  /** What the client was doing as each report ended. */
  endedWhile: BandWork[]
}

interface Rig {
  c: BandController
  band: FakeRealBand
  page: FakeTab
  work: WorkTrace
  /** From now on every raw-frame save fails, as on a full disk. */
  failSaves: () => void
  /** From now on no raw-frame save ever finishes, as when IndexedDB stops answering; and how many have started since. */
  hangSaves: () => void
  hung: () => number
}

function simOptions(extra: SimOptions = {}): SimOptions {
  return { now: () => T0, historySeconds: 120, batchDelayMs: 0, liveIntervalMs: 15, endRepeatMs: 40, buzzMs: 15, recordsPerBatch: 20, ...extra }
}

/** Counts reports and remembers what the client was doing as each ended. */
function tracer(client: () => BandController | null): { work: WorkTrace; report: (work: Work) => () => void } {
  const work: WorkTrace = { open: 0, opened: 0, endedWhile: [] }
  const report = (w: Work): (() => void) => {
    expect(w).toEqual({ kind: 'band' })
    work.open += 1
    work.opened += 1
    let ended = false
    return () => {
      if (ended) return
      ended = true
      work.open -= 1
      const c = client()
      if (c) work.endedWhile.push({ ...c.client.work })
    }
  }
  return { work, report }
}

/** One page with the band. `registry`: band work goes to the app's own registry (startWork) instead of the trace. */
function rig(options: { band?: FakeRealBand; sim?: SimOptions; registry?: boolean; timings?: Partial<BandTimings> } = {}): Rig {
  const band = options.band ?? new FakeRealBand(simOptions(options.sim))
  const page = new FakeTab('aaaa')
  let saving = true
  let hanging = false
  let hung = 0
  let c: BandController | null = null
  const { work, report } = tracer(() => c)
  const controllerOptions: BandControllerOptions = {
    support: 'ok',
    autoStart: false,
    ownership: null,
    page: page.page,
    pick: async () => band,
    alarmTimings: { rearmWaitMs: 150 },
    clientDeps: {
      now: () => T0,
      timings: { ...TIMINGS, ...options.timings },
      log: new BandLog({ persist: false }),
      recompute: async () => undefined,
      storage: {
        saveDevice: store.saveDevice,
        writeRawChunk: (...args: Parameters<typeof store.writeRawChunk>) => {
          if (hanging) {
            hung += 1
            return new Promise<number>(() => undefined)
          }
          return saving ? store.writeRawChunk(...args) : Promise.reject(new Error('QuotaExceededError'))
        },
        loadHistoryTail: store.loadHistoryTail,
        pruneRawChunks: store.pruneRawChunks,
        noteClockOffset: store.noteClockOffset,
      },
    },
  }
  if (!options.registry) controllerOptions.reportWork = report
  c = new BandController(controllerOptions)
  made.push(c)
  return {
    c,
    band,
    page,
    work,
    failSaves: () => {
      saving = false
    },
    hangSaves: () => {
      hanging = true
    },
    hung: () => hung,
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(5)
  }
}

/** Waits until the client does nothing with the band (the band check of the connection has ended) and no report is open. */
async function idle(r: Rig): Promise<void> {
  await until(() => !r.c.client.work.download && !r.c.client.work.alarm && !r.c.client.work.check && r.work.open === 0)
}

/** A band behind a phone whose notification queue overflows during every batch, as beacio reports it (lostCount). */
class OverflowingBand extends FakeRealBand {
  private readonly overflowHandlers = new Set<(role: TransportRole, info: OverflowInfo) => void>()

  onOverflow(handler: (role: TransportRole, info: OverflowInfo) => void): () => void {
    this.overflowHandlers.add(handler)
    return () => {
      this.overflowHandlers.delete(handler)
    }
  }

  override subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions): Promise<void> {
    return super.subscribe(
      role,
      (chunk) => {
        handler(chunk)
        if (role === 'data' && this.sim.inTransfer) for (const overflow of [...this.overflowHandlers]) overflow('data', { lost: 1 })
      },
      options,
    )
  }
}

/** A band whose every end of batch carries the "no valid page" trim word: it says it has caught up (PROTOCOL.md 5.4). */
class CaughtUpBand extends FakeRealBand {
  override subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions): Promise<void> {
    return super.subscribe(role, (chunk) => handler(role === 'data' ? caughtUp(chunk) : chunk), options)
  }
}

function caughtUp(chunk: Uint8Array): Uint8Array {
  const decoded = decodeFrame('whoop5', chunk)
  if (!decoded.ok) return chunk
  const { type, seq, cmd, data } = decoded.frame
  if (type !== PacketType.METADATA || cmd !== MetadataType.HISTORY_END) return chunk
  // [band time u32][u16][packet count u32][token: trim word u32, wrap word u32]
  const body = data.slice(0, 18)
  body.set([0xff, 0xff, 0xff, 0xff], 10)
  return encodeFrame('whoop5', { type, seq, cmd, data: body }, { direction: 'fromBand' })
}

/** Starts a download and resolves once it has stored its first batch, with the promise of its end (wrapped: an async function would wait for it). */
async function downloading(r: Rig): Promise<{ ended: Promise<void> }> {
  const ended = r.c.actions.syncNow()
  await until(() => r.c.client.sync.batches > 0)
  return { ended }
}

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) {
    await c.actions.disconnect()
    c.dispose()
  }
  await sleep(20)
})

interface Ending {
  outcome: SyncOutcome
  how: string
  band?: (options: SimOptions) => FakeRealBand
  sim?: SimOptions
  timings?: Partial<BandTimings>
  /** Starts the download, and whatever ends it; resolves once it has ended. */
  run: (r: Rig) => Promise<unknown>
}

const LONG: SimOptions = { historySeconds: 3000, batchDelayMs: 10 }

const ENDINGS: Ending[] = [
  { outcome: 'complete', how: 'it finishes', run: (r) => r.c.actions.syncNow() },
  { outcome: 'caught-up', how: 'the band says it has caught up', band: (o) => new CaughtUpBand(o), run: (r) => r.c.actions.syncNow() },
  { outcome: 'dry-run', how: 'a trial ends', run: (r) => r.c.actions.syncNow({ dryRun: true }) },
  { outcome: 'quiet', how: 'the band goes quiet', sim: { faults: { stallAfterRecords: 10 } }, run: (r) => r.c.actions.syncNow() },
  { outcome: 'no-start', how: 'the band never starts sending', sim: { faults: { ignoreHistoryRequests: 3 } }, run: (r) => r.c.actions.syncNow() },
  {
    outcome: 'cancelled',
    how: 'the person cancels it',
    sim: LONG,
    run: async (r) => {
      const { ended } = await downloading(r)
      await r.c.actions.cancelSync()
      await ended
    },
  },
  { outcome: 'link-lost', how: 'the link drops', sim: { faults: { dropLinkAfterRecords: 30 } }, run: (r) => r.c.actions.syncNow() },
  {
    outcome: 'handed-over',
    how: 'another tab takes the band',
    sim: LONG,
    run: async (r) => {
      const { ended } = await downloading(r)
      r.c.client.release('handed-over')
      await ended
    },
  },
  {
    outcome: 'save-failed',
    how: 'a batch cannot be saved',
    run: async (r) => {
      r.failSaves()
      await r.c.actions.syncNow()
    },
  },
  {
    outcome: 'save-failed',
    how: "this device's storage stops answering during a save",
    timings: { storageWaitMs: 300 },
    run: async (r) => {
      r.hangSaves()
      await r.c.actions.syncNow()
    },
  },
  {
    outcome: 'cancelled',
    how: 'the person cancels it while a save never finishes',
    sim: LONG,
    run: async (r) => {
      const { ended } = await downloading(r)
      r.hangSaves()
      await until(() => r.hung() > 0)
      await r.c.actions.cancelSync()
      await ended
    },
  },
  { outcome: 'ack-failed', how: 'the band refuses the acknowledgements', sim: { faults: { failAckWrites: 2 } }, run: (r) => r.c.actions.syncNow() },
  { outcome: 'damaged', how: 'every batch arrives damaged', band: (o) => new OverflowingBand(o), run: (r) => r.c.actions.syncNow() },
]

describe('band work while downloading', () => {
  for (const ending of ENDINGS) {
    it(`is reported while the download runs and ends with it when ${ending.how} (${ending.outcome})`, async () => {
      const options = simOptions(ending.sim)
      const r = rig({ band: ending.band?.(options) ?? new FakeRealBand(options), ...(ending.timings ? { timings: ending.timings } : {}) })
      await r.c.actions.connect()
      await idle(r)
      const before = r.work.opened
      let reported = false
      const stop = r.c.client.on('sync', (p) => {
        if (p.running && r.work.open === 1) reported = true
      })
      await ending.run(r)
      stop()
      expect(r.c.client.sync.outcome).toBe(ending.outcome)
      expect(reported).toBe(true)
      // One report for the whole download, ended with it.
      expect(r.work.opened).toBe(before + 1)
      expect(r.work.open).toBe(0)
      expect(r.work.endedWhile.at(-1)).toEqual(IDLE)
      expect(r.c.getSnapshot().work).toEqual(IDLE)
    }, 15_000)
  }

  it('keeps one report through the wait for the band to leave an earlier transfer', async () => {
    const r = rig()
    await r.c.actions.connect()
    await idle(r)
    const before = r.work.opened
    let reportedWhileWaiting = false
    const stop = r.c.client.on('sync', (p) => {
      if (p.wait && r.work.open === 1) reportedWhileWaiting = true
    })
    r.c.client.assumeBandBusy('an earlier transfer may still be running')
    await r.c.actions.syncNow()
    stop()
    expect(reportedWhileWaiting).toBe(true)
    expect(r.c.client.sync.outcome).toBe('complete')
    expect(r.c.client.sync.waitedMs).toBeGreaterThan(0)
    expect(r.work.opened).toBe(before + 1)
    expect(r.work.open).toBe(0)
  })

  it('keeps one report from an alarm command through the download that waited for it', async () => {
    const r = rig({ sim: { buzzMs: 150 } })
    await r.c.actions.connect()
    await idle(r)
    const before = r.work.opened
    const buzz = r.c.client.testBuzz()
    const sync = r.c.actions.syncNow()
    expect(r.c.client.work).toEqual({ download: true, alarm: true, check: false })
    expect(r.work.open).toBe(1)
    expect((await buzz).outcome).toBe('played')
    expect(r.work.open).toBe(1)
    await sync
    expect(r.c.client.sync.outcome).toBe('complete')
    expect(r.work.opened).toBe(before + 1)
    expect(r.work.open).toBe(0)
  })

  it('reports nothing for a download that is refused', async () => {
    const r = rig()
    await r.c.actions.syncNow()
    expect(r.c.client.sync.outcome).toBe('refused')
    expect(r.work.opened).toBe(0)
  })

  it('ends the report at once when the page goes away for good during a download, and reports nothing more', async () => {
    const r = rig({ sim: LONG })
    await r.c.actions.connect()
    await idle(r)
    const { ended } = await downloading(r)
    expect(r.work.open).toBe(1)
    r.page.pageHide(false)
    // At once, while the client still finishes up: an update need not wait for a page that is going away.
    expect(r.work.open).toBe(0)
    await ended
    expect(r.c.client.sync.outcome).toBe('link-lost')
    expect(r.work.open).toBe(0)
    // Shown again from the back-forward cache: nothing runs, so nothing is reported.
    r.page.pageShow(true)
    await sleep(50)
    expect(r.work.open).toBe(0)
    expect(r.work.opened).toBe(2)
  })

  it('ends with a download whose save never finishes when the page goes into the back-forward cache, and is not reported again when it is shown', async () => {
    const r = rig({ sim: LONG })
    await r.c.actions.connect()
    await idle(r)
    const { ended } = await downloading(r)
    r.hangSaves()
    await until(() => r.hung() > 0)
    r.page.pageHide(true)
    expect(r.work.open).toBe(0)
    // The download ends without waiting for the save, so the page shown again has nothing to report.
    await ended
    expect(r.c.client.sync.running).toBe(false)
    expect(r.c.client.work.download).toBe(false)
    r.page.pageShow(true)
    await sleep(50)
    expect(r.work.open).toBe(0)
  })

  it('holds an app update while the band downloads, in the app registry, and lets it go after', async () => {
    const r = rig({ registry: true, sim: LONG })
    const seen: string[] = []
    const stop = subscribeWork(() => {
      const open = unfinishedWork()
      if (open.length > 0) seen.push(holdMessage(open))
    })
    await r.c.actions.connect()
    await until(() => !r.c.client.work.check)
    expect(unfinishedWork()).toEqual([])
    const { ended } = await downloading(r)
    expect(unfinishedWork()).toEqual([{ kind: 'band' }])
    expect(holdMessage(unfinishedWork())).toBe('Wait for the band to finish, then update')
    await r.c.actions.cancelSync()
    await ended
    stop()
    expect(unfinishedWork()).toEqual([])
    // The band check after connecting held it too.
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(new Set(seen)).toEqual(new Set(['Wait for the band to finish, then update']))
  })
})

describe('band work while an alarm command runs', () => {
  const cases: { how: string; outcome: string; faults?: SimOptions['faults']; before?: (r: Rig) => Promise<unknown>; run: (r: Rig) => Promise<{ outcome: string }> }[] = [
    { how: 'the band confirms an alarm', outcome: 'confirmed', run: (r) => r.c.actions.setAlarm('06:30', 'daily') },
    { how: 'the band refuses it', outcome: 'refused', faults: { alarmRefuse: 11 }, run: (r) => r.c.actions.setAlarm('06:30', 'daily') },
    { how: 'the band does not answer', outcome: 'unknown', faults: { alarmSilent: 1 }, run: (r) => r.c.actions.setAlarm('06:30', 'daily') },
    { how: 'the link drops before the answer', outcome: 'unknown', faults: { dropLinkOnAlarm: true }, run: (r) => r.c.actions.setAlarm('06:30', 'daily') },
    { how: 'the alarm is turned off', outcome: 'cleared', before: (r) => r.c.actions.setAlarm('06:30', 'daily'), run: (r) => r.c.actions.clearAlarm() },
    { how: 'a test buzz plays', outcome: 'played', run: (r) => r.c.actions.testBuzz() },
    { how: 'a test buzz is not confirmed', outcome: 'sent', faults: { buzzNoFinal: true }, run: (r) => r.c.actions.testBuzz() },
  ]
  for (const each of cases) {
    it(`is reported while it waits and ends when ${each.how}`, async () => {
      const r = rig({ sim: { faults: each.faults ?? {} } })
      await r.c.actions.connect()
      await idle(r)
      await each.before?.(r)
      await idle(r)
      const before = r.work.opened
      let reported = false
      const stop = r.c.subscribe(() => {
        if (r.c.getSnapshot().alarm.busy && r.work.open === 1) reported = true
      })
      const result = await each.run(r)
      stop()
      expect(result.outcome).toBe(each.outcome)
      expect(reported).toBe(true)
      expect(r.work.opened).toBe(before + 1)
      await until(() => r.work.open === 0)
      expect(r.c.client.work).toEqual(IDLE)
      expect(r.work.endedWhile.at(-1)).toEqual(IDLE)
    })
  }

  it('reports nothing for an alarm command that is not sent', async () => {
    const r = rig()
    expect((await r.c.actions.setAlarm('06:30', 'daily')).outcome).toBe('blocked')
    expect((await r.c.actions.testBuzz()).outcome).toBe('blocked')
    expect(r.work.opened).toBe(0)
  })
})

describe('band work while the band check runs', () => {
  it('is reported from the start of the handshake until live heart rate arrives', async () => {
    const r = rig()
    const checking: boolean[] = []
    r.c.client.on('work', (w) => checking.push(w.check))
    await r.c.actions.connect()
    await idle(r)
    expect(checking).toEqual([true, false])
    expect(r.c.getSnapshot().check).toMatchObject({ running: false })
    expect(r.work.opened).toBe(1)
    expect(r.work.endedWhile).toEqual([IDLE])
  })

  it('ends when live heart rate never comes', async () => {
    const r = rig({ sim: { liveIntervalMs: 60_000 } })
    await r.c.actions.connect()
    expect(r.work.open).toBe(1)
    await idle(r)
    expect(r.c.getSnapshot().check).toMatchObject({ running: false, liveHeartRate: false })
    expect(r.work.opened).toBe(1)
  })

  it('ends when the handshake fails', async () => {
    for (const faults of [{ refuseBond: true }, { silent: true }]) {
      const r = rig({ sim: { faults } })
      await r.c.actions.connect()
      await idle(r)
      expect(r.c.getSnapshot().state).not.toBe('ready')
      expect(r.work.opened).toBe(1)
      expect(r.work.open).toBe(0)
    }
  })

  it('ends when the link drops while it waits for live heart rate, or the page goes away for good', async () => {
    const dropped = rig({ sim: { liveIntervalMs: 60_000 }, timings: { checkLiveMs: 60_000 } })
    await dropped.c.actions.connect()
    expect(dropped.c.client.work.check).toBe(true)
    expect(dropped.work.open).toBe(1)
    dropped.band.sim.dropLink()
    await until(() => dropped.work.open === 0)
    expect(dropped.c.client.work).toEqual(IDLE)

    const closed = rig({ sim: { liveIntervalMs: 60_000 }, timings: { checkLiveMs: 60_000 } })
    await closed.c.actions.connect()
    expect(closed.work.open).toBe(1)
    closed.page.pageHide(false)
    expect(closed.work.open).toBe(0)
    await until(() => !closed.c.client.work.check)
    expect(closed.work.opened).toBe(1)
  })
})

describe('band work with two tabs', () => {
  it('ends in the tab that was downloading when another tab takes the band, which sends nothing more', async () => {
    await store.saveDevice('band-1', { name: 'WHOOP 5AG0000001', generation: 'whoop5', lastSeenAt: T0 })
    const locks = new LockHub()
    const channels = new ChannelHub()
    const open = (id: string, sim: SimOptions, visible: boolean) => {
      const page = new FakeTab(id)
      page.visible = visible
      const band = new FakeRealBand(simOptions(sim))
      let c: BandController | null = null
      const { work, report } = tracer(() => c)
      c = new BandController({
        support: 'ok',
        autoStart: false,
        page: page.page,
        ownership: tabEnv(page, locks, channels),
        pick: async () => band,
        remembered: async () => ({ transport: band, reason: 'id', granted: 1 }),
        autoTimings: { linkLostWaitMs: 10, gapsMs: [0, 0, 0] },
        reportWork: report,
        clientDeps: { now: () => T0, timings: TIMINGS, log: new BandLog({ persist: false, tab: id }), recompute: async () => undefined },
      })
      made.push(c)
      return { c, band, page, work }
    }
    const a = open('aaaa', LONG, true)
    await a.c.actions.connect()
    await until(() => !a.c.client.work.check && a.work.open === 0)
    const sync = a.c.actions.syncNow()
    await until(() => a.c.client.sync.batches > 0)
    expect(a.work.open).toBe(1)

    // The other tab opens in the background, then the person taps "Use the band here" in it.
    const b = open('bbbb', {}, false)
    await b.c.start()
    b.page.visible = true
    await b.c.actions.useBandHere()
    await sync
    expect(a.c.client.sync.outcome).toBe('handed-over')
    expect(a.work.open).toBe(0)
    expect(a.work.endedWhile.at(-1)).toEqual(IDLE)
    const written = a.band.commands.length
    await sleep(200)
    expect(a.band.commands.length).toBe(written)
    // The tab that has the band now reports its own work, and ends it too.
    expect(b.c.getSnapshot()).toMatchObject({ state: 'ready', owner: 'this-tab' })
    await until(() => !b.c.client.work.check && b.work.open === 0)
    expect(b.work.opened).toBeGreaterThan(0)
  })
})
