import { describe, expect, it } from 'vitest'
import type { TimeZoneLike } from '@/band/alarmtime'
import { buildBandCheck, newCheckFacts, type BandCheck, type CheckFacts } from '@/band/check'
import { ALARM_CAVEAT, ALARM_NEEDS_CONNECTION, ALARM_UNSUPPORTED_OTHER, ALARM_UNSUPPORTED_WHOOP4, BUZZ_ALARM_GAP_MS, BUZZ_MIN_BATTERY } from '@/band/client'
import type { AlarmLastResult, AutoSyncStatus, BandAlarmSnapshot } from '@/band/useBand'
import {
  ALARM_BUTTONS,
  ALARM_EVERY_DAY,
  ALARM_SET_AGAIN_HINT,
  AUTO_DOWNLOAD_NOTE,
  alarmAsked,
  alarmCard,
  alarmForm,
  alarmStatus,
  alarmWhen,
  autoDownloadLine,
  bandCheckView,
  setAgainHint,
  type AlarmFacts,
} from './logic'

/** The owner's time zone in winter: UTC-7. */
const ZONE: TimeZoneLike = { offsetMinutes: () => -420 }
/** A local time in that zone, as an instant (ms). */
const local = (y: number, m: number, d: number, h: number, min: number) => Date.UTC(y, m - 1, d, h, min) + 7 * 3_600_000
const MIN = 60_000

/**
 * A time and a day as this device writes them, worked out apart from the code under test: the
 * platform's own formatter with the real zone (America/Denver is UTC-7 in December). On the
 * owner's iPhone (en-US) that is "6:30 AM" and "Sun, Dec 20".
 */
const clock = (ms: number) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'America/Denver' }).format(ms)
const day = (ms: number) => new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'America/Denver' }).format(ms)
/** The tests run in en-US unless the machine says otherwise; the owner's format is checked word for word there. */
const EN_US = new Intl.DateTimeFormat().resolvedOptions().locale === 'en-US'

const TEXTS = { needsConnection: ALARM_NEEDS_CONNECTION }
const LIMITS = { minBattery: BUZZ_MIN_BATTERY, alarmGapMs: BUZZ_ALARM_GAP_MS }

/** Saturday 19 December 2026, 21:00 local. */
const NOW = local(2026, 12, 19, 21, 0)
/** Sunday 20 December 2026, 06:30 local: the example of the alarm evidence. */
const WAKE = local(2026, 12, 20, 6, 30)

type AlarmSnap = AlarmFacts['alarm']

function snap(over: Partial<AlarmSnap> = {}): AlarmSnap {
  return {
    supported: 'yes',
    reason: null,
    asked: null,
    band: { state: 'none', wakeAt: null, at: null },
    busy: false,
    last: null,
    lastRan: null,
    notice: null,
    ...over,
  }
}

function armed(state: BandAlarmSnapshot['band']['state'], repeat: 'once' | 'daily' = 'once', wakeAt = WAKE, enabled = true): AlarmSnap {
  return snap({ asked: { time: '06:30', repeat, enabled }, band: { state, wakeAt, at: NOW - 5 * MIN } })
}

function facts(over: Partial<AlarmFacts> = {}): AlarmFacts {
  return { alarm: snap(), view: 'connected', mode: 'full', downloading: false, battery: 68, now: NOW, zone: ZONE, ...over }
}

const card = (over: Partial<AlarmFacts> = {}) => alarmCard(facts(over), TEXTS, LIMITS)

/** Every sentence the card can show for an alarm, as one block of text. */
function allText(view: ReturnType<typeof alarmCard>): string {
  return [view.reason, view.status?.title, ...(view.status?.lines ?? []), view.ran, view.notice, view.asked, view.disabled, view.result?.text, view.buzzDisabled, view.buzzResult?.text]
    .filter(Boolean)
    .join(' ')
}

/** Words the alarm must never be described with (the owner's alarm brief). */
const NEVER = /will vibrate|will wake you|buzzes once|even if your phone is away|you were woken|alarm set\b|no alarm/i

describe('the alarm in words', () => {
  it('uses the instant of the evidence: 06:30 on 20 December 2026 at UTC-7', () => {
    expect(WAKE / 1000).toBe(1797773400)
  })

  it('says when an alarm is or was due, by the local day', () => {
    expect(alarmWhen(WAKE, NOW, ZONE)).toBe(`${clock(WAKE)} tomorrow`)
    const evening = local(2026, 12, 19, 22, 15)
    expect(alarmWhen(evening, NOW, ZONE)).toBe(`${clock(evening)} today`)
    expect(alarmWhen(local(2026, 12, 21, 6, 30), NOW, ZONE)).toBe(`${clock(WAKE)} the day after tomorrow`)
    expect(alarmWhen(local(2026, 12, 18, 6, 30), NOW, ZONE)).toBe(`${clock(WAKE)} yesterday`)
    const wednesday = local(2026, 12, 16, 6, 30)
    expect(alarmWhen(wednesday, NOW, ZONE)).toBe(`${clock(WAKE)} on ${day(wednesday)}`)
  })

  it.runIf(EN_US)('writes times the way the owner\'s iPhone does: 12-hour, with AM and PM', () => {
    expect(alarmWhen(WAKE, NOW, ZONE)).toBe('6:30 AM tomorrow')
    expect(alarmWhen(local(2026, 12, 19, 22, 15), NOW, ZONE)).toBe('10:15 PM today')
    expect(alarmWhen(local(2026, 12, 16, 6, 30), NOW, ZONE)).toBe('6:30 AM on Wed, Dec 16')
    expect(alarmAsked({ time: '18:45', repeat: 'once' })).toBe('6:45 PM, once')
    expect(alarmForm({ time: '18:45', daily: false }, { primary: 'Set alarm' }, null, local(2026, 12, 19, 8, 20), ZONE).hint).toBe('For 6:45 PM today.')
    expect(alarmForm({ time: '00:00', daily: false }, { primary: 'Set alarm' }, null, NOW, ZONE).hint).toBe('For 12:00 AM tomorrow.')
    expect(alarmStatus(armed('confirmed'), NOW, ZONE)?.title).toBe('The band accepted an alarm for 6:30 AM tomorrow.')
  })

  it('writes what was asked for apart from the band', () => {
    expect(alarmAsked({ time: '06:30', repeat: 'daily' })).toBe(`${clock(WAKE)}, every day`)
    expect(alarmAsked({ time: '18:05', repeat: 'once' })).toBe(`${clock(local(2026, 12, 19, 18, 5))}, once`)
  })

  it('says the band accepted the alarm, and whether it read back the same time', () => {
    expect(alarmStatus(armed('confirmed'), NOW, ZONE)).toEqual({
      tone: 'info',
      title: `The band accepted an alarm for ${clock(WAKE)} tomorrow.`,
      lines: ['Ember read it back, and the band reported the same time.'],
    })
    expect(alarmStatus(armed('accepted'), NOW, ZONE)).toEqual({ tone: 'info', title: `The band accepted an alarm for ${clock(WAKE)} tomorrow.`, lines: ["Ember couldn't read the alarm back."] })
  })

  it('says an alarm time has passed, never that it ran', () => {
    const later = local(2026, 12, 20, 7, 0)
    expect(alarmStatus(armed('confirmed'), later, ZONE)).toEqual({ tone: 'info', title: `The alarm time Ember sent the band, ${clock(WAKE)} today, has passed.`, lines: [] })
    expect(alarmStatus(armed('confirmed', 'daily'), later, ZONE)?.lines).toEqual(['Ember sets the next one when it connects to the band.'])
    expect(alarmStatus(armed('unknown'), later, ZONE)?.title).toBe(`The alarm time Ember sent the band, ${clock(WAKE)} today, has passed.`)
  })

  it('says when Ember sets the next daily alarm, as true while the band is connected as when it is not', () => {
    const later = local(2026, 12, 20, 7, 5)
    const title = `The alarm time Ember sent the band, ${clock(WAKE)} today, has passed.`
    const lines = (facts: Partial<AlarmFacts>) => card({ alarm: armed('confirmed', 'daily'), now: later, ...facts }).status
    // Not connected, or connected in a way that sends the band nothing: at the next connection.
    expect(lines({ view: 'not-connected', mode: null })).toEqual({ tone: 'info', title, lines: ['Ember sets the next one when it connects to the band.'] })
    expect(lines({ view: 'other-tab', mode: null })?.lines).toEqual(['Ember sets the next one when it connects to the band.'])
    expect(lines({ mode: 'listen' })?.lines).toEqual(['Ember sets the next one when it connects to the band.'])
    // Connected, the morning's download running: when it ends.
    expect(lines({ downloading: true })).toEqual({ tone: 'info', title, lines: ['Ember sets the next one when this download ends.'] })
    // Connected, nothing running: in a few minutes (the controller waits 10 minutes after the alarm time).
    expect(lines({})?.lines).toEqual(['Ember sets the next one in a few minutes.'])
    // The renewal failed on this connection: at the next one; the notice says what to do meanwhile.
    const failed = card({ alarm: { ...armed('confirmed', 'daily'), notice: 'The band didn’t answer.' }, now: later })
    expect(failed.status?.lines).toEqual(['Ember tries again when it next connects to the band.'])
    // A one-time alarm has no next one.
    expect(card({ alarm: armed('confirmed', 'once'), now: later, downloading: true }).status?.lines).toEqual([])
  })

  it('says what is not known, and what may still happen', () => {
    expect(alarmStatus(armed('unknown'), NOW, ZONE)).toEqual({
      tone: 'warn',
      title: `The band didn't answer, so Ember can't tell whether the alarm for ${clock(WAKE)} tomorrow was set.`,
      lines: ['Keep a phone alarm, and set the alarm again while the band is connected.'],
    })
    expect(alarmStatus(armed('not-confirmed', 'once', WAKE, false), NOW, ZONE)).toEqual({
      tone: 'warn',
      title: `The band didn't confirm that it cleared the alarm, so it may still go off at ${clock(WAKE)} tomorrow.`,
      lines: ['Keep the band connected and tap Turn off again.'],
    })
    // Once its time has passed it cannot go off at that time any more.
    expect(alarmStatus(armed('not-confirmed', 'once', WAKE, false), local(2026, 12, 20, 7, 0), ZONE)).toBeNull()
  })

  it('says the band did not take it, or cleared it', () => {
    expect(alarmStatus(armed('refused'), NOW, ZONE)).toEqual({ tone: 'warn', title: `The band didn't take the alarm for ${clock(WAKE)} tomorrow.`, lines: [] })
    expect(alarmStatus(armed('refused', 'daily'), NOW, ZONE)?.lines).toEqual(['Ember tries again when it next connects to the band.'])
    expect(alarmStatus(armed('cleared', 'once', WAKE, false), NOW, ZONE)).toEqual({ tone: 'info', title: 'The band cleared its alarm.', lines: [] })
    expect(alarmStatus(snap(), NOW, ZONE)).toBeNull()
  })

  it('never says more than the band did', () => {
    const states = ['none', 'confirmed', 'accepted', 'refused', 'unknown', 'cleared', 'not-confirmed'] as const
    for (const state of states) {
      for (const repeat of ['once', 'daily'] as const) {
        for (const now of [NOW, local(2026, 12, 20, 7, 0)]) {
          const view = alarmCard(facts({ alarm: armed(state, repeat), now }), TEXTS, LIMITS)
          expect(allText(view)).not.toMatch(NEVER)
        }
      }
    }
    // (The caveat itself says "can't promise it will vibrate", which is the point.)
    expect(ALARM_EVERY_DAY).not.toMatch(NEVER)
  })
})

describe('the alarm card', () => {
  it('shows only the reason for a band without an alarm Ember can use', () => {
    const whoop4 = card({ alarm: snap({ supported: 'no', reason: ALARM_UNSUPPORTED_WHOOP4 }) })
    expect(whoop4).toMatchObject({ usable: false, reason: ALARM_UNSUPPORTED_WHOOP4, status: null, turnOff: false })
    expect(card({ alarm: snap({ supported: 'no', reason: ALARM_UNSUPPORTED_OTHER }) }).reason).toBe(ALARM_UNSUPPORTED_OTHER)
    expect(card({ alarm: snap({ supported: 'unknown', reason: null }), view: 'not-connected' }).reason).toBe(ALARM_NEEDS_CONNECTION)
  })

  it('can be used on a WHOOP 5.0 connected normally in this tab', () => {
    const view = card()
    expect(view).toMatchObject({ usable: true, disabled: null, buzzDisabled: null, primary: ALARM_BUTTONS.set, turnOff: false, status: null, asked: null })
  })

  it('says why it cannot be used, and what to do', () => {
    expect(card({ view: 'not-connected' }).disabled).toBe('Connect to the band to set its alarm.')
    expect(card({ view: 'not-connected' }).buzzDisabled).toBe('Connect to the band to test its buzz.')
    expect(card({ downloading: true }).disabled).toBe('Wait for the download to finish.')
    expect(card({ downloading: true }).buzzDisabled).toBe('Wait for the download to finish.')
    expect(card({ view: 'other-tab' }).disabled).toBe('Another Ember tab has the band. Use the alarm in that tab, or tap Use the band here.')
    expect(card({ view: 'reconnecting' }).disabled).toBe('Wait for the band to finish connecting.')
    // While connected the screen has no Reconnect button: the way back to a full connection goes through Advanced.
    expect(card({ mode: 'listen' }).disabled).toBe('Listen-only mode sends the band nothing. To use the alarm, open Advanced, tap Disconnect, and connect again.')
    expect(card({ mode: 'heart-rate' }).disabled).toBe('This connection gives live heart rate only, so Ember sends the band nothing. To use the alarm, open Advanced, tap Disconnect, and connect again.')
    expect(card({ alarm: snap({ busy: true }) }).disabled).toBe('Ember is waiting for the band to answer.')
  })

  it('keeps what was asked for apart from what the band reported', () => {
    const view = card({ alarm: armed('accepted', 'daily') })
    expect(view.asked).toBe(`${clock(WAKE)}, every day`)
    expect(view.status?.title).toBe(`The band accepted an alarm for ${clock(WAKE)} tomorrow.`)
    expect(view.status?.lines).toEqual(["Ember couldn't read the alarm back."])
    // Off here: nothing is asked for, whatever the band last said.
    expect(card({ alarm: armed('cleared', 'daily', WAKE, false) }).asked).toBeNull()
  })

  it('offers Change only for an alarm the band took that is still ahead', () => {
    expect(card({ alarm: armed('confirmed') })).toMatchObject({ primary: 'Change', turnOff: true, armedAhead: true })
    expect(card({ alarm: armed('accepted') }).primary).toBe('Change')
    expect(card({ alarm: armed('unknown') })).toMatchObject({ primary: 'Set alarm', turnOff: true, armedAhead: false })
    expect(card({ alarm: armed('refused') }).primary).toBe('Set alarm')
    expect(card({ alarm: armed('confirmed', 'daily'), now: local(2026, 12, 20, 7, 0) })).toMatchObject({ primary: 'Set alarm', armedAhead: false })
  })

  it('offers Turn off while an alarm is on, or the band may still hold one ahead', () => {
    expect(card({ alarm: armed('refused', 'daily') }).turnOff).toBe(true)
    expect(card({ alarm: armed('not-confirmed', 'once', WAKE, false) }).turnOff).toBe(true)
    expect(card({ alarm: armed('cleared', 'once', WAKE, false) }).turnOff).toBe(false)
    expect(card({ alarm: armed('confirmed', 'once', WAKE, false), now: local(2026, 12, 20, 7, 0) }).turnOff).toBe(false)
  })

  const lastOf = (action: AlarmLastResult['action'], outcome: AlarmLastResult['outcome'], message: string, at = NOW - MIN): AlarmLastResult => ({ action, outcome, message, at })

  it('shows the band module sentence after a tap, chosen by the outcome', () => {
    const unknown = "The band didn't answer, so Ember can't tell whether the alarm was set. Keep a phone alarm, and set the alarm again while the band is connected."
    const view = card({ alarm: { ...armed('unknown'), last: lastOf('set', 'unknown', unknown) } })
    expect(view.status).toEqual({ tone: 'warn', title: null, lines: [unknown] })
    expect(view.result).toBeNull()

    const cleared = 'The band cleared its alarm. A buzz that is already running stops with a double tap on the band.'
    expect(card({ alarm: { ...armed('cleared', 'once', WAKE, false), last: lastOf('clear', 'cleared', cleared) } }).status).toEqual({ tone: 'info', title: null, lines: [cleared] })

    // A tap that sent nothing leaves the status as it was, and says why under the buttons.
    const blocked = 'The band is still sending history. Wait a few seconds, then set the alarm.'
    const waited = card({ alarm: { ...armed('confirmed'), last: lastOf('set', 'blocked', blocked) } })
    expect(waited.result).toEqual({ tone: 'info', text: blocked })
    expect(waited.status?.title).toBe(`The band accepted an alarm for ${clock(WAKE)} tomorrow.`)

    // An alarm the band took is in the status already.
    const taken = card({ alarm: { ...armed('confirmed'), last: lastOf('set', 'confirmed', `The band accepted an alarm for ${clock(WAKE)} tomorrow. ${ALARM_CAVEAT}`) } })
    expect(taken.result).toBeNull()
    expect(taken.status?.title).toBe(`The band accepted an alarm for ${clock(WAKE)} tomorrow.`)
  })

  it('lets an answer go once it is old, or from another day', () => {
    const blocked = lastOf('set', 'blocked', 'Wait for the band to finish connecting, then set the alarm.', NOW - 11 * MIN)
    expect(card({ alarm: { ...snap(), last: blocked } }).result).toBeNull()
    const lateNight = local(2026, 12, 19, 23, 58)
    const answer = lastOf('set', 'blocked', 'x', lateNight)
    expect(card({ alarm: { ...snap(), last: answer }, now: lateNight + MIN }).result?.text).toBe('x')
    expect(card({ alarm: { ...snap(), last: answer }, now: lateNight + 3 * MIN }).result).toBeNull()
  })

  it('shows the test buzz answer as the band module said it', () => {
    expect(card({ alarm: { ...snap(), last: lastOf('buzz', 'played', 'The band played the test buzz.') } }).buzzResult).toEqual({ tone: 'good', text: 'The band played the test buzz.' })
    const sent = "Ember sent the test buzz, but the band didn't confirm the buzz."
    expect(card({ alarm: { ...snap(), last: lastOf('buzz', 'sent', sent) } }).buzzResult).toEqual({ tone: 'warn', text: sent })
    expect(card({ alarm: { ...snap(), last: lastOf('buzz', 'sent', sent) } }).result).toBeNull()
  })

  it('holds the test buzz back where the band module would refuse it', () => {
    expect(card({ battery: null }).buzzDisabled).toBe("Ember hasn't read the band's battery on this connection, so it won't buzz the band.")
    expect(card({ battery: 19 }).buzzDisabled).toBe("The band's battery is below 20 %, so Ember won't buzz it. Charge the band first.")
    expect(card({ battery: 20 }).buzzDisabled).toBeNull()
    const soon = armed('confirmed', 'once', NOW + 9 * MIN)
    expect(card({ alarm: soon }).buzzDisabled).toBe("It is within 10 minutes of the band's alarm time, so Ember won't buzz the band now.")
    expect(card({ alarm: armed('cleared', 'once', NOW + 9 * MIN, false) }).buzzDisabled).toBeNull()
    // The alarm buttons are not held back by the buzz's limits.
    expect(card({ battery: 5, alarm: soon }).disabled).toBeNull()
  })

  it("shows the band's report that its alarm ran for a day", () => {
    const ran = { at: local(2026, 12, 19, 6, 30), message: `The band reported that its alarm ran at ${clock(WAKE)}.` }
    expect(card({ alarm: { ...armed('confirmed', 'daily'), lastRan: ran } }).ran).toBe(`The band reported that its alarm ran at ${clock(WAKE)}.`)
    expect(card({ alarm: { ...armed('confirmed', 'daily'), lastRan: ran }, now: local(2026, 12, 20, 6, 31) }).ran).toBeNull()
    expect(card({ alarm: { ...armed('confirmed', 'daily'), notice: 'The band didn’t answer.' } }).notice).toBe('The band didn’t answer.')
  })

  it("takes the band's report that its alarm ran over a clock a little behind the band's", () => {
    // The band's clock reached 6:30 AM and it reported the alarm; this device still reads 6:29:59 AM.
    const ran = { at: WAKE, message: `The band reported that its alarm ran at ${clock(WAKE)}.` }
    const view = card({ alarm: { ...armed('confirmed'), lastRan: ran }, now: WAKE - 1000 })
    expect(view.status).toEqual({ tone: 'info', title: `The alarm time Ember sent the band, ${clock(WAKE)} today, has passed.`, lines: [] })
    expect(view.ran).toBe(`The band reported that its alarm ran at ${clock(WAKE)}.`)
    expect(view.armedAhead).toBe(false)
    expect(view.primary).toBe(ALARM_BUTTONS.set)
    // A report from an earlier alarm leaves the next one ahead.
    const earlier = { at: WAKE - 86_400_000, message: `The band reported that its alarm ran at ${clock(WAKE)}.` }
    expect(card({ alarm: { ...armed('confirmed', 'daily'), lastRan: earlier } }).status?.title).toBe(`The band accepted an alarm for ${clock(WAKE)} tomorrow.`)
  })

  it('reads the wake time and says when it would be', () => {
    expect(alarmForm({ time: '06:30', daily: false }, { primary: 'Set alarm' }, null, NOW, ZONE)).toEqual({ valid: true, hint: `For ${clock(WAKE)} tomorrow.`, unchanged: false, label: 'Set alarm' })
    expect(alarmForm({ time: '22:00', daily: false }, { primary: 'Set alarm' }, null, NOW, ZONE).hint).toBe(`For ${clock(local(2026, 12, 19, 22, 0))} today.`)
    // Less than 2 minutes away: the next day's.
    expect(alarmForm({ time: '21:01', daily: false }, { primary: 'Set alarm' }, null, NOW, ZONE).hint).toBe(`For ${clock(local(2026, 12, 20, 21, 1))} tomorrow.`)
    expect(alarmForm({ time: '', daily: false }, { primary: 'Set alarm' }, null, NOW, ZONE)).toEqual({ valid: false, hint: `Choose a wake time, like ${clock(WAKE)}.`, unchanged: false, label: 'Set alarm' })
    const asked = { time: '06:30', repeat: 'daily' as const, enabled: true }
    expect(alarmForm({ time: '06:30', daily: true }, { primary: 'Change' }, asked, NOW, ZONE).unchanged).toBe(true)
    expect(alarmForm({ time: '06:30', daily: false }, { primary: 'Change' }, asked, NOW, ZONE).unchanged).toBe(false)
    expect(alarmForm({ time: '06:45', daily: true }, { primary: 'Change' }, asked, NOW, ZONE).unchanged).toBe(false)
    expect(alarmForm({ time: '06:30', daily: true }, { primary: 'Set alarm' }, asked, NOW, ZONE).unchanged).toBe(false)
  })

  it('offers Set again instead of a Change that has nothing to change, so the same alarm can be sent again by hand', () => {
    const asked = { time: '06:30', repeat: 'daily' as const, enabled: true }
    const view = card({ alarm: armed('confirmed', 'daily') })
    expect(view).toMatchObject({ primary: ALARM_BUTTONS.change, armedAhead: true })
    // Nothing changed: the button reads Set again and stays usable (the card does not disable it).
    expect(alarmForm({ time: '06:30', daily: true }, view, asked, NOW, ZONE)).toMatchObject({ valid: true, unchanged: true, label: 'Set again' })
    // A new time or repeat: Change.
    expect(alarmForm({ time: '06:45', daily: true }, view, asked, NOW, ZONE).label).toBe('Change')
    expect(alarmForm({ time: '06:30', daily: false }, view, asked, NOW, ZONE).label).toBe('Change')
    // No alarm ahead on the band: Set alarm.
    expect(alarmForm({ time: '06:30', daily: true }, card({ alarm: armed('unknown', 'daily') }), asked, NOW, ZONE).label).toBe('Set alarm')
    // The hint after the one about the official WHOOP app names the button as shown.
    expect(ALARM_SET_AGAIN_HINT).toBe("If you've opened it since, tap Set again.")
    expect(ALARM_BUTTONS.again).toBe('Set again')
  })

  it('says to tap Set again only while it can be tapped', () => {
    const daily = armed('confirmed', 'daily')
    const asked = daily.asked
    const form = (view: ReturnType<typeof card>) => alarmForm({ time: '06:30', daily: true }, view, asked, NOW, ZONE)
    const ready = card({ alarm: daily })
    expect(setAgainHint(ready, form(ready))).toBe(true)
    // During a download, without the band, or in a tab that does not have it, Set again is disabled: no hint.
    for (const over of [{ downloading: true }, { view: 'not-connected' as const, mode: null }, { view: 'other-tab' as const, mode: null }, { alarm: { ...daily, busy: true } }]) {
      const view = card({ alarm: daily, ...over })
      expect(view.disabled).not.toBeNull()
      expect(form(view).label).toBe('Set again')
      expect(setAgainHint(view, form(view))).toBe(false)
    }
    // Change (something changed) or Set alarm (nothing ahead on the band): no hint either.
    expect(setAgainHint(ready, alarmForm({ time: '06:45', daily: true }, ready, asked, NOW, ZONE))).toBe(false)
    const passed = card({ alarm: daily, now: local(2026, 12, 20, 7, 0) })
    expect(setAgainHint(passed, alarmForm({ time: '06:30', daily: true }, passed, asked, local(2026, 12, 20, 7, 0), ZONE))).toBe(false)
  })
})

describe('automatic download', () => {
  const status = (over: Partial<AutoSyncStatus>): AutoSyncStatus => ({ enabled: true, running: false, skipped: null, message: null, ...over })

  it('says when it downloads, and that it starts only after a download the person started', () => {
    expect(AUTO_DOWNLOAD_NOTE).toBe(
      'When Ember connects, and every hour while the band stays connected and Ember is open in front. It starts only after a download you started yourself has completed.',
    )
  })

  it('says when Ember is downloading by itself, and why it did not start', () => {
    expect(autoDownloadLine(status({ running: true }), true)).toBe('Ember is downloading by itself now.')
    const never = 'Ember downloads by itself once a download you started has finished. Start the first one yourself and keep Ember open in front until it ends.'
    expect(autoDownloadLine(status({ skipped: 'never-completed', message: never }), true)).toBe(`Not started on this connection. ${never}`)
    expect(autoDownloadLine(status({ skipped: 'recent', message: 'The last download finished less than 15 minutes ago.' }), false)).toBe(
      'Not started on the last connection. The last download finished less than 15 minutes ago.',
    )
  })

  it('says plainly what comes next once the first download the person started has finished', () => {
    const next = 'A download you started has finished, so Ember downloads by itself from the next time it connects.'
    expect(autoDownloadLine(status({ skipped: 'first-finished', message: next }), true)).toBe(next)
    expect(autoDownloadLine(status({ skipped: 'first-finished', message: next }), false)).toBe(next)
  })

  it('adds nothing when the switch is off or nothing was skipped', () => {
    expect(autoDownloadLine(status({}), true)).toBeNull()
    expect(autoDownloadLine(status({ skipped: 'off', message: 'Automatic download is off, so Ember downloads only when you ask.' }), true)).toBeNull()
    expect(autoDownloadLine(status({ enabled: false, skipped: 'recent', message: 'x' }), true)).toBeNull()
  })
})

describe('the band check', () => {
  /** The check of a connection at 14:05 local on 19 December 2026. */
  const AT = local(2026, 12, 19, 14, 5)

  function check(over: Partial<CheckFacts> = {}, now = AT + 20_000, running = false): BandCheck {
    const facts: CheckFacts = {
      ...newCheckFacts(AT, 'whoop5', { outcome: 'complete', at: AT - 2 * 3_600_000, records: 4100 }),
      firmware: '50.41.1.0',
      serviceBattery: 62,
      clockState: 'agrees',
      clockOffsetSeconds: 0.4,
      commands: 'working',
      newestUnix: Math.round((AT - 2 * MIN) / 1000),
      pagesWaiting: 720,
      live: 'arriving',
      ...over,
    }
    return buildBandCheck(facts, now, running)
  }

  const value = (view: ReturnType<typeof bandCheckView>, key: string) => view.rows.find((row) => row.key === key)?.value

  it('shows every row in plain words, with the waiting history labelled an estimate', () => {
    const view = bandCheckView(check(), { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE })
    expect(view.heading).toBe(`Checked when Ember connected, at ${clock(AT)}.`)
    expect(view.rows.map((row) => row.label)).toEqual(['Software', 'Battery', 'Clock', 'Answers Ember', 'Recording', 'Waiting to download', 'Live heart rate', 'Last download'])
    expect(value(view, 'firmware')).toBe('50.41.1.0')
    expect(value(view, 'battery')).toBe('62 %')
    expect(value(view, 'clock')).toBe('Right')
    expect(value(view, 'commands')).toBe('Yes')
    expect(value(view, 'recording')).toBe(`Yes, newest data from ${clock(AT - 2 * MIN)}`)
    expect(value(view, 'waiting')).toBe('About 3 hours of recording (an estimate)')
    expect(value(view, 'liveHeartRate')).toBe('Arriving')
    expect(value(view, 'lastDownload')).toBe('Finished, 2 h ago')
    expect(view.warnings).toBe(0)
    expect(view.rows.every((row) => row.meaning === null)).toBe(true)
  })

  it('says when the last sync ended for a band last synced by an earlier version of Ember, as the screen\'s Last sync does', () => {
    // The live version kept lastSyncAt only: the check has no lastDownload.
    const old = buildBandCheck({ ...newCheckFacts(AT, 'whoop5', null, AT - 59 * MIN), commands: 'working' }, AT + 20_000, false)
    const view = bandCheckView(old, { now: AT + MIN, connected: true, lastDownload: null, lastSyncAt: AT - 59 * MIN, zone: ZONE })
    expect(view.rows.find((row) => row.key === 'lastDownload')).toMatchObject({ value: 'Synced, 1 h ago', status: 'ok' })
    expect(bandCheckView(old, { now: AT, connected: true, lastDownload: null, zone: ZONE }).rows.find((row) => row.key === 'lastDownload')?.value).toBe('Synced, 59 min ago')
    // Once a download of this version has ended, how it ended.
    const after = bandCheckView(old, { now: AT + 5 * MIN, connected: true, lastDownload: { outcome: 'complete', at: AT + 4 * MIN, records: 900 }, lastSyncAt: AT + 4 * MIN, zone: ZONE })
    expect(value(after, 'lastDownload')).toBe('Finished, 1 min ago')
    // Nothing on record: none yet.
    const none = buildBandCheck({ ...newCheckFacts(AT, 'whoop5', null), commands: 'working' }, AT, false)
    expect(value(bandCheckView(none, { now: AT, connected: true, lastDownload: null, lastSyncAt: null, zone: ZONE }), 'lastDownload')).toBe('None yet')
  })

  it('says the time-dependent rows for now, not for when the band was checked', () => {
    const later = AT + 40 * MIN
    const download = { outcome: 'complete', at: AT + 30 * MIN, records: 800 }
    const view = bandCheckView(check(), { now: later, connected: true, lastDownload: download, zone: ZONE })
    expect(value(view, 'lastDownload')).toBe('Finished, 10 min ago')
    // What waited at connect time was downloaded since: no "3 hours" next to a finished download.
    expect(value(view, 'waiting')).toBe('Nothing, as of the last download')
    expect(value(view, 'recording')).toBe(`Yes, newest data from ${clock(AT - 2 * MIN)}`)
    const stopped = bandCheckView(check(), { now: later, connected: true, lastDownload: { outcome: 'link-lost', at: AT + 30 * MIN, records: 10 }, zone: ZONE })
    expect(stopped.rows.find((row) => row.key === 'waiting')).toMatchObject({ value: 'Not known since the last download', status: 'unknown' })
    const trial = bandCheckView(check(), { now: later, connected: true, lastDownload: { outcome: 'dry-run', at: AT + 30 * MIN, records: 56 }, zone: ZONE })
    expect(value(trial, 'waiting')).toBe('About 3 hours of recording (an estimate)')
  })

  it('gives a one-line meaning for each thing that is wrong', () => {
    const view = bandCheckView(check({ serviceBattery: 12, live: 'silent' }), { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE })
    expect(view.warnings).toBe(2)
    expect(view.rows.find((row) => row.key === 'battery')).toMatchObject({ value: '12 %', status: 'warn', meaning: 'Charge the band soon: a band that runs flat stops recording.' })
    expect(view.rows.find((row) => row.key === 'liveHeartRate')?.meaning).toMatch(/^Live heart rate was switched on, but none arrived within 15 seconds\.$/)
    const trouble = bandCheckView(check(), { now: AT + MIN, connected: true, lastDownload: { outcome: 'damaged', at: AT - 3 * MIN, records: 0 }, zone: ZONE })
    expect(trouble.rows.find((row) => row.key === 'lastDownload')).toMatchObject({ status: 'warn', meaning: expect.stringMatching(/^The last download did not finish\./) })
    // Nothing recorded lately: the newest recording as a time of day, like the heading's time.
    const stoppedToday = bandCheckView(check({ newestUnix: Math.round((AT - 8 * 3_600_000) / 1000) }), { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE })
    expect(stoppedToday.rows.find((row) => row.key === 'recording')).toMatchObject({
      value: `Nothing new since ${clock(AT - 8 * 3_600_000)}`,
      status: 'warn',
      meaning: 'The band has stored nothing new for more than 6 hours: it may have run flat or been off the wrist.',
    })
    const stoppedYesterday = bandCheckView(check({ newestUnix: Math.round((AT - 30 * 3_600_000) / 1000) }), { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE })
    expect(value(stoppedYesterday, 'recording')).toBe(`Nothing new since yesterday at ${clock(AT - 30 * 3_600_000)}`)
    expect(value(bandCheckView(check({ newestUnix: null }), { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE }), 'recording')).toBe('Not known')
  })

  it('says which connection it is from', () => {
    expect(bandCheckView(check(), { now: AT + 3 * 3_600_000, connected: false, lastDownload: null, zone: ZONE }).heading).toBe(`Checked the last time Ember connected, at ${clock(AT)}.`)
    expect(bandCheckView(check(), { now: AT + 20 * 3_600_000, connected: false, lastDownload: null, zone: ZONE }).heading).toBe(`Checked the last time Ember connected, yesterday at ${clock(AT)}.`)
    expect(bandCheckView(check(), { now: AT + 3 * 86_400_000, connected: false, lastDownload: null, zone: ZONE }).heading).toBe(`Checked the last time Ember connected, on ${day(AT)} at ${clock(AT)}.`)
    const running = bandCheckView(check({ live: 'not-checked' }, AT + 1000, true), { now: AT + 2000, connected: true, lastDownload: null, zone: ZONE })
    expect(running).toMatchObject({ heading: 'Checking the band now.', running: true })
    expect(value(running, 'liveHeartRate')).toBe('Checking')
  })

  it.runIf(EN_US)('writes its times the way the owner\'s iPhone does', () => {
    expect(bandCheckView(check(), { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE }).heading).toBe('Checked when Ember connected, at 2:05 PM.')
    expect(bandCheckView(check(), { now: AT + 3 * 86_400_000, connected: false, lastDownload: null, zone: ZONE }).heading).toBe('Checked the last time Ember connected, on Sat, Dec 19 at 2:05 PM.')
  })

  it('says when Ember set the clock as a time of day, never "just now" hours later', () => {
    const set = check({ clockState: 'set', clockOffsetSeconds: 95 })
    for (const now of [AT + MIN, AT + 8 * 3_600_000]) {
      const row = bandCheckView(set, { now, connected: true, lastDownload: null, zone: ZONE }).rows.find((r) => r.key === 'clock')
      expect(row).toMatchObject({ value: `Was off; set at ${clock(AT)}`, status: 'ok', meaning: null })
    }
    expect(value(bandCheckView(set, { now: AT + 20 * 3_600_000, connected: false, lastDownload: null, zone: ZONE }), 'clock')).toBe(`Was off; set yesterday at ${clock(AT)}`)
    const stopped = bandCheckView(check({ clockState: 'set', clockOffsetSeconds: null, clockStopped: true }), { now: AT + 8 * 3_600_000, connected: true, lastDownload: null, zone: ZONE })
    expect(stopped.rows.find((r) => r.key === 'clock')).toMatchObject({
      value: `Had stopped; set at ${clock(AT)}`,
      status: 'warn',
      meaning: `The band's clock had stopped, which usually means it was not recording until Ember set the clock at ${clock(AT)}.`,
    })
    expect(JSON.stringify(stopped.rows)).not.toContain('just now')
  })

  it('says live heart rate as something that happened while connected once the band is not connected', () => {
    expect(value(bandCheckView(check(), { now: AT + 10 * MIN, connected: true, lastDownload: null, zone: ZONE }), 'liveHeartRate')).toBe('Arriving')
    const gone = bandCheckView(check(), { now: AT + 10 * MIN, connected: false, lastDownload: null, zone: ZONE })
    expect(gone.heading).toContain('the last time Ember connected')
    expect(gone.rows.find((r) => r.key === 'liveHeartRate')).toMatchObject({ value: 'Arrived while connected', status: 'ok' })
    const silent = bandCheckView(check({ live: 'silent' }), { now: AT + 10 * MIN, connected: false, lastDownload: null, zone: ZONE })
    expect(silent.rows.find((r) => r.key === 'liveHeartRate')).toMatchObject({ value: 'None arrived while connected', status: 'warn' })
    expect(value(bandCheckView(check({ live: 'not-on' }), { now: AT + 10 * MIN, connected: false, lastDownload: null, zone: ZONE }), 'liveHeartRate')).toBe('Not switched on')
  })

  it('says how to connect again without naming a button the screen does not show', () => {
    const noReply = check({ commands: 'no-reply', firmware: null, serviceBattery: null, clockState: 'unknown', clockOffsetSeconds: null, newestUnix: null, pagesWaiting: null, live: 'not-checked' })
    // Not connected: the screen shows Reconnect, or Connect where only the chooser finds the band.
    const away = bandCheckView(noReply, { now: AT + MIN, connected: false, lastDownload: null, zone: ZONE })
    expect(away.rows.find((r) => r.key === 'commands')?.meaning).toBe('The band connected but did not answer. Hold it close to this device and connect again.')
    // Connected (live heart rate only): no Reconnect button, so the way goes through Advanced.
    const here = bandCheckView(noReply, { now: AT + MIN, connected: true, lastDownload: null, zone: ZONE })
    expect(here.rows.find((r) => r.key === 'commands')?.meaning).toBe('The band connected but did not answer. Hold it close to this device, open Advanced, tap Disconnect, and connect again.')
    for (const view of [away, here]) expect(JSON.stringify(view.rows)).not.toMatch(/tap Reconnect/)
  })
})
