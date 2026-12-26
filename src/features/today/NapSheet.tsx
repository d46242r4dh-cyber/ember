import { useState } from 'react'
import { useNow } from '@/features/train/hooks'
import { MINUTE_MS, todayISO, toISODate } from '@/lib/dates'
import { clockOf, NAP_PROBLEM, NapError, napLength, napProblem, napSpan, removeNap, saveNap, stopNapTimer, useNap } from '@/lib/naps'
import type { SleepSession } from '@/lib/types'
import { Button, Sheet, Skeleton, TextField, useToast } from '@/ui'

export interface NapSheetProps {
  /** The nap to change or confirm. */
  editId?: string
  /** The start of a timer that was left running. */
  start?: number
  onClose: () => void
}

/** Log a nap that is over by its times, or change, confirm or remove one. */
export function NapSheet({ editId, start, onClose }: NapSheetProps) {
  const nap = useNap(editId)
  if (nap === undefined) {
    return (
      <Sheet open onClose={onClose} title="Nap">
        <Skeleton height={300} />
      </Sheet>
    )
  }
  return <NapForm nap={nap} start={start} onClose={onClose} />
}

function NapForm({ nap: loaded, start, onClose }: { nap: SleepSession | null; start: number | undefined; onClose: () => void }) {
  const toast = useToast()
  const now = useNow(15_000)
  // As it was when the sheet opened: a download may replace the row while it is open.
  const [nap] = useState(loaded)
  const [first] = useState(() => {
    if (nap) return { start: nap.start, end: nap.end }
    if (start !== undefined) return { start, end: start + 30 * MINUTE_MS }
    return { start: Date.now() - 30 * MINUTE_MS, end: Date.now() }
  })
  const [date, setDate] = useState(() => toISODate(first.end))
  const [from, setFrom] = useState(() => clockOf(first.start))
  const [to, setTo] = useState(() => clockOf(first.end))
  const [overlap, setOverlap] = useState(false)
  const [busy, setBusy] = useState(false)

  const span = napSpan(date, from, to)
  const problem = span ? napProblem(span.start, span.end, now) : null
  const error = overlap ? NAP_PROBLEM.overlap : problem ? NAP_PROBLEM[problem] : undefined
  const change = (set: (value: string) => void) => (value: string) => {
    set(value)
    setOverlap(false)
  }

  const save = async () => {
    if (!span || problem || busy) return
    setBusy(true)
    try {
      const saved = await saveNap(span.start, span.end, nap?.id)
      if (start !== undefined) await stopNapTimer()
      toast(`Nap saved, ${napLength(saved)}`)
      onClose()
    } catch (e) {
      setBusy(false)
      if (e instanceof NapError && e.problem === 'overlap') setOverlap(true)
      else toast('The nap could not be saved. Check that this device has free storage and try again.', { kind: 'error' })
    }
  }

  const remove = async () => {
    if (!nap || busy) return
    setBusy(true)
    try {
      const undo = await removeNap(nap)
      toast('Nap removed', { action: { label: 'Undo', onClick: () => void undo() } })
      onClose()
    } catch {
      setBusy(false)
      toast('The nap could not be removed. Try again.', { kind: 'error' })
    }
  }

  const possible = nap !== null && nap.method !== 'manual'
  return (
    <Sheet
      open
      onClose={onClose}
      title={possible ? 'Possible nap' : nap ? 'Nap' : 'Log a nap'}
      footer={
        <Button variant="primary" size="lg" block loading={busy} disabled={!span || problem !== null || overlap} onClick={() => void save()}>
          {possible ? 'Yes, keep it' : 'Save nap'}
        </Button>
      }
    >
      <div className="stack">
        {nap ? (
          <p className="t-muted">{possible ? 'Your band saw you lying still with a lower heart rate. Correct the times if they are off.' : `Time asleep: ${napLength(nap)}.`}</p>
        ) : null}
        <TextField label="Day you woke up" type="date" value={date} max={todayISO(now)} required onChange={change(setDate)} />
        <TextField label="Lay down" type="time" step={60} value={from} required onChange={change(setFrom)} />
        <TextField label="Woke up" type="time" step={60} value={to} required error={error} onChange={change(setTo)} />
        <p className="t-small t-muted">If you wore your band, it works out how much of this time you slept once it has synced. Until then all of it counts as sleep. Naps lower how much sleep you need the next night.</p>
        {nap ? (
          <Button disabled={busy} onClick={() => void remove()}>
            {possible ? 'Not a nap' : 'Remove nap'}
          </Button>
        ) : null}
      </div>
    </Sheet>
  )
}
