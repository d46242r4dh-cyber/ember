import { useCallback, useEffect, useRef, useState } from 'react'
import { Camera, Keyboard, PenLine, RefreshCw, ScanLine, Search, Sun, Utensils } from 'lucide-react'
import { estimateMealFromPhoto, estimateMealFromText, readNutritionLabel, type LabelReading, type MealEstimate } from '@/ai'
import { isAbortError, lookupBarcode, OffError } from '@/lib/food/off'
import type { FoodHit } from '@/lib/food/search'
import type { FoodItem } from '@/lib/types'
import { formatGrams, formatKcal, formatNumber } from '@/lib/units'
import { Banner, Button, ListRow, NumberField, Row, Rows, SettingRow, Skeleton, Spinner, Stepper, TextAreaField, TextField } from '@/ui'
import { BarcodeScanner } from '../BarcodeScanner'
import { correctLabelServing, correctLabelValue, LABEL_SERVING_MAX_G, labelToItem, type LabelNutrient } from '../logic/amounts'
import { AiErrorBanner, BusyPhoto, PhotoChoices, PhotoInputs, useAiTask, useShot, type AiTask, type ShotState } from './parts'

// ================================================================ photo

export interface PhotoStart {
  photo: ShotState
  task: AiTask
  note: string
  setNote: (note: string) => void
  notFood: boolean
  setNotFood: (notFood: boolean) => void
  estimate: () => Promise<void>
  /** Forget the photo and everything about it. */
  clear: () => void
}

/** State of the photo start: the picked photo, the optional note, and the estimate request. */
export function usePhotoStart(onEstimate: (estimate: MealEstimate) => void): PhotoStart {
  const photo = useShot()
  const task = useAiTask()
  const [note, setNote] = useState('')
  const [notFood, setNotFood] = useState(false)
  const { shot } = photo
  const { run } = task

  const estimate = useCallback(async () => {
    if (!shot) return
    setNotFood(false)
    const said = note.trim()
    const result = await run((signal) => estimateMealFromPhoto(shot.image.blob, { ...(said ? { note: said } : {}), signal }))
    if (!result) return
    if (result.notFood || result.items.length === 0) setNotFood(true)
    else onEstimate(result)
  }, [shot, note, run, onEstimate])

  const clear = useCallback(() => {
    task.cancel()
    task.setError(null)
    photo.set(null)
    setNote('')
    setNotFood(false)
  }, [task, photo])

  return { photo, task, note, setNote, notFood, setNotFood, estimate, clear }
}

export function PhotoBody({ ctl, onSettings }: { ctl: PhotoStart; onSettings: () => void }) {
  const { photo, task } = ctl
  const shot = photo.shot
  const onPicked = () => {
    task.setError(null)
    ctl.setNotFood(false)
  }
  const inputs = <PhotoInputs state={photo} onPicked={onPicked} />

  if (!shot) {
    return (
      <div className="food-fill">
        {inputs}
        <p className="t-lead t-muted">Photograph your plate. Ember names what is on it and estimates the calories and macros, and you can correct anything before it is saved.</p>
        <div className="food-tips">
          <div className="food-tip">
            <Utensils size={20} strokeWidth={2.1} aria-hidden="true" />
            <span>Get the whole meal in the frame, from above or at an angle.</span>
          </div>
          <div className="food-tip">
            <Sun size={20} strokeWidth={2.1} aria-hidden="true" />
            <span>Good light helps. A fork or a hand in the picture gives a sense of size.</span>
          </div>
          <div className="food-tip">
            <Keyboard size={20} strokeWidth={2.1} aria-hidden="true" />
            <span>After the photo you can add a note for what it cannot show, like oil or butter.</span>
          </div>
        </div>
        {photo.problem ? <Banner kind="warn" title="The photo could not be used">{photo.problem}</Banner> : null}
        <div className="food-fill__end">{photo.preparing ? <Skeleton height={148} /> : <PhotoChoices state={photo} />}</div>
      </div>
    )
  }

  if (task.working) {
    return (
      <div className="stack">
        {inputs}
        <BusyPhoto url={shot.url} title="Estimating your meal" note="This usually takes a few seconds." />
      </div>
    )
  }

  if (ctl.notFood) {
    return (
      <div className="stack">
        {inputs}
        <div className="food-shot">
          <img src={shot.url} alt="Your photo" />
          <p className="t-muted">Nothing was estimated from this photo.</p>
        </div>
        <Banner title="No food found in this photo">Try another photo with the meal clearly in view, or describe the meal in words instead.</Banner>
      </div>
    )
  }

  return (
    <div className="stack">
      {inputs}
      <div className="food-photo">
        <img src={shot.url} alt="Your photo" />
        <Button className="food-photo__change" size="sm" icon={<RefreshCw size={16} strokeWidth={2.2} aria-hidden="true" />} onClick={() => photo.libraryInput.current?.click()}>
          Change photo
        </Button>
      </div>
      {photo.problem ? <Banner kind="warn" title="The photo could not be used">{photo.problem}</Banner> : null}
      {task.error ? <AiErrorBanner error={task.error} onRetry={() => void ctl.estimate()} onSettings={onSettings} /> : null}
      <TextField
        label="Anything the photo cannot show?"
        value={ctl.note}
        onChange={ctl.setNote}
        placeholder="For example: cooked in butter, large portion"
        hint="Optional. One line is enough."
        maxLength={200}
        enterKeyHint="done"
      />
    </div>
  )
}

export function PhotoFooter({ ctl, onDescribe }: { ctl: PhotoStart; onDescribe: () => void }) {
  const { photo, task } = ctl
  if (!photo.shot) return null
  if (task.working) {
    return (
      <Button size="lg" block onClick={task.cancel}>
        Cancel
      </Button>
    )
  }
  if (ctl.notFood) {
    return (
      <div className="food-foot">
        {/* The library input: on iOS it offers both the camera and the photo library. */}
        <Button variant="ember" size="lg" block icon={<Camera size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => photo.libraryInput.current?.click()}>
          Try another photo
        </Button>
        <Button size="lg" block icon={<Keyboard size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={onDescribe}>
          Describe the meal instead
        </Button>
      </div>
    )
  }
  return (
    <Button variant="ember" size="lg" block disabled={photo.preparing} onClick={() => void ctl.estimate()}>
      Estimate
    </Button>
  )
}

// ================================================================ describe

export interface DescribeStart {
  task: AiTask
  text: string
  setText: (text: string) => void
  notFood: boolean
  setNotFood: (notFood: boolean) => void
  estimate: () => Promise<void>
}

/** State of the describe start: the description and the estimate request. */
export function useDescribeStart(onEstimate: (estimate: MealEstimate) => void): DescribeStart {
  const task = useAiTask()
  const [text, setTextRaw] = useState('')
  const [notFood, setNotFood] = useState(false)
  const { run } = task

  const setText = useCallback((next: string) => {
    setTextRaw(next)
    setNotFood(false)
  }, [])

  const estimate = useCallback(async () => {
    const said = text.trim()
    if (!said) return
    setNotFood(false)
    const result = await run((signal) => estimateMealFromText(said, { signal }))
    if (!result) return
    if (result.notFood || result.items.length === 0) setNotFood(true)
    else onEstimate(result)
  }, [text, run, onEstimate])

  return { task, text, setText, notFood, setNotFood, estimate }
}

export function DescribeBody({ ctl, onSettings }: { ctl: DescribeStart; onSettings: () => void }) {
  const { task } = ctl
  return (
    <div className="stack">
      <TextAreaField
        label="What did you eat?"
        value={ctl.text}
        onChange={ctl.setText}
        placeholder="2 scrambled eggs, 2 slices of sourdough with butter, a flat white"
        hint="Counts, sizes and how it was cooked make the estimate closer."
        rows={5}
        maxLength={1000}
        autoFocus
        readOnly={task.working}
      />
      {task.working ? (
        <div className="food-busy" role="status">
          <Spinner label="Estimating" />
          <div>
            <div className="t-h3">Estimating your meal</div>
            <div className="t-small t-muted">This usually takes a few seconds.</div>
          </div>
        </div>
      ) : null}
      {task.error ? <AiErrorBanner error={task.error} onRetry={() => void ctl.estimate()} onSettings={onSettings} /> : null}
      {ctl.notFood ? <Banner title="No food found in that description">Say what you ate and roughly how much, for example “a bowl of porridge with a banana”.</Banner> : null}
    </div>
  )
}

export function DescribeFooter({ ctl }: { ctl: DescribeStart }) {
  if (ctl.task.working) {
    return (
      <Button size="lg" block onClick={ctl.task.cancel}>
        Cancel
      </Button>
    )
  }
  return (
    <Button variant="ember" size="lg" block disabled={ctl.text.trim() === ''} onClick={() => void ctl.estimate()}>
      Estimate
    </Button>
  )
}

// ================================================================ label

export interface LabelStart {
  photo: ShotState
  task: AiTask
  reading: LabelReading | null
  setReading: (reading: LabelReading | null) => void
  /** Replace the reading with a hand-corrected copy, keeping the name and servings. */
  correct: (reading: LabelReading) => void
  /** True while the values are shown as fields. */
  editing: boolean
  setEditing: (editing: boolean) => void
  name: string
  setName: (name: string) => void
  servings: number
  setServings: (servings: number) => void
  read: (image?: Blob) => Promise<void>
  /** The item to add, or null while there is nothing readable or no name. */
  item: () => FoodItem | null
  clear: () => void
}

/** State of the label start: the photo of the nutrition panel, what was read from it, and the servings eaten. */
export function useLabelStart(): LabelStart {
  const photo = useShot()
  const task = useAiTask()
  const [reading, setReadingRaw] = useState<LabelReading | null>(null)
  const [name, setName] = useState('')
  const [servings, setServings] = useState(1)
  const [editing, setEditing] = useState(false)
  const { shot } = photo
  const { run } = task

  const setReading = useCallback((next: LabelReading | null) => {
    setReadingRaw(next)
    setName(next?.name ?? '')
    setServings(1)
    setEditing(false)
  }, [])

  const read = useCallback(
    async (image?: Blob) => {
      const blob = image ?? shot?.image.blob
      if (!blob) return
      setReading(null)
      const result = await run((signal) => readNutritionLabel(blob, { signal }))
      if (result) setReading(result)
    },
    [shot, run, setReading],
  )

  const item = useCallback(() => (reading && reading.readable && name.trim() !== '' ? labelToItem(reading, servings, name) : null), [reading, servings, name])

  const clear = useCallback(() => {
    task.cancel()
    task.setError(null)
    photo.set(null)
    setReading(null)
  }, [task, photo, setReading])

  return { photo, task, reading, setReading, correct: setReadingRaw, editing, setEditing, name, setName, servings, setServings, read, item, clear }
}

const LABEL_FIELDS: { key: LabelNutrient; label: string; suffix: string; decimals: number }[] = [
  { key: 'kcal', label: 'Calories', suffix: 'kcal', decimals: 0 },
  { key: 'proteinG', label: 'Protein', suffix: 'g', decimals: 1 },
  { key: 'carbsG', label: 'Carbs', suffix: 'g', decimals: 1 },
  { key: 'sugarG', label: 'Sugar', suffix: 'g', decimals: 1 },
  { key: 'fatG', label: 'Fat', suffix: 'g', decimals: 1 },
  { key: 'satFatG', label: 'Saturated fat', suffix: 'g', decimals: 1 },
  { key: 'fiberG', label: 'Fibre', suffix: 'g', decimals: 1 },
  { key: 'sodiumMg', label: 'Sodium', suffix: 'mg', decimals: 0 },
]

export function LabelBody({ ctl, onSettings }: { ctl: LabelStart; onSettings: () => void }) {
  const { photo, task, reading } = ctl
  const shot = photo.shot
  // Reading starts as soon as a photo is picked: there is nothing else to ask first.
  const inputs = <PhotoInputs state={photo} onPicked={(picked) => void ctl.read(picked.image.blob)} />

  if (!shot) {
    return (
      <div className="food-fill">
        {inputs}
        <p className="t-lead t-muted">Photograph the nutrition panel on the pack. Ember copies the serving size and the printed values; nothing is estimated.</p>
        <div className="food-tips">
          <div className="food-tip">
            <ScanLine size={20} strokeWidth={2.1} aria-hidden="true" />
            <span>Fill the frame with the whole table, flat and straight on.</span>
          </div>
          <div className="food-tip">
            <Sun size={20} strokeWidth={2.1} aria-hidden="true" />
            <span>Tilt the pack until the glare is off the numbers.</span>
          </div>
        </div>
        {photo.problem ? <Banner kind="warn" title="The photo could not be used">{photo.problem}</Banner> : null}
        <div className="food-fill__end">{photo.preparing ? <Skeleton height={148} /> : <PhotoChoices state={photo} />}</div>
      </div>
    )
  }

  if (task.working) {
    return (
      <div className="stack">
        {inputs}
        <BusyPhoto url={shot.url} title="Reading the label" note="This usually takes a few seconds." />
      </div>
    )
  }

  if (reading && reading.readable) {
    const made = labelToItem(reading, ctl.servings, ctl.name || 'Food')
    const per = reading.perServing
    return (
      <div className="stack">
        {inputs}
        <div className="food-shot">
          <img src={shot.url} alt="The label you photographed" />
          <p className="t-small t-muted">Read from your photo. Check the numbers against the pack before adding.</p>
        </div>
        {reading.confidence < 0.5 ? <Banner kind="warn" title="This label was hard to read">Some numbers may be wrong. Compare them with the pack; you can correct them after adding.</Banner> : null}
        <TextField label="Name" value={ctl.name} onChange={ctl.setName} placeholder="What is this food?" maxLength={80} error={ctl.name.trim() === '' ? 'Give it a name so it can be added.' : undefined} />
        <section className="food-group" aria-label="Values for one serving">
          <div className="food-grouphead">
            <h3 className="food-caption">One serving{reading.servingLabel ? `: ${reading.servingLabel}` : reading.servingGrams ? `: ${formatGrams(reading.servingGrams)} g` : ''}</h3>
            <Button variant="ghost" size="sm" aria-expanded={ctl.editing} onClick={() => ctl.setEditing(!ctl.editing)}>
              {ctl.editing ? 'Done' : 'Correct'}
            </Button>
          </div>
          {ctl.editing ? (
            <div className="food-itemedit__grid">
              <NumberField
                label="Serving size"
                value={reading.servingGrams}
                onChange={(grams) => ctl.correct(correctLabelServing(reading, grams))}
                decimals={1}
                min={0}
                max={LABEL_SERVING_MAX_G}
                suffix="g"
                placeholder="Not printed"
              />
              {LABEL_FIELDS.map(({ key, label, suffix, decimals }) => (
                <NumberField key={key} label={label} value={per[key] ?? null} onChange={(value) => ctl.correct(correctLabelValue(reading, key, value))} decimals={decimals} min={0} suffix={suffix} />
              ))}
            </div>
          ) : (
            <Rows>
              <Row label="Calories" value={`${formatKcal(per.kcal)} kcal`} strong />
              <Row label="Protein" value={`${formatGrams(per.proteinG)} g`} />
              <Row label="Carbs" value={`${formatGrams(per.carbsG)} g`} />
              {per.sugarG !== undefined ? <Row label="Sugar" value={`${formatGrams(per.sugarG)} g`} sub /> : null}
              {per.fiberG !== undefined ? <Row label="Fibre" value={`${formatGrams(per.fiberG)} g`} sub /> : null}
              <Row label="Fat" value={`${formatGrams(per.fatG)} g`} />
              {per.satFatG !== undefined ? <Row label="Saturated fat" value={`${formatGrams(per.satFatG)} g`} sub /> : null}
              {per.sodiumMg !== undefined ? <Row label="Sodium" value={`${formatNumber(Math.round(per.sodiumMg))} mg`} /> : null}
            </Rows>
          )}
        </section>
        <SettingRow title="Servings eaten" description={`Adds ${formatKcal(made.nutrients.kcal)} kcal${made.grams ? `, ${formatGrams(made.grams)} g` : ''}`}>
          <Stepper label="Servings eaten" value={ctl.servings} onChange={ctl.setServings} step={0.5} min={0.5} max={20} decimals={1} />
        </SettingRow>
      </div>
    )
  }

  return (
    <div className="stack">
      {inputs}
      <div className="food-shot">
        <img src={shot.url} alt="The label you photographed" />
        <p className="t-muted">{reading ? 'No values were read from this photo.' : 'The label has not been read yet.'}</p>
      </div>
      {task.error ? <AiErrorBanner error={task.error} onRetry={() => void ctl.read()} onSettings={onSettings} /> : null}
      {reading && !reading.readable ? (
        <Banner title="The label could not be read">Try again with the whole nutrition panel in view and no glare on it, or type the values in by hand.</Banner>
      ) : null}
    </div>
  )
}

export function LabelFooter({ ctl, onAdd, onManual }: { ctl: LabelStart; onAdd: (item: FoodItem) => void; onManual: () => void }) {
  const { photo, task, reading } = ctl
  if (!photo.shot) return null
  if (task.working) {
    return (
      <Button size="lg" block onClick={task.cancel}>
        Cancel
      </Button>
    )
  }
  if (reading && reading.readable) {
    const item = ctl.item()
    return (
      <div className="food-foot__row">
        <Button size="lg" icon={<Camera size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => photo.cameraInput.current?.click()}>
          Retake
        </Button>
        <Button variant="primary" size="lg" disabled={!item} onClick={() => item && onAdd(item)}>
          Add to meal
        </Button>
      </div>
    )
  }
  return (
    <div className="food-foot">
      <Button variant="ember" size="lg" block icon={<Camera size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => photo.cameraInput.current?.click()}>
        Take another photo
      </Button>
      {reading ? (
        <Button size="lg" block icon={<PenLine size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={onManual}>
          Enter the values by hand
        </Button>
      ) : (
        <Button size="lg" block onClick={() => void ctl.read()}>
          Read the label again
        </Button>
      )}
    </div>
  )
}

// ================================================================ barcode

export type BarcodePhase = 'scan' | 'looking' | 'missing' | 'failed'

export interface BarcodeStart {
  phase: BarcodePhase
  code: string
  /** What went wrong with the lookup, in the library's words. */
  message: string
  lookup: (code: string) => Promise<void>
  reset: () => void
  show: (phase: BarcodePhase, code: string, message?: string) => void
}

/** State of the barcode start: scanning, looking the code up, and the two ways that can end without a product. */
export function useBarcodeStart(onFound: (hit: FoodHit) => void): BarcodeStart {
  const [phase, setPhase] = useState<BarcodePhase>('scan')
  const [code, setCode] = useState('')
  const [message, setMessage] = useState('')
  const controller = useRef<AbortController | null>(null)

  useEffect(() => () => controller.current?.abort(), [])

  const lookup = useCallback(
    async (scanned: string) => {
      controller.current?.abort()
      const own = new AbortController()
      controller.current = own
      setCode(scanned)
      setPhase('looking')
      try {
        const hit = await lookupBarcode(scanned, { signal: own.signal })
        if (own.signal.aborted) return
        if (hit) {
          setPhase('scan')
          onFound(hit)
        } else setPhase('missing')
      } catch (e) {
        if (own.signal.aborted || isAbortError(e)) return
        setMessage(e instanceof OffError ? e.message : 'The lookup did not work. Check your connection and try again.')
        setPhase('failed')
      }
    },
    [onFound],
  )

  const reset = useCallback(() => {
    controller.current?.abort()
    setPhase('scan')
    setCode('')
    setMessage('')
  }, [])

  const show = useCallback((nextPhase: BarcodePhase, nextCode: string, nextMessage = '') => {
    setPhase(nextPhase)
    setCode(nextCode)
    setMessage(nextMessage)
  }, [])

  return { phase, code, message, lookup, reset, show }
}

export function BarcodeBody({ ctl, onSearch, onLabel, onManual }: { ctl: BarcodeStart; onSearch: () => void; onLabel: () => void; onManual: () => void }) {
  if (ctl.phase === 'looking') {
    return (
      <div className="stack">
        <div className="food-busy" role="status">
          <Spinner label="Looking up" />
          <div>
            <div className="t-h3">Looking up the product</div>
            <div className="t-small t-muted t-num">Barcode {ctl.code}</div>
          </div>
        </div>
        <Button block onClick={ctl.reset}>
          Cancel
        </Button>
      </div>
    )
  }

  if (ctl.phase === 'failed') {
    return (
      <div className="stack">
        <Banner
          kind="warn"
          title="The product could not be looked up"
          actions={
            <>
              <Button size="sm" onClick={() => void ctl.lookup(ctl.code)}>
                Try again
              </Button>
              <Button size="sm" variant="ghost" onClick={ctl.reset}>
                Scan another
              </Button>
            </>
          }
        >
          {ctl.message}
        </Banner>
        <OtherWays onSearch={onSearch} onLabel={onLabel} onManual={onManual} />
      </div>
    )
  }

  if (ctl.phase === 'missing') {
    return (
      <div className="stack">
        <Banner
          title="This product is not in the database"
          actions={
            <Button size="sm" onClick={ctl.reset}>
              Scan another
            </Button>
          }
        >
          Open Food Facts has no usable nutrition values for barcode <span className="t-num">{ctl.code}</span>. You can still add the food another way.
        </Banner>
        <OtherWays onSearch={onSearch} onLabel={onLabel} onManual={onManual} />
      </div>
    )
  }

  return <BarcodeScanner onDetected={(code) => void ctl.lookup(code)} />
}

function OtherWays({ onSearch, onLabel, onManual }: { onSearch: () => void; onLabel: () => void; onManual: () => void }) {
  return (
    <Rows>
      <ListRow title="Search by name" subtitle="The built-in list and packaged products" leading={<Search size={22} strokeWidth={2.1} aria-hidden="true" />} chevron onClick={onSearch} />
      <ListRow title="Photograph the nutrition label" subtitle="Reads the printed values for you" leading={<ScanLine size={22} strokeWidth={2.1} aria-hidden="true" />} chevron onClick={onLabel} />
      <ListRow title="Enter it by hand" subtitle="Type the name and the numbers" leading={<PenLine size={22} strokeWidth={2.1} aria-hidden="true" />} chevron onClick={onManual} />
    </Rows>
  )
}
