import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROFILES, STANDARD } from './profiles'
import { NOT_ENABLED_HERE, STEP_TIMEOUT_MS, TransportError, WebBluetoothTransport, beacioOnPage, detectSupport, deviceRequestOptions, mapGattError, overflowInfo, refusedWithoutTap, stepName, supportMessage } from './transport'
import type { OverflowInfo, TransportRole } from './transport'

function domError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

/** Replaces navigator for one test; afterEach puts the real one back. */
function setNavigator(value: unknown): void {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true })
}

afterEach(() => {
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator)
  vi.useRealTimers()
})

describe('detectSupport', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

  it('says ok wherever navigator.bluetooth exists, an iPhone with the extension or Bluefy included', () => {
    expect(detectSupport({ bluetooth: {}, userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile' }, true)).toBe('ok')
    expect(detectSupport({ bluetooth: {}, userAgent: iphone }, true)).toBe('ok')
    expect(detectSupport({ bluetooth: {}, userAgent: iphone, standalone: true }, true)).toBe('ok')
  })

  it('sends Safari on an iPhone or iPad without it to the extension', () => {
    expect(detectSupport({ userAgent: iphone }, true)).toBe('ios-needs-extension')
    expect(detectSupport({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', maxTouchPoints: 5 }, true)).toBe('ios-needs-extension')
  })

  it('knows the Home Screen app, where iOS loads no extensions', () => {
    // A Home Screen web app drops the Safari token from its user agent.
    const homeScreen = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
    expect(detectSupport({ userAgent: homeScreen, standalone: true }, true)).toBe('ios-home-screen')
    expect(detectSupport({ userAgent: iphone }, true, true)).toBe('ios-home-screen')
    expect(detectSupport({ userAgent: iphone, standalone: false }, true, false)).toBe('ios-needs-extension')
  })

  it('sends other iPhone browsers and pages inside other apps to Safari', () => {
    const chrome = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.7339.101 Mobile/15E148 Safari/604.1'
    const firefox = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15'
    const edge = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/140.0.3485.54 Mobile/15E148 Safari/604.1'
    const inApp = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0'
    for (const userAgent of [chrome, firefox, edge, inApp]) expect(detectSupport({ userAgent }, true)).toBe('ios-other-browser')
  })

  it('tells an insecure page from a browser without Bluetooth', () => {
    const firefox = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' }
    expect(detectSupport(firefox, true)).toBe('unsupported-browser')
    expect(detectSupport({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0' }, false)).toBe('insecure-context')
    expect(detectSupport({ userAgent: iphone }, false)).toBe('insecure-context')
    expect(detectSupport({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15', maxTouchPoints: 0 }, true)).toBe('unsupported-browser')
    expect(detectSupport(undefined, true)).toBe('unsupported-browser')
  })

  it('has a sentence for every hint', () => {
    expect(supportMessage('ios-needs-extension')).toMatch(/beacio/)
    expect(supportMessage('ios-home-screen')).toMatch(/Open Ember in Safari/)
    expect(supportMessage('ios-other-browser')).toMatch(/only Safari/)
    expect(supportMessage('insecure-context')).toMatch(/https/)
    expect(supportMessage('unsupported-browser')).toMatch(/Chrome or Edge/)
    expect(supportMessage('ok')).toMatch(/can connect/)
  })
})

describe('mapGattError', () => {
  it('does not mistake the iPhone extension being off for this site for a cancelled chooser', () => {
    const e = mapGattError(domError('NotFoundError', 'User has not enabled Web Bluetooth for this origin.'), 'choosing a band')
    // Only a tap after the person switches it on can help: automatic reconnect stops on this code.
    expect(e.code).toBe('needs-tap')
    expect(e.message).toMatch(/not switched on for this site/)
    expect(e.message).toMatch(/Enable Web Bluetooth/)
    expect(mapGattError(domError('InvalidStateError', 'User has not enabled Web Bluetooth for this origin.'), 'choosing a band').code).toBe('needs-tap')
  })

  it('recognises a cancelled picker and says why the band may be missing from the list', () => {
    const e = mapGattError(domError('NotFoundError', 'User cancelled the requestDevice() chooser.'), 'choosing a band')
    expect(e.code).toBe('cancelled')
    expect(e.message).toMatch(/official WHOOP app/)
  })

  it('names the bonding wall and what to do about it', () => {
    for (const error of [domError('NetworkError', 'GATT operation failed: Insufficient Authentication'), domError('SecurityError', 'GATT operation not permitted.'), domError('NotSupportedError', 'GATT Error: Insufficient Encryption')]) {
      const e = mapGattError(error, stepName('write', 'commandWrite'))
      expect(e.code).toBe('security')
      expect(e.message).toMatch(/^While sending a command to the band, /)
      expect(e.message).toMatch(/pairing mode/)
      expect(e.message).toMatch(/Forget this device/)
      expect(e.message).toMatch(/official WHOOP app/)
    }
  })

  it('maps a dropped link, a busy stack and everything else to a sentence with something to try', () => {
    expect(mapGattError(domError('NetworkError', 'GATT Server is disconnected. Cannot perform GATT operations.'), 'reading').code).toBe('disconnected')
    expect(mapGattError(domError('InvalidStateError', 'GATT operation already in progress.'), 'writing').code).toBe('busy')
    expect(mapGattError(domError('NotFoundError', 'No Services matching UUID found in Device.'), 'reading').code).toBe('missing')
    expect(mapGattError(domError('SecurityError', 'Must be handling a user gesture to show a permission request.'), 'choosing a band').code).toBe('needs-tap')
    expect(mapGattError(domError('NetworkError', 'GATT operation failed for unknown reason.'), 'writing').code).toBe('failed')
    const unknown = mapGattError('boom', stepName('subscribe', 'heartRate'))
    expect(unknown.code).toBe('failed')
    expect(unknown.message).toMatch(/^While asking the band to send its heart rate, /)
    expect(unknown.message).toMatch(/charger/)
    expect(unknown.message).toMatch(/hold the band close/)
    expect(unknown.message).toMatch(/Bluetooth off and on/)
    expect(unknown.detail).toContain('boom')
    const same = new TransportError('timeout', 'x', 'y')
    expect(mapGattError(same, 'z')).toBe(same)
  })

  it('tells a refusal that a tap on Reconnect fixes from the extension being off or slow', () => {
    const refused = (error: Error) => refusedWithoutTap(mapGattError(error, 'connecting to the band'))
    expect(refused(domError('SecurityError', "Failed to execute 'requestDevice' on 'Bluetooth': Must be handling a user gesture to show a permission request."))).toBe(true)
    expect(refused(domError('NotAllowedError', 'The request is not allowed by the user agent.'))).toBe(true)
    // Each of these keeps its own sentence.
    expect(refused(domError('NotAllowedError', 'User has not enabled Web Bluetooth for this origin.'))).toBe(false)
    expect(refused(domError('NotFoundError', 'User has not enabled Web Bluetooth for this origin.'))).toBe(false)
    expect(refused(domError('NotAllowedError', 'Extension activation timed out.'))).toBe(false)
    expect(refused(domError('SecurityError', 'GATT operation not permitted.'))).toBe(false)
    expect(refused(domError('NetworkError', 'Extension reconnecting - please retry'))).toBe(false)
  })
})

describe("Safari's beacio extension", () => {
  it('names what the extension reports, so that a tap or a reload can fix it (h-sync-review.md A8)', () => {
    const cases: [string, string, string, RegExp][] = [
      ['NotFoundError', 'Beacio activation timed out', 'needs-tap', /^Safari's beacio extension did not start in time\. Tap Connect again\.$/],
      ['NotFoundError', 'Reload this page and try again.', 'failed', /^Reload this page, then tap Connect again\.$/],
      ['NotFoundError', 'Beacio is installed but not active. Follow the Beacio setup prompt, then retry.', 'needs-tap', /not switched on for this site/],
      ['NotFoundError', 'Beacio is still starting up in this tab. Wait a moment, then retry.', 'busy', /^The Bluetooth extension is still starting\. Wait a moment and try again\.$/],
      ['NotFoundError', 'Content script not available', 'failed', /not running on this page\. Reload the page/],
      ['NotAllowedError', 'Permission denied.', 'needs-tap', /blocked Bluetooth\. Tap the Connect button yourself/],
      ['NetworkError', 'Extension reconnecting - please retry', 'disconnected', /the link to the band was interrupted/],
    ]
    for (const [name, text, code, message] of cases) {
      const e = mapGattError(domError(name, text), 'connecting to the band')
      expect([text, e.code]).toEqual([text, code])
      expect(e.message).toMatch(message)
      // The raw text stays in the detail, for the log.
      expect(e.detail).toContain(text)
    }
    expect(mapGattError(domError('NotFoundError', 'Beacio is installed but not active.'), 'x').message).toBe(NOT_ENABLED_HERE)
  })

  it('treats every NetworkError as a lost link where the extension is on the page, and only a clear one elsewhere', () => {
    const generic = domError('NetworkError', 'GATT operation failed for unknown reason.')
    expect(beacioOnPage()).toBe('absent')
    expect(mapGattError(generic, 'sending a command to the band').code).toBe('failed')
    setNavigator({ beacio: { __beacio: true } })
    expect(beacioOnPage()).toBe('present')
    const e = mapGattError(generic, 'sending a command to the band')
    expect(e.code).toBe('disconnected')
    expect(e.message).toBe('While sending a command to the band, the link to the band was interrupted. Hold the band close to this device and connect again.')
    // A pairing failure stays a pairing failure.
    expect(mapGattError(domError('NetworkError', 'GATT operation failed: Insufficient Authentication'), 'x').code).toBe('security')
  })
})

describe('deviceRequestOptions', () => {
  it('accepts a WHOOP of either generation or any heart-rate strap, and asks for every service used later', () => {
    const options = deviceRequestOptions() as { filters: BluetoothLEScanFilter[]; optionalServices: string[] }
    const services = options.filters.flatMap((f) => f.services ?? [])
    expect(services).toEqual([PROFILES.whoop5.serviceUuid, PROFILES.whoop4.serviceUuid, STANDARD.heartRate.serviceUuid])
    expect(options.filters.some((f) => f.namePrefix === 'WHOOP')).toBe(true)
    for (const uuid of [PROFILES.whoop5.serviceUuid, PROFILES.whoop4.serviceUuid, STANDARD.heartRate.serviceUuid, STANDARD.battery.serviceUuid, STANDARD.deviceInformation.serviceUuid]) {
      expect(options.optionalServices).toContain(uuid)
    }
  })
})

// ---------------------------------------------------------------- a fake GATT server

class FakeCharacteristic extends EventTarget {
  value: DataView | undefined
  order: string[]
  uuid: string
  started = 0
  stopped = 0
  /** Resolvers of writes that have not been allowed to finish yet. */
  held: (() => void)[] = []
  hold = false

  constructor(uuid: string, order: string[]) {
    super()
    this.uuid = uuid
    this.order = order
  }

  async writeValueWithResponse(data: ArrayBuffer): Promise<void> {
    this.order.push(`write-start:${new Uint8Array(data)[0]}`)
    if (this.hold) await new Promise<void>((resolve) => this.held.push(resolve))
    this.order.push(`write-end:${new Uint8Array(data)[0]}`)
  }

  async startNotifications(): Promise<this> {
    this.started += 1
    this.order.push('start')
    return this
  }

  async stopNotifications(): Promise<this> {
    this.stopped += 1
    return this
  }

  async readValue(): Promise<DataView> {
    return new DataView(Uint8Array.of(87).buffer)
  }

  notify(bytes: Uint8Array): void {
    this.value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.dispatchEvent(new Event('characteristicvaluechanged'))
  }
}

function fakeDevice(services: Record<string, string[]>, name = 'WHOOP 5AG0000001') {
  const order: string[] = []
  const characteristics = new Map<string, FakeCharacteristic>()
  const device = new EventTarget() as EventTarget & { id: string; name: string; gatt: unknown }
  const gatt = {
    connected: false,
    async connect() {
      gatt.connected = true
      return gatt
    },
    disconnect() {
      gatt.connected = false
      device.dispatchEvent(new Event('gattserverdisconnected'))
    },
    async getPrimaryService(uuid: string) {
      const list = services[uuid]
      if (!list) throw domError('NotFoundError', 'No Services matching UUID found in Device.')
      return {
        async getCharacteristic(c: string) {
          if (!list.includes(c)) throw domError('NotFoundError', 'No Characteristics matching UUID found in Service.')
          let found = characteristics.get(c)
          if (!found) {
            found = new FakeCharacteristic(c, order)
            characteristics.set(c, found)
          }
          return found
        },
      }
    },
  }
  device.id = 'dev-1'
  device.name = name
  device.gatt = gatt
  return { device: device as unknown as BluetoothDevice, gatt, characteristics, order }
}

const GEN5 = PROFILES.whoop5
const gen5Services = () => ({
  [GEN5.serviceUuid]: Object.values(GEN5.characteristics).map((c) => c.uuid),
  [STANDARD.heartRate.serviceUuid]: [STANDARD.heartRate.measurementUuid],
  [STANDARD.battery.serviceUuid]: [STANDARD.battery.levelUuid],
})

describe('WebBluetoothTransport', () => {
  it('detects a WHOOP 5.0 from its service and finds the standard services beside it', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    expect(transport.generation).toBe('unknown')
    await transport.connect()
    expect(transport).toMatchObject({ id: 'dev-1', name: 'WHOOP 5AG0000001', generation: 'whoop5', wire: 'whoop5', connected: true })
    expect(transport.roles().sort()).toEqual(['batteryLevel', 'commandResponse', 'commandWrite', 'data', 'diagnostics', 'events', 'heartRate'])
    expect(await transport.read('batteryLevel')).toEqual(Uint8Array.of(87))
    expect(await transport.read('firmwareRevision')).toBeNull()
  })

  it('takes a device with only the heart-rate service for a strap, and refuses one with neither', async () => {
    const strap = new WebBluetoothTransport(fakeDevice({ [STANDARD.heartRate.serviceUuid]: [STANDARD.heartRate.measurementUuid] }, 'Polar H10').device)
    await strap.connect()
    expect(strap).toMatchObject({ generation: 'hrs', wire: null })
    const other = new WebBluetoothTransport(fakeDevice({}, 'WHOOP 5AG0000001').device)
    await expect(other.connect()).rejects.toMatchObject({ code: 'missing', message: expect.stringMatching(/neither a WHOOP data service nor a standard heart-rate service/) })
  })

  it('keeps one write in flight at a time', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    const characteristic = fake.characteristics.get(GEN5.characteristics.commandWrite.uuid)
    if (!characteristic) throw new Error('no write characteristic')
    characteristic.hold = true
    const first = transport.write('commandWrite', Uint8Array.of(1), true)
    const second = transport.write('commandWrite', Uint8Array.of(2), true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fake.order).toEqual(['write-start:1'])
    characteristic.held.shift()?.()
    await first
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fake.order).toEqual(['write-start:1', 'write-end:1', 'write-start:2'])
    characteristic.held.shift()?.()
    await second
    expect(fake.order).toEqual(['write-start:1', 'write-end:1', 'write-start:2', 'write-end:2'])
  })

  it('hands notifications over as copies, and renews a subscription on request', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    const got: Uint8Array[] = []
    await transport.subscribe('data', (chunk) => got.push(chunk))
    const data = fake.characteristics.get(GEN5.characteristics.data.uuid)
    if (!data) throw new Error('no data characteristic')
    const buffer = Uint8Array.of(0, 7, 8, 9)
    data.notify(buffer.subarray(1))
    buffer[1] = 99
    expect(got).toEqual([Uint8Array.of(7, 8, 9)])
    await transport.subscribe('data', (chunk) => got.push(chunk), { renew: true })
    expect(data.started).toBe(2)
    expect(data.stopped).toBe(1)
    data.notify(Uint8Array.of(5))
    // One listener, the newest handler: no notification is delivered twice.
    expect(got).toHaveLength(2)
    await expect(transport.subscribe('modelNumber', () => undefined)).rejects.toMatchObject({ code: 'missing' })
  })

  it('reports a link that drops, but not a disconnect it was asked for', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    let drops = 0
    const stop = transport.onDisconnect(() => {
      drops += 1
    })
    fake.gatt.disconnect()
    expect(drops).toBe(1)
    await expect(transport.write('commandWrite', Uint8Array.of(1), true)).rejects.toMatchObject({ code: 'disconnected' })
    await transport.connect()
    await transport.disconnect()
    expect(drops).toBe(1)
    stop()
  })

  it('ignores a link-lost report that belongs to an earlier link', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    const notes: string[] = []
    transport.setNote((text) => notes.push(text))
    await transport.connect()
    let drops = 0
    transport.onDisconnect(() => {
      drops += 1
    })
    // beacio delivers the report of a drop late, when the page runs again; by then the link may be up again.
    fake.device.dispatchEvent(new Event('gattserverdisconnected'))
    expect(drops).toBe(0)
    expect(transport.roles()).toContain('commandWrite')
    expect(notes).toEqual(['a link-lost report arrived while the link was being opened or was up again; it belongs to an earlier link and is ignored'])
    // Or the link is being opened again right now.
    fake.gatt.connected = false
    let finish: () => void = () => undefined
    const original = fake.gatt.connect
    fake.gatt.connect = () =>
      new Promise((resolve) => {
        finish = () => {
          fake.gatt.connected = true
          resolve(fake.gatt)
        }
      })
    const opening = transport.connect()
    fake.device.dispatchEvent(new Event('gattserverdisconnected'))
    finish()
    await opening
    fake.gatt.connect = original
    expect(drops).toBe(0)
    expect(transport.connected).toBe(true)
    // A real drop is still reported.
    fake.gatt.disconnect()
    expect(drops).toBe(1)
  })

  it('checks the write guard as each write leaves the queue, and writes nothing once it says no', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    const characteristic = fake.characteristics.get(GEN5.characteristics.commandWrite.uuid)
    if (!characteristic) throw new Error('no write characteristic')
    let owner = true
    transport.setWriteGuard(() => owner)
    characteristic.hold = true
    const first = transport.write('commandWrite', Uint8Array.of(1), true)
    const second = transport.write('commandWrite', Uint8Array.of(2), true)
    second.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    // Another tab takes the band while the second write waits behind the first.
    owner = false
    characteristic.held.shift()?.()
    await first
    await expect(second).rejects.toMatchObject({ code: 'not-owner' })
    expect(fake.order).toEqual(['write-start:1', 'write-end:1'])
    transport.setWriteGuard(null)
    characteristic.hold = false
    await transport.write('commandWrite', Uint8Array.of(3), true)
    expect(fake.order.slice(-1)).toEqual(['write-end:3'])
  })

  it('waits for a write guard that has to ask the lock manager first, and writes nothing unless it says yes', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    let answer: (ok: boolean) => void = () => undefined
    transport.setWriteGuard(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve
        }),
    )
    const refused = transport.write('commandWrite', Uint8Array.of(1), true)
    refused.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fake.order).toEqual([])
    answer(false)
    await expect(refused).rejects.toMatchObject({ code: 'not-owner' })
    expect(fake.order).toEqual([])
    transport.setWriteGuard(() => Promise.resolve(true))
    await transport.write('commandWrite', Uint8Array.of(2), true)
    expect(fake.order).toEqual(['write-start:2', 'write-end:2'])
    // A guard that cannot answer counts as no.
    transport.setWriteGuard(() => Promise.reject(new Error('no answer')))
    await expect(transport.write('commandWrite', Uint8Array.of(3), true)).rejects.toMatchObject({ code: 'not-owner' })
    expect(fake.order).toEqual(['write-start:2', 'write-end:2'])
  })

  it('stops a connection attempt that disconnect() came during, and closes the link when it opens', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    const original = fake.gatt.connect
    let finish: () => void = () => undefined
    fake.gatt.connect = () =>
      new Promise((resolve) => {
        finish = () => {
          fake.gatt.connected = true
          resolve(fake.gatt)
        }
      })
    const opening = transport.connect()
    opening.catch(() => undefined)
    // Cancel while the link is still opening: nothing to close yet.
    await transport.disconnect()
    finish()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
    expect(fake.gatt.connected).toBe(false)
    expect(transport.roles()).toEqual([])
    // The next attempt is not affected.
    fake.gatt.connect = original
    await transport.connect()
    expect(transport.connected).toBe(true)
    expect(transport.roles()).toContain('commandWrite')
  })

  it('leaves the link alone when a newer attempt on the same device is opening it', async () => {
    const fake = fakeDevice(gen5Services())
    const older = new WebBluetoothTransport(fake.device)
    const newer = new WebBluetoothTransport(fake.device)
    const pending: (() => void)[] = []
    fake.gatt.connect = () =>
      new Promise((resolve) => {
        pending.push(() => {
          fake.gatt.connected = true
          resolve(fake.gatt)
        })
      })
    const first = older.connect()
    first.catch(() => undefined)
    await older.disconnect()
    const second = newer.connect()
    for (const open of pending.splice(0)) open()
    await expect(first).rejects.toMatchObject({ code: 'cancelled' })
    await second
    expect(fake.gatt.connected).toBe(true)
    expect(newer.connected).toBe(true)
    expect(newer.roles()).toContain('commandWrite')
  })

  it('gives up on a Bluetooth step that never finishes', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    const characteristic = fake.characteristics.get(GEN5.characteristics.commandWrite.uuid)
    if (!characteristic) throw new Error('no write characteristic')
    characteristic.hold = true
    vi.useFakeTimers()
    const write = transport.write('commandWrite', Uint8Array.of(1), true)
    write.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS - 100)
    expect(fake.order).toEqual(['write-start:1'])
    await vi.advanceTimersByTimeAsync(200)
    await expect(write).rejects.toMatchObject({ code: 'timeout', detail: 'no answer in 20 s' })
  })

  it('listens once per characteristic, and not at all to one from an earlier link', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    const got: number[] = []
    await transport.subscribe('data', (chunk) => got.push(chunk[0] ?? -1))
    const before = fake.characteristics.get(GEN5.characteristics.data.uuid)
    if (!before) throw new Error('no data characteristic')
    // The link drops and comes back. This browser hands out the same object again: still one listener.
    fake.gatt.disconnect()
    await transport.connect()
    await transport.subscribe('data', (chunk) => got.push(chunk[0] ?? -1))
    before.notify(Uint8Array.of(1))
    expect(got).toEqual([1])
    // This one hands out new objects: the old object's notifications are an earlier link's and are dropped.
    fake.gatt.disconnect()
    fake.characteristics.clear()
    await transport.connect()
    await transport.subscribe('data', (chunk) => got.push(chunk[0] ?? -1))
    const after = fake.characteristics.get(GEN5.characteristics.data.uuid)
    before.notify(Uint8Array.of(2))
    after?.notify(Uint8Array.of(3))
    expect(got).toEqual([1, 3])
  })
})

describe("beacio's overflow event", () => {
  it('reports dropped notifications of a subscribed characteristic of the current link, with the counts the phone gave', async () => {
    const fake = fakeDevice(gen5Services())
    const transport = new WebBluetoothTransport(fake.device)
    await transport.connect()
    const seen: [TransportRole, OverflowInfo][] = []
    const stop = transport.onOverflow((role, info) => seen.push([role, info]))
    await transport.subscribe('data', () => undefined)
    const data = fake.characteristics.get(GEN5.characteristics.data.uuid)
    if (!data) throw new Error('no data characteristic')
    data.dispatchEvent(new CustomEvent('beacio:overflow', { detail: { lostCount: 3, evictedCount: 3, queueCapacity: 256, seq: 9, timestamp: 1 } }))
    expect(seen).toEqual([['data', { lost: 3, evicted: 3, capacity: 256 }]])
    // One listener per characteristic, also after a renewed subscription.
    await transport.subscribe('data', () => undefined, { renew: true })
    data.dispatchEvent(new CustomEvent('beacio:overflow', { detail: { lostCount: 1 } }))
    expect(seen).toHaveLength(2)
    // A characteristic of an earlier link reports nothing.
    fake.gatt.disconnect()
    fake.characteristics.clear()
    await transport.connect()
    await transport.subscribe('data', () => undefined)
    data.dispatchEvent(new CustomEvent('beacio:overflow', { detail: { lostCount: 5 } }))
    expect(seen).toHaveLength(2)
    stop()
    fake.characteristics.get(GEN5.characteristics.data.uuid)?.dispatchEvent(new CustomEvent('beacio:overflow', { detail: { lostCount: 5 } }))
    expect(seen).toHaveLength(2)
  })

  it('takes only whole non-negative counts from the event', () => {
    expect(overflowInfo(new CustomEvent('beacio:overflow', { detail: { lostCount: 2, queueCapacity: 64 } }))).toEqual({ lost: 2, capacity: 64 })
    expect(overflowInfo(new CustomEvent('beacio:overflow', { detail: { lostCount: -1, evictedCount: 1.5, queueCapacity: '256' } }))).toEqual({})
    expect(overflowInfo(new CustomEvent('beacio:overflow', { detail: 'many' }))).toEqual({})
    expect(overflowInfo(new CustomEvent('beacio:overflow'))).toEqual({})
    expect(overflowInfo(new Event('beacio:overflow'))).toEqual({})
    const hostile = new CustomEvent('beacio:overflow', {
      detail: new Proxy({}, { get: () => { throw new Error('no') } }),
    })
    expect(overflowInfo(hostile)).toEqual({})
  })
})

describe('WebBluetoothTransport.remembered', () => {
  const device = (id: string, name: string) => fakeDeviceWithId(id, name)

  function fakeDeviceWithId(id: string, name: string): BluetoothDevice {
    const fake = fakeDevice(gen5Services(), name)
    Object.assign(fake.device, { id })
    return fake.device
  }

  it('says why a band could not be found without the chooser', async () => {
    setNavigator({})
    expect(await WebBluetoothTransport.remembered('dev-1')).toEqual({ transport: null, reason: 'no-getDevices', granted: null })
    setNavigator({ bluetooth: {} })
    expect(await WebBluetoothTransport.remembered('dev-1')).toMatchObject({ reason: 'no-getDevices' })
    setNavigator({ bluetooth: { getDevices: () => Promise.reject(domError('SecurityError', 'blocked')) } })
    expect(await WebBluetoothTransport.remembered('dev-1')).toEqual({ transport: null, reason: 'error', granted: null, error: 'SecurityError' })
    setNavigator({ bluetooth: { getDevices: async () => [] } })
    expect(await WebBluetoothTransport.remembered('dev-1')).toEqual({ transport: null, reason: 'none-granted', granted: 0 })
    setNavigator({ bluetooth: { getDevices: async () => [device('other', 'Polar H10')] } })
    expect(await WebBluetoothTransport.remembered('dev-1', 'WHOOP 5AG0000001')).toEqual({ transport: null, reason: 'no-match', granted: 1 })
  })

  it('finds the band by its id, or by its name when the id changed and only one device has that name', async () => {
    setNavigator({ bluetooth: { getDevices: async () => [device('other', 'Polar H10'), device('dev-1', 'WHOOP 5AG0000001')] } })
    const byId = await WebBluetoothTransport.remembered('dev-1', 'WHOOP 5AG0000001')
    expect(byId).toMatchObject({ reason: 'id', granted: 2 })
    expect(byId.transport?.id).toBe('dev-1')
    setNavigator({ bluetooth: { getDevices: async () => [device('new-id', 'WHOOP 5AG0000001')] } })
    const byName = await WebBluetoothTransport.remembered('dev-1', 'WHOOP 5AG0000001')
    expect(byName).toMatchObject({ reason: 'name', granted: 1 })
    expect(byName.transport?.id).toBe('new-id')
    // Two devices with that name: which one is the band is not known, so neither is used.
    setNavigator({ bluetooth: { getDevices: async () => [device('a', 'WHOOP 5AG0000001'), device('b', 'WHOOP 5AG0000001')] } })
    expect(await WebBluetoothTransport.remembered('dev-1', 'WHOOP 5AG0000001')).toEqual({ transport: null, reason: 'no-match', granted: 2 })
  })
})
