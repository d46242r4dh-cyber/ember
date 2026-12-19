/**
 * Optional checks against the full research vector files, which hold frames captured from real
 * bands by projects whose licences do not allow copying them into this repository.
 * Skipped unless EMBER_BAND_VECTORS points at a directory holding whoop5-vectors.json and
 * whoop4-vectors.json. The committed tests (testdata/*.json) do not depend on this file.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bytesToHex, hexToBytes } from './bytes'
import { crc16Modbus, crc32 } from './crc'
import { Deframer, decodeFrame } from './framing'
import { parseFrame } from './parse'
import type { Parsed } from './parse'

const dir = process.env.EMBER_BAND_VECTORS

interface Vector5 {
  hex: string
  direction: string
  description: string
  decoded?: Record<string, unknown>
}
interface File5 {
  frames: Vector5[]
  crc_checks: { algorithm: string; input_hex?: string; input_ascii?: string; expected_hex: string }[]
  reassembly: { name: string; notifications_hex: string[]; expected_frames_hex: string[]; expected_resyncs: number }[]
}
interface File4 {
  frames: { hex: string; direction: string; description: string; source: string; decoded?: Record<string, unknown> }[]
}

function load<T>(name: string): T {
  return JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')) as T
}

describe.skipIf(!dir)('research vectors (external, not committed)', () => {
  it('every WHOOP 5.0 frame passes the envelope checks', () => {
    const file = load<File5>('whoop5-vectors.json')
    expect(file.frames.length).toBeGreaterThan(50)
    for (const v of file.frames) {
      const r = decodeFrame('whoop5', hexToBytes(v.hex))
      expect(r.ok, `${v.description}: ${r.ok ? '' : r.reason}`).toBe(true)
    }
  })

  it('WHOOP 5.0 checksum cases', () => {
    const file = load<File5>('whoop5-vectors.json')
    for (const c of file.crc_checks) {
      const input = c.input_hex !== undefined ? hexToBytes(c.input_hex) : new TextEncoder().encode(c.input_ascii ?? '')
      const got = c.algorithm === 'crc16_modbus' ? crc16Modbus(input) : crc32(input)
      expect(got, c.algorithm).toBe(Number.parseInt(c.expected_hex, 16))
    }
  })

  it('WHOOP 5.0 reassembly cases', () => {
    const file = load<File5>('whoop5-vectors.json')
    for (const c of file.reassembly) {
      const d = new Deframer('whoop5')
      const got: string[] = []
      for (const n of c.notifications_hex) for (const f of d.push(hexToBytes(n)).frames) got.push(bytesToHex(f.bytes))
      expect(got, c.name).toEqual(c.expected_frames_hex)
      expect(d.stats.resyncs, c.name).toBe(c.expected_resyncs)
    }
  })

  it('every WHOOP 4.0 frame passes the envelope checks', () => {
    const file = load<File4>('whoop4-vectors.json')
    const bad: string[] = []
    for (const v of file.frames) {
      const r = decodeFrame('whoop4', hexToBytes(v.hex))
      if (!r.ok) bad.push(`${v.source} | ${v.description.slice(0, 80)} | ${r.reason}`)
    }
    expect(bad).toEqual([])
  })

  const num = (d: Record<string, unknown>, key: string): number | undefined =>
    typeof d[key] === 'number' ? (d[key] as number) : undefined

  function parsed(generation: 'whoop4' | 'whoop5', hex: string): Parsed {
    const r = decodeFrame(generation, hexToBytes(hex))
    if (!r.ok) throw new Error(r.reason)
    return parseFrame(r.frame)
  }

  it('WHOOP 5.0 decoded fields match the research decoders', () => {
    const file = load<File5>('whoop5-vectors.json')
    let checked = 0
    for (const v of file.frames) {
      const d = v.decoded ?? {}
      const p = parsed('whoop5', v.hex)
      const label = v.description.slice(0, 60)
      expect(p.type, label).toBe(d.packet_type)
      if (p.kind === 'history') {
        expect(p.record.version, label).toBe(d.layout)
        expect(p.record.unknown, label).toBe(false)
        if (p.record.unknown) continue
        const r = p.record
        if (num(d, 'unix') !== undefined) expect(r.header.time.unixRaw, label).toBe(d.unix)
        if (num(d, 'record_index') !== undefined) expect(r.header.index, label).toBe(d.record_index)
        if (num(d, 'heart_rate') !== undefined) expect(r.extra.hrRaw, label).toBe(d.heart_rate)
        if (d.rr_raw !== undefined) expect(r.extra.rrRaw, label).toEqual(d.rr_raw)
        if (num(d, 'skin_temp_raw') !== undefined) expect(r.extra.skinTempRaw, label).toBe(d.skin_temp_raw)
        if (num(d, 'step_counter') !== undefined) expect(r.extra.stepCounter, label).toBe(d.step_counter)
        if (num(d, 'activity') !== undefined) expect(r.extra.activity, label).toBe(d.activity)
        if (num(d, 'hr_quality_flags') !== undefined) expect(r.extra.hrQualityFlags, label).toBe(d.hr_quality_flags)
        if (num(d, 'heart_rate_alt') !== undefined) expect(r.extra.hrAlt, label).toBe(d.heart_rate_alt)
        if (num(d, 'cadence_like') !== undefined) expect(r.extra.cadence, label).toBe(d.cadence_like)
        if (d.status_words !== undefined) expect(r.extra.statusWords, label).toEqual(d.status_words)
        if (d.optical_baseline !== undefined) expect(r.extra.opticalBaseline, label).toEqual(d.optical_baseline)
        if (d.optical_amplitude !== undefined) expect(r.extra.opticalAmplitude, label).toEqual(d.optical_amplitude)
        if (num(d, 'burst_counter') !== undefined) expect(r.extra.burstCounter, label).toBe(d.burst_counter)
        if (num(d, 'base_code') !== undefined) expect(r.extra.opticalSamples?.[0], label).toBe(d.base_code)
        if (num(d, 'reconstructed_last_sample') !== undefined) {
          expect(r.extra.opticalSamples?.[24], label).toBe(d.reconstructed_last_sample)
        }
        if (d.block_sample_counts !== undefined) {
          expect(r.extra.opticalBlocks?.map((b) => b.count), label).toEqual(d.block_sample_counts)
          expect(r.extra.opticalBlocks?.[0]?.slotA[0], label).toBe(d.b0_slotA_first)
          expect(r.extra.opticalBlocks?.[0]?.slotA[24], label).toBe(d.b0_slotA_sample24)
          expect(r.extra.opticalBlocks?.[0]?.slotB[0], label).toBe(d.b0_slotB_first)
          expect(r.extra.opticalBlocks?.[4]?.slotB[24], label).toBe(d.b4_slotB_sample24)
        }
        if (num(d, 'accel_count') !== undefined) {
          expect(r.extra.accelRaw?.x.length, label).toBe(d.accel_count)
          expect(r.extra.gyroRaw?.z.length, label).toBe(d.gyro_count)
          const ax = r.extra.accelRaw
          const mag = Math.hypot((ax?.x[0] ?? 0) / 4096, (ax?.y[0] ?? 0) / 4096, (ax?.z[0] ?? 0) / 4096)
          expect(mag, label).toBeGreaterThan(0.8)
          expect(mag, label).toBeLessThan(1.2)
        }
        checked++
      } else if (p.kind === 'metadata') {
        expect(p.metaType, label).toBe(d.meta_type ?? p.metaType)
        if (num(d, 'unix') !== undefined) expect(p.time?.unixRaw, label).toBe(d.unix)
        if (p.meta === 'end') {
          expect(bytesToHex(p.token), label).toBe(d.end_token_hex)
          expect(p.trimPage, label).toBe(d.trim_page)
          expect(p.tokenProblem, label).toBeNull()
        }
        checked++
      } else if (p.kind === 'realtime') {
        expect(p.time.unixRaw, label).toBe(d.unix)
        expect(p.hrRaw, label).toBe(d.heart_rate)
        expect(p.rrRaw, label).toEqual(d.rr_raw)
        checked++
      } else if (p.kind === 'event') {
        expect(p.id, label).toBe(d.event_id)
        if (num(d, 'unix') !== undefined) expect(p.time.unixRaw, label).toBe(d.unix)
        if (num(d, 'payload_len') !== undefined) expect(p.payload.length, label).toBe(d.payload_len)
        if (num(d, 'battery_percent') !== undefined) {
          expect(p.battery?.percent, label).toBe(d.battery_percent)
          expect(p.battery?.millivolts, label).toBe(d.millivolts)
          expect(p.battery?.charging, label).toBe(false)
        }
        checked++
      } else if (p.kind === 'response') {
        if (num(d, 'opcode') !== undefined) expect(p.cmd, label).toBe(d.opcode)
        if (num(d, 'origin_seq') !== undefined) expect(p.originSeq, label).toBe(d.origin_seq)
        if (num(d, 'result') !== undefined) expect(p.resultCode, label).toBe(d.result)
        if (num(d, 'battery_percent_u32') !== undefined) expect(p.battery?.percent, label).toBe(d.battery_percent_u32)
        if (num(d, 'pages_behind') !== undefined) {
          expect(p.dataRange?.pagesBehind, label).toBe(d.pages_behind)
          expect(p.dataRange?.capacityPages, label).toBe(d.capacity_pages)
        }
        if (num(d, 'read_page') !== undefined) {
          expect(p.dataRange?.readPage, label).toBe(d.read_page)
          expect(p.dataRange?.writePage, label).toBe(d.write_page)
          expect(p.dataRange?.trimPage, label).toBe(d.trim_page)
          expect(p.dataRange?.wrapCount, label).toBe(d.wrap_count)
          expect(p.dataRange?.oldestUnix, label).toBe(d.clock_boundary_a_s)
          expect(p.dataRange?.newestUnix, label).toBe(d.clock_last_written_s)
        }
        if (p.cmd === 145 && p.resultCode === 1) expect(p.hello?.firmware, label).toBe('50.38.1.0')
        checked++
      } else if (p.kind === 'console') {
        if (typeof d.text === 'string') expect(p.text, label).toBe(d.text)
        checked++
      } else if (p.kind === 'command') {
        expect(p.cmd, label).toBe(d.opcode)
        expect(p.seq, label).toBe(d.seq)
        checked++
      }
    }
    expect(checked).toBeGreaterThan(55)
  })

  it('WHOOP 4.0 decoded fields match the research decoders', () => {
    const file = load<File4>('whoop4-vectors.json')
    let checked = 0
    for (const v of file.frames) {
      const d = v.decoded ?? {}
      const p = parsed('whoop4', v.hex)
      const label = `${v.source} ${v.description.slice(0, 50)}`
      expect(p.type, label).toBe(d.type)
      if (p.kind === 'history') {
        expect(p.record.version, label).toBe(d.record_version)
        if (p.record.unknown) {
          expect(p.record.unknown, label).toBe(false)
          continue
        }
        const r = p.record
        expect(r.header.index, label).toBe(d.counter)
        expect(r.header.time.unixRaw, label).toBe(d.unix)
        expect(r.header.time.subsec, label).toBe(d.subsec)
        if (num(d, 'heart_rate') !== undefined) {
          expect(r.extra.hrRaw, label).toBe(d.heart_rate)
          expect(r.extra.rrRaw, label).toEqual(d.rr_ms)
        }
        if (Array.isArray(d.gravity_g)) {
          const g = d.gravity_g as number[]
          expect(r.sample?.accel?.[0], label).toBeCloseTo(g[0] ?? 0, 3)
          expect(r.sample?.accel?.[1], label).toBeCloseTo(g[1] ?? 0, 3)
          expect(r.sample?.accel?.[2], label).toBeCloseTo(g[2] ?? 0, 3)
        }
        const named = d.openwhoop_named_raw_fields as Record<string, number> | undefined
        if (named) {
          expect(r.extra.ppgGreen, label).toBe(named.ppg_green)
          expect(r.extra.ppgRedIr, label).toBe(named.ppg_red_ir)
          expect(r.extra.skinContact, label).toBe(named.skin_contact)
          expect(r.extra.spo2Red, label).toBe(named.spo2_red)
          expect(r.extra.spo2Ir, label).toBe(named.spo2_ir)
          if (named.skin_temp_raw !== undefined) expect(r.extra.skinTempRaw, label).toBe(named.skin_temp_raw)
        }
        if (r.version === 10) {
          const a = r.sample?.accel ?? [0, 0, 0]
          expect(Math.hypot(a[0], a[1], a[2]), label).toBeGreaterThan(0.9)
          expect(Math.hypot(a[0], a[1], a[2]), label).toBeLessThan(1.1)
        }
        checked++
      } else if (p.kind === 'realtime') {
        expect(p.time.unixRaw, label).toBe(d.unix)
        expect(p.time.subsec, label).toBe(d.subsec)
        expect(p.hrRaw, label).toBe(d.heart_rate)
        expect(p.rrRaw, label).toEqual(d.rr_ms)
        checked++
      }
    }
    expect(checked).toBeGreaterThan(30)
  })
})
