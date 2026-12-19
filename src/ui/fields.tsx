import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react'
import { Minus, Plus } from 'lucide-react'
import { formatNumber, parseNumber, round } from '@/lib/units'

// ---------------------------------------------------------------- Field

export interface FieldProps {
  label: ReactNode
  hint?: ReactNode
  error?: ReactNode
  /** Render-prop receives the ids to wire the control to its label and messages. */
  children: (ids: { id: string; describedBy: string | undefined; invalid: boolean }) => ReactNode
}

/** Label + control + hint/error, wired together for assistive tech. */
export function Field({ label, hint, error, children }: FieldProps) {
  const id = useId()
  const hintId = `${id}-hint`
  const errorId = `${id}-error`
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>{label}</label>
      {children({ id, describedBy, invalid: Boolean(error) })}
      {hint ? <div className="field__hint" id={hintId}>{hint}</div> : null}
      {error ? <div className="field__error" id={errorId} role="alert">{error}</div> : null}
    </div>
  )
}

// ---------------------------------------------------------------- TextField

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> {
  label: ReactNode
  value: string
  onChange: (value: string) => void
  hint?: ReactNode
  error?: ReactNode
  suffix?: ReactNode
}

export function TextField({ label, value, onChange, hint, error, suffix, className, ...rest }: TextFieldProps) {
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <div className={`input${invalid ? ' input--invalid' : ''}${className ? ` ${className}` : ''}`}>
          <input
            id={id}
            className="input__control"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            autoComplete="off"
            {...rest}
          />
          {suffix ? <span className="input__suffix">{suffix}</span> : null}
        </div>
      )}
    </Field>
  )
}

// ---------------------------------------------------------------- NumberInput / NumberField

export interface NumberInputProps {
  id?: string
  value: number | null
  onChange: (value: number | null) => void
  /** Decimal places shown and kept. */
  decimals?: number
  min?: number
  max?: number
  suffix?: ReactNode
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
  'aria-label'?: string
  'aria-describedby'?: string
  autoFocus?: boolean
  className?: string
}

function show(value: number | null, decimals: number): string {
  return value === null || !Number.isFinite(value) ? '' : String(round(value, decimals))
}

/**
 * A numeric text input that behaves on phones: decimal keypad, accepts comma
 * or dot, selects its contents on focus, and only reports valid numbers.
 */
export function NumberInput({ id, value, onChange, decimals = 0, min, max, suffix, placeholder, disabled, invalid, autoFocus, className, ...aria }: NumberInputProps) {
  const [text, setText] = useState(() => show(value, decimals))
  const focused = useRef(false)

  useEffect(() => {
    if (!focused.current) setText(show(value, decimals))
  }, [value, decimals])

  const commit = (raw: string) => {
    const parsed = parseNumber(raw)
    if (parsed === null) {
      onChange(null)
      return null
    }
    let next = round(parsed, decimals)
    if (min !== undefined) next = Math.max(min, next)
    if (max !== undefined) next = Math.min(max, next)
    onChange(next)
    return next
  }

  return (
    <div className={`input${invalid ? ' input--invalid' : ''}${className ? ` ${className}` : ''}`}>
      <input
        id={id}
        className="input__control input__control--num"
        type="text"
        inputMode={decimals > 0 ? 'decimal' : 'numeric'}
        enterKeyHint="done"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        autoFocus={autoFocus}
        aria-invalid={invalid || undefined}
        onFocus={(e) => {
          focused.current = true
          e.currentTarget.select()
        }}
        onChange={(e) => {
          const raw = e.target.value
          setText(raw)
          const parsed = parseNumber(raw)
          if (raw.trim() === '') onChange(null)
          else if (parsed !== null && !/[.,]$/.test(raw.trim())) {
            const inRange = (min === undefined || parsed >= min) && (max === undefined || parsed <= max)
            if (inRange) onChange(round(parsed, decimals))
          }
        }}
        onBlur={(e) => {
          focused.current = false
          const next = commit(e.target.value)
          setText(show(next, decimals))
        }}
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
        {...aria}
      />
      {suffix ? <span className="input__suffix">{suffix}</span> : null}
    </div>
  )
}

export interface NumberFieldProps extends Omit<NumberInputProps, 'id' | 'invalid' | 'aria-describedby' | 'aria-label'> {
  label: ReactNode
  hint?: ReactNode
  error?: ReactNode
}

export function NumberField({ label, hint, error, ...input }: NumberFieldProps) {
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => <NumberInput id={id} invalid={invalid} aria-describedby={describedBy} {...input} />}
    </Field>
  )
}

// ---------------------------------------------------------------- TextArea

export interface TextAreaFieldProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> {
  label: ReactNode
  value: string
  onChange: (value: string) => void
  hint?: ReactNode
  error?: ReactNode
}

export function TextAreaField({ label, value, onChange, hint, error, ...rest }: TextAreaFieldProps) {
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <div className={`input${invalid ? ' input--invalid' : ''}`}>
          <textarea
            id={id}
            className="input__control"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            {...rest}
          />
        </div>
      )}
    </Field>
  )
}

// ---------------------------------------------------------------- Select

export interface SelectOption<T extends string> {
  value: T
  label: string
}

export interface SelectFieldProps<T extends string> extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value'> {
  label: ReactNode
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  hint?: ReactNode
  error?: ReactNode
}

export function SelectField<T extends string>({ label, value, options, onChange, hint, error, ...rest }: SelectFieldProps<T>) {
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <div className={`input input--select${invalid ? ' input--invalid' : ''}`}>
          <select
            id={id}
            className="input__control"
            value={value}
            onChange={(e) => onChange(e.target.value as T)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            {...rest}
          >
            {options.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>
      )}
    </Field>
  )
}

// ---------------------------------------------------------------- Segmented

export interface SegmentedProps<T extends string> {
  /** Accessible name of the group. */
  label: string
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  className?: string
}

/** A small set of mutually exclusive choices, all visible at once. */
export function Segmented<T extends string>({ label, value, options, onChange, className }: SegmentedProps<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const index = options.findIndex((o) => o.value === value)
    let next = -1
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % options.length
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + options.length) % options.length
    const option = options[next]
    if (option) {
      e.preventDefault()
      onChange(option.value)
      refs.current[next]?.focus()
    }
  }
  return (
    <div className={`segmented${className ? ` ${className}` : ''}`} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => { refs.current[i] = el }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          className="segmented__opt"
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- Toggle

export interface ToggleProps {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  /** The id of a line that says more, such as why the switch cannot be used now. */
  'aria-describedby'?: string
}

export function Toggle({ label, checked, onChange, disabled, 'aria-describedby': describedBy }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      className="toggle"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  )
}

/** A settings line: title, optional description, and a control on the right. */
export function SettingRow({ title, description, children }: { title: ReactNode; description?: ReactNode; children?: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting__text">
        <div className="setting__title">{title}</div>
        {description ? <div className="setting__desc">{description}</div> : null}
      </div>
      {children}
    </div>
  )
}

// ---------------------------------------------------------------- Stepper

export interface StepperProps {
  label: string
  value: number
  onChange: (value: number) => void
  step?: number
  min?: number
  max?: number
  decimals?: number
  /** Formats the value for display, e.g. to append a unit. */
  format?: (value: number) => string
}

export function Stepper({ label, value, onChange, step = 1, min = -Infinity, max = Infinity, decimals = 0, format }: StepperProps) {
  const set = (next: number) => onChange(round(Math.min(max, Math.max(min, next)), decimals))
  return (
    <div className="stepper" role="group" aria-label={label}>
      <button type="button" className="stepper__btn" aria-label={`Decrease ${label}`} disabled={value <= min} onClick={() => set(value - step)}>
        <Minus size={20} strokeWidth={2.6} aria-hidden="true" />
      </button>
      <span className="stepper__value" aria-live="polite">{format ? format(value) : formatNumber(value, decimals)}</span>
      <button type="button" className="stepper__btn" aria-label={`Increase ${label}`} disabled={value >= max} onClick={() => set(value + step)}>
        <Plus size={20} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </div>
  )
}
