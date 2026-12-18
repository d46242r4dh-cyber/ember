import { ChevronLeft, ChevronRight } from 'lucide-react'
import { addDays, formatDay, isISODate, todayISO } from '@/lib/dates'
import type { ISODate } from '@/lib/types'
import { IconButton } from './Button'

export interface DaySwitcherProps {
  date: ISODate
  onChange: (date: ISODate) => void
  /** Latest day that can be chosen; defaults to today. */
  max?: ISODate
}

/** Step a day back or forward, or tap the day to pick any date. Goes in a Screen's `subheader`. */
export function DaySwitcher({ date, onChange, max = todayISO() }: DaySwitcherProps) {
  const atMax = date >= max
  return (
    <div className="dayswitch">
      <IconButton label="Previous day" onClick={() => onChange(addDays(date, -1))}>
        <ChevronLeft size={26} strokeWidth={2.6} aria-hidden="true" />
      </IconButton>
      <label className="dayswitch__label">
        <span aria-hidden="true">{formatDay(date)}</span>
        <input
          className="dayswitch__input"
          type="date"
          aria-label="Choose a day"
          value={date}
          max={max}
          onChange={(e) => {
            const next = e.target.value
            if (isISODate(next) && next <= max) onChange(next)
          }}
        />
      </label>
      <IconButton label="Next day" disabled={atMax} onClick={() => onChange(addDays(date, 1))}>
        <ChevronRight size={26} strokeWidth={2.6} aria-hidden="true" />
      </IconButton>
    </div>
  )
}
