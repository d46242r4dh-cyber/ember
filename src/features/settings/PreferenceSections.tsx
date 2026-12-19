import { formatClock } from '@/lib/dates'
import { updateSettings, useProfile, useSettings } from '@/lib/settings'
import type { ThemeChoice, UnitSystem } from '@/lib/types'
import { formatVolume, ML_PER_FLOZ } from '@/lib/units'
import { Chip, Section, Segmented, Skeleton, Stepper } from '@/ui'
import { SectionPage } from './parts'

export const THEME_LABEL: Record<ThemeChoice, string> = { dark: 'Dark', light: 'Light', system: 'Match the phone' }

const THEME_OPTIONS: readonly { value: ThemeChoice; label: string }[] = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'Match phone' },
]

/** Settings, Display: the theme. */
export function DisplaySection() {
  const settings = useSettings()
  return (
    <SectionPage title="Display">
      {settings ? (
        <Section title="Theme">
          <div className="stack">
            <Segmented label="Theme" value={settings.theme} options={THEME_OPTIONS} onChange={(theme) => void updateSettings({ theme })} />
            <p className="t-small t-muted">
              {settings.theme === 'system' ? 'Follows the light or dark appearance your phone is set to.' : settings.theme === 'light' ? 'Light all the time.' : 'Dark all the time. This is how Ember was designed to look.'}
            </p>
          </div>
        </Section>
      ) : (
        <Skeleton height={132} />
      )}
    </SectionPage>
  )
}

/** A glass is 250 ml, or 8 fl oz for someone who thinks in ounces. */
function waterStep(units: UnitSystem): number {
  return units === 'imperial' ? 8 * ML_PER_FLOZ : 250
}

const MAX_WATER_ML = 6000
const WATER_PRESETS: Record<UnitSystem, readonly number[]> = {
  metric: [0, 1500, 2000, 2500, 3000],
  imperial: [0, 48 * ML_PER_FLOZ, 64 * ML_PER_FLOZ, 80 * ML_PER_FLOZ, 96 * ML_PER_FLOZ],
}
const REST_PRESETS: readonly number[] = [0, 60, 90, 120, 180]
const MAX_REST_SEC = 600

/** Settings, Tracking: the daily water goal and the rest timer. */
export function TrackingSection() {
  const settings = useSettings()
  const profile = useProfile()
  if (!settings || !profile) {
    return (
      <SectionPage title="Tracking">
        <Skeleton height={176} />
        <Skeleton height={176} />
      </SectionPage>
    )
  }
  const units = profile.units
  const water = Number.isFinite(settings.waterGoalMl) ? Math.max(0, settings.waterGoalMl) : 0
  const rest = Number.isFinite(settings.restTimerSec) ? Math.max(0, settings.restTimerSec) : 0
  const waterLabel = (ml: number) => (ml <= 0 ? 'Off' : formatVolume(ml, units))
  const restLabel = (sec: number) => (sec <= 0 ? 'Off' : formatClock(sec))
  const near = (a: number, b: number) => Math.abs(a - b) < 1
  return (
    <SectionPage title="Tracking">
      <Section title="Water goal">
        <div className="stack">
          <Stepper label="Water goal" value={water} onChange={(waterGoalMl) => void updateSettings({ waterGoalMl })} step={waterStep(units)} min={0} max={MAX_WATER_ML} decimals={1} format={waterLabel} />
          <div className="chips" role="group" aria-label="Common water goals">
            {WATER_PRESETS[units].map((ml) => (
              <Chip key={ml} pressed={near(ml, water)} onClick={() => void updateSettings({ waterGoalMl: ml })}>
                {waterLabel(ml)}
              </Chip>
            ))}
          </div>
          <p className="t-small t-muted">{water > 0 ? 'Water shows on Today and counts toward this each day.' : 'Water tracking is off and hidden. Set a goal to turn it on.'}</p>
        </div>
      </Section>
      <Section title="Rest timer">
        <div className="stack">
          <Stepper label="Rest timer" value={rest} onChange={(restTimerSec) => void updateSettings({ restTimerSec })} step={15} min={0} max={MAX_REST_SEC} format={restLabel} />
          <div className="chips" role="group" aria-label="Common rest lengths">
            {REST_PRESETS.map((sec) => (
              <Chip key={sec} pressed={sec === rest} onClick={() => void updateSettings({ restTimerSec: sec })}>
                {restLabel(sec)}
              </Chip>
            ))}
          </div>
          <p className="t-small t-muted">{rest > 0 ? 'The default rest between sets in a workout.' : 'The rest timer is off.'}</p>
        </div>
      </Section>
    </SectionPage>
  )
}
