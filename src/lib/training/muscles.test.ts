import { describe, expect, it } from 'vitest'
import { canonicalEquipment, CATALOG_MUSCLES, catalogMusclesFor, EQUIPMENT_LABEL, equipmentLabel, MUSCLE_GROUP_LABEL, MUSCLE_GROUPS, MUSCLE_TO_GROUP, muscleGroupOf, muscleGroupOfMuscle, muscleGroupsOf } from './muscles'

describe('muscle groups', () => {
  it('has ten groups, each with a label', () => {
    expect(MUSCLE_GROUPS).toHaveLength(10)
    for (const g of MUSCLE_GROUPS) expect(MUSCLE_GROUP_LABEL[g]).toBeTruthy()
  })

  it('maps every catalogue muscle to a group', () => {
    for (const m of CATALOG_MUSCLES) expect(MUSCLE_GROUPS).toContain(MUSCLE_TO_GROUP[m])
    expect(muscleGroupOfMuscle('lats')).toBe('back')
    expect(muscleGroupOfMuscle('Quadriceps')).toBe('quads')
    expect(muscleGroupOfMuscle('abdominals')).toBe('core')
    expect(muscleGroupOfMuscle('triceps')).toBe('arms')
    expect(muscleGroupOfMuscle('abductors')).toBe('glutes')
    expect(muscleGroupOfMuscle('pecs')).toBe('chest')
    expect(muscleGroupOfMuscle('nonsense')).toBeNull()
    expect(muscleGroupOfMuscle('constructor')).toBeNull()
  })

  it('files an exercise under its first primary muscle, and cardio under full body', () => {
    expect(muscleGroupOf({ primaryMuscles: ['chest'], category: 'strength' })).toBe('chest')
    expect(muscleGroupOf({ primaryMuscles: ['quadriceps'], category: 'cardio' })).toBe('full_body')
    expect(muscleGroupOf({ primaryMuscles: [] })).toBe('full_body')
    expect(muscleGroupOf({})).toBe('full_body')
    expect(muscleGroupOf({ primaryMuscles: ['mystery', 'biceps'] })).toBe('arms')
  })

  it('lists every group trained directly, once', () => {
    expect(muscleGroupsOf({ primaryMuscles: ['glutes', 'hamstrings', 'quadriceps'] })).toEqual(['glutes', 'hamstrings', 'quads'])
    expect(muscleGroupsOf({ primaryMuscles: ['biceps', 'forearms'] })).toEqual(['arms'])
    expect(muscleGroupsOf({ primaryMuscles: ['quadriceps'], category: 'cardio' })).toEqual(['full_body'])
    expect(muscleGroupsOf({ primaryMuscles: undefined })).toEqual(['full_body'])
  })

  it('understands common muscle words', () => {
    expect(catalogMusclesFor('Pecs')).toEqual(['chest'])
    expect(catalogMusclesFor('quads')).toEqual(['quadriceps'])
    expect(catalogMusclesFor('lower back')).toEqual(['lower back'])
    expect(catalogMusclesFor('back')).toContain('lats')
    expect(catalogMusclesFor('wings')).toEqual([])
  })
})

describe('equipment', () => {
  it('maps free text to catalogue values', () => {
    expect(canonicalEquipment('Dumbbells')).toBe('dumbbell')
    expect(canonicalEquipment('kettlebells')).toBe('kettlebell')
    expect(canonicalEquipment('Smith machine')).toBe('machine')
    expect(canonicalEquipment('cable machine')).toBe('cable')
    expect(canonicalEquipment('Bodyweight')).toBe('body only')
    expect(canonicalEquipment('none')).toBe('body only')
    expect(canonicalEquipment('e-z curl bar')).toBe('e-z curl bar')
    expect(canonicalEquipment('EZ bar')).toBe('e-z curl bar')
    expect(canonicalEquipment('resistance band')).toBe('bands')
    expect(canonicalEquipment('body only')).toBe('body only')
    expect(canonicalEquipment('a sofa')).toBeUndefined()
    expect(canonicalEquipment('')).toBeUndefined()
    expect(canonicalEquipment(undefined)).toBeUndefined()
    expect(canonicalEquipment('constructor')).toBeUndefined()
  })

  it('labels equipment for display', () => {
    expect(equipmentLabel('body only')).toBe('Bodyweight')
    expect(equipmentLabel('e-z curl bar')).toBe('EZ bar')
    expect(equipmentLabel('kettlebells')).toBe('Kettlebell')
    expect(equipmentLabel('trx straps')).toBe('Trx straps')
    expect(equipmentLabel(undefined)).toBe('')
    expect(Object.keys(EQUIPMENT_LABEL)).toContain('machine')
  })
})
