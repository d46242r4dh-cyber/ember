import { useState } from 'react'
import { navigate } from '@/app/router'
import { todayISO } from '@/lib/dates'
import type { ExerciseDef } from '@/lib/types'
import { Button, NumberField, Segmented, Sheet, TextAreaField, TextField, useToast } from '@/ui'
import { logHockey } from './actions'
import { useNow, workoutPath } from './hooks'
import {
  editHockeyDraft,
  hasErrors,
  HOCKEY_LENGTH,
  HOCKEY_SAVE_LABEL,
  HOCKEY_SAVED,
  HOCKEY_SHEET_TITLE,
  hockeyDef,
  hockeyErrors,
  hockeyStart,
  initialHockeyDraft,
  type HockeyDraftPatch,
  type HockeySession,
} from './logic/hockey'

const SESSIONS: readonly { value: HockeySession; label: string }[] = [
  { value: 'game', label: 'Game' },
  { value: 'practice', label: 'Practice' },
]

export interface HockeySheetProps {
  /** The row that was tapped; the switch at the top can change it. */
  session: HockeySession
  /** The loaded catalogue; empty while it loads, when the built-in copy of the entry is used. */
  catalog: readonly ExerciseDef[]
  onClose: () => void
}

/**
 * Log a game or practice that is over: the day, the start and the length,
 * with defaults for "just got home" (see initialHockeyDraft). Saves a finished
 * workout and opens it.
 */
export function HockeySheet({ session, catalog, onClose }: HockeySheetProps) {
  const toast = useToast()
  // The clock moves on while the sheet is open, so "later than now" stays true to the minute.
  const now = useNow(15_000)
  const [draft, setDraft] = useState(() => initialHockeyDraft(session, Date.now()))
  const [saving, setSaving] = useState(false)
  const errors = hockeyErrors(draft, now)
  const edit = (patch: HockeyDraftPatch) => setDraft((current) => editHockeyDraft(current, patch, Date.now()))

  const save = async () => {
    const at = Date.now()
    const startedAt = hockeyStart(draft.date, draft.clock)
    if (saving || startedAt === null || draft.lengthMin === null || hasErrors(hockeyErrors(draft, at))) return
    setSaving(true)
    try {
      const workout = await logHockey({ session: draft.session, startedAt, lengthMin: draft.lengthMin, note: draft.note, def: hockeyDef(catalog, draft.session) }, at)
      toast(HOCKEY_SAVED[draft.session])
      onClose()
      navigate(workoutPath(workout.id))
    } catch {
      setSaving(false)
      toast('The session could not be saved. Check that this device has free storage, then try again.', { kind: 'error' })
    }
  }

  return (
    <Sheet
      open
      onClose={onClose}
      title={HOCKEY_SHEET_TITLE[draft.session]}
      // A typed note is lost on close, so a stray tap beside the sheet does not close it then.
      dismissible={draft.note.trim() === ''}
      footer={
        <Button variant="primary" size="lg" block loading={saving} disabled={hasErrors(errors)} onClick={() => void save()}>
          {HOCKEY_SAVE_LABEL[draft.session]}
        </Button>
      }
    >
      <div className="stack">
        <Segmented label="Game or practice" value={draft.session} options={SESSIONS} onChange={(value) => edit({ session: value })} />
        <TextField label="Day" type="date" value={draft.date} max={todayISO(now)} required error={errors.date} onChange={(value) => edit({ date: value })} />
        <TextField label="Start time" type="time" step={60} value={draft.clock} required error={errors.clock} onChange={(value) => edit({ clock: value })} />
        <NumberField
          label="Length"
          value={draft.lengthMin}
          decimals={0}
          min={HOCKEY_LENGTH.min}
          max={HOCKEY_LENGTH.max}
          suffix="min"
          error={errors.lengthMin}
          hint={errors.lengthMin ? undefined : 'From the first warm-up lap to the last whistle, bench time included.'}
          onChange={(value) => edit({ lengthMin: value })}
        />
        <TextAreaField label="Note (optional)" value={draft.note} maxLength={2000} rows={2} placeholder="Score, linemates, how your legs felt" onChange={(note) => edit({ note })} />
        <p className="t-small t-muted">If you wore your band, its heart rate is added when you open this session after the band has synced.</p>
      </div>
    </Sheet>
  )
}
