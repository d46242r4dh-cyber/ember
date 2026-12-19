import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import type { FoodItem, MealEntry, Nutrients, SavedFood } from '@/lib/types'
import { mapOffProduct } from './off'
import { defaultAmount, gramsForHit, hitToItem, nutrientsForHit, rankLocal, savedToHit, searchLocal, stapleToHit, type FoodHit } from './search'
import { decodeStaples, resetStaplesCache, type StapleFood } from './staples'

const rawFoods = readFileSync('public/data/foods.json', 'utf8')
const staples = decodeStaples(JSON.parse(rawFoods))
const staple = (name: string): StapleFood => {
  const found = staples.find((s) => s.name === name)
  if (!found) throw new Error(`No staple called ${name}`)
  return found
}

const NOW = new Date(2026, 11, 19, 12, 0).getTime()
const DAY = 86_400_000

function localDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function item(name: string, over: Partial<FoodItem> = {}): FoodItem {
  return { id: `i-${name}-${Math.random()}`, name, quantity: 100, unit: 'g', grams: 100, nutrients: { kcal: 100, proteinG: 5, carbsG: 10, fatG: 4 }, source: 'manual', ...over }
}

function meal(daysAgo: number, items: FoodItem[]): MealEntry {
  const time = NOW - daysAgo * DAY
  return { id: `m-${daysAgo}-${Math.random()}`, date: localDate(time), time, slot: 'lunch', title: 'Meal', items, totals: { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 }, createdAt: time, updatedAt: time }
}

function saved(name: string, over: Partial<SavedFood> = {}): SavedFood {
  const items = [item('Rolled oats', { quantity: 60, grams: 60, nutrients: { kcal: 228, proteinG: 8, carbsG: 40, fatG: 4 } }), item('Whole milk', { quantity: 240, grams: 240, nutrients: { kcal: 146, proteinG: 8, carbsG: 12, fatG: 8 } })]
  return { id: `s-${name}`, name, items, totals: { kcal: 374, proteinG: 16, carbsG: 52, fatG: 12 }, favorite: false, uses: 0, lastUsed: NOW, createdAt: NOW, ...over }
}

const finite = (n: Nutrients) => Object.values(n).every((v) => Number.isFinite(v) && v >= 0)

describe('hitToItem', () => {
  const chicken = stapleToHit(staple('Chicken breast, roasted'))

  it('scales per-100 g values by the mass of a household portion', () => {
    const made = hitToItem(chicken, { quantity: 1, unit: 'cup, chopped or diced' })
    expect(made).toMatchObject({ name: 'Chicken breast, roasted', quantity: 1, unit: 'cup, chopped or diced', grams: 140, source: 'search' })
    // 165 kcal and 31.02 g protein per 100 g, x 1.4
    expect(made.nutrients).toMatchObject({ kcal: 231, proteinG: 43.4, carbsG: 0, fatG: 5 })
    expect(made.per100g).toEqual(chicken.per100g)
    expect(made.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(made.barcode).toBeUndefined()
  })

  it('scales by grams and ounces', () => {
    expect(hitToItem(chicken, { quantity: 250, unit: 'g' })).toMatchObject({ quantity: 250, unit: 'g', grams: 250, nutrients: { kcal: 413, proteinG: 77.6 } })
    const ounces = hitToItem(chicken, { quantity: 6, unit: 'Ounces' })
    expect(ounces).toMatchObject({ quantity: 6, unit: 'oz', grams: 170.1 })
    expect(ounces.nutrients.kcal).toBe(Math.round(165 * 1.70097))
    expect(hitToItem(chicken, { quantity: 0.5, unit: 'breast' })).toMatchObject({ grams: 86, nutrients: { kcal: 142 } })
  })

  it('is linear in the quantity and gives fresh ids', () => {
    const one = hitToItem(chicken, { quantity: 1, unit: 'cup' })
    const three = hitToItem(chicken, { quantity: 3, unit: 'cup' })
    expect(three.grams).toBe(420)
    expect(three.nutrients.kcal).toBe(693)
    expect(three.nutrients.proteinG).toBeCloseTo(one.nutrients.proteinG * 3, 0)
    expect(three.id).not.toBe(one.id)
    expect(hitToItem(chicken, { quantity: 0, unit: 'g' }).nutrients).toEqual({ kcal: 0, proteinG: 0, carbsG: 0, fatG: 0, fiberG: 0, sugarG: 0, satFatG: 0, sodiumMg: 0 })
  })

  it('carries optional nutrients through and leaves unmeasured ones out', () => {
    const banana = hitToItem(stapleToHit(staple('Banana, raw')), { quantity: 1, unit: 'medium' })
    expect(banana.grams).toBe(118)
    expect(banana.nutrients).toEqual({ kcal: 105, proteinG: 1.3, carbsG: 27, fatG: 0.4, fiberG: 3.1, sugarG: 14.4, satFatG: 0.1, sodiumMg: 1 })
    const beer = hitToItem(stapleToHit(staple('Beer, regular')), { quantity: 355, unit: 'g' })
    expect(beer.nutrients.alcoholG).toBeGreaterThan(10)
  })

  it('falls back to the default amount when the unit means nothing for this food', () => {
    expect(gramsForHit(chicken, { quantity: 2, unit: 'slices' })).toBeNull()
    expect(nutrientsForHit(chicken, { quantity: 2, unit: 'slices' })).toBeNull()
    const made = hitToItem(chicken, { quantity: 2, unit: 'slices' })
    expect(made).toMatchObject({ quantity: 1, unit: 'cup, chopped or diced', grams: 140, nutrients: { kcal: 231 } })
    for (const quantity of [NaN, Infinity, -2, 1e12]) {
      const safe = hitToItem(chicken, { quantity, unit: 'g' })
      expect(safe).toMatchObject({ quantity: 1, grams: 140 })
      expect(finite(safe.nutrients)).toBe(true)
    }
  })

  it('uses a product serving, counted the way the pack counts it', () => {
    const biscuits = mapOffProduct({ code: '7622210449283', product_name: 'Chocolate biscuits', brands: 'Acme', serving_size: '2 biscuits (25g)', nutriments: { 'energy-kcal_100g': 480, proteins_100g: 6, carbohydrates_100g: 68, fat_100g: 20 } }, { scanned: true }) as FoodHit
    expect(defaultAmount(biscuits)).toEqual({ quantity: 2, unit: 'biscuits' })
    const made = hitToItem(biscuits, { quantity: 4, unit: 'biscuits' })
    expect(made).toMatchObject({ name: 'Chocolate biscuits', brand: 'Acme', quantity: 4, unit: 'biscuits', grams: 50, source: 'barcode', barcode: '7622210449283', nutrients: { kcal: 240, proteinG: 3, carbsG: 34, fatG: 10 } })
    expect(hitToItem(biscuits, { quantity: 2, unit: 'serving' })).toMatchObject({ grams: 50, nutrients: { kcal: 240 } })
    expect(hitToItem(biscuits, { quantity: 30, unit: 'g' }).nutrients.kcal).toBe(144)
    // The same product found by text search is not marked as scanned.
    expect(hitToItem({ ...biscuits, scanned: undefined }, { quantity: 2, unit: 'biscuits' }).source).toBe('search')
  })

  it('treats millilitres as grams for a drink labelled per 100 ml', () => {
    const cola = mapOffProduct({ code: '5449000000996', product_name: 'Cola', quantity: '330 ml', serving_size: '250 ml', nutriments: { 'energy-kcal_100g': 42, carbohydrates_100g: 10.6, sugars_100g: 10.6 } }) as FoodHit
    expect(defaultAmount(cola)).toEqual({ quantity: 250, unit: 'ml' })
    expect(hitToItem(cola, { quantity: 330, unit: 'ml' })).toMatchObject({ quantity: 330, unit: 'ml', grams: 330, nutrients: { kcal: 139, carbsG: 35, sugarG: 35 } })
    expect(hitToItem(cola, { quantity: 12, unit: 'fl oz' }).nutrients.kcal).toBe(149)
    // A solid food has no density to convert a volume with.
    const solid: FoodHit = { key: 'k', name: 'Bread', source: 'staple', per100g: { kcal: 265, proteinG: 9, carbsG: 49, fatG: 3 }, portions: [{ label: '1 slice', grams: 28 }] }
    expect(gramsForHit(solid, { quantity: 100, unit: 'ml' })).toBeNull()
    expect(nutrientsForHit(solid, { quantity: 1, unit: 'cup' })).toBeNull()
  })

  it('counts servings when a product has no mass at all', () => {
    const bar = mapOffProduct({ product_name: 'Oat bar', serving_size: '1 bar', nutriments: { 'energy-kcal_serving': 190, proteins_serving: 4, carbohydrates_serving: 22, fat_serving: 9 } }) as FoodHit
    expect(bar.per100g).toBeUndefined()
    expect(defaultAmount(bar)).toEqual({ quantity: 1, unit: 'bar' })
    const two = hitToItem(bar, { quantity: 2, unit: 'bars' })
    expect(two).toMatchObject({ quantity: 2, unit: 'bars', nutrients: { kcal: 380, proteinG: 8, carbsG: 44, fatG: 18 } })
    expect(two.grams).toBeUndefined()
    expect(two.per100g).toBeUndefined()
    expect(hitToItem(bar, { quantity: 1.5, unit: 'serving' }).nutrients.kcal).toBe(285)
    // Grams cannot be honoured without a mass: the default serving is logged instead.
    expect(hitToItem(bar, { quantity: 50, unit: 'g' })).toMatchObject({ quantity: 1, unit: 'bar', nutrients: { kcal: 190 } })
  })

  it('logs a saved food by the serving and marks it as saved', () => {
    const hit = savedToHit(saved('Morning oats'))
    expect(hit).toMatchObject({ key: 'saved:s-Morning oats', savedId: 's-Morning oats', servingGrams: 300, perServing: { kcal: 374 } })
    expect(hit.per100g?.kcal).toBeCloseTo(124.67, 2)
    expect(defaultAmount(hit)).toEqual({ quantity: 1, unit: 'serving' })
    expect(hitToItem(hit, { quantity: 0.5, unit: 'serving' })).toMatchObject({ source: 'saved', quantity: 0.5, unit: 'serving', grams: 150, nutrients: { kcal: 187, proteinG: 8 } })
    const noMass = savedToHit(saved('Takeaway', { items: [item('Curry', { grams: undefined })] }))
    expect(noMass.servingGrams).toBeUndefined()
    expect(hitToItem(noMass, { quantity: 2, unit: 'serving' })).toMatchObject({ source: 'saved', nutrients: { kcal: 748 } })
  })

  it('returns zeros, never NaN, for a hit with no nutrition at all', () => {
    const empty: FoodHit = { key: 'x', name: 'Nothing', source: 'off', portions: [] }
    const made = hitToItem(empty, { quantity: 3, unit: 'cups' })
    expect(made.nutrients).toEqual({ kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 })
    expect(made.grams).toBeUndefined()
  })
})

describe('defaultAmount', () => {
  it('offers the first household portion of a staple, else 100 g', () => {
    expect(defaultAmount(stapleToHit(staple('Chicken breast, roasted')))).toEqual({ quantity: 1, unit: 'cup, chopped or diced' })
    expect(defaultAmount(stapleToHit(staple('Banana, raw')))).toEqual({ quantity: 1, unit: 'medium (7" to 7-7/8" long)' })
    expect(defaultAmount({ key: 'k', name: 'Bare', source: 'staple', per100g: { kcal: 50, proteinG: 1, carbsG: 1, fatG: 1 }, portions: [] })).toEqual({ quantity: 100, unit: 'g' })
    expect(defaultAmount({ key: 'k', name: 'Drink', source: 'off', per100g: { kcal: 50, proteinG: 1, carbsG: 1, fatG: 1 }, portions: [], perMl: true })).toEqual({ quantity: 100, unit: 'ml' })
  })

  it('always resolves for every staple in the table', () => {
    for (const s of staples) {
      const hit = stapleToHit(s)
      const amount = defaultAmount(hit)
      const grams = gramsForHit(hit, amount)
      expect(grams, s.name).not.toBeNull()
      expect((grams ?? 0) > 0 && (grams ?? 0) <= 1000, `${s.name}: ${amount.quantity} ${amount.unit}`).toBe(true)
      const made = hitToItem(hit, amount)
      expect(made.quantity, s.name).toBe(Math.round(amount.quantity * 1000) / 1000)
      expect(finite(made.nutrients), s.name).toBe(true)
    }
  })
})

describe('rankLocal', () => {
  const meals = [
    meal(1, [item('Greek yogurt', { brand: 'Fage', quantity: 170, grams: 170, nutrients: { kcal: 100, proteinG: 18, carbsG: 6, fatG: 0 } }), item('Banana, raw', { quantity: 1, unit: 'medium', grams: 118, nutrients: { kcal: 105, proteinG: 1.3, carbsG: 27, fatG: 0.4 }, source: 'search' })]),
    meal(2, [item('banana,  RAW', { quantity: 2, unit: 'medium', grams: 236, nutrients: { kcal: 210, proteinG: 2.6, carbsG: 54, fatG: 0.8 } }), item('Protein shake', { quantity: 1, unit: 'bottle', grams: undefined, nutrients: { kcal: 160, proteinG: 30, carbsG: 4, fatG: 3 }, source: 'barcode', barcode: '4006381333931' })]),
    meal(3, [item('Bananas, raw'), item('Greek yogurt', { brand: 'Chobani' }), item('  ')]),
  ]

  it('returns recents for an empty query, most frequent first, one per name', () => {
    const hits = rankLocal({ saved: [], meals, staples }, '')
    expect(hits.map((h) => `${h.name}|${h.brand ?? ''}`)).toEqual(['Banana, raw|', 'Greek yogurt|Fage', 'Protein shake|', 'Greek yogurt|Chobani'])
    expect(hits.every((h) => h.source === 'recent')).toBe(true)
    expect(new Set(hits.map((h) => h.key)).size).toBe(hits.length)
  })

  it('offers the last logged amount of a recent food and keeps its barcode', () => {
    const [banana, , shake] = rankLocal({ saved: [], meals, staples }, '')
    expect(banana).toMatchObject({ servingLabel: '1 medium', servingGrams: 118 })
    expect(defaultAmount(banana as FoodHit)).toEqual({ quantity: 1, unit: 'medium' })
    // Portions come from the built-in food of the same name.
    expect(banana?.portions.length).toBeGreaterThan(1)
    expect(hitToItem(banana as FoodHit, { quantity: 1, unit: 'cup, sliced' }).grams).toBe(150)
    expect(shake).toMatchObject({ barcode: '4006381333931', scanned: true, servingLabel: '1 bottle' })
    expect(shake?.per100g).toBeUndefined()
    expect(hitToItem(shake as FoodHit, { quantity: 2, unit: 'bottle' })).toMatchObject({ source: 'barcode', nutrients: { kcal: 320, proteinG: 60 } })
  })

  describe('logging a recent food again gives back what was logged', () => {
    /** Store the item in a meal, open the search with nothing typed, take the recent and add it without touching the amount. */
    const logAgain = (logged: FoodItem): FoodItem => {
      const hit = rankLocal({ saved: [], meals: [meal(1, [logged])], staples }, '')[0] as FoodHit
      expect(hit.source).toBe('recent')
      return hitToItem(hit, defaultAmount(hit))
    }

    it('two servings read from a label (2 x 170 g, 320 kcal)', () => {
      const logged = item('Greek style yoghurt', { brand: 'Hillside Dairy', quantity: 2, unit: 'serving', grams: 340, nutrients: { kcal: 320, proteinG: 34, carbsG: 12, fatG: 16 }, per100g: { kcal: 94.1, proteinG: 10, carbsG: 3.5, fatG: 4.7 }, source: 'label' })
      const again = logAgain(logged)
      expect(again).toMatchObject({ quantity: 2, unit: 'serving', grams: 340, nutrients: { kcal: 320 } })
    })

    it('two servings typed in by hand, with no mass', () => {
      const logged = item('Protein pancakes', { quantity: 2, unit: 'serving', grams: undefined, nutrients: { kcal: 480, proteinG: 40, carbsG: 50, fatG: 12 } })
      expect(logAgain(logged)).toMatchObject({ quantity: 2, unit: 'serving', nutrients: { kcal: 480 } })
    })

    it('one and a half servings of a scanned product (1.5 x 30 g)', () => {
      const product = mapOffProduct({ code: '3017620422003', product_name: 'Crunchy granola', brands: 'Oat Mill', serving_size: '30 g', serving_quantity: 30, nutriments: { 'energy-kcal_100g': 400, proteins_100g: 10, carbohydrates_100g: 60, fat_100g: 12 } }, { scanned: true }) as FoodHit
      const logged = hitToItem(product, { quantity: 1.5, unit: 'serving' })
      expect(logged).toMatchObject({ grams: 45, nutrients: { kcal: 180 } })
      expect(logAgain(logged)).toMatchObject({ quantity: 1.5, unit: 'serving', grams: 45, nutrients: { kcal: 180 } })
    })

    it('two servings of a food from the built-in list (avocado, 2 x 50 g)', () => {
      const logged = hitToItem(stapleToHit(staple('Avocado, raw')), { quantity: 2, unit: 'serving' })
      expect(logged).toMatchObject({ quantity: 2, unit: 'serving', grams: 100 })
      expect(logAgain(logged)).toMatchObject({ quantity: 2, unit: 'serving', grams: 100, nutrients: { kcal: logged.nutrients.kcal } })
    })

    it.each([
      ['Tortilla, flour', 'tortilla (approx 10" dia)', 72],
      ['Tuna, light, canned in water', 'can (12.5 oz), drained', 315],
    ])('one %s, portion "%s" (%i g), not another portion of the same name', (name, unit, grams) => {
      const logged = hitToItem(stapleToHit(staple(name)), { quantity: 1, unit })
      expect(logged.grams).toBe(grams)
      expect(logAgain(logged)).toMatchObject({ quantity: 1, unit, grams, nutrients: { kcal: logged.nutrients.kcal } })
    })
  })

  it('puts saved foods first, then recents, then the built-in table, without repeats', () => {
    const hits = rankLocal({ saved: [saved('Banana smoothie'), saved('Morning oats')], meals, staples }, 'banana', 10)
    expect(hits.map((h) => h.source).slice(0, 3)).toEqual(['saved', 'recent', 'staple'])
    expect(hits[0]?.name).toBe('Banana smoothie')
    expect(hits[1]?.name).toBe('Banana, raw')
    expect(hits.filter((h) => /^banana, raw$/i.test(h.name)).length).toBe(1)
    expect(hits.length).toBeLessThanOrEqual(10)
    expect(hits.slice(2).every((h) => h.source === 'staple')).toBe(true)
  })

  it('orders saved foods by favourite, then use, and lists them with recents when the query is empty', () => {
    const list = [saved('B', { uses: 9 }), saved('A', { favorite: true }), saved('C', { uses: 2 })]
    expect(rankLocal({ saved: list, meals: [], staples }, '').map((h) => h.name)).toEqual(['A', 'B', 'C'])
    const mixed = rankLocal({ saved: list, meals, staples }, '')
    expect(mixed[0]?.name).toBe('A')
    expect(mixed.slice(1, 5).every((h) => h.source === 'recent')).toBe(true)
    expect(mixed.slice(5).map((h) => h.name)).toEqual(['B', 'C'])
    // A saved food hides a recent of the same name.
    expect(rankLocal({ saved: [saved('Greek Yogurt')], meals, staples: [] }, 'greek').map((h) => h.source)).toEqual(['saved'])
  })

  it('searches the built-in table like searchStaples and respects the limit', () => {
    const hits = rankLocal({ saved: [], meals: [], staples }, 'rice', 3)
    expect(hits.map((h) => h.name)).toEqual(['White rice, cooked', 'Brown rice, cooked', 'Brown rice, dry'])
    expect(hits[0]).toMatchObject({ key: `staple:${staple('White rice, cooked').id}`, source: 'staple' })
    expect(rankLocal({ saved: [], meals: [], staples }, 'rice', 0)).toEqual([])
    expect(rankLocal({ saved: [], meals: [], staples }, 'zzzzqq')).toEqual([])
  })
})

describe('searchLocal', () => {
  beforeEach(async () => {
    await Promise.all([db.meals.clear(), db.savedFoods.clear()])
    resetStaplesCache()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawFoods, { status: 200 })))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reads saved foods and the last 60 days of meals from the database', async () => {
    await db.savedFoods.add(saved('Chicken wrap'))
    await db.meals.bulkAdd([
      meal(3, [item('Chicken soup')]),
      meal(59, [item('Chicken curry')]),
      meal(75, [item('Chicken pie, very old')]),
    ])
    const hits = await searchLocal('chicken', 8, NOW)
    expect(hits.slice(0, 3).map((h) => `${h.source}:${h.name}`)).toEqual(['saved:Chicken wrap', 'recent:Chicken soup', 'recent:Chicken curry'])
    expect(hits[3]).toMatchObject({ source: 'staple', name: 'Chicken breast, roasted' })
    expect(hits.some((h) => h.name.includes('very old'))).toBe(false)
    expect(hits.length).toBe(8)
  })

  it('returns only recents and saved foods for an empty query, without loading the table', async () => {
    await db.savedFoods.add(saved('Chicken wrap', { favorite: true }))
    await db.meals.add(meal(1, [item('Apple pie')]))
    const hits = await searchLocal('', 25, NOW)
    expect(hits.map((h) => h.source)).toEqual(['saved', 'recent'])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('still returns saved foods and recents when the built-in table cannot be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('offline')
    }))
    await db.meals.add(meal(1, [item('Chicken soup')]))
    expect((await searchLocal('chicken', 25, NOW)).map((h) => h.name)).toEqual(['Chicken soup'])
  })
})
