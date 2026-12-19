import { useEffect, useRef, useState } from 'react'
import { Camera, Droplet, Keyboard, PenLine, Plus, ScanBarcode, ScanLine, Search, Star, Utensils, type LucideIcon } from 'lucide-react'
import { useCapture, type MealMode } from '@/app/capture'
import { navigate, useRoute } from '@/app/router'
import { formatDayLong, isISODate, todayISO } from '@/lib/dates'
import { useTargets } from '@/lib/nutrition/useTargets'
import { dayTotals, MEAL_SLOT_LABEL, useMeals, useWater, useWorkoutsOn } from '@/lib/queries'
import { useSettings } from '@/lib/settings'
import type { ISODate, MealEntry, MealSlot } from '@/lib/types'
import { formatGrams, formatKcal, formatNumber, formatVolume } from '@/lib/units'
import { Button, Card, Chip, DaySwitcher, EmptyState, ListRow, MacroRow, Meter, Photo, Ring, Row, Rows, Rule, Screen, Section, Sheet, Skeleton, Stat } from '@/ui'
import { dayBudgetKcal, dayDetails, mealsBySlot, mealSummary } from './logic/day'
import './food.css'

const MEAL_MODES: readonly MealMode[] = ['photo', 'describe', 'barcode', 'label', 'search', 'saved', 'manual']

const WAYS: readonly { mode: MealMode; title: string; subtitle: string; icon: LucideIcon }[] = [
  { mode: 'photo', title: 'Photograph it', subtitle: 'Calories and macros estimated from the photo', icon: Camera },
  { mode: 'describe', title: 'Describe it', subtitle: 'Type what you ate in your own words', icon: Keyboard },
  { mode: 'barcode', title: 'Scan a barcode', subtitle: 'Packaged food, exact label values', icon: ScanBarcode },
  { mode: 'label', title: 'Photograph a nutrition label', subtitle: 'Reads the label for you', icon: ScanLine },
  { mode: 'search', title: 'Search foods', subtitle: 'Look up a food by name', icon: Search },
  { mode: 'saved', title: 'Saved meals', subtitle: 'Log something you eat often', icon: Star },
  { mode: 'manual', title: 'Enter it by hand', subtitle: 'Type the name and the numbers', icon: PenLine },
]

/** The ways to log a meal, for a slot heading's Add button: the choice carries the day and the slot. */
function AddToSlotSheet({ slot, onPick, onClose }: { slot: MealSlot; onPick: (mode: MealMode) => void; onClose: () => void }) {
  return (
    <Sheet open onClose={onClose} title={`Add to ${MEAL_SLOT_LABEL[slot].toLowerCase()}`}>
      <Rows>
        {WAYS.map(({ mode, title, subtitle, icon: Icon }) => (
          <ListRow key={mode} title={title} subtitle={subtitle} leading={<Icon size={22} strokeWidth={2.1} aria-hidden="true" />} chevron onClick={() => onPick(mode)} />
        ))}
      </Rows>
    </Sheet>
  )
}

function MealRow({ meal, onOpen }: { meal: MealEntry; onOpen: () => void }) {
  return (
    <ListRow
      title={meal.title}
      subtitle={mealSummary(meal)}
      leading={meal.photoId ? <Photo photoId={meal.photoId} alt="" size={44} /> : <Utensils size={20} strokeWidth={2.1} aria-hidden="true" />}
      leadingTile={!meal.photoId}
      end={`${formatKcal(meal.totals.kcal)} kcal`}
      aria-label={`${meal.title}, ${formatKcal(meal.totals.kcal)} kilocalories. Edit`}
      onClick={onOpen}
    />
  )
}

/** Today's date, kept current: a diary left open overnight moves to the new day when the phone wakes. */
function useToday(): ISODate {
  const [today, setToday] = useState(() => todayISO())
  useEffect(() => {
    const check = () => setToday(todayISO())
    const timer = window.setInterval(check, 60_000)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    window.addEventListener('pageshow', check)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
      window.removeEventListener('pageshow', check)
    }
  }, [])
  return today
}

/** The food diary for one day: what was eaten against the day's targets, meal by meal. */
export function FoodScreen({ date: dateProp }: { date?: string }) {
  const today = useToday()
  const valid = dateProp !== undefined && isISODate(dateProp) && dateProp <= today
  const date: ISODate = valid ? dateProp : today
  // Only a past day is handed on: for today the sheet works the date out when it opens, so a
  // screen that has not caught up with midnight yet cannot file the morning under yesterday.
  const day = date === today ? {} : { date }
  const { open } = useCapture()
  const route = useRoute()
  const state = useTargets()
  const settings = useSettings()
  const meals = useMeals(date)
  const water = useWater(date)
  const workouts = useWorkoutsOn(date)
  const [addingTo, setAddingTo] = useState<MealSlot | null>(null)

  // A date in the address that is not a real day, or lies ahead, falls back to today.
  useEffect(() => {
    if (dateProp !== undefined && !valid) navigate('/food', { replace: true })
  }, [dateProp, valid])

  // Development only: #/food?flow=photo opens a logging flow straight away, so its states can be looked at (see ./fixtures).
  const devFlow = import.meta.env.DEV ? route.query.get('flow') : null
  const devDone = useRef(false)
  useEffect(() => {
    if (!import.meta.env.DEV || !devFlow || devDone.current) return
    if (devFlow === 'water') {
      devDone.current = true
      open({ kind: 'water', date })
    } else if (devFlow === 'edit') {
      const first = meals?.[0]
      if (!first) return
      devDone.current = true
      open({ kind: 'meal', mode: 'manual', editId: first.id })
    } else if ((MEAL_MODES as readonly string[]).includes(devFlow)) {
      devDone.current = true
      open({ kind: 'meal', mode: devFlow as MealMode, date })
    }
  }, [devFlow, meals, date, open])

  const targets = state?.targets
  const units = state?.profile.units ?? 'metric'
  const eaten = dayTotals(meals)
  const budget = targets ? dayBudgetKcal(targets.kcal, workouts ?? [], settings?.eatBackExercise ?? false) : 0
  const burned = targets ? budget - targets.kcal : 0
  const left = budget - eaten.kcal
  const over = left < 0

  const groups = meals ? mealsBySlot(meals) : []
  const filled = groups.filter((group) => group.meals.length > 0)
  const emptySlots = groups.filter((group) => group.meals.length === 0)
  const details = meals ? dayDetails(meals) : null

  const waterGoal = settings?.waterGoalMl ?? 0
  const waterMl = (water ?? []).reduce((sum, entry) => sum + entry.ml, 0)

  const start = (mode: MealMode, slot?: MealSlot) => open({ kind: 'meal', mode, ...day, ...(slot ? { slot } : {}) })

  return (
    <Screen
      title="Food"
      subtitle={formatDayLong(date)}
      subheader={<DaySwitcher date={date} onChange={(next) => navigate(next === today ? '/food' : `/food/${next}`)} />}
    >
      <Card>
        {targets && meals ? (
          <>
            <div className="food-summary">
              <Ring
                label="Calories eaten"
                value={budget > 0 ? eaten.kcal / budget : 0}
                valueText={`${formatKcal(eaten.kcal)} of ${formatKcal(budget)} kilocalories`}
                size={124}
              >
                <span className="ring__value">{formatKcal(Math.abs(left))}</span>
                <span className="t-label" style={{ marginTop: 5 }}>{over ? 'kcal over' : 'kcal left'}</span>
              </Ring>
              <div className="stack grow">
                <Stat label="Eaten" value={formatKcal(eaten.kcal)} unit="kcal" />
                <Stat label={burned > 0 ? 'Target + burned' : 'Target'} value={formatKcal(budget)} unit="kcal" />
              </div>
            </div>
            <div className="food-summary__rule">
              <Rule />
            </div>
            <MacroRow macro="protein" grams={eaten.proteinG} targetG={targets.proteinG} />
            <MacroRow macro="carbs" grams={eaten.carbsG} targetG={targets.carbsG} />
            <MacroRow macro="fat" grams={eaten.fatG} targetG={targets.fatG} />
          </>
        ) : (
          <Skeleton height={248} />
        )}
      </Card>

      {meals === undefined ? (
        <Card>
          <Skeleton height={132} />
        </Card>
      ) : meals.length === 0 ? (
        <Card>
          <EmptyState
            title={date === today ? 'Nothing logged yet today' : 'Nothing logged on this day'}
            action={
              <>
                <Button variant="ember" size="lg" icon={<Camera size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => start('photo')}>
                  Photograph a meal
                </Button>
                <div className="food-empty__more">
                  <Chip onClick={() => start('describe')}>Describe it</Chip>
                  <Chip onClick={() => start('barcode')}>Scan a barcode</Chip>
                  <Chip onClick={() => start('search')}>Search foods</Chip>
                </div>
              </>
            }
          >
            Meals appear here with their calories and macros. A photo is the quickest way to add one.
          </EmptyState>
        </Card>
      ) : (
        <>
          {filled.map((group) => (
            <Section
              key={group.slot}
              variant="list"
              title={
                <>
                  {MEAL_SLOT_LABEL[group.slot]}
                  <span className="food-slot__kcal">{formatKcal(group.kcal)} kcal</span>
                </>
              }
              action={
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Plus size={18} strokeWidth={2.4} aria-hidden="true" />}
                  aria-label={`Add to ${MEAL_SLOT_LABEL[group.slot].toLowerCase()}`}
                  onClick={() => setAddingTo(group.slot)}
                >
                  Add
                </Button>
              }
            >
              <Rows>
                {group.meals.map((meal) => (
                  <MealRow key={meal.id} meal={meal} onOpen={() => open({ kind: 'meal', mode: 'manual', editId: meal.id })} />
                ))}
              </Rows>
            </Section>
          ))}
          {emptySlots.length > 0 ? (
            <div className="chips" role="group" aria-label="Meals with nothing logged">
              {emptySlots.map((group) => (
                <Chip key={group.slot} onClick={() => setAddingTo(group.slot)}>
                  <Plus size={16} strokeWidth={2.4} aria-hidden="true" />
                  Add {MEAL_SLOT_LABEL[group.slot].toLowerCase()}
                </Chip>
              ))}
            </div>
          ) : null}
        </>
      )}

      {meals && meals.length > 0 && details && targets ? (
        <Section title="Details">
          <div className="food-meterrow">
            <span className="food-meterrow__name">Fibre</span>
            <Meter label="Fibre" value={details.fiberG ?? 0} target={targets.fiberG} valueText={details.fiberG === null ? 'Not known' : `${formatGrams(details.fiberG)} of ${formatGrams(targets.fiberG)} grams`} />
            <span className="food-meterrow__value">
              <b>{details.fiberG === null ? '–' : formatGrams(details.fiberG)}</b> / {formatGrams(targets.fiberG)} g
            </span>
          </div>
          <Rows>
            <Row label="Sugar" value={details.sugarG === null ? '–' : `${formatGrams(details.sugarG)} g`} />
            <Row label="Saturated fat" value={details.satFatG === null ? '–' : `${formatGrams(details.satFatG)} g`} />
            <Row label="Sodium" value={details.sodiumMg === null ? '–' : `${formatNumber(Math.round(details.sodiumMg))} mg`} />
          </Rows>
          {details.complete ? null : <p className="food-note">Some entries have no values for these, so the real totals may be higher.</p>}
        </Section>
      ) : null}

      {waterGoal > 0 && water ? (
        <Section
          title="Water"
          action={
            <Button size="sm" icon={<Droplet size={16} strokeWidth={2.2} aria-hidden="true" />} onClick={() => open({ kind: 'water', ...day })}>
              Add water
            </Button>
          }
        >
          <div className="stack stack--tight">
            <div className="split">
              <span className="t-h3 t-num">{formatVolume(waterMl, units)}</span>
              <span className="t-small t-muted t-num">of {formatVolume(waterGoal, units)}</span>
            </div>
            <Meter label="Water" value={waterMl} target={waterGoal} tall valueText={`${formatVolume(waterMl, units)} of ${formatVolume(waterGoal, units)}`} />
          </div>
        </Section>
      ) : null}

      {addingTo ? (
        <AddToSlotSheet
          slot={addingTo}
          onClose={() => setAddingTo(null)}
          onPick={(mode) => {
            const slot = addingTo
            setAddingTo(null)
            start(mode, slot)
          }}
        />
      ) : null}
    </Screen>
  )
}
