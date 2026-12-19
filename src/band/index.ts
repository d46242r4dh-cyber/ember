/**
 * The band module's front door. Screens import from here: the hook, the types it returns,
 * and the few functions a diagnostics or settings screen needs.
 */
export { band, useBand, useBandValue, useLiveWanted, BandController, DEFAULT_AUTO_TIMINGS } from './useBand'
export type {
  AutoBlock,
  AutoReconnectStatus,
  AutoStore,
  AutoTimings,
  AutoTrigger,
  BandActions,
  BandControllerOptions,
  BandSnapshot,
  PageEnv,
  PageEvent,
} from './useBand'
export { AUTO_FAILED, AUTO_NEEDS_TAP, BAND_STILL_BUSY, BandClient, DEFAULT_TIMINGS, HANDED_OVER, TRIAL_DOWNLOAD_HINT, assertSafeFrame, browserBusyBoard, storageBusyBoard } from './client'
export type {
  BandBusyBoard,
  BandEvents,
  BandMode,
  BandOwnerGuard,
  BandState,
  BandTimings,
  ConnectFailure,
  ConnectOptions,
  ConnectVia,
  LiveReading,
  SyncOptions,
  SyncOutcome,
  SyncProgress,
  SyncRemaining,
  SyncResult,
  SyncWait,
} from './client'
export { NOT_ENABLED_HERE, SIM_DEVICE_ID, STEP_TIMEOUT_MS, TransportError, WebBluetoothTransport, beacioOnPage, detectSupport, supportMessage } from './transport'
export type { OverflowInfo, RememberReason, RememberResult, SupportHint, Transport, TransportErrorCode, TransportRole } from './transport'
export { ANSWER_WAIT_MS, BandOwnership, OWNER_LOCK, browserOwnershipEnv, randomTabId } from './owner'
export type { AcquireResult, BandOwner, ChannelLike, LockManagerLike, OtherTab, OwnershipEnv, OwnershipHooks, OwnershipMode } from './owner'
export { SimTransport } from './sim'
export type { SimFaults, SimOptions } from './sim'
export { BandLog, LOG_CAPACITY, bandLog, exportLog } from './log'
export type { BandLogOptions, LogContext, LogEntry, LogStorage } from './log'
export { RAW_KEEP_DAYS, SAMPLE_DEVICE_ID, compareDevices, isRealDevice, listDevices, preferredDevice, pruneRawChunks, rawStorageStats, reprocessRawChunks } from './store'
export type { ReprocessOptions, ReprocessResult } from './store'
