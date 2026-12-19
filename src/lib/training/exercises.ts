/**
 * The exercise catalogue: the built-in list (public/data/exercises.json, built
 * by scripts/build-exercises.mjs) merged with the person's own exercises from
 * the database. Search, photo matching and muscle groups are pure and live in
 * ./search and ./muscles; they are re-exported here so screens have one import.
 */
import { useLiveQuery } from 'dexie-react-hooks'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { db } from '@/lib/db'
import { newId } from '@/lib/id'
import type { ExerciseDef, Workout, WorkoutExercise } from '@/lib/types'
import { canonicalEquipment, catalogMusclesFor } from './muscles'

export {
  canonicalEquipment,
  EQUIPMENT_LABEL,
  equipmentLabel,
  MUSCLE_GROUP_LABEL,
  MUSCLE_GROUPS,
  muscleGroupOf,
  muscleGroupOfMuscle,
  muscleGroupsOf,
  type MuscleGroup,
} from './muscles'
export { matchExercise, searchExercises, type ExerciseFilters, type ExerciseGuessLike, type ExerciseMatch } from './search'

// ---------------------------------------------------------------- built-in catalogue

/** Where the built-in list is served from; relative to the app's base so it works under any path. */
export function catalogUrl(): string {
  return `${import.meta.env.BASE_URL}data/exercises.json`
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')
const optionalString = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const optionalStrings = (v: unknown): string[] | undefined => (isStringArray(v) && v.length > 0 ? v : undefined)

/**
 * The usable entries of a downloaded catalogue. The file is the app's own, but
 * it arrives over the network or from a cache, so entries without an id and a
 * name are dropped and every field is checked before it is trusted.
 */
export function parseCatalog(data: unknown): ExerciseDef[] {
  if (!Array.isArray(data)) return []
  const out: ExerciseDef[] = []
  const seen = new Set<string>()
  for (const raw of data as unknown[]) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const id = optionalString(r.id)
    const name = optionalString(r.name)
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const def: ExerciseDef = { id, name, primaryMuscles: isStringArray(r.primaryMuscles) ? r.primaryMuscles : [] }
    const equipment = optionalString(r.equipment)
    if (equipment) def.equipment = equipment
    const secondaryMuscles = optionalStrings(r.secondaryMuscles)
    if (secondaryMuscles) def.secondaryMuscles = secondaryMuscles
    const category = optionalString(r.category)
    if (category) def.category = category
    const aliases = optionalStrings(r.aliases)
    if (aliases) def.aliases = aliases
    const level = optionalString(r.level)
    if (level) def.level = level
    const mechanic = optionalString(r.mechanic)
    if (mechanic) def.mechanic = mechanic
    const force = optionalString(r.force)
    if (force) def.force = force
    const instructions = optionalStrings(r.instructions)
    if (instructions) def.instructions = instructions
    const images = optionalStrings(r.images)?.filter((url) => /^https:\/\//.test(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url))
    if (images && images.length > 0) def.images = images
    out.push(def)
  }
  return out
}

async function fetchCatalog(): Promise<ExerciseDef[]> {
  const res = await fetch(catalogUrl())
  if (!res.ok) throw new Error(`The exercise list could not be loaded (HTTP ${res.status}).`)
  const list = parseCatalog(await res.json())
  if (list.length === 0) throw new Error('The exercise list is empty or damaged.')
  return list
}

let catalogPromise: Promise<ExerciseDef[]> | null = null

/**
 * The built-in exercise list. Fetched once and shared by every caller; a failed
 * attempt is forgotten, so calling again retries.
 */
export function loadCatalog(): Promise<ExerciseDef[]> {
  if (!catalogPromise) {
    const attempt = fetchCatalog()
    catalogPromise = attempt
    attempt.catch(() => {
      if (catalogPromise === attempt) catalogPromise = null
    })
  }
  return catalogPromise
}

/** Forget the loaded catalogue so the next call fetches it again. For tests and for a manual refresh. */
export function resetCatalogCache(): void {
  catalogPromise = null
}

const byIdCache = new WeakMap<readonly ExerciseDef[], Map<string, ExerciseDef>>()

/** Lookup by id for a list; the map is built once per list. */
export function exercisesById(list: readonly ExerciseDef[]): Map<string, ExerciseDef> {
  let map = byIdCache.get(list)
  if (!map) {
    map = new Map(list.map((e) => [e.id, e] as const))
    byIdCache.set(list, map)
  }
  return map
}

// ---------------------------------------------------------------- the person's own exercises

/** The person's own exercises, by name. */
export async function loadCustomExercises(): Promise<ExerciseDef[]> {
  const rows = await db.exercises.toArray()
  return rows.map((e) => ({ ...e, custom: true })).sort((a, b) => a.name.localeCompare(b.name))
}

/** Built-in list followed by the person's own exercises. A built-in id always wins over a stored one. */
export function mergeExercises(catalog: readonly ExerciseDef[], custom: readonly ExerciseDef[]): ExerciseDef[] {
  if (custom.length === 0) return [...catalog]
  const known = exercisesById(catalog)
  return [...catalog, ...custom.filter((e) => !known.has(e.id))]
}

/**
 * Every exercise the person can log: the built-in list plus their own. Rejects
 * when the built-in list cannot be loaded; calling again retries.
 */
export async function loadExercises(): Promise<ExerciseDef[]> {
  const [catalog, custom] = await Promise.all([loadCatalog(), loadCustomExercises()])
  return mergeExercises(catalog, custom)
}

export interface CustomExerciseInput {
  /** Id of one of the person's own exercises, to change it. Leave out to create one. */
  id?: string
  name: string
  equipment?: string
  primaryMuscles?: string[]
  secondaryMuscles?: string[]
  /** Defaults to 'strength'. */
  category?: string
  mechanic?: string
  aliases?: string[]
  instructions?: string[]
  photoId?: string
}

const CUSTOM_PREFIX = 'custom_'
const MAX_NAME_LENGTH = 80

const cleanLines = (lines: readonly string[] | undefined): string[] =>
  [...new Set((lines ?? []).filter((s) => typeof s === 'string').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean))]

/** Catalogue muscle names for whatever was typed or picked ("Pecs" -> 'chest'); unknown words are dropped. */
function cleanMuscles(muscles: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const muscle of muscles ?? []) {
    const first = typeof muscle === 'string' ? catalogMusclesFor(muscle)[0] : undefined
    if (first && !out.includes(first)) out.push(first)
  }
  return out
}

/**
 * The record for one of the person's own exercises, from what they entered:
 * trimmed, with equipment and muscles in the catalogue's vocabulary so filters
 * and weekly set counts treat it like a built-in one. Throws when the name is
 * empty or the id is not one of their own.
 */
export function buildCustomExercise(input: CustomExerciseInput, id: string = input.id ?? CUSTOM_PREFIX + newId()): ExerciseDef {
  const name = (input.name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH)
  if (!name) throw new Error('An exercise needs a name.')
  if (!id.startsWith(CUSTOM_PREFIX)) throw new Error('Built-in exercises cannot be changed.')
  const def: ExerciseDef = { id, name, primaryMuscles: cleanMuscles(input.primaryMuscles), category: input.category?.trim().toLowerCase() || 'strength', custom: true }
  const equipment = canonicalEquipment(input.equipment) ?? input.equipment?.trim().toLowerCase()
  if (equipment) def.equipment = equipment
  const secondary = cleanMuscles(input.secondaryMuscles).filter((m) => !def.primaryMuscles.includes(m))
  if (secondary.length > 0) def.secondaryMuscles = secondary
  if (input.mechanic === 'compound' || input.mechanic === 'isolation') def.mechanic = input.mechanic
  const aliases = cleanLines(input.aliases)
  if (aliases.length > 0) def.aliases = aliases
  const instructions = cleanLines(input.instructions)
  if (instructions.length > 0) def.instructions = instructions
  if (input.photoId) def.photoId = input.photoId
  return def
}

/** Create one of the person's own exercises, or change it when `input.id` names an existing one. */
export async function saveCustomExercise(input: CustomExerciseInput): Promise<ExerciseDef> {
  const def = buildCustomExercise(input)
  await db.exercises.put(def)
  return def
}

/** Delete one of the person's own exercises and return it so the caller can offer Undo (restore with db.exercises.put). Logged workouts keep their copy of the name. */
export async function deleteCustomExercise(id: string): Promise<ExerciseDef | undefined> {
  const existing = await db.exercises.get(id)
  if (existing) await db.exercises.delete(id)
  return existing
}

/**
 * One exercise by id: the built-in list first, then the person's own. When the
 * built-in list cannot be loaded (offline before it was ever cached) only their
 * own are found. Do not call inside a Dexie live query; use `useExercise`.
 */
export async function getExercise(id: string): Promise<ExerciseDef | undefined> {
  if (!id) return undefined
  const catalog = await loadCatalog().catch((): ExerciseDef[] => [])
  const builtIn = exercisesById(catalog).get(id)
  if (builtIn) return builtIn
  const own = await db.exercises.get(id)
  return own ? { ...own, custom: true } : undefined
}

// ---------------------------------------------------------------- recently used

/** How many of the latest workouts are searched for recently used exercises. */
const RECENT_WORKOUTS = 60

/**
 * The exercises used most recently, newest workout first and each exercise
 * once, as they were saved with the workout.
 */
export function recentExerciseRefs(workouts: readonly Workout[], limit = 10): WorkoutExercise[] {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 10
  const out: WorkoutExercise[] = []
  const seen = new Set<string>()
  const newestFirst = [...workouts].sort((a, b) => b.startedAt - a.startedAt)
  for (const workout of newestFirst) {
    for (const exercise of workout.exercises ?? []) {
      if (out.length >= max) return out
      if (!exercise.exerciseId || seen.has(exercise.exerciseId)) continue
      seen.add(exercise.exerciseId)
      out.push(exercise)
    }
  }
  return out
}

/** A definition for an exercise that only survives in a logged workout (a deleted custom exercise). */
function defFromWorkout(ref: WorkoutExercise): ExerciseDef {
  const def: ExerciseDef = { id: ref.exerciseId, name: ref.name, primaryMuscles: ref.primaryMuscles ?? [] }
  if (ref.equipment) def.equipment = ref.equipment
  return def
}

function resolveRefs(refs: readonly WorkoutExercise[], known: Map<string, ExerciseDef>): ExerciseDef[] {
  return refs.map((ref) => known.get(ref.exerciseId) ?? defFromWorkout(ref))
}

async function latestWorkouts(): Promise<Workout[]> {
  return db.workouts.orderBy('startedAt').reverse().limit(RECENT_WORKOUTS).toArray()
}

/**
 * The exercises the person logged most recently, newest first, for a quick
 * pick list. Looks at the latest 60 workouts. Do not call inside a Dexie live
 * query; use `useRecentExercises`.
 */
export async function recentExercises(limit = 10): Promise<ExerciseDef[]> {
  const refs = recentExerciseRefs(await latestWorkouts(), limit)
  if (refs.length === 0) return []
  const custom = await loadCustomExercises()
  const catalog = await loadCatalog().catch((): ExerciseDef[] => [])
  return resolveRefs(refs, exercisesById(mergeExercises(catalog, custom)))
}

// ---------------------------------------------------------------- hooks

export interface ExerciseCatalogState {
  /** Built-in exercises plus the person's own; only their own while the built-in list is missing. */
  exercises: ExerciseDef[]
  loading: boolean
  /** Why the built-in list could not be loaded, as a sentence; null when it loaded or is loading. */
  error: string | null
  /** Try loading the built-in list again. */
  retry: () => void
}

const EMPTY: ExerciseDef[] = []

/**
 * The whole exercise list for pickers and search, updating live when the
 * person adds or changes one of their own. The built-in list is fetched once
 * for the whole app, however many components use this.
 */
export function useExerciseCatalog(): ExerciseCatalogState {
  const [catalog, setCatalog] = useState<ExerciseDef[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    loadCatalog().then(
      (list) => {
        if (live) setCatalog(list)
      },
      (e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : 'The exercise list could not be loaded.')
      },
    )
    return () => {
      live = false
    }
  }, [attempt])
  const custom = useLiveQuery(loadCustomExercises, [])
  const exercises = useMemo(() => mergeExercises(catalog ?? EMPTY, custom ?? EMPTY), [catalog, custom])
  const retry = useCallback(() => {
    setError(null)
    setAttempt((n) => n + 1)
  }, [])
  return { exercises, loading: catalog === null && error === null, error, retry }
}

/**
 * One exercise by id, built-in or the person's own. Undefined while looking,
 * null when there is no such exercise (or no id).
 */
export function useExercise(id: string | undefined): ExerciseDef | null | undefined {
  const [builtIn, setBuiltIn] = useState<{ id: string; def: ExerciseDef | null } | null>(null)
  useEffect(() => {
    if (!id) return
    let live = true
    void loadCatalog()
      .catch((): ExerciseDef[] => [])
      .then((list) => {
        if (live) setBuiltIn({ id, def: exercisesById(list).get(id) ?? null })
      })
    return () => {
      live = false
    }
  }, [id])
  // The id travels with the row because a live query keeps showing its previous result while a new id loads.
  const own = useLiveQuery(async () => ({ id, def: id ? ((await db.exercises.get(id)) ?? null) : null }), [id])
  return useMemo(() => {
    if (!id) return null
    if (builtIn?.id === id && builtIn.def) return builtIn.def
    if (own?.id === id && own.def) return { ...own.def, custom: true }
    return builtIn?.id === id && own?.id === id ? null : undefined
  }, [id, builtIn, own])
}

/** The exercises the person logged most recently, newest first; undefined while loading. Updates as workouts are saved. */
export function useRecentExercises(limit = 10): ExerciseDef[] | undefined {
  const refs = useLiveQuery(async () => recentExerciseRefs(await latestWorkouts(), limit), [limit])
  const { exercises } = useExerciseCatalog()
  return useMemo(() => (refs ? resolveRefs(refs, exercisesById(exercises)) : undefined), [refs, exercises])
}
