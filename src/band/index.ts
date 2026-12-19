/**
 * The band module's front door. Screens import from here: the hook, the types it returns,
 * and the few functions a diagnostics or settings screen needs.
 */
export { band, useBand, useBandValue, BandController } from './useBand'
export type { BandActions, BandSnapshot } from './useBand'
export { BandClient, DEFAULT_TIMINGS, assertSafeFrame } from './client'
export type {
  BandEvents,
  BandMode,
  BandState,
  BandTimings,
  ConnectOptions,
  LiveReading,
  SyncOptions,
  SyncOutcome,
  SyncProgress,
  SyncRemaining,
  SyncResult,
} from './client'
export { SIM_DEVICE_ID, TransportError, WebBluetoothTransport, detectSupport, supportMessage } from './transport'
export type { SupportHint, Transport, TransportRole } from './transport'
export { SimTransport } from './sim'
export type { SimFaults, SimOptions } from './sim'
export { BandLog, bandLog, exportLog } from './log'
export type { LogEntry } from './log'
export { RAW_KEEP_DAYS, listDevices, pruneRawChunks, rawStorageStats, reprocessRawChunks } from './store'
export type { ReprocessOptions, ReprocessResult } from './store'
