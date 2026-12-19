/**
 * The sentence a download ends with (h-sync-review.md 4.6): what happened, what the band check
 * and the download itself showed, and what to do. Never stronger than the evidence: a cause is
 * named only when something seen points at it, and a cause nothing on this device can confirm
 * (the band's software, a WHOOP membership) is only ever mentioned as a possibility.
 */
import { aboutHours, dayTimeWords, waitingHours } from './check'
import type { BandCheck } from './check'
import type { SyncOutcome } from './client'

/** Ends a sentence that cannot be helped from this screen. */
export const SHARE_LOG = 'The connection is being recorded: open the diagnostics log on this screen and share it to get help.'

/** What decides the sentence. */
export interface EndingFacts {
  outcome: SyncOutcome
  records: number
  /** The oldest and newest record time of the download, epoch ms. */
  from: number | null
  to: number | null
  /** History requests sent, and how many the band answered. */
  requests: number
  answers: number
  /** Pages the band still held when the download ended (SyncProgress.remaining), when known. */
  remainingPages: number | null
  /** The band check of the connection, when there was one. */
  check: BandCheck | null
  /** The page was hidden (in the background, or the screen locked) at some time during the download. */
  pageHidden: boolean
  /** The browser refused to keep the screen on during the download. */
  wakeLockRefused: boolean
  /** The phone reported that it dropped notifications during the download (beacio's overflow event). */
  overflowed: boolean
  /** The recompute after the download finished last night's sleep. */
  nightReady: boolean
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** "1 record is" / "12 records are", with what comes between. */
const records = (n: number, between = '') => `${plural(n, 'record')}${between} ${n === 1 ? 'is' : 'are'}`

/** A stretch of time in its two largest units: "3 days, 2 hours", "2 hours, 10 minutes", "12 minutes". */
export function spanWords(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return 'less than a minute'
  const totalMin = Math.round(ms / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const minutes = totalMin % 60
  if (days > 0) return hours > 0 ? `${plural(days, 'day')}, ${plural(hours, 'hour')}` : plural(days, 'day')
  if (hours > 0) return minutes > 0 ? `${plural(hours, 'hour')}, ${plural(minutes, 'minute')}` : plural(hours, 'hour')
  return plural(minutes, 'minute')
}

/** "50.43.2.0" and later: the band software with reports of history withheld without a membership (h-sync-review.md Cause 3). */
function withheldReported(firmware: string | null): boolean {
  const parts = (firmware ?? '').split('.').map((p) => Number.parseInt(p, 10))
  const [major, minor] = parts
  if (major === undefined || minor === undefined || !Number.isFinite(major) || !Number.isFinite(minor)) return false
  return major === 50 && minor >= 43
}

/** The backlog sentence, when the band said how much it holds. */
function stillWaiting(pages: number | null, words: 'still waiting' | 'waiting on the band'): string {
  if (pages === null || pages <= 0) return ''
  const amount = aboutHours(waitingHours(pages)).replace(/^about /, '')
  return ` About ${amount} of recording ${/^1 (hour|minute)$/.test(amount) ? 'is' : 'are'} ${words} (an estimate).`
}

/** The band had nothing to send: what the band check says about why, if anything. */
function nothingWaiting(check: BandCheck | null): string | null {
  if (!check) return null
  if (check.clock.stopped && check.clock.state === 'set') {
    return 'Its clock had stopped until Ember set it just now, which usually means it was not recording. Wear it with the battery charged and sync again tomorrow.'
  }
  const newest = check.recording.newestAt
  if (check.recording.recent === false && newest !== null) {
    return `The newest recording on the band is from ${dayTimeWords(newest)}. Wear it with the battery charged and sync again later.`
  }
  return null
}

/** The page went to the background during the download (h-sync-review.md Cause 1). */
function pausedSentence(f: EndingFacts): string {
  const screen = f.wakeLockRefused ? ' This device did not let Ember keep the screen on; Low Power Mode is one thing that stops it. Turn Low Power Mode off, or touch the screen now and then during the download.' : ''
  return `The download stopped after this page went to the background or the screen locked. Everything received is saved, and the band keeps the rest. Keep Ember open in front with the screen on, then tap Sync again; it continues where it stopped.${screen}${stillWaiting(f.remainingPages ?? f.check?.waiting?.pages ?? null, 'still waiting')}`
}

/** The sentence a download ends with (before the sentence about waiting for the band, which the client adds). */
export function downloadEnding(f: EndingFacts): string {
  const count = Math.max(0, Math.round(f.records))
  const got = plural(count, 'record')
  switch (f.outcome) {
    case 'complete':
    case 'caught-up': {
      if (count > 0) {
        const span = f.from !== null && f.to !== null ? spanWords(Math.abs(f.to - f.from)) : got
        return `Downloaded ${span}.${f.nightReady ? " Last night's sleep is ready." : ''}`
      }
      const why = nothingWaiting(f.check)
      if (why) return `Up to date: the band had nothing waiting to download. ${why}`
      if (f.check?.recording.recent === true) return 'Up to date: the band had nothing new.'
      return 'Up to date: the band had nothing new. If you expected history, the band may not have been recording (flat battery or a lost clock); wear it for a while and sync again.'
    }
    case 'quiet': {
      if (f.pageHidden) return pausedSentence(f)
      // The band was answering (the transfer started), so nothing points at another app or the pairing (h-sync-review.md 4.6).
      if (count > 0) return `The band went quiet after ${got}. Everything received is saved; tap Sync again to continue.${stillWaiting(f.remainingPages, 'still waiting')}`
      const waiting = f.check?.waiting?.pages ?? null
      const why = nothingWaiting(f.check)
      if (waiting === 0 || why) return `The band had nothing waiting to download.${why ? ` ${why}` : ''}`
      return `The band started sending but went quiet before any history arrived. Hold the band close to this device and sync again. ${SHARE_LOG}`
    }
    case 'no-start': {
      // What was seen, and nothing more: no claim about why (h-real-log.md D3).
      const times = f.requests === 1 ? 'once' : f.requests === 2 ? 'twice' : `${f.requests} times`
      const before = count > 0 ? `${got} downloaded and saved. Then Ember` : 'Ember'
      const rest = count > 0 ? ' The band keeps the rest.' : ''
      if (f.answers === 0) return `${before} asked the band for its history ${times} and got no answer.${rest} Hold the band close to this device, reconnect and sync again. If it happens again, share the diagnostics log from this screen.`
      const pages = f.check?.waiting?.pages ?? null
      const holds = count === 0 ? stillWaiting(pages, 'waiting on the band') : ''
      // Reports exist for newer band software only; on other software it is not even mentioned.
      const firmware = f.check?.firmware ?? null
      const membership =
        count === 0 && f.check?.commands === 'working' && pages !== null && pages > 0 && withheldReported(firmware)
          ? ` Owners of some newer band software (${firmware ?? ''} here) report the same when the band has no current WHOOP membership; Ember cannot tell whether that is the cause here.`
          : ''
      return `${before} asked the band for its history ${times}. The band answered but did not start sending.${holds} It may still be finishing an earlier transfer, or another app may be connected to it.${membership}${rest} Wait a minute and sync again. If it happens again, share the diagnostics log from this screen.`
    }
    case 'link-lost':
      if (f.pageHidden) return pausedSentence(f)
      return `The connection dropped during the download. ${records(count, ' received so far')} saved, and the next sync continues where the band left off. Hold the band close and reconnect.`
    case 'cancelled':
      return `Download stopped. ${records(count, ' received so far')} saved; the band keeps the rest.`
    case 'dry-run':
      return `Trial download: ${got} received and saved. Nothing was confirmed to the band, so it still holds everything. The band needs about 15 s before the next download. If that looks right, tap Sync history to download everything.`
    case 'damaged':
      if (f.overflowed) {
        return `This phone could not keep up with the band and dropped part of what it sent. Ember did not confirm that part, so the band still holds it; ${records(count)} saved. Keep Ember in front with the screen on and sync again. If this happens every time, share the diagnostics log from this screen.`
      }
      return `Part of the download kept arriving incomplete or damaged, so Ember did not confirm it and the band still holds it. ${records(count)} saved. Hold the band closer to this device, away from other Bluetooth devices, and sync again.`
    case 'save-failed':
      return 'Ember could not save what the band sent and stopped the download. The band still holds it. Free some storage on this device and sync again.'
    case 'ack-failed':
      return 'The band stopped accepting confirmations. Everything received is saved. Reconnect and sync again.'
    case 'refused':
      return 'History cannot be downloaded right now.'
    case 'handed-over':
      return `Another Ember tab took over the band, so this download stopped. ${records(count, ' received so far')} saved; the band keeps the rest for the next download.`
  }
}
