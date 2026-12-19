import { describe, expect, it } from 'vitest'
import { MINUTE_MS, addDays, startOfDayMs } from '@/lib/dates'
import { heartZones, timeInZones } from '@/lib/health/zones'
import type { DailyHealth, HrMinute, ISODate } from '@/lib/types'
import {
  dayBounds,
  dayHeart,
  effectLabel,
  formatAgo,
  formatEta,
  formatRange,
  formatSpan,
  generationLabel,
  heartDomain,
  hoursClock,
  liveLine,
  lowestSustainedHr,
  mainSleep,
  nightTimeline,
  recoveryBreakdown,
  supportOverride,
  syncProgressLine,
  syncSummary,
  trend,
  trendSpan,
  zoneBands,
  zoneSegments,
} from './logic'

const DAY: ISODate = '2026-06-10'
const T0 = startOfDayMs(DAY)

function minute(t: number, hr: number, motion: number, n = 60): HrMinute {
  return { t, hr, hrMin: Math.max(0, hr - 3), hrMax: hr + 4, n, rrN: 0, rrSsd: 0, rrSsdN: 0, rrMean: hr > 0 ? 60000 / hr : 0, motion, src: 'history' }
}

/** A run of minute rows starting at `start`; `at(i)` gives heart rate and movement of minute i. */
function run(start: number, count: number, at: (i: number) => { hr: number; motion: number; n?: number }): HrMinute[] {
  return Array.from({ length: count }, (_, i) => {
    const v = at(i)
    return minute(start + i * MINUTE_MS, v.hr, v.motion, v.n ?? 60)
  })
}

function daily(date: ISODate, patch: Partial<DailyHealth> = {}): DailyHealth {
  return { date, restingHr: 54, hrvMs: 60, sleepMin: 440, sleepScore: 85, computedAt: 0, ...patch }
}

describe('time in words', () => {
  it('says how long ago', () => {
    const now = 1_800_000_000_000
    expect(formatAgo(now - 20_000, now)).toBe('just now')
    expect(formatAgo(now - 12 * MINUTE_MS, now)).toBe('12 min ago')
    expect(formatAgo(now - 3 * 60 * MINUTE_MS, now)).toBe('3 h ago')
    expect(formatAgo(now - 25 * 60 * MINUTE_MS, now)).toBe('yesterday')
    expect(formatAgo(now - 4 * 24 * 60 * MINUTE_MS, now)).toBe('4 days ago')
    // A clock that ran ahead must not print a negative age.
    expect(formatAgo(now + 5 * MINUTE_MS, now)).toBe('just now')
    expect(formatAgo(undefined, now)).toBe('')
    expect(formatAgo(Number.NaN, now)).toBe('')
  })

  it('names a span in its two largest units', () => {
    expect(formatSpan((3 * 24 + 2) * 60 * MINUTE_MS)).toBe('3 days, 2 hours')
    expect(formatSpan(24 * 60 * MINUTE_MS)).toBe('1 day')
    expect(formatSpan(130 * MINUTE_MS)).toBe('2 hours, 10 minutes')
    expect(formatSpan(MINUTE_MS)).toBe('1 minute')
    expect(formatSpan(10_000)).toBe('less than a minute')
    expect(formatSpan(Number.POSITIVE_INFINITY)).toBe('less than a minute')
  })

  it('writes a range, shorter inside one day', () => {
    const sameDay = formatRange(T0 + 14 * 60 * MINUTE_MS, T0 + 16 * 60 * MINUTE_MS)
    const twoDays = formatRange(T0 + 14 * 60 * MINUTE_MS, T0 + 34 * 60 * MINUTE_MS)
    expect(sameDay).toContain(' to ')
    expect(twoDays.length).toBeGreaterThan(sameDay.length)
    expect(formatRange(null, T0)).toBe('')
  })

  it('prints hours and download time left', () => {
    expect(hoursClock(432)).toBe('7:12')
    expect(hoursClock(Number.NaN)).toBe('0:00')
    expect(formatEta(42)).toBe('about 40 s left')
    expect(formatEta(600)).toBe('about 10 min left')
    expect(formatEta(0)).toBe('almost done')
    expect(formatEta(null)).toBe('')
    expect(formatEta(Number.NaN)).toBe('')
  })
})

describe('the band in words', () => {
  it('names each generation', () => {
    expect(generationLabel('whoop5')).toMatch(/WHOOP 5\.0/)
    expect(generationLabel('hrs')).toMatch(/live heart rate only/)
    expect(generationLabel('sim')).toMatch(/Simulated/)
    expect(generationLabel(undefined)).toBe('Unknown model')
  })

  it('reads the development support override', () => {
    expect(supportOverride('ios')).toBe('ios-needs-extension')
    expect(supportOverride('ios-home')).toBe('ios-home-screen')
    expect(supportOverride('ios-other')).toBe('ios-other-browser')
    expect(supportOverride('ok')).toBe('ok')
    expect(supportOverride('desktop')).toBe('unsupported-browser')
    expect(supportOverride('http')).toBe('insecure-context')
    expect(supportOverride('anything')).toBeNull()
    expect(supportOverride(null)).toBeNull()
  })

  it('sums up a finished download', () => {
    const from = T0
    const to = T0 + (3 * 24 + 2) * 60 * MINUTE_MS
    const done = syncSummary({ running: false, records: 266_400, from, to, message: 'Up to date: 266,400 records downloaded.' })
    expect(done?.tone).toBe('good')
    expect(done?.title).toBe('Downloaded 3 days, 2 hours. Sleep and recovery are updated.')
    expect(done?.detail).toMatch(/^266,400 records, /)

    const nothing = syncSummary({ running: false, records: 0, from: null, to: null, message: 'Up to date: the band had nothing new. If you expected history, wear it for a while.' })
    expect(nothing?.tone).toBe('info')
    expect(nothing?.title).toBe('Already up to date.')
    expect(nothing?.detail).toMatch(/^The band had nothing new/)

    const dropped = syncSummary({ running: false, records: 900, from, to: from + 900_000, message: 'The connection dropped during the download. 900 records received so far are saved.' })
    expect(dropped?.tone).toBe('warn')
    expect(dropped?.detail).toMatch(/dropped/)

    const stopped = syncSummary({ running: false, records: 50, from, to: from + 50_000, message: 'Download stopped. 50 records received so far are saved; the band keeps the rest.' })
    expect(stopped?.tone).toBe('info')

    const trial = syncSummary({ running: false, records: 600, from, to: from + 600_000, message: 'Trial download: 600 records received and saved. Nothing was confirmed to the band, so it still holds everything.' })
    expect(trial?.tone).toBe('good')
    expect(trial?.title).toBe('The trial download worked.')
    expect(trial?.detail).toMatch(/^600 records received and saved\. Nothing was confirmed to the band/)

    // The band client says how a download ended; the sentence is then only shown, never read.
    expect(syncSummary({ running: false, records: 40, from, to: from + 40_000, message: 'Reworded entirely.', outcome: 'link-lost' })?.tone).toBe('warn')
    expect(syncSummary({ running: false, records: 40, from, to: from + 40_000, message: 'Reworded entirely.', outcome: 'damaged' })?.title).toBe('The download did not finish.')
    expect(syncSummary({ running: false, records: 40, from, to: from + 40_000, message: 'Reworded entirely.', outcome: 'cancelled' })).toEqual({ tone: 'info', title: 'Reworded entirely.' })
    expect(syncSummary({ running: false, records: 266_400, from, to, message: 'Reworded entirely.', outcome: 'complete' })?.title).toBe('Downloaded 3 days, 2 hours. Sleep and recovery are updated.')
    expect(syncSummary({ running: false, records: 12, from, to: from + 12_000, message: 'Reworded entirely.', outcome: 'dry-run' })?.title).toBe('The trial download worked.')

    expect(syncSummary({ running: true, records: 5, from, to, message: 'Asking the band for its history…' })).toBeNull()
    expect(syncSummary({ running: false, records: 0, from: null, to: null, message: '' })).toBeNull()
  })

  it('describes a running download', () => {
    expect(syncProgressLine({ running: true, records: 0, from: null, to: null, message: '' })).toBe('Waiting for the first records')
    expect(syncProgressLine({ running: true, records: 1240, from: T0, to: T0 + 3_600_000, message: '' })).toMatch(/^1,240 records, .+ to .+/)
    expect(syncProgressLine({ running: true, records: 1, from: null, to: null, message: '' })).toBe('1 record')
  })
})

describe('nightTimeline', () => {
  const start = T0 + 23 * 60 * MINUTE_MS
  const session = { start, end: start + 480 * MINUTE_MS }

  it('draws a quiet night as one asleep stretch', () => {
    const rows = run(start, 480, () => ({ hr: 52, motion: 4 }))
    const timeline = nightTimeline(rows, session)
    expect(timeline?.coverage).toBe(1)
    expect(timeline?.spans).toEqual([{ start, end: session.end, state: 'asleep' }])
  })

  it('shows a real wake-up and ignores a brief stir', () => {
    const rows = run(start, 480, (i) => {
      if (i >= 200 && i < 215) return { hr: 70, motion: 180 }
      if (i === 300) return { hr: 54, motion: 90 }
      return { hr: 52, motion: 4 }
    })
    const spans = nightTimeline(rows, session)?.spans ?? []
    const awake = spans.filter((s) => s.state === 'awake')
    expect(awake).toHaveLength(1)
    const wake = awake[0]
    expect(wake).toBeDefined()
    if (!wake) return
    // The movement score looks a few minutes either side, so the edges may sit a little outside the burst.
    expect(Math.abs(wake.start - (start + 200 * MINUTE_MS))).toBeLessThanOrEqual(4 * MINUTE_MS)
    expect(Math.abs(wake.end - (start + 215 * MINUTE_MS))).toBeLessThanOrEqual(4 * MINUTE_MS)
    // Spans tile the night without overlap.
    for (let i = 1; i < spans.length; i++) expect(spans[i]?.start).toBe(spans[i - 1]?.end)
  })

  it('counts a still but racing heart as awake', () => {
    const rows = run(start, 480, (i) => (i >= 100 && i < 130 ? { hr: 96, motion: 3 } : { hr: 52, motion: 3 }))
    const awake = (nightTimeline(rows, session)?.spans ?? []).filter((s) => s.state === 'awake')
    expect(awake.length).toBe(1)
  })

  it('gives nothing without movement data', () => {
    expect(nightTimeline(run(start, 480, () => ({ hr: 52, motion: -1 })), session)).toBeNull()
    expect(nightTimeline([], session)).toBeNull()
    expect(nightTimeline(run(start, 480, () => ({ hr: 52, motion: 4 })), { start, end: start })).toBeNull()
    expect(nightTimeline(run(start, 480, () => ({ hr: 52, motion: 4 })), { start: Number.NaN, end: start })).toBeNull()
  })

  it('does not treat a band lying on a table as asleep', () => {
    const rows = run(start, 480, () => ({ hr: 0, motion: 0, n: 0 }))
    expect(nightTimeline(rows, session)).toBeNull()
  })
})

describe('lowestSustainedHr', () => {
  const start = T0
  it('finds the lowest five-minute average', () => {
    const rows = run(start, 120, (i) => ({ hr: i >= 60 && i < 65 ? 46 : 55, motion: 3 }))
    expect(lowestSustainedHr(rows, start, start + 120 * MINUTE_MS)).toBe(46)
  })

  it('ignores a single low minute and off-wrist minutes', () => {
    const rows = run(start, 60, (i) => (i === 30 ? { hr: 40, motion: 3 } : i === 31 ? { hr: 0, motion: 0, n: 0 } : { hr: 55, motion: 3 }))
    const lowest = lowestSustainedHr(rows, start, start + 60 * MINUTE_MS)
    expect(lowest).toBeGreaterThan(50)
    expect(lowest).toBeLessThanOrEqual(55)
  })

  it('is undefined without enough readings or with an implausible result', () => {
    expect(lowestSustainedHr([], start, start + 60 * MINUTE_MS)).toBeUndefined()
    expect(lowestSustainedHr(run(start, 3, () => ({ hr: 50, motion: 3 })), start, start + 60 * MINUTE_MS)).toBeUndefined()
    expect(lowestSustainedHr(run(start, 60, () => ({ hr: 20, motion: 3 })), start, start + 60 * MINUTE_MS)).toBeUndefined()
    expect(lowestSustainedHr(run(start, 60, () => ({ hr: 50, motion: 3 })), start, start)).toBeUndefined()
  })
})

describe('dayHeart', () => {
  it('buckets a day, leaves gaps and keeps the numbers finite', () => {
    const rows = [
      ...run(T0 + 60 * MINUTE_MS, 60, () => ({ hr: 60, motion: 30 })),
      // Off the wrist for an hour.
      ...run(T0 + 120 * MINUTE_MS, 60, () => ({ hr: 0, motion: 0, n: 0 })),
      ...run(T0 + 180 * MINUTE_MS, 60, () => ({ hr: 120, motion: 300 })),
      // The day before and the day after do not count.
      minute(T0 - MINUTE_MS, 200, 0),
      minute(dayBounds(DAY).to, 200, 0),
      // A broken row must not poison anything.
      minute(T0 + 400 * MINUTE_MS, Number.NaN, 0),
    ]
    const day = dayHeart(rows, DAY)
    expect(day.points).toHaveLength(288)
    expect(day.wornMin).toBe(120)
    expect(day.average).toBe(90)
    expect(day.highest).toBe(124)
    expect(day.lowest).toBe(57)
    expect(day.points[12]?.y).toBe(60)
    expect(day.points[24]?.y).toBeNull()
    expect(day.points[36]?.y).toBe(120)
    for (const p of day.points) expect(p.y === null || Number.isFinite(p.y)).toBe(true)
  })

  it('has no figures on a day without readings', () => {
    const day = dayHeart([], DAY)
    expect(day.average).toBeUndefined()
    expect(day.wornMin).toBe(0)
    expect(day.points.every((p) => p.y === null)).toBe(true)
  })

  it('weights a partly worn minute by its seconds', () => {
    const day = dayHeart([minute(T0, 60, 0, 60), minute(T0 + MINUTE_MS, 120, 0, 20)], DAY)
    expect(day.points[0]?.y).toBe(75)
  })
})

describe('zones for the charts', () => {
  const zones = heartZones(190, 50)

  it('stacks the bands edge to edge', () => {
    const bands = zoneBands(zones)
    expect(bands).toHaveLength(5)
    for (let i = 1; i < bands.length; i++) expect(bands[i]?.y0).toBe(bands[i - 1]?.y1)
    expect(bands[0]?.y0).toBe(120)
    expect(bands[4]?.y1).toBe(190)
    expect(bands[2]?.color).toBe('var(--zone-3)')
  })

  it('turns zone minutes into named parts', () => {
    const time = timeInZones([...run(T0, 30, () => ({ hr: 125, motion: 0 })), ...run(T0 + 30 * MINUTE_MS, 10, () => ({ hr: 185, motion: 0 }))], 190, 50)
    const parts = zoneSegments(time, zones)
    expect(parts.map((p) => p.value)).toEqual([30, 0, 0, 0, 10])
    expect(parts[0]?.label).toBe('Zone 1, warm-up')
    expect(zoneSegments({ zones: [Number.NaN, -3, 1.4, 0, 0], below: 0, total: 0 }, zones).map((p) => p.value)).toEqual([0, 0, 1, 0, 0])
  })

  it('fits the chart to a quiet day and reaches into the zones on an active one', () => {
    const quiet = heartDomain(dayHeart(run(T0, 600, () => ({ hr: 62, motion: 0 })), DAY), zones)
    expect(quiet[0]).toBeLessThan(62)
    expect(quiet[1]).toBeLessThan(100)
    const active = heartDomain(dayHeart(run(T0, 600, (i) => ({ hr: i < 300 ? 62 : 112, motion: 0 })), DAY), zones)
    expect(active[1]).toBeGreaterThan(120)
    expect(heartDomain(dayHeart([], DAY), zones)).toEqual([40, 180])
    for (const d of [quiet, active]) expect(d[1] - d[0]).toBeGreaterThanOrEqual(20)
  })
})

describe('trend', () => {
  const span = trendSpan(DAY, 30)

  it('covers every day of the span and marks missing ones', () => {
    expect(span).toEqual({ from: addDays(DAY, -29), to: DAY })
    const rows = [daily(addDays(DAY, -3), { restingHr: 52 }), daily(addDays(DAY, -1), { restingHr: 56 }), daily(DAY, { restingHr: 54 }), daily(addDays(DAY, -40), { restingHr: 99 })]
    const t = trend(rows, span.from, span.to, 'restingHr')
    expect(t.points).toHaveLength(30)
    expect(t.count).toBe(3)
    expect(t.latest).toBe(54)
    expect(t.usual).toBe(54)
    expect(t.points[28]?.y).toBe(56)
    expect(t.points[27]?.y).toBeNull()
  })

  it('needs three nights for a usual level', () => {
    const rows = [daily(addDays(DAY, -1)), daily(DAY)]
    expect(trend(rows, span.from, span.to, 'hrvMs').usual).toBeUndefined()
    expect(trend(rows, span.from, span.to, 'sleepMin').usual).toBeUndefined()
    expect(trend([], span.from, span.to, 'sleepMin')).toMatchObject({ count: 0 })
  })

  it('uses the median for sleep and skips unusable values', () => {
    const rows = [daily(addDays(DAY, -3), { sleepMin: 400 }), daily(addDays(DAY, -2), { sleepMin: 460 }), daily(addDays(DAY, -1), { sleepMin: 430 }), daily(DAY, { sleepMin: Number.NaN })]
    const t = trend(rows, span.from, span.to, 'sleepMin')
    expect(t.usual).toBe(430)
    expect(t.count).toBe(3)
    expect(t.latest).toBe(430)
  })
})

describe('recoveryBreakdown', () => {
  const history = Array.from({ length: 20 }, (_, i) => daily(addDays(DAY, -(20 - i))))

  it('explains a scored night against its baseline', () => {
    const day = daily(DAY, { hrvMs: 75, restingHr: 50, sleepScore: 90 })
    const b = recoveryBreakdown(day, [...history, day], DAY)
    expect(b.stage).toBe('trusted')
    expect(b.baseline?.nights).toBe(20)
    expect(b.result.score).toBeGreaterThan(70)
    const byKey = Object.fromEntries(b.rows.map((r) => [r.key, r]))
    expect(byKey.hrv?.effect).toBe('raises')
    expect(byKey.hrv?.value).toBe('75 ms')
    expect(byKey.hrv?.against).toBe('baseline 60 ms')
    expect(byKey.restingHr?.effect).toBe('raises')
    expect(byKey.restingHr?.against).toBe('baseline 54 bpm')
    // No breathing rate was measured, so it is not part of the score.
    expect(byKey.respRate?.effect).toBe('not-used')
    expect(byKey.sleep?.effect).toBe('raises')
    // Sleep alone: 100 / (1 + e^-(-1.5 + 2.494 x 0.9)) = 67.8.
    expect(b.sleepOnlyScore).toBe(68)
  })

  it('shows what pulled a score down', () => {
    const day = daily(DAY, { hrvMs: 42, restingHr: 61, sleepScore: 50 })
    const b = recoveryBreakdown(day, [...history, day], DAY)
    const byKey = Object.fromEntries(b.rows.map((r) => [r.key, r]))
    expect(byKey.hrv?.effect).toBe('lowers')
    expect(byKey.restingHr?.effect).toBe('lowers')
    expect(byKey.sleep?.effect).toBe('lowers')
    expect(b.result.score).toBeLessThan(34)
  })

  it('calls a night at baseline about usual', () => {
    const day = daily(DAY)
    const b = recoveryBreakdown(day, [...history, day], DAY)
    expect(b.rows.find((r) => r.key === 'hrv')?.effect).toBe('neutral')
    expect(b.rows.find((r) => r.key === 'restingHr')?.effect).toBe('neutral')
  })

  it('has no score while calibrating or without a night, and never invents numbers', () => {
    const young = recoveryBreakdown(daily(DAY), history.slice(-2), DAY)
    expect(young.stage).toBe('calibrating')
    expect(young.result.score).toBeUndefined()
    expect(young.sleepOnlyScore).toBeUndefined()
    expect(young.rows.every((r) => r.effect === 'not-used')).toBe(true)

    const none = recoveryBreakdown(null, history, DAY)
    expect(none.result.state).toBe('insufficient_data')
    expect(none.rows.map((r) => r.value)).toEqual(['–', '–', '–', '–'])

    const broken = recoveryBreakdown(daily(DAY, { hrvMs: Number.NaN, restingHr: Number.POSITIVE_INFINITY }), history, DAY)
    expect(broken.result.score).toBeUndefined()
    for (const row of broken.rows) expect(row.value).not.toMatch(/NaN|Infinity/)
  })

  it('does not let the scored night into its own baseline', () => {
    const day = daily(DAY, { hrvMs: 120 })
    const withDay = recoveryBreakdown(day, [...history, day], DAY)
    const without = recoveryBreakdown(day, history, DAY)
    expect(withDay.baseline).toEqual(without.baseline)
  })

  it('has words for every effect', () => {
    expect(effectLabel('raises')).toBe('Raises the score')
    expect(effectLabel('lowers')).toBe('Lowers the score')
    expect(effectLabel('neutral')).toBe('About usual')
    expect(effectLabel('not-used')).toBe('Not used')
  })
})

describe('liveLine', () => {
  const now = 1_800_000_000_000
  const series = Array.from({ length: 120 }, (_, i) => ({ t: now - (119 - i) * 1000, hr: 60 + (i % 2) }))

  it('draws the readings and marks the newest', () => {
    const line = liveLine(series, now, 300, 56)
    expect(line.path.startsWith('M')).toBe(true)
    expect(line.end?.x).toBeCloseTo(296, 0)
    expect(line.path).not.toMatch(/NaN|Infinity/)
  })

  it('keeps a one-beat change small', () => {
    const line = liveLine(series, now, 300, 56)
    const ys = [...line.path.matchAll(/[ML][\d.]+,([\d.]+)/g)].map((m) => Number(m[1]))
    // 1 bpm of a 24 bpm range over 48 px of height is 2 px.
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(2.1)
  })

  it('lifts the pen across a pause and for off-wrist readings', () => {
    const paused = [...series.slice(0, 40), ...series.slice(80)]
    expect((liveLine(paused, now, 300, 56).path.match(/M/g) ?? []).length).toBe(2)
    const off = series.map((p, i) => (i >= 50 && i < 60 ? { ...p, hr: 0 } : p))
    expect((liveLine(off, now, 300, 56).path.match(/M/g) ?? []).length).toBe(2)
  })

  it('draws nothing without readings or room', () => {
    expect(liveLine([], now, 300, 56)).toEqual({ path: '', end: null })
    expect(liveLine(series.map((p) => ({ ...p, hr: 0 })), now, 300, 56)).toEqual({ path: '', end: null })
    expect(liveLine(series, now, 0, 56)).toEqual({ path: '', end: null })
    expect(liveLine(series, Number.NaN, 300, 56)).toEqual({ path: '', end: null })
  })
})

describe('mainSleep', () => {
  it('prefers the hand-entered night and never a nap', () => {
    const nap = { id: 'n', isNap: true, method: 'motion+hr' as const }
    const auto = { id: 'a', isNap: false, method: 'motion+hr' as const }
    const manual = { id: 'm', isNap: false, method: 'manual' as const }
    expect(mainSleep([nap, auto, manual])?.id).toBe('m')
    expect(mainSleep([nap, auto])?.id).toBe('a')
    expect(mainSleep([nap])).toBeUndefined()
    expect(mainSleep([])).toBeUndefined()
  })
})
