import type { ReactNode } from 'react'
import { ChevronLeft } from 'lucide-react'
import { IconButton } from './Button'

export interface ScreenProps {
  /** Title in the top bar. Top-level tabs get it large; pages with a back arrow get it smaller. */
  title: ReactNode
  /** One quiet line under the title, e.g. the date. */
  subtitle?: ReactNode
  /** Called by a back arrow; omit on top-level tabs. */
  onBack?: () => void
  /** Controls on the right of the top bar. */
  actions?: ReactNode
  /** Content under the title row but still inside the sticky top bar (e.g. a day switcher). */
  subheader?: ReactNode
  /** Screens outside the tab bar (onboarding, settings pages) need less bottom padding. */
  bare?: boolean
  children: ReactNode
}

/** Page scaffold: a translucent sticky top bar, then scrolling content laid out as a column of cards. */
export function Screen({ title, subtitle, onBack, actions, subheader, bare = false, children }: ScreenProps) {
  return (
    <div className={`screen${bare ? ' screen--bare' : ''}`}>
      <header className="topbar">
        <div className="topbar__row">
          {onBack ? (
            <div className="topbar__side topbar__side--left">
              <IconButton label="Back" onClick={onBack}>
                <ChevronLeft size={28} strokeWidth={2.4} aria-hidden="true" />
              </IconButton>
            </div>
          ) : null}
          <div className="topbar__text">
            <h1 className={`topbar__title ${onBack ? 't-h2' : 't-title'}`}>{title}</h1>
            {subtitle ? <div className="topbar__sub">{subtitle}</div> : null}
          </div>
          {actions ? <div className="topbar__side topbar__side--right">{actions}</div> : null}
        </div>
        {subheader}
      </header>
      <main className="screen__body">{children}</main>
    </div>
  )
}
