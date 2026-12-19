import { useMemo } from 'react'
import { formatDuration, formatTime } from '@/lib/dates'
import { ChartEmpty, ChartTip, LiveReadout, TICK_SIZE, TICK_WEIGHT, TableView, measureText, useFontsReady, useScrub, useWidth, type TableData } from './frame'
import { fitLabels, invertScale, linearScale, timeTicks } from './scale'

export interface StageSpan {
  /** Epoch milliseconds. */
  start: number
  end: number
  /** The row it is drawn on: a larger level sits higher. Spans of one level share a label and a colour. */
  level: number
  /** The row's name, e.g. "Awake", "Light", "Deep". */
  label: string
  /** A CSS colour, normally a token such as 'var(--sleep-3)'. */
  color: string
}

export interface StageTimelineProps {
  spans: readonly StageSpan[]
  /** Fix the time range, e.g. bedtime to waking. Defaults to the first start and last end. */
  domain?: readonly [number, number]
  /** Total height in pixels, axis labels included. Defaults to fit the rows. */
  height?: number
  /** Accessible name: what the timeline shows, e.g. "Sleep stages last night". */
  ariaLabel: string
  /** Formats a clock time for ticks. Defaults to the locale's short hour. */
  formatTick?: (ms: number) => string
  /** Shown instead of the timeline when there are no spans. */
  emptyText?: string
  /** Header of the first table column. Defaults to "Stage". */
  spanLabel?: string
}

const PAD_TOP = 6
const AXIS_BAND = 24
const ROW = 20
const ROW_GAP = 6

const hourFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric' })
const hourMinuteFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

/**
 * A stretch of time shown as horizontal spans on stepped rows, like a
 * hypnogram: a night's sleep stages, or a day's activity. Each row is named
 * at its left, hours are marked along the bottom, and hovering, tapping or
 * dragging reads out the span under the pointer: its name, times and length.
 */
export function StageTimeline({ spans, domain, height, ariaLabel, formatTick, emptyText = 'No data yet', spanLabel = 'Stage' }: StageTimelineProps) {
  const [wrapRef, width] = useWidth<HTMLDivElement>()
  const fonts = useFontsReady()

  const clean = useMemo(
    () =>
      spans
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && Number.isFinite(s.level) && s.end > s.start)
        .slice()
        .sort((a, b) => a.start - b.start || a.level - b.level),
    [spans],
  )
  const levels = useMemo(() => [...new Set(clean.map((s) => s.level))].sort((a, b) => b - a), [clean])
  const naturalHeight = PAD_TOP + levels.length * ROW + Math.max(0, levels.length - 1) * ROW_GAP + AXIS_BAND
  const total = height ?? naturalHeight

  const model = useMemo(() => {
    if (width <= 0 || clean.length === 0) return null
    let t0 = clean[0]?.start ?? 0
    let t1 = clean.reduce((max, s) => Math.max(max, s.end), t0)
    if (domain && Number.isFinite(domain[0]) && Number.isFinite(domain[1]) && domain[0] !== domain[1]) {
      t0 = Math.min(domain[0], domain[1])
      t1 = Math.max(domain[0], domain[1])
    }
    const names = levels.map((level) => clean.find((s) => s.level === level)?.label ?? '')
    const left = Math.ceil(Math.max(0, ...names.map((name) => measureText(name)))) + 10
    const right = width
    if (right - left < 40) return null
    const rows = Math.max(1, levels.length)
    const inner = Math.max(rows * 8, total - PAD_TOP - AXIS_BAND)
    const gap = rows > 1 ? Math.min(ROW_GAP, inner / (rows * 4)) : 0
    const rowHeight = (inner - gap * (rows - 1)) / rows
    const rowTop = (level: number) => PAD_TOP + Math.max(0, levels.indexOf(level)) * (rowHeight + gap)
    const sx = linearScale([t0, t1], [left, right])
    const boxes = clean.map((s) => {
      const x0 = Math.max(left, Math.min(right, sx(s.start)))
      const x1 = Math.max(left, Math.min(right, sx(s.end)))
      return { x: x0, width: Math.max(0, x1 - x0), y: rowTop(s.level) }
    })
    const ticks = timeTicks(t0, t1, 5)
    const ft = formatTick ?? ((ms: number) => (ticks.unit === 'minute' ? hourMinuteFormat.format(ms) : hourFormat.format(ms)))
    const texts = ticks.ticks.map((t) => ft(t))
    const kept = fitLabels(
      ticks.ticks.map((t, i) => ({ center: sx(t), width: measureText(texts[i] ?? '') })),
      width,
      10,
    )
    const xTicks = ticks.ticks.flatMap((t, i) => {
      const at = kept.get(i)
      return at === undefined ? [] : [{ x: sx(t), left: at, text: texts[i] ?? '' }]
    })
    return { left, right, rowHeight, gap, bottom: PAD_TOP + inner, boxes, xTicks, names, rowTop, ix: invertScale([t0, t1], [left, right]) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clean, levels, domain?.[0], domain?.[1], width, total, formatTick, fonts])

  const scrub = useScrub<HTMLDivElement>(clean.length, (x, y) => {
    if (!model) return null
    const t = model.ix(x)
    let best: number | null = null
    let bestScore = Infinity
    clean.forEach((s, i) => {
      const box = model.boxes[i]
      if (!box || box.width <= 0) return
      // Nearest in time first; when spans overlap in time, the row under the pointer wins.
      const timeGap = t < s.start ? s.start - t : t > s.end ? t - s.end : 0
      const rowGap = Math.abs(y - (box.y + model.rowHeight / 2))
      const score = timeGap * 1e6 + rowGap
      if (score < bestScore) {
        best = i
        bestScore = score
      }
    })
    return best
  })

  if (clean.length === 0) {
    return (
      <figure className="chart" aria-label={ariaLabel}>
        <ChartEmpty height={height ?? 96}>{emptyText}</ChartEmpty>
      </figure>
    )
  }

  const timeRange = (s: StageSpan) => `${formatTime(s.start)} – ${formatTime(s.end)}`
  const minutes = (s: StageSpan) => formatDuration((s.end - s.start) / 60_000)
  const active = scrub.active
  const activeSpan = active === null ? undefined : clean[active]
  const activeBox = active === null ? undefined : model?.boxes[active]

  const buildTable = (): TableData => ({
    columns: [spanLabel, 'From', 'To', 'Length'],
    rows: clean.map((s) => [s.label, formatTime(s.start), formatTime(s.end), minutes(s)]),
  })

  return (
    <figure className="chart">
      <div className="chart__measure" ref={wrapRef}>
        <div className="chart__plot" role="img" aria-label={ariaLabel} tabIndex={0} style={{ height: total }} {...scrub.bind}>
          {model ? (
            <svg className="chart__svg" width={width} height={total} viewBox={`0 0 ${width} ${total}`} aria-hidden="true">
              {levels.map((level, i) => (
                <g key={level}>
                  <rect className="chart-track" x={model.left} y={model.rowTop(level)} width={model.right - model.left} height={model.rowHeight} rx={4} />
                  <text className="chart-tick" x={0} y={model.rowTop(level) + model.rowHeight / 2} dy="0.35em" fontSize={TICK_SIZE} fontWeight={TICK_WEIGHT}>
                    {model.names[i]}
                  </text>
                </g>
              ))}
              {clean.map((s, i) => {
                const box = model.boxes[i]
                if (!box || box.width <= 0) return null
                const w = Math.max(1.5, box.width)
                return (
                  <rect
                    key={i}
                    className="chart-segment"
                    x={box.x}
                    y={box.y}
                    width={w}
                    height={model.rowHeight}
                    rx={Math.min(4, w / 2, model.rowHeight / 2)}
                    style={{ fill: s.color, opacity: active !== null && active !== i ? 0.4 : 1 }}
                  />
                )
              })}
              {model.xTicks.map((t, i) => (
                <g key={i}>
                  <line className="chart-grid" x1={Math.round(t.x) + 0.5} x2={Math.round(t.x) + 0.5} y1={model.bottom + 2} y2={model.bottom + 6} />
                  <text className="chart-tick" x={t.left} y={model.bottom + 19} fontSize={TICK_SIZE} fontWeight={TICK_WEIGHT}>
                    {t.text}
                  </text>
                </g>
              ))}
            </svg>
          ) : null}
          {model && activeSpan && activeBox ? (
            <ChartTip
              x={activeBox.x + activeBox.width / 2}
              y={Math.max(PAD_TOP, activeBox.y)}
             
              limit={width}
              title={activeSpan.label}
              rows={[{ id: 'span', value: minutes(activeSpan), label: timeRange(activeSpan), color: activeSpan.color, kind: 'block' }]}
            />
          ) : null}
        </div>
      </div>
      <LiveReadout text={activeSpan && scrub.byKeyboard ? `${activeSpan.label}, ${timeRange(activeSpan)}, ${minutes(activeSpan)}` : ''} />
      <TableView caption={ariaLabel} build={buildTable} />
    </figure>
  )
}
