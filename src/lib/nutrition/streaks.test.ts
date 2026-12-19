import { describe, expect, it } from 'vitest'
import { addDays } from '../dates'
import type { ISODate } from '../types'
import { loggingStreak, streakWithGap, weighInStreak } from './streaks'

const TODAY: ISODate = '2026-03-20'
/** Days given as "days ago". */
const ago = (...offsets: number[]): ISODate[] => offsets.map((n) => addDays(TODAY, -n))

describe('loggingStreak', () => {
  it.each([
    ['no days at all', [], 0, 0],
    ['only today', [0], 1, 1],
    ['today and the two days before', [0, 1, 2], 3, 3],
    ['nothing yet today, but yesterday and before', [1, 2, 3], 3, 3],
    ['last logged two days ago: lapsed', [2, 3, 4], 0, 3],
    ['a gap ends the current run', [0, 1, 3, 4, 5, 6], 2, 4],
    ['an old best run is remembered', [0, 10, 11, 12, 13, 14], 1, 5],
    ['a single old day', [30], 0, 1],
  ] as const)('%s', (_label, offsets, current, best) => {
    expect(loggingStreak(ago(...offsets), TODAY)).toEqual({ current, best })
  })

  it('ignores duplicates, order, future days and malformed dates', () => {
    const days = [...ago(1, 0, 1, 2, 2), addDays(TODAY, 1), addDays(TODAY, 2), 'soon', '2026-02-30']
    expect(loggingStreak(days, TODAY)).toEqual({ current: 3, best: 3 })
  })

  it('counts across month and year boundaries', () => {
    expect(loggingStreak(['2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02'], '2026-01-02')).toEqual({ current: 4, best: 4 })
    expect(loggingStreak(['2026-02-27', '2026-02-28', '2026-03-01'], '2026-03-01')).toEqual({ current: 3, best: 3 })
  })

  it('returns zeros for a malformed today', () => {
    expect(loggingStreak(ago(0, 1), 'today')).toEqual({ current: 0, best: 0 })
  })

  it('never reports a current run longer than the best', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const days = Array.from({ length: 60 }, (_, i) => i).filter((i) => (i * 7919 + seed * 104729) % 5 !== 0)
      const s = loggingStreak(ago(...days), TODAY)
      expect(s.current).toBeLessThanOrEqual(s.best)
      expect(s.best).toBeLessThanOrEqual(days.length)
    }
  })
})

describe('weighInStreak', () => {
  it.each([
    ['no weigh-ins', [], 0, 0],
    ['today', [0], 1, 1],
    ['yesterday', [1], 1, 1],
    ['two days ago is still inside the grace period', [2], 1, 1],
    ['three days ago has lapsed', [3], 0, 1],
    ['every day', [0, 1, 2, 3], 4, 4],
    ['every other day keeps the run', [0, 2, 4, 6], 4, 4],
    ['two skipped days in a row break it', [0, 3, 4, 5], 1, 3],
    ['alive on the last grace day, with a run behind it', [2, 3, 5, 7], 4, 4],
    ['lapsed run still counts as the best', [5, 6, 7, 8], 0, 4],
  ] as const)('%s', (_label, offsets, current, best) => {
    expect(weighInStreak(ago(...offsets), TODAY)).toEqual({ current, best })
  })
})

describe('streakWithGap', () => {
  it('treats a gap setting under 1 or not a number as 1', () => {
    expect(streakWithGap(ago(0, 1, 3), TODAY, 0)).toEqual({ current: 2, best: 2 })
    expect(streakWithGap(ago(0, 1, 3), TODAY, Number.NaN)).toEqual({ current: 2, best: 2 })
  })
})
