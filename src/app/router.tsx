import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react'

/**
 * Minimal hash router. Paths look like "#/food/2026-12-18?slot=lunch".
 * Hash routing keeps the app working from any sub-path on a static host.
 */
export interface Route {
  /** Normalised path, always starting with "/". */
  path: string
  /** Path segments, decoded: "/train/workout/abc" -> ["train", "workout", "abc"]. */
  parts: string[]
  query: URLSearchParams
}

function parse(hash: string): Route {
  const raw = hash.replace(/^#/, '')
  const [pathPart = '', queryPart = ''] = raw.split('?')
  const parts = pathPart.split('/').filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p)
    } catch {
      return p
    }
  })
  return { path: `/${parts.join('/')}`, parts, query: new URLSearchParams(queryPart) }
}

let cachedHash: string | null = null
let cachedRoute: Route = parse('')

function getSnapshot(): Route {
  const hash = window.location.hash
  if (hash !== cachedHash) {
    cachedHash = hash
    cachedRoute = parse(hash)
  }
  return cachedRoute
}

function subscribe(listener: () => void): () => void {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

let depth = 0

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  const hash = `#${to.startsWith('/') ? to : `/${to}`}`
  if (window.location.hash === hash) return
  if (options.replace) {
    const url = `${window.location.pathname}${window.location.search}${hash}`
    window.history.replaceState(window.history.state, '', url)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else {
    depth += 1
    window.location.hash = hash
  }
}

/** Go back one step inside the app, or to `fallback` when the app was opened on this screen. */
export function goBack(fallback: string): void {
  if (depth > 0) {
    depth -= 1
    window.history.back()
  } else {
    navigate(fallback, { replace: true })
  }
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string
}

export function Link({ to, onClick, children, ...rest }: LinkProps) {
  const href = `#${to.startsWith('/') ? to : `/${to}`}`
  return (
    <a
      href={href}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e)
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        navigate(to)
      }}
      {...rest}
    >
      {children}
    </a>
  )
}
