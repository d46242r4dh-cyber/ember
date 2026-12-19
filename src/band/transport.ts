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

/** What a characteristic is for. The first five are the custom WHOOP service; the rest are standard services. */
export type TransportRole = CharacteristicRole | 'heartRate' | 'batteryLevel' | 'firmwareRevision' | 'modelNumber' | 'hardwareRevision'

export type NotifyHandler = (chunk: Uint8Array) => void

/** Device id of the built-in simulator (sim.ts). */
export const SIM_DEVICE_ID = 'sim-band'

export interface SubscribeOptions {
  /** Stop and start the subscription again: a WHOOP 5.0 leaves subscriptions made before the link was encrypted dead. */
  renew?: boolean
}

/** What went wrong, in a form the client can branch on. */
export type TransportErrorCode =
  | 'unsupported'
  | 'cancelled'
  | 'no-device'
  | 'security'
  | 'disconnected'
  | 'busy'
  | 'missing'
  | 'timeout'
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
 * Turns whatever a Web Bluetooth call threw into a TransportError with a plain-language
 * message. `attempting` finishes the sentence "While …", e.g. "sending the first command".
 */
export function mapGattError(error: unknown, attempting: string): TransportError {
  if (error instanceof TransportError) return error
  const name = errorName(error)
  const text = errorText(error)
  const detail = `${name || 'Error'}: ${text}`.slice(0, 300)
  const lower = text.toLowerCase()
  const lead = `While ${attempting}, `
  // The iPhone extension is installed but was never switched on for this site. It reports that as a
  // NotFoundError whose text mentions the user, which would otherwise read as a cancelled chooser.
  if (/has not enabled web bluetooth/.test(lower)) {
    return new TransportError('failed', attempting, NOT_ENABLED_HERE, detail)
  }
  if (name === 'NotFoundError' && /cancel|chooser|user/.test(lower)) {
    return new TransportError('cancelled', attempting, 'No band was chosen. If your band was not in the list, quit the official WHOOP app (it hides the band while it is connected), hold the band close and tap Connect again.', detail)
  }
  if (/authentic|encrypt|insufficient|bond|pairing|not paired/.test(lower) || (name === 'SecurityError' && !/origin|permission|gesture|secure context/.test(lower))) {
    return new TransportError('security', attempting, `${lead}the band asked for pairing and did not get it. ${TRY_BOND}`, detail)
  }
  if (name === 'SecurityError') {
    return new TransportError('failed', attempting, `${lead}the browser blocked Bluetooth. Tap the Connect button yourself (the browser only allows it from a tap) and allow Bluetooth for this site if asked.`, detail)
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

function withTimeout<T>(promise: Promise<T>, ms: number, attempting: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new TransportError('timeout', attempting, `While ${attempting}, the band did not answer in time. ${TRY_GENERAL}`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** A band reached through the browser's Web Bluetooth. Make one with request() (from a tap) or remembered(). */
export class WebBluetoothTransport implements Transport {
  private readonly device: BluetoothDevice
  private readonly characteristics = new Map<TransportRole, BluetoothRemoteGATTCharacteristic>()
  private readonly handlers = new Map<TransportRole, NotifyHandler>()
  private readonly listening = new Set<TransportRole>()
  private readonly disconnectHandlers = new Set<() => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private detected: BandGeneration = 'unknown'
  private wireGeneration: WhoopGeneration | null = null
  private closing = false

  constructor(device: BluetoothDevice) {
    this.device = device
    device.addEventListener('gattserverdisconnected', () => {
      this.characteristics.clear()
      this.listening.clear()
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
   * A band this browser already has permission for, without the picker. Only possible where
   * navigator.bluetooth.getDevices exists; elsewhere (and when the band is not among them) null.
   */
  static async remembered(deviceId: string): Promise<WebBluetoothTransport | null> {
    const api = typeof navigator === 'undefined' ? undefined : navigator.bluetooth
    if (!api || typeof api.getDevices !== 'function') return null
    try {
      const devices = await api.getDevices()
      const match = devices.find((device) => device.id === deviceId)
      return match ? new WebBluetoothTransport(match) : null
    } catch {
      return null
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

  async connect(): Promise<void> {
    const gatt = this.device.gatt
    if (!gatt) throw new TransportError('missing', 'connecting to the band', 'This device cannot be connected to from a browser.')
    this.closing = false
    this.characteristics.clear()
    this.listening.clear()
    let server: BluetoothRemoteGATTServer
    try {
      server = await withTimeout(gatt.connect(), CONNECT_TIMEOUT_MS, 'connecting to the band')
    } catch (error) {
      throw mapGattError(error, 'connecting to the band')
    }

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
    if (!this.connected) throw new TransportError('disconnected', 'reading the band\'s services', `While reading the band's services, the connection dropped. ${TRY_GENERAL}`)
    if (this.detected === 'unknown') {
      const hint = generationFromName(this.device.name)
      const which = hint ? ` It is named like a ${PROFILES[hint].label}, but its data service did not appear.` : ''
      throw new TransportError('missing', 'reading the band\'s services', `This device offers neither a WHOOP data service nor a standard heart-rate service, so Ember cannot read it.${which} ${TRY_GENERAL}`)
    }
  }

  async disconnect(): Promise<void> {
    this.closing = true
    try {
      if (this.device.gatt?.connected) this.device.gatt.disconnect()
    } catch {
      // Already gone.
    }
    this.characteristics.clear()
    this.listening.clear()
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
      const characteristic = this.characteristic(role, attempting)
      // A fresh copy: the browser may hold on to the buffer after the call returns.
      const copy = new Uint8Array(bytes).buffer
      try {
        if (withResponse && typeof characteristic.writeValueWithResponse === 'function') {
          await characteristic.writeValueWithResponse(copy)
        } else if (!withResponse && typeof characteristic.writeValueWithoutResponse === 'function') {
          await characteristic.writeValueWithoutResponse(copy)
        } else {
          // Older implementations only have writeValue, which picks the write type itself.
          await characteristic.writeValue(copy)
        }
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
      if (!this.listening.has(role)) {
        characteristic.addEventListener('characteristicvaluechanged', () => {
          const view = characteristic.value
          const current = this.handlers.get(role)
          if (!view || !current) return
          // Copied: the browser reuses the DataView's buffer for the next notification.
          current(new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice())
        })
        this.listening.add(role)
      }
      try {
        if (options.renew) {
          try {
            await characteristic.stopNotifications()
          } catch {
            // Not subscribed, or the earlier subscription was refused: starting is what matters.
          }
        }
        await characteristic.startNotifications()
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
        const view = await characteristic.readValue()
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
