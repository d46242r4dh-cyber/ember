import { extent, linePath, linearScale, type Point } from './scale'

export interface SparklineProps {
  /** Readings in order, oldest first. A null is a gap. */
  values: readonly (number | null)[]
  /** A CSS colour, normally a token. Defaults to var(--ink-2). */
  color?: string
  width?: number
  height?: number
  /** Marks the latest reading with a dot. */
  endDot?: boolean
}

/**
 * A tiny inline trend with no axes, for a tile or a list row. It is hidden
 * from screen readers: the number and words beside it carry the meaning.
 * The line is scaled to its own range, so it shows shape, not size.
 */
export function Sparkline({ values, color = 'var(--ink-2)', width = 96, height = 28, endDot = false }: SparklineProps) {
  const w = Number.isFinite(width) && width > 0 ? width : 96
  const h = Number.isFinite(height) && height > 0 ? height : 28
  const points: Point[] = values.map((y, x) => ({ x, y: y !== null && Number.isFinite(y) ? y : null }))
  const range = extent(points.map((p) => p.y))
  let path = ''
  let end: { x: number; y: number } | null = null
  if (range) {
    const pad = 4
    // A single reading is the latest one, so it sits at the right end.
    const sx = points.length === 1 ? () => w - pad : linearScale([0, points.length - 1], [pad, w - pad])
    // A flat series has a zero-width domain, which the scale draws as a level line through the middle.
    const sy = linearScale(range, [h - pad, pad])
    path = linePath(points, sx, sy)
    for (let i = points.length - 1; i >= 0; i--) {
      const p = points[i]
      if (p && p.y !== null) {
        end = { x: sx(p.x), y: sy(p.y) }
        break
      }
    }
  }
  return (
    <svg className="sparkline" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" focusable="false">
      {path ? <path className="chart-line" d={path} style={{ stroke: color }} /> : null}
      {endDot && end ? <circle className="chart-end" cx={end.x} cy={end.y} r={3} style={{ fill: color }} /> : null}
    </svg>
  )
}
