import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Info } from 'lucide-react'
import { explain, type HealthMetric } from '@/lib/health/explain'
import { Button, IconButton, Sheet } from '@/ui'

/** The current time, refreshed every `everyMs`, so "12 min ago" stays true while the screen is open. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs)
    return () => window.clearInterval(timer)
  }, [everyMs])
  return now
}

/** The width of an element in whole pixels, for the one inline chart that needs a number. */
export function useElementWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    const read = () => setWidth(Math.floor(node.getBoundingClientRect().width))
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

/** The small "what is this" button beside a metric; opens the explanation sheet. */
export function InfoButton({ metric, onOpen }: { metric: HealthMetric; onOpen: (metric: HealthMetric) => void }) {
  return (
    <span className="recover-info">
      <IconButton label={`About ${explain(metric).title.toLowerCase()}`} onClick={() => onOpen(metric)}>
        <Info size={18} strokeWidth={2.2} aria-hidden="true" />
      </IconButton>
    </span>
  )
}

/** A metric's name with its info button, for the label side of a row. */
export function MetricLabel({ metric, onOpen, children }: { metric: HealthMetric; onOpen: (metric: HealthMetric) => void; children: ReactNode }) {
  return (
    <span className="recover-metric">
      {children}
      <InfoButton metric={metric} onOpen={onOpen} />
    </span>
  )
}

/** What a metric is, how to read it and how far to trust it, in the words of the health module. */
export function ExplainSheet({ metric, onClose }: { metric: HealthMetric | null; onClose: () => void }) {
  // Keep the last metric while the sheet closes, so its text does not vanish mid-way.
  const shown = useRef<HealthMetric>('recovery')
  if (metric) shown.current = metric
  const text = explain(shown.current)
  return (
    <Sheet
      open={metric !== null}
      onClose={onClose}
      title={text.title}
      footer={
        <Button variant="primary" block onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="stack">
        <p className="t-lead">{text.what}</p>
        <div className="stack stack--tight">
          <div className="t-label">Keep in mind</div>
          <p className="t-muted">{text.caveat}</p>
        </div>
        <div className="stack stack--tight">
          <div className="t-label">How well this is known</div>
          <p className="t-muted">{text.evidence}</p>
        </div>
        <p className="t-small t-faint">An estimate for training guidance, not a medical measurement.</p>
      </div>
    </Sheet>
  )
}
