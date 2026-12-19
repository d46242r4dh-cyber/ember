/**
 * The band check: what one connection learned about the band from the commands the connect
 * procedure sends anyway (hello, clock, battery, data range, live heart rate on), and nothing
 * more (h-sync-review.md 4.3). Pure: the client collects the facts; this module turns them into
 * rows a screen can show one by one, the log line, and the words the end-of-download sentences
 * use. No command is sent for the check.
 */
import { localClockText, localDayText } from './alarmtime'
import type { DownloadNote } from './store'

/** Newest recording older than this: the band has stored nothing new lately (h-sync-review.md 4.3). */
export const RECENT_RECORDING_MS = 6 * 3_600_000

/**
 * Seconds of wear one page of the band's memory holds, for estimates: a WHOOP 5.0 fills a
 * 4096-byte page about every 14 to 15 s when worn (PROTOCOL.md 5.7, h-real-log-check.md).
 * An estimate only: a band off the wrist fills pages at another pace.
 */
export const SECONDS_PER_PAGE_ESTIMATE = 15

/** How long after the handshake the check waits for live heart rate to arrive. */
export const CHECK_LIVE_MS = 15_000

/** At or below this battery level the check says to charge the band. */
export const LOW_BATTERY_PCT = 15

/**
 * The band clock on this connection: 'agrees' it was within 5 s of this device and left as it
 * was; 'set' Ember set it; 'offset' it would not take the time (Ember shifts the band's
 * timestamps itself only for a clock that counts from 1970: CheckFacts.clockShifted);
 * 'unknown' it was not read.
 */
export type CheckClockState = 'agrees' | 'set' | 'offset' | 'unknown'

/**
 * The command channel: 'working' the band answered; 'refused' it would not talk to this device
 * until it accepts it as paired; 'no-reply' it connected but did not answer; 'unknown' not reached.
 */
export type CheckCommands = 'working' | 'refused' | 'no-reply' | 'unknown'

/**
 * Live heart rate after the handshake: 'arriving'; 'silent' switched on but none arrived within
 * CHECK_LIVE_MS; 'not-on' the band did not switch it on; 'not-checked' not asked for or cut short.
 */
export type CheckLive = 'arriving' | 'silent' | 'not-on' | 'not-checked'

/** What the client collects during one connection. */
export interface CheckFacts {
  /** When the check started (the handshake began), epoch ms. */
  at: number
  /** The band's framing: on a WHOOP 4.0 the battery service may report a constant 100 (PROTOCOL.md 1.2). */
  wire: 'whoop4' | 'whoop5'
  firmware: string | null
  /** The standard battery service's reading on this connection, whole percent. */
  serviceBattery: number | null
  /** The hello reply's battery, with its decimal. */
  helloBattery: number | null
  clockState: CheckClockState
  /** Band clock minus this device's clock before Ember set anything, seconds with the sub-seconds. Null when not read or not set at all. */
  clockOffsetSeconds: number | null
  /** The band's clock had stopped (it counted from 1970) when the connection began. */
  clockStopped: boolean
  /**
   * Ember decodes this band's timestamps with an offset of its own, because the clock counts from
   * 1970 and would not take the time. False for a clock that is merely off: its times are kept as
   * the band wrote them.
   */
  clockShifted: boolean
  commands: CheckCommands
  /** The data range's newest written page, unix seconds by the band's clock. */
  newestUnix: number | null
  /** The data range's pages between trim and write: history not downloaded yet. */
  pagesWaiting: number | null
  live: CheckLive
  /** How the last download ended, from the device record. */
  lastDownload: DownloadNote | null
  /**
   * When the last sync ended, from the device record (lastSyncAt), for a record that has no
   * lastDownload: an earlier version of Ember kept only this, for a download that finished or went
   * quiet. Null when there is none.
   */
  lastSyncAt: number | null
}

export type BandCheckRowKey = 'firmware' | 'battery' | 'clock' | 'commands' | 'recording' | 'waiting' | 'liveHeartRate' | 'lastDownload'

/** One line of the band check, for a screen to show as it is. */
export interface BandCheckRow {
  key: BandCheckRowKey
  /** What the row is about, in sentence case: "Battery". */
  label: string
  /** What the connection found, in a few plain words: "62 %", "Set just now". */
  value: string
  /** 'ok' nothing wrong; 'warn' something is wrong; 'unknown' the connection did not learn it. */
  status: 'ok' | 'warn' | 'unknown'
  /** What it means, in one sentence, when something is wrong (status 'warn'); null otherwise. */
  meaning: string | null
}

/** The band check of one connection. Replaced as a whole when it changes. */
export interface BandCheck {
  /** When the check started (the handshake began), epoch ms. */
  at: number
  /** True while it still collects: through the handshake, then until live heart rate arrives or CHECK_LIVE_MS has passed. */
  running: boolean
  /** The band's software version, as the band reported it. */
  firmware: string | null
  /** One number: the battery service's reading when this connection read it, else the hello's, rounded. Never both. */
  battery: { percent: number; source: 'battery service' | 'hello' } | null
  clock: {
    state: CheckClockState
    /** Band clock minus this device's before Ember set anything, seconds (one decimal); null when not read or stopped. */
    offsetSeconds: number | null
    /** The band's clock had stopped when the connection began. */
    stopped: boolean
  }
  commands: CheckCommands
  /** The newest recording (the data range's newest page, epoch ms) and whether it is from the last 6 hours; null when the band did not say. */
  recording: { newestAt: number | null; recent: boolean | null }
  /** History the band holds that is not downloaded yet: pages, and hours as pages × 15 s (an estimate). Null when the band did not say. */
  waiting: { pages: number; hours: number; estimate: true } | null
  /** Whether live heart rate arrived after the handshake; null when it was not checked. */
  liveHeartRate: boolean | null
  /** Why liveHeartRate is what it is. */
  live: CheckLive
  /** How the last download ended (outcome, time, records), whichever connection it was on. */
  lastDownload: DownloadNote | null
  /** When the last sync ended by a record an earlier version of Ember wrote (CheckFacts.lastSyncAt); null when there is none. */
  lastSyncAt: number | null
  /** The rows above in plain words, in the order a screen shows them. */
  rows: readonly BandCheckRow[]
  /** The same as one log line, also pinned into the log export's header. */
  line: string
}

/** Facts before anything is known. `lastSyncAt`: the record's, for a record without lastDownload. */
export function newCheckFacts(at: number, wire: 'whoop4' | 'whoop5', lastDownload: DownloadNote | null, lastSyncAt: number | null = null): CheckFacts {
  return {
    at,
    wire,
    firmware: null,
    serviceBattery: null,
    helloBattery: null,
    clockState: 'unknown',
    clockOffsetSeconds: null,
    clockStopped: false,
    clockShifted: false,
    commands: 'unknown',
    newestUnix: null,
    pagesWaiting: null,
    live: 'not-checked',
    lastDownload,
    lastSyncAt,
  }
}

/** Hours of recording `pages` hold, at SECONDS_PER_PAGE_ESTIMATE: an estimate. */
export function waitingHours(pages: number): number {
  return (Math.max(0, pages) * SECONDS_PER_PAGE_ESTIMATE) / 3600
}

/** "about 3 hours", "about 40 minutes", "about 1 day, 2 hours": for an estimate. */
export function aboutHours(hours: number): string {
  const minutes = Math.max(1, Math.round(hours * 60))
  if (minutes < 60) return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  const whole = Math.round(hours)
  if (whole < 48) return `about ${whole} ${whole === 1 ? 'hour' : 'hours'}`
  const days = Math.floor(whole / 24)
  const rest = whole % 24
  return `about ${days} days${rest > 0 ? `, ${rest} ${rest === 1 ? 'hour' : 'hours'}` : ''}`
}

/** "just now", "12 min ago", "5 h ago", "3 days ago". */
export function agoWords(at: number, now: number): string {
  const ms = Math.max(0, now - at)
  if (ms < 60_000) return 'just now'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} days ago`
}

/** "Thu, Dec 17 at 2:05 PM" (as this device writes a day and a time), in this device's time zone. */
export function dayTimeWords(at: number): string {
  return `${localDayText(at)} at ${localClockText(at)}`
}

/** "about 30 minutes ahead of this device", "about 2 hours behind this device": how far a band clock is off. */
function clockOffWords(seconds: number): string {
  return `${offByWords(seconds)} ${seconds >= 0 ? 'ahead of' : 'behind'} this device`
}

/** "about 40 seconds", "about 30 minutes", "about 3 hours": the size of a clock offset. */
function offByWords(seconds: number): string {
  const size = Math.abs(seconds)
  return size < 90 ? `about ${Math.round(size)} seconds` : aboutHours(size / 3600)
}

/**
 * What a band clock that would not take the time means, without claiming more than Ember does:
 * Ember shifts the band's timestamps itself only for a clock that counts from 1970; a clock that
 * is merely off leaves its records with times that far off. On a WHOOP 5.0 the alarm waits for a
 * right clock (client.ts, the alarm's clock gate).
 */
function clockOffsetMeaning(facts: CheckFacts, offsetSeconds: number | null): string {
  const alarm = facts.wire === 'whoop5' ? " Ember won't set the band's alarm or buzz it until its clock is right." : ''
  if (facts.clockShifted) return `Ember corrects the band's times itself, so older records may carry wrong times.${alarm}`
  if (offsetSeconds === null) return `The band's clock is off and didn't take the time from this device, so its records may carry wrong times.${alarm}`
  return `The band's clock is ${clockOffWords(offsetSeconds)} and didn't take the time from it, so its records carry times ${offByWords(offsetSeconds)} off.${alarm}`
}

/**
 * The Answers Ember row's meaning when the band did not answer. It names no button: the band screen
 * offers Reconnect, or Connect where this browser can only find the band through its chooser, and
 * while the band is still connected neither (the screen then adds how to disconnect first).
 */
const CHECK_NO_REPLY_MEANING = 'The band connected but did not answer. Hold it close to this device and connect again.'

/** A download's outcome in a few words, for the Last download row. */
const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  complete: 'Finished',
  'caught-up': 'Finished',
  quiet: 'Stopped early: the band went quiet',
  'link-lost': 'Interrupted: the connection dropped',
  cancelled: 'Stopped',
  'dry-run': 'Trial download',
  'save-failed': 'Stopped: could not save',
  damaged: 'Stopped: parts arrived damaged',
  'ack-failed': 'Stopped: the band stopped accepting confirmations',
  'no-start': 'The band did not start sending',
  'handed-over': 'Stopped: another Ember tab took over',
}

/** Endings after which the band still holds what was not confirmed, and something went wrong. */
const TROUBLE_OUTCOMES: ReadonlySet<string> = new Set(['save-failed', 'damaged', 'ack-failed', 'no-start'])

function signed(seconds: number): string {
  return `${seconds >= 0 ? '+' : ''}${seconds.toFixed(1)} s`
}

/** A stored time, when it is a real one. */
function cleanInstant(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** Builds the check from what the connection learned so far. */
export function buildBandCheck(facts: CheckFacts, now: number, running: boolean): BandCheck {
  // One number: the battery service's when this connection read it (whole percent, as the band
  // reports it there); else the hello's, rounded. A WHOOP 4.0's service may report a constant
  // 100 (PROTOCOL.md 1.2), so there the hello's comes first.
  const service = facts.serviceBattery !== null ? { percent: Math.round(facts.serviceBattery), source: 'battery service' as const } : null
  const hello = facts.helloBattery !== null ? { percent: Math.round(facts.helloBattery), source: 'hello' as const } : null
  const battery = facts.wire === 'whoop4' ? (hello ?? service) : (service ?? hello)
  const offsetSeconds = facts.clockOffsetSeconds === null ? null : Math.round(facts.clockOffsetSeconds * 10) / 10
  const newestAt = facts.newestUnix !== null ? facts.newestUnix * 1000 : null
  const recent = newestAt === null ? null : now - newestAt <= RECENT_RECORDING_MS
  const waiting = facts.pagesWaiting === null ? null : { pages: facts.pagesWaiting, hours: waitingHours(facts.pagesWaiting), estimate: true as const }
  const liveHeartRate = facts.live === 'arriving' ? true : facts.live === 'silent' || facts.live === 'not-on' ? false : null
  const last = facts.lastDownload

  const rows: BandCheckRow[] = []
  const row = (key: BandCheckRowKey, label: string, value: string, status: BandCheckRow['status'], meaning: string | null = null) => {
    rows.push({ key, label, value, status, meaning: status === 'warn' ? meaning : null })
  }
  row('firmware', 'Software', facts.firmware ?? 'Not reported', facts.firmware ? 'ok' : 'unknown')
  if (!battery) row('battery', 'Battery', 'Not reported', 'unknown')
  else if (battery.percent <= LOW_BATTERY_PCT) row('battery', 'Battery', `${battery.percent} %`, 'warn', 'Charge the band soon: a band that runs flat stops recording.')
  else row('battery', 'Battery', `${battery.percent} %`, 'ok')
  switch (facts.clockState) {
    case 'agrees':
      row('clock', 'Clock', 'Right', 'ok')
      break
    case 'set':
      if (facts.clockStopped) row('clock', 'Clock', 'Had stopped; set just now', 'warn', "The band's clock had stopped, which usually means it was not recording until Ember set the clock just now.")
      else row('clock', 'Clock', 'Was off; set just now', 'ok')
      break
    case 'offset':
      row('clock', 'Clock', 'Would not take the time', 'warn', clockOffsetMeaning(facts, facts.clockStopped ? null : offsetSeconds))
      break
    default:
      row('clock', 'Clock', 'Not read', 'unknown')
  }
  switch (facts.commands) {
    case 'working':
      row('commands', 'Answers Ember', 'Yes', 'ok')
      break
    case 'refused':
      row('commands', 'Answers Ember', 'No: not paired', 'warn', 'The band would not answer this device until it accepts it as paired. Put the band in pairing mode and connect again.')
      break
    case 'no-reply':
      row('commands', 'Answers Ember', 'No answer', 'warn', CHECK_NO_REPLY_MEANING)
      break
    default:
      row('commands', 'Answers Ember', 'Not asked', 'unknown')
  }
  if (newestAt === null) row('recording', 'Recording', 'Not known', 'unknown')
  else if (recent) row('recording', 'Recording', `Yes, newest data ${agoWords(newestAt, now)}`, 'ok')
  else row('recording', 'Recording', `Nothing new since ${dayTimeWords(newestAt)}`, 'warn', 'The band has stored nothing new for more than 6 hours: it may have run flat or been off the wrist.')
  if (!waiting) row('waiting', 'Waiting to download', 'Not known', 'unknown')
  else if (waiting.pages === 0) row('waiting', 'Waiting to download', 'Nothing', 'ok')
  else row('waiting', 'Waiting to download', `${aboutHours(waiting.hours).replace(/^a/, 'A')} of recording (an estimate)`, 'ok')
  switch (facts.live) {
    case 'arriving':
      row('liveHeartRate', 'Live heart rate', 'Arriving', 'ok')
      break
    case 'silent':
      row('liveHeartRate', 'Live heart rate', 'Not arriving', 'warn', `Live heart rate was switched on, but none arrived within ${Math.round(CHECK_LIVE_MS / 1000)} seconds.`)
      break
    case 'not-on':
      row('liveHeartRate', 'Live heart rate', 'Not switched on', 'warn', 'The band did not switch live heart rate on when Ember asked.')
      break
    default:
      row('liveHeartRate', 'Live heart rate', running ? 'Checking' : 'Not checked', 'unknown')
  }
  // A record from an earlier version of Ember says when the last sync ended but not how: said as
  // the band screen's Last sync says it, never "None yet".
  const lastSyncAt = last ? null : cleanInstant(facts.lastSyncAt)
  if (!last && lastSyncAt !== null) row('lastDownload', 'Last download', `Synced, ${agoWords(lastSyncAt, now)}`, 'ok')
  else if (!last) row('lastDownload', 'Last download', 'None yet', 'unknown')
  else {
    const words = `${OUTCOME_WORDS[last.outcome] ?? last.outcome}, ${agoWords(last.at, now)}`
    if (TROUBLE_OUTCOMES.has(last.outcome)) row('lastDownload', 'Last download', words, 'warn', 'The last download did not finish. The band keeps what Ember did not confirm, so the next download continues from there.')
    else row('lastDownload', 'Last download', words, 'ok')
  }

  const parts = [
    `firmware ${facts.firmware ?? 'unknown'}`,
    battery ? `battery ${battery.percent} % (${battery.source})` : 'battery unknown',
    facts.clockState === 'agrees'
      ? `clock agreed (${offsetSeconds !== null ? signed(offsetSeconds) : '?'})`
      : facts.clockState === 'set'
        ? `clock set now (${facts.clockStopped ? 'it had stopped' : `was ${offsetSeconds !== null ? signed(offsetSeconds) : '?'} off`})`
        : facts.clockState === 'offset'
          ? `clock would not take the time (${facts.clockShifted ? 'times shifted by Ember' : `was ${offsetSeconds !== null && !facts.clockStopped ? signed(offsetSeconds) : '?'} off, times kept`})`
          : 'clock not read',
    `commands ${facts.commands === 'no-reply' ? 'no reply' : facts.commands === 'refused' ? 'refused (not paired)' : facts.commands}`,
    newestAt === null ? 'recording unknown' : `recording ${recent ? 'yes' : 'no'} (newest ${new Date(newestAt).toISOString()})`,
    waiting ? `waiting ${waiting.pages} pages (about ${waiting.hours.toFixed(1)} h, an estimate)` : 'waiting unknown',
    `live heart rate ${facts.live === 'arriving' ? 'arriving' : facts.live === 'silent' ? 'on but silent' : facts.live === 'not-on' ? 'not switched on' : 'not checked'}`,
    last
      ? `last download ${last.outcome} at ${new Date(last.at).toISOString()}`
      : lastSyncAt !== null
        ? `last sync at ${new Date(lastSyncAt).toISOString()} (how it ended was not recorded)`
        : 'no download yet',
  ]
  return {
    at: facts.at,
    running,
    firmware: facts.firmware,
    battery,
    clock: { state: facts.clockState, offsetSeconds: facts.clockStopped ? null : offsetSeconds, stopped: facts.clockStopped },
    commands: facts.commands,
    recording: { newestAt, recent },
    waiting,
    liveHeartRate,
    live: facts.live,
    lastDownload: last,
    lastSyncAt,
    rows,
    line: `band check: ${parts.join(', ')}`,
  }
}
