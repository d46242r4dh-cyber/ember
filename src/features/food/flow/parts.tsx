import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Camera, ChevronLeft, Images, PenLine, ScanBarcode, Search, Star } from 'lucide-react'
import { describeAiError, isAiError, type AiErrorDescription } from '@/ai'
import type { MealMode } from '@/app/capture'
import { prepareImage, type PreparedImage } from '@/lib/images'
import type { Nutrients } from '@/lib/types'
import { formatGrams, formatKcal } from '@/lib/units'
import { Banner, Button, Figure, IconButton, ListRow, Rows, Spinner, Stat, Stats } from '@/ui'

// ---------------------------------------------------------------- sheet title

/** The sheet's title, with a back arrow when the step was opened from another step. */
export function FlowTitle({ text, onBack }: { text: string; onBack?: (() => void) | undefined }) {
  return (
    <span className="food-title">
      {onBack ? (
        <IconButton className="food-title__back" label="Back" onClick={onBack}>
          <ChevronLeft size={26} strokeWidth={2.4} aria-hidden="true" />
        </IconButton>
      ) : null}
      <span className="food-title__text">{text}</span>
    </span>
  )
}

// ---------------------------------------------------------------- AI requests

export interface AiTask {
  working: boolean
  error: AiErrorDescription | null
  /**
   * Run one request. Resolves with its result, or undefined when it failed
   * (the error is then in `error`) or was cancelled (nothing is reported).
   */
  run: <T>(request: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>
  /** Abort the request in flight; the provider call really stops. */
  cancel: () => void
  setError: (error: AiErrorDescription | null) => void
  setWorking: (working: boolean) => void
}

/** State for one AI request at a time: working, error, and a Cancel that aborts the call. Aborts on unmount. */
export function useAiTask(): AiTask {
  const controller = useRef<AbortController | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<AiErrorDescription | null>(null)

  useEffect(() => () => controller.current?.abort(), [])

  const run = useCallback(async <T,>(request: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    controller.current?.abort()
    const own = new AbortController()
    controller.current = own
    setWorking(true)
    setError(null)
    try {
      const result = await request(own.signal)
      if (own.signal.aborted) return undefined
      setWorking(false)
      return result
    } catch (e) {
      // Cancel already put the screen back; an aborted request has nothing to report.
      if (own.signal.aborted || (isAiError(e) && e.kind === 'aborted')) return undefined
      setError(describeAiError(e))
      setWorking(false)
      return undefined
    }
  }, [])

  const cancel = useCallback(() => {
    controller.current?.abort()
    controller.current = null
    setWorking(false)
  }, [])

  return { working, error, run, cancel, setError, setWorking }
}

/** Seconds left of a wait that started when `seconds` was last set; 0 when there is nothing to wait for. */
function useCountdown(seconds: number | undefined): number {
  const [left, setLeft] = useState(0)
  useEffect(() => {
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
      setLeft(0)
      return
    }
    const until = Date.now() + seconds * 1000
    const tick = () => setLeft(Math.max(0, Math.ceil((until - Date.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [seconds])
  return left
}

/** An AI error shown where it happened, with the one action it suggests. What the person typed or photographed stays put. */
export function AiErrorBanner({ error, onRetry, onSettings }: { error: AiErrorDescription; onRetry?: (() => void) | undefined; onSettings: () => void }) {
  const wait = useCountdown(error.action?.kind === 'retry' ? error.retryAfterSec : undefined)
  let actions: ReactNode
  if (error.action?.kind === 'open-ai-settings') {
    actions = (
      <Button size="sm" onClick={onSettings}>
        {error.action.label}
      </Button>
    )
  } else if (error.action?.kind === 'retry' && onRetry) {
    actions = (
      <Button size="sm" disabled={wait > 0} onClick={onRetry}>
        {wait > 0 ? `${error.action.label} in ${wait} s` : error.action.label}
      </Button>
    )
  }
  return (
    <Banner kind="warn" title={error.title} actions={actions}>
      {error.body}
    </Banner>
  )
}

// ---------------------------------------------------------------- photos

export interface Shot {
  image: PreparedImage
  /** Object URL for showing the picture; revoked when the shot is replaced or the flow closes. */
  url: string
}

export interface ShotState {
  shot: Shot | null
  preparing: boolean
  /** Why the last file could not be used, in a sentence. */
  problem: string | null
  /** Downsize a picked file and keep it. Resolves with the shot, or null when the file is not a usable image. */
  pick: (file: File | undefined) => Promise<Shot | null>
  set: (image: PreparedImage | null) => Shot | null
  cameraInput: RefObject<HTMLInputElement | null>
  libraryInput: RefObject<HTMLInputElement | null>
}

/** One picked photo: downsized with prepareImage, kept in memory, shown through an object URL. */
export function useShot(): ShotState {
  const [shot, setShot] = useState<Shot | null>(null)
  const [preparing, setPreparing] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const current = useRef<Shot | null>(null)
  const cameraInput = useRef<HTMLInputElement | null>(null)
  const libraryInput = useRef<HTMLInputElement | null>(null)

  const set = useCallback((image: PreparedImage | null): Shot | null => {
    if (current.current) URL.revokeObjectURL(current.current.url)
    const next = image ? { image, url: URL.createObjectURL(image.blob) } : null
    current.current = next
    setShot(next)
    return next
  }, [])

  useEffect(
    () => () => {
      if (current.current) URL.revokeObjectURL(current.current.url)
    },
    [],
  )

  const pick = useCallback(
    async (file: File | undefined): Promise<Shot | null> => {
      if (!file) return null
      setPreparing(true)
      setProblem(null)
      try {
        return set(await prepareImage(file))
      } catch {
        setProblem('That file could not be read as a photo. Try another one.')
        return null
      } finally {
        setPreparing(false)
      }
    },
    [set],
  )

  return { shot, preparing, problem, pick, set, cameraInput, libraryInput }
}

/**
 * The two plain file inputs behind "Take a photo" and "Choose from library".
 * A file input works everywhere on iOS, including installed web apps;
 * capture="environment" opens the rear camera, and leaving it out opens the library.
 */
export function PhotoInputs({ state, onPicked }: { state: ShotState; onPicked?: ((shot: Shot) => void) | undefined }) {
  const handle = async (input: HTMLInputElement) => {
    const file = input.files?.[0]
    input.value = ''
    const shot = await state.pick(file)
    if (shot) onPicked?.(shot)
  }
  return (
    <>
      <input ref={state.cameraInput} className="visually-hidden" type="file" accept="image/*" capture="environment" tabIndex={-1} aria-hidden="true" onChange={(e) => void handle(e.currentTarget)} />
      <input ref={state.libraryInput} className="visually-hidden" type="file" accept="image/*" tabIndex={-1} aria-hidden="true" onChange={(e) => void handle(e.currentTarget)} />
    </>
  )
}

/** The two large choices that start a photo step, set at the bottom of the sheet where the thumb is. */
export function PhotoChoices({ state }: { state: ShotState }) {
  return (
    <div className="food-choices">
      <button type="button" className="food-choice food-choice--ember" onClick={() => state.cameraInput.current?.click()}>
        <Camera className="food-choice__icon" size={24} strokeWidth={2.2} aria-hidden="true" />
        <span className="food-choice__title">Take a photo</span>
        <span className="food-choice__sub">Opens the camera</span>
      </button>
      <button type="button" className="food-choice" onClick={() => state.libraryInput.current?.click()}>
        <Images className="food-choice__icon" size={24} strokeWidth={2.2} aria-hidden="true" />
        <span className="food-choice__title">Choose from library</span>
        <span className="food-choice__sub">A photo you already took</span>
      </button>
    </div>
  )
}

/** A photo with a calm progress state laid over it while a request runs. */
export function BusyPhoto({ url, title, note }: { url: string; title: string; note: string }) {
  return (
    <div className="food-photo food-photo--busy">
      <img src={url} alt="Your photo" />
      <div className="food-photo__busy" role="status">
        <Spinner label={title} />
        <div>
          <div className="t-h3">{title}</div>
          <div className="t-small">{note}</div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- no key

const KEYLESS: readonly { mode: MealMode; title: string; subtitle: string; icon: typeof Search }[] = [
  { mode: 'search', title: 'Search foods', subtitle: 'The built-in list and packaged products', icon: Search },
  { mode: 'barcode', title: 'Scan a barcode', subtitle: 'Packaged food, exact label values', icon: ScanBarcode },
  { mode: 'saved', title: 'Saved meals', subtitle: 'Something you eat often', icon: Star },
  { mode: 'manual', title: 'Enter it by hand', subtitle: 'Type the name and the numbers', icon: PenLine },
]

/** Shown in place of the photo, describe and label starts while no AI key is set: why, how long it takes, and what works without one. */
export function NoKeyBody({ what, onPick }: { what: string; onPick: (mode: MealMode) => void }) {
  return (
    <div className="stack">
      <Banner kind="ember" title={`${what} needs a free AI key`}>
        The estimate is made by an AI service that you connect with your own free key. Setting one up takes about two minutes, and you only do it once.
      </Banner>
      <section className="food-group" aria-label="Ways to log without a key">
        <h3 className="food-caption">These work without a key</h3>
        <Rows>
          {KEYLESS.map(({ mode, title, subtitle, icon: Icon }) => (
            <ListRow key={mode} title={title} subtitle={subtitle} leading={<Icon size={22} strokeWidth={2.1} aria-hidden="true" />} chevron onClick={() => onPick(mode)} />
          ))}
        </Rows>
      </section>
    </div>
  )
}

// ---------------------------------------------------------------- numbers

/** Calories set large with the three macros under them. */
export function NutrientFigure({ label, nutrients, note }: { label: string; nutrients: Nutrients; note?: ReactNode }) {
  return (
    <div className="food-totals">
      <Figure label={label} value={formatKcal(nutrients.kcal)} unit="kcal" size="lg" note={note} />
      <Stats>
        <Stat label="Protein" value={formatGrams(nutrients.proteinG)} unit="g" />
        <Stat label="Carbs" value={formatGrams(nutrients.carbsG)} unit="g" />
        <Stat label="Fat" value={formatGrams(nutrients.fatG)} unit="g" />
      </Stats>
    </div>
  )
}
