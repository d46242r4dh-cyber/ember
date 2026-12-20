import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Dumbbell, Flag, Info, ListPlus, Pencil, Timer, Trash2, Trophy } from 'lucide-react'
import { formatDay, formatDuration, formatMonthDay } from '@/lib/dates'
import { plateBreakdown, standardPlates, type PersonalRecord } from '@/lib/training/strength'
import type { SetEntry, UnitSystem, Workout, WorkoutExercise } from '@/lib/types'
import { formatKcal, formatNumber, KG_PER_LB, weightUnit } from '@/lib/units'
import { Banner, Button, Chip, ListRow, NumberField, Rows, Segmented, SettingRow, Sheet, Stat, Stats, TextAreaField, TextField, Toggle } from '@/ui'
import { durationMin, modeOf, workoutTotals, type TrackingMode } from '../logic/draft'
import type { RecordSummary } from '../logic/history'
import { plural } from '../logic/labels'
import { fieldToLoadKg, formatLoad, formatVolumeLoad, loadDecimals, loadToField, MAX_LOAD_KG, volumeValue } from '../logic/weights'

// ---------------------------------------------------------------- one set

const RPE_VALUES = [6, 7, 7.5, 8, 8.5, 9, 9.5, 10] as const

export interface SetMenuProps {
  set: SetEntry
  label: string
  onClose: () => void
  onPatch: (patch: Partial<Omit<SetEntry, 'id'>>) => void
  onRemove: () => void
}

/** Options for one set: warm-up, effort, remove. Changes apply at once. */
export function SetMenuSheet({ set, label, onClose, onPatch, onRemove }: SetMenuProps) {
  return (
    <Sheet
      open
      onClose={onClose}
      title={set.warmup ? 'Warm-up set' : `Set ${label}`}
      footer={
        <div className="train-foot">
          <Button variant="primary" block onClick={onClose}>
            Done
          </Button>
          <Button variant="danger" block icon={<Trash2 size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={onRemove}>
            Remove set
          </Button>
        </div>
      }
    >
      <SettingRow title="Warm-up set" description="Left out of volume, records and next-time suggestions.">
        <Toggle label="Warm-up set" checked={Boolean(set.warmup)} onChange={(checked) => onPatch({ warmup: checked })} />
      </SettingRow>
      <div className="train-rpe">
        <div>
          <div className="setting__title">Effort (RPE)</div>
          <div className="setting__desc">10 is all out. 8 means about two more reps were possible.</div>
        </div>
        <div className="chips" role="group" aria-label="Effort, RPE">
          {RPE_VALUES.map((value) => (
            <Chip key={value} pressed={set.rpe === value} onClick={() => onPatch({ rpe: set.rpe === value ? undefined : value })}>
              {formatNumber(value, 1)}
            </Chip>
          ))}
        </div>
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------- one exercise

export interface ExerciseMenuProps {
  entry: WorkoutExercise
  index: number
  count: number
  /** Whether warm-up sets can be worked out (a loaded lift with a working weight). */
  canWarmUp: boolean
  onClose: () => void
  onDetails: () => void
  onWarmUp: () => void
  onMode: (mode: TrackingMode) => void
  onMove: (delta: number) => void
  onRemove: () => void
}

export function ExerciseMenuSheet({ entry, index, count, canWarmUp, onClose, onDetails, onWarmUp, onMode, onMove, onRemove }: ExerciseMenuProps) {
  const mode = modeOf(entry)
  return (
    <Sheet
      open
      onClose={onClose}
      title={entry.name}
      footer={
        <Button variant="danger" block icon={<Trash2 size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={onRemove}>
          Remove exercise
        </Button>
      }
    >
      <Rows>
        <ListRow title="Exercise details" subtitle="How to do it, your bests and history" leading={<Info size={22} strokeWidth={2.1} aria-hidden="true" />} chevron onClick={onDetails} />
        {canWarmUp ? (
          <ListRow title="Add warm-up sets" subtitle="A ramp up to your first working weight" leading={<ListPlus size={22} strokeWidth={2.1} aria-hidden="true" />} onClick={onWarmUp} />
        ) : null}
        {mode === 'load' ? (
          <ListRow title="Log time and distance" subtitle="For cardio and timed holds" leading={<Timer size={22} strokeWidth={2.1} aria-hidden="true" />} onClick={() => onMode('timed')} />
        ) : (
          <ListRow title="Log weight and reps" subtitle="For lifts and bodyweight work" leading={<Dumbbell size={22} strokeWidth={2.1} aria-hidden="true" />} onClick={() => onMode('load')} />
        )}
        {index > 0 ? <ListRow title="Move up" leading={<ArrowUp size={22} strokeWidth={2.1} aria-hidden="true" />} onClick={() => onMove(-1)} /> : null}
        {index < count - 1 ? <ListRow title="Move down" leading={<ArrowDown size={22} strokeWidth={2.1} aria-hidden="true" />} onClick={() => onMove(1)} /> : null}
      </Rows>
    </Sheet>
  )
}

// ---------------------------------------------------------------- the workout

export interface WorkoutMenuProps {
  workout: Workout
  today: string
  onClose: () => void
  onFinish: () => void
  onDetails: () => void
  onDelete: () => void
}

export function WorkoutMenuSheet({ workout, today, onClose, onFinish, onDetails, onDelete }: WorkoutMenuProps) {
  const minutes = durationMin(workout)
  return (
    <Sheet
      open
      onClose={onClose}
      title="Workout"
      footer={
        <Button variant="danger" block icon={<Trash2 size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={onDelete}>
          Delete workout
        </Button>
      }
    >
      <Rows>
        {workout.endedAt === undefined ? (
          <ListRow title="Finish workout" subtitle="Save it and see the summary" leading={<Flag size={22} strokeWidth={2.1} aria-hidden="true" />} onClick={onFinish} />
        ) : (
          <ListRow
            title="Summary"
            subtitle={`${formatDay(workout.date, today)}${minutes !== null ? `, ${formatDuration(minutes)}` : ''}`}
            leading={<Trophy size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={onFinish}
          />
        )}
        <ListRow
          title="Name and notes"
          subtitle={workout.note?.trim() ? workout.note.trim() : 'Rename the workout or add a note'}
          leading={<Pencil size={22} strokeWidth={2.1} aria-hidden="true" />}
          onClick={onDetails}
        />
      </Rows>
    </Sheet>
  )
}

export interface DetailsProps {
  workout: Workout
  onClose: () => void
  /** Called on every keystroke; the screen saves it like any other typing. */
  onChange: (patch: { title?: string; note?: string }) => void
}

/** Name and notes. Typing is saved as it happens, so there is nothing to discard. */
export function DetailsSheet({ workout, onClose, onChange }: DetailsProps) {
  return (
    <Sheet
      open
      onClose={onClose}
      title="Name and notes"
      footer={
        <Button variant="primary" block onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="stack">
        <TextField label="Name" value={workout.title} maxLength={60} placeholder="Push day" enterKeyHint="done" autoCapitalize="sentences" onChange={(title) => onChange({ title })} />
        <TextAreaField label="Notes" value={workout.note ?? ''} maxLength={2000} placeholder="How it went, what to change next time" onChange={(note) => onChange({ note })} />
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------- plates

export interface PlateSheetProps {
  /** The load to break down, kg. */
  targetKg: number
  units: UnitSystem
  onClose: () => void
}

const BARS: Record<UnitSystem, readonly { value: string; label: string; kg: number }[]> = {
  metric: [
    { value: '20', label: '20 kg bar', kg: 20 },
    { value: '15', label: '15 kg bar', kg: 15 },
    { value: '10', label: '10 kg bar', kg: 10 },
  ],
  imperial: [
    { value: '45', label: '45 lb bar', kg: 45 * KG_PER_LB },
    { value: '35', label: '35 lb bar', kg: 35 * KG_PER_LB },
    { value: '15', label: '15 lb bar', kg: 15 * KG_PER_LB },
  ],
}

/** Which plates go on each side of the bar for a weight (plateBreakdown: fewest plates, closest loadable weight when it cannot be exact). */
export function PlateSheet({ targetKg, units, onClose }: PlateSheetProps) {
  const bars = BARS[units]
  const [bar, setBar] = useState(bars[0]?.value ?? '20')
  const [target, setTarget] = useState<number | null>(() => loadToField(targetKg, units))
  const barKg = bars.find((b) => b.value === bar)?.kg ?? standardPlates(units).barKg
  const wantKg = fieldToLoadKg(target, units)
  const result = useMemo(() => plateBreakdown(wantKg, barKg, standardPlates(units).platesKg), [wantKg, barKg, units])
  const digits = loadDecimals(units)
  const plate = (kg: number) => formatNumber(loadToField(kg, units) ?? 0, digits)

  return (
    <Sheet
      open
      onClose={onClose}
      title="Plates"
      footer={
        <Button variant="primary" block onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="stack">
        <NumberField label="Weight on the bar, bar included" value={target} decimals={digits} min={0} max={loadToField(MAX_LOAD_KG, units) ?? undefined} suffix={weightUnit(units)} onChange={setTarget} />
        <Segmented label="Bar" value={bar} options={bars.map((b) => ({ value: b.value, label: b.label }))} onChange={setBar} />
        {wantKg <= 0 ? (
          <p className="t-muted">Type a weight to see the plates for each side.</p>
        ) : result.perSideKg.length === 0 ? (
          <p className="t-muted">{wantKg < barKg - 0.005 ? `That is less than the bar, which weighs ${formatLoad(barKg, units)}.` : 'Just the bar, no plates.'}</p>
        ) : (
          <div className="stack stack--tight">
            <div className="t-label">Each side, {weightUnit(units)}</div>
            <div className="train-plates" role="list" aria-label="Plates for each side, heaviest first">
              {result.perSideKg.map((kg, i) => (
                <span key={i} className="train-plate" role="listitem">
                  {plate(kg)}
                </span>
              ))}
            </div>
            <p className="t-small t-muted">
              {formatLoad(barKg, units)} bar + 2 × {formatLoad(result.perSideKg.reduce((sum, kg) => sum + kg, 0), units)} = {formatLoad(result.totalKg, units)}
            </p>
          </div>
        )}
        {wantKg > 0 && !result.exact && result.perSideKg.length > 0 ? (
          <Banner kind="warn" title={`Closest is ${formatLoad(result.totalKg, units)}`}>
            {formatLoad(wantKg, units)} cannot be loaded exactly with standard plates. This is {formatLoad(Math.abs(result.deltaKg), units)} {result.deltaKg < 0 ? 'lighter' : 'heavier'}.
          </Banner>
        ) : null}
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------- finish summary

function recordLine(record: PersonalRecord, units: UnitSystem): string {
  const was = (text: string) => (record.previous !== null ? `, up from ${text}` : '')
  switch (record.kind) {
    case 'e1rm':
      return `Estimated one-rep max ${formatLoad(record.value, units)}${was(formatLoad(record.previous ?? 0, units))}`
    case 'weight':
      return `Heaviest set ${formatLoad(record.value, units)}${record.reps ? ` × ${record.reps}` : ''}${was(formatLoad(record.previous ?? 0, units))}`
    case 'volume':
      return `Most volume in a session, ${formatVolumeLoad(record.value, units)}${was(formatVolumeLoad(record.previous ?? 0, units))}`
    case 'reps':
      return `${plural(record.value, 'rep')}${record.weightKg && record.weightKg > 0 ? ` at ${formatLoad(record.weightKg, units)}` : ''}${was(String(record.previous ?? 0))}`
  }
}

export interface FinishSheetProps {
  workout: Workout
  records: RecordSummary
  units: UnitSystem
  onClose: () => void
}

/** What a finished workout came to. New records lead; the plain totals follow. */
export function FinishSheet({ workout, records, units, onClose }: FinishSheetProps) {
  const totals = workoutTotals(workout)
  const minutes = durationMin(workout)
  const improved = records.improved
  return (
    <Sheet
      open
      onClose={onClose}
      title={workout.title}
      footer={
        <Button variant="primary" size="lg" block onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="stack">
        {improved.length > 0 ? (
          <div className="train-summary__hero">
            <span className="train-summary__count">{improved.length}</span>
            <div>
              <div className="t-h3">{improved.length === 1 ? 'New record' : 'New records'}</div>
              <div className="t-small t-muted">Better than anything you have logged before.</div>
            </div>
          </div>
        ) : null}

        <Stats>
          <Stat label="Duration" value={minutes === null ? '–' : formatNumber(Math.max(1, Math.round(minutes)))} unit="min" />
          <Stat label="Volume" value={formatNumber(volumeValue(totals.volumeKg, units))} unit={weightUnit(units)} />
          <Stat label="Sets" value={String(totals.sets)} />
        </Stats>

        {improved.length > 0 ? (
          <div>
            {improved.map((item) => (
              <div key={item.exerciseId} className="train-record">
                <span className="train-record__name">{item.name}</span>
                <span className="t-small t-muted">{recordLine(item.record, units)}</span>
              </div>
            ))}
          </div>
        ) : null}

        {records.firstTimes.length > 0 ? (
          <p className="t-small t-muted">
            First time logged: {records.firstTimes.join(', ')}. {records.firstTimes.length === 1 ? 'Its numbers are' : 'Their numbers are'} your starting marks.
          </p>
        ) : null}

        {workout.kcal ? (
          <p className="t-small t-muted">
            About {formatKcal(workout.kcal)} kcal, estimated from the length of the session{workout.avgHr ? ', your body weight and your heart rate' : ' and your body weight'}. Finished {formatMonthDay(workout.date)}.
          </p>
        ) : null}
      </div>
    </Sheet>
  )
}
