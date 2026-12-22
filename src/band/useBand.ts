/**
 * One band connection for the whole app, and the React hook that reads it.
 *
 * BandController owns the shared BandClient and keeps one immutable snapshot of everything a
 * screen shows. useBand() subscribes to it through useSyncExternalStore, so calling the hook
 * from many components costs one subscription each and no extra work in the client.
 *
 * The controller also decides when this page may use the band (owner.ts: one Ember tab owns
 * the band) and reconnects by itself where the browser allows it: when the page opens, when it
 * becomes visible or is shown again from the back-forward cache, and once, quietly, after the
 * link drops. It never opens the device chooser by itself and never connects the simulator by
 * itself; Disconnect and Forget switch the automatic reconnect off for that band until the
 * person connects by hand again.
 *
 * Once a connection is ready it downloads history by itself (automatic download, on by default)
 * when a download the person started has finished on this band before and the last finished one
 * is at least 15 minutes old: never a trial, never two at once, never while an alarm command runs,
 * only in the tab that has the band and only with the page in front (PROTOCOL.md 6.7). While this
 * tab downloads, runs an alarm command or checks the band, it reports band work (src/app/work.ts),
 * so an app update waits for it.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { startWork } from '@/app/work'
import type { Work } from '@/app/work'
import { addDays, toISODate } from '@/lib/dates'
import { ingestSamples, recomputeHealth } from '@/lib/health/store'
import { getKv, setKv } from '@/lib/settings'
import type { BandDevice } from '@/lib/types'
import { MAX_ALARM_LEAD_MS, dailyRearmFrom, localClockText, parseWakeTime, wakeTimeText } from './alarmtime'
import { ALARM_NEEDS_CONNECTION, ALARM_UNSUPPORTED_OTHER, ALARM_UNSUPPORTED_WHOOP4, AUTO_NEEDS_TAP, BandClient, HANDED_OVER } from './client'
import type {
  AlarmClearOutcome,
  AlarmClearResult,
  AlarmEventNotice,
  AlarmSetOutcome,
  AlarmSetResult,
  BandClientDeps,
  BandEvents,
  BandMode,
  BandState,
  BandWork,
  BuzzOutcome,
  BuzzResult,
  ConnectVia,
  LiveReading,
  SyncOptions,
  SyncProgress,
  SyncWait,
} from './client'
import type { BandCheck } from './check'
import { bandLog } from './log'
import type { BandLog } from './log'
import { BandOwnership, browserOwnershipEnv } from './owner'
import type { AcquireResult, BandOwner, OwnershipEnv } from './owner'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import { SAMPLE_DEVICE_ID, forgetDevice, hasRealDevice, isRealDevice, listDevices, noteSimulatedRange, preferredDevice, purgeSimulatedData, reprocessRawChunks } from './store'
import type { BandDeviceRecord, IngestFn, RecomputeFn, ReprocessResult } from './store'
import { countStoredSteps, stepsNote } from './steps'
import { SIM_DEVICE_ID, TransportError, WebBluetoothTransport, detectSupport, supportMessage } from './transport'
import type { RememberResult, SupportHint, Transport } from './transport'

/** Why Ember cannot reconnect by itself right now; the screen then offers Reconnect and says why. */
export type AutoBlock =
  /** No real band is stored on this device (the simulator and the sample band never count). */
  | 'no-band'
  /** The person tapped Disconnect or Forget; it stays off until they connect by hand again. */
  | 'off'
  /** This browser cannot reach a band at all. */
  | 'unsupported'
  /** This browser cannot list the bands it allowed (no getDevices), so only the chooser can find the band. */
  | 'no-getDevices'
  /** The browser does not list the stored band among the allowed ones (none, or only others). */
  | 'not-granted'
  /** The browser refused without a tap (a SecurityError, Bluetooth not switched on for this site, pairing refused). */
  | 'needs-tap'
  /** Another Ember tab has the band, or took it from this tab. */
  | 'other-tab'
  /** Three automatic attempts in ten minutes were used. */
  | 'attempts-used'

export interface AutoReconnectStatus {
  /** True while Ember is reconnecting by itself; the screen can say "Reconnecting to your band". The error is held back meanwhile. */
  running: boolean
  /** Whether Ember can reconnect to the stored band by itself; when false, `reason` and `message` say why and the person taps Reconnect. */
  possible: boolean
  reason: AutoBlock | null
  /** A plain sentence for `reason`, or null. */
  message: string | null
  /** False after Disconnect or Forget for the stored band, until the person connects by hand again. */
  enabled: boolean
}

/** Why no automatic download started when the band connected (h-sync-review.md 4.2). */
export type AutoSyncSkip =
  /** The person switched automatic download off. */
  | 'off'
  /** Not a WHOOP band connected normally: the demo band, a heart-rate strap, or listen-only mode. */
  | 'not-band'
  /** Another Ember tab has the band. */
  | 'other-tab'
  /** No download the person started has finished on this band yet: the first, long one is theirs to start. */
  | 'never-completed'
  /** 'never-completed' when the band connected, but a download the person started has finished since, on this connection: from the next one, Ember downloads by itself. */
  | 'first-finished'
  /** The last download that finished ended less than 15 minutes ago. */
  | 'recent'
  /** The last download ran into trouble (damaged, unconfirmed or not saved) less than an hour ago. */
  | 'trouble'
  /** A download was already running, or waiting to start. */
  | 'busy'
  /** An alarm command was waiting for the band's answer. */
  | 'alarm'
  /** The page was not in front; the download starts when it is back in front, if the connection is still there. */
  | 'hidden'
  /** The connection ended, or another one started, before the download could start. */
  | 'connection-ended'

/** The automatic download after connecting, as a screen shows it. */
export interface AutoSyncStatus {
  /** The switch: on unless the person turned it off; kept on this device (kv band:autoSync). */
  enabled: boolean
  /** True from the moment Ember decides to download by itself until that download has ended, its waits for the band included. */
  running: boolean
  /** Why none started on the last connection that became ready; null when one started, or before any connection. */
  skipped: AutoSyncSkip | null
  /** A plain sentence for `skipped`, or null. */
  message: string | null
}

/** Where the automatic-download switch is kept: the kv table (band:autoSync) by default. */
export interface AutoSyncStore {
  /** True, false, or null when it was never set (which counts as on). */
  get(): Promise<boolean | null>
  set(on: boolean, now: number): Promise<void>
}

/** Rules of the automatic download after connecting (h-sync-review.md 4.2). */
export interface AutoSyncTimings {
  /** No automatic download while the last finished one is younger than this (PROTOCOL.md 5.4: working clients download every 10 to 15 minutes). */
  minGapMs: number
  /** No automatic download while the last download ran into trouble (damaged, unconfirmed or not saved) this recently. */
  troubleMs: number
  /** While a connection lasts with Ember in front: a download starts by itself once the last one (however it ended) is this old. The owner asked for every hour. */
  everyMs: number
  /** How often a lasting connection looks whether that download is due. */
  tickMs: number
}

export const DEFAULT_AUTO_SYNC_TIMINGS: AutoSyncTimings = { minGapMs: 15 * 60_000, troubleMs: 60 * 60_000, everyMs: 60 * 60_000, tickMs: 60_000 }

/** Where the automatic-download switch is kept (kv table). */
export const AUTO_SYNC_KEY = 'band:autoSync'

/** How often the band's alarm goes off: once, or every day (Ember arms the next day's on each connection). */
export type AlarmRepeat = 'once' | 'daily'

/**
 * What the band last said about the alarm Ember sent it (PROTOCOL.md 3.11):
 * 'confirmed': accepted, and read back with the same time.
 * 'accepted': accepted, but the read-back did not show that time.
 * 'refused': the band did not take it (the last result says why).
 * 'unknown': no answer, so it may or may not be set.
 * 'cleared': the band confirmed that it cleared the alarm.
 * 'not-confirmed': Ember asked the band to clear it and got no confirmation: it may still go off.
 * 'none': Ember has not set an alarm on this band.
 */
export type BandAlarmState = 'none' | 'confirmed' | 'accepted' | 'refused' | 'unknown' | 'cleared' | 'not-confirmed'

/** The band alarm as kept on this device only, in the kv table under 'band:alarm'. */
export interface StoredBandAlarm {
  /** The local wake time the person chose, 'HH:MM' (24-hour, this device's clock). */
  time: string
  repeat: AlarmRepeat
  /** On until the person turns it off, or until the time of a one-time alarm has passed. */
  enabled: boolean
  /** The band it was set on (its transport id): it is never armed on another band. */
  deviceId: string
  /** The wake instant (unix ms) of the last alarm Ember sent the band, whatever the answer. */
  armedAt: number | null
  /** What the band said about it. */
  armedState: BandAlarmState
  /** When (unix ms) the band said so. */
  armedWhen: number | null
  /** The instant before armedAt that the band took or may have taken, so its report of running (event 57) still counts when it arrives late. */
  armedBefore: number | null
  /** When the band last reported that its alarm ran (the stamp of event 57, unix ms), or null. */
  ranAt: number | null
}

/** The last thing an alarm action did, for the screen to show as it is. */
export interface AlarmLastResult {
  /** 'renew' is the automatic daily re-arm; the others are the actions of the same name. */
  action: 'set' | 'clear' | 'buzz' | 'renew'
  outcome: AlarmSetOutcome | AlarmClearOutcome | BuzzOutcome
  /** A plain sentence, never stronger than the band's answer (PROTOCOL.md 3.11). */
  message: string
  at: number
}

/** The band's own alarm (WHOOP 5.0), as a screen shows it. */
export interface BandAlarmSnapshot {
  /** 'yes' for a WHOOP 5.0 (and the demo band), 'no' for a WHOOP 4.0 or a heart-rate strap, 'unknown' before a band was connected. */
  supported: 'yes' | 'no' | 'unknown'
  /** Why not ('no'), or what to do first ('unknown'), as a sentence; null for 'yes'. */
  reason: string | null
  /** What the person asked for on this band, or null when they have not set an alarm on it. */
  asked: { time: string; repeat: AlarmRepeat; enabled: boolean } | null
  /** What the band reported about the last alarm Ember sent it: its state, its wake instant (unix ms) and when the band said so (unix ms). */
  band: { state: BandAlarmState; wakeAt: number | null; at: number | null }
  /** True while an alarm command waits for the band's answer: up to 20 seconds to set (the alarm and its read-back), 10 to clear, 15 for the test buzz. */
  busy: boolean
  /** The last result as a sentence, or null. */
  last: AlarmLastResult | null
  /** The band's report that its alarm ran (event 57 stamped at or after the armed time): when (unix ms) and the sentence to show. */
  lastRan: { at: number; message: string } | null
  /** Set when the automatic daily re-arm failed on this connection: a short sentence; nothing else changed. */
  notice: string | null
}

/** Everything a screen reads. Replaced as a whole on every change; never changed in place. */
export interface BandSnapshot {
  /** False when this browser cannot do Bluetooth at all; `supportHint` says why. */
  supported: boolean
  supportHint: SupportHint
  state: BandState
  /** A plain sentence, or null. Held back while an automatic reconnect runs; shown if it fails. */
  error: string | null
  /**
   * The connected band, or the one last used on this device (a real band before the simulator or
   * the sample band), with when a download last finished (fullSyncAt) and how the last one ended
   * (lastDownload).
   */
  device: BandDeviceRecord | null
  live: LiveReading | null
  /** About the last five minutes of live heart rate, oldest first. */
  liveSeries: readonly { t: number; hr: number }[]
  /** 0..100, or null when not known yet. */
  battery: number | null
  sync: SyncProgress
  /**
   * Set while a connection being made waits, before its next command, for the band to finish a
   * history transfer (one this page or another Ember tab left open): about how many seconds are left.
   */
  handshakeWait: SyncWait | null
  /** What the open connection can do; null when there is none. */
  mode: BandMode | null
  /** Something worth telling the person that is not a failure, or null. */
  notice: string | null
  /**
   * Which page has the band: 'this-tab' while this page connects or is connected to a real
   * band, 'other-tab' when another Ember tab has it (or took it from this one), 'none' otherwise.
   */
  owner: BandOwner
  /** True while another Ember tab is downloading history; this tab then waits, or takes over with useBandHere(). */
  otherTabDownloading: boolean
  /** Automatic reconnect: whether it is running, whether it can run, and why not. */
  auto: AutoReconnectStatus
  /** True when the detailed log (Advanced) is on: the log then keeps history records with their readings. */
  detailedLog: boolean
  /** The band's own alarm (WHOOP 5.0 only). */
  alarm: BandAlarmSnapshot
  /**
   * The band check of the connection, or of the last one on this page: rows a screen can show one
   * by one, each with a one-line meaning when something is wrong. Null before the first WHOOP connection.
   */
  check: BandCheck | null
  /** What this tab is doing with the band right now: a download (its waits included), an alarm command, the band check. An app update waits while any is true. */
  work: BandWork
  /** The automatic download after connecting: the switch, whether one runs, and why none started. */
  autoSync: AutoSyncStatus
}

export interface BandActions {
  /** Opens the browser's device picker and connects. Call it straight from a tap. */
  connect(): Promise<void>
  /** Connects to the built-in simulated band (demo mode). */
  connectSimulator(options?: SimOptions): Promise<void>
  /** Connects again to the last band, without the picker where the browser allows it. Call it from a tap. */
  reconnect(): Promise<void>
  /** Disconnects, and switches automatic reconnect off for this band until the person connects by hand again. */
  disconnect(): Promise<void>
  /** Downloads history. Resolves when the download has ended; progress is in `sync`. */
  syncNow(options?: SyncOptions): Promise<void>
  /** Stops a running download; the band keeps what was not confirmed. */
  cancelSync(): Promise<void>
  /** Opens the picker and connects without asking the band for anything; for troubleshooting. Call it from a tap. */
  listenOnly(): Promise<void>
  /** The diagnostics log of every tab as one block of text to copy or share. */
  exportLog(): string
  /** Decodes every stored raw frame again (after an app update that fixed a decoder). */
  reprocess(): Promise<ReprocessResult>
  /** Disconnects and removes the band and its raw frames from this device. Decoded heart-rate history stays. */
  forget(): Promise<void>
  /** Looks again at whether this browser can reach a band: a Bluetooth extension can be switched on while the page is open. */
  recheckSupport(): void
  /**
   * Takes the band from another Ember tab, even one that is downloading (that tab stops at once,
   * acknowledges nothing more and keeps what it stored), and connects here without the chooser.
   * Call it from a tap.
   */
  useBandHere(): Promise<void>
  /** Switches the detailed log (Advanced) on or off. Off by default; kept on this device only. */
  setDetailedLog(on: boolean): void
  /**
   * Sets the band's own alarm (WHOOP 5.0) for the next time this device's clock reads `time`
   * ('HH:MM', 24-hour), at least 2 minutes ahead; 'daily' arms the next day's on each later
   * connection. Needs a connection: without one nothing changes and the result says "Connect to
   * the band to set its alarm." Resolves with the band's answer (also in `alarm.last`); never rejects.
   */
  setAlarm(time: string, repeat: AlarmRepeat): Promise<AlarmSetResult>
  /**
   * Changes whether the alarm that is on goes off once or every day, on this device only. Ember
   * sends the band nothing for it: the band already holds the next alarm, and Ember renews a daily
   * alarm when it next connects. Needs a connection, like the other alarm actions; does nothing
   * when no alarm is on. Resolves true when the repeat changed; never rejects.
   */
  setAlarmRepeat(repeat: AlarmRepeat): Promise<boolean>
  /** Clears the band's alarm and turns it off here. Needs a connection. Resolves with what the band said; never rejects. */
  clearAlarm(): Promise<AlarmClearResult>
  /** One short buzz, to feel what the band does. Call it straight from a tap; Ember never buzzes the band by itself. */
  testBuzz(): Promise<BuzzResult>
  /** Switches the automatic download after connecting on or off. On by default; kept on this device. */
  setAutoSync(on: boolean): void
}

/** The page events the controller follows. */
export type PageEvent = 'visible' | 'hidden' | 'pageshow' | 'pagehide'

/** The page's visibility and its show and hide events; the browser's own by default, a fake in tests. */
export interface PageEnv {
  visible(): boolean
  /** Calls `handler` on the event (`persisted`: pageshow or pagehide with the back-forward cache); returns the unsubscribe function. */
  on(event: PageEvent, handler: (persisted: boolean) => void): () => void
}

/** Where each band's automatic-reconnect switch is kept: the kv table (band:auto:<id>) by default. */
export interface AutoStore {
  /** The switch for one band: true, false, or null when it was never set (which counts as on). */
  get(deviceId: string): Promise<boolean | null>
  set(deviceId: string, on: boolean, now: number): Promise<void>
}

/** Waits and limits of automatic reconnect (h-sync-review.md 4.1). */
export interface AutoTimings {
  /** After a dropped link, wait this long first, so the late link-lost report and the page becoming visible do not race. */
  linkLostWaitMs: number
  /** How long the client may take to finish up after a dropped link before the quiet attempt gives up. */
  settleMs: number
  maxAttempts: number
  windowMs: number
  /** Least time between attempts: before the first, the second and the third of a window. */
  gapsMs: readonly number[]
}

export const DEFAULT_AUTO_TIMINGS: AutoTimings = { linkLostWaitMs: 2000, settleMs: 20_000, maxAttempts: 3, windowMs: 10 * 60_000, gapsMs: [0, 20_000, 120_000] }

/** What starts an automatic reconnect. */
export type AutoTrigger = 'page-open' | 'visible' | 'pageshow' | 'link-lost'

export interface BandControllerOptions {
  /** Passed to the BandClient the controller makes (timings, log, clock); its ingest and owner are always the controller's own. */
  clientDeps?: Partial<BandClientDeps>
  /** For tests: what the browser supports. */
  support?: SupportHint
  /** For tests: how a real band is picked. */
  pick?: () => Promise<Transport>
  /** For tests: skip reading the database when the first subscriber arrives. */
  autoStart?: boolean
  /** For tests: the page's visibility and its show and hide events. */
  page?: PageEnv
  /** For tests: the locks, the channel and the visibility of the one-owner rule. Null switches the rule off (every page may use the band). */
  ownership?: OwnershipEnv | null
  /** For tests: how a band this browser already allowed is found without the chooser. */
  remembered?: (device: BandDevice) => Promise<RememberResult>
  /** For tests: where each band's automatic-reconnect switch is kept. */
  autoStore?: AutoStore
  /** For tests: shorter waits and other limits for automatic reconnect. */
  autoTimings?: Partial<AutoTimings>
  /** For tests: the waits of the daily alarm re-arm. */
  alarmTimings?: Partial<AlarmTimings>
  /** For tests: where the automatic-download switch is kept. */
  autoSyncStore?: AutoSyncStore
  /** For tests: the rules of the automatic download. */
  autoSyncTimings?: Partial<AutoSyncTimings>
  /** For tests: how band work is reported to the app (startWork of src/app/work.ts by default); returns the function that ends it. */
  reportWork?: (work: Work) => () => void
}

/** Waits of the daily alarm re-arm. */
export interface AlarmTimings {
  /** After a connection is ready: how long the re-arm waits for a download to start before it runs by itself. */
  rearmWaitMs: number
  /**
   * On a connection that lasts past the band's alarm time (a phone left connected overnight): how
   * long after that time the re-arm runs once more, after any download. The band runs its alarm
   * for up to about 30 seconds, and the test buzz keeps 10 minutes clear of the alarm time too.
   */
  afterAlarmMs: number
}

export const DEFAULT_ALARM_TIMINGS: AlarmTimings = { rearmWaitMs: 5000, afterAlarmMs: 10 * 60_000 }

/** Where the band alarm is kept (kv table). */
export const ALARM_KEY = 'band:alarm'

/** An event 57 counts as the band's report that Ember's alarm ran when it is stamped this long after the armed time at most. */
const RAN_WINDOW_MS = 60 * 60_000

const ALARM_STATES: readonly BandAlarmState[] = ['none', 'confirmed', 'accepted', 'refused', 'unknown', 'cleared', 'not-confirmed']

/** States in which the band holds, or may hold, the alarm Ember sent. */
function mayBeArmed(state: BandAlarmState): boolean {
  return state === 'confirmed' || state === 'accepted' || state === 'unknown' || state === 'not-confirmed'
}

/** The record as stored, or null when it is missing or not one Ember wrote. */
function readStoredAlarm(value: unknown): StoredBandAlarm | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  const time = typeof v.time === 'string' && parseWakeTime(v.time) ? v.time : null
  const repeat = v.repeat === 'once' || v.repeat === 'daily' ? v.repeat : null
  const state = ALARM_STATES.find((s) => s === v.armedState) ?? null
  const instant = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null)
  if (time === null || repeat === null || state === null || typeof v.enabled !== 'boolean' || typeof v.deviceId !== 'string') return null
  return {
    time,
    repeat,
    enabled: v.enabled,
    deviceId: v.deviceId,
    armedAt: instant(v.armedAt),
    armedState: state,
    armedWhen: instant(v.armedWhen),
    armedBefore: instant(v.armedBefore),
    ranAt: instant(v.ranAt),
  }
}

/** A one-time alarm whose time has passed counts as off, even before the record says so. */
function enabledNow(record: StoredBandAlarm, now: number): boolean {
  return record.enabled && !(record.repeat === 'once' && record.armedAt !== null && now > record.armedAt)
}

function sameAlarm(a: BandAlarmSnapshot, b: BandAlarmSnapshot): boolean {
  return (
    a.supported === b.supported &&
    a.reason === b.reason &&
    a.asked?.time === b.asked?.time &&
    a.asked?.repeat === b.asked?.repeat &&
    a.asked?.enabled === b.asked?.enabled &&
    a.band.state === b.band.state &&
    a.band.wakeAt === b.band.wakeAt &&
    a.band.at === b.band.at &&
    a.busy === b.busy &&
    a.last === b.last &&
    a.lastRan?.at === b.lastRan?.at &&
    a.lastRan?.message === b.lastRan?.message &&
    a.notice === b.notice
  )
}

/** The short notice a failed daily re-arm leaves; never stronger than the band's answer (PROTOCOL.md 3.11). */
function rearmNotice(result: AlarmSetResult, time: string): string {
  const at = wakeTimeText(time)
  if (result.outcome === 'unknown') return `The band didn't answer when Ember renewed the daily alarm for ${at}, so it may not go off. Keep a phone alarm.`
  if (result.outcome === 'refused') return `The band didn't take the daily alarm for ${at}, so it may not go off. Keep a phone alarm, and set the alarm again.`
  return `Ember couldn't renew the daily alarm for ${at} on this connection, so it may not go off. Keep a phone alarm, and set the alarm again.`
}

const AUTO_KEY_PREFIX = 'band:auto:'

const kvAutoStore: AutoStore = {
  get: async (deviceId) => {
    const value = await getKv<unknown>(AUTO_KEY_PREFIX + deviceId, null)
    return typeof value === 'object' && value !== null && typeof (value as { on?: unknown }).on === 'boolean' ? (value as { on: boolean }).on : null
  },
  set: (deviceId, on, now) => setKv(AUTO_KEY_PREFIX + deviceId, { on, changedAt: now }),
}

const kvAutoSyncStore: AutoSyncStore = {
  get: async () => {
    const value = await getKv<unknown>(AUTO_SYNC_KEY, null)
    return typeof value === 'object' && value !== null && typeof (value as { on?: unknown }).on === 'boolean' ? (value as { on: boolean }).on : null
  },
  set: (on, now) => setKv(AUTO_SYNC_KEY, { on, changedAt: now }),
}

/** How a download ended that leaves the next one to the person for a while (h-sync-review.md 4.2). */
const TROUBLE_OUTCOMES: ReadonlySet<string> = new Set(['damaged', 'ack-failed', 'save-failed'])

function minutesWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

/** Why no automatic download started, as a sentence for the band screen. */
function autoSyncMessage(skip: AutoSyncSkip, timings: AutoSyncTimings): string {
  switch (skip) {
    case 'off':
      return 'Automatic download is off, so Ember downloads only when you ask.'
    case 'not-band':
      return 'Ember downloads by itself only from a WHOOP band connected normally.'
    case 'other-tab':
      return 'Another Ember tab has the band.'
    case 'never-completed':
      return 'Ember downloads by itself once a download you started has finished. Start the first one yourself and keep Ember open in front until it ends.'
    case 'first-finished':
      return 'A download you started has finished, so Ember downloads by itself from the next time it connects.'
    case 'recent':
      return `The last download finished less than ${minutesWords(timings.minGapMs)} ago.`
    case 'trouble':
      return `The last download ran into trouble less than ${timings.troubleMs >= 3_600_000 && timings.troubleMs % 3_600_000 === 0 ? (timings.troubleMs === 3_600_000 ? 'an hour' : `${timings.troubleMs / 3_600_000} hours`) : minutesWords(timings.troubleMs)} ago, so Ember leaves the next one to you.`
    case 'busy':
      return 'A download was already running.'
    case 'alarm':
      return 'The band was busy with an alarm command.'
    case 'hidden':
      return 'Ember was not in front when the band connected. It downloads once you come back to it, if the band is still connected.'
    case 'connection-ended':
      return 'The connection ended before the download could start.'
  }
}

function sameAutoSync(a: AutoSyncStatus, b: AutoSyncStatus): boolean {
  return a.enabled === b.enabled && a.running === b.running && a.skipped === b.skipped && a.message === b.message
}

function browserPage(): PageEnv {
  return {
    visible: () => typeof document === 'undefined' || document.visibilityState === 'visible',
    on: (event, handler) => {
      if (event === 'visible' || event === 'hidden') {
        if (typeof document === 'undefined') return () => undefined
        const listener = (): void => {
          if ((document.visibilityState === 'visible') === (event === 'visible')) handler(false)
        }
        document.addEventListener('visibilitychange', listener)
        return () => document.removeEventListener('visibilitychange', listener)
      }
      if (typeof window === 'undefined') return () => undefined
      const listener = (e: PageTransitionEvent): void => handler(e.persisted === true)
      window.addEventListener(event, listener)
      return () => window.removeEventListener(event, listener)
    },
  }
}

const AUTO_MESSAGES: Readonly<Record<Exclude<AutoBlock, 'unsupported' | 'needs-tap'>, string>> = {
  'no-band': 'Ember reconnects by itself only to a band you connected before. Tap Connect and choose your band.',
  off: 'Automatic reconnect is off until you connect again.',
  'no-getDevices': 'This browser cannot find the band again by itself. Tap Reconnect.',
  'not-granted': 'This browser no longer lists the band as allowed for Ember, so it cannot reconnect by itself. Tap Connect and choose the band.',
  'other-tab': 'Another Ember tab has the band.',
  'attempts-used': 'Ember tried to reconnect by itself 3 times in 10 minutes. Tap Reconnect to try again.',
}

const NEEDS_TAP = AUTO_NEEDS_TAP

const CANNOT_FIND_AGAIN = 'This browser cannot find the band again by itself after the page was reloaded. Tap Connect and choose it from the list.'

/** Why this page did not get the band, as a TransportError the client shows like any failed connection. */
function refusal(result: { why: 'busy'; records: number } | { why: 'in-use' }, attempting: string): TransportError {
  const message =
    result.why === 'busy'
      ? `Another Ember tab is downloading history from the band (${result.records} records so far). Let it finish there, or tap Use the band here to stop it.`
      : 'Another Ember tab is using the band. Use that tab, or tap Use the band here.'
  return new TransportError('not-owner', attempting, message, `another tab: ${result.why}`)
}

function rememberNote(found: RememberResult): string {
  switch (found.reason) {
    case 'id':
      return `remembered bands: ${found.granted ?? '?'} granted, stored band found`
    case 'name':
      return `remembered bands: ${found.granted ?? '?'} granted, stored band found by its name; the device id changed`
    case 'no-getDevices':
      return 'remembered bands: this browser cannot list them (no getDevices)'
    case 'none-granted':
      return 'remembered bands: 0 granted, stored band not found'
    case 'no-match':
      return `remembered bands: ${found.granted ?? '?'} granted, stored band not found`
    case 'error':
      return `remembered bands: getDevices failed (${found.error ?? 'Error'})`
  }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : 'Error'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sameAuto(a: AutoReconnectStatus, b: AutoReconnectStatus): boolean {
  return a.running === b.running && a.possible === b.possible && a.reason === b.reason && a.message === b.message && a.enabled === b.enabled
}

/** The shared client plus the snapshot the hook serves. */
export class BandController {
  readonly client: BandClient
  readonly actions: BandActions
  /** This page's claim on the band (owner.ts). */
  readonly ownership: BandOwnership
  private readonly log: BandLog
  private readonly page: PageEnv
  private readonly listeners = new Set<() => void>()
  private readonly unlisten: (() => void)[] = []
  private readonly pick: () => Promise<Transport>
  private readonly recompute: RecomputeFn
  private readonly findRemembered: (device: BandDevice) => Promise<RememberResult>
  private readonly autoStore: AutoStore
  private readonly autoTimings: AutoTimings
  /** The clock of the log notes (the client's, so that test logs stay in order). */
  private readonly logNow: () => number
  private snapshot: BandSnapshot
  private stored: BandDeviceRecord | null = null
  private notice: string | null = null
  private localError: string | null = null
  private started: boolean
  /** True once start() has read the stored band: automatic reconnect waits for it. */
  private loaded = false
  /** For tests: the support hint given to the constructor, which no later look at the browser replaces. */
  private readonly fixedSupport: SupportHint | undefined
  /** True while the simulator is connected next to a real band's data: its samples are shown, not stored. */
  private simDry = false
  /** The screen wake lock held while history downloads, where the browser has one. */
  private screenLock: WakeLockSentinel | null = null
  private screenWanted = false
  private screenNoted = false
  /** Each band's automatic-reconnect switch, as last read or set; missing means not read yet (counts as on). */
  private readonly autoFlags = new Map<string, boolean>()
  /** The automatic attempt under way, or null. */
  private autoRun: Promise<void> | null = null
  /** Bumped by every tap that connects or disconnects, so an automatic attempt that is waiting gives up. */
  private autoToken = 0
  /** The autoToken the attempt under way started with: once a tap or a hand-over bumped it, the attempt is no longer shown. */
  private autoRunToken = -1
  /** When this page's automatic attempts started, for the budget. */
  private autoAttempts: number[] = []
  /** When (Date.now()) a connection on this page last reached 'ready', by a tap or by itself. */
  private readyAt = 0
  /** Set for the rest of the page's life when an automatic attempt met something only the person can fix. */
  private autoBlocked: { reason: AutoBlock; message: string } | null = null
  /** The band went to another tab: this page waits for a tap instead of taking it back by itself. */
  private lostToOtherTab = false
  /** The tapped connection attempt under way, or null. */
  private manualRun: Promise<void> | null = null
  private hiddenAt: number | null = null
  private hiddenNoted = false
  private downloadAnnounced = false
  /** A working link dropped while the page was hidden: the quiet reconnect waits for the page to be visible. */
  private linkLostPending = false
  /** Mounted components that show live heart rate (wantLive). */
  private liveWants = 0
  /** The client's clock: the alarm arithmetic and the log notes use it. */
  private readonly clock: () => number
  private readonly alarmTimings: AlarmTimings
  /** The band alarm kept on this device: undefined until read, null when there is none. */
  private alarmRecord: StoredBandAlarm | null | undefined = undefined
  /** Bumped by every change of alarmRecord, so a read that was started earlier does not undo it. */
  private alarmVersion = 0
  private alarmLoading: Promise<StoredBandAlarm | null> | null = null
  private alarmLast: AlarmLastResult | null = null
  private alarmNotice: string | null = null
  /** The client state last seen, to tell a new connection from the end of a download. */
  private lastState: BandState
  /** Connections that reached 'ready' on this page; the daily re-arm runs once for each, and once more for each alarm time that passes while one lasts. */
  private connections = 0
  /** The connection the daily re-arm ran for (or found nothing to do on). */
  private rearmedFor = -1
  /** The alarm time that had passed (unix ms) which a re-arm on connection `rearmedFor` already dealt with, however it ended; null when none. */
  private rearmedAfter: number | null = null
  /** Runs the re-arm once more afterAlarmMs after the band's alarm time, on a connection that lasts that long. */
  private afterAlarmTimer: ReturnType<typeof setTimeout> | null = null
  /** When the page went to the background, by the client's clock; null while it is in front. */
  private hiddenSince: number | null = null
  /** The connection on which the person set or cleared the alarm: no re-arm on it until the alarm time has passed. */
  private alarmTouchedFor = -1
  private rearmRun: Promise<void> | null = null
  private rearmTimer: ReturnType<typeof setTimeout> | null = null
  /** A download started (or the automatic sync said one would) on this connection: the re-arm waits for its end. */
  private downloadExpected = false
  /** A download is running (as last reported by the client). */
  private downloadRunning = false
  /** Turns a one-time alarm off once its time has passed. */
  private onceTimer: ReturnType<typeof setTimeout> | null = null
  private readonly autoSyncStore: AutoSyncStore
  private readonly autoSyncTimings: AutoSyncTimings
  /** The automatic-download switch as last read or set; null until read (counts as on). */
  private autoSyncOn: boolean | null = null
  /** Why no automatic download started on the last connection that became ready; null when one did. */
  private autoSyncSkipped: AutoSyncSkip | null = null
  /** The automatic download Ember decided on, from that moment until it has ended; null otherwise. */
  private autoSyncRun: Promise<void> | null = null
  /** True from the decision to download by itself until the download has been asked for. */
  private autoSyncStarting = false
  /** The connection that became ready while the page was in the background: it decides again once the page is in front. -1: none. */
  private autoSyncHiddenFor = -1
  /** Looks, while a connection lasts, whether the hourly download is due (hourlyTick); null while none lasts. */
  private hourlyTicker: ReturnType<typeof setInterval> | null = null
  /** When the hourly download was last decided on (client clock), so one that could not leave a record is not tried again every minute. */
  private hourlyTriedAt: number | null = null
  private readonly reportWork: (work: Work) => () => void
  /** Ends the band work this page reported (src/app/work.ts); null while none is reported. */
  private workEnd: (() => void) | null = null
  /** The page is going away (pagehide): no band work is reported until it is shown again. */
  private pageGone = false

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
    this.log = options.clientDeps?.log ?? bandLog
    this.logNow = options.clientDeps?.now ?? (() => Date.now())
    this.clock = this.logNow
    this.alarmTimings = { ...DEFAULT_ALARM_TIMINGS, ...options.alarmTimings }
    this.page = options.page ?? browserPage()
    this.findRemembered = options.remembered ?? ((device) => WebBluetoothTransport.remembered(device.id, device.name))
    this.autoStore = options.autoStore ?? kvAutoStore
    this.autoTimings = { ...DEFAULT_AUTO_TIMINGS, ...options.autoTimings }
    this.autoSyncStore = options.autoSyncStore ?? kvAutoSyncStore
    this.autoSyncTimings = { ...DEFAULT_AUTO_SYNC_TIMINGS, ...options.autoSyncTimings }
    this.reportWork = options.reportWork ?? startWork
    const env = options.ownership === undefined ? browserOwnershipEnv(this.log.tabId) : options.ownership
    this.ownership = new BandOwnership(env ? { ...env, tabId: env.tabId ?? this.log.tabId } : null, {
      lost: () => this.onOwnershipLost(),
      asked: () => this.onOwnershipAsked(),
      changed: () => {
        this.refresh()
        // Another tab started, ended or handed over a connection, and stored its log as it did.
        void this.log.refresh()
        // It may have set or cleared the band's alarm too.
        void this.loadAlarm(true).then(() => this.refresh())
      },
      note: (text) => this.note(text),
    })
    this.client = new BandClient({
      ...options.clientDeps,
      ingest,
      recompute: this.recompute,
      // The simulator needs no claim on the band; a real band is written to only by its owner.
      owner: {
        owns: (transport) => transport.generation === 'sim' || this.ownership.isOwner(),
        confirm: (transport) => transport.generation === 'sim' || this.ownership.confirm(),
      },
    })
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
      handshakeWait: this.client.handshakeWait,
      mode: this.client.mode,
      notice: this.client.notice,
      owner: 'none',
      otherTabDownloading: false,
      auto: { running: false, possible: false, reason: 'no-band', message: AUTO_MESSAGES['no-band'], enabled: true },
      detailedLog: this.log.detailed,
      alarm: { supported: 'unknown', reason: ALARM_NEEDS_CONNECTION, asked: null, band: { state: 'none', wakeAt: null, at: null }, busy: false, last: null, lastRan: null, notice: null },
      check: this.client.check,
      work: this.client.work,
      autoSync: { enabled: true, running: false, skipped: null, message: null },
    }
    this.lastState = this.client.state
    this.client.setPageVisible(this.page.visible())
    const refresh = () => this.refresh()
    this.client.on('state', ({ state }) => {
      if (state === 'ready') this.readyAt = Date.now()
      // A new connection, not the end of a download on the same one.
      const fresh = state === 'ready' && this.lastState !== 'ready' && this.lastState !== 'syncing'
      this.holdScreen()
      this.syncOwnership()
      this.onAlarmState(state)
      if (fresh) this.onConnectionReady()
      this.updateHourly()
    })
    this.client.on('state', refresh)
    this.client.on('device', () => {
      // A download that ended changed the record: a reason given at connect may no longer hold.
      this.recheckAutoSyncSkip()
      this.refresh()
    })
    this.client.on('live', refresh)
    this.client.on('battery', refresh)
    this.client.on('sync', (progress) => {
      this.announceDownload(progress)
      this.onAlarmSync(progress)
      this.refresh()
    })
    this.client.on('linkLost', (event) => this.onLinkLost(event))
    this.client.on('alarm', (event) => void this.onAlarmEvent(event))
    this.client.on('check', refresh)
    this.client.on('work', () => {
      this.syncWork()
      this.refresh()
    })
    this.updateLiveWanted()
    this.unlisten.push(
      this.page.on('visible', () => this.onVisible()),
      this.page.on('hidden', () => this.onHidden()),
      this.page.on('pageshow', (persisted) => this.onPageShow(persisted)),
      this.page.on('pagehide', () => this.onPageHide()),
    )
    this.actions = {
      connect: () => this.connect({}),
      connectSimulator: (simOptions) => this.connectSimulator(simOptions),
      reconnect: () => this.reconnect(),
      disconnect: () => this.disconnect(),
      syncNow: async (syncOptions) => {
        await this.client.syncNow(syncOptions)
      },
      cancelSync: () => this.client.cancelSync(),
      listenOnly: () => this.connect({ listenOnly: true }),
      exportLog: () => this.log.export(Date.now()),
      reprocess: () => reprocessRawChunks({ recompute: this.recompute }),
      forget: () => this.forget(),
      recheckSupport: () => this.recheckSupport(),
      useBandHere: () => this.useBandHere(),
      setDetailedLog: (on) => {
        this.log.setDetailed(on, this.logNow())
        this.refresh()
      },
      setAlarm: (time, repeat) => this.setAlarm(time, repeat),
      setAlarmRepeat: (repeat) => this.setAlarmRepeat(repeat),
      clearAlarm: () => this.clearAlarm(),
      testBuzz: () => this.testBuzz(),
      setAutoSync: (on) => this.setAutoSync(on),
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
   * saved but not decoded (a tab closed in the middle of a download); then reconnects by itself
   * where it can. Runs once, when the first component subscribes.
   */
  async start(): Promise<void> {
    this.started = true
    try {
      await this.log.load()
      const devices = await listDevices()
      this.stored = preferredDevice(devices)
      if (this.stored && isRealDevice(this.stored)) await this.readAutoFlag(this.stored.id)
      await this.readAutoSync()
      await this.loadAlarm()
      await this.checkOnce()
    } catch (error) {
      this.note(`start: ${error instanceof Error ? error.message : 'could not read stored band data'}`)
    }
    this.ownership.hello()
    this.refresh()
    // Decoded before any new connection, so a new download never races what an earlier one left.
    try {
      const pending = await reprocessRawChunks({ onlyUnprocessed: true, recompute: this.recompute })
      if (pending.chunks > 0) this.note(`start: decoded ${pending.chunks} stored chunks left undecoded by an earlier visit (${pending.records} records)`)
    } catch (error) {
      this.note(`start: ${error instanceof Error ? error.message : 'could not decode stored band data'}`)
    }
    this.loaded = true
    // An extension can add Bluetooth to the page after this module was loaded.
    this.recheckSupport()
    this.refresh()
    if (this.mayTryAuto('page-open')) await this.autoReconnect('page-open')
    else await this.noteRemembered()
    void this.countStoredSteps()
  }

  /**
   * Once per device: reads the band's step count out of the records downloaded before Ember used
   * it. It runs beside everything else and waits while a download runs, so neither slows the other.
   */
  private async countStoredSteps(): Promise<void> {
    try {
      const pause = async (): Promise<void> => {
        while (this.client.state === 'syncing') await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      const done = await countStoredSteps({ recompute: this.recompute, pause })
      if (done) this.note(`steps: counted once from ${done.records} records already on this device: ${done.days.length > 0 ? await stepsNote(done.days) : 'no new days'}`)
    } catch (error) {
      this.note(`steps: ${error instanceof Error ? error.message : 'could not count the stored records'}`)
    }
  }

  /** After a download: what the band's step count came to, so a shared log shows whether it works on this band. */
  private async noteSteps(): Promise<void> {
    try {
      const today = toISODate(this.logNow())
      this.note(`steps: band count for ${await stepsNote([addDays(today, -1), today])}`)
    } catch {
      // Only a note.
    }
  }

  /**
   * Says that something on this page shows live heart rate, until the returned function is
   * called. The live heart-rate keep-alive is sent only while the page is visible and at least
   * one such screen is mounted (each keep-alive writes console lines into the band's memory,
   * PROTOCOL.md 3.8). Components use useLiveWanted().
   */
  wantLive(): () => void {
    this.liveWants += 1
    this.updateLiveWanted()
    let released = false
    return () => {
      if (released) return
      released = true
      this.liveWants -= 1
      this.updateLiveWanted()
    }
  }

  private updateLiveWanted(): void {
    this.client.setLiveWanted(this.liveWants > 0 && this.page.visible())
  }

  /** For tests: stops following the page and closes the hand-over channel. */
  dispose(): void {
    for (const stop of this.unlisten.splice(0)) stop()
    this.pageGone = true
    this.syncWork()
    this.clearRearmTimer()
    this.clearAfterAlarmTimer()
    this.clearHourly()
    if (this.onceTimer) clearTimeout(this.onceTimer)
    this.onceTimer = null
    this.ownership.dispose()
  }

  private note(text: string): void {
    this.log.note(text, this.logNow())
  }

  /** At start, when no automatic attempt runs: how many bands this browser allows, for the log (h-sync-review.md 4.8). */
  private async noteRemembered(): Promise<void> {
    const device = this.stored
    if (!device || !isRealDevice(device) || !this.snapshot.supported) return
    try {
      this.note(`start: ${rememberNote(await this.findRemembered(device))}`)
    } catch {
      // Only a note.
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
      this.screenNoted = false
      if (lock) void lock.release().catch(() => undefined)
      return
    }
    if (this.screenLock || typeof navigator === 'undefined' || typeof document === 'undefined') return
    if (document.visibilityState !== 'visible') return
    if (!('wakeLock' in navigator)) {
      if (!this.screenNoted) this.note('screen wake lock: not available in this browser')
      this.screenNoted = true
      return
    }
    navigator.wakeLock.request('screen').then(
      (lock) => {
        if (!this.screenWanted || this.screenLock) {
          void lock.release().catch(() => undefined)
          return
        }
        this.screenLock = lock
        this.note('screen wake lock: held')
        lock.addEventListener('release', () => {
          if (this.screenLock === lock) this.screenLock = null
        })
      },
      // Low Power Mode and some browsers refuse. The download still runs for as long as the screen stays on.
      (error: unknown) => {
        if (!this.screenNoted) this.note(`screen wake lock: refused (${errorName(error)})`)
        this.screenNoted = true
        // The download's last sentence can then say why the page may have been paused.
        this.client.noteWakeLockRefused()
      },
    )
  }

  private recheckSupport(): void {
    const hint = this.fixedSupport ?? detectSupport()
    if (hint === this.snapshot.supportHint) return
    // The sentence that explained why there was no picker no longer describes this browser.
    if (this.localError === supportMessage(this.snapshot.supportHint)) this.localError = null
    this.snapshot = { ...this.snapshot, supported: hint === 'ok', supportHint: hint }
    this.refresh(true)
  }

  private refresh(force = false): void {
    const c = this.client
    const device = c.device ?? (c.state === 'idle' || c.state === 'disconnected' || c.state === 'error' ? this.stored : null)
    if (c.device) this.stored = c.device
    const s = this.snapshot
    const notice = c.notice ?? this.notice
    // While Ember reconnects by itself, the sentence about the lost link waits: it shows only if the attempt fails.
    const masked = this.autoActive() && (c.state === 'idle' || c.state === 'disconnected' || c.state === 'error') && !c.linkOpen
    const error = masked ? null : (c.error ?? this.localError)
    const owner = this.ownership.owner()
    const otherTabDownloading = this.ownership.otherTab()?.downloading === true
    const fresh = this.autoStatus()
    const auto = sameAuto(s.auto, fresh) ? s.auto : fresh
    const detailedLog = this.log.detailed
    const alarmNow = this.alarmSnapshot()
    const alarm = sameAlarm(s.alarm, alarmNow) ? s.alarm : alarmNow
    const autoSyncNow = this.autoSyncStatus()
    const autoSync = sameAutoSync(s.autoSync, autoSyncNow) ? s.autoSync : autoSyncNow
    if (
      !force &&
      s.state === c.state &&
      s.error === error &&
      s.device === device &&
      s.live === c.live &&
      s.liveSeries === c.liveSeries &&
      s.battery === c.battery &&
      s.sync === c.sync &&
      s.handshakeWait === c.handshakeWait &&
      s.mode === c.mode &&
      s.notice === notice &&
      s.owner === owner &&
      s.otherTabDownloading === otherTabDownloading &&
      s.auto === auto &&
      s.detailedLog === detailedLog &&
      s.alarm === alarm &&
      s.check === c.check &&
      s.work === c.work &&
      s.autoSync === autoSync
    ) {
      return
    }
    this.snapshot = { ...s, state: c.state, error, device, live: c.live, liveSeries: c.liveSeries, battery: c.battery, sync: c.sync, handshakeWait: c.handshakeWait, mode: c.mode, notice, owner, otherTabDownloading, auto, detailedLog, alarm, check: c.check, work: c.work, autoSync }
    for (const listener of [...this.listeners]) listener()
  }

  // -------------------------------------------------------------- connecting by hand

  /** Runs a tapped connection attempt; afterwards the band's automatic reconnect is on if it reached a real band. */
  private async manual(run: () => Promise<unknown>): Promise<void> {
    const previous = this.stored && isRealDevice(this.stored) ? this.stored.id : null
    // run() is called in this same turn: a picker inside it still counts as opened from the tap.
    const attempt = (async () => {
      await run()
    })()
    this.manualRun = attempt
    try {
      await attempt
    } finally {
      if (this.manualRun === attempt) this.manualRun = null
      const transport = this.client.knownTransport
      // 'syncing': the automatic download may already have started on the connection the tap made.
      const connected = this.client.state === 'ready' || this.client.state === 'syncing'
      if (connected && transport && transport.id !== SIM_DEVICE_ID && transport.generation !== 'sim') {
        // Connecting by hand switches automatic reconnect on for this band, and clears a block a tap has fixed.
        this.autoBlocked = null
        await this.writeAutoFlag(transport.id, true)
        // Connecting another band switches it off for the one before.
        if (previous && previous !== transport.id) await this.writeAutoFlag(previous, false)
      }
      this.syncOwnership()
      this.refresh()
    }
  }

  /**
   * Asks for the band (owner.ts). A tab that takes it from one that was downloading (Use the band
   * here, or a tab that did not answer) finds the band still in that tab's transfer, and the tab
   * that lost it writes nothing more, not even ABORT: the client then counts the band as busy, so
   * the handshake writes nothing into that transfer (PROTOCOL.md 5.3, 6.1). Any other transfer a
   * tab left open is on the board the client reads before its first command.
   */
  private async acquire(take = false): Promise<AcquireResult> {
    const wasDownloading = this.ownership.otherTab()?.downloading === true
    const result = await this.ownership.acquire({ take })
    if (result.ok && result.how === 'taken' && wasDownloading) {
      this.client.assumeBandBusy('this tab took the band from another Ember tab that was downloading, so the band may still be in that transfer')
    }
    return result
  }

  /** Gets the band for this page, or puts the reason in front of the person and resolves false. */
  private async claim(take = false): Promise<boolean> {
    const result = await this.acquire(take)
    if (result.ok) {
      this.noteClaim(result.how)
      return true
    }
    await this.client.connectVia(() => Promise.reject(refusal(result, 'connecting to the band')))
    return false
  }

  private noteClaim(how: 'free' | 'already' | 'handed-over' | 'taken' | 'unguarded'): void {
    if (how === 'handed-over') this.note('band: the other Ember tab handed the band over')
    if (how === 'taken') this.note('band: this tab took the band')
  }

  private async connect(options: { listenOnly?: boolean }): Promise<void> {
    if (!this.snapshot.supported) {
      // No picker to open: say why, in the place a screen already shows.
      this.localError = supportMessage(this.snapshot.supportHint)
      this.refresh()
      return
    }
    this.localError = null
    this.notice = null
    this.simDry = false
    this.lostToOtherTab = false
    this.stopAuto()
    // The picker is opened in this same turn, before anything is awaited: browsers only allow it straight from a tap.
    await this.manual(() =>
      this.client.connectVia(
        async () => {
          const transport = await this.pick()
          // Only one Ember tab talks to the band: the chooser comes first (it needs the tap), the claim right after.
          const owned = await this.acquire()
          if (!owned.ok) throw refusal(owned, 'connecting to the band')
          this.noteClaim(owned.how)
          // A real band is about to deliver real data: simulated minutes must be gone before it does.
          await purgeSimulatedData(this.recompute).catch(() => undefined)
          // Another tab may have taken the band meanwhile.
          if (!this.ownership.isOwner()) throw refusal({ why: 'in-use' }, 'connecting to the band')
          return transport
        },
        { listenOnly: options.listenOnly, via: 'chooser' },
      ),
    )
  }

  private async connectSimulator(options: SimOptions = {}): Promise<void> {
    this.localError = null
    this.notice = null
    this.stopAuto()
    this.simDry = await hasRealDevice().catch(() => true)
    if (this.simDry) this.notice = 'Demo band: its heart rate is shown here but not saved, because this device already holds data from a real band.'
    await this.client.connect(new SimTransport(options))
    this.refresh()
  }

  private async reconnect(): Promise<void> {
    // A quiet reconnect is already under way: let it finish first.
    if (this.autoRun) {
      await this.autoRun
      if (this.client.state === 'ready' || this.client.state === 'syncing') return
    }
    this.localError = null
    this.lostToOtherTab = false
    this.stopAuto()
    const known = this.client.knownTransport
    if (known) {
      if (known.generation === 'sim' || known.id === SIM_DEVICE_ID) {
        await this.client.reconnect()
        return
      }
      await this.manual(async () => {
        if (!(await this.claim())) return
        await this.client.reconnect({ via: 'same-page' })
      })
      return
    }
    const device = this.stored
    if (device?.id === SIM_DEVICE_ID) {
      await this.connectSimulator()
      return
    }
    // The sample band of demo data is never connected to: without a real band, Reconnect is Connect.
    if (device && isRealDevice(device) && this.snapshot.supported) {
      await this.manual(async () => {
        // Only some browsers can find a band again after a reload; elsewhere the picker has to be shown.
        const found = await this.findRemembered(device)
        this.note(`reconnect: ${rememberNote(found)}`)
        if (!found.transport) {
          await this.client.connectVia(() => Promise.reject(new TransportError('cancelled', 'reconnecting', CANNOT_FIND_AGAIN)))
          return
        }
        if (!(await this.claim())) return
        await purgeSimulatedData(this.recompute).catch(() => undefined)
        if (!this.ownership.isOwner()) {
          await this.client.connectVia(() => Promise.reject(refusal({ why: 'in-use' }, 'reconnecting')))
          return
        }
        await this.client.connect(found.transport, { via: 'remembered' })
      })
      return
    }
    await this.connect({})
  }

  private async useBandHere(): Promise<void> {
    if (this.autoRun) await this.autoRun
    this.localError = null
    this.lostToOtherTab = false
    this.stopAuto()
    const known = this.client.knownTransport
    const device = this.stored
    await this.manual(async () => {
      // Taking the band would only stop the other tab if this one then cannot reach it: find it first.
      let transport: Transport | null = known && known.generation !== 'sim' && known.id !== SIM_DEVICE_ID ? known : null
      let via: ConnectVia = 'same-page'
      if (!transport && device && isRealDevice(device) && this.snapshot.supported) {
        const found = await this.findRemembered(device)
        this.note(`use the band here: ${rememberNote(found)}`)
        transport = found.transport
        via = 'remembered'
      }
      if (!transport) {
        await this.client.connectVia(() => Promise.reject(new TransportError('cancelled', 'taking the band over', 'This tab cannot reach the band without the device chooser. Tap Connect and choose the band.')))
        return
      }
      if (!(await this.claim(true))) return
      await purgeSimulatedData(this.recompute).catch(() => undefined)
      if (!this.ownership.isOwner()) {
        await this.client.connectVia(() => Promise.reject(refusal({ why: 'in-use' }, 'taking the band over')))
        return
      }
      await this.client.connect(transport, { via })
    })
  }

  private async disconnect(): Promise<void> {
    this.stopAuto()
    // The band this page uses, or else the stored one: automatic reconnect stays off for it until the person connects by hand.
    const known = this.client.knownTransport
    const id = known ? (known.id !== SIM_DEVICE_ID && known.generation !== 'sim' ? known.id : null) : this.stored && isRealDevice(this.stored) ? this.stored.id : null
    if (id) {
      await this.writeAutoFlag(id, false)
      this.note('disconnect: automatic reconnect is off for this band until it is connected by hand')
    }
    await this.client.disconnect()
    this.syncOwnership()
    this.refresh()
  }

  private async forget(): Promise<void> {
    this.stopAuto()
    const id = this.client.device?.id ?? this.stored?.id
    await this.client.forget()
    await this.ownership.release()
    this.stored = null
    this.notice = null
    if (id && id !== SIM_DEVICE_ID) await this.writeAutoFlag(id, false)
    if (id === SIM_DEVICE_ID) await purgeSimulatedData(this.recompute)
    else if (id) await forgetDevice(id)
    const devices = await listDevices().catch(() => [])
    this.stored = preferredDevice(devices)
    if (this.stored && isRealDevice(this.stored)) await this.readAutoFlag(this.stored.id)
    this.refresh()
  }

  // -------------------------------------------------------------- one tab owns the band

  /** Lets go of the lock once this page neither connects nor is connected to a real band. */
  private syncOwnership(): void {
    if (!this.ownership.holds() || this.manualRun || this.autoRun) return
    const c = this.client
    const transport = c.knownTransport
    const active = c.linkOpen || c.state === 'connecting' || c.state === 'handshaking' || c.state === 'ready' || c.state === 'syncing'
    if (active && transport && transport.id !== SIM_DEVICE_ID && transport.generation !== 'sim') return
    void this.ownership.release()
  }

  /** Another tab took the band: stop at once, write nothing more, and wait for a tap here. */
  private onOwnershipLost(): void {
    this.lostToOtherTab = true
    this.stopAuto()
    this.client.release('handed-over')
    this.refresh()
  }

  /** Another tab asks for the band: keep it while downloading, else hand it over without writing anything. */
  private onOwnershipAsked(): { busy: true; records: number } | { busy: false } {
    const sync = this.client.sync
    if (sync.running) {
      this.note(`band: another Ember tab asked for the band; this tab is downloading (${sync.records} records so far) and keeps it`)
      return { busy: true, records: sync.records }
    }
    this.note('band: another Ember tab asked for the band; handing it over')
    this.lostToOtherTab = true
    this.stopAuto()
    this.client.release('handed-over')
    this.refresh()
    return { busy: false }
  }

  private announceDownload(progress: SyncProgress): void {
    if (progress.running === this.downloadAnnounced) return
    this.downloadAnnounced = progress.running
    this.ownership.announce(progress.running, progress.records)
    if (!progress.running) void this.noteSteps()
  }

  // -------------------------------------------------------------- automatic reconnect

  private async readAutoFlag(deviceId: string): Promise<void> {
    try {
      const on = await this.autoStore.get(deviceId)
      if (on !== null) this.autoFlags.set(deviceId, on)
    } catch {
      // Unknown counts as on.
    }
  }

  private async writeAutoFlag(deviceId: string, on: boolean): Promise<void> {
    this.autoFlags.set(deviceId, on)
    try {
      await this.autoStore.set(deviceId, on, Date.now())
    } catch {
      // Kept for this page at least.
    }
  }

  private attemptsInWindow(now: number): number[] {
    return this.autoAttempts.filter((t) => now - t < this.autoTimings.windowMs)
  }

  /** Why Ember cannot reconnect by itself now, regardless of the moment; null when it can. */
  private autoBlock(now: number): { reason: AutoBlock; message: string } | null {
    const device = this.stored
    if (!device || !isRealDevice(device)) return { reason: 'no-band', message: AUTO_MESSAGES['no-band'] }
    if (!this.snapshot.supported) return { reason: 'unsupported', message: supportMessage(this.snapshot.supportHint) }
    if (this.autoFlags.get(device.id) === false) return { reason: 'off', message: AUTO_MESSAGES.off }
    if (this.autoBlocked) return this.autoBlocked
    if (this.lostToOtherTab || this.ownership.otherTab()?.downloading === true) return { reason: 'other-tab', message: AUTO_MESSAGES['other-tab'] }
    if (this.attemptsInWindow(now).length >= this.autoTimings.maxAttempts) return { reason: 'attempts-used', message: AUTO_MESSAGES['attempts-used'] }
    return null
  }

  private autoStatus(): AutoReconnectStatus {
    const block = this.autoBlock(Date.now())
    const device = this.stored
    return {
      running: this.autoActive(),
      possible: block === null,
      reason: block?.reason ?? null,
      message: block?.message ?? null,
      enabled: !device || this.autoFlags.get(device.id) !== false,
    }
  }

  /** True when nothing is connected, connecting or still finishing up. */
  private clientIdle(): boolean {
    const c = this.client
    return (c.state === 'idle' || c.state === 'disconnected' || c.state === 'error') && !c.linkOpen && !c.sync.running
  }

  /** Whether an automatic attempt may start now. A dropped link is checked again once the client has settled. */
  private mayTryAuto(trigger: AutoTrigger): boolean {
    if (!this.loaded || this.autoRun || this.manualRun || !this.page.visible()) return false
    const now = Date.now()
    const block = this.autoBlock(now)
    if (block) {
      if (trigger === 'page-open' || trigger === 'link-lost') this.note(`auto-reconnect (${trigger}): not trying (${block.reason})`)
      return false
    }
    if (trigger !== 'link-lost' && !this.clientIdle()) return false
    const recent = this.attemptsInWindow(now)
    const last = recent[recent.length - 1]
    const gap = this.autoTimings.gapsMs[recent.length] ?? 0
    // The gaps space out attempts that keep failing. A connection that worked since the last
    // attempt (the morning's reconnect, or a tap) leaves no gap to wait for: a link that then
    // drops is reconnected quietly at once, within the budget of attempts.
    if (last !== undefined && now - last < gap && this.readyAt < last) {
      this.note(`auto-reconnect (${trigger}): not trying, the last attempt was ${Math.round((now - last) / 1000)} s ago`)
      return false
    }
    return true
  }

  /**
   * Reconnects to the stored real band by itself where the browser allows it: never with the
   * device chooser, never to the simulator or the sample band, only in a tab that owns or can
   * own the band, at most 3 attempts in 10 minutes. Called on page open, when the page becomes
   * visible or is shown from the back-forward cache, and after a working link drops (then once,
   * quietly: the lost-link sentence shows only if the attempt fails). Resolves when the attempt,
   * if any, has ended; never rejects.
   */
  autoReconnect(trigger: AutoTrigger): Promise<void> {
    if (this.autoRun) return this.autoRun
    if (!this.mayTryAuto(trigger)) return Promise.resolve()
    const token = this.autoToken
    const run = this.runAuto(trigger, token)
      .catch((error: unknown) => this.note(`auto-reconnect (${trigger}): stopped by an unexpected error (${errorName(error)})`))
      .finally(() => {
        if (this.autoRun === run) this.autoRun = null
        this.syncOwnership()
        this.refresh()
      })
    this.autoRun = run
    this.autoRunToken = token
    this.refresh()
    return run
  }

  /** True while an automatic attempt is under way and no tap or hand-over has stopped it. */
  private autoActive(): boolean {
    return this.autoRun !== null && this.autoRunToken === this.autoToken
  }

  /**
   * A tap, a hand-over or the page closing: an automatic attempt that is waiting gives up, and a
   * pending one is dropped. The screen stops showing it at once; a step it already started (a
   * link being opened) ends on its own, and its link is closed when it opens.
   */
  private stopAuto(): void {
    this.autoToken += 1
    this.linkLostPending = false
    this.refresh()
  }

  private blockAuto(reason: AutoBlock, message: string): void {
    this.autoBlocked = { reason, message }
    this.note(`auto-reconnect: stopped for this page (${reason}); a tap on Reconnect is needed`)
  }

  /** Resolves true once the client is idle (a dropped link finishes storing first), false after `ms`. */
  private settled(ms: number): Promise<boolean> {
    if (this.clientIdle()) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const stops: (() => void)[] = []
      const finish = (value: boolean): void => {
        clearTimeout(timer)
        for (const stop of stops) stop()
        resolve(value)
      }
      const timer = setTimeout(() => finish(this.clientIdle()), ms)
      const check = (): void => {
        if (this.clientIdle()) finish(true)
      }
      stops.push(this.client.on('state', check), this.client.on('sync', check))
    })
  }

  /**
   * After an automatic attempt whose link dropped, or whose handles went stale, on the way (the
   * first write meeting "Extension reconnecting - please retry"): waits as the link-lost path
   * does, then says whether one more quiet attempt may run in the same run. It counts against the
   * budget, and the lost-link sentence shows only if that attempt fails too.
   */
  private async mayTryOnceMore(trigger: AutoTrigger, token: number): Promise<boolean> {
    const failure = this.client.lastFailure
    // A handshake that failed on a link that is still open says so on screen, as before.
    if (failure?.code !== 'disconnected' || this.client.linkOpen) return false
    const t = this.autoTimings
    const live = (): boolean => token === this.autoToken && this.manualRun === null
    this.note(`auto-reconnect (${trigger}): the link dropped during the attempt (${failure.stage}); trying once more`)
    await sleep(t.linkLostWaitMs)
    if (!live() || !(await this.settled(t.settleMs))) return false
    const now = Date.now()
    if (!live() || !this.page.visible() || !this.clientIdle() || !this.ownership.isOwner()) return false
    const block = this.autoBlock(now)
    if (block) {
      this.note(`auto-reconnect (${trigger}): not trying once more (${block.reason})`)
      return false
    }
    this.autoAttempts.push(now)
    this.note(`auto-reconnect (${trigger}): attempt ${this.attemptsInWindow(now).length} of ${t.maxAttempts} in ${Math.round(t.windowMs / 60_000)} minutes`)
    return true
  }

  private async runAuto(trigger: AutoTrigger, token: number): Promise<void> {
    const t = this.autoTimings
    const live = (): boolean => token === this.autoToken && this.manualRun === null
    if (trigger === 'link-lost') {
      // A visibilitychange and the late link-lost report must not race; the client also stores what it has first.
      await sleep(t.linkLostWaitMs)
      if (!live()) return
      if (!(await this.settled(t.settleMs))) {
        this.note(`auto-reconnect (${trigger}): the connection did not finish closing; not trying`)
        return
      }
    }
    const now = Date.now()
    const device = this.stored
    if (!live() || !this.page.visible() || !this.clientIdle() || !device || this.autoBlock(now)) return
    this.autoAttempts.push(now)
    this.note(`auto-reconnect (${trigger}): attempt ${this.attemptsInWindow(now).length} of ${t.maxAttempts} in ${Math.round(t.windowMs / 60_000)} minutes`)
    const owned = await this.acquire()
    if (!owned.ok) {
      this.note(`auto-reconnect (${trigger}): ${owned.why === 'busy' ? 'another Ember tab is downloading from the band' : 'another Ember tab has the band'}; not taking it`)
      return
    }
    if (!live()) return
    // The band this page used before can be reached again through its own device object, which
    // every browser allows; only after a reload does the browser have to list it (getDevices).
    // connect() looks up services and subscribes afresh either way: old handles are never reused.
    const known = this.client.knownTransport
    let transport: Transport | null = null
    if (known && known.generation !== 'sim' && known.id !== SIM_DEVICE_ID && known.id === device.id) {
      transport = known
      this.note(`auto-reconnect (${trigger}): reconnecting to the band this page used before`)
    } else {
      let found: RememberResult
      try {
        found = await this.findRemembered(device)
      } catch (error) {
        found = { transport: null, reason: 'error', granted: null, error: errorName(error) }
      }
      this.note(`auto-reconnect (${trigger}): ${rememberNote(found)}`)
      if (found.reason === 'name') this.note('auto-reconnect: matched by name; the device id changed')
      if (found.reason === 'no-getDevices') this.blockAuto('no-getDevices', AUTO_MESSAGES['no-getDevices'])
      else if (found.reason === 'none-granted' || found.reason === 'no-match') this.blockAuto('not-granted', AUTO_MESSAGES['not-granted'])
      transport = found.transport
    }
    if (!transport || !live()) return
    await purgeSimulatedData(this.recompute).catch(() => undefined)
    // Another tab may have asked for the band meanwhile, or the person tapped something.
    if (!live() || !this.ownership.isOwner() || !this.clientIdle()) return
    this.simDry = false
    let state = await this.client.connect(transport, { via: 'automatic' })
    if (state !== 'ready' && (await this.mayTryOnceMore(trigger, token))) state = await this.client.connect(transport, { via: 'automatic' })
    if (state === 'ready') {
      this.note(`auto-reconnect (${trigger}): connected`)
      return
    }
    const failure = this.client.lastFailure
    this.note(`auto-reconnect (${trigger}): ended ${state}${failure ? ` (${failure.code}, ${failure.stage})` : ''}`)
    if (failure && (failure.code === 'needs-tap' || failure.code === 'security' || failure.code === 'cancelled' || failure.code === 'unsupported')) {
      this.blockAuto('needs-tap', failure.code === 'needs-tap' ? failure.message : NEEDS_TAP)
    }
  }

  // -------------------------------------------------------------- automatic download after connecting

  private async readAutoSync(): Promise<void> {
    try {
      const on = await this.autoSyncStore.get()
      // A switch set on this page while it was being read wins.
      if (this.autoSyncOn === null) this.autoSyncOn = on ?? true
    } catch {
      // Never set, or unreadable: on.
      this.autoSyncOn ??= true
    }
  }

  /** The switch, from a tap. A download that is running goes on; Cancel stops it. */
  private setAutoSync(on: boolean): void {
    const was = this.autoSyncOn !== false
    this.autoSyncOn = on
    if (was !== on) this.note(`automatic download: switched ${on ? 'on' : 'off'}`)
    void this.autoSyncStore.set(on, Date.now()).catch(() => undefined)
    this.refresh()
  }

  private autoSyncStatus(): AutoSyncStatus {
    const skipped = this.autoSyncSkipped
    return {
      enabled: this.autoSyncOn !== false,
      running: this.autoSyncRun !== null,
      skipped,
      message: skipped ? autoSyncMessage(skipped, this.autoSyncTimings) : null,
    }
  }

  /**
   * Why Ember may not download by itself now; null when it may (h-sync-review.md 4.2): the switch
   * is on, a WHOOP band is connected normally in this tab and the page is in front, a download
   * the person started has finished on this band before (fullSyncAt), the last finished one is at
   * least minGapMs old, the last download did not run into trouble within troubleMs, and no
   * download (or its wait) and no alarm command is running.
   */
  private autoSyncSkip(): AutoSyncSkip | null {
    const c = this.client
    if (this.autoSyncOn === false) return 'off'
    const transport = c.knownTransport
    if (!transport || transport.generation === 'sim' || transport.id === SIM_DEVICE_ID || transport.id === SAMPLE_DEVICE_ID || c.mode !== 'full') return 'not-band'
    if (!this.ownership.isOwner()) return 'other-tab'
    if (!this.page.visible()) return 'hidden'
    const record = this.recordSkip()
    if (record) return record
    if (c.work.download || c.sync.running) return 'busy'
    if (c.work.alarm || c.alarmBusy) return 'alarm'
    return null
  }

  /** The rules about the band's record (autoSyncSkip): no finished download yet, the last one too recent, or one that ran into trouble. */
  private recordSkip(): 'never-completed' | 'recent' | 'trouble' | null {
    const device = this.client.device
    const full = device?.fullSyncAt
    if (full === undefined) return 'never-completed'
    const now = this.clock()
    // A time ahead of the clock (the clock was set back) does not hold the download back.
    const age = now - full
    if (age >= 0 && age < this.autoSyncTimings.minGapMs) return 'recent'
    const last = device?.lastDownload
    if (last && TROUBLE_OUTCOMES.has(last.outcome) && now - last.at >= 0 && now - last.at < this.autoSyncTimings.troubleMs) return 'trouble'
    return null
  }

  /**
   * The device record changed, as it does when a download ends: a reason about the record that
   * was given when the band connected, and no longer holds, is said again. After the first download
   * the person started has finished, the screen says Ember downloads by itself from the next
   * connection; after one that ran into trouble, what is true now. Starts nothing.
   */
  private recheckAutoSyncSkip(): void {
    const was = this.autoSyncSkipped
    // Only on the connection the reason was given for: a band that is still connecting has no reason yet.
    if ((was !== 'never-completed' && was !== 'trouble') || !this.connectedNow()) return
    const now = this.recordSkip()
    if (now === was) return
    this.autoSyncSkipped = was === 'never-completed' ? 'first-finished' : now
    if (was === 'never-completed') this.note('automatic download: a download the person started has finished; Ember downloads by itself from the next connection')
  }

  /**
   * A new connection became ready. When the rules allow it, a normal download starts (never a
   * trial), once the tap or the automatic reconnect that made the connection has finished. The
   * daily alarm re-arm waits for it, and runs once it has ended, however it ended.
   */
  private onConnectionReady(): void {
    const connection = this.connections
    const skip = this.autoSyncRun ? 'busy' : this.autoSyncSkip()
    this.autoSyncHiddenFor = skip === 'hidden' ? connection : -1
    if (skip) {
      this.skipAutoSync(skip)
      return
    }
    this.expectDownload()
    this.autoSyncSkipped = null
    this.autoSyncStarting = true
    const run = this.runAutoSync(connection)
      .catch((error: unknown) => this.note(`automatic download: stopped by an unexpected error (${errorName(error)})`))
      .finally(() => {
        if (this.autoSyncRun === run) this.autoSyncRun = null
        this.autoSyncStarting = false
        this.syncWork()
        this.refresh()
        // However it ended, or if it never started: the daily alarm re-arm runs now if it is due.
        void this.afterDownload()
      })
    this.autoSyncRun = run
    this.syncWork()
    this.refresh()
  }

  /**
   * The automatic download decided as the page comes back in front (onVisible). A daily re-arm
   * already under way ends first, as when its timer ran just before the phone showed the page
   * again: the download is then not skipped for Ember's own alarm command, and the re-arm does not
   * run again for that alarm time after it.
   */
  private autoSyncOnReturn(): void {
    const connection = this.connections
    const decide = () => {
      if (connection === this.connections && this.client.state === 'ready' && !this.autoSyncRun) this.onConnectionReady()
    }
    if (this.rearmRun) void this.rearmRun.then(decide)
    else decide()
  }

  private async runAutoSync(connection: number): Promise<void> {
    // The tap or the automatic reconnect that made the connection reads the state it reached first.
    await sleep(0)
    for (let i = 0; i < 3 && (this.manualRun || this.autoRun); i++) await (this.manualRun ?? this.autoRun)?.catch(() => undefined)
    if (this.autoSyncOn === null) await this.readAutoSync()
    // The connection it was decided for is gone (or another one is opening): nothing to download from.
    const state = this.client.state
    const ended = connection !== this.connections || !this.client.linkOpen || (state !== 'ready' && state !== 'syncing')
    const skip = ended ? 'connection-ended' : this.autoSyncSkip()
    if (skip) {
      // Gone to the background since the first look: decided again once the page is back in front, as the first look does.
      if (skip === 'hidden') this.autoSyncHiddenFor = connection
      this.skipAutoSync(skip)
      return
    }
    const full = this.client.device?.fullSyncAt
    const hours = full !== undefined ? ((this.clock() - full) / 3_600_000).toFixed(1) : '?'
    this.note(`automatic download: starting (last full download ${hours} h ago)`)
    const download = this.client.syncNow({ automatic: true })
    this.autoSyncStarting = false
    this.syncWork()
    this.refresh()
    await download
  }

  // -------------------------------------------------------------- the hourly download while connected

  /** A connection lasts (and the page is not going away): look every tickMs whether the hourly download is due. Otherwise stop looking. */
  private updateHourly(): void {
    const want = this.connectedNow() && !this.pageGone
    if (want && !this.hourlyTicker) this.hourlyTicker = setInterval(() => this.hourlyTick(), this.autoSyncTimings.tickMs)
    else if (!want) this.clearHourly()
  }

  private clearHourly(): void {
    if (this.hourlyTicker) clearInterval(this.hourlyTicker)
    this.hourlyTicker = null
  }

  /**
   * When the last download happened, by the client's clock: the later of the last one that
   * finished (fullSyncAt), the last one that ended however it ended (lastDownload) and the last
   * hourly decision. Null before a download the person started has finished on this band.
   */
  private lastDownloadAt(): number | null {
    const device = this.client.device
    const full = device?.fullSyncAt
    if (full === undefined) return null
    return Math.max(full, device?.lastDownload?.at ?? full, this.hourlyTriedAt ?? full)
  }

  /**
   * While a connection lasts with Ember in front, a normal download starts by itself once the last
   * one is everyMs old (an hour), under the same rules as the one after connecting (autoSyncSkip).
   * When they do not allow it now it stays quiet: the screen keeps what it said for the connection,
   * and the log is not written every minute. With the page in the background it is decided again
   * once the page is in front (onVisible), as for a connection that became ready in the background.
   * Nothing runs while Ember is closed or the phone has suspended the page: browsers give a page no
   * Bluetooth in the background.
   */
  private hourlyTick(): void {
    if (!this.connectedNow() || this.pageGone) {
      this.clearHourly()
      return
    }
    if (this.client.state !== 'ready' || this.autoSyncRun || this.autoSyncOn === false || this.client.work.check) return
    const last = this.lastDownloadAt()
    if (last === null) return
    const now = this.clock()
    const age = now - last
    // A time ahead of the clock (the clock was set back) does not hold the download back, as in recordSkip.
    if (age >= 0 && age < this.autoSyncTimings.everyMs) return
    if (!this.page.visible()) {
      this.autoSyncHiddenFor = this.connections
      return
    }
    if (this.autoSyncSkip() !== null) return
    this.hourlyTriedAt = now
    this.note(`automatic download: hourly, on a connection that lasted (last download ${(age / 3_600_000).toFixed(1)} h ago)`)
    this.onConnectionReady()
  }

  private skipAutoSync(skip: AutoSyncSkip): void {
    this.autoSyncSkipped = skip
    this.note(`automatic download: not starting (${skip})`)
    this.refresh()
  }

  // -------------------------------------------------------------- band work

  /**
   * Reports band work to the app (src/app/work.ts) while this tab downloads (its waits for the
   * band included), runs an alarm command or checks the band, so an update never reloads the
   * page under it; and ends the report on every way out: finished, failed, cancelled, link lost,
   * the band taken by another tab, or the page going away for good.
   */
  private syncWork(): void {
    const w = this.client.work
    const busy = !this.pageGone && (w.download || w.alarm || w.check || this.autoSyncStarting)
    if (busy && !this.workEnd) {
      this.workEnd = this.reportWork({ kind: 'band' })
    } else if (!busy && this.workEnd) {
      const end = this.workEnd
      this.workEnd = null
      end()
    }
  }

  // -------------------------------------------------------------- the band's alarm (WHOOP 5.0)

  /**
   * For the automatic sync: a download will start on this connection, later than the re-arm
   * would wait for one (rearmWaitMs after 'ready'). The daily re-arm then waits for the download
   * to end; call afterDownload() when it has ended, or when it did not start after all.
   */
  expectDownload(): void {
    if (!this.connectedNow()) return
    this.downloadExpected = true
    this.clearRearmTimer()
  }

  /**
   * For the automatic sync: the download it started on this connection has ended, however it
   * ended. Runs the daily alarm re-arm now if it is due: once per connection, in the tab that
   * owns the band, after the band has left the transfer. A download that ends re-arms by itself
   * too; calling this as well does no harm. Resolves when the re-arm, if any, has ended; never rejects.
   */
  afterDownload(): Promise<void> {
    return this.rearm('the download ended')
  }

  private connectedNow(): boolean {
    const state = this.client.state
    return state === 'ready' || state === 'syncing'
  }

  /** A new connection reached 'ready': the daily re-arm waits a little for a download, then runs by itself. */
  private onAlarmState(state: BandState): void {
    const before = this.lastState
    this.lastState = state
    if (state === 'ready' && before !== 'ready' && before !== 'syncing') {
      this.connections += 1
      this.downloadExpected = this.downloadRunning
      this.clearRearmTimer()
      this.rearmTimer = setTimeout(() => {
        this.rearmTimer = null
        if (!this.downloadExpected) void this.rearm('no download started')
      }, this.alarmTimings.rearmWaitMs)
      void this.checkOnce().then(() => this.refresh())
      return
    }
    if (state !== 'ready' && state !== 'syncing') {
      this.clearRearmTimer()
      this.clearAfterAlarmTimer()
    }
  }

  /** A download started or ended: the daily re-arm waits for it, and runs once it has ended. */
  private onAlarmSync(progress: SyncProgress): void {
    if (progress.running && !this.downloadRunning) {
      this.downloadRunning = true
      this.downloadExpected = true
      this.clearRearmTimer()
    } else if (!progress.running && this.downloadRunning) {
      this.downloadRunning = false
      void this.rearm('the download ended')
    }
  }

  private clearRearmTimer(): void {
    if (this.rearmTimer) clearTimeout(this.rearmTimer)
    this.rearmTimer = null
  }

  private clearAfterAlarmTimer(): void {
    if (this.afterAlarmTimer) clearTimeout(this.afterAlarmTimer)
    this.afterAlarmTimer = null
  }

  /** The instant (unix ms) the band was armed for, for the daily alarm that is on, once it has passed; null otherwise. */
  private passedAlarm(): number | null {
    const record = this.alarmOf(this.alarmRecord)
    if (!record || record.repeat !== 'daily' || !record.enabled || record.armedAt === null || !mayBeArmed(record.armedState)) return null
    return record.armedAt <= this.clock() ? record.armedAt : null
  }

  /**
   * On a connection that lasts past the band's alarm time (the phone left connected overnight),
   * the daily re-arm runs once more, afterAlarmMs after that time: now if that is past, else from
   * a timer. Called whenever the alarm record, the connection or the page's visibility changes,
   * and when a re-arm ends. A page the phone suspended runs it when it is in front again.
   */
  private scheduleAfterAlarm(): void {
    this.clearAfterAlarmTimer()
    if (!this.connectedNow() || this.rearmedFor !== this.connections) return
    const record = this.alarmOf(this.alarmRecord)
    if (!record || record.repeat !== 'daily' || !record.enabled || record.armedAt === null || !mayBeArmed(record.armedState)) return
    if (record.armedAt === this.rearmedAfter) return
    const wait = record.armedAt + this.alarmTimings.afterAlarmMs - this.clock()
    if (wait <= 0) {
      this.rearmAfterAlarm()
      return
    }
    // A wait of more than a day is checked again when the page is next in front or the record changes.
    if (wait > MAX_ALARM_LEAD_MS) return
    const timer = setTimeout(() => {
      this.afterAlarmTimer = null
      this.rearmAfterAlarm()
    }, wait)
    ;(timer as { unref?: () => void }).unref?.()
    this.afterAlarmTimer = timer
  }

  /** The re-arm after the alarm time, unless a download runs or is about to start: that download's end runs it. */
  private rearmAfterAlarm(): void {
    // Only after the connection's own first re-arm, which waits for the automatic download.
    if (!this.connectedNow() || this.rearmedFor !== this.connections) return
    if (this.autoSyncRun || this.downloadRunning || this.client.sync.running || this.client.work.download) return
    void this.rearm('the alarm time passed')
  }

  /** The band alarm kept on this device; read once (or again with `fresh`), then kept in step with every change. */
  private loadAlarm(fresh = false): Promise<StoredBandAlarm | null> {
    if (this.alarmRecord !== undefined && !fresh) return Promise.resolve(this.alarmRecord)
    if (this.alarmLoading) return this.alarmLoading
    const version = this.alarmVersion
    const loading = getKv<unknown>(ALARM_KEY, null)
      .then(
        (value) => {
          // A change made while this was read wins over what was read.
          if (this.alarmVersion === version) this.alarmRecord = readStoredAlarm(value)
        },
        () => {
          this.alarmRecord ??= null
        },
      )
      .then(() => {
        this.alarmLoading = null
        this.scheduleOnce()
        this.scheduleAfterAlarm()
        return this.alarmRecord ?? null
      })
    this.alarmLoading = loading
    return loading
  }

  private async saveAlarm(record: StoredBandAlarm): Promise<void> {
    this.alarmRecord = record
    this.alarmVersion += 1
    this.scheduleOnce()
    this.scheduleAfterAlarm()
    this.refresh()
    try {
      await setKv(ALARM_KEY, record)
    } catch (error) {
      this.note(`alarm: could not store the alarm setting (${errorName(error)}); kept for this page`)
    }
  }

  /** The record, when it belongs to the band of this connection (or the band last used): an alarm is never carried to another band. */
  private alarmOf(record: StoredBandAlarm | null | undefined): StoredBandAlarm | null {
    const id = this.client.knownTransport?.id ?? this.stored?.id ?? null
    return record && id !== null && record.deviceId === id ? record : null
  }

  /** A one-time alarm turns off once its time has passed; a timer does it while the page is open. */
  private async checkOnce(): Promise<void> {
    const record = await this.loadAlarm()
    if (!record || record.repeat !== 'once' || !record.enabled || record.armedAt === null) return
    if (this.clock() <= record.armedAt) {
      this.scheduleOnce()
      return
    }
    this.note('alarm: the time of the one-time alarm has passed; it is off now')
    await this.saveAlarm({ ...record, enabled: false })
  }

  private scheduleOnce(): void {
    if (this.onceTimer) clearTimeout(this.onceTimer)
    this.onceTimer = null
    const record = this.alarmRecord
    if (!record || record.repeat !== 'once' || !record.enabled || record.armedAt === null) return
    const wait = record.armedAt - this.clock() + 1000
    // A wait of more than a day is checked again when the page next becomes visible or connects.
    if (wait <= 0 || wait > 26 * 3_600_000) return
    const timer = setTimeout(() => {
      this.onceTimer = null
      void this.checkOnce().then(() => this.refresh())
    }, wait)
    ;(timer as { unref?: () => void }).unref?.()
    this.onceTimer = timer
  }

  private alarmSupport(): Pick<BandAlarmSnapshot, 'supported' | 'reason'> {
    let kind = this.client.alarmSupport
    const stored = this.stored
    if (kind === 'unknown' && stored && stored.id !== SAMPLE_DEVICE_ID) {
      const g = stored.generation
      kind = g === 'whoop5' || g === 'sim' ? 'yes' : g === 'whoop4' ? 'whoop4' : g === 'hrs' ? 'other' : 'unknown'
    }
    if (kind === 'yes') return { supported: 'yes', reason: null }
    if (kind === 'whoop4') return { supported: 'no', reason: ALARM_UNSUPPORTED_WHOOP4 }
    if (kind === 'other') return { supported: 'no', reason: ALARM_UNSUPPORTED_OTHER }
    return { supported: 'unknown', reason: ALARM_NEEDS_CONNECTION }
  }

  private alarmSnapshot(): BandAlarmSnapshot {
    const record = this.alarmOf(this.alarmRecord)
    const now = this.clock()
    return {
      ...this.alarmSupport(),
      asked: record ? { time: record.time, repeat: record.repeat, enabled: enabledNow(record, now) } : null,
      band: record ? { state: record.armedState, wakeAt: record.armedAt, at: record.armedWhen } : { state: 'none', wakeAt: null, at: null },
      busy: this.client.alarmBusy,
      last: this.alarmLast,
      lastRan: record && record.ranAt !== null ? { at: record.ranAt, message: `The band reported that its alarm ran at ${localClockText(record.ranAt)}.` } : null,
      notice: this.alarmNotice,
    }
  }

  /** Runs one alarm command of the client, showing it as busy while it waits for the band. */
  private async alarmCall<T>(run: () => Promise<T>): Promise<T> {
    const pending = run()
    this.refresh()
    try {
      return await pending
    } finally {
      this.refresh()
    }
  }

  private async setAlarm(time: string, repeat: AlarmRepeat): Promise<AlarmSetResult> {
    if (repeat !== 'once' && repeat !== 'daily') {
      const result: AlarmSetResult = { outcome: 'blocked', wakeUnix: null, detail: null, message: 'Choose whether the alarm goes off once or every day.', at: this.clock() }
      this.alarmLast = { action: 'set', outcome: result.outcome, message: result.message, at: result.at }
      this.refresh()
      return result
    }
    const previous = await this.loadAlarm()
    const transport = this.client.knownTransport
    // Another tab has the band: this tab has no connection, and says where the band is.
    const otherTab = this.ownership.owner() === 'other-tab' && !this.connectedNow()
    const result: AlarmSetResult = otherTab
      ? { outcome: 'blocked', wakeUnix: null, detail: null, message: HANDED_OVER, at: this.clock() }
      : await this.alarmCall(() => this.client.setAlarm(time))
    if (transport && result.wakeUnix !== null && result.outcome !== 'blocked' && result.outcome !== 'unsupported') {
      // Sent: what the person asked for is kept, with what the band said. Nothing is kept when nothing was sent.
      this.alarmTouchedFor = this.connections
      const mine = this.alarmOf(previous)
      const before = mine && mine.armedAt !== null && mayBeArmed(mine.armedState) ? mine.armedAt : null
      // Read again: an event 57 may have been noted while the band answered.
      const latest = this.alarmRecord && this.alarmRecord.deviceId === transport.id ? this.alarmRecord : null
      await this.saveAlarm({
        time,
        repeat,
        enabled: true,
        deviceId: transport.id,
        armedAt: result.wakeUnix * 1000,
        armedState: result.outcome === 'confirmed' || result.outcome === 'accepted' || result.outcome === 'refused' ? result.outcome : 'unknown',
        armedWhen: result.at,
        armedBefore: before,
        ranAt: latest?.ranAt ?? null,
      })
      this.alarmNotice = null
      this.note(`alarm: set by hand for ${time} (${repeat}): ${result.outcome}`)
    }
    this.alarmLast = { action: 'set', outcome: result.outcome, message: result.message, at: result.at }
    this.refresh()
    return result
  }

  /**
   * The Every day switch while an alarm is on: only what is kept here changes. The band holds a
   * single alarm instant either way (PROTOCOL.md 3.11); Ember arms the next day's when it connects
   * for a daily alarm, and a one-time alarm turns off once its instant has passed. Counts as a
   * change by hand on this connection, so the daily re-arm sends nothing more on it until the alarm time has passed.
   */
  private async setAlarmRepeat(repeat: AlarmRepeat): Promise<boolean> {
    if (repeat !== 'once' && repeat !== 'daily') return false
    const mine = this.alarmOf(await this.loadAlarm())
    if (!mine || !enabledNow(mine, this.clock()) || mine.repeat === repeat || !this.connectedNow()) return false
    this.alarmTouchedFor = this.connections
    // Read again: an event 57 may have been noted meanwhile.
    const latest = this.alarmOf(this.alarmRecord) ?? mine
    await this.saveAlarm({ ...latest, repeat })
    this.note(`alarm: repeat changed by hand to ${repeat} (nothing sent to the band)`)
    return true
  }

  private async clearAlarm(): Promise<AlarmClearResult> {
    await this.loadAlarm()
    const otherTab = this.ownership.owner() === 'other-tab' && !this.connectedNow()
    const result: AlarmClearResult = otherTab ? { outcome: 'blocked', message: HANDED_OVER, at: this.clock() } : await this.alarmCall(() => this.client.clearAlarm())
    if (result.outcome === 'cleared' || result.outcome === 'not-confirmed') {
      this.alarmTouchedFor = this.connections
      // Off here either way: the person asked for it. The band state says whether it may still go off.
      const mine = this.alarmOf(this.alarmRecord)
      if (mine) await this.saveAlarm({ ...mine, enabled: false, armedState: result.outcome, armedWhen: result.at })
      this.alarmNotice = null
      this.note(`alarm: cleared by hand: ${result.outcome}`)
    }
    this.alarmLast = { action: 'clear', outcome: result.outcome, message: result.message, at: result.at }
    this.refresh()
    return result
  }

  private async testBuzz(): Promise<BuzzResult> {
    const mine = this.alarmOf(await this.loadAlarm())
    // An alarm set on an earlier visit counts too: no buzz within 10 minutes of it.
    const alarmAt = mine && mine.armedAt !== null && mayBeArmed(mine.armedState) ? Math.round(mine.armedAt / 1000) : null
    const otherTab = this.ownership.owner() === 'other-tab' && !this.connectedNow()
    const result: BuzzResult = otherTab ? { outcome: 'blocked', message: HANDED_OVER, at: this.clock() } : await this.alarmCall(() => this.client.testBuzz({ alarmAt }))
    this.alarmLast = { action: 'buzz', outcome: result.outcome, message: result.message, at: result.at }
    this.refresh()
    return result
  }

  /**
   * The daily re-arm: once per connection, after the download of that connection has ended (or
   * when none started within rearmWaitMs), the band's alarm is armed for the next occurrence of
   * the daily time and read back. On a connection that lasts past the alarm time, once more for
   * that time: afterAlarmMs after it, after any download (scheduleAfterAlarm). Never twice for
   * the same alarm time on one connection, however it ended. Only for a daily alarm that is on and
   * was set on this band, in the tab that has it. A failure leaves a short notice and changes
   * nothing else.
   */
  private rearm(trigger: string): Promise<void> {
    if (this.rearmRun) return this.rearmRun
    const connection = this.connections
    if (!this.connectedNow()) return Promise.resolve()
    const passed = this.passedAlarm()
    if (this.rearmedFor === connection && (passed === null || passed === this.rearmedAfter || this.clock() < passed + this.alarmTimings.afterAlarmMs)) {
      return Promise.resolve()
    }
    this.rearmedFor = connection
    this.rearmedAfter = passed
    this.clearRearmTimer()
    this.clearAfterAlarmTimer()
    const run = this.runRearm(trigger, connection)
      .catch((error: unknown) => this.note(`alarm: the daily re-arm stopped by an unexpected error (${errorName(error)})`))
      .finally(() => {
        if (this.rearmRun === run) this.rearmRun = null
        // The next alarm time to wait for, on this connection.
        this.scheduleAfterAlarm()
        this.refresh()
      })
    this.rearmRun = run
    return run
  }

  private async runRearm(trigger: string, connection: number): Promise<void> {
    const first = this.alarmOf(await this.loadAlarm())
    if (!first || first.repeat !== 'daily' || !first.enabled) return
    if (this.client.alarmSupport !== 'yes' || this.client.mode !== 'full') return
    this.note(`alarm: renewing the daily alarm for ${first.time} (${trigger})`)
    if (!(await this.alarmQuiet(connection))) {
      this.note('alarm: daily alarm not renewed: the connection ended first')
      return
    }
    // Read again: the person may have changed it while the download ran.
    const record = this.alarmOf(this.alarmRecord)
    if (!record || record.repeat !== 'daily' || !record.enabled) return
    const armed = record.armedAt !== null && mayBeArmed(record.armedState) ? record.armedAt : null
    const passed = armed !== null && armed <= this.clock()
    // Never a second re-arm for this alarm time on this connection, however this one ends.
    if (passed) this.rearmedAfter = armed
    // Set or cleared by hand on this connection: left as the person left it, until the time it was set for has passed.
    if (this.alarmTouchedFor === connection && !passed) {
      this.note('alarm: daily alarm not renewed: it was set or cleared by hand on this connection')
      return
    }
    const from = dailyRearmFrom(this.clock(), armed)
    if (from === null) {
      this.note("alarm: daily alarm not renewed: the band's alarm is due within 2 minutes")
      return
    }
    const result = await this.alarmCall(() => this.client.setAlarm(record.time, { notBefore: from }))
    this.note(`alarm: daily alarm renewal ${result.outcome}: ${result.message}`)
    if ((result.outcome === 'confirmed' || result.outcome === 'accepted') && result.wakeUnix !== null) {
      const wakeAt = result.wakeUnix * 1000
      // Read again: an event 57 may have been noted while the band answered.
      const latest = this.alarmOf(this.alarmRecord) ?? record
      await this.saveAlarm({
        ...latest,
        armedAt: wakeAt,
        armedState: result.outcome,
        armedWhen: result.at,
        armedBefore: armed !== null && armed !== wakeAt ? armed : latest.armedBefore,
      })
      this.alarmLast = { action: 'renew', outcome: result.outcome, message: result.message, at: result.at }
      this.alarmNotice = null
      return
    }
    this.alarmNotice = rearmNotice(result, record.time)
  }

  /**
   * Waits until the band could take an alarm command on `connection`: no download running and the
   * band out of any transfer (client.alarmWaitMs). False when that connection ended first.
   */
  private async alarmQuiet(connection: number): Promise<boolean> {
    for (;;) {
      if (connection !== this.connections || !this.connectedNow()) return false
      const c = this.client
      const left = c.state === 'syncing' || c.sync.running || c.alarmBusy ? 500 : c.alarmWaitMs()
      if (left <= 0) return true
      await sleep(Math.min(left + 20, 1000))
    }
  }

  /**
   * The band reported that its alarm ran (event 57): kept when it is stamped at or after an alarm
   * Ember armed on it. Only a report of the alarm the record holds now (armedAt) turns a one-time
   * alarm off; a late report of the one before it (armedBefore) is shown and changes nothing else,
   * because the band still holds the newer alarm.
   */
  private async onAlarmEvent(event: AlarmEventNotice): Promise<void> {
    if (event.kind !== 'alarm-ran' || !event.plausible) return
    const record = this.alarmOf(await this.loadAlarm())
    if (!record) return
    const at = event.bandUnix * 1000
    const matches = (armed: number | null): boolean => armed !== null && at >= armed && at - armed <= RAN_WINDOW_MS
    const own = record.armedAt !== null && mayBeArmed(record.armedState) && matches(record.armedAt)
    if (!own && !matches(record.armedBefore)) {
      this.note('alarm: the band reported that an alarm ran, at a time that matches no alarm Ember set; not shown')
      return
    }
    if (record.ranAt !== null && record.ranAt >= at) return
    await this.saveAlarm({ ...record, ranAt: at, enabled: record.repeat === 'once' && own ? false : record.enabled })
  }

  // -------------------------------------------------------------- the page

  private connectionActive(): boolean {
    const s = this.client.state
    return s === 'connecting' || s === 'handshaking' || s === 'ready' || s === 'syncing'
  }

  private onLinkLost(event: BandEvents['linkLost']): void {
    if (!event.working) return
    // A hidden page tries once it is visible again (a dropped link is often reported just before).
    if (this.page.visible()) void this.autoReconnect('link-lost')
    else this.linkLostPending = true
  }

  private onHidden(): void {
    this.client.setPageVisible(false)
    this.updateLiveWanted()
    this.hiddenAt = Date.now()
    this.hiddenSince ??= this.clock()
    this.ownership.pageHidden()
    this.hiddenNoted = this.connectionActive()
    if (this.hiddenNoted) this.note(this.client.state === 'syncing' ? 'page hidden during download' : 'page hidden while connected')
    // So other tabs, and an export from another tab, have this page's newest entries.
    void this.log.flush()
  }

  private onVisible(): void {
    this.client.setPageVisible(true)
    this.updateLiveWanted()
    if (this.hiddenNoted && this.hiddenAt !== null) this.note(`page visible again after ${Math.round((Date.now() - this.hiddenAt) / 1000)} s`)
    this.hiddenAt = null
    this.hiddenNoted = false
    this.ownership.pageVisible()
    // A wake lock ends whenever the page is hidden, so it is asked for again when the page is back.
    this.holdScreen()
    // On an iPhone, Bluetooth comes from a Safari extension the person sets up in another app and then comes back from.
    this.recheckSupport()
    void this.log.refresh()
    // Another tab may have changed the alarm, and a one-time alarm's time may have passed while the page slept.
    void this.loadAlarm(true)
      .then(() => this.checkOnce())
      .then(() => this.refresh())
    // A connection that became ready while the page was in the background downloads now, if the
    // rules still allow it; so does one that lasted while the page was in the background for at
    // least minGapMs (a phone locked overnight with the band connected).
    const hiddenFor = this.autoSyncHiddenFor
    this.autoSyncHiddenFor = -1
    const away = this.hiddenSince === null ? 0 : this.clock() - this.hiddenSince
    this.hiddenSince = null
    if (this.client.state === 'ready' && !this.autoSyncRun && (hiddenFor === this.connections || away >= this.autoSyncTimings.minGapMs)) this.autoSyncOnReturn()
    // The band's alarm time may have passed while the page was in the background: the re-arm for it runs now, after any download.
    this.scheduleAfterAlarm()
    const trigger = this.linkLostPending ? 'link-lost' : 'visible'
    this.linkLostPending = false
    void this.autoReconnect(trigger)
  }

  private onPageShow(persisted: boolean): void {
    // Back from the back-forward cache: band work is reported again (there is none until a connection starts).
    this.pageGone = false
    this.client.setPageVisible(this.page.visible())
    this.syncWork()
    this.updateHourly()
    // A page restored from the back-forward cache keeps its old answer about Bluetooth.
    this.recheckSupport()
    if (persisted) void this.autoReconnect('pageshow')
  }

  /** The page is going away (or into the back-forward cache): close the link at once without writing, and let go of the band. */
  private onPageHide(): void {
    // Hidden for good (or into the back-forward cache): whatever the band was doing ends with the
    // link below, and an update no longer waits for it.
    this.pageGone = true
    this.syncWork()
    this.clearHourly()
    this.client.setPageVisible(false)
    this.stopAuto()
    this.client.release('page-closing')
    void this.ownership.release()
    void this.log.flush()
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
 * For a component that shows live heart rate: while it is mounted (and `active`) and the page is
 * visible, the band's live heart rate is kept armed. Without one, no keep-alive is sent.
 */
export function useLiveWanted(active = true): void {
  useEffect(() => (active ? band.wantLive() : undefined), [active])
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
