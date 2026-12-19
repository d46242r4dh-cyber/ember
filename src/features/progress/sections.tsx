import { useMemo, useState } from 'react'
import { navigate } from '@/app/router'
import { useCapture } from '@/app/capture'
import { addDays, diffDays, formatMonthDay, fromISODate } from '@/lib/dates'
import { MIN_COMPLETE_DAYS, MIN_TDEE_WEIGH_INS, type TdeeEstimate } from '@/lib/nutrition/adaptive'
import { completeDayMinKcal } from '@/lib/nutrition/fullDay'
import type { Insight, InsightActionKind } from '@/lib/nutrition/insights'
import type { Streak } from '@/lib/nutrition/streaks'
import { KCAL_PER_KG, type Targets } from '@/lib/nutrition/targets'
import type { WeekTraining } from '@/lib/training/strength'
import type { ISODate, UnitSystem } from '@/lib/types'
import { formatKcal, formatNumber, kgToLb, weightUnit } from '@/lib/units'
import { Banner, Button, MacroRow, Row, Rows, Rule, Segmented, Stat, Stats, Tag, type BannerKind } from '@/ui'
import { BarChart, type BarDatum } from '@/ui/charts'
import { againstTarget, burnNeeds, compactNumber, confidenceWords, daysWords, eatingAverage, formatSigned, mean, partlyLoggedDays, type DayIntake } from './logic'

const dayDetail = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' })

// ---------------------------------------------------------------- coach

const INSIGHT_KIND: Record<Insight['tone'], BannerKind> = { good: 'good', info: 'info', warn: 'warn' }

/** The coach's insights as cards; each action button does the thing it names. */
export function CoachCards({ insights, onHide }: { insights: readonly Insight[]; onHide: (insight: Insight) => void }) {
  const { open } = useCapture()
  const run = (kind: InsightActionKind) => {
    switch (kind) {
      case 'log-meal':
        return open({ kind: 'meal', mode: 'photo' })
      case 'log-weight':
        return open({ kind: 'weight' })
      case 'start-workout':
        return navigate('/train')
      case 'open-targets':
        return navigate('/settings/goal')
      case 'connect-band':
        return navigate('/recover/band')
      case 'open-recover':
        return navigate('/recover')
      case 'open-progress':
        return window.scrollTo({ top: 0 })
    }
  }
  return (
    <div className="progress-coach">
      {insights.map((insight) => {
        const action = insight.action && insight.action.kind !== 'open-progress' ? insight.action : undefined
        // Warnings stay until the situation changes; the rest can be put away for a while.
        const hideable = insight.tone !== 'warn'
        return (
          <Banner
            key={insight.id}
            kind={INSIGHT_KIND[insight.tone]}
            title={insight.title}
            actions={
              action || hideable ? (
                <>
                  {action ? (
                    <Button size="sm" onClick={() => run(action.kind)}>
                      {action.label}
                    </Button>
                  ) : null}
                  {hideable ? (
                    <Button size="sm" variant="ghost" onClick={() => onHide(insight)}>
                      Hide for two weeks
                    </Button>
                  ) : null}
                </>
              ) : undefined
            }
          >
            {insight.body}
          </Banner>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------- eating

export interface EatingCardProps {
  /** One entry per day for the last 28 days, today last, with its main meals (from loggedDays). */
  days: readonly DayIntake[]
  targets: Targets
  streak: Streak
  today: ISODate
}

/** Average calories and protein against the targets, calories per day for two weeks, and the logging streak. */
export function EatingCard({ days, targets, streak, today }: EatingCardProps) {
  const minKcal = completeDayMinKcal(targets.bmr)
  const week = eatingAverage(days, 7, today, { minKcal })
  const fortnight = eatingAverage(days, 14, today, { minKcal })
  const skipped = partlyLoggedDays(days, today, minKcal, 28)

  const bars = useMemo<BarDatum[]>(() => {
    const from = addDays(today, -13)
    return days
      .filter((d) => d.date >= from && d.date <= today)
      .map((d) => ({
        key: d.date,
        label: String(fromISODate(d.date).getDate()),
        detail: d.date === today ? 'Today so far' : dayDetail.format(fromISODate(d.date)),
        // A day without logging is a gap, not a zero.
        value: d.logged ? Math.round(d.totals.kcal) : null,
        tone: d.date === today ? 'muted' : 'default',
      }))
  }, [days, today])

  return (
    <div className="progress-block">
      <div className="stack--tight stack">
        <div className="t-label">Average calories per day</div>
        {week ? (
          <>
            <Stats>
              <Stat label={daysWords(week.days)} value={formatKcal(week.kcal)} unit="kcal" />
              {fortnight && fortnight.days > week.days ? <Stat label={daysWords(fortnight.days)} value={formatKcal(fortnight.kcal)} unit="kcal" /> : null}
            </Stats>
            <p className="progress-note">
              {againstTarget(week.kcal, targets.kcal)} of {formatKcal(targets.kcal)} kcal over your last {week.days === 1 ? 'logged day' : `${formatNumber(week.days)} logged days`}.
              {skipped > 0 ? ` ${daysWords(skipped)} with only part of the food logged ${skipped === 1 ? 'is' : 'are'} left out.` : ''}
            </p>
          </>
        ) : (
          <p className="progress-note">Averages appear after your first full day of logging. Today counts from tomorrow, once it is complete.</p>
        )}
      </div>

      {/* Keyed on having data: the chart measures its width only when it mounts with something to draw. */}
      <BarChart
        key={bars.some((b) => b.value !== null) ? 'data' : 'empty'}
        ariaLabel="Calories eaten per day, last two weeks, against the daily target"
        data={bars}
        target={{ value: targets.kcal, label: 'Target' }}
        formatY={(kcal) => formatKcal(kcal)}
        color="var(--ember)"
        valueLabel="Eaten"
        categoryLabel="Day"
        emptyText="No meals logged in the last two weeks."
      />

      {week ? (
        <>
          <Rule />
          <div>
            <div className="t-label">Average protein per day</div>
            <MacroRow macro="protein" grams={week.proteinG} targetG={targets.proteinG} />
          </div>
        </>
      ) : null}

      <Rows>
        <Row label="Logging streak" value={streak.current > 0 ? `${daysWords(streak.current)} in a row` : 'Starts with your next meal'} />
        {streak.best > streak.current ? <Row label="Longest streak" value={daysWords(streak.best)} /> : null}
      </Rows>
    </div>
  )
}

// ---------------------------------------------------------------- energy

export interface EnergyCardProps {
  estimate: TdeeEstimate | null
  /** Mifflin-St Jeor resting expenditure times the activity factor, kcal per day. */
  formulaKcal: number
  targets: Targets
  /** Whether targets follow measured expenditure (the setting). */
  adaptive: boolean
  /** Completely logged days and weigh-in days in the last four weeks. */
  have: { completeDays: number; weighInDays: number }
  units: UnitSystem
}

/** The measured daily burn beside the formula's estimate, or what is still needed to measure it. */
export function EnergyCard({ estimate, formulaKcal, targets, adaptive, have, units }: EnergyCardProps) {
  const unit = weightUnit(units)
  if (!estimate) {
    return (
      <div className="progress-block">
        <Stats>
          <Stat label="Formula estimate" value={formatKcal(formulaKcal)} unit="kcal a day" />
        </Stats>
        <p className="progress-note">{burnNeeds(have, { completeDays: MIN_COMPLETE_DAYS, weighInDays: MIN_TDEE_WEIGH_INS })} Until then the formula (Mifflin-St Jeor, times your activity level) stands in.</p>
      </div>
    )
  }
  const confidence = confidenceWords(estimate.confidence)
  const change = units === 'imperial' ? kgToLb(estimate.trendChangeKg) : estimate.trendChangeKg
  const plan = targets.customKcal
    ? 'Your calorie target is set by hand, so neither figure changes it.'
    : targets.tdeeSource === 'measured'
      ? `Your calorie target is planned from ${formatKcal(targets.tdee)} kcal a day, a blend of the two that leans further on the measured figure as it firms up.`
      : adaptive
        ? 'Your calorie target is planned from the formula.'
        : 'Your calorie target is planned from the formula. Turn on adaptive targets in settings to use the measured figure.'
  return (
    <div className="progress-block">
      <div className="progress-block__caption">
        <div className="t-label">Daily burn</div>
        <Tag tone={confidence.tone}>{confidence.label}</Tag>
      </div>
      <Stats>
        <Stat label="Measured" value={formatKcal(estimate.tdee)} unit="kcal" />
        <Stat label="Formula" value={formatKcal(formulaKcal)} unit="kcal" />
      </Stats>
      <p className="progress-note">
        Measured from your own numbers: what you ate, plus or minus the energy in the weight you lost or gained over the same days ({formatKcal(KCAL_PER_KG)} kcal per kg). {confidence.why}
      </p>
      <Rows>
        <Row label="Average eaten" value={`${formatKcal(estimate.meanIntakeKcal)} kcal a day`} />
        <Row label="Weight change" value={`${formatSigned(change, 1)} ${unit} in ${daysWords(estimate.windowDays)}`} />
        <Row label="Days of food used" value={`${formatNumber(estimate.completeDays)} of ${formatNumber(estimate.windowDays)}`} />
        <Row label="Weigh-ins used" value={formatNumber(estimate.weighIns)} />
      </Rows>
      <p className="progress-note">{plan}</p>
    </div>
  )
}

// ---------------------------------------------------------------- training

type TrainingMetric = 'sessions' | 'volume'

const METRIC_OPTIONS: readonly { value: TrainingMetric; label: string }[] = [
  { value: 'sessions', label: 'Sessions' },
  { value: 'volume', label: 'Volume' },
]

/** Sessions and lifted volume per week for the last eight weeks. `weeks` is oldest first, the current week last. */
export function TrainingCard({ weeks, units, today }: { weeks: readonly WeekTraining[]; units: UnitSystem; today: ISODate }) {
  const [metric, setMetric] = useState<TrainingMetric>('sessions')
  const unit = weightUnit(units)
  const toUnit = (kg: number) => (units === 'imperial' ? kgToLb(kg) : kg)
  const current = weeks[weeks.length - 1]
  // The average runs over finished weeks since the first one with a session, so weeks before starting do not pull it down.
  const firstActive = weeks.findIndex((w) => w.sessions > 0)
  const finished = firstActive < 0 ? [] : weeks.slice(firstActive, -1)
  const dayOfWeek = current ? diffDays(current.weekStart, today) + 1 : 7

  const bars: BarDatum[] = weeks.map((w, i) => ({
    key: w.weekStart,
    label: formatMonthDay(w.weekStart),
    detail: i === weeks.length - 1 ? 'This week so far' : `Week of ${formatMonthDay(w.weekStart)}`,
    value: metric === 'sessions' ? w.sessions : Math.round(toUnit(w.volumeKg)),
    tone: i === weeks.length - 1 ? 'muted' : 'default',
  }))

  return (
    <div className="progress-block">
      <Stats>
        <Stat label="This week" value={formatNumber(current?.sessions ?? 0)} unit={current?.sessions === 1 ? 'session' : 'sessions'} />
        <Stat label="Average" value={finished.length > 0 ? formatNumber(mean(finished.map((w) => w.sessions)), 1) : '–'} />
        <Stat label="Lifted" value={compactNumber(toUnit(current?.volumeKg ?? 0))} unit={unit} />
      </Stats>
      <div className="t-label">{metric === 'sessions' ? 'Sessions per week' : `Volume per week, ${unit} lifted`}</div>
      <BarChart
        ariaLabel={metric === 'sessions' ? 'Training sessions per week, last eight weeks' : `Training volume per week in ${unit === 'kg' ? 'kilograms' : 'pounds'}, last eight weeks`}
        data={bars}
        // Sessions are whole: a tick at 0.5 gets no label.
        formatY={(value, use) => (metric === 'sessions' ? (use === 'tick' && !Number.isInteger(value) ? '' : formatNumber(value)) : use === 'tick' ? compactNumber(value) : formatNumber(Math.round(value)))}
        color="var(--strain)"
        valueLabel={metric === 'sessions' ? 'Sessions' : 'Volume'}
        categoryLabel="Week"
        height={160}
        emptyText="No sessions in the last eight weeks."
      />
      <Segmented label="What the training chart shows" value={metric} options={METRIC_OPTIONS} onChange={setMetric} />
      <p className="progress-note">
        Volume is weight times reps over finished working sets. This week is day {dayOfWeek} of 7, so its bar is still growing.
      </p>
    </div>
  )
}
