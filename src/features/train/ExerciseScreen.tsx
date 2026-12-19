import { useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { goBack, navigate } from '@/app/router'
import { formatDay, formatMonthDay, todayISO } from '@/lib/dates'
import { useWorkouts } from '@/lib/queries'
import { useProfile } from '@/lib/settings'
import { equipmentLabel, MUSCLE_GROUP_LABEL, muscleGroupOf, useExercise } from '@/lib/training/exercises'
import type { ExerciseDef, UnitSystem } from '@/lib/types'
import { formatNumber, weightUnit } from '@/lib/units'
import { Button, Card, EmptyState, ListRow, Rows, Row, Screen, Section, Skeleton, Tag, Tile, useToast } from '@/ui'
import { TimeChart } from '@/ui/charts'
import { addExerciseToWorkout } from './actions'
import { holdKeyboard, releaseKeyboard } from './focus'
import { workoutPath } from './hooks'
import { findInProgress } from './logic/draft'
import { exerciseBests, exerciseSessions, snapshotDef } from './logic/history'
import { muscleName } from './logic/labels'
import { formatLoad, loadDecimals, loadToField, summarizeSets, volumeValue } from './logic/weights'
import './train.css'

const HISTORY_STEP = 12

function capital(text: string | undefined): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : ''
}

/** The catalogue's pictures, fetched lazily. A picture that does not load (offline) is simply left out. */
function Pictures({ def }: { def: ExerciseDef }) {
  const [failed, setFailed] = useState<readonly string[]>([])
  const images = (def.images ?? []).slice(0, 2).filter((src) => !failed.includes(src))
  if (images.length === 0) return null
  return (
    <div className={`train-pics${images.length === 1 ? ' train-pics--one' : ''}`}>
      {images.map((src, i) => (
        <img
          key={src}
          className="train-pic"
          src={src}
          alt={`${def.name}, ${i === 0 ? 'start position' : 'end position'}`}
          loading="lazy"
          decoding="async"
          crossOrigin="anonymous"
          referrerPolicy="no-referrer"
          onError={() => setFailed((list) => [...list, src])}
        />
      ))}
    </div>
  )
}

export function ExerciseScreen({ exerciseId }: { exerciseId: string }) {
  const toast = useToast()
  const found = useExercise(exerciseId)
  const workouts = useWorkouts()
  const profile = useProfile()
  const [shown, setShown] = useState(HISTORY_STEP)
  const [adding, setAdding] = useState(false)

  const units: UnitSystem = profile?.units ?? 'metric'
  const unit = weightUnit(units)
  const today = todayISO()
  const fallback = useMemo(() => (found === null ? snapshotDef(workouts, exerciseId) : null), [found, workouts, exerciseId])
  const def = found ?? fallback
  const sessions = useMemo(() => exerciseSessions(workouts, exerciseId), [workouts, exerciseId])
  const bests = useMemo(() => exerciseBests(sessions), [sessions])
  const live = useMemo(() => findInProgress(workouts, Date.now()), [workouts])

  const points = useMemo(
    () => sessions.filter((s) => s.e1rmKg !== null).map((s) => ({ x: s.startedAt, y: loadToField(s.e1rmKg ?? 0, units) })).reverse(),
    [sessions, units],
  )

  const back = () => goBack('/train')

  if (found === undefined || workouts === undefined) {
    return (
      <Screen title="Exercise" onBack={back}>
        <Skeleton height={160} />
        <Skeleton height={200} />
      </Screen>
    )
  }
  if (!def) {
    return (
      <Screen title="Exercise" onBack={back}>
        <Card>
          <EmptyState title="This exercise is not in the list" action={<Button onClick={() => navigate('/train', { replace: true })}>Back to Train</Button>}>
            It may be one of your own that was deleted, or the exercise list has not loaded on this device yet.
          </EmptyState>
        </Card>
      </Screen>
    )
  }

  const add = async () => {
    if (adding) return
    setAdding(true)
    holdKeyboard()
    try {
      const added = await addExerciseToWorkout({ def, ...(live ? { workoutId: live.id } : {}) })
      if (added.existing) toast(`${def.name} is already in this workout`)
      navigate(workoutPath(added.workoutId, added.entryId))
    } catch {
      releaseKeyboard()
      toast('The exercise could not be added. Check that this device has free storage and try again.', { kind: 'error' })
      setAdding(false)
    }
  }

  const digits = loadDecimals(units)
  const load = (kg: number) => formatNumber(loadToField(kg, units) ?? 0, digits)
  const secondary = (def.secondaryMuscles ?? []).map(muscleName).filter(Boolean)
  const primary = (def.primaryMuscles ?? []).map(muscleName).filter(Boolean)
  const addButton = (
    <Button variant={live ? 'ember' : 'secondary'} size="lg" block loading={adding} icon={<Plus size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void add()}>
      {live ? 'Add to workout' : 'Start a workout with this'}
    </Button>
  )

  return (
    <Screen title={def.name} onBack={back}>
      <Card>
        {def.name.length > 22 ? <h2 className="t-h3 train-fullname">{def.name}</h2> : null}
        <div className="train-tags">
          <Tag tone="solid">{MUSCLE_GROUP_LABEL[muscleGroupOf(def)]}</Tag>
          {def.equipment ? <Tag>{equipmentLabel(def.equipment)}</Tag> : null}
          {def.mechanic ? <Tag>{capital(def.mechanic)}</Tag> : null}
          {def.level ? <Tag>{capital(def.level)}</Tag> : null}
          {def.custom ? <Tag tone="ember">Yours</Tag> : null}
        </div>
        <Pictures def={def} />
        {primary.length > 0 || secondary.length > 0 ? (
          <div style={{ marginTop: 'var(--s3)' }}>
            <Rows>
              {primary.length > 0 ? <Row label="Works" value={primary.join(', ')} /> : null}
              {secondary.length > 0 ? <Row label="Also" value={secondary.join(', ')} /> : null}
            </Rows>
          </div>
        ) : null}
      </Card>

      {addButton}

      {sessions.length === 0 ? (
        <Card>
          <EmptyState title="Not logged yet">Your bests, a strength trend and every session will appear here once you log this exercise.</EmptyState>
        </Card>
      ) : (
        <>
          <Section title="Your bests" variant="plain">
            <div className="grid-2">
              {bests.heaviest ? (
                <Tile label="Heaviest set" value={load(bests.heaviest.weightKg)} unit={unit} note={`× ${bests.heaviest.reps} · ${formatMonthDay(bests.heaviest.date)}`} />
              ) : bests.reps ? (
                <Tile label="Most reps" value={String(bests.reps.reps)} unit="reps" note={formatMonthDay(bests.reps.date)} />
              ) : null}
              {bests.e1rm ? (
                <Tile label="Est. one-rep max" value={load(bests.e1rm.valueKg)} unit={unit} note={`from ${formatLoad(bests.e1rm.weightKg, units)} × ${bests.e1rm.reps}`} />
              ) : null}
              {bests.volume ? (
                <Tile label="Most volume" value={formatNumber(volumeValue(bests.volume.valueKg, units))} unit={unit} note={`in one session · ${formatMonthDay(bests.volume.date)}`} />
              ) : null}
              <Tile label="Sessions" value={String(sessions.length)} note={`since ${formatMonthDay(sessions[sessions.length - 1]?.date ?? today)}`} />
            </div>
          </Section>

          {points.length > 0 ? (
            <Section title="Strength trend">
              <div className="stack stack--tight">
                <div className="t-label">Estimated one-rep max, {unit}</div>
                {points.length > 1 ? (
                  <TimeChart
                    series={[{ id: 'e1rm', label: 'Estimated one-rep max', color: 'var(--strain)', kind: 'line', points }]}
                    height={190}
                    formatY={(y) => formatNumber(y, 1)}
                    ariaLabel={`Estimated one-rep max for ${def.name} per session, in ${unit}`}
                    xLabel="Session"
                  />
                ) : (
                  <p className="t-muted">One session so far. A trend appears after the next one.</p>
                )}
                <p className="t-small t-faint">Epley estimate from the best set of each session; sets above 12 reps are left out.</p>
              </div>
            </Section>
          ) : null}

          <Section title="History" variant="list">
            <Rows>
              {sessions.slice(0, shown).map((session) => (
                <ListRow
                  key={session.workoutId}
                  title={formatDay(session.date, today)}
                  subtitle={summarizeSets(session.sets, units)}
                  chevron
                  onClick={() => navigate(workoutPath(session.workoutId))}
                />
              ))}
            </Rows>
            {sessions.length > shown ? (
              <div className="train-more">
                <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + HISTORY_STEP)}>
                  Show more
                </Button>
              </div>
            ) : null}
          </Section>
        </>
      )}

      {def.instructions && def.instructions.length > 0 ? (
        <Section title="How to do it">
          <ol className="train-steps">
            {def.instructions.map((step, i) => (
              <li key={i}>
                <span>{step}</span>
              </li>
            ))}
          </ol>
        </Section>
      ) : null}
    </Screen>
  )
}
