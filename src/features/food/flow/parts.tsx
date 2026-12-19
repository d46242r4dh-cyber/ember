import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { Camera, ChevronLeft, Images, PenLine, ScanBarcode, Search, Star } from 'lucide-react'
import { describeAiError, elapsedText, isAiError, useAiWait, type AiErrorAction, type AiErrorDescription, type AiProgress } from '@/ai'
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
  /** What the request in flight is doing, in a sentence ("Asking gemini-3.8-flash"); '' before its first step. */
  status: string
  /** Whole seconds since the request began; 0 when none runs. */
  seconds: number
  /**
   * Run one request. Resolves with its result, or undefined when it failed
   * (the error is then in `error`) or was cancelled (nothing is reported).
   * Pass `onProgress` on to the AI call so `status` can follow it.
   */
  run: <T>(request: (signal: AbortSignal, onProgress: (progress: AiProgress) => void) => Promise<T>) => Promise<T | undefined>
  /** Abort the request in flight; the provider call really stops. */
  cancel: () => void
  setError: (error: AiErrorDescription | null) => void
  setWorking: (working: boolean) => void
}

/** State for one AI request at a time: working, what it is doing, error, and a Cancel that aborts the call. Aborts on unmount. */
export function useAiTask(): AiTask {
  const controller = useRef<AbortController | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<AiErrorDescription | null>(null)
  const wait = useAiWait()
  const { begin, reset } = wait

  useEffect(() => () => controller.current?.abort(), [])

  const run = useCallback(
    async <T,>(request: (signal: AbortSignal, onProgress: (progress: AiProgress) => void) => Promise<T>): Promise<T | undefined> => {
      controller.current?.abort()
      const own = new AbortController()
      controller.current = own
      const handle = begin()
      setWorking(true)
      setError(null)
      try {
        const result = await request(own.signal, handle.onProgress)
        if (own.signal.aborted) return undefined
        setWorking(false)
        return result
      } catch (e) {
        // Cancel already put the screen back; an aborted request has nothing to report.
        if (own.signal.aborted || (isAiError(e) && e.kind === 'aborted')) return undefined
        setError(describeAiError(e))
        setWorking(false)
        return undefined
      } finally {
        handle.end()
      }
    },
    [begin],
  )

  const cancel = useCallback(() => {
    controller.current?.abort()
    controller.current = null
    reset()
    setWorking(false)
  }, [reset])

  return { working, error, status: wait.status, seconds: wait.seconds, run, cancel, setError, setWorking }
}

/** How long after a request starts a tap on its Cancel counts as the second half of a double tap on the button it replaced. */
export const CANCEL_GRACE_MS = 700

/**
 * Cancel for the request in flight. It appears where the button that started
 * the request was, so for a moment a tap on it is a quick second tap on that
 * button, and is ignored rather than throwing the request away.
 */
export function CancelButton({ task, size, block }: { task: Pick<AiTask, 'cancel'>; size?: 'sm' | 'lg'; block?: boolean }) {
  const [shownAt] = useState(() => Date.now())
  return (
    <Button
      size={size}
      block={block}
      onClick={() => {
        if (Date.now() - shownAt >= CANCEL_GRACE_MS) task.cancel()
      }}
    >
      Cancel
    </Button>
  )
}

/** Two lines' room for the step in words, so a longer sentence never pushes anything down. */
const STATUS_LINES: CSSProperties = {
  height: '2.8em',
  overflow: 'hidden',
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflowWrap: 'anywhere',
}
/** One line's room for the time so far, kept while it is still empty. */
const TIME_LINE: CSSProperties = { height: '1.4em', whiteSpace: 'nowrap' }

/**
 * Under a spinner while a request runs: what it is doing now ("Asking
 * gemini-3.8-flash", "gemini-3.8-flash is busy. Trying gemini-3.6-flash.")
 * and, after five seconds, the time so far. Both keep their room from the
 * start, so nothing moves as they fill in. The time is left to the eye; the
 * steps are read out.
 */
export function AiWaitLines({ status, seconds, muted = true }: { status: string; seconds: number; muted?: boolean }) {
  const tone = muted ? ' t-muted' : ''
  return (
    <>
      <div className={`t-small${tone}`} style={STATUS_LINES}>
        {status || 'Starting'}
      </div>
      <div className={`t-small t-num${tone}`} style={TIME_LINE} aria-hidden="true">
        {elapsedText(seconds)}
      </div>
    </>
  )
}

/**
 * The buttons an AI error offers, in its order, or null when it offers none
 * (so a banner keeps no empty row for them). `onRetry` is left out where the
 * screen has its own Try again; `wait` is the seconds before trying again helps.
 */
export function aiErrorButtons({ error, onRetry, onSettings, wait = 0 }: { error: AiErrorDescription; onRetry?: (() => void) | undefined; onSettings: () => void; wait?: number }): ReactNode {
  const button = (action: AiErrorAction | undefined, first: boolean) => {
    if (!action) return null
    const variant = first ? undefined : 'ghost'
    if (action.kind === 'open-ai-settings') {
      return (
        <Button key={action.kind} size="sm" variant={variant} onClick={onSettings}>
          {action.label}
        </Button>
      )
    }
    if (action.kind === 'reload') {
      return (
        <Button key={action.kind} size="sm" variant={variant} onClick={() => window.location.reload()}>
          {action.label}
        </Button>
      )
    }
    if (!onRetry) return null
    return (
      <Button key={action.kind} size="sm" variant={variant} disabled={wait > 0} onClick={onRetry}>
        {wait > 0 ? `${action.label} in ${wait} s` : action.label}
      </Button>
    )
  }
  const first = button(error.action, true)
  const second = button(error.secondAction, first === null)
  if (!first && !second) return null
  return (
    <>
      {first}
      {second}
    </>
  )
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

/** An AI error shown where it happened, with the actions it suggests. What the person typed or photographed stays put. */
export function AiErrorBanner({ error, onRetry, onSettings }: { error: AiErrorDescription; onRetry?: (() => void) | undefined; onSettings: () => void }) {
  const wait = useCountdown(error.action?.kind === 'retry' ? error.retryAfterSec : undefined)
  return (
    <Banner kind="warn" title={error.title} actions={aiErrorButtons({ error, onRetry, onSettings, wait })}>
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

/** A photo with a calm progress state laid over it while a request runs: what it is doing, and for how long. */
export function BusyPhoto({ url, title, status, seconds }: { url: string; title: string; status: string; seconds: number }) {
  return (
    <div className="food-photo food-photo--busy">
      <img src={url} alt="Your photo" />
      <div className="food-photo__busy" role="status">
        <Spinner label={title} />
        <div style={{ width: '100%' }}>
          <div className="t-h3">{title}</div>
          <AiWaitLines status={status} seconds={seconds} muted={false} />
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
