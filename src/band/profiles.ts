/**
 * GATT layout of the two WHOOP band families and of the standard services they also expose.
 * Data only: UUIDs, roles, subscribe order and the options Web Bluetooth needs. No Bluetooth calls.
 * Evidence levels and sources for every row are in PROTOCOL.md, section 1.
 */
import type { WhoopGeneration } from './constants'

/** What a characteristic of the custom service is for. */
export type CharacteristicRole = 'commandWrite' | 'commandResponse' | 'events' | 'data' | 'diagnostics'

export interface CharacteristicSpec {
  role: CharacteristicRole
  /** Full 128-bit UUID, lower case, as Web Bluetooth wants it. */
  uuid: string
  /** 'write' = the host writes frames here; 'notify' = the band sends frames here. */
  access: 'write' | 'notify'
  /** False when a failed subscription must not abort the connection. */
  required: boolean
  /** Packet types usually seen here. Route by packet type, not by characteristic. */
  carries: string
}

export interface BandProfile {
  generation: WhoopGeneration
  /** Name for people. */
  label: string
  /** Full 128-bit UUID of the custom service, lower case. */
  serviceUuid: string
  characteristics: Readonly<Record<CharacteristicRole, CharacteristicSpec>>
  /** Notify characteristics in the order to call startNotifications() on them. */
  subscribeOrder: readonly CharacteristicRole[]
  /**
   * How to write to commandWrite. Every working client writes with response; the first
   * write is also what makes the phone and band encrypt the link (see PROTOCOL.md 6).
   */
  write: 'with-response'
  /** Matches the name a band of this generation advertises when its owner has not renamed it. */
  namePattern: RegExp
  /** Leading characters of the serial number, which is also the tail of the default name. */
  serialPrefixes: readonly string[]
}

const GEN5_BASE = 'fd4b000X-cce1-4033-93ce-002d5875f58a'
const GEN4_BASE = '6108000X-8d6d-82b8-614a-1c8cb0f8dcc6'

function uuidOf(base: string, n: number): string {
  return base.replace('X', String(n))
}

function characteristics(base: string): Readonly<Record<CharacteristicRole, CharacteristicSpec>> {
  return {
    commandWrite: { role: 'commandWrite', uuid: uuidOf(base, 2), access: 'write', required: true, carries: 'COMMAND (35)' },
    commandResponse: {
      role: 'commandResponse',
      uuid: uuidOf(base, 3),
      access: 'notify',
      required: true,
      carries: 'COMMAND_RESPONSE (36)',
    },
    events: { role: 'events', uuid: uuidOf(base, 4), access: 'notify', required: true, carries: 'EVENT (48)' },
    data: {
      role: 'data',
      uuid: uuidOf(base, 5),
      access: 'notify',
      required: true,
      carries: 'REALTIME_DATA (40), HISTORICAL_DATA (47), METADATA (49, 56), CONSOLE_LOGS (50), sometimes EVENT (48)',
    },
    diagnostics: {
      role: 'diagnostics',
      uuid: uuidOf(base, 7),
      access: 'notify',
      required: false,
      carries: 'firmware crash/diagnostic chunks ("memfault"); not decoded by this module',
    },
  }
}

/**
 * The two custom services. The characteristic numbering (…0002 write, …0003 responses,
 * …0004 events, …0005 data, …0007 diagnostics) is the same on both; only the base UUID differs.
 */
export const PROFILES: Readonly<Record<WhoopGeneration, BandProfile>> = {
  whoop5: {
    generation: 'whoop5',
    label: 'WHOOP 5.0 / MG',
    serviceUuid: uuidOf(GEN5_BASE, 1),
    characteristics: characteristics(GEN5_BASE),
    // NOOP subscribes every notify characteristic before its first write and again after the
    // hello write is acknowledged. whoof subscribes data, responses, events (untested on a 5.0).
    subscribeOrder: ['commandResponse', 'events', 'data', 'diagnostics'],
    write: 'with-response',
    namePattern: /^WHOOP 5A[A-Z0-9]+$/i,
    serialPrefixes: ['5AG', '5AM'],
  },
  whoop4: {
    generation: 'whoop4',
    label: 'WHOOP 4.0',
    serviceUuid: uuidOf(GEN4_BASE, 1),
    characteristics: characteristics(GEN4_BASE),
    subscribeOrder: ['commandResponse', 'events', 'data', 'diagnostics'],
    write: 'with-response',
    namePattern: /^WHOOP 4[A-Z][A-Z0-9]+$/i,
    serialPrefixes: ['4A', '4B', '4C'],
  },
}

/** Expands a 16-bit assigned number to the full lower-case Bluetooth base UUID. */
export function standardUuid(short: number): string {
  return `0000${(short & 0xffff).toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`
}

/**
 * Standard services both generations expose. They can be read without the encrypted link the
 * custom service needs, so they are the fallback when the custom service refuses to talk.
 */
export const STANDARD = {
  heartRate: {
    serviceUuid: standardUuid(0x180d),
    /** Notify. Stays silent on a band whose heart-rate broadcast is switched off. Parse with hrs.ts. */
    measurementUuid: standardUuid(0x2a37),
    bodySensorLocationUuid: standardUuid(0x2a38),
  },
  battery: {
    serviceUuid: standardUuid(0x180f),
    /** Read / notify, one byte 0..100. A WHOOP 4.0 may report a constant 100 here. */
    levelUuid: standardUuid(0x2a19),
  },
  deviceInformation: {
    serviceUuid: standardUuid(0x180a),
    modelNumberUuid: standardUuid(0x2a24),
    /** On the Web Bluetooth GATT blocklist: browsers refuse to hand it out. Take the serial from the name or the hello reply. */
    serialNumberUuid: standardUuid(0x2a25),
    firmwareRevisionUuid: standardUuid(0x2a26),
    hardwareRevisionUuid: standardUuid(0x2a27),
    softwareRevisionUuid: standardUuid(0x2a28),
    manufacturerNameUuid: standardUuid(0x2a29),
  },
} as const

/** Prefix of the default advertised name on both generations ("WHOOP " followed by the serial). */
export const NAME_PREFIX = 'WHOOP'

/**
 * Options for navigator.bluetooth.requestDevice(). A band matches when it advertises either
 * custom service or a name starting with "WHOOP" (a renamed band only matches by service).
 * Every service the app may open later has to be listed in optionalServices up front.
 */
export function requestDeviceOptions(): RequestDeviceOptions {
  return {
    filters: [
      { services: [PROFILES.whoop5.serviceUuid] },
      { services: [PROFILES.whoop4.serviceUuid] },
      { namePrefix: NAME_PREFIX },
    ],
    optionalServices: [
      PROFILES.whoop5.serviceUuid,
      PROFILES.whoop4.serviceUuid,
      STANDARD.heartRate.serviceUuid,
      STANDARD.battery.serviceUuid,
      STANDARD.deviceInformation.serviceUuid,
    ],
  }
}

/** Order in which to probe for the custom service after connecting: the first getPrimaryService() that resolves wins. */
export const GENERATION_PROBE_ORDER: readonly WhoopGeneration[] = ['whoop5', 'whoop4']

/**
 * Tells the generation from the service UUIDs a connected band exposes. This is the reliable
 * test. Returns null when neither custom service is present (treat the band as heart-rate only).
 */
export function generationFromServiceUuids(uuids: Iterable<string>): WhoopGeneration | null {
  const seen = new Set<string>()
  for (const uuid of uuids) seen.add(uuid.toLowerCase())
  for (const generation of GENERATION_PROBE_ORDER) if (seen.has(PROFILES[generation].serviceUuid)) return generation
  return null
}

/**
 * Guesses the generation from the advertised name ("WHOOP 5AG…" or "WHOOP 4A…"). Only a hint
 * for the device picker: a renamed band gives null, and the service probe decides.
 */
export function generationFromName(name: string | null | undefined): WhoopGeneration | null {
  if (!name) return null
  const trimmed = name.trim()
  for (const generation of GENERATION_PROBE_ORDER) if (PROFILES[generation].namePattern.test(trimmed)) return generation
  return null
}

/** The serial number inside a default advertised name, or null when the band was renamed. */
export function serialFromName(name: string | null | undefined): string | null {
  if (!name) return null
  const match = /^WHOOP ([0-9][A-Z0-9]{5,})$/i.exec(name.trim())
  return match?.[1]?.toUpperCase() ?? null
}

/**
 * Model from a serial number: 5AG = WHOOP 5.0, 5AM = WHOOP MG, 4… = WHOOP 4.0 (prefixes as
 * observed on real bands by one project each; see PROTOCOL.md 1.4).
 */
export function modelFromSerial(serial: string | null | undefined): 'WHOOP 5.0' | 'WHOOP MG' | 'WHOOP 4.0' | null {
  if (!serial) return null
  const upper = serial.trim().toUpperCase()
  if (upper.startsWith('5AM')) return 'WHOOP MG'
  if (upper.startsWith('5A')) return 'WHOOP 5.0'
  if (upper.startsWith('4')) return 'WHOOP 4.0'
  return null
}

/** Finds which generation and role a characteristic UUID of a custom service belongs to. */
export function characteristicRole(uuid: string): { generation: WhoopGeneration; role: CharacteristicRole } | null {
  const wanted = uuid.toLowerCase()
  for (const generation of GENERATION_PROBE_ORDER) {
    for (const spec of Object.values(PROFILES[generation].characteristics)) {
      if (spec.uuid === wanted) return { generation, role: spec.role }
    }
  }
  return null
}

/** The notify characteristics of a generation in subscribe order. */
export function notifyCharacteristics(generation: WhoopGeneration): CharacteristicSpec[] {
  const profile = PROFILES[generation]
  return profile.subscribeOrder.map((role) => profile.characteristics[role])
}
