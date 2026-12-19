import { memo } from 'react'
import { Check } from 'lucide-react'
import type { SetEntry, UnitSystem } from '@/lib/types'
import { weightUnit } from '@/lib/units'
import { NumberInput } from '@/ui'
import type { TrackingMode } from '../logic/draft'
import {
  distanceToField,
  distanceUnit,
  durationToField,
  fieldToDistanceM,
  fieldToDurationSec,
  fieldToLoadKg,
  fieldToReps,
  loadDecimals,
  loadToField,
  MAX_DISTANCE_M,
  MAX_DURATION_SEC,
  MAX_LOAD_KG,
  MAX_REPS,
} from '../logic/weights'

export interface SetRowProps {
  set: SetEntry
  /** "W" for a warm-up, otherwise the set's number. */
  label: string
  mode: TrackingMode
  units: UnitSystem
  bodyweight: boolean
  onPatch: (setId: string, patch: Partial<Omit<SetEntry, 'id'>>) => void
  onToggle: (setId: string) => void
  onMenu: (setId: string) => void
}

/** One set: its number (opens the set's menu), two number fields, and a large tick. */
export const SetRow = memo(function SetRow({ set, label, mode, units, bodyweight, onPatch, onToggle, onMenu }: SetRowProps) {
  const name = set.warmup ? 'Warm-up set' : `Set ${label}`
  const unit = weightUnit(units)
  return (
    <div className={`train-set${set.done ? ' train-set--done' : ''}`} data-set={set.id}>
      <button type="button" className={`train-set__no${set.warmup ? ' train-set__no--warmup' : ''}`} aria-label={`${name}: options`} onClick={() => onMenu(set.id)}>
        <span>{label}</span>
        {set.rpe !== undefined ? <span className="train-set__rpe">@{set.rpe}</span> : null}
      </button>
      {mode === 'timed' ? (
        <>
          <NumberInput
            aria-label={`${name}, minutes`}
            value={durationToField(set.durationSec)}
            decimals={1}
            min={0}
            max={MAX_DURATION_SEC / 60}
            placeholder="0"
            onChange={(value) => onPatch(set.id, { durationSec: fieldToDurationSec(value) })}
          />
          <NumberInput
            aria-label={`${name}, distance in ${distanceUnit(units)}`}
            value={distanceToField(set.distanceM, units)}
            decimals={2}
            min={0}
            max={distanceToField(MAX_DISTANCE_M, units) ?? undefined}
            placeholder="–"
            onChange={(value) => onPatch(set.id, { distanceM: fieldToDistanceM(value, units) })}
          />
        </>
      ) : (
        <>
          <NumberInput
            aria-label={`${name}, ${bodyweight ? 'added weight' : 'weight'} in ${unit}`}
            value={loadToField(set.weightKg, units)}
            decimals={loadDecimals(units)}
            min={0}
            max={loadToField(MAX_LOAD_KG, units) ?? undefined}
            placeholder={bodyweight ? 'BW' : '0'}
            onChange={(value) => onPatch(set.id, { weightKg: fieldToLoadKg(value, units) })}
          />
          <NumberInput
            aria-label={`${name}, reps`}
            value={set.reps > 0 ? set.reps : null}
            decimals={0}
            min={0}
            max={MAX_REPS}
            placeholder="0"
            onChange={(value) => onPatch(set.id, { reps: fieldToReps(value) })}
          />
        </>
      )}
      <button type="button" className="train-set__done" aria-pressed={set.done} aria-label={set.done ? `${name} done. Tap to undo` : `Mark ${name.toLowerCase()} done`} onClick={() => onToggle(set.id)}>
        <Check size={24} strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>
  )
})
