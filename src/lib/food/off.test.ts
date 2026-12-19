import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { getKv, setKv } from '@/lib/settings'
import {
  createRateLimiter,
  expandUpcE,
  gtinCandidates,
  gtinCheckDigit,
  isValidGtin,
  lookupBarcode,
  mapOffProduct,
  normalizeBarcode,
  OFF_FIELDS,
  OffError,
  sameBarcode,
  searchProducts,
  type OffDeps,
} from './off'

// ---------------------------------------------------------------- fixtures (shaped like API v2 answers)

const KJ_ONLY = {
  code: '4006381333931',
  product_name: 'Haferkekse',
  brands: 'Backhaus, Other Brand',
  quantity: '200 g',
  nutrition_data_per: '100g',
  nutriments: { 'energy-kj_100g': 1900, energy_100g: 1900, proteins_100g: 7, carbohydrates_100g: 62, fat_100g: 19, 'saturated-fat_100g': 9, sugars_100g: 24, fiber_100g: 4.5 },
}

const SALT_NO_SODIUM = {
  code: '3017620422003',
  product_name: 'Hazelnut spread',
  serving_size: '15 g',
  serving_quantity: 15,
  serving_quantity_unit: 'g',
  nutriments: { 'energy-kcal_100g': 539, proteins_100g: 6.3, carbohydrates_100g: 57.5, fat_100g: 30.9, salt_100g: 0.107 },
}

const PER_SERVING_ONLY = {
  code: '036000291452',
  product_name: 'Oat bar',
  serving_size: '1 bar (40 g)',
  nutrition_data_per: 'serving',
  nutriments: { 'energy-kcal_serving': 190, proteins_serving: 4, carbohydrates_serving: 22, fat_serving: 9, sodium_serving: 0.11 },
}

const DRINK = {
  code: '5449000000996',
  product_name: 'Cola',
  quantity: '330 ml',
  serving_size: '250 ml',
  serving_quantity: '250',
  serving_quantity_unit: 'ml',
  nutriments: { 'energy-kcal_100g': 42, 'energy-kj_100g': 180, proteins_100g: 0, carbohydrates_100g: 10.6, sugars_100g: 10.6, fat_100g: 0, salt_100g: 0 },
  image_front_small_url: 'https://images.openfoodfacts.org/images/products/544/900/000/0996/front_en.200.jpg',
}

const BISCUITS = {
  code: '7622210449283',
  product_name: '  Chocolate   biscuits ',
  serving_size: '2 biscuits (25g)',
  serving_quantity: 25,
  nutriments: { 'energy-kcal_100g': '480', proteins_100g: '6,0', carbohydrates_100g: 68, fat_100g: 20 },
}

describe('mapOffProduct', () => {
  it('converts kJ to kcal when there is no kcal field', () => {
    const hit = mapOffProduct(KJ_ONLY)
    expect(hit?.per100g?.kcal).toBeCloseTo(1900 / 4.184, 1)
    expect(hit?.per100g).toMatchObject({ proteinG: 7, carbsG: 62, fatG: 19, satFatG: 9, sugarG: 24, fiberG: 4.5 })
    expect(hit).toMatchObject({ key: 'off:4006381333931', name: 'Haferkekse', brand: 'Backhaus', source: 'off', barcode: '4006381333931', portions: [] })
    expect(hit?.perMl).toBeUndefined()
    expect(hit?.perServing).toBeUndefined()
  })

  it('reads the generic energy field as kJ', () => {
    const hit = mapOffProduct({ code: '4006381333931', product_name: 'X', nutriments: { energy_100g: 418.4 } })
    expect(hit?.per100g?.kcal).toBeCloseTo(100, 6)
  })

  it('derives sodium from salt when sodium is missing, and prefers sodium when present', () => {
    expect(mapOffProduct(SALT_NO_SODIUM)?.per100g?.sodiumMg).toBeCloseTo(42.8, 6)
    const both = mapOffProduct({ ...SALT_NO_SODIUM, nutriments: { ...SALT_NO_SODIUM.nutriments, sodium_100g: 0.05 } })
    expect(both?.per100g?.sodiumMg).toBeCloseTo(50, 6)
    expect(mapOffProduct(KJ_ONLY)?.per100g?.sodiumMg).toBeUndefined()
  })

  it('reads carbohydrate filed the US way, as carbohydrates-total, and prefers the plain field', () => {
    // The US, Canadian, Hong Kong and Japanese tables of Open Food Facts record "Total Carbohydrate" as
    // carbohydrates-total and leave carbohydrates empty (basmati rice from its USDA importer's test data).
    const rice = {
      code: '8906004982514',
      product_name: 'Supreme Basmati Rice',
      serving_size: '0.25 cup (45 g)',
      serving_quantity: 45,
      nutriments: { 'energy-kcal_100g': 356, 'energy-kcal_serving': 160, proteins_100g: 8.89, proteins_serving: 4, fat_100g: 0, fat_serving: 0, 'carbohydrates-total_100g': 80, 'carbohydrates-total_serving': 36, sugars_100g: 4.44, fiber_100g: 4.4 },
    }
    const hit = mapOffProduct(rice, { scanned: true })
    expect(hit?.per100g).toMatchObject({ kcal: 356, carbsG: 80, sugarG: 4.44 })
    expect(hit?.perServing).toMatchObject({ kcal: 160, carbsG: 36 })
    const both = mapOffProduct({ ...rice, nutriments: { ...rice.nutriments, carbohydrates_100g: 75.6 } })
    expect(both?.per100g?.carbsG).toBe(75.6)
    // A real API v2 answer from the server's own tests (get-existing-product.json) maps as before.
    const product = mapOffProduct({
      code: '0200000000034',
      product_name: 'Some product',
      serving_size: '10 g',
      serving_quantity: 10,
      nutriments: { carbohydrates_100g: 10.5, carbohydrates_serving: 1.05, 'energy-kcal_100g': 140.5, 'energy-kj_100g': 400, energy_100g: 400, fat_100g: 8.5, fiber_100g: 2, proteins_100g: 4.5, salt_100g: 0.0502, 'saturated-fat_100g': 5.6, sodium_100g: 0.02008, sugars_100g: 12.5 },
    })
    expect(product?.per100g).toMatchObject({ kcal: 140.5, proteinG: 4.5, carbsG: 10.5, fatG: 8.5, fiberG: 2, satFatG: 5.6, sodiumMg: 20.08 })
  })

  it('works out the serving from per-100 g values', () => {
    const hit = mapOffProduct(SALT_NO_SODIUM)
    expect(hit).toMatchObject({ servingGrams: 15, servingLabel: '15 g', portions: [] })
    expect(hit?.perServing?.kcal).toBeCloseTo(80.85, 2)
  })

  it('derives per-100 g values for a product that only has per-serving values', () => {
    const hit = mapOffProduct(PER_SERVING_ONLY)
    expect(hit?.perServing).toMatchObject({ kcal: 190, proteinG: 4, carbsG: 22, fatG: 9, sodiumMg: 110 })
    expect(hit?.servingGrams).toBe(40)
    expect(hit?.servingLabel).toBe('1 bar (40 g)')
    expect(hit?.per100g).toMatchObject({ kcal: 475, proteinG: 10, carbsG: 55, fatG: 22.5, sodiumMg: 275 })
    expect(hit?.portions).toEqual([{ label: '1 bar', grams: 40 }])
  })

  it('keeps a per-serving product whose serving mass is unknown, without inventing per-100 g values', () => {
    const hit = mapOffProduct({ ...PER_SERVING_ONLY, serving_size: '1 bar' })
    expect(hit?.per100g).toBeUndefined()
    expect(hit?.servingGrams).toBeUndefined()
    expect(hit?.perServing?.kcal).toBe(190)
    expect(hit?.servingLabel).toBe('1 bar')
  })

  it('flags a drink as per 100 ml and treats its serving in millilitres', () => {
    const hit = mapOffProduct(DRINK)
    expect(hit).toMatchObject({ perMl: true, servingGrams: 250, servingLabel: '250 ml', portions: [] })
    expect(hit?.per100g).toMatchObject({ kcal: 42, carbsG: 10.6, sugarG: 10.6, sodiumMg: 0 })
    expect(hit?.perServing?.kcal).toBeCloseTo(105, 6)
    expect(hit?.imageUrl).toBe(DRINK.image_front_small_url)
    // The pack size alone is enough to tell.
    expect(mapOffProduct({ ...DRINK, serving_size: undefined, serving_quantity: undefined, serving_quantity_unit: undefined })?.perMl).toBe(true)
    expect(mapOffProduct({ ...DRINK, serving_size: '1 cup (240ml)', serving_quantity: 240 })).toMatchObject({ perMl: true, servingGrams: 240, portions: [{ label: '1 cup', grams: 240 }] })
    // A serving given by mass wins over a pack size given by volume (ice cream).
    expect(mapOffProduct({ ...DRINK, serving_size: '100 g', serving_quantity: 100, serving_quantity_unit: 'g' })?.perMl).toBeUndefined()
  })

  it('accepts numeric strings and tidies names', () => {
    const hit = mapOffProduct(BISCUITS)
    expect(hit?.name).toBe('Chocolate biscuits')
    expect(hit?.per100g).toMatchObject({ kcal: 480, proteinG: 6 })
    expect(hit?.portions).toEqual([{ label: '2 biscuits', grams: 25 }])
    expect(hit?.perServing?.kcal).toBe(120)
  })

  it('copes with missing fields', () => {
    expect(mapOffProduct(null)).toBeNull()
    expect(mapOffProduct('nope')).toBeNull()
    expect(mapOffProduct({})).toBeNull()
    expect(mapOffProduct({ code: '4006381333931', product_name: 'No nutrition' })).toBeNull()
    expect(mapOffProduct({ code: '4006381333931', product_name: 'Macros only', nutriments: { proteins_100g: 10, fat_100g: 5 } })).toBeNull()
    const bare = mapOffProduct({ nutriments: { 'energy-kcal_100g': 250 } }, { code: '4006381333931', scanned: true })
    expect(bare).toMatchObject({ name: 'Product 4006381333931', barcode: '4006381333931', key: 'off:4006381333931', scanned: true, per100g: { kcal: 250, proteinG: 0, carbsG: 0, fatG: 0 } })
    expect(mapOffProduct({ generic_name: 'Plain crackers', nutriments: { 'energy-kcal_100g': 430 } })).toMatchObject({ name: 'Plain crackers', key: 'off:plain cracker' })
    expect(mapOffProduct({ brands: 'Acme', nutriments: { 'energy-kcal_100g': 430 } })?.name).toBe('Acme')
  })

  it('rejects impossible energy and falls back to kJ when the kcal box is wrong', () => {
    // kJ typed into the kcal field: 1900 "kcal" per 100 g is impossible, the kJ field is fine.
    expect(mapOffProduct({ ...KJ_ONLY, nutriments: { ...KJ_ONLY.nutriments, 'energy-kcal_100g': 1900 } })?.per100g?.kcal).toBeCloseTo(454.1, 1)
    expect(mapOffProduct({ product_name: 'Bad', nutriments: { 'energy-kcal_100g': 1900 } })).toBeNull()
    // Zero energy next to real macronutrients is a blank, not a fact.
    expect(mapOffProduct({ product_name: 'Bad', nutriments: { 'energy-kcal_100g': 0, proteins_100g: 20, fat_100g: 10 } })).toBeNull()
    // Zero energy with no macronutrients is a diet drink.
    expect(mapOffProduct({ product_name: 'Diet cola', quantity: '330 ml', nutriments: { 'energy-kcal_100g': 0, carbohydrates_100g: 0 } })?.per100g?.kcal).toBe(0)
    for (const bad of [-5, NaN, Infinity, 'abc', null, {}]) {
      expect(mapOffProduct({ product_name: 'Bad', nutriments: { 'energy-kcal_100g': bad } })).toBeNull()
    }
  })

  it('clamps nutrients to what the mass allows and never emits a non-finite number', () => {
    const hit = mapOffProduct({
      product_name: 'Wild',
      serving_size: '999999 g',
      serving_quantity: 1e12,
      nutriments: { 'energy-kcal_100g': 500, proteins_100g: 5000, carbohydrates_100g: 60, sugars_100g: 90, fat_100g: 30, 'saturated-fat_100g': 80, sodium_100g: 900, fiber_100g: -1 },
    })
    expect(hit?.per100g).toEqual({ kcal: 500, proteinG: 100, carbsG: 60, fatG: 30, sugarG: 60, satFatG: 30, sodiumMg: 40000 })
    expect(hit?.servingGrams).toBeUndefined()
    for (const product of [KJ_ONLY, SALT_NO_SODIUM, PER_SERVING_ONLY, DRINK, BISCUITS]) {
      const mapped = mapOffProduct(product)
      for (const n of [mapped?.per100g, mapped?.perServing]) {
        for (const value of Object.values(n ?? {})) expect(Number.isFinite(value) && value >= 0).toBe(true)
      }
    }
  })

  it('only keeps https image links', () => {
    expect(mapOffProduct({ ...DRINK, image_front_small_url: 'javascript:alert(1)' })?.imageUrl).toBeUndefined()
    expect(mapOffProduct({ ...DRINK, image_front_small_url: 'http://example.org/a.jpg' })?.imageUrl).toBeUndefined()
  })
})

// ---------------------------------------------------------------- GTIN

describe('barcode numbers', () => {
  it('normalises to digits of a valid length', () => {
    expect(normalizeBarcode(' 4006381-333931 ')).toBe('4006381333931')
    expect(normalizeBarcode('0 36000 29145 2')).toBe('036000291452')
    expect(normalizeBarcode('7351 3537')).toBe('73513537')
    expect(normalizeBarcode('04006381333931')).toBe('04006381333931')
    for (const bad of ['', 'abc', '123', '1234567', '123456789', '12345678901', '123456789012345']) expect(normalizeBarcode(bad)).toBeNull()
  })

  it('computes GS1 check digits', () => {
    expect(gtinCheckDigit('400638133393')).toBe(1)
    expect(gtinCheckDigit('03600029145')).toBe(2)
    expect(gtinCheckDigit('7351353')).toBe(7)
    expect(gtinCheckDigit('301762042200')).toBe(3)
  })

  it.each(['4006381333931', '3017620422003', '036000291452', '73513537', '96385074', '04006381333931', '04252614', '400-6381-333931'])('accepts %s', (code) => {
    expect(isValidGtin(code)).toBe(true)
  })

  it.each(['4006381333932', '036000291453', '73513538', '0000000000000', '00000000', '12345', '', 'not a code', '40063813339311'])('rejects %s', (code) => {
    expect(isValidGtin(code)).toBe(false)
  })

  it('catches every single-digit typo and adjacent swaps of unequal neighbours (mostly)', () => {
    const good = '4006381333931'
    for (let i = 0; i < good.length; i++) {
      for (let d = 0; d < 10; d++) {
        if (String(d) === good[i]) continue
        expect(isValidGtin(good.slice(0, i) + String(d) + good.slice(i + 1))).toBe(false)
      }
    }
  })

  it('expands UPC-E to UPC-A', () => {
    expect(expandUpcE('04252614')).toBe('042100005264')
    expect(expandUpcE('01234565')).toBe('012345000065')
    expect(expandUpcE('04252615')).toBeNull()
    expect(expandUpcE('73513537')).toBeNull()
  })

  it('treats UPC-A and EAN-13 as the same number', () => {
    expect(gtinCandidates('036000291452')).toEqual(['036000291452', '0036000291452'])
    expect(gtinCandidates('0036000291452')).toEqual(['0036000291452', '036000291452'])
    expect(gtinCandidates('4006381333931')).toEqual(['4006381333931'])
    expect(gtinCandidates('04006381333931')).toEqual(['04006381333931', '4006381333931'])
    expect(gtinCandidates('04252614')).toEqual(['04252614', '0042100005264', '042100005264'])
    expect(gtinCandidates('73513537')).toEqual(['73513537'])
    expect(gtinCandidates('nope')).toEqual([])
    expect(sameBarcode('036000291452', '0036000291452')).toBe(true)
    expect(sameBarcode('04252614', '042100005264')).toBe(true)
    expect(sameBarcode('04006381333931', '4006381333931')).toBe(true)
    expect(sameBarcode('4006381333931', '3017620422003')).toBe(false)
    expect(sameBarcode('x', 'x')).toBe(false)
  })
})

// ---------------------------------------------------------------- rate limiter

describe('createRateLimiter', () => {
  it('allows 8 a minute by default and frees slots as the window slides', () => {
    let t = 1_000_000
    const limiter = createRateLimiter({ now: () => t })
    for (let i = 0; i < 8; i++) {
      expect(limiter.remaining()).toBe(8 - i)
      expect(limiter.tryAcquire()).toBe(true)
      t += 1000
    }
    // t is now 8 s after the first call.
    expect(limiter.tryAcquire()).toBe(false)
    expect(limiter.remaining()).toBe(0)
    expect(limiter.retryAfterMs()).toBe(52_000)
    t += 51_999
    expect(limiter.tryAcquire()).toBe(false)
    expect(limiter.retryAfterMs()).toBe(1)
    t += 1
    expect(limiter.retryAfterMs()).toBe(0)
    expect(limiter.tryAcquire()).toBe(true)
    expect(limiter.tryAcquire()).toBe(false)
    expect(limiter.retryAfterMs()).toBe(1000)
  })

  it('never lets more than max through in any window, whatever the timing', () => {
    let t = 0
    const limiter = createRateLimiter({ max: 3, windowMs: 10_000, now: () => t })
    const granted: number[] = []
    for (let step = 0; step < 400; step++) {
      t += (step * 7919) % 1300
      if (limiter.tryAcquire()) granted.push(t)
    }
    expect(granted.length).toBeGreaterThan(10)
    for (let i = 3; i < granted.length; i++) expect((granted[i] ?? 0) - (granted[i - 3] ?? 0)).toBeGreaterThanOrEqual(10_000)
  })

  it('survives a clock set backwards and bad options', () => {
    let t = 50_000
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: () => t })
    expect(limiter.tryAcquire()).toBe(true)
    t = 10_000
    expect(limiter.tryAcquire()).toBe(true)
    expect(limiter.tryAcquire()).toBe(false)
    const odd = createRateLimiter({ max: NaN, windowMs: -5, now: () => t })
    expect(odd.remaining()).toBe(8)
  })

  it('shares its count through storage, so a reload does not reset it', () => {
    let saved: number[] = []
    const storage = { load: () => saved, save: (s: number[]) => void (saved = [...s]) }
    const t = 5000
    const first = createRateLimiter({ max: 2, now: () => t, storage })
    expect(first.tryAcquire()).toBe(true)
    const second = createRateLimiter({ max: 2, now: () => t, storage })
    expect(second.remaining()).toBe(1)
    expect(second.tryAcquire()).toBe(true)
    expect(first.tryAcquire()).toBe(false)
    const broken = createRateLimiter({ max: 1, now: () => t, storage: { load: () => { throw new Error('denied') }, save: () => { throw new Error('full') } } })
    expect(broken.tryAcquire()).toBe(true)
    expect(broken.tryAcquire()).toBe(false)
  })
})

// ---------------------------------------------------------------- requests (fetch is faked; nothing here touches the network)

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeDeps(handler: (url: string, init?: RequestInit) => Response | Promise<Response>, over: Partial<OffDeps> = {}) {
  const calls: string[] = []
  const cache = new Map<string, unknown>()
  let t = 1_700_000_000_000
  const deps: OffDeps = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input))
      return handler(String(input), init)
    }) as typeof fetch,
    limiter: createRateLimiter({ now: () => t }),
    online: () => true,
    now: () => t,
    cacheGet: async (key) => cache.get(key) ?? null,
    cacheSet: async (key, value) => void cache.set(key, value),
    ...over,
  }
  return { deps, calls, cache, advance: (ms: number) => void (t += ms) }
}

describe('lookupBarcode', () => {
  it('asks for the product with the agreed fields and maps it', async () => {
    const { deps, calls } = makeDeps(() => json({ code: '5449000000996', status: 1, product: DRINK }))
    const hit = await lookupBarcode('5449000000996', {}, deps)
    expect(calls).toEqual([`https://world.openfoodfacts.org/api/v2/product/5449000000996.json?fields=${OFF_FIELDS}`])
    expect(hit).toMatchObject({ name: 'Cola', barcode: '5449000000996', scanned: true, perMl: true })
  })

  it('sends no cookies or referrer and passes the abort signal on', async () => {
    let seen: RequestInit | undefined
    const { deps } = makeDeps((_url, init) => {
      seen = init
      return json({ status: 1, product: DRINK })
    })
    const controller = new AbortController()
    await lookupBarcode('5449000000996', { signal: controller.signal }, deps)
    expect(seen).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal })
  })

  it('returns null for an unknown product (HTTP 404 or status 0) and for a non-barcode', async () => {
    const notFound = makeDeps(() => json({ status: 0, status_verbose: 'product not found' }, 404))
    expect(await lookupBarcode('4006381333931', {}, notFound.deps)).toBeNull()
    const statusZero = makeDeps(() => json({ status: 0, status_verbose: 'product not found' }))
    expect(await lookupBarcode('4006381333931', {}, statusZero.deps)).toBeNull()
    expect(statusZero.cache.size).toBe(0)
    const never = makeDeps(() => json({}))
    expect(await lookupBarcode('12345', {}, never.deps)).toBeNull()
    expect(never.calls).toEqual([])
  })

  it('returns null, uncached, for a product without usable nutrition', async () => {
    const { deps, cache } = makeDeps(() => json({ status: 1, product: { code: '4006381333931', product_name: 'Mystery' } }))
    expect(await lookupBarcode('4006381333931', {}, deps)).toBeNull()
    expect(cache.size).toBe(0)
  })

  it('tries the EAN-13 form when the UPC-A form misses', async () => {
    const { deps, calls, cache } = makeDeps((url) => (url.includes('/0036000291452.json') ? json({ status: 1, product: { ...PER_SERVING_ONLY, code: '0036000291452' } }) : json({ status: 0 }, 404)))
    const hit = await lookupBarcode('036000291452', {}, deps)
    expect(calls.map((u) => /product\/(\d+)\.json/.exec(u)?.[1])).toEqual(['036000291452', '0036000291452'])
    expect(hit?.name).toBe('Oat bar')
    expect([...cache.keys()]).toEqual(['off:036000291452'])
    // Either form now answers from the cache.
    expect((await lookupBarcode('0036000291452', {}, deps))?.name).toBe('Oat bar')
    expect((await lookupBarcode('0 36000 29145 2', {}, deps))?.name).toBe('Oat bar')
    expect(calls.length).toBe(2)
  })

  it('serves a cached product offline and ignores a corrupt cache entry', async () => {
    const online = makeDeps(() => json({ status: 1, product: KJ_ONLY }))
    await lookupBarcode('4006381333931', {}, online.deps)
    const offline: OffDeps = { ...online.deps, online: () => false }
    expect((await lookupBarcode('4006381333931', {}, offline))?.name).toBe('Haferkekse')
    online.cache.set('off:4006381333931', { v: 1, hit: { name: 'broken' } })
    await expect(lookupBarcode('4006381333931', {}, offline)).rejects.toMatchObject({ kind: 'offline' })
    online.cache.set('off:4006381333931', { v: 1, at: 0, hit: { key: 'off:x', name: 'Odd', source: 'off', portions: [], per100g: { kcal: Infinity, proteinG: -4, carbsG: 'x', fatG: 2 } } })
    expect((await lookupBarcode('4006381333931', {}, offline))?.per100g).toEqual({ kcal: 0, proteinG: 0, carbsG: 0, fatG: 2 })
  })

  it('still answers when the cache cannot be read or written', async () => {
    const { deps } = makeDeps(() => json({ status: 1, product: KJ_ONLY }), {
      cacheGet: async () => {
        throw new Error('db closed')
      },
      cacheSet: async () => {
        throw new Error('quota')
      },
    })
    expect((await lookupBarcode('4006381333931', {}, deps))?.name).toBe('Haferkekse')
  })

  it('throws typed errors: offline, server, rate-limited', async () => {
    const offline = makeDeps(() => json({}), { online: () => false })
    await expect(lookupBarcode('4006381333931', {}, offline.deps)).rejects.toMatchObject({ name: 'OffError', kind: 'offline' })
    expect(offline.calls).toEqual([])

    const dropped = makeDeps(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(lookupBarcode('4006381333931', {}, dropped.deps)).rejects.toMatchObject({ kind: 'offline' })

    const down = makeDeps(() => new Response('Bad gateway', { status: 502 }))
    await expect(lookupBarcode('4006381333931', {}, down.deps)).rejects.toMatchObject({ kind: 'server', status: 502 })

    const garbled = makeDeps(() => new Response('<html>', { status: 200 }))
    await expect(lookupBarcode('4006381333931', {}, garbled.deps)).rejects.toMatchObject({ kind: 'server' })

    const throttled = makeDeps(() => new Response('slow down', { status: 429 }))
    const error = await lookupBarcode('4006381333931', {}, throttled.deps).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OffError)
    expect(error).toMatchObject({ kind: 'rate-limited', status: 429 })
  })

  it('lets an abort through as an AbortError, not an OffError', async () => {
    const controller = new AbortController()
    controller.abort()
    const pre = makeDeps(() => json({}))
    await expect(lookupBarcode('4006381333931', { signal: controller.signal }, pre.deps)).rejects.toMatchObject({ name: 'AbortError' })
    expect(pre.calls).toEqual([])
    const during = makeDeps(() => {
      throw new DOMException('The operation was aborted.', 'AbortError')
    })
    await expect(lookupBarcode('4006381333931', {}, during.deps)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('cannot make more than 8 requests in a minute', async () => {
    const { deps, calls, advance } = makeDeps(() => json({ status: 0 }, 404))
    const codes = ['4006381333931', '3017620422003', '5449000000996', '7622210449283', '73513537', '96385074', '4006381333931', '3017620422003']
    for (const code of codes) expect(await lookupBarcode(code, {}, deps)).toBeNull()
    expect(calls.length).toBe(8)
    const error = await lookupBarcode('5449000000996', {}, deps).catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'rate-limited', retryAfterMs: 60_000 })
    expect((error as OffError).message).toContain('60 s')
    await expect(searchProducts('cola', {}, deps)).rejects.toMatchObject({ kind: 'rate-limited' })
    expect(calls.length).toBe(8)
    advance(60_000)
    expect(await lookupBarcode('5449000000996', {}, deps)).toBeNull()
    expect(calls.length).toBe(9)
  })

  it('caches in the kv table under "off:" + code', async () => {
    await db.kv.clear()
    const { deps, calls } = makeDeps(() => json({ status: 1, product: BISCUITS }), { cacheGet: (key) => getKv<unknown>(key, null), cacheSet: (key, value) => setKv(key, value) })
    const hit = await lookupBarcode('7622210449283', {}, deps)
    const row = await db.kv.get('off:7622210449283')
    expect(row?.value).toMatchObject({ v: 1, at: 1_700_000_000_000, hit: { name: 'Chocolate biscuits', barcode: '7622210449283' } })
    expect(await lookupBarcode('7622210449283', {}, deps)).toEqual(hit)
    expect(calls.length).toBe(1)
  })
})

describe('searchProducts', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('builds the search URL and maps usable products only', async () => {
    const { deps, calls } = makeDeps(() => json({ count: 4, page: 1, products: [DRINK, { product_name: 'No data', code: '96385074' }, KJ_ONLY, DRINK, 'junk'] }))
    const hits = await searchProducts('  coca   cola & co ', { pageSize: 10 }, deps)
    expect(calls).toEqual([`https://world.openfoodfacts.org/cgi/search.pl?search_terms=coca%20cola%20%26%20co&search_simple=1&action=process&json=1&page_size=10&fields=${OFF_FIELDS}`])
    expect(hits.map((h) => h.name)).toEqual(['Cola', 'Haferkekse'])
    expect(hits.every((h) => h.source === 'off' && h.scanned === undefined)).toBe(true)
  })

  it('defaults to 20 results and keeps the page size sane', async () => {
    const { deps, calls } = makeDeps(() => json({ products: [] }))
    await searchProducts('rice', {}, deps)
    await searchProducts('rice', { pageSize: 5000 }, deps)
    await searchProducts('rice', { pageSize: NaN }, deps)
    expect(calls.map((u) => /page_size=(\d+)/.exec(u)?.[1])).toEqual(['20', '50', '20'])
  })

  it('returns nothing for an empty query without spending a request, and tolerates odd answers', async () => {
    const { deps, calls } = makeDeps(() => json({ products: 'none' }))
    expect(await searchProducts('   ', {}, deps)).toEqual([])
    expect(calls).toEqual([])
    expect(await searchProducts('rice', {}, deps)).toEqual([])
  })

  it('reports a failing server', async () => {
    const { deps } = makeDeps(() => new Response('', { status: 503 }))
    await expect(searchProducts('rice', {}, deps)).rejects.toMatchObject({ kind: 'server', status: 503 })
  })
})
