import { useEffect, useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { ChevronDown } from 'lucide-react'
import { goBack, navigate } from '@/app/router'
import { Button, Screen, useConfirm } from '@/ui'
import { forgetChanges, keepChanges, keptChanges, rebaseKept, type KeptDraft } from './kept'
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

// ---------------------------------------------------------------- unsaved changes

export interface SectionDraft<T> {
  draft: T
  setDraft: Dispatch<SetStateAction<T>>
  /** True when the page opened with changes kept from an earlier visit. */
  restored: boolean
  /** What was saved when the page opened, which kept changes are laid over (for SectionPage's draft.base). */
  base: T
}

/**
 * A section page's form state: what is saved, with the changes kept from the
 * last visit laid over it when there are any. Only the fields the person
 * changed are taken from what was kept, so a plan saved since in another tab
 * shows through everywhere else (rebaseKept).
 */
export function useSectionDraft<T extends object>(section: string, fromSaved: () => T): SectionDraft<T> {
  const [start] = useState(() => {
    const saved = fromSaved()
    const kept = keptChanges<KeptDraft<T>>(section)
    return { saved, restored: kept ? rebaseKept(kept, saved) : null }
  })
  const [draft, setDraft] = useState<T>(start.restored ?? start.saved)
  return { draft, setDraft, restored: start.restored !== null, base: start.saved }
}

export interface SectionPageProps {
  title: string
  /** True while the page holds changes that have not been saved; leaving then asks first. */
  dirty?: boolean
  /** For a page with a form: its state, kept in memory under `section` while `dirty`, and what to offer when it comes back. */
  draft?: {
    section: string
    value: unknown
    /** From useSectionDraft: what was saved when the page opened. */
    base: unknown
    /** From useSectionDraft: the page opened with changes kept from an earlier visit. */
    restored: boolean
    /** The page's own Save button, offered again beside the kept changes. */
    save: { label: string; disabled: boolean; saving: boolean; onSave: () => void }
    /** Put the form back to what is saved. */
    onDiscard: () => void
  }
  children: ReactNode
}

/**
 * The scaffold of one Settings section: its title, a back arrow to the list,
 * and a guard for unsaved changes. The back arrow asks before it drops them;
 * any other way out (Safari's edge swipe, a link) leaves them kept for the
 * next visit, which opens with a line saying so.
 */
export function SectionPage({ title, dirty = false, draft, children }: SectionPageProps) {
  const confirm = useConfirm()
  const section = draft?.section
  const value = draft?.value
  const [showKept, setShowKept] = useState(() => draft?.restored === true)

  // What the changes are made against: what was saved when the page opened, then the form
  // whenever it has nothing unsaved (it then shows what is saved, a save included).
  const base = useRef(draft?.base)
  useEffect(() => {
    if (!dirty) base.current = value
  }, [dirty, value])

  useEffect(() => {
    if (section === undefined) return
    if (dirty) keepChanges(section, title, { base: base.current, draft: value })
    else forgetChanges(section)
  }, [section, title, value, dirty])

  // Once the kept changes are saved or discarded, the line has nothing left to say.
  useEffect(() => {
    if (!dirty) setShowKept(false)
  }, [dirty])

  const confirmDiscard = () =>
    confirm({
      title: 'Discard your changes?',
      body: 'What you changed on this page has not been saved.',
      confirmLabel: 'Discard changes',
      cancelLabel: 'Keep editing',
      danger: true,
    })

  const back = async () => {
    if (dirty) {
      if (!(await confirmDiscard())) return
      if (section !== undefined) forgetChanges(section)
    }
    leaveSection()
  }

  const discard = async () => {
    if (await confirmDiscard()) draft?.onDiscard()
  }

  return (
    <Screen title={title} onBack={() => void back()} bare>
      {draft && showKept && dirty ? (
        <KeptChanges saveLabel={draft.save.label} canSave={!draft.save.disabled} saving={draft.save.saving} onSave={draft.save.onSave} onDiscard={() => void discard()} />
      ) : null}
      {children}
    </Screen>
  )
}

/** One quiet line at the top of a page reopened with unsaved changes: they are still here, with the page's Save and a Discard. */
function KeptChanges({ saveLabel, canSave, saving, onSave, onDiscard }: { saveLabel: string; canSave: boolean; saving: boolean; onSave: () => void; onDiscard: () => void }) {
  return (
    <div className="settings-kept" role="status">
      <span className="settings-kept__text">Unsaved changes kept</span>
      <span className="settings-kept__actions">
        <Button size="sm" variant="ghost" disabled={saving} onClick={onDiscard}>
          Discard
        </Button>
        <Button size="sm" variant="primary" disabled={!canSave} loading={saving} onClick={onSave}>
          {saveLabel}
        </Button>
      </span>
    </div>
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
