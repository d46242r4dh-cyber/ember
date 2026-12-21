import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Camera, Flag, MoreHorizontal, Pencil, Plus } from 'lucide-react'
import { useCapture } from '@/app/capture'
import { goBack, navigate, useRoute } from '@/app/router'
import { useWork } from '@/app/work'
import { formatClock, formatDay, formatDuration, formatTime, todayISO } from '@/lib/dates'
import { useHrMinutesBetween, useWorkouts } from '@/lib/queries'
import { useProfile, useSettings } from '@/lib/settings'
import { exercisesById, useExerciseCatalog } from '@/lib/training/exercises'
import { isAssisted, lastPerformance, standardPlates, warmupSets, type LastPerformance, type NextSetSuggestion } from '@/lib/training/strength'
import type { ExerciseDef, SetEntry, UnitSystem, Workout } from '@/lib/types'
import { formatKcal, lbToKg } from '@/lib/units'
import { Button, Card, EmptyState, IconButton, Screen, Skeleton, useConfirm, useToast } from '@/ui'
import { bandKcal, buildFinished, dismissTips, removeWorkout, restoreWorkout, useTips } from './actions'
import { ExercisePicker } from './ExercisePicker'
import { focusEntryField, holdKeyboard } from './focus'
import { exercisePath, useNow, workoutPath } from './hooks'
import { addBandHeartRate, bandHeartRate, needsBandHeartRate } from './logic/band'
import {
  addExercise,
  addSet,
  applySuggestion,
  canComplete,
  defaultMode,
  durationMin,
  exerciseFromDef,
  insertExercise,
  insertSet,
  insertWarmups,
  isBarbell,
  isBodyweight,
  isInProgress,
  modeOf,
  moveExercise,
  nextUndoneSet,
  patchSet,
  removeExercise,
  removeSet,
  setLabels,
  setMode,
  startingSets,
  toggleDone,
  unticked,
  workoutTotals,
  type TrackingMode,
} from './logic/draft'
import { golfTransportLabel } from './logic/golf'
import { workoutRecords } from './logic/history'
import { plural } from './logic/labels'
import { adjustRest, elapsedSec, isRestOver, parseRest, serializeRest, startRest, type RestTimer } from './logic/timer'
import { defaultTitle } from './logic/titles'
import { changedFields } from './logic/weights'
import { unlockSound } from './sound'
import { useWorkoutDraft } from './store'
import { BandCard } from './workout/BandCard'
import { ExerciseCard } from './workout/ExerciseCard'
import { RestBar } from './workout/RestBar'
import { DetailsSheet, ExerciseMenuSheet, FinishSheet, PlateSheet, SetMenuSheet, WorkoutMenuSheet } from './workout/sheets'
import './train.css'

type SheetState =
  | { kind: 'menu' }
  | { kind: 'details' }
  | { kind: 'picker' }
  | { kind: 'summary'; leave: boolean }
  | { kind: 'set'; entryId: string; setId: string }
  | { kind: 'exercise'; entryId: string }
  | { kind: 'plates'; entryId: string }
  | null

const REST_KEY = 'ember:rest'

/** A rest that was running for this workout before a reload, if it is not over yet. */
function loadRest(workoutId: string): RestTimer | null {
  try {
    const timer = parseRest(window.localStorage.getItem(REST_KEY))
    return timer && timer.workoutId === workoutId && !isRestOver(timer, Date.now()) ? timer : null
  } catch {
    return null
  }
}

function storeRest(timer: RestTimer | null): void {
  try {
    if (timer) window.localStorage.setItem(REST_KEY, serializeRest(timer))
    else window.localStorage.removeItem(REST_KEY)
  } catch {
    // Private browsing can refuse storage; the timer still runs for this visit.
  }
}

/** Every other workout, as one array that keeps its identity until one of them actually changes. */
function useHistory(all: Workout[] | undefined, excludeId: string): Workout[] | undefined {
  const cache = useRef<{ key: string; list: Workout[] } | null>(null)
  return useMemo(() => {
    if (!all) return undefined
    const list = all.filter((w) => w.id !== excludeId)
    const key = list.map((w) => `${w.id}:${w.updatedAt}`).join(';')
    if (cache.current?.key === key) return cache.current.list
    cache.current = { key, list }
    return list
  }, [all, excludeId])
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const now = useNow(1000)
  return <span className="t-num">{formatClock(elapsedSec(startedAt, undefined, now))}</span>
}

function subtitle(workout: Workout, inProgress: boolean, today: string) {
  if (inProgress) {
    return (
      <>
        <Elapsed startedAt={workout.startedAt} /> · started {formatTime(workout.startedAt)}
      </>
    )
  }
  const minutes = durationMin(workout)
  if (minutes === null) return `${formatDay(workout.date, today)} · not finished`
  // A round of golf says how it was played, which its energy depends on.
  const golf = golfTransportLabel(workout)
  return `${formatDay(workout.date, today)} · ${formatDuration(Math.max(1, minutes))}${golf ? ` · ${golf}` : ''}${workout.kcal ? ` · ${formatKcal(workout.kcal)} kcal` : ''}`
}

export function WorkoutScreen({ workoutId }: { workoutId: string }) {
  const route = useRoute()
  const toast = useToast()
  const confirm = useConfirm()
  const { open: openCapture, request } = useCapture()
  const profile = useProfile()
  const settings = useSettings()
  const { workout, change, flush, discard } = useWorkoutDraft(workoutId)
  // A new version of the app waits while the logger is open (app/updates.ts): typing and the rest timer live here.
  useWork(workout ? { kind: 'workout' } : null)
  const history = useHistory(useWorkouts(), workoutId)
  const { exercises: catalog } = useExerciseCatalog()
  const tips = useTips()

  const [sheet, setSheet] = useState<SheetState>(null)
  const [rest, setRest] = useState<RestTimer | null>(() => loadRest(workoutId))
  const [focusId, setFocusId] = useState<string | null>(null)
  const [finishing, setFinishing] = useState(false)

  const units: UnitSystem = profile?.units ?? 'metric'
  const latest = useRef(workout)
  latest.current = workout
  const restSec = useRef(0)
  restSec.current = settings?.restTimerSec ?? 0
  const today = todayISO()
  const inProgress = workout ? isInProgress(workout, Date.now()) : false

  const defs = useMemo(() => exercisesById(catalog), [catalog])
  const exerciseKey = workout ? workout.exercises.map((e) => e.exerciseId).join('|') : ''
  const startedAt = workout?.startedAt
  const lastByExercise = useMemo(() => {
    const map = new Map<string, LastPerformance | null>()
    if (!history || startedAt === undefined) return map
    for (const id of exerciseKey.split('|')) if (id) map.set(id, lastPerformance(history, id, startedAt))
    return map
  }, [history, exerciseKey, startedAt])

  // ---------------------------------------------------------------- the band

  // The band's minutes for a finished workout. They usually arrive at the band's next download,
  // hours after the session, so the query stays live while the workout is open.
  const endedAt = workout?.endedAt
  const bandRows = useHrMinutesBetween(endedAt !== undefined ? startedAt : undefined, endedAt)
  const heart = useMemo(() => (bandRows && startedAt !== undefined && endedAt !== undefined ? bandHeartRate(bandRows, startedAt, endedAt) : null), [bandRows, startedAt, endedAt])

  // Once the band covers a finished workout that has no heart rate yet, store it and redo the energy
  // estimate with it, once per visit. addBandHeartRate leaves a workout in progress, or one that
  // already has a heart rate, untouched, so this cannot repeat itself or meet the logger's edits.
  const bandTried = useRef<string | null>(null)
  const wantsBand = workout ? needsBandHeartRate(workout) : false
  useEffect(() => {
    const current = latest.current
    if (!heart || !wantsBand || !current || bandTried.current === current.id) return
    bandTried.current = current.id
    bandKcal(current, heart.avgHr)
      .then((kcal) => change((w) => (w.id === current.id ? addBandHeartRate(w, heart, kcal) : w)))
      .catch(() => {
        // The estimate could not be read (storage blocked): the heart rate still shows on the card; next visit tries again.
      })
  }, [heart, wantsBand, change])

  const updateRest = useCallback((next: RestTimer | null) => {
    setRest(next)
    storeRest(next)
  }, [])

  // ---------------------------------------------------------------- sets

  const onPatchSet = useCallback((entryId: string, setId: string, patch: Partial<Omit<SetEntry, 'id'>>) => {
    change((w) => {
      const set = w.exercises.find((e) => e.id === entryId)?.sets.find((s) => s.id === setId)
      if (!set) return w
      const real = changedFields(set, patch, units)
      return Object.keys(real).length === 0 ? w : patchSet(w, entryId, setId, real)
    }, { typing: true })
  }, [change, units])

  const onToggleSet = useCallback((entryId: string, setId: string) => {
    // This tap is what lets the rest timer's tone play later.
    unlockSound()
    const result: { outcome: 'done' | 'undone' | 'empty' | 'missing'; timed: boolean } = { outcome: 'missing', timed: false }
    change((w) => {
      const entry = w.exercises.find((e) => e.id === entryId)
      const set = entry?.sets.find((s) => s.id === setId)
      if (!entry || !set) return w
      result.timed = modeOf(entry) === 'timed'
      if (!set.done && !canComplete(set)) {
        result.outcome = 'empty'
        return w
      }
      result.outcome = set.done ? 'undone' : 'done'
      return toggleDone(w, entryId, setId)
    })
    if (result.outcome === 'done' && latest.current?.endedAt === undefined) {
      updateRest(startRest(workoutId, Date.now(), restSec.current))
    } else if (result.outcome === 'empty') {
      // Nothing to count yet: put the cursor where the number goes.
      const row = Array.from(document.querySelectorAll<HTMLElement>('[data-set]')).find((el) => el.dataset.set === setId)
      const fields = row?.querySelectorAll<HTMLInputElement>('input')
      const field = result.timed ? fields?.[0] : fields?.[1]
      field?.focus()
    }
  }, [change, updateRest, workoutId])

  const onSetMenu = useCallback((entryId: string, setId: string) => setSheet({ kind: 'set', entryId, setId }), [])
  const onAddSet = useCallback((entryId: string) => change((w) => addSet(w, entryId)), [change])
  const onExerciseMenu = useCallback((entryId: string) => setSheet({ kind: 'exercise', entryId }), [])
  const onPlates = useCallback((entryId: string) => setSheet({ kind: 'plates', entryId }), [])
  const onApply = useCallback((entryId: string, suggestion: NextSetSuggestion) => change((w) => applySuggestion(w, entryId, suggestion)), [change])
  const onDismissTips = useCallback((entryId: string) => void dismissTips(entryId), [])

  const removeSetWithUndo = (entryId: string, setId: string) => {
    const entry = workout?.exercises.find((e) => e.id === entryId)
    const index = entry?.sets.findIndex((s) => s.id === setId) ?? -1
    const set = entry?.sets[index]
    setSheet(null)
    if (!set) return
    change((w) => removeSet(w, entryId, setId))
    toast('Set removed', { action: { label: 'Undo', onClick: () => change((w) => insertSet(w, entryId, set, index)) } })
  }

  // ---------------------------------------------------------------- exercises

  const removeExerciseWithUndo = (entryId: string) => {
    const index = workout?.exercises.findIndex((e) => e.id === entryId) ?? -1
    const entry = workout?.exercises[index]
    setSheet(null)
    if (!entry) return
    change((w) => removeExercise(w, entryId))
    toast(`${entry.name} removed`, { action: { label: 'Undo', onClick: () => change((w) => insertExercise(w, entry, index)) } })
  }

  const addWarmups = (entryId: string) => {
    const entry = workout?.exercises.find((e) => e.id === entryId)
    setSheet(null)
    if (!entry) return
    const equipment = defs.get(entry.exerciseId)?.equipment ?? entry.equipment
    const work = entry.sets.find((s) => !s.warmup && !s.done && s.weightKg > 0) ?? entry.sets.find((s) => !s.warmup && s.weightKg > 0)
    const barKg = isBarbell(equipment) ? standardPlates(units).barKg : 0
    const ramp = work ? warmupSets(work.weightKg, barKg, units === 'imperial' ? lbToKg(5) : 2.5) : []
    if (ramp.length === 0) {
      toast('That weight is light enough to start without a ramp.')
      return
    }
    change((w) => insertWarmups(w, entryId, ramp))
  }

  const changeMode = (entryId: string, mode: TrackingMode) => {
    setSheet(null)
    change((w) => setMode(w, entryId, mode))
  }

  const pick = (def: ExerciseDef) => {
    const current = latest.current
    if (!current) return
    holdKeyboard()
    const found = current.exercises.find((e) => e.exerciseId === def.id)
    let entryId: string
    if (found) {
      entryId = found.id
      toast(`${def.name} is already in this workout`)
    } else {
      const last = lastPerformance(history ?? [], def.id, current.startedAt)?.sets
      const entry = exerciseFromDef(def, startingSets(defaultMode(def), last))
      entryId = entry.id
      change((w) => addExercise(w, entry))
    }
    setSheet(null)
    setFocusId(entryId)
  }

  const photograph = () => {
    setSheet(null)
    void flush().then(() => openCapture({ kind: 'exercise-photo', workoutId }))
  }

  // Scroll to a newly added exercise and put the cursor in its first field, once nothing covers the screen.
  const queryFocus = route.query.get('focus')
  const wanted = focusId ?? queryFocus
  const wantedReady = Boolean(wanted && workout?.exercises.some((e) => e.id === wanted))
  const covered = sheet !== null || request !== null
  useEffect(() => {
    if (!wanted || !wantedReady || covered) return
    const id = window.setTimeout(() => {
      focusEntryField(wanted)
      setFocusId(null)
      if (queryFocus) navigate(workoutPath(workoutId), { replace: true })
    }, 60)
    return () => window.clearTimeout(id)
  }, [wanted, wantedReady, covered, queryFocus, workoutId])

  // ---------------------------------------------------------------- workout

  const finish = async () => {
    setSheet(null)
    const current = latest.current
    if (!current || finishing) return
    if (current.endedAt !== undefined) {
      setSheet({ kind: 'summary', leave: false })
      return
    }
    const open = unticked(current)
    if (workoutTotals(current).sets === 0) {
      const ok = await confirm({
        title: 'No sets are ticked yet',
        body: 'Finished like this, the workout counts for no volume. You can still tick sets afterwards.',
        confirmLabel: 'Finish anyway',
        cancelLabel: 'Keep going',
      })
      if (!ok) return
    } else if (open > 0) {
      const ok = await confirm({
        title: `${plural(open, 'set')} not ticked`,
        body: `${open === 1 ? 'It stays' : 'They stay'} in the workout but will not count toward volume or records.`,
        confirmLabel: 'Finish workout',
        cancelLabel: 'Keep going',
      })
      if (!ok) return
    }
    setFinishing(true)
    try {
      await flush()
      const finished = await buildFinished(latest.current ?? current)
      change(() => finished)
      await flush()
      updateRest(null)
      setSheet({ kind: 'summary', leave: true })
    } catch {
      toast('The workout could not be finished. Your sets are still saved; try again.', { kind: 'error' })
    } finally {
      setFinishing(false)
    }
  }

  const remove = async () => {
    setSheet(null)
    const ok = await confirm({
      title: 'Delete this workout?',
      body: 'Its exercises, sets and notes are removed. You can undo right after.',
      confirmLabel: 'Delete workout',
      danger: true,
    })
    if (!ok) return
    try {
      await flush()
      discard()
      const deleted = await removeWorkout(workoutId)
      updateRest(null)
      goBack('/train')
      if (deleted) toast('Workout deleted', { action: { label: 'Undo', onClick: () => void restoreWorkout(deleted) } })
    } catch {
      toast('The workout could not be deleted. Try again.', { kind: 'error' })
    }
  }

  const closeDetails = () => {
    setSheet(null)
    change((w) => {
      const title = w.title.trim()
      const note = w.note?.trim()
      const next: Workout = { ...w, title: title || defaultTitle(w.exercises, w.startedAt) }
      if (note) next.note = note
      else delete next.note
      return next.title === w.title && next.note === w.note ? w : next
    })
  }

  const closeSummary = (leave: boolean) => {
    setSheet(null)
    if (leave) goBack('/train')
  }

  // ---------------------------------------------------------------- render

  if (workout === undefined) {
    return (
      <Screen title="Workout" onBack={() => goBack('/train')}>
        <Skeleton height={220} />
        <Skeleton height={220} />
      </Screen>
    )
  }
  if (workout === null) {
    return (
      <Screen title="Workout" onBack={() => goBack('/train')}>
        <Card>
          <EmptyState title="This workout is not here" action={<Button onClick={() => navigate('/train', { replace: true })}>Back to Train</Button>}>
            It may have been deleted. Your other workouts are on the Train tab.
          </EmptyState>
        </Card>
      </Screen>
    )
  }

  const sheetEntry = sheet && 'entryId' in sheet ? workout.exercises.find((e) => e.id === sheet.entryId) : undefined
  const sheetSet = sheet?.kind === 'set' ? sheetEntry?.sets.find((s) => s.id === sheet.setId) : undefined
  const showRest = rest !== null && rest.workoutId === workoutId && workout.endedAt === undefined
  const addIcon = <Plus size={20} strokeWidth={2.2} aria-hidden="true" />

  return (
    <Screen
      title={
        <button type="button" className="train-title" aria-label={`${workout.title}. Edit name and notes`} onClick={() => setSheet({ kind: 'details' })}>
          <span className="train-title__text">{workout.title}</span>
          <Pencil className="train-title__icon" size={18} strokeWidth={2.2} aria-hidden="true" />
        </button>
      }
      subtitle={subtitle(workout, inProgress, today)}
      onBack={() => goBack('/train')}
      actions={
        <IconButton label="Workout options" onClick={() => setSheet({ kind: 'menu' })}>
          <MoreHorizontal size={24} strokeWidth={2.2} aria-hidden="true" />
        </IconButton>
      }
    >
      {workout.note ? (
        <Card onClick={() => setSheet({ kind: 'details' })} label="Notes. Edit">
          <span className="t-small t-muted" style={{ display: 'block', whiteSpace: 'pre-wrap' }}>{workout.note}</span>
        </Card>
      ) : null}

      {workout.endedAt !== undefined && heart && bandRows ? <BandCard workout={workout} rows={bandRows} heart={heart} profile={profile} /> : null}

      {workout.exercises.length === 0 ? (
        <Card>
          <EmptyState
            title="No exercises yet"
            action={
              <div className="train-actions" style={{ alignSelf: 'stretch' }}>
                <Button variant="ember" size="lg" block icon={addIcon} onClick={() => setSheet({ kind: 'picker' })}>
                  Add exercise
                </Button>
                <Button size="lg" block icon={<Camera size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={photograph}>
                  Photograph a machine
                </Button>
              </div>
            }
          >
            Pick the first exercise, or photograph the machine you are about to use. Then type your sets.
          </EmptyState>
        </Card>
      ) : (
        <>
          {workout.exercises.map((entry) => (
            <ExerciseCard
              key={entry.id}
              entry={entry}
              def={defs.get(entry.exerciseId)}
              units={units}
              last={lastByExercise.get(entry.exerciseId) ?? null}
              tips={tips?.[entry.id]}
              onPatchSet={onPatchSet}
              onToggleSet={onToggleSet}
              onSetMenu={onSetMenu}
              onAddSet={onAddSet}
              onMenu={onExerciseMenu}
              onPlates={onPlates}
              onApply={onApply}
              onDismissTips={onDismissTips}
            />
          ))}
          <div className="train-actions">
            <Button size="lg" block icon={addIcon} onClick={() => setSheet({ kind: 'picker' })}>
              Add exercise
            </Button>
            {workout.endedAt === undefined ? (
              <Button variant="primary" size="lg" block loading={finishing} icon={<Flag size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void finish()}>
                Finish workout
              </Button>
            ) : null}
          </div>
        </>
      )}

      {showRest && rest ? <RestBar timer={rest} onAdjust={(delta) => updateRest(adjustRest(rest, delta, Date.now()))} onDismiss={() => updateRest(null)} /> : null}

      {sheet?.kind === 'menu' ? (
        <WorkoutMenuSheet workout={workout} today={today} onClose={() => setSheet(null)} onFinish={() => void finish()} onDetails={() => setSheet({ kind: 'details' })} onDelete={() => void remove()} />
      ) : null}

      {sheet?.kind === 'details' ? (
        <DetailsSheet workout={workout} onClose={closeDetails} onChange={(patch) => change((w) => ({ ...w, ...patch }), { typing: true })} />
      ) : null}

      {sheet?.kind === 'picker' ? <ExercisePicker open onClose={() => setSheet(null)} onPick={pick} onPhotograph={photograph} /> : null}

      {sheet?.kind === 'set' && sheetEntry && sheetSet ? (
        <SetMenuSheet
          set={sheetSet}
          label={setLabels(sheetEntry.sets)[sheetEntry.sets.indexOf(sheetSet)] ?? ''}
          onClose={() => setSheet(null)}
          onPatch={(patch) => change((w) => patchSet(w, sheetEntry.id, sheetSet.id, patch))}
          onRemove={() => removeSetWithUndo(sheetEntry.id, sheetSet.id)}
        />
      ) : null}

      {sheet?.kind === 'exercise' && sheetEntry ? (
        <ExerciseMenuSheet
          entry={sheetEntry}
          index={workout.exercises.indexOf(sheetEntry)}
          count={workout.exercises.length}
          // On an assisted machine a lighter ramp means less help, so every "warm-up" would be harder than the work set.
          canWarmUp={modeOf(sheetEntry) === 'load' && !isBodyweight(sheetEntry.equipment) && !isAssisted(sheetEntry) && sheetEntry.sets.some((s) => !s.warmup && s.weightKg > 0)}
          onClose={() => setSheet(null)}
          onDetails={() => {
            setSheet(null)
            navigate(exercisePath(sheetEntry.exerciseId))
          }}
          onWarmUp={() => addWarmups(sheetEntry.id)}
          onMode={(mode) => changeMode(sheetEntry.id, mode)}
          onMove={(delta) => {
            setSheet(null)
            change((w) => moveExercise(w, sheetEntry.id, delta))
          }}
          onRemove={() => removeExerciseWithUndo(sheetEntry.id)}
        />
      ) : null}

      {sheet?.kind === 'plates' && sheetEntry ? (
        <PlateSheet
          targetKg={(nextUndoneSet({ sets: sheetEntry.sets.filter((s) => !s.warmup) }) ?? sheetEntry.sets[sheetEntry.sets.length - 1])?.weightKg ?? 0}
          units={units}
          onClose={() => setSheet(null)}
        />
      ) : null}

      {sheet?.kind === 'summary' ? <FinishSheet workout={workout} records={workoutRecords(history, workout)} units={units} onClose={() => closeSummary(sheet.leave)} /> : null}
    </Screen>
  )
}
