/**
 * The link to a band: a small Transport interface the client talks to, and its Web Bluetooth
 * implementation. The simulator in sim.ts implements the same interface.
 *
 * Where Web Bluetooth exists: Chrome and Edge on Windows, macOS, Android and ChromeOS. Safari on
 * iPhone and iPad has none of its own: a Safari extension (beacio) adds the standard API to a
 * normal Safari tab on iOS 18 and later, and the Bluefy browser brings its own. Neither reaches
 * a page opened from the Home Screen as a web app, a Private Browsing tab, or another iPhone
 * browser (PROTOCOL.md 6.3).
 */
import type { BandGeneration } from '@/lib/types'
import type { WhoopGeneration } from './constants'
import { GENERATION_PROBE_ORDER, PROFILES, STANDARD, generationFromName, requestDeviceOptions } from './profiles'
import type { CharacteristicRole } from './profiles'
import { patientTimeout } from './timers'

/** What a characteristic is for. The first five are the custom WHOOP service; the rest are standard services. */
export type TransportRole = CharacteristicRole | 'heartRate' | 'batteryLevel' | 'firmwareRevision' | 'modelNumber' | 'hardwareRevision'

export type NotifyHandler = (chunk: Uint8Array) => void

/** Device id of the built-in simulator (sim.ts). */
export const SIM_DEVICE_ID = 'sim-band'

export interface SubscribeOptions {
  /** Stop and start the subscription again: a WHOOP 5.0 leaves subscriptions made before the link was encrypted dead. */
  renew?: boolean
}

/**
 * What went wrong, in a form the client can branch on. 'needs-tap': the browser refused because
 * the step did not come from a tap, or Bluetooth is not switched on for this site; an automatic
 * reconnect stops for the page on it. 'not-owner': another Ember tab has the band, so this page
 * did not write. 'disconnected' includes a NetworkError from stale handles ("Extension
 * reconnecting - please retry"): the link has to be opened again with fresh discovery.
 */
export type TransportErrorCode =
  | 'unsupported'
  | 'cancelled'
  | 'no-device'
  | 'security'
  | 'disconnected'
  | 'busy'
  | 'missing'
  | 'timeout'
  | 'needs-tap'
  | 'not-owner'
  | 'failed'

/** A failed Bluetooth step. `message` is a plain sentence: what was being attempted and what to try. */
export class TransportError extends Error {
  readonly code: TransportErrorCode
  /** What was being attempted, e.g. "sending the first command". */
  readonly attempting: string
  /** The browser's own error text, for the diagnostics log. */
  readonly detail: string

  constructor(code: TransportErrorCode, attempting: string, message: string, detail = '') {
    super(message)
    this.name = 'TransportError'
    this.code = code
    this.attempting = attempting
    this.detail = detail
  }
}

/** The link to one band. Everything the client needs and nothing else. */
export interface Transport {
  /** Stable id of the device on this browser (Web Bluetooth's device.id), used as the database key. */
  readonly id: string
  /** The name the band advertises. Holds the serial number on a WHOOP that was not renamed. */
  readonly name: string
  /** What the device turned out to be. 'unknown' until connect() has looked at its services. */
  readonly generation: BandGeneration
  /** Which framing the device speaks, or null for a plain heart-rate strap. Set by connect(). */
  readonly wire: WhoopGeneration | null
  readonly connected: boolean
  /** Opens the link and finds the services. Rejects with TransportError. */
  connect(): Promise<void>
  /** Closes the link. Safe to call when already closed. */
  disconnect(): Promise<void>
  /** Roles this device offers, after connect(). */
  roles(): TransportRole[]
  /** Writes to a characteristic. Writes are queued: one GATT operation in flight at a time. */
  write(role: TransportRole, bytes: Uint8Array, withResponse: boolean): Promise<void>
  /** Starts notifications; `handler` gets every chunk (at most MTU - 3 bytes each), copied. */
  subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions): Promise<void>
  /** Reads a characteristic once (battery level, firmware string). Null when the device does not offer it. */
  read(role: TransportRole): Promise<Uint8Array | null>
  /** Calls `handler` when the link drops for any reason other than disconnect(). Returns the unsubscribe function. */
  onDisconnect(handler: () => void): () => void
  /**
   * Optional: a check run immediately before each write leaves the queue. When it returns (or
   * resolves) false the write is not made and rejects with code 'not-owner' (another tab took the
   * band while the write waited behind earlier Bluetooth steps). It may return a promise when the
   * answer has to be asked for (the lock manager, after the page was hidden); nothing else is
   * awaited between its answer and the write.
   */
  setWriteGuard?(guard: WriteGuard | null): void
  /** Optional: where the transport notes what the client cannot see (a stale link-lost report it ignored). */
  setNote?(note: ((text: string) => void) | null): void
  /**
   * Optional: calls `handler` when the phone reports that notifications of a characteristic were
   * dropped before the page could read them (beacio's `beacio:overflow` event on iPhone). Returns
   * the unsubscribe function.
   */
  onOverflow?(handler: (role: TransportRole, info: OverflowInfo) => void): () => void
}

/** See Transport.setWriteGuard: true lets the write go, false refuses it. */
export type WriteGuard = () => boolean | Promise<boolean>

/**
 * Asks a write guard: true when there is none. A synchronous answer is returned as it is, so the
 * caller writes in the same turn; a promise resolves false when it rejects.
 */
export function askGuard(guard: WriteGuard | null): boolean | Promise<boolean> {
  if (!guard) return true
  const answer = guard()
  return typeof answer === 'boolean' ? answer : answer.then((ok) => ok === true, () => false)
}

/** What the phone said about notifications it dropped; each count is missing when it was not given. */
export interface OverflowInfo {
  /** Notifications lost (beacio's lostCount). */
  lost?: number
  /** Notifications evicted from the queue (evictedCount). */
  evicted?: number
  /** The size of the queue (queueCapacity). */
  capacity?: number
}

/**
 * Reads the detail of a `beacio:overflow` event. Every field is optional and may be missing or
 * of the wrong type (a page can dispatch such an event itself), so only whole non-negative
 * numbers are taken.
 */
export function overflowInfo(event: Event): OverflowInfo {
  let detail: unknown
  try {
    detail = (event as CustomEvent<unknown>).detail
  } catch {
    detail = undefined
  }
  const count = (key: string): number | undefined => {
    if (typeof detail !== 'object' || detail === null) return undefined
    try {
      const value: unknown = Reflect.get(detail, key)
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
    } catch {
      return undefined
    }
  }
  const info: OverflowInfo = {}
  const lost = count('lostCount')
  const evicted = count('evictedCount')
  const capacity = count('queueCapacity')
  if (lost !== undefined) info.lost = lost
  if (evicted !== undefined) info.evicted = evicted
  if (capacity !== undefined) info.capacity = capacity
  return info
}

/** Thrown instead of writing when this page is not the band's owner (owner.ts). */
export function notOwnerError(attempting: string): TransportError {
  return new TransportError('not-owner', attempting, 'Another Ember tab has the band, so this page sent it nothing.', 'not the owner')
}

// ---------------------------------------------------------------- support detection

export type SupportHint =
  | 'ok'
  /** Safari on an iPhone or iPad without the extension that gives it Bluetooth (not installed, not allowed, or a Private Browsing tab). */
  | 'ios-needs-extension'
  /** Opened from the iPhone Home Screen as a web app: iOS loads no Safari extensions there. */
  | 'ios-home-screen'
  /** Another browser on an iPhone or iPad (Chrome, Firefox, a page inside another app): only Safari can load the extension. */
  | 'ios-other-browser'
  | 'unsupported-browser'
  | 'insecure-context'

interface NavigatorLike {
  bluetooth?: unknown
  userAgent?: string
  platform?: string
  maxTouchPoints?: number
  /** iOS only: true when the page was opened from the Home Screen as a web app. */
  standalone?: boolean
}

/** True when the page runs as an app opened from the Home Screen and not in a browser tab. */
function runsStandalone(nav: NavigatorLike | undefined): boolean {
  if (nav?.standalone === true) return true
  try {
    return typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches
  } catch {
    return false
  }
}

/** Safari itself, as opposed to another iPhone browser or a page shown inside another app. */
function isSafariItself(ua: string): boolean {
  return /Version\/[\d.]+/.test(ua) && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|DuckDuckGo|GSA\//.test(ua)
}

/**
 * Whether this browser can talk to a band, and if not, why. Takes the navigator, the
 * secure-context flag and the opened-from-the-Home-Screen flag as parameters so it can be tested.
 */
export function detectSupport(
  nav: NavigatorLike | undefined = typeof navigator === 'undefined' ? undefined : navigator,
  secure: boolean = typeof isSecureContext === 'undefined' ? true : isSecureContext,
  standalone: boolean = runsStandalone(nav),
): SupportHint {
  if (nav && typeof nav.bluetooth === 'object' && nav.bluetooth !== null) return 'ok'
  const ua = nav?.userAgent ?? ''
  // An iPad on iPadOS 13+ says "Macintosh" and gives itself away by having a touch screen.
  const apple = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav?.maxTouchPoints ?? 0) > 1)
  if (apple && standalone) return 'ios-home-screen'
  // Web Bluetooth, the extension's included, is only exposed to pages served over HTTPS (or localhost).
  if (!secure) return 'insecure-context'
  if (apple) return isSafariItself(ua) ? 'ios-needs-extension' : 'ios-other-browser'
  return 'unsupported-browser'
}

/** One sentence for each support hint, for the screen that offers the connect button. */
export function supportMessage(hint: SupportHint): string {
  switch (hint) {
    case 'ok':
      return 'This browser can connect to a band.'
    case 'ios-needs-extension':
      return 'Safari on an iPhone or iPad needs the free beacio extension before it can use Bluetooth. Install it, allow it for Safari in the Settings app, then reload this page. It does not work in a Private Browsing tab.'
    case 'ios-home-screen':
      return 'The band cannot be reached from the Home Screen app, because iOS loads no Safari extensions there. Open Ember in Safari and connect from there.'
    case 'ios-other-browser':
      return 'On an iPhone or iPad only Safari can reach the band. Open Ember in Safari and connect from there.'
    case 'insecure-context':
      return 'Bluetooth only works when Ember is opened over https. Open the https address of the app and try again.'
    case 'unsupported-browser':
      return 'This browser has no Bluetooth support. Use Chrome or Edge on a computer or an Android phone, or Safari with the free beacio extension on an iPhone.'
  }
}

// ---------------------------------------------------------------- error mapping

const TRY_GENERAL =
  'Try this: quit the official WHOOP app completely (it holds the band), hold the band close to this device, switch Bluetooth off and on, then connect again. If it still fails, put the band on its charger for a minute and retry.'

/** The iPhone extension is there, but Bluetooth was not switched on for this site. */
export const NOT_ENABLED_HERE =
  "Bluetooth is not switched on for this site yet. In Safari, tap the page menu button in the address bar, choose beacio, then Enable Web Bluetooth. On an iPad, use Manage Extensions in the address bar. Then tap Connect again."

const TRY_BOND =
  'The band refused an encrypted connection. Quit the official WHOOP app, then put the band in pairing mode: tap it firmly and repeatedly on the sensor side until its lights flash blue, and connect again. If this device was paired with the band before, open the Bluetooth settings, choose the band, tap "Forget this device", and retry. Chrome on Windows is known not to pair with this band; an Android phone or a Mac is more likely to work.'

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : ''
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) return String((error as { message: unknown }).message)
  return typeof error === 'string' ? error : ''
}

/**
 * Whether Safari's beacio extension is on this page, by its own markers (h-sync-review.md 4.8):
 * 'present', 'installed' (installed but not active on this page) or 'absent'.
 */
export function beacioOnPage(): 'present' | 'installed' | 'absent' {
  const nav = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { beacio?: { __beacio?: unknown } })
  const root = typeof document === 'undefined' ? undefined : (document.documentElement as HTMLElement | null)
  const page = typeof window === 'undefined' ? undefined : (window as Window & { __beacio?: { status?: unknown } })
  if (nav?.beacio?.__beacio === true || root?.dataset.beacioExtension === 'true') return 'present'
  if (page?.__beacio?.status === 'installed' || root?.dataset.beacioInstalled === 'true') return 'installed'
  return 'absent'
}

/**
 * True when the browser refused a Bluetooth step only because it did not come from a tap
 * (SecurityError or NotAllowedError, mapped to 'needs-tap' by mapGattError). Not the iPhone
 * extension being off for this site, or starting too slowly: those have their own sentences.
 */
export function refusedWithoutTap(error: TransportError): boolean {
  return error.code === 'needs-tap' && /^(SecurityError|NotAllowedError):/.test(error.detail) && error.message !== NOT_ENABLED_HERE && !/activation timed out/i.test(error.detail)
}

/**
 * Turns whatever a Web Bluetooth call threw into a TransportError with a plain-language
 * message. `attempting` finishes the sentence "While …", e.g. "sending the first command".
 * The texts of Safari's beacio extension are matched before the generic NotFoundError branch;
 * the raw text always stays in `detail` for the diagnostics log.
 */
export function mapGattError(error: unknown, attempting: string): TransportError {
  if (error instanceof TransportError) return error
  const name = errorName(error)
  const text = errorText(error)
  const detail = `${name || 'Error'}: ${text}`.slice(0, 300)
  const lower = text.toLowerCase()
  const lead = `While ${attempting}, `
  // The iPhone extension is installed but not switched on for this site (or not active at all). It
  // reports that as a NotFoundError whose text mentions the user, which would otherwise read as a
  // cancelled chooser. Only a tap after the person switches it on can help.
  if (/has not enabled web bluetooth|installed but not active/.test(lower)) {
    return new TransportError('needs-tap', attempting, NOT_ENABLED_HERE, detail)
  }
  if (/activation timed out/.test(lower)) {
    return new TransportError('needs-tap', attempting, "Safari's beacio extension did not start in time. Tap Connect again.", detail)
  }
  if (/still starting up/.test(lower)) {
    return new TransportError('busy', attempting, 'The Bluetooth extension is still starting. Wait a moment and try again.', detail)
  }
  if (/content script not available/.test(lower)) {
    return new TransportError('failed', attempting, "Safari's Bluetooth extension is not running on this page. Reload the page and try again.", detail)
  }
  if (/reload this page and try again/.test(lower)) {
    return new TransportError('failed', attempting, 'Reload this page, then tap Connect again.', detail)
  }
  if (name === 'NotFoundError' && /cancel|chooser|user/.test(lower)) {
    return new TransportError('cancelled', attempting, 'No band was chosen. If your band was not in the list, quit the official WHOOP app (it hides the band while it is connected), hold the band close and tap Connect again.', detail)
  }
  if (/authentic|encrypt|insufficient|bond|pairing|not paired/.test(lower) || (name === 'SecurityError' && !/origin|permission|gesture|secure context/.test(lower))) {
    return new TransportError('security', attempting, `${lead}the band asked for pairing and did not get it. ${TRY_BOND}`, detail)
  }
  if (name === 'SecurityError' || name === 'NotAllowedError') {
    return new TransportError('needs-tap', attempting, `${lead}the browser blocked Bluetooth. Tap the Connect button yourself (the browser only allows it from a tap) and allow Bluetooth for this site if asked.`, detail)
  }
  // A NetworkError from a link that is gone, or from handles that went stale when the extension
  // reconnected: the link has to be opened again, with fresh services and subscriptions. beacio
  // raises NetworkError only for those (h-sync-review.md A5, A8); Chrome also raises it for a
  // single failed operation, so elsewhere only the texts that say so count.
  if (name === 'NetworkError' && (/reconnecting|please retry|stale/.test(lower) || beacioOnPage() === 'present')) {
    return new TransportError('disconnected', attempting, `${lead}the link to the band was interrupted. Hold the band close to this device and connect again.`, detail)
  }
  if (/disconnected|not connected|no longer|gatt server is disconnected|out of range/.test(lower)) {
    return new TransportError('disconnected', attempting, `${lead}the connection to the band dropped. ${TRY_GENERAL}`, detail)
  }
  if (name === 'InvalidStateError' || /in progress|already/.test(lower)) {
    return new TransportError('busy', attempting, `${lead}Bluetooth was still busy with the previous step. Wait a few seconds and try again.`, detail)
  }
  if (name === 'NotFoundError' || /no services|not found|no characteristics/.test(lower)) {
    return new TransportError('missing', attempting, `${lead}the band did not offer what Ember was looking for. It may be a model Ember does not know yet; the diagnostics log can be shared to find out.`, detail)
  }
  if (name === 'TimeoutError' || /timed? ?out/.test(lower)) {
    return new TransportError('timeout', attempting, `${lead}the band did not answer in time. ${TRY_GENERAL}`, detail)
  }
  if (name === 'NotSupportedError') {
    return new TransportError('failed', attempting, `${lead}the band or the browser refused the request. ${TRY_GENERAL}`, detail)
  }
  return new TransportError('failed', attempting, `${lead}Bluetooth reported a problem. ${TRY_GENERAL}`, detail)
}

const ROLE_WORDS: Readonly<Record<TransportRole, string>> = {
  commandWrite: 'commands',
  commandResponse: 'replies',
  events: 'events',
  data: 'data',
  diagnostics: 'diagnostics',
  heartRate: 'heart rate',
  batteryLevel: 'battery level',
  firmwareRevision: 'firmware version',
  modelNumber: 'model name',
  hardwareRevision: 'hardware version',
}

/** What a GATT step is called in an error message: "sending a command to the band", "asking the band to send its heart rate". */
export function stepName(step: 'write' | 'subscribe' | 'read', role: TransportRole): string {
  if (step === 'write') return role === 'commandWrite' ? 'sending a command to the band' : `writing the band's ${ROLE_WORDS[role]}`
  if (step === 'subscribe') return `asking the band to send its ${ROLE_WORDS[role]}`
  return `reading the band's ${ROLE_WORDS[role]}`
}

// ---------------------------------------------------------------- Web Bluetooth

function bluetooth(): Bluetooth {
  const api = typeof navigator === 'undefined' ? undefined : navigator.bluetooth
  if (!api) throw new TransportError('unsupported', 'looking for Bluetooth', supportMessage(detectSupport()))
  return api
}

/** requestDevice options: a WHOOP band of either generation (by service or by name), or any standard heart-rate strap. */
export function deviceRequestOptions(): RequestDeviceOptions {
  const base = requestDeviceOptions()
  const filters = 'filters' in base && base.filters ? [...base.filters] : []
  filters.push({ services: [STANDARD.heartRate.serviceUuid] })
  return { filters, optionalServices: base.optionalServices ?? [] }
}

const STANDARD_ROLES: readonly { role: TransportRole; service: string; characteristic: string }[] = [
  { role: 'heartRate', service: STANDARD.heartRate.serviceUuid, characteristic: STANDARD.heartRate.measurementUuid },
  { role: 'batteryLevel', service: STANDARD.battery.serviceUuid, characteristic: STANDARD.battery.levelUuid },
  { role: 'firmwareRevision', service: STANDARD.deviceInformation.serviceUuid, characteristic: STANDARD.deviceInformation.firmwareRevisionUuid },
  { role: 'modelNumber', service: STANDARD.deviceInformation.serviceUuid, characteristic: STANDARD.deviceInformation.modelNumberUuid },
  { role: 'hardwareRevision', service: STANDARD.deviceInformation.serviceUuid, characteristic: STANDARD.deviceInformation.hardwareRevisionUuid },
]

/** How long gatt.connect() may take before it is called a failure. Browsers can hang here when the band is out of range. */
const CONNECT_TIMEOUT_MS = 20_000
/**
 * How long one other GATT step (a write, a read, starting or stopping notifications) may take.
 * On an iPhone a pairing prompt nobody answers can hold a step forever; without a limit the
 * queue, and every step behind it, would wait with it.
 */
export const STEP_TIMEOUT_MS = 20_000

/** Rejects with a 'timeout' TransportError when `promise` has not settled in `ms` (time the page spent suspended is not counted). */
function withTimeout<T>(promise: Promise<T>, ms: number, attempting: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = patientTimeout(
      () => {
        reject(new TransportError('timeout', attempting, `While ${attempting}, the band did not answer in time. ${TRY_GENERAL}`, `no answer in ${Math.round(ms / 1000)} s`))
      },
      ms,
      () => Date.now(),
    )
    promise.then(
      (value) => {
        timer.cancel()
        resolve(value)
      },
      (error: unknown) => {
        timer.cancel()
        reject(error)
      },
    )
  })
}

/** Why a band could or could not be found again without the chooser, for the log and for automatic reconnect. */
export type RememberReason =
  /** Found by its id. */
  | 'id'
  /** Found by its name: the id changed, and exactly one allowed device has the stored name. */
  | 'name'
  /** This browser cannot list the devices it allowed (navigator.bluetooth.getDevices is missing). */
  | 'no-getDevices'
  /** It can, and the list is empty. */
  | 'none-granted'
  /** The list has devices, but not this band. */
  | 'no-match'
  /** getDevices() threw. */
  | 'error'

export interface RememberResult {
  transport: Transport | null
  reason: RememberReason
  /** How many devices getDevices() returned; null when it was not called or failed. */
  granted: number | null
  /** The error name when reason is 'error'. */
  error?: string
}

/** Numbers every WebBluetoothTransport.connect() call. */
let attempts = 0
/**
 * The newest connect() on each device. A page can hold two transports for one device (the
 * chooser returns the same device object again), and one of them giving up must not close the
 * link the other is opening.
 */
const newestAttempt = new WeakMap<BluetoothDevice, number>()

/** A band reached through the browser's Web Bluetooth. Make one with request() (from a tap) or remembered(). */
export class WebBluetoothTransport implements Transport {
  private readonly device: BluetoothDevice
  private readonly characteristics = new Map<TransportRole, BluetoothRemoteGATTCharacteristic>()
  private readonly handlers = new Map<TransportRole, NotifyHandler>()
  /** Characteristic objects that already have the notification listener (a browser may hand out the same object after a reconnect). */
  private readonly hooked = new WeakSet<BluetoothRemoteGATTCharacteristic>()
  private readonly disconnectHandlers = new Set<() => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private detected: BandGeneration = 'unknown'
  private wireGeneration: WhoopGeneration | null = null
  private closing = false
  /** True while gatt.connect() is pending: a failure there rejects it, so a link-lost report then is an earlier link's. */
  private opening = false
  /** This transport's newest connect() (see newestAttempt); disconnect() records it, so a link that opens after it is closed again at once. */
  private attempt = 0
  private closedAttempt = 0
  private writeGuard: WriteGuard | null = null
  private noteFn: ((text: string) => void) | null = null
  private readonly overflowHandlers = new Set<(role: TransportRole, info: OverflowInfo) => void>()

  constructor(device: BluetoothDevice) {
    this.device = device
    device.addEventListener('gattserverdisconnected', () => {
      // A report that arrives while the link is being opened or is up again belongs to an earlier
      // link: beacio delivers it late, when the page runs again (h-sync-review.md A3), and a
      // browser can deliver the report of a disconnect() after the next connect began. Acting on
      // it would end the new link.
      if (this.opening || this.device.gatt?.connected === true) {
        this.noteFn?.('a link-lost report arrived while the link was being opened or was up again; it belongs to an earlier link and is ignored')
        return
      }
      this.characteristics.clear()
      this.queue = Promise.resolve()
      if (this.closing) return
      for (const handler of [...this.disconnectHandlers]) handler()
    })
  }

  /** Opens the browser's device picker. Must be called from a tap. */
  static async request(): Promise<WebBluetoothTransport> {
    const api = bluetooth()
    try {
      return new WebBluetoothTransport(await api.requestDevice(deviceRequestOptions()))
    } catch (error) {
      throw mapGattError(error, 'choosing a band')
    }
  }

  /**
   * A band this browser already allowed, found without the chooser through
   * navigator.bluetooth.getDevices(): by its id, or, when the id changed, by its name if exactly
   * one allowed device carries it (the name holds the serial number). Never throws; the reason
   * says why nothing was found.
   */
  static async remembered(deviceId: string, name?: string): Promise<RememberResult> {
    const api = typeof navigator === 'undefined' ? undefined : navigator.bluetooth
    if (!api || typeof api.getDevices !== 'function') return { transport: null, reason: 'no-getDevices', granted: null }
    let devices: BluetoothDevice[]
    try {
      devices = await api.getDevices()
    } catch (error) {
      return { transport: null, reason: 'error', granted: null, error: errorName(error) || 'Error' }
    }
    if (devices.length === 0) return { transport: null, reason: 'none-granted', granted: 0 }
    const byId = devices.find((device) => device.id === deviceId)
    if (byId) return { transport: new WebBluetoothTransport(byId), reason: 'id', granted: devices.length }
    const byName = name ? devices.filter((device) => device.name === name) : []
    const only = byName.length === 1 ? byName[0] : undefined
    if (only) return { transport: new WebBluetoothTransport(only), reason: 'name', granted: devices.length }
    return { transport: null, reason: 'no-match', granted: devices.length }
  }

  setWriteGuard(guard: WriteGuard | null): void {
    this.writeGuard = guard
  }

  setNote(note: ((text: string) => void) | null): void {
    this.noteFn = note
  }

  onOverflow(handler: (role: TransportRole, info: OverflowInfo) => void): () => void {
    this.overflowHandlers.add(handler)
    return () => {
      this.overflowHandlers.delete(handler)
    }
  }

  get id(): string {
    return this.device.id
  }

  get name(): string {
    return this.device.name ?? 'Band'
  }

  get generation(): BandGeneration {
    return this.detected
  }

  get wire(): WhoopGeneration | null {
    return this.wireGeneration
  }

  get connected(): boolean {
    return this.device.gatt?.connected === true
  }

  /** Runs one GATT operation after every earlier one has settled. */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => undefined)
    return next
  }

  /**
   * Throws once disconnect() was called after this attempt began (Cancel while the link was still
   * opening), and closes a link that opened anyway, unless a newer attempt on the same device
   * (through this object or another one wrapping the same device) wants it.
   */
  private stopIfCancelled(attempt: number): void {
    if (this.closedAttempt < attempt) return
    if (newestAttempt.get(this.device) === attempt) {
      try {
        if (this.device.gatt?.connected) this.device.gatt.disconnect()
      } catch {
        // Already gone.
      }
      this.characteristics.clear()
    }
    throw new TransportError('cancelled', 'connecting to the band', 'The connection attempt was stopped.', 'disconnect() was called while connecting')
  }

  async connect(): Promise<void> {
    const gatt = this.device.gatt
    if (!gatt) throw new TransportError('missing', 'connecting to the band', 'This device cannot be connected to from a browser.')
    attempts += 1
    const attempt = attempts
    this.attempt = attempt
    newestAttempt.set(this.device, attempt)
    this.closing = false
    // Handles from an earlier link fail with NetworkError once the link is back: everything is looked up again.
    this.characteristics.clear()
    let server: BluetoothRemoteGATTServer
    this.opening = true
    try {
      server = await withTimeout(gatt.connect(), CONNECT_TIMEOUT_MS, 'connecting to the band')
    } catch (error) {
      this.stopIfCancelled(attempt)
      throw mapGattError(error, 'connecting to the band')
    } finally {
      this.opening = false
    }
    this.stopIfCancelled(attempt)

    // The service probe decides the generation (PROTOCOL.md 1.4); the name is only a hint.
    this.detected = 'unknown'
    this.wireGeneration = null
    for (const generation of GENERATION_PROBE_ORDER) {
      const profile = PROFILES[generation]
      let service: BluetoothRemoteGATTService
      try {
        service = await this.enqueue(() => server.getPrimaryService(profile.serviceUuid))
      } catch {
        continue
      }
      for (const spec of Object.values(profile.characteristics)) {
        try {
          this.characteristics.set(spec.role, await this.enqueue(() => service.getCharacteristic(spec.uuid)))
        } catch (error) {
          this.stopIfCancelled(attempt)
          if (spec.required) throw mapGattError(error, `looking for the band's ${ROLE_WORDS[spec.role]} channel`)
        }
      }
      this.detected = generation
      this.wireGeneration = generation
      break
    }
    for (const entry of STANDARD_ROLES) {
      try {
        const service = await this.enqueue(() => server.getPrimaryService(entry.service))
        this.characteristics.set(entry.role, await this.enqueue(() => service.getCharacteristic(entry.characteristic)))
      } catch {
        // Optional: a strap without a battery service, or a band that hides it.
      }
    }
    if (this.detected === 'unknown' && this.characteristics.has('heartRate')) this.detected = 'hrs'
    this.stopIfCancelled(attempt)
    if (!this.connected) throw new TransportError('disconnected', 'reading the band\'s services', `While reading the band's services, the connection dropped. ${TRY_GENERAL}`)
    if (this.detected === 'unknown') {
      const hint = generationFromName(this.device.name)
      const which = hint ? ` It is named like a ${PROFILES[hint].label}, but its data service did not appear.` : ''
      throw new TransportError('missing', 'reading the band\'s services', `This device offers neither a WHOOP data service nor a standard heart-rate service, so Ember cannot read it.${which} ${TRY_GENERAL}`)
    }
  }

  async disconnect(): Promise<void> {
    this.closing = true
    // A connect() still under way is stopped too: its link is closed as soon as it opens (stopIfCancelled).
    this.closedAttempt = this.attempt
    try {
      if (this.device.gatt?.connected) this.device.gatt.disconnect()
    } catch {
      // Already gone.
    }
    this.characteristics.clear()
  }

  roles(): TransportRole[] {
    return [...this.characteristics.keys()]
  }

  private characteristic(role: TransportRole, attempting: string): BluetoothRemoteGATTCharacteristic {
    const found = this.characteristics.get(role)
    if (!found) {
      throw new TransportError(this.connected ? 'missing' : 'disconnected', attempting, this.connected ? `While ${attempting}, the band turned out not to offer that channel.` : `While ${attempting}, the band was no longer connected. ${TRY_GENERAL}`)
    }
    return found
  }

  write(role: TransportRole, bytes: Uint8Array, withResponse: boolean): Promise<void> {
    const attempting = stepName('write', role)
    return this.enqueue(async () => {
      // Checked here, as the write leaves the queue: the band may have gone to another tab while
      // it waited. Nothing else is awaited between the guard's answer and the write below.
      const allowed = askGuard(this.writeGuard)
      if (allowed === false || (allowed !== true && !(await allowed))) throw notOwnerError(attempting)
      const characteristic = this.characteristic(role, attempting)
      // A fresh copy: the browser may hold on to the buffer after the call returns.
      const copy = new Uint8Array(bytes).buffer
      try {
        let written: Promise<void>
        if (withResponse && typeof characteristic.writeValueWithResponse === 'function') {
          written = characteristic.writeValueWithResponse(copy)
        } else if (!withResponse && typeof characteristic.writeValueWithoutResponse === 'function') {
          written = characteristic.writeValueWithoutResponse(copy)
        } else {
          // Older implementations only have writeValue, which picks the write type itself.
          written = characteristic.writeValue(copy)
        }
        await withTimeout(written, STEP_TIMEOUT_MS, attempting)
      } catch (error) {
        throw mapGattError(error, attempting)
      }
    })
  }

  subscribe(role: TransportRole, handler: NotifyHandler, options: SubscribeOptions = {}): Promise<void> {
    const attempting = stepName('subscribe', role)
    return this.enqueue(async () => {
      const characteristic = this.characteristic(role, attempting)
      this.handlers.set(role, handler)
      // The listener goes on before startNotifications(), so the first notification cannot be missed.
      // One listener per characteristic object; one that belongs to an earlier link delivers nothing.
      if (!this.hooked.has(characteristic)) {
        this.hooked.add(characteristic)
        characteristic.addEventListener('characteristicvaluechanged', () => {
          if (this.characteristics.get(role) !== characteristic) return
          const view = characteristic.value
          const current = this.handlers.get(role)
          if (!view || !current) return
          // Copied: the browser reuses the DataView's buffer for the next notification.
          current(new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice())
        })
        // beacio (iPhone) queues notifications while the page is busy or suspended and reports
        // the ones it had to drop with this event (h-sync-review.md A4).
        characteristic.addEventListener('beacio:overflow', (event) => {
          if (this.characteristics.get(role) !== characteristic) return
          const info = overflowInfo(event)
          for (const handler of [...this.overflowHandlers]) handler(role, info)
        })
      }
      try {
        if (options.renew) {
          try {
            await withTimeout(characteristic.stopNotifications(), STEP_TIMEOUT_MS, attempting)
          } catch {
            // Not subscribed, or the earlier subscription was refused: starting is what matters.
          }
        }
        await withTimeout(characteristic.startNotifications(), STEP_TIMEOUT_MS, attempting)
      } catch (error) {
        throw mapGattError(error, attempting)
      }
    })
  }

  read(role: TransportRole): Promise<Uint8Array | null> {
    if (!this.characteristics.has(role)) return Promise.resolve(null)
    const attempting = stepName('read', role)
    return this.enqueue(async () => {
      const characteristic = this.characteristic(role, attempting)
      try {
        const view = await withTimeout(characteristic.readValue(), STEP_TIMEOUT_MS, attempting)
        return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice()
      } catch (error) {
        throw mapGattError(error, attempting)
      }
    })
  }

  onDisconnect(handler: () => void): () => void {
    this.disconnectHandlers.add(handler)
    return () => {
      this.disconnectHandlers.delete(handler)
    }
  }
}
