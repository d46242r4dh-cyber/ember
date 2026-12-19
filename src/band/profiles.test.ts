import { describe, expect, it } from 'vitest'
import {
  GENERATION_PROBE_ORDER,
  PROFILES,
  STANDARD,
  characteristicRole,
  generationFromName,
  generationFromServiceUuids,
  modelFromSerial,
  notifyCharacteristics,
  requestDeviceOptions,
  serialFromName,
  standardUuid,
} from './profiles'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('profiles', () => {
  it('names the two custom services', () => {
    expect(PROFILES.whoop5.serviceUuid).toBe('fd4b0001-cce1-4033-93ce-002d5875f58a')
    expect(PROFILES.whoop4.serviceUuid).toBe('61080001-8d6d-82b8-614a-1c8cb0f8dcc6')
  })

  it('gives every characteristic a role and a full lower-case UUID', () => {
    expect(PROFILES.whoop5.characteristics.commandWrite.uuid).toBe('fd4b0002-cce1-4033-93ce-002d5875f58a')
    expect(PROFILES.whoop5.characteristics.commandResponse.uuid).toBe('fd4b0003-cce1-4033-93ce-002d5875f58a')
    expect(PROFILES.whoop5.characteristics.events.uuid).toBe('fd4b0004-cce1-4033-93ce-002d5875f58a')
    expect(PROFILES.whoop5.characteristics.data.uuid).toBe('fd4b0005-cce1-4033-93ce-002d5875f58a')
    expect(PROFILES.whoop5.characteristics.diagnostics.uuid).toBe('fd4b0007-cce1-4033-93ce-002d5875f58a')
    expect(PROFILES.whoop4.characteristics.commandWrite.uuid).toBe('61080002-8d6d-82b8-614a-1c8cb0f8dcc6')
    expect(PROFILES.whoop4.characteristics.data.uuid).toBe('61080005-8d6d-82b8-614a-1c8cb0f8dcc6')
    for (const profile of Object.values(PROFILES)) {
      expect(profile.serviceUuid).toMatch(UUID)
      for (const [role, spec] of Object.entries(profile.characteristics)) {
        expect(spec.role).toBe(role)
        expect(spec.uuid).toMatch(UUID)
        expect(spec.access).toBe(role === 'commandWrite' ? 'write' : 'notify')
      }
    }
  })

  it('subscribes to responses, events, data and diagnostics in that order, never to the write characteristic', () => {
    for (const generation of GENERATION_PROBE_ORDER) {
      const order = notifyCharacteristics(generation)
      expect(order.map((c) => c.role)).toEqual(['commandResponse', 'events', 'data', 'diagnostics'])
      expect(order.every((c) => c.access === 'notify')).toBe(true)
      expect(order.filter((c) => !c.required).map((c) => c.role)).toEqual(['diagnostics'])
      expect(PROFILES[generation].write).toBe('with-response')
    }
  })

  it('expands standard 16-bit numbers to full UUIDs', () => {
    expect(standardUuid(0x180d)).toBe('0000180d-0000-1000-8000-00805f9b34fb')
    expect(STANDARD.heartRate.measurementUuid).toBe('00002a37-0000-1000-8000-00805f9b34fb')
    expect(STANDARD.battery.serviceUuid).toBe('0000180f-0000-1000-8000-00805f9b34fb')
    expect(STANDARD.battery.levelUuid).toBe('00002a19-0000-1000-8000-00805f9b34fb')
    expect(STANDARD.deviceInformation.serviceUuid).toBe('0000180a-0000-1000-8000-00805f9b34fb')
  })

  it('builds requestDevice options with every service the app may open', () => {
    const options = requestDeviceOptions()
    if (!('filters' in options) || !options.filters) throw new Error('expected filters')
    expect(options.filters).toEqual([
      { services: ['fd4b0001-cce1-4033-93ce-002d5875f58a'] },
      { services: ['61080001-8d6d-82b8-614a-1c8cb0f8dcc6'] },
      { namePrefix: 'WHOOP' },
    ])
    expect(options.optionalServices).toEqual([
      'fd4b0001-cce1-4033-93ce-002d5875f58a',
      '61080001-8d6d-82b8-614a-1c8cb0f8dcc6',
      '0000180d-0000-1000-8000-00805f9b34fb',
      '0000180f-0000-1000-8000-00805f9b34fb',
      '0000180a-0000-1000-8000-00805f9b34fb',
    ])
    for (const service of options.optionalServices ?? []) expect(service).toMatch(UUID)
  })

  it('tells the generations apart by service, WHOOP 5.0 first', () => {
    expect(GENERATION_PROBE_ORDER).toEqual(['whoop5', 'whoop4'])
    expect(generationFromServiceUuids(['0000180d-0000-1000-8000-00805f9b34fb', 'FD4B0001-CCE1-4033-93CE-002D5875F58A'])).toBe('whoop5')
    expect(generationFromServiceUuids(['61080001-8d6d-82b8-614a-1c8cb0f8dcc6'])).toBe('whoop4')
    expect(generationFromServiceUuids(['0000180d-0000-1000-8000-00805f9b34fb'])).toBeNull()
    expect(generationFromServiceUuids([])).toBeNull()
  })

  it('guesses the generation and model from a default name, and gives up on a renamed band', () => {
    expect(generationFromName('WHOOP 5AG0000001')).toBe('whoop5')
    expect(generationFromName('WHOOP 5AM0000001')).toBe('whoop5')
    expect(generationFromName(' WHOOP 4C0000001 ')).toBe('whoop4')
    expect(generationFromName('WHOOP 4A0000001')).toBe('whoop4')
    expect(generationFromName("Someone's WHOOP")).toBeNull()
    expect(generationFromName('')).toBeNull()
    expect(generationFromName(undefined)).toBeNull()
    expect(serialFromName('WHOOP 5AG0000001')).toBe('5AG0000001')
    expect(serialFromName("Someone's WHOOP")).toBeNull()
    expect(modelFromSerial('5AG0000001')).toBe('WHOOP 5.0')
    expect(modelFromSerial('5am0000001')).toBe('WHOOP MG')
    expect(modelFromSerial('4C0000001')).toBe('WHOOP 4.0')
    expect(modelFromSerial('XYZ')).toBeNull()
    expect(modelFromSerial(null)).toBeNull()
  })

  it('maps a characteristic UUID back to its generation and role', () => {
    expect(characteristicRole('FD4B0005-CCE1-4033-93CE-002D5875F58A')).toEqual({ generation: 'whoop5', role: 'data' })
    expect(characteristicRole('61080003-8d6d-82b8-614a-1c8cb0f8dcc6')).toEqual({ generation: 'whoop4', role: 'commandResponse' })
    expect(characteristicRole('00002a37-0000-1000-8000-00805f9b34fb')).toBeNull()
  })
})
