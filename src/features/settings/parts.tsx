import { useId, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { goBack, navigate } from '@/app/router'
import { Screen, useConfirm } from '@/ui'
import './settings.css'

/** True while the section on screen was opened from the Settings list (so "back" is one step back in history). */
let openedFromList = false

/** Open a section's page from the Settings list. */
export function openSection(section: string): void {
  openedFromList = true
  navigate(`/settings/${section}`)
}

/** Return from a section's page to the Settings list, wherever the page was opened from. */
export function leaveSection(): void {
  if (openedFromList) {
    openedFromList = false
    goBack('/settings')
  } else {
    navigate('/settings', { replace: true })
  }
}

export interface SectionPageProps {
  title: string
  /** True while the page holds changes that have not been saved; leaving then asks first. */
  dirty?: boolean
  children: ReactNode
}

/** The scaffold of one Settings section: its title, a back arrow to the list, and a guard for unsaved changes. */
export function SectionPage({ title, dirty = false, children }: SectionPageProps) {
  const confirm = useConfirm()
  const back = async () => {
    if (dirty) {
      const discard = await confirm({
        title: 'Discard your changes?',
        body: 'What you changed on this page has not been saved.',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        danger: true,
      })
      if (!discard) return
    }
    leaveSection()
  }
  return (
    <Screen title={title} onBack={() => void back()} bare>
      {children}
    </Screen>
  )
}

/** A titled block that stays folded away until asked for. */
export function Disclosure({ title, open, onToggle, children }: { title: ReactNode; open: boolean; onToggle: () => void; children: ReactNode }) {
  const id = useId()
  return (
    <div className="settings-disclosure">
      <button type="button" className="settings-disclosure__toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span className="grow">{title}</span>
        <ChevronDown className="settings-disclosure__chev" size={20} strokeWidth={2.2} aria-hidden="true" />
      </button>
      {open ? (
        <div id={id} className="settings-disclosure__body">
          {children}
        </div>
      ) : null}
    </div>
  )
}

/** Whole megabytes and up, in words a person uses: "12.4 MB", "1.2 GB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '–'
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value)} ${units[unit]}`
}
