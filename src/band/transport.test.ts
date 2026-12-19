import { describe, expect, it } from 'vitest'
import { PROFILES, STANDARD } from './profiles'
import { TransportError, WebBluetoothTransport, detectSupport, deviceRequestOptions, mapGattError, stepName, supportMessage } from './transport'

function domError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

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
    expect(e.code).toBe('failed')
    expect(e.message).toMatch(/not switched on for this site/)
    expect(e.message).toMatch(/Enable Web Bluetooth/)
    expect(mapGattError(domError('InvalidStateError', 'User has not enabled Web Bluetooth for this origin.'), 'choosing a band').code).toBe('failed')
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
    expect(mapGattError(domError('SecurityError', 'Must be handling a user gesture to show a permission request.'), 'choosing a band').code).toBe('failed')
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
})
