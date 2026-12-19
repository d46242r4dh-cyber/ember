import { useMemo, useState } from 'react'
import { Camera, Plus, Search, X } from 'lucide-react'
import { EQUIPMENT_LABEL, MUSCLE_GROUP_LABEL, MUSCLE_GROUPS, saveCustomExercise, searchExercises, useExerciseCatalog, useRecentExercises, type MuscleGroup } from '@/lib/training/exercises'
import type { ExerciseDef } from '@/lib/types'
import { Banner, Button, Chip, EmptyState, ListRow, Rows, Sheet, Skeleton, Tag, useToast } from '@/ui'
import { describeExercise, GROUP_MUSCLE } from './logic/labels'
import './train.css'

export interface ExercisePickerProps {
  open: boolean
  onClose: () => void
  /** Called with the chosen exercise. The picker does not close itself. */
  onPick: (def: ExerciseDef) => void
  title?: string
  /** add: rows add the exercise to a workout. open: rows lead to the exercise's page. */
  mode?: 'add' | 'open'
  /** Shows "Photograph a machine" above the list. */
  onPhotograph?: () => void
  /** Also offer equipment chips (the library view). */
  equipmentFilter?: boolean
}

const RESULT_LIMIT = 40

/**
 * Search the exercise list: the person's recent exercises first, then the
 * most common lifts, narrowed by what is typed and by the chips. An empty
 * result offers to create the exercise in one tap.
 */
export function ExercisePicker({ open, onClose, onPick, title = 'Add exercise', mode = 'add', onPhotograph, equipmentFilter = false }: ExercisePickerProps) {
  const toast = useToast()
  const { exercises, loading, error, retry } = useExerciseCatalog()
  const recent = useRecentExercises(6)
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState<MuscleGroup | null>(null)
  const [equipment, setEquipment] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const trimmed = query.trim()
  const filtered = trimmed !== '' || group !== null || equipment !== null
  const results = useMemo(
    () => searchExercises(exercises, trimmed, { ...(group ? { muscleGroup: group } : {}), ...(equipment ? { equipment } : {}) }, RESULT_LIMIT),
    [exercises, trimmed, group, equipment],
  )
  const recentIds = useMemo(() => new Set((recent ?? []).map((e) => e.id)), [recent])
  const showRecent = !filtered && recent !== undefined && recent.length > 0
  const common = showRecent ? results.filter((e) => !recentIds.has(e.id)) : results

  const create = async () => {
    if (!trimmed || creating) return
    setCreating(true)
    try {
      const muscle = group ? GROUP_MUSCLE[group] : undefined
      const def = await saveCustomExercise({
        name: trimmed,
        ...(equipment ? { equipment } : {}),
        ...(muscle ? { primaryMuscles: [muscle] } : {}),
        ...(group === 'full_body' ? { category: 'cardio' } : {}),
      })
      onPick(def)
    } catch {
      toast('That exercise could not be saved. Check the name and try again.', { kind: 'error' })
    } finally {
      setCreating(false)
    }
  }

  const row = (def: ExerciseDef) => (
    <ListRow
      key={def.id}
      title={def.name}
      subtitle={describeExercise(def)}
      end={def.custom ? <Tag>Yours</Tag> : mode === 'add' ? <Plus size={20} strokeWidth={2.2} aria-hidden="true" className="train-faint" /> : undefined}
      chevron={mode === 'open'}
      onClick={() => onPick(def)}
    />
  )

  return (
    <Sheet open={open} onClose={onClose} title={title} full>
      <div className="train-picker__head">
        <div className="input">
          <span className="train-picker__icon" aria-hidden="true">
            <Search size={20} strokeWidth={2.2} />
          </span>
          <input
            className="input__control train-picker__search"
            type="text"
            inputMode="search"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Search exercises"
            placeholder="Search exercises"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <button type="button" className="train-picker__clear" aria-label="Clear search" onClick={() => setQuery('')}>
              <X size={18} strokeWidth={2.2} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="chips chips--scroll train-picker__chips" role="group" aria-label="Muscle group">
          <Chip pressed={group === null} onClick={() => setGroup(null)}>All</Chip>
          {MUSCLE_GROUPS.map((g) => (
            <Chip key={g} pressed={group === g} onClick={() => setGroup(group === g ? null : g)}>{MUSCLE_GROUP_LABEL[g]}</Chip>
          ))}
        </div>
        {equipmentFilter ? (
          <div className="chips chips--scroll train-picker__chips" role="group" aria-label="Equipment">
            <Chip pressed={equipment === null} onClick={() => setEquipment(null)}>Any equipment</Chip>
            {Object.entries(EQUIPMENT_LABEL).map(([value, label]) => (
              <Chip key={value} pressed={equipment === value} onClick={() => setEquipment(equipment === value ? null : value)}>{label}</Chip>
            ))}
          </div>
        ) : null}
      </div>

      <div className="stack train-picker__body">
        {onPhotograph && !filtered ? (
          <Rows>
            <ListRow
              title="Photograph a machine"
              subtitle="Identify the exercise from a photo"
              leading={<Camera size={22} strokeWidth={2.1} aria-hidden="true" />}
              chevron
              onClick={onPhotograph}
            />
          </Rows>
        ) : null}

        {error ? (
          <Banner kind="warn" title="The exercise list did not load" actions={<Button size="sm" onClick={retry}>Try again</Button>}>
            {error} You can still search your own exercises or create one.
          </Banner>
        ) : null}

        {loading && exercises.length === 0 ? (
          <div className="stack">
            <Skeleton height={48} />
            <Skeleton height={48} />
            <Skeleton height={48} />
          </div>
        ) : (
          <>
            {showRecent ? (
              <section className="stack--tight stack" aria-label="Recent exercises">
                <h3 className="t-small t-muted train-picker__label">Recent</h3>
                <Rows>{(recent ?? []).map(row)}</Rows>
              </section>
            ) : null}

            {common.length > 0 ? (
              <section className="stack--tight stack" aria-label={filtered ? 'Results' : 'Common exercises'}>
                {showRecent || !filtered ? <h3 className="t-small t-muted train-picker__label">Common</h3> : null}
                <Rows>{common.map(row)}</Rows>
              </section>
            ) : null}

            {results.length === 0 && !loading ? (
              trimmed ? (
                <EmptyState
                  title={`Nothing matches \u201c${trimmed}\u201d`}
                  action={
                    <Button variant="ember" icon={<Plus size={18} strokeWidth={2.4} aria-hidden="true" />} loading={creating} onClick={() => void create()}>
                      Create &ldquo;{trimmed}&rdquo;
                    </Button>
                  }
                >
                  Add it as your own exercise. It will show up in search from now on.
                </EmptyState>
              ) : (
                <EmptyState title="No exercises with these filters">Clear a filter, or type a name to create your own exercise.</EmptyState>
              )
            ) : null}

            {results.length > 0 && trimmed && !results.some((e) => e.name.toLowerCase() === trimmed.toLowerCase()) ? (
              <div>
                <Button variant="ghost" size="sm" icon={<Plus size={18} strokeWidth={2.4} aria-hidden="true" />} loading={creating} onClick={() => void create()}>
                  Create &ldquo;{trimmed}&rdquo; as your own
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Sheet>
  )
}
