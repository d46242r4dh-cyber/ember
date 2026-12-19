/**
 * What the person types and reads in the workout logger, and what is stored.
 * Everything is stored metric (kg, metres, seconds); these helpers convert at
 * the edge, clamp to sane ranges and never return NaN or Infinity.
 */
import type { SetEntry, UnitSystem } from '@/lib/types'
import { clamp, formatNumber, KG_PER_LB, round, weightUnit } from '@/lib/units'

/** Heaviest load a set can carry, kg. Well above any lift on record; it only stops typos such as "1000000". */
export const MAX_LOAD_KG = 1000
export const MAX_REPS = 999
/** Longest single timed set: 24 hours. */
export const MAX_DURATION_SEC = 86_400
/** Longest single distance: 1,000 km. */
export const MAX_DISTANCE_M = 1_000_000

const M_PER_KM = 1000
/** International mile, exact. */
const M_PER_MI = 1609.344

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** Decimal places a load is typed and shown with: 1.25 kg plates need two, pounds need one. */
export function loadDecimals(units: UnitSystem): number {
  return units === 'imperial' ? 1 : 2
}

/** A stored load as the number for a weight field in the person's units; null (an empty field) for no load. */
export function loadToField(kg: number, units: UnitSystem): number | null {
  if (!finite(kg) || kg <= 0) return null
  return round(units === 'imperial' ? kg / KG_PER_LB : kg, loadDecimals(units))
}

/**
 * A typed load as kg for storage, rounded to the gram so that a value typed in
 * pounds reads back as the same number (135 lb -> 61.235 kg -> 135 lb).
 * Empty, negative and non-finite input is 0; the result never exceeds MAX_LOAD_KG.
 */
export function fieldToLoadKg(value: number | null, units: UnitSystem): number {
  if (!finite(value) || value <= 0) return 0
  return round(clamp(units === 'imperial' ? value * KG_PER_LB : value, 0, MAX_LOAD_KG), 3)
}

/** Whole reps from a typed value, 0 to MAX_REPS. */
export function fieldToReps(value: number | null): number {
  if (!finite(value) || value <= 0) return 0
  return clamp(Math.floor(value), 0, MAX_REPS)
}

/** Seconds as minutes for a field (one decimal); null for none. */
export function durationToField(sec: number | undefined): number | null {
  if (!finite(sec) || sec <= 0) return null
  return round(sec / 60, 1)
}

/** Typed minutes as whole seconds, 0 to MAX_DURATION_SEC. */
export function fieldToDurationSec(minutes: number | null): number {
  if (!finite(minutes) || minutes <= 0) return 0
  return clamp(Math.round(minutes * 60), 0, MAX_DURATION_SEC)
}

export function distanceUnit(units: UnitSystem): 'km' | 'mi' {
  return units === 'imperial' ? 'mi' : 'km'
}

/** Metres as km or miles for a field (two decimals); null for none. */
export function distanceToField(m: number | undefined, units: UnitSystem): number | null {
  if (!finite(m) || m <= 0) return null
  return round(m / (units === 'imperial' ? M_PER_MI : M_PER_KM), 2)
}

/** Typed km or miles as whole metres, 0 to MAX_DISTANCE_M. */
export function fieldToDistanceM(value: number | null, units: UnitSystem): number {
  if (!finite(value) || value <= 0) return 0
  return clamp(Math.round(value * (units === 'imperial' ? M_PER_MI : M_PER_KM)), 0, MAX_DISTANCE_M)
}

/** A rate of perceived exertion snapped to the 1-10 scale in half steps; undefined when it is not one. */
export function cleanRpe(value: number | null | undefined): number | undefined {
  if (!finite(value) || value < 1 || value > 10) return undefined
  return Math.round(value * 2) / 2
}

/** "62.5 kg" / "135 lb": a load in the person's units. */
export function formatLoad(kg: number, units: UnitSystem): string {
  const digits = loadDecimals(units)
  const value = finite(kg) && kg > 0 ? round(units === 'imperial' ? kg / KG_PER_LB : kg, digits) : 0
  return `${formatNumber(value, digits)} ${weightUnit(units)}`
}

/** Volume (load x reps) as a whole number in the person's units, without the unit: "12,400". */
export function volumeValue(volumeKg: number, units: UnitSystem): number {
  if (!finite(volumeKg) || volumeKg <= 0) return 0
  return Math.round(units === 'imperial' ? volumeKg / KG_PER_LB : volumeKg)
}

/** "12,400 kg" / "27,340 lb" */
export function formatVolumeLoad(volumeKg: number, units: UnitSystem): string {
  return `${formatNumber(volumeValue(volumeKg, units))} ${weightUnit(units)}`
}

/** "25 min" / "25 min, 4.2 km" for a timed set or a total. */
export function formatTimed(durationSec: number | undefined, distanceM: number | undefined, units: UnitSystem): string {
  const minutes = durationToField(durationSec)
  const distance = distanceToField(distanceM, units)
  const parts: string[] = []
  if (minutes !== null) parts.push(`${formatNumber(minutes, 1)} min`)
  if (distance !== null) parts.push(`${formatNumber(distance, 2)} ${distanceUnit(units)}`)
  return parts.join(', ')
}

/** One set in words: "60 kg × 10", "12 reps" for bodyweight, "25 min, 4.2 km" for timed work. */
export function formatSet(set: SetEntry, units: UnitSystem): string {
  if (set.durationSec !== undefined || (set.distanceM ?? 0) > 0) return formatTimed(set.durationSec, set.distanceM, units)
  const reps = finite(set.reps) ? Math.max(0, Math.floor(set.reps)) : 0
  if (!finite(set.weightKg) || set.weightKg <= 0) return `${reps} ${reps === 1 ? 'rep' : 'reps'}`
  return `${formatLoad(set.weightKg, units)} × ${reps}`
}

/**
 * Several sets on one line, as short as the data allows:
 * "3 × 10 at 60 kg" when they match, "10, 9, 8 at 60 kg" when only the reps
 * differ, otherwise each set in turn. Bodyweight sets read "3 × 12" or
 * "12, 10, 8 reps"; timed sets are added up ("25 min, 4.2 km").
 * Warm-ups are left out unless there is nothing else. Empty input is ''.
 */
export function summarizeSets(sets: readonly SetEntry[], units: UnitSystem): string {
  const all = sets ?? []
  const work = all.filter((set) => !set.warmup)
  const list = work.length > 0 ? work : all
  if (list.length === 0) return ''
  const timed = list.filter((set) => set.durationSec !== undefined || (set.distanceM ?? 0) > 0)
  if (timed.length === list.length) {
    const seconds = timed.reduce((sum, set) => sum + (finite(set.durationSec) ? Math.max(0, set.durationSec) : 0), 0)
    const metres = timed.reduce((sum, set) => sum + (finite(set.distanceM) ? Math.max(0, set.distanceM) : 0), 0)
    return formatTimed(seconds, metres, units)
  }
  const first = list[0] as SetEntry
  const key = (set: SetEntry) => (finite(set.weightKg) && set.weightKg > 0 ? round(set.weightKg, 2) : 0)
  const sameWeight = list.every((set) => set.durationSec === undefined && key(set) === key(first))
  if (!sameWeight) return list.map((set) => formatSet(set, units)).join(', ')
  const reps = list.map((set) => (finite(set.reps) ? Math.max(0, Math.floor(set.reps)) : 0))
  const sameReps = reps.every((r) => r === reps[0])
  const bodyweight = key(first) === 0
  if (sameReps && list.length > 1) {
    return bodyweight ? `${list.length} × ${reps[0]}` : `${list.length} × ${reps[0]} at ${formatLoad(first.weightKg, units)}`
  }
  if (list.length === 1) return formatSet(first, units)
  return bodyweight ? `${reps.join(', ')} reps` : `${reps.join(', ')} at ${formatLoad(first.weightKg, units)}`
}

/**
 * The part of a typed change that differs from what the fields already show.
 * A field that was only focused and left reports its rounded value again;
 * storing that would nudge a load kept in kilograms by a few grams each time
 * it is viewed in pounds. Keys whose shown value is unchanged are dropped.
 */
export function changedFields(set: SetEntry, patch: Partial<Omit<SetEntry, 'id'>>, units: UnitSystem): Partial<Omit<SetEntry, 'id'>> {
  const out: Partial<Omit<SetEntry, 'id'>> = { ...patch }
  if ('weightKg' in out && loadToField(out.weightKg ?? 0, units) === loadToField(set.weightKg, units)) delete out.weightKg
  if ('reps' in out && fieldToReps(out.reps ?? 0) === fieldToReps(set.reps)) delete out.reps
  if ('durationSec' in out && durationToField(out.durationSec) === durationToField(set.durationSec)) delete out.durationSec
  if ('distanceM' in out && distanceToField(out.distanceM, units) === distanceToField(set.distanceM, units)) delete out.distanceM
  if ('rpe' in out && out.rpe === set.rpe) delete out.rpe
  if ('warmup' in out && Boolean(out.warmup) === Boolean(set.warmup)) delete out.warmup
  if ('done' in out && out.done === set.done) delete out.done
  return out
}
