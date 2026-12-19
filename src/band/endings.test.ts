/**
 * The sentence a download ends with: what happened, what the band check and the download showed,
 * and what to do, never stronger than the evidence (h-sync-review.md 4.6).
 */
import { describe, expect, it } from 'vitest'
import { syncSummary } from '@/features/recover/logic'
import { buildBandCheck, dayTimeWords, newCheckFacts } from './check'
import type { BandCheck, CheckFacts } from './check'
import { SHARE_LOG, downloadEnding, spanWords } from './endings'
import type { EndingFacts } from './endings'

const T0 = new Date(2026, 11, 19, 7, 30, 0).getTime()
const HOUR = 3_600_000

function check(patch: Partial<CheckFacts> = {}): BandCheck {
  return buildBandCheck(
    {
      ...newCheckFacts(T0, 'whoop5', null),
      firmware: '50.41.1.0',
      commands: 'working',
      clockState: 'agrees',
      clockOffsetSeconds: 0.3,
      newestUnix: (T0 - 30_000) / 1000,
      pagesWaiting: 0,
      live: 'arriving',
      ...patch,
    },
    T0,
    false,
  )
}

function ending(patch: Partial<EndingFacts>): string {
  return downloadEnding({
    outcome: 'complete',
    records: 0,
    from: null,
    to: null,
    requests: 1,
    answers: 1,
    remainingPages: null,
    check: null,
    pageHidden: false,
    wakeLockRefused: false,
    overflowed: false,
    nightReady: false,
    ...patch,
  })
}

/** Words that would claim more than Ember can know. */
const CERTAIN = /because (?:the|your) (?:membership|subscription|firmware)|membership (?:is|has) (?:expired|lapsed)|will vibrate|will wake you/i

describe('downloadEnding', () => {
  it('says only how much a finished download brought in, and that last night is ready only when it is', () => {
    const night = { from: T0 - 8 * HOUR - 20 * 60_000, to: T0, records: 30_000 }
    expect(ending({ ...night })).toBe('Downloaded 8 hours, 20 minutes.')
    expect(ending({ ...night, outcome: 'caught-up' })).toBe('Downloaded 8 hours, 20 minutes.')
    expect(ending({ ...night, nightReady: true })).toBe("Downloaded 8 hours, 20 minutes. Last night's sleep is ready.")
    expect(ending({ records: 600, from: T0 - 600_000, to: T0 - 1000 })).toBe('Downloaded 10 minutes.')
    expect(spanWords(3 * 24 * HOUR + 2 * HOUR)).toBe('3 days, 2 hours')
  })

  it('says why there was nothing to download when the band check knows', () => {
    // Cause 2: the band's clock had stopped, so it was not recording until Ember set it.
    expect(ending({ check: check({ clockState: 'set', clockStopped: true, clockOffsetSeconds: null, newestUnix: null }) })).toBe(
      'Up to date: the band had nothing waiting to download. Its clock had stopped until Ember set it just now, which usually means it was not recording. Wear it with the battery charged and sync again tomorrow.',
    )
    const newest = T0 - 2 * 24 * HOUR
    expect(ending({ check: check({ newestUnix: newest / 1000 }) })).toBe(
      `Up to date: the band had nothing waiting to download. The newest recording on the band is from ${dayTimeWords(newest)}. Wear it with the battery charged and sync again later.`,
    )
    expect(ending({ check: check() })).toBe('Up to date: the band had nothing new.')
    // Without a check, the sentence it always had.
    expect(ending({})).toBe('Up to date: the band had nothing new. If you expected history, the band may not have been recording (flat battery or a lost clock); wear it for a while and sync again.')
  })

  it('says the page went to the background when it did, with what is still waiting', () => {
    const paused = ending({ outcome: 'quiet', records: 2000, pageHidden: true, remainingPages: 960 })
    expect(paused).toBe(
      'The download stopped after this page went to the background or the screen locked. Everything received is saved, and the band keeps the rest. Keep Ember open in front with the screen on, then tap Sync again; it continues where it stopped. About 4 hours of recording are still waiting (an estimate).',
    )
    const refused = ending({ outcome: 'link-lost', records: 2000, pageHidden: true, wakeLockRefused: true, check: check({ pagesWaiting: 240 }) })
    expect(refused).toMatch(/^The download stopped after this page went to the background or the screen locked\./)
    expect(refused).toContain(' This device did not let Ember keep the screen on; Low Power Mode is one thing that stops it. Turn Low Power Mode off, or touch the screen now and then during the download.')
    expect(refused).toMatch(/About 1 hour of recording is still waiting \(an estimate\)\.$/)
    // A page that stayed in front: the sentences of before.
    expect(ending({ outcome: 'link-lost', records: 40 })).toBe('The connection dropped during the download. 40 records received so far are saved, and the next sync continues where the band left off. Hold the band close and reconnect.')
    expect(ending({ outcome: 'link-lost', records: 1 })).toContain('1 record received so far is saved')
  })

  it('says how much is still waiting after the band went quiet', () => {
    expect(ending({ outcome: 'quiet', records: 30, remainingPages: 240 })).toBe('The band went quiet after 30 records. Everything received is saved; tap Sync again to continue. About 1 hour of recording is still waiting (an estimate).')
    expect(ending({ outcome: 'quiet', records: 0, check: check({ pagesWaiting: 0 }) })).toBe('The band had nothing waiting to download.')
    expect(ending({ outcome: 'quiet', records: 0, check: check({ pagesWaiting: 50 }) })).toBe(`The band started sending but went quiet before any history arrived. Hold the band close to this device and sync again. ${SHARE_LOG}`)
  })

  it('says what it saw when the band would not start, and names a membership only as a reported possibility on newer software', () => {
    const owners = ending({ outcome: 'no-start', requests: 3, answers: 3, check: check({ pagesWaiting: 1920 }) })
    expect(owners).toBe(
      'Ember asked the band for its history 3 times. The band answered but did not start sending. About 8 hours of recording are waiting on the band (an estimate). It may still be finishing an earlier transfer, or another app may be connected to it. Wait a minute and sync again. If it happens again, share the diagnostics log from this screen.',
    )
    // The owner's band software (50.41.1.0) is not one the reports are about: no word on membership.
    expect(owners).not.toMatch(/membership/i)
    const newer = ending({ outcome: 'no-start', requests: 3, answers: 3, check: check({ firmware: '50.43.2.0', pagesWaiting: 1920 }) })
    expect(newer).toContain('Owners of some newer band software (50.43.2.0 here) report the same when the band has no current WHOOP membership; Ember cannot tell whether that is the cause here.')
    expect(newer).not.toMatch(CERTAIN)
    // Not when nothing is waiting, not when the band did not answer, not after records arrived.
    expect(ending({ outcome: 'no-start', requests: 3, answers: 3, check: check({ firmware: '50.43.2.0', pagesWaiting: 0 }) })).not.toMatch(/membership/)
    expect(ending({ outcome: 'no-start', requests: 3, answers: 3, records: 200, check: check({ firmware: '50.43.2.0', pagesWaiting: 1920 }) })).not.toMatch(/membership/)
    expect(ending({ outcome: 'no-start', requests: 2, answers: 0, check: check({ firmware: '50.43.2.0', pagesWaiting: 1920 }) })).toBe(
      'Ember asked the band for its history twice and got no answer. Hold the band close to this device, reconnect and sync again. If it happens again, share the diagnostics log from this screen.',
    )
  })

  it('keeps the other endings, with a hint after a trial and the phone named when it dropped data', () => {
    expect(ending({ outcome: 'dry-run', records: 56 })).toBe(
      'Trial download: 56 records received and saved. Nothing was confirmed to the band, so it still holds everything. The band needs about 15 s before the next download. If that looks right, tap Sync history to download everything.',
    )
    expect(ending({ outcome: 'damaged', records: 1, overflowed: true })).toBe(
      'This phone could not keep up with the band and dropped part of what it sent. Ember did not confirm that part, so the band still holds it; 1 record is saved. Keep Ember in front with the screen on and sync again. If this happens every time, share the diagnostics log from this screen.',
    )
    expect(ending({ outcome: 'damaged', records: 300 })).toMatch(/^Part of the download kept arriving incomplete or damaged, so Ember did not confirm it and the band still holds it\. 300 records are saved\./)
    expect(ending({ outcome: 'cancelled', records: 12 })).toBe('Download stopped. 12 records received so far are saved; the band keeps the rest.')
    expect(ending({ outcome: 'handed-over', records: 0 })).toBe('Another Ember tab took over the band, so this download stopped. 0 records received so far are saved; the band keeps the rest for the next download.')
    for (const outcome of ['complete', 'caught-up', 'quiet', 'no-start', 'link-lost', 'cancelled', 'dry-run', 'damaged', 'save-failed', 'ack-failed', 'refused', 'handed-over'] as const) {
      const text = ending({ outcome, records: 5, from: T0 - 300_000, to: T0, requests: 3, answers: 3, check: check({ firmware: '50.44.1.0', pagesWaiting: 100 }), pageHidden: outcome === 'quiet' })
      expect(text, outcome).not.toMatch(CERTAIN)
      expect(text, outcome).not.toMatch(/sorry|apolog/i)
    }
  })
})

describe('the band screen summary of a finished download', () => {
  it('adds that last night is ready only when the download said so', () => {
    const sync = { running: false, records: 30_000, from: T0 - 8 * HOUR, to: T0, message: 'Downloaded 8 hours.', outcome: 'complete' }
    expect(syncSummary(sync)?.title).toBe('Downloaded 8 hours.')
    expect(syncSummary({ ...sync, nightReady: false })?.title).toBe('Downloaded 8 hours.')
    expect(syncSummary({ ...sync, nightReady: true, message: "Downloaded 8 hours. Last night's sleep is ready." })?.title).toBe("Downloaded 8 hours. Last night's sleep is ready.")
    // Read from the sentence alone, as a finished download.
    expect(syncSummary({ ...sync, outcome: null })?.tone).toBe('good')
  })
})
