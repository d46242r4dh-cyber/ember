import { useMemo } from 'react'
import { Info } from 'lucide-react'
import { useCapture } from '@/app/capture'
import { formatDuration, formatTime } from '@/lib/dates'
import { baselineLabel, explain, recoveryStatus, sleepCaveat, sleepStatus, strainStatus, type HealthMetric } from '@/lib/health/explain'
import { SLEEP_NEED_BASELINE_MIN } from '@/lib/health/sleepscore'
import { estimateStages, type SleepStage, type SleepStages } from '@/lib/health/stages'
import { isPartialDay } from '@/lib/health/strain'
import { timeInZones, type HeartZone } from '@/lib/health/zones'
import type { DailyHealth, HrMinute, ISODate, SleepSession } from '@/lib/types'
import { formatKcal, formatNumber } from '@/lib/units'
import { Button, Card, Dial, Figure, ListRow, Row, Rows, Rule, Section, Stat, Stats, Tag, type TagTone } from '@/ui'
import { SegmentBar, StageTimeline, TimeChart, type StageSpan } from '@/ui/charts'
import { dayBounds, dayHeart, effectLabel, heartDomain, hoursClock, lowestSustainedHr, nightTimeline, trend, trendSpan, zoneBands, zoneSegments, type RecoveryBreakdown, type TrendKey } from './logic'
import { InfoButton, MetricLabel, useElementWidth } from './parts'

type OpenInfo = (metric: HealthMetric) => void

const RECOVERY_COLOR = { ready: 'var(--good)', moderate: 'var(--warn)', 'run-down': 'var(--critical)' } as const
const RECOVERY_TONE: Record<keyof typeof RECOVERY_COLOR, TagTone> = { ready: 'good', moderate: 'warn', 'run-down': 'critical' }

function StatusEnd({ label, tone }: { label: string | undefined; tone?: TagTone }) {
  return (
    <span className="recover-status__end">
      {label ? tone ? <Tag tone={tone}>{label}</Tag> : <Tag>{label}</Tag> : null}
      <Info size={18} strokeWidth={2.2} aria-hidden="true" />
    </span>
  )
}

// ---------------------------------------------------------------- the three dials

export interface HeroProps {
  health: DailyHealth | null
  breakdown: RecoveryBreakdown
  /** True when the selected day is still running. */
  isToday: boolean
  onInfo: OpenInfo
}

/** Recovery, strain and sleep as dials, then each one's status in words; a tap on any of them explains it. */
export function Hero({ health, breakdown, isToday, onInfo }: HeroProps) {
  const recovery = health?.readiness
  const strain = health?.strain
  const sleepMin = health?.sleepMin
  const sleepScore = health?.sleepScore
  const rec = recoveryStatus(recovery)
  const str = strainStatus(strain)
  const slp = sleepStatus(sleepScore)
  const partial = !isToday && health?.wornMin !== undefined && isPartialDay(health.wornMin, 1440)

  const recoveryHint = rec ? rec.hint : sleepMin === undefined ? 'No score without a recorded night.' : breakdown.result.note || 'No score for this night.'
  const strainHint = str ? (partial ? `${str.hint} The band was worn for ${formatDuration(health?.wornMin ?? 0)}, so this is a lower bound.` : str.hint) : 'No heart-rate data for this day yet.'
  // Three 96 px dials do not fit a 320 px phone; they shrink to what the card offers.
  const [dialsRef, dialsWidth] = useElementWidth<HTMLDivElement>()
  const dialSize = dialsWidth > 0 ? Math.max(68, Math.min(96, Math.floor((dialsWidth - 16) / 3))) : 96
  const sleepHint = slp ? slp.hint : sleepMin === undefined ? 'No sleep was recorded for this night.' : 'Time asleep, without a score yet.'

  return (
    <>
      <Card>
        <div className="dials" ref={dialsRef}>
          <Dial
            label="Recovery"
            value={recovery === undefined ? null : recovery / 100}
            display={recovery === undefined ? undefined : String(Math.round(recovery))}
            unit="%"
            color={rec ? RECOVERY_COLOR[rec.status] : undefined}
            size={dialSize}
            onClick={() => onInfo('recovery')}
          />
          <Dial
            label="Strain"
            value={strain === undefined ? null : strain / 21}
            display={strain === undefined ? undefined : formatNumber(strain, 1)}
            color="var(--strain)"
            size={dialSize}
            onClick={() => onInfo('strain')}
          />
          <Dial
            label="Sleep"
            value={sleepScore !== undefined ? sleepScore / 100 : sleepMin === undefined ? null : sleepMin / SLEEP_NEED_BASELINE_MIN}
            display={sleepMin === undefined ? undefined : hoursClock(sleepMin)}
            unit="h"
            color="var(--sleep)"
            size={dialSize}
            onClick={() => onInfo('sleep')}
          />
        </div>
      </Card>
      <Card variant="list">
        <Rows>
          <ListRow
            title="Recovery"
            subtitle={<span className="recover-wrap">{recoveryHint}</span>}
            end={<StatusEnd label={rec?.label} tone={rec ? RECOVERY_TONE[rec.status] : undefined} />}
            aria-label={`Recovery${rec ? `, ${rec.label.toLowerCase()}` : ''}. What it means`}
            onClick={() => onInfo('recovery')}
          />
          <ListRow
            title="Strain"
            subtitle={<span className="recover-wrap">{strainHint}</span>}
            end={<StatusEnd label={str?.label} />}
            aria-label={`Strain${str ? `, ${str.label.toLowerCase()}` : ''}. What it means`}
            onClick={() => onInfo('strain')}
          />
          <ListRow
            title="Sleep"
            subtitle={<span className="recover-wrap">{sleepHint}</span>}
            end={<StatusEnd label={slp?.label} />}
            aria-label={`Sleep${slp ? `, ${slp.label.toLowerCase()}` : ''}. What it means`}
            onClick={() => onInfo('sleep')}
          />
        </Rows>
      </Card>
    </>
  )
}

// ---------------------------------------------------------------- last night

export interface SleepSectionProps {
  session: SleepSession | undefined
  naps: readonly SleepSession[]
  minutes: readonly HrMinute[]
  isToday: boolean
  onInfo: OpenInfo
  /** Shows the day before; offered while today's night is not in yet. */
  onPrevious: () => void
}

/** The night: time asleep, the figures around it, and a timeline of asleep and awake stretches. */
export function SleepSection({ session, naps, minutes, isToday, onInfo, onPrevious }: SleepSectionProps) {
  const title = isToday ? 'Last night' : 'The night before'
  if (!session) {
    return (
      <Section title={title} action={<InfoButton metric="sleep" onOpen={onInfo} />}>
        <p className="t-muted">
          {isToday
            ? 'No finished sleep yet. A night shows up once the band has synced about half an hour of data from after you woke.'
            : 'No sleep was recorded for this night.'}
        </p>
        {isToday ? (
          <div className="recover-after">
            <Button size="sm" onClick={onPrevious}>
              See yesterday
            </Button>
          </div>
        ) : null}
        {naps.length > 0 ? <NapRows naps={naps} /> : null}
      </Section>
    )
  }
  return <NightDetail session={session} naps={naps} minutes={minutes} title={title} onInfo={onInfo} />
}

/** How each estimated stage is named and drawn: its row in the timeline (higher is lighter sleep) and its colour, deepest the strongest. */
const STAGE_LOOK: Record<SleepStage, { label: string; level: number; color: string }> = {
  awake: { label: 'Awake', level: 4, color: 'var(--ink-3)' },
  rem: { label: 'REM', level: 3, color: 'var(--sleep-3)' },
  light: { label: 'Light', level: 2, color: 'var(--sleep-2)' },
  deep: { label: 'Deep', level: 1, color: 'var(--sleep-4)' },
}
/** The order of the parts in the stage bar and its legend: deepest first. */
const STAGE_ORDER: readonly SleepStage[] = ['deep', 'rem', 'light', 'awake']

const formatStageMinutes = (value: number) => formatDuration(value)

/** The night's estimated stages: how long in each, and when. */
function StageDetail({ stages, session }: { stages: SleepStages; session: SleepSession }) {
  const spans: StageSpan[] = stages.spans.map((span) => ({ start: span.start, end: span.end, ...STAGE_LOOK[span.stage] }))
  return (
    <div className="stack stack--tight recover-stages">
      <div className="recover-stages__head">
        <span className="t-label">Sleep stages</span>
        <Tag>Estimated</Tag>
      </div>
      <SegmentBar
        segments={STAGE_ORDER.map((stage) => ({ id: stage, label: STAGE_LOOK[stage].label, value: stages.minutes[stage], color: STAGE_LOOK[stage].color }))}
        formatValue={formatStageMinutes}
        ariaLabel="Time in each sleep stage"
        partLabel="Stage"
      />
      <StageTimeline spans={spans} domain={[session.start, session.end]} ariaLabel="Sleep stages through the night" spanLabel="Stage" />
      <p className="t-small t-faint">
        Experimental: estimated from your heart rate, its beat-to-beat variability and your movement. No wrist band reads stages the way a sleep lab does, so look at the
        pattern over several nights rather than one night&rsquo;s minutes.
      </p>
    </div>
  )
}

function NightDetail({ session, naps, minutes, title, onInfo }: { session: SleepSession; naps: readonly SleepSession[]; minutes: readonly HrMinute[]; title: string; onInfo: OpenInfo }) {
  const timeline = useMemo(() => nightTimeline(minutes, session), [minutes, session])
  const stages = useMemo(() => (timeline && !session.isNap && session.method !== 'hr-only' ? estimateStages(minutes, session, timeline.spans) : null), [minutes, session, timeline])
  const lowest = lowestSustainedHr(minutes, session.start, session.end)
  const hours = Math.floor(session.asleepMin / 60)
  const rest = Math.round(session.asleepMin) % 60
  const spans: StageSpan[] = (timeline?.spans ?? []).map((span) =>
    span.state === 'asleep'
      ? { start: span.start, end: span.end, level: 1, label: 'Asleep', color: 'var(--sleep-3)' }
      : { start: span.start, end: span.end, level: 2, label: 'Awake', color: 'var(--sleep-1)' },
  )
  return (
    <Section title={title} action={<InfoButton metric="sleep" onOpen={onInfo} />}>
      <div className="stack">
        <Figure
          label="Time asleep"
          size="lg"
          value={
            <>
              {hours > 0 ? (
                <>
                  {hours}
                  <span className="recover-inline-unit">h</span>
                </>
              ) : null}
              {rest}
            </>
          }
          unit="min"
          note={`${formatTime(session.start)} to ${formatTime(session.end)}`}
        />
        <Stats>
          <Stat label="In bed" value={hoursClock(session.inBedMin)} unit="h" />
          <Stat label="Efficiency" value={formatNumber(session.efficiency * 100)} unit="%" />
          <Stat label="Awakenings" value={formatNumber(session.awakenings)} />
        </Stats>
        {stages ? (
          <StageDetail stages={stages} session={session} />
        ) : timeline ? (
          <>
            <StageTimeline spans={spans} domain={[session.start, session.end]} ariaLabel="Asleep and awake through the night" spanLabel="State" />
            {!session.isNap ? (
              <p className="t-small t-faint">
                {session.method === 'hr-only'
                  ? 'No sleep stages for this night: it was found from heart rate alone, without movement.'
                  : 'No sleep stages for this night: they need at least an hour and a half asleep, with the band reading your heart rate for most of it.'}
              </p>
            ) : null}
          </>
        ) : (
          <p className="t-small t-faint">
            {session.method === 'hr-only'
              ? 'This night was found from heart rate alone, so there is no movement to draw a timeline or sleep stages from.'
              : 'The minute-by-minute record of this night is not on this device, so there is no timeline and no sleep stages.'}
          </p>
        )}
        <Rows>
          {lowest !== undefined ? <Row label="Lowest heart rate" value={`${lowest} bpm`} /> : null}
          <Row
            label={<MetricLabel metric="restingHr" onOpen={onInfo}>Resting heart rate</MetricLabel>}
            value={session.restingHr === undefined ? '–' : `${formatNumber(session.restingHr)} bpm`}
          />
          {session.hrvMs !== undefined ? (
            <Row label={<MetricLabel metric="hrv" onOpen={onInfo}>Heart-rate variability</MetricLabel>} value={`${formatNumber(session.hrvMs)} ms`} />
          ) : null}
          {session.respRate !== undefined ? (
            <Row label={<MetricLabel metric="respRate" onOpen={onInfo}>Breathing rate</MetricLabel>} value={`${formatNumber(session.respRate, 1)} breaths/min`} />
          ) : null}
        </Rows>
        <p className="t-small t-faint">{sleepCaveat(session)}</p>
        {naps.length > 0 ? <NapRows naps={naps} /> : null}
      </div>
    </Section>
  )
}

function NapRows({ naps }: { naps: readonly SleepSession[] }) {
  const { open } = useCapture()
  const unsure = naps.find((nap) => nap.method !== 'manual')
  return (
    <div className="stack stack--tight">
      <Rule />
      <Rows>
        {naps.map((nap) => (
          <ListRow
            key={nap.id}
            title={nap.method === 'manual' ? 'Nap' : 'Possible nap'}
            subtitle={`${formatTime(nap.start)} to ${formatTime(nap.end)}`}
            end={formatDuration(nap.asleepMin)}
            chevron
            onClick={() => open({ kind: 'nap', editId: nap.id })}
          />
        ))}
      </Rows>
      {unsure ? <p className="t-small t-faint">{sleepCaveat(unsure)}</p> : null}
    </div>
  )
}

// ---------------------------------------------------------------- heart rate across the day

export interface HeartSectionProps {
  date: ISODate
  health: DailyHealth | null
  minutes: readonly HrMinute[]
  zones: readonly HeartZone[]
  maxHr: number
  restingHr: number
  onInfo: OpenInfo
}

const hourTick = new Intl.DateTimeFormat(undefined, { hour: 'numeric' })

/** The day's heart rate as a line over the zone bands, and the time spent in each zone. */
export function HeartSection({ date, health, minutes, zones, maxHr, restingHr, onInfo }: HeartSectionProps) {
  const bounds = dayBounds(date)
  const day = dayHeart(minutes, date)
  const inDay = minutes.filter((m) => m.t >= bounds.from && m.t < bounds.to)
  const time = timeInZones(inDay, maxHr, restingHr)
  const zoneMin = time.zones.reduce((sum, v) => sum + v, 0)
  return (
    <Section title="Heart rate">
      <div className="stack">
        {day.average !== undefined ? (
          <Stats>
            <Stat label="Average" value={formatNumber(day.average)} unit="bpm" />
            <Stat label="Highest" value={formatNumber(day.highest ?? day.average)} unit="bpm" />
            <Stat label="Lowest" value={formatNumber(day.lowest ?? day.average)} unit="bpm" />
          </Stats>
        ) : null}
        <div>
          <div className="t-label recover-caption">Beats per minute, midnight to midnight</div>
          <TimeChart
            series={[{ id: 'hr', label: 'Heart rate', kind: 'line', color: 'var(--ember)', points: day.points }]}
            xDomain={[bounds.from, bounds.to]}
            yDomain={heartDomain(day, zones)}
            bands={zoneBands(zones)}
            formatX={(x, use) => (use === 'tick' ? hourTick.format(x) : formatTime(x))}
            formatY={(y) => formatNumber(y)}
            height={200}
            ariaLabel="Heart rate across the day, with the heart-rate zones as bands"
            emptyText="No heart-rate data for this day"
          />
        </div>
        <div>
          <div className="t-label recover-caption">Time in zones</div>
          <SegmentBar
            segments={zoneSegments(time, zones)}
            formatValue={(value) => formatDuration(value)}
            ariaLabel="Time in each heart-rate zone"
            emptyText={day.wornMin > 0 ? `No time in a zone on this day: your heart rate stayed below zone 1, which starts at ${zones[0]?.minHr ?? 0} bpm.` : 'No heart-rate data for this day'}
            partLabel="Zone"
          />
          {zoneMin > 0 && time.below > 0 ? <p className="t-small t-faint recover-after">{`Another ${formatDuration(time.below)} below zone 1.`}</p> : null}
        </div>
        <Rows>
          {health?.activeKcal !== undefined ? (
            <Row label={<MetricLabel metric="activeKcal" onOpen={onInfo}>Active energy</MetricLabel>} value={`${formatKcal(health.activeKcal)} kcal`} />
          ) : null}
          <Row label="Band worn" value={day.wornMin > 0 ? formatDuration(day.wornMin) : '–'} />
          <Row label="Resting and max" value={`${formatNumber(restingHr)} and ${formatNumber(maxHr)} bpm`} />
        </Rows>
      </div>
    </Section>
  )
}

// ---------------------------------------------------------------- 30-day trends

interface TrendSpec {
  key: TrendKey
  metric: HealthMetric
  label: string
  color: string
  unit: string
  format: (value: number) => string
  /** Axis ticks may fall between whole numbers, so they keep a decimal. */
  tick: (value: number) => string
}

const TRENDS: readonly TrendSpec[] = [
  { key: 'restingHr', metric: 'restingHr', label: 'Resting heart rate', color: 'var(--ember)', unit: 'bpm', format: (v) => formatNumber(v), tick: (v) => formatNumber(v, 1) },
  { key: 'hrvMs', metric: 'hrv', label: 'Heart-rate variability', color: 'var(--ink)', unit: 'ms', format: (v) => formatNumber(v), tick: (v) => formatNumber(v, 1) },
  { key: 'sleepMin', metric: 'sleep', label: 'Time asleep', color: 'var(--sleep)', unit: 'h', format: (v) => hoursClock(v), tick: (v) => hoursClock(v) },
]

/** Resting heart rate, HRV and sleep over the 30 days up to the selected day, each against the person's usual level. */
export function TrendsSection({ history, date, onInfo }: { history: readonly DailyHealth[]; date: ISODate; onInfo: OpenInfo }) {
  const span = trendSpan(date, 30)
  return (
    <Section title="Trends, 30 days" variant="plain">
      {TRENDS.map((spec) => {
        const t = trend(history, span.from, span.to, spec.key)
        return (
          <Card key={spec.key}>
            <div className="recover-trend__head">
              <div className="grow">
                <div className="t-label">{spec.label}</div>
                <div className="recover-trend__value t-num">
                  {t.latest === undefined ? '–' : spec.format(t.latest)}
                  <span className="recover-inline-unit">{spec.unit}</span>
                  {t.usual !== undefined ? <span className="recover-trend__usual">{`usual ${spec.format(t.usual)}`}</span> : null}
                </div>
              </div>
              <InfoButton metric={spec.metric} onOpen={onInfo} />
            </div>
            <TimeChart
              series={[{ id: spec.key, label: spec.label, kind: 'line', color: spec.color, points: t.points }]}
              refLines={t.usual !== undefined ? [{ y: t.usual, label: 'Usual' }] : []}
              formatY={(y, use) => (use === 'tick' ? spec.tick(y) : spec.format(y))}
              height={132}
              ariaLabel={`${spec.label}, 30 days up to the selected day${t.usual !== undefined ? ', with your usual level' : ''}`}
              emptyText="No nights in these 30 days yet"
            />
            {t.count > 0 && t.usual === undefined ? <p className="t-small t-faint recover-after">Your usual level appears after three nights.</p> : null}
          </Card>
        )
      })}
    </Section>
  )
}

// ---------------------------------------------------------------- how recovery was reached

const EFFECT_CLASS = { raises: 'recover-effect recover-effect--up', lowers: 'recover-effect recover-effect--down', neutral: 'recover-effect', 'not-used': 'recover-effect recover-effect--off' } as const

/** The inputs of the recovery score next to their baselines, and which way each pushed. */
export function RecoverySection({ health, breakdown, onInfo }: { health: DailyHealth | null; breakdown: RecoveryBreakdown; onInfo: OpenInfo }) {
  const { result, baseline, stage, rows, sleepOnlyScore } = breakdown
  const score = health?.readiness
  return (
    <Section title="How recovery was reached" action={<InfoButton metric="recovery" onOpen={onInfo} />}>
      <div className="stack">
        <p className="t-muted">
          {score !== undefined
            ? `${Math.round(score)} % comes from last night's figures measured against your own recent nights.`
            : result.note || "The score compares last night's figures with your own recent nights."}
        </p>
        <Rows>
          {rows.map((row) => (
            <Row
              key={row.key}
              label={
                <span className="recover-input">
                  <span>{row.label}</span>
                  <small className="t-num">{row.against ? `${row.value}, ${row.against}` : row.value}</small>
                </span>
              }
              value={<span className={EFFECT_CLASS[row.effect]}>{effectLabel(row.effect)}</span>}
            />
          ))}
        </Rows>
        {sleepOnlyScore !== undefined && score !== undefined ? (
          <p className="t-small t-muted">
            {`With heart-rate variability and resting heart rate exactly at your baseline, this night's sleep alone would give ${sleepOnlyScore} %.`}
          </p>
        ) : null}
        <div className="cluster">
          <Tag>{baselineLabel(stage, baseline?.nights ?? 0)}</Tag>
        </div>
        <p className="t-small t-faint">{explain('recovery').caveat}</p>
      </div>
    </Section>
  )
}
