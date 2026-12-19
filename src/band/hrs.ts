/**
 * The standard Bluetooth services a WHOOP band exposes next to its own protocol:
 * Heart Rate Measurement (0x2A37) and Battery Level (0x2A19). These work without the encrypted
 * link the custom service needs, which makes them the fallback for live heart rate.
 *
 * Layout from the Bluetooth Heart Rate Service specification 1.0, section 3.1:
 *   byte 0  flags: bit 0 heart rate is u16 (else u8), bits 1-2 sensor contact,
 *                  bit 3 energy expended present, bit 4 R-R intervals present
 *   then    heart rate (1 or 2 bytes), energy expended (u16, kJ) if present,
 *           then zero or more R-R intervals (u16 each, unit 1/1024 s)
 */
import type { BandGeneration, BandSample } from '@/lib/types'
import { MAX_HR_BPM, MAX_RR_MS, MIN_HR_BPM, MIN_RR_MS } from './parse'

/** Unit of the R-R words in a Heart Rate Measurement. The specification says 1/1024 s. */
export type RrUnit = '1/1024s' | 'ms'

export interface HeartRateMeasurement {
  /** Beats per minute after the 25..230 gate; 0 when the band reports none or the value is not believable. */
  hr: number
  /** Heart rate exactly as sent. */
  hrRaw: number
  /** Sensor contact bits: 'unsupported' when the band does not report contact at all. */
  contact: 'detected' | 'not-detected' | 'unsupported'
  /** Energy expended in kilojoules, when the band sends it (0xFFFF = "maximum reached"). */
  energyKj: number | undefined
  /** R-R words exactly as sent. */
  rrRaw: number[]
  /** R-R intervals in whole milliseconds after unit conversion and the 200..2500 ms gate. */
  rr: number[]
  /** How many R-R words were dropped by the gate. */
  rrRejected: number
}

/**
 * Which unit a band uses for R-R words on the STANDARD heart-rate characteristic.
 * WHOOP 5.0 / MG: milliseconds, against the specification. Two projects measured this against
 * wall-clock time (sum of intervals = 0.999 of elapsed time as ms, 0.976 as 1/1024 s) and found
 * the 0x2A37 values identical beat for beat to the band's own history records.
 * Everything else, WHOOP 4.0 included, is taken to follow the specification; no source measured it.
 */
export function hrsRrUnit(generation: BandGeneration): RrUnit {
  return generation === 'whoop5' ? 'ms' : '1/1024s'
}

/**
 * Decodes one Heart Rate Measurement notification. Returns null when the value is too short
 * to hold its own flags and heart rate; never throws and never returns NaN.
 */
export function parseHeartRateMeasurement(value: Uint8Array | DataView, rrUnit: RrUnit = '1/1024s'): HeartRateMeasurement | null {
  const view = value instanceof DataView ? value : new DataView(value.buffer, value.byteOffset, value.byteLength)
  if (view.byteLength < 2) return null
  const flags = view.getUint8(0)
  const wide = (flags & 0x01) !== 0
  let at = 1
  if (view.byteLength < at + (wide ? 2 : 1)) return null
  const hrRaw = wide ? view.getUint16(at, true) : view.getUint8(at)
  at += wide ? 2 : 1
  const contactSupported = (flags & 0x04) !== 0
  const contact = !contactSupported ? 'unsupported' : (flags & 0x02) !== 0 ? 'detected' : 'not-detected'
  let energyKj: number | undefined
  if ((flags & 0x08) !== 0) {
    if (view.byteLength >= at + 2) energyKj = view.getUint16(at, true)
    at += 2
  }
  const rrRaw: number[] = []
  const rr: number[] = []
  let rrRejected = 0
  if ((flags & 0x10) !== 0) {
    for (; at + 2 <= view.byteLength; at += 2) {
      const raw = view.getUint16(at, true)
      rrRaw.push(raw)
      // 1/1024 s to ms: raw * 1000 / 1024 (Heart Rate Service 1.0, 3.1.1.3).
      const ms = rrUnit === 'ms' ? raw : Math.round((raw * 1000) / 1024)
      if (ms >= MIN_RR_MS && ms <= MAX_RR_MS) rr.push(ms)
      else rrRejected += 1
    }
  }
  const hr = hrRaw >= MIN_HR_BPM && hrRaw <= MAX_HR_BPM ? hrRaw : 0
  return { hr, hrRaw, contact, energyKj, rrRaw, rr: hr === 0 ? [] : rr, rrRejected }
}

/**
 * Turns a measurement into the app's BandSample. The standard service carries no timestamp,
 * so the caller passes the time the notification arrived (Unix seconds).
 */
export function heartRateSample(measurement: HeartRateMeasurement, receivedAtUnix: number): BandSample | null {
  if (!Number.isFinite(receivedAtUnix) || receivedAtUnix <= 0) return null
  return { ts: Math.floor(receivedAtUnix), hr: measurement.hr, rr: measurement.rr }
}

/** Decodes a Battery Level (0x2A19) value: one byte, 0..100. Returns null for anything else. */
export function parseBatteryLevel(value: Uint8Array | DataView): number | null {
  const view = value instanceof DataView ? value : new DataView(value.buffer, value.byteOffset, value.byteLength)
  if (view.byteLength < 1) return null
  const level = view.getUint8(0)
  return level <= 100 ? level : null
}

/** Decodes a Device Information string (model, firmware revision, ...): UTF-8, trailing NULs and spaces removed. */
export function parseDeviceInfoString(value: Uint8Array | DataView): string {
  const bytes = value instanceof DataView ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : value
  let end = bytes.length
  while (end > 0 && (bytes[end - 1] === 0 || bytes[end - 1] === 0x20)) end--
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, end))
}
