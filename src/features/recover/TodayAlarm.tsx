import { AlarmClock, Compass, Watch } from 'lucide-react'
import { navigate } from '@/app/router'
import { SAMPLE_DEVICE_ID, useBandValue, wakeTimeText } from '@/band'
import { Button, Section, Stat, Tag } from '@/ui'
import { AlarmCard } from './AlarmCard'
import { alarmBlockedReason } from './logic'

/** The band screen with its alarm card brought into view. */
const ALARM_ROUTE = '/recover/band?show=alarm'

/**
 * The band alarm on the Today screen, so it is set from the first screen. With the band connected
 * in this tab it is the alarm card itself (time, Every day, Set alarm, Turn off); otherwise it
 * shows the alarm asked for and one way to set it: the band screen, where Connect and the full
 * card are, or Ember in Safari when this is the iPhone Home Screen app or another iPhone browser,
 * which cannot reach the band. Hidden for a band Ember sets no alarm on, and for the sample band
 * of the demo data unless the way to Safari is shown.
 */
export function TodayAlarm() {
  const supported = useBandValue((s) => s.alarm.supported)
  const sample = useBandValue((s) => s.device?.id === SAMPLE_DEVICE_ID)
  const hint = useBandValue((s) => s.supportHint)
  const state = useBandValue((s) => s.state)
  const reconnecting = useBandValue((s) => s.auto.running)
  const time = useBandValue((s) => (s.alarm.asked?.enabled ? s.alarm.asked.time : null))
  const daily = useBandValue((s) => s.alarm.asked?.repeat === 'daily')
  // Where the iPhone cannot reach the band here, the way to Safari is shown even beside the demo
  // data's sample band: the alarm is set there, on the person's own band.
  const iphoneElsewhere = hint === 'ios-home-screen' || hint === 'ios-other-browser'
  if (sample ? !iphoneElsewhere : supported === 'no') return null
  if ((state === 'ready' || state === 'syncing') && supported === 'yes') return <AlarmCard view="connected" compact />

  if (iphoneElsewhere) {
    // The x-safari- form of an address makes iOS hand it to Safari, which opens the alarm.
    const address = `${window.location.origin}${window.location.pathname}#${ALARM_ROUTE}`
    return (
      <Section title="Band alarm">
        <div className="stack">
          <p className="t-muted">
            {hint === 'ios-home-screen'
              ? "This Home Screen app can't use Bluetooth, so the band alarm is set in Ember in Safari."
              : 'On an iPhone only Safari can reach the band, so the band alarm is set in Ember in Safari.'}
          </p>
          <a className="btn btn--ember btn--block" href={`x-safari-${address}`}>
            <Compass size={18} strokeWidth={2.2} aria-hidden="true" />
            Set the alarm in Safari
          </a>
          {hint === 'ios-home-screen' ? (
            <p className="t-small t-muted">
              To open Ember in Safari right from your Home Screen, add it again from Safari with Open as Web App switched off. Then this icon isn't needed.
            </p>
          ) : null}
        </div>
      </Section>
    )
  }

  const blocked = alarmBlockedReason(hint)
  const connecting = reconnecting || state === 'requesting' || state === 'connecting' || state === 'handshaking'
  const shown = time !== null ? wakeTimeText(time) : null
  const [clock, ...rest] = shown?.split(' ') ?? []
  const line = blocked ?? (connecting ? 'Connecting to the band…' : time !== null ? 'Connect the band to change it.' : 'Connect the band to set a wake-up buzz.')
  return (
    <Section title="Band alarm" action={<Tag>Experimental</Tag>}>
      <div className="stack">
        <div className="split">
          <div className="grow">
            {shown !== null ? <Stat label={daily ? 'Every day' : 'Once'} value={clock} unit={rest.join(' ') || undefined} /> : <Stat label="Not set" value="Off" />}
          </div>
          <AlarmClock size={28} strokeWidth={2} aria-hidden="true" className="t-muted" />
        </div>
        <p className="t-small t-muted">{line}</p>
        <Button block variant="ember" icon={<Watch size={18} aria-hidden="true" />} onClick={() => navigate(ALARM_ROUTE)}>
          {time !== null ? 'Change the alarm' : 'Set the alarm'}
        </Button>
      </div>
    </Section>
  )
}
