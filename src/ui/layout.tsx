import type { ReactNode } from 'react'
import { ChevronLeft } from 'lucide-react'
import { IconButton } from './Button'
import { Rule } from './data'

export interface ScreenProps {
  /** Title in the top bar. */
  title: ReactNode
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

/** Page scaffold: sticky top bar that ends in a thick rule, then scrolling content. */
export function Screen({ title, onBack, actions, subheader, bare = false, children }: ScreenProps) {
  return (
    <div className={`screen${bare ? ' screen--bare' : ''}`}>
      <header className="topbar">
        <div className="topbar__row">
          {onBack ? (
            <div className="topbar__side topbar__side--left">
              <IconButton label="Back" onClick={onBack}>
                <ChevronLeft size={28} strokeWidth={2.6} aria-hidden="true" />
              </IconButton>
            </div>
          ) : null}
          <h1 className="topbar__title t-title">{title}</h1>
          {actions ? <div className="topbar__side topbar__side--right">{actions}</div> : null}
        </div>
        {subheader}
        <Rule weight="thick" />
      </header>
      <main className="screen__body">{children}</main>
    </div>
  )
}
