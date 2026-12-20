import { describe, expect, it } from 'vitest'
import { AUTO_FAILED, AUTO_NEEDS_TAP, BAND_STILL_BUSY, HANDED_OVER } from '@/band/client'
import { NOT_ENABLED_HERE } from '@/band/transport'
import { MINUTE_MS, addDays, startOfDayMs } from '@/lib/dates'
import { heartZones, timeInZones } from '@/lib/health/zones'
import type { DailyHealth, HrMinute, ISODate } from '@/lib/types'
import {
  bandStatusLine,
  connectingText,
  dayBounds,
  dayHeart,
  effectLabel,
  formatAgo,
  formatEta,
  formatRange,
  formatSpan,
  generationLabel,
  heartDomain,
  hoursClock,
  liveLine,
  logPrivacyLine,
  lowestSustainedHr,
  noHistoryText,
  mainSleep,
  nightTimeline,
  planBandScreen,
  recoveryBreakdown,
  supportOverride,
  syncHeadline,
  syncProgressLine,
  syncStopLabel,
  syncSummary,
  tappedButtons,
  trend,
  trendSpan,
  trialDownload,
  zoneBands,
  zoneSegments,
  type BandScreenFacts,
  type BandScreenPlan,
  type BandTexts,
  alarmBlockedReason,
} from './logic'

const DAY: ISODate = '2026-06-10'
const T0 = startOfDayMs(DAY)

function minute(t: number, hr: number, motion: number, n = 60): HrMinute {
  return { t, hr, hrMin: Math.max(0, hr - 3), hrMax: hr + 4, n, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: hr > 0 ? 60000 / hr : 0, motion, src: 'history' }
}

/** A run of minute rows starting at `start`; `at(i)` gives heart rate and movement of minute i. */
function run(start: number, count: number, at: (i: number) => { hr: number; motion: number; n?: number }): HrMinute[] {
  return Array.from({ length: count }, (_, i) => {
    const v = at(i)
    return minute(start + i * MINUTE_MS, v.hr, v.motion, v.n ?? 60)
  })
}

function daily(date: ISODate, patch: Partial<DailyHealth> = {}): DailyHealth {
  return { date, restingHr: 54, hrvMs: 60, sleepMin: 440, sleepScore: 85, computedAt: 0, ...patch }
}

describe('time in words', () => {
  it('says how long ago', () => {
    const now = 1_800_000_000_000
    expect(formatAgo(now - 20_000, now)).toBe('just now')
    expect(formatAgo(now - 12 * MINUTE_MS, now)).toBe('12 min ago')
    expect(formatAgo(now - 3 * 60 * MINUTE_MS, now)).toBe('3 h ago')
    expect(formatAgo(now - 25 * 60 * MINUTE_MS, now)).toBe('yesterday')
    expect(formatAgo(now - 4 * 24 * 60 * MINUTE_MS, now)).toBe('4 days ago')
    // A clock that ran ahead must not print a negative age.
    expect(formatAgo(now + 5 * MINUTE_MS, now)).toBe('just now')
    expect(formatAgo(undefined, now)).toBe('')
    expect(formatAgo(Number.NaN, now)).toBe('')
  })

  it('names a span in its two largest units', () => {
    expect(formatSpan((3 * 24 + 2) * 60 * MINUTE_MS)).toBe('3 days, 2 hours')
    expect(formatSpan(24 * 60 * MINUTE_MS)).toBe('1 day')
    expect(formatSpan(130 * MINUTE_MS)).toBe('2 hours, 10 minutes')
    expect(formatSpan(MINUTE_MS)).toBe('1 minute')
    expect(formatSpan(10_000)).toBe('less than a minute')
    expect(formatSpan(Number.POSITIVE_INFINITY)).toBe('less than a minute')
  })

  it('writes a range, shorter inside one day', () => {
    const sameDay = formatRange(T0 + 14 * 60 * MINUTE_MS, T0 + 16 * 60 * MINUTE_MS)
    const twoDays = formatRange(T0 + 14 * 60 * MINUTE_MS, T0 + 34 * 60 * MINUTE_MS)
    expect(sameDay).toContain(' to ')
    expect(twoDays.length).toBeGreaterThan(sameDay.length)
    expect(formatRange(null, T0)).toBe('')
  })

  it('prints hours and download time left', () => {
    expect(hoursClock(432)).toBe('7:12')
    expect(hoursClock(Number.NaN)).toBe('0:00')
    expect(formatEta(42)).toBe('about 40\u00a0s left')
    expect(formatEta(600)).toBe('about 10\u00a0min left')
    expect(formatEta(0)).toBe('almost done')
    expect(formatEta(null)).toBe('')
    expect(formatEta(Number.NaN)).toBe('')
  })
})

describe('the band in words', () => {
  it('names each generation', () => {
    expect(generationLabel('whoop5')).toMatch(/WHOOP 5\.0/)
    expect(generationLabel('hrs')).toMatch(/live heart rate only/)
    expect(generationLabel('sim')).toMatch(/Simulated/)
    expect(generationLabel(undefined)).toBe('Unknown model')
  })

  it('reads the development support override', () => {
    expect(supportOverride('ios')).toBe('ios-needs-extension')
    expect(supportOverride('ios-home')).toBe('ios-home-screen')
    expect(supportOverride('ios-other')).toBe('ios-other-browser')
    expect(supportOverride('ok')).toBe('ok')
    expect(supportOverride('desktop')).toBe('unsupported-browser')
    expect(supportOverride('http')).toBe('insecure-context')
    expect(supportOverride('anything')).toBeNull()
    expect(supportOverride(null)).toBeNull()
  })

  it('sums up a finished download', () => {
    const from = T0
    const to = T0 + (3 * 24 + 2) * 60 * MINUTE_MS
    const done = syncSummary({ running: false, records: 266_400, from, to, message: 'Up to date: 266,400 records downloaded.' })
    expect(done?.tone).toBe('good')
    // No claim about sleep: a download can end before there is a finished night to show (IPH-6).
    expect(done?.title).toBe('Downloaded 3 days, 2 hours.')
    expect(syncSummary({ running: false, records: 120, from, to: from + 2 * 60 * MINUTE_MS, message: 'x', outcome: 'complete' })?.title).toBe('Downloaded 2 hours.')
    expect(done?.detail).toMatch(/^266,400 records, /)

    const nothing = syncSummary({ running: false, records: 0, from: null, to: null, message: 'Up to date: the band had nothing new. If you expected history, wear it for a while.' })
    expect(nothing?.tone).toBe('info')
    expect(nothing?.title).toBe('Already up to date.')
    expect(nothing?.detail).toMatch(/^The band had nothing new/)

    const dropped = syncSummary({ running: false, records: 900, from, to: from + 900_000, message: 'The connection dropped during the download. 900 records received so far are saved.' })
    expect(dropped?.tone).toBe('warn')
    expect(dropped?.detail).toMatch(/dropped/)

    const stopped = syncSummary({ running: false, records: 50, from, to: from + 50_000, message: 'Download stopped. 50 records received so far are saved; the band keeps the rest.' })
    expect(stopped?.tone).toBe('info')

    const trial = syncSummary({ running: false, records: 600, from, to: from + 600_000, message: 'Trial download: 600 records received and saved. Nothing was confirmed to the band, so it still holds everything.' })
    expect(trial?.tone).toBe('good')
    expect(trial?.title).toBe('The trial download worked.')
    expect(trial?.detail).toMatch(/^600 records received and saved\. Nothing was confirmed to the band/)

    // The band client says how a download ended; the sentence is then only shown, never read.
    expect(syncSummary({ running: false, records: 40, from, to: from + 40_000, message: 'Reworded entirely.', outcome: 'link-lost' })?.tone).toBe('warn')
    expect(syncSummary({ running: false, records: 40, from, to: from + 40_000, message: 'Reworded entirely.', outcome: 'damaged' })?.title).toBe('The download did not finish.')
    expect(syncSummary({ running: false, records: 40, from, to: from + 40_000, message: 'Reworded entirely.', outcome: 'cancelled' })).toEqual({ tone: 'info', title: 'Reworded entirely.' })
    expect(syncSummary({ running: false, records: 266_400, from, to, message: 'Reworded entirely.', outcome: 'complete' })?.title).toBe('Downloaded 3 days, 2 hours.')
    expect(syncSummary({ running: false, records: 12, from, to: from + 12_000, message: 'Reworded entirely.', outcome: 'dry-run' })?.title).toBe('The trial download worked.')

    // The band answered but never started (three requests): what was seen, and no claim about why.
    const noStart = syncSummary({ running: false, records: 0, from: null, to: null, message: 'The band answered but did not start sending history, 3 times.', outcome: 'no-start' })
    expect(noStart).toEqual({ tone: 'warn', title: 'The band did not start sending history.', detail: 'The band answered but did not start sending history, 3 times.' })
    expect(syncSummary({ running: false, records: 300, from, to: from + 300_000, message: 'Reworded entirely.', outcome: 'no-start' })?.title).toBe('The download did not finish.')
    expect(syncSummary({ running: false, records: 0, from: null, to: null, message: 'The band answered but did not start sending history, 3 times.' })?.tone).toBe('warn')
    // A download that had to wait for the band says so.
    const waited = syncSummary({ running: false, records: 266_400, from, to, message: 'Up to date: 266,400 records downloaded.', outcome: 'complete', waitedMs: 11_600 })
    expect(waited?.detail).toMatch(/^266,400 records, .+\. The band was still finishing an earlier transfer, so Ember waited 12\u00a0s before asking\.$/)
    expect(syncSummary({ running: false, records: 266_400, from, to, message: 'Up to date.', outcome: 'complete', waitedMs: 200 })?.detail).not.toMatch(/waited/)

    expect(syncSummary({ running: true, records: 5, from, to, message: 'Asking the band for its history…' })).toBeNull()
    expect(syncSummary({ running: false, records: 0, from: null, to: null, message: '' })).toBeNull()
  })

  it('describes a running download', () => {
    expect(syncProgressLine({ running: true, records: 0, from: null, to: null, message: '' })).toBe('Waiting for the first records')
    expect(syncProgressLine({ running: true, records: 1240, from: T0, to: T0 + 3_600_000, message: '' })).toMatch(/^1,240 records, .+ to .+/)
    expect(syncProgressLine({ running: true, records: 1, from: null, to: null, message: '' })).toBe('1 record')
  })

  it('says what a running download waits for', () => {
    const waiting = { running: true, records: 0, from: null, to: null, message: '' }
    expect(syncProgressLine({ ...waiting, wait: { reason: 'band-busy', seconds: 12 } })).toBe('Waiting for the band to finish an earlier transfer, about 12\u00a0s')
    expect(syncProgressLine({ ...waiting, wait: { reason: 'no-start', seconds: 2 } })).toBe('The band has not started sending; asking again in about 2\u00a0s')
    expect(syncProgressLine({ ...waiting, records: 560, wait: { reason: 'band-busy', seconds: 9 } })).toBe('Waiting for the band to finish an earlier transfer, about 9\u00a0s; 560 records so far')
    // Not waiting (any more): the records as before.
    expect(syncProgressLine({ ...waiting, records: 1, wait: null })).toBe('1 record')
    expect(syncProgressLine({ ...waiting, running: false, records: 1, wait: { reason: 'band-busy', seconds: 3 } })).toBe('1 record')
  })

  it('heads a running download by what it is doing, with Cancel until history arrives', () => {
    const running = { running: true, records: 0, from: null, to: null, message: '' }
    expect(syncHeadline({ ...running, wait: { reason: 'band-busy', seconds: 12 } })).toBe('Waiting for the band')
    expect(syncHeadline({ ...running, wait: { reason: 'no-start', seconds: 2 } })).toBe('Asking the band again')
    expect(syncHeadline({ ...running, records: 40 })).toBe('Downloading')
    expect(syncHeadline({ ...running, running: false, wait: { reason: 'band-busy', seconds: 3 } })).toBe('Downloading')
    expect(syncStopLabel({ ...running, wait: { reason: 'band-busy', seconds: 12 } })).toBe('Cancel')
    expect(syncStopLabel({ ...running, records: 600 })).toBe('Stop')
  })

  it('does not ask a connected screen to reconnect after Ember reconnected by itself', () => {
    const lost = { running: false, records: 1240, from: T0, to: T0 + 3_600_000, message: 'The connection dropped during the download. 1240 records received so far are saved. Hold the band close and reconnect.', outcome: 'link-lost' }
    expect(syncSummary(lost)?.tone).toBe('warn')
    const calm = syncSummary(lost, { connected: true })
    expect(calm).toEqual({ tone: 'info', title: 'The download was interrupted.', detail: '1,240 records received before it stopped are saved, and the band keeps the rest. Tap Sync again to continue.' })
    expect(syncSummary({ ...lost, records: 0 }, { connected: true })?.detail).toBe('The band keeps everything it holds. Tap Sync again to continue.')
    expect(tappedButtons(calm?.detail)).toEqual(['Sync again'])
  })

  it('offers the trial download only on an idle full connection', () => {
    expect(trialDownload({ state: 'ready', mode: 'full', running: false })).toEqual({ enabled: true, reason: null })
    expect(trialDownload({ state: 'syncing', mode: 'full', running: true }).enabled).toBe(false)
    expect(trialDownload({ state: 'ready', mode: 'full', running: true }).reason).toMatch(/current download/)
    expect(trialDownload({ state: 'disconnected', mode: null, running: false }).reason).toBe('Connect to your band first.')
    // Says what the mode is, not the opposite (the card beside it reads Listen-only).
    expect(trialDownload({ state: 'ready', mode: 'listen', running: false }).reason).toBe('Not available in listen-only mode, which asks the band for nothing.')
    expect(trialDownload({ state: 'ready', mode: 'heart-rate', running: false }).reason).toMatch(/live heart rate only/)
  })

  it('says what the diagnostics log holds, with and without the detailed log', () => {
    expect(logPrivacyLine(false)).toMatch(/serial number\. History appears only as counts and times, without readings/)
    expect(logPrivacyLine(false)).not.toMatch(/detailed log is on/)
    expect(logPrivacyLine(true)).toMatch(/detailed log is on, so the first history records of each connection appear with their heart-rate readings/)
    for (const on of [false, true]) expect(logPrivacyLine(on)).toMatch(/Nothing from your profile is included\.$/)
  })

  it('puts a line under the band on the Recover tab', () => {
    const base = { state: 'disconnected' as const, reconnecting: false, otherTab: false, ago: '3 h ago' }
    expect(bandStatusLine({ ...base, state: 'ready' })).toBe('Connected, synced 3 h ago')
    expect(bandStatusLine({ ...base, state: 'syncing', ago: '' })).toBe('Connected, not synced yet')
    expect(bandStatusLine({ ...base, reconnecting: true })).toBe('Reconnecting')
    expect(bandStatusLine({ ...base, reconnecting: true, state: 'handshaking' })).toBe('Reconnecting')
    expect(bandStatusLine({ ...base, state: 'connecting' })).toBe('Connecting')
    expect(bandStatusLine({ ...base, otherTab: true })).toBe('In use in another Ember tab')
    expect(bandStatusLine(base)).toBe('Synced 3 h ago')
    expect(bandStatusLine({ ...base, ago: '' })).toBe('Not synced yet')
  })
})

describe('the band screen', () => {
  const TEXTS: BandTexts = { autoFailed: AUTO_FAILED, autoNeedsTap: AUTO_NEEDS_TAP, handedOver: HANDED_OVER, notEnabled: NOT_ENABLED_HERE, bandBusy: BAND_STILL_BUSY }
  const IDLE: BandScreenFacts = {
    supported: true,
    state: 'disconnected',
    error: null,
    device: 'real',
    owner: 'none',
    otherTabDownloading: false,
    auto: { running: false, reason: null, message: null },
  }
  const plan = (facts: Partial<BandScreenFacts>) => planBandScreen({ ...IDLE, ...facts }, TEXTS)
  const labels = (p: BandScreenPlan) => p.buttons.map((b) => b.label)
  const main = (p: BandScreenPlan) => p.buttons.filter((b) => b.main).map((b) => b.label)
  const LOST = 'The connection to the band was lost. Hold the band close to this device and tap Reconnect.'
  const BUSY_REFUSAL = 'Another Ember tab is downloading history from the band (240 records so far). Let it finish there, or tap Use the band here to stop it.'
  const CHOOSER_ONLY = 'This tab cannot reach the band without the device chooser. Tap Connect and choose the band.'
  const NEEDS_TAP = AUTO_NEEDS_TAP
  const ATTEMPTS = 'Ember tried to reconnect by itself 3 times in 10 minutes. Tap Reconnect to try again.'

  it('finds the buttons a sentence names', () => {
    expect(tappedButtons(LOST)).toEqual(['Reconnect'])
    expect(tappedButtons(BUSY_REFUSAL)).toEqual(['Use the band here'])
    expect(tappedButtons('Tap the Connect button yourself (the browser only allows it from a tap).')).toEqual(['Connect'])
    expect(tappedButtons(NOT_ENABLED_HERE)).toEqual(['Connect'])
    expect(tappedButtons('Connecting to the band. Tap Reconnect, or tap Connect.')).toEqual(['Reconnect', 'Connect'])
    expect(tappedButtons(null)).toEqual([])
  })

  it('shows a connected band with nothing to tap to connect', () => {
    for (const state of ['ready', 'syncing'] as const) {
      const p = plan({ state, auto: { running: true, reason: null, message: null } })
      expect(p.view).toBe('connected')
      expect(p.buttons).toEqual([])
      expect(p.problem).toBeNull()
    }
  })

  it('says Reconnecting, with no Reconnect button, while Ember reconnects by itself', () => {
    for (const state of ['disconnected', 'connecting', 'handshaking'] as const) {
      const p = plan({ state, auto: { running: true, reason: null, message: null } })
      expect(p.view).toBe('reconnecting')
      expect(p.buttons).toEqual([])
      expect(p.problem).toBeNull()
      expect(p.checklist).toBe(false)
    }
    expect(connectingText('disconnected', true)).toEqual({ title: 'Reconnecting to your band', detail: 'Looking for your band. Keep it close to this device.' })
    expect(connectingText('connecting', true)?.title).toBe('Reconnecting to your band')
    expect(connectingText('handshaking', true)?.detail).toBe('Greeting the band. A few seconds.')
    // While the greeting waits for the band to finish an earlier transfer, the screen says so, with the seconds left (D2, IPH-3).
    expect(connectingText('handshaking', true, 14)?.detail).toBe('Waiting for the band to finish an earlier transfer, about 14\u00a0s.')
    expect(connectingText('handshaking', false, 9)).toEqual({ title: 'Greeting the band', detail: 'Waiting for the band to finish an earlier transfer, about 9\u00a0s.' })
    expect(connectingText('handshaking', true, 0)?.detail).toBe('Greeting the band. A few seconds.')
    expect(connectingText('handshaking', false, null)?.detail).toBe('A few seconds, sometimes up to 20 when the band is slow to answer.')
    expect(connectingText('connecting', true, 14)?.detail).toBe('Opening the connection. This can take up to 20 seconds.')
    expect(connectingText('requesting', false)?.title).toBe('Choose your band in the list')
    expect(connectingText('idle', false)).toBeNull()
    expect(plan({ state: 'connecting' }).view).toBe('connecting')
  })

  it('says plainly that another tab has the band, with Use the band here as the only main action', () => {
    const idle = plan({ owner: 'other-tab', error: HANDED_OVER })
    expect(idle.view).toBe('other-tab')
    expect(idle.otherTab?.title).toBe('Another Ember tab has the band')
    expect(idle.otherTab?.text).toBe('Only one Ember tab can use the band at a time. Switch to that tab, or tap Use the band here to move the band to this tab.')
    expect(idle.problem).toBeNull()
    expect(labels(idle)).toEqual(['Use the band here'])
    expect(idle.checklist).toBe(false)

    const downloading = plan({ owner: 'other-tab', otherTabDownloading: true, error: BUSY_REFUSAL, auto: { running: false, reason: 'other-tab', message: 'Another Ember tab has the band.' } })
    expect(downloading.otherTab?.text).toMatch(/^That tab is downloading history from the band\. If you tap Use the band here, that download stops; everything it received so far is kept/)
    expect(downloading.problem).toBeNull()
    expect(labels(downloading)).toEqual(['Use the band here'])

    // Use the band here could not reach the band without the chooser: say so, and offer Connect below it.
    const chooser = plan({ owner: 'other-tab', error: CHOOSER_ONLY, state: 'idle' })
    expect(chooser.problem).toEqual({ tone: 'info', title: 'Not connected', text: CHOOSER_ONLY, steps: false })
    expect(chooser.buttons).toEqual([
      { action: 'use-here', label: 'Use the band here', main: true },
      { action: 'connect', label: 'Connect', main: false },
    ])

    // An older failure of this tab is not news while another tab has the band.
    expect(plan({ owner: 'other-tab', error: LOST }).problem).toBeNull()
    expect(plan({ owner: 'other-tab', state: 'error', error: 'The band did not answer.' }).problem).toBeNull()
  })

  it('keeps a band still busy with an earlier transfer calm: Reconnect, without the list of things to try', () => {
    // The handshake waited twice as long as a transfer lasts and wrote nothing (D2).
    const p = plan({ state: 'disconnected', error: BAND_STILL_BUSY })
    expect(p.problem).toEqual({ tone: 'info', title: 'Not connected', text: BAND_STILL_BUSY, steps: false })
    expect(main(p)).toEqual(['Reconnect'])
    expect(tappedButtons(BAND_STILL_BUSY)).toEqual(['Reconnect'])
  })

  it('keeps a failed automatic reconnect calm: Reconnect, without the list of things to try', () => {
    const p = plan({ error: AUTO_FAILED })
    expect(p.view).toBe('not-connected')
    expect(p.problem).toEqual({ tone: 'info', title: 'Not connected', text: AUTO_FAILED, steps: false })
    expect(main(p)).toEqual(['Reconnect'])
    expect(labels(p)).toEqual(['Reconnect', 'Connect', 'Try with a simulated band'])
    expect(p.checklist).toBe(true)

    // The browser refused the morning's automatic reconnect for lack of a tap: Reconnect works from
    // a tap without the chooser, so it is the main button, and nothing else needs trying.
    const tap = plan({ error: AUTO_NEEDS_TAP, auto: { running: false, reason: 'needs-tap', message: AUTO_NEEDS_TAP } })
    expect(tap.problem).toEqual({ tone: 'info', title: 'Not connected', text: AUTO_NEEDS_TAP, steps: false })
    expect(main(tap)).toEqual(['Reconnect'])
    expect(tap.note).toBeNull()
  })

  it('explains a lost connection and a failed handshake with the things to try', () => {
    const lost = plan({ error: LOST })
    expect(lost.problem).toMatchObject({ tone: 'warn', title: 'The connection was lost', steps: true })
    expect(main(lost)).toEqual(['Reconnect'])
    expect(lost.checklist).toBe(false)

    // Ember did not reconnect by itself only because its attempts for these 10 minutes are used up:
    // nothing points at a fault, so the sentence is calm and Reconnect is all there is to do (IPH-1).
    const used = plan({ state: 'disconnected', error: LOST, auto: { running: false, reason: 'attempts-used', message: ATTEMPTS } })
    expect(used.problem).toEqual({ tone: 'info', title: 'The connection was lost', text: LOST, steps: false })
    expect(main(used)).toEqual(['Reconnect'])
    expect(used.note).toBeNull()

    const failed = plan({ state: 'error', error: 'The band did not answer the handshake.' })
    expect(failed.problem).toMatchObject({ tone: 'critical', title: 'The band did not finish connecting', steps: true })
    expect(labels(failed)).toContain('Disconnect')
  })

  it('turns an out-of-date sentence about another tab into what to tap now', () => {
    expect(plan({ error: HANDED_OVER }).problem).toEqual({ tone: 'info', title: 'Not connected', text: 'Another Ember tab had the band. Tap Reconnect to use it here.', steps: false })
    const sample = plan({ device: 'sample', error: BUSY_REFUSAL })
    expect(sample.problem?.text).toBe('Another Ember tab had the band. Tap Connect to use it here.')
    expect(main(sample)).toEqual(['Connect'])
  })

  it('says why Ember will not reconnect by itself, and promotes the button that works', () => {
    const noList = plan({ auto: { running: false, reason: 'no-getDevices', message: 'This browser cannot find the band again by itself. Tap Reconnect.' } })
    expect(noList.note).toBe('This browser cannot find the band again by itself after the page is reloaded. Tap Connect and choose it from the list.')
    expect(labels(noList)).toEqual(['Connect', 'Try with a simulated band'])
    expect(main(noList)).toEqual(['Connect'])

    const notGranted = plan({ auto: { running: false, reason: 'not-granted', message: 'x' } })
    expect(notGranted.note).toMatch(/Tap Connect and choose the band\.$/)
    expect(labels(notGranted)).not.toContain('Reconnect')

    const off = plan({ auto: { running: false, reason: 'off', message: 'Automatic reconnect is off until you connect again.' } })
    expect(off.note).toBe('Automatic reconnect is off for this band until you connect to it by hand.')
    expect(main(off)).toEqual(['Reconnect'])

    const needsTap = plan({ auto: { running: false, reason: 'needs-tap', message: NEEDS_TAP } })
    expect(needsTap.note).toBe(NEEDS_TAP)
    expect(main(needsTap)).toEqual(['Reconnect'])

    const notEnabled = plan({ auto: { running: false, reason: 'needs-tap', message: NOT_ENABLED_HERE } })
    expect(main(notEnabled)).toEqual(['Connect'])
    expect(labels(notEnabled)).toEqual(['Connect', 'Reconnect', 'Try with a simulated band'])

    expect(plan({ auto: { running: false, reason: 'attempts-used', message: ATTEMPTS } }).note).toBe(ATTEMPTS)
    expect(plan({ owner: 'none', auto: { running: false, reason: 'other-tab', message: 'Another Ember tab has the band.' } }).note).toMatch(/Tap Reconnect to use the band here\.$/)
    // A problem on screen already says what to do.
    expect(plan({ error: AUTO_FAILED, auto: { running: false, reason: 'attempts-used', message: ATTEMPTS } }).note).toBeNull()
    // Nothing to say about a band Ember never reconnects to by itself.
    expect(plan({ device: 'sample', auto: { running: false, reason: 'no-band', message: 'x' } }).note).toBeNull()
    expect(plan({ device: null, auto: { running: false, reason: 'no-band', message: 'x' } }).note).toBeNull()
  })

  it('tells a listen-only connection how to sync, with buttons the screen has (IPH-4)', () => {
    const text = noHistoryText('listen')
    expect(text).toBe('Listen-only mode asks the band for nothing, so history is not downloaded. To sync, open Advanced, tap Disconnect, then tap Reconnect.')
    expect(text).not.toMatch(/Reconnect normally/)
    expect(tappedButtons(text)).toEqual(['Reconnect'])
    // Disconnect turns automatic reconnect off for the band, and the screen then offers Reconnect as its main button.
    const after = plan({ state: 'disconnected', auto: { running: false, reason: 'off', message: 'Automatic reconnect is off until you connect again.' } })
    expect(main(after)).toEqual(['Reconnect'])
    expect(noHistoryText('heart-rate')).toBe('This device sends live heart rate only. It has no stored history to download.')
  })

  it('never reconnects the sample band of the demo data', () => {
    const p = plan({ device: 'sample', auto: { running: false, reason: 'no-band', message: 'x' } })
    expect(labels(p)).toEqual(['Connect', 'Try with a simulated band'])
    expect(main(p)).toEqual(['Connect'])
    expect(labels(plan({ device: null }))).toEqual(['Connect', 'Try with a simulated band'])
    // Without Bluetooth only the simulator is left.
    expect(plan({ device: 'sample', supported: false }).buttons).toEqual([{ action: 'simulator', label: 'Try with a simulated band', main: false }])
  })

  it('names the simulated band where a sentence says Reconnect', () => {
    const p = plan({ device: 'simulator', error: LOST })
    expect(labels(p)).toEqual(['Reconnect the simulated band', 'Connect'])
    expect(p.problem?.text).toBe('The connection to the band was lost. Hold the band close to this device and tap Reconnect the simulated band.')
    // A browser without Bluetooth still reconnects the simulator.
    expect(plan({ device: 'simulator', supported: false }).buttons).toEqual([{ action: 'reconnect', label: 'Reconnect the simulated band', main: true }])
  })

  it('shows every button a sentence on the screen names, and one main action', () => {
    const errors = [null, LOST, AUTO_FAILED, AUTO_NEEDS_TAP, BAND_STILL_BUSY, HANDED_OVER, BUSY_REFUSAL, CHOOSER_ONLY, NOT_ENABLED_HERE, 'There is no band to reconnect to yet. Tap Connect and choose your band.', 'No band was chosen. Hold the band close and tap Connect again.']
    const reasons = [null, 'no-band', 'off', 'no-getDevices', 'not-granted', 'needs-tap', 'other-tab', 'attempts-used'] as const
    const messages: Record<string, string> = { 'needs-tap': NEEDS_TAP, 'attempts-used': ATTEMPTS }
    let checked = 0
    for (const device of ['real', 'simulator', 'sample', null] as const) {
      for (const owner of ['none', 'other-tab'] as const) {
        for (const state of ['idle', 'disconnected', 'error'] as const) {
          for (const error of errors) {
            for (const reason of reasons) {
              for (const supported of [true, false]) {
                const p = plan({ device, owner, state, error, supported, auto: { running: false, reason, message: reason ? (messages[reason] ?? null) : null } })
                const shown = [p.problem?.text, p.note, p.otherTab?.text]
                for (const name of shown.flatMap((text) => tappedButtons(text))) {
                  // "Reconnect the simulated band" is named in full where the screen shows that label.
                  const ok = p.buttons.some((b) => b.label === name || b.label.startsWith(`${name} `))
                  if (supported) expect(ok, `${name} in ${JSON.stringify(shown)} with ${labels(p).join(', ')}`).toBe(true)
                }
                if (p.view === 'other-tab') expect(main(p)).toEqual(['Use the band here'])
                if (p.buttons.some((b) => b.action === 'connect' || b.action === 'reconnect' || b.action === 'use-here')) expect(main(p)).toHaveLength(1)
                if (labels(p).includes('Reconnect the simulated band')) expect(shown.join(' ')).not.toMatch(/tap Reconnect(?! the simulated band)/i)
                checked++
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000)
  })
})

describe('nightTimeline', () => {
  const start = T0 + 23 * 60 * MINUTE_MS
  const session = { start, end: start + 480 * MINUTE_MS }

  it('draws a quiet night as one asleep stretch', () => {
    const rows = run(start, 480, () => ({ hr: 52, motion: 4 }))
    const timeline = nightTimeline(rows, session)
    expect(timeline?.coverage).toBe(1)
    expect(timeline?.spans).toEqual([{ start, end: session.end, state: 'asleep' }])
  })

  it('shows a real wake-up and ignores a brief stir', () => {
    const rows = run(start, 480, (i) => {
      if (i >= 200 && i < 215) return { hr: 70, motion: 180 }
      if (i === 300) return { hr: 54, motion: 90 }
      return { hr: 52, motion: 4 }
    })
    const spans = nightTimeline(rows, session)?.spans ?? []
    const awake = spans.filter((s) => s.state === 'awake')
    expect(awake).toHaveLength(1)
    const wake = awake[0]
    expect(wake).toBeDefined()
    if (!wake) return
    // The movement score looks a few minutes either side, so the edges may sit a little outside the burst.
    expect(Math.abs(wake.start - (start + 200 * MINUTE_MS))).toBeLessThanOrEqual(4 * MINUTE_MS)
    expect(Math.abs(wake.end - (start + 215 * MINUTE_MS))).toBeLessThanOrEqual(4 * MINUTE_MS)
    // Spans tile the night without overlap.
    for (let i = 1; i < spans.length; i++) expect(spans[i]?.start).toBe(spans[i - 1]?.end)
  })

  it('counts a still but racing heart as awake', () => {
    const rows = run(start, 480, (i) => (i >= 100 && i < 130 ? { hr: 96, motion: 3 } : { hr: 52, motion: 3 }))
    const awake = (nightTimeline(rows, session)?.spans ?? []).filter((s) => s.state === 'awake')
    expect(awake.length).toBe(1)
  })

  it('gives nothing without movement data', () => {
    expect(nightTimeline(run(start, 480, () => ({ hr: 52, motion: -1 })), session)).toBeNull()
    expect(nightTimeline([], session)).toBeNull()
    expect(nightTimeline(run(start, 480, () => ({ hr: 52, motion: 4 })), { start, end: start })).toBeNull()
    expect(nightTimeline(run(start, 480, () => ({ hr: 52, motion: 4 })), { start: Number.NaN, end: start })).toBeNull()
  })

  it('does not treat a band lying on a table as asleep', () => {
    const rows = run(start, 480, () => ({ hr: 0, motion: 0, n: 0 }))
    expect(nightTimeline(rows, session)).toBeNull()
  })
})

describe('lowestSustainedHr', () => {
  const start = T0
  it('finds the lowest five-minute average', () => {
    const rows = run(start, 120, (i) => ({ hr: i >= 60 && i < 65 ? 46 : 55, motion: 3 }))
    expect(lowestSustainedHr(rows, start, start + 120 * MINUTE_MS)).toBe(46)
  })

  it('ignores a single low minute and off-wrist minutes', () => {
    const rows = run(start, 60, (i) => (i === 30 ? { hr: 40, motion: 3 } : i === 31 ? { hr: 0, motion: 0, n: 0 } : { hr: 55, motion: 3 }))
    const lowest = lowestSustainedHr(rows, start, start + 60 * MINUTE_MS)
    expect(lowest).toBeGreaterThan(50)
    expect(lowest).toBeLessThanOrEqual(55)
  })

  it('is undefined without enough readings or with an implausible result', () => {
    expect(lowestSustainedHr([], start, start + 60 * MINUTE_MS)).toBeUndefined()
    expect(lowestSustainedHr(run(start, 3, () => ({ hr: 50, motion: 3 })), start, start + 60 * MINUTE_MS)).toBeUndefined()
    expect(lowestSustainedHr(run(start, 60, () => ({ hr: 20, motion: 3 })), start, start + 60 * MINUTE_MS)).toBeUndefined()
    expect(lowestSustainedHr(run(start, 60, () => ({ hr: 50, motion: 3 })), start, start)).toBeUndefined()
  })
})

describe('dayHeart', () => {
  it('buckets a day, leaves gaps and keeps the numbers finite', () => {
    const rows = [
      ...run(T0 + 60 * MINUTE_MS, 60, () => ({ hr: 60, motion: 30 })),
      // Off the wrist for an hour.
      ...run(T0 + 120 * MINUTE_MS, 60, () => ({ hr: 0, motion: 0, n: 0 })),
      ...run(T0 + 180 * MINUTE_MS, 60, () => ({ hr: 120, motion: 300 })),
      // The day before and the day after do not count.
      minute(T0 - MINUTE_MS, 200, 0),
      minute(dayBounds(DAY).to, 200, 0),
      // A broken row must not poison anything.
      minute(T0 + 400 * MINUTE_MS, Number.NaN, 0),
    ]
    const day = dayHeart(rows, DAY)
    expect(day.points).toHaveLength(288)
    expect(day.wornMin).toBe(120)
    expect(day.average).toBe(90)
    expect(day.highest).toBe(124)
    expect(day.lowest).toBe(57)
    expect(day.points[12]?.y).toBe(60)
    expect(day.points[24]?.y).toBeNull()
    expect(day.points[36]?.y).toBe(120)
    for (const p of day.points) expect(p.y === null || Number.isFinite(p.y)).toBe(true)
  })

  it('has no figures on a day without readings', () => {
    const day = dayHeart([], DAY)
    expect(day.average).toBeUndefined()
    expect(day.wornMin).toBe(0)
    expect(day.points.every((p) => p.y === null)).toBe(true)
  })

  it('weights a partly worn minute by its seconds', () => {
    const day = dayHeart([minute(T0, 60, 0, 60), minute(T0 + MINUTE_MS, 120, 0, 20)], DAY)
    expect(day.points[0]?.y).toBe(75)
  })
})

describe('zones for the charts', () => {
  const zones = heartZones(190, 50)

  it('stacks the bands edge to edge', () => {
    const bands = zoneBands(zones)
    expect(bands).toHaveLength(5)
    for (let i = 1; i < bands.length; i++) expect(bands[i]?.y0).toBe(bands[i - 1]?.y1)
    expect(bands[0]?.y0).toBe(120)
    expect(bands[4]?.y1).toBe(190)
    expect(bands[2]?.color).toBe('var(--zone-3)')
  })

  it('turns zone minutes into named parts', () => {
    const time = timeInZones([...run(T0, 30, () => ({ hr: 125, motion: 0 })), ...run(T0 + 30 * MINUTE_MS, 10, () => ({ hr: 185, motion: 0 }))], 190, 50)
    const parts = zoneSegments(time, zones)
    expect(parts.map((p) => p.value)).toEqual([30, 0, 0, 0, 10])
    expect(parts[0]?.label).toBe('Zone 1, warm-up')
    expect(zoneSegments({ zones: [Number.NaN, -3, 1.4, 0, 0], below: 0, total: 0 }, zones).map((p) => p.value)).toEqual([0, 0, 1, 0, 0])
  })

  it('fits the chart to a quiet day and reaches into the zones on an active one', () => {
    const quiet = heartDomain(dayHeart(run(T0, 600, () => ({ hr: 62, motion: 0 })), DAY), zones)
    expect(quiet[0]).toBeLessThan(62)
    expect(quiet[1]).toBeLessThan(100)
    const active = heartDomain(dayHeart(run(T0, 600, (i) => ({ hr: i < 300 ? 62 : 112, motion: 0 })), DAY), zones)
    expect(active[1]).toBeGreaterThan(120)
    expect(heartDomain(dayHeart([], DAY), zones)).toEqual([40, 180])
    for (const d of [quiet, active]) expect(d[1] - d[0]).toBeGreaterThanOrEqual(20)
  })
})

describe('trend', () => {
  const span = trendSpan(DAY, 30)

  it('covers every day of the span and marks missing ones', () => {
    expect(span).toEqual({ from: addDays(DAY, -29), to: DAY })
    const rows = [daily(addDays(DAY, -3), { restingHr: 52 }), daily(addDays(DAY, -1), { restingHr: 56 }), daily(DAY, { restingHr: 54 }), daily(addDays(DAY, -40), { restingHr: 99 })]
    const t = trend(rows, span.from, span.to, 'restingHr')
    expect(t.points).toHaveLength(30)
    expect(t.count).toBe(3)
    expect(t.latest).toBe(54)
    expect(t.usual).toBe(54)
    expect(t.points[28]?.y).toBe(56)
    expect(t.points[27]?.y).toBeNull()
  })

  it('needs three nights for a usual level', () => {
    const rows = [daily(addDays(DAY, -1)), daily(DAY)]
    expect(trend(rows, span.from, span.to, 'hrvMs').usual).toBeUndefined()
    expect(trend(rows, span.from, span.to, 'sleepMin').usual).toBeUndefined()
    expect(trend([], span.from, span.to, 'sleepMin')).toMatchObject({ count: 0 })
  })

  it('uses the median for sleep and skips unusable values', () => {
    const rows = [daily(addDays(DAY, -3), { sleepMin: 400 }), daily(addDays(DAY, -2), { sleepMin: 460 }), daily(addDays(DAY, -1), { sleepMin: 430 }), daily(DAY, { sleepMin: Number.NaN })]
    const t = trend(rows, span.from, span.to, 'sleepMin')
    expect(t.usual).toBe(430)
    expect(t.count).toBe(3)
    expect(t.latest).toBe(430)
  })
})

describe('recoveryBreakdown', () => {
  const history = Array.from({ length: 20 }, (_, i) => daily(addDays(DAY, -(20 - i))))

  it('explains a scored night against its baseline', () => {
    const day = daily(DAY, { hrvMs: 75, restingHr: 50, sleepScore: 90 })
    const b = recoveryBreakdown(day, [...history, day], DAY)
    expect(b.stage).toBe('trusted')
    expect(b.baseline?.nights).toBe(20)
    expect(b.result.score).toBeGreaterThan(70)
    const byKey = Object.fromEntries(b.rows.map((r) => [r.key, r]))
    expect(byKey.hrv?.effect).toBe('raises')
    expect(byKey.hrv?.value).toBe('75 ms')
    expect(byKey.hrv?.against).toBe('baseline 60 ms')
    expect(byKey.restingHr?.effect).toBe('raises')
    expect(byKey.restingHr?.against).toBe('baseline 54 bpm')
    // No breathing rate was measured, so it is not part of the score.
    expect(byKey.respRate?.effect).toBe('not-used')
    expect(byKey.sleep?.effect).toBe('raises')
    // Sleep alone: 100 / (1 + e^-(-1.5 + 2.494 x 0.9)) = 67.8.
    expect(b.sleepOnlyScore).toBe(68)
  })

  it('shows what pulled a score down', () => {
    const day = daily(DAY, { hrvMs: 42, restingHr: 61, sleepScore: 50 })
    const b = recoveryBreakdown(day, [...history, day], DAY)
    const byKey = Object.fromEntries(b.rows.map((r) => [r.key, r]))
    expect(byKey.hrv?.effect).toBe('lowers')
    expect(byKey.restingHr?.effect).toBe('lowers')
    expect(byKey.sleep?.effect).toBe('lowers')
    expect(b.result.score).toBeLessThan(34)
  })

  it('calls a night at baseline about usual', () => {
    const day = daily(DAY)
    const b = recoveryBreakdown(day, [...history, day], DAY)
    expect(b.rows.find((r) => r.key === 'hrv')?.effect).toBe('neutral')
    expect(b.rows.find((r) => r.key === 'restingHr')?.effect).toBe('neutral')
  })

  it('has no score while calibrating or without a night, and never invents numbers', () => {
    const young = recoveryBreakdown(daily(DAY), history.slice(-2), DAY)
    expect(young.stage).toBe('calibrating')
    expect(young.result.score).toBeUndefined()
    expect(young.sleepOnlyScore).toBeUndefined()
    expect(young.rows.every((r) => r.effect === 'not-used')).toBe(true)

    const none = recoveryBreakdown(null, history, DAY)
    expect(none.result.state).toBe('insufficient_data')
    expect(none.rows.map((r) => r.value)).toEqual(['–', '–', '–', '–'])

    const broken = recoveryBreakdown(daily(DAY, { hrvMs: Number.NaN, restingHr: Number.POSITIVE_INFINITY }), history, DAY)
    expect(broken.result.score).toBeUndefined()
    for (const row of broken.rows) expect(row.value).not.toMatch(/NaN|Infinity/)
  })

  it('does not let the scored night into its own baseline', () => {
    const day = daily(DAY, { hrvMs: 120 })
    const withDay = recoveryBreakdown(day, [...history, day], DAY)
    const without = recoveryBreakdown(day, history, DAY)
    expect(withDay.baseline).toEqual(without.baseline)
  })

  it('has words for every effect', () => {
    expect(effectLabel('raises')).toBe('Raises the score')
    expect(effectLabel('lowers')).toBe('Lowers the score')
    expect(effectLabel('neutral')).toBe('About usual')
    expect(effectLabel('not-used')).toBe('Not used')
  })
})

describe('liveLine', () => {
  const now = 1_800_000_000_000
  const series = Array.from({ length: 120 }, (_, i) => ({ t: now - (119 - i) * 1000, hr: 60 + (i % 2) }))

  it('draws the readings and marks the newest', () => {
    const line = liveLine(series, now, 300, 56)
    expect(line.path.startsWith('M')).toBe(true)
    expect(line.end?.x).toBeCloseTo(296, 0)
    expect(line.path).not.toMatch(/NaN|Infinity/)
  })

  it('keeps a one-beat change small', () => {
    const line = liveLine(series, now, 300, 56)
    const ys = [...line.path.matchAll(/[ML][\d.]+,([\d.]+)/g)].map((m) => Number(m[1]))
    // 1 bpm of a 24 bpm range over 48 px of height is 2 px.
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(2.1)
  })

  it('lifts the pen across a pause and for off-wrist readings', () => {
    const paused = [...series.slice(0, 40), ...series.slice(80)]
    expect((liveLine(paused, now, 300, 56).path.match(/M/g) ?? []).length).toBe(2)
    const off = series.map((p, i) => (i >= 50 && i < 60 ? { ...p, hr: 0 } : p))
    expect((liveLine(off, now, 300, 56).path.match(/M/g) ?? []).length).toBe(2)
  })

  it('draws nothing without readings or room', () => {
    expect(liveLine([], now, 300, 56)).toEqual({ path: '', end: null })
    expect(liveLine(series.map((p) => ({ ...p, hr: 0 })), now, 300, 56)).toEqual({ path: '', end: null })
    expect(liveLine(series, now, 0, 56)).toEqual({ path: '', end: null })
    expect(liveLine(series, Number.NaN, 300, 56)).toEqual({ path: '', end: null })
  })
})

describe('mainSleep', () => {
  it('prefers the hand-entered night and never a nap', () => {
    const nap = { id: 'n', isNap: true, method: 'motion+hr' as const }
    const auto = { id: 'a', isNap: false, method: 'motion+hr' as const }
    const manual = { id: 'm', isNap: false, method: 'manual' as const }
    expect(mainSleep([nap, auto, manual])?.id).toBe('m')
    expect(mainSleep([nap, auto])?.id).toBe('a')
    expect(mainSleep([nap])).toBeUndefined()
    expect(mainSleep([])).toBeUndefined()
  })
})

describe('alarmBlockedReason', () => {
  it('says nothing where the browser can reach the band', () => {
    expect(alarmBlockedReason('ok')).toBeNull()
  })

  it('sends the Home Screen app and other iPhone browsers to Safari', () => {
    expect(alarmBlockedReason('ios-home-screen')).toMatch(/Safari.*Home Screen app can't reach the band/)
    expect(alarmBlockedReason('ios-other-browser')).toMatch(/Safari/)
    expect(alarmBlockedReason('ios-needs-extension')).toMatch(/beacio/)
  })

  it('has a sentence for every other browser', () => {
    for (const hint of ['unsupported-browser', 'insecure-context'] as const) expect(alarmBlockedReason(hint)).toMatch(/Bluetooth/)
  })
})
