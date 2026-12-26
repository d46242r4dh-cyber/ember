import { useState } from 'react'
import { Moon } from 'lucide-react'
import { useCapture } from '@/app/capture'
import { useNow } from '@/features/train/hooks'
import { formatDuration, formatTime, MINUTE_MS } from '@/lib/dates'
import { NAP_MAX_MIN, NapError, napLength, removeNap, saveNap, startNap, stopNapTimer, useNaps, useRunningNap } from '@/lib/naps'
import type { ISODate, SleepSession } from '@/lib/types'
import { Button, ListRow, Rows, Section, Skeleton, Stat, useToast } from '@/ui'

const FAILED = 'The nap could not be saved. Check that this device has free storage and try again.'

/** Naps on Today: start one and end it with a tap, answer for one the band's data suggests, or log one by its times. */
export function NapCard({ today }: { today: ISODate }) {
  const { open } = useCapture()
  const toast = useToast()
  const now = useNow(15_000)
  const running = useRunningNap()
  const naps = useNaps(today)
  const [busy, setBusy] = useState(false)
  if (running === undefined || naps === undefined) return <Skeleton height={140} />

  const run = async (work: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await work()
    } catch (error) {
      toast(error instanceof NapError ? error.message : FAILED, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const cancel = () => run(stopNapTimer)
  const begin = () => run(() => startNap())
  const wake = (start: number) =>
    run(async () => {
      const end = Date.now()
      if (end - start < MINUTE_MS) {
        await stopNapTimer()
        toast('That was under a minute, so no nap was saved')
        return
      }
      const nap = await saveNap(start, end)
      await stopNapTimer()
      toast(`Nap saved, ${napLength(nap)}`)
    })
  const keep = (nap: SleepSession) =>
    run(async () => {
      await saveNap(nap.start, nap.end, nap.id)
      toast('Nap saved')
    })
  const reject = (nap: SleepSession) =>
    run(async () => {
      const undo = await removeNap(nap)
      toast('Nap removed', { action: { label: 'Undo', onClick: () => void undo() } })
    })

  if (running !== null) {
    const minutes = Math.max(0, Math.floor((now - running) / MINUTE_MS))
    const forgotten = minutes > NAP_MAX_MIN
    return (
      <Section title="Nap">
        <div className="stack">
          <div className="split">
            <div className="grow">
              <Stat label={`Since ${formatTime(running)}`} value={formatDuration(minutes)} />
            </div>
            <Moon size={28} strokeWidth={2} aria-hidden="true" className="t-muted" />
          </div>
          <p className="t-small t-muted">
            {forgotten ? 'This has run for more than 6 hours. Set the time you woke up, or cancel it.' : 'Tap when you wake up. You can close Ember, it keeps the start time.'}
          </p>
          {forgotten ? (
            <Button block variant="primary" onClick={() => open({ kind: 'nap', start: running })}>
              Set the times
            </Button>
          ) : (
            <Button block variant="primary" loading={busy} onClick={() => void wake(running)}>
              I'm awake
            </Button>
          )}
          <Button block disabled={busy} onClick={() => void cancel()}>
            Cancel nap
          </Button>
        </div>
      </Section>
    )
  }

  const sure = naps.filter((nap) => nap.method === 'manual')
  const possible = naps.filter((nap) => nap.method !== 'manual')
  return (
    <Section title="Nap">
      <div className="stack">
        {possible.map((nap) => (
          <div key={nap.id} className="stack stack--tight">
            <p>
              Did you nap from {formatTime(nap.start)} to {formatTime(nap.end)}?
            </p>
            <p className="t-small t-muted">Your band saw you lying still with a lower heart rate.</p>
            <div className="cluster">
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void keep(nap)}>
                Yes, keep it
              </Button>
              <Button size="sm" disabled={busy} onClick={() => void reject(nap)}>
                Not a nap
              </Button>
            </div>
          </div>
        ))}
        {sure.length > 0 ? (
          <Rows>
            {sure.map((nap) => (
              <ListRow key={nap.id} title={`${formatTime(nap.start)} to ${formatTime(nap.end)}`} end={formatDuration(nap.asleepMin)} chevron onClick={() => open({ kind: 'nap', editId: nap.id })} />
            ))}
          </Rows>
        ) : null}
        {naps.length === 0 ? <p className="t-small t-muted">Tap Start nap when you lie down and I'm awake when you get up.</p> : null}
        <div className="cluster">
          <Button variant="ember" icon={<Moon size={18} aria-hidden="true" />} disabled={busy} onClick={() => void begin()}>
            Start nap
          </Button>
          <Button onClick={() => open({ kind: 'nap' })}>
            Log nap
          </Button>
        </div>
      </div>
    </Section>
  )
}
