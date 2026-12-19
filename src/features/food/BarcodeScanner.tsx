import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Flashlight, FlashlightOff } from 'lucide-react'
import { createDetector, createReadConfirmer, type Detector } from '@/lib/food/barcode'
import { isValidGtin, normalizeBarcode } from '@/lib/food/gtin'
import { Banner, Button, IconButton, Spinner, TextField } from '@/ui'
import './BarcodeScanner.css'

/** Time between detection attempts: a little over four a second, enough to feel instant without cooking the phone. */
const SCAN_INTERVAL_MS = 220
/** Consecutive failed detections before the scanner is declared broken (about four seconds). */
const MAX_DETECT_FAILURES = 18

type CameraState = 'starting' | 'live' | 'denied' | 'no-camera' | 'insecure' | 'busy' | 'failed'

interface Problem {
  title: string
  body: string
  retry: boolean
}

const PROBLEMS: Record<Exclude<CameraState, 'starting' | 'live'>, Problem> = {
  denied: {
    title: 'Camera access is off',
    body:
      'Ember can only scan when it may use the camera. On iPhone open Settings, then Apps, then Safari (on older versions: Settings, then Safari), tap Camera and choose Ask or Allow. Come back here and tap Try again. You can also type the barcode below.',
    retry: true,
  },
  'no-camera': {
    title: 'No camera found',
    body: 'This device has no camera Ember can use. Type the barcode below instead.',
    retry: true,
  },
  insecure: {
    title: 'The camera is not available here',
    body: 'Browsers only allow the camera on secure (https) pages. Open Ember from its https address, or type the barcode below.',
    retry: false,
  },
  busy: {
    title: 'The camera is busy',
    body: 'Another app or tab may be using it. Close that, then tap Try again. You can also type the barcode below.',
    retry: true,
  },
  failed: {
    title: 'The camera stopped',
    body: 'Tap Try again to restart it, or type the barcode below.',
    retry: true,
  },
}

const DETECTOR_PROBLEM =
  'The barcode reader could not be loaded. It needs a file that is not saved on this device yet: go online once and try again, or type the barcode below.'

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string' ? (error as { name: string }).name : ''
}

/** Map a getUserMedia rejection to the state shown to the person. */
function stateForError(error: unknown): Exclude<CameraState, 'starting' | 'live'> {
  const name = errorName(error)
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied'
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return 'no-camera'
  if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError') return 'busy'
  return 'failed'
}

/** The rear camera at about 720p; any camera when the device cannot satisfy that. */
async function openCamera(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    })
  } catch (error) {
    if (errorName(error) !== 'OverconstrainedError') throw error
    return navigator.mediaDevices.getUserMedia({ audio: false, video: true })
  }
}

function stopStream(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop()
}

/**
 * Run detection on the video a few times a second until the returned function
 * is called. Frames are skipped while the page is hidden, the video has no
 * picture yet, or the previous detection is still running.
 */
function startScanning(video: HTMLVideoElement, detector: Detector, onCode: (code: string) => void, onBroken: () => void): () => void {
  const confirmer = createReadConfirmer()
  let stopped = false
  let busy = false
  let lastScan = -Infinity
  let failures = 0

  const scan = async () => {
    if (stopped || busy) return
    if (document.visibilityState !== 'visible' || video.paused || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
    const now = performance.now()
    if (now - lastScan < SCAN_INTERVAL_MS) return
    lastScan = now
    busy = true
    try {
      const codes = await detector.detect(video)
      failures = 0
      if (!stopped) {
        const code = confirmer.push(codes, performance.now())
        if (code !== null) onCode(code)
      }
    } catch {
      failures += 1
      if (failures === MAX_DETECT_FAILURES && !stopped) onBroken()
    } finally {
      busy = false
    }
  }

  // requestVideoFrameCallback fires once per new camera frame and not at all while hidden; a timer is the fallback.
  if (typeof video.requestVideoFrameCallback === 'function') {
    let handle = 0
    const onFrame = () => {
      if (stopped) return
      void scan()
      handle = video.requestVideoFrameCallback(onFrame)
    }
    handle = video.requestVideoFrameCallback(onFrame)
    return () => {
      stopped = true
      video.cancelVideoFrameCallback(handle)
    }
  }
  const timer = window.setInterval(() => void scan(), SCAN_INTERVAL_MS)
  return () => {
    stopped = true
    window.clearInterval(timer)
  }
}

export interface BarcodeScannerProps {
  /** Called with the digits of a barcode: once per confirmed scan, or when a valid number is typed. */
  onDetected: (code: string) => void
  /** Called with a sentence for the person when the camera or the reader cannot be used. */
  onError?: (message: string) => void
}

/**
 * Live barcode scanner for food packaging. Opens the rear camera, looks for
 * EAN and UPC codes a few times a second and reports a number only after
 * reading the same valid one twice running. The camera is released when the
 * component unmounts. A field for typing the number is always shown, so a
 * refused permission or a missing camera is never a dead end.
 */
export function BarcodeScanner({ onDetected, onError }: BarcodeScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const trackRef = useRef<MediaStreamTrack | null>(null)
  const onDetectedRef = useRef(onDetected)
  const onErrorRef = useRef(onError)
  const [attempt, setAttempt] = useState(0)
  const [camera, setCamera] = useState<CameraState>('starting')
  const [readerFailed, setReaderFailed] = useState(false)
  const [torchSupported, setTorchSupported] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const [lastCode, setLastCode] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [typedError, setTypedError] = useState<string | null>(null)

  useEffect(() => {
    onDetectedRef.current = onDetected
    onErrorRef.current = onError
  })

  useEffect(() => {
    const video = videoRef.current
    let cancelled = false
    let stream: MediaStream | null = null
    let stopScanning: (() => void) | null = null

    const fail = (state: Exclude<CameraState, 'starting' | 'live'>) => {
      if (cancelled) return
      setCamera(state)
      onErrorRef.current?.(`${PROBLEMS[state].title}. ${PROBLEMS[state].body}`)
    }

    const start = async () => {
      // getUserMedia only exists on secure pages (https or localhost).
      if (!window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== 'function') {
        fail('insecure')
        return
      }
      try {
        stream = await openCamera()
      } catch (error) {
        fail(stateForError(error))
        return
      }
      if (cancelled || !video) {
        stopStream(stream)
        return
      }
      const track = stream.getVideoTracks()[0] ?? null
      trackRef.current = track
      track?.addEventListener('ended', () => fail('failed'))

      // iOS needs the stream attached before play(), on a muted inline video.
      video.srcObject = stream
      try {
        await video.play()
      } catch {
        // Interrupted or refused: the autoPlay attribute starts it once the stream has data.
      }
      if (cancelled) return
      setCamera('live')
      const capabilities = typeof track?.getCapabilities === 'function' ? (track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean }) : undefined
      setTorchSupported(capabilities?.torch === true)

      let detector: Detector
      try {
        detector = await createDetector()
      } catch {
        if (!cancelled) {
          setReaderFailed(true)
          onErrorRef.current?.(DETECTOR_PROBLEM)
        }
        return
      }
      if (cancelled) return
      stopScanning = startScanning(
        video,
        detector,
        (code) => {
          setLastCode(code)
          if (typeof navigator.vibrate === 'function') navigator.vibrate(40)
          onDetectedRef.current(code)
        },
        () => {
          if (cancelled) return
          setReaderFailed(true)
          onErrorRef.current?.(DETECTOR_PROBLEM)
        },
      )
    }

    // Coming back to the app: iOS pauses the video, and may have ended the camera altogether.
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || cancelled || !video || !stream) return
      if (trackRef.current?.readyState === 'ended') fail('failed')
      else void video.play().catch(() => undefined)
    }
    document.addEventListener('visibilitychange', onVisible)

    void start()

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisible)
      stopScanning?.()
      stopStream(stream)
      trackRef.current = null
      if (video) video.srcObject = null
    }
  }, [attempt])

  const retry = () => {
    setCamera('starting')
    setReaderFailed(false)
    setTorchSupported(false)
    setTorchOn(false)
    setLastCode(null)
    setAttempt((n) => n + 1)
  }

  const toggleTorch = async () => {
    const track = trackRef.current
    if (!track) return
    const next = !torchOn
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] })
      setTorchOn(next)
    } catch {
      setTorchSupported(false)
      setTorchOn(false)
    }
  }

  const submitTyped = (event: FormEvent) => {
    event.preventDefault()
    const code = normalizeBarcode(typed)
    if (code === null) {
      setTypedError('A barcode has 8, 12, 13 or 14 digits. Check the number under the bars.')
      return
    }
    if (!isValidGtin(code)) {
      setTypedError('That number does not add up: one of the digits is probably wrong.')
      return
    }
    setTypedError(null)
    setLastCode(code)
    onDetected(code)
  }

  const showView = camera === 'starting' || camera === 'live'
  const problem = camera === 'starting' || camera === 'live' ? null : PROBLEMS[camera]
  const scanning = camera === 'live' && !readerFailed

  return (
    <div className="scanner">
      <div className={`scanner__view${showView ? '' : ' scanner__view--off'}`}>
        <video ref={videoRef} className="scanner__video" playsInline muted autoPlay disablePictureInPicture aria-label="Camera view for scanning a barcode" />
        {camera === 'live' ? (
          <>
            <svg className="scanner__mask" viewBox="0 0 400 300" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M0 0h400v300H0z M60 90h280a16 16 0 0 1 16 16v88a16 16 0 0 1-16 16H60a16 16 0 0 1-16-16v-88a16 16 0 0 1 16-16z"
              />
            </svg>
            {scanning ? <div className="scanner__line" aria-hidden="true" /> : null}
          </>
        ) : null}
        {camera === 'starting' ? (
          <div className="scanner__wait">
            <Spinner label="Starting the camera" />
            <p className="t-small">Starting the camera. If your phone asks, allow Ember to use it.</p>
          </div>
        ) : null}
        {camera === 'live' && torchSupported ? (
          <IconButton className="scanner__torch" boxed label={torchOn ? 'Turn the light off' : 'Turn the light on'} aria-pressed={torchOn} onClick={() => void toggleTorch()}>
            {torchOn ? <FlashlightOff size={22} aria-hidden="true" /> : <Flashlight size={22} aria-hidden="true" />}
          </IconButton>
        ) : null}
      </div>

      <p className="scanner__hint t-small t-muted" role="status" aria-live="polite">
        {lastCode !== null
          ? `Read ${lastCode}.`
          : scanning
            ? 'Hold the barcode inside the frame, about a hand away, until it reads.'
            : ''}
      </p>

      {problem ? (
        <Banner kind="warn" title={problem.title} actions={problem.retry ? <Button size="sm" onClick={retry}>Try again</Button> : undefined}>
          {problem.body}
        </Banner>
      ) : null}
      {readerFailed && camera === 'live' ? (
        <Banner kind="warn" title="The barcode reader did not load" actions={<Button size="sm" onClick={retry}>Try again</Button>}>
          {DETECTOR_PROBLEM}
        </Banner>
      ) : null}

      <form className="scanner__manual" onSubmit={submitTyped} noValidate>
        <TextField
          label="Type the barcode instead"
          value={typed}
          onChange={(value) => {
            setTyped(value)
            setTypedError(null)
          }}
          error={typedError}
          hint="The digits printed under the bars."
          inputMode="numeric"
          enterKeyHint="search"
          maxLength={24}
        />
        <Button type="submit" variant="primary" block disabled={typed.trim() === ''}>
          Look up this number
        </Button>
      </form>
    </div>
  )
}
