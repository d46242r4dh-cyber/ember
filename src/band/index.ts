/**
 * The band module's front door. Screens import from here: the hook, the types it returns,
 * and the few functions a diagnostics or settings screen needs.
 */
export { band, useBand, useBandValue, useLiveWanted, ALARM_KEY, AUTO_SYNC_KEY, BandController, DEFAULT_ALARM_TIMINGS, DEFAULT_AUTO_SYNC_TIMINGS, DEFAULT_AUTO_TIMINGS } from './useBand'
export type {
  AlarmLastResult,
  AlarmRepeat,
  AlarmTimings,
  AutoBlock,
  AutoReconnectStatus,
  AutoStore,
  AutoSyncSkip,
  AutoSyncStatus,
  AutoSyncStore,
  AutoSyncTimings,
  AutoTimings,
  AutoTrigger,
  BandActions,
  BandAlarmSnapshot,
  BandAlarmState,
  BandControllerOptions,
  BandSnapshot,
  PageEnv,
  PageEvent,
  StoredBandAlarm,
} from './useBand'
export {
  ALARM_CAVEAT,
  ALARM_NEEDS_CONNECTION,
  ALARM_OFFICIAL_APP_HINT,
  ALARM_STOP_HINT,
  ALARM_STOP_HINT_SHORT,
  ALARM_UNSUPPORTED_OTHER,
  ALARM_UNSUPPORTED_WHOOP4,
  AUTO_FAILED,
  AUTO_NEEDS_TAP,
  BAND_STILL_BUSY,
  BUZZ_ALARM_GAP_MS,
  BUZZ_MIN_BATTERY,
  BandClient,
  DEFAULT_TIMINGS,
  HANDED_OVER,
  TRIAL_DOWNLOAD_HINT,
  assertSafeFrame,
  browserBusyBoard,
  storageBusyBoard,
} from './client'
export type {
  AlarmClearOutcome,
  AlarmClearResult,
  AlarmEventNotice,
  AlarmSetOutcome,
  AlarmSetResult,
  BuzzOutcome,
  BuzzResult,
  SetAlarmOptions,
  TestBuzzOptions,
  BandBusyBoard,
  BandEvents,
  BandMode,
  BandOwnerGuard,
  BandState,
  BandTimings,
  BandWork,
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
export { BandLog, LOG_CAPACITY, TRAFFIC_CAPACITY, bandLog, exportLog } from './log'
export type { BandLogOptions, EntryOptions, LogContext, LogEntry, LogStorage } from './log'
export { CHECK_LIVE_MS, LOW_BATTERY_PCT, RECENT_RECORDING_MS, SECONDS_PER_PAGE_ESTIMATE, buildBandCheck, waitingHours } from './check'
export type { BandCheck, BandCheckRow, BandCheckRowKey, CheckClockState, CheckCommands, CheckFacts, CheckLive } from './check'
export { SHARE_LOG, downloadEnding, spanWords } from './endings'
export type { EndingFacts } from './endings'
export { RAW_KEEP_DAYS, SAMPLE_DEVICE_ID, compareDevices, isRealDevice, listDevices, preferredDevice, pruneRawChunks, rawStorageStats, reprocessRawChunks } from './store'
export type { BandDeviceRecord, DownloadNote, ReprocessOptions, ReprocessResult } from './store'
export { DAILY_REARM_GAP_MS, MAX_ALARM_LEAD_MS, MIN_ALARM_LEAD_MS, dailyRearmFrom, dayWord, deviceZone, localClockText, localDayText, nextWakeInstant, parseWakeTime, wakeTimeOf, wakeTimeText, wakeWords } from './alarmtime'
export type { TimeZoneLike } from './alarmtime'
export type { AlarmEventInfo, AlarmEventKind, BuzzEndCause } from './parse'
