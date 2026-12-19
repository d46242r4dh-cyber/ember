import { useMemo, useState } from 'react'
import { Dumbbell, LineChart, Utensils } from 'lucide-react'
import { navigate } from '@/app/router'
import { useCapture } from '@/app/capture'
import { addDays, diffDays, todayISO } from '@/lib/dates'
import { MAX_TDEE_WINDOW_DAYS } from '@/lib/nutrition/adaptive'
import { useCoach } from '@/lib/nutrition/coach'
import { completeDayMinKcal, isCompleteDay, loggedDays } from '@/lib/nutrition/fullDay'
import type { Insight } from '@/lib/nutrition/insights'
import { keptWeightKg } from '@/lib/nutrition/projection'
import { formulaTdee } from '@/lib/nutrition/targets'
import { dailyWeights } from '@/lib/nutrition/trend'
import { useMealsBetween, useWeights, useWorkouts } from '@/lib/queries'
import { setKv, useKv } from '@/lib/settings'
import { weeklyTraining } from '@/lib/training/strength'
import type { ISODate } from '@/lib/types'
import { Card, ListRow, Rows, Screen, Section, Skeleton, useToast } from '@/ui'
import { GoalCard } from './GoalCard'
import { CoachCards, EatingCard, EnergyCard, TrainingCard } from './sections'
import { WeightChart } from './WeightChart'
import './progress.css'

/** Days of meals read for the averages, the calorie bars and the burn requirements. */
const EATING_LOOKBACK_DAYS = 28
const TRAINING_WEEKS = 8
const COACH_CARDS = 3
/** An insight the person hid stays away this long, then may come back. */
const HIDE_DAYS = 14
const HIDDEN_KEY = 'progress:hiddenInsights'
const NOTHING_HIDDEN: Record<string, ISODate> = {}

/** The Progress tab: body weight toward the goal, and how eating and training are trending. */
export function ProgressScreen(_props: Record<string, never>) {
  const [now] = useState(() => Date.now())
  const today = todayISO(now)
  const { open } = useCapture()
  const toast = useToast()

  // A few more than are shown, so hiding one lets the next in line appear.
  const coach = useCoach(COACH_CARDS + 5)
  const weights = useWeights()
  const meals = useMealsBetween(addDays(today, -EATING_LOOKBACK_DAYS), today)
  const workouts = useWorkouts()
  const hidden = useKv<Record<string, ISODate>>(HIDDEN_KEY, NOTHING_HIDDEN)

  // With its main meals, so a full day is the same here as for the coach and the measured burn (fullDay.ts).
  const bmr = coach ? coach.targets.bmr : null
  const days = useMemo(() => (meals ? loggedDays(meals, addDays(today, -EATING_LOOKBACK_DAYS), today, bmr) : []), [meals, today, bmr])
  const weeks = useMemo(() => (workouts ? weeklyTraining(workouts, TRAINING_WEEKS, today) : []), [workouts, today])
  const weighIns = useMemo(() => (weights ? dailyWeights(weights).filter((d) => d.date <= today) : []), [weights, today])

  if (coach === null) return null
  if (!coach || !weights || !meals || !workouts || !hidden) {
    return (
      <Screen title="Progress">
        <Card>
          <Skeleton height={332} />
        </Card>
        <Card>
          <Skeleton height={300} />
        </Card>
      </Screen>
    )
  }

  const { profile } = coach.input
  const { targets } = coach
  const units = profile.units
  const logWeight = () => open({ kind: 'weight' })

  // Read from the trend the chart draws, not from the weigh-ins: the two live queries can be a tick apart.
  const hasChart = coach.trend.filter((p) => p.kg !== null).length >= 2
  const hasEating = days.some((d) => d.logged)
  const hasTraining = weeks.some((w) => w.sessions > 0)

  // What the burn measurement has to work with: the same window and full-day rule adaptive.ts applies.
  const windowStart = addDays(today, -MAX_TDEE_WINDOW_DAYS)
  const minKcal = completeDayMinKcal(targets.bmr)
  const have = {
    completeDays: days.filter((d) => d.date >= windowStart && d.date < today && isCompleteDay(d, minKcal)).length,
    weighInDays: weighIns.filter((d) => d.date >= windowStart).length,
  }
  // The same weight loadTargets sizes the plan for: the latest weigh-in, or the starting weight.
  const planningKg = weights[weights.length - 1]?.kg ?? profile.startWeightKg

  const isHidden = (id: string) => {
    const on = hidden[id]
    if (!on) return false
    const age = diffDays(on, today)
    return age >= 0 && age < HIDE_DAYS
  }
  const insights = coach.insights
    // The goal card at the top already says what the goal-progress insight would.
    .filter((insight) => insight.id !== 'goal-progress' && (insight.tone === 'warn' || !isHidden(insight.id)))
    .slice(0, COACH_CARDS)
  const hide = (insight: Insight) => {
    void setKv(HIDDEN_KEY, { ...hidden, [insight.id]: today })
    toast('Hidden for two weeks', {
      action: {
        label: 'Undo',
        onClick: () => {
          const next = { ...hidden }
          delete next[insight.id]
          void setKv(HIDDEN_KEY, next)
        },
      },
    })
  }

  const goalKg = profile.goal === 'maintain' ? keptWeightKg(profile) : profile.targetWeightKg

  // What a new person sees instead of empty charts: each missing section as one line with its first step.
  const nothingYet = !hasChart && !hasEating && !hasTraining
  const toCome =
    !hasChart || !hasEating || !hasTraining ? (
      <Section title={nothingYet ? 'What fills this page' : 'Still to come'} variant="list">
        <Rows>
          {!hasChart ? (
            <ListRow
              title="Weight chart"
              subtitle={weighIns.length === 1 ? 'One more weigh-in starts your chart' : 'Log weight on two days to start it'}
              leading={<LineChart size={22} strokeWidth={2.1} aria-hidden="true" />}
              chevron
              onClick={logWeight}
            />
          ) : null}
          {!hasEating ? (
            <ListRow
              title="Eating"
              subtitle="Log a meal to see calories and protein"
              leading={<Utensils size={22} strokeWidth={2.1} aria-hidden="true" />}
              chevron
              onClick={() => open({ kind: 'meal', mode: 'photo' })}
            />
          ) : null}
          {!hasTraining ? (
            <ListRow
              title="Training"
              subtitle={workouts.length > 0 ? 'No sessions in the last eight weeks' : 'Log a workout to see sessions and volume'}
              leading={<Dumbbell size={22} strokeWidth={2.1} aria-hidden="true" />}
              chevron
              onClick={() => navigate('/train')}
            />
          ) : null}
        </Rows>
      </Section>
    ) : null

  return (
    <Screen title="Progress">
      <GoalCard
        profile={profile}
        targets={targets}
        projection={coach.projection}
        trend={coach.trend}
        weeklyRateKg={coach.weeklyRateKg}
        pace={coach.pace}
        tooFast={coach.tooFast}
        weighInDays={weighIns.length}
        today={today}
        onLogWeight={logWeight}
      />

      {hasChart ? (
        <Section title="Weight">
          <WeightChart trend={coach.trend} weeklyRateKg={coach.weeklyRateKg} goalKg={goalKg} stopAtGoal={profile.goal !== 'maintain'} units={units} today={today} />
        </Section>
      ) : null}

      {insights.length > 0 ? (
        <Section title="Coach" variant="plain">
          <CoachCards insights={insights} onHide={hide} />
        </Section>
      ) : null}

      {hasEating ? (
        <Section title="Eating">
          <EatingCard days={days} targets={targets} streak={coach.loggingStreak} today={today} />
        </Section>
      ) : null}

      {nothingYet ? toCome : null}

      <Section title="Energy">
        <EnergyCard estimate={coach.tdeeEstimate} formulaKcal={formulaTdee(profile, planningKg, now)} targets={targets} adaptive={coach.input.adaptiveTargets} have={have} units={units} />
      </Section>

      {hasTraining ? (
        <Section title="Training">
          <TrainingCard weeks={weeks} units={units} today={today} />
        </Section>
      ) : null}

      {nothingYet ? null : toCome}
    </Screen>
  )
}
