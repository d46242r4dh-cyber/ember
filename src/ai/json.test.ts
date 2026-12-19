import { describe, expect, it } from 'vitest'
import { bool, confidence, extractJson, isRecord, list, num, str, strictSchema, strings } from './json'

describe('extractJson', () => {
  it('parses plain JSON', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 })
    expect(extractJson('  [1, 2]\n')).toEqual([1, 2])
  })

  it('reads JSON inside a code fence, with or without the language', () => {
    expect(extractJson('Here you go:\n```json\n{"a": 1}\n```\nEnjoy.')).toEqual({ a: 1 })
    expect(extractJson('```\n{"a": 2}\n```')).toEqual({ a: 2 })
    expect(extractJson('```json\n{"a": 3}')).toEqual({ a: 3 })
  })

  it('finds the object inside surrounding prose', () => {
    expect(extractJson('Sure! {"a": {"b": [1, 2]}} Let me know if {this} helps.')).toEqual({ a: { b: [1, 2] } })
    expect(extractJson('Use {curly} braces: {"a": 1}')).toEqual({ a: 1 })
  })

  it('is not fooled by brackets inside strings', () => {
    expect(extractJson('Answer: {"note": "a } and a { and a \\" quote", "n": 1} done')).toEqual({ note: 'a } and a { and a " quote', n: 1 })
  })

  it('drops the thinking some models print first', () => {
    expect(extractJson('<think>maybe {"draft": true}</think>\n{"a": 1}')).toEqual({ a: 1 })
    expect(extractJson('<think>never finished {"draft": true}')).toBeUndefined()
  })

  it('repairs a trailing comma', () => {
    expect(extractJson('{"a": [1, 2,], "b": 2,}')).toEqual({ a: [1, 2], b: 2 })
  })

  it('unwraps JSON that was encoded twice', () => {
    expect(extractJson(JSON.stringify(JSON.stringify({ a: 1 })))).toEqual({ a: 1 })
  })

  it('never returns a fragment of an answer that was cut off', () => {
    expect(extractJson('{"title":"x","items":[{"name":"rice","kcal":200},{"name":"chi')).toBeUndefined()
    expect(extractJson('{"assumptions":["a","b"],"items":[{"na')).toBeUndefined()
    expect(extractJson('```json\n{"items":[{"name":"rice"}')).toBeUndefined()
  })

  it('returns undefined for nothing useful', () => {
    expect(extractJson('')).toBeUndefined()
    expect(extractJson('   ')).toBeUndefined()
    expect(extractJson('I cannot help with that.')).toBeUndefined()
    expect(extractJson('{not json}')).toBeUndefined()
  })
})

describe('num', () => {
  it('passes finite numbers and rejects the rest', () => {
    expect(num(12.5)).toBe(12.5)
    expect(num(Number.NaN, 7)).toBe(7)
    expect(num(Number.POSITIVE_INFINITY, 7)).toBe(7)
    expect(num(null, 7)).toBe(7)
    expect(num(undefined)).toBe(0)
    expect(num({}, 3)).toBe(3)
    expect(num(true, 3)).toBe(3)
  })

  it('reads numbers out of text', () => {
    expect(num('180 g')).toBe(180)
    expect(num('about 250 kcal')).toBe(250)
    expect(num(' 12.5 ')).toBe(12.5)
    expect(num('-1')).toBe(-1)
    expect(num('1e3')).toBe(1000)
    expect(num('.5 cup')).toBe(0.5)
    expect(num('<1 g')).toBe(1)
    expect(num('2-3 slices')).toBe(2)
    expect(num('34.07s')).toBe(34.07)
    expect(num('n/a', 9)).toBe(9)
    expect(num('', 9)).toBe(9)
    expect(num('Infinity', 9)).toBe(9)
  })

  it('tells a decimal comma from a thousands separator', () => {
    expect(num('1,5')).toBe(1.5)
    expect(num('0,250 g')).toBe(0.25)
    expect(num('1,200 kcal')).toBe(1200)
    expect(num('12,345,678')).toBe(12345678)
    expect(num('1,234.5')).toBe(1234.5)
    expect(num('1.234,5')).toBe(1234.5)
    expect(num('2.500.000')).toBe(2500000)
    expect(num('5, then more')).toBe(5)
  })

  it('reads household fractions but not ratios', () => {
    expect(num('1/2 cup')).toBe(0.5)
    expect(num('1 1/2 cups')).toBe(1.5)
    expect(num('½')).toBe(0.5)
    expect(num('1½ slices')).toBe(1.5)
    expect(num('3/4')).toBe(0.75)
    expect(num('120/80')).toBe(120)
  })
})

describe('str, bool, list, strings', () => {
  it('str trims strings and accepts finite numbers', () => {
    expect(str('  hi ')).toBe('hi')
    expect(str(4)).toBe('4')
    expect(str(Number.NaN, 'x')).toBe('x')
    expect(str(null, 'x')).toBe('x')
    expect(str(['a'])).toBe('')
  })

  it('bool accepts the usual spellings', () => {
    expect(bool(true)).toBe(true)
    expect(bool('false', true)).toBe(false)
    expect(bool('True')).toBe(true)
    expect(bool(' yes ')).toBe(true)
    expect(bool('no', true)).toBe(false)
    expect(bool(1)).toBe(true)
    expect(bool(0, true)).toBe(false)
    expect(bool('maybe', true)).toBe(true)
    expect(bool(null)).toBe(false)
  })

  it('list and isRecord guard shapes', () => {
    expect(list([1])).toEqual([1])
    expect(list('x')).toEqual([])
    expect(list(null)).toEqual([])
    expect(isRecord({})).toBe(true)
    expect(isRecord([])).toBe(false)
    expect(isRecord(null)).toBe(false)
  })

  it('strings keeps non-empty strings, capped in count and length', () => {
    expect(strings(['a', '', '  ', 3, null, { x: 1 }, 'b', 'c'], 3)).toEqual(['a', '3', 'b'])
    expect(strings('just one', 3)).toEqual(['just one'])
    expect(strings(undefined, 3)).toEqual([])
    const long = strings(['x'.repeat(50)], 1, 10)[0] ?? ''
    expect(long).toHaveLength(10)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('confidence', () => {
  it('accepts fractions, percentages and words, and clamps', () => {
    expect(confidence(0.8)).toBe(0.8)
    expect(confidence(80)).toBe(0.8)
    expect(confidence('85%')).toBe(0.85)
    expect(confidence('0.4')).toBe(0.4)
    expect(confidence('high')).toBe(0.85)
    expect(confidence('Medium')).toBe(0.6)
    expect(confidence('low')).toBe(0.3)
    expect(confidence(-2)).toBe(0)
    expect(confidence(1000)).toBe(1)
    expect(confidence(undefined)).toBe(0.5)
    expect(confidence('sure', 0.2)).toBe(0.2)
    expect(confidence(Number.NaN, 0.1)).toBe(0.1)
  })
})

describe('strictSchema', () => {
  it('closes every object and requires every property, at any depth', () => {
    const out = strictSchema({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'd' },
        items: { type: 'array', items: { type: 'object', properties: { n: { type: 'number' }, tag: { type: 'string', enum: ['a'] } }, required: ['n'] } },
      },
      required: [],
    })
    expect(out).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['name', 'items'],
      properties: {
        name: { type: 'string', description: 'd' },
        items: {
          type: 'array',
          items: { type: 'object', additionalProperties: false, required: ['n', 'tag'], properties: { n: { type: 'number' }, tag: { type: 'string', enum: ['a'] } } },
        },
      },
    })
  })

  it('does not change the schema it was given', () => {
    const schema = { type: 'object' as const, properties: { a: { type: 'number' as const } }, required: [] }
    strictSchema(schema)
    expect(schema).toEqual({ type: 'object', properties: { a: { type: 'number' } }, required: [] })
  })
})
