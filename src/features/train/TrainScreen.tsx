import { useMemo, useState } from 'react'
import { Dumbbell, Play, Plus, RotateCcw, Search } from 'lucide-react'
import { navigate } from '@/app/router'
import { formatClock, formatDay, formatMonthDay, formatTime, todayISO } from '@/lib/dates'
import { useWorkouts } from '@/lib/queries'
import { useProfile } from '@/lib/settings'
import { useExerciseCatalog } from '@/lib/training/exercises'
import { weeklyTraining } from '@/lib/training/strength'
import type { UnitSystem, Workout } from '@/lib/types'
import { formatNumber, weightUnit } from '@/lib/units'
import { Button, Card, EmptyState, ListRow, Rows, Screen, Section, Sheet, Skeleton, Stat, Stats, Tag, useConfirm, useToast } from '@/ui'
import { BarChart, type BarDatum } from '@/ui/charts'
import { startEmptyWorkout, startRepeat } from './actions'
import { ExercisePicker } from './ExercisePicker'
import { exercisePath, useNow, workoutPath } from './hooks'
import { findInProgress, repeatCandidates, workoutTotals } from './logic/draft'
import { recordCounts } from './logic/history'
import { plural } from './logic/labels'
import { elapsedSec } from './logic/timer'
import { formatVolumeLoad, volumeValue } from './logic/weights'
import './train.css'

const RECENT_STEP = 10
const WEEKS = 8

function compact(value: number, use: 'tick' | 'detail'): string {
  if (use === 'tick' && value >= 10_000) return `${formatNumber(value / 1000, 0)}k`
  if (use === 'tick' && value >= 1000) return `${formatNumber(value / 1000, 1)}k`
  return formatNumber(value)
}

function recentSubtitle(workout: Workout, units: UnitSystem, today: string): string {
  const totals = workoutTotals(workout)
  const parts = [formatDay(workout.date, today), plural(totals.exercises, 'exercise')]
  if (totals.volumeKg > 0) parts.push(formatVolumeLoad(totals.volumeKg, units))
  else if (totals.sets > 0) parts.push(plural(totals.sets, 'set'))
  return parts.join(' · ')
}

function repeatSubtitle(workout: Workout, today: string): string {
  const names = workout.exercises.map((e) => e.name)
  const shown = names.slice(0, 2).join(', ')
  return `${formatDay(workout.date, today)} · ${shown}${names.length > 2 ? ` +${names.length - 2}` : ''}`
}

function LiveCard({ workout, now }: { workout: Workout; now: number }) {
  const totals = workoutTotals(workout)
  const open = () => navigate(workoutPath(workout.id))
  return (
    <Card className="train-live">
      <div className="split train-live__top">
        <div className="train-live__text">
          <Tag tone="ember">In progress</Tag>
          <div className="t-h2 train-live__title">{workout.title}</div>
          <div className="t-small t-muted">
            Started {formatTime(workout.startedAt)} · {plural(totals.exercises, 'exercise')}, {plural(totals.sets, 'set')} done
          </div>
        </div>
        <div className="train-live__clock t-num" aria-label="Time so far">{formatClock(elapsedSec(workout.startedAt, undefined, now))}</div>
      </div>
      <Button variant="ember" size="lg" block icon={<Play size={20} strokeWidth={2.4} aria-hidden="true" />} onClick={open}>
        Resume workout
      </Button>
    </Card>
  )
}

export function TrainScreen(_props: Record<string, never>) {
  const toast = useToast()
  const confirm = useConfirm()
  const profile = useProfile()
  const workouts = useWorkouts()
  const { exercises: catalog } = useExerciseCatalog()
  const [startOpen, setStartOpen] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [shown, setShown] = useState(RECENT_STEP)
  const [busy, setBusy] = useState(false)

  const units: UnitSystem = profile?.units ?? 'metric'
  const live = useMemo(() => findInProgress(workouts, Date.now()), [workouts])
  const now = useNow(1000, live !== undefined)
  const today = todayISO(now)
  const stillLive = live && findInProgress([live], now) ? live : undefined

  const weeks = useMemo(() => (workouts ? weeklyTraining(workouts, WEEKS, today, catalog.length > 0 ? catalog : undefined) : []), [workouts, today, catalog])
  const thisWeek = weeks[weeks.length - 1]
  const bars: BarDatum[] = weeks.map((week, i) => ({
    key: week.weekStart,
    label: formatMonthDay(week.weekStart),
    detail: i === weeks.length - 1 ? 'This week' : `Week of ${formatMonthDay(week.weekStart)}`,
    value: week.sessions > 0 ? volumeValue(week.volumeKg, units) : null,
    tone: i === weeks.length - 1 ? 'muted' : 'default',
  }))

  const recent = useMemo(() => (workouts ?? []).filter((w) => w.id !== stillLive?.id).slice(0, shown), [workouts, stillLive, shown])
  const records = useMemo(() => recordCounts(workouts, recent), [workouts, recent])
  const candidates = useMemo(() => repeatCandidates((workouts ?? []).filter((w) => w.endedAt !== undefined)), [workouts])
  const total = workouts ? workouts.length - (stillLive ? 1 : 0) : 0

  const begin = async (source?: Workout) => {
    if (busy) return
    setBusy(true)
    try {
      const workout = source ? await startRepeat(source) : await startEmptyWorkout()
      setStartOpen(false)
      navigate(workoutPath(workout.id))
    } catch {
      toast('The workout could not be started. Check that this device has free storage and try again.', { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const start = async () => {
    if (stillLive) {
      const ok = await confirm({
        title: 'A workout is already in progress',
        body: `Starting another leaves \u201c${stillLive.title}\u201d open. You can finish it later from the list.`,
        confirmLabel: 'Start another',
        cancelLabel: 'Keep going',
      })
      if (!ok) return
    }
    if (candidates.length > 0) setStartOpen(true)
    else void begin()
  }

  const startButton = (
    <Button
      variant={stillLive ? 'secondary' : 'ember'}
      size="lg"
      block
      loading={busy && !startOpen}
      icon={<Plus size={20} strokeWidth={2.6} aria-hidden="true" />}
      onClick={() => void start()}
    >
      Start workout
    </Button>
  )

  return (
    <Screen title="Train" subtitle={thisWeek && thisWeek.sessions > 0 ? `${plural(thisWeek.sessions, 'session')} this week` : undefined}>
      {workouts === undefined ? (
        <>
          <Skeleton height={56} />
          <Skeleton height={300} />
          <Skeleton height={220} />
        </>
      ) : (
        <>
          {stillLive ? <LiveCard workout={stillLive} now={now} /> : null}

          {total === 0 && !stillLive ? (
            <Card>
              <EmptyState title="No workouts yet" action={startButton}>
                Your sessions, weekly volume and records will appear here once you log your first sets.
              </EmptyState>
            </Card>
          ) : (
            startButton
          )}

          {total > 0 || stillLive ? (
            <Section title="This week">
              <Stats>
                <Stat label="Sessions" value={String(thisWeek?.sessions ?? 0)} />
                <Stat label="Volume" value={formatNumber(volumeValue(thisWeek?.volumeKg ?? 0, units))} unit={weightUnit(units)} />
                <Stat label="Sets" value={String(thisWeek?.sets ?? 0)} />
              </Stats>
              <div className="train-chart">
                <div className="t-label">Volume per week, {weightUnit(units)}</div>
                <BarChart
                  data={bars}
                  height={150}
                  color="var(--strain)"
                  formatY={compact}
                  valueLabel="Volume"
                  categoryLabel="Week"
                  ariaLabel={`Training volume per week in ${weightUnit(units)}, last ${WEEKS} weeks`}
                  emptyText="No sets logged in the last 8 weeks"
                />
              </div>
            </Section>
          ) : null}

          {recent.length > 0 ? (
            <Section title="Recent workouts" variant="list">
              <Rows>
                {recent.map((workout) => {
                  const count = records.get(workout.id) ?? 0
                  return (
                    <ListRow
                      key={workout.id}
                      title={workout.title}
                      subtitle={recentSubtitle(workout, units, today)}
                      leading={<Dumbbell size={22} strokeWidth={2.1} aria-hidden="true" />}
                      end={count > 0 ? <Tag tone="ember">{plural(count, 'record')}</Tag> : workout.endedAt === undefined ? <Tag>Not finished</Tag> : undefined}
                      chevron
                      onClick={() => navigate(workoutPath(workout.id))}
                    />
                  )
                })}
              </Rows>
              {total > recent.length ? (
                <div className="train-more">
                  <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + 20)}>
                    Show more
                  </Button>
                </div>
              ) : null}
            </Section>
          ) : null}

          <Section title="Exercises" variant="list">
            <Rows>
              <ListRow
                title="Exercise library"
                subtitle={catalog.length > 0 ? `Search ${formatNumber(catalog.length)} exercises, or add your own` : 'Search exercises, or add your own'}
                leading={<Search size={22} strokeWidth={2.1} aria-hidden="true" />}
                chevron
                onClick={() => setLibraryOpen(true)}
              />
            </Rows>
          </Section>
        </>
      )}

      <Sheet
        open={startOpen}
        onClose={() => setStartOpen(false)}
        title="Start workout"
        footer={
          <Button variant="ember" size="lg" block loading={busy} icon={<Plus size={20} strokeWidth={2.6} aria-hidden="true" />} onClick={() => void begin()}>
            Start empty workout
          </Button>
        }
      >
        <div className="stack stack--tight">
          <p className="t-small t-muted">Repeat a recent one: the same exercises, starting from last time&rsquo;s weights.</p>
          <Rows>
            {candidates.map((workout) => (
              <ListRow
                key={workout.id}
                title={workout.title}
                subtitle={repeatSubtitle(workout, today)}
                leading={<RotateCcw size={20} strokeWidth={2.1} aria-hidden="true" />}
                chevron
                disabled={busy}
                onClick={() => void begin(workout)}
              />
            ))}
          </Rows>
        </div>
      </Sheet>

      {libraryOpen ? (
        <ExercisePicker
          open
          onClose={() => setLibraryOpen(false)}
          title="Exercise library"
          mode="open"
          equipmentFilter
          onPick={(def) => {
            setLibraryOpen(false)
            navigate(exercisePath(def.id))
          }}
        />
      ) : null}
    </Screen>
  )
}
