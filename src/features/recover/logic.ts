/**
 * The Recover tab's own arithmetic and wording, kept free of React and of the
 * database so it can be tested: how a night is drawn, what a day's heart rate
 * looks like, how the recovery inputs are laid out, and the short sentences
 * about time and downloads. The health maths itself lives in src/lib/health.
 */
import { deviceZone, localClockText, localDayText, nextWakeInstant, wakeTimeText, wakeWords, type TimeZoneLike } from '@/band/alarmtime'
import { buildBandCheck, newCheckFacts, type BandCheck, type BandCheckRow } from '@/band/check'
import type { BandState } from '@/band/client'
import type { BandOwner } from '@/band/owner'
import type { DownloadNote } from '@/band/store'
import type { SupportHint } from '@/band/transport'
import type { AlarmRepeat, AutoReconnectStatus, AutoSyncStatus, BandAlarmSnapshot, BandAlarmState } from '@/band/useBand'
import { DAY_MS, HOUR_MS, MINUTE_MS, addDays, startOfDayMs } from '@/lib/dates'
import { baselineBefore, baselineStage, typicalRange, type Baseline, type BaselineStage, type NightVitals } from '@/lib/health/baselines'
import { RECOVERY_INTERCEPT, recoveryScore, type RecoveryResult } from '@/lib/health/recovery'
import { HR_MIN_READINGS, LOW_HR_MIN_MINUTES, MOVEMENT_WEIGHTS, RACING_ABOVE_LOW, RHR_RANGE, STILL_THRESHOLD_MG, TURNING_OVER_MAX_MIN, UNKNOWN_FILL_MAX_MIN } from '@/lib/health/sleep'
import { isNum, median, percentile } from '@/lib/health/stats'
import type { HeartZone, ZoneTime } from '@/lib/health/zones'
import type { BandGeneration, DailyHealth, HrMinute, ISODate, SleepSession } from '@/lib/types'
import { clamp, formatNumber } from '@/lib/units'
import { linePath, linearScale, type Point } from '@/ui/charts/scale'

// ---------------------------------------------------------------- time in words

/** How long ago something happened: "just now", "12 min ago", "3 h ago", "yesterday", "4 days ago". Empty when unknown. */
export function formatAgo(at: number | undefined | null, now: number): string {
  if (!isNum(at) || !isNum(now) || at <= 0) return ''
  const min = Math.floor(Math.max(0, now - at) / MINUTE_MS)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** A stretch of time in its two largest units: "3 days, 2 hours", "2 hours, 10 minutes", "12 minutes". */
export function formatSpan(ms: number): string {
  if (!isNum(ms) || ms < MINUTE_MS) return 'less than a minute'
  const totalMin = Math.round(ms / MINUTE_MS)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const minutes = totalMin % 60
  if (days > 0) return hours > 0 ? `${plural(days, 'day')}, ${plural(hours, 'hour')}` : plural(days, 'day')
  if (hours > 0) return minutes > 0 ? `${plural(hours, 'hour')}, ${plural(minutes, 'minute')}` : plural(hours, 'hour')
  return plural(minutes, 'minute')
}

const dayTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const timeOnly = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

/** Two moments as a range: "Fri 14:00 to Sat 09:30", or "Fri 14:00 to 16:30" inside one day. Empty when either is unknown. */
export function formatRange(from: number | null, to: number | null): string {
  if (!isNum(from) || !isNum(to)) return ''
  const a = Math.min(from, to)
  const b = Math.max(from, to)
  const sameDay = startOfDayMs(dateKey(a)) === startOfDayMs(dateKey(b))
  return `${dayTime.format(new Date(a))} to ${(sameDay ? timeOnly : dayTime).format(new Date(b))}`
}

function dateKey(ms: number): ISODate {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 432 -> "7:12", the way the dials print hours. */
export function hoursClock(minutes: number): string {
  const m = isNum(minutes) ? Math.max(0, Math.round(minutes)) : 0
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`
}

/** "about 40 s left", "about 3 min left", "almost done": how long a download still needs. Empty when unknown. */
export function formatEta(seconds: number | null | undefined): string {
  if (!isNum(seconds) || seconds < 0) return ''
  if (seconds < 3) return 'almost done'
  // A no-break space keeps a number with its unit when the line wraps.
  if (seconds < 50) return `about ${Math.max(5, Math.round(seconds / 5) * 5)}\u00a0s left`
  return `about ${Math.max(1, Math.round(seconds / 60))}\u00a0min left`
}

// ---------------------------------------------------------------- the band in words

/** The band's model in plain words. */
export function generationLabel(generation: BandGeneration | undefined): string {
  switch (generation) {
    case 'whoop4':
      return 'WHOOP 4.0 band'
    case 'whoop5':
      return 'WHOOP 5.0 or MG band'
    case 'hrs':
      return 'Heart-rate strap, live heart rate only'
    case 'sim':
      return 'Simulated band, sample data'
    default:
      return 'Unknown model'
  }
}

/** Development only: the support hint named by the `as` query parameter (ios, ios-home, ios-other, ok, desktop, http), or null. */
export function supportOverride(value: string | null | undefined): SupportHint | null {
  switch (value) {
    case 'ok':
      return 'ok'
    case 'ios':
      return 'ios-needs-extension'
    case 'ios-home':
      return 'ios-home-screen'
    case 'ios-other':
      return 'ios-other-browser'
    case 'desktop':
      return 'unsupported-browser'
    case 'http':
      return 'insecure-context'
    default:
      return null
  }
}

/** The part of the sync progress this module reads. */
export interface SyncView {
  running: boolean
  records: number
  from: number | null
  to: number | null
  message: string
  /** How the last download ended, in the band client's words (complete, caught-up, dry-run, cancelled, quiet, no-start, ...). */
  outcome?: string | null
  /**
   * Set while a running download waits before asking the band: 'band-busy' while the band is
   * still in an earlier transfer, 'no-start' before asking again after the band did not start.
   */
  wait?: { reason: string; seconds: number } | null
  /** How long the download waited for the band to finish an earlier transfer, ms. */
  waitedMs?: number
  /** The health recompute after the download stored last night's sleep as finished, where there was none before. */
  nightReady?: boolean
}

export interface SyncSummary {
  tone: 'good' | 'info' | 'warn'
  title: string
  detail?: string
}

const SYNC_TROUBLE = /dropped|damaged|could not save|went quiet|did not send|did not start|stopped accepting/i

/**
 * How the last download ended, for the band screen: one plain headline and,
 * where it helps, the band module's own sentence underneath. Null while a
 * download runs and before the first one.
 */
/** For a caller that has only the sentence: the kind of ending it describes. */
function outcomeOfSentence(message: string): string | null {
  if (message.startsWith('Up to date') || message.startsWith('Downloaded')) return 'complete'
  if (message.startsWith('Trial download')) return 'dry-run'
  return SYNC_TROUBLE.test(message) ? 'quiet' : null
}

export function syncSummary(sync: SyncView, options: { connected?: boolean } = {}): SyncSummary | null {
  if (sync.running || !sync.message) return null
  const records = isNum(sync.records) ? Math.max(0, Math.round(sync.records)) : 0
  const outcome = sync.outcome ?? outcomeOfSentence(sync.message)
  const sentence = (prefix: RegExp) => sync.message.replace(prefix, '').replace(/^./, (c) => c.toUpperCase())
  // Ember reconnected by itself after the link dropped mid-download: the band module's sentence
  // ("... hold the band close and reconnect") no longer fits a connected screen.
  if (options.connected && outcome === 'link-lost') {
    const got = records > 0 ? `${formatNumber(records)} ${records === 1 ? 'record' : 'records'} received before it stopped ${records === 1 ? 'is' : 'are'} saved, and the band keeps the rest.` : 'The band keeps everything it holds.'
    return { tone: 'info', title: 'The download was interrupted.', detail: `${got} Tap Sync again to continue.` }
  }
  switch (outcome) {
    case 'complete':
    case 'caught-up': {
      if (records > 0 && isNum(sync.from) && isNum(sync.to)) {
        const range = formatRange(sync.from, sync.to)
        // Sleep is mentioned only when the recompute reported that this download finished last
        // night: a night shows on the Recover tab only once about half an hour from after waking
        // has synced, so a download can end before there is a new night to show.
        const night = sync.nightReady === true ? " Last night's sleep is ready." : ''
        return {
          tone: 'good',
          title: `Downloaded ${formatSpan(Math.abs(sync.to - sync.from))}.${night}`,
          detail: `${formatNumber(records)} ${records === 1 ? 'record' : 'records'}${range ? `, ${range}` : ''}.${waitedLine(sync.waitedMs)}`,
        }
      }
      return { tone: 'info', title: 'Already up to date.', detail: sentence(/^Up to date:\s*/) }
    }
    case 'dry-run':
      return { tone: 'good', title: 'The trial download worked.', detail: sentence(/^Trial download:\s*/) }
    case 'no-start':
      return { tone: 'warn', title: records > 0 ? 'The download did not finish.' : 'The band did not start sending history.', detail: sync.message }
    case 'cancelled':
    case 'refused':
    case null:
      return { tone: 'info', title: sync.message }
    default:
      return { tone: 'warn', title: 'The download did not finish.', detail: sync.message }
  }
}

/** A download that waited for the band says so (the client's own sentence carries the same words). */
function waitedLine(waitedMs: number | undefined): string {
  if (!isNum(waitedMs) || waitedMs < 500) return ''
  return ` The band was still finishing an earlier transfer, so Ember waited ${Math.round(waitedMs / 1000)}\u00a0s before asking.`
}

/**
 * "1,240 records, Fri 14:00 to Sat 09:30" while a download runs; while it waits before asking
 * the band, what it waits for and for about how long.
 */
export function syncProgressLine(sync: SyncView): string {
  const records = isNum(sync.records) ? Math.max(0, Math.round(sync.records)) : 0
  const wait = sync.running ? sync.wait : null
  if (wait) {
    const seconds = isNum(wait.seconds) && wait.seconds > 0 ? Math.round(wait.seconds) : null
    const line =
      wait.reason === 'no-start'
        ? `The band has not started sending; asking again${seconds !== null ? ` in about ${seconds}\u00a0s` : ' shortly'}`
        : `Waiting for the band to finish an earlier transfer${seconds !== null ? `, about ${seconds}\u00a0s` : ''}`
    return records > 0 ? `${line}; ${formatNumber(records)} ${records === 1 ? 'record' : 'records'} so far` : line
  }
  if (records === 0) return 'Waiting for the first records'
  const range = formatRange(sync.from, sync.to)
  return `${formatNumber(records)} ${records === 1 ? 'record' : 'records'}${range ? `, ${range}` : ''}`
}

/** The headline of a running download: what it is doing right now. */
export function syncHeadline(sync: SyncView): string {
  const wait = sync.running ? sync.wait : null
  if (wait?.reason === 'band-busy') return 'Waiting for the band'
  if (wait?.reason === 'no-start') return 'Asking the band again'
  return 'Downloading'
}

/** The button that ends a running download: nothing to stop before the first record, so Cancel; Stop once history arrives. */
export function syncStopLabel(sync: SyncView): 'Cancel' | 'Stop' {
  return isNum(sync.records) && sync.records > 0 ? 'Stop' : 'Cancel'
}

/** Whether the trial download (Advanced) can start now, and if not, why in a few words. */
export function trialDownload(facts: { state: BandState; mode: string | null; running: boolean }): { enabled: boolean; reason: string | null } {
  if (facts.running || facts.state === 'syncing') return { enabled: false, reason: 'Available once the current download has ended.' }
  if (facts.state !== 'ready') return { enabled: false, reason: 'Connect to your band first.' }
  if (facts.mode === 'listen') return { enabled: false, reason: 'Not available in listen-only mode, which asks the band for nothing.' }
  if (facts.mode !== 'full') return { enabled: false, reason: 'This device sends live heart rate only.' }
  return { enabled: true, reason: null }
}

/**
 * Why the History card has no Sync button: this connection cannot download history. The buttons
 * it names are on the band screen: Disconnect under Advanced while connected, then Reconnect.
 */
export function noHistoryText(mode: string | null): string {
  return mode === 'heart-rate'
    ? 'This device sends live heart rate only. It has no stored history to download.'
    : 'Listen-only mode asks the band for nothing, so history is not downloaded. To sync, open Advanced, tap Disconnect, then tap Reconnect.'
}

/** What the shared or copied diagnostics log holds, in one or two sentences under its buttons. */
export function logPrivacyLine(detailed: boolean): string {
  const lead = "The log holds what the band sent and what Ember did, and the band's name, which contains its serial number."
  return detailed
    ? `${lead} The detailed log is on, so the first history records of each connection appear with their heart-rate readings. Nothing from your profile is included.`
    : `${lead} History appears only as counts and times, without readings, and live heart rate at most once a minute. Nothing from your profile is included.`
}

// ---------------------------------------------------------------- the band screen

/** The band the screen shows: a real band, the built-in simulator, the sample band that comes with demo data, or none. */
export type BandDeviceKind = 'real' | 'simulator' | 'sample'

/** What the band screen is drawn from, as the band controller reports it. */
export interface BandScreenFacts {
  /** This browser can reach a band (support hint 'ok'). */
  supported: boolean
  state: BandState
  /** The controller's sentence, or null; it is held back while Ember reconnects by itself. */
  error: string | null
  device: BandDeviceKind | null
  owner: BandOwner
  otherTabDownloading: boolean
  auto: Pick<AutoReconnectStatus, 'running' | 'reason' | 'message'>
}

/** The band module's own sentences the screen recognises. Passed in, so this module stays free of the database. */
export interface BandTexts {
  /** AUTO_FAILED: an automatic reconnect did not reach the band. */
  autoFailed: string
  /** AUTO_NEEDS_TAP: the browser refused an automatic reconnect because it did not come from a tap. */
  autoNeedsTap: string
  /** HANDED_OVER: another Ember tab took the band from this one. */
  handedOver: string
  /** NOT_ENABLED_HERE: the iPhone extension is there, but Bluetooth is not switched on for this site. */
  notEnabled: string
  /** BAND_STILL_BUSY: the band stayed in a transfer so long that Ember closed the link without greeting it. */
  bandBusy: string
}

/**
 * Where the band's alarm is set when this browser cannot reach the band: one sentence for the
 * alarm card, so the person who looks for the alarm here learns where it is. Null where this
 * browser can reach a band.
 */
export function alarmBlockedReason(hint: SupportHint): string | null {
  switch (hint) {
    case 'ok':
      return null
    case 'ios-home-screen':
      return "The alarm is set from Ember in Safari, because the Home Screen app can't reach the band. Open Ember in Safari, connect, and set it there."
    case 'ios-needs-extension':
      return 'The alarm is set over Bluetooth, which Safari gets from the free beacio extension. Set that up as shown above, connect, then set the alarm.'
    case 'ios-other-browser':
      return 'The alarm is set from Ember in Safari, the only iPhone browser that can reach the band. Open Ember in Safari, connect, and set it there.'
    default:
      return 'The alarm is set over Bluetooth, which this browser cannot use. Open Ember in a browser that can reach the band, connect, and set it there.'
  }
}

/** The band screen's buttons. The band module's sentences name some of them ("tap Reconnect"), so these labels are fixed. */
export const BAND_BUTTONS = {
  reconnect: 'Reconnect',
  reconnectSim: 'Reconnect the simulated band',
  connect: 'Connect',
  useHere: 'Use the band here',
  simulator: 'Try with a simulated band',
  disconnect: 'Disconnect',
} as const

export type BandView = 'connected' | 'reconnecting' | 'connecting' | 'other-tab' | 'not-connected'
export type BandAction = 'reconnect' | 'connect' | 'use-here' | 'simulator' | 'disconnect'

export interface BandButton {
  action: BandAction
  label: string
  /** The one main action, drawn large in the accent colour; the rest are quieter. */
  main: boolean
}

export interface BandProblem {
  tone: 'critical' | 'warn' | 'info'
  title: string
  text: string
  /** Show the things to try in order: a failure, not a calm "tap Reconnect". */
  steps: boolean
}

export interface BandScreenPlan {
  view: BandView
  problem: BandProblem | null
  /** The 'other-tab' view: what the other tab is doing and what Use the band here does. */
  otherTab: { title: string; text: string } | null
  /** A calm sentence about reconnecting by itself, shown with the buttons; null when there is nothing to say. */
  note: string | null
  /** The main one first. */
  buttons: BandButton[]
  /** Show the short "before you connect" checklist. */
  checklist: boolean
}

const TAPPED = /\b[Tt]ap (?:the )?(Use the band here|Reconnect|Connect|Sync again|Sync history|Cancel|Stop)\b/g

/** The buttons a sentence tells the person to tap ("Tap Reconnect", "tap the Connect button"), in order, each once. */
export function tappedButtons(text: string | null | undefined): string[] {
  const names: string[] = []
  if (!text) return names
  for (const match of text.matchAll(TAPPED)) {
    const name = match[1]
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

/** A sentence about another Ember tab having, or taking, the band. */
function fromOtherTab(error: string, texts: BandTexts): boolean {
  return error === texts.handedOver || /^Another Ember tab\b/.test(error)
}

const OTHER_TAB_TITLE = 'Another Ember tab has the band'

/** What the person reads in place of the band module's sentence, and how loud it is. */
function bandProblem(facts: BandScreenFacts, error: string, texts: BandTexts, canReconnect: boolean): BandProblem {
  // Nothing failed but an attempt nobody asked for, or a band still busy with a transfer: a tap on Reconnect is all it takes.
  if (error === texts.autoFailed || error === texts.autoNeedsTap || error === texts.bandBusy) return { tone: 'info', title: 'Not connected', text: error, steps: false }
  // Here no other tab has the band any more (that is the 'other-tab' view): the sentence is out of date.
  if (fromOtherTab(error, texts)) {
    return { tone: 'info', title: 'Not connected', text: `Another Ember tab had the band. Tap ${canReconnect ? BAND_BUTTONS.reconnect : BAND_BUTTONS.connect} to use it here.`, steps: false }
  }
  if (error === texts.notEnabled) return { tone: 'warn', title: 'Bluetooth is not switched on for this site', text: error, steps: false }
  if (facts.state === 'error') return { tone: 'critical', title: 'The band did not finish connecting', text: error, steps: true }
  if (error.startsWith('The connection to the band was lost')) {
    // Ember did not try to reconnect by itself because its attempts for these 10 minutes are used
    // up: nothing points at a fault yet, and a tap on Reconnect is all it takes.
    if (facts.auto.reason === 'attempts-used') return { tone: 'info', title: 'The connection was lost', text: error, steps: false }
    return { tone: 'warn', title: 'The connection was lost', text: error, steps: true }
  }
  return { tone: 'warn', title: 'Not connected', text: error, steps: true }
}

/** Why Ember does not reconnect to a real band by itself, when that changes what to tap. */
function autoNote(facts: BandScreenFacts): string | null {
  if (facts.device !== 'real' || !facts.supported) return null
  switch (facts.auto.reason) {
    case 'off':
      return 'Automatic reconnect is off for this band until you connect to it by hand.'
    case 'no-getDevices':
      // The band module's own sentence says "Tap Reconnect", which after a reload fails the same way.
      return 'This browser cannot find the band again by itself after the page is reloaded. Tap Connect and choose it from the list.'
    case 'not-granted':
      return 'This browser no longer lists the band as allowed for Ember, so it cannot reconnect by itself. Tap Connect and choose the band.'
    case 'needs-tap':
    case 'attempts-used':
      return facts.auto.message
    case 'other-tab':
      return 'This tab gave the band to another Ember tab, so it does not reconnect by itself. Tap Reconnect to use the band here.'
    default:
      return null
  }
}

/**
 * What the band screen shows, from what the controller reports: which view, the problem to
 * explain, and the buttons, main one first. Every button a shown sentence names is on the
 * screen, and nothing contradicts anything else: while Ember reconnects by itself there is no
 * Reconnect button, and while another tab has the band neither Connect nor Reconnect is the main
 * action.
 */
export function planBandScreen(facts: BandScreenFacts, texts: BandTexts): BandScreenPlan {
  const plan: BandScreenPlan = { view: 'not-connected', problem: null, otherTab: null, note: null, buttons: [], checklist: false }
  const { state, error } = facts
  if (state === 'ready' || state === 'syncing') return { ...plan, view: 'connected' }
  if (facts.auto.running) return { ...plan, view: 'reconnecting' }
  if (state === 'requesting' || state === 'connecting' || state === 'handshaking') return { ...plan, view: 'connecting' }

  if (facts.owner === 'other-tab' && facts.supported) {
    const otherTab = {
      title: OTHER_TAB_TITLE,
      text: facts.otherTabDownloading
        ? 'That tab is downloading history from the band. If you tap Use the band here, that download stops; everything it received so far is kept, and the band keeps the rest for the next sync.'
        : 'Only one Ember tab can use the band at a time. Switch to that tab, or tap Use the band here to move the band to this tab.',
    }
    // The card says what matters here. Only a sentence that asks for the device chooser is added
    // (Use the band here could not reach the band without it), with the button it names.
    const named = tappedButtons(error)
    const problem: BandProblem | null =
      error !== null && !fromOtherTab(error, texts) && named.includes(BAND_BUTTONS.connect) && !named.includes(BAND_BUTTONS.reconnect)
        ? { tone: 'info', title: 'Not connected', text: error, steps: false }
        : null
    const buttons: BandButton[] = [{ action: 'use-here', label: BAND_BUTTONS.useHere, main: true }]
    if (problem) buttons.push({ action: 'connect', label: BAND_BUTTONS.connect, main: false })
    return { ...plan, view: 'other-tab', otherTab, problem, buttons }
  }

  const real = facts.device === 'real'
  // Reconnect is known to fail here: after a reload this browser can only find the band through the chooser.
  const chooserOnly = real && (facts.auto.reason === 'no-getDevices' || facts.auto.reason === 'not-granted')
  const reconnectLabel = facts.device === 'simulator' ? BAND_BUTTONS.reconnectSim : real && facts.supported && !chooserOnly ? BAND_BUTTONS.reconnect : null
  let problem = error !== null ? bandProblem(facts, error, texts, reconnectLabel !== null) : null
  let note = problem === null ? autoNote(facts) : null
  const named = [...tappedButtons(problem?.text), ...tappedButtons(note)]
  const connectFirst = facts.supported && named.includes(BAND_BUTTONS.connect) && !named.includes(BAND_BUTTONS.reconnect)

  const buttons: BandButton[] = []
  const connect: BandButton | null = facts.supported ? { action: 'connect', label: BAND_BUTTONS.connect, main: connectFirst || reconnectLabel === null } : null
  const reconnect: BandButton | null = reconnectLabel ? { action: 'reconnect', label: reconnectLabel, main: !connectFirst } : null
  if (connect?.main) buttons.push(connect)
  if (reconnect) buttons.push(reconnect)
  if (connect && !connect.main) buttons.push(connect)
  if (facts.device !== 'simulator') buttons.push({ action: 'simulator', label: BAND_BUTTONS.simulator, main: false })
  if (state === 'error') buttons.push({ action: 'disconnect', label: BAND_BUTTONS.disconnect, main: false })

  // "Tap Reconnect" names the button as the screen labels it, or Connect where there is no Reconnect.
  const asShown = (text: string): string =>
    text.replace(/\b([Tt]ap) Reconnect\b/g, (whole, tap: string) => (reconnectLabel ? `${tap} ${reconnectLabel}` : connect ? `${tap} ${BAND_BUTTONS.connect}` : whole))
  if (problem) problem = { ...problem, text: asShown(problem.text) }
  if (note) note = asShown(note)

  return { ...plan, problem, note, buttons, checklist: facts.supported && !problem?.steps }
}

/**
 * The card shown while a connection is being opened: by hand (the chooser, then the link) or by
 * Ember itself. `waitSeconds`: while the greeting waits for the band to finish an earlier
 * transfer, about how many seconds are left (the band client's handshakeWait).
 */
export function connectingText(state: BandState, automatic: boolean, waitSeconds?: number | null): { title: string; detail: string } | null {
  const waiting = state === 'handshaking' && isNum(waitSeconds) && waitSeconds > 0 ? `Waiting for the band to finish an earlier transfer, about ${Math.round(waitSeconds)}\u00a0s.` : null
  if (automatic) {
    const detail =
      state === 'connecting'
        ? 'Opening the connection. This can take up to 20 seconds.'
        : state === 'handshaking'
          ? (waiting ?? 'Greeting the band. A few seconds.')
          : 'Looking for your band. Keep it close to this device.'
    return { title: 'Reconnecting to your band', detail }
  }
  switch (state) {
    case 'requesting':
      return { title: 'Choose your band in the list', detail: 'The browser is showing nearby devices. If your band is missing, close the official WHOOP app and hold the band close.' }
    case 'connecting':
      return { title: 'Opening the connection', detail: 'This can take up to 20 seconds. Keep the band close.' }
    case 'handshaking':
      return { title: 'Greeting the band', detail: waiting ?? 'A few seconds, sometimes up to 20 when the band is slow to answer.' }
    default:
      return null
  }
}

/** The line under the band's name on the Recover tab. `ago` is formatAgo of the last sync, empty when never. */
export function bandStatusLine(facts: { state: BandState; reconnecting: boolean; otherTab: boolean; ago: string }): string {
  const { state, ago } = facts
  if (state === 'ready' || state === 'syncing') return ago ? `Connected, synced ${ago}` : 'Connected, not synced yet'
  if (facts.reconnecting) return 'Reconnecting'
  if (state === 'requesting' || state === 'connecting' || state === 'handshaking') return 'Connecting'
  if (facts.otherTab) return 'In use in another Ember tab'
  return ago ? `Synced ${ago}` : 'Not synced yet'
}

// ---------------------------------------------------------------- the band's alarm (WHOOP 5.0)

/** The band module's sentence this module needs. Passed in, so this module stays free of the database. */
export interface AlarmTexts {
  /** ALARM_NEEDS_CONNECTION: why the alarm cannot be set while the band is not connected. */
  needsConnection: string
}

/** The test buzz's limits, which the band module checks as well (BUZZ_MIN_BATTERY, BUZZ_ALARM_GAP_MS). */
export interface BuzzLimits {
  minBattery: number
  alarmGapMs: number
}

/** The alarm card's buttons. 'Set again' is Change with nothing changed: it sends the same alarm again. */
export const ALARM_BUTTONS = { set: 'Set alarm', change: 'Change', again: 'Set again', off: 'Turn off', buzz: 'Test buzz' } as const

/** What the "Every day" switch does, under it. */
export const ALARM_EVERY_DAY =
  'Ember sets the next alarm whenever it connects to the band, for example at the morning download. The official WHOOP app may clear it if it connects.'

/** After the hint about the official WHOOP app, while the primary button reads Set again. */
export const ALARM_SET_AGAIN_HINT = `If you've opened it since, tap ${ALARM_BUTTONS.again}.`

/** A tap's answer stays on the alarm card this long, and never past midnight, so its "tomorrow" stays true. */
export const ALARM_RESULT_MS = 10 * MINUTE_MS

/** What the alarm card is drawn from, as the band controller reports it. */
export interface AlarmFacts {
  alarm: Pick<BandAlarmSnapshot, 'supported' | 'reason' | 'asked' | 'band' | 'busy' | 'last' | 'lastRan' | 'notice'>
  /** The band screen's view (planBandScreen). */
  view: BandView
  mode: string | null
  /** A download runs or waits for the band, or Ember is about to start one by itself. */
  downloading: boolean
  /** The band's battery on this connection, percent, or null when not read. */
  battery: number | null
  now: number
  /** The phone's own time zone unless given. */
  zone?: TimeZoneLike
}

/** A sentence and how loud it is. */
export interface AlarmLine {
  tone: 'good' | 'info' | 'warn'
  text: string
}

/** What the band reported, in sentences to show as they are: the first one bold when `title` is set. */
export interface AlarmStatus {
  tone: 'info' | 'warn'
  title: string | null
  lines: string[]
}

export interface AlarmCardView {
  /** False for a band without an alarm Ember can use, and before Ember knows the band: only `reason` is shown. */
  usable: boolean
  reason: string | null
  /** What the band reported about the alarm Ember sent it, as of now; null when there is nothing to report. */
  status: AlarmStatus | null
  /** The band accepted an alarm that is still ahead: the hint about the official WHOOP app goes with it. */
  armedAhead: boolean
  /** The band's own report that its alarm ran (event 57), within the last day. */
  ran: string | null
  /** The automatic daily re-arm failed on this connection. */
  notice: string | null
  /** What the person asked for, while it is on: "6:30 AM, every day". Apart from what the band reported. While it is on, the Every day switch shows and changes its repeat. */
  asked: string | null
  /** Why Set alarm, Change and Turn off cannot be used now; null when they can. */
  disabled: string | null
  /** The band module's answer to the last tap on Set alarm, Change or Turn off, when the status does not already say it. */
  result: AlarmLine | null
  /** 'Set alarm', or 'Change' while the band holds an alarm Ember set that is still ahead (alarmForm labels it Set again when nothing changed). */
  primary: string
  /** Show Turn off: an alarm is on, or the band may hold one Ember set that is still ahead. */
  turnOff: boolean
  /** Why Test buzz cannot be used now; null when it can. */
  buzzDisabled: string | null
  /** The band module's answer to the last tap on Test buzz. */
  buzzResult: AlarmLine | null
}

/** States in which the band holds, or may hold, the alarm Ember sent it. */
const MAY_HOLD: ReadonlySet<BandAlarmState> = new Set<BandAlarmState>(['confirmed', 'accepted', 'unknown', 'not-confirmed'])

/** The local calendar day of an instant in `zone`, as a day number. */
function zoneDay(ms: number, zone: TimeZoneLike): number {
  return Math.floor((ms + zone.offsetMinutes(ms) * MINUTE_MS) / DAY_MS)
}

/**
 * "6:30 AM tomorrow", "6:30 AM today", "6:30 AM yesterday" or "6:30 AM on Tue, Dec 15": when an
 * alarm is or was due, as the band module's alarm sentences write it. Times and days are written
 * the way this device writes them (12-hour with AM and PM in the United States).
 */
export function alarmWhen(at: number, now: number, zone: TimeZoneLike = deviceZone): string {
  const clock = localClockText(at, zone)
  switch (zoneDay(at, zone) - zoneDay(now, zone)) {
    case 0:
      return `${clock} today`
    case 1:
      return `${clock} tomorrow`
    case 2:
      return `${clock} the day after tomorrow`
    case -1:
      return `${clock} yesterday`
    default:
      return `${clock} on ${localDayText(at, zone)}`
  }
}

/** What the person asked for: "6:30 AM, every day" or "6:30 AM, once". */
export function alarmAsked(asked: { time: string; repeat: AlarmRepeat }): string {
  return `${wakeTimeText(asked.time)}, ${asked.repeat === 'daily' ? 'every day' : 'once'}`
}

/**
 * Whether the alarm Ember sent the band is still to come: its time is ahead of `now`, and the band
 * has not reported that it ran. The band's own report ends the wait even where this device's
 * clock, or the time the screen last read from it, is a little behind the band's.
 */
function alarmAhead(alarm: Pick<BandAlarmSnapshot, 'band' | 'lastRan'>, now: number): boolean {
  const { wakeAt } = alarm.band
  if (wakeAt === null || wakeAt <= now) return false
  return !(alarm.lastRan !== null && alarm.lastRan.at >= wakeAt)
}

/**
 * The band's connection as the alarm status needs it: whether the band is connected in this tab
 * so that Ember can send it the next daily alarm, and whether a download runs or is about to start.
 */
export interface AlarmLink {
  connected: boolean
  downloading: boolean
}

/**
 * When Ember sets the next alarm of a daily alarm whose time has passed: when it connects; on a
 * connection that lasts, when this download ends, or a few minutes after the alarm time (the
 * controller waits 10 minutes); after a renewal that failed on this connection (the notice), at
 * the next connection.
 */
function nextDailyLine(link: AlarmLink, notice: string | null | undefined): string {
  if (!link.connected) return 'Ember sets the next one when it connects to the band.'
  if (notice) return 'Ember tries again when it next connects to the band.'
  if (link.downloading) return 'Ember sets the next one when this download ends.'
  return 'Ember sets the next one in a few minutes.'
}

/**
 * What the band reported about the alarm Ember sent it, as of `now`, never stronger than its
 * answer (PROTOCOL.md 3.11). An alarm time that has passed is said to have passed, and nothing
 * more: only the band's own report (lastRan) says that the alarm ran. `link` says when Ember sets
 * the next one of a daily alarm (not connected, unless given).
 */
export function alarmStatus(
  alarm: Pick<BandAlarmSnapshot, 'asked' | 'band' | 'lastRan'> & Partial<Pick<BandAlarmSnapshot, 'notice'>>,
  now: number,
  zone: TimeZoneLike = deviceZone,
  link: AlarmLink = { connected: false, downloading: false },
): AlarmStatus | null {
  const { state, wakeAt } = alarm.band
  const ahead = alarmAhead(alarm, now)
  const when = wakeAt !== null ? alarmWhen(wakeAt, now, zone) : null
  const daily = alarm.asked?.enabled === true && alarm.asked.repeat === 'daily'
  const passed = (): AlarmStatus | null =>
    when === null ? null : { tone: 'info', title: `The alarm time Ember sent the band, ${when}, has passed.`, lines: daily ? [nextDailyLine(link, alarm.notice)] : [] }
  switch (state) {
    case 'confirmed':
    case 'accepted':
      if (!ahead || when === null) return passed()
      return {
        tone: 'info',
        title: `The band accepted an alarm for ${when}.`,
        lines: [state === 'confirmed' ? 'Ember read it back, and the band reported the same time.' : "Ember couldn't read the alarm back."],
      }
    case 'unknown':
      if (!ahead || when === null) return passed()
      return { tone: 'warn', title: `The band didn't answer, so Ember can't tell whether the alarm for ${when} was set.`, lines: ['Keep a phone alarm, and set the alarm again while the band is connected.'] }
    case 'refused':
      return {
        tone: ahead ? 'warn' : 'info',
        title: when === null ? "The band didn't take the alarm." : `The band didn't take the alarm for ${when}.`,
        lines: daily ? ['Ember tries again when it next connects to the band.'] : [],
      }
    case 'cleared':
      return { tone: 'info', title: 'The band cleared its alarm.', lines: [] }
    case 'not-confirmed':
      if (!ahead || when === null) return null
      return { tone: 'warn', title: `The band didn't confirm that it cleared the alarm, so it may still go off at ${when}.`, lines: [`Keep the band connected and tap ${ALARM_BUTTONS.off} again.`] }
    default:
      return null
  }
}

/**
 * How to connect again while the band is connected: the screen then has no Reconnect button, only
 * Disconnect under Advanced, and after it the button that connects again (Reconnect, or Connect
 * where this browser can only find the band through its chooser), so that step names no button.
 */
const RECONNECT_WHILE_CONNECTED = `open Advanced, tap ${BAND_BUTTONS.disconnect}, and connect again`

/** Why the alarm card's buttons cannot be used now. */
type AlarmBlock = 'other-tab' | 'connecting' | 'not-connected' | 'listen' | 'heart-rate' | 'downloading' | 'busy'

function alarmBlock(facts: AlarmFacts): AlarmBlock | null {
  switch (facts.view) {
    case 'other-tab':
      return 'other-tab'
    case 'connecting':
    case 'reconnecting':
      return 'connecting'
    case 'not-connected':
      return 'not-connected'
    case 'connected':
      break
  }
  if (facts.mode === 'listen') return 'listen'
  if (facts.mode !== 'full') return 'heart-rate'
  if (facts.downloading) return 'downloading'
  if (facts.alarm.busy) return 'busy'
  return null
}

/** The reason in words, for the alarm buttons or (shorter, after the alarm's) for Test buzz. */
function blockWords(block: AlarmBlock, texts: AlarmTexts, buzz: boolean): string {
  switch (block) {
    case 'other-tab':
      return buzz ? 'Another Ember tab has the band.' : `Another Ember tab has the band. Use the alarm in that tab, or tap ${BAND_BUTTONS.useHere}.`
    case 'connecting':
      return 'Wait for the band to finish connecting.'
    case 'not-connected':
      return buzz ? 'Connect to the band to test its buzz.' : texts.needsConnection
    case 'listen':
      return buzz ? 'Listen-only mode sends the band nothing.' : `Listen-only mode sends the band nothing. To use the alarm, ${RECONNECT_WHILE_CONNECTED}.`
    case 'heart-rate':
      return buzz
        ? 'This connection gives live heart rate only.'
        : `This connection gives live heart rate only, so Ember sends the band nothing. To use the alarm, ${RECONNECT_WHILE_CONNECTED}.`
    case 'downloading':
      return 'Wait for the download to finish.'
    case 'busy':
      return 'Ember is waiting for the band to answer.'
  }
}

/**
 * The alarm card, from what the controller reports: the band's report apart from what the person
 * asked for, which buttons to offer, and why they cannot be used now. The band module's own
 * sentences are shown as they are; which one depends on the outcome, never on its words.
 */
export function alarmCard(facts: AlarmFacts, texts: AlarmTexts, limits: BuzzLimits): AlarmCardView {
  const zone = facts.zone ?? deviceZone
  const { alarm, now } = facts
  const view: AlarmCardView = {
    usable: false,
    reason: null,
    status: null,
    armedAhead: false,
    ran: null,
    notice: null,
    asked: null,
    disabled: null,
    result: null,
    primary: ALARM_BUTTONS.set,
    turnOff: false,
    buzzDisabled: null,
    buzzResult: null,
  }
  if (alarm.supported !== 'yes') return { ...view, reason: alarm.reason ?? texts.needsConnection }

  const { state, wakeAt } = alarm.band
  const ahead = alarmAhead(alarm, now)
  const armedAhead = (state === 'confirmed' || state === 'accepted') && ahead
  // Ember can send the band the next daily alarm only over a connection in this tab that sends commands.
  const link: AlarmLink = { connected: facts.view === 'connected' && facts.mode === 'full', downloading: facts.downloading }
  let status = alarmStatus(alarm, now, zone, link)
  let result: AlarmLine | null = null
  let buzzResult: AlarmLine | null = null
  const last = alarm.last && Math.abs(now - alarm.last.at) < ALARM_RESULT_MS && zoneDay(alarm.last.at, zone) === zoneDay(now, zone) ? alarm.last : null
  if (last?.action === 'buzz') {
    buzzResult = { tone: last.outcome === 'played' ? 'good' : last.outcome === 'sent' ? 'warn' : 'info', text: last.message }
  } else if (last?.action === 'set' || last?.action === 'clear') {
    // What the band answered replaces the status while it says more than the status would; an
    // alarm the band took is in the status already; a tap that sent nothing leaves the status as it was.
    const changed = last.action === 'set' ? last.outcome === 'unknown' || last.outcome === 'refused' : last.outcome === 'cleared' || last.outcome === 'not-confirmed'
    const taken = last.action === 'set' && (last.outcome === 'confirmed' || last.outcome === 'accepted')
    if (changed && (ahead || last.outcome === 'cleared')) status = { tone: last.outcome === 'cleared' ? 'info' : 'warn', title: null, lines: [last.message] }
    else if (!changed && !taken) result = { tone: 'info', text: last.message }
  }

  const block = alarmBlock(facts)
  let buzzDisabled = block ? blockWords(block, texts, true) : null
  if (buzzDisabled === null) {
    if (facts.battery === null) buzzDisabled = "Ember hasn't read the band's battery on this connection, so it won't buzz the band."
    else if (facts.battery < limits.minBattery) buzzDisabled = `The band's battery is below ${limits.minBattery} %, so Ember won't buzz it. Charge the band first.`
    else if (wakeAt !== null && MAY_HOLD.has(state) && Math.abs(wakeAt - now) <= limits.alarmGapMs) {
      buzzDisabled = `It is within ${Math.round(limits.alarmGapMs / MINUTE_MS)} minutes of the band's alarm time, so Ember won't buzz the band now.`
    }
  }
  const asked = alarm.asked?.enabled ? alarm.asked : null
  return {
    usable: true,
    reason: null,
    status,
    armedAhead,
    ran: alarm.lastRan && now - alarm.lastRan.at < DAY_MS ? alarm.lastRan.message : null,
    notice: alarm.notice,
    asked: asked ? alarmAsked(asked) : null,
    disabled: block ? blockWords(block, texts, false) : null,
    result,
    primary: armedAhead && asked ? ALARM_BUTTONS.change : ALARM_BUTTONS.set,
    turnOff: asked !== null || (MAY_HOLD.has(state) && ahead),
    buzzDisabled,
    buzzResult,
  }
}

/**
 * The wake-time field: the hint under it ("For 6:30 AM tomorrow."), whether the time can be set,
 * whether Change has nothing to change (the same time and repeat the band already took), and the
 * primary button's label. With nothing changed, Change reads Set again and stays usable: one tap
 * sends the same alarm again under the same rules (after the official WHOOP app may have cleared
 * it, for example). Ember never sends it again by itself for that.
 */
export function alarmForm(
  input: { time: string; daily: boolean },
  card: Pick<AlarmCardView, 'primary'>,
  asked: BandAlarmSnapshot['asked'],
  now: number,
  zone: TimeZoneLike = deviceZone,
): { valid: boolean; hint: string; unchanged: boolean; label: string } {
  const instant = nextWakeInstant(input.time, now, zone)
  if (instant === null) return { valid: false, hint: `Choose a wake time, like ${wakeTimeText('06:30')}.`, unchanged: false, label: card.primary }
  const unchanged = card.primary === ALARM_BUTTONS.change && asked !== null && asked.time === input.time && (asked.repeat === 'daily') === input.daily
  return { valid: true, hint: `For ${wakeWords(instant, now, zone)}.`, unchanged, label: unchanged ? ALARM_BUTTONS.again : card.primary }
}

/**
 * Whether the accepted alarm's banner ends with ALARM_SET_AGAIN_HINT: only while the band holds
 * an alarm Ember set that is still ahead, the primary button reads Set again, and it can be tapped
 * now (not during a download, not without the band, not in a tab that does not have it).
 */
export function setAgainHint(card: Pick<AlarmCardView, 'armedAhead' | 'disabled'>, form: { label: string }): boolean {
  return card.armedAhead && card.disabled === null && form.label === ALARM_BUTTONS.again
}

// ---------------------------------------------------------------- automatic download

/** The automatic-download switch's title, which is also its accessible name. */
export const AUTO_DOWNLOAD_TITLE = 'Download new history automatically'
/** When it downloads, and what it does not do, under it. */
export const AUTO_DOWNLOAD_NOTE =
  'When Ember connects, and every hour while the band stays connected and Ember is open in front. It starts only after a download you started yourself has completed.'

/** The line under the note: a download Ember is running by itself, or why none started on the connection. Null when there is nothing to add. */
export function autoDownloadLine(status: Pick<AutoSyncStatus, 'enabled' | 'running' | 'skipped' | 'message'>, connected: boolean): string | null {
  if (status.running) return 'Ember is downloading by itself now.'
  if (!status.enabled || status.skipped === null || status.skipped === 'off' || !status.message) return null
  // The first download the person started has finished since the band connected: what comes next, as it is.
  if (status.skipped === 'first-finished') return status.message
  return `${connected ? 'Not started on this connection.' : 'Not started on the last connection.'} ${status.message}`
}

// ---------------------------------------------------------------- the band check

export interface BandCheckView {
  /** When the check was made: "Checked when Ember connected, at 2:05 PM." */
  heading: string
  running: boolean
  /** The band module's rows, with what depends on the time said for now rather than for when the check was made. */
  rows: BandCheckRow[]
  /** Rows that say something is wrong. */
  warnings: number
}

/** Endings after which the band holds next to nothing that is not downloaded. */
const DOWNLOADED_ALL: ReadonlySet<string> = new Set(['complete', 'caught-up'])

/**
 * "2:05 PM" today, "yesterday at 2:05 PM", or "Tue, Dec 17 at 2:05 PM" (as this device writes times
 * and days); `lead` makes them "at 2:05 PM" and "on Tue, Dec 17 at 2:05 PM".
 */
function timeWords(at: number, now: number, zone: TimeZoneLike, lead = false): string {
  const clock = localClockText(at, zone)
  const days = zoneDay(at, zone) - zoneDay(now, zone)
  if (days === 0) return lead ? `at ${clock}` : clock
  if (days === -1) return `yesterday at ${clock}`
  return `${lead ? 'on ' : ''}${localDayText(at, zone)} at ${clock}`
}

/**
 * The band check as the band screen shows it. The rows are the band module's, made when Ember
 * connected; the ones that depend on the time or on the connection are said again for `now`, so
 * nothing goes stale or contradicts the rest of the screen: when the clock was set as a time of
 * day, the newest recording as a time of day, the last download from the device record, what
 * waits to be downloaded once a later download has fetched it, live heart rate as something that
 * happened while connected once the band is not connected, and how to connect again while it still is.
 */
export function bandCheckView(
  check: BandCheck,
  facts: { now: number; connected: boolean; lastDownload: DownloadNote | null; lastSyncAt?: number | null; zone?: TimeZoneLike },
): BandCheckView {
  const zone = facts.zone ?? deviceZone
  const { now, connected } = facts
  const last = facts.lastDownload ?? check.lastDownload
  // A record an earlier version of Ember wrote has only when the last sync ended (lastSyncAt), not how.
  const lastSync = facts.lastSyncAt ?? check.lastSyncAt
  const lastRow = buildBandCheck(newCheckFacts(check.at, 'whoop5', last, lastSync), now, false).rows.find((row) => row.key === 'lastDownload') ?? null
  const after = last !== null && last.at > check.at ? last : null
  // Ember sets the clock while it greets the band, within seconds of the check's start.
  const setAt = timeWords(check.at, now, zone, true)
  const rows = check.rows.map((row): BandCheckRow => {
    switch (row.key) {
      case 'clock':
        if (check.clock.state !== 'set') return row
        return check.clock.stopped
          ? { ...row, value: `Had stopped; set ${setAt}`, meaning: `The band's clock had stopped, which usually means it was not recording until Ember set the clock ${setAt}.` }
          : { ...row, value: `Was off; set ${setAt}` }
      case 'commands':
        if (check.commands !== 'no-reply' || !connected) return row
        return { ...row, meaning: `The band connected but did not answer. Hold it close to this device, ${RECONNECT_WHILE_CONNECTED}.` }
      case 'liveHeartRate':
        if (connected || check.running) return row
        if (check.live === 'arriving') return { ...row, value: 'Arrived while connected' }
        if (check.live === 'silent') return { ...row, value: 'None arrived while connected' }
        return row
      case 'recording': {
        // The newest recording as a time of day, the way the heading gives the check's time.
        const newest = check.recording.newestAt
        if (newest === null) return row
        if (check.recording.recent === true) return { ...row, value: `Yes, newest data from ${timeWords(newest, now, zone)}` }
        if (check.recording.recent === false) return { ...row, value: `Nothing new since ${timeWords(newest, now, zone)}` }
        return row
      }
      case 'waiting':
        if (after && DOWNLOADED_ALL.has(after.outcome)) return { ...row, value: 'Nothing, as of the last download', status: 'ok', meaning: null }
        if (after && after.outcome !== 'dry-run') return { ...row, value: 'Not known since the last download', status: 'unknown', meaning: null }
        return row
      case 'lastDownload':
        return lastRow ?? row
      default:
        return row
    }
  })
  const when = timeWords(check.at, now, zone, true)
  const heading = check.running ? 'Checking the band now.' : facts.connected ? `Checked when Ember connected, ${when}.` : `Checked the last time Ember connected, ${when}.`
  return { heading, running: check.running, rows, warnings: rows.filter((row) => row.status === 'warn').length }
}

// ---------------------------------------------------------------- a night

export interface NightSpan {
  start: number
  end: number
  state: 'asleep' | 'awake'
}

export interface NightTimeline {
  spans: NightSpan[]
  /** Share of the night's minutes that have movement data, 0..1. */
  coverage: number
}

type MinuteState = 'asleep' | 'awake' | 'unknown'

/**
 * Asleep and awake stretches between a sleep's start and end, for the night's
 * timeline. It repeats the minute classification of the sleep detector
 * (src/lib/health/sleep.ts steps 1 to 4: weighted movement score under 20 mg,
 * not while the heart rate runs 30 bpm over the night's low, gaps of up to 10
 * minutes filled, stirrings of up to 2 minutes ignored) over the stored
 * session's window, so it can differ by a minute or two from the totals the
 * detector stored. Null when under half of the night has movement data: a
 * night found from heart rate alone, or one whose minute rows are gone.
 */
export function nightTimeline(minutes: readonly HrMinute[], session: Pick<SleepSession, 'start' | 'end'>): NightTimeline | null {
  if (!isNum(session.start) || !isNum(session.end) || session.end <= session.start) return null
  const size = Math.min(24 * 60, Math.round((session.end - session.start) / MINUTE_MS))
  if (size < 10) return null
  const mv: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  const hr: (number | undefined)[] = new Array<number | undefined>(size).fill(undefined)
  let known = 0
  for (const row of minutes) {
    if (!isNum(row.t)) continue
    const i = Math.floor((row.t - session.start) / MINUTE_MS)
    if (i < 0 || i >= size) continue
    const worn = isNum(row.n) && row.n > 0
    if (worn && isNum(row.motion) && row.motion >= 0) {
      if (mv[i] === undefined) known += 1
      mv[i] = row.motion
    }
    if (worn && row.n >= HR_MIN_READINGS && isNum(row.hr) && row.hr > 0) hr[i] = row.hr
  }
  const coverage = known / size
  if (coverage < 0.5) return null

  const stillHr: number[] = []
  for (let i = 0; i < size; i++) {
    const m = mv[i]
    const h = hr[i]
    if (m !== undefined && m < STILL_THRESHOLD_MG && h !== undefined) stillHr.push(h)
  }
  const low = stillHr.length >= LOW_HR_MIN_MINUTES ? percentile(stillHr, 5) : undefined

  const states: MinuteState[] = new Array<MinuteState>(size).fill('unknown')
  for (let m = 0; m < size; m++) {
    if (mv[m] === undefined) continue
    let num = 0
    let den = 0
    for (let k = 0; k < MOVEMENT_WEIGHTS.length; k++) {
      const v = mv[m - 4 + k]
      const w = MOVEMENT_WEIGHTS[k] ?? 0
      if (v !== undefined) {
        num += w * v
        den += w
      }
    }
    const score = den > 0 ? num / den : Infinity
    let racing = false
    if (low !== undefined) {
      const near: number[] = []
      for (let j = m - 2; j <= m + 2; j++) {
        const h = hr[j]
        if (h !== undefined) near.push(h)
      }
      const mid = median(near)
      racing = mid !== undefined && mid > low + RACING_ABOVE_LOW
    }
    states[m] = score < STILL_THRESHOLD_MG && !racing ? 'asleep' : 'awake'
  }

  const smooth = (from: MinuteState, maxLen: number, needSame: boolean) => {
    const runs = runsOf(states)
    for (let i = 1; i < runs.length - 1; i++) {
      const run = runs[i]
      const before = runs[i - 1]
      const after = runs[i + 1]
      if (!run || !before || !after || run.state !== from || run.len > maxLen) continue
      if (needSame ? before.state !== 'unknown' && before.state === after.state : before.state === 'asleep' && after.state === 'asleep') {
        for (let j = run.start; j < run.start + run.len; j++) states[j] = before.state
      }
    }
  }
  smooth('unknown', UNKNOWN_FILL_MAX_MIN, true)
  smooth('awake', TURNING_OVER_MAX_MIN, false)

  const spans: NightSpan[] = []
  for (const run of runsOf(states)) {
    if (run.state === 'unknown') continue
    spans.push({ start: session.start + run.start * MINUTE_MS, end: session.start + (run.start + run.len) * MINUTE_MS, state: run.state })
  }
  return { spans, coverage: Math.round(coverage * 1000) / 1000 }
}

function runsOf(states: readonly MinuteState[]): { state: MinuteState; start: number; len: number }[] {
  const runs: { state: MinuteState; start: number; len: number }[] = []
  states.forEach((state, i) => {
    const last = runs[runs.length - 1]
    if (last && last.state === state) last.len += 1
    else runs.push({ state, start: i, len: 1 })
  })
  return runs
}

/**
 * The night's lowest heart rate: the lowest 5-minute average between two
 * moments, the same rule the sleep detector uses for its `lowestHr` (openvitals
 * metrics.py: at least 200 readings in the window; whole bpm; 30 to 100 bpm).
 * Undefined when no window qualifies.
 */
export function lowestSustainedHr(minutes: readonly HrMinute[], start: number, end: number): number | undefined {
  if (!isNum(start) || !isNum(end) || end <= start) return undefined
  const size = Math.min(24 * 60, Math.round((end - start) / MINUTE_MS))
  const rows: (HrMinute | undefined)[] = new Array<HrMinute | undefined>(size).fill(undefined)
  for (const row of minutes) {
    if (!isNum(row.t)) continue
    const i = Math.floor((row.t - start) / MINUTE_MS)
    if (i >= 0 && i < size) rows[i] = row
  }
  let lowest = Infinity
  for (let i = 0; i + 5 <= size; i++) {
    const first = rows[i]
    const last = rows[i + 4]
    if (!first || !last || !(first.n > 0) || !(last.n > 0)) continue
    let sum = 0
    let n = 0
    for (let j = i; j < i + 5; j++) {
      const row = rows[j]
      if (!row || !isNum(row.n) || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
      const seconds = Math.min(row.n, 60)
      sum += row.hr * seconds
      n += seconds
    }
    if (n >= 200) lowest = Math.min(lowest, sum / n)
  }
  return Number.isFinite(lowest) && lowest >= RHR_RANGE[0] && lowest <= RHR_RANGE[1] ? Math.round(lowest) : undefined
}

// ---------------------------------------------------------------- a day of heart rate

export interface DayHeart {
  /** One point per bucket across the whole calendar day; y is null where the band gave no reading. */
  points: { x: number; y: number | null }[]
  /** Mean over the readings, highest and lowest minute peaks; undefined without readings. */
  average?: number
  highest?: number
  lowest?: number
  /** Minutes with a reading. */
  wornMin: number
}

/**
 * A calendar day's heart rate for the line chart: the mean of each
 * `bucketMin`-minute stretch (weighted by on-wrist seconds), with a gap where
 * the band was off the wrist or not recording.
 */
export function dayHeart(minutes: readonly HrMinute[], date: ISODate, bucketMin = 5): DayHeart {
  const from = startOfDayMs(date)
  const to = startOfDayMs(addDays(date, 1))
  const step = clamp(Math.round(isNum(bucketMin) ? bucketMin : 5), 1, 60) * MINUTE_MS
  // A day is 23 to 25 hours long; the buckets follow the real length.
  const count = Math.max(1, Math.ceil((to - from) / step))
  const sums = new Array<number>(count).fill(0)
  const weights = new Array<number>(count).fill(0)
  let total = 0
  let seconds = 0
  let highest = -Infinity
  let lowest = Infinity
  let wornMin = 0
  for (const row of minutes) {
    if (!isNum(row.t) || row.t < from || row.t >= to) continue
    if (!isNum(row.n) || row.n <= 0 || !isNum(row.hr) || row.hr <= 0) continue
    const n = Math.min(row.n, 60)
    const i = Math.min(count - 1, Math.floor((row.t - from) / step))
    sums[i] = (sums[i] ?? 0) + row.hr * n
    weights[i] = (weights[i] ?? 0) + n
    total += row.hr * n
    seconds += n
    wornMin += 1
    highest = Math.max(highest, isNum(row.hrMax) && row.hrMax > 0 ? row.hrMax : row.hr)
    lowest = Math.min(lowest, isNum(row.hrMin) && row.hrMin > 0 ? row.hrMin : row.hr)
  }
  const points = sums.map((sum, i) => {
    const w = weights[i] ?? 0
    return { x: from + i * step + step / 2, y: w > 0 ? Math.round((sum / w) * 10) / 10 : null }
  })
  const out: DayHeart = { points, wornMin }
  if (seconds > 0) {
    out.average = Math.round(total / seconds)
    out.highest = Math.round(highest)
    out.lowest = Math.round(lowest)
  }
  return out
}

export interface ZoneBand {
  y0: number
  y1: number
  label: string
  color: string
}

/** The five zones as horizontal bands for the heart-rate chart, each from its lower edge to the next zone's. */
export function zoneBands(zones: readonly HeartZone[]): ZoneBand[] {
  return zones.map((zone, i) => {
    const next = zones[i + 1]
    return { y0: zone.minHr, y1: next ? next.minHr : zone.maxHr, label: `Zone ${zone.zone}`, color: `var(${zone.cssVar})` }
  })
}

export interface ZoneSegment {
  id: string
  label: string
  value: number
  color: string
}

/** Minutes in each zone as parts of one bar, named "Zone 2, easy". */
export function zoneSegments(time: ZoneTime, zones: readonly HeartZone[]): ZoneSegment[] {
  return zones.map((zone, i) => {
    const value = time.zones[i]
    return {
      id: `zone-${zone.zone}`,
      label: `Zone ${zone.zone}, ${zone.name.toLowerCase()}`,
      value: isNum(value) && value > 0 ? Math.round(value) : 0,
      color: `var(${zone.cssVar})`,
    }
  })
}

// ---------------------------------------------------------------- trends

export type TrendKey = 'restingHr' | 'hrvMs' | 'sleepMin'

export interface Trend {
  /** One point per day from `from` to `to`; null on days without a value. */
  points: { x: number; y: number | null }[]
  /** Days with a value. */
  count: number
  /** The newest value in the span, and its day. */
  latest?: number
  /** The person's usual value over the span; undefined below three readings. */
  usual?: number
}

/**
 * Thirty days (or any span) of one nightly value with the person's usual
 * level. For resting heart rate and HRV the usual level is `typicalRange` from
 * the health module (median of the valid nights; HRV on a log scale); for sleep
 * duration it is the plain median of the nights in the span.
 */
export function trend(rows: readonly DailyHealth[], from: ISODate, to: ISODate, key: TrendKey): Trend {
  const byDate = new Map<ISODate, number>()
  for (const row of rows) {
    const v = row[key]
    if (isNum(v) && v > 0 && row.date >= from && row.date <= to) byDate.set(row.date, v)
  }
  const points: { x: number; y: number | null }[] = []
  const values: number[] = []
  // At most a year, so a bad range cannot spin.
  for (let d = from, i = 0; d <= to && i < 366; d = addDays(d, 1), i++) {
    const v = byDate.get(d)
    // Noon keeps a point clear of the midnight ticks on either side.
    points.push({ x: startOfDayMs(d) + 12 * HOUR_MS, y: v ?? null })
    if (v !== undefined) values.push(v)
  }
  const out: Trend = { points, count: values.length }
  const latest = values[values.length - 1]
  if (latest !== undefined) out.latest = latest
  if (key === 'sleepMin') {
    const mid = values.length >= 3 ? median(values) : undefined
    if (mid !== undefined) out.usual = Math.round(mid)
  } else {
    const range = typicalRange(values, key === 'hrvMs' ? 'hrv' : 'restingHr')
    if (range) out.usual = range.usual
  }
  return out
}

// ---------------------------------------------------------------- how recovery was reached

/** A daily summary as the baselines see it. */
export function nightOf(row: DailyHealth): NightVitals {
  return {
    date: row.date,
    ...(row.hrvMs !== undefined ? { hrvMs: row.hrvMs } : {}),
    ...(row.restingHr !== undefined ? { restingHr: row.restingHr } : {}),
    ...(row.respRate !== undefined ? { respRate: row.respRate } : {}),
    ...(row.sleepMin !== undefined ? { asleepMin: row.sleepMin } : {}),
  }
}

export type RecoveryEffect = 'raises' | 'lowers' | 'neutral' | 'not-used'

export interface RecoveryInputRow {
  key: 'hrv' | 'restingHr' | 'respRate' | 'sleep'
  label: string
  /** Last night's value with its unit, or "–". */
  value: string
  /** What it is compared with, e.g. "baseline 64 ms"; empty when there is nothing to compare with. */
  against: string
  effect: RecoveryEffect
}

export interface RecoveryBreakdown {
  result: RecoveryResult
  baseline: Baseline | undefined
  stage: BaselineStage
  rows: RecoveryInputRow[]
  /**
   * The score this night's sleep alone would give with HRV, resting heart rate
   * and breathing exactly at baseline: 100 / (1 + e^-(-1.5 + 2.494 x sleep)).
   */
  sleepOnlyScore?: number
}

/** A term under a tenth of a logit moves the score by about 2 points at most: shown as "about usual". */
const NEUTRAL_LOGIT = 0.1

/**
 * The inputs of a day's recovery score next to the baseline each was measured
 * against, and which way each pushed. It runs the health module's own
 * `recoveryScore` against `baselineBefore` over the earlier days in `history`,
 * the same call the store makes, so the rows explain the stored score.
 */
export function recoveryBreakdown(day: DailyHealth | null | undefined, history: readonly DailyHealth[], date: ISODate): RecoveryBreakdown {
  const baseline = baselineBefore(history.filter((row) => row.date < date).map(nightOf), date)
  const stage = baselineStage(baseline, date)
  const result = recoveryScore(
    {
      ...(day?.sleepMin !== undefined ? { asleepMin: day.sleepMin } : {}),
      ...(day?.hrvMs !== undefined ? { hrvMs: day.hrvMs } : {}),
      ...(day?.restingHr !== undefined ? { restingHr: day.restingHr } : {}),
      ...(day?.respRate !== undefined ? { respRate: day.respRate } : {}),
      ...(day?.sleepScore !== undefined ? { sleepPerformance: day.sleepScore } : {}),
    },
    baseline,
    date,
  )
  const parts = result.parts
  const effect = (z: number | undefined): RecoveryEffect => (z === undefined || !isNum(z) ? 'not-used' : z > NEUTRAL_LOGIT ? 'raises' : z < -NEUTRAL_LOGIT ? 'lowers' : 'neutral')
  const show = (v: number | undefined, digits: number, unit: string) => (isNum(v) ? `${formatNumber(v, digits)} ${unit}` : '–')

  const baseHrv = baseline ? Math.exp(baseline.lnHrv) : undefined
  const respUsed = Boolean(parts) && isNum(day?.respRate) && (baseline?.respNights ?? 0) > 0
  const rows: RecoveryInputRow[] = [
    {
      key: 'hrv',
      label: 'Heart-rate variability',
      value: show(day?.hrvMs, 0, 'ms'),
      against: isNum(baseHrv) ? `baseline ${formatNumber(baseHrv, 0)} ms` : '',
      effect: effect(parts?.hrv),
    },
    {
      key: 'restingHr',
      label: 'Resting heart rate',
      value: show(day?.restingHr, 0, 'bpm'),
      against: baseline ? `baseline ${formatNumber(baseline.restingHr, 0)} bpm` : '',
      effect: effect(parts?.restingHr),
    },
    {
      key: 'respRate',
      label: 'Breathing rate',
      value: show(day?.respRate, 1, 'breaths/min'),
      against: respUsed && baseline ? `baseline ${formatNumber(baseline.respRate, 1)}` : '',
      effect: respUsed ? effect(parts?.resp) : 'not-used',
    },
    {
      key: 'sleep',
      label: 'Sleep score',
      value: isNum(day?.sleepScore) ? `${formatNumber(day.sleepScore, 0)} of 100` : '–',
      against: '',
      // The sleep term is measured against the 60 % at which it cancels the formula's constant.
      effect: parts && result.sleepIncluded ? effect(RECOVERY_INTERCEPT + parts.sleep) : 'not-used',
    },
  ]
  const out: RecoveryBreakdown = { result, baseline, stage, rows }
  if (parts) {
    const alone = 100 / (1 + Math.exp(-(RECOVERY_INTERCEPT + parts.sleep)))
    if (Number.isFinite(alone)) out.sleepOnlyScore = Math.round(clamp(alone, 1, 99))
  }
  return out
}

/** The words for an input's effect on the score. */
export function effectLabel(effect: RecoveryEffect): string {
  switch (effect) {
    case 'raises':
      return 'Raises the score'
    case 'lowers':
      return 'Lowers the score'
    case 'neutral':
      return 'About usual'
    default:
      return 'Not used'
  }
}

/** First and last day of the trend span ending on `date`. */
export function trendSpan(date: ISODate, days = 30): { from: ISODate; to: ISODate } {
  const n = clamp(Math.round(isNum(days) ? days : 30), 2, 366)
  return { from: addDays(date, -(n - 1)), to: date }
}

/** Epoch ms of the first and last moment a day's minute rows can carry. */
export function dayBounds(date: ISODate): { from: number; to: number } {
  const from = startOfDayMs(date)
  const to = startOfDayMs(addDays(date, 1))
  return { from, to: to > from ? to : from + DAY_MS }
}

/**
 * The y range of the day's heart-rate chart: the readings with a little room.
 * Once the day comes within 20 bpm of zone 1 the range reaches into it, so the
 * zone bands show; on a quieter day the line keeps the whole plot instead of
 * being pressed flat under empty zones. Whole fives; never inverted.
 */
export function heartDomain(day: Pick<DayHeart, 'points'>, zones: readonly HeartZone[]): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  for (const p of day.points) {
    if (p.y === null || !isNum(p.y)) continue
    lo = Math.min(lo, p.y)
    hi = Math.max(hi, p.y)
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [40, 180]
  const zoneOne = zones[0]?.minHr
  const top = isNum(zoneOne) && hi >= zoneOne - 20 ? Math.max(hi + 6, zoneOne + 6) : hi + 6
  const min = clamp(Math.floor((lo - 6) / 5) * 5, 25, 200)
  const max = clamp(Math.ceil(top / 5) * 5, min + 20, 240)
  return [min, max]
}

/** The main sleep among a day's sessions, chosen as the health store does: the person's own entry, else the first that is not a nap. */
export function mainSleep<T extends Pick<SleepSession, 'isNap' | 'method'>>(sessions: readonly T[]): T | undefined {
  const mains = sessions.filter((s) => !s.isNap)
  return mains.find((s) => s.method === 'manual') ?? mains[0]
}

// ---------------------------------------------------------------- the live line

export interface LiveLine {
  /** SVG path of the heart-rate line; empty when there is nothing to draw. */
  path: string
  /** Where the newest reading sits, in pixels. */
  end: { x: number; y: number } | null
}

/** The live line shows this long a stretch, ending now. */
export const LIVE_WINDOW_MS = 5 * MINUTE_MS
/** The line's y range is never narrower than this, so one beat more or less does not look like a cliff. */
export const LIVE_MIN_SPAN_BPM = 24

/**
 * The last minutes of live heart rate as a line that scrolls with the clock:
 * x runs from up to five minutes ago (at least one) to `now`, y covers the
 * readings and at least 24 bpm. Readings of 0 (off the wrist, settling) and gaps of more than five
 * seconds lift the pen.
 */
export function liveLine(series: readonly { t: number; hr: number }[], now: number, width: number, height: number): LiveLine {
  if (!isNum(now) || !isNum(width) || !isNum(height) || width <= 8 || height <= 8) return { path: '', end: null }
  const oldest = series.find((p) => isNum(p.t))?.t ?? now
  // The window grows from one minute to five as readings come in, so a fresh connection is not a speck at the edge.
  const from = Math.max(now - LIVE_WINDOW_MS, Math.min(oldest, now - MINUTE_MS))
  const points = series.filter((p) => isNum(p.t) && isNum(p.hr) && p.t >= from && p.t <= now + 2000)
  const values = points.filter((p) => p.hr > 0).map((p) => p.hr)
  if (values.length === 0) return { path: '', end: null }
  let lo = Math.min(...values)
  let hi = Math.max(...values)
  const short = LIVE_MIN_SPAN_BPM - (hi - lo)
  if (short > 0) {
    lo -= short / 2
    hi += short / 2
  }
  const pad = 4
  const sx = linearScale([from, now], [pad, width - pad])
  const sy = linearScale([lo, hi], [height - pad, pad])
  const drawn: Point[] = []
  let last: number | null = null
  for (const p of points) {
    // A pause in the readings is a gap in the line, not a straight stroke across it.
    if (last !== null && p.t - last > 5000) drawn.push({ x: (last + p.t) / 2, y: null })
    drawn.push({ x: Math.min(p.t, now), y: p.hr > 0 ? p.hr : null })
    last = p.t
  }
  let end: LiveLine['end'] = null
  for (let i = drawn.length - 1; i >= 0; i--) {
    const p = drawn[i]
    if (p && p.y !== null) {
      end = { x: Math.round(sx(p.x) * 10) / 10, y: Math.round(sy(p.y) * 10) / 10 }
      break
    }
  }
  return { path: linePath(drawn, sx, sy), end }
}
