import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { GolfBall, HockeyStick, Play, Plus, RotateCcw, Search, Whistle } from 'lucide-react'
import { navigate } from '@/app/router'
import { formatClock, formatDay, formatMonthDay, formatTime, todayISO } from '@/lib/dates'
import { useWorkouts } from '@/lib/queries'
import { useProfile } from '@/lib/settings'
import { useExerciseCatalog } from '@/lib/training/exercises'
import { weeklyTraining } from '@/lib/training/strength'
import type { UnitSystem, Workout } from '@/lib/types'
import { formatNumber, weightUnit } from '@/lib/units'
import { Button, Card, EmptyState, ListRow, Rows, Screen, Section, Sheet, Skeleton, Stat, Stats, Tag, useToast } from '@/ui'
import { BarChart, type BarDatum } from '@/ui/charts'
import { startEmptyWorkout, startRepeat } from './actions'
import { ExercisePicker } from './ExercisePicker'
import { GolfSheet } from './GolfSheet'
import { HockeySheet } from './HockeySheet'
import { exercisePath, useNow, workoutPath } from './hooks'
import { findInProgress, repeatCandidates, workoutTotals } from './logic/draft'
import { recordCounts } from './logic/history'
import { golfRowSubtitle, lastGolfTransport } from './logic/golf'
import { hockeyRowSubtitle, type HockeySession } from './logic/hockey'
import { plural, workoutContents } from './logic/labels'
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

function recentSubtitle(workout: Workout, today: string): string {
  return `${formatDay(workout.date, today)} · ${workoutContents(workout)}`
}

function repeatSubtitle(workout: Workout, today: string): string {
  const names = workout.exercises.map((e) => e.name)
  const shown = names.slice(0, 2).join(', ')
  return `${formatDay(workout.date, today)} · ${shown}${names.length > 2 ? ` +${names.length - 2}` : ''}`
}

function LiveCard({ workout, now }: { workout: Workout; now: number }) {
  const totals = workoutTotals(workout)
  return (
    <Card className="train-live" onClick={() => navigate(workoutPath(workout.id))} label={`Resume ${workout.title}`}>
      <span className="train-live__text">
        <Tag tone="ember">In progress</Tag>
        <span className="t-h2 train-live__title">{workout.title}</span>
        <span className="t-small t-muted">
          Started {formatTime(workout.startedAt)} · {plural(totals.exercises, 'exercise')}, {plural(totals.sets, 'set')} done
        </span>
      </span>
      <span className="train-live__clock t-num">{formatClock(elapsedSec(workout.startedAt, undefined, now))}</span>
    </Card>
  )
}

export function TrainScreen(_props: Record<string, never>) {
  const toast = useToast()
  const profile = useProfile()
  const workouts = useWorkouts()
  const { exercises: catalog } = useExerciseCatalog()
  const [startOpen, setStartOpen] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [hockey, setHockey] = useState<HockeySession | null>(null)
  const [golf, setGolf] = useState(false)
  const [shown, setShown] = useState(RECENT_STEP)
  const [busy, setBusy] = useState(false)

  const units: UnitSystem = profile?.units ?? 'metric'
  const live = useMemo(() => findInProgress(workouts, Date.now()), [workouts])
  const now = useNow(1000, live !== undefined)
  const today = todayISO(now)
  const stillLive = live && findInProgress([live], now) ? live : undefined

  const weeks = useMemo(() => (workouts ? weeklyTraining(workouts, WEEKS, today, catalog.length > 0 ? catalog : undefined) : []), [workouts, today, catalog])
  const thisWeek = weeks[weeks.length - 1]
  const lifted = weeks.some((week) => week.volumeKg > 0)
  const bars: BarDatum[] = weeks.map((week, i) => ({
    key: week.weekStart,
    label: formatMonthDay(week.weekStart),
    detail: i === weeks.length - 1 ? 'This week' : `Week of ${formatMonthDay(week.weekStart)}`,
    // Weeks of hockey or cardio alone lift nothing; with no load in any week there is no axis worth drawing.
    value: week.sessions > 0 && lifted ? volumeValue(week.volumeKg, units) : null,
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

  const start = () => {
    if (candidates.length > 0) setStartOpen(true)
    else void begin()
  }

  const startIcon = <Plus size={20} strokeWidth={2.6} aria-hidden="true" />

  return (
    <Screen title="Train">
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
              <EmptyState
                title="No workouts yet"
                action={
                  <Button variant="ember" size="lg" block loading={busy} icon={startIcon} onClick={start}>
                    Start workout
                  </Button>
                }
              >
                Your sessions, weekly volume and records will appear here once you log your first sets.
              </EmptyState>
            </Card>
          ) : null}

          {/* Most of the owner's training is ice hockey, logged after the session: it comes first, workouts or not. */}
          <Section title="Hockey" variant="list">
            <Rows>
              <ListRow
                title="Log a game"
                subtitle={hockeyRowSubtitle(workouts, 'game', today)}
                leading={<HockeyStick size={22} strokeWidth={2.1} aria-hidden="true" />}
                chevron
                onClick={() => setHockey('game')}
              />
              <ListRow
                title="Log a practice"
                subtitle={hockeyRowSubtitle(workouts, 'practice', today)}
                leading={<Whistle size={22} strokeWidth={2.1} aria-hidden="true" />}
                chevron
                onClick={() => setHockey('practice')}
              />
            </Rows>
          </Section>

          <Section title="Golf" variant="list">
            <Rows>
              <ListRow
                title="Log a round"
                subtitle={golfRowSubtitle(workouts, today)}
                leading={<GolfBall size={22} strokeWidth={2.1} aria-hidden="true" />}
                chevron
                onClick={() => setGolf(true)}
              />
            </Rows>
          </Section>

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
                  emptyText={weeks.some((week) => week.sessions > 0) ? 'No weights lifted in the last 8 weeks' : 'No sets logged in the last 8 weeks'}
                />
              </div>
            </Section>
          ) : null}

          {recent.length > 0 ? (
            <Section title="Recent workouts" variant="list">
              <Rows>
                {recent.map((workout) => {
                  const count = records.get(workout.id) ?? 0
                  const volumeKg = workoutTotals(workout).volumeKg
                  return (
                    <ListRow
                      key={workout.id}
                      title={workout.title}
                      subtitle={recentSubtitle(workout, today)}
                      end={
                        <span className="train-end">
                          {volumeKg > 0 ? <span>{formatVolumeLoad(volumeKg, units)}</span> : null}
                          {count > 0 ? <Tag tone="ember">{plural(count, 'record')}</Tag> : workout.endedAt === undefined ? <Tag>Not finished</Tag> : null}
                        </span>
                      }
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

      {/* Rendered on the body: the screen's entrance animation would otherwise anchor a fixed element to the page, not the viewport. */}
      {workouts !== undefined && (total > 0 || stillLive)
        ? createPortal(
            <div className="train-dock" data-dock>
              {stillLive ? (
                <Button variant="primary" size="lg" block icon={<Play size={20} strokeWidth={2.4} aria-hidden="true" />} onClick={() => navigate(workoutPath(stillLive.id))}>
                  Resume workout
                </Button>
              ) : (
                <Button variant="primary" size="lg" block loading={busy && !startOpen} icon={startIcon} onClick={start}>
                  Start workout
                </Button>
              )}
            </div>,
            document.body,
          )
        : null}

      <Sheet
        open={startOpen}
        onClose={() => setStartOpen(false)}
        title="Start workout"
        footer={
          <Button variant="ember" size="lg" block loading={busy} icon={startIcon} onClick={() => void begin()}>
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

      {hockey ? <HockeySheet session={hockey} catalog={catalog} onClose={() => setHockey(null)} /> : null}
      {golf ? <GolfSheet transport={lastGolfTransport(workouts)} catalog={catalog} onClose={() => setGolf(false)} /> : null}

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
