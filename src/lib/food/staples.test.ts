import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { kcalFromMacros } from '@/lib/nutrients'
import { decodeStaples, loadStaples, normalizeFoodName, resetStaplesCache, searchStaples, type StapleFood } from './staples'

const rawFile = readFileSync('public/data/foods.json', 'utf8')
const foods = decodeStaples(JSON.parse(rawFile))
const meta = JSON.parse(readFileSync('public/data/foods.meta.json', 'utf8')) as { foods: number; sourceCommit: string; sourceUrl: string; gzipBytes: number }

const names = (query: string, limit = 25) => searchStaples(foods, query, limit).map((f) => f.name)
const first = (query: string) => names(query, 1)[0]

/** Position of the first result whose name matches, or Infinity when none does. */
function position(query: string, pattern: RegExp): number {
  const index = names(query, 50).findIndex((n) => pattern.test(n))
  return index < 0 ? Infinity : index
}

describe('the built food table', () => {
  it('holds between 1,500 and 2,500 foods and matches its meta file', () => {
    expect(foods.length).toBeGreaterThanOrEqual(1500)
    expect(foods.length).toBeLessThanOrEqual(2500)
    expect(meta.foods).toBe(foods.length)
    expect(meta.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(meta.sourceUrl).toContain(meta.sourceCommit)
    expect(meta.gzipBytes).toBeLessThan(450_000)
  })

  it('decodes every row of the file', () => {
    expect(foods.length).toBe((JSON.parse(rawFile) as { foods: unknown[] }).foods.length)
  })

  it('has unique ids and unique names', () => {
    expect(new Set(foods.map((f) => f.id)).size).toBe(foods.length)
    expect(new Set(foods.map((f) => normalizeFoodName(f.name))).size).toBe(foods.length)
  })

  it('has only finite, plausible per-100 g numbers', () => {
    for (const f of foods) {
      const n = f.per100g
      for (const value of Object.values(n)) expect(Number.isFinite(value) && value >= 0, f.name).toBe(true)
      expect(n.kcal, f.name).toBeLessThanOrEqual(902)
      expect(n.proteinG + n.carbsG + n.fatG + (n.alcoholG ?? 0), f.name).toBeLessThanOrEqual(101)
      expect(n.satFatG ?? 0, f.name).toBeLessThanOrEqual(n.fatG + 0.6)
      expect(n.sugarG ?? 0, f.name).toBeLessThanOrEqual(n.carbsG + 0.6)
      expect(f.pop >= 1 && f.pop <= 99, f.name).toBe(true)
      for (const p of f.portions) {
        expect(p.label.length, f.name).toBeGreaterThan(0)
        expect(Number.isFinite(p.grams) && p.grams > 0 && p.grams <= 1000, `${f.name}: ${p.label}`).toBe(true)
      }
    }
  })

  it('keeps stated energy within the build rule of the Atwater estimate (4/4/9/7)', () => {
    for (const f of foods) {
      const gap = Math.abs(f.per100g.kcal - kcalFromMacros(f.per100g))
      const allowed = Math.max(40, 0.25 * f.per100g.kcal)
      expect(gap, `${f.name}: ${f.per100g.kcal} kcal stated`).toBeLessThanOrEqual(allowed + 0.5)
    }
  })

  it('carries well-known reference values', () => {
    const byName = new Map(foods.map((f) => [f.name, f]))
    const chicken = byName.get('Chicken breast, roasted') as StapleFood
    expect(chicken.usda).toBe('Chicken, broilers or fryers, breast, meat only, cooked, roasted')
    expect(chicken.per100g).toMatchObject({ kcal: 165, proteinG: 31.02, carbsG: 0, fatG: 3.57 })
    expect(chicken.portions).toContainEqual({ label: '1 cup, chopped or diced', grams: 140 })
    expect(byName.get('Banana, raw')?.per100g.kcal).toBe(89)
    expect(byName.get('Butter, salted')?.per100g.kcal).toBe(717)
    expect(byName.get('Egg, whole, raw')?.per100g.kcal).toBe(143)
    expect(byName.get('Olive oil')?.per100g.fatG).toBe(100)
    expect(byName.get('Beer, regular')?.per100g.alcoholG).toBeGreaterThan(3)
  })
})

describe('decodeStaples', () => {
  it('rejects unknown formats', () => {
    expect(() => decodeStaples(null)).toThrow()
    expect(() => decodeStaples({ v: 2, foods: [] })).toThrow()
    expect(() => decodeStaples({ v: 1 })).toThrow()
  })

  it('skips malformed rows and clamps wild numbers', () => {
    const decoded = decodeStaples({
      v: 1,
      foods: [
        [1, 'Good', '', 50, 100, 10, 10, 2, null, null, null, null, 0, ['1 cup', 100, '1 bad', -5, 7, 7]],
        [2, '', '', 50, 100, 1, 1, 1, null, null, null, null, 0, []],
        [3, 'No energy', '', 50, null, 1, 1, 1, null, null, null, null, 0, []],
        'nonsense',
        [4, 'Wild', 'Original', 500, 5000, Infinity, -3, 400, 1e9, null, null, 1e9, 0, null],
      ],
    })
    expect(decoded.map((f) => f.name)).toEqual(['Good', 'Wild'])
    expect(decoded[0]).toEqual({ id: 1, name: 'Good', usda: 'Good', pop: 50, per100g: { kcal: 100, proteinG: 10, carbsG: 10, fatG: 2 }, portions: [{ label: '1 cup', grams: 100 }] })
    expect(decoded[1]).toEqual({ id: 4, name: 'Wild', usda: 'Original', pop: 99, per100g: { kcal: 902, proteinG: 0, carbsG: 0, fatG: 100, fiberG: 100, sodiumMg: 40000 }, portions: [] })
  })
})

describe('searchStaples', () => {
  // What a person expects to see first when they type the everyday word.
  const top: [string, string][] = [
    ['egg', 'Egg, whole, raw'],
    ['eggs', 'Egg, whole, raw'],
    ['rice', 'White rice, cooked'],
    ['brown rice', 'Brown rice, cooked'],
    ['milk', 'Whole milk'],
    ['chicken', 'Chicken breast, roasted'],
    ['chicken breast', 'Chicken breast, roasted'],
    ['banana', 'Banana, raw'],
    ['apple', 'Apple, raw, with skin'],
    ['oats', 'Oats, rolled, dry (oatmeal)'],
    ['oatmeal', 'Oatmeal, cooked with water'],
    ['bread', 'White bread'],
    ['olive oil', 'Olive oil'],
    ['peanut butter', 'Peanut butter, smooth'],
    ['salmon', 'Salmon, Atlantic, farmed, cooked'],
    ['potato', 'Potato, baked, with skin'],
    ['sweet potato', 'Sweet potato, baked'],
    ['pasta', 'Pasta, cooked'],
    ['cheddar', 'Cheddar cheese'],
    ['greek yogurt', 'Greek yogurt, plain, nonfat'],
    ['almonds', 'Almonds'],
    ['avocado', 'Avocado, raw'],
    ['beer', 'Beer, regular'],
    ['coffee', 'Coffee, brewed'],
    ['butter', 'Butter, salted'],
    ['ground beef', 'Ground beef, 85% lean, patty, broiled'],
    ['tuna', 'Tuna, light, canned in water'],
    ['broccoli', 'Broccoli, raw'],
    ['tomato', 'Tomato, raw'],
    ['tomatoes', 'Tomato, raw'],
    ['orange juice', 'Orange juice'],
    ['orange', 'Orange, raw'],
    ['bacon', 'Bacon, pan-fried'],
    ['water', 'Water, tap'],
    ['strawberries', 'Strawberries, raw'],
    ['cottage cheese', 'Cottage cheese, creamed (4% fat)'],
    ['big mac', "McDonald's Big Mac"],
    ['garbanzo', 'Chickpeas (garbanzo beans), boiled'],
    ['CHEDDAR  ', 'Cheddar cheese'],
    ['whol mil', 'Whole milk'],
  ]

  it.each(top)('"%s" finds %s first', (query, expected) => {
    expect(first(query)).toBe(expected)
  })

  it('puts whole eggs before egg substitute and eggplant', () => {
    expect(position('egg', /^Egg, (whole|fried|scrambled|hard-boiled)/)).toBe(0)
    expect(position('egg', /^Egg, whole/)).toBeLessThan(position('egg', /substitute/i))
    expect(position('egg', /^Egg white/)).toBeLessThan(position('egg', /^Eggplant/))
  })

  it('puts cooked white and brown rice before other rice products', () => {
    expect(names('rice', 2)).toEqual(['White rice, cooked', 'Brown rice, cooked'])
    expect(position('rice', /^Brown rice, cooked$/)).toBeLessThan(position('rice', /bran|cake|noodle|flour|cracker/i))
  })

  it('puts milk before milkshakes and milk chocolate', () => {
    const result = names('milk', 4)
    expect(result).toEqual(['Whole milk', 'Reduced fat milk, 2%', 'Lowfat milk, 1%', 'Skim milk, nonfat'])
    expect(position('milk', /^Whole milk$/)).toBeLessThan(position('milk', /^Milkshake/))
    expect(position('milk', /^Milkshake/)).toBeLessThan(Infinity)
  })

  it('finds chicken breast for "chicken" and keeps other cuts close', () => {
    expect(names('chicken', 3).every((n) => n.startsWith('Chicken breast'))).toBe(true)
    expect(position('chicken', /^Chicken thigh/)).toBeLessThan(8)
  })

  it('prefers the plain food to products made from it', () => {
    expect(position('butter', /^Butter, salted$/)).toBeLessThan(position('butter', /^Peanut butter/))
    expect(position('butter', /^Peanut butter/)).toBeLessThan(position('butter', /^Butternut/))
    expect(position('potato', /^Potato, baked/)).toBeLessThan(position('potato', /chips/i))
    expect(position('apple', /^Apple, raw/)).toBeLessThan(position('apple', /juice|sauce|pie/i))
    expect(position('peas', /^Green peas/)).toBe(0)
    expect(position('peas', /^Peanut/)).toBe(Infinity)
    expect(position('water', /^Water, /)).toBeLessThan(position('water', /^Watermelon/))
  })

  it('reaches foods through the original USDA wording', () => {
    expect(names('broilers fryers')[0]).toMatch(/^Chicken/)
    expect(names('frankfurter')[0]).toMatch(/^Hot dog/)
    expect(position('salad', /^Tuna salad$/)).toBeLessThan(position('salad', /^Olive oil$/))
    expect(position('salad', /^Olive oil$/)).toBeLessThan(Infinity)
  })

  it('handles empty, unmatched and odd input', () => {
    expect(searchStaples(foods, '')).toEqual([])
    expect(searchStaples(foods, '   ,;  ')).toEqual([])
    expect(searchStaples(foods, 'zzzzqq')).toEqual([])
    expect(searchStaples(foods, 'egg', 0)).toEqual([])
    expect(searchStaples(foods, 'egg', NaN).length).toBe(25)
    expect(searchStaples(foods, 'a').length).toBe(25)
    expect(searchStaples(foods, 'chicken', 5).length).toBe(5)
    expect(first('caf\u00e9')).toBe(first('cafe'))
    expect(names('2%', 1)).toEqual(['Reduced fat milk, 2%'])
  })

  it('is deterministic and does not reorder the list it is given', () => {
    const before = foods.map((f) => f.id)
    expect(names('cheese')).toEqual(names('cheese'))
    expect(foods.map((f) => f.id)).toEqual(before)
  })
})

describe('loadStaples', () => {
  afterEach(() => resetStaplesCache())

  it('fetches once, shares the result and retries after a failure', async () => {
    const failing = vi.fn(async () => {
      throw new TypeError('offline')
    })
    await expect(loadStaples(failing as unknown as typeof fetch)).rejects.toThrow('offline')

    const notOk = vi.fn(async () => new Response('nope', { status: 503 }))
    await expect(loadStaples(notOk as unknown as typeof fetch)).rejects.toThrow('503')

    const working = vi.fn(async (_url: RequestInfo | URL) => new Response(rawFile, { status: 200 }))
    const a = loadStaples(working as unknown as typeof fetch)
    const b = loadStaples(working as unknown as typeof fetch)
    expect(a).toBe(b)
    expect((await a).length).toBe(foods.length)
    await loadStaples(working as unknown as typeof fetch)
    expect(working).toHaveBeenCalledTimes(1)
    expect(String(working.mock.calls[0]?.[0])).toMatch(/data\/foods\.json$/)
  })
})
