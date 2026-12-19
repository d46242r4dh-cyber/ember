import { describe, expect, it } from 'vitest'
import { abortHistory, ackHistory, armAlarm, clearAlarm, getDataRange, hello, readAlarm, startHistory, testBuzz } from './commands'
import { Deframer } from './framing'
import type { Frame } from './framing'
import { parseFrame } from './parse'
import { SimTransport, simulatedSecond } from './sim'

const SEED = 7
const at = (hour: number, minute = 0, second = 0, day = 10) => Math.floor(new Date(2026, 5, day, hour, minute, second).getTime() / 1000)
const dayIndex = (unix: number) => Math.floor((unix - new Date(unix * 1000).getTimezoneOffset() * 60) / 86400)
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length

function stretch(from: number, seconds: number, workoutDay = -1) {
  return Array.from({ length: seconds }, (_, i) => simulatedSecond(from + i, SEED, workoutDay))
}

describe('the simulated wearer', () => {
  it('has a lower heart rate and a still wrist at night', () => {
    const night = stretch(at(3), 600)
    const day = stretch(at(15), 600)
    expect(mean(night.map((s) => s.hr))).toBeLessThan(62)
    expect(mean(day.map((s) => s.hr))).toBeGreaterThan(mean(night.map((s) => s.hr)) + 8)
    expect(night.every((s) => s.asleep && s.worn)).toBe(true)
    const moved = (list: ReturnType<typeof stretch>) => mean(list.slice(1).map((s, i) => Math.hypot(s.accel[0] - (list[i]?.accel[0] ?? 0), s.accel[1] - (list[i]?.accel[1] ?? 0), s.accel[2] - (list[i]?.accel[2] ?? 0))))
    // Within one sleeping posture the wrist barely moves; awake it does.
    expect(moved(stretch(at(3, 1), 300))).toBeLessThan(0.01)
    expect(moved(day)).toBeGreaterThan(0.02)
  })

  it('works out once, on the chosen day', () => {
    const unix = at(17, 50)
    const hard = stretch(unix, 300, dayIndex(unix))
    expect(mean(hard.map((s) => s.hr))).toBeGreaterThan(135)
    expect(hard.every((s) => s.activity === 2)).toBe(true)
    expect(mean(stretch(unix, 300, dayIndex(unix) + 1).map((s) => s.hr))).toBeLessThan(100)
  })

  it('takes the band off for the morning shower: ghost beats for a few seconds, then nothing', () => {
    const off = stretch(at(7, 12), 120)
    expect(off.every((s) => !s.worn && s.rr.length === 0)).toBe(true)
    expect(off[5]?.hr).toBe(61)
    expect(off.slice(30).every((s) => s.hr === 0)).toBe(true)
    expect(simulatedSecond(at(7, 40), SEED, -1).worn).toBe(true)
  })

  it('gives beats that fit the heart rate, never NaN, and the same answer every time', () => {
    for (const from of [at(3), at(11), at(17, 50)]) {
      const list = stretch(from, 300, dayIndex(at(17, 50)))
      const beats = list.flatMap((s) => s.rr)
      expect(beats.every((v) => Number.isInteger(v) && v >= 300 && v <= 2000)).toBe(true)
      // About hr / 60 beats a second, and intervals near 60000 / hr.
      expect(beats.length / 300).toBeCloseTo(mean(list.map((s) => s.hr)) / 60, 0)
      expect(Math.abs(mean(beats) - 60000 / mean(list.map((s) => s.hr)))).toBeLessThan(40)
      expect(list.every((s) => s.accel.every(Number.isFinite) && s.rr.length <= 4)).toBe(true)
      expect(stretch(from, 300, dayIndex(at(17, 50)))).toEqual(list)
    }
  })
})

describe('SimTransport', () => {
  it('speaks frames the core decodes: hello, battery event, data range, a history batch', async () => {
    const now = at(10) * 1000
    const sim = new SimTransport({ now: () => now, historySeconds: 3600, batchDelayMs: 0 })
    const frames: Frame[] = []
    const deframers = new Map<string, Deframer>()
    const listen = (role: 'commandResponse' | 'events' | 'data') =>
      sim.subscribe(role, (chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(244)
        let deframer = deframers.get(role)
        if (!deframer) deframers.set(role, (deframer = new Deframer('whoop5')))
        const out = deframer.push(chunk)
        expect(out.problems).toEqual([])
        frames.push(...out.frames)
      })
    await sim.connect()
    await sim.write('commandWrite', hello('whoop5').bytes, true)
    for (const role of ['commandResponse', 'events', 'data'] as const) await listen(role)
    await sim.write('commandWrite', getDataRange('whoop5', 2).bytes, true)
    await sim.write('commandWrite', startHistory('whoop5', 3).bytes, true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    await sim.disconnect()

    const parsed = frames.map((frame) => parseFrame(frame, { nowUnix: now / 1000 }))
    const helloReply = parsed.find((p) => p.kind === 'response' && p.hello)
    expect(helloReply).toMatchObject({ originSeq: 1, result: 'success', hello: { serial: '5AGSIM0001', firmware: '50.42.1.0', batteryPercent: 68, wristOn: true, hrBroadcast: false, clock: { unix: now / 1000, plausible: true } } })
    expect(parsed.find((p) => p.kind === 'event')).toMatchObject({ name: 'BATTERY_LEVEL', battery: { percent: 68 } })
    const ranges = parsed.filter((p) => p.kind === 'response' && p.name === 'GET_DATA_RANGE')
    expect(ranges.map((p) => (p.kind === 'response' ? p.result : ''))).toEqual(['pending', 'success'])
    expect(ranges[1]).toMatchObject({ dataRange: { capacityPages: 131072, oldestUnix: now / 1000 - 3600, newestUnix: now / 1000 } })
    const meta = parsed.filter((p) => p.kind === 'metadata')
    expect(meta.map((p) => (p.kind === 'metadata' ? p.meta : ''))).toEqual(['start', 'end'])
    // packetCount: the frames strictly between HISTORY_START and HISTORY_END (the owner's log: received = counted + 2 on every batch).
    expect(meta[1]).toMatchObject({ packetCount: 56, tokenProblem: null })
    const records = parsed.filter((p) => p.kind === 'history')
    expect(records).toHaveLength(56)
    expect(records[0]).toMatchObject({ record: { unknown: false, version: 18, layout: 'summary', sample: { ts: now / 1000 - 3600 }, extra: { worn: true } } })
    // Unanswered, the band keeps the batch.
    expect(sim.backlogSeconds).toBe(3600)
  })
})

/** Everything the simulator sends, deframed and parsed, with when it arrived (ms since the start). */
async function listening(sim: SimTransport, now: number) {
  const started = Date.now()
  const got: { role: string; at: number; frame: Frame; parsed: ReturnType<typeof parseFrame> }[] = []
  await sim.connect()
  await sim.write('commandWrite', hello('whoop5').bytes, true)
  for (const role of ['commandResponse', 'events', 'data'] as const) {
    const deframer = new Deframer('whoop5')
    await sim.subscribe(role, (chunk) => {
      const out = deframer.push(chunk)
      expect(out.problems).toEqual([])
      for (const frame of out.frames) got.push({ role, at: Date.now() - started, frame, parsed: parseFrame(frame, { nowUnix: now / 1000 }) })
    })
  }
  return got
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(2)
  }
}

describe('a transfer, as a WHOOP 5.0 runs it (the owner\'s log, PROTOCOL.md 5.5)', () => {
  const now = at(10) * 1000
  const R = 40

  it('sends an unacknowledged end four more times as new frames, then leaves; a request meanwhile is answered but starts nothing', async () => {
    const sim = new SimTransport({ now: () => now, historySeconds: 3600, batchDelayMs: 0, endRepeatMs: R })
    const got = await listening(sim, now)
    const t0 = Date.now()
    await sim.write('commandWrite', startHistory('whoop5', 3).bytes, true)
    await sleep(R)
    expect(sim.inTransfer).toBe(true)
    // Inside the window: "success", and nothing starts.
    await sim.write('commandWrite', startHistory('whoop5', 4).bytes, true)
    await until(() => !sim.inTransfer)
    const left = Date.now() - t0
    expect(sim.historyRequests.map((r) => r.started)).toEqual([true, false])
    const replies = got.filter((g) => g.parsed.kind === 'response' && g.parsed.name === 'SEND_HISTORICAL_DATA')
    expect(replies.map((g) => (g.parsed.kind === 'response' ? g.parsed.result : ''))).toEqual(['success', 'success'])
    const ends = got.filter((g) => g.parsed.kind === 'metadata' && g.parsed.meta === 'end')
    expect(ends).toHaveLength(5)
    expect(got.filter((g) => g.parsed.kind === 'metadata' && g.parsed.meta === 'start')).toHaveLength(1)
    // The band left one interval after the fourth repeat: five intervals after the first end.
    expect(left).toBeGreaterThanOrEqual(5 * R - 5)
    // New frames each time: a new sequence number, the same token and count.
    expect(new Set(ends.map((g) => g.frame.seq)).size).toBe(5)
    const tokens = ends.map((g) => (g.parsed.kind === 'metadata' && g.parsed.meta === 'end' ? `${g.parsed.packetCount}:${g.parsed.token.join(',')}` : ''))
    expect(new Set(tokens).size).toBe(1)
    // After the band has left, a request starts the same batch again.
    await sim.write('commandWrite', startHistory('whoop5', 5).bytes, true)
    await sleep(5)
    expect(sim.historyRequests.map((r) => r.started)).toEqual([true, false, true])
    expect(got.filter((g) => g.parsed.kind === 'metadata' && g.parsed.meta === 'start')).toHaveLength(2)
    await sim.disconnect()
  })

  it('ABORT stops further batches only: the end is still sent again and the band leaves when it would have anyway', async () => {
    const sim = new SimTransport({ now: () => now, historySeconds: 3600, batchDelayMs: 0, endRepeatMs: R })
    const got = await listening(sim, now)
    const t0 = Date.now()
    await sim.write('commandWrite', startHistory('whoop5', 3).bytes, true)
    await sleep(R / 2)
    await sim.write('commandWrite', abortHistory('whoop5', 4).bytes, true)
    await sleep(R)
    expect(sim.inTransfer).toBe(true)
    await sim.write('commandWrite', startHistory('whoop5', 5).bytes, true)
    await until(() => !sim.inTransfer)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(5 * R - 5)
    expect(sim.historyRequests.map((r) => r.started)).toEqual([true, false])
    expect(got.filter((g) => g.parsed.kind === 'metadata' && g.parsed.meta === 'end')).toHaveLength(5)
    await sim.disconnect()
  })

  it('counts every frame between start and end, console lines included; a record lost on the way is counted, a repeated one once', async () => {
    const sim = new SimTransport({ now: () => now, historySeconds: 3600, batchDelayMs: 0, consoleLinesPerBatch: 3, faults: { loseRecord: 5, repeatRecord: 7 } })
    const got = await listening(sim, now)
    await sim.write('commandWrite', startHistory('whoop5', 3).bytes, true)
    await sleep(20)
    const data = got.filter((g) => g.role === 'data')
    const start = data.findIndex((g) => g.parsed.kind === 'metadata' && g.parsed.meta === 'start')
    const endAt = data.findIndex((g) => g.parsed.kind === 'metadata' && g.parsed.meta === 'end')
    const end = data[endAt]?.parsed
    const between = data.slice(start + 1, endAt)
    expect(between.filter((g) => g.parsed.kind === 'console')).toHaveLength(3)
    expect(between.filter((g) => g.parsed.kind === 'history')).toHaveLength(56)
    expect(end?.kind === 'metadata' && end.meta === 'end' ? end.packetCount : -1).toBe(59)
    // What arrived, exact repeats once: one short of the count, the lost record.
    expect(new Set(between.map((g) => g.frame.bytes.join(','))).size).toBe(58)
    await sim.disconnect()
  })

  it('ends a transfer with nothing left at once, and a new request is served at once', async () => {
    const sim = new SimTransport({ now: () => now, historySeconds: 0, batchDelayMs: 0, endRepeatMs: R })
    const got = await listening(sim, now)
    await sim.write('commandWrite', startHistory('whoop5', 3).bytes, true)
    await sleep(5)
    expect(sim.inTransfer).toBe(false)
    await sim.write('commandWrite', startHistory('whoop5', 4).bytes, true)
    await sleep(5)
    expect(sim.historyRequests.map((r) => r.started)).toEqual([true, true])
    expect(got.filter((g) => g.parsed.kind === 'metadata').map((g) => (g.parsed.kind === 'metadata' ? g.parsed.meta : ''))).toEqual(['complete', 'complete'])
    await sim.disconnect()
  })
})

describe('the simulated band alarm (PROTOCOL.md 3.11)', () => {
  /** A linked simulated band with the custom service subscribed after the hello, and every frame it sends. */
  async function linked(nowMs: () => number, options: ConstructorParameters<typeof SimTransport>[0] = {}) {
    const sim = new SimTransport({ now: nowMs, historySeconds: 120, batchDelayMs: 0, buzzMs: 10, ...options })
    const frames: { role: string; frame: Frame }[] = []
    const deframers = new Map<string, Deframer>()
    await sim.connect()
    await sim.write('commandWrite', hello('whoop5').bytes, true)
    for (const role of ['commandResponse', 'events', 'data'] as const) {
      await sim.subscribe(role, (chunk) => {
        let deframer = deframers.get(role)
        if (!deframer) deframers.set(role, (deframer = new Deframer('whoop5')))
        for (const frame of deframer.push(chunk).frames) frames.push({ role, frame })
      })
    }
    const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))
    await settle()
    frames.length = 0
    const parsed = () => frames.map(({ role, frame }) => ({ role, parsed: parseFrame(frame) }))
    const replies = (cmd: number) => parsed().flatMap(({ parsed: p }) => (p.kind === 'response' && p.cmd === cmd ? [p] : []))
    const events = () => parsed().flatMap(({ role, parsed: p }) => (p.kind === 'event' && p.id !== 3 ? [{ role, id: p.id, unix: p.time.unix, alarm: p.alarm }] : []))
    return { sim, frames, settle, replies, events }
  }

  it('stores slot 1, answers 04 01, sends event 56, and reports the time on 67', async () => {
    const band = await linked(() => at(10) * 1000)
    const wake = at(10, 30)
    await band.sim.write('commandWrite', armAlarm('whoop5', 0x20, wake).bytes, true)
    await band.settle()
    expect(band.replies(66).map((r) => [r.originSeq, r.result, r.alarm?.detail])).toEqual([[0x20, 'success', 1]])
    expect(band.sim.alarm).toBe(wake)
    expect(band.events().map((e) => e.id)).toEqual([56])
    await band.sim.write('commandWrite', readAlarm('whoop5', 0x21).bytes, true)
    await band.settle()
    expect(band.replies(67)[0]?.alarm).toEqual({ revision: 4, detail: 1, wakeUnix: wake })
  })

  it('refuses a time not later than its own clock with detail 10, and keeps what it had', async () => {
    const band = await linked(() => at(10) * 1000)
    await band.sim.write('commandWrite', armAlarm('whoop5', 1, at(10)).bytes, true)
    await band.sim.write('commandWrite', armAlarm('whoop5', 2, at(9, 59)).bytes, true)
    await band.settle()
    expect(band.replies(66).map((r) => [r.result, bytesHex(r.body.subarray(0, 2))])).toEqual([
      ['failure', '040a'],
      ['failure', '040a'],
    ])
    expect(band.sim.alarm).toBeNull()
    expect(band.events()).toEqual([])
  })

  it('clears on 69 02 01 with body 02 and event 59', async () => {
    const band = await linked(() => at(10) * 1000)
    await band.sim.write('commandWrite', armAlarm('whoop5', 1, at(11)).bytes, true)
    await band.sim.write('commandWrite', clearAlarm('whoop5', 2).bytes, true)
    await band.settle()
    expect(band.replies(69).map((r) => [r.result, r.body[0]])).toEqual([['success', 2]])
    expect(band.sim.alarm).toBeNull()
    expect(band.events().map((e) => e.id)).toEqual([56, 59])
  })

  it('buzzes: PENDING 01 01, event 60, then the final reply 01 05 and event 100', async () => {
    const band = await linked(() => at(10) * 1000)
    await band.sim.write('commandWrite', testBuzz('whoop5', 7).bytes, true)
    await band.settle(40)
    expect(band.replies(19).map((r) => [r.originSeq, r.result, bytesHex(r.body.subarray(0, 2))])).toEqual([
      [7, 'pending', '0101'],
      [7, 'success', '0105'],
    ])
    expect(band.events().map((e) => [e.id, e.alarm?.kind, e.alarm?.cause])).toEqual([
      [60, 'buzz-started', undefined],
      [100, 'buzz-ended', 'expired'],
    ])
  })

  it('runs the alarm when its clock passes it: event 57 then 60, and the slot is empty', async () => {
    let now = at(10) * 1000
    const band = await linked(() => now)
    const wake = at(10, 5)
    await band.sim.write('commandWrite', armAlarm('whoop5', 1, wake).bytes, true)
    await band.settle()
    now = (wake - 1) * 1000
    band.sim.checkAlarm()
    expect(band.sim.alarm).toBe(wake)
    now = wake * 1000
    band.sim.checkAlarm()
    await band.settle()
    expect(band.sim.alarm).toBeNull()
    expect(band.events().map((e) => [e.id, e.unix, e.role])).toEqual([
      [56, at(10), 'events'],
      [57, wake, 'events'],
      [60, wake, 'events'],
    ])
    // A band whose clock jumps past the alarm runs it too.
    await band.sim.write('commandWrite', armAlarm('whoop5', 2, at(10, 30)).bytes, true)
    band.sim.jumpClock(3600)
    expect(band.sim.alarm).toBeNull()
  })

  it('keeps the alarm across connections, and with no link keeps events 57 and 60 for the next batch', async () => {
    let now = at(10) * 1000
    const band = await linked(() => now)
    const wake = at(10, 2)
    await band.sim.write('commandWrite', armAlarm('whoop5', 1, wake).bytes, true)
    await band.settle()
    await band.sim.disconnect()
    expect(band.sim.alarm).toBe(wake)
    now = (wake + 30) * 1000
    band.sim.checkAlarm()
    expect(band.sim.alarm).toBeNull()
    // Linked again: the next batch carries the two events, stamped when the alarm ran.
    const sim = band.sim
    const frames: Frame[] = []
    const deframer = new Deframer('whoop5')
    await sim.connect()
    await sim.write('commandWrite', hello('whoop5').bytes, true)
    await sim.subscribe('data', (chunk) => frames.push(...deframer.push(chunk).frames))
    await sim.write('commandWrite', startHistory('whoop5', 2).bytes, true)
    await band.settle(20)
    const parsed = frames.map((f) => parseFrame(f))
    expect(parsed.flatMap((p) => (p.kind === 'event' ? [[p.id, p.time.unix]] : []))).toEqual([
      [57, wake],
      [60, wake],
    ])
    // Inside the batch, and counted in its packetCount.
    const start = parsed.findIndex((p) => p.kind === 'metadata' && p.meta === 'start')
    const endAt = parsed.findIndex((p) => p.kind === 'metadata' && p.meta === 'end')
    const end = parsed[endAt]
    expect(end?.kind === 'metadata' && end.meta === 'end' && end.packetCount).toBe(endAt - start - 1)
    // Acknowledged, the band lets go of them: the next batch has none.
    if (end?.kind === 'metadata' && end.meta === 'end') await sim.write('commandWrite', ackHistory('whoop5', 3, end).bytes, true)
    frames.length = 0
    await band.settle(20)
    expect(frames.map((f) => parseFrame(f)).some((p) => p.kind === 'event')).toBe(false)
  })
})

function bytesHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}
