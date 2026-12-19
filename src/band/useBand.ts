/**
 * One band connection for the whole app, and the React hook that reads it.
 *
 * BandController owns the shared BandClient and keeps one immutable snapshot of everything a
 * screen shows. useBand() subscribes to it through useSyncExternalStore, so calling the hook
 * from many components costs one subscription each and no extra work in the client.
 */
import { useMemo, useSyncExternalStore } from 'react'
import { ingestSamples, recomputeHealth } from '@/lib/health/store'
import type { BandDevice } from '@/lib/types'
import { BandClient } from './client'
import type { BandClientDeps, BandMode, BandState, ConnectOptions, LiveReading, SyncOptions, SyncProgress } from './client'
import { bandLog, exportLog } from './log'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import { forgetDevice, hasRealDevice, listDevices, noteSimulatedRange, purgeSimulatedData, reprocessRawChunks } from './store'
import type { IngestFn, RecomputeFn, ReprocessResult } from './store'
import { SIM_DEVICE_ID, TransportError, WebBluetoothTransport, detectSupport, supportMessage } from './transport'
import type { SupportHint, Transport } from './transport'

/** Everything a screen reads. Replaced as a whole on every change; never changed in place. */
export interface BandSnapshot {
  /** False when this browser cannot do Bluetooth at all; `supportHint` says why. */
  supported: boolean
  supportHint: SupportHint
  state: BandState
  /** A plain sentence, or null. */
  error: string | null
  /** The connected band, or the one last used on this device. */
  device: BandDevice | null
  live: LiveReading | null
  /** About the last five minutes of live heart rate, oldest first. */
  liveSeries: readonly { t: number; hr: number }[]
  /** 0..100, or null when not known yet. */
  battery: number | null
  sync: SyncProgress
  /** What the open connection can do; null when there is none. */
  mode: BandMode | null
  /** Something worth telling the person that is not a failure, or null. */
  notice: string | null
}

export interface BandActions {
  /** Opens the browser's device picker and connects. Call it straight from a tap. */
  connect(): Promise<void>
  /** Connects to the built-in simulated band (demo mode). */
  connectSimulator(options?: SimOptions): Promise<void>
  /** Connects again to the last band, without the picker where the browser allows it. Call it from a tap. */
  reconnect(): Promise<void>
  disconnect(): Promise<void>
  /** Downloads history. Resolves when the download has ended; progress is in `sync`. */
  syncNow(options?: SyncOptions): Promise<void>
  /** Stops a running download; the band keeps what was not confirmed. */
  cancelSync(): Promise<void>
  /** Opens the picker and connects without asking the band for anything; for troubleshooting. Call it from a tap. */
  listenOnly(): Promise<void>
  /** The diagnostics log as one block of text to copy or share. */
  exportLog(): string
  /** Decodes every stored raw frame again (after an app update that fixed a decoder). */
  reprocess(): Promise<ReprocessResult>
  /** Disconnects and removes the band and its raw frames from this device. Decoded heart-rate history stays. */
  forget(): Promise<void>
  /** Looks again at whether this browser can reach a band: a Bluetooth extension can be switched on while the page is open. */
  recheckSupport(): void
}

export interface BandControllerOptions {
  /** Passed to the BandClient the controller makes (timings, log, clock); its ingest is always the controller's own. */
  clientDeps?: Partial<BandClientDeps>
  /** For tests: what the browser supports. */
  support?: SupportHint
  /** For tests: how a real band is picked. */
  pick?: () => Promise<Transport>
  /** For tests: skip reading the database when the first subscriber arrives. */
  autoStart?: boolean
}

/** The shared client plus the snapshot the hook serves. */
export class BandController {
  readonly client: BandClient
  readonly actions: BandActions
  private readonly listeners = new Set<() => void>()
  private readonly pick: () => Promise<Transport>
  private readonly recompute: RecomputeFn
  private snapshot: BandSnapshot
  private stored: BandDevice | null = null
  private notice: string | null = null
  private localError: string | null = null
  private started: boolean
  /** For tests: the support hint given to the constructor, which no later look at the browser replaces. */
  private readonly fixedSupport: SupportHint | undefined
  /** True while the simulator is connected next to a real band's data: its samples are shown, not stored. */
  private simDry = false
  /** The screen wake lock held while history downloads, where the browser has one. */
  private screenLock: WakeLockSentinel | null = null
  private screenWanted = false

  constructor(options: BandControllerOptions = {}) {
    const ingest: IngestFn = async (samples, src) => {
      const transport = this.client.knownTransport
      if (transport?.id !== SIM_DEVICE_ID) return ingestSamples(samples, src)
      // Simulated heart rates are never merged into a real band's history.
      if (this.simDry) return { minutes: 0, from: 0, to: 0, days: [] }
      const result = await ingestSamples(samples, src)
      if (result.minutes > 0) await noteSimulatedRange(result.from, result.to)
      return result
    }
    this.recompute = options.clientDeps?.recompute ?? recomputeHealth
    this.client = new BandClient({ ...options.clientDeps, ingest, recompute: this.recompute })
    this.pick = options.pick ?? (() => WebBluetoothTransport.request())
    this.started = options.autoStart === false
    this.fixedSupport = options.support
    const hint = options.support ?? detectSupport()
    this.snapshot = {
      supported: hint === 'ok',
      supportHint: hint,
      state: this.client.state,
      error: this.client.error,
      device: this.client.device,
      live: this.client.live,
      liveSeries: this.client.liveSeries,
      battery: this.client.battery,
      sync: this.client.sync,
      mode: this.client.mode,
      notice: this.client.notice,
    }
    const refresh = () => this.refresh()
    this.client.on('state', () => this.holdScreen())
    // A wake lock ends whenever the page is hidden, so it is asked for again when the page is back.
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => this.holdScreen())
    // On an iPhone, Bluetooth comes from a Safari extension the person sets up in another app and
    // then comes back from; a page restored from the back-forward cache keeps its old answer too.
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.recheckSupport()
      })
    }
    if (typeof window !== 'undefined') window.addEventListener('pageshow', () => this.recheckSupport())
    this.client.on('state', refresh)
    this.client.on('device', refresh)
    this.client.on('live', refresh)
    this.client.on('battery', refresh)
    this.client.on('sync', refresh)
    this.actions = {
      connect: () => this.connect({}),
      connectSimulator: (simOptions) => this.connectSimulator(simOptions),
      reconnect: () => this.reconnect(),
      disconnect: () => this.client.disconnect(),
      syncNow: async (syncOptions) => {
        await this.client.syncNow(syncOptions)
      },
      cancelSync: () => this.client.cancelSync(),
      listenOnly: () => this.connect({ listenOnly: true }),
      exportLog: () => exportLog(),
      reprocess: () => reprocessRawChunks({ recompute: this.recompute }),
      forget: () => this.forget(),
      recheckSupport: () => this.recheckSupport(),
    }
  }

  /** For useSyncExternalStore. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (!this.started) {
      this.started = true
      void this.start()
    }
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** For useSyncExternalStore: the same object until something changes. */
  readonly getSnapshot = (): BandSnapshot => this.snapshot

  /**
   * Reads what an earlier visit left: the log, the band last used, and raw frames that were
   * saved but not decoded (a tab closed in the middle of a download). Runs once, when the
   * first component subscribes.
   */
  async start(): Promise<void> {
    this.started = true
    try {
      await bandLog.load()
      const devices = await listDevices()
      this.stored = devices[0] ?? null
      this.refresh()
      const pending = await reprocessRawChunks({ onlyUnprocessed: true, recompute: this.recompute })
      if (pending.chunks > 0) bandLog.note(`start: decoded ${pending.chunks} stored chunks left undecoded by an earlier visit (${pending.records} records)`, Date.now())
    } catch (error) {
      bandLog.note(`start: ${error instanceof Error ? error.message : 'could not read stored band data'}`, Date.now())
    }
  }

  /**
   * Keeps the screen on while history downloads. A phone that locks its screen suspends the page
   * and the transfer waits with it, and a long backlog takes many minutes to download.
   */
  private holdScreen(): void {
    this.screenWanted = this.client.state === 'syncing'
    if (!this.screenWanted) {
      const lock = this.screenLock
      this.screenLock = null
      if (lock) void lock.release().catch(() => undefined)
      return
    }
    if (this.screenLock || typeof navigator === 'undefined' || typeof document === 'undefined') return
    if (document.visibilityState !== 'visible' || !('wakeLock' in navigator)) return
    navigator.wakeLock.request('screen').then(
      (lock) => {
        if (!this.screenWanted || this.screenLock) {
          void lock.release().catch(() => undefined)
          return
        }
        this.screenLock = lock
        lock.addEventListener('release', () => {
          if (this.screenLock === lock) this.screenLock = null
        })
      },
      // Low Power Mode and some browsers refuse. The download still runs for as long as the screen stays on.
      () => undefined,
    )
  }

  private recheckSupport(): void {
    const hint = this.fixedSupport ?? detectSupport()
    if (hint === this.snapshot.supportHint) return
    // The sentence that explained why there was no picker no longer describes this browser.
    if (this.localError === supportMessage(this.snapshot.supportHint)) this.localError = null
    this.snapshot = { ...this.snapshot, supported: hint === 'ok', supportHint: hint, error: this.client.error ?? this.localError }
    for (const listener of [...this.listeners]) listener()
  }

  private refresh(): void {
    const c = this.client
    const device = c.device ?? (c.state === 'idle' || c.state === 'disconnected' || c.state === 'error' ? this.stored : null)
    if (c.device) this.stored = c.device
    const s = this.snapshot
    const notice = c.notice ?? this.notice
    const error = c.error ?? this.localError
    if (
      s.state === c.state &&
      s.error === error &&
      s.device === device &&
      s.live === c.live &&
      s.liveSeries === c.liveSeries &&
      s.battery === c.battery &&
      s.sync === c.sync &&
      s.mode === c.mode &&
      s.notice === notice
    ) {
      return
    }
    this.snapshot = { ...s, state: c.state, error, device, live: c.live, liveSeries: c.liveSeries, battery: c.battery, sync: c.sync, mode: c.mode, notice }
    for (const listener of [...this.listeners]) listener()
  }

  private async connect(options: ConnectOptions): Promise<void> {
    if (!this.snapshot.supported) {
      // No picker to open: say why, in the place a screen already shows.
      this.localError = supportMessage(this.snapshot.supportHint)
      this.refresh()
      return
    }
    this.localError = null
    this.notice = null
    this.simDry = false
    // The picker is opened in this same turn, before anything is awaited: browsers only allow it straight from a tap.
    await this.client.connectVia(async () => {
      const transport = await this.pick()
      // A real band is about to deliver real data: simulated minutes must be gone before it does.
      await purgeSimulatedData(this.recompute).catch(() => undefined)
      return transport
    }, options)
  }

  private async connectSimulator(options: SimOptions = {}): Promise<void> {
    this.localError = null
    this.notice = null
    this.simDry = await hasRealDevice().catch(() => true)
    if (this.simDry) this.notice = 'Demo band: its heart rate is shown here but not saved, because this device already holds data from a real band.'
    await this.client.connect(new SimTransport(options))
    this.refresh()
  }

  private async reconnect(): Promise<void> {
    if (this.client.knownTransport) {
      await this.client.reconnect()
      return
    }
    const device = this.stored
    if (device?.id === SIM_DEVICE_ID || device?.generation === 'sim') {
      await this.connectSimulator()
      return
    }
    if (device && this.snapshot.supported) {
      // Only some browsers can find a band again after a reload; elsewhere the picker has to be shown.
      const remembered = await WebBluetoothTransport.remembered(device.id)
      if (remembered) {
        await this.client.connect(remembered)
        return
      }
      await this.client.connectVia(() => Promise.reject(new TransportError('cancelled', 'reconnecting', 'This browser cannot find the band again by itself after the page was reloaded. Tap Connect and choose it from the list.')))
      return
    }
    await this.connect({})
  }

  private async forget(): Promise<void> {
    const id = this.client.device?.id ?? this.stored?.id
    await this.client.forget()
    this.stored = null
    this.notice = null
    if (id === SIM_DEVICE_ID) await purgeSimulatedData(this.recompute)
    else if (id) await forgetDevice(id)
    const devices = await listDevices().catch(() => [])
    this.stored = devices[0] ?? null
    this.refresh()
  }
}

/** The app's one band controller. */
export const band = new BandController()

/**
 * The band, for any component: state, live heart rate, battery, sync progress and the
 * actions. Cheap to call from several components; all of them share one connection.
 */
export function useBand(): BandSnapshot & BandActions {
  const snapshot = useSyncExternalStore(band.subscribe, band.getSnapshot, band.getSnapshot)
  return useMemo(() => ({ ...snapshot, ...band.actions }), [snapshot])
}

/**
 * One value out of the band snapshot, for a component that should not re-render every second
 * while live heart rate ticks. `select` must return a primitive or a part of the snapshot itself.
 */
export function useBandValue<T>(select: (snapshot: BandSnapshot) => T): T {
  return useSyncExternalStore(
    band.subscribe,
    () => select(band.getSnapshot()),
    () => select(band.getSnapshot()),
  )
}
