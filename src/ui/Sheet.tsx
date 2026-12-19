import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { IconButton } from './Button'

let lockCount = 0

/** Prevents the page behind an overlay from scrolling. Nested overlays are counted. */
export function useScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return
    lockCount += 1
    document.documentElement.classList.add('scroll-locked')
    return () => {
      lockCount -= 1
      if (lockCount <= 0) {
        lockCount = 0
        document.documentElement.classList.remove('scroll-locked')
      }
    }
  }, [active])
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Keeps keyboard focus inside `ref` while active and restores it afterwards. */
export function useFocusTrap(ref: React.RefObject<HTMLElement | null>, active: boolean, onEscape?: () => void): void {
  const escapeRef = useRef(onEscape)
  escapeRef.current = onEscape
  useEffect(() => {
    if (!active) return
    const node = ref.current
    if (!node) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!node.contains(document.activeElement)) node.focus({ preventScroll: true })

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        escapeRef.current?.()
        return
      }
      if (e.key !== 'Tab') return
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null)
      if (items.length === 0) {
        e.preventDefault()
        return
      }
      const first = items[0]!
      const last = items[items.length - 1]!
      const current = document.activeElement
      if (e.shiftKey && (current === first || current === node)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && current === last) {
        e.preventDefault()
        first.focus()
      }
    }
    node.addEventListener('keydown', onKeyDown)
    return () => {
      node.removeEventListener('keydown', onKeyDown)
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true })
    }
  }, [ref, active])
}

export interface SheetProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  children: ReactNode
  /** Pinned below the scrolling content; use for the primary action. */
  footer?: ReactNode
  /** Extra controls on the right of the header, before the close button. */
  headerActions?: ReactNode
  /** Take the full height of the screen instead of fitting the content. */
  full?: boolean
  /** When false, tapping the backdrop does not close the sheet (use while work would be lost). */
  dismissible?: boolean
}

/**
 * A panel that rises from the bottom edge and holds one task. Closes on the
 * close button, Escape, and (unless `dismissible` is false) a tap outside.
 */
export function Sheet({ open, onClose, title, children, footer, headerActions, full = false, dismissible = true }: SheetProps) {
  const panel = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useScrollLock(open)
  useFocusTrap(panel, open, onClose)
  if (!open) return null
  return createPortal(
    <div className="sheet-root">
      <div className="sheet-scrim" onClick={dismissible ? onClose : undefined} aria-hidden="true" />
      <div ref={panel} className={`sheet${full ? ' sheet--full' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="sheet__head">
          <h2 className="sheet__title t-h3" id={titleId}>{title}</h2>
          {headerActions}
          <IconButton label="Close" onClick={onClose}>
            <X size={26} strokeWidth={2.4} aria-hidden="true" />
          </IconButton>
        </div>
        <div className="sheet__body">{children}</div>
        {footer ? (
          <div className="sheet__foot" data-dock>
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}
