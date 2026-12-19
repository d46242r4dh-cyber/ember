/**
 * One short human line for any bytes that went to or came from a band, for the log and the
 * diagnostics screen. Never throws, never prints serial numbers, names or key material.
 */
import { bytesToHex } from './bytes'
import type { WhoopGeneration } from './constants'
import { MetadataType, PacketType } from './constants'
import { splitFrames } from './framing'
import type { Frame } from './framing'
import { parseFrame } from './parse'
import type { BandTime, Parsed, ParseOptions } from './parse'

const GENERATION_LABEL: Readonly<Record<WhoopGeneration, string>> = { whoop4: 'gen4', whoop5: 'gen5' }

function two(value: number): string {
  return String(value).padStart(2, '0')
}

/** HH:MM:SS in UTC, or a note when the band's clock is not set. */
function clock(time: BandTime | undefined): string {
  if (!time) return 'no time'
  if (!time.plausible) return 'clock not set'
  const date = new Date(time.unix * 1000)
  return `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`
}

function directionOf(frame: Frame): string {
  if (frame.direction === 'toBand') return 'to band'
  if (frame.direction === 'fromBand') return 'from band'
  // WHOOP 4.0 frames carry no direction marker: only the host sends COMMAND packets.
  return frame.type === PacketType.COMMAND ? 'to band' : 'from band'
}

function describeParsed(parsed: Parsed): string {
  switch (parsed.kind) {
    case 'command':
      return `${parsed.name} seq ${parsed.seq}`
    case 'response': {
      const parts = [`${parsed.name} reply to seq ${parsed.originSeq}: ${parsed.result}`]
      if (parsed.clock) parts.push(`band clock ${clock(parsed.clock)}`)
      if (parsed.battery?.percent !== undefined) parts.push(`battery ${parsed.battery.percent} %`)
      if (parsed.hello) {
        if (parsed.hello.firmware) parts.push(`firmware ${parsed.hello.firmware}`)
        if (parsed.hello.batteryPercent !== undefined) parts.push(`battery ${parsed.hello.batteryPercent} %`)
        parts.push(`band clock ${clock(parsed.hello.clock)}`)
      }
      if (parsed.version) parts.push(`firmware ${parsed.version.harvard}`)
      if (parsed.dataRange) parts.push(`${parsed.dataRange.pagesBehind} pages waiting`)
      if (parsed.alarm) {
        const wake = parsed.alarm.wakeUnix
        if (wake !== undefined) parts.push(wake === 0 ? 'alarm time 0' : `alarm time ${clock({ unix: wake, unixRaw: wake, subsec: 0, plausible: true })}`)
        else if (parsed.alarm.detail !== undefined) parts.push(`detail ${parsed.alarm.detail}`)
      }
      return parts.join(', ')
    }
    case 'event': {
      const parts = [`event ${parsed.name}`]
      if (parsed.battery?.percent !== undefined) parts.push(`${parsed.battery.percent} %`)
      if (parsed.battery?.millivolts !== undefined) parts.push(`${parsed.battery.millivolts} mV`)
      if (parsed.alarm?.cause) parts.push(`ended by ${parsed.alarm.cause}`)
      parts.push(clock(parsed.time))
      return parts.join(', ')
    }
    case 'metadata':
      if (parsed.meta === 'start') return `HISTORY_START, ${clock(parsed.time)}`
      if (parsed.meta === 'complete') return 'HISTORY_COMPLETE'
      if (parsed.meta === 'end') {
        const warn = parsed.tokenProblem ? ' (token must not be acknowledged)' : ''
        return `HISTORY_END trim page ${parsed.trimPage}, token ${bytesToHex(parsed.token)}${warn}, ${clock(parsed.time)}`
      }
      return `METADATA ${parsed.metaType} (${parsed.problem})`
    case 'realtime': {
      const rr = parsed.rrRaw.length > 0 ? `, rr ${parsed.rrRaw.join(' ')} ms` : ''
      return `LIVE HR ${parsed.hrRaw} bpm${rr}, ${clock(parsed.time)}`
    }
    case 'history': {
      const record = parsed.record
      if (record.unknown) {
        const why = record.why === 'version' ? 'unknown layout' : 'too short'
        return `HISTORY v${record.version}, ${why}, ${record.length} bytes`
      }
      const heart = record.extra.hrRaw !== undefined ? `, HR ${record.extra.hrRaw}` : ''
      return `HISTORY v${record.version} #${record.header.index}${heart}, ${clock(record.header.time)}`
    }
    case 'console':
      return `LOG "${parsed.text.replace(/\s+/g, ' ').trim().slice(0, 60)}"`
    case 'malformed':
      return `${parsed.typeName} malformed: ${parsed.problem}`
    case 'other':
      return `${parsed.typeName} seq ${parsed.seq}`
  }
}

function describeMany(frames: readonly Frame[], options: ParseOptions): string {
  const counts = new Map<string, number>()
  let first: BandTime | undefined
  let last: BandTime | undefined
  for (const frame of frames) {
    const parsed = parseFrame(frame, options)
    let label = parsed.typeName
    let time: BandTime | undefined
    if (parsed.kind === 'history') {
      label = `HISTORY v${parsed.record.version}`
      time = parsed.record.header?.time
    } else if (parsed.kind === 'metadata') {
      label =
        parsed.metaType === MetadataType.HISTORY_START
          ? 'HISTORY_START'
          : parsed.metaType === MetadataType.HISTORY_END
            ? 'HISTORY_END'
            : parsed.metaType === MetadataType.HISTORY_COMPLETE
              ? 'HISTORY_COMPLETE'
              : 'METADATA'
    } else if (parsed.kind === 'realtime') {
      label = 'LIVE HR'
      time = parsed.time
    }
    counts.set(label, (counts.get(label) ?? 0) + 1)
    // Records do not arrive in time order (a version 26 record comes 40 to 45 s after the version
    // 18 records it covers, the owner's log): the span is the earliest to the latest time.
    if (time?.plausible) {
      const at = time.unix + time.subsec / 32768
      if (!first || at < first.unix + first.subsec / 32768) first = time
      if (!last || at > last.unix + last.subsec / 32768) last = time
    }
  }
  const span = first && last ? `, ${clock(first)} to ${clock(last)}` : ''
  const entries = [...counts.entries()]
  const only = entries[0]
  if (entries.length === 1 && only) {
    const noun = only[0].startsWith('HISTORY v') ? 'records' : 'frames'
    return `${only[0]}, ${only[1]} ${noun}${span}`
  }
  return `${frames.length} frames (${entries.map(([label, count]) => `${count} ${label}`).join(', ')})${span}`
}

/**
 * Describes bytes in one line, for example "gen5 to band: GET_CLOCK seq 3" or
 * "gen5 from band: HISTORY v18, 12 records, 14:02:10 to 14:02:21". Accepts one frame or
 * several back to back (a stored chunk). Times are UTC. Never throws: bytes that are not a
 * valid frame of either generation are described as such.
 */
export function describeFrame(bytes: Uint8Array, options: ParseOptions = {}): string {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return 'empty'
    for (const generation of ['whoop5', 'whoop4'] as const) {
      const { frames, problems } = splitFrames(generation, bytes)
      const firstFrame = frames[0]
      if (!firstFrame) continue
      const head = `${GENERATION_LABEL[generation]} ${directionOf(firstFrame)}: `
      const skipped = problems.length > 0 ? ` (+${problems.length} damaged or stray stretches)` : ''
      if (frames.length === 1) return head + describeParsed(parseFrame(firstFrame, options)) + skipped
      return head + describeMany(frames, options) + skipped
    }
    const start = bytes[0] === 0xaa ? 'starts like a frame but fails its checks' : 'no frame start byte'
    return `not a WHOOP frame: ${bytes.length} bytes, ${start}`
  } catch {
    return `undescribable: ${bytes instanceof Uint8Array ? bytes.length : 0} bytes`
  }
}
