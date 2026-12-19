/**
 * Checksums used by the two WHOOP envelopes. All three are textbook algorithms;
 * the parameters are facts about the wire format and are proven against vectors in crc.test.ts.
 *
 *   gen4 header : CRC-8, poly 0x07, init 0x00, not reflected, over the two length bytes
 *   gen5 header : CRC-16/MODBUS (poly 0xA001 reflected, init 0xFFFF, no final xor) over bytes 0..5
 *   both bodies : CRC-32/ISO-HDLC (the zlib one: poly 0xEDB88320 reflected, init and final xor
 *                 0xFFFFFFFF) over the inner packet, stored little-endian
 */

function buildCrc8Table(): Uint8Array {
  const table = new Uint8Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff
    table[n] = c
  }
  return table
}

function buildCrc16Table(): Uint16Array {
  const table = new Uint16Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xa001 : c >>> 1
    table[n] = c
  }
  return table
}

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    table[n] = c >>> 0
  }
  return table
}

const CRC8_TABLE = buildCrc8Table()
const CRC16_TABLE = buildCrc16Table()
const CRC32_TABLE = buildCrc32Table()

/** Clamps a [start, end) byte range to the array so a bad range can never read out of bounds. */
function range(bytes: Uint8Array, start: number, end: number): [number, number] {
  const from = Math.max(0, Math.min(bytes.length, Math.trunc(start) || 0))
  const to = Math.max(from, Math.min(bytes.length, Number.isFinite(end) ? Math.trunc(end) : bytes.length))
  return [from, to]
}

/** CRC-8 (poly 0x07, init 0) that guards the two length bytes of a WHOOP 4.0 frame. */
export function crc8(bytes: Uint8Array, start = 0, end = bytes.length): number {
  const [from, to] = range(bytes, start, end)
  let crc = 0
  for (let i = from; i < to; i++) crc = CRC8_TABLE[crc ^ (bytes[i] ?? 0)] ?? 0
  return crc
}

/** CRC-16/MODBUS that guards the first six bytes of a WHOOP 5.0 / MG frame. */
export function crc16Modbus(bytes: Uint8Array, start = 0, end = bytes.length): number {
  const [from, to] = range(bytes, start, end)
  let crc = 0xffff
  for (let i = from; i < to; i++) crc = (crc >>> 8) ^ (CRC16_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0)
  return crc & 0xffff
}

/** CRC-32 (zlib / IEEE 802.3) that guards the inner packet of both generations. Returns an unsigned value. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  const [from, to] = range(bytes, start, end)
  let crc = 0xffffffff
  for (let i = from; i < to; i++) crc = (crc >>> 8) ^ (CRC32_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0)
  return (crc ^ 0xffffffff) >>> 0
}
