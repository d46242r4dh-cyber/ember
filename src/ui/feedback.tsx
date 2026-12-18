import { createContext, useCallback, useContext, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, CheckCircle2, Flame, Info, OctagonAlert } from 'lucide-react'
import { Button } from './Button'
import { useFocusTrap, useScrollLock } from './Sheet'

// ---------------------------------------------------------------- toast

export interface ToastOptions {
  kind?: 'info' | 'error'
  /** Milliseconds on screen. */
  duration?: number
  action?: { label: string; onClick: () => void }
}

interface ToastItem extends ToastOptions {
  id: number
  message: string
}

type ToastFn = (message: string, options?: ToastOptions) => void

const ToastContext = createContext<ToastFn>(() => {})

/** Brief confirmation of something that just happened: "Meal saved", with an optional Undo. */
export function useToast(): ToastFn {
  return useContext(ToastContext)
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])
  const nextId = useRef(1)

  const dismiss = useCallback((id: number) => {
    setItems((list) => list.filter((t) => t.id !== id))
  }, [])

  const toast = useCallback<ToastFn>((message, options = {}) => {
    const id = nextId.current++
    setItems((list) => [...list.slice(-2), { id, message, ...options }])
    const duration = options.duration ?? (options.action ? 6000 : options.kind === 'error' ? 5500 : 3200)
    window.setTimeout(() => dismiss(id), duration)
  }, [dismiss])

  return (
    <ToastContext.Provider value={toast}>
      {children}
      {createPortal(
        <div className="toasts" role="status" aria-live="polite">
          {items.map((t) => (
            <div key={t.id} className={`toast${t.kind === 'error' ? ' toast--error' : ''}`}>
              <span className="toast__msg">{t.message}</span>
              {t.action ? (
                <button
                  type="button"
                  className="toast__action"
                  onClick={() => {
                    t.action?.onClick()
                    dismiss(t.id)
                  }}
                >
                  {t.action.label}
                </button>
              ) : null}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  )
}

// ---------------------------------------------------------------- confirm

export interface ConfirmOptions {
  title: string
  body?: ReactNode
  /** Names the action: "Delete meal", not "OK". */
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>

const ConfirmContext = createContext<ConfirmFn>(async () => false)

/** Ask before something that can't be undone. Resolves true when the person confirms. */
export function useConfirm(): ConfirmFn {
  return useContext(ConfirmContext)
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<(ConfirmOptions & { resolve: (ok: boolean) => void }) | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  const titleId = useId()

  const confirm = useCallback<ConfirmFn>((options) => new Promise<boolean>((resolve) => setPending({ ...options, resolve })), [])

  const settle = useCallback((ok: boolean) => {
    setPending((current) => {
      current?.resolve(ok)
      return null
    })
  }, [])

  useScrollLock(pending !== null)
  useFocusTrap(panel, pending !== null, () => settle(false))

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {pending
        ? createPortal(
            <div className="dialog-root">
              <div className="sheet-scrim" onClick={() => settle(false)} aria-hidden="true" />
              <div ref={panel} className="dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
                <h2 className="t-h3" id={titleId}>{pending.title}</h2>
                {pending.body ? <div className="t-muted">{pending.body}</div> : null}
                <div className="btn-row">
                  <Button onClick={() => settle(false)}>{pending.cancelLabel ?? 'Cancel'}</Button>
                  <Button variant={pending.danger ? 'danger' : 'primary'} onClick={() => settle(true)}>{pending.confirmLabel}</Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </ConfirmContext.Provider>
  )
}

// ---------------------------------------------------------------- small pieces

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <span className="spinner" role="status" aria-label={label} />
}

export function Skeleton({ width, height = 16 }: { width?: number | string; height?: number | string }) {
  return <div className="skeleton" style={{ width, height }} aria-hidden="true" />
}

export interface EmptyStateProps {
  title: string
  /** One or two sentences saying what will appear here and how to start. */
  children?: ReactNode
  action?: ReactNode
}

export function EmptyState({ title, children, action }: EmptyStateProps) {
  return (
    <div className="empty">
      <h3 className="t-h3">{title}</h3>
      {children ? <p className="empty__text">{children}</p> : null}
      {action}
    </div>
  )
}

export type BannerKind = 'info' | 'good' | 'warn' | 'critical' | 'ember'

const BANNER_ICON = {
  info: Info,
  good: CheckCircle2,
  warn: AlertTriangle,
  critical: OctagonAlert,
  ember: Flame,
} as const

export interface BannerProps {
  kind?: BannerKind
  title?: ReactNode
  children?: ReactNode
  actions?: ReactNode
}

/** A message that stays until the situation changes. Status is carried by icon and words, not colour alone. */
export function Banner({ kind = 'info', title, children, actions }: BannerProps) {
  const Icon = BANNER_ICON[kind]
  return (
    <div className={`banner${kind !== 'info' ? ` banner--${kind}` : ''}`} role={kind === 'critical' ? 'alert' : 'note'}>
      <Icon className="banner__icon" size={22} strokeWidth={2.3} aria-hidden="true" />
      <div className="banner__body">
        {title ? <div className="banner__title">{title}</div> : null}
        {children ? <div className="banner__text">{children}</div> : null}
        {actions ? <div className="banner__actions">{actions}</div> : null}
      </div>
    </div>
  )
}

/** Wraps the app's providers so feature code can call useToast/useConfirm anywhere. */
export function FeedbackProviders({ children }: { children: ReactNode }) {
  const tree = useMemo(() => children, [children])
  return (
    <ToastProvider>
      <ConfirmProvider>{tree}</ConfirmProvider>
    </ToastProvider>
  )
}
