import { useEffect, useId, useRef, useState } from 'react'
import { navigate } from '@/app/router'
import {
  ALARM_CAVEAT,
  ALARM_NEEDS_CONNECTION,
  ALARM_OFFICIAL_APP_HINT,
  ALARM_STOP_HINT,
  ALARM_STOP_HINT_SHORT,
  BUZZ_ALARM_GAP_MS,
  BUZZ_MIN_BATTERY,
  band,
  useBandValue,
  type BandAlarmSnapshot,
} from '@/band'
import { Banner, Button, Field, Row, Rows, Section, SettingRow, Tag, Toggle } from '@/ui'
import { ALARM_BUTTONS, ALARM_EVERY_DAY, ALARM_SET_AGAIN_HINT, alarmCard, alarmForm, setAgainHint, type AlarmLine, type AlarmTexts, type BandView } from './logic'
import { useNow } from './parts'

const actions = band.actions
const TEXTS: AlarmTexts = { needsConnection: ALARM_NEEDS_CONNECTION }
const LIMITS = { minBattery: BUZZ_MIN_BATTERY, alarmGapMs: BUZZ_ALARM_GAP_MS }
/** The wake time the field starts with before any alarm was set. */
const FIRST_WAKE = '06:30'

type AlarmTap = 'set' | 'repeat' | 'clear' | 'buzz'

/** A short line under a button: why it cannot be used, or the band module's answer to the last tap. */
function Line({ id, line }: { id?: string; line: AlarmLine | string | null }) {
  if (!line) return null
  const text = typeof line === 'string' ? line : line.text
  const tone = typeof line === 'string' ? 'info' : line.tone
  return (
    <p id={id} role="status" className={`t-small recover-alarm__line recover-alarm__line--${tone}`}>
      {text}
    </p>
  )
}

/**
 * The band's own alarm (WHOOP 5.0): what the band reported apart from what was asked for, the
 * wake time and Every day, Set alarm or Change (Set again with nothing changed), Turn off and Test
 * buzz. Every command is sent only from a tap here; the card says why it cannot be used while the
 * band is not connected, while it downloads, and in a tab that does not have the band. While an
 * alarm is on, Every day shows its repeat and changes it at once (nothing is sent to the band for
 * that); otherwise it goes with Set alarm. `preview` (development only) shows the card as it is
 * for another band.
 */
export function AlarmCard({
  view,
  preview = null,
  scrollTo = false,
  elsewhere = null,
  compact = false,
}: {
  view: BandView
  preview?: Pick<BandAlarmSnapshot, 'supported' | 'reason'> | null
  /** Brings the card into view once, as the screen opens (from the Recover screen's Band alarm row). */
  scrollTo?: boolean
  /** Where the alarm is set when this browser cannot reach the band; the card then says only that. */
  elsewhere?: string | null
  /** On the Today screen: the time, Every day and the buttons; the caveat and Test buzz stay on the band screen, a tap away. */
  compact?: boolean
}) {
  const snapshot = useBandValue((s) => s.alarm)
  const mode = useBandValue((s) => s.mode)
  const downloading = useBandValue((s) => s.sync.running || s.state === 'syncing' || s.work.download || s.autoSync.running)
  const battery = useBandValue((s) => s.battery)
  // Drawn again at least every 15 seconds, and each drawing reads the clock itself: what the band
  // reports is never read against an older time (an alarm that just ran would still look ahead).
  useNow(15_000)
  const now = Date.now()
  const alarm = preview ? { ...snapshot, ...preview } : snapshot
  const card = alarmCard({ alarm, view, mode, downloading, battery, now }, TEXTS, LIMITS)

  const asked = snapshot.asked
  const [time, setTime] = useState(asked?.time ?? FIRST_WAKE)
  const [daily, setDaily] = useState(asked?.repeat === 'daily')
  // What was asked for changed (a tap here, or another tab): the fields show it.
  const askedTime = asked?.time
  const askedRepeat = asked?.repeat
  useEffect(() => {
    if (askedTime === undefined || askedRepeat === undefined) return
    setTime(askedTime)
    setDaily(askedRepeat === 'daily')
  }, [askedTime, askedRepeat])

  const [running, setRunning] = useState<AlarmTap | null>(null)
  // After a tap the band answered, the card scrolls its report into view where the tap left it out of sight.
  const statusRef = useRef<HTMLDivElement>(null)
  const [reveal, setReveal] = useState(0)
  useEffect(() => {
    if (reveal === 0) return
    const calm = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    statusRef.current?.scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' })
  }, [reveal])

  /** Runs an alarm action straight from the tap; the band module decides and answers, and never rejects. */
  const tap = (key: AlarmTap, run: () => Promise<{ outcome: string } | boolean>) => {
    if (running !== null) return
    setRunning(key)
    void run()
      .then((result) => {
        if (typeof result === 'object' && key !== 'buzz' && result.outcome !== 'blocked' && result.outcome !== 'unsupported') setReveal((n) => n + 1)
      })
      .finally(() => setRunning(null))
  }

  const reasonId = useId()
  const buzzId = useId()

  // Opened to set the alarm: the card is scrolled to once, after the screen has laid itself out.
  const anchorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!scrollTo) return
    const timer = window.setTimeout(() => {
      const calm = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      anchorRef.current?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' })
    }, 120)
    return () => window.clearTimeout(timer)
  }, [scrollTo])

  if (elsewhere !== null || !card.usable) {
    return (
      <div ref={anchorRef} id="band-alarm" className="recover-alarm-anchor">
        <Section title="Band alarm">
          <p className="t-muted">{elsewhere ?? card.reason}</p>
        </Section>
      </div>
    )
  }

  const form = alarmForm({ time, daily }, card, asked, now)
  const busy = running !== null
  // While an alarm is on, the switch is its repeat as kept, never a different one from "You asked for".
  const alarmOn = card.asked !== null && asked !== null
  const everyDay = alarmOn ? asked.repeat === 'daily' : daily
  const setEveryDay = (on: boolean) => {
    if (!alarmOn) {
      setDaily(on)
      return
    }
    tap('repeat', () => actions.setAlarmRepeat(on ? 'daily' : 'once'))
  }
  const underButtons = card.disabled ?? card.result
  // A reason the alarm buttons share is said once, under them; under Test buzz only what is its own.
  const underBuzz = card.disabled !== null ? card.buzzResult : (card.buzzDisabled ?? card.buzzResult)
  const buzzDescribedBy = underBuzz ? buzzId : card.disabled !== null ? reasonId : undefined
  const status = card.status

  return (
    <div ref={anchorRef} id="band-alarm" className="recover-alarm-anchor">
      <Section title="Band alarm" action={<Tag>Experimental</Tag>}>
        <div className="stack">
          <div ref={statusRef} className="recover-alarm__status stack stack--tight" aria-live="polite">
            {status ? (
              <Banner kind={status.tone === 'warn' ? 'warn' : 'info'} title={status.title ?? undefined}>
                {[...status.lines, card.armedAhead ? ALARM_OFFICIAL_APP_HINT : null, setAgainHint(card, form) ? ALARM_SET_AGAIN_HINT : null].filter(Boolean).join(' ')}
              </Banner>
            ) : null}
            {card.ran ? <p className="t-small">{card.ran}</p> : null}
            {card.notice ? <Banner kind="warn">{card.notice}</Banner> : null}
            {card.asked ? (
              <Rows className="recover-device">
                <Row label="You asked for" value={card.asked} />
              </Rows>
            ) : null}
          </div>

          {compact ? null : <p className="t-small t-muted">{ALARM_CAVEAT}</p>}

          <Field label="Wake time" hint={form.hint}>
            {({ id, describedBy }) => (
              <div className="input">
                <input id={id} className="input__control recover-alarm__time" type="time" step={60} required value={time} onChange={(e) => setTime(e.target.value)} aria-describedby={describedBy} />
              </div>
            )}
          </Field>

          <div className="recover-switch">
            <SettingRow title="Every day" description={ALARM_EVERY_DAY}>
              <Toggle
                label="Every day"
                checked={everyDay}
                disabled={card.disabled !== null || busy}
                aria-describedby={card.disabled !== null ? reasonId : undefined}
                onChange={setEveryDay}
              />
            </SettingRow>
          </div>

          <div className="recover-actions">
            <Button
              block
              loading={running === 'set'}
              disabled={card.disabled !== null || busy || !form.valid}
              aria-describedby={underButtons ? reasonId : undefined}
              onClick={() => tap('set', () => actions.setAlarm(time, everyDay ? 'daily' : 'once'))}
            >
              {form.label}
            </Button>
            {card.turnOff ? (
              <Button
                block
                variant="ghost"
                loading={running === 'clear'}
                disabled={card.disabled !== null || busy}
                aria-describedby={underButtons ? reasonId : undefined}
                onClick={() => tap('clear', () => actions.clearAlarm())}
              >
                {ALARM_BUTTONS.off}
              </Button>
            ) : null}
            <Line id={reasonId} line={underButtons} />
          </div>

          {/* The band took only the 30-second buzz the last time (its answer said so): the line says that one. */}
          <p className="t-small t-muted">{snapshot.last?.message.endsWith(ALARM_STOP_HINT_SHORT) ? ALARM_STOP_HINT_SHORT : ALARM_STOP_HINT}</p>

          {compact ? (
            <Button block variant="ghost" onClick={() => navigate('/recover/band?show=alarm')}>
              Test buzz and more
            </Button>
          ) : (
            <div className="recover-alarm__buzz stack stack--tight">
              <p className="t-small t-muted">Test buzz plays the alarm's buzz once, so you know what it feels like.</p>
              <Button block loading={running === 'buzz'} disabled={card.buzzDisabled !== null || busy} aria-describedby={buzzDescribedBy} onClick={() => tap('buzz', () => actions.testBuzz())}>
                {ALARM_BUTTONS.buzz}
              </Button>
              <Line id={buzzId} line={underBuzz} />
            </div>
          )}
        </div>
      </Section>
    </div>
  )
}
