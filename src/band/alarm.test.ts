import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import type { BandGeneration } from '@/lib/types'
import { nextWakeInstant } from './alarmtime'
import { bytesToHex } from './bytes'
import { ALARM_CAVEAT, ALARM_SHORT_NOTE, ALARM_STOP_HINT, ALARM_STOP_HINT_SHORT, ALARM_UNSUPPORTED_WHOOP4, BandClient, HANDED_OVER } from './client'
import type { AlarmEventNotice, BandBusyBoard, BandOwnerGuard, BandTimings } from './client'
import { CommandRefusedError, armAlarm, clearAlarm, readAlarm, testBuzz } from './commands'
import { Cmd } from './constants'
import type { WhoopGeneration } from './constants'
import { decodeFrame } from './framing'
import { BandLog } from './log'
import { SimTransport } from './sim'
import type { SimOptions } from './sim'
import type { NotifyHandler, SubscribeOptions, Transport, TransportRole } from './transport'

const FAST: BandTimings = {
  replyMs: 150,
  dataRangeMs: 300,
  historyIdleMs: 250,
  liveFlushMs: 40,
  keepAliveMs: 60_000,
  preHistoryMs: 0,
  ackRetryMs: [5, 5, 5],
  partialFrameMs: 100,
  probeFlushMs: 20,
  busyAfterEndMs: 250,
  busyAfterStartMs: 300,
  busyAfterRequestMs: 300,
  strayFrameBusyMs: 80,
  startWatchdogMs: 200,
  quietRetryMs: 20,
  maxRequests: 3,
  lastRequestAfterMs: 300,
  alarmReplyMs: 200,
  buzzReplyMs: 300,
  alarmQuietMs: 60,
}

/** 10:00 local on a fixed day. */
const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()

/** A time as this device writes it ("6:30 AM" in en-US), worked out apart from the code under test. */
const shown = (ms: number) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(ms)
/** The sentence that ends a refusal which a new connection may fix, while the band is still connected (no Reconnect button then). */
const RECONNECT = 'Open Advanced, tap Disconnect, connect again, and then'
const ALARM_CMDS = [Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME, Cmd.DISABLE_ALARM, Cmd.RUN_HAPTIC_PATTERN_MAVERICK]

/**
 * The simulator behind a transport that counts every write and can swallow some, as a band that
 * ignores them. `wire` 'whoop4' makes it claim to be a WHOOP 4.0 (it then never finishes the handshake).
 */
class Wrap implements Transport {
  readonly id = 'alarm-band'
  readonly sim: SimTransport
  /** Opcodes of every write that reached the band, oldest first. */
  readonly written: number[] = []
  swallow: ((cmd: number) => boolean) | null = null
  private readonly claims: WhoopGeneration

  constructor(sim: SimTransport, wire: WhoopGeneration = 'whoop5') {
    this.sim = sim
    this.claims = wire
  }

  get name() {
    return this.sim.name
  }

  get generation(): BandGeneration {
    return this.claims === 'whoop5' ? this.sim.generation : 'whoop4'
  }

  get wire(): WhoopGeneration {
    return this.claims
  }

  get connected() {
    return this.sim.connected
  }

  connect() {
    return this.sim.connect()
  }

  disconnect() {
    return this.sim.disconnect()
  }

  roles() {
    return this.sim.roles()
  }

  read(role: TransportRole) {
    return this.sim.read(role)
  }

  subscribe(role: TransportRole, handler: NotifyHandler, options?: SubscribeOptions) {
    return this.sim.subscribe(role, handler, options)
  }

  onDisconnect(handler: () => void) {
    return this.sim.onDisconnect(handler)
  }

  async write(role: TransportRole, bytes: Uint8Array, withResponse: boolean) {
    const decoded = decodeFrame(this.claims, bytes)
    const cmd = decoded.ok ? decoded.frame.cmd : -1
    if (this.swallow?.(cmd)) return
    this.written.push(cmd)
    return this.sim.write(role, bytes, withResponse)
  }

  count(cmd: number): number {
    return this.written.filter((c) => c === cmd).length
  }
}

let wall = T0
const clients: BandClient[] = []

function rig(simOptions: SimOptions = {}, options: { owner?: BandOwnerGuard; busyBoard?: BandBusyBoard; wire?: WhoopGeneration } = {}) {
  const sim = new SimTransport({ now: () => wall, historySeconds: 120, liveIntervalMs: 15, batchDelayMs: 0, endRepeatMs: 40, buzzMs: 15, ...simOptions })
  const band = new Wrap(sim, options.wire)
  const log = new BandLog({ persist: false })
  const client = new BandClient({
    now: () => wall,
    log,
    timings: FAST,
    ingest: async () => ({ minutes: 0, from: 0, to: 0, days: [] }),
    recompute: async () => undefined,
    ...(options.owner ? { owner: options.owner } : {}),
    busyBoard: options.busyBoard ?? null,
  })
  const events: AlarmEventNotice[] = []
  client.on('alarm', (event) => events.push(event))
  clients.push(client)
  const notes = () =>
    log
      .entries()
      .map((e) => e.text)
      .join('\n')
  return { sim, band, client, log, events, notes }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await sleep(5)
  }
}

/** Unix seconds of the next time the local clock reads `hhmm`, seen from `from`. */
function wakeOf(hhmm: string, from = T0): number {
  return (nextWakeInstant(hhmm, from) ?? 0) / 1000
}

beforeEach(async () => {
  wall = T0
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const client of clients.splice(0)) await client.disconnect()
})

describe('setting the band alarm', () => {
  it('arms the next 06:30 with one SET_ALARM_TIME, reads it back once, and says only what the band confirmed', async () => {
    const r = rig()
    expect(await r.client.connect(r.band)).toBe('ready')
    const before = r.band.written.length
    const result = await r.client.setAlarm('06:30')
    const wake = wakeOf('06:30')
    expect(result).toMatchObject({ outcome: 'confirmed', wakeUnix: wake, detail: null })
    expect(result.message).toBe(`The band accepted an alarm for ${shown(wake * 1000)} tomorrow. ${ALARM_CAVEAT} ${ALARM_STOP_HINT}`)
    expect(r.sim.alarm).toBe(wake)
    // One write per request: SET_ALARM_TIME, then GET_ALARM_TIME, and nothing else.
    expect(r.band.written.slice(before)).toEqual([Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME])
    // The exact frame of the builder: the record with the wake time as UTC unix seconds.
    const sent = r.sim.writes.find((w) => w.cmd === Cmd.SET_ALARM_TIME)
    expect(bytesToHex(sent?.bytes ?? new Uint8Array())).toBe(bytesToHex(armAlarm('whoop5', sent?.seq ?? 0, wake).bytes))
    // Every reply logged with its bytes, and the band's event 56.
    await until(() => r.events.some((e) => e.kind === 'alarm-set'))
    const notes = r.notes()
    expect(notes).toMatch(/alarm: SET_ALARM_TIME seq \d+ for .* \(\d+\), buzzing up to 120 s, firmware 50\.42\.1\.0, sent .*: answered success \(result 1, body 0401/)
    expect(notes).toMatch(/alarm: GET_ALARM_TIME seq \d+ slot 1, expecting .*: answered success .*raw aa01/)
    expect(notes).toContain('alarm event: the band stored an alarm (56)')
    expect(r.client.lastAlarmUnix).toBe(wake)
    expect(r.client.alarmBusy).toBe(false)
  })

  it('arms a time later today, and never one less than 2 minutes ahead', async () => {
    const r = rig()
    await r.client.connect(r.band)
    const soon = await r.client.setAlarm('10:30')
    expect(soon).toMatchObject({ outcome: 'confirmed', wakeUnix: T0 / 1000 + 1800 })
    expect(soon.message).toContain(`an alarm for ${shown(T0 + 1_800_000)} today.`)
    await sleep(70)
    // 10:01 is a minute away: tomorrow's 10:01.
    const tomorrow = await r.client.setAlarm('10:01')
    expect(tomorrow).toMatchObject({ outcome: 'confirmed', wakeUnix: wakeOf('10:01') })
    expect(tomorrow.wakeUnix).toBeGreaterThan(T0 / 1000 + 86_000)
    for (const bad of ['6:30', '25:00', 'soon']) {
      expect(await r.client.setAlarm(bad)).toMatchObject({ outcome: 'blocked', wakeUnix: null, message: `Choose a wake time in hours and minutes, like ${shown(wakeOf('06:30') * 1000)}.` })
    }
  })

  it('counts an accepted alarm whose read back shows another time, or an empty slot, as accepted and not confirmed', async () => {
    for (const fault of ['other-time', 'empty'] as const) {
      const r = rig({ faults: { alarmReadBack: fault } })
      await r.client.connect(r.band)
      const result = await r.client.setAlarm('06:30')
      expect(result.outcome).toBe('accepted')
      expect(result.message).toBe(`The band accepted an alarm for ${shown(wakeOf('06:30') * 1000)} tomorrow. Ember couldn't read the alarm back. ${ALARM_CAVEAT} ${ALARM_STOP_HINT}`)
      expect(r.notes()).toMatch(/read back unclear: the band reported \d+ with result success/)
      expect(r.band.count(Cmd.GET_ALARM_TIME)).toBe(1)
      await r.client.disconnect()
    }
  })

  it('reports a refusal with its reason: detail 10 when the band clock is past the time', async () => {
    const r = rig()
    await r.client.connect(r.band)
    // The band's clock jumps two hours ahead after the handshake checked it.
    r.sim.jumpClock(7200)
    const result = await r.client.setAlarm('10:30')
    expect(result).toMatchObject({ outcome: 'refused', detail: 10, wakeUnix: T0 / 1000 + 1800 })
    // The band is still connected, so the screen shows no Reconnect button: the way to a new connection goes through Advanced.
    expect(result.message).toBe(`The band didn't take the alarm: the time was not later than the band's own clock. Ember checks the band's clock when it connects. ${RECONNECT} set the alarm again.`)
    // No read back after a refusal, and nothing claimed.
    expect(r.band.count(Cmd.SET_ALARM_TIME)).toBe(1)
    expect(r.band.count(Cmd.GET_ALARM_TIME)).toBe(0)
    expect(r.sim.alarm).toBeNull()
    expect(r.client.lastAlarmUnix).toBeNull()

    const slot = rig({ faults: { alarmRefuse: 11 } })
    await slot.client.connect(slot.band)
    const refused = await slot.client.setAlarm('06:30')
    expect(refused).toMatchObject({ outcome: 'refused', detail: 11 })
    expect(refused.message).toContain("The band didn't take the alarm: the band did not accept the alarm slot.")
  })

  it('sends the 120-second buzz first, and the 30-second record once when the band refuses the length', async () => {
    const r = rig()
    await r.client.connect(r.band)
    const wake = wakeOf('06:30')
    await r.client.setAlarm('06:30')
    const first = r.sim.writes.find((w) => w.cmd === Cmd.SET_ALARM_TIME)
    expect(bytesToHex(first?.bytes ?? new Uint8Array())).toBe(bytesToHex(armAlarm('whoop5', first?.seq ?? 0, wake, 120).bytes))

    const short = rig({ faults: { alarmShortOnly: true } })
    await short.client.connect(short.band)
    const before = short.band.written.length
    const result = await short.client.setAlarm('06:30')
    expect(result).toMatchObject({ outcome: 'confirmed', wakeUnix: wake, detail: null })
    expect(result.message).toBe(`The band accepted an alarm for ${shown(wake * 1000)} tomorrow. ${ALARM_SHORT_NOTE} ${ALARM_CAVEAT} ${ALARM_STOP_HINT_SHORT}`)
    expect(short.band.written.slice(before)).toEqual([Cmd.SET_ALARM_TIME, Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME])
    const sets = short.sim.writes.filter((w) => w.cmd === Cmd.SET_ALARM_TIME)
    expect(sets.map((w) => bytesToHex(w.bytes))).toEqual([bytesToHex(armAlarm('whoop5', sets[0]?.seq ?? 0, wake, 120).bytes), bytesToHex(armAlarm('whoop5', sets[1]?.seq ?? 0, wake, 30).bytes)])
    expect(short.sim.alarm).toBe(wake)
    expect(short.notes()).toContain('alarm: the band refused a 120 s buzz (detail 4); sending the 30 s record instead')

    // Refused again: two writes at most, and the band's reason in words.
    const both = rig({ faults: { alarmShortOnly: true, alarmRefuse: 4 } })
    await both.client.connect(both.band)
    const start = both.band.written.length
    const refused = await both.client.setAlarm('06:30')
    expect(refused).toMatchObject({ outcome: 'refused', detail: 4 })
    expect(refused.message).toContain("The band didn't take the alarm: the band did not accept the buzz length.")
    expect(both.band.written.slice(start)).toEqual([Cmd.SET_ALARM_TIME, Cmd.SET_ALARM_TIME])

    // Any other refusal is not followed by the 30-second record.
    const clock = rig({ faults: { alarmRefuse: 11 } })
    await clock.client.connect(clock.band)
    const from = clock.band.written.length
    await clock.client.setAlarm('06:30')
    expect(clock.band.written.slice(from)).toEqual([Cmd.SET_ALARM_TIME])
  })

  it('treats no answer within the reply time as unknown, never accepted, and does not send it again', async () => {
    const r = rig({ faults: { alarmSilent: 1 } })
    await r.client.connect(r.band)
    const result = await r.client.setAlarm('06:30')
    expect(result).toMatchObject({ outcome: 'unknown', wakeUnix: wakeOf('06:30') })
    expect(result.message).toBe("The band didn't answer, so Ember can't tell whether the alarm was set. Keep a phone alarm, and set the alarm again while the band is connected.")
    expect(result.message).not.toContain('accepted')
    expect(r.band.count(Cmd.SET_ALARM_TIME)).toBe(1)
    expect(r.band.count(Cmd.GET_ALARM_TIME)).toBe(0)
    expect(r.notes()).toMatch(/alarm: SET_ALARM_TIME seq \d+ for .*: no answer within 0\.2 s/)
    // It may be armed: the test buzz keeps clear of it as if it were.
    expect(r.client.lastAlarmUnix).toBe(wakeOf('06:30'))
  })

  it('treats a link lost before the answer as unknown', async () => {
    const r = rig({ faults: { dropLinkOnAlarm: true } })
    await r.client.connect(r.band)
    const result = await r.client.setAlarm('06:30')
    expect(result.outcome).toBe('unknown')
    expect(result.message).toContain("The connection was lost before the band answered, so Ember can't tell whether the alarm was set.")
    expect(r.band.count(Cmd.SET_ALARM_TIME)).toBe(1)
    await until(() => r.client.state === 'disconnected')
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: 'Connect to the band to set its alarm.' })
  })

  it('sends nothing while a download runs, while the band may still be in a transfer, or right after history frames', async () => {
    const r = rig({ batchDelayMs: 5 })
    await r.client.connect(r.band)
    const sync = r.client.syncNow()
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: 'Wait for the download to finish, then set the alarm.' })
    expect(await r.client.clearAlarm()).toMatchObject({ outcome: 'blocked', message: 'Wait for the download to finish, then clear the alarm.' })
    expect(await r.client.testBuzz()).toMatchObject({ outcome: 'blocked', message: 'Wait for the download to finish, then test the buzz.' })
    expect((await sync).outcome).toBe('complete')
    // History frames arrived a moment ago: the band gets alarmQuietMs of quiet first.
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: 'The band is still sending history. Wait a few seconds, then set the alarm.' })
    await sleep(80)
    // An earlier transfer the band may still be in (this page's band-busy time).
    r.client.assumeBandBusy('a test')
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: 'The band is still finishing a download. Wait a few seconds, then set the alarm.' })
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })

  it('waits for a transfer another tab left open on the shared board', async () => {
    let left = 1000
    const board: BandBusyBoard = { left: () => left, extend: () => undefined, clear: () => undefined }
    const r = rig({}, { busyBoard: board })
    left = 0
    await r.client.connect(r.band)
    left = 1000
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: 'The band is still finishing a download. Wait a few seconds, then set the alarm.' })
    expect(r.band.count(Cmd.SET_ALARM_TIME)).toBe(0)
  })

  it('sends nothing in a tab that does not own the band', async () => {
    let owns = true
    const r = rig({}, { owner: { owns: () => owns, confirm: () => owns } })
    await r.client.connect(r.band)
    owns = false
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: HANDED_OVER })
    expect(await r.client.clearAlarm()).toMatchObject({ outcome: 'blocked', message: HANDED_OVER })
    expect(await r.client.testBuzz()).toMatchObject({ outcome: 'blocked', message: HANDED_OVER })
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })

  it('sends nothing when the band clock is off and would not take the time, and says that, not that it went unchecked', async () => {
    // A band that ignores SET_CLOCK keeps a clock a day off: Ember read it, set it, read it again, and found it still off.
    const r = rig({ clockErrorSeconds: -86_400 })
    r.band.swallow = (cmd) => cmd === Cmd.SET_CLOCK
    expect(await r.client.connect(r.band)).toBe('ready')
    expect(r.notes()).toContain('band clock still off after setting')
    const result = await r.client.setAlarm('06:30')
    expect(result).toMatchObject({ outcome: 'blocked', wakeUnix: null })
    expect(result.message).toBe("The band's clock isn't right, and the band didn't take the time from this device, so Ember didn't set the alarm. Keep a phone alarm.")
    expect(r.band.count(Cmd.SET_ALARM_TIME)).toBe(0)
    // A clear is never held back by the clock: it takes an alarm off a band whose clock is wrong.
    expect((await r.client.clearAlarm()).outcome).toBe('cleared')
    expect(r.band.count(Cmd.DISABLE_ALARM)).toBe(1)
  })

  it('sends nothing to a band whose clock counts from 1970 and would not take the time', async () => {
    // Ember decodes such a band's records with an offset of its own, which no alarm time is ever shifted by.
    const r = rig({ clockErrorSeconds: -(T0 / 1000 - 40_000_000) })
    r.band.swallow = (cmd) => cmd === Cmd.SET_CLOCK
    expect(await r.client.connect(r.band)).toBe('ready')
    expect(r.notes()).toMatch(/band clock still not set after setting; decoding with an offset of \d+ s/)
    expect((await r.client.setAlarm('06:30')).message).toBe("The band's clock isn't right, and the band didn't take the time from this device, so Ember didn't set the alarm. Keep a phone alarm.")
    expect((await r.client.testBuzz()).outcome).toBe('blocked')
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })

  it('sends nothing when the clock of this device is too wrong to copy to the band, and says so', async () => {
    // 2100 and later is outside the clock range Ember ever writes: setClock refuses before anything is sent.
    wall = Date.UTC(2100, 5, 10, 10, 0, 0)
    const r = rig({ clockErrorSeconds: 1800 })
    expect(await r.client.connect(r.band)).toBe('ready')
    expect(r.band.count(Cmd.SET_CLOCK)).toBe(0)
    expect((await r.client.setAlarm('06:30')).message).toBe(`The clock of this device looks wrong, so Ember didn't set the alarm. Correct the date and time of this device. ${RECONNECT} set the alarm.`)
    expect((await r.client.testBuzz()).message).toBe(`The clock of this device looks wrong, so Ember won't buzz the band. Correct the date and time of this device. ${RECONNECT} test the buzz.`)
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })

  it('says how to get a full connection in listen-only mode, without a Reconnect button to tap', async () => {
    const r = rig()
    expect(await r.client.listenOnly(r.band)).toBe('ready')
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'blocked', message: `Listen-only mode sends the band nothing. ${RECONNECT} set the alarm.` })
    expect(await r.client.testBuzz()).toMatchObject({ outcome: 'blocked', message: `Listen-only mode sends the band nothing. ${RECONNECT} test the buzz.` })
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })

  it('refuses a second alarm command while one waits for its answer, and a download waits for it', async () => {
    const r = rig({ faults: { alarmSilent: 1 } })
    await r.client.connect(r.band)
    const first = r.client.setAlarm('06:30')
    expect(r.client.alarmBusy).toBe(true)
    expect(await r.client.setAlarm('07:00')).toMatchObject({
      outcome: 'blocked',
      message: 'Ember is still waiting for the band to answer an earlier alarm command. Wait a few seconds, then try again.',
    })
    const sync = r.client.syncNow()
    await sleep(50)
    // Nothing asked of the band while the alarm command waits.
    expect(r.band.count(Cmd.SEND_HISTORICAL_DATA)).toBe(0)
    expect((await first).outcome).toBe('unknown')
    expect((await sync).outcome).toBe('complete')
    expect(r.notes()).toContain('download waits for the alarm command to finish')
    expect(r.band.count(Cmd.SET_ALARM_TIME)).toBe(1)
  })

  it('never writes an alarm command more than once per request, whatever the answer', async () => {
    const r = rig({ faults: { alarmSilent: 4 } })
    await r.client.connect(r.band)
    expect((await r.client.setAlarm('06:30')).outcome).toBe('unknown')
    expect((await r.client.clearAlarm()).outcome).toBe('not-confirmed')
    // The silent band never answered: the buzz rule keeps 10 minutes from the alarm that may be armed, so ask about another one.
    r.sim.faults.alarmSilent = 1
    const buzz = await r.client.testBuzz()
    expect(buzz.outcome).toBe('sent')
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([1, 0, 1, 1])
    // Answered ones too.
    expect((await r.client.setAlarm('07:00')).outcome).toBe('confirmed')
    expect((await r.client.clearAlarm()).outcome).toBe('cleared')
    expect((await r.client.testBuzz()).outcome).toBe('played')
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([2, 1, 2, 2])
  })

  it('says unsupported for a WHOOP 4.0, and the builders refuse its frames', async () => {
    const r = rig({}, { wire: 'whoop4' })
    await r.client.connect(r.band)
    expect(r.client.alarmSupport).toBe('whoop4')
    expect(await r.client.setAlarm('06:30')).toMatchObject({ outcome: 'unsupported', message: ALARM_UNSUPPORTED_WHOOP4 })
    expect(await r.client.clearAlarm()).toMatchObject({ outcome: 'unsupported', message: ALARM_UNSUPPORTED_WHOOP4 })
    expect(await r.client.testBuzz()).toMatchObject({ outcome: 'unsupported', message: ALARM_UNSUPPORTED_WHOOP4 })
    for (const build of [() => armAlarm('whoop4', 1, wakeOf('06:30')), () => readAlarm('whoop4', 1), () => clearAlarm('whoop4', 1), () => testBuzz('whoop4', 1)]) {
      expect(build).toThrow(CommandRefusedError)
    }
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })

  it('keeps alarm commands off the hand-sent path', async () => {
    const r = rig()
    await r.client.connect(r.band)
    await expect(r.client.sendCommand(Cmd.GET_ALARM_TIME, [0x04, 0x01])).rejects.toThrow(/sent only by setAlarm, clearAlarm and testBuzz/)
    await expect(r.client.sendCommand(Cmd.RUN_HAPTIC_PATTERN_MAVERICK, [0x01, 0x2f, 0x98, 0, 0, 0, 0, 0, 0, 0, 0, 0])).rejects.toBeInstanceOf(CommandRefusedError)
    expect(ALARM_CMDS.map((cmd) => r.band.count(cmd))).toEqual([0, 0, 0, 0])
  })
})

describe('clearing the band alarm', () => {
  it('clears slot 1 with 02 01 and says so only when the band confirms', async () => {
    const r = rig()
    await r.client.connect(r.band)
    await r.client.setAlarm('06:30')
    const result = await r.client.clearAlarm()
    expect(result).toMatchObject({ outcome: 'cleared', message: 'The band cleared its alarm. A buzz that is already running stops with a double tap on the band.' })
    expect(r.sim.alarm).toBeNull()
    expect(r.client.lastAlarmUnix).toBeNull()
    const sent = r.sim.writes.filter((w) => w.cmd === Cmd.DISABLE_ALARM)
    expect(sent.map((w) => bytesToHex(w.bytes))).toEqual([bytesToHex(clearAlarm('whoop5', sent[0]?.seq ?? 0).bytes)])
    await until(() => r.events.some((e) => e.kind === 'alarm-cleared'))
  })

  it('says it may still go off when the band does not confirm', async () => {
    const r = rig({ faults: { alarmSilent: 1 } })
    await r.client.connect(r.band)
    const result = await r.client.clearAlarm()
    expect(result).toMatchObject({ outcome: 'not-confirmed', message: "The band didn't confirm that it cleared the alarm, so it may still go off. Keep the band connected and try again." })
  })
})

describe('the test buzz', () => {
  it('treats PENDING as interim and says played only on the final reply with detail 5', async () => {
    const r = rig()
    await r.client.connect(r.band)
    const result = await r.client.testBuzz()
    expect(result).toMatchObject({ outcome: 'played', message: 'The band played the test buzz.' })
    expect(r.notes()).toMatch(/RUN_HAPTIC_PATTERN_MAVERICK seq \d+ answered PENDING \(an interim answer\), raw aa01/)
    expect(r.band.count(Cmd.RUN_HAPTIC_PATTERN_MAVERICK)).toBe(1)
    await until(() => r.events.some((e) => e.kind === 'buzz-ended'))
    expect(r.events.map((e) => [e.kind, e.cause, e.stored])).toEqual([
      ['buzz-started', undefined, false],
      ['buzz-ended', 'expired', false],
    ])
  })

  it('says sent but not confirmed when the final reply does not come', async () => {
    const r = rig({ faults: { buzzNoFinal: true } })
    await r.client.connect(r.band)
    const result = await r.client.testBuzz()
    expect(result).toMatchObject({ outcome: 'sent', message: "Ember sent the test buzz, but the band didn't confirm the buzz." })
    expect(r.band.count(Cmd.RUN_HAPTIC_PATTERN_MAVERICK)).toBe(1)
  })

  it("sends no buzz unless this connection found the band clock right, because its distance from the alarm is measured on this device's clock", async () => {
    // The band's clock runs 30 minutes ahead and the band ignores SET_CLOCK.
    const r = rig({ clockErrorSeconds: 1800 })
    r.band.swallow = (cmd) => cmd === Cmd.SET_CLOCK
    expect(await r.client.connect(r.band)).toBe('ready')
    expect(r.notes()).toMatch(/band clock is 1800\.0 s off: setting it/)
    const off = "The band's clock isn't right, and the band didn't take the time from this device, so Ember won't buzz the band. Ember tries to set the band's clock each time it connects."
    expect(await r.client.testBuzz()).toMatchObject({ outcome: 'blocked', message: off })
    // An alarm for 10:40 by this device's clock, armed while the band's clock was right, runs at
    // 10:10 by it now: at 10:09 a buzz would land on it, though it looks 31 minutes away here.
    wall = T0 + 9 * 60_000
    expect(await r.client.testBuzz({ alarmAt: Math.round((T0 + 40 * 60_000) / 1000) })).toMatchObject({ outcome: 'blocked', message: off })
    expect(r.band.count(Cmd.RUN_HAPTIC_PATTERN_MAVERICK)).toBe(0)
  })

  it('refuses within 10 minutes of an armed alarm, and below 20 % battery', async () => {
    const r = rig()
    await r.client.connect(r.band)
    expect((await r.client.setAlarm('10:05')).outcome).toBe('confirmed')
    const near = "The band's alarm is due within 10 minutes, so Ember won't buzz the band now: a buzz could get in the way of the alarm."
    expect(await r.client.testBuzz()).toMatchObject({ outcome: 'blocked', message: near })
    await r.client.clearAlarm()
    // An alarm the caller knows about counts too: 9 minutes away is too close, 11 is not.
    expect(await r.client.testBuzz({ alarmAt: T0 / 1000 + 540 })).toMatchObject({ outcome: 'blocked', message: near })
    expect((await r.client.testBuzz({ alarmAt: T0 / 1000 + 660 })).outcome).toBe('played')

    const low = rig({ batteryPct: 15 })
    await low.client.connect(low.band)
    expect(await low.client.testBuzz()).toMatchObject({ outcome: 'blocked', message: "The band's battery is below 20 %, so Ember won't buzz it. Charge the band, then try again." })
    expect(low.band.count(Cmd.RUN_HAPTIC_PATTERN_MAVERICK)).toBe(0)
  })
})

describe('alarm events', () => {
  it('hands on event 57 that the band kept while nobody listened, stamped when the alarm ran', async () => {
    const r = rig()
    await r.client.connect(r.band)
    const result = await r.client.setAlarm('10:05')
    const wake = result.wakeUnix ?? 0
    await r.client.disconnect()
    // The band runs its alarm on its own, out of reach.
    wall = (wake + 60) * 1000
    r.sim.checkAlarm()
    await r.client.connect(r.band)
    r.events.length = 0
    expect((await r.client.syncNow()).outcome).toBe('complete')
    const ran = r.events.find((e) => e.kind === 'alarm-ran')
    expect(ran).toMatchObject({ kind: 'alarm-ran', bandUnix: wake, plausible: true, stored: true })
    expect(r.notes()).toMatch(/alarm event: the band's alarm ran \(57\), stamped .*, kept by the band and sent in a download/)
  })
})
