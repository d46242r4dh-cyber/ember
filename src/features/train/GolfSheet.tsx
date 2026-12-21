import { useState } from 'react'
import { navigate } from '@/app/router'
import { todayISO } from '@/lib/dates'
import type { ExerciseDef } from '@/lib/types'
import { Button, NumberField, Segmented, Sheet, TextAreaField, TextField, useToast } from '@/ui'
import { logGolf } from './actions'
import { useNow, workoutPath } from './hooks'
import {
  editGolfDraft,
  GOLF_LENGTH,
  GOLF_SAVE_LABEL,
  GOLF_SAVED,
  GOLF_SHEET_TITLE,
  GOLF_TRANSPORTS,
  golfDef,
  golfErrors,
  golfStart,
  hasGolfErrors,
  initialGolfDraft,
  type GolfHoles,
  type GolfTransport,
} from './logic/golf'

/** The switch works with strings; the draft keeps the number. */
const HOLES: readonly { value: '9' | '18'; label: string }[] = [
  { value: '9', label: '9 holes' },
  { value: '18', label: '18 holes' },
]

export interface GolfSheetProps {
  /** How the last round was played (lastGolfTransport), so the switch starts there; null for the default. */
  transport: GolfTransport | null
  /** The loaded catalogue; empty while it loads, when the built-in copy of the entry is used. */
  catalog: readonly ExerciseDef[]
  onClose: () => void
}

/**
 * Log a round of golf that is over: 9 or 18 holes, how it was played, the day,
 * the tee time and the length, with defaults for "just finished" (see
 * initialGolfDraft). Saves a finished workout and opens it.
 */
export function GolfSheet({ transport, catalog, onClose }: GolfSheetProps) {
  const toast = useToast()
  // The clock moves on while the sheet is open, so "later than now" stays true to the minute.
  const now = useNow(15_000)
  const [draft, setDraft] = useState(() => initialGolfDraft(18, Date.now(), transport ?? undefined))
  const [saving, setSaving] = useState(false)
  const errors = golfErrors(draft, now)
  const edit = (patch: Parameters<typeof editGolfDraft>[1]) => setDraft((current) => editGolfDraft(current, patch, Date.now()))

  const save = async () => {
    const at = Date.now()
    const startedAt = golfStart(draft.date, draft.clock)
    if (saving || startedAt === null || draft.lengthMin === null || hasGolfErrors(golfErrors(draft, at))) return
    setSaving(true)
    try {
      const workout = await logGolf(
        { holes: draft.holes, transport: draft.transport, startedAt, lengthMin: draft.lengthMin, note: draft.note, def: golfDef(catalog, draft.holes) },
        at,
      )
      toast(GOLF_SAVED)
      onClose()
      navigate(workoutPath(workout.id))
    } catch {
      setSaving(false)
      toast('The round could not be saved. Check that this device has free storage, then try again.', { kind: 'error' })
    }
  }

  return (
    <Sheet
      open
      onClose={onClose}
      title={GOLF_SHEET_TITLE}
      // A typed note is lost on close, so a stray tap beside the sheet does not close it then.
      dismissible={draft.note.trim() === ''}
      footer={
        <Button variant="primary" size="lg" block loading={saving} disabled={hasGolfErrors(errors)} onClick={() => void save()}>
          {GOLF_SAVE_LABEL}
        </Button>
      }
    >
      <div className="stack">
        <Segmented
          label="Holes"
          value={draft.holes === 9 ? '9' : '18'}
          options={HOLES}
          onChange={(value) => edit({ holes: (value === '9' ? 9 : 18) satisfies GolfHoles })}
        />
        <div className="stack stack--tight">
          {/* Seen above the switch; the switch has the same name for screen readers. */}
          <div className="field__label" aria-hidden="true">
            How you played
          </div>
          <Segmented label="How you played" value={draft.transport} options={GOLF_TRANSPORTS} onChange={(value) => edit({ transport: value })} />
        </div>
        <TextField label="Day" type="date" value={draft.date} max={todayISO(now)} required error={errors.date} onChange={(value) => edit({ date: value })} />
        <TextField label="Tee time" type="time" step={60} value={draft.clock} required error={errors.clock} onChange={(value) => edit({ clock: value })} />
        <NumberField
          label="Length"
          value={draft.lengthMin}
          decimals={0}
          min={GOLF_LENGTH.min}
          max={GOLF_LENGTH.max}
          suffix="min"
          error={errors.lengthMin}
          hint={errors.lengthMin ? undefined : 'From the first tee to the last putt. About 2 hours for 9 holes and 4 for 18.'}
          onChange={(value) => edit({ lengthMin: value })}
        />
        <TextAreaField label="Note (optional)" value={draft.note} maxLength={2000} rows={2} placeholder="Score, course, who you played with" onChange={(note) => edit({ note })} />
        <p className="t-small t-muted">If you wore your band, its heart rate is added when you open this round after the band has synced.</p>
      </div>
    </Sheet>
  )
}
