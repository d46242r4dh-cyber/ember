import { Droplet, Dumbbell, Plus, Scale, Settings as SettingsIcon, Watch } from 'lucide-react'
import { navigate } from '@/app/router'
import { useCapture } from '@/app/capture'
import { formatDayLong, formatDaysAgo, formatMonthDay, formatTime, todayISO } from '@/lib/dates'
import { useTargets } from '@/lib/nutrition/useTargets'
import { dayTotals, MEAL_SLOT_LABEL, useDailyHealth, useMeals, useWater, useWeights, useWorkoutsOn } from '@/lib/queries'
import { useSettings } from '@/lib/settings'
import type { DailyHealth, MealEntry, Workout } from '@/lib/types'
import { formatKcal, formatNumber, formatVolume, formatWeight, weightUnit, weightValue } from '@/lib/units'
import { TodayAlarm } from '@/features/recover/TodayAlarm'
import { useNow } from '@/features/train/hooks'
import { BackupNudge } from './BackupNudge'
import { CoachNote } from './CoachNote'
import { kgToGo } from './goal'
import { NapCard } from './NapCard'
import { StepsCard } from './StepsCard'
import { Button, Card, Dial, IconButton, ListRow, MacroRow, Photo, Ring, Rows, Rule, Screen, Section, Skeleton, Stat, Stats, Tile } from '@/ui'

/** Recovery reads as a status: green when ready, amber when middling, red when run down. */
function recoveryColor(score: number): string {
  if (score >= 67) return 'var(--good)'
  if (score >= 34) return 'var(--warn)'
  return 'var(--critical)'
}

/** 432 -> "7:12" */
function hoursClock(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`
}

const SLEEP_NEED_MIN = 480

function BodyCard({ health }: { health: DailyHealth | null | undefined }) {
  const recovery = health?.readiness
  const strain = health?.strain
  const sleepMin = health?.sleepMin
  const open = () => navigate('/recover')
  const empty = health === null
  return (
    <Card>
      <div className="dials">
        <Dial
          label="Recovery"
          value={recovery === undefined ? null : recovery / 100}
          display={recovery === undefined ? undefined : String(Math.round(recovery))}
          unit="%"
          color={recovery === undefined ? undefined : recoveryColor(recovery)}
          onClick={open}
        />
        <Dial
          label="Strain"
          value={strain === undefined ? null : strain / 21}
          display={strain === undefined ? undefined : formatNumber(strain, 1)}
          color="var(--strain)"
          onClick={open}
        />
        <Dial
          label="Sleep"
          value={sleepMin === undefined ? null : sleepMin / SLEEP_NEED_MIN}
          display={sleepMin === undefined ? undefined : hoursClock(sleepMin)}
          unit="h"
          color="var(--sleep)"
          onClick={open}
        />
      </div>
      {empty ? (
        <div className="split" style={{ marginTop: 'var(--s4)' }}>
          <span className="t-small t-muted grow">Connect your band to fill these in.</span>
          <Button size="sm" icon={<Watch size={16} aria-hidden="true" />} onClick={() => navigate('/recover/band')}>
            Connect
          </Button>
        </div>
      ) : null}
    </Card>
  )
}

function mealSubtitle(meal: MealEntry): string {
  return `${MEAL_SLOT_LABEL[meal.slot]}, ${formatTime(meal.time)}`
}

function workoutSubtitle(workout: Workout): string {
  const sets = workout.exercises.reduce((n, exercise) => n + exercise.sets.filter((set) => set.done).length, 0)
  const parts = [`${workout.exercises.length} ${workout.exercises.length === 1 ? 'exercise' : 'exercises'}`, `${sets} ${sets === 1 ? 'set' : 'sets'}`]
  if (workout.endedAt) parts.push(`${Math.max(1, Math.round((workout.endedAt - workout.startedAt) / 60_000))} min`)
  return parts.join(', ')
}

export function TodayScreen(_props: Record<string, never>) {
  // Kept current, so a screen left open overnight moves to the new day when the phone wakes.
  const today = todayISO(useNow(60_000))
  const { open } = useCapture()
  const state = useTargets()
  const settings = useSettings()
  const meals = useMeals(today)
  const water = useWater(today)
  const workouts = useWorkoutsOn(today)
  const weights = useWeights()
  const health = useDailyHealth(today)

  const targets = state?.targets
  const units = state?.profile.units ?? 'metric'
  const eaten = dayTotals(meals)
  const burned = settings?.eatBackExercise ? (workouts ?? []).reduce((sum, workout) => sum + (workout.kcal ?? 0), 0) : 0
  const budget = targets ? targets.kcal + burned : 0
  const left = budget - eaten.kcal
  const over = left < 0

  const waterMl = (water ?? []).reduce((sum, entry) => sum + entry.ml, 0)
  const waterGoal = settings?.waterGoalMl ?? 0

  const currentKg = state?.weightKg
  const goalKg = state?.profile.targetWeightKg
  const lastWeighIn = weights && weights.length > 0 ? weights[weights.length - 1] : undefined
  const toGoKg = state && currentKg !== undefined && goalKg !== undefined ? kgToGo(state.profile.goal, currentKg, goalKg) : undefined

  return (
    <Screen
      title="Today"
      subtitle={formatDayLong(today)}
      actions={
        <IconButton label="Settings" onClick={() => navigate('/settings')}>
          <SettingsIcon size={24} strokeWidth={2} aria-hidden="true" />
        </IconButton>
      }
    >
      <BodyCard health={health} />

      <StepsCard today={today} />

      <NapCard today={today} />

      <TodayAlarm />

      <Card>
        {targets ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s5)' }}>
              <Ring
                label="Calories eaten"
                value={budget > 0 ? eaten.kcal / budget : 0}
                valueText={`${formatKcal(eaten.kcal)} of ${formatKcal(budget)} kilocalories`}
                size={148}
              >
                <span className="ring__value">{formatKcal(Math.abs(left))}</span>
                <span className="t-label" style={{ marginTop: 6 }}>{over ? 'kcal over' : 'kcal left'}</span>
              </Ring>
              <div className="stack grow">
                <Stat label="Eaten" value={formatKcal(eaten.kcal)} unit="kcal" />
                <Stat label={burned > 0 ? 'Target + burned' : 'Target'} value={formatKcal(budget)} unit="kcal" />
              </div>
            </div>
            <div style={{ margin: 'var(--s4) 0 var(--s2)' }}>
              <Rule />
            </div>
            <MacroRow macro="protein" grams={eaten.proteinG} targetG={targets.proteinG} />
            <MacroRow macro="carbs" grams={eaten.carbsG} targetG={targets.carbsG} />
            <MacroRow macro="fat" grams={eaten.fatG} targetG={targets.fatG} />
          </>
        ) : (
          <Skeleton height={268} />
        )}
      </Card>

      <CoachNote />

      <Section
        title="Meals"
        variant={meals && meals.length > 0 ? 'list' : 'card'}
        action={
          <Button size="sm" variant="ghost" onClick={() => navigate('/food')}>
            See day
          </Button>
        }
      >
        {meals && meals.length > 0 ? (
          <Rows>
            {meals.map((meal) => (
              <ListRow
                key={meal.id}
                title={meal.title}
                subtitle={mealSubtitle(meal)}
                leading={meal.photoId ? <Photo photoId={meal.photoId} alt="" size={44} /> : undefined}
                leadingTile={false}
                end={`${formatKcal(meal.totals.kcal)} kcal`}
                onClick={() => open({ kind: 'meal', mode: 'manual', editId: meal.id })}
              />
            ))}
          </Rows>
        ) : (
          <div className="split">
            <span className="t-muted grow">Nothing logged yet today.</span>
            <Button variant="ember" size="sm" icon={<Plus size={18} strokeWidth={2.6} aria-hidden="true" />} onClick={() => open({ kind: 'meal', mode: 'photo' })}>
              Add a meal
            </Button>
          </div>
        )}
      </Section>

      <div className="grid-2">
        <Tile
          label="Weight"
          value={currentKg === undefined ? '–' : formatNumber(weightValue(currentKg, units), 1)}
          unit={weightUnit(units)}
          note={
            toGoKg === undefined
              ? 'Tap to log a weigh-in'
              : toGoKg < 0.05
                ? 'At your goal'
                : `${formatWeight(toGoKg, units)} to go`
          }
          icon={<Scale size={18} aria-hidden="true" />}
          onClick={() => open({ kind: 'weight' })}
        />
        {waterGoal > 0 ? (
          <Tile
            label="Water"
            value={formatVolume(waterMl, units).replace(/\s.*$/, '')}
            unit={formatVolume(waterMl, units).replace(/^\S+\s/, '')}
            note={`of ${formatVolume(waterGoal, units)}`}
            icon={<Droplet size={18} aria-hidden="true" />}
            onClick={() => open({ kind: 'water' })}
          />
        ) : (
          <Tile
            label="Last weigh-in"
            value={lastWeighIn ? formatDaysAgo(lastWeighIn.date) : '–'}
            note={lastWeighIn ? formatMonthDay(lastWeighIn.date) : 'None yet'}
            icon={<Scale size={18} aria-hidden="true" />}
            onClick={() => navigate('/progress')}
          />
        )}
      </div>

      <Section title="Training" variant={workouts && workouts.length > 0 ? 'list' : 'card'}>
        {workouts && workouts.length > 0 ? (
          <Rows>
            {workouts.map((workout) => (
              <ListRow
                key={workout.id}
                title={workout.title}
                subtitle={workoutSubtitle(workout)}
                leading={<Dumbbell size={22} strokeWidth={2.1} aria-hidden="true" />}
                end={workout.kcal ? `${formatKcal(workout.kcal)} kcal` : undefined}
                chevron
                onClick={() => navigate(`/train/workout/${workout.id}`)}
              />
            ))}
          </Rows>
        ) : (
          <div className="split">
            <span className="t-muted grow">No workout yet today.</span>
            <Button size="sm" icon={<Dumbbell size={18} aria-hidden="true" />} onClick={() => navigate('/train')}>
              Start one
            </Button>
          </div>
        )}
      </Section>

      {targets && health?.activeKcal !== undefined ? (
        <Card>
          <Stats>
            <Stat label="Active burn" value={formatKcal(health.activeKcal)} unit="kcal" />
            <Stat label="Resting HR" value={health.restingHr === undefined ? '–' : String(Math.round(health.restingHr))} unit="bpm" />
            <Stat label="HRV" value={health.hrvMs === undefined ? '–' : String(Math.round(health.hrvMs))} unit="ms" />
          </Stats>
        </Card>
      ) : null}

      <BackupNudge />
    </Screen>
  )
}
