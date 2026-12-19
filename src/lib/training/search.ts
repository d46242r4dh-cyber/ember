import type { ExerciseDef } from '@/lib/types'
import { canonicalEquipment, catalogMusclesFor, MUSCLE_GROUPS, muscleGroupsOf, type MuscleGroup } from './muscles'
import { popularity, popularRank } from './popular'
import { FUZZY_MIN_LENGTH, normalizeText, tokenize, withinOneEdit } from './text'

export interface ExerciseFilters {
  /** A group from MUSCLE_GROUPS ('back'), or a single muscle name ('lats'). */
  muscleGroup?: string
  /** A catalogue equipment value or a common name for one ('dumbbells', 'bodyweight'). */
  equipment?: string
}

/** What a vision model said about a photo of a machine or lift. */
export interface ExerciseGuessLike {
  name: string
  equipment?: string
  muscles?: string[]
}

export interface ExerciseMatch {
  exercise: ExerciseDef
  /** 0..1; 1 means the name (or an alias) matched exactly and nothing contradicted it. */
  score: number
}

// ---------------------------------------------------------------- index

interface Indexed {
  /** The values the entry was built from, to notice an edited exercise. */
  sourceName: string
  sourceAliases: readonly string[] | undefined
  name: string[]
  aliases: string[][]
  /** Name, aliases, equipment, muscles and category together, for loose matches like "cable chest". */
  all: string[]
}

const INDEX = new WeakMap<ExerciseDef, Indexed>()

function indexOf(exercise: ExerciseDef): Indexed {
  const cached = INDEX.get(exercise)
  if (cached && cached.sourceName === exercise.name && cached.sourceAliases === exercise.aliases) return cached
  const name = tokenize(exercise.name ?? '')
  const aliases = (exercise.aliases ?? []).map((a) => tokenize(a)).filter((a) => a.length > 0)
  const extra = [exercise.equipment ?? '', exercise.category ?? '', ...(exercise.primaryMuscles ?? [])].flatMap((s) => tokenize(s))
  const all = [...new Set([...name, ...aliases.flat(), ...extra])]
  const entry: Indexed = { sourceName: exercise.name, sourceAliases: exercise.aliases, name, aliases, all }
  INDEX.set(exercise, entry)
  return entry
}

// ---------------------------------------------------------------- search

/** How well a typed token matches a token of a name: 1 exact, 0.6-0.9 for a prefix (more the further it is typed), 0.75 for a typo, 0 for no match. */
function typedTokenQuality(typed: string, target: string): number {
  if (typed === target) return 1
  if (target.startsWith(typed)) return 0.6 + 0.3 * (typed.length / target.length)
  if (typed.length < FUZZY_MIN_LENGTH) return 0
  if (withinOneEdit(typed, target)) return 0.75
  // A typo in a word that is still being typed: compare with the start of the target.
  if (target.length > typed.length) {
    for (const length of [typed.length, typed.length + 1, typed.length - 1]) {
      if (withinOneEdit(typed, target.slice(0, length))) return 0.6
    }
  }
  return 0
}

interface PhraseScore {
  score: number
  exact: boolean
}

/**
 * Score of a query against one name. Every query token has to match a different
 * token of the name; the score rewards exact tokens, names with little left
 * over, and a match at the start of the name.
 */
function typedPhraseScore(query: readonly string[], target: readonly string[]): PhraseScore | null {
  if (query.length === 0 || target.length < query.length) return null
  const used = new Array<boolean>(target.length).fill(false)
  let sum = 0
  let allExact = true
  let firstIndex = -1
  for (let qi = 0; qi < query.length; qi++) {
    const typed = query[qi] ?? ''
    let best = 0
    let bestIndex = -1
    for (let ti = 0; ti < target.length; ti++) {
      if (used[ti]) continue
      const quality = typedTokenQuality(typed, target[ti] ?? '')
      if (quality > best) {
        best = quality
        bestIndex = ti
      }
    }
    if (bestIndex < 0) return null
    used[bestIndex] = true
    sum += best
    if (best < 1) allExact = false
    if (qi === 0) firstIndex = bestIndex
  }
  const quality = sum / query.length
  const coverage = query.length / target.length
  const score = quality * (0.55 + 0.41 * coverage) + (firstIndex === 0 ? 0.04 : 0)
  return { score, exact: allExact && query.length === target.length }
}

/** Kinds of exercise a lifter rarely searches for; they rank a little lower so "tricep" lists lifts before stretches. */
const SIDE_CATEGORIES: ReadonlySet<string> = new Set(['stretching', 'plyometrics', 'strongman'])

/** Rank of an exercise for a query; 0 means it does not match. Exact names rank above exact aliases, above everything else. */
function searchRank(exercise: ExerciseDef, query: readonly string[]): number {
  const index = indexOf(exercise)
  let best = 0
  let tier = 0
  const name = typedPhraseScore(query, index.name)
  if (name) {
    best = name.score
    if (name.exact) tier = 2
  }
  for (const alias of index.aliases) {
    const s = typedPhraseScore(query, alias)
    if (!s) continue
    best = Math.max(best, s.score * 0.97)
    if (s.exact) tier = Math.max(tier, 1)
  }
  if (best === 0) {
    // Words spread over the name, an alias, the equipment and the muscles ("cable chest", "machine fly").
    const loose = typedPhraseScore(query, index.all)
    if (!loose) return 0
    best = loose.score * 0.4
  }
  return tier + best + 0.12 * popularity(exercise.id) + (exercise.custom ? 0.03 : 0) - (SIDE_CATEGORIES.has(exercise.category ?? '') ? 0.05 : 0)
}

const CATEGORY_ORDER = ['strength', 'powerlifting', 'olympic weightlifting', 'cardio', 'strongman', 'plyometrics', 'stretching']

function categoryRank(category: string | undefined): number {
  const i = CATEGORY_ORDER.indexOf(category ?? '')
  return i < 0 ? CATEGORY_ORDER.length : i
}

/** Order for an empty query: the most common lifts, then the person's own exercises, then the rest by kind and name. */
function compareDefault(a: ExerciseDef, b: ExerciseDef): number {
  const ra = popularRank(a.id)
  const rb = popularRank(b.id)
  if (ra !== undefined || rb !== undefined) return (ra ?? Infinity) - (rb ?? Infinity)
  if (Boolean(a.custom) !== Boolean(b.custom)) return a.custom ? -1 : 1
  return categoryRank(a.category) - categoryRank(b.category) || a.name.localeCompare(b.name)
}

function passesFilters(exercise: ExerciseDef, filters: ExerciseFilters | undefined): boolean {
  if (!filters) return true
  if (filters.muscleGroup) {
    const key = normalizeText(filters.muscleGroup).replace(/ /g, '_')
    if ((MUSCLE_GROUPS as readonly string[]).includes(key)) {
      if (!muscleGroupsOf(exercise).includes(key as MuscleGroup)) return false
    } else {
      const muscles: readonly string[] = catalogMusclesFor(filters.muscleGroup)
      if (!(exercise.primaryMuscles ?? []).some((m) => muscles.includes(m))) return false
    }
  }
  if (filters.equipment) {
    const wanted = canonicalEquipment(filters.equipment) ?? normalizeText(filters.equipment)
    const actual = canonicalEquipment(exercise.equipment) ?? normalizeText(exercise.equipment ?? '')
    if (wanted !== actual) return false
  }
  return true
}

function cleanLimit(limit: number, fallback: number): number {
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : fallback
}

/**
 * Exercises matching what the person typed, best first. Forgiving: case,
 * accents, punctuation and plurals do not matter, each word may be a prefix
 * ("leg ext"), words of five or more letters may contain one typo, and aliases
 * count ("pec deck"). An empty query lists the most common lifts first.
 * A filter value that names no known group or equipment matches nothing.
 */
export function searchExercises(list: readonly ExerciseDef[], query: string, filters?: ExerciseFilters, limit = 30): ExerciseDef[] {
  const max = cleanLimit(limit, 30)
  if (max === 0) return []
  const candidates = list.filter((e) => passesFilters(e, filters))
  const tokens = tokenize(query ?? '')
  if (tokens.length === 0) return candidates.sort(compareDefault).slice(0, max)
  const ranked: { exercise: ExerciseDef; rank: number }[] = []
  for (const exercise of candidates) {
    const rank = searchRank(exercise, tokens)
    if (rank > 0) ranked.push({ exercise, rank })
  }
  ranked.sort((a, b) => b.rank - a.rank || a.exercise.name.length - b.exercise.name.length || a.exercise.name.localeCompare(b.exercise.name))
  return ranked.slice(0, max).map((r) => r.exercise)
}

// ---------------------------------------------------------------- photo matching

/** Words that say little about which exercise is meant; they count for less in name similarity. */
const WEAK_WORDS = new Map<string, number>([
  ...['the', 'a', 'an', 'with', 'on', 'of', 'for', 'to', 'in', 'at', 'using', 'exercise', 'equipment', 'gym', 'station', 'version', 'attachment', 'style'].map((w) => [w, 0.15] as const),
  ...['machine', 'seated', 'standing', 'trainer', 'grip', 'medium'].map((w) => [w, 0.4] as const),
  // Equipment words narrow the choice but do not name the movement.
  ...['dumbbell', 'barbell', 'cable', 'kettlebell', 'band', 'smith', 'bodyweight', 'ez', 'weighted'].map((w) => [w, 0.5] as const),
])

const wordWeight = (token: string) => WEAK_WORDS.get(token) ?? 1

/** How alike two whole tokens are: 1 equal, 0.85 one typo apart, 0.7 when one is the start of the other. */
function wordSimilarity(a: string, b: string): number {
  if (a === b) return 1
  if (a.length >= FUZZY_MIN_LENGTH && b.length >= FUZZY_MIN_LENGTH && withinOneEdit(a, b)) return 0.85
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.7
  return 0
}

/**
 * Similarity of two names as weighted token sets, 0..1 (a Dice coefficient:
 * twice the matched weight over the total weight of both names). Word order
 * does not matter; unmatched words on either side lower the score.
 */
function phraseSimilarity(guess: readonly string[], target: readonly string[]): number {
  if (guess.length === 0 || target.length === 0) return 0
  const used = new Array<boolean>(target.length).fill(false)
  let matched = 0
  let total = 0
  for (const t of target) total += wordWeight(t)
  for (const g of guess) {
    total += wordWeight(g)
    let best = 0
    let bestIndex = -1
    for (let ti = 0; ti < target.length; ti++) {
      if (used[ti]) continue
      const s = wordSimilarity(g, target[ti] ?? '')
      if (s > best) {
        best = s
        bestIndex = ti
      }
    }
    if (bestIndex < 0) continue
    used[bestIndex] = true
    matched += best * (wordWeight(g) + wordWeight(target[bestIndex] ?? ''))
  }
  return total > 0 ? Math.min(1, matched / total) : 0
}

const RELATED_EQUIPMENT: readonly (readonly [string, string])[] = [
  ['machine', 'cable'],
  ['barbell', 'e-z curl bar'],
  ['dumbbell', 'kettlebell'],
]

/** 1 same equipment, 0.5 near enough to be confused in a photo, 0 different; null when the guess says nothing usable. */
function equipmentAgreement(guess: string | undefined, exercise: ExerciseDef): number | null {
  const wanted = canonicalEquipment(guess)
  if (!wanted) return null
  const actual = canonicalEquipment(exercise.equipment)
  if (!actual || actual === 'other') return 0.3
  if (wanted === actual) return 1
  return RELATED_EQUIPMENT.some(([a, b]) => (a === wanted && b === actual) || (b === wanted && a === actual)) ? 0.5 : 0
}

/**
 * Agreement between guessed muscles and an exercise, 0..1: half for how many of
 * the guessed muscles it trains (secondary muscles count half), half for its
 * main muscle being among the guesses. Null when no guessed muscle is recognised.
 */
function muscleAgreement(guess: readonly string[] | undefined, exercise: ExerciseDef): number | null {
  const wanted = (Array.isArray(guess) ? guess : []).map((m) => catalogMusclesFor(m)).filter((alts) => alts.length > 0)
  if (wanted.length === 0) return null
  const primary: readonly string[] = exercise.primaryMuscles ?? []
  const secondary: readonly string[] = exercise.secondaryMuscles ?? []
  let hit = 0
  for (const alts of wanted) {
    if (alts.some((m) => primary.includes(m))) hit += 1
    else if (alts.some((m) => secondary.includes(m))) hit += 0.5
  }
  const all: readonly string[] = wanted.flat()
  const mainNamed = primary.some((m) => all.includes(m)) ? 1 : 0
  return 0.5 * (hit / wanted.length) + 0.5 * mainNamed
}

const NAME_WEIGHT = 0.7
const EQUIPMENT_WEIGHT = 0.12
const MUSCLE_WEIGHT = 0.18
/** Below this a candidate is noise: one shared word, or the right muscle group and nothing else. */
const MIN_MATCH_SCORE = 0.2

/** The word a name would use for an equipment value: "cable" turns a "glute kickback" guess into "cable glute kickback". */
const EQUIPMENT_WORD = new Map([
  ['machine', 'machine'],
  ['cable', 'cable'],
  ['barbell', 'barbell'],
  ['dumbbell', 'dumbbell'],
  ['kettlebell', 'kettlebell'],
  ['bands', 'band'],
  ['e-z curl bar', 'ez'],
  ['body only', 'bodyweight'],
])

/** The guess's name with its equipment word added, when the name does not already say it; null when there is nothing to add. */
function withEquipmentWord(tokens: readonly string[], equipment: string | undefined): string[] | null {
  const word = EQUIPMENT_WORD.get(canonicalEquipment(equipment) ?? '')
  return word && tokens.length > 0 && !tokens.includes(word) ? [...tokens, word] : null
}

function nameSimilarity(index: Indexed, tokens: readonly string[]): number {
  let best = phraseSimilarity(tokens, index.name)
  // An alias that fits is almost as good as the name itself; the name wins a tie.
  for (const alias of index.aliases) best = Math.max(best, 0.98 * phraseSimilarity(tokens, alias))
  return best
}

function guessScore(exercise: ExerciseDef, guessTokens: readonly string[], extended: readonly string[] | null, guess: ExerciseGuessLike): number {
  const index = indexOf(exercise)
  let name = nameSimilarity(index, guessTokens)
  if (extended) name = Math.max(name, nameSimilarity(index, extended))
  let sum = NAME_WEIGHT * name
  let weight = NAME_WEIGHT
  const equipment = equipmentAgreement(guess.equipment, exercise)
  if (equipment !== null) {
    sum += EQUIPMENT_WEIGHT * equipment
    weight += EQUIPMENT_WEIGHT
  }
  const muscles = muscleAgreement(guess.muscles, exercise)
  if (muscles !== null) {
    sum += MUSCLE_WEIGHT * muscles
    weight += MUSCLE_WEIGHT
  }
  return sum / weight
}

/**
 * Catalogue entries that best fit a vision model's guesses about a photo, best
 * first, each exercise once. A guess is scored on how close its name is to the
 * exercise's name or aliases (70%; the stated equipment may complete the name,
 * so "curl" on a barbell finds the barbell curl), and on agreement about
 * equipment (12%) and muscles (18%) when the guess states them. Guesses are taken as ordered, most
 * likely first: each later guess counts 8% less, down to 60%.
 */
export function matchExercise(list: readonly ExerciseDef[], guesses: readonly ExerciseGuessLike[], limit = 5): ExerciseMatch[] {
  const max = cleanLimit(limit, 5)
  if (max === 0 || !Array.isArray(guesses)) return []
  const best = new Map<string, ExerciseMatch>()
  guesses.forEach((guess, i) => {
    if (!guess || typeof guess !== 'object') return
    const tokens = tokenize(typeof guess.name === 'string' ? guess.name : '')
    const extended = withEquipmentWord(tokens, typeof guess.equipment === 'string' ? guess.equipment : undefined)
    const orderWeight = Math.max(0.6, 1 - 0.08 * i)
    for (const exercise of list) {
      const score = Math.min(1, Math.max(0, guessScore(exercise, tokens, extended, guess) * orderWeight))
      if (!(score >= MIN_MATCH_SCORE)) continue
      const previous = best.get(exercise.id)
      if (!previous || score > previous.score) best.set(exercise.id, { exercise, score })
    }
  })
  return [...best.values()]
    .sort((a, b) => b.score - a.score || popularity(b.exercise.id) - popularity(a.exercise.id) || a.exercise.name.length - b.exercise.name.length || a.exercise.name.localeCompare(b.exercise.name))
    .slice(0, max)
}
