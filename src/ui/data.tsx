import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { formatGrams } from '@/lib/units'

// ---------------------------------------------------------------- Rule

/**
 * The structural device of the app. Thick separates major sections, mid
 * separates a headline figure from its breakdown, hair separates rows.
 */
export function Rule({ weight = 'hair', soft = false }: { weight?: 'hair' | 'mid' | 'thick'; soft?: boolean }) {
  const classes = ['rule']
  if (weight !== 'hair') classes.push(`rule--${weight}`)
  if (soft) classes.push('rule--soft')
  return <hr className={classes.join(' ')} />
}

// ---------------------------------------------------------------- Rows

export interface RowProps {
  label: ReactNode
  value?: ReactNode
  /** Indented and lighter, for a component of the row above (e.g. fibre under carbs). */
  sub?: boolean
  /** Heavier value, for totals. */
  strong?: boolean
  flush?: boolean
}

/** A label/value line, as on a nutrition label. Put several inside <Rows>. */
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
  /** Leading visual: a photo thumbnail or icon. */
  leading?: ReactNode
  /** Trailing value, e.g. "540 kcal". */
  end?: ReactNode
  chevron?: boolean
}

/** A tappable line in a list. */
export function ListRow({ title, subtitle, leading, end, chevron = false, className, type = 'button', ...rest }: ListRowProps) {
  return (
    <button type={type} className={`listrow${className ? ` ${className}` : ''}`} {...rest}>
      {leading}
      <span className="listrow__main">
        <span className="listrow__title" style={{ display: 'block' }}>{title}</span>
        {subtitle ? <span className="listrow__sub" style={{ display: 'block' }}>{subtitle}</span> : null}
      </span>
      {end !== undefined ? <span className="listrow__end">{end}</span> : null}
      {chevron ? <ChevronRight className="listrow__chev" size={20} strokeWidth={2.4} aria-hidden="true" /> : null}
    </button>
  )
}

/** A titled block that starts with a thick rule. */
export function Section({ title, action, children, rule = 'thick' }: { title?: ReactNode; action?: ReactNode; children: ReactNode; rule?: 'thick' | 'mid' | 'none' }) {
  return (
    <section className="section">
      {rule !== 'none' ? <Rule weight={rule} /> : null}
      {title || action ? (
        <div className="section__head">
          {title ? <h2 className="section__title t-h3">{title}</h2> : <span className="section__title" />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  )
}

// ---------------------------------------------------------------- Figure, Stats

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

/** A headline number set large and tight, like the calorie line on a nutrition label. */
export function Figure({ label, value, unit, size = 'xl', note }: FigureProps) {
  return (
    <div className={`figure figure--${size}`}>
      <div className="figure__label">{label}</div>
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
      <div className="stat__label">{label}</div>
      <div className="stat__value">
        {value}
        {unit ? <span className="stat__unit"> {unit}</span> : null}
      </div>
    </div>
  )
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

/** One macro on a label: name, bar toward target, "92 / 160 g". */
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

export function Tag({ children, tone }: { children: ReactNode; tone?: 'solid' | 'ember' }) {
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
