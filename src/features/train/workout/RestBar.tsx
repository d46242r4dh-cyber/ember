import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { formatClock } from '@/lib/dates'
import { useNow } from '../hooks'
import { isRestOver, restProgress, restRemainingSec, type RestTimer } from '../logic/timer'
import { buzz, playRestTone } from '../sound'

export interface RestBarProps {
  timer: RestTimer
  onAdjust: (deltaSec: number) => void
  /** Skip the rest, or dismiss the bar once it is over. */
  onDismiss: () => void
}

/** The end signal is skipped when the rest ended this long ago or more (the phone was asleep). */
const SIGNAL_WINDOW_MS = 3000
/** The bar stays this long after the rest is over, then leaves. */
const LINGER_MS = 8000

/**
 * The rest countdown, pinned above the bottom edge. The time shown is always
 * worked out from the timer's end timestamp, so it is right after the phone
 * has slept. When the rest ends the bar says so, buzzes and plays a short tone.
 */
export function RestBar({ timer, onAdjust, onDismiss }: RestBarProps) {
  const now = useNow(250)
  const over = isRestOver(timer, now)
  const remaining = restRemainingSec(timer, now)
  const signalled = useRef<number | null>(null)
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss

  useEffect(() => {
    if (!over || signalled.current === timer.endsAt) return
    signalled.current = timer.endsAt
    if (Date.now() - timer.endsAt < SIGNAL_WINDOW_MS) {
      buzz()
      playRestTone()
    }
  }, [over, timer.endsAt])

  useEffect(() => {
    if (!over) return
    const wait = Math.max(0, timer.endsAt + LINGER_MS - Date.now())
    const id = window.setTimeout(() => dismiss.current(), wait)
    return () => window.clearTimeout(id)
  }, [over, timer.endsAt])

  // Rendered on the body, so that it is pinned to the viewport and not to the animated page.
  return createPortal(
    <div className={`train-rest${over ? ' train-rest--over' : ''}`} data-dock>
      <div className="train-rest__bar" role="timer" aria-label={over ? 'Rest over' : `Rest, ${remaining} seconds left`}>
        <div className="train-rest__text">
          {over ? (
            <span className="t-h3 train-rest__label">Rest over</span>
          ) : (
            <>
              <span className="train-rest__time t-num">{formatClock(remaining)}</span>
              <span className="t-small t-muted train-rest__label">Rest</span>
            </>
          )}
        </div>
        {over ? (
          <button type="button" className="train-rest__btn" onClick={onDismiss}>
            Dismiss
          </button>
        ) : (
          <>
            <button type="button" className="train-rest__btn" aria-label="30 seconds less rest" onClick={() => onAdjust(-30)}>
              −30 s
            </button>
            <button type="button" className="train-rest__btn" aria-label="30 seconds more rest" onClick={() => onAdjust(30)}>
              +30 s
            </button>
            <button type="button" className="train-rest__btn" onClick={onDismiss}>
              Skip
            </button>
          </>
        )}
        <div className="train-rest__track" aria-hidden="true">
          <div className="train-rest__fill" style={{ transform: `scaleX(${over ? 1 : restProgress(timer, now)})` }} />
        </div>
      </div>
    </div>,
    document.body,
  )
}
