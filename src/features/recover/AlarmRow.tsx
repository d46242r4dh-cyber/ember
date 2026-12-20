import { AlarmClock } from 'lucide-react'
import { navigate } from '@/app/router'
import { SAMPLE_DEVICE_ID, useBandValue } from '@/band'
import { Card, ListRow, Rows } from '@/ui'
import { alarmAsked } from './logic'

/**
 * The way to the band's alarm from the Recover screen, under the night: the alarm itself lives on
 * the band screen, which is otherwise reached only by the band icon in the top bar. Shows the
 * alarm asked for, or what the alarm is. Hidden for a band Ember sets no alarm on (a WHOOP 4.0 or
 * a heart-rate strap) and for the sample band of the demo data, which has no alarm card.
 */
export function AlarmRow() {
  const supported = useBandValue((s) => s.alarm.supported)
  const time = useBandValue((s) => (s.alarm.asked?.enabled ? s.alarm.asked.time : null))
  const repeat = useBandValue((s) => (s.alarm.asked?.enabled ? s.alarm.asked.repeat : null))
  const sample = useBandValue((s) => s.device?.id === SAMPLE_DEVICE_ID)
  if (supported === 'no' || sample) return null
  const subtitle = time !== null && repeat !== null ? alarmAsked({ time, repeat }) : 'Set a wake-up buzz on your band'
  return (
    <Card variant="list">
      <Rows>
        <ListRow
          title="Band alarm"
          subtitle={subtitle}
          leading={<AlarmClock size={22} strokeWidth={2.1} aria-hidden="true" />}
          chevron
          onClick={() => navigate('/recover/band?show=alarm')}
        />
      </Rows>
    </Card>
  )
}
