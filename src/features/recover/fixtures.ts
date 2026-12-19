import { band } from '@/band'

/**
 * Development-only states of the band, driven through the built-in simulator
 * so the screens can be looked at without hardware:
 *
 *   #/recover/band?fixture=syncing
 *
 * connected   the simulated band, live heart rate running
 * syncing     a download slowed down so its progress can be seen
 * synced      a finished download of a little over three days
 * error       the band refuses to pair (the handshake fails)
 * lost        the link drops in the middle of a download
 * silent      the band accepts the connection and never answers
 * waiting     a trial download, then a download that waits for the band to finish it
 * no-start    the band answers every history request and never starts sending
 *
 * This module is imported only when import.meta.env.DEV is true (see the two
 * screens), so it is not part of a production build.
 */
const FIXTURES: Record<string, () => Promise<void>> = {
  connected: async () => {
    await band.actions.connectSimulator({ batteryPct: 82 })
  },
  syncing: async () => {
    await band.actions.connectSimulator({ batteryPct: 82, historySeconds: 8 * 3600, recordsPerBatch: 600, batchDelayMs: 700 })
    void band.actions.syncNow()
  },
  synced: async () => {
    await band.actions.connectSimulator({ batteryPct: 82, historySeconds: 3 * 86_400 + 2 * 3600, recordsPerBatch: 600 })
    await band.actions.syncNow()
  },
  error: async () => {
    await band.actions.connectSimulator({ faults: { refuseBond: true } })
  },
  lost: async () => {
    await band.actions.connectSimulator({ historySeconds: 6 * 3600, faults: { dropLinkAfterRecords: 900 } })
    await band.actions.syncNow()
  },
  silent: async () => {
    await band.actions.connectSimulator({ faults: { silent: true } })
  },
  waiting: async () => {
    await band.actions.connectSimulator({ batteryPct: 82, historySeconds: 6 * 3600, recordsPerBatch: 600 })
    await band.actions.syncNow({ dryRun: true })
    void band.actions.syncNow()
  },
  'no-start': async () => {
    await band.actions.connectSimulator({ batteryPct: 82, faults: { ignoreHistoryRequests: 3 } })
    void band.actions.syncNow()
  },
}

const started = new Set<string>()

/** Puts the simulated band into the named state, once per page load. Unknown names do nothing. */
export async function runBandFixture(name: string): Promise<void> {
  const run = FIXTURES[name]
  if (!run || started.has(name)) return
  started.add(name)
  await run()
}
