/**
 * Strength maths. Everything here is pure: weights are kg, days are local
 * 'YYYY-MM-DD', and the current time or day always comes in as a parameter.
 */
import { addDays, isISODate, weekStart } from '@/lib/dates'
import type { ExerciseDef, GolfTransport, ISODate, SetEntry, Sex, UnitSystem, Workout, WorkoutExercise } from '@/lib/types'
import { clamp, kgToLb, lbToKg, round, weightUnit, weightValue } from '@/lib/units'
import { canonicalEquipment, MUSCLE_GROUPS, muscleGroupsOf, type MuscleGroup } from './muscles'

/** Weights closer than this (kg) are the same weight; absorbs lb <-> kg rounding. */
const WEIGHT_EPS = 0.005

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** "Assisted" as a word of a name or an id ("Assisted Pull-Up Machine", "ember_assisted_dip_machine"). */
const ASSISTED = /(^|[^a-z])assisted([^a-z]|$)/i

/**
 * True for assisted machines and band-assisted moves, where the load logged is
 * help: more of it makes the set easier. Their load says nothing about
 * strength, so no load record, best or estimate is read from it.
 */
export function isAssisted(exercise: { name?: string; exerciseId?: string }): boolean {
  return ASSISTED.test(exercise.name ?? '') || ASSISTED.test(exercise.exerciseId ?? '')
}

/** A completed set that is not a warm-up, with at least one rep and a sane load. */
function isWorkSet(set: SetEntry): boolean {
  return Boolean(set) && set.done === true && !set.warmup && finite(set.reps) && set.reps >= 1 && finite(set.weightKg) && set.weightKg >= 0
}

// ---------------------------------------------------------------- one-rep max

/** Highest rep count for which a one-rep max is estimated. */
export const MAX_REPS_FOR_1RM = 12

/**
 * Estimated one-rep max in kg, or null when no honest estimate exists.
 *
 * Formula: Epley (1985), 1RM = w x (1 + reps / 30), for 2 to 12 reps. One rep
 * returns the weight itself: it is a measured max, and Epley would inflate it
 * by 3.3%. Above 12 reps the result is null because rep-to-max equations were
 * validated on low-rep sets and drift badly as reps rise (LeSuer et al. 1997,
 * J Strength Cond Res 11(4):211-213, and Reynolds et al. 2006, J Strength Cond
 * Res 20(3):584-592, both found accuracy falls off beyond about 10 reps); a
 * 20-rep set says more about endurance than about maximal strength.
 * Non-positive or non-finite input is null. Fractional reps are rounded down.
 */
export function estimate1RM(weightKg: number, reps: number): number | null {
  if (!finite(weightKg) || !finite(reps) || weightKg <= 0) return null
  const r = Math.floor(reps)
  if (r < 1 || r > MAX_REPS_FOR_1RM) return null
  if (r === 1) return weightKg
  return weightKg * (1 + r / 30)
}

// ---------------------------------------------------------------- volume

/** Load x reps of one set in kg; 0 for warm-ups, unfinished sets and bodyweight (0 kg) sets. */
export function setVolumeKg(set: SetEntry): number {
  return isWorkSet(set) ? set.weightKg * Math.floor(set.reps) : 0
}

/** Total volume of an exercise's completed working sets, kg. */
export function exerciseVolumeKg(exercise: Pick<WorkoutExercise, 'sets'>): number {
  let sum = 0
  for (const set of exercise.sets ?? []) sum += setVolumeKg(set)
  return round(sum, 2)
}

/** Total volume of a workout's completed working sets, kg. */
export function workoutVolumeKg(workout: Pick<Workout, 'exercises'>): number {
  let sum = 0
  for (const exercise of workout.exercises ?? []) for (const set of exercise.sets ?? []) sum += setVolumeKg(set)
  return round(sum, 2)
}

export interface BestSet {
  set: SetEntry
  /** Estimated one-rep max of that set; null for bodyweight sets and sets above 12 reps. */
  e1rmKg: number | null
}

/**
 * The strongest completed working set: highest estimated 1RM, the heavier set
 * on a tie. Sets without an estimate (bodyweight, or more than 12 reps) rank
 * below any set with one, and among themselves by weight, then reps.
 */
export function bestSet(sets: readonly SetEntry[]): BestSet | null {
  let best: BestSet | null = null
  for (const set of sets ?? []) {
    if (!isWorkSet(set)) continue
    const candidate: BestSet = { set, e1rmKg: estimate1RM(set.weightKg, set.reps) }
    if (!best || isBetterSet(candidate, best)) best = candidate
  }
  return best
}

function isBetterSet(a: BestSet, b: BestSet): boolean {
  if (a.e1rmKg !== null && b.e1rmKg !== null) {
    if (Math.abs(a.e1rmKg - b.e1rmKg) > WEIGHT_EPS) return a.e1rmKg > b.e1rmKg
    return a.set.weightKg > b.set.weightKg + WEIGHT_EPS
  }
  if (a.e1rmKg !== null || b.e1rmKg !== null) return a.e1rmKg !== null
  if (Math.abs(a.set.weightKg - b.set.weightKg) > WEIGHT_EPS) return a.set.weightKg > b.set.weightKg
  return a.set.reps > b.set.reps
}

// ---------------------------------------------------------------- records

export type RecordKind = 'weight' | 'e1rm' | 'reps' | 'volume'

export interface PersonalRecord {
  kind: RecordKind
  /** kg for 'weight', 'e1rm' and 'volume'; a rep count for 'reps'. */
  value: number
  /** The mark it beat, in the same unit; null when there was nothing to beat. */
  previous: number | null
  /** The set that did it ('weight', 'e1rm' and 'reps'). */
  weightKg?: number
  reps?: number
  setId?: string
}

export interface ExerciseRecords {
  exerciseId: string
  name: string
  /** True when the exercise has no earlier completed sets, so every record is a first mark rather than an improvement. */
  firstTime: boolean
  records: PersonalRecord[]
}

/** Completed working sets per exercise id; an exercise listed twice in a workout is merged. */
function workSetsByExercise(workout: Workout): Map<string, { name: string; sets: SetEntry[] }> {
  const map = new Map<string, { name: string; sets: SetEntry[] }>()
  for (const exercise of workout.exercises ?? []) {
    const sets = (exercise.sets ?? []).filter(isWorkSet)
    const entry = map.get(exercise.exerciseId)
    if (entry) entry.sets.push(...sets)
    else map.set(exercise.exerciseId, { name: exercise.name, sets })
  }
  return map
}

/**
 * Records set in `workout`, per exercise; exercises without a record are left
 * out. History is every other workout that started before this one. Only
 * completed sets that are not warm-ups count.
 *
 * - 'weight': the heaviest load ever lifted for the exercise.
 * - 'e1rm': the best estimated one-rep max (see estimate1RM).
 * - 'reps': more reps than ever done at that weight or heavier. A weight never
 *   reached before is a 'weight' record instead; bodyweight sets count from the first time.
 * - 'volume': the most load x reps for the exercise in one session.
 * On assisted exercises (see isAssisted) only 'reps' records count, and they
 * are held against sets done with the same help or less (less help is harder).
 */
export function findRecords(history: readonly Workout[], workout: Workout): ExerciseRecords[] {
  const earlier = (history ?? []).filter((w) => w.id !== workout.id && finite(w.startedAt) && w.startedAt < workout.startedAt)
  const out: ExerciseRecords[] = []
  for (const [exerciseId, current] of workSetsByExercise(workout)) {
    if (current.sets.length === 0) continue
    const past: SetEntry[] = []
    let pastVolume = 0
    for (const w of earlier) {
      const entry = workSetsByExercise(w).get(exerciseId)
      if (!entry || entry.sets.length === 0) continue
      past.push(...entry.sets)
      pastVolume = Math.max(pastVolume, entry.sets.reduce((sum, s) => sum + setVolumeKg(s), 0))
    }
    const firstTime = past.length === 0
    const records: PersonalRecord[] = []
    const assisted = isAssisted({ name: current.name, exerciseId })

    const heaviest = current.sets.reduce((a, b) => (b.weightKg > a.weightKg ? b : a))
    const pastHeaviest = past.reduce((max, s) => Math.max(max, s.weightKg), 0)
    if (!assisted && heaviest.weightKg > 0 && heaviest.weightKg > pastHeaviest + WEIGHT_EPS) {
      records.push({ kind: 'weight', value: heaviest.weightKg, previous: pastHeaviest > 0 ? pastHeaviest : null, weightKg: heaviest.weightKg, reps: heaviest.reps, setId: heaviest.id })
    }

    const top = bestSet(current.sets)
    const pastTop = bestSet(past)
    if (!assisted && top && top.e1rmKg !== null) {
      const previous = pastTop?.e1rmKg ?? null
      if (previous === null || top.e1rmKg > previous + WEIGHT_EPS) {
        records.push({ kind: 'e1rm', value: round(top.e1rmKg, 2), previous: previous === null ? null : round(previous, 2), weightKg: top.set.weightKg, reps: top.set.reps, setId: top.set.id })
      }
    }

    // How hard a load is: on an assisted machine the load is help, so less of it is the harder set.
    const hardness = (kg: number) => (assisted ? -kg : kg)
    current.sets.forEach((set, i) => {
      // Skip a set that another set of this workout matches or beats on both weight and reps (the first of two equal sets stays).
      const outdone = current.sets.some((o, j) => {
        if (j === i || hardness(o.weightKg) < hardness(set.weightKg) - WEIGHT_EPS || o.reps < set.reps) return false
        return hardness(o.weightKg) > hardness(set.weightKg) + WEIGHT_EPS || o.reps > set.reps || j < i
      })
      if (outdone) return
      const rivals = past.filter((s) => hardness(s.weightKg) >= hardness(set.weightKg) - WEIGHT_EPS)
      if (rivals.length === 0) {
        // A weight never reached before is the 'weight' record; only bodyweight sets start a rep record from nothing.
        if (set.weightKg <= WEIGHT_EPS) records.push({ kind: 'reps', value: set.reps, previous: null, weightKg: set.weightKg, reps: set.reps, setId: set.id })
        return
      }
      const previous = rivals.reduce((max, s) => Math.max(max, s.reps), 0)
      if (set.reps > previous) records.push({ kind: 'reps', value: set.reps, previous, weightKg: set.weightKg, reps: set.reps, setId: set.id })
    })

    const volume = current.sets.reduce((sum, s) => sum + setVolumeKg(s), 0)
    if (!assisted && volume > 0 && volume > pastVolume + WEIGHT_EPS) {
      records.push({ kind: 'volume', value: round(volume, 2), previous: pastVolume > 0 ? round(pastVolume, 2) : null })
    }

    if (records.length > 0) out.push({ exerciseId, name: current.name, firstTime, records })
  }
  return out
}

// ---------------------------------------------------------------- history

export interface LastPerformance {
  workoutId: string
  date: ISODate
  startedAt: number
  /** Completed sets in the order they were done, warm-ups included (flagged). */
  sets: SetEntry[]
}

/**
 * What was done the last time: the completed sets of the most recent workout
 * that started before `beforeMs` and has at least one completed set of the
 * exercise. Null when there is none.
 */
export function lastPerformance(history: readonly Workout[], exerciseId: string, beforeMs: number): LastPerformance | null {
  let best: LastPerformance | null = null
  for (const workout of history ?? []) {
    if (!finite(workout.startedAt) || !(workout.startedAt < beforeMs)) continue
    if (best && workout.startedAt <= best.startedAt) continue
    const sets: SetEntry[] = []
    for (const exercise of workout.exercises ?? []) {
      if (exercise.exerciseId !== exerciseId) continue
      for (const set of exercise.sets ?? []) if (set?.done) sets.push(set)
    }
    if (sets.length > 0) best = { workoutId: workout.id, date: workout.date, startedAt: workout.startedAt, sets }
  }
  return best
}

// ---------------------------------------------------------------- progression

export interface SuggestOptions {
  units: UnitSystem
  /** Catalogue equipment of the exercise; dumbbells progress in half steps. */
  equipment?: string
  /** Target rep range, low to high. Defaults to 8-12. */
  repRange?: [number, number]
  /** 'isolation' marks a small single-joint lift, which also progresses in half steps. */
  mechanic?: string
}

export interface NextSetSuggestion {
  weightKg: number
  reps: number
  /** One sentence for the person, in their units. */
  reason: string
}

export const DEFAULT_REP_RANGE: readonly [number, number] = [8, 12]

function cleanRepRange(range: readonly [number, number] | undefined): [number, number] {
  const lo = Math.round(range?.[0] ?? NaN)
  const hi = Math.round(range?.[1] ?? NaN)
  if (!finite(lo) || !finite(hi) || lo < 1 || hi < lo || hi > 100) return [DEFAULT_REP_RANGE[0], DEFAULT_REP_RANGE[1]]
  return [lo, hi]
}

/** "62.5 kg" / "140 lb", without locale formatting so the text is stable. */
function plainWeight(kg: number, units: UnitSystem): string {
  return `${weightValue(kg, units, 2)} ${weightUnit(units)}`
}

/**
 * The smallest step the next working weight goes up by, in the person's own
 * units: 2.5 kg, or 5 lb for imperial (one small plate on each side of a bar).
 * Dumbbells and isolation lifts move half of that, because the same step is a
 * much larger share of the load.
 */
export function progressionStep(options: Pick<SuggestOptions, 'units' | 'equipment' | 'mechanic'>): { value: number; unit: 'kg' | 'lb'; kg: number } {
  const half = canonicalEquipment(options.equipment) === 'dumbbell' || options.mechanic === 'isolation'
  if (options.units === 'imperial') {
    const value = half ? 2.5 : 5
    return { value, unit: 'lb', kg: lbToKg(value) }
  }
  const value = half ? 1.25 : 2.5
  return { value, unit: 'kg', kg: value }
}

/**
 * Today's working sets by double progression: first add reps at a fixed
 * weight until every set reaches the top of the rep range, then add the
 * smallest increment and start again from the bottom of the range.
 *
 * `lastSets` are the sets from the previous session (see lastPerformance);
 * only completed working sets count. The working weight is the weight most of
 * those sets used (the heavier one on a tie). Returns null when there is
 * nothing to go on. Bodyweight sets (0 kg) only ever progress in reps.
 */
export function suggestNext(lastSets: readonly SetEntry[], options: SuggestOptions): NextSetSuggestion | null {
  const work = (lastSets ?? []).filter(isWorkSet)
  if (work.length === 0) return null
  const [lo, hi] = cleanRepRange(options.repRange)
  const units: UnitSystem = options.units === 'imperial' ? 'imperial' : 'metric'

  const counts = new Map<number, number>()
  for (const set of work) {
    const key = round(set.weightKg, 2)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  let commonKey = 0
  let most = 0
  for (const [key, n] of counts) {
    if (n > most || (n === most && key > commonKey)) {
      commonKey = key
      most = n
    }
  }
  const atWeight = work.filter((s) => round(s.weightKg, 2) === commonKey)
  // The weight as it was logged, not the rounded key, so 135 lb stays exactly 135 lb.
  const weightKg = atWeight[0]?.weightKg ?? commonKey
  const reps = atWeight.map((s) => Math.floor(s.reps))
  const fewest = Math.min(...reps)
  const repsText = reps.join(', ')

  if (weightKg <= WEIGHT_EPS) {
    const target = clamp(fewest + 1, 1, 100)
    return { weightKg: 0, reps: target, reason: `Last time: ${repsText} reps with bodyweight. Aim for ${target}${fewest >= hi ? ', or add load' : ''}.` }
  }

  if (fewest >= hi) {
    const step = progressionStep({ ...options, units })
    const next = units === 'imperial' ? lbToKg(round(kgToLb(weightKg), 2) + step.value) : weightKg + step.value
    return {
      weightKg: round(next, 3),
      reps: lo,
      reason: `Every set reached ${hi} reps at ${plainWeight(weightKg, units)} last time. Add ${step.value} ${step.unit} and aim for ${lo}.`,
    }
  }

  const target = clamp(fewest + 1, 1, hi)
  return {
    weightKg,
    reps: target,
    reason: `Last time: ${repsText} reps at ${plainWeight(weightKg, units)}. Keep the weight and aim for ${target} on every set.`,
  }
}

// ---------------------------------------------------------------- plates

/** Olympic bar, kg. */
export const BAR_KG = 20
/** Olympic bar in a lb gym: 45 lb, as kg. */
export const BAR_LB_KG = lbToKg(45)
/** Standard kg plates, heaviest first. */
export const PLATES_KG: readonly number[] = [25, 20, 15, 10, 5, 2.5, 1.25]
/** Standard lb plates (45, 35, 25, 10, 5, 2.5 lb) expressed in kg, heaviest first. */
export const PLATES_LB_KG: readonly number[] = [45, 35, 25, 10, 5, 2.5].map(lbToKg)

/** The usual bar and plate sizes for a unit system, all in kg. */
export function standardPlates(units: UnitSystem): { barKg: number; platesKg: number[] } {
  return units === 'imperial' ? { barKg: BAR_LB_KG, platesKg: [...PLATES_LB_KG] } : { barKg: BAR_KG, platesKg: [...PLATES_KG] }
}

export interface PlateBreakdown {
  /** Plates for one side of the bar, heaviest first, kg. */
  perSideKg: number[]
  /** What the bar weighs loaded like that: the target, or the closest weight that can be loaded. */
  totalKg: number
  /** True when totalKg is the target (within 10 g). */
  exact: boolean
  /** totalKg - targetKg. */
  deltaKg: number
}

/** Heaviest load per side the plate search considers, kg. */
const MAX_PER_SIDE_KG = 500

/**
 * Plates to put on each side of a bar to reach a target weight, using as few
 * plates as possible and assuming any number of each size. When the target
 * cannot be made exactly, the result is the closest loadable weight (the
 * lighter one on a tie). A target at or below the bar gives an empty bar.
 *
 * Found by exact search over achievable per-side loads in whole grams (coin
 * change), so it is also right for plate sets where "largest first" fails.
 */
export function plateBreakdown(targetKg: number, barKg: number, platesKg: readonly number[]): PlateBreakdown {
  const bar = finite(barKg) && barKg > 0 ? barKg : 0
  const target = finite(targetKg) && targetKg > 0 ? targetKg : 0
  const plates = [...new Set((platesKg ?? []).filter((p) => finite(p) && p >= 0.001))].sort((a, b) => b - a)
  const result = (perSideKg: number[]): PlateBreakdown => {
    const totalKg = round(bar + 2 * perSideKg.reduce((sum, p) => sum + p, 0), 3)
    const deltaKg = round(totalKg - target, 3)
    return { perSideKg, totalKg, exact: Math.abs(deltaKg) < 0.01, deltaKg }
  }
  const goal = Math.round(clamp((target - bar) / 2, 0, MAX_PER_SIDE_KG) * 1000)
  if (goal <= 0 || plates.length === 0) return result([])

  const sizes = plates.map((p) => Math.round(p * 1000))
  const smallest = Math.min(...sizes)
  // The closest loadable weight above the goal is never more than one smallest plate above it.
  const top = goal + smallest
  const count = new Int32Array(top + 1).fill(-1)
  const choice = new Int8Array(top + 1).fill(-1)
  count[0] = 0
  for (let s = 1; s <= top; s++) {
    for (let i = 0; i < sizes.length && i < 127; i++) {
      const rest = s - (sizes[i] ?? 0)
      if (rest < 0) continue
      const before = count[rest] ?? -1
      if (before < 0) continue
      const current = count[s] ?? -1
      if (current < 0 || before + 1 < current) {
        count[s] = before + 1
        choice[s] = i
      }
    }
  }
  let below = goal
  while (below > 0 && (count[below] ?? -1) < 0) below--
  let above = goal
  while (above <= top && (count[above] ?? -1) < 0) above++
  const chosen = above <= top && above - goal < goal - below ? above : below

  const perSide: number[] = []
  for (let s = chosen; s > 0; ) {
    const i = choice[s] ?? -1
    const size = sizes[i]
    const plate = plates[i]
    if (i < 0 || size === undefined || plate === undefined) break
    perSide.push(plate)
    s -= size
  }
  return result(perSide.sort((a, b) => b - a))
}

// ---------------------------------------------------------------- warm-up

export interface WarmupSet {
  weightKg: number
  reps: number
  /** Share of the working weight, whole percent. */
  percent: number
}

/**
 * Two to four ramp-up sets before a working weight: the empty bar for 10 when
 * there is one, then about 50%, 70% and 85% of the working weight for fewer
 * and fewer reps. This is the conventional coaching ramp (enough practice to
 * groove the lift without tiring before the work sets), not a formula with
 * trial evidence behind the exact numbers.
 *
 * Weights are rounded to `stepKg` (2.5 kg by default; pass the kg value of 5 lb
 * in a lb gym), never below the bar, and steps that land on the same weight or
 * within one step of the working weight are dropped. A working weight barely
 * above the bar gets two sets with the empty bar. Returns [] when the working
 * weight is at or below the bar, or too light to ramp up to. Pass barKg 0 for
 * dumbbells and machines.
 */
export function warmupSets(workKg: number, barKg: number, stepKg = 2.5): WarmupSet[] {
  if (!finite(workKg) || workKg <= 0) return []
  const bar = finite(barKg) && barKg > 0 ? barKg : 0
  const step = finite(stepKg) && stepKg > 0 ? stepKg : 2.5
  if (workKg <= bar + step / 2) return []
  const plan = bar > 0
    ? [{ share: 0, reps: 10 }, { share: 0.5, reps: 5 }, { share: 0.7, reps: 3 }, { share: 0.85, reps: 2 }]
    : [{ share: 0.5, reps: 8 }, { share: 0.7, reps: 4 }, { share: 0.85, reps: 2 }]
  const out: WarmupSet[] = []
  for (const { share, reps } of plan) {
    const weightKg = share === 0 ? bar : round(Math.max(bar, Math.round((share * workKg) / step) * step), 4)
    if (weightKg <= 0 || weightKg > workKg - step + 1e-9) continue
    if (out.some((s) => Math.abs(s.weightKg - weightKg) < 1e-6)) continue
    out.push({ weightKg, reps, percent: Math.round((weightKg / workKg) * 100) })
  }
  if (out.length >= 2) return out
  const only = out[0]
  if (bar > 0 && only) return [only, { ...only, reps: 5 }]
  return []
}

// ---------------------------------------------------------------- energy

/**
 * MET values from the 2011 Compendium of Physical Activities (Ainsworth et al.,
 * Med Sci Sports Exerc 43(8):1575-1581):
 * 02054 "resistance (weight) training, multiple exercises, 8-15 repetitions at varied resistance" = 3.5,
 * 02050 "resistance (weight lifting - free weight, nautilus or universal-type), power lifting or body building, vigorous effort" = 6.0.
 */
export const MET_RESISTANCE_MODERATE = 3.5
export const MET_RESISTANCE_VIGOROUS = 6.0
/**
 * Bounds for the final figure, as MET. 2.0 is slow walking, the least a
 * session on the gym floor could be; 8.0 is the Compendium's vigorous circuit
 * training with minimal rest (02040), a ceiling for lifting with rests.
 */
const MET_FLOOR = 2.0
const MET_CEILING = 8.0
const KJ_PER_KCAL = 4.184

/**
 * Ice hockey (the owner plays on ice, not on the street or the field), from
 * the 2024 Adult Compendium of Physical Activities (Herrmann et al., J Sport
 * Health Sci 13(1):6-12; pacompendium.com, Sports):
 * 15362 "Hockey, ice, competitive" = 10.0, used for a game,
 * 15360 "Hockey, ice, general" = 8.0, used for a practice.
 */
export const MET_ICE_HOCKEY_GAME = 10.0
export const MET_ICE_HOCKEY_PRACTICE = 8.0

export type HockeySession = 'game' | 'practice'

/** Catalogue ids of Ember's two ice hockey entries (scripts/build-exercises.mjs). */
export const ICE_HOCKEY_IDS: Readonly<Record<HockeySession, string>> = {
  game: 'ember_ice_hockey_game',
  practice: 'ember_ice_hockey_practice',
}

/** 'game' or 'practice' for one of the ice hockey entries, null for any other exercise. */
export function hockeySessionOf(exerciseId: string | undefined): HockeySession | null {
  if (exerciseId === ICE_HOCKEY_IDS.game) return 'game'
  if (exerciseId === ICE_HOCKEY_IDS.practice) return 'practice'
  return null
}

/**
 * Bounds for a hockey session, as multiples of its own MET. The floor, half,
 * is where the heart-rate blend bottoms out anyway (it is the mean of the MET
 * figure and a positive heart-rate figure), so it only guards odd inputs. The
 * ceiling, a quarter above, lets a fast game that the heart rate shows reach
 * 12.5 MET and a hard practice 10 MET, the game's own value; beyond that a
 * loose strap or a wrong age would be doing the talking, since a game is
 * mostly shifts of under a minute with longer rests on the bench.
 */
const HOCKEY_FLOOR = 0.5
const HOCKEY_CEILING = 1.25

/**
 * Golf, from the 2024 Adult Compendium of Physical Activities (as above):
 * 15255 "Golf, general" = 4.5, for a round when it is not known how it was
 * played (one added from the exercise list, or logged before Ember asked).
 */
export const MET_GOLF = 4.5

/**
 * By how the round was played, as the quick log asks, from the same
 * Compendium: 15265 walking and carrying clubs = 4.3, 15285 walking and
 * pulling clubs (a push or pull cart) = 4.5, 15290 using a power cart = 3.5.
 */
export const GOLF_TRANSPORT_MET: Readonly<Record<GolfTransport, number>> = { carried: 4.3, pushed: 4.5, cart: 3.5 }

export type { GolfTransport }

/** True for one of the three ways a round can be played. */
export function isGolfTransport(value: unknown): value is GolfTransport {
  return value === 'carried' || value === 'pushed' || value === 'cart'
}

/** The MET value for a round played that way; MET_GOLF when it is not known. */
export function golfMet(transport: GolfTransport | null | undefined): number {
  return isGolfTransport(transport) ? GOLF_TRANSPORT_MET[transport] : MET_GOLF
}

export type GolfHoles = 9 | 18

/** Catalogue ids of Ember's two golf entries (scripts/build-exercises.mjs). */
export const GOLF_IDS: Readonly<Record<GolfHoles, string>> = {
  9: 'ember_golf_9_holes',
  18: 'ember_golf_18_holes',
}

/** 9 or 18 for one of the golf entries, null for any other exercise. */
export function golfHolesOf(exerciseId: string | undefined): GolfHoles | null {
  if (exerciseId === GOLF_IDS[9]) return 9
  if (exerciseId === GOLF_IDS[18]) return 18
  return null
}

/**
 * Bounds for a round, as multiples of its MET value (golfMet). The floor is
 * half of it (2.25 MET for 4.5, 1.75 for a cart) and the ceiling half as much
 * again (6.75 MET for 4.5, 6.45 for a bag carried), which leaves room for a
 * hilly course walked with the bag on the back while keeping a loose strap
 * from doing the talking.
 */
const GOLF_FLOOR = 0.5
const GOLF_CEILING = 1.5

export interface WorkoutKcalInput {
  durationMin: number
  bodyWeightKg: number
  /** Average heart rate over the session, bpm. */
  avgHr?: number
  sex?: Sex
  ageYears?: number
  /** 'vigorous' uses 6.0 MET instead of 3.5. Defaults to moderate, the cautious choice. */
  effort?: 'moderate' | 'vigorous'
}

/**
 * Energy cost per minute from heart rate, kcal/min, by Keytel et al. 2005
 * ("Prediction of energy expenditure from heart rate monitoring during
 * submaximal exercise", J Sports Sci 23(3):289-297), the equation without
 * measured VO2max. The paper gives kJ/min:
 *
 *   men:   -55.0969 + 0.6309 x HR + 0.1988 x kg + 0.2017 x age
 *   women: -20.4022 + 0.4472 x HR - 0.1263 x kg + 0.0740 x age
 *
 * and 1 kcal = 4.184 kJ. Check: a 30-year-old 80 kg man at 140 bpm gives
 * -55.0969 + 88.326 + 15.904 + 6.051 = 55.184 kJ/min = 13.19 kcal/min.
 * The equation was fitted on running and cycling; lifting raises heart rate
 * more than oxygen use, so on its own it overstates a gym session, which is
 * why estimateWorkoutKcal averages it with the MET figure.
 */
export function keytelKcalPerMin(avgHr: number, bodyWeightKg: number, ageYears: number, sex: Sex): number {
  const kj = sex === 'male'
    ? -55.0969 + 0.6309 * avgHr + 0.1988 * bodyWeightKg + 0.2017 * ageYears
    : -20.4022 + 0.4472 * avgHr - 0.1263 * bodyWeightKg + 0.074 * ageYears
  return kj / KJ_PER_KCAL
}

/**
 * Estimated energy burned in a resistance-training session, whole kcal
 * (gross: it includes what the body would have burned at rest).
 *
 * Base: kcal = MET x kg x hours with 3.5 MET (6.0 when effort is 'vigorous').
 * When an average heart rate between 90 and 220 bpm, the sex and an age of
 * 15-90 are all known, the Keytel heart-rate equation is computed too and the
 * result is the mean of the two. The result is clamped to 2-8 MET for the
 * person's weight and the session's length.
 *
 * Inputs are clamped: body weight to 30-300 kg, duration to 6 hours. Returns 0
 * when the duration or the body weight is missing or not positive.
 */
export function estimateWorkoutKcal(input: WorkoutKcalInput): number {
  const met = input.effort === 'vigorous' ? MET_RESISTANCE_VIGOROUS : MET_RESISTANCE_MODERATE
  return blendedKcal(input, met, MET_FLOOR, MET_CEILING)
}

export interface HockeyKcalInput extends Omit<WorkoutKcalInput, 'effort'> {
  session: HockeySession
}

/**
 * Estimated energy burned in an ice hockey game or practice, whole kcal
 * (gross, like estimateWorkoutKcal, and worked out the same way).
 *
 * Base: kcal = MET x kg x hours with 10.0 MET for a game and 8.0 for a
 * practice (MET_ICE_HOCKEY_GAME, MET_ICE_HOCKEY_PRACTICE). With an average
 * heart rate of 90-220 bpm, the sex and an age of 15-90, the result is the
 * mean of that and the Keytel heart-rate figure. It is then kept between half
 * the session's MET and a quarter above it (5-12.5 MET for a game, 4-10 MET
 * for a practice; HOCKEY_FLOOR says why). Example: an 80 kg man of 30
 * who averaged 140 bpm over a 60-minute game: (800 + 13.19 x 60) / 2 = 796 kcal.
 *
 * Inputs are clamped as in estimateWorkoutKcal; returns 0 without a positive
 * duration and body weight.
 */
export function estimateHockeyKcal(input: HockeyKcalInput): number {
  const met = input.session === 'game' ? MET_ICE_HOCKEY_GAME : MET_ICE_HOCKEY_PRACTICE
  return blendedKcal(input, met, HOCKEY_FLOOR * met, HOCKEY_CEILING * met)
}

export interface GolfKcalInput extends Omit<WorkoutKcalInput, 'effort'> {
  /** How the round was played; MET_GOLF when absent. */
  transport?: GolfTransport | null
}

/**
 * Estimated energy burned in a round of golf, whole kcal (gross, like
 * estimateWorkoutKcal, and worked out the same way): the MET value for how it
 * was played (golfMet) x kg x hours, averaged with the Keytel heart-rate
 * figure when the average heart rate, the sex and the age allow, and kept
 * between GOLF_FLOOR and GOLF_CEILING times that value. Example: an 80 kg man
 * of 30 who averaged 100 bpm over a 4-hour round pushing a cart:
 * (4.5 x 80 x 4 + 7.16 x 240) / 2 = 1579 kcal; in a golf cart without the
 * band, 3.5 x 80 x 4 = 1120 kcal.
 */
export function estimateGolfKcal(input: GolfKcalInput): number {
  const met = golfMet(input.transport)
  return blendedKcal(input, met, GOLF_FLOOR * met, GOLF_CEILING * met)
}

/** The shared sum: MET x kg x hours, averaged with Keytel when heart rate, sex and age allow, clamped to [floorMet, ceilingMet]. */
function blendedKcal(input: Omit<WorkoutKcalInput, 'effort'>, met: number, floorMet: number, ceilingMet: number): number {
  const { durationMin, bodyWeightKg, avgHr, sex, ageYears } = input
  if (!finite(durationMin) || durationMin <= 0 || !finite(bodyWeightKg) || bodyWeightKg <= 0) return 0
  const minutes = Math.min(durationMin, 360)
  const kg = clamp(bodyWeightKg, 30, 300)
  const perMetKcal = kg * (minutes / 60)
  let kcal = met * perMetKcal
  if (finite(avgHr) && avgHr >= 90 && avgHr <= 220 && (sex === 'male' || sex === 'female') && finite(ageYears) && ageYears >= 15 && ageYears <= 90) {
    const byHeartRate = keytelKcalPerMin(avgHr, kg, ageYears, sex) * minutes
    if (finite(byHeartRate) && byHeartRate > 0) kcal = (kcal + byHeartRate) / 2
  }
  const result = Math.round(clamp(kcal, floorMet * perMetKcal, ceilingMet * perMetKcal))
  return finite(result) ? result : 0
}

// ---------------------------------------------------------------- weekly summary

export interface WeekTraining {
  /** Monday of the week. */
  weekStart: ISODate
  /** Workouts dated in the week. */
  sessions: number
  /** Load x reps over completed working sets, kg. */
  volumeKg: number
  /** Completed working sets. */
  sets: number
  /** Completed working sets per muscle group trained directly (primary muscles only). */
  setsByGroup: Record<MuscleGroup, number>
}

function emptyGroups(): Record<MuscleGroup, number> {
  const groups = {} as Record<MuscleGroup, number>
  for (const g of MUSCLE_GROUPS) groups[g] = 0
  return groups
}

/** A completed, non-warm-up set of any kind: reps, or time or distance for cardio. */
function isCountedSet(set: SetEntry): boolean {
  if (!set || set.done !== true || set.warmup) return false
  return (finite(set.reps) && set.reps >= 1) || (finite(set.durationSec) && set.durationSec > 0) || (finite(set.distanceM) && set.distanceM > 0)
}

/**
 * Training per week for the last `weeks` weeks, oldest first, the last entry
 * being the week that contains `today`. Weeks start on Monday and a workout
 * belongs to the week of its `date`.
 *
 * A set counts once for each muscle group among the exercise's primary
 * muscles (a deadlift set counts for glutes, hamstrings and quads); secondary
 * muscles are not counted. Pass the catalogue so cardio machines are filed
 * under 'full_body' instead of under the leg muscle the catalogue lists for them;
 * without it the muscles saved with the workout decide.
 */
export function weeklyTraining(workouts: readonly Workout[], weeks: number, today: ISODate, catalog?: readonly ExerciseDef[]): WeekTraining[] {
  if (!isISODate(today)) return []
  const n = finite(weeks) ? clamp(Math.floor(weeks), 1, 520) : 1
  const current = weekStart(today)
  const out: WeekTraining[] = []
  const byWeek = new Map<ISODate, WeekTraining>()
  for (let i = n - 1; i >= 0; i--) {
    const week: WeekTraining = { weekStart: addDays(current, -7 * i), sessions: 0, volumeKg: 0, sets: 0, setsByGroup: emptyGroups() }
    out.push(week)
    byWeek.set(week.weekStart, week)
  }
  const defs = new Map<string, ExerciseDef>()
  for (const def of catalog ?? []) defs.set(def.id, def)

  for (const workout of workouts ?? []) {
    if (!isISODate(workout.date)) continue
    const week = byWeek.get(weekStart(workout.date))
    if (!week) continue
    week.sessions += 1
    for (const exercise of workout.exercises ?? []) {
      const groups = muscleGroupsOf(defs.get(exercise.exerciseId) ?? exercise)
      for (const set of exercise.sets ?? []) {
        if (!isCountedSet(set)) continue
        week.sets += 1
        week.volumeKg += setVolumeKg(set)
        for (const g of groups) week.setsByGroup[g] += 1
      }
    }
  }
  for (const week of out) week.volumeKg = round(week.volumeKg, 2)
  return out
}
