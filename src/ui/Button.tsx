import type { ButtonHTMLAttributes, ReactNode } from 'react'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'ember'
type Size = 'sm' | 'md' | 'lg'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
  /** Stretch to the full width of the container. */
  block?: boolean
  /** Shows a spinner and disables the button. */
  loading?: boolean
  icon?: ReactNode
}

export function Button({
  variant = 'secondary',
  size = 'md',
  block = false,
  loading = false,
  icon,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  const classes = ['btn']
  if (variant !== 'secondary') classes.push(`btn--${variant}`)
  if (size !== 'md') classes.push(`btn--${size}`)
  if (block) classes.push('btn--block')
  if (className) classes.push(className)
  return (
    <button type={type} className={classes.join(' ')} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <span className="spinner btn__spinner" aria-hidden="true" /> : icon}
      {children}
    </button>
  )
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Accessible name; icon buttons have no visible text. */
  label: string
  boxed?: boolean
}

export function IconButton({ label, boxed = false, className, children, type = 'button', ...rest }: IconButtonProps) {
  const classes = ['iconbtn']
  if (boxed) classes.push('iconbtn--boxed')
  if (className) classes.push(className)
  return (
    <button type={type} className={classes.join(' ')} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  )
}
