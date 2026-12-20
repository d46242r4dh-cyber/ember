import { addDays, startOfDayMs } from '@/lib/dates'
import { restingHrForLoad, type NightVitals } from '@/lib/health/baselines'
import { workoutStrain } from '@/lib/health/strain'
import { maxHeartRate } from '@/lib/nutrition/targets'
import { useDailyHealthBetween } from '@/lib/queries'
import type { HrMinute, Profile, Workout } from '@/lib/types'
import { formatNumber } from '@/lib/units'
import { Section, Stat, Stats } from '@/ui'
import type { BandHeartRate } from '../logic/band'

/** Days of nightly resting heart rate read for the strain: the same reach as the Recover tab. */
const HISTORY_DAYS = 120
/** The maximum the Recover tab assumes before a profile exists. */
const FALLBACK_MAX_HR = 180

export interface BandCardProps {
  workout: Workout
  /** The band's minute rows inside the workout's window. */
  rows: readonly HrMinute[]
  /** What bandHeartRate made of them; the card is only shown when there is something. */
  heart: BandHeartRate
  profile: Profile | null | undefined
}

/**
 * What the band recorded during a finished workout: average and highest heart
 * rate, and the session's strain on the Recover tab's 0-21 scale, worked out
 * with the same maximum heart rate (profile or age, on the workout's day) and
 * resting heart rate (median of recent nights) the Recover tab uses for the day.
 */
export function BandCard({ workout, rows, heart, profile }: BandCardProps) {
  const history = useDailyHealthBetween(addDays(workout.date, -HISTORY_DAYS), workout.date)
  let strain: string | null = '–'
  if (history !== undefined && workout.endedAt !== undefined) {
    const maxHr = profile ? maxHeartRate(profile, startOfDayMs(workout.date)) : FALLBACK_MAX_HR
    const nights: NightVitals[] = history.map((row) => (row.restingHr !== undefined ? { date: row.date, restingHr: row.restingHr } : { date: row.date }))
    const result = workoutStrain(rows, workout.startedAt, workout.endedAt, maxHr, restingHrForLoad(nights, workout.date))
    // Under 10 minutes of readings there is no strain to give; the heart rate still stands.
    strain = result ? formatNumber(result.strain, 1) : null
  }
  return (
    <Section title="From your band">
      <Stats>
        <Stat label="Average" value={String(heart.avgHr)} unit="bpm" />
        <Stat label="Max" value={String(heart.maxHr)} unit="bpm" />
        {strain !== null ? <Stat label="Strain" value={strain} /> : null}
      </Stats>
    </Section>
  )
}
