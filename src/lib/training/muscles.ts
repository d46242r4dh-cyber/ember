import { normalizeText } from './text'

/** The part of an exercise (catalogue entry or workout snapshot) that decides its muscle group. */
export interface MuscleSource {
  primaryMuscles?: readonly string[]
  category?: string
}

/** Broad groups for display and weekly set counts, in the order they are shown. */
export const MUSCLE_GROUPS = ['chest', 'back', 'shoulders', 'arms', 'core', 'glutes', 'quads', 'hamstrings', 'calves', 'full_body'] as const

export type MuscleGroup = (typeof MUSCLE_GROUPS)[number]

export const MUSCLE_GROUP_LABEL: Record<MuscleGroup, string> = {
  chest: 'Chest',
  back: 'Back',
  shoulders: 'Shoulders',
  arms: 'Arms',
  core: 'Core',
  glutes: 'Glutes & hips',
  quads: 'Quads',
  hamstrings: 'Hamstrings',
  calves: 'Calves',
  full_body: 'Cardio & full body',
}

/** The 17 muscle names the catalogue uses. */
export const CATALOG_MUSCLES = [
  'abdominals', 'abductors', 'adductors', 'biceps', 'calves', 'chest', 'forearms', 'glutes', 'hamstrings',
  'lats', 'lower back', 'middle back', 'neck', 'quadriceps', 'shoulders', 'traps', 'triceps',
] as const

export type CatalogMuscle = (typeof CATALOG_MUSCLES)[number]

/** Which broad group each catalogue muscle belongs to. Hip abductors and adductors sit with the glutes ("hips"). */
export const MUSCLE_TO_GROUP: Record<CatalogMuscle, MuscleGroup> = {
  abdominals: 'core',
  abductors: 'glutes',
  adductors: 'glutes',
  biceps: 'arms',
  calves: 'calves',
  chest: 'chest',
  forearms: 'arms',
  glutes: 'glutes',
  hamstrings: 'hamstrings',
  lats: 'back',
  'lower back': 'back',
  'middle back': 'back',
  neck: 'back',
  quadriceps: 'quads',
  shoulders: 'shoulders',
  traps: 'back',
  triceps: 'arms',
}

/** What people and vision models call muscles, mapped to catalogue names. A broad word maps to several. */
const MUSCLE_SYNONYMS = new Map<string, readonly CatalogMuscle[]>(Object.entries({
  abs: ['abdominals'],
  ab: ['abdominals'],
  abdominal: ['abdominals'],
  core: ['abdominals', 'lower back'],
  obliques: ['abdominals'],
  oblique: ['abdominals'],
  'rectus abdominis': ['abdominals'],
  'hip abductors': ['abductors'],
  abductor: ['abductors'],
  'outer thighs': ['abductors'],
  'outer thigh': ['abductors'],
  'gluteus medius': ['abductors', 'glutes'],
  'hip adductors': ['adductors'],
  adductor: ['adductors'],
  'inner thighs': ['adductors'],
  'inner thigh': ['adductors'],
  groin: ['adductors'],
  bicep: ['biceps'],
  'biceps brachii': ['biceps'],
  brachialis: ['biceps'],
  calf: ['calves'],
  gastrocnemius: ['calves'],
  soleus: ['calves'],
  pecs: ['chest'],
  pec: ['chest'],
  pectorals: ['chest'],
  pectoral: ['chest'],
  'pectoralis major': ['chest'],
  'upper chest': ['chest'],
  'lower chest': ['chest'],
  forearm: ['forearms'],
  grip: ['forearms'],
  'wrist flexors': ['forearms'],
  brachioradialis: ['forearms'],
  glute: ['glutes'],
  gluteals: ['glutes'],
  'gluteus maximus': ['glutes'],
  butt: ['glutes'],
  hips: ['glutes', 'abductors', 'adductors'],
  hamstring: ['hamstrings'],
  hams: ['hamstrings'],
  'posterior chain': ['hamstrings', 'glutes', 'lower back'],
  lat: ['lats'],
  'latissimus dorsi': ['lats'],
  latissimus: ['lats'],
  back: ['lats', 'middle back', 'lower back', 'traps'],
  'upper back': ['middle back', 'lats', 'traps'],
  'mid back': ['middle back'],
  rhomboids: ['middle back'],
  'erector spinae': ['lower back'],
  'spinal erectors': ['lower back'],
  erectors: ['lower back'],
  quads: ['quadriceps'],
  quad: ['quadriceps'],
  thighs: ['quadriceps', 'hamstrings'],
  legs: ['quadriceps', 'hamstrings', 'glutes', 'calves'],
  'hip flexors': ['quadriceps'],
  shoulder: ['shoulders'],
  delts: ['shoulders'],
  deltoids: ['shoulders'],
  deltoid: ['shoulders'],
  'rear delts': ['shoulders'],
  'rear deltoids': ['shoulders'],
  'front delts': ['shoulders'],
  'side delts': ['shoulders'],
  'rotator cuff': ['shoulders'],
  trapezius: ['traps'],
  trap: ['traps'],
  tricep: ['triceps'],
  'triceps brachii': ['triceps'],
  arms: ['biceps', 'triceps', 'forearms'],
  arm: ['biceps', 'triceps', 'forearms'],
}))

const CATALOG_MUSCLE_SET: ReadonlySet<string> = new Set(CATALOG_MUSCLES)

/**
 * Catalogue muscle names a free-text muscle word could mean: "pecs" -> ['chest'],
 * "back" -> lats, middle back, lower back and traps. Empty when the word is unknown.
 */
export function catalogMusclesFor(text: string): CatalogMuscle[] {
  if (typeof text !== 'string') return []
  const key = normalizeText(text)
  if (CATALOG_MUSCLE_SET.has(key)) return [key as CatalogMuscle]
  return [...(MUSCLE_SYNONYMS.get(key) ?? [])]
}

/** Broad group of one muscle name (catalogue name or a common synonym); null when unknown. */
export function muscleGroupOfMuscle(muscle: string): MuscleGroup | null {
  const first = catalogMusclesFor(muscle)[0]
  return first ? MUSCLE_TO_GROUP[first] : null
}

/**
 * The broad group an exercise is filed under: cardio goes to 'full_body',
 * everything else follows its first primary muscle. Exercises without a known
 * muscle are 'full_body' too.
 */
export function muscleGroupOf(exercise: MuscleSource): MuscleGroup {
  if (exercise.category === 'cardio') return 'full_body'
  for (const muscle of exercise.primaryMuscles ?? []) {
    const group = muscleGroupOfMuscle(muscle)
    if (group) return group
  }
  return 'full_body'
}

/** Every broad group an exercise trains directly (one per primary muscle, without repeats). */
export function muscleGroupsOf(exercise: MuscleSource): MuscleGroup[] {
  if (exercise.category === 'cardio') return ['full_body']
  const groups: MuscleGroup[] = []
  for (const muscle of exercise.primaryMuscles ?? []) {
    const group = muscleGroupOfMuscle(muscle)
    if (group && !groups.includes(group)) groups.push(group)
  }
  return groups.length > 0 ? groups : ['full_body']
}

/** Display names for the catalogue's equipment values, in the order filters should list them. */
export const EQUIPMENT_LABEL: Record<string, string> = {
  barbell: 'Barbell',
  dumbbell: 'Dumbbell',
  machine: 'Machine',
  cable: 'Cable',
  'body only': 'Bodyweight',
  kettlebell: 'Kettlebell',
  bands: 'Resistance band',
  'e-z curl bar': 'EZ bar',
  'medicine ball': 'Medicine ball',
  'exercise ball': 'Exercise ball',
  'foam roll': 'Foam roller',
  other: 'Other',
}

/** Free-text equipment words mapped to catalogue values; the first pattern that matches wins. */
const EQUIPMENT_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b(no equipment|none|body ?weight|body only|calisthenics)\b/, 'body only'],
  [/\b(e ?z|curl bar)\b/, 'e-z curl bar'],
  [/\b(cables?|pulley|crossover)\b/, 'cable'],
  [/\b(machine|smith|selectori[sz]ed|plate loaded|lever|leverage|stack|treadmill|elliptical|bike|rower|ergometer|stair|stepper)\b/, 'machine'],
  [/\bkettle ?bells?\b/, 'kettlebell'],
  [/\bdumb ?bells?\b/, 'dumbbell'],
  [/\b(bar ?bells?|olympic bar|trap bar|hex bar|landmine)\b/, 'barbell'],
  [/\b(bands?|resistance bands?|tubing)\b/, 'bands'],
  [/\b(medicine ball|slam ball|wall ball)\b/, 'medicine ball'],
  [/\b(exercise ball|stability ball|swiss ball|physio ?ball|bosu)\b/, 'exercise ball'],
  [/\bfoam roll(er)?\b/, 'foam roll'],
  [/\bother\b/, 'other'],
]

/**
 * The catalogue equipment value a free-text description means ("Dumbbells" ->
 * 'dumbbell', "Smith machine" -> 'machine'); undefined when it says nothing recognisable.
 */
export function canonicalEquipment(text: string | undefined): string | undefined {
  if (typeof text !== 'string' || !text) return undefined
  const key = normalizeText(text)
  if (!key) return undefined
  if (key === 'kettlebells') return 'kettlebell'
  if (Object.hasOwn(EQUIPMENT_LABEL, key)) return key
  for (const [pattern, value] of EQUIPMENT_PATTERNS) if (pattern.test(key)) return value
  return undefined
}

/** Display name for an exercise's equipment; unknown values are shown capitalised, nothing as ''. */
export function equipmentLabel(equipment: string | undefined): string {
  if (!equipment) return ''
  const key = canonicalEquipment(equipment)
  if (key !== undefined && Object.hasOwn(EQUIPMENT_LABEL, key)) return EQUIPMENT_LABEL[key] ?? ''
  const trimmed = equipment.trim()
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}
