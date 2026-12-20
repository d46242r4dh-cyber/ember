import { describe, expect, it } from 'vitest'
import { bytesToHex, hexToBytes } from './bytes'
import {
  ALARM_RECORD_LENGTH,
  CommandRefusedError,
  DO_NOT_SEND,
  SAFE_COMMANDS,
  abortHistory,
  ackHistory,
  armAlarm,
  buildCommand,
  clearAlarm,
  doNotSend,
  endTokenProblem,
  framedBodyProblem,
  getAdvertisingName,
  getBatteryLevel,
  getClock,
  getDataRange,
  hello,
  nextSeq,
  readAlarm,
  reportVersion,
  safeCommand,
  setClock,
  setRealtimeHr,
  startHistory,
  testBuzz,
} from './commands'
import type { BuiltCommand } from './commands'
import { Cmd, PacketType } from './constants'
import type { WhoopGeneration } from './constants'
import { Deframer, decodeFrame } from './framing'
import { parseFrame } from './parse'
import whoop4 from './testdata/whoop4-frames.json'
import whoop5 from './testdata/whoop5-frames.json'
import { parseHex } from './testkit'
import type { FrameVector } from './testkit'

const built5 = new Set((whoop5.built as FrameVector[]).map((v) => v.hex))
const built4 = new Set((whoop4.built as FrameVector[]).map((v) => v.hex))
const quoted4 = new Set((whoop4.permissive as FrameVector[]).map((v) => v.hex))
const GENERATIONS: readonly WhoopGeneration[] = ['whoop5', 'whoop4']
const TOKEN = hexToBytes('41b6010010000000')

/** Asserts the builder output equals a vector that is in the committed files, so the files stay the authority. */
function expectVector(command: BuiltCommand, hex: string, pool: Set<string>): void {
  expect(pool.has(hex), `vector ${hex} is not in testdata`).toBe(true)
  expect(bytesToHex(command.bytes)).toBe(hex)
}

describe('WHOOP 5.0 builders reproduce the research-built frames', () => {
  it('hello is the fixed 16-byte client hello', () => {
    const command = hello('whoop5')
    expectVector(command, 'aa0108000001e67123019101363e5c8d', built5)
    expect(command).toMatchObject({ name: 'GET_HELLO', cmd: 145, seq: 1, effect: 'read' })
  })

  it('history acknowledgement echoes the token unchanged', () => {
    expectVector(ackHistory('whoop5', 0, { token: TOKEN }), 'aa0110000001e0d12300170141b6010010000000667da4fb', built5)
  })

  it('the rest of the safe set', () => {
    expectVector(startHistory('whoop5', 4), 'aa0108000001e67123041600c7c25288', built5)
    expectVector(getDataRange('whoop5', 3), 'aa0108000001e67123032200b5273736', built5)
    expectVector(abortHistory('whoop5', 5), 'aa0108000001e6712305140072caa6bb', built5)
    expectVector(getBatteryLevel('whoop5', 2), 'aa0108000001e67123021a0079f16a20', built5)
    expectVector(setRealtimeHr('whoop5', 7, true), 'aa0108000001e671230703011caaa6ca', built5)
    expectVector(setRealtimeHr('whoop5', 8, false), 'aa0108000001e67123080300b7ddfdb6', built5)
    expectVector(setClock('whoop5', 6, 1780916382000), 'aa0110000001e0d123060a9ea0266a000000000057cbf546', built5)
    expectVector(getClock('whoop5', 9), 'aa0108000001e67123090b00883de67f', built5)
    expectVector(getClock('whoop5', 10, { variant: 'new' }), 'aa0108000001e671230a930155b33fb3', built5)
    expectVector(setClock('whoop5', 11, 1780916382000, { variant: 'new' }), 'aa0110000001e0d1230b92019ea0266a00000000def8a89a', built5)
    // GET_ADVERTISING_NAME (141) left the WHOOP 5.0 allowlist: body 01 is reported to reboot the band.
    expect(() => getAdvertisingName('whoop5', 12)).toThrow(CommandRefusedError)
  })
})

describe('WHOOP 4.0 builders reproduce computed and captured frames', () => {
  it('computed by the research scripts', () => {
    expectVector(hello('whoop4'), 'aa0800a823002300ada86a2d', built4)
    expectVector(setRealtimeHr('whoop4', 0, true), 'aa0800a82300030199bce9cf', built4)
    expectVector(setRealtimeHr('whoop4', 0, false), 'aa0800a8230003000f8ceeb8', built4)
    expectVector(reportVersion('whoop4', 0), 'aa0800a8230007000b4982dc', built4)
    expectVector(setClock('whoop4', 0, 1700000000000), 'aa10005723000a00f153650000000000b9269d7a', built4)
    expectVector(getClock('whoop4', 0), 'aa0800a823000b0007063770', built4)
    // TOGGLE_GENERIC_HR_PROFILE (14) left the allowlist: it changes a stored setting.
    expect(() => buildCommand('whoop4', Cmd.TOGGLE_GENERIC_HR_PROFILE, 0, [0x01])).toThrow(CommandRefusedError)
    expectVector(abortHistory('whoop4', 0), 'aa0800a82300140099086dbd', built4)
    expectVector(startHistory('whoop4', 0), 'aa0800a8230016001b6a5b8f', built4)
    expectVector(ackHistory('whoop4', 0, { token: hexToBytes('c7b6000010000000') }), 'aa10005723001701c7b60000100000009e22aca5', built4)
    expectVector(ackHistory('whoop4', 5, { token: hexToBytes('227300001a000000') }), 'aa10005723051701227300001a00000091f553ee', built4)
    expectVector(getBatteryLevel('whoop4', 0), 'aa0800a823001a001725ee23', built4)
    expectVector(getDataRange('whoop4', 0), 'aa0800a823002200ec997134', built4)
    expectVector(getAdvertisingName('whoop4', 0), 'aa0800a823004c00c5df0fcf', built4)
  })

  it('quoted from captures of a real WHOOP 4.0 in permissively licensed repositories', () => {
    // OpenStrap/research "HCI-snoop verbatim" connect sequence, seq 0, 1, 2 and 4
    const sequence = [hello('whoop4', 0), getAdvertisingName('whoop4', 1), getDataRange('whoop4', 2), startHistory('whoop4', 4)]
    for (const command of sequence) expect(quoted4.has(bytesToHex(command.bytes)), command.name).toBe(true)
    // adidshaft/atria: hello with seq 1, and a SET_CLOCK the band acknowledged with result 1
    expect(quoted4.has(bytesToHex(hello('whoop4', 1).bytes))).toBe(true)
    expectVector(setClock('whoop4', 3, 1790076300000), 'aa10005723030a8c65b26a00000000009e16559c', quoted4)
  })

  it('sets a WHOOP 4.0 clock to the nearest whole second with zeros after it', () => {
    const early = setClock('whoop4', 3, 1790076300400)
    const late = setClock('whoop4', 3, 1790076300600)
    expect(bytesToHex(early.bytes.subarray(7, 16))).toBe('8c65b26a0000000000')
    expect(bytesToHex(late.bytes.subarray(7, 16))).toBe('8d65b26a0000000000')
  })

  it('offers the unpadded WHOOP 4.0 clock frames that newer firmware is reported to need', () => {
    // inner packet: [35][seq][10][u32 seconds][00 00 00 00] = 11 bytes, length field 15, no padding
    const set = setClock('whoop4', 5, 1790076300000, { whoop4Form: 'short' })
    expect(bytesToHex(set.bytes.subarray(0, 3))).toBe('aa0f00')
    expect(bytesToHex(set.bytes.subarray(4, 15))).toBe('23050a8c65b26a00000000')
    expect(set.bytes.length).toBe(19)
    // inner packet: [35][seq][11] = 3 bytes, length field 7
    const get = getClock('whoop4', 6, { whoop4Form: 'short' })
    expect(bytesToHex(get.bytes.subarray(0, 3))).toBe('aa0700')
    expect(bytesToHex(get.bytes.subarray(4, 7))).toBe('23060b')
    expect(get.bytes.length).toBe(11)
    for (const built of [set, get]) {
      const r = decodeFrame('whoop4', built.bytes)
      expect(r.ok && r.frame.cmd).toBe(built.cmd)
    }
    // the option changes nothing on a WHOOP 5.0, whose frames are always padded
    expect(bytesToHex(setClock('whoop5', 5, 1790076300000, { whoop4Form: 'short' }).bytes)).toBe(
      bytesToHex(setClock('whoop5', 5, 1790076300000).bytes),
    )
    expect(bytesToHex(getClock('whoop5', 6, { whoop4Form: 'short' }).bytes)).toBe(bytesToHex(getClock('whoop5', 6).bytes))
    // an empty GET_CLOCK body pads to the same bytes as [00]
    expect(bytesToHex(buildCommand('whoop4', Cmd.GET_CLOCK, 6, []).bytes)).toBe(bytesToHex(getClock('whoop4', 6).bytes))
  })
})

describe('setClock', () => {
  it('sends whole seconds and zeros with opcode 10 on WHOOP 5.0, the shape a real band is shown to take', () => {
    for (const [ms, seconds] of [
      [1780916382000, '9ea0266a'],
      [1780916382499, '9ea0266a'],
      [1780916382500, '9fa0266a'],
    ] as const) {
      const r = decodeFrame('whoop5', setClock('whoop5', 1, ms).bytes)
      expect(r.ok && bytesToHex(r.frame.data)).toBe(`${seconds}0000000000`)
    }
  })

  it('carries sub-seconds in 1/32768 s with the new opcode', () => {
    const half = setClock('whoop5', 1, 1780916382500, { variant: 'new' })
    const r = decodeFrame('whoop5', half.bytes)
    expect(r.ok && bytesToHex(r.frame.data.subarray(0, 7))).toBe('019ea0266a0040')
    const almost = setClock('whoop5', 1, 1780916382999.99, { variant: 'new' })
    const s = decodeFrame('whoop5', almost.bytes)
    // never rolls over to 32768
    expect(s.ok && (s.frame.data[5] ?? 0) | ((s.frame.data[6] ?? 0) << 8)).toBe(32767)
  })

  it('refuses a clock that is not a believable present time', () => {
    for (const bad of [0, 1_000_000_000_000, Number.NaN, Number.POSITIVE_INFINITY, -5, 4_102_444_800_000]) {
      expect(() => setClock('whoop5', 1, bad)).toThrow(CommandRefusedError)
      expect(() => setClock('whoop4', 1, bad)).toThrow(CommandRefusedError)
      expect(() => setClock('whoop5', 1, bad, { variant: 'new' })).toThrow(CommandRefusedError)
    }
  })

  it('has no new-style clock pair on WHOOP 4.0', () => {
    expect(() => setClock('whoop4', 1, 1780916382000, { variant: 'new' })).toThrow(CommandRefusedError)
    expect(() => getClock('whoop4', 1, { variant: 'new' })).toThrow(CommandRefusedError)
  })
})

describe('ackHistory', () => {
  it('copies the 8 token bytes after 01', () => {
    for (const generation of GENERATIONS) {
      const r = decodeFrame(generation, ackHistory(generation, 9, { token: TOKEN }).bytes)
      expect(r.ok && bytesToHex(r.frame.data.subarray(0, 9))).toBe('0141b6010010000000')
    }
  })

  it('accepts the parsed HISTORY_END of the committed vectors and echoes its token', () => {
    const end5 = parseHex('whoop5', (whoop5.ember as FrameVector[]).find((v) => v.name === 'history_end')?.hex ?? '')
    const end4 = parseHex('whoop4', (whoop4.ember as FrameVector[]).find((v) => v.name === 'history_end')?.hex ?? '')
    expect(end5.kind === 'metadata' && end5.meta === 'end').toBe(true)
    expect(end4.kind === 'metadata' && end4.meta === 'end').toBe(true)
    if (end5.kind === 'metadata' && end5.meta === 'end') {
      expect(bytesToHex(ackHistory('whoop5', 0, end5).bytes)).toBe('aa0110000001e0d12300170141b6010010000000667da4fb')
    }
    if (end4.kind === 'metadata' && end4.meta === 'end') {
      expect(bytesToHex(ackHistory('whoop4', 5, end4).bytes)).toBe('aa10005723051701227300001a00000091f553ee')
    }
  })

  it('refuses tokens of the wrong length and the erase / reset / no-page sentinels', () => {
    const bad = ['', '41b60100', '41b601001000000000', 'fefefefefefefefe', 'fdfdfdfdfdfdfdfd', 'ffffffffffffffff', '41b60100fefefefe', 'ffffffff10000000']
    for (const hex of bad) {
      expect(endTokenProblem(hexToBytes(hex)), hex).not.toBeNull()
      for (const generation of GENERATIONS) {
        expect(() => ackHistory(generation, 0, { token: hexToBytes(hex) }), hex).toThrow(CommandRefusedError)
      }
    }
    expect(endTokenProblem(TOKEN)).toBeNull()
    expect(() => buildCommand('whoop5', Cmd.HISTORICAL_DATA_RESULT, 0, hexToBytes('01fefefefefefefefe'))).toThrow(CommandRefusedError)
    // the "failed" form and any other first byte are not offered
    expect(() => buildCommand('whoop5', Cmd.HISTORICAL_DATA_RESULT, 0, [0x00])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.HISTORICAL_DATA_RESULT, 0, hexToBytes('0041b6010010000000'))).toThrow(CommandRefusedError)
  })
})

describe('allowlist', () => {
  it('every allowlisted command round-trips through the deframer and parser', () => {
    const now = 1790000000123
    const all: BuiltCommand[] = []
    for (const generation of GENERATIONS) {
      let seq = 250
      const next = () => (seq = nextSeq(seq))
      all.push(
        hello(generation, next()),
        getClock(generation, next()),
        setClock(generation, next(), now),
        getBatteryLevel(generation, next()),
        getDataRange(generation, next()),
        startHistory(generation, next()),
        ackHistory(generation, next(), { token: TOKEN }),
        abortHistory(generation, next()),
        setRealtimeHr(generation, next(), true),
        setRealtimeHr(generation, next(), false),
      )
    }
    all.push(reportVersion('whoop4', 77), getClock('whoop5', 78, { variant: 'new' }), setClock('whoop5', 79, now, { variant: 'new' }), getAdvertisingName('whoop4', 80))
    all.push(armAlarm('whoop5', 81, 1797773400), readAlarm('whoop5', 82), clearAlarm('whoop5', 83), testBuzz('whoop5', 84))

    // every allowlist entry is exercised for every generation it lists
    const exercised = new Set(all.map((c) => `${c.generation}:${c.cmd}`))
    for (const entry of SAFE_COMMANDS) for (const g of entry.generations) expect(exercised.has(`${g}:${entry.cmd}`), entry.name).toBe(true)

    for (const generation of GENERATIONS) {
      const mine = all.filter((c) => c.generation === generation)
      const deframer = new Deframer(generation)
      const frames = mine.flatMap((c) => {
        // 20-byte pieces, as a band would see them with the default MTU
        const out = []
        for (let at = 0; at < c.bytes.length; at += 20) out.push(...deframer.push(c.bytes.subarray(at, at + 20)).frames)
        return out
      })
      expect(frames).toHaveLength(mine.length)
      frames.forEach((frame, i) => {
        const command = mine[i] as BuiltCommand
        expect(bytesToHex(frame.bytes)).toBe(bytesToHex(command.bytes))
        expect(frame.type).toBe(PacketType.COMMAND)
        expect(frame.seq).toBe(command.seq)
        expect(frame.cmd).toBe(command.cmd)
        expect((frame.bytes.length - (generation === 'whoop5' ? 12 : 8)) % 4).toBe(0)
        if (generation === 'whoop5') expect(frame.direction).toBe('toBand')
        const parsed = parseFrame(frame)
        expect(parsed).toMatchObject({ kind: 'command', cmd: command.cmd, name: command.name, seq: command.seq })
      })
      expect(deframer.stats.resyncs).toBe(0)
    }
  })

  it('sequence numbers wrap from 255 to 0', () => {
    expect(nextSeq(0)).toBe(1)
    expect(nextSeq(254)).toBe(255)
    expect(nextSeq(255)).toBe(0)
    expect(nextSeq(Number.NaN)).toBe(0)
    expect(() => getClock('whoop5', 256)).toThrow(CommandRefusedError)
    expect(() => getClock('whoop5', -1)).toThrow(CommandRefusedError)
    expect(() => getClock('whoop5', 1.5)).toThrow(CommandRefusedError)
  })

  it('refuses every opcode that is not on the allowlist, for both generations', () => {
    for (const generation of GENERATIONS) {
      let refused = 0
      for (let cmd = 0; cmd <= 255; cmd++) {
        const entry = safeCommand(generation, cmd)
        for (const body of [[], [0], [1], [0, 0, 0, 0]]) {
          if (entry && entry.check(Uint8Array.from(body)) === null) continue
          expect(() => buildCommand(generation, cmd, 1, body), `${generation} ${cmd} [${body.join(',')}]`).toThrow(CommandRefusedError)
          refused++
        }
      }
      expect(refused).toBeGreaterThan(950)
    }
  })

  it('refuses every do-not-send command with its reason, whatever the body', () => {
    const dangerous = [
      Cmd.FORCE_TRIM, Cmd.REBOOT_STRAP, Cmd.POWER_CYCLE_STRAP, Cmd.SET_READ_POINTER, Cmd.START_FIRMWARE_LOAD,
      Cmd.LOAD_FIRMWARE_DATA, Cmd.PROCESS_FIRMWARE_IMAGE, Cmd.ENTER_BLE_DFU, Cmd.START_FIRMWARE_LOAD_NEW,
      Cmd.LOAD_FIRMWARE_DATA_NEW, Cmd.PROCESS_FIRMWARE_IMAGE_NEW, Cmd.FORGET_BONDS, Cmd.TOGGLE_PERSISTENT_R20,
      Cmd.TOGGLE_PERSISTENT_R21, Cmd.SET_DEVICE_CONFIG_VALUE, Cmd.LOCK_DEVICE,
    ]
    const listed = new Set(DO_NOT_SEND.map((e) => e.cmd))
    for (const cmd of dangerous) expect(listed.has(cmd), String(cmd)).toBe(true)
    expect(DO_NOT_SEND.some((e) => e.name === 'SHIP_MODE')).toBe(true)
    for (const entry of DO_NOT_SEND) {
      expect(entry.reason.length).toBeGreaterThan(5)
      if (entry.cmd === null) continue
      // An entry names the generations it refuses; absent means both. Only the three WHOOP 5.0
      // alarm opcodes are refused for WHOOP 4.0 alone (the test below holds them to their shapes).
      for (const generation of entry.generations ?? GENERATIONS) {
        expect(doNotSend(generation, entry.cmd), entry.name).toBe(entry)
        expect(safeCommand(generation, entry.cmd), entry.name).toBeUndefined()
        for (const body of [[], [0], [1], [0xfe, 0xfe, 0xfe, 0xfe, 0xfe, 0xfe, 0xfe, 0xfe]]) {
          expect(() => buildCommand(generation, entry.cmd as number, 1, body), entry.name).toThrow(/do-not-send/)
        }
      }
    }
  })

  it('refuses GET_ADVERTISING_NAME on a WHOOP 5.0 and TOGGLE_GENERIC_HR_PROFILE everywhere (PROTOCOL.md 3.2)', () => {
    // brennenawana/openwhoop's WHOOP 5.0 note: body 01 reboots the band, body 00 is refused. Ember does not need the name.
    for (const body of [[0x01], [0x00], []]) {
      expect(() => buildCommand('whoop5', Cmd.GET_ADVERTISING_NAME, 1, body)).toThrow(/do-not-send list: .*reboots the band/)
    }
    expect(safeCommand('whoop5', Cmd.GET_ADVERTISING_NAME)).toBeUndefined()
    expect(() => getAdvertisingName('whoop5', 1)).toThrow(/do-not-send/)
    // A stored setting: the band keeps it across connections.
    for (const generation of GENERATIONS) {
      expect(safeCommand(generation, Cmd.TOGGLE_GENERIC_HR_PROFILE)).toBeUndefined()
      for (const body of [[0x00], [0x01]]) expect(() => buildCommand(generation, Cmd.TOGGLE_GENERIC_HR_PROFILE, 1, body)).toThrow(/do-not-send list: a stored setting/)
    }
    // The WHOOP 4.0 name request (76) stays allowed: it is read-only and seen in a real capture.
    expect(getAdvertisingName('whoop4', 0).cmd).toBe(Cmd.GET_ADVERTISING_NAME_HARVARD)
  })

  it('refuses a safe opcode with a body of the wrong shape', () => {
    expect(() => buildCommand('whoop5', Cmd.TOGGLE_REALTIME_HR, 1, [2])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.SEND_HISTORICAL_DATA, 1, [1])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.SEND_HISTORICAL_DATA, 1, [0, 0, 0, 3])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.SET_CLOCK, 1, [1, 2, 3])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.SET_CLOCK, 1, [0, 0, 0, 0, 0, 0, 0, 0])).toThrow(CommandRefusedError)
    // a plausible time followed by anything but zeros
    expect(() => buildCommand('whoop5', Cmd.SET_CLOCK, 1, [0x9e, 0xa0, 0x26, 0x6a, 0x00, 0x40, 0, 0])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.SET_CLOCK_NEW, 1, [0x01, 0x9e, 0xa0, 0x26, 0x6a, 0x00, 0x80])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.SET_CLOCK_NEW, 1, [0x02, 0x9e, 0xa0, 0x26, 0x6a, 0x00, 0x40])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.GET_HELLO, 1, [0])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop4', Cmd.GET_HELLO, 1, [1])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.GET_HELLO_HARVARD, 1, [0])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.REPORT_VERSION_INFO, 1, [0])).toThrow(CommandRefusedError)
    expect(() => buildCommand('whoop5', Cmd.GET_CLOCK, 1, [0, 256])).toThrow(CommandRefusedError)
    expect(() => buildCommand('sim' as WhoopGeneration, Cmd.GET_CLOCK, 1, [0])).toThrow(CommandRefusedError)
  })

  it('names what each allowed command does to the band', () => {
    const persistent = SAFE_COMMANDS.filter((c) => c.effect === 'persistent').map((c) => c.cmd)
    expect(persistent.sort((a, b) => a - b)).toEqual([Cmd.SET_CLOCK, Cmd.HISTORICAL_DATA_RESULT, Cmd.SET_ALARM_TIME, Cmd.DISABLE_ALARM, Cmd.SET_CLOCK_NEW])
    // The stored settings on the allowlist are the clock and the alarm of a WHOOP 5.0, nothing else.
    expect(SAFE_COMMANDS.filter((c) => c.effect === 'persistent' && c.generations.includes('whoop4')).map((c) => c.cmd).sort((a, b) => a - b)).toEqual([
      Cmd.SET_CLOCK,
      Cmd.HISTORICAL_DATA_RESULT,
    ])
    expect(new Set(SAFE_COMMANDS.map((c) => c.cmd)).size).toBe(SAFE_COMMANDS.length)
    expect(getDataRange('whoop5', 1).reply).toBe('pending-then-response')
  })
})

describe('the WHOOP 5.0 alarm commands (PROTOCOL.md 3.11)', () => {
  // 2026-12-20 06:30 at UTC-7 is 13:30:00Z: 1797773400, little-endian 58 d8 27 6b.
  const WAKE = 1797773400
  // The 120-second buzz (78): what Ember sends first. The 30-second one (1E) is the official app's record.
  const RECORD = '040158d8276b00002f980000000000000000077800'
  const RECORD_30 = '040158d8276b00002f980000000000000000071e00'

  it('builds the four allowed frames byte for byte (vectors computed independently, PROTOCOL.md 3.11)', () => {
    const arm = armAlarm('whoop5', 0x20, WAKE)
    expect(bytesToHex(arm.bytes)).toBe('aa011c000001e381232042040158d8276b00002f980000000000000000077800d08d4c9f')
    expect(bytesToHex(armAlarm('whoop5', 0x20, WAKE, 120).bytes)).toBe(bytesToHex(arm.bytes))
    expect(arm).toMatchObject({ name: 'SET_ALARM_TIME', cmd: 66, seq: 0x20, effect: 'persistent', reply: 'response' })
    // 06:30 in New York on the same day is 11:30:00Z: 1797766200, 38 bc 27 6b.
    expect(bytesToHex(armAlarm('whoop5', 0x20, 1797766200).bytes)).toBe('aa011c000001e381232042040138bc276b00002f980000000000000000077800ba08a318')
    // The 30-second record, byte for byte the frame of PROTOCOL.md 3.11's example.
    expect(bytesToHex(armAlarm('whoop5', 0x20, WAKE, 30).bytes)).toBe('aa011c000001e381232042040158d8276b00002f980000000000000000071e00f141ebac')
    expect(bytesToHex(armAlarm('whoop5', 0x20, 1797766200, 30).bytes)).toBe('aa011c000001e381232042040138bc276b00002f980000000000000000071e009bc4042b')
    const read = readAlarm('whoop5', 0x21)
    expect(bytesToHex(read.bytes)).toBe('aa010c000001e74123214304010000009331e1bf')
    expect(read).toMatchObject({ name: 'GET_ALARM_TIME', cmd: 67, effect: 'read' })
    const clear = clearAlarm('whoop5', 0x22)
    expect(bytesToHex(clear.bytes)).toBe('aa010c000001e7412322450201000000b33d10d7')
    expect(clear).toMatchObject({ name: 'DISABLE_ALARM', cmd: 69, effect: 'persistent' })
    const buzz = testBuzz('whoop5', 0x23)
    expect(bytesToHex(buzz.bytes)).toBe('aa0114000001e1e1232313012f98000000000000000000009744c085')
    expect(buzz).toMatchObject({ name: 'RUN_HAPTIC_PATTERN_MAVERICK', cmd: 19, effect: 'session', reply: 'pending-then-response' })
    // the record is 21 bytes and fills the inner packet exactly: no padding
    const r = decodeFrame('whoop5', arm.bytes)
    expect(r.ok && bytesToHex(r.frame.data)).toBe(RECORD)
    expect(ALARM_RECORD_LENGTH).toBe(21)
    for (const built of [arm, read, clear, buzz]) {
      const d = decodeFrame('whoop5', built.bytes)
      expect(d.ok && framedBodyProblem('whoop5', built.cmd, d.frame.data), built.name).toBeNull()
    }
  })

  it('refuses every alarm and buzz command on a WHOOP 4.0', () => {
    expect(() => armAlarm('whoop4', 1, WAKE)).toThrow(/do-not-send list: stores an alarm/)
    expect(() => clearAlarm('whoop4', 1)).toThrow(/do-not-send list: deletes stored alarms/)
    // on a WHOOP 4.0 opcode 19 is a sensor stream
    expect(() => testBuzz('whoop4', 1)).toThrow(/do-not-send list: on a WHOOP 4.0 opcode 19 is SET_R7_REALTIME_STREAM/)
    expect(() => readAlarm('whoop4', 1)).toThrow(/not on the allowlist/)
    for (const cmd of [Cmd.SET_ALARM_TIME, Cmd.GET_ALARM_TIME, Cmd.DISABLE_ALARM, Cmd.RUN_HAPTIC_PATTERN_MAVERICK]) {
      expect(safeCommand('whoop4', cmd)).toBeUndefined()
      for (const body of [[], [0], [1], [0x01, 0x00], [0x04, 0x01], [0x02, 0x01], hexToBytes(RECORD), hexToBytes('012f98000000000000000000')]) {
        expect(() => buildCommand('whoop4', cmd, 1, body), `${cmd} [${bytesToHex(Uint8Array.from(body))}]`).toThrow(CommandRefusedError)
      }
    }
  })

  it('never sends RUN_ALARM, the WHOOP 4.0 haptics, STOP_HAPTICS, the smart-alarm pattern or SET_FF_VALUE, on either generation', () => {
    const never = [Cmd.RUN_ALARM, Cmd.RUN_HAPTICS_PATTERN, Cmd.STOP_HAPTICS, Cmd.SET_SMART_ALARM_HAPTICS_PATTERN, Cmd.GET_SMART_ALARM_HAPTICS_PATTERN, Cmd.SET_FF_VALUE]
    expect(never).toEqual([68, 79, 122, 73, 74, 120])
    for (const cmd of never) {
      for (const generation of GENERATIONS) {
        expect(doNotSend(generation, cmd), `${generation} ${cmd}`).toBeDefined()
        expect(safeCommand(generation, cmd)).toBeUndefined()
        for (const body of [[], [0], [1], [0x01, 0x01], [0x02, 0x01], [0x02, 0xff], hexToBytes(RECORD), hexToBytes('012f98000000000000000000')]) {
          expect(() => buildCommand(generation, cmd, 1, body)).toThrow(/do-not-send/)
        }
      }
    }
    expect(doNotSend('whoop5', Cmd.RUN_ALARM)?.reason).toMatch(/deletes the stored alarm/)
  })

  it('refuses SET_ALARM_TIME in any shape but the 21-byte slot-1 record with a plausible time', () => {
    const good = hexToBytes(RECORD)
    expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, good)).not.toThrow()
    expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, hexToBytes(RECORD_30))).not.toThrow()
    const variant = (at: number, value: number) => {
      const body = Uint8Array.from(good)
      body[at] = value
      return body
    }
    // another slot (0 is refused by the band and cannot be cancelled; 2 to 6 and all slots are not Ember's)
    for (const slot of [0x00, 0x02, 0x06, 0xff]) expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, variant(1, slot))).toThrow(/revision 4, slot 1/)
    // another revision
    for (const revision of [0x01, 0x03, 0x05]) expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, variant(0, revision))).toThrow(/revision 4, slot 1/)
    // any change to a fixed byte after the time: sub-seconds, the pattern, the loop, repeat, duration, last byte
    for (let at = 6; at < 21; at++) {
      for (const value of [0x00, 0x01, 0x2f, 0x98, 0xff, ...(at === 19 ? [0x1d, 0x1f, 0x3c, 0x77, 0x79] : [0x78, 0x1e])]) {
        if (value === good[at]) continue
        expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, variant(at, value)), `byte ${at} = ${value}`).toThrow(/the wake pattern/)
      }
    }
    // the 20-byte spelling, a longer body, the WHOOP 4.0 record, nothing
    expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, good.subarray(0, 20))).toThrow(/21-byte alarm record/)
    expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, [...good, 0])).toThrow(/21-byte alarm record/)
    expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, hexToBytes('0158d8276b00000000'))).toThrow(/21-byte alarm record/)
    expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, [])).toThrow(CommandRefusedError)
    // a time outside 2023-11-14..2100
    const at = (seconds: number) => {
      const body = Uint8Array.from(good)
      body.set([seconds & 0xff, (seconds >>> 8) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 24) & 0xff], 2)
      return body
    }
    for (const seconds of [0, 1, 1_600_000_000, 1_699_999_999, 4_102_444_800, 0xffffffff]) {
      expect(() => buildCommand('whoop5', Cmd.SET_ALARM_TIME, 1, at(seconds)), String(seconds)).toThrow(/outside 2023-11-14..2100/)
      if (Number.isInteger(seconds) && seconds <= 0xffffffff) expect(() => armAlarm('whoop5', 1, seconds)).toThrow(CommandRefusedError)
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, WAKE + 0.5, -WAKE]) expect(() => armAlarm('whoop5', 1, bad)).toThrow(CommandRefusedError)
    // a buzz of any length but 120 or 30 seconds
    for (const seconds of [0, 1, 29, 31, 60, 119, 121, 255, 0.5, Number.NaN]) expect(() => armAlarm('whoop5', 1, WAKE, seconds), String(seconds)).toThrow(/120 or 30 seconds/)
    expect(bytesToHex(armAlarm('whoop5', 1, 1_700_000_000).bytes)).toHaveLength(72)
  })

  it('refuses GET_ALARM_TIME, DISABLE_ALARM and the buzz in any body but their one exact shape', () => {
    for (const body of [[], [0x00], [0x01], [0x04], [0x04, 0x00], [0x04, 0x02], [0x04, 0xff], [0x03, 0x01], [0x04, 0x01, 0x00]]) {
      expect(() => buildCommand('whoop5', Cmd.GET_ALARM_TIME, 1, body), `67 [${body.join(',')}]`).toThrow(CommandRefusedError)
    }
    // 02 FF (every slot) has no logged reply; 01 leaves the alarm armed on a WHOOP 5.0
    for (const body of [[], [0x00], [0x01], [0x02], [0x02, 0xff], [0x02, 0x00], [0x02, 0x02], [0x01, 0x01], [0x02, 0x01, 0x00]]) {
      expect(() => buildCommand('whoop5', Cmd.DISABLE_ALARM, 1, body), `69 [${body.join(',')}]`).toThrow(CommandRefusedError)
    }
    const buzz = hexToBytes('012f98000000000000000000')
    expect(() => buildCommand('whoop5', Cmd.RUN_HAPTIC_PATTERN_MAVERICK, 1, buzz)).not.toThrow()
    for (let at = 0; at < buzz.length; at++) {
      const body = Uint8Array.from(buzz)
      body[at] = (body[at] ?? 0) === 0x01 ? 0x02 : 0x01
      expect(() => buildCommand('whoop5', Cmd.RUN_HAPTIC_PATTERN_MAVERICK, 1, body), `19 byte ${at}`).toThrow(CommandRefusedError)
    }
    // the repeat-1 and longer spellings, the WHOOP 4.0 pattern body, nothing
    for (const body of [[...buzz, 0x01], [...buzz, 0x00], buzz.subarray(0, 11), [0x01], [0x00], []]) {
      expect(() => buildCommand('whoop5', Cmd.RUN_HAPTIC_PATTERN_MAVERICK, 1, body)).toThrow(CommandRefusedError)
    }
  })

  it('checks a framed body again at the last moment, padding allowed and nothing else', () => {
    expect(framedBodyProblem('whoop5', Cmd.DISABLE_ALARM, hexToBytes('0201000000'))).toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.DISABLE_ALARM, hexToBytes('02ff000000'))).not.toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.DISABLE_ALARM, hexToBytes('00'))).not.toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.GET_ALARM_TIME, hexToBytes('0401000000'))).toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.GET_ALARM_TIME, hexToBytes('0401000001'))).not.toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.SET_ALARM_TIME, hexToBytes(RECORD))).toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.SET_ALARM_TIME, hexToBytes('040058d8276b00002f980000000000000000071e00'))).not.toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.RUN_HAPTIC_PATTERN_MAVERICK, hexToBytes('012f9800000000000000000000'))).toBeNull()
    expect(framedBodyProblem('whoop4', Cmd.RUN_HAPTIC_PATTERN_MAVERICK, hexToBytes('012f9800000000000000000000'))).not.toBeNull()
    expect(framedBodyProblem('whoop5', Cmd.GET_CLOCK, hexToBytes('00'))).toBeNull()
  })
})
