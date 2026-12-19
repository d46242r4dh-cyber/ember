import { describe, expect, it } from 'vitest'
import type { ExerciseDef } from '@/lib/types'
import { matchExercise, searchExercises } from './search'
import { readCatalog } from './testing'

const catalog = readCatalog()
const names = (list: ExerciseDef[]) => list.map((e) => e.name)
const ids = (list: ExerciseDef[]) => list.map((e) => e.id)

const tiny: ExerciseDef[] = [
  { id: 'a', name: 'Barbell Curl', equipment: 'barbell', primaryMuscles: ['biceps'], category: 'strength' },
  { id: 'b', name: 'Leg Curl', equipment: 'machine', primaryMuscles: ['hamstrings'], aliases: ['hamstring curl'], category: 'strength' },
  { id: 'c', name: 'Plié Squat', equipment: 'dumbbell', primaryMuscles: ['quadriceps'], category: 'strength' },
  { id: 'd', name: 'Curl', equipment: 'dumbbell', primaryMuscles: ['biceps'], category: 'strength' },
  { id: 'e', name: 'Treadmill', equipment: 'machine', primaryMuscles: ['quadriceps'], category: 'cardio' },
  { id: 'f', name: "Zed's Special", primaryMuscles: [], custom: true },
]

describe('searchExercises on a small list', () => {
  it('puts an exact name first, then shorter names', () => {
    expect(ids(searchExercises(tiny, 'curl'))).toEqual(['d', 'b', 'a'])
  })

  it('ignores case, accents and punctuation', () => {
    expect(ids(searchExercises(tiny, 'PLIE squat'))).toEqual(['c'])
    expect(ids(searchExercises(tiny, 'plié-squat!'))).toEqual(['c'])
    expect(ids(searchExercises(tiny, 'zeds special'))).toEqual(['f'])
  })

  it('matches token prefixes in any order', () => {
    expect(ids(searchExercises(tiny, 'cur bar'))).toEqual(['a'])
    expect(ids(searchExercises(tiny, 'tread'))).toEqual(['e'])
  })

  it('counts aliases', () => {
    expect(ids(searchExercises(tiny, 'hamstring curl'))).toEqual(['b'])
  })

  it('forgives one typo in a word of five or more letters, but not in shorter ones', () => {
    expect(ids(searchExercises(tiny, 'barbel curl'))).toEqual(['a'])
    expect(ids(searchExercises(tiny, 'treadmlil'))).toEqual(['e'])
    expect(searchExercises(tiny, 'curk')).toEqual([])
  })

  it('needs every word to match something', () => {
    expect(searchExercises(tiny, 'barbell squat')).toEqual([])
    expect(searchExercises(tiny, 'xyzzy')).toEqual([])
  })

  it('finds words spread over name, equipment and muscle, below direct matches', () => {
    expect(ids(searchExercises(tiny, 'machine hamstring'))).toEqual(['b'])
    expect(ids(searchExercises(tiny, 'dumbbell curl'))).toEqual(['d'])
  })

  it('filters by muscle group and equipment', () => {
    expect(ids(searchExercises(tiny, 'curl', { muscleGroup: 'arms' }))).toEqual(['d', 'a'])
    expect(ids(searchExercises(tiny, 'curl', { muscleGroup: 'hamstrings' }))).toEqual(['b'])
    expect(ids(searchExercises(tiny, 'curl', { equipment: 'Dumbbells' }))).toEqual(['d'])
    expect(ids(searchExercises(tiny, '', { muscleGroup: 'full_body' })).sort()).toEqual(['e', 'f'])
    expect(ids(searchExercises(tiny, '', { muscleGroup: 'biceps' })).sort()).toEqual(['a', 'd'])
    expect(searchExercises(tiny, '', { muscleGroup: 'wings' })).toEqual([])
  })

  it('respects the limit and survives odd limits', () => {
    expect(searchExercises(tiny, 'curl', undefined, 2)).toHaveLength(2)
    expect(searchExercises(tiny, 'curl', undefined, 0)).toEqual([])
    expect(searchExercises(tiny, 'curl', undefined, -3)).toEqual([])
    expect(searchExercises(tiny, 'curl', undefined, Number.NaN)).toHaveLength(3)
    expect(searchExercises([], 'curl')).toEqual([])
  })

  it('does not reorder or change the list it was given', () => {
    const before = ids(tiny)
    searchExercises(tiny, '')
    searchExercises(tiny, 'curl')
    expect(ids(tiny)).toEqual(before)
  })
})

describe('searchExercises on the real catalogue', () => {
  it('"bench" puts a bench press first', () => {
    expect(searchExercises(catalog, 'bench')[0]?.name).toMatch(/Bench Press/)
    expect(searchExercises(catalog, 'bench')[0]?.id).toBe('Barbell_Bench_Press_-_Medium_Grip')
  })

  it('"lat pull" finds a lat pulldown', () => {
    expect(searchExercises(catalog, 'lat pull')[0]?.name).toMatch(/Lat Pulldown/)
  })

  it('"leg ext" finds leg extensions', () => {
    expect(searchExercises(catalog, 'leg ext')[0]?.id).toBe('Leg_Extensions')
  })

  it('"squat" has the barbell squat near the top', () => {
    expect(ids(searchExercises(catalog, 'squat')).slice(0, 3)).toContain('Barbell_Squat')
  })

  it('the typo "dumbell curl" still finds dumbbell curls', () => {
    const found = searchExercises(catalog, 'dumbell curl', undefined, 5)
    expect(found[0]?.id).toBe('Dumbbell_Bicep_Curl')
    for (const e of found) expect(`${e.name} ${(e.aliases ?? []).join(' ')}`).toMatch(/curl/i)
    for (const e of found) expect(e.equipment).toBe('dumbbell')
  })

  it('understands what people say rather than what the catalogue calls it', () => {
    const top = (q: string) => searchExercises(catalog, q)[0]?.id
    expect(top('ohp')).toBe('Standing_Military_Press')
    expect(top('rdl')).toBe('Romanian_Deadlift')
    expect(top('pec deck')).toBe('Butterfly')
    expect(top('pull up')).toBe('Pullups')
    expect(top('pull-ups')).toBe('Pullups')
    expect(top('deadlfit')).toBe('Barbell_Deadlift')
    expect(top('skull crushers')).toBe('EZ-Bar_Skullcrusher')
    expect(top('kb swing')).toBe('ember_kettlebell_swing')
    expect(top('treadmil')).toBe('Running_Treadmill')
    expect(top('row')).toBe('Bent_Over_Barbell_Row')
    expect(top('hip thrust')).toBe('Barbell_Hip_Thrust')
    expect(top('air bike')).toBe('Air_Bike')
    expect(ids(searchExercises(catalog, 'air bike'))).toContain('Fan_Bike')
  })

  it('lists the most common lifts for an empty query', () => {
    const first = ids(searchExercises(catalog, ''))
    expect(first).toHaveLength(30)
    expect(first.slice(0, 3)).toEqual(['Barbell_Bench_Press_-_Medium_Grip', 'Barbell_Squat', 'Barbell_Deadlift'])
    expect(ids(searchExercises(catalog, '   '))).toEqual(first)
  })

  it('applies filters to the default list', () => {
    const back = searchExercises(catalog, '', { muscleGroup: 'back', equipment: 'cable' }, 50)
    expect(back.length).toBeGreaterThan(5)
    expect(back[0]?.id).toBe('Wide-Grip_Lat_Pulldown')
    for (const e of back) expect(e.equipment).toBe('cable')
    const cardio = searchExercises(catalog, '', { muscleGroup: 'full_body' }, 100)
    expect(names(cardio)).toContain('Elliptical Trainer')
    for (const e of cardio) expect(e.category).toBe('cardio')
  })

  it('is fast enough to run on every keystroke', () => {
    const start = performance.now()
    for (let i = 0; i < 20; i++) searchExercises(catalog, 'dumbell shoulder pres')
    expect((performance.now() - start) / 20).toBeLessThan(25)
  })
})

/** Phrases a vision model produces for a photo, and the catalogue entries that are right for each. */
const MACHINE_PHRASES: [string, string[]][] = [
  ['chest press machine', ['Machine_Bench_Press']],
  ['pec deck', ['Butterfly']],
  ['lat pulldown', ['Wide-Grip_Lat_Pulldown']],
  ['leg extension', ['Leg_Extensions']],
  ['leg curl', ['Seated_Leg_Curl', 'Lying_Leg_Curls']],
  ['leg press', ['Leg_Press']],
  ['Smith machine squat', ['Smith_Machine_Squat']],
  ['cable crossover', ['Cable_Crossover']],
  ['assisted pull-up machine', ['ember_assisted_pull_up_machine']],
  ['hack squat', ['Hack_Squat']],
  ['seated row', ['Seated_Cable_Rows', 'ember_seated_row_machine']],
  ['shoulder press machine', ['Machine_Shoulder_Military_Press']],
  ['preacher curl machine', ['Machine_Preacher_Curls']],
  ['hip abductor', ['Thigh_Abductor']],
  ['hip adductor', ['Thigh_Adductor']],
  ['calf raise machine', ['Standing_Calf_Raises']],
  ['back extension', ['Hyperextensions_Back_Extensions']],
  ['ab crunch machine', ['Ab_Crunch_Machine']],
  ['glute kickback machine', ['ember_glute_kickback_machine']],
  ['treadmill', ['Running_Treadmill']],
  ['elliptical', ['Elliptical_Trainer']],
  ['stationary bike', ['Bicycling_Stationary']],
  ['rowing machine', ['Rowing_Stationary']],
  ['stair climber', ['Stairmaster']],
  ['battle ropes', ['Battling_Ropes']],
  ['kettlebell swing', ['ember_kettlebell_swing']],
  ['Lat Pull-Down Machine', ['Wide-Grip_Lat_Pulldown']],
  ['Seated Leg Curl Machine', ['Seated_Leg_Curl']],
  ['Hip Abduction Machine', ['Thigh_Abductor']],
  ['Pec Fly Machine', ['Butterfly']],
  ['Hammer Strength incline press', ['Leverage_Incline_Chest_Press']],
  ['Assault bike', ['Fan_Bike']],
]

describe('matchExercise on the real catalogue', () => {
  it.each(MACHINE_PHRASES)('"%s" is matched to the right entry', (phrase, expected) => {
    const matches = matchExercise(catalog, [{ name: phrase }])
    expect(expected).toContain(matches[0]?.exercise.id)
    expect(matches[0]?.score).toBeGreaterThanOrEqual(0.9)
  })

  it('covers at least 25 machine phrases', () => {
    expect(MACHINE_PHRASES.length).toBeGreaterThanOrEqual(25)
  })

  it('returns scores between 0 and 1, best first, without duplicates', () => {
    const matches = matchExercise(catalog, [{ name: 'leg curl', equipment: 'machine', muscles: ['hamstrings'] }, { name: 'lying leg curl' }, { name: 'leg curl' }], 10)
    expect(matches).toHaveLength(10)
    expect(new Set(matches.map((m) => m.exercise.id)).size).toBe(10)
    for (let i = 0; i < matches.length; i++) {
      const score = matches[i]?.score ?? -1
      expect(score).toBeGreaterThan(0)
      expect(score).toBeLessThanOrEqual(1)
      if (i > 0) expect(score).toBeLessThanOrEqual(matches[i - 1]?.score ?? 0)
    }
  })

  it('uses equipment and muscles to choose between similar names', () => {
    expect(matchExercise(catalog, [{ name: 'glute kickback' }])[0]?.exercise.id).toBe('Glute_Kickback')
    expect(matchExercise(catalog, [{ name: 'glute kickback', equipment: 'machine', muscles: ['glutes'] }])[0]?.exercise.id).toBe('ember_glute_kickback_machine')
    expect(matchExercise(catalog, [{ name: 'glute kickback', equipment: 'cable' }])[0]?.exercise.id).toBe('One-Legged_Cable_Kickback')
    expect(matchExercise(catalog, [{ name: 'curl', equipment: 'barbell', muscles: ['biceps'] }])[0]?.exercise.id).toBe('Barbell_Curl')
    expect(matchExercise(catalog, [{ name: 'curl', equipment: 'machine', muscles: ['hamstrings'] }])[0]?.exercise.equipment).toBe('machine')
  })

  it('falls back to equipment and muscles when the name says nothing', () => {
    const matches = matchExercise(catalog, [{ name: 'unidentified apparatus', equipment: 'machine', muscles: ['pecs'] }])
    expect(matches.length).toBeGreaterThan(0)
    for (const m of matches) {
      expect(m.exercise.equipment).toBe('machine')
      expect(m.exercise.primaryMuscles).toContain('chest')
      expect(m.score).toBeLessThan(0.5)
    }
  })

  it('prefers earlier guesses', () => {
    const matches = matchExercise(catalog, [{ name: 'leg extension' }, { name: 'leg press' }])
    expect(matches.slice(0, 2).map((m) => m.exercise.id)).toEqual(['Leg_Extensions', 'Leg_Press'])
    expect(matches[1]?.score).toBeCloseTo(0.92, 5)
  })

  it('returns nothing for nonsense, an empty list of guesses or bad input', () => {
    expect(matchExercise(catalog, [{ name: 'qwertyuiop zxcvbnm' }])).toEqual([])
    expect(matchExercise(catalog, [])).toEqual([])
    expect(matchExercise(catalog, [{ name: '' }])).toEqual([])
    expect(matchExercise([], [{ name: 'leg press' }])).toEqual([])
    expect(matchExercise(catalog, [{ name: 'leg press' }], 0)).toEqual([])
    expect(matchExercise(catalog, undefined as unknown as [])).toEqual([])
    expect(matchExercise(catalog, [null as unknown as { name: string }, { name: 42 as unknown as string }])).toEqual([])
  })

  it('accepts the AI layer\'s richer guess objects', () => {
    const guesses = [{ name: 'Lat Pulldown', equipment: 'cable', muscles: ['lats', 'biceps'], confidence: 0.9 }]
    const top = matchExercise(catalog, guesses, 3)[0]
    expect(top?.exercise.id).toBe('Wide-Grip_Lat_Pulldown')
    expect(top?.score).toBeGreaterThan(0.95)
  })
})
