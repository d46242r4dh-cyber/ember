import { describe, expect, it } from 'vitest'
import { bytesToHex } from './bytes'
import { getClock, hello } from './commands'
import { Cmd, PacketType, ResultCode } from './constants'
import { encodeFrame } from './framing'
import { BandLog, LOG_CAPACITY, loggableHex } from './log'
import type { LogStorage } from './log'

const NOW = Date.UTC(2026, 11, 19, 10, 0, 0)

function memory(): LogStorage & { data: Map<string, unknown>; writes: number } {
  const data = new Map<string, unknown>()
  const storage = {
    data,
    writes: 0,
    get: async (key: string) => structuredClone(data.get(key)),
    set: async (key: string, value: unknown) => {
      storage.writes += 1
      data.set(key, structuredClone(value))
    },
  }
  return storage
}

function helloReply(): Uint8Array {
  const body = new Uint8Array(104)
  body[0] = 1
  body.set(new TextEncoder().encode('5AG1234567'), 14)
  body.fill(0xee, 25, 79)
  return encodeFrame('whoop5', { type: PacketType.COMMAND_RESPONSE, seq: 9, cmd: Cmd.GET_HELLO, data: [1, ResultCode.SUCCESS, ...body] }, { direction: 'fromBand' })
}

describe('BandLog', () => {
  it('keeps the last entries only', () => {
    const log = new BandLog({ persist: false, capacity: 5 })
    for (let i = 0; i < 12; i++) log.note(`n${i}`, NOW + i)
    expect(log.entries().map((e) => e.text)).toEqual(['n7', 'n8', 'n9', 'n10', 'n11'])
    expect(new BandLog({ persist: false }).entries()).toEqual([])
    expect(LOG_CAPACITY).toBe(2000)
  })

  it('records direction, role, length, hex and the describeFrame line of a frame', () => {
    const log = new BandLog({ persist: false })
    const frame = getClock('whoop5', 3).bytes
    log.frame('tx', 'commandWrite', frame, NOW)
    expect(log.entries()[0]).toEqual({ t: NOW, dir: 'tx', role: 'commandWrite', len: frame.length, hex: bytesToHex(frame), text: 'gen5 to band: GET_CLOCK seq 3' })
  })

  it('never keeps the body of a hello reply', () => {
    const reply = helloReply()
    const shown = loggableHex(reply)
    expect(shown.withheld).toBe(reply.length - 13)
    expect(shown.hex).toBe(bytesToHex(reply.subarray(0, 13)))
    const log = new BandLog({ persist: false })
    log.frame('rx', 'commandResponse', reply, NOW)
    const text = log.export(NOW)
    expect(text).toContain('GET_HELLO reply to seq 1: success')
    expect(text).toContain('bytes withheld: serial number and device key')
    expect(text).not.toContain(bytesToHex(new TextEncoder().encode('5AG1234567')))
    expect(text).not.toContain('eeeeeeee')
    // The hello command itself, and anything that is not a hello reply, is kept whole.
    expect(loggableHex(hello('whoop5').bytes)).toEqual({ hex: 'aa0108000001e67123019101363e5c8d', withheld: 0 })
    expect(loggableHex(Uint8Array.of(1, 2, 3))).toEqual({ hex: '010203', withheld: 0 })
  })

  it('exports one block of text with the device, every state change and every frame', () => {
    const log = new BandLog({ persist: false })
    log.setContext({ deviceName: 'WHOOP 5AG1234567', generation: 'whoop5' })
    log.setContext({ firmware: '50.42.1.0' })
    log.state('connecting', NOW)
    log.frame('tx', 'commandWrite', hello('whoop5').bytes, NOW + 12)
    log.note('hello reply arrived', NOW + 40)
    log.raw('rx', 'data', Uint8Array.of(0xaa, 0xbb, 0xcc), NOW + 50, 'bytes the deframer could not use', 2)
    const lines = log.export(NOW + 1000).split('\n')
    expect(lines[0]).toBe('Ember band diagnostics')
    expect(lines).toContain('Exported: 2026-12-19 10:00:01.000 UTC')
    expect(lines.some((l) => l.startsWith('App version: '))).toBe(true)
    expect(lines.some((l) => l.startsWith('Browser: '))).toBe(true)
    expect(lines.some((l) => l.startsWith('Platform: '))).toBe(true)
    expect(lines).toContain('Device name: WHOOP 5AG1234567')
    expect(lines).toContain('Generation: whoop5')
    expect(lines).toContain('Firmware: 50.42.1.0')
    expect(lines).toContain('2026-12-19 10:00:00.000 STATE connecting')
    expect(lines).toContain('2026-12-19 10:00:00.012 TX    commandWrite 16 B aa0108000001e67123019101363e5c8d | gen5 to band: GET_HELLO seq 1')
    expect(lines).toContain('2026-12-19 10:00:00.040 NOTE  hello reply arrived')
    expect(lines).toContain('2026-12-19 10:00:00.050 RX    data 3 B aabb | bytes the deframer could not use [1 bytes withheld]')
  })

  it('summarises a run of frames as one entry', () => {
    const log = new BandLog({ persist: false })
    const a = getClock('whoop5', 1).bytes
    const b = getClock('whoop5', 2).bytes
    log.summary('rx', 'data', [a, b], NOW, '[batch]')
    const entry = log.entries()[0]
    expect(entry?.len).toBe(a.length + b.length)
    expect(entry?.hex).toBe(bytesToHex(a))
    expect(entry?.text).toContain('2 frames')
    expect(entry?.text).toContain('[batch]')
    log.summary('rx', 'data', [], NOW)
    expect(log.entries()).toHaveLength(1)
  })

  it('survives a reload: what was flushed comes back in order, and new entries follow', async () => {
    const storage = memory()
    const first = new BandLog({ storage, capacity: 600 })
    first.setContext({ deviceName: 'WHOOP 5AG1234567', firmware: '50.42.1.0' })
    for (let i = 0; i < 700; i++) first.note(`a${i}`, NOW + i)
    await first.flush()
    // Mirrored in batches, not entry by entry.
    expect(storage.writes).toBeLessThan(40)

    const second = new BandLog({ storage, capacity: 600 })
    second.note('early', NOW + 5000)
    await second.load()
    const loaded = second.entries().map((e) => e.text)
    expect(loaded).toHaveLength(600)
    expect(loaded[0]).toBe('a101')
    expect(loaded.slice(-2)).toEqual(['a699', 'early'])
    expect(second.getContext()).toMatchObject({ deviceName: 'WHOOP 5AG1234567', firmware: '50.42.1.0' })
    for (let i = 0; i < 300; i++) second.note(`b${i}`, NOW + 6000 + i)
    await second.flush()

    const third = new BandLog({ storage, capacity: 600 })
    await third.load()
    const texts = third.entries().map((e) => e.text)
    expect(texts).toHaveLength(600)
    expect(texts.slice(-1)).toEqual(['b299'])
    expect(texts.indexOf('early')).toBe(texts.indexOf('b0') - 1)
    expect(texts.indexOf('a699')).toBe(texts.indexOf('early') - 1)

    await third.clear()
    const fourth = new BandLog({ storage, capacity: 600 })
    await fourth.load()
    expect(fourth.entries()).toEqual([])
  })

  it('tells subscribers about changes', () => {
    const log = new BandLog({ persist: false })
    let calls = 0
    const stop = log.subscribe(() => {
      calls += 1
    })
    log.note('one', NOW)
    stop()
    log.note('two', NOW)
    expect(calls).toBe(1)
  })
})
