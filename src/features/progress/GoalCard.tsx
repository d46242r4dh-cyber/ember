import { Scale, Target } from 'lucide-react'
import { navigate } from '@/app/router'
import { keptWeightKg, type Projection } from '@/lib/nutrition/projection'
import type { Targets } from '@/lib/nutrition/targets'
import { latestTrendKg, type TrendPoint } from '@/lib/nutrition/trend'
import type { ISODate, Profile } from '@/lib/types'
import { formatNumber, formatWeight, kgToLb, weightUnit, weightValue } from '@/lib/units'
import { Button, Card, Ring, Stat, Tag } from '@/ui'
import { formatSigned, goalOutlook, paceFigure, statusWords } from './logic'

export interface GoalCardProps {
  profile: Profile
  targets: Targets
  projection: Projection
  /** Daily trend up to today; empty before the first weigh-in. */
  trend: readonly TrendPoint[]
  /** Measured pace, signed kg per week; null when not known yet. */
  weeklyRateKg: number | null
  /** Days with a weigh-in so far. */
  weighInDays: number
  today: ISODate
  onLogWeight: () => void
}

/** Where the goal stands: a ring from the starting weight to the target, what is left, the pace and the projected date. */
export function GoalCard({ profile, targets, projection, trend, weeklyRateKg, weighInDays, today, onLogWeight }: GoalCardProps) {
  const units = profile.units
  const unit = weightUnit(units)
  const trendKg = latestTrendKg(trend)
  const currentKg = trendKg ?? profile.startWeightKg
  const maintain = profile.goal === 'maintain'
  // A maintenance goal is measured from the weight being kept; "so far" on a goal to lose or gain, from the start.
  const fromKg = maintain ? keptWeightKg(profile) : profile.startWeightKg
  const goalKg = maintain ? fromKg : profile.targetWeightKg
  const status = statusWords(projection.status, profile.goal)
  const started = weighInDays > 0
  const outlook = goalOutlook({
    goal: profile.goal,
    projection,
    startKg: fromKg,
    plannedWeeklyKg: Math.abs(targets.expectedWeeklyChangeKg),
    units,
    today,
    weighInDays,
  })

  const percent = Math.round(projection.doneFraction * 100)
  const ringText =
    goalKg === undefined
      ? 'No goal weight set'
      : maintain
        ? `${formatWeight(projection.remainingKg, units)} from ${formatWeight(goalKg, units)}`
        : `${percent}% of the way from ${formatWeight(profile.startWeightKg, units)} to ${formatWeight(goalKg, units)}`
  // The plan's pace after the app's limits, signed like the measured one (negative means losing).
  const plannedKg = Math.abs(targets.expectedWeeklyChangeKg)
  const plannedSigned = (units === 'imperial' ? kgToLb(targets.expectedWeeklyChangeKg) : targets.expectedWeeklyChangeKg) || 0
  // Change of the trend since the starting weight (for a maintenance goal: from the weight being kept), in the person's unit.
  const soFar = weightValue(currentKg, units) - weightValue(fromKg, units)

  return (
    <Card>
      <div className="progress-goal">
        <div className="progress-goal__head">
          <div>
            <div className="t-label">{maintain ? 'Keeping' : 'Goal weight'}</div>
            <div className="progress-goal__target">{goalKg === undefined ? 'Not set' : formatWeight(goalKg, units)}</div>
          </div>
          {started && goalKg !== undefined ? <Tag tone={status.tone}>{status.label}</Tag> : null}
        </div>

        <div className="progress-goal__gauge">
          <Ring label={maintain ? 'Distance from the weight you are keeping' : 'Progress to goal weight'} value={goalKg === undefined ? null : projection.doneFraction} valueText={ringText} size={148}>
            <span className="ring__value">{formatNumber(weightValue(currentKg, units), 1)}</span>
            <span className="t-label" style={{ marginTop: 6 }}>
              {started ? `${unit} trend` : `${unit} start`}
            </span>
          </Ring>
          <div className="progress-goal__stats">
            {maintain ? (
              <Stat label="Difference" value={started ? formatSigned(soFar, 1) : '–'} unit={unit} />
            ) : goalKg === undefined ? null : (
              <Stat label="To go" value={formatNumber(weightValue(projection.remainingKg, units), 1)} unit={unit} />
            )}
            {weeklyRateKg === null && plannedKg > 0 ? (
              <Stat label="Planned pace" value={formatSigned(plannedSigned, units === 'imperial' ? 1 : 2)} unit={`${unit} / week`} />
            ) : (
              <Stat label="Pace" value={paceFigure(weeklyRateKg, units)} unit={`${unit} / week`} />
            )}
            {maintain || !started ? null : <Stat label="So far" value={formatSigned(soFar, 1)} unit={unit} />}
          </div>
        </div>

        <div className="progress-goal__outlook">
          {goalKg === undefined ? (
            <div className="progress-goal__headline">Set a goal weight to see how far there is to go and when you could get there.</div>
          ) : (
            <>
              <div className="progress-goal__headline">{outlook.headline}</div>
              {outlook.detail ? <div className="progress-note">{outlook.detail}</div> : null}
            </>
          )}
        </div>

        <div className="progress-goal__actions">
          <Button variant={started ? 'secondary' : 'ember'} icon={<Scale size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={onLogWeight}>
            Log weight
          </Button>
          <Button variant={started ? 'ghost' : 'secondary'} icon={<Target size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => navigate('/settings/goal')}>
            {goalKg === undefined ? 'Set a goal' : 'Edit goal'}
          </Button>
        </div>
      </div>
    </Card>
  )
}
