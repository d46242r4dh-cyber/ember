import { useId, useMemo } from 'react'
import { ChartEmpty, ChartTip, LABEL_WEIGHT, Legend, LiveReadout, TICK_SIZE, TICK_WEIGHT, TableView, measureText, safeId, useFontsReady, useScrub, useWidth, type KeyKind, type TableData, type TipRow } from './frame'
import {
  areaPath,
  cleanPoints,
  dotsPath,
  fitLabels,
  indexTicks,
  invertScale,
  lastPoint,
  linePath,
  linearScale,
  nearestIndex,
  pointAt,
  resolveYDomain,
  thinPoints,
  timeTicks,
  unionXs,
  type Point,
  type Scale,
  type TimeUnit,
  type YDomain,
} from './scale'

export interface TimeSeries {
  id: string
  /** Shown in the legend, the tooltip and the table. */
  label: string
  /** A CSS colour, normally a token such as 'var(--ember)'. Defaults to var(--ink). */
  color?: string
  /** line: solid 2px. dots: one marker per reading. dashed: a projection or estimate. area: a line over a soft fade. */
  kind: 'line' | 'dots' | 'dashed' | 'area'
  /** x is epoch milliseconds on a time scale, or a position on an index scale. A null y is a gap. */
  points: readonly Point[]
}

export interface RefLine {
  y: number
  /** Its name, e.g. "Goal". The value is added from formatY. */
  label: string
}

export interface Band {
  y0: number
  y1: number
  label: string
  color: string
}

export interface TimeChartProps {
  series: readonly TimeSeries[]
  /** time (default): x is epoch ms and ticks fall on local hours, midnights, Mondays, month starts. index: x is 0, 1, 2... */
  xScale?: 'time' | 'index'
  /** Fix the x range, e.g. a whole day from midnight to midnight. Defaults to the range of the data. */
  xDomain?: readonly [number, number]
  /** Formats an x value: 'tick' for the axis (keep it short), 'detail' for the tooltip and the table. */
  formatX?: (x: number, use: 'tick' | 'detail') => string
  /** Formats a y value, for ticks, labels, the tooltip and the table. Leave the unit to the card's caption. */
  formatY?: (y: number, use: 'tick' | 'detail') => string
  /** 'fit' (default) hugs the data, 'from-zero' anchors the axis at zero, or give explicit bounds. */
  yDomain?: YDomain
  /** Horizontal dashed lines for a goal, limit or average. */
  refLines?: readonly RefLine[]
  /** Horizontal bands behind the data, e.g. heart-rate zones. Each is labelled at the right edge. */
  bands?: readonly Band[]
  /** Total height in pixels, axis labels included. */
  height?: number
  /** Accessible name: what the chart shows, e.g. "Body weight, last six weeks". */
  ariaLabel: string
  /** Header of the first table column. Defaults to "When" or "No.". */
  xLabel?: string
  /** Shown instead of the chart when no series has a value. */
  emptyText?: string
}

const PAD_TOP = 10
const AXIS_BAND = 24
const INSET = 6
const LINE_GAP = 13

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const tickFormats: Record<TimeUnit, Intl.DateTimeFormat> = {
  minute: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }),
  hour: new Intl.DateTimeFormat(undefined, { hour: 'numeric' }),
  day: new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }),
  week: new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }),
  month: new Intl.DateTimeFormat(undefined, { month: 'short' }),
  year: new Intl.DateTimeFormat(undefined, { year: 'numeric' }),
}
const detailDay = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const detailTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const detailDayTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

const keyKind: Record<TimeSeries['kind'], KeyKind> = { line: 'line', dots: 'dots', dashed: 'dashed', area: 'area' }

interface GutterLabel {
  id: string
  /** Centre of the label block, in pixels. */
  y: number
  lines: readonly { text: string; strong: boolean }[]
}

interface DrawnSeries {
  id: string
  label: string
  color: string
  kind: TimeSeries['kind']
  points: readonly Point[]
  line: string
  area: string
  dots: string
  dotRadius: number
  end: { x: number; y: number } | null
}

interface Model {
  width: number
  height: number
  plot: { left: number; right: number; top: number; bottom: number }
  sx: Scale
  sy: Scale
  /** Pixel position back to an x value. */
  ix: Scale
  /** One screen pixel in x data units: the tolerance for "the same x". */
  xPerPixel: number
  yTicks: readonly { y: number; text: string }[]
  xTicks: readonly { x: number; left: number; text: string }[]
  series: readonly DrawnSeries[]
  refs: readonly { y: number; label: string; value: string }[]
  bands: readonly { top: number; bottom: number; color: string; label: string }[]
  gutter: readonly GutterLabel[]
  stops: readonly number[]
  fx: (x: number, use: 'tick' | 'detail') => string
  fy: (y: number, use: 'tick' | 'detail') => string
}

/** All the geometry of a time chart for one size and one set of data. */
function buildModel(props: TimeChartProps, width: number, height: number): Model | null {
  const { xScale = 'time', yDomain = 'fit' } = props
  const cleaned = props.series.map((s) => ({ ...s, points: cleanPoints(s.points) }))
  const stops = unionXs(cleaned.map((s) => s.points))
  if (stops.length === 0 || width <= 0) return null

  // x domain: the data, or what was asked for; a single moment is given some room.
  let x0 = stops[0] ?? 0
  let x1 = stops[stops.length - 1] ?? 0
  const asked = props.xDomain
  if (asked && Number.isFinite(asked[0]) && Number.isFinite(asked[1]) && asked[0] !== asked[1]) {
    x0 = Math.min(asked[0], asked[1])
    x1 = Math.max(asked[0], asked[1])
  }
  // A single moment sits in the middle of the plot and is the only thing marked on the axis.
  const lone = x0 === x1 ? x0 : null
  if (lone !== null) {
    const pad = xScale === 'time' ? 12 * 3_600_000 : 0.5
    x0 -= pad
    x1 += pad
  }

  const ticks = lone !== null ? { unit: 'day' as TimeUnit, step: 1, ticks: [lone] } : xScale === 'time' ? timeTicks(x0, x1, 5) : { unit: 'day' as TimeUnit, step: 1, ticks: indexTicks(x0, x1, 5) }
  const span = x1 - x0
  // Readings stamped at local midnight are one-a-day data: name the day, not the time.
  const daily = xScale === 'time' && stops.every((x) => {
    const d = new Date(x)
    return d.getHours() === 0 && d.getMinutes() === 0
  })
  const fx =
    props.formatX ??
    ((x: number, use: 'tick' | 'detail') => {
      if (xScale === 'index') return numberFormat.format(x)
      if (use === 'tick') return tickFormats[ticks.unit].format(x)
      if (daily) return detailDay.format(x)
      return span <= 86_400_000 ? detailTime.format(x) : span <= 3 * 86_400_000 ? detailDayTime.format(x) : detailDay.format(x)
    })
  const fy = props.formatY ?? ((y: number) => numberFormat.format(y))

  // y domain: the values in view, plus reference lines, which must stay visible.
  const refValues = (props.refLines ?? []).filter((r) => Number.isFinite(r.y))
  const values: number[] = refValues.map((r) => r.y)
  for (const s of cleaned) for (const p of s.points) if (p.y !== null && p.x >= x0 && p.x <= x1) values.push(p.y)
  const y = resolveYDomain(values, yDomain, 4)

  const yTickTexts = y.ticks.map((t) => fy(t, 'tick'))
  const left = Math.ceil(Math.max(0, ...yTickTexts.map((t) => measureText(t)))) + 8
  const top = PAD_TOP
  const bottom = Math.max(top + 20, height - AXIS_BAND)
  const sy = linearScale([y.min, y.max], [bottom, top])
  const inDomain = (value: number) => value >= y.min && value <= y.max

  // Right gutter: direct labels for reference lines, bands and last values, in that order of priority.
  const wanted: GutterLabel[] = []
  const refs = refValues.filter((r) => inDomain(r.y)).map((r) => ({ y: sy(r.y), label: r.label, value: fy(r.y, 'detail') }))
  refs.forEach((r, i) =>
    wanted.push({
      id: `ref${i}`,
      y: r.y,
      lines: [
        { text: r.label, strong: false },
        { text: r.value, strong: true },
      ],
    }),
  )
  const bands = (props.bands ?? [])
    .filter((b) => Number.isFinite(b.y0) && Number.isFinite(b.y1))
    .map((b) => {
      const lo = Math.max(y.min, Math.min(b.y0, b.y1))
      const hi = Math.min(y.max, Math.max(b.y0, b.y1))
      return { top: sy(hi), bottom: sy(lo), color: b.color, label: b.label, visible: hi > lo }
    })
    .filter((b) => b.visible)
  bands.forEach((b, i) => {
    if (b.bottom - b.top >= LINE_GAP) wanted.push({ id: `band${i}`, y: (b.top + b.bottom) / 2, lines: [{ text: b.label, strong: false }] })
  })
  const ends = cleaned.map((s) => (s.kind === 'dots' ? null : lastPoint(s.points.filter((p) => p.x >= x0 && p.x <= x1))))
  ends.forEach((end, i) => {
    // Only a line that runs to the right edge can be labelled beside its end.
    if (end && end.y !== null && inDomain(end.y) && (x1 - end.x) / span < 0.03) wanted.push({ id: `end${i}`, y: sy(end.y), lines: [{ text: fy(end.y, 'detail'), strong: true }] })
  })
  const gutter: GutterLabel[] = []
  for (const label of wanted) {
    const half = (label.lines.length * LINE_GAP) / 2
    const yy = Math.max(top - 4 + half, Math.min(bottom + 4 - half, label.y))
    // A label that would touch one already placed is dropped, not nudged: the tooltip and table still carry it.
    const clash = gutter.some((placed) => Math.abs(placed.y - yy) < half + (placed.lines.length * LINE_GAP) / 2 + 1)
    if (!clash) gutter.push({ ...label, y: yy })
  }
  const gutterWidth = Math.max(0, ...gutter.flatMap((label) => label.lines.map((line) => measureText(line.text, TICK_SIZE, line.strong ? LABEL_WEIGHT : TICK_WEIGHT))))
  const hasBandKeys = bands.length > 0
  const right = width - (gutter.length > 0 ? Math.ceil(gutterWidth) + 8 + (hasBandKeys ? 5 : 0) : hasBandKeys ? 5 : 2)
  if (right - left < 40) return null

  const sx = linearScale([x0, x1], [left + INSET, right - INSET])
  const plotWidth = right - left - INSET * 2
  const xPerPixel = span / plotWidth

  const drawn: DrawnSeries[] = cleaned.map((s, i) => {
    const color = s.color ?? 'var(--ink)'
    const inView = s.points
    let line = ''
    let area = ''
    let dots = ''
    let dotRadius = 0
    if (s.kind === 'dots') {
      const count = inView.reduce((n, p) => n + (p.y === null ? 0 : 1), 0)
      // Markers shrink as readings crowd together, from 8px across down to 4.5.
      dotRadius = Math.max(2.25, Math.min(4, (plotWidth / Math.max(1, count - 1)) * 0.42))
      dots = dotsPath(inView, sx, sy, dotRadius)
    } else {
      const thin = thinPoints(inView, x0, x1, Math.max(1, Math.round(plotWidth)))
      line = linePath(thin, sx, sy)
      if (s.kind === 'area') area = areaPath(thin, sx, sy, bottom)
    }
    const end = ends[i]
    return {
      id: s.id,
      label: s.label,
      color,
      kind: s.kind,
      points: s.points,
      line,
      area,
      dots,
      dotRadius,
      end: end && end.y !== null && inDomain(end.y) ? { x: sx(end.x), y: sy(end.y) } : null,
    }
  })

  const xTexts = ticks.ticks.map((t) => fx(t, 'tick'))
  const xBoxes = ticks.ticks.map((t, i) => ({ center: sx(t), width: measureText(xTexts[i] ?? '') }))
  const kept = fitLabels(xBoxes, width, 10)
  const xTicks = ticks.ticks.flatMap((t, i) => {
    const at = kept.get(i)
    return at === undefined ? [] : [{ x: sx(t), left: at, text: xTexts[i] ?? '' }]
  })

  return {
    width,
    height,
    plot: { left, right, top, bottom },
    sx,
    sy,
    ix: invertScale([x0, x1], [left + INSET, right - INSET]),
    xPerPixel,
    yTicks: y.ticks.map((t, i) => ({ y: sy(t), text: yTickTexts[i] ?? '' })),
    xTicks,
    series: drawn,
    refs,
    bands,
    gutter,
    stops: stops.filter((x) => x >= x0 && x <= x1),
    fx,
    fy,
  }
}

/** The parts of the chart that do not change while the reader scrubs. */
function StaticLayer({ model, uid }: { model: Model; uid: string }) {
  const { plot, width } = model
  return (
    <>
      <defs>
        <clipPath id={`${uid}-clip`}>
          <rect x={plot.left} y={plot.top - 2} width={Math.max(0, plot.right - plot.left)} height={plot.bottom - plot.top + 3} />
        </clipPath>
        {model.series.map((s, i) =>
          s.kind === 'area' ? (
            <linearGradient id={`${uid}-fade${i}`} key={s.id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style={{ stopColor: s.color, stopOpacity: 0.22 }} />
              <stop offset="100%" style={{ stopColor: s.color, stopOpacity: 0 }} />
            </linearGradient>
          ) : null,
        )}
      </defs>

      {model.bands.map((b, i) => (
        <g key={i}>
          <rect className="chart-band" x={plot.left} y={b.top} width={plot.right - plot.left} height={Math.max(0, b.bottom - b.top - 2)} style={{ fill: b.color }} />
          <rect x={plot.right + 2} y={b.top} width={3} height={Math.max(0, b.bottom - b.top - 2)} rx={1.5} style={{ fill: b.color }} />
        </g>
      ))}

      {model.yTicks.map((t, i) => (
        <g key={i}>
          {plot.bottom - t.y > 3 ? <line className="chart-grid" x1={plot.left} x2={plot.right} y1={Math.round(t.y) + 0.5} y2={Math.round(t.y) + 0.5} /> : null}
          <text className="chart-tick" x={plot.left - 8} y={t.y} dy="0.35em" textAnchor="end" fontSize={TICK_SIZE} fontWeight={TICK_WEIGHT}>
            {t.text}
          </text>
        </g>
      ))}
      <line className="chart-grid" x1={plot.left} x2={plot.right} y1={Math.round(plot.bottom) + 0.5} y2={Math.round(plot.bottom) + 0.5} />
      {model.xTicks.map((t, i) => (
        <g key={i}>
          <line className="chart-grid" x1={Math.round(t.x) + 0.5} x2={Math.round(t.x) + 0.5} y1={plot.bottom} y2={plot.bottom + 4} />
          <text className="chart-tick" x={t.left} y={plot.bottom + 17} fontSize={TICK_SIZE} fontWeight={TICK_WEIGHT}>
            {t.text}
          </text>
        </g>
      ))}

      <g clipPath={`url(#${uid}-clip)`}>
        {model.series.map((s, i) => (s.area ? <path key={s.id} d={s.area} fill={`url(#${uid}-fade${i})`} /> : null))}
      </g>
      {model.series.map((s) => (s.dots ? <path key={s.id} className="chart-dots" d={s.dots} style={{ fill: s.color }} /> : null))}
      {model.refs.map((r, i) => (
        <line key={i} className="chart-ref" x1={plot.left} x2={plot.right} y1={r.y} y2={r.y} />
      ))}
      <g clipPath={`url(#${uid}-clip)`}>
        {model.series.map((s) => (s.line ? <path key={s.id} className={`chart-line${s.kind === 'dashed' ? ' chart-line--dashed' : ''}`} d={s.line} style={{ stroke: s.color }} /> : null))}
      </g>
      {model.series.map((s) => (s.end ? <circle key={s.id} className="chart-end" cx={s.end.x} cy={s.end.y} r={4} style={{ fill: s.color }} /> : null))}

      {model.gutter.map((label) => (
        <text key={label.id} className="chart-tick" x={width} textAnchor="end" fontSize={TICK_SIZE}>
          {label.lines.map((line, i) => (
            <tspan
              key={i}
              className={line.strong ? 'chart-direct' : undefined}
              x={width}
              y={label.y - ((label.lines.length - 1) * LINE_GAP) / 2 + i * LINE_GAP}
              dy="0.35em"
              fontWeight={line.strong ? LABEL_WEIGHT : TICK_WEIGHT}
            >
              {line.text}
            </tspan>
          ))}
        </text>
      ))}
    </>
  )
}

/**
 * One or more series over time, or over an ordered index: body weight with a
 * trend and a goal, heart rate across a day, a 30-day resting heart rate. The
 * reader hovers, taps or drags to get a crosshair and every series' value at
 * the nearest reading; the same data sits in a table under "Show as table".
 * One y axis only: series must share a unit.
 */
export function TimeChart(props: TimeChartProps) {
  const { series, ariaLabel, emptyText = 'No data yet', height = 200, xScale = 'time', xLabel, refLines } = props
  const uid = safeId(useId())
  const [wrapRef, width] = useWidth<HTMLDivElement>()
  const fonts = useFontsReady()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => buildModel(props, width, height), [series, props.xDomain, props.yDomain, refLines, props.bands, props.formatX, props.formatY, xScale, width, height, fonts])
  const statics = useMemo(() => (model ? <StaticLayer model={model} uid={uid} /> : null), [model, uid])

  const stops = model?.stops ?? []
  const scrub = useScrub<HTMLDivElement>(stops.length, (x) => {
    if (!model) return null
    const index = nearestIndex(stops, model.ix(x))
    return index < 0 ? null : index
  })

  const hasData = series.some((s) => s.points.some((p) => p.y !== null && Number.isFinite(p.y) && Number.isFinite(p.x)))
  if (!hasData) {
    return (
      <figure className="chart" aria-label={ariaLabel}>
        <ChartEmpty height={height}>{emptyText}</ChartEmpty>
      </figure>
    )
  }

  const legend = series.length >= 2 ? series.map((s) => ({ id: s.id, label: s.label, color: s.color ?? 'var(--ink)', kind: keyKind[s.kind] })) : null

  let found: { x: number; title: string; rows: TipRow[]; marks: { id: string; y: number; color: string }[] } | null = null
  if (model && scrub.active !== null) {
    const at = stops[scrub.active]
    if (at !== undefined) {
      const rows: TipRow[] = []
      const marks: { id: string; y: number; color: string }[] = []
      for (const s of model.series) {
        const point = pointAt(s.points, at, model.xPerPixel)
        if (point && point.y !== null) {
          const y = model.sy(point.y)
          if (y >= model.plot.top - 2 && y <= model.plot.bottom + 2) marks.push({ id: s.id, y, color: s.color })
        }
        // A series with no reading here is left out, so the readout stays short.
        if (point && point.y !== null) rows.push({ id: s.id, value: model.fy(point.y, 'detail'), label: s.label, color: s.color, kind: keyKind[s.kind] })
      }
      for (const [i, r] of model.refs.entries()) rows.push({ id: `ref${i}`, value: r.value, label: r.label, color: 'var(--ink-2)', kind: 'dashed' })
      found = { x: model.sx(at), title: model.fx(at, 'detail'), rows, marks }
    }
  }
  const hover = found

  const buildTable = (): TableData => {
    const cleaned = series.map((s) => cleanPoints(s.points))
    // Days with no reading stay in the table, as a dash.
    const xs = unionXs(cleaned, true)
    const fx = model?.fx ?? ((x: number) => String(x))
    const fy = model?.fy ?? ((y: number) => String(y))
    const tolerance = model?.xPerPixel ?? 0
    const rows = xs.map((x) => [
      fx(x, 'detail'),
      ...cleaned.map((points) => {
        const point = pointAt(points, x, tolerance)
        return point && point.y !== null ? fy(point.y, 'detail') : '–'
      }),
    ])
    const notes = (refLines ?? []).filter((r) => Number.isFinite(r.y)).map((r) => `${r.label}: ${fy(r.y, 'detail')}.`)
    for (const b of props.bands ?? []) notes.push(`${b.label}: ${fy(Math.min(b.y0, b.y1), 'detail')} to ${fy(Math.max(b.y0, b.y1), 'detail')}.`)
    return { columns: [xLabel ?? (xScale === 'time' ? 'When' : 'No.'), ...series.map((s) => s.label)], rows, note: notes.join(' ') || undefined }
  }

  const readout = hover && scrub.byKeyboard ? `${hover.title}: ${hover.rows.map((row) => `${row.label} ${row.value}`).join(', ')}` : ''

  return (
    <figure className="chart">
      {legend ? <Legend items={legend} /> : null}
      <div className="chart__measure" ref={wrapRef}>
        <div className="chart__plot" role="img" aria-label={ariaLabel} tabIndex={0} style={{ height }} {...scrub.bind}>
          {model ? (
            <svg className="chart__svg" width={model.width} height={model.height} viewBox={`0 0 ${model.width} ${model.height}`} aria-hidden="true">
              {statics}
              {hover ? (
                <g>
                  <line className="chart-cross" x1={hover.x} x2={hover.x} y1={model.plot.top - 4} y2={model.plot.bottom} />
                  {hover.marks.map((mark) => (
                    <circle key={mark.id} className="chart-end" cx={hover.x} cy={mark.y} r={4.5} style={{ fill: mark.color }} />
                  ))}
                </g>
              ) : null}
            </svg>
          ) : null}
          {model && hover ? <ChartTip x={hover.x} y={model.plot.top} limit={model.width} title={hover.title} rows={hover.rows} /> : null}
        </div>
      </div>
      <LiveReadout text={readout} />
      <TableView caption={ariaLabel} build={buildTable} />
    </figure>
  )
}
