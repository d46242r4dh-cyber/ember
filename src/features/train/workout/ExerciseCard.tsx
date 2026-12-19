import { memo, useCallback, useMemo } from 'react'
import { Disc3, MoreHorizontal, Plus } from 'lucide-react'
import { navigate } from '@/app/router'
import { formatMonthDay } from '@/lib/dates'
import { suggestNext, type LastPerformance, type NextSetSuggestion } from '@/lib/training/strength'
import type { ExerciseDef, SetEntry, UnitSystem, WorkoutExercise } from '@/lib/types'
import { weightUnit } from '@/lib/units'
import { Banner, Button, Card, Chip, IconButton, Photo } from '@/ui'
import { exercisePath } from '../hooks'
import { isBarbell, isBodyweight, modeOf, setLabels } from '../logic/draft'
import { distanceUnit, formatLoad, summarizeSets } from '../logic/weights'
import { SetRow } from './SetRow'

export interface ExerciseCardProps {
  entry: WorkoutExercise
  /** The catalogue entry, when the list is loaded; decides how the next weight is stepped. */
  def: ExerciseDef | undefined
  units: UnitSystem
  /** What was done the last time, before this workout. */
  last: LastPerformance | null
  /** Setup cues from the photo flow, until dismissed. */
  tips: readonly string[] | undefined
  onPatchSet: (entryId: string, setId: string, patch: Partial<Omit<SetEntry, 'id'>>) => void
  onToggleSet: (entryId: string, setId: string) => void
  onSetMenu: (entryId: string, setId: string) => void
  onAddSet: (entryId: string) => void
  onMenu: (entryId: string) => void
  onPlates: (entryId: string) => void
  onApply: (entryId: string, suggestion: NextSetSuggestion) => void
  onDismissTips: (entryId: string) => void
}

/**
 * On assisted machines more weight makes the lift easier, so "add weight
 * next time" would point the wrong way; no suggestion is made for them.
 */
const ASSISTED = /\bassisted\b/i

function suggestionText(suggestion: NextSetSuggestion, units: UnitSystem): string {
  if (suggestion.weightKg <= 0) return `Aim for ${suggestion.reps} ${suggestion.reps === 1 ? 'rep' : 'reps'}`
  return `Aim for ${formatLoad(suggestion.weightKg, units)} × ${suggestion.reps}`
}

/** One exercise in the logger: its name, last time's sets, today's suggestion, and the set rows. */
export const ExerciseCard = memo(function ExerciseCard({ entry, def, units, last, tips, onPatchSet, onToggleSet, onSetMenu, onAddSet, onMenu, onPlates, onApply, onDismissTips }: ExerciseCardProps) {
  const mode = modeOf(entry)
  const equipment = def?.equipment ?? entry.equipment
  const bodyweight = isBodyweight(equipment)
  const barbell = mode === 'load' && isBarbell(equipment)
  const labels = setLabels(entry.sets)
  const unit = weightUnit(units)

  const suggestion = useMemo(() => {
    if (mode !== 'load' || !last || ASSISTED.test(entry.name)) return null
    return suggestNext(last.sets, { units, ...(equipment ? { equipment } : {}), ...(def?.mechanic ? { mechanic: def.mechanic } : {}) })
  }, [mode, last, entry.name, units, equipment, def?.mechanic])
  const open = entry.sets.filter((set) => !set.done && !set.warmup)
  const applies = suggestion !== null && open.some((set) => Math.abs(set.weightKg - suggestion.weightKg) > 0.005 || set.reps !== suggestion.reps)

  const patch = useCallback((setId: string, change: Partial<Omit<SetEntry, 'id'>>) => onPatchSet(entry.id, setId, change), [onPatchSet, entry.id])
  const toggle = useCallback((setId: string) => onToggleSet(entry.id, setId), [onToggleSet, entry.id])
  const menu = useCallback((setId: string) => onSetMenu(entry.id, setId), [onSetMenu, entry.id])

  const lastText = last ? summarizeSets(last.sets, units) : ''

  return (
    <div className="train-entry" data-entry={entry.id}>
      <Card className="train-ex">
        <div className="train-ex__head">
          {entry.photoId ? <Photo photoId={entry.photoId} alt="" size={44} /> : null}
          <button type="button" className="train-ex__name" onClick={() => navigate(exercisePath(entry.exerciseId))}>
            {entry.name}
          </button>
          <IconButton label={`${entry.name}: options`} onClick={() => onMenu(entry.id)}>
            <MoreHorizontal size={24} strokeWidth={2.2} aria-hidden="true" />
          </IconButton>
        </div>

        {lastText || (suggestion && applies) ? (
          <div className="train-ex__meta">
            {lastText && last ? <span className="t-small t-muted">Last: {lastText}, {formatMonthDay(last.date)}</span> : null}
            {suggestion && applies ? (
              <Chip title={suggestion.reason} aria-label={`${suggestionText(suggestion, units)}. Fill in the open sets`} onClick={() => onApply(entry.id, suggestion)}>
                {suggestionText(suggestion, units)}
                <span className="t-muted">Use</span>
              </Chip>
            ) : null}
          </div>
        ) : null}

        {tips && tips.length > 0 ? (
          <Banner
            title="Setup tips"
            actions={
              <Button size="sm" onClick={() => onDismissTips(entry.id)}>
                Dismiss
              </Button>
            }
          >
            <ul className="train-tips">
              {tips.map((tip) => (
                <li key={tip}>{tip}</li>
              ))}
            </ul>
          </Banner>
        ) : null}

        <div className="train-sets">
          <div className="train-set train-set--head" aria-hidden={barbell ? undefined : true}>
            <span className="t-label train-set__cap">Set</span>
            {mode === 'timed' ? (
              <>
                <span className="t-label train-set__cap">Min</span>
                <span className="t-label train-set__cap">{distanceUnit(units)}</span>
              </>
            ) : (
              <>
                {barbell ? (
                  <button type="button" className="train-plates-btn" aria-label="Plate calculator" onClick={() => onPlates(entry.id)}>
                    <span className="t-label">{unit}</span>
                    <span className="train-plates-btn__pill">
                      <Disc3 size={14} strokeWidth={2.2} aria-hidden="true" />
                      Plates
                    </span>
                  </button>
                ) : (
                  <span className="t-label train-set__cap">{bodyweight ? `+ ${unit}` : unit}</span>
                )}
                <span className="t-label train-set__cap">Reps</span>
              </>
            )}
            <span />
          </div>
          {entry.sets.map((set, i) => (
            <SetRow key={set.id} set={set} label={labels[i] ?? ''} mode={mode} units={units} bodyweight={bodyweight} onPatch={patch} onToggle={toggle} onMenu={menu} />
          ))}
        </div>

        <Button block icon={<Plus size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => onAddSet(entry.id)}>
          Add set
        </Button>
      </Card>
    </div>
  )
})
