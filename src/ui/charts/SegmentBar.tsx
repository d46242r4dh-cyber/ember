import { ChartEmpty, ChartTip, LiveReadout, TableView, useScrub, useWidth, type TableData } from './frame'
import { segmentLayout, shares } from './scale'

export interface Segment {
  id: string
  /** The part's name; always shown in the legend, so identity never rests on colour. */
  label: string
  /** Its amount. Negative and non-finite amounts count as zero. */
  value: number
  /** A CSS colour, normally a token such as 'var(--protein)' or 'var(--zone-3)'. */
  color: string
}

export interface SegmentBarProps {
  segments: readonly Segment[]
  /** Formats an amount for the legend, the tooltip and the table: "132 g", "42 min". */
  formatValue?: (value: number) => string
  /** Accessible name: what the whole is, e.g. "Energy from each macro today". */
  ariaLabel: string
  /** Thickness of the bar in pixels. */
  height?: number
  /** Shown instead of the bar when every part is zero. */
  emptyText?: string
  /** Header of the first table column. Defaults to "Part". */
  partLabel?: string
}

const GAP = 2
const TOUCH_PAD = 10

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })

/**
 * One whole split into parts: the macro energy split, time in heart-rate
 * zones, share of sleep stages. Widths are proportional to the amounts, with
 * 2px surface-coloured gaps. The legend under the bar names every part and
 * gives its amount and share, so nothing depends on colour or on hovering.
 * Use it for up to about six parts.
 */
export function SegmentBar({ segments, formatValue, ariaLabel, height = 12, emptyText = 'No data yet', partLabel = 'Part' }: SegmentBarProps) {
  const [wrapRef, width] = useWidth<HTMLDivElement>()
  const fv = formatValue ?? ((value: number) => numberFormat.format(value))
  const values = segments.map((s) => (Number.isFinite(s.value) && s.value > 0 ? s.value : 0))
  const percents = shares(values)
  const boxes = segmentLayout(values, width, GAP, 3)
  const thickness = Math.max(4, Number.isFinite(height) ? height : 12)

  const scrub = useScrub<HTMLDivElement>(segments.length, (x) => {
    let best: number | null = null
    let bestDistance = Infinity
    boxes.forEach((box, i) => {
      if (box.width <= 0) return
      const distance = x < box.x ? box.x - x : x > box.x + box.width ? x - box.x - box.width : 0
      if (distance < bestDistance) {
        best = i
        bestDistance = distance
      }
    })
    return best
  })

  const total = values.reduce((sum, v) => sum + v, 0)
  if (total <= 0) {
    return (
      <figure className="chart" aria-label={ariaLabel}>
        <ChartEmpty height={thickness + TOUCH_PAD * 2 + 40}>{emptyText}</ChartEmpty>
      </figure>
    )
  }

  const active = scrub.active
  const activeSegment = active === null ? undefined : segments[active]
  const activeBox = active === null ? undefined : boxes[active]
  const describe = (i: number) => `${fv(values[i] ?? 0)}, ${percents[i] ?? 0}%`

  const buildTable = (): TableData => ({
    columns: [partLabel, 'Amount', 'Share'],
    rows: segments.map((s, i) => [s.label, fv(values[i] ?? 0), `${percents[i] ?? 0}%`]),
  })

  // Up to three parts with short figures sit side by side; anything longer gets a row each.
  const wide = segments.length <= 3 && values.every((v) => fv(v).length <= 6)

  return (
    <figure className="chart">
      <div className="chart__measure" ref={wrapRef}>
        <div className="chart__plot chart__plot--thin" role="img" aria-label={ariaLabel} tabIndex={0} style={{ height: thickness + TOUCH_PAD * 2, padding: `${TOUCH_PAD}px 0` }} {...scrub.bind}>
          {width > 0 ? (
            <svg className="chart__svg" width={width} height={thickness} viewBox={`0 0 ${width} ${thickness}`} aria-hidden="true">
              {segments.map((s, i) => {
                const box = boxes[i]
                if (!box || box.width <= 0) return null
                return (
                  <rect
                    key={s.id}
                    className="chart-segment"
                    x={box.x}
                    y={0}
                    width={box.width}
                    height={thickness}
                    rx={Math.min(4, thickness / 2, box.width / 2)}
                    style={{ fill: s.color, opacity: active !== null && active !== i ? 0.4 : 1 }}
                  />
                )
              })}
            </svg>
          ) : null}
          {activeSegment && activeBox && active !== null ? (
            <ChartTip
              x={activeBox.x + activeBox.width / 2}
              y={TOUCH_PAD}
             
              limit={width}
              title={activeSegment.label}
              rows={[{ id: 'value', value: fv(values[active] ?? 0), label: `${percents[active] ?? 0}%`, color: activeSegment.color, kind: 'block' }]}
            />
          ) : null}
        </div>
      </div>
      <ul className={`chart-parts${wide ? ' chart-parts--wide' : ''}`}>
        {segments.map((s, i) => (
          <li className="chart-parts__item" key={s.id}>
            <span className="chart-parts__name">
              <span className="chart-parts__swatch" style={{ background: s.color }} aria-hidden="true" />
              <span className={wide ? 't-label' : undefined}>{s.label}</span>
            </span>
            <span className="chart-parts__figures">
              <span className="chart-parts__value">{fv(values[i] ?? 0)}</span>
              <span className="chart-parts__share">{percents[i] ?? 0}%</span>
            </span>
          </li>
        ))}
      </ul>
      <LiveReadout text={activeSegment && active !== null && scrub.byKeyboard ? `${activeSegment.label}: ${describe(active)}` : ''} />
      <TableView caption={ariaLabel} build={buildTable} />
    </figure>
  )
}
