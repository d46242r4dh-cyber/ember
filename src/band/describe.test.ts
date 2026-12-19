import { describe, expect, it } from 'vitest'
import { concatBytes, hexToBytes } from './bytes'
import { ackHistory, getClock, hello, setClock, startHistory } from './commands'
import { describeFrame } from './describe'
import { wrapInner } from './framing'
import whoop4 from './testdata/whoop4-frames.json'
import whoop5 from './testdata/whoop5-frames.json'
import { randomBytes, randomInt, seededRandom } from './testkit'
import type { FrameVector } from './testkit'

const ember5 = whoop5.ember as FrameVector[]
const ember4 = whoop4.ember as FrameVector[]
const hex5 = (name: string) => hexToBytes(ember5.find((v) => v.name === name)?.hex ?? '')
const hex4 = (name: string) => hexToBytes(ember4.find((v) => v.name === name)?.hex ?? '')

describe('describeFrame', () => {
  it('describes commands with generation, direction, name and sequence', () => {
    expect(describeFrame(getClock('whoop5', 3).bytes)).toBe('gen5 to band: GET_CLOCK seq 3')
    expect(describeFrame(hello('whoop5').bytes)).toBe('gen5 to band: GET_HELLO seq 1')
    expect(describeFrame(startHistory('whoop4', 4).bytes)).toBe('gen4 to band: SEND_HISTORICAL_DATA seq 4')
    expect(describeFrame(setClock('whoop4', 9, 1790000000000).bytes)).toBe('gen4 to band: SET_CLOCK seq 9')
    expect(describeFrame(ackHistory('whoop5', 0, { token: hexToBytes('41b6010010000000') }).bytes)).toBe(
      'gen5 to band: HISTORICAL_DATA_RESULT seq 0',
    )
  })

  it('describes what the band sends', () => {
    expect(describeFrame(hex5('r18_worn'))).toBe('gen5 from band: HISTORY v18 #1000, HR 61, 14:13:20')
    expect(describeFrame(hex5('realtime'))).toBe('gen5 from band: LIVE HR 98 bpm, rr 603 587 ms, 14:13:26')
    expect(describeFrame(hex5('history_end'))).toBe(
      'gen5 from band: HISTORY_END trim page 112193, token 41b6010010000000, 14:13:28',
    )
    expect(describeFrame(hex5('history_start'))).toBe('gen5 from band: HISTORY_START, 14:13:28')
    expect(describeFrame(hex5('history_complete'))).toBe('gen5 from band: HISTORY_COMPLETE')
    expect(describeFrame(hex5('event_battery'))).toBe('gen5 from band: event BATTERY_LEVEL, 87.3 %, 4012 mV, 14:13:27')
    expect(describeFrame(hex5('event_wrist_off'))).toBe('gen5 from band: event WRIST_OFF, 14:13:27')
    expect(describeFrame(hex5('reply_battery'))).toBe('gen5 from band: GET_BATTERY_LEVEL reply to seq 2: success, battery 47 %')
    expect(describeFrame(hex5('reply_data_range'))).toBe('gen5 from band: GET_DATA_RANGE reply to seq 4: success, 494 pages waiting')
    expect(describeFrame(hex5('reply_data_range_pending'))).toBe('gen5 from band: GET_DATA_RANGE reply to seq 4: pending')
    expect(describeFrame(hex5('reply_unsupported'))).toBe('gen5 from band: REPORT_VERSION_INFO reply to seq 3: unsupported')
    expect(describeFrame(hex5('reply_clock_11_lost'))).toBe('gen5 from band: GET_CLOCK reply to seq 9: success, band clock clock not set')
    expect(describeFrame(hex5('history_v24_unknown'))).toBe('gen5 from band: HISTORY v24, unknown layout, 112 bytes')
    expect(describeFrame(hex5('console'))).toBe('gen5 from band: LOG "146552119: BLE_CMD: Command Send Historical Data"')
    expect(describeFrame(hex4('v24_summary'))).toBe('gen4 from band: HISTORY v24 #636811, HR 62, 14:13:20')
    expect(describeFrame(hex4('reply_version'))).toBe('gen4 from band: REPORT_VERSION_INFO reply to seq 10: success, firmware 41.16.6.0')
    expect(describeFrame(hex4('history_end'))).toBe('gen4 from band: HISTORY_END trim page 29474, token 227300001a000000, 14:13:26')
  })

  it('warns when an end-of-batch token must not be acknowledged', () => {
    expect(describeFrame(hex5('history_end_erase_token'))).toContain('must not be acknowledged')
  })

  it('never prints the serial number or the key material of a hello reply', () => {
    const line = describeFrame(hex5('reply_hello'))
    expect(line).toBe('gen5 from band: GET_HELLO reply to seq 1: success, firmware 50.42.1.0, battery 87.3 %, band clock 14:13:30')
    expect(line).not.toContain('5AG')
    expect(describeFrame(hex4('reply_hello'))).not.toContain('4CTEST')
    expect(describeFrame(hex5('reply_advertising_name'))).not.toContain('5AG')
  })

  it('summarises several frames back to back', () => {
    // twelve consecutive seconds of the same record
    const inner = hex5('r18_worn').slice(8, -4)
    const records = Array.from({ length: 12 }, (_unused, i) => {
      const copy = inner.slice()
      new DataView(copy.buffer).setUint32(7, 1790000000 + i, true)
      return wrapInner('whoop5', copy, { direction: 'fromBand' })
    })
    expect(describeFrame(concatBytes(...records))).toBe('gen5 from band: HISTORY v18, 12 records, 14:13:20 to 14:13:31')
    const batch = concatBytes(hex5('history_start'), hex5('r18_worn'), hex5('r26_optical_burst'), hex5('history_end'))
    expect(describeFrame(batch)).toBe(
      'gen5 from band: 4 frames (1 HISTORY_START, 1 HISTORY v18, 1 HISTORY v26, 1 HISTORY_END), 14:13:20 to 14:13:24',
    )
    const damaged = concatBytes(hex5('r18_worn'), hexToBytes('0102'), hex5('r18_worn'))
    expect(describeFrame(damaged)).toBe('gen5 from band: HISTORY v18, 2 records, 14:13:20 to 14:13:20 (+1 damaged or stray stretches)')
  })

  it('spans the earliest to the latest time when records do not arrive in time order', () => {
    // A version 26 record comes 40 to 45 s after the records it covers (PROTOCOL.md 5.3): the last record is not the newest.
    const inner = hex5('r18_worn').slice(8, -4)
    const at = (unix: number) => {
      const copy = inner.slice()
      new DataView(copy.buffer).setUint32(7, unix, true)
      return wrapInner('whoop5', copy, { direction: 'fromBand' })
    }
    expect(describeFrame(concatBytes(at(1790000010), at(1790000011), at(1790000000)))).toBe('gen5 from band: HISTORY v18, 3 records, 14:13:20 to 14:13:31')
  })

  it('says so when the bytes are not a frame', () => {
    expect(describeFrame(new Uint8Array(0))).toBe('empty')
    expect(describeFrame(hexToBytes('0102030405'))).toBe('not a WHOOP frame: 5 bytes, no frame start byte')
    expect(describeFrame(hexToBytes('aa0108000001e67123019101363e5c8e'))).toBe(
      'not a WHOOP frame: 16 bytes, starts like a frame but fails its checks',
    )
    expect(describeFrame(null as unknown as Uint8Array)).toBe('empty')
  })

  it('never throws on random bytes, truncated frames or frames with random bodies', () => {
    const random = seededRandom(424242)
    const real = [...ember5, ...ember4].map((v) => hexToBytes(v.hex))
    for (let i = 0; i < 3000; i++) {
      const pick = real[randomInt(random, 0, real.length - 1)] ?? new Uint8Array(0)
      const bytes =
        i % 3 === 0 ? randomBytes(random, randomInt(random, 0, 200)) : i % 3 === 1 ? pick.subarray(0, randomInt(random, 0, pick.length)) : pick.slice()
      if (i % 3 === 2 && bytes.length > 0) bytes[randomInt(random, 0, bytes.length - 1)] = randomInt(random, 0, 255)
      const line = describeFrame(bytes)
      expect(typeof line).toBe('string')
      expect(line.length).toBeGreaterThan(0)
      expect(line.length).toBeLessThan(260)
    }
  })

  it('describes every committed vector in one line', () => {
    for (const bytes of [...ember5, ...ember4].map((v) => hexToBytes(v.hex))) {
      const line = describeFrame(bytes)
      expect(line).toMatch(/^gen[45] (to|from) band: /)
      expect(line).not.toContain('\n')
    }
  })
})
