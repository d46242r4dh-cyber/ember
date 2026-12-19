import { useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Trash2 } from 'lucide-react'
import { formatDay, formatTime, todayISO } from '@/lib/dates'
import { deleteWeight, saveWeight, useWeights } from '@/lib/queries'
import { useProfile } from '@/lib/settings'
import type { ISODate, WeightEntry } from '@/lib/types'
import { formatWeight, round, weightToKg, weightUnit, weightValue } from '@/lib/units'
import { Button, IconButton, NumberField, NumberInput, Rule, Sheet, TextField, useConfirm, useToast } from '@/ui'
import { clockOf, dayInSentence, dayTimeMs, previousWeighIn, savedWeighInMessage, sinceWords, suspiciousJump, weighInError } from './logic'
import './progress.css'

/** Body fat outside this range is a typing mistake (essential fat is about 3%; 70% is beyond any measured value). */
const BODY_FAT_RANGE = [3, 70] as const
const RECENT_COUNT = 5

interface Draft {
  /** In the person's unit. */
  value: number | null
  date: ISODate
  clock: string
  bodyFatPct: number | null
  note: string
}

/**
 * The weigh-in form. Mounted only once the profile and the earlier weigh-ins
 * are loaded, so the first value it shows is the right one.
 */
function WeighInForm({ date, weights, units, startKg, onClose }: { date: ISODate | undefined; weights: WeightEntry[]; units: 'metric' | 'imperial'; startKg: number; onClose: () => void }) {
  const toast = useToast()
  const confirm = useConfirm()
  const [now] = useState(() => Date.now())
  const today = todayISO(now)
  const unit = weightUnit(units)

  const initial = useMemo<Draft>(() => {
    const day = date ?? today
    const last = weights[weights.length - 1]
    return {
      value: weightValue(last?.kg ?? startKg, units),
      date: day,
      // A weigh-in added for an earlier day was most likely a morning one.
      clock: day === today ? clockOf(now) : '08:00',
      bodyFatPct: null,
      note: '',
    }
    // The draft is seeded once; later changes to the list must not overwrite what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [draft, setDraft] = useState<Draft>(initial)
  const [more, setMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }))
    setError(null)
  }

  const dirty = draft.value !== initial.value || draft.date !== initial.date || draft.clock !== initial.clock || draft.bodyFatPct !== null || draft.note.trim() !== ''

  // One weigh-in per day from this form: a second save for the same day corrects the first.
  const sameDay = useMemo(() => [...weights].reverse().find((w) => w.date === draft.date), [weights, draft.date])

  const requestClose = async () => {
    if (saving) return
    if (dirty && !(await confirm({ title: 'Discard this weigh-in?', body: 'What you entered has not been saved.', confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true }))) return
    onClose()
  }

  const save = async () => {
    const kg = draft.value === null ? null : weightToKg(draft.value, units)
    const problem = weighInError(kg, draft.date, today, units)
    if (problem || kg === null) {
      setError(problem)
      return
    }
    // A time later today than this moment is a slip of the picker; a weigh-in cannot be in the future.
    const time = Math.min(dayTimeMs(draft.date, draft.clock), Date.now())
    const others = weights.filter((w) => w.id !== sameDay?.id)
    const odd = suspiciousJump(kg, time, others)
    if (odd) {
      const ok = await confirm({
        title: `Save ${formatWeight(kg, units)}?`,
        body: `That is ${formatWeight(Math.abs(kg - odd.kg), units)} ${kg < odd.kg ? 'lower' : 'higher'} than your weigh-in ${odd.date === draft.date ? 'on the same day' : `from ${sinceWords(odd.date, today)}`} (${formatWeight(odd.kg, units)}). Check for a typing slip before saving.`,
        confirmLabel: `Save ${formatWeight(kg, units)}`,
        cancelLabel: 'Edit',
      })
      if (!ok) return
    }
    setSaving(true)
    try {
      const note = draft.note.trim()
      const entry = await saveWeight({
        ...(sameDay ? { id: sameDay.id } : {}),
        date: draft.date,
        time,
        kg: round(kg, 3),
        ...(draft.bodyFatPct !== null ? { bodyFatPct: draft.bodyFatPct } : sameDay?.bodyFatPct !== undefined ? { bodyFatPct: sameDay.bodyFatPct } : {}),
        ...(note ? { note } : sameDay?.note ? { note: sameDay.note } : {}),
      })
      const message = savedWeighInMessage(entry, previousWeighIn(others, time), units, today, { first: others.length === 0 })
      if (sameDay) toast(message, { action: { label: 'Undo', onClick: () => void saveWeight(sameDay) } })
      else toast(message)
      onClose()
    } catch {
      setSaving(false)
      toast('The weigh-in could not be saved. Check that this device has free storage, then try again.', { kind: 'error' })
    }
  }

  const remove = async (entry: WeightEntry) => {
    const removed = await deleteWeight(entry.id)
    if (!removed) return
    toast(`Removed ${formatWeight(removed.kg, units)} from ${dayInSentence(removed.date, today)}`, {
      action: { label: 'Undo', onClick: () => void saveWeight(removed) },
    })
  }

  const recent = [...weights].reverse().slice(0, RECENT_COUNT)

  return (
    <Sheet
      open
      onClose={() => void requestClose()}
      title="Log weight"
      dismissible={!dirty}
      footer={
        <Button variant="primary" size="lg" block loading={saving} onClick={() => void save()}>
          Save weight
        </Button>
      }
    >
      <div className="stack">
        <div className="progress-weigh">
          <NumberInput
            className="progress-weigh__input"
            aria-label={`Weight in ${unit === 'kg' ? 'kilograms' : 'pounds'}`}
            value={draft.value}
            onChange={(value) => set({ value })}
            decimals={1}
            suffix={unit}
            autoFocus
            invalid={Boolean(error)}
          />
          {error ? (
            <div className="field__error" role="alert">
              {error}
            </div>
          ) : sameDay ? (
            <div className="t-small t-muted">
              Replaces the {formatWeight(sameDay.kg, units)} already saved for {dayInSentence(sameDay.date, today)}.
            </div>
          ) : null}
        </div>

        <div className="grid-2">
          <TextField label="Day" type="date" value={draft.date} max={today} onChange={(value) => set({ date: value })} />
          <TextField label="Time" type="time" value={draft.clock} onChange={(value) => set({ clock: value })} />
        </div>

        <div>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={more}
            icon={more ? <ChevronUp size={18} strokeWidth={2.2} aria-hidden="true" /> : <ChevronDown size={18} strokeWidth={2.2} aria-hidden="true" />}
            onClick={() => setMore((open) => !open)}
          >
            {more ? 'Less' : 'More'}
          </Button>
        </div>
        {more ? (
          <div className="stack">
            <NumberField
              label="Body fat (optional)"
              value={draft.bodyFatPct}
              onChange={(value) => set({ bodyFatPct: value })}
              decimals={1}
              min={BODY_FAT_RANGE[0]}
              max={BODY_FAT_RANGE[1]}
              suffix="%"
              hint="From a scale or a measurement, if you have one."
            />
            <TextField label="Note (optional)" value={draft.note} onChange={(value) => set({ note: value })} maxLength={140} placeholder="After a long run, travelling" />
          </div>
        ) : null}

        {recent.length > 0 ? (
          <>
            <Rule />
            <div>
              <h3 className="t-h3">Recent weigh-ins</h3>
              <ul className="progress-recent">
                {recent.map((entry) => (
                  <li key={entry.id} className="progress-recent__item">
                    <span className="grow">
                      <span className="progress-recent__day">{formatDay(entry.date, today)}</span>
                      <span className="t-small t-muted">
                        {formatTime(entry.time)}
                        {entry.bodyFatPct !== undefined ? `, ${entry.bodyFatPct}% body fat` : ''}
                        {entry.note ? `, ${entry.note}` : ''}
                      </span>
                    </span>
                    <span className="progress-recent__value t-num">{formatWeight(entry.kg, units)}</span>
                    <IconButton label={`Remove the weigh-in from ${dayInSentence(entry.date, today)}`} onClick={() => void remove(entry)}>
                      <Trash2 size={20} strokeWidth={2.1} aria-hidden="true" />
                    </IconButton>
                  </li>
                ))}
              </ul>
            </div>
          </>
        ) : null}
      </div>
    </Sheet>
  )
}

/** The weigh-in sheet: one number, the day and time, optional extras, and the last few weigh-ins. */
export function WeightSheet({ date, onClose }: { date?: ISODate; onClose: () => void }) {
  const profile = useProfile()
  const weights = useWeights()
  // Nothing until both are read (a few milliseconds): the form must open with the right number, focused.
  if (!profile || !weights) return null
  return <WeighInForm date={date} weights={weights} units={profile.units} startKg={profile.startWeightKg} onClose={onClose} />
}
