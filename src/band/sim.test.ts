import { describe, expect, it } from 'vitest'
import { abortHistory, getDataRange, hello, startHistory } from './commands'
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
