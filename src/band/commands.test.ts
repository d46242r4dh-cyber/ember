import { describe, expect, it } from 'vitest'
import { bytesToHex, hexToBytes } from './bytes'
import {
  CommandRefusedError,
  DO_NOT_SEND,
  SAFE_COMMANDS,
  abortHistory,
  ackHistory,
  buildCommand,
  endTokenProblem,
  getAdvertisingName,
  getBatteryLevel,
  getClock,
  getDataRange,
  hello,
  nextSeq,
  reportVersion,
  safeCommand,
  setClock,
  setRealtimeHr,
  startHistory,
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
      for (const generation of GENERATIONS) {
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
    expect(persistent.sort((a, b) => a - b)).toEqual([Cmd.SET_CLOCK, Cmd.HISTORICAL_DATA_RESULT, Cmd.SET_CLOCK_NEW])
    expect(new Set(SAFE_COMMANDS.map((c) => c.cmd)).size).toBe(SAFE_COMMANDS.length)
    expect(getDataRange('whoop5', 1).reply).toBe('pending-then-response')
  })
})
