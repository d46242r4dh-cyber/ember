/*
 * The parts every chart shares: container measuring, text measuring, the
 * tap-and-drag readout behaviour, the tooltip, the legend, the empty state and
 * the "Show as table" disclosure. Internal to src/ui/charts.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react'

/** Axis and direct-label text. Set as SVG attributes and used by measureText, so the two cannot drift. */
export const TICK_SIZE = 11
export const TICK_WEIGHT = 520
export const LABEL_WEIGHT = 680

// ---------------------------------------------------------------- measuring

/**
 * Width in CSS pixels of the element the returned ref is attached to; 0 until it has been
 * measured. The ref is a callback, so an element that only appears later (a chart that was
 * empty when it mounted) is measured as soon as it exists.
 */
export function useWidth<T extends HTMLElement>(): [(element: T | null) => void, number] {
  const [width, setWidth] = useState(0)
  const observer = useRef<ResizeObserver | null>(null)
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect()
    observer.current = null
    if (!element) return
    const apply = (w: number) => setWidth((previous) => (Math.abs(previous - w) < 0.5 ? previous : Math.round(w)))
    apply(element.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    observer.current = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) apply(entry.contentRect.width)
    })
    observer.current.observe(element)
  }, [])
  return [ref, width]
}

let measureContext: CanvasRenderingContext2D | null | undefined
let fontFamily: string | undefined
const widthCache = new Map<string, number>()

/**
 * Rendered width of a short text in the app font, in pixels, so labels can be
 * laid out without collisions before they are drawn. Falls back to an estimate
 * where there is no canvas.
 */
export function measureText(text: string, size: number = TICK_SIZE, weight: number = TICK_WEIGHT): number {
  const key = `${weight}/${size}/${text}`
  const cached = widthCache.get(key)
  if (cached !== undefined) return cached
  let width = text.length * size * 0.6
  if (typeof document !== 'undefined') {
    if (measureContext === undefined) measureContext = document.createElement('canvas').getContext('2d')
    if (measureContext) {
      fontFamily ??= getComputedStyle(document.body).fontFamily || 'sans-serif'
      measureContext.font = `${weight} ${size}px ${fontFamily}`
      // Tabular figures run a little wider than the canvas default; leave a small margin.
      width = measureContext.measureText(text).width * 1.04 + 1
    }
  }
  if (widthCache.size > 2000) widthCache.clear()
  widthCache.set(key, width)
  return width
}

/** Changes once the web font has loaded, so charts measured too early lay their labels out again. */
export function useFontsReady(): number {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (typeof document === 'undefined' || !document.fonts) return
    let live = true
    if (document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        if (!live) return
        widthCache.clear()
        setVersion((v) => v + 1)
      })
    }
    return () => {
      live = false
    }
  }, [])
  return version
}

/** A stable id that is safe inside url(#...) references. */
export function safeId(reactId: string): string {
  return `c${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`
}

// ---------------------------------------------------------------- scrubbing

export interface Scrub<T extends HTMLElement> {
  /** Index of the stop being read, or null. */
  active: number | null
  /** True when the reader got there with the keyboard (drives the screen-reader readout). */
  byKeyboard: boolean
  setActive: (index: number | null) => void
  /** Spread onto the plot element. */
  bind: {
    ref: RefObject<T | null>
    onPointerDown: (event: PointerEvent<T>) => void
    onPointerMove: (event: PointerEvent<T>) => void
    onPointerLeave: (event: PointerEvent<T>) => void
    onKeyDown: (event: KeyboardEvent<T>) => void
    onFocus: () => void
    onBlur: () => void
  }
}

/**
 * The readout behaviour shared by the charts: hover with a mouse, tap or
 * touch-drag with a finger, or arrow keys once focused. `locate` turns a
 * horizontal position inside the plot element (in pixels) into the index of
 * the nearest stop, or null. A tap stays up until the reader taps elsewhere.
 * The element must set touch-action: pan-y so vertical scrolling still works.
 */
export function useScrub<T extends HTMLElement>(count: number, locate: (x: number, y: number) => number | null): Scrub<T> {
  const ref = useRef<T | null>(null)
  const [active, setActiveState] = useState<number | null>(null)
  const [byKeyboard, setByKeyboard] = useState(false)

  const setActive = useCallback((index: number | null) => {
    setByKeyboard(false)
    setActiveState(index)
  }, [])

  // A stop that no longer exists (the data changed) is dropped.
  const shown = active !== null && active < count ? active : null

  useEffect(() => {
    if (shown === null) return
    const dismiss = (event: Event) => {
      if (ref.current && event.target instanceof Node && ref.current.contains(event.target)) return
      setActiveState(null)
    }
    // Tapping or tabbing to anything else puts the readout away.
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [shown])

  const fromPointer = (event: PointerEvent<T>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const next = locate(event.clientX - rect.left, event.clientY - rect.top)
    setByKeyboard(false)
    setActiveState((previous) => (previous === next ? previous : next))
  }

  return {
    active: shown,
    byKeyboard,
    setActive,
    bind: {
      ref,
      onPointerDown: fromPointer,
      // A finger only reports moves while it is down; a mouse reads on hover.
      onPointerMove: fromPointer,
      onPointerLeave: (event) => {
        if (event.pointerType === 'mouse') setActiveState(null)
      },
      onKeyDown: (event) => {
        if (count === 0) return
        let next: number | null | undefined
        if (event.key === 'ArrowRight') next = shown === null ? count - 1 : Math.min(count - 1, shown + 1)
        else if (event.key === 'ArrowLeft') next = shown === null ? count - 1 : Math.max(0, shown - 1)
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = count - 1
        else if (event.key === 'Escape') next = null
        if (next === undefined) return
        event.preventDefault()
        setByKeyboard(next !== null)
        setActiveState(next)
      },
      onFocus: () => {
        if (count > 0 && ref.current?.matches(':focus-visible')) {
          setByKeyboard(true)
          setActiveState((previous) => previous ?? count - 1)
        }
      },
      onBlur: () => setActiveState(null),
    },
  }
}

// ---------------------------------------------------------------- tooltip

export type KeyKind = 'line' | 'dashed' | 'dots' | 'area' | 'block'

/** The little sample of a mark that sits beside a name in a legend or tooltip. */
export function MarkKey({ kind, color }: { kind: KeyKind; color: string }) {
  return (
    <svg className="chart-key" width={14} height={10} viewBox="0 0 14 10" aria-hidden="true" style={{ color }}>
      {kind === 'dots' ? (
        <circle cx={7} cy={5} r={3} fill="currentColor" />
      ) : kind === 'block' ? (
        <rect x={2} y={0} width={10} height={10} rx={3} fill="currentColor" />
      ) : kind === 'area' ? (
        <>
          <rect x={0} y={2} width={14} height={8} rx={1} fill="currentColor" opacity={0.28} />
          <path d="M1,2H13" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
        </>
      ) : (
        <path d="M1,5H13" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeDasharray={kind === 'dashed' ? '1.5 4.5' : undefined} />
      )}
    </svg>
  )
}

export interface TipRow {
  id: string
  /** The number, already formatted. Leads the row. */
  value: string
  /** What the number is. */
  label?: string
  color?: string
  kind?: KeyKind
}

export interface ChartTipProps {
  /** Horizontal anchor inside the plot element, in pixels: the tooltip is centred on it. */
  x: number
  /** Vertical anchor inside the plot element, in pixels: the tooltip sits just above it, clear of the finger. */
  y: number
  /** Width of the plot element; the tooltip never leaves it sideways. */
  limit: number
  title?: string
  rows: readonly TipRow[]
}

/**
 * The floating readout. Values lead and names follow; a short key in the
 * series colour ties each row to its mark. It never takes pointer events.
 */
export function ChartTip({ x, y, limit, title, rows }: ChartTipProps) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState<number | null>(null)
  // Measured after every render: the width changes with the values shown.
  useLayoutEffect(() => {
    const w = ref.current?.offsetWidth ?? 0
    setSize((previous) => (previous === w ? previous : w))
  })
  const left = size === null ? 0 : Math.max(0, Math.min(limit - size, x - size / 2))
  const style: CSSProperties = { left: Math.round(left), top: Math.round(y), visibility: size === null ? 'hidden' : undefined }
  return (
    <div ref={ref} className="chart-tip" style={style} aria-hidden="true">
      {title ? <div className="chart-tip__title">{title}</div> : null}
      {rows.map((row) => (
        <div className="chart-tip__row" key={row.id}>
          {row.color ? <MarkKey kind={row.kind ?? 'line'} color={row.color} /> : null}
          <span className="chart-tip__value">{row.value}</span>
          {row.label ? <span className="chart-tip__label">{row.label}</span> : null}
        </div>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- legend

export interface LegendItem {
  id: string
  label: string
  color: string
  kind: KeyKind
}

/** Names every series next to a sample of its mark, so identity never rests on colour alone. */
export function Legend({ items }: { items: readonly LegendItem[] }) {
  return (
    <ul className="chart-legend">
      {items.map((item) => (
        <li className="chart-legend__item" key={item.id}>
          <MarkKey kind={item.kind} color={item.color} />
          <span>{item.label}</span>
        </li>
      ))}
    </ul>
  )
}

// ---------------------------------------------------------------- empty state and table

/** Shown in place of a chart that has nothing to draw: one quiet sentence, in less room than the chart would take. */
export function ChartEmpty({ height, children }: { height: number; children: ReactNode }) {
  return (
    <div className="chart-empty" style={{ minHeight: Math.max(64, Math.min(height, 96)) }}>
      <p className="chart-empty__text">{children}</p>
    </div>
  )
}

export interface TableData {
  columns: readonly string[]
  /** First cell of each row is its header. */
  rows: readonly (readonly string[])[]
  /** A line under the table, e.g. reference values or "every 10th reading". */
  note?: string
}

const MAX_TABLE_ROWS = 240

/**
 * The accessible twin of a chart: a quiet "Show as table" disclosure holding a
 * real table of the same data. Rows are only built once it is opened; a very
 * long series is shown at regular intervals, and says so.
 */
export function TableView({ caption, build }: { caption: string; build: () => TableData }) {
  const [open, setOpen] = useState(false)
  let body: ReactNode = null
  if (open) {
    const data = build()
    const every = Math.max(1, Math.ceil(data.rows.length / MAX_TABLE_ROWS))
    const rows = every === 1 ? data.rows : data.rows.filter((_, i) => i % every === 0)
    const notes = [data.note, every > 1 ? `Showing every ${every}th of ${data.rows.length} readings.` : undefined].filter(Boolean)
    body = (
      <div className="chart-table__scroll">
        <table className="chart-table__table">
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              {data.columns.map((column, i) => (
                <th scope="col" key={i}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, c) =>
                  c === 0 ? (
                    <th scope="row" key={c}>
                      {cell}
                    </th>
                  ) : (
                    <td key={c}>{cell}</td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {notes.length > 0 ? <p className="chart-table__note">{notes.join(' ')}</p> : null}
      </div>
    )
  }
  return (
    <details className="chart-table" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="chart-table__summary">{open ? 'Hide table' : 'Show as table'}</summary>
      {body}
    </details>
  )
}

/** Announces the value under the keyboard cursor to screen readers. */
export function LiveReadout({ text }: { text: string }) {
  return (
    <span className="visually-hidden" aria-live="polite">
      {text}
    </span>
  )
}
