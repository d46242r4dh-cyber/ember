import { useCallback, useState, type Dispatch, type FormEvent } from 'react'
import { PenLine, ScanBarcode, Search, Trash2 } from 'lucide-react'
import { refineMealEstimate, type MealEstimate } from '@/ai'
import { MEAL_SLOT_LABEL } from '@/lib/queries'
import { isISODate } from '@/lib/dates'
import { itemTotals } from '@/lib/nutrients'
import type { FoodItem, ISODate, MealEntry, MealSlot } from '@/lib/types'
import { formatKcal } from '@/lib/units'
import { Button, Chip, ListRow, NumberField, Photo, Segmented, SelectField, Spinner, Tag, TextField, Toggle, useToast } from '@/ui'
import { changeItemUnit, formatAmount, scaleItemTo, setItemNutrient, unitChoicesForItem, type CoreNutrient } from '../logic/amounts'
import { afterSavingText, dayAfterSaving, parseTimeInput, SLOT_ORDER, toTimeInput } from '../logic/day'
import { autoTitle, canSave, estimateFromDraft, needsCheck, needsName, type DraftAction, type MealDraft } from '../logic/draft'
import { AiErrorBanner, AiWaitLines, CancelButton, NutrientFigure, useAiTask, type AiTask } from './parts'

const SLOT_OPTIONS = SLOT_ORDER.map((slot) => ({ value: slot, label: MEAL_SLOT_LABEL[slot] }))

// ================================================================ one item

const NUTRIENT_FIELDS: readonly { key: CoreNutrient; label: string; suffix: string; decimals: number }[] = [
  { key: 'kcal', label: 'Calories', suffix: 'kcal', decimals: 0 },
  { key: 'proteinG', label: 'Protein', suffix: 'g', decimals: 1 },
  { key: 'carbsG', label: 'Carbs', suffix: 'g', decimals: 1 },
  { key: 'fatG', label: 'Fat', suffix: 'g', decimals: 1 },
]

/** The fields that open under an item when it is tapped: name, amount and unit, and the numbers. */
function ItemEditor({ item, onChange, onRemove, onDone }: { item: FoodItem; onChange: (item: FoodItem) => void; onRemove: () => void; onDone: () => void }) {
  // Amounts are scaled from `base`, the item as it stood before the amount was touched, so typing through 0 loses nothing.
  const [base, setBase] = useState(item)
  const [choices] = useState(() => unitChoicesForItem(item))
  const [unitTurn, setUnitTurn] = useState(0)

  // A new name or unit applies to both; numbers typed by hand become the new base.
  const relabel = (patch: Pick<FoodItem, 'name'> | Pick<FoodItem, 'unit'>) => {
    setBase({ ...base, ...patch })
    onChange({ ...item, ...patch })
  }
  const setNutrient = (key: CoreNutrient, value: number | null) => {
    const next = setItemNutrient(item, key, value)
    setBase(next)
    onChange(next)
  }

  return (
    <div className="food-itemedit">
      <TextField label="Name" value={item.name} onChange={(name) => relabel({ name })} placeholder="What is it?" maxLength={80} autoCapitalize="sentences" autoFocus={item.name === ''} />
      <div className="food-itemedit__grid">
        {/* Remounted when the unit changes so the converted number shows even while the field has focus. */}
        <NumberField key={unitTurn} label="Amount" value={item.quantity} onChange={(quantity) => onChange(scaleItemTo(base, quantity))} decimals={2} min={0} max={100000} />
        {choices.length > 1 ? (
          <SelectField
            label="Unit"
            value={item.unit}
            options={choices.map((choice) => ({ value: choice.unit, label: choice.label }))}
            onChange={(unit) => {
              const choice = choices.find((c) => c.unit === unit)
              if (!choice) return
              setUnitTurn((n) => n + 1)
              setBase(changeItemUnit(base.quantity > 0 ? base : item, choice))
              onChange(changeItemUnit(item, choice))
            }}
          />
        ) : (
          <TextField label="Unit" value={item.unit} onChange={(unit) => relabel({ unit: unit.slice(0, 24) })} placeholder="serving" autoCapitalize="none" maxLength={24} />
        )}
        {NUTRIENT_FIELDS.map(({ key, label, suffix, decimals }) => (
          <NumberField key={key} label={label} value={item.nutrients[key]} onChange={(value) => setNutrient(key, value)} decimals={decimals} min={0} suffix={suffix} />
        ))}
      </div>
      {item.per100g && item.grams ? <p className="food-source">Changing the amount rescales the numbers from this food’s values per 100 g.</p> : null}
      <div className="food-itemedit__actions">
        <Button variant="danger" icon={<Trash2 size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={onRemove}>
          Remove
        </Button>
        <Button onClick={onDone}>Done</Button>
      </div>
    </div>
  )
}

// ================================================================ corrections

export interface Refine {
  task: AiTask
  /** Index of the question whose answer field is open. */
  asking: number | null
  setAsking: (index: number | null) => void
  answer: string
  setAnswer: (answer: string) => void
  correction: string
  setCorrection: (correction: string) => void
  /** True while something typed here has not been sent. */
  hasText: boolean
  send: (text: string, draft: MealDraft, image: Blob | undefined) => Promise<MealEstimate | undefined>
}

/** State of the "correct it" part of the editor. Lives above the editor so what was typed survives a trip to Add item. */
export function useRefine(): Refine {
  const task = useAiTask()
  const [asking, setAskingRaw] = useState<number | null>(null)
  const [answer, setAnswer] = useState('')
  const [correction, setCorrection] = useState('')
  const { run } = task

  const setAsking = useCallback((index: number | null) => {
    setAskingRaw(index)
    setAnswer('')
  }, [])

  const send = useCallback(
    async (text: string, draft: MealDraft, image: Blob | undefined) => {
      const said = text.trim()
      if (!said) return undefined
      const result = await run((signal, onProgress) => refineMealEstimate(estimateFromDraft(draft), said, { ...(image ? { image } : {}), signal, onProgress }))
      if (result) {
        setAskingRaw(null)
        setAnswer('')
        setCorrection('')
      }
      return result
    },
    [run],
  )

  return { task, asking, setAsking, answer, setAnswer, correction, setCorrection, hasText: answer.trim() !== '' || correction.trim() !== '', send }
}

function AiSection({ draft, dispatch, refine, image, canRefine, onSettings }: { draft: MealDraft; dispatch: Dispatch<DraftAction>; refine: Refine; image: Blob | undefined; canRefine: boolean; onSettings: () => void }) {
  const toast = useToast()
  const { task } = refine
  const assumptions = draft.ai?.assumptions ?? []
  const asked = refine.asking !== null ? draft.questions[refine.asking] : undefined

  const apply = async (text: string) => {
    const before = draft
    const refined = await refine.send(text, draft, image)
    if (!refined) return
    if (refined.notFood || refined.items.length === 0) {
      toast('The correction came back empty, so the meal was left as it is', { kind: 'error' })
      return
    }
    dispatch({ type: 'refined', estimate: refined })
    toast('Estimate updated', { action: { label: 'Undo', onClick: () => dispatch({ type: 'restore', draft: before }) } })
  }

  const submitAnswer = (e: FormEvent) => {
    e.preventDefault()
    if (asked) void apply(`${asked} ${refine.answer.trim()}`)
  }
  const submitCorrection = (e: FormEvent) => {
    e.preventDefault()
    void apply(refine.correction)
  }

  return (
    <section className="stack" aria-label="About this estimate">
      {assumptions.length > 0 ? (
        <div className="food-group">
          <h3 className="food-caption">What was assumed</h3>
          <ul className="food-assumed">
            {assumptions.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {canRefine ? (
        task.working ? (
          <div className="food-busy" role="status" style={{ alignItems: 'flex-start' }}>
            <Spinner label="Updating" />
            <div className="grow">
              <div className="split">
                <div className="t-h3">Updating the estimate</div>
                <CancelButton task={task} size="sm" />
              </div>
              <AiWaitLines status={task.status} seconds={task.seconds} />
            </div>
          </div>
        ) : (
          <>
            {draft.questions.length > 0 ? (
              <div className="food-group">
                <h3 className="food-caption">Answer a question to tighten it</h3>
                <div className="chips food-chips-wrap">
                  {draft.questions.map((question, i) => (
                    <Chip key={question} pressed={refine.asking === i} onClick={() => refine.setAsking(refine.asking === i ? null : i)}>
                      {question}
                    </Chip>
                  ))}
                </div>
                {asked ? (
                  <form className="food-ask" onSubmit={submitAnswer}>
                    <TextField label={asked} value={refine.answer} onChange={refine.setAnswer} placeholder="Your answer" maxLength={200} enterKeyHint="send" autoFocus />
                    <Button type="submit" variant="primary" disabled={refine.answer.trim() === ''}>
                      Send
                    </Button>
                  </form>
                ) : null}
              </div>
            ) : null}
            <form className="food-ask" onSubmit={submitCorrection}>
              <TextField label="Correct it in a sentence" value={refine.correction} onChange={refine.setCorrection} placeholder="There were 3 eggs, no cheese" maxLength={300} enterKeyHint="send" />
              <Button type="submit" variant="primary" disabled={refine.correction.trim() === ''}>
                Update
              </Button>
            </form>
            {task.error ? <AiErrorBanner error={task.error} onRetry={() => void apply(refine.correction || (asked ? `${asked} ${refine.answer}` : ''))} onSettings={onSettings} /> : null}
          </>
        )
      ) : null}
    </section>
  )
}

// ================================================================ editor

export interface EditorProps {
  draft: MealDraft
  dispatch: Dispatch<DraftAction>
  /** A photo picked in this flow and not stored yet. */
  photoUrl: string | undefined
  photoBlob: Blob | undefined
  /** Meals already stored on the draft's day; undefined while loading. */
  dayMeals: MealEntry[] | undefined
  /** The day's calorie budget; null while unknown. */
  budgetKcal: number | null
  today: ISODate
  openItem: string | null
  setOpenItem: (id: string | null) => void
  refine: Refine
  /** True when an AI key is set, so corrections can be sent. */
  canRefine: boolean
  onAdd: (how: 'search' | 'barcode' | 'manual') => void
  onSettings: () => void
}

/** The last step of every path: the meal as it will be saved, with every part of it editable. */
export function EditorBody({ draft, dispatch, photoUrl, photoBlob, dayMeals, budgetKcal, today, openItem, setOpenItem, refine, canRefine, onAdd, onSettings }: EditorProps) {
  const toast = useToast()
  const named = draft.items.filter((item) => item.name.trim() !== '')
  const totals = itemTotals(named)
  const after = dayMeals ? dayAfterSaving(dayMeals, draft, budgetKcal) : null
  const suggested = autoTitle(draft.items)

  const remove = (item: FoodItem) => {
    const index = draft.items.findIndex((i) => i.id === item.id)
    dispatch({ type: 'removeItem', id: item.id })
    setOpenItem(null)
    if (item.name.trim() !== '') toast(`${item.name.trim()} removed`, { action: { label: 'Undo', onClick: () => dispatch({ type: 'insertItem', item, index }) } })
  }

  return (
    <div className="stack">
      {photoUrl ? (
        <div className="food-photo food-photo--header">
          <img src={photoUrl} alt="Photo of this meal" />
        </div>
      ) : draft.photoId ? (
        <div className="food-photo">
          <Photo photoId={draft.photoId} alt="Photo of this meal" style={{ width: '100%', height: 'clamp(140px, 24vh, 220px)', borderRadius: 0 }} />
        </div>
      ) : null}

      {/* While a correction is on its way the meal waits for it: anything changed meanwhile would be replaced when it lands. */}
      <div className="stack food-wait" inert={refine.task.working}>
        <TextField label="Title" value={draft.title} onChange={(title) => dispatch({ type: 'title', title })} placeholder={suggested || 'Name this meal'} maxLength={80} autoCapitalize="sentences" />
        <Segmented label="Meal" value={draft.slot} options={SLOT_OPTIONS} onChange={(slot: MealSlot) => dispatch({ type: 'slot', slot })} />
        <div className="food-when">
          <TextField
            label="Day"
            type="date"
            value={draft.date}
            max={today}
            onChange={(value) => {
              if (isISODate(value) && value <= today) dispatch({ type: 'date', date: value })
            }}
          />
          <TextField
            label="Time"
            type="time"
            value={toTimeInput(draft.time)}
            onChange={(value) => {
              const parsed = parseTimeInput(value)
              if (parsed) dispatch({ type: 'timeOfDay', ...parsed })
            }}
          />
        </div>

        <section className="food-group" aria-label="Items">
          <h3 className="food-caption">In this meal</h3>
          {draft.items.length > 0 ? (
            <div className="food-items">
              {draft.items.map((item) => {
                const open = openItem === item.id
                const blank = item.name.trim() === ''
                return (
                  <div key={item.id} className="food-item">
                    <ListRow
                      title={blank ? <span className="food-item__name--blank">Unnamed item</span> : item.name}
                      subtitle={
                        <span className="food-item__sub">
                          {item.brand ? `${item.brand}, ` : ''}
                          {formatAmount(item.quantity, item.unit)}
                          {needsCheck(item) ? <Tag tone="warn">Check this</Tag> : null}
                          {needsName(item) ? <Tag tone="warn">Needs a name</Tag> : null}
                        </span>
                      }
                      end={`${formatKcal(item.nutrients.kcal)} kcal`}
                      aria-expanded={open}
                      onClick={() => setOpenItem(open ? null : item.id)}
                    />
                    {open ? <ItemEditor item={item} onChange={(next) => dispatch({ type: 'replaceItem', item: next })} onRemove={() => remove(item)} onDone={() => setOpenItem(null)} /> : null}
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="t-muted">Nothing in this meal yet. Add the first item below.</p>
          )}
          <div className="food-add" role="group" aria-label="Add item">
            <span className="food-add__label">Add item</span>
            <Chip onClick={() => onAdd('search')}>
              <Search size={16} strokeWidth={2.2} aria-hidden="true" />
              Search
            </Chip>
            <Chip onClick={() => onAdd('barcode')}>
              <ScanBarcode size={16} strokeWidth={2.2} aria-hidden="true" />
              Scan
            </Chip>
            <Chip onClick={() => onAdd('manual')}>
              <PenLine size={16} strokeWidth={2.2} aria-hidden="true" />
              Type it in
            </Chip>
          </div>
        </section>
      </div>

      <NutrientFigure label="This meal" nutrients={totals} note={after && after.leftKcal !== null && named.length > 0 ? afterSavingText(after.leftKcal, draft.date, today) : undefined} />

      {draft.ai ? <AiSection draft={draft} dispatch={dispatch} refine={refine} image={photoBlob} canRefine={canRefine} onSettings={onSettings} /> : null}
    </div>
  )
}

/** `busy` while a correction is on its way: saving then would leave it out. */
export function EditorFooter({ draft, dispatch, saving, busy, onSave, onDelete }: { draft: MealDraft; dispatch: Dispatch<DraftAction>; saving: boolean; busy: boolean; onSave: () => void; onDelete: (() => void) | undefined }) {
  return (
    <div className="food-foot">
      <div className="food-foot__keep">
        <span aria-hidden="true">Keep as a saved meal</span>
        <Toggle label="Keep as a saved meal" checked={draft.keepSaved} disabled={busy} onChange={(on) => dispatch({ type: 'keepSaved', on })} />
      </div>
      <div className="food-foot__row">
        {onDelete ? (
          <Button variant="danger" size="lg" disabled={saving} onClick={onDelete}>
            Delete meal
          </Button>
        ) : null}
        <Button variant="primary" size="lg" disabled={!canSave(draft) || busy} loading={saving} onClick={onSave}>
          Save meal
        </Button>
      </div>
    </div>
  )
}
