/**
 * Domain model. Everything is stored in metric units (kg, cm, g, ml, kcal)
 * and local calendar days ('YYYY-MM-DD'); conversion happens at the edges.
 */

export type ISODate = string
export type Sex = 'male' | 'female'
export type UnitSystem = 'imperial' | 'metric'
export type ActivityLevel = 'sedentary' | 'light' | 'moderate' | 'active' | 'very_active'
export type GoalType = 'lose' | 'maintain' | 'gain'

export interface MacroGrams {
  proteinG: number
  carbsG: number
  fatG: number
}

export interface Profile {
  id: 'me'
  name?: string
  sex: Sex
  birthYear: number
  heightCm: number
  /** Body weight when the profile was created; later weights live in `weights`. */
  startWeightKg: number
  activity: ActivityLevel
  units: UnitSystem
  goal: GoalType
  targetWeightKg?: number
  /** Desired rate of change in kg per week, always >= 0. 0 when maintaining. */
  weeklyRateKg: number
  /** Manual daily calorie target. When unset the target is calculated. */
  calorieTargetOverride?: number
  /** Manual macro targets. When unset they are calculated from the calorie target. */
  macroOverride?: MacroGrams
  /** Known maximum heart rate; when unset it is estimated from age. */
  maxHrOverride?: number
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------- food

export type MealSlot = 'breakfast' | 'lunch' | 'dinner' | 'snack'

export interface Nutrients {
  kcal: number
  proteinG: number
  carbsG: number
  fatG: number
  fiberG?: number
  sugarG?: number
  satFatG?: number
  sodiumMg?: number
  alcoholG?: number
}

export type FoodSource = 'ai-photo' | 'ai-text' | 'label' | 'barcode' | 'search' | 'manual' | 'saved'

export interface FoodItem {
  id: string
  name: string
  brand?: string
  /** Amount as the person thinks of it: 1.5 (cups), 2 (slices), 180 (g). */
  quantity: number
  unit: string
  /** Mass of the whole logged amount, when known or estimated. */
  grams?: number
  /** Nutrients for the whole logged amount (not per 100 g). */
  nutrients: Nutrients
  /** Reference values per 100 g, when known; lets the amount be rescaled exactly. */
  per100g?: Nutrients
  /** 0..1, how sure the estimate is (AI sources only). */
  confidence?: number
  source: FoodSource
  barcode?: string
}

export interface MealEntry {
  id: string
  /** Local day this meal counts toward. */
  date: ISODate
  /** When it was eaten, epoch ms. */
  time: number
  slot: MealSlot
  title: string
  items: FoodItem[]
  /** Sum of the items, stored so day totals don't need to re-add items. */
  totals: Nutrients
  photoId?: string
  note?: string
  /** Set when an AI produced the estimate. */
  ai?: { provider: string; model: string; assumptions?: string[] }
  createdAt: number
  updatedAt: number
}

/** A meal or food the person logs repeatedly. */
export interface SavedFood {
  id: string
  name: string
  items: FoodItem[]
  totals: Nutrients
  photoId?: string
  favorite: boolean
  uses: number
  lastUsed: number
  createdAt: number
}

export interface WaterEntry {
  id: string
  date: ISODate
  time: number
  ml: number
}

// ---------------------------------------------------------------- training

export interface ExerciseDef {
  id: string
  name: string
  /** 'machine', 'cable', 'barbell', 'dumbbell', 'body only', 'kettlebell', 'bands', 'other'… */
  equipment?: string
  primaryMuscles: string[]
  secondaryMuscles?: string[]
  /** 'strength' | 'cardio' | 'stretching' | 'plyometrics' | … */
  category?: string
  aliases?: string[]
  /** 'beginner' | 'intermediate' | 'expert' */
  level?: string
  /** 'compound' | 'isolation' */
  mechanic?: string
  /** 'push' | 'pull' | 'static' */
  force?: string
  /** Step-by-step instructions, one string per step. */
  instructions?: string[]
  /** Image URLs or paths showing the movement. */
  images?: string[]
  /** True for exercises the person created (stored in the database, not the built-in list). */
  custom?: boolean
  photoId?: string
}

export interface SetEntry {
  id: string
  reps: number
  /** Load in kg. 0 for bodyweight. */
  weightKg: number
  /** Rate of perceived exertion, 1-10. */
  rpe?: number
  warmup?: boolean
  done: boolean
  /** For timed or cardio work. */
  durationSec?: number
  distanceM?: number
}

export interface WorkoutExercise {
  id: string
  exerciseId: string
  /** Copied from the definition so history survives renames. */
  name: string
  equipment?: string
  primaryMuscles?: string[]
  sets: SetEntry[]
  note?: string
  photoId?: string
}

/** How a round of golf was played: walking with the bag carried, walking with a push cart, or riding a golf cart. */
export type GolfTransport = 'carried' | 'pushed' | 'cart'

export interface Workout {
  id: string
  date: ISODate
  startedAt: number
  endedAt?: number
  title: string
  exercises: WorkoutExercise[]
  note?: string
  /** Estimated energy burned, kcal. */
  kcal?: number
  avgHr?: number
  maxHr?: number
  /** A round of golf logged from the Train tab: how it was played, which sets its energy (estimateGolfKcal). Absent on rounds logged before Ember asked. */
  golfTransport?: GolfTransport
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------- body

export interface WeightEntry {
  id: string
  date: ISODate
  time: number
  kg: number
  bodyFatPct?: number
  note?: string
}

// ---------------------------------------------------------------- band / health

export type BandGeneration = 'whoop4' | 'whoop5' | 'hrs' | 'sim' | 'unknown'

export interface BandDevice {
  id: string
  name: string
  generation: BandGeneration
  firmware?: string
  batteryPct?: number
  lastSeenAt?: number
  lastSyncAt?: number
  /** Timestamp (unix seconds) of the newest history record stored from this device. */
  lastRecordTs?: number
}

/** One second of decoded band history. Kept only in memory and in compact minute rows. */
export interface BandSample {
  /** Unix seconds. */
  ts: number
  /** Beats per minute; 0 means the band was off the wrist. */
  hr: number
  /** Beat-to-beat intervals in ms that ended in this second. */
  rr: number[]
  /** Gravity/acceleration vector in g, when the record carries one. */
  accel?: [number, number, number]
  /** The band's running step count at this second, 0..65535 (it wraps); absent off the wrist and where the band sends none. */
  stepCount?: number
}

/** Per-minute roll-up of band samples; the unit of long-term storage. */
export interface HrMinute {
  /** Start of the minute, epoch ms. Primary key. */
  t: number
  /** Mean heart rate over on-wrist seconds; 0 when the band was off-wrist all minute. */
  hr: number
  hrMin: number
  hrMax: number
  /** Number of on-wrist seconds that contributed. */
  n: number
  /** Number of clean RR intervals in the minute. */
  rrN: number
  /** Sum of squared successive RR differences (ms²) and their count, so RMSSD can be pooled. */
  rrSsd: number
  rrSsdN: number
  /** Mean RR (ms) of clean beats. */
  rrMean: number
  /** Movement index: mean change of the gravity vector between seconds, in milli-g. -1 when unknown. */
  motion: number
  /** Steps the band counted in this minute; absent when it sent no step count. */
  steps?: number
  src: 'history' | 'live'
}

export interface SleepSession {
  id: string
  /** Local day of waking. */
  date: ISODate
  start: number
  end: number
  inBedMin: number
  asleepMin: number
  /** asleep / in bed, 0..1 */
  efficiency: number
  awakenings: number
  /** Lowest sustained heart rate during the sleep, bpm. */
  restingHr?: number
  /** RMSSD in ms. */
  hrvMs?: number
  /** Breaths per minute. */
  respRate?: number
  /** 0..100 */
  score?: number
  isNap: boolean
  /** How the session was found. */
  method: 'motion+hr' | 'hr-only' | 'manual'
}

export interface DailyHealth {
  date: ISODate
  restingHr?: number
  hrvMs?: number
  respRate?: number
  sleepMin?: number
  sleepScore?: number
  /** 0..21 cardiovascular load for the day. */
  strain?: number
  /** 0..100 readiness for the day, from the previous night. */
  readiness?: number
  /** Energy burned above resting, kcal. */
  activeKcal?: number
  /** Minutes with heart-rate data. */
  wornMin?: number
  /** Steps the band counted from midnight to midnight, local time; absent when it sent no step count. */
  steps?: number
  computedAt: number
}

/** Raw frames exactly as received, written before the band is told it may discard them. */
export interface RawChunk {
  id?: number
  deviceId: string
  receivedAt: number
  kind: 'history' | 'live' | 'event' | 'probe'
  /** Concatenated frames. */
  bytes: Uint8Array
  /** Number of frames in `bytes`. */
  frames: number
  /** True once decoded into minute rows. */
  processed: 0 | 1
}

// ---------------------------------------------------------------- photos

export interface PhotoRecord {
  id: string
  /** JPEG bytes, downscaled. Stored as a buffer because Blob storage is unreliable on some WebKit builds. */
  data: ArrayBuffer
  mime: string
  width: number
  height: number
  createdAt: number
}

// ---------------------------------------------------------------- settings

export type ThemeChoice = 'system' | 'light' | 'dark'
/**
 * 'gemini' is Google's Gemini API. 'groq' and 'openrouter' are OpenAI-compatible
 * services with free plans; 'custom' is any other OpenAI-compatible endpoint.
 */
export type AiProviderId = 'gemini' | 'groq' | 'openrouter' | 'custom'

export interface AiProviderSettings {
  /** The person's own key. Stored only on this device. */
  apiKey: string
  /** Empty means "pick the best available automatically". */
  model: string
  /** Only for 'custom': base URL of an OpenAI-compatible API, e.g. https://example.com/v1 */
  baseUrl?: string
}

export interface AiSettings {
  /** Providers in the order they are tried. Providers without a key are skipped. */
  order: AiProviderId[]
  providers: Record<AiProviderId, AiProviderSettings>
}

export interface Settings {
  theme: ThemeChoice
  ai: AiSettings
  /** Add calories burned in workouts back to the day's budget. */
  eatBackExercise: boolean
  /** Daily water goal in ml; 0 hides water tracking. */
  waterGoalMl: number
  /** Daily step goal. */
  stepGoal: number
  /** Raise or lower the calorie target automatically as measured expenditure becomes known. */
  adaptiveTargets: boolean
  /** Default rest between sets, seconds. 0 turns the rest timer off. */
  restTimerSec: number
  lastBackupAt: number
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  ai: {
    order: ['gemini', 'groq', 'openrouter', 'custom'],
    providers: {
      gemini: { apiKey: '', model: '' },
      groq: { apiKey: '', model: '' },
      openrouter: { apiKey: '', model: '' },
      custom: { apiKey: '', model: '', baseUrl: '' },
    },
  },
  eatBackExercise: false,
  waterGoalMl: 0,
  stepGoal: 10_000,
  adaptiveTargets: true,
  restTimerSec: 120,
  lastBackupAt: 0,
}
