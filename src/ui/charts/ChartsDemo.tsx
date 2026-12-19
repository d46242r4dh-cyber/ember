import { useMemo, useState } from 'react'
import { HOUR_MS, MINUTE_MS, addDays, formatDuration, formatMonthDay, fromISODate, startOfDayMs, todayISO, weekStart } from '@/lib/dates'
import type { ISODate } from '@/lib/types'
import { formatKcal, formatNumber } from '@/lib/units'
import { Card, Figure, Rule, Screen, Section, Stat, Stats, Tile } from '@/ui'
import { BarChart, SegmentBar, Sparkline, StageTimeline, TimeChart, type BarDatum, type Band, type Point, type StageSpan } from './index'

/** Small deterministic generator (mulberry32) so the sample data is the same on every load. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const weekdayLetter = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' })
const dayLabel = (day: ISODate) => weekdayFormat.format(fromISODate(day))
const oneDecimal = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/** Six weeks of weigh-ins with a few missed mornings, a smoothed trend, a projection and a goal. */
function weightSample(today: ISODate) {
  const random = seeded(7)
  const goalKg = 80
  const weighIns: Point[] = []
  const trend: Point[] = []
  let smoothed: number | null = null
  for (let i = -41; i <= 0; i++) {
    const x = startOfDayMs(addDays(today, i))
    const underlying = 86.1 - (i + 41) * 0.065
    const missed = random() < 0.14 && i !== 0
    const kg = missed ? null : Math.round((underlying + (random() - 0.5) * 1.3) * 10) / 10
    weighIns.push({ x, y: kg })
    // Exponentially weighted moving average, smoothing factor 0.25 (sample data only).
    if (kg !== null) smoothed = smoothed === null ? kg : smoothed + 0.25 * (kg - smoothed)
    trend.push({ x, y: smoothed === null ? null : Math.round(smoothed * 100) / 100 })
  }
  const now = trend[trend.length - 1]?.y ?? goalKg
  const before = trend[trend.length - 15]?.y ?? now
  const perDay = (now - before) / 14
  // Straight-line projection of the last two weeks' trend, stopped at the goal.
  const projection: Point[] = []
  for (let i = 0; i <= 21; i++) projection.push({ x: startOfDayMs(addDays(today, i)), y: Math.max(goalKg, Math.round((now + perDay * i) * 100) / 100) })
  const first = trend.find((p) => p.y !== null)?.y ?? now
  return { weighIns, trend, projection, goalKg, now, change: now - first, perWeek: perDay * 7 }
}

const MAX_HR = 188

/** Five zones as shares of maximum heart rate (50/60/70/80/90%), the common five-zone model. */
const ZONES: Band[] = [0.5, 0.6, 0.7, 0.8, 0.9].map((share, i) => ({
  y0: Math.round(MAX_HR * share),
  y1: i === 4 ? MAX_HR : Math.round(MAX_HR * (share + 0.1)),
  label: `Z${i + 1}`,
  color: `var(--zone-${i + 1})`,
}))

/** One minute-by-minute day: sleep, a morning off-wrist gap, a desk day and an evening run. */
function heartRateSample(today: ISODate, until: number) {
  const random = seeded(21)
  const start = startOfDayMs(today)
  const points: Point[] = []
  let drift = 0
  for (let minute = 0; minute < 1440; minute++) {
    const x = start + minute * MINUTE_MS
    if (x > until) break
    const hour = minute / 60
    let base = 54
    if (hour >= 6.6) base = 68 + 6 * Math.sin(hour * 1.7)
    if (hour >= 12.3 && hour < 13) base = 92
    if (hour >= 18 && hour < 18.9) base = 118 + 44 * Math.sin(((hour - 18) / 0.9) * Math.PI) + 10 * Math.sin(hour * 40)
    if (hour >= 18.9 && hour < 19.6) base = 96 - (hour - 18.9) * 30
    drift = drift * 0.9 + (random() - 0.5) * 4
    const offWrist = hour >= 7.1 && hour < 7.55
    points.push({ x, y: offWrist ? null : Math.round(Math.max(44, Math.min(MAX_HR, base + drift))) })
  }
  const values = points.flatMap((p) => (p.y === null ? [] : [p.y]))
  const zoneMinutes = ZONES.map((zone, i) => values.filter((v) => v >= zone.y0 && (i === 4 ? v <= zone.y1 : v < zone.y1)).length)
  return {
    points,
    average: values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length),
    max: Math.max(...values),
    resting: Math.min(...values),
    zoneMinutes,
  }
}

function dailySample(today: ISODate, days: number, seed: number, make: (random: () => number, i: number) => number | null): { day: ISODate; value: number | null }[] {
  const random = seeded(seed)
  return Array.from({ length: days }, (_, i) => ({ day: addDays(today, i - days + 1), value: make(random, i) }))
}

/** A night as light / deep / awake spans. */
function sleepSample(today: ISODate): StageSpan[] {
  const random = seeded(5)
  const stages = [
    { level: 2, label: 'Awake', color: 'var(--sleep-2)' },
    { level: 1, label: 'Light', color: 'var(--sleep-3)' },
    { level: 0, label: 'Deep', color: 'var(--sleep-4)' },
  ] as const
  const pattern = [0, 1, 2, 1, 2, 1, 0, 1, 2, 1, 1, 0, 1, 2, 1, 0, 1, 1, 0]
  const lengths = [9, 24, 52, 31, 44, 38, 4, 47, 29, 36, 22, 6, 41, 18, 33, 3, 28, 19, 5]
  let t = startOfDayMs(today) - 62 * MINUTE_MS
  const spans: StageSpan[] = []
  pattern.forEach((index, i) => {
    const stage = stages[index] ?? stages[1]
    const length = ((lengths[i] ?? 20) + Math.round(random() * 4)) * MINUTE_MS
    spans.push({ start: t, end: t + length, ...stage })
    t += length
  })
  return spans
}

function ChartHead({ label, value, unit, note }: { label: string; value: string; unit?: string; note?: string }) {
  return (
    <div style={{ marginBottom: 'var(--s4)' }}>
      <Figure size="md" label={label} value={value} unit={unit} note={note} />
    </div>
  )
}

/** Every chart in the kit with realistic data, as a screen would place them, then each one's empty state. */
export function ChartsDemo() {
  const now = useMemo(() => Date.now(), [])
  const today = todayISO(now)
  const [calorieDay, setCalorieDay] = useState<string>(today)

  const weight = useMemo(() => weightSample(today), [today])
  const heart = useMemo(() => heartRateSample(today, startOfDayMs(today) + 21.4 * HOUR_MS), [today])
  const calories = useMemo(() => dailySample(today, 14, 3, (random, i) => (i === 13 ? 1306 : i === 4 ? null : Math.round(1850 + random() * 780))), [today])
  const sleepHours = useMemo(() => dailySample(today, 14, 11, (random, i) => (i === 9 ? null : Math.round((5.6 + random() * 2.9) * 10) / 10)), [today])
  const restingHr = useMemo(() => dailySample(today, 30, 13, (random, i) => Math.round(57 - i * 0.1 + (random() - 0.5) * 4)), [today])
  const hrv = useMemo(() => dailySample(today, 30, 17, (random, i) => (i === 12 || i === 13 ? null : Math.round(52 + i * 0.3 + (random() - 0.5) * 14))), [today])
  const volume = useMemo(() => {
    const random = seeded(29)
    return Array.from({ length: 8 }, (_, i) => ({ week: addDays(weekStart(today), (i - 7) * 7), tonnes: i === 7 ? 6.4 : Math.round((9 + i * 0.7 + random() * 3) * 10) / 10 }))
  }, [today])
  const oneRepMax = useMemo(() => {
    const random = seeded(31)
    return Array.from({ length: 12 }, (_, i) => ({ day: addDays(today, (i - 11) * 4), kg: Math.round((96 + i * 1.6 + (random() - 0.5) * 5) * 2) / 2 }))
  }, [today])
  const night = useMemo(() => sleepSample(today), [today])

  const calorieTarget = 2240
  const calorieBars: BarDatum[] = calories.map((d) => ({
    key: d.day,
    label: String(fromISODate(d.day).getDate()),
    detail: dayLabel(d.day),
    value: d.value,
    tone: d.day === today ? 'muted' : 'default',
  }))
  const picked = calories.find((d) => d.day === calorieDay)

  // Energy from each macro with the Atwater general factors: 4 kcal/g protein and carbohydrate, 9 kcal/g fat.
  const macros = { proteinG: 132, carbsG: 228, fatG: 71 }

  const stageMinutes = (label: string) => night.filter((s) => s.label === label).reduce((sum, s) => sum + (s.end - s.start) / MINUTE_MS, 0)
  const asleepMin = stageMinutes('Light') + stageMinutes('Deep')
  const lastOf = (rows: { value: number | null }[]) => rows.reduce<number | null>((last, row) => row.value ?? last, null)

  return (
    <Screen title="Charts" subtitle="Every chart, with sample data" bare>
      <Section title="Weight">
        <ChartHead label="Trend weight" value={oneDecimal.format(weight.now)} unit="kg" note={`${oneDecimal.format(weight.change)} kg in six weeks, ${formatNumber(Math.abs(weight.perWeek), 2)} kg a week`} />
        <TimeChart
          ariaLabel="Body weight in kilograms, last six weeks, with trend, projection and goal"
          series={[
            { id: 'weighins', label: 'Weigh-ins', kind: 'dots', color: 'var(--ink-3)', points: weight.weighIns },
            { id: 'trend', label: 'Trend', kind: 'line', points: weight.trend },
            { id: 'projection', label: 'Projection', kind: 'dashed', color: 'var(--ink-2)', points: weight.projection },
          ]}
          refLines={[{ y: weight.goalKg, label: 'Goal' }]}
          formatY={(kg, use) => (use === 'tick' ? formatNumber(kg) : oneDecimal.format(kg))}
          xLabel="Day"
          height={220}
        />
      </Section>

      <Section title="Heart rate">
        <Stats>
          <Stat label="Average" value={formatNumber(heart.average)} unit="bpm" />
          <Stat label="Max" value={formatNumber(heart.max)} unit="bpm" />
          <Stat label="Lowest" value={formatNumber(heart.resting)} unit="bpm" />
        </Stats>
        <div style={{ margin: 'var(--s4) 0' }}>
          <Rule />
        </div>
        <TimeChart
          ariaLabel="Heart rate today in beats per minute, with heart-rate zones"
          series={[{ id: 'hr', label: 'Heart rate', kind: 'area', color: 'var(--ember)', points: heart.points }]}
          xDomain={[startOfDayMs(today), startOfDayMs(addDays(today, 1))]}
          yDomain={[40, MAX_HR]}
          bands={ZONES}
          xLabel="Time"
          height={210}
        />
        <div style={{ margin: 'var(--s4) 0' }}>
          <Rule />
        </div>
        <div className="t-label" style={{ marginBottom: 'var(--s2)' }}>
          Time in zones
        </div>
        <SegmentBar
          ariaLabel="Time in each heart-rate zone today"
          segments={ZONES.map((zone, i) => ({ id: zone.label, label: `Zone ${i + 1}, ${zone.y0}–${zone.y1} bpm`, value: heart.zoneMinutes[i] ?? 0, color: zone.color }))}
          formatValue={(minutes) => formatDuration(minutes)}
          partLabel="Zone"
        />
      </Section>

      <Section title="Recovery trends" variant="plain">
        <div className="grid-2">
          <Tile label="Resting HR" value={String(lastOf(restingHr) ?? '–')} unit="bpm" note="3 below your usual">
            <span style={{ display: 'block', marginTop: 'var(--s2)' }}>
              <Sparkline values={restingHr.map((d) => d.value)} color="var(--ember)" endDot />
            </span>
          </Tile>
          <Tile label="HRV" value={String(lastOf(hrv) ?? '–')} unit="ms" note="Rising for two weeks">
            <span style={{ display: 'block', marginTop: 'var(--s2)' }}>
              <Sparkline values={hrv.map((d) => d.value)} endDot />
            </span>
          </Tile>
        </div>
        <Card>
          <div className="t-label" style={{ marginBottom: 'var(--s3)' }}>
            Resting heart rate, 30 days, bpm
          </div>
          <TimeChart
            ariaLabel="Resting heart rate in beats per minute, last 30 days"
            series={[{ id: 'rhr', label: 'Resting heart rate', kind: 'line', color: 'var(--ember)', points: restingHr.map((d) => ({ x: startOfDayMs(d.day), y: d.value })) }]}
            xLabel="Day"
            height={170}
          />
        </Card>
        <Card>
          <div className="t-label" style={{ marginBottom: 'var(--s3)' }}>
            HRV, 30 days, ms
          </div>
          <TimeChart
            ariaLabel="Heart rate variability in milliseconds, last 30 days"
            series={[{ id: 'hrv', label: 'HRV', kind: 'area', points: hrv.map((d) => ({ x: startOfDayMs(d.day), y: d.value })) }]}
            xLabel="Day"
            height={170}
          />
        </Card>
      </Section>

      <Section title="Calories">
        <ChartHead
          label={picked ? `Eaten, ${dayLabel(picked.day)}` : 'Eaten'}
          value={picked && picked.value !== null ? formatKcal(picked.value) : '–'}
          unit="kcal"
          note={picked && picked.value !== null ? `${formatKcal(Math.abs(calorieTarget - picked.value))} kcal ${picked.value > calorieTarget ? 'over' : 'under'} target` : 'Nothing logged'}
        />
        <BarChart
          ariaLabel="Calories eaten per day, last two weeks, against the daily target"
          data={calorieBars}
          target={{ value: calorieTarget, label: 'Target' }}
          formatY={(kcal) => formatKcal(kcal)}
          color="var(--ember)"
          valueLabel="Eaten"
          categoryLabel="Day"
          selectedKey={calorieDay}
          onSelect={setCalorieDay}
        />
        <div style={{ margin: 'var(--s4) 0' }}>
          <Rule />
        </div>
        <div className="t-label" style={{ marginBottom: 'var(--s2)' }}>
          Energy by macro, kcal
        </div>
        <SegmentBar
          ariaLabel="Energy from each macronutrient today, in kilocalories"
          segments={[
            { id: 'protein', label: 'Protein', value: macros.proteinG * 4, color: 'var(--protein)' },
            { id: 'carbs', label: 'Carbs', value: macros.carbsG * 4, color: 'var(--carbs)' },
            { id: 'fat', label: 'Fat', value: macros.fatG * 9, color: 'var(--fat)' },
          ]}
          formatValue={(kcal) => formatKcal(kcal)}
          partLabel="Macro"
        />
      </Section>

      <Section title="Training">
        <div className="t-label" style={{ marginBottom: 'var(--s3)' }}>
          Weekly volume, tonnes
        </div>
        <BarChart
          ariaLabel="Training volume per week in tonnes, last eight weeks"
          data={volume.map((w, i) => ({ key: w.week, label: formatMonthDay(w.week), detail: `Week of ${formatMonthDay(w.week)}`, value: w.tonnes, tone: i === volume.length - 1 ? 'muted' : 'default' }))}
          formatY={(t, use) => formatNumber(t, use === 'tick' ? 0 : 1)}
          color="var(--strain)"
          valueLabel="Volume"
          categoryLabel="Week"
          height={160}
        />
        <div style={{ margin: 'var(--s4) 0' }}>
          <Rule />
        </div>
        <div className="t-label" style={{ marginBottom: 'var(--s3)' }}>
          Back squat, estimated 1RM, kg
        </div>
        <TimeChart
          ariaLabel="Estimated one-rep max for back squat in kilograms, last twelve sessions"
          xScale="index"
          series={[{ id: 'e1rm', label: 'Estimated 1RM', kind: 'line', points: oneRepMax.map((s, i) => ({ x: i, y: s.kg })) }]}
          formatX={(i, use) => (use === 'tick' ? String(i + 1) : `Session ${i + 1}, ${formatMonthDay(oneRepMax[Math.round(i)]?.day ?? today)}`)}
          formatY={(kg, use) => (use === 'tick' ? formatNumber(kg) : oneDecimal.format(kg))}
          xLabel="Session"
          height={170}
        />
      </Section>

      <Section title="Sleep">
        <ChartHead label="Asleep last night" value={formatDuration(asleepMin)} note={`${formatDuration(stageMinutes('Awake'))} awake`} />
        <StageTimeline ariaLabel="Sleep stages last night" spans={night} />
        <div style={{ margin: 'var(--s4) 0' }}>
          <Rule />
        </div>
        <SegmentBar
          ariaLabel="Share of the night in each sleep stage"
          segments={[
            { id: 'awake', label: 'Awake', value: stageMinutes('Awake'), color: 'var(--sleep-2)' },
            { id: 'light', label: 'Light', value: stageMinutes('Light'), color: 'var(--sleep-3)' },
            { id: 'deep', label: 'Deep', value: stageMinutes('Deep'), color: 'var(--sleep-4)' },
          ]}
          formatValue={(minutes) => formatDuration(minutes)}
          partLabel="Stage"
        />
        <div style={{ margin: 'var(--s4) 0' }}>
          <Rule />
        </div>
        <div className="t-label" style={{ marginBottom: 'var(--s3)' }}>
          Hours asleep per night
        </div>
        <BarChart
          ariaLabel="Hours asleep per night, last two weeks, against the eight-hour need"
          data={sleepHours.map((d) => ({ key: d.day, label: weekdayLetter.format(fromISODate(d.day)), detail: dayLabel(d.day), value: d.value }))}
          target={{ value: 8, label: 'Need' }}
          formatY={(hours, use) => (use === 'tick' ? formatNumber(hours) : formatDuration(hours * 60))}
          color="var(--sleep)"
          valueLabel="Asleep"
          categoryLabel="Night"
          height={160}
        />
      </Section>

      <Section title="Empty states" variant="plain">
        <Card>
          <TimeChart ariaLabel="Body weight" series={[{ id: 'w', label: 'Weight', kind: 'line', points: [] }]} emptyText="Log your weight on two days to see a trend." height={140} />
        </Card>
        <Card>
          <BarChart ariaLabel="Calories per day" data={calories.map((d) => ({ key: d.day, label: String(fromISODate(d.day).getDate()), value: null }))} emptyText="No meals logged in the last two weeks." height={140} />
        </Card>
        <Card>
          <SegmentBar ariaLabel="Energy by macro" segments={[{ id: 'p', label: 'Protein', value: 0, color: 'var(--protein)' }]} emptyText="Log a meal to see where your energy comes from." />
        </Card>
        <Card>
          <StageTimeline ariaLabel="Sleep stages" spans={[]} emptyText="Wear your band overnight to see your sleep." />
        </Card>
        <div className="grid-2">
          <Tile label="Resting HR" value="–" unit="bpm" note="No readings yet">
            <span style={{ display: 'block', marginTop: 'var(--s2)' }}>
              <Sparkline values={[]} />
            </span>
          </Tile>
          <Tile label="One reading" value="54" unit="bpm" note="A single point">
            <span style={{ display: 'block', marginTop: 'var(--s2)' }}>
              <Sparkline values={[54]} endDot />
            </span>
          </Tile>
        </div>
        <Card>
          <div className="t-label" style={{ marginBottom: 'var(--s3)' }}>
            A single weigh-in, kg
          </div>
          <TimeChart ariaLabel="Body weight, one reading" series={[{ id: 'w', label: 'Weight', kind: 'dots', points: [{ x: startOfDayMs(today), y: 84.2 }] }]} refLines={[{ y: 80, label: 'Goal' }]} height={140} />
        </Card>
      </Section>
    </Screen>
  )
}
