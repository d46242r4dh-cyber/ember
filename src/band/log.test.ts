import { describe, expect, it } from 'vitest'
import { bytesToHex } from './bytes'
import { getClock, hello } from './commands'
import { Cmd, PacketType, ResultCode } from './constants'
import { encodeFrame } from './framing'
import { BandLog, LOG_CAPACITY, TRAFFIC_CAPACITY, loggableHex } from './log'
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
    keys: async (prefix: string) => [...data.keys()].filter((key) => key.startsWith(prefix)),
    remove: async (key: string) => {
      data.delete(key)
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

/** A synthetic history record whose body is filled with one recognisable byte (a stand-in reading). */
function historyRecord(fill = 0x4d): Uint8Array {
  return encodeFrame('whoop5', { type: PacketType.HISTORICAL_DATA, seq: 18, cmd: 0, data: new Uint8Array(60).fill(fill) }, { direction: 'fromBand' })
}

function segmentKeys(storage: { data: Map<string, unknown> }): string[] {
  return [...storage.data.keys()].filter((key) => key.startsWith('band:log:s:'))
}

describe('BandLog', () => {
  it('keeps the last entries only', () => {
    const log = new BandLog({ persist: false, capacity: 5 })
    for (let i = 0; i < 12; i++) log.note(`n${i}`, NOW + i)
    expect(log.entries().map((e) => e.text)).toEqual(['n7', 'n8', 'n9', 'n10', 'n11'])
    expect(new BandLog({ persist: false }).entries()).toEqual([])
    expect(LOG_CAPACITY).toBe(2000)
  })

  it('records direction, role, length, hex, the describeFrame line and the tab of a frame', () => {
    const log = new BandLog({ persist: false, tab: 'ab12' })
    const frame = getClock('whoop5', 3).bytes
    log.frame('tx', 'commandWrite', frame, NOW)
    expect(log.tabId).toBe('ab12')
    expect(log.entries()[0]).toEqual({ t: NOW, dir: 'tx', role: 'commandWrite', len: frame.length, hex: bytesToHex(frame), text: 'gen5 to band: GET_CLOCK seq 3', tab: 'ab12', n: 0 })
    // A tab id it cannot use is replaced by a random one.
    expect(new BandLog({ persist: false, tab: 'Not Valid!' }).tabId).toMatch(/^[0-9a-z]{4}$/)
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

  it('exports one block of text with the device, the tabs, every state change and every frame', () => {
    const log = new BandLog({ persist: false, tab: 'ab12' })
    log.setContext({ deviceName: 'WHOOP 5AG1234567', generation: 'whoop5' })
    log.setContext({ firmware: '50.42.1.0' })
    log.state('connecting', NOW)
    log.frame('tx', 'commandWrite', hello('whoop5').bytes, NOW + 12)
    log.note('hello reply arrived', NOW + 40)
    log.raw('rx', 'data', Uint8Array.of(0xaa, 0xbb, 0xcc), NOW + 50, 'bytes the deframer could not use', 2)
    const lines = log.export(NOW + 1000).split('\n')
    expect(lines[0]).toBe('Ember band diagnostics')
    expect(lines).toContain('Exported: 2026-12-19 10:00:01.000 UTC, from tab ab12')
    expect(lines.some((l) => l.startsWith('App version: '))).toBe(true)
    expect(lines.some((l) => l.startsWith('Browser: '))).toBe(true)
    expect(lines.some((l) => l.startsWith('Platform: '))).toBe(true)
    expect(lines.some((l) => l.startsWith('Bluetooth: ') && l.includes('beacio extension: not detected'))).toBe(true)
    expect(lines).toContain('Device name: WHOOP 5AG1234567')
    expect(lines).toContain('Generation: whoop5')
    expect(lines).toContain('Firmware: 50.42.1.0')
    expect(lines).toContain('Tabs seen (entries each): ab12 (this tab) 4')
    expect(lines).toContain('Detailed log: off.')
    expect(lines.some((l) => l.startsWith('This log holds what the band sent and what Ember did, and no profile or account data.'))).toBe(true)
    expect(lines).toContain('2026-12-19 10:00:00.000 ab12 STATE connecting')
    expect(lines).toContain('2026-12-19 10:00:00.012 ab12 TX    commandWrite 16 B aa0108000001e67123019101363e5c8d | gen5 to band: GET_HELLO seq 1')
    expect(lines).toContain('2026-12-19 10:00:00.040 ab12 NOTE  hello reply arrived')
    expect(lines).toContain('2026-12-19 10:00:00.050 ab12 RX    data 3 B aabb | bytes the deframer could not use [1 bytes withheld]')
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

  it('keeps the readings of history records out unless the detailed log is on', async () => {
    const storage = memory()
    const log = new BandLog({ storage, tab: 'ab12' })
    const record = historyRecord()
    const reading = bytesToHex(new Uint8Array(8).fill(0x4d))
    log.frame('rx', 'data', record, NOW)
    log.summary('rx', 'data', [record, record], NOW + 1)
    expect(log.entries()[0]).toMatchObject({ hex: '', len: record.length, text: 'history record (readings left out; the detailed log keeps them)' })
    expect(log.entries()[1]?.hex).toBe('')
    expect(log.entries()[1]?.text).toContain('2 records')
    expect(log.export(NOW + 2)).not.toContain(reading)

    log.setDetailed(true, NOW + 3)
    expect(log.detailed).toBe(true)
    log.frame('rx', 'data', record, NOW + 4)
    expect(log.entries().at(-1)?.hex).toBe(bytesToHex(record))
    expect(log.export(NOW + 5)).toContain('Detailed log: on.')
    await log.flush()

    // The switch is kept on this device.
    const next = new BandLog({ storage, tab: 'cd34' })
    await next.load()
    expect(next.detailed).toBe(true)
    next.setDetailed(false, NOW + 6)
    const after = new BandLog({ storage, tab: 'ef56' })
    await after.load()
    expect(after.detailed).toBe(false)
  })

  it('survives a reload: what was flushed comes back in order, and new entries follow', async () => {
    const storage = memory()
    const first = new BandLog({ storage, capacity: 600, tab: 'aaaa' })
    first.setContext({ deviceName: 'WHOOP 5AG1234567', firmware: '50.42.1.0' })
    for (let i = 0; i < 700; i++) first.note(`a${i}`, NOW + i)
    await first.flush()
    // Mirrored in segments, not entry by entry.
    expect(storage.writes).toBeLessThan(40)

    const second = new BandLog({ storage, capacity: 600, tab: 'bbbb' })
    second.note('early', NOW + 5000)
    await second.load()
    const loaded = second.entries().map((e) => e.text)
    expect(loaded).toHaveLength(600)
    expect(loaded[0]).toBe('a101')
    expect(loaded.slice(-2)).toEqual(['a699', 'early'])
    expect(second.getContext()).toMatchObject({ deviceName: 'WHOOP 5AG1234567', firmware: '50.42.1.0' })
    for (let i = 0; i < 300; i++) second.note(`b${i}`, NOW + 6000 + i)
    await second.flush()

    const third = new BandLog({ storage, capacity: 600, tab: 'cccc' })
    await third.load()
    const texts = third.entries().map((e) => e.text)
    expect(texts).toHaveLength(600)
    expect(texts.slice(-1)).toEqual(['b299'])
    expect(texts.indexOf('early')).toBe(texts.indexOf('b0') - 1)
    expect(texts.indexOf('a699')).toBe(texts.indexOf('early') - 1)

    await third.clear()
    const fourth = new BandLog({ storage, capacity: 600, tab: 'dddd' })
    await fourth.load()
    expect(fourth.entries()).toEqual([])
    expect(segmentKeys(storage)).toEqual([])
  })

  it('keeps the entries of two tabs side by side, in time order, without either overwriting the other', async () => {
    const storage = memory()
    const a = new BandLog({ storage, tab: 'aaaa' })
    const b = new BandLog({ storage, tab: 'bbbb' })
    await a.load()
    await b.load()
    // Both tabs write at the same time, interleaved, as two tabs on one iPhone did.
    for (let i = 0; i < 30; i++) {
      a.note(`a${i}`, NOW + 2 * i)
      b.note(`b${i}`, NOW + 2 * i + 1)
    }
    // Same time in both tabs: ordered by tab, then by the order each tab wrote them.
    a.note('a-same-1', NOW + 100)
    b.note('b-same', NOW + 100)
    a.note('a-same-2', NOW + 100)
    await a.flush()
    await b.flush()
    expect(segmentKeys(storage).filter((key) => key.includes(':aaaa:'))).toHaveLength(1)
    expect(segmentKeys(storage).filter((key) => key.includes(':bbbb:'))).toHaveLength(1)

    await a.refresh()
    const merged = a.entries()
    expect(merged).toHaveLength(63)
    expect(merged.slice(0, 4).map((e) => `${e.tab}:${e.text}`)).toEqual(['aaaa:a0', 'bbbb:b0', 'aaaa:a1', 'bbbb:b1'])
    expect(merged.slice(-3).map((e) => e.text)).toEqual(['a-same-1', 'a-same-2', 'b-same'])

    // A third page (a reload) reads both, and its export marks every line with its tab.
    const c = new BandLog({ storage, tab: 'cccc' })
    await c.load()
    c.note('after the reload', NOW + 200)
    const lines = c.export(NOW + 300).split('\n')
    expect(lines).toContain('Tabs seen (entries each): aaaa 32, bbbb 31, cccc (this tab) 1')
    const body = lines.slice(lines.indexOf('----') + 1)
    expect(body).toHaveLength(64)
    expect(body[0]).toBe('2026-12-19 10:00:00.000 aaaa NOTE  a0')
    expect(body[1]).toBe('2026-12-19 10:00:00.001 bbbb NOTE  b0')
    expect(body.at(-1)).toBe('2026-12-19 10:00:00.200 cccc NOTE  after the reload')
    const times = body.map((line) => line.slice(0, 23))
    expect([...times].sort()).toEqual(times)

    // The first tab keeps writing after the reload: its later entries land in its own segment.
    a.note('a-late', NOW + 400)
    await a.flush()
    await c.refresh()
    expect(c.entries().at(-1)).toMatchObject({ tab: 'aaaa', text: 'a-late' })
    expect(c.entries().filter((e) => e.tab === 'bbbb')).toHaveLength(31)
  })

  it('keeps storage bounded across tabs, dropping the oldest segments first', async () => {
    const storage = memory()
    // Segments of 20 entries; at most 100 entries (5 segments) in storage across every tab.
    const options = { storage, capacity: 20, storedLimit: 100 }
    let t = NOW
    for (const tab of ['aaaa', 'bbbb', 'cccc', 'dddd']) {
      const log = new BandLog({ ...options, tab })
      for (let i = 0; i < 50; i++) log.note(`${tab} ${i}`, t++)
      await log.flush()
    }
    const keys = segmentKeys(storage)
    expect(keys.length).toBeLessThanOrEqual(5)
    // The newest tab's entries are all kept; the oldest tab's are gone.
    expect(keys.some((key) => key.includes(':aaaa:'))).toBe(false)
    expect(keys.filter((key) => key.includes(':dddd:'))).toHaveLength(3)
    const reader = new BandLog({ storage, capacity: 20, tab: 'eeee' })
    await reader.load()
    expect(reader.entries().at(-1)?.text).toBe('dddd 49')
  })

  it('reads the log a version before tab ids stored, as entries of an unknown tab', async () => {
    const storage = memory()
    storage.data.set('band:log:0', { entries: [{ t: NOW, dir: 'note', role: '', len: 0, hex: '', text: 'old entry' }, { nonsense: true }] })
    storage.data.set('band:log:context', { deviceName: 'WHOOP 5AG1234567' })
    const log = new BandLog({ storage, tab: 'ab12' })
    log.note('new entry', NOW + 10)
    await log.load()
    expect(log.entries().map((e) => `${e.tab}:${e.text}`)).toEqual(['----:old entry', 'ab12:new entry'])
    expect(log.export(NOW + 20)).toContain('Tabs seen (entries each): ---- (from before tab ids) 1, ab12 (this tab) 1')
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

describe('a long download in the log', () => {
  const TRAFFIC = { traffic: true }
  /** One batch as the client logs it: its start and end, console text, the summary line, the acknowledgement and its reply. */
  function batch(log: BandLog, i: number, t: number): void {
    const start = encodeFrame('whoop5', { type: PacketType.METADATA, seq: 1, cmd: 1, data: new Uint8Array(20) }, { direction: 'fromBand' })
    log.frame('rx', 'data', start, t, TRAFFIC)
    for (let k = 0; k < 3; k++) log.frame('rx', 'data', encodeFrame('whoop5', { type: PacketType.CONSOLE_LOGS, seq: k, cmd: 2, data: new Uint8Array(12) }, { direction: 'fromBand' }), t, TRAFFIC)
    log.summary('rx', 'data', [start, historyRecord(), historyRecord()], t, `[batch: ${56 + 2} frames received, band counted 56]`, TRAFFIC)
    log.frame('tx', 'commandWrite', getClock('whoop5', i & 0xff).bytes, t + 1, TRAFFIC)
    log.note(`acknowledged batch ${i}`, t + 2, TRAFFIC)
  }

  it('keeps the notes of the connection in the export after a download of thousands of batches', () => {
    const log = new BandLog({ persist: false, tab: 'ab12' })
    expect(TRAFFIC_CAPACITY).toBe(1000)
    log.setContext({ deviceName: 'WHOOP 5AG1234567', generation: 'whoop5', firmware: '50.41.1.0' })
    log.setContext({ check: 'band check: firmware 50.41.1.0, battery 62 % (battery service), clock agreed (+0.4 s), commands working' })
    const before = ['connected to "WHOOP 5AG1234567" (the device chooser), generation whoop5', 'hello: firmware 50.41.1.0, battery 62 %', 'data range: 1920 pages waiting', 'band check: firmware 50.41.1.0, battery 62 % (battery service)', 'automatic download: starting (last full download 9.5 h ago)']
    let t = NOW
    for (const text of before) log.note(text, t++)
    log.state('syncing', t++)
    // About eight hours of download: 3000 batches of eight lines each, with a note now and then.
    for (let i = 0; i < 3000; i++) {
      batch(log, i, t)
      t += 9_600
      if (i === 1500) log.note('page hidden during download', t++)
      if (i === 1600) log.note('page visible again after 40 s', t++)
    }
    log.note('download ended: complete, 168000 records in 3000 batches', t++)
    log.state('ready', t++)

    const lines = log.export(t).split('\n')
    for (const text of [...before, 'page hidden during download', 'page visible again after 40 s', 'download ended: complete, 168000 records in 3000 batches']) {
      expect(lines.some((line) => line.endsWith(`NOTE  ${text}`)), text).toBe(true)
    }
    expect(lines.filter((line) => line.endsWith('STATE syncing') || line.endsWith('STATE ready'))).toHaveLength(2)
    expect(lines).toContain('Band check: firmware 50.41.1.0, battery 62 % (battery service), clock agreed (+0.4 s), commands working')
    // The newest download traffic is kept, within its own limit.
    const body = lines.slice(lines.indexOf('----') + 1)
    expect(body).toHaveLength(before.length + 2 + 1 + 2 + TRAFFIC_CAPACITY)
    expect(body.at(-3)).toMatch(/NOTE  acknowledged batch 2999$/)
    expect(body.some((line) => line.endsWith('NOTE  acknowledged batch 2800'))).toBe(false)
    expect(lines.find((line) => line.startsWith('Entries: '))).toBe(
      `Entries: ${body.length}, oldest first, from every tab: ${body.length - TRAFFIC_CAPACITY} notes, states and commands (at most ${LOG_CAPACITY}) and ${TRAFFIC_CAPACITY} lines of download traffic (batches, acknowledgements; the newest ${TRAFFIC_CAPACITY} are kept apart, so a long download never pushes the notes out). The second column is the tab. TX = written to the band, RX = received from it.`,
    )
    // In time order, both parts together.
    const times = body.map((line) => line.slice(0, 23))
    expect([...times].sort()).toEqual(times)
    // Still no readings: the batch lines are summaries.
    expect(log.export(t)).not.toContain(bytesToHex(new Uint8Array(8).fill(0x4d)))
  })

  it('keeps download traffic within a limit of its own in storage, and reads both parts back after a reload', async () => {
    const storage = memory()
    const log = new BandLog({ storage, capacity: 40, trafficCapacity: 20, tab: 'aaaa' })
    let t = NOW
    for (let i = 0; i < 30; i++) log.note(`note ${i}`, t++)
    for (let i = 0; i < 400; i++) log.note(`batch ${i}`, t++, TRAFFIC)
    log.note('download ended', t++)
    await log.flush()
    const keys = [...storage.data.keys()]
    // Notes in segments of 40 (two at most, twice the capacity); traffic in segments of 20, two at most.
    expect(keys.filter((key) => key.startsWith('band:log:s:'))).toHaveLength(1)
    expect(keys.filter((key) => key.startsWith('band:log:b:')).length).toBeLessThanOrEqual(2)

    const reader = new BandLog({ storage, capacity: 40, trafficCapacity: 20, tab: 'bbbb' })
    await reader.load()
    const texts = reader.entries().map((e) => e.text)
    expect(texts.filter((text) => text.startsWith('note '))).toHaveLength(30)
    expect(texts.filter((text) => text.startsWith('batch '))).toEqual(Array.from({ length: 20 }, (_, i) => `batch ${380 + i}`))
    expect(texts.at(-1)).toBe('download ended')
    await reader.clear()
    expect([...storage.data.keys()].filter((key) => /^band:log:[sb]:/.test(key))).toEqual([])
  })
})
