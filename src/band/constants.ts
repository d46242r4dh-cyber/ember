/**
 * Number tables of the WHOOP wire protocol: packet types, metadata types, result codes,
 * command opcodes and event ids. The numbers and names are facts taken from the enums that
 * several independent projects publish (see PROTOCOL.md, "Sources"); nothing here sends anything.
 */
import type { BandGeneration } from '@/lib/types'

/** The two band families this module speaks. A subset of BandGeneration from the domain model. */
export type WhoopGeneration = Extract<BandGeneration, 'whoop4' | 'whoop5'>

/** First byte of the inner packet. The same numbers are used by both generations. */
export const PacketType = {
  COMMAND: 35,
  COMMAND_RESPONSE: 36,
  PUFFIN_COMMAND: 37,
  PUFFIN_COMMAND_RESPONSE: 38,
  REALTIME_DATA: 40,
  REALTIME_RAW_DATA: 43,
  HISTORICAL_DATA: 47,
  EVENT: 48,
  METADATA: 49,
  CONSOLE_LOGS: 50,
  REALTIME_IMU_DATA_STREAM: 51,
  HISTORICAL_IMU_DATA_STREAM: 52,
  RELATIVE_PUFFIN_EVENTS: 53,
  PUFFIN_EVENTS_FROM_STRAP: 54,
  RELATIVE_BATTERY_PACK_CONSOLE_LOGS: 55,
  PUFFIN_METADATA: 56,
} as const

/** Third byte of a METADATA packet: where a history batch stands. */
export const MetadataType = {
  HISTORY_START: 1,
  HISTORY_END: 2,
  HISTORY_COMPLETE: 3,
} as const

/** Result byte of a COMMAND_RESPONSE. PENDING means a second response with the body follows. */
export const ResultCode = {
  FAILURE: 0,
  SUCCESS: 1,
  PENDING: 2,
  UNSUPPORTED: 3,
} as const

/** Command opcodes (third byte of COMMAND and COMMAND_RESPONSE packets). Includes ones this module refuses to send. */
export const Cmd = {
  LINK_VALID: 1,
  GET_MAX_PROTOCOL_VERSION: 2,
  TOGGLE_REALTIME_HR: 3,
  REPORT_VERSION_INFO: 7,
  SET_CLOCK: 10,
  GET_CLOCK: 11,
  TOGGLE_GENERIC_HR_PROFILE: 14,
  FORGET_BONDS: 15,
  TOGGLE_R7_DATA_COLLECTION: 16,
  RUN_HAPTIC_PATTERN_MAVERICK: 19,
  ABORT_HISTORICAL_TRANSMITS: 20,
  SEND_HISTORICAL_DATA: 22,
  HISTORICAL_DATA_RESULT: 23,
  FORCE_TRIM: 25,
  GET_BATTERY_LEVEL: 26,
  REBOOT_STRAP: 29,
  POWER_CYCLE_STRAP: 32,
  SET_READ_POINTER: 33,
  GET_DATA_RANGE: 34,
  GET_HELLO_HARVARD: 35,
  START_FIRMWARE_LOAD: 36,
  LOAD_FIRMWARE_DATA: 37,
  PROCESS_FIRMWARE_IMAGE: 38,
  SET_LED_DRIVE: 39,
  GET_LED_DRIVE: 40,
  SET_TIA_GAIN: 41,
  GET_TIA_GAIN: 42,
  SET_BIAS_OFFSET: 43,
  GET_BIAS_OFFSET: 44,
  ENTER_BLE_DFU: 45,
  SEND_EVENT_PACKETS: 48,
  SET_DP_TYPE: 52,
  FORCE_DP_TYPE: 53,
  SET_AFE_PARAMETERS: 61,
  GET_AFE_PARAMETERS: 62,
  SEND_R10_R11_REALTIME: 63,
  SET_ALARM_TIME: 66,
  GET_ALARM_TIME: 67,
  RUN_ALARM: 68,
  DISABLE_ALARM: 69,
  SET_SMART_ALARM_HAPTICS_PATTERN: 73,
  GET_SMART_ALARM_HAPTICS_PATTERN: 74,
  GET_ADVERTISING_NAME_HARVARD: 76,
  SET_ADVERTISING_NAME_HARVARD: 77,
  RUN_HAPTICS_PATTERN: 79,
  GET_ALL_HAPTICS_PATTERN: 80,
  START_RAW_DATA: 81,
  STOP_RAW_DATA: 82,
  VERIFY_FIRMWARE_IMAGE: 83,
  GET_BODY_LOCATION_AND_STATUS: 84,
  ENTER_HIGH_FREQ_SYNC: 96,
  EXIT_HIGH_FREQ_SYNC: 97,
  GET_EXTENDED_BATTERY_INFO: 98,
  RESET_FUEL_GAUGE: 99,
  CALIBRATE_CAPSENSE: 100,
  RESET_CAPSENSE: 101,
  DISABLE_BLE_UART: 103,
  TOGGLE_IMU_MODE_HISTORICAL: 105,
  TOGGLE_IMU_MODE: 106,
  ENABLE_OPTICAL_DATA: 107,
  TOGGLE_OPTICAL_MODE: 108,
  START_DEVICE_CONFIG_KEY_EXCHANGE: 115,
  SEND_NEXT_DEVICE_CONFIG: 116,
  START_FF_KEY_EXCHANGE: 117,
  SEND_NEXT_FF: 118,
  SET_DEVICE_CONFIG_VALUE: 119,
  SET_FF_VALUE: 120,
  GET_DEVICE_CONFIG_VALUE: 121,
  STOP_HAPTICS: 122,
  SELECT_WRIST: 123,
  TOGGLE_LABRADOR_DATA_GENERATION: 124,
  TOGGLE_LABRADOR_RAW_SAVE: 125,
  LABRADOR_LIVE_RAW_ECG: 126,
  GET_FF_VALUE: 128,
  SET_RESEARCH_PACKET: 131,
  GET_RESEARCH_PACKET: 132,
  SET_SIGNAL_PROCESSING_CONFIG: 138,
  TOGGLE_LABRADOR_FILTERED: 139,
  SET_ADVERTISING_NAME: 140,
  GET_ADVERTISING_NAME: 141,
  START_FIRMWARE_LOAD_NEW: 142,
  LOAD_FIRMWARE_DATA_NEW: 143,
  PROCESS_FIRMWARE_IMAGE_NEW: 144,
  GET_HELLO: 145,
  SET_CLOCK_NEW: 146,
  GET_CLOCK_NEW: 147,
  WEAR_DETECT_OVERRIDE: 148,
  SET_LED_ACCESSIBILITY: 149,
  GYRO_ENABLE: 150,
  GET_BATTERY_PACK_INFO: 151,
  GYRO_STATUS: 152,
  TOGGLE_PERSISTENT_R20: 153,
  TOGGLE_PERSISTENT_R21: 154,
  START_CERTIFICATE_TRANSFER: 155,
  LOAD_CERTIFICATE: 156,
  VERIFY_CERTIFICATE: 157,
  PROCESS_CERTIFICATE: 158,
  LOCK_DEVICE: 159,
} as const

/**
 * Event ids (u16 after the sequence byte of an EVENT packet).
 * Two ids are named differently by the sources: 23 is BLE_BONDED in the whoomp/openwhoop enum
 * while OpenStrap reads 31 as the bond event (whoomp calls 31 EXIT_VIRGIN_MODE); 17 is
 * TEMPERATURE_LEVEL in whoomp while OpenStrap uses 111. Both readings are kept under their
 * own number and neither is relied on by this module.
 */
export const EventId = {
  ERROR: 1,
  CONSOLE_OUTPUT: 2,
  BATTERY_LEVEL: 3,
  SYSTEM_CONTROL: 4,
  EXTERNAL_5V_ON: 5,
  EXTERNAL_5V_OFF: 6,
  CHARGING_ON: 7,
  CHARGING_OFF: 8,
  WRIST_ON: 9,
  WRIST_OFF: 10,
  BLE_CONNECTION_UP: 11,
  BLE_CONNECTION_DOWN: 12,
  RTC_LOST: 13,
  DOUBLE_TAP: 14,
  BOOT: 15,
  SET_RTC: 16,
  TEMPERATURE_LEVEL_OLD: 17,
  PAIRING_MODE: 18,
  SERIAL_HEAD_CONNECTED: 19,
  SERIAL_HEAD_REMOVED: 20,
  BATTERY_PACK_CONNECTED: 21,
  BATTERY_PACK_REMOVED: 22,
  BLE_BONDED: 23,
  BLE_HR_PROFILE_ENABLED: 24,
  BLE_HR_PROFILE_DISABLED: 25,
  TRIM_ALL_DATA: 26,
  TRIM_ALL_DATA_ENDED: 27,
  FLASH_INIT_COMPLETE: 28,
  STRAP_CONDITION_REPORT: 29,
  BOOT_REPORT: 30,
  EXIT_VIRGIN_MODE_OR_BONDED: 31,
  CAPTOUCH_AUTOTHRESHOLD_ACTION: 32,
  BLE_REALTIME_HR_ON: 33,
  BLE_REALTIME_HR_OFF: 34,
  ACCELEROMETER_RESET: 35,
  AFE_RESET: 36,
  SHIP_MODE_ENABLED: 37,
  SHIP_MODE_DISABLED: 38,
  SHIP_MODE_BOOT: 39,
  CH1_SATURATION_DETECTED: 40,
  CH2_SATURATION_DETECTED: 41,
  ACCELEROMETER_SATURATION_DETECTED: 42,
  BLE_SYSTEM_RESET: 43,
  BLE_SYSTEM_ON: 44,
  BLE_SYSTEM_INITIALIZED: 45,
  RAW_DATA_COLLECTION_ON: 46,
  RAW_DATA_COLLECTION_OFF: 47,
  STRAP_DRIVEN_ALARM_SET: 56,
  STRAP_DRIVEN_ALARM_EXECUTED: 57,
  APP_DRIVEN_ALARM_EXECUTED: 58,
  STRAP_DRIVEN_ALARM_DISABLED: 59,
  HAPTICS_FIRED: 60,
  EXTENDED_BATTERY_INFORMATION: 63,
  HIGH_FREQ_SYNC_PROMPT: 96,
  HIGH_FREQ_SYNC_ENABLED: 97,
  HIGH_FREQ_SYNC_DISABLED: 98,
  HAPTICS_TERMINATED: 100,
  BATTERY_PACK_INFO: 109,
  TEMPERATURE_LEVEL: 111,
  GENERIC_FIRMWARE_EVENT: 123,
} as const

function invert(table: Readonly<Record<string, number>>): ReadonlyMap<number, string> {
  const out = new Map<number, string>()
  for (const [name, value] of Object.entries(table)) out.set(value, name)
  return out
}

const PACKET_TYPE_NAMES = invert(PacketType)
const METADATA_TYPE_NAMES = invert(MetadataType)
const RESULT_NAMES = invert(ResultCode)
const CMD_NAMES = invert(Cmd)
const EVENT_NAMES = invert(EventId)

/** Name of a packet type, or "TYPE_<n>" when the number is not in the table. */
export function packetTypeName(type: number): string {
  return PACKET_TYPE_NAMES.get(type) ?? `TYPE_${type}`
}

/** Name of a metadata type, or "META_<n>". */
export function metadataTypeName(type: number): string {
  return METADATA_TYPE_NAMES.get(type) ?? `META_${type}`
}

/** Name of a command result code, or "RESULT_<n>". */
export function resultName(code: number): string {
  return RESULT_NAMES.get(code) ?? `RESULT_${code}`
}

/** Name of a command opcode, or "CMD_<n>". Opcodes 10/11 and 146/147 are both clock commands. */
export function commandName(cmd: number): string {
  return CMD_NAMES.get(cmd) ?? `CMD_${cmd}`
}

/** Name of an event id, or "EVENT_<n>". */
export function eventName(id: number): string {
  return EVENT_NAMES.get(id) ?? `EVENT_${id}`
}
