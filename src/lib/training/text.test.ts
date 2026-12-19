import { describe, expect, it } from 'vitest'
import { normalizeText, tokenize, withinOneEdit } from './text'

describe('normalizeText', () => {
  it('drops case, accents and punctuation', () => {
    expect(normalizeText('  Plié  Squat! ')).toBe('plie squat')
    expect(normalizeText("Farmer's Walk")).toBe('farmers walk')
    expect(normalizeText('3/4 Sit-Up')).toBe('3 4 sit up')
    expect(normalizeText('')).toBe('')
  })
})

describe('tokenize', () => {
  it('makes the spellings of one word the same token', () => {
    expect(tokenize('Pull-Ups')).toEqual(['pullup'])
    expect(tokenize('pull up')).toEqual(['pullup'])
    expect(tokenize('Pullups')).toEqual(['pullup'])
    expect(tokenize('Lat Pull-Down')).toEqual(tokenize('lat pulldown'))
    expect(tokenize('dead lift')).toEqual(['deadlift'])
    expect(tokenize('e-z curl bar')).toEqual(['ez', 'curl', 'bar'])
    expect(tokenize('T-Bar Row')).toEqual(['tbar', 'row'])
  })

  it('strips plurals without mangling words that end in s', () => {
    expect(tokenize('Hammer Curls')).toEqual(['hammer', 'curl'])
    expect(tokenize('Crunches')).toEqual(['crunch'])
    expect(tokenize('Dumbbell Flyes')).toEqual(['dumbbell', 'fly'])
    expect(tokenize('Leg Press')).toEqual(['leg', 'press'])
    expect(tokenize('Standing Calf Raises')).toEqual(['standing', 'calf', 'raise'])
    expect(tokenize('calves')).toEqual(['calf'])
    expect(tokenize('Triceps')).toEqual(tokenize('tricep'))
    expect(tokenize('abs')).toEqual(['ab'])
  })

  it('expands gym shorthand and drops "and"', () => {
    expect(tokenize('db press')).toEqual(['dumbbell', 'press'])
    expect(tokenize('KB swing')).toEqual(['kettlebell', 'swing'])
    expect(tokenize('Clean and Jerk')).toEqual(['clean', 'jerk'])
    expect(tokenize('pec dec')).toEqual(['pec', 'deck'])
    expect(tokenize('hip abduction')).toEqual(tokenize('hip abductor'))
  })

  it('is safe on empty input and on words that are object property names', () => {
    expect(tokenize('')).toEqual([])
    expect(tokenize(' - / ')).toEqual([])
    expect(tokenize('constructor toString')).toEqual(['constructor', 'tostring'])
  })
})

describe('withinOneEdit', () => {
  it('accepts one substitution, insertion, deletion or swap', () => {
    expect(withinOneEdit('dumbbell', 'dumbbell')).toBe(true)
    expect(withinOneEdit('dumbell', 'dumbbell')).toBe(true)
    expect(withinOneEdit('dumbbbell', 'dumbbell')).toBe(true)
    expect(withinOneEdit('dumbball', 'dumbbell')).toBe(true)
    expect(withinOneEdit('deadlfit', 'deadlift')).toBe(true)
    expect(withinOneEdit('squat', 'squats')).toBe(true)
  })

  it('rejects two or more edits', () => {
    expect(withinOneEdit('dumbel', 'dumbbell')).toBe(false)
    expect(withinOneEdit('bench', 'branch')).toBe(false)
    expect(withinOneEdit('curl', 'press')).toBe(false)
    expect(withinOneEdit('abcd', 'badc')).toBe(false)
    expect(withinOneEdit('', 'ab')).toBe(false)
  })
})
