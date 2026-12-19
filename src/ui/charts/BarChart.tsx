import { useMemo } from 'react'
import { ChartEmpty, ChartTip, LABEL_WEIGHT, LiveReadout, TICK_SIZE, TICK_WEIGHT, TableView, measureText, useFontsReady, useScrub, useWidth, type TableData, type TipRow } from './frame'
import { barPath, fitLabels, linearScale, resolveYDomain } from './scale'

export interface BarDatum {
  /** Stable identity, e.g. the ISO date. Passed to onSelect. */
  key: string
  /** Short axis label: "M", "14", "W50". */
  label: string
  /** Longer name for the tooltip and the table: "Mon 14 Dec". Defaults to the label. */
  detail?: string
  /** null means no data for this slot: a faint tick is drawn instead of a bar. Values below zero count as zero. */
  value: number | null
  /** default: the series colour. muted: the same colour held back (e.g. a day still in progress). accent: the highlight colour. */
  tone?: 'default' | 'muted' | 'accent'
}

export interface BarChartProps {
  data: readonly BarDatum[]
  /** A dashed line across the plot, e.g. the calorie target, named and valued at its right end. */
  target?: { value: number; label: string }
  /** Formats a value for ticks, the tooltip and the table. Leave the unit to the card's caption. */
  formatY?: (value: number, use: 'tick' | 'detail') => string
  /** Total height in pixels, axis labels included. */
  height?: number
  /** Accessible name: what the chart shows, e.g. "Calories per day, last two weeks". */
  ariaLabel: string
  /** Shown instead of the chart when no bar has a value. */
  emptyText?: string
  /** Makes every bar a button; called with the datum's key. */
  onSelect?: (key: string) => void
  /** The bar that is currently selected: its slot is shaded and its axis label set in ink. */
  selectedKey?: string
  /** CSS colour of the bars, normally a token. Defaults to var(--ink). */
  color?: string
  /** CSS colour of bars with tone 'accent'. Defaults to var(--ember). */
  accentColor?: string
  /** What a bar measures, for the tooltip and the table header: "Eaten". */
  valueLabel?: string
  /** Header of the first table column. Defaults to "When". */
  categoryLabel?: string
}

const PAD_TOP = 10
const AXIS_BAND = 24
const MAX_BAR = 24
const LINE_GAP = 13

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })

interface Bar {
  key: string
  /** Left edge and width of the slot (the hit area), in pixels. */
  slotX: number
  slotWidth: number
  center: number
  /** Top of the bar; the baseline when there is no bar. */
  top: number
  path: string
  value: number | null
  color: string
  opacity: number
  name: string
}

/**
 * Vertical bars over ordered slots such as days or weeks: calories per day
 * against a target, protein per day, weekly training volume, sleep per night.
 * The axis starts at zero. Hover, tap or drag for a tooltip per bar; with
 * onSelect each bar is a real button. One series, one colour: use `tone` to
 * hold a bar back or pick it out, never to encode its value.
 */
export function BarChart({ data, target, formatY, height = 180, ariaLabel, emptyText = 'No data yet', onSelect, selectedKey, color = 'var(--ink)', accentColor = 'var(--ember)', valueLabel = 'Value', categoryLabel = 'When' }: BarChartProps) {
  const [wrapRef, width] = useWidth<HTMLDivElement>()
  const fonts = useFontsReady()
  const fy = formatY ?? ((value: number) => numberFormat.format(value))
  const targetValue = target && Number.isFinite(target.value) && target.value >= 0 ? target.value : null
  const hasSelection = selectedKey !== undefined && data.some((d) => d.key === selectedKey)

  const model = useMemo(() => {
    if (width <= 0 || data.length === 0) return null
    const values = data.map((d) => (d.value !== null && Number.isFinite(d.value) ? Math.max(0, d.value) : null))
    const y = resolveYDomain([...values, targetValue], 'from-zero', 4)
    const tickTexts = y.ticks.map((t) => fy(t, 'tick'))
    const left = Math.ceil(Math.max(0, ...tickTexts.map((t) => measureText(t)))) + 8
    const targetLines = targetValue !== null && target ? [target.label, fy(targetValue, 'detail')] : []
    const gutter = targetLines.length > 0 ? Math.ceil(Math.max(measureText(targetLines[0] ?? ''), measureText(targetLines[1] ?? '', TICK_SIZE, LABEL_WEIGHT))) + 8 : 0
    const right = width - gutter
    if (right - left < 40) return null
    const top = PAD_TOP
    const bottom = Math.max(top + 20, height - AXIS_BAND)
    const sy = linearScale([y.min, y.max], [bottom, top])
    const slot = (right - left) / data.length
    // Thin bars: never wider than 24px, and always at least a 2px gap to the neighbour.
    const barWidth = Math.max(1, Math.min(MAX_BAR, slot * 0.62, slot - 2))
    const bars: Bar[] = data.map((d, i) => {
      const value = values[i] ?? null
      const slotX = left + i * slot
      const center = slotX + slot / 2
      const yTop = value === null ? bottom : sy(value)
      return {
        key: d.key,
        slotX,
        slotWidth: slot,
        center,
        top: yTop,
        path: value === null ? '' : barPath(center - barWidth / 2, barWidth, bottom, yTop, 4),
        value,
        color: d.tone === 'accent' ? accentColor : color,
        opacity: d.tone === 'muted' ? 0.45 : 1,
        name: d.detail ?? d.label,
      }
    })
    const boxes = data.map((d, i) => ({ center: left + (i + 0.5) * slot, width: measureText(d.label) }))
    const kept = fitLabels(boxes, width, 6)
    const labels = data.flatMap((d, i) => {
      const at = kept.get(i)
      return at === undefined ? [] : [{ key: d.key, left: at, text: d.label }]
    })
    const targetY = targetValue === null ? null : sy(targetValue)
    return {
      left,
      right,
      top,
      bottom,
      barWidth,
      bars,
      labels,
      yTicks: y.ticks.map((t, i) => ({ y: sy(t), text: tickTexts[i] ?? '' })),
      targetY,
      targetLines,
      // Keep the two-line target label inside the plot's height.
      targetLabelY: targetY === null ? 0 : Math.max(top + LINE_GAP - 4, Math.min(bottom - LINE_GAP + 4, targetY)),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, targetValue, target?.label, formatY, width, height, color, accentColor, fonts])

  const count = model?.bars.length ?? 0
  const scrub = useScrub<HTMLDivElement>(count, (x) => {
    if (!model || count === 0) return null
    const slot = (model.right - model.left) / count
    return Math.max(0, Math.min(count - 1, Math.floor((x - model.left) / slot)))
  })

  const hasData = data.some((d) => d.value !== null && Number.isFinite(d.value))
  if (!hasData) {
    return (
      <figure className="chart" aria-label={ariaLabel}>
        <ChartEmpty height={height}>{emptyText}</ChartEmpty>
      </figure>
    )
  }

  const valueText = (value: number | null) => (value === null ? 'No data' : fy(value, 'detail'))
  const active = model && scrub.active !== null ? (model.bars[scrub.active] ?? null) : null

  const tipRows: TipRow[] = []
  if (active) {
    tipRows.push({ id: 'value', value: valueText(active.value), label: valueLabel, color: active.value === null ? undefined : active.color, kind: 'block' })
    if (target && targetValue !== null) tipRows.push({ id: 'target', value: fy(targetValue, 'detail'), label: target.label, color: 'var(--ink-2)', kind: 'dashed' })
  }

  const buildTable = (): TableData => ({
    columns: [categoryLabel, valueLabel],
    rows: data.map((d) => [d.detail ?? d.label, valueText(d.value !== null && Number.isFinite(d.value) ? Math.max(0, d.value) : null)]),
    note: target && targetValue !== null ? `${target.label}: ${fy(targetValue, 'detail')}.` : undefined,
  })

  const svg = model ? (
    <svg className="chart__svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role={onSelect ? 'img' : undefined} aria-label={onSelect ? ariaLabel : undefined} aria-hidden={onSelect ? undefined : true}>
      {model.yTicks.map((t, i) => (
        <g key={i}>
          <line className="chart-grid" x1={model.left} x2={model.right} y1={Math.round(t.y) + 0.5} y2={Math.round(t.y) + 0.5} />
          <text className="chart-tick" x={model.left - 8} y={t.y} dy="0.35em" textAnchor="end" fontSize={TICK_SIZE} fontWeight={TICK_WEIGHT}>
            {t.text}
          </text>
        </g>
      ))}
      {model.bars.map((bar) =>
        bar === active || (hasSelection && bar.key === selectedKey) ? <rect key={bar.key} className="chart-column" x={bar.slotX} y={model.top - 4} width={bar.slotWidth} height={model.bottom - model.top + 4} rx={Math.min(6, bar.slotWidth / 2)} /> : null,
      )}
      {model.bars.map((bar) => {
        if (bar.value === null) {
          const w = Math.max(4, model.barWidth * 0.6)
          return <rect key={bar.key} className="chart-nodata" x={bar.center - w / 2} y={model.bottom - 2} width={w} height={2} rx={1} />
        }
        return bar.path ? <path key={bar.key} className="chart-bar" d={bar.path} style={{ fill: bar.color, opacity: bar.opacity }} /> : null
      })}
      {model.targetY !== null ? (
        <>
          <line className="chart-ref" x1={model.left} x2={model.right} y1={model.targetY} y2={model.targetY} />
          <text className="chart-tick" textAnchor="end" fontSize={TICK_SIZE}>
            {model.targetLines.map((line, i) => (
              <tspan key={i} className={i === 1 ? 'chart-direct' : undefined} x={width} y={model.targetLabelY - LINE_GAP / 2 + i * LINE_GAP} dy="0.35em" fontWeight={i === 1 ? LABEL_WEIGHT : TICK_WEIGHT}>
                {line}
              </tspan>
            ))}
          </text>
        </>
      ) : null}
      {model.labels.map((label) => (
        <text key={label.key} className={`chart-tick${hasSelection && label.key === selectedKey ? ' chart-direct' : ''}`} x={label.left} y={model.bottom + 17} fontSize={TICK_SIZE} fontWeight={hasSelection && label.key === selectedKey ? LABEL_WEIGHT : TICK_WEIGHT}>
          {label.text}
        </text>
      ))}
    </svg>
  ) : null

  const tip = model && active ? <ChartTip x={active.center} y={Math.max(model.top, active.top)} limit={width} title={active.name} rows={tipRows} /> : null
  const { ref, onPointerDown, onPointerMove, onPointerLeave, onKeyDown, onFocus, onBlur } = scrub.bind

  return (
    <figure className="chart">
      <div className="chart__measure" ref={wrapRef}>
        {onSelect ? (
          <div className="chart__plot" style={{ height }} ref={ref} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerLeave={onPointerLeave}>
            {svg}
            {model?.bars.map((bar, i) => (
              <button
                key={bar.key}
                type="button"
                className="chart-hit"
                style={{ left: bar.slotX, width: bar.slotWidth, top: 0, height: model.bottom + AXIS_BAND }}
                aria-label={`${bar.name}, ${valueLabel}: ${valueText(bar.value)}`}
                aria-pressed={bar.key === selectedKey}
                onClick={() => onSelect(bar.key)}
                onFocus={(event) => {
                  if (event.currentTarget.matches(':focus-visible')) scrub.setActive(i)
                }}
                onBlur={() => scrub.setActive(null)}
              />
            ))}
            {tip}
          </div>
        ) : (
          <div className="chart__plot" role="img" aria-label={ariaLabel} tabIndex={0} style={{ height }} ref={ref} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerLeave={onPointerLeave} onKeyDown={onKeyDown} onFocus={onFocus} onBlur={onBlur}>
            {svg}
            {tip}
          </div>
        )}
      </div>
      <LiveReadout text={active && scrub.byKeyboard ? `${active.name}: ${valueText(active.value)}` : ''} />
      <TableView caption={ariaLabel} build={buildTable} />
    </figure>
  )
}
