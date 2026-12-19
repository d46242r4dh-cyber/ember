import { clamp } from '../units'
import type { HrMinute } from '../types'
import { isNum } from './stats'

/**
 * Heart-rate zones. Five zones starting at 50/60/70/80/90 % of heart-rate
 * reserve, (HR - resting) / (max - resting): research notes, decision table
 * row 8 (the zone scheme WHOOP publishes; Edwards-style zones on reserve).
 */

/** Resting heart rate assumed before the first measured night (scandolo pipeline.ts, openvitals scores.py). */
export const DEFAULT_RESTING_HR = 60

/** Lower edge of each zone as a share of heart-rate reserve. */
export const ZONE_RESERVE_STARTS = [0.5, 0.6, 0.7, 0.8, 0.9] as const

export interface HeartZone {
  /** 1 to 5. */
  zone: 1 | 2 | 3 | 4 | 5
  name: string
  /** What it feels like, in a few words. */
  feel: string
  /** Lowest heart rate in the zone, bpm (inclusive). */
  minHr: number
  /** Highest heart rate in the zone, bpm (inclusive; the maximum heart rate for zone 5). */
  maxHr: number
  /** Share of heart-rate reserve where the zone starts and ends. */
  fromReserve: number
  toReserve: number
  /** CSS custom property holding the zone's colour. */
  cssVar: `--zone-${1 | 2 | 3 | 4 | 5}`
}

const ZONE_NAMES: readonly { name: string; feel: string }[] = [
  { name: 'Warm-up', feel: 'Very easy, you can talk freely' },
  { name: 'Easy', feel: 'Comfortable, sustainable for hours' },
  { name: 'Steady', feel: 'Breathing harder, short sentences' },
  { name: 'Hard', feel: 'Tough, a few words at a time' },
  { name: 'All-out', feel: 'Maximum effort, minutes at most' },
]

/** Maximum and resting heart rate made safe for the formulas: finite, plausible, and at least 20 bpm apart. */
export function safeHrRange(maxHr: number, restingHr: number = DEFAULT_RESTING_HR): { maxHr: number; restingHr: number } {
  const rest = clamp(isNum(restingHr) ? restingHr : DEFAULT_RESTING_HR, 30, 100)
  const top = clamp(isNum(maxHr) ? maxHr : 180, 100, 230)
  return { maxHr: Math.max(top, rest + 20), restingHr: rest }
}

/** Share of heart-rate reserve a heart rate sits at; below 0 under resting, above 1 over maximum. */
export function reserveFraction(hr: number, restingHr: number, maxHr: number): number {
  const safe = safeHrRange(maxHr, restingHr)
  if (!isNum(hr)) return 0
  return (hr - safe.restingHr) / (safe.maxHr - safe.restingHr)
}

/**
 * The five zones with their bounds in bpm for this person. Resting heart rate
 * defaults to 60 until nights have been measured.
 */
export function heartZones(maxHr: number, restingHr: number = DEFAULT_RESTING_HR): HeartZone[] {
  const safe = safeHrRange(maxHr, restingHr)
  const reserve = safe.maxHr - safe.restingHr
  const edge = (share: number) => Math.round(safe.restingHr + share * reserve)
  return ZONE_RESERVE_STARTS.map((from, i) => {
    const to = ZONE_RESERVE_STARTS[i + 1] ?? 1
    const zone = (i + 1) as HeartZone['zone']
    return {
      zone,
      name: ZONE_NAMES[i]?.name ?? `Zone ${zone}`,
      feel: ZONE_NAMES[i]?.feel ?? '',
      minHr: edge(from),
      maxHr: i === 4 ? Math.round(safe.maxHr) : edge(to) - 1,
      fromReserve: from,
      toReserve: to,
      cssVar: `--zone-${zone}`,
    }
  })
}

/** Zone (1-5) a heart rate falls in, or 0 below zone 1. */
export function zoneOf(hr: number, maxHr: number, restingHr: number = DEFAULT_RESTING_HR): 0 | 1 | 2 | 3 | 4 | 5 {
  const x = reserveFraction(hr, restingHr, maxHr)
  if (x >= 0.9) return 5
  if (x >= 0.8) return 4
  if (x >= 0.7) return 3
  if (x >= 0.6) return 2
  if (x >= 0.5) return 1
  return 0
}

export interface ZoneTime {
  /** Minutes in zones 1 to 5, in that order. */
  zones: [number, number, number, number, number]
  /** Minutes with a heart rate below zone 1. */
  below: number
  /** Minutes with a heart rate at all. */
  total: number
}

/**
 * Minutes spent in each zone. Each stored minute counts for its on-wrist
 * seconds at its mean heart rate; what is lost against per-second data is the
 * spread inside a minute (a 20-second surge is averaged into its minute).
 */
export function timeInZones(minutes: readonly HrMinute[], maxHr: number, restingHr: number = DEFAULT_RESTING_HR): ZoneTime {
  const out: ZoneTime = { zones: [0, 0, 0, 0, 0], below: 0, total: 0 }
  for (const m of minutes) {
    if (!isNum(m.hr) || !isNum(m.n) || m.n <= 0 || m.hr <= 0) continue
    const min = Math.min(m.n, 60) / 60
    const z = zoneOf(m.hr, maxHr, restingHr)
    out.total += min
    if (z === 0) out.below += min
    else out.zones[z - 1] = (out.zones[z - 1] ?? 0) + min
  }
  return out
}
