/**
 * Steps from records that were downloaded before Ember read the band's step count (PROTOCOL.md
 * 4.4). The raw frames of the last RAW_KEEP_DAYS days are still on this device, so they are
 * decoded once more, in the background, and the days they cover get their steps. Nothing is
 * asked of the band.
 */
import { db } from '@/lib/db'
import { getKv, setKv } from '@/lib/settings'
import type { ISODate } from '@/lib/types'
import { reprocessRawChunks } from './store'
import type { ReprocessOptions } from './store'

/** kv: true once the stored records have been counted. */
export const STEPS_COUNTED_KEY = 'band:stepsCounted'

/**
 * Counts the steps of the records already stored, once per device. Returns what was decoded, or
 * null when there was nothing to do. A run that is cut short (the tab closes) starts over the
 * next time: minute rows are merged, never added up.
 */
export async function countStoredSteps(options: Pick<ReprocessOptions, 'recompute' | 'pause' | 'now'> = {}): Promise<{ records: number; days: ISODate[] } | null> {
  if ((await getKv<unknown>(STEPS_COUNTED_KEY, false)) === true) return null
  if ((await db.rawChunks.count()) === 0) {
    await setKv(STEPS_COUNTED_KEY, true)
    return null
  }
  const done = await reprocessRawChunks(options)
  await setKv(STEPS_COUNTED_KEY, true)
  return { records: done.records, days: done.days }
}

/** "2026-12-21 8012, 2026-12-22 1204": the band's steps of these days for the log; a day without a count says so. */
export async function stepsNote(days: readonly ISODate[]): Promise<string> {
  const rows = await db.dailyHealth.bulkGet([...days])
  return days.map((day, i) => `${day} ${rows[i]?.steps ?? 'no count'}`).join(', ')
}
