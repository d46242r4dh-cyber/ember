import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import type { ISODate, MealSlot } from '@/lib/types'
import { useWork } from './work'

/** Ways to start logging a meal. */
export type MealMode = 'photo' | 'describe' | 'barcode' | 'label' | 'search' | 'saved' | 'manual'

export interface MealCaptureRequest {
  kind: 'meal'
  /** How to start. Ignored when editing. */
  mode: MealMode
  /** Day the meal counts toward; defaults to today. */
  date?: ISODate
  slot?: MealSlot
  /** Open an existing meal for editing instead of creating one. */
  editId?: string
}

export type CaptureRequest =
  | { kind: 'menu' }
  | MealCaptureRequest
  | { kind: 'weight'; date?: ISODate }
  | { kind: 'exercise-photo'; workoutId?: string }
  | { kind: 'water'; date?: ISODate }
  | { kind: 'steps' }
  /** Log a nap by its times, or change the one with `editId`. `start` fills in the start: a timer left running. */
  | { kind: 'nap'; editId?: string; start?: number }

interface CaptureApi {
  request: CaptureRequest | null
  /** Open a logging flow on top of whatever screen is showing. */
  open: (request: CaptureRequest) => void
  close: () => void
}

const CaptureContext = createContext<CaptureApi>({ request: null, open: () => {}, close: () => {} })

export function CaptureProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<CaptureRequest | null>(null)
  const open = useCallback((next: CaptureRequest) => setRequest(next), [])
  const close = useCallback(() => setRequest(null), [])
  const api = useMemo(() => ({ request, open, close }), [request, open, close])
  // A flow that is open holds what is being logged in memory, so an update must not reload under it.
  // The Log menu holds nothing yet.
  useWork(request !== null && request.kind !== 'menu' ? { kind: 'logging' } : null)
  return <CaptureContext.Provider value={api}>{children}</CaptureContext.Provider>
}

/** Start any logging flow from anywhere: `open({ kind: 'meal', mode: 'photo' })`. */
export function useCapture(): CaptureApi {
  return useContext(CaptureContext)
}
