import { useEffect, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { formatGrams } from '@/lib/units'

// ---------------------------------------------------------------- Card, Rule

export interface CardProps {
  children: ReactNode
  /** list: rows inside run their dividers edge to edge. flush: no padding at all (charts, photos). */
  variant?: 'pad' | 'list' | 'flush'
  /** Makes the whole card a button. */
  onClick?: () => void
  /** Accessible name when the card is a button and its text alone is not a good name. */
  label?: string
  className?: string
  style?: CSSProperties
}

/** The surface everything sits on: a rounded panel one step lighter than the page. */
export function Card({ children, variant = 'pad', onClick, label, className, style }: CardProps) {
  const classes = ['card']
  if (variant !== 'pad') classes.push(`card--${variant}`)
  if (className) classes.push(className)
  if (onClick) {
    return (
      <button type="button" className={classes.join(' ')} onClick={onClick} aria-label={label} style={style}>
        {children}
      </button>
    )
  }
  return (
    <div className={classes.join(' ')} style={style}>
      {children}
    </div>
  )
}

/** A thin divider between two things inside one card. */
export function Rule() {
  return <hr className="rule" />
}

// ---------------------------------------------------------------- Rows

export interface RowProps {
  label: ReactNode
  value?: ReactNode
  /** Indented and lighter, for a component of the row above (e.g. fibre under carbs). */
  sub?: boolean
  /** Heavier, for totals. */
  strong?: boolean
  flush?: boolean
}

/** A label/value line. Put several inside <Rows>. */
export function Row({ label, value, sub, strong, flush }: RowProps) {
  const classes = ['row']
  if (sub) classes.push('row--sub')
  if (strong) classes.push('row--strong')
  if (flush) classes.push('row--flush')
  return (
    <div className={classes.join(' ')}>
      <span className="row__label">{label}</span>
      {value !== undefined ? <span className="row__value">{value}</span> : null}
    </div>
  )
}

export function Rows({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`rows${className ? ` ${className}` : ''}`}>{children}</div>
}

export interface ListRowProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  title: ReactNode
  subtitle?: ReactNode
  /** Leading visual: a <Photo> thumbnail, or an icon (it is set in a rounded tile). */
  leading?: ReactNode
  /** Set false when `leading` is a photo that should not sit in the icon tile. */
  leadingTile?: boolean
  /** Trailing value, e.g. "540 kcal". */
  end?: ReactNode
  chevron?: boolean
}

/** A tappable line in a list. */
export function ListRow({ title, subtitle, leading, leadingTile = true, end, chevron = false, className, type = 'button', ...rest }: ListRowProps) {
  return (
    <button type={type} className={`listrow${className ? ` ${className}` : ''}`} {...rest}>
      {leading ? leadingTile ? <span className="listrow__lead">{leading}</span> : leading : null}
      <span className="listrow__main">
        <span className="listrow__title" style={{ display: 'block' }}>{title}</span>
        {subtitle ? <span className="listrow__sub" style={{ display: 'block' }}>{subtitle}</span> : null}
      </span>
      {end !== undefined ? <span className="listrow__end">{end}</span> : null}
      {chevron ? <ChevronRight className="listrow__chev" size={20} strokeWidth={2.2} aria-hidden="true" /> : null}
    </button>
  )
}

export interface SectionProps {
  title?: ReactNode
  /** A small control on the right of the title, e.g. a ghost "See all" button. */
  action?: ReactNode
  /**
   * card (default): children sit in a padded card. list: a card whose rows run
   * edge to edge. flush: a card with no padding. plain: no card, for when the
   * children are cards themselves.
   */
  variant?: 'card' | 'list' | 'flush' | 'plain'
  children: ReactNode
}

/** A titled block of a screen. */
export function Section({ title, action, variant = 'card', children }: SectionProps) {
  return (
    <section className="section">
      {title || action ? (
        <div className="section__head">
          {title ? <h2 className="section__title t-h3">{title}</h2> : <span className="section__title" />}
          {action}
        </div>
      ) : null}
      {variant === 'plain' ? children : <Card variant={variant === 'card' ? 'pad' : variant}>{children}</Card>}
    </section>
  )
}

// ---------------------------------------------------------------- Figure, Stats, Tile

export interface FigureProps {
  /** What the number is, in plain words: "Calories left". */
  label: ReactNode
  /** Already formatted: "1,240". */
  value: ReactNode
  unit?: ReactNode
  /** xl is the one headline of a screen; use lg and md for section headlines. */
  size?: 'xl' | 'lg' | 'md'
  /** A short line under the number. */
  note?: ReactNode
}

/** A headline number set large and tight under a small caption. */
export function Figure({ label, value, unit, size = 'xl', note }: FigureProps) {
  return (
    <div className={`figure figure--${size}`}>
      <div className="t-label">{label}</div>
      <div className="figure__line">
        <span className="figure__value">{value}</span>
        {unit ? <span className="figure__unit">{unit}</span> : null}
      </div>
      {note ? <div className="figure__note">{note}</div> : null}
    </div>
  )
}

/** Two to four small figures side by side, divided by hairlines. Put <Stat>s inside. */
export function Stats({ children }: { children: ReactNode }) {
  return <div className="stats">{children}</div>
}

export function Stat({ label, value, unit }: { label: ReactNode; value: ReactNode; unit?: ReactNode }) {
  return (
    <div className="stat">
      <div className="t-label">{label}</div>
      <div className="stat__value">
        {value}
        {unit ? <span className="stat__unit"> {unit}</span> : null}
      </div>
    </div>
  )
}

export interface TileProps {
  /** Caption, e.g. "Resting heart rate". */
  label: ReactNode
  /** Already formatted, e.g. "52". Pass "–" when there is no reading. */
  value: ReactNode
  unit?: ReactNode
  /** One short line under the value, e.g. "3 below your usual". */
  note?: ReactNode
  /** A small icon on the right of the caption. */
  icon?: ReactNode
  /** Content under the note, e.g. a <Sparkline>. */
  children?: ReactNode
  onClick?: () => void
}

/** One metric in its own card. Lay several out in a .grid-2. */
export function Tile({ label, value, unit, note, icon, children, onClick }: TileProps) {
  return (
    <Card onClick={onClick} className="tile">
      <span className="tile__top">
        <span className="t-label">{label}</span>
        {icon}
      </span>
      <span className="tile__line">
        <span className="tile__value">{value}</span>
        {unit ? <span className="tile__unit">{unit}</span> : null}
      </span>
      {note ? <span className="tile__note">{note}</span> : null}
      {children}
    </Card>
  )
}

// ---------------------------------------------------------------- Ring, Dial

export interface RingProps {
  /** Accessible name, e.g. "Calories eaten". */
  label: string
  /** Share of the ring to fill, 0 to 1. null draws an empty ring (no reading yet). */
  value: number | null
  /** Text alternative, e.g. "1,420 of 2,300 kcal". */
  valueText?: string
  /** Outer diameter in px. */
  size?: number
  /** Stroke width in px; defaults to a tenth of the size. */
  thickness?: number
  /** CSS colour of the arc. Defaults to ember. */
  color?: string
  /** Centre content. Plain text is set as the big value; pass nodes for anything richer. */
  children?: ReactNode
}

/**
 * A circular gauge: the app's signature way to show one share-of-target number.
 * The arc sweeps to its value when it first appears and whenever the value changes.
 */
export function Ring({ label, value, valueText, size = 132, thickness, color = 'var(--ember)', children }: RingProps) {
  const stroke = thickness ?? Math.max(6, Math.round(size * 0.095))
  const radius = (size - stroke) / 2
  const length = 2 * Math.PI * radius
  const share = value === null || !Number.isFinite(value) ? 0 : Math.max(0, Math.min(1, value))

  // Start empty so the first paint animates up to the value.
  const [drawn, setDrawn] = useState(0)
  useEffect(() => {
    const frame = requestAnimationFrame(() => setDrawn(share))
    return () => cancelAnimationFrame(frame)
  }, [share])

  return (
    <div
      className="ring"
      style={{ width: size, height: size }}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      aria-valuetext={valueText ?? (value === null ? 'No reading yet' : undefined)}
    >
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} aria-hidden="true">
        <circle className="ring__track" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke} />
        <circle
          className="ring__arc"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth={stroke}
          stroke={color}
          strokeDasharray={length}
          strokeDashoffset={length * (1 - drawn)}
          style={{ opacity: drawn > 0.004 ? 1 : 0 }}
        />
      </svg>
      {children !== undefined ? (
        <div className="ring__center" style={{ fontSize: Math.round(size * 0.27), maxWidth: size - stroke * 2 - 8 }}>
          {children}
        </div>
      ) : null}
    </div>
  )
}

export interface DialProps {
  /** Caption under the ring: "Recovery". Also its accessible name. */
  label: string
  /** Share of the ring to fill, 0 to 1; null when there is no reading. */
  value: number | null
  /** The number in the middle, already formatted: "67". Shows "–" when omitted and there is no reading. */
  display?: ReactNode
  /** Set small after the number: "%". */
  unit?: ReactNode
  color?: string
  size?: number
  /** Makes the dial a button (e.g. opens the detail screen). */
  onClick?: () => void
}

/** A ring with its number inside and its name underneath. Put two or three in a .dials row. */
export function Dial({ label, value, display, unit, color, size = 96, onClick }: DialProps) {
  const body = (
    <>
      <Ring label={label} value={value} size={size} color={color} valueText={typeof display === 'string' ? `${display}${typeof unit === 'string' ? ` ${unit}` : ''}` : undefined}>
        <span className="ring__value">
          {display ?? '–'}
          {unit && display !== undefined ? <span className="ring__unit">{unit}</span> : null}
        </span>
      </Ring>
      <span className="t-label" aria-hidden="true">{label}</span>
    </>
  )
  if (onClick) {
    return (
      <button type="button" className="dial" onClick={onClick}>
        {body}
      </button>
    )
  }
  return <div className="dial">{body}</div>
}

// ---------------------------------------------------------------- Meter

export interface MeterProps {
  /** Accessible name, e.g. "Protein". */
  label: string
  value: number
  /** The target. The bar is full at this value; going past it shows a target tick. */
  target: number
  /** CSS colour for the fill; defaults to ink. */
  color?: string
  tall?: boolean
  /** Text alternative for the value, e.g. "92 of 160 grams". */
  valueText?: string
}

/** A horizontal bar toward a target. When the value passes the target, a tick marks where the target was. */
export function Meter({ label, value, target, color, tall, valueText }: MeterProps) {
  const safeTarget = target > 0 ? target : 0
  const scale = Math.max(value, safeTarget, 1e-9)
  const fill = Math.max(0, Math.min(1, value / scale))
  const over = safeTarget > 0 && value > safeTarget
  const style: CSSProperties = { width: `${fill * 100}%` }
  if (color) style.background = color
  return (
    <div
      className={`meter${tall ? ' meter--tall' : ''}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.round(scale)}
      aria-valuenow={Math.round(value)}
      aria-valuetext={valueText}
    >
      <div className="meter__fill" style={style} />
      {over ? <div className="meter__target" style={{ left: `calc(${(safeTarget / scale) * 100}% - 1px)` }} /> : null}
    </div>
  )
}

export type MacroKey = 'protein' | 'carbs' | 'fat'

export const MACRO_COLOR: Record<MacroKey, string> = {
  protein: 'var(--protein)',
  carbs: 'var(--carbs)',
  fat: 'var(--fat)',
}

export const MACRO_LABEL: Record<MacroKey, string> = {
  protein: 'Protein',
  carbs: 'Carbs',
  fat: 'Fat',
}

/** One macro: name, bar toward target, "92 / 160 g". */
export function MacroRow({ macro, grams, targetG }: { macro: MacroKey; grams: number; targetG: number }) {
  const name = MACRO_LABEL[macro]
  return (
    <div className="macro">
      <span className="macro__name">{name}</span>
      <Meter label={name} value={grams} target={targetG} color={MACRO_COLOR[macro]} valueText={`${formatGrams(grams)} of ${formatGrams(targetG)} grams`} />
      <span className="macro__value">
        <b>{formatGrams(grams)}</b>
        {targetG > 0 ? ` / ${formatGrams(targetG)} g` : ' g'}
      </span>
    </div>
  )
}

// ---------------------------------------------------------------- Tag, Chip

export type TagTone = 'solid' | 'ember' | 'good' | 'warn' | 'critical'

/** A small pill of status or category text. Status tones always carry words, never colour alone. */
export function Tag({ children, tone }: { children: ReactNode; tone?: TagTone }) {
  return <span className={`tag${tone ? ` tag--${tone}` : ''}`}>{children}</span>
}

export interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** For chips that toggle. */
  pressed?: boolean
}

export function Chip({ pressed, className, type = 'button', children, ...rest }: ChipProps) {
  return (
    <button type={type} className={`chip${className ? ` ${className}` : ''}`} aria-pressed={pressed} {...rest}>
      {children}
    </button>
  )
}
