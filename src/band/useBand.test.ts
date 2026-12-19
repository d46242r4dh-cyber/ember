import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import type { ISODate } from '@/lib/types'
import type { BandTimings } from './client'
import { BandLog } from './log'
import type { SimOptions } from './sim'
import { SAMPLE_DEVICE_ID, saveDevice } from './store'
import { SIM_DEVICE_ID, TransportError } from './transport'
import { BandController } from './useBand'
import type { BandControllerOptions, BandSnapshot } from './useBand'

const TIMINGS: BandTimings = { replyMs: 200, dataRangeMs: 300, historyIdleMs: 300, liveFlushMs: 1000, keepAliveMs: 60_000, preHistoryMs: 0, ackRetryMs: [5], partialFrameMs: 100, probeFlushMs: 20, busyAfterEndMs: 250, busyAfterStartMs: 300, busyAfterRequestMs: 300, strayFrameBusyMs: 80, startWatchdogMs: 200, quietRetryMs: 20, maxRequests: 3, lastRequestAfterMs: 300 }
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const SIM: SimOptions = { now: () => T0, historySeconds: 300, batchDelayMs: 0, liveIntervalMs: 15 }

const made: BandController[] = []
const recomputed: ISODate[][] = []

function controller(options: BandControllerOptions = {}): BandController {
  const c = new BandController({
    support: 'ok',
    autoStart: false,
    ...options,
    clientDeps: { now: () => T0, timings: TIMINGS, log: new BandLog({ persist: false }), recompute: async (days) => void recomputed.push([...days]), ...options.clientDeps },
  })
  made.push(c)
  return c
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

beforeEach(async () => {
  recomputed.length = 0
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const c of made.splice(0)) await c.actions.disconnect()
})

describe('BandController', () => {
  it('serves one stable snapshot and tells subscribers when it changes', async () => {
    const c = controller()
    const first = c.getSnapshot()
    expect(first).toMatchObject({ supported: true, supportHint: 'ok', state: 'idle', error: null, device: null, live: null, liveSeries: [], battery: null, mode: null, notice: null })
    expect(first.sync).toMatchObject({ running: false, records: 0, from: null, to: null, message: '' })
    expect(c.getSnapshot()).toBe(first)
    const seen: BandSnapshot[] = []
    const stop = c.subscribe(() => seen.push(c.getSnapshot()))
    await c.actions.connectSimulator(SIM)
    expect(c.getSnapshot().state).toBe('ready')
    expect(seen.map((s) => s.state)).toContain('handshaking')
    await until(() => c.getSnapshot().live !== null && c.getSnapshot().device?.firmware !== undefined)
    const snap = c.getSnapshot()
    expect(snap).toMatchObject({ mode: 'full', battery: 68, device: { id: SIM_DEVICE_ID, generation: 'sim', firmware: '50.42.1.0' } })
    expect(snap.live?.hr).toBeGreaterThan(40)
    expect(snap.liveSeries.length).toBeGreaterThan(0)
    stop()
    const count = seen.length
    await until(() => c.getSnapshot() !== snap)
    expect(seen.length).toBe(count)
  })

  it('stores the simulated history in demo mode and takes it out again on forget', async () => {
    const c = controller()
    await c.actions.connectSimulator(SIM)
    await c.actions.syncNow()
    expect(c.getSnapshot().sync).toMatchObject({ running: false, records: 300 })
    expect(c.getSnapshot().sync.message).toBe('Downloaded 5 minutes.')
    expect(await db.hrMinutes.count()).toBeGreaterThanOrEqual(5)
    // The simulator's raw frames are not worth keeping once decoded.
    expect(await db.rawChunks.where('processed').equals(1).count()).toBe(0)
    expect(c.actions.exportLog()).toContain('Ember band diagnostics')
    await c.actions.forget()
    expect(c.getSnapshot()).toMatchObject({ state: 'idle', device: null, live: null, battery: null })
    expect(await db.hrMinutes.count()).toBe(0)
    expect(await db.devices.count()).toBe(0)
    expect(await db.rawChunks.count()).toBe(0)
    expect(recomputed.length).toBeGreaterThanOrEqual(2)
  })

  it('shows the simulator without storing its heart rate when a real band is on record', async () => {
    await saveDevice('real-1', { name: 'WHOOP 5AG7654321', generation: 'whoop5', lastSeenAt: T0 })
    const c = controller()
    await c.start()
    expect(c.getSnapshot().device).toMatchObject({ id: 'real-1' })
    await c.actions.connectSimulator(SIM)
    expect(c.getSnapshot().notice).toMatch(/not saved/)
    await c.actions.syncNow()
    expect(c.getSnapshot().sync.records).toBe(300)
    await c.actions.disconnect()
    expect(await db.hrMinutes.count()).toBe(0)
    expect(c.getSnapshot().state).toBe('disconnected')
  })

  it('notices that Bluetooth arrived while the page was open', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const setNavigator = (value: unknown) => Object.defineProperty(globalThis, 'navigator', { value, configurable: true })
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    try {
      setNavigator({ userAgent: iphone })
      // No fixed answer: the controller looks at the browser itself.
      const c = controller({ support: undefined })
      let changes = 0
      c.subscribe(() => {
        changes += 1
      })
      expect(c.getSnapshot()).toMatchObject({ supported: false, supportHint: 'ios-needs-extension' })
      await c.actions.connect()
      expect(c.getSnapshot().error).toMatch(/beacio/)

      // The person installs the extension, allows it and comes back to the page.
      setNavigator({ userAgent: iphone, bluetooth: {} })
      const before = changes
      c.actions.recheckSupport()
      expect(c.getSnapshot()).toMatchObject({ supported: true, supportHint: 'ok', error: null })
      expect(changes).toBe(before + 1)
      c.actions.recheckSupport()
      expect(changes).toBe(before + 1)
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original)
    }
  })

  it('explains why there is no picker where Bluetooth is missing', async () => {
    const c = controller({ support: 'ios-needs-extension' })
    expect(c.getSnapshot()).toMatchObject({ supported: false, supportHint: 'ios-needs-extension' })
    await c.actions.connect()
    expect(c.getSnapshot().state).toBe('idle')
    expect(c.getSnapshot().error).toMatch(/beacio/)
  })

  it('goes back to idle with a sentence when the picker is cancelled, and to error when it fails', async () => {
    const cancelled = controller({ pick: () => Promise.reject(new TransportError('cancelled', 'choosing a band', 'No band was chosen.')) })
    const states: string[] = []
    cancelled.subscribe(() => states.push(cancelled.getSnapshot().state))
    await cancelled.actions.connect()
    expect(states[0]).toBe('requesting')
    expect(cancelled.getSnapshot()).toMatchObject({ state: 'idle', error: 'No band was chosen.' })
    const broken = controller({ pick: () => Promise.reject(Object.assign(new Error('Bluetooth adapter not available.'), { name: 'NotFoundError' })) })
    await broken.actions.listenOnly()
    expect(broken.getSnapshot().state).toBe('error')
    expect(broken.getSnapshot().error).toMatch(/^While choosing a band, /)
  })

  it('reconnects to the band of this page without the picker', async () => {
    const c = controller()
    await c.actions.connectSimulator(SIM)
    await c.actions.disconnect()
    expect(c.getSnapshot().state).toBe('disconnected')
    expect(c.getSnapshot().device?.id).toBe(SIM_DEVICE_ID)
    await c.actions.reconnect()
    expect(c.getSnapshot().state).toBe('ready')
  })

  it('shows the real band, not the sample band loaded after it, and never reconnects to the sample band', async () => {
    await saveDevice('real-1', { name: 'WHOOP 5AG7654321', generation: 'whoop5', lastSeenAt: T0 - 86_400_000 })
    await saveDevice(SAMPLE_DEVICE_ID, { name: 'Sample band', generation: 'sim', lastSeenAt: T0 })
    const both = controller({ remembered: async () => ({ transport: null, reason: 'no-getDevices', granted: null }) })
    await both.start()
    expect(both.getSnapshot().device).toMatchObject({ id: 'real-1' })

    await db.devices.delete('real-1')
    let picks = 0
    const sampleOnly = controller({
      pick: () => {
        picks += 1
        return Promise.reject(new TransportError('cancelled', 'choosing a band', 'No band was chosen.'))
      },
    })
    await sampleOnly.start()
    expect(sampleOnly.getSnapshot().device).toMatchObject({ id: SAMPLE_DEVICE_ID })
    expect(sampleOnly.getSnapshot().auto.reason).toBe('no-band')
    // Reconnect has nothing to go back to: it opens the chooser, as Connect does.
    await sampleOnly.actions.reconnect()
    expect(picks).toBe(1)
    expect(sampleOnly.client.knownTransport).toBeNull()
  })
})

