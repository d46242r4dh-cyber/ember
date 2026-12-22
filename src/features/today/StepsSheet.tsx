import { useState } from 'react'
import { useNow } from '@/features/train/hooks'
import { addDays, formatDay, formatTime, fromISODate, todayISO } from '@/lib/dates'
import { updateSettings, useSettings } from '@/lib/settings'
import { averageSteps, removeTypedSteps, saveTypedSteps, STEP_GOAL, stepGoalOf, STEPS_MAX, stepsSourceLine, useBandCountedUntil, useSteps, validSteps } from '@/lib/steps'
import type { ISODate } from '@/lib/types'
import { formatNumber } from '@/lib/units'
import { Button, Figure, Meter, NumberField, Rule, Sheet, Skeleton, Stepper, useToast } from '@/ui'
import { BarChart } from '@/ui/charts'

const DAYS = 7
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' })

/** The last seven days of steps, the daily goal, and a field to type in a day's count. Tapping a bar picks its day. */
export function StepsSheet({ onClose }: { onClose: () => void }) {
  const today = todayISO(useNow(60_000))
  const toast = useToast()
  const settings = useSettings()
  const days = useSteps(addDays(today, 1 - DAYS), today)
  const until = useBandCountedUntil(today)
  const [picked, setPicked] = useState<ISODate | null>(null)
  const [typed, setTyped] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fieldKey, setFieldKey] = useState(0)

  const day = days?.find((d) => d.date === picked) ?? days?.[days.length - 1]
  if (!settings || !days || !day || until === undefined) {
    return (
      <Sheet open onClose={onClose} title="Steps">
        <Skeleton height={420} />
      </Sheet>
    )
  }

  const goal = stepGoalOf(settings.stepGoal)
  const isToday = day.date === today
  const dayName = formatDay(day.date, today)
  // Today is still being counted, so it would pull the average down.
  const average = averageSteps(days.slice(0, -1))

  const clearField = () => {
    setTyped(null)
    setError(null)
    setFieldKey((n) => n + 1)
  }

  const save = async () => {
    const steps = validSteps(typed)
    if (steps === null) {
      setError(`Enter a number up to ${formatNumber(STEPS_MAX)}.`)
      return
    }
    try {
      await saveTypedSteps(day.date, steps)
      clearField()
      toast('Steps saved')
    } catch {
      toast('The steps could not be saved. Check that this device has free storage and try again.', { kind: 'error' })
    }
  }

  const remove = async () => {
    const date = day.date
    const was = await removeTypedSteps(date)
    if (was === null) return
    toast('Typed count removed', { action: { label: 'Undo', onClick: () => void saveTypedSteps(date, was) } })
  }

  return (
    <Sheet open onClose={onClose} title="Steps">
      <div className="stack">
        <div className="stack stack--tight">
          <Figure label={dayName} value={day.steps === null ? '–' : formatNumber(day.steps)} unit="steps" size="lg" note={`of ${formatNumber(goal)}`} />
          <Meter label="Steps" value={day.steps ?? 0} target={goal} tall valueText={`${formatNumber(day.steps ?? 0)} of ${formatNumber(goal)} steps`} />
          <p className="t-small t-muted">{stepsSourceLine(day, isToday, until === null ? null : formatTime(until))}</p>
        </div>

        <BarChart
          data={days.map((d) => ({
            key: d.date,
            label: weekday.format(fromISODate(d.date)),
            detail: formatDay(d.date, today),
            value: d.steps,
            tone: d.date === today ? 'muted' : 'default',
          }))}
          target={{ value: goal, label: 'Goal' }}
          formatY={(steps) => formatNumber(Math.round(steps))}
          height={160}
          valueLabel="Steps"
          categoryLabel="Day"
          ariaLabel="Steps per day, last seven days, against the daily goal"
          emptyText="No steps in the last seven days"
          selectedKey={day.date}
          onSelect={(key) => {
            setPicked(key)
            clearField()
          }}
        />
        {average !== null ? <p className="t-small t-muted">Average before today: {formatNumber(average)} a day.</p> : null}

        <Rule />

        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
          noValidate
        >
          <NumberField
            key={fieldKey}
            label={isToday ? "Type in today's steps" : `Type in steps for ${dayName}`}
            value={typed}
            decimals={0}
            min={0}
            suffix="steps"
            placeholder={day.steps === null ? '8000' : String(day.steps)}
            error={error}
            hint={error ? undefined : "For example the count in your phone's Health app. It is shown instead of the band's count for that day."}
            onChange={(value) => {
              setTyped(value)
              setError(null)
            }}
          />
          <div className="cluster">
            <Button type="submit" variant="primary" disabled={typed === null}>
              Save steps
            </Button>
            {day.source === 'typed' ? <Button onClick={() => void remove()}>{day.band === null ? 'Remove typed count' : "Use the band's count"}</Button> : null}
          </div>
        </form>

        <Rule />

        <div className="stack stack--tight">
          <div className="field__label" aria-hidden="true">
            Daily goal
          </div>
          <Stepper label="Daily goal" value={goal} step={STEP_GOAL.step} min={STEP_GOAL.min} max={STEP_GOAL.max} onChange={(stepGoal) => void updateSettings({ stepGoal })} />
        </div>

        <p className="t-small t-muted">Your band counts steps from the movement of your wrist and hands them over with each download, so the count can lag behind and differ from your phone's. Steps do not change your calorie target.</p>
      </div>
    </Sheet>
  )
}
