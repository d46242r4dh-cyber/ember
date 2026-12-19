import { useState } from 'react'
import { X } from 'lucide-react'
import { navigate } from '@/app/router'
import { formatDay, formatTime, todayISO } from '@/lib/dates'
import { addWater, useWater } from '@/lib/queries'
import { useProfile, useSettings } from '@/lib/settings'
import type { ISODate, WaterEntry } from '@/lib/types'
import { formatVolume } from '@/lib/units'
import { Button, Figure, IconButton, Meter, NumberField, Sheet, Skeleton, useToast } from '@/ui'
import { waterInputToMl, waterQuickAdds, WATER_MAX_ML } from './logic/amounts'
import { deleteWater, restoreWater } from './store'
import './food.css'

/** Split "1.2 L" into the number and its unit so the number can be set large. */
function volumeParts(ml: number, units: 'metric' | 'imperial'): [value: string, unit: string] {
  const text = formatVolume(ml, units)
  const space = text.indexOf(' ')
  return space === -1 ? [text, ''] : [text.slice(0, space), text.slice(space + 1)]
}

/** Log water for a day: three one-tap amounts, a custom amount, and the day's entries. */
export function WaterSheet({ date, onClose }: { date?: ISODate; onClose: () => void }) {
  const today = todayISO()
  const day = date ?? today
  const toast = useToast()
  const profile = useProfile()
  const settings = useSettings()
  const entries = useWater(day)
  const [custom, setCustom] = useState<number | null>(null)
  const [customError, setCustomError] = useState<string | null>(null)
  const [fieldKey, setFieldKey] = useState(0)

  const units = profile?.units ?? 'metric'
  const goal = settings?.waterGoalMl ?? 0
  const total = (entries ?? []).reduce((sum, entry) => sum + entry.ml, 0)
  const [totalValue, totalUnit] = volumeParts(total, units)
  const sorted = [...(entries ?? [])].sort((a, b) => b.time - a.time)
  const unitName = units === 'imperial' ? 'fl oz' : 'ml'

  const add = async (ml: number) => {
    try {
      await addWater(ml, day)
    } catch {
      toast('The water could not be saved. Check that this device has free storage and try again.', { kind: 'error' })
    }
  }

  const addCustom = async () => {
    const ml = waterInputToMl(custom, units)
    if (ml === null) {
      setCustomError(`Enter an amount up to ${formatVolume(WATER_MAX_ML, units)}.`)
      return
    }
    setCustomError(null)
    await add(ml)
    setCustom(null)
    setFieldKey((n) => n + 1)
  }

  const remove = async (entry: WaterEntry) => {
    const removed = await deleteWater(entry.id)
    if (!removed) return
    toast(`${formatVolume(removed.ml, units)} removed`, { action: { label: 'Undo', onClick: () => void restoreWater(removed) } })
  }

  const openSettings = () => {
    onClose()
    navigate('/settings')
  }

  return (
    <Sheet open onClose={onClose} title={day === today ? 'Water' : `Water, ${formatDay(day, today)}`}>
      {entries === undefined || settings === undefined || profile === undefined ? (
        <Skeleton height={260} />
      ) : (
        <div className="stack">
          <div className="stack stack--tight">
            <Figure label={day === today ? 'Today' : formatDay(day, today)} value={totalValue} unit={totalUnit} size="lg" note={goal > 0 ? `of ${formatVolume(goal, units)}` : undefined} />
            {goal > 0 ? (
              <Meter label="Water" value={total} target={goal} tall valueText={`${formatVolume(total, units)} of ${formatVolume(goal, units)}`} />
            ) : (
              <div className="split">
                <span className="t-small t-muted grow">No daily goal is set, so there is nothing to measure against.</span>
                <Button size="sm" onClick={openSettings}>
                  Set a goal
                </Button>
              </div>
            )}
          </div>

          <div className="food-water">
            {waterQuickAdds(units).map((quick) => (
              <button key={quick.ml} type="button" className="food-water__quick" aria-label={`Add a ${quick.name.toLowerCase()}, ${quick.amount}`} onClick={() => void add(quick.ml)}>
                <span className="food-water__amount">{quick.amount}</span>
                <span className="food-water__name">{quick.name}</span>
              </button>
            ))}
          </div>

          <form
            className="food-ask"
            onSubmit={(e) => {
              e.preventDefault()
              void addCustom()
            }}
            noValidate
          >
            <NumberField
              key={fieldKey}
              label="Another amount"
              value={custom}
              onChange={(value) => {
                setCustom(value)
                setCustomError(null)
              }}
              decimals={units === 'imperial' ? 1 : 0}
              min={0}
              suffix={unitName}
              placeholder={units === 'imperial' ? '12' : '330'}
              error={customError}
            />
            <Button type="submit" variant="primary" disabled={custom === null} style={customError ? { marginBottom: 26 } : undefined}>
              Add
            </Button>
          </form>

          {sorted.length > 0 ? (
            <section className="food-group" aria-label="Logged on this day">
              <h3 className="food-caption">Logged</h3>
              <div>
                {sorted.map((entry) => (
                  <div key={entry.id} className="food-water__entry">
                    <span>
                      <span className="t-num" style={{ fontWeight: 640 }}>{formatVolume(entry.ml, units)}</span>
                      <span className="t-small t-muted"> at {formatTime(entry.time)}</span>
                    </span>
                    <IconButton label={`Remove ${formatVolume(entry.ml, units)} at ${formatTime(entry.time)}`} onClick={() => void remove(entry)}>
                      <X size={20} strokeWidth={2.2} aria-hidden="true" />
                    </IconButton>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <p className="t-small t-muted">Nothing logged yet. Tap an amount above to add it.</p>
          )}
        </div>
      )}
    </Sheet>
  )
}
