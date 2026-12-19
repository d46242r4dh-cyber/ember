import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ExternalLink, Eye, EyeOff, Trash2 } from 'lucide-react'
import type { ISODate, UnitSystem } from '@/lib/types'
import { feetInchesToCm, formatKcal, heightToFeetInches, weightToKg, weightUnit, weightValue } from '@/lib/units'
import { Card, Field, Figure, IconButton, NumberField, NumberInput, Stat, Stats, TextField } from '@/ui'
import { paceOptions, paceSummary, previewPlan, type PaceId, type PlanPreview, type ProfileInput } from './plan'
import './onboarding.css'

/**
 * Pieces shared by first-run setup and the Settings pages that edit the same
 * things: a list of selectable cards, body measurements in either unit system,
 * the pace picker, the plan card, and the bits of the AI key form.
 */

// ---------------------------------------------------------------- Choices

export interface ChoiceOption<T extends string> {
  value: T
  title: string
  description?: ReactNode
}

export interface ChoicesProps<T extends string> {
  /** Accessible name of the group. */
  label: string
  value: T | null
  options: readonly ChoiceOption<T>[]
  onChange: (value: T) => void
  /** Lay the options side by side instead of in a column (short labels only). */
  row?: boolean
  error?: ReactNode
}

/** A set of selectable cards of which one can be chosen; nothing is chosen until the person picks. */
export function Choices<T extends string>({ label, value, options, onChange, row = false, error }: ChoicesProps<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const selected = options.findIndex((o) => o.value === value)
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = selected === -1 ? 0 : selected
    let next = -1
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = selected === -1 ? 0 : (from + 1) % options.length
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (from - 1 + options.length) % options.length
    const option = options[next]
    if (option) {
      e.preventDefault()
      onChange(option.value)
      refs.current[next]?.focus()
    }
  }
  return (
    <div className="stack stack--tight">
      <div className={`onboarding-choices${row ? ' onboarding-choices--row' : ''}`} role="radiogroup" aria-label={label} aria-invalid={error ? true : undefined} onKeyDown={onKeyDown}>
        {options.map((option, i) => {
          const checked = i === selected
          return (
            <button
              key={option.value}
              ref={(el) => { refs.current[i] = el }}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked || (selected === -1 && i === 0) ? 0 : -1}
              className="onboarding-choice"
              onClick={() => onChange(option.value)}
            >
              <span className="onboarding-choice__mark" aria-hidden="true">
                {checked ? <Check size={14} strokeWidth={3.2} /> : null}
              </span>
              <span className="onboarding-choice__text">
                <span className="onboarding-choice__title">{option.title}</span>
                {option.description ? <span className="onboarding-choice__desc">{option.description}</span> : null}
              </span>
            </button>
          )
        })}
      </div>
      {error ? <div className="field__error" role="alert">{error}</div> : null}
    </div>
  )
}

// ---------------------------------------------------------------- body measurements

export interface HeightFieldProps {
  units: UnitSystem
  valueCm: number | null
  onChange: (cm: number | null) => void
  error?: ReactNode
}

function FeetInches({ valueCm, onChange, error }: Omit<HeightFieldProps, 'units'>) {
  const [parts, setParts] = useState(() => {
    if (valueCm === null || !Number.isFinite(valueCm)) return { feet: null as number | null, inches: null as number | null }
    return heightToFeetInches(valueCm)
  })
  const update = (next: { feet: number | null; inches: number | null }) => {
    setParts(next)
    onChange(next.feet === null ? null : feetInchesToCm(next.feet, next.inches ?? 0))
  }
  return (
    <Field label="Height" error={error}>
      {({ id, describedBy, invalid }) => (
        <div className="grid-2">
          <NumberInput id={id} value={parts.feet} onChange={(feet) => update({ ...parts, feet })} suffix="ft" invalid={invalid} aria-describedby={describedBy} />
          <NumberInput value={parts.inches} onChange={(inches) => update({ ...parts, inches })} suffix="in" invalid={invalid} aria-label="Height, inches" />
        </div>
      )}
    </Field>
  )
}

/** Height in centimetres, or in feet and inches for imperial units. Reports centimetres. */
export function HeightField({ units, valueCm, onChange, error }: HeightFieldProps) {
  if (units === 'imperial') return <FeetInches valueCm={valueCm} onChange={onChange} error={error} />
  return <NumberField label="Height" value={valueCm === null ? null : Math.round(valueCm)} onChange={onChange} suffix="cm" error={error} />
}

export interface WeightFieldProps {
  label: ReactNode
  units: UnitSystem
  valueKg: number | null
  onChange: (kg: number | null) => void
  hint?: ReactNode
  error?: ReactNode
}

/** A body weight typed in the person's units. Reports kilograms. */
export function WeightField({ label, units, valueKg, onChange, hint, error }: WeightFieldProps) {
  return (
    <NumberField
      label={label}
      value={valueKg === null || !Number.isFinite(valueKg) ? null : weightValue(valueKg, units, 1)}
      onChange={(value) => onChange(value === null ? null : weightToKg(value, units))}
      decimals={1}
      suffix={weightUnit(units)}
      hint={hint}
      error={error}
    />
  )
}

// ---------------------------------------------------------------- pace and plan

export interface PaceChoicesProps {
  /** The profile the paces are tried on; its own weekly rate is replaced by each option's. */
  profile: ProfileInput
  weightKg: number
  selected: PaceId | null
  /** The rate actually stored for the selected pace, when it differs from the option's round number. */
  selectedRateKg?: number
  onSelect: (pace: PaceId, rateKg: number) => void
  now: number
  today: ISODate
  measuredTdee?: number | null
}

/** The three paces for a goal, each with where it leads, worked out from the person's own numbers. */
export function PaceChoices({ profile, weightKg, selected, selectedRateKg, onSelect, now, today, measuredTdee }: PaceChoicesProps) {
  const options = paceOptions(profile.goal, profile.units)
  const rateFor = (id: PaceId, fallback: number) => (id === selected && selectedRateKg !== undefined && selectedRateKg > 0 ? selectedRateKg : fallback)
  return (
    <Choices
      label="Pace"
      value={selected}
      options={options.map((option) => ({
        value: option.id,
        title: option.title,
        description: paceSummary(previewPlan({ ...profile, weeklyRateKg: rateFor(option.id, option.rateKg) }, weightKg, now, today, measuredTdee), profile.units, today),
      }))}
      onChange={(id) => onSelect(id, options.find((o) => o.id === id)?.rateKg ?? 0)}
    />
  )
}

/** The plan's headline: the daily calorie target, then protein, carbs and fat. */
export function PlanCard({ preview, note }: { preview: PlanPreview; note?: ReactNode }) {
  const { targets } = preview
  return (
    <Card>
      <div className="stack">
        <Figure label="Daily calorie target" value={formatKcal(targets.kcal)} unit="kcal" note={note} />
        <Stats>
          <Stat label="Protein" value={String(targets.proteinG)} unit="g" />
          <Stat label="Carbs" value={String(targets.carbsG)} unit="g" />
          <Stat label="Fat" value={String(targets.fatG)} unit="g" />
        </Stats>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- AI key form

/** Numbered steps, e.g. how to get an API key. */
export function NumberedSteps({ steps }: { steps: readonly string[] }) {
  return (
    <ol className="onboarding-steps">
      {steps.map((step, i) => (
        <li key={step} className="onboarding-steps__item">
          <span className="onboarding-steps__num t-num" aria-hidden="true">{i + 1}</span>
          <span>{step}</span>
        </li>
      ))}
    </ol>
  )
}

/** A button-shaped link that opens another site in a new tab. */
export function ExternalButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="btn btn--block" href={href} target="_blank" rel="noopener noreferrer">
      <ExternalLink size={18} strokeWidth={2.2} aria-hidden="true" />
      {children}
    </a>
  )
}

export interface KeyFieldProps {
  label: ReactNode
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  hint?: ReactNode
  error?: ReactNode
  /** Shows a remove button while there is a key. */
  onRemove?: () => void
}

/** An API key: hidden like a password until the person asks to see it. */
export function KeyField({ label, value, onChange, onBlur, hint, error, onRemove }: KeyFieldProps) {
  const [shown, setShown] = useState(false)
  return (
    <TextField
      label={label}
      value={value}
      onChange={onChange}
      onBlur={onBlur}
      type={shown ? 'text' : 'password'}
      placeholder="Paste the key"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="done"
      hint={hint}
      error={error}
      className="onboarding-keyfield"
      suffix={
        value ? (
          <>
            <IconButton label={shown ? 'Hide key' : 'Show key'} onClick={() => setShown((s) => !s)}>
              {shown ? <EyeOff size={20} strokeWidth={2.1} aria-hidden="true" /> : <Eye size={20} strokeWidth={2.1} aria-hidden="true" />}
            </IconButton>
            {onRemove ? (
              <IconButton label="Remove key" onClick={onRemove}>
                <Trash2 size={20} strokeWidth={2.1} aria-hidden="true" />
              </IconButton>
            ) : null}
          </>
        ) : undefined
      }
    />
  )
}
