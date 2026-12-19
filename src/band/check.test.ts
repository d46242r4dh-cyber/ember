/**
 * The band check: rows a screen shows one by one, built from what a connection learned with the
 * commands it sends anyway, and the one log line per connection that is also pinned into the log
 * export's header. First from facts, then from simulated connections.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { ingestSamples } from '@/lib/health/store'
import { BandClient } from './client'
import type { BandTimings, BandWork } from './client'
import { CHECK_LIVE_MS, RECENT_RECORDING_MS, SECONDS_PER_PAGE_ESTIMATE, buildBandCheck, dayTimeWords, newCheckFacts, waitingHours } from './check'
import type { BandCheck, BandCheckRow, CheckFacts } from './check'
import { Cmd } from './constants'
import { decodeFrame } from './framing'
import { BandLog } from './log'
import { SimTransport } from './sim'
import { saveDevice } from './store'
import type { SimOptions } from './sim'

const T0 = new Date(2026, 11, 19, 7, 30, 0).getTime()
const HOUR = 3_600_000

function facts(patch: Partial<CheckFacts> = {}): CheckFacts {
  return { ...newCheckFacts(T0 - 2000, 'whoop5', null), ...patch }
}

function row(check: BandCheck, key: BandCheckRow['key']): BandCheckRow {
  const found = check.rows.find((r) => r.key === key)
  if (!found) throw new Error(`no ${key} row`)
  return found
}

/** A connection where everything works: what the owner's band said on a good morning. */
const WORKING: Partial<CheckFacts> = {
  firmware: '50.41.1.0',
  serviceBattery: 62,
  helloBattery: 61.6,
  clockState: 'agrees',
  clockOffsetSeconds: 0.42,
  commands: 'working',
  newestUnix: Math.floor((T0 - 40_000) / 1000),
  pagesWaiting: 240,
  live: 'arriving',
  lastDownload: { outcome: 'complete', at: T0 - 2 * HOUR, records: 1900 },
}

describe('buildBandCheck', () => {
  it('shows a band that works row by row, with nothing to explain', () => {
    const check = buildBandCheck(facts(WORKING), T0, false)
    expect(check.rows.map((r) => [r.label, r.value, r.status])).toEqual([
      ['Software', '50.41.1.0', 'ok'],
      ['Battery', '62 %', 'ok'],
      ['Clock', 'Right', 'ok'],
      ['Answers Ember', 'Yes', 'ok'],
      ['Recording', 'Yes, newest data just now', 'ok'],
      ['Waiting to download', 'About 1 hour of recording (an estimate)', 'ok'],
      ['Live heart rate', 'Arriving', 'ok'],
      ['Last download', 'Finished, 2 h ago', 'ok'],
    ])
    // A meaning only where something is wrong.
    expect(check.rows.every((r) => r.meaning === null)).toBe(true)
    expect(check).toMatchObject({
      running: false,
      firmware: '50.41.1.0',
      battery: { percent: 62, source: 'battery service' },
      clock: { state: 'agrees', offsetSeconds: 0.4, stopped: false },
      commands: 'working',
      recording: { newestAt: Math.floor((T0 - 40_000) / 1000) * 1000, recent: true },
      waiting: { pages: 240, hours: 1, estimate: true },
      liveHeartRate: true,
    })
    expect(check.line).toBe(
      `band check: firmware 50.41.1.0, battery 62 % (battery service), clock agreed (+0.4 s), commands working, recording yes (newest ${new Date(Math.floor((T0 - 40_000) / 1000) * 1000).toISOString()}), waiting 240 pages (about 1.0 h, an estimate), live heart rate arriving, last download complete at ${new Date(T0 - 2 * HOUR).toISOString()}`,
    )
  })

  it('gives one battery number: the battery service when this connection read it, else the hello, never both', () => {
    expect(buildBandCheck(facts({ serviceBattery: 62, helloBattery: 61.6 }), T0, false).battery).toEqual({ percent: 62, source: 'battery service' })
    expect(buildBandCheck(facts({ helloBattery: 61.6 }), T0, false).battery).toEqual({ percent: 62, source: 'hello' })
    expect(buildBandCheck(facts({ helloBattery: 12.4 }), T0, false).rows.find((r) => r.key === 'battery')).toMatchObject({ value: '12 %', status: 'warn', meaning: 'Charge the band soon: a band that runs flat stops recording.' })
    // A WHOOP 4.0's battery service may report a constant 100: its own reply comes first there.
    expect(buildBandCheck({ ...facts({ serviceBattery: 100, helloBattery: 54.2 }), wire: 'whoop4' }, T0, false).battery).toEqual({ percent: 54, source: 'hello' })
    const line = buildBandCheck(facts({ serviceBattery: 62, helloBattery: 61.6 }), T0, false).line
    expect(line).toContain('battery 62 % (battery service)')
    expect(line).not.toContain('61')
    expect(buildBandCheck(facts(), T0, false).rows[1]).toMatchObject({ value: 'Not reported', status: 'unknown' })
  })

  it('says when the clock was set, had stopped, or would not take the time', () => {
    const set = buildBandCheck(facts({ ...WORKING, clockState: 'set', clockOffsetSeconds: -42.46 }), T0, false)
    expect(row(set, 'clock')).toEqual({ key: 'clock', label: 'Clock', value: 'Was off; set just now', status: 'ok', meaning: null })
    expect(set.clock).toEqual({ state: 'set', offsetSeconds: -42.5, stopped: false })
    expect(set.line).toContain('clock set now (was -42.5 s off)')

    const stopped = buildBandCheck(facts({ ...WORKING, clockState: 'set', clockStopped: true, clockOffsetSeconds: null }), T0, false)
    expect(row(stopped, 'clock')).toMatchObject({ value: 'Had stopped; set just now', status: 'warn' })
    expect(row(stopped, 'clock').meaning).toMatch(/^The band's clock had stopped, which usually means it was not recording/)
    expect(stopped.line).toContain('clock set now (it had stopped)')

    const offset = buildBandCheck(facts({ ...WORKING, clockState: 'offset' }), T0, false)
    expect(row(offset, 'clock')).toMatchObject({ value: 'Would not take the time', status: 'warn' })
    expect(offset.line).toContain('clock would not take the time')
    expect(row(buildBandCheck(facts(), T0, true), 'clock')).toMatchObject({ value: 'Not read', status: 'unknown', meaning: null })
  })

  it('says what a clock that would not take the time means, and claims a correction only where Ember makes one', () => {
    // A clock that is merely off keeps its times: Ember shifts nothing (clockOffsetFor gives 0).
    const ahead = buildBandCheck(facts({ ...WORKING, clockState: 'offset', clockOffsetSeconds: 1800.24 }), T0, false)
    expect(row(ahead, 'clock')).toEqual({
      key: 'clock',
      label: 'Clock',
      value: 'Would not take the time',
      status: 'warn',
      meaning:
        "The band's clock is about 30 minutes ahead of this device and didn't take the time from it, so its records carry times about 30 minutes off. Ember won't set the band's alarm or buzz it until its clock is right.",
    })
    expect(ahead.line).toContain('clock would not take the time (was +1800.2 s off, times kept)')
    const behind = buildBandCheck(facts({ ...WORKING, clockState: 'offset', clockOffsetSeconds: -42.4 }), T0, false)
    expect(row(behind, 'clock').meaning).toMatch(/^The band's clock is about 42 seconds behind this device and didn't take the time from it, so its records carry times about 42 seconds off\./)
    const hours = buildBandCheck(facts({ ...WORKING, clockState: 'offset', clockOffsetSeconds: -3 * 3600 }), T0, false)
    expect(row(hours, 'clock').meaning).toMatch(/^The band's clock is about 3 hours behind this device/)
    for (const check of [ahead, behind, hours]) expect(row(check, 'clock').meaning).not.toMatch(/corrects/)
    // A clock that counts from 1970: Ember does shift its times, and says so.
    const shifted = buildBandCheck(facts({ ...WORKING, clockState: 'offset', clockStopped: true, clockShifted: true, clockOffsetSeconds: null }), T0, false)
    expect(row(shifted, 'clock').meaning).toBe("Ember corrects the band's times itself, so older records may carry wrong times. Ember won't set the band's alarm or buzz it until its clock is right.")
    expect(shifted.line).toContain('clock would not take the time (times shifted by Ember)')
    // A WHOOP 4.0 has no alarm Ember sets, so its meaning leaves the alarm out.
    const whoop4 = buildBandCheck({ ...facts({ ...WORKING, clockState: 'offset', clockOffsetSeconds: 1800 }), wire: 'whoop4' }, T0, false)
    expect(row(whoop4, 'clock').meaning).not.toMatch(/alarm/)
  })

  it('tells a refused command channel from one that does not answer', () => {
    const refused = buildBandCheck(facts({ commands: 'refused' }), T0, false)
    expect(row(refused, 'commands')).toMatchObject({ label: 'Answers Ember', value: 'No: not paired', status: 'warn' })
    expect(row(refused, 'commands').meaning).toMatch(/until it accepts it as paired/)
    expect(refused.line).toContain('commands refused (not paired)')
    const silent = buildBandCheck(facts({ commands: 'no-reply' }), T0, false)
    expect(row(silent, 'commands')).toMatchObject({ value: 'No answer', status: 'warn' })
    // It names no button: the screen offers Reconnect, or Connect where only the chooser finds the band.
    expect(row(silent, 'commands').meaning).toBe('The band connected but did not answer. Hold it close to this device and connect again.')
    expect(silent.line).toContain('commands no reply')
  })

  it('says when the band has recorded nothing lately, and how much waits, as an estimate', () => {
    const newest = T0 - 3 * 24 * HOUR
    const check = buildBandCheck(facts({ ...WORKING, newestUnix: newest / 1000, pagesWaiting: 0 }), T0, false)
    expect(row(check, 'recording')).toMatchObject({ value: `Nothing new since ${dayTimeWords(newest)}`, status: 'warn' })
    expect(row(check, 'recording').meaning).toMatch(/stored nothing new for more than 6 hours/)
    expect(row(check, 'waiting')).toMatchObject({ value: 'Nothing', status: 'ok' })
    expect(check.recording.recent).toBe(false)
    expect(check.line).toContain(`recording no (newest ${new Date(newest).toISOString()})`)
    // Six hours is still recent.
    expect(buildBandCheck(facts({ newestUnix: (T0 - RECENT_RECORDING_MS) / 1000 }), T0, false).recording.recent).toBe(true)

    // Hours as pages x 15 s, labelled an estimate.
    expect(SECONDS_PER_PAGE_ESTIMATE).toBe(15)
    expect(waitingHours(5760)).toBe(24)
    const days = buildBandCheck(facts({ pagesWaiting: 5760 * 3 + 240 * 2 }), T0, false)
    expect(days.waiting).toEqual({ pages: 17_760, hours: 74, estimate: true })
    expect(row(days, 'waiting').value).toBe('About 3 days, 2 hours of recording (an estimate)')
    expect(row(buildBandCheck(facts({ pagesWaiting: 160 }), T0, false), 'waiting').value).toBe('About 40 minutes of recording (an estimate)')
    expect(row(buildBandCheck(facts(), T0, false), 'waiting')).toMatchObject({ value: 'Not known', status: 'unknown' })
  })

  it('says whether live heart rate arrived', () => {
    const silent = buildBandCheck(facts({ live: 'silent' }), T0, false)
    expect(row(silent, 'liveHeartRate')).toMatchObject({ value: 'Not arriving', status: 'warn', meaning: `Live heart rate was switched on, but none arrived within ${CHECK_LIVE_MS / 1000} seconds.` })
    expect(silent.liveHeartRate).toBe(false)
    expect(silent.line).toContain('live heart rate on but silent')
    expect(row(buildBandCheck(facts({ live: 'not-on' }), T0, false), 'liveHeartRate')).toMatchObject({ value: 'Not switched on', status: 'warn' })
    expect(row(buildBandCheck(facts(), T0, true), 'liveHeartRate')).toMatchObject({ value: 'Checking', status: 'unknown' })
    expect(buildBandCheck(facts(), T0, false).liveHeartRate).toBeNull()
  })

  it('shows how the last download ended, and explains one that did not finish', () => {
    expect(row(buildBandCheck(facts(), T0, false), 'lastDownload')).toMatchObject({ value: 'None yet', status: 'unknown' })
    const damaged = buildBandCheck(facts({ lastDownload: { outcome: 'damaged', at: T0 - 30 * 60_000, records: 300 } }), T0, false)
    expect(row(damaged, 'lastDownload')).toMatchObject({ value: 'Stopped: parts arrived damaged, 30 min ago', status: 'warn' })
    expect(row(damaged, 'lastDownload').meaning).toMatch(/the next download continues from there/)
    expect(row(buildBandCheck(facts({ lastDownload: { outcome: 'link-lost', at: T0 - 3 * 24 * HOUR, records: 10 } }), T0, false), 'lastDownload').value).toBe('Interrupted: the connection dropped, 3 days ago')
  })

  it('says when the last sync ended for a record an earlier version kept without how it ended, never "None yet"', () => {
    // The live version kept only lastSyncAt (a download that finished or went quiet).
    const old = buildBandCheck(facts({ lastSyncAt: T0 - 59 * 60_000 }), T0, false)
    expect(row(old, 'lastDownload')).toEqual({ key: 'lastDownload', label: 'Last download', value: 'Synced, 59 min ago', status: 'ok', meaning: null })
    expect(old.lastSyncAt).toBe(T0 - 59 * 60_000)
    expect(old.line).toContain(`last sync at ${new Date(T0 - 59 * 60_000).toISOString()} (how it ended was not recorded)`)
    expect(old.line).not.toContain('no download yet')
    // How the last download ended wins when the record has it.
    const both = buildBandCheck(facts({ lastSyncAt: T0 - 59 * 60_000, lastDownload: { outcome: 'quiet', at: T0 - 5 * 60_000, records: 40 } }), T0, false)
    expect(row(both, 'lastDownload').value).toBe('Stopped early: the band went quiet, 5 min ago')
    // Neither: none yet.
    expect(row(buildBandCheck(facts({ lastSyncAt: null }), T0, false), 'lastDownload').value).toBe('None yet')
  })
})

// -------------------------------------------------------------- from simulated connections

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
  checkLiveMs: 150,
}

const open: BandClient[] = []

function rig(simOptions: SimOptions = {}, timings: Partial<BandTimings> = {}, log = new BandLog({ persist: false })) {
  const sim = new SimTransport({ now: () => T0, historySeconds: 600, liveIntervalMs: 15, batchDelayMs: 0, endRepeatMs: 40, ...simOptions })
  const client = new BandClient({ now: () => T0, log, timings: { ...FAST, ...timings }, ingest: ingestSamples, recompute: async () => undefined })
  const work: BandWork[] = []
  client.on('work', (w) => work.push(w))
  open.push(client)
  const checkLines = () => log.entries().filter((e) => e.text.startsWith('band check: ')).map((e) => e.text)
  return { sim, log, client, work, checkLines }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const finished = (client: BandClient) => client.check !== null && !client.check.running

beforeEach(async () => {
  await Promise.all([db.hrMinutes.clear(), db.rawChunks.clear(), db.devices.clear(), db.kv.clear()])
})

afterEach(async () => {
  for (const client of open.splice(0)) await client.disconnect()
})

describe('the band check of a simulated connection', () => {
  it('finds a band that works, logs one line per connection and pins it into the export header', async () => {
    const r = rig({ batteryPct: 71 })
    expect(r.client.check).toBeNull()
    expect(await r.client.connect(r.sim)).toBe('ready')
    await until(() => finished(r.client))
    const check = r.client.check as BandCheck
    expect(check).toMatchObject({
      firmware: '50.42.1.0',
      battery: { percent: 71, source: 'battery service' },
      clock: { state: 'agrees', stopped: false },
      commands: 'working',
      recording: { recent: true },
      live: 'arriving',
      liveHeartRate: true,
      lastDownload: null,
    })
    // 600 s of history in pages of about 14 s.
    expect(check.waiting?.pages).toBeGreaterThan(30)
    expect(check.waiting?.estimate).toBe(true)
    expect(check.rows.filter((r) => r.status === 'warn')).toEqual([])
    expect(r.checkLines()).toEqual([check.line])
    expect(r.log.export(T0).split('\n')).toContain(`Band check: ${check.line.replace(/^band check: /, '')}`)
    // The check was band work while it ran, and ended.
    expect(r.work[0]).toEqual({ download: false, alarm: false, check: true })
    expect(r.client.work).toEqual({ download: false, alarm: false, check: false })

    // After a download, the next connection's check shows how it ended, in a line of its own.
    expect((await r.client.syncNow()).outcome).toBe('complete')
    await until(() => r.client.device?.lastDownload !== undefined)
    await r.client.disconnect()
    expect(await r.client.connect(r.sim)).toBe('ready')
    await until(() => finished(r.client))
    expect(r.client.check?.lastDownload).toMatchObject({ outcome: 'complete', records: 600 })
    expect(r.client.check?.rows.find((x) => x.key === 'lastDownload')).toMatchObject({ value: 'Finished, just now', status: 'ok' })
    expect(r.client.check?.waiting?.pages).toBe(0)
    expect(r.checkLines()).toHaveLength(2)
  })

  it('shows the last sync of a record an earlier version of Ember wrote, until a download of this one ends', async () => {
    const r = rig()
    await saveDevice(r.sim.id, { name: r.sim.name, generation: 'sim', lastSyncAt: T0 - 59 * 60_000 })
    expect(await r.client.connect(r.sim)).toBe('ready')
    await until(() => finished(r.client))
    expect(r.client.check?.rows.find((x) => x.key === 'lastDownload')).toMatchObject({ value: 'Synced, 59 min ago', status: 'ok' })
    expect(r.checkLines()[0]).toContain('(how it ended was not recorded)')
    expect((await r.client.syncNow()).outcome).toBe('complete')
    await until(() => r.client.check?.lastDownload !== null)
    expect(r.client.check?.rows.find((x) => x.key === 'lastDownload')).toMatchObject({ value: 'Finished, just now', status: 'ok' })
  })

  it('finds a clock that was off and sets it', async () => {
    const r = rig({ clockErrorSeconds: 95 })
    await r.client.connect(r.sim)
    await until(() => finished(r.client))
    expect(r.client.check?.clock).toEqual({ state: 'set', offsetSeconds: 95, stopped: false })
    expect(r.client.check?.rows.find((x) => x.key === 'clock')).toMatchObject({ value: 'Was off; set just now', status: 'ok' })
    expect(r.checkLines()[0]).toContain('clock set now (was +95.0 s off)')
  })

  it('finds a clock that is off and would not take the time, and does not claim to correct its times', async () => {
    // The band's clock runs 30 minutes ahead and the band ignores SET_CLOCK.
    const r = rig({ clockErrorSeconds: 1800 })
    const write = r.sim.write.bind(r.sim)
    r.sim.write = async (role, bytes, withResponse) => {
      const decoded = decodeFrame('whoop5', bytes)
      if (decoded.ok && decoded.frame.cmd === Cmd.SET_CLOCK) return
      return write(role, bytes, withResponse)
    }
    expect(await r.client.connect(r.sim)).toBe('ready')
    await until(() => finished(r.client))
    // Decoded with an offset of 0 s: the band's times are kept as it wrote them.
    expect(r.log.entries().map((e) => e.text)).toContain('band clock still off after setting; decoding with an offset of 0 s')
    expect(r.client.check?.clock).toEqual({ state: 'offset', offsetSeconds: 1800, stopped: false })
    const clock = r.client.check?.rows.find((x) => x.key === 'clock')
    expect(clock).toMatchObject({ value: 'Would not take the time', status: 'warn' })
    expect(clock?.meaning).toMatch(/^The band's clock is about 30 minutes ahead of this device and didn't take the time from it, so its records carry times about 30 minutes off\./)
    expect(clock?.meaning).not.toMatch(/corrects/)
    expect(r.checkLines()[0]).toContain('clock would not take the time (was +1800.0 s off, times kept)')
  })

  it('finds a clock that had stopped, which says the band was not recording', async () => {
    // The band counts from 1970, as after running flat.
    const r = rig({ clockErrorSeconds: -(T0 / 1000 - 5000) })
    await r.client.connect(r.sim)
    await until(() => finished(r.client))
    expect(r.client.check?.clock).toEqual({ state: 'set', offsetSeconds: null, stopped: true })
    expect(r.client.check?.rows.find((x) => x.key === 'clock')).toMatchObject({ value: 'Had stopped; set just now', status: 'warn' })
  })

  it('finds a command channel the band refuses for lack of pairing', async () => {
    const r = rig({ faults: { refuseBond: true } })
    expect(await r.client.connect(r.sim)).toBe('error')
    await until(() => finished(r.client))
    expect(r.client.check?.commands).toBe('refused')
    expect(r.client.check?.rows.find((x) => x.key === 'commands')).toMatchObject({ value: 'No: not paired', status: 'warn' })
    expect(r.checkLines()).toHaveLength(1)
    expect(r.checkLines()[0]).toContain('commands refused (not paired)')
    expect(r.client.work.check).toBe(false)
  })

  it('finds a band that connects and never answers', async () => {
    const r = rig({ faults: { silent: true } })
    expect(await r.client.connect(r.sim)).toBe('error')
    await until(() => finished(r.client))
    expect(r.client.check?.commands).toBe('no-reply')
    expect(r.client.check?.rows.find((x) => x.key === 'commands')).toMatchObject({ value: 'No answer', status: 'warn' })
    expect(r.client.work.check).toBe(false)
  })

  it('finds a band that has recorded nothing for days, and the download then says so', async () => {
    const stopped = T0 - 3 * 24 * HOUR
    const r = rig({ historySeconds: 0, stoppedRecordingAt: stopped })
    await r.client.connect(r.sim)
    await until(() => finished(r.client))
    const check = r.client.check as BandCheck
    expect(check.recording).toEqual({ newestAt: Math.floor(stopped / 1000) * 1000, recent: false })
    expect(check.rows.find((x) => x.key === 'recording')).toMatchObject({ value: `Nothing new since ${dayTimeWords(Math.floor(stopped / 1000) * 1000)}`, status: 'warn' })
    expect(check.waiting).toMatchObject({ pages: 0 })
    const result = await r.client.syncNow()
    expect(result.records).toBe(0)
    expect(result.message).toBe(
      `Up to date: the band had nothing waiting to download. The newest recording on the band is from ${dayTimeWords(Math.floor(stopped / 1000) * 1000)}. Wear it with the battery charged and sync again later.`,
    )
  })

  it('waits a while for live heart rate, then says it did not arrive', async () => {
    const r = rig({ liveIntervalMs: 3_600_000 })
    await r.client.connect(r.sim)
    expect(r.client.check?.running).toBe(true)
    expect(r.client.work.check).toBe(true)
    await until(() => finished(r.client))
    expect(r.client.check?.live).toBe('silent')
    expect(r.client.check?.rows.find((x) => x.key === 'liveHeartRate')).toMatchObject({ value: 'Not arriving', status: 'warn' })
    expect(r.client.work.check).toBe(false)
  })

  it('ends with the connection when the link goes while it waits for live heart rate', async () => {
    const r = rig({ liveIntervalMs: 3_600_000 }, { checkLiveMs: 60_000 })
    await r.client.connect(r.sim)
    expect(r.client.work.check).toBe(true)
    await r.client.disconnect()
    expect(r.client.work.check).toBe(false)
    expect(r.client.check?.running).toBe(false)
    expect(r.client.check?.live).toBe('not-checked')
    expect(r.checkLines()).toHaveLength(1)
  })
})

describe('the log of a long simulated download', () => {
  it("keeps the connection's notes in the export, whatever the number of batches", async () => {
    // A small log, so a hundred batches do what thousands do to the real one. Batches of 20 s, longer
    // than a page of the band's memory, as on a real band (each end of batch then has a token of its own).
    const log = new BandLog({ persist: false, capacity: 80, trafficCapacity: 40 })
    const r = rig({ historySeconds: 2000, recordsPerBatch: 20, consoleLinesPerBatch: 2 }, {}, log)
    await r.client.connect(r.sim)
    await until(() => finished(r.client))
    const result = await r.client.syncNow()
    expect(result.outcome).toBe('complete')
    expect(result.batches).toBe(100)
    const text = log.export(T0)
    for (const note of ['connected to "WHOOP', 'hello: firmware 50.42.1.0', 'data range: ', 'band check: firmware 50.42.1.0', 'download ended: complete']) {
      expect(text, note).toContain(note)
    }
    expect(text).toContain('Band check: firmware 50.42.1.0')
    // The newest batches are there too, kept apart within their own limit.
    const body = text.split('\n').slice(text.split('\n').indexOf('----') + 1)
    const traffic = body.filter((line) => /\[batch: |HISTORICAL_DATA_RESULT|HISTORY_(START|END)|CONSOLE/.test(line))
    expect(traffic.length).toBeGreaterThan(0)
    expect(traffic.length).toBeLessThanOrEqual(40)
    // Every acknowledgement went out, though only the newest are in the log.
    expect(r.sim.writes.filter((w) => w.cmd === 23)).toHaveLength(100)
  }, 15_000)
})
