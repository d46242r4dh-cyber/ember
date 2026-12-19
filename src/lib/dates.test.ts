import { describe, expect, it } from 'vitest'
import { addDays, diffDays, formatDay, formatDaysAgo, weekStart } from './dates'

describe('dates', () => {
  it('counts days between two dates, signed', () => {
    expect(diffDays('2026-12-19', '2026-12-19')).toBe(0)
    expect(diffDays('2026-12-18', '2026-12-19')).toBe(1)
    expect(diffDays('2026-12-31', '2027-01-02')).toBe(2)
    expect(diffDays('2026-03-30', '2026-03-28')).toBe(-2)
  })

  it('adds days across month, year and clock changes', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30')
    expect(addDays('2026-10-24', 2)).toBe('2026-10-26')
  })

  it('starts the week on Monday', () => {
    expect(weekStart('2026-12-19')).toBe('2026-12-14')
    expect(weekStart('2026-12-14')).toBe('2026-12-14')
    expect(weekStart('2026-12-20')).toBe('2026-12-14')
  })

  it('names nearby days', () => {
    expect(formatDay('2026-12-19', '2026-12-19')).toBe('Today')
    expect(formatDay('2026-12-18', '2026-12-19')).toBe('Yesterday')
    expect(formatDay('2026-12-20', '2026-12-19')).toBe('Tomorrow')
  })

  it('says how long ago a day was, in words short enough for a tile', () => {
    expect(formatDaysAgo('2026-12-19', '2026-12-19')).toBe('Today')
    expect(formatDaysAgo('2026-12-18', '2026-12-19')).toBe('Yesterday')
    expect(formatDaysAgo('2026-12-14', '2026-12-19')).toBe('5 days ago')
    expect(formatDaysAgo('2026-10-20', '2026-12-19')).toBe('60 days ago')
    // Further back it is a date, with no weekday and no comma to depend on.
    expect(formatDaysAgo('2026-06-01', '2026-12-19')).not.toMatch(/ago|,/)
    // A date in the future (a clock that was wrong when it was logged) is still named.
    expect(formatDaysAgo('2026-12-20', '2026-12-19')).toBe('Tomorrow')
  })
})
