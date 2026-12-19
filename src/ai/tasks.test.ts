import { describe, expect, it } from 'vitest'
import type { FoodItem } from '@/lib/types'
import type { MealEstimate } from './api'
import { strictSchema } from './json'
import {
  COACH_SCHEMA,
  EXERCISE_EQUIPMENT,
  EXERCISE_MUSCLES,
  EXERCISE_SCHEMA,
  LABEL_SCHEMA,
  MAX_ITEM_GRAMS,
  MAX_ITEM_KCAL,
  MEAL_SCHEMA,
  coachRequest,
  exerciseRequest,
  isUnsafeAdvice,
  labelRequest,
  mealConfidence,
  mealPhotoRequest,
  mealRefineRequest,
  mealTextRequest,
  mealToWire,
  normalizeCoachNote,
  normalizeExercise,
  normalizeLabel,
  normalizeMeal,
  normalizeMealItem,
} from './tasks'
import type { JsonSchema } from './types'

const meta = { provider: 'gemini', model: 'gemini-3.8-flash' } as const
const image = { mime: 'image/jpeg', base64: 'QUJD' }

/** Every number anywhere inside a value. */
function numbersIn(value: unknown): number[] {
  if (typeof value === 'number') return [value]
  if (Array.isArray(value)) return value.flatMap(numbersIn)
  if (value && typeof value === 'object') return Object.values(value).flatMap(numbersIn)
  return []
}

function expectSane(value: unknown): void {
  for (const n of numbersIn(value)) {
    expect(Number.isFinite(n), JSON.stringify(value)).toBe(true)
    expect(n, JSON.stringify(value)).toBeGreaterThanOrEqual(0)
  }
}

const chicken = { name: 'Grilled chicken breast', quantity: 1, unit: 'piece', grams: 150, kcal: 248, protein_g: 46.5, carbs_g: 0, fat_g: 5.4, fiber_g: 0, sugar_g: 0, sat_fat_g: 1.5, sodium_mg: 110, alcohol_g: 0, confidence: 0.8 }
const rice = { name: 'White rice, cooked', quantity: 1, unit: 'cup', grams: 158, kcal: 205, protein_g: 4.3, carbs_g: 44.5, fat_g: 0.4, fiber_g: 0.6, sugar_g: 0.1, sat_fat_g: 0.1, sodium_mg: 2, alcohol_g: 0, confidence: 0.6 }
const goodMeal = { is_food: true, title: 'Chicken and rice', items: [chicken, rice], assumptions: ['Plate taken as 27 cm across'], questions: ['Was the chicken cooked in oil?'] }

describe('schemas', () => {
  const walk = (schema: JsonSchema, visit: (s: JsonSchema) => void): void => {
    visit(schema)
    if (schema.type === 'object') for (const child of Object.values(schema.properties)) walk(child, visit)
    if (schema.type === 'array') walk(schema.items, visit)
  }

  it.each([
    ['meal', MEAL_SCHEMA],
    ['label', LABEL_SCHEMA],
    ['exercise', EXERCISE_SCHEMA],
    ['coach', COACH_SCHEMA],
  ])('%s: every object requires all of its properties, so strict mode changes nothing but the closing', (_name, schema) => {
    walk(schema, (s) => {
      if (s.type === 'object') expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort())
    })
    expect(strictSchema(schema)).toMatchObject(schema)
  })

  it('the meal schema has the agreed keys', () => {
    expect(MEAL_SCHEMA).toMatchObject({ type: 'object', required: ['is_food', 'title', 'items', 'assumptions', 'questions'] })
    const items = MEAL_SCHEMA.type === 'object' ? MEAL_SCHEMA.properties.items : undefined
    expect(items?.type === 'array' && items.items.type === 'object' ? items.items.required : []).toEqual(['name', 'quantity', 'unit', 'grams', 'kcal', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg', 'alcohol_g', 'confidence'])
  })

  it('the label schema has the agreed keys', () => {
    expect(LABEL_SCHEMA).toMatchObject({ required: ['readable', 'name', 'brand', 'serving_label', 'serving_grams', 'servings_per_container', 'has_per_100g', 'per_serving', 'per_100g', 'confidence'] })
    const nutrients = ['kcal', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg']
    expect(LABEL_SCHEMA).toMatchObject({ properties: { per_serving: { required: nutrients }, per_100g: { required: nutrients } } })
  })

  it('the exercise schema limits equipment and muscles to the catalogue words', () => {
    expect(EXERCISE_EQUIPMENT).toEqual(['machine', 'cable', 'barbell', 'dumbbell', 'kettlebell', 'body only', 'bands', 'e-z curl bar', 'exercise ball', 'medicine ball', 'foam roll', 'other'])
    expect(EXERCISE_MUSCLES).toHaveLength(17)
    expect(JSON.stringify(EXERCISE_SCHEMA)).toContain('"enum":["machine","cable"')
  })
})

describe('requests', () => {
  it('meal photo: full weight, high detail, 8192 tokens, the picture and the note', () => {
    const request = mealPhotoRequest(image, '  two eggs, fried in butter  ')
    expect(request).toMatchObject({ task: 'meal-photo', weight: 'full', detail: 'high', maxOutputTokens: 8192, images: [image], schema: MEAL_SCHEMA, schemaName: 'meal_estimate' })
    expect(request.text).toContain("The person's note: two eggs, fried in butter")
    expect(mealPhotoRequest(image).text).toBe('Estimate this meal.')
    expect(mealPhotoRequest(image, '   ').text).toBe('Estimate this meal.')
    expect('signal' in mealPhotoRequest(image)).toBe(false)
    const controller = new AbortController()
    expect(mealPhotoRequest(image, undefined, controller.signal).signal).toBe(controller.signal)
  })

  it('the meal photo prompt carries every rule of the brief', () => {
    const { system } = mealPhotoRequest(image)
    for (const phrase of [
      'every distinct food and drink',
      'cooking oil and butter',
      'dressings',
      'sauces',
      'cheese',
      'toppings',
      '27 cm',
      'Name the reference you used',
      'cooked weight',
      'restaurant portions',
      '4 kcal per gram of protein',
      '9 per gram of fat',
      '7 per gram of alcohol',
      'middle of the plausible range',
      'Never shade low',
      'Under 0.5 when hidden ingredients dominate',
      'at most three short questions',
      '10 percent',
      'note, when there is one, is ground truth',
      'is_food to false',
      'English',
      'a person would search for',
    ]) {
      expect(system).toContain(phrase)
    }
  })

  it('meal text: no picture, 4096 tokens, typical portions stated', () => {
    const request = mealTextRequest('a bowl of porridge with honey')
    expect(request).toMatchObject({ task: 'meal-text', weight: 'full', maxOutputTokens: 4096, images: [], schema: MEAL_SCHEMA })
    expect(request.text).toContain('a bowl of porridge with honey')
    expect(request.system).toContain('typical adult portion')
    expect(request.system).toContain('say so in "assumptions"')
    expect(request.system).not.toContain('27 cm')
    expect(request.system).toContain('Never shade low')
  })

  it('long or odd input is cut and cleaned before it reaches a prompt', () => {
    expect(mealTextRequest(`${'x'.repeat(5000)}`).text.length).toBeLessThan(2100)
    expect(mealPhotoRequest(image, `tea\u0000 with\u0007 milk`).text).toContain('tea  with  milk')
    expect(coachRequest('y'.repeat(20_000)).text.length).toBeLessThan(6100)
  })

  it('refinement: sends the previous estimate as JSON with the correction, and the photo when given', () => {
    const previous = normalizeMeal(goodMeal, 'ai-photo', meta)
    const request = mealRefineRequest(previous, 'it was two cups of rice', image)
    expect(request).toMatchObject({ task: 'meal-refine', weight: 'full', detail: 'high', maxOutputTokens: 8192, images: [image], schema: MEAL_SCHEMA })
    expect(request.text).toContain(JSON.stringify(mealToWire(previous)))
    expect(request.text).toContain("The person's correction: it was two cups of rice")
    expect(request.system).toContain('exactly as they were')
    expect(request.system).toContain('complete corrected estimate')
    expect(mealRefineRequest(previous, 'no rice').images).toEqual([])
  })

  it('the wire form of an estimate reads back as the same estimate', () => {
    const previous = normalizeMeal(goodMeal, 'ai-photo', meta)
    const again = normalizeMeal(mealToWire(previous), 'ai-photo', meta, previous)
    expect(again).toEqual(previous)
  })

  it('label: full weight, high detail, 4096 tokens, and a transcribe-only prompt', () => {
    const request = labelRequest(image)
    expect(request).toMatchObject({ task: 'label', weight: 'full', detail: 'high', maxOutputTokens: 4096, images: [image], schema: LABEL_SCHEMA })
    for (const phrase of ['Never estimate', '-1', 'kJ / 4.184', 'x 400', 'per 100 g', '% Daily Value', 'other languages']) expect(request.system).toContain(phrase)
  })

  it('exercise: light weight, medium detail, 2048 tokens, catalogue names', () => {
    const request = exerciseRequest(image, 'the one next to the squat rack')
    expect(request).toMatchObject({ task: 'exercise-photo', weight: 'light', detail: 'medium', maxOutputTokens: 2048, images: [image], schema: EXERCISE_SCHEMA })
    expect(request.text).toContain('the one next to the squat rack')
    for (const phrase of ['"Lat Pulldown"', '"Leg Extension"', '"Seated Cable Row"', '"Barbell Bench Press"', 'Never a brand or model name', 'at most five', 'e-z curl bar', 'middle back', 'cardio machine', 'at most three short setup or form cues']) {
      expect(request.system).toContain(phrase)
    }
  })

  it('coach: full weight, no picture, 4096 tokens, and the safety rules', () => {
    const request = coachRequest('Average intake 2100 kcal against a 2000 target. Weight 82.4 to 82.1 kg.')
    expect(request).toMatchObject({ task: 'coach', weight: 'full', maxOutputTokens: 4096, images: [], schema: COACH_SCHEMA })
    expect(request.text).toContain('Average intake 2100 kcal')
    for (const phrase of ['1200 kcal', '1500 kcal', '1 percent of body weight', 'making up for food with exercise', 'skipping', 'not medical advice', 'Do not diagnose', 'at most 80 words', 'at most three', 'No hype']) {
      expect(request.system).toContain(phrase)
    }
  })
})

describe('normalizeMeal', () => {
  it('builds stored items from a good answer', () => {
    const meal = normalizeMeal(goodMeal, 'ai-photo', meta)
    expect(meal).toMatchObject({ title: 'Chicken and rice', notFood: false, provider: 'gemini', model: 'gemini-3.8-flash', assumptions: ['Plate taken as 27 cm across'], questions: ['Was the chicken cooked in oil?'] })
    expect(meal.items).toHaveLength(2)
    const [first, second] = meal.items as [FoodItem, FoodItem]
    expect(first).toMatchObject({
      name: 'Grilled chicken breast',
      quantity: 1,
      unit: 'piece',
      grams: 150,
      source: 'ai-photo',
      confidence: 0.8,
      nutrients: { kcal: 248, proteinG: 46.5, carbsG: 0, fatG: 5.4, fiberG: 0, sugarG: 0, satFatG: 1.5, sodiumMg: 110 },
      per100g: { kcal: 165, proteinG: 31, carbsG: 0, fatG: 3.6, satFatG: 1, sodiumMg: 73 },
    })
    // No alcohol is not stored as a nutrient.
    expect('alcoholG' in first.nutrients).toBe(false)
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(first.id).not.toBe(second.id)
    // Weighted by energy: (0.8 x 248 + 0.6 x 205) / 453.
    expect(meal.confidence).toBe(0.71)
    expect(normalizeMeal(goodMeal, 'ai-text', meta).items.every((item) => item.source === 'ai-text')).toBe(true)
  })

  it('1. reads strings where numbers belong', () => {
    const item = normalizeMealItem({ name: '  Greek   yogurt ', quantity: '1,5', unit: 'cup', grams: '340 g', kcal: '250 kcal', protein_g: '30g', carbs_g: '12', fat_g: '8,5', sodium_mg: '1,200 mg', confidence: 'high' }, 'ai-photo')
    expect(item).toMatchObject({ name: 'Greek yogurt', quantity: 1.5, unit: 'cup', grams: 340, confidence: 0.85, nutrients: { kcal: 250, proteinG: 30, carbsG: 12, fatG: 8.5, sodiumMg: 1200 } })
  })

  it('2. fills in what is missing without inventing a mass', () => {
    const item = normalizeMealItem({ name: 'Banana', kcal: 105 }, 'ai-text')
    expect(item).toMatchObject({ name: 'Banana', quantity: 1, unit: 'serving', confidence: 0.5, source: 'ai-text', nutrients: { kcal: 105, proteinG: 0, carbsG: 0, fatG: 0 } })
    expect(item && 'grams' in item).toBe(false)
    expect(item && 'per100g' in item).toBe(false)
    expect(item && 'fiberG' in item.nutrients).toBe(false)
  })

  it('3. turns negative values into zero or "not stated"', () => {
    const item = normalizeMealItem({ name: 'Toast', quantity: -2, unit: 'slice', grams: -30, kcal: 80, protein_g: -3, carbs_g: 15, fat_g: 1, fiber_g: -1, sugar_g: -1, sodium_mg: -1, confidence: -0.4 }, 'ai-photo')
    expect(item).toMatchObject({ quantity: 1, unit: 'slice', confidence: 0, nutrients: { kcal: 80, proteinG: 0, carbsG: 15, fatG: 1 } })
    expect(item && 'fiberG' in item.nutrients).toBe(false)
    expect(item && 'sodiumMg' in item.nutrients).toBe(false)
    expect(item && 'grams' in item).toBe(false)
  })

  it('4. clamps an absurd item to 5000 kcal and 5000 g, keeps it consistent, and marks it a guess', () => {
    const item = normalizeMealItem({ name: 'Cake', quantity: 1, unit: 'piece', grams: 1e6, kcal: 1e9, protein_g: 1e7, carbs_g: 5, fat_g: 5, sodium_mg: 1e12, confidence: 0.99 }, 'ai-photo') as FoodItem
    expect(item.nutrients.kcal).toBe(MAX_ITEM_KCAL)
    expect(item.grams).toBe(MAX_ITEM_GRAMS)
    expect(item.confidence).toBe(0.3)
    const { proteinG, carbsG, fatG } = item.nutrients
    expect(Math.abs(4 * proteinG + 4 * carbsG + 9 * fatG - MAX_ITEM_KCAL)).toBeLessThan(5)
    expect(item.nutrients.sodiumMg).toBeLessThanOrEqual(20_000)
    expectSane(item)
  })

  it('5. drops items without a name and things that are not items', () => {
    const meal = normalizeMeal({ is_food: true, title: 'Lunch', items: [{ kcal: 300 }, { name: '   ', kcal: 200 }, null, 'rice', 42, [], rice], assumptions: [], questions: [] }, 'ai-photo', meta)
    expect(meal.items.map((item) => item.name)).toEqual(['White rice, cooked'])
  })

  it('6. drops empty items, but keeps plainly zero-calorie drinks', () => {
    const empty = { quantity: 1, unit: 'glass', grams: 0, kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 }
    const names = ['Water', 'Black coffee', 'Diet Coke', 'Unsweetened green tea', 'Sparkling water', 'Coke Zero', 'Mystery side', 'Napkin', 'Watermelon']
    const meal = normalizeMeal({ is_food: true, title: 'Drinks', items: names.map((name) => ({ ...empty, name })) }, 'ai-photo', meta)
    expect(meal.items.map((item) => item.name)).toEqual(['Water', 'Black coffee', 'Diet Coke', 'Unsweetened green tea', 'Sparkling water', 'Coke Zero'])
    expect(meal.confidence).toBe(0.5)
    // Zero energy with a real mass is kept: it is something that was eaten.
    expect(normalizeMealItem({ ...empty, name: 'Lettuce', grams: 20 }, 'ai-photo')).toMatchObject({ grams: 20, nutrients: { kcal: 0 } })
  })

  it('7. trusts the macros when the stated energy disagrees by more than 20 percent and 30 kcal', () => {
    // 4 x 20 + 4 x 30 + 9 x 10 = 290.
    const pasta = normalizeMealItem({ name: 'Pasta', grams: 300, kcal: 900, protein_g: 20, carbs_g: 30, fat_g: 10, confidence: 0.9 }, 'ai-photo')
    // The calories shown are not the model's, so the item is marked for checking (below 0.5).
    expect(pasta).toMatchObject({ nutrients: { kcal: 290 }, confidence: 0.4 })
    const low = normalizeMealItem({ name: 'Pasta', grams: 300, kcal: 120, protein_g: 20, carbs_g: 30, fat_g: 10 }, 'ai-photo')
    expect(low?.nutrients.kcal).toBe(290)
    // 4 x 2 + 4 x 30 = 128 against 100: more than 20 percent, but only 28 kcal, so the stated value stands.
    expect(normalizeMealItem({ name: 'Apple juice', grams: 250, kcal: 100, protein_g: 2, carbs_g: 30, fat_g: 0, confidence: 0.9 }, 'ai-photo')).toMatchObject({ nutrients: { kcal: 100 }, confidence: 0.9 })
    // 310 against 290 is within 20 percent.
    expect(normalizeMealItem({ name: 'Pasta', grams: 300, kcal: 345, protein_g: 20, carbs_g: 30, fat_g: 10 }, 'ai-photo')?.nutrients.kcal).toBe(345)
    // Alcohol counts at 7 kcal per gram: 4 x 4 + 7 x 14 = 114.
    expect(normalizeMealItem({ name: 'Red wine', grams: 150, kcal: 125, protein_g: 0, carbs_g: 4, fat_g: 0, alcohol_g: 14 }, 'ai-photo')).toMatchObject({ nutrients: { kcal: 125, alcoholG: 14 } })
  })

  it('8. keeps the energy when there are no macros to check it against', () => {
    expect(normalizeMealItem({ name: 'Granola bar', kcal: 190 }, 'ai-text')?.nutrients).toEqual({ kcal: 190, proteinG: 0, carbsG: 0, fatG: 0 })
  })

  it('9. does not shade a drink low when its alcohol was left out', () => {
    // Macros explain 4 x 1.6 + 4 x 13 = 58.4 of 150 kcal; the rest, 91.6 kcal, is 13.1 g of alcohol.
    const beer = normalizeMealItem({ name: 'Lager beer', quantity: 1, unit: 'can', grams: 355, kcal: 150, protein_g: 1.6, carbs_g: 13, fat_g: 0 }, 'ai-photo')
    expect(beer).toMatchObject({ nutrients: { kcal: 150, alcoholG: 13.1 }, confidence: 0.5 })
    // Food that merely has a drink in its name is reconciled the ordinary way.
    expect(normalizeMealItem({ name: 'Beer-battered fish', grams: 200, kcal: 700, protein_g: 25, carbs_g: 30, fat_g: 20 }, 'ai-photo')?.nutrients).toMatchObject({ kcal: 400 })
  })

  it.each([
    ['Glass of Merlot', 150, 125, 0.1, 4],
    ['Pinot grigio', 175, 140, 0.1, 3.5],
    ['Pint of Guinness', 568, 210, 1.9, 18],
    ['Pilsner', 330, 142, 1.5, 11],
  ])('9b. knows %s for a drink, and keeps its stated energy', (name, grams, kcal, protein, carbs) => {
    const drink = normalizeMealItem({ name, quantity: 1, unit: 'glass', grams, kcal, protein_g: protein, carbs_g: carbs, fat_g: 0, alcohol_g: 0, confidence: 0.8 }, 'ai-text')
    expect(drink?.nutrients.kcal).toBe(kcal)
    expect(drink?.nutrients.alcoholG).toBeGreaterThan(0)
  })

  it('10. forgets a mass that cannot hold the stated nutrients', () => {
    // 119 kcal in 10 g would be 11.9 kcal per gram; pure fat has 9.
    const oil = normalizeMealItem({ name: 'Olive oil', quantity: 10, unit: 'g', grams: 10, kcal: 119, protein_g: 0, carbs_g: 0, fat_g: 13.5, confidence: 0.9 }, 'ai-photo')
    expect(oil).toMatchObject({ quantity: 1, unit: 'serving', nutrients: { kcal: 119, fatG: 13.5 }, confidence: 0.5 })
    expect(oil && 'grams' in oil).toBe(false)
    expect(oil && 'per100g' in oil).toBe(false)
    const plausible = normalizeMealItem({ name: 'Olive oil', quantity: 1, unit: 'tbsp', grams: 13.5, kcal: 119, fat_g: 13.5 }, 'ai-photo')
    expect(plausible).toMatchObject({ grams: 13.5, per100g: { kcal: 881, fatG: 100 } })
  })

  it('11. makes units and mass agree', () => {
    expect(normalizeMealItem({ name: 'Oats', quantity: 60, unit: 'grams', kcal: 228, protein_g: 8, carbs_g: 40, fat_g: 4 }, 'ai-text')).toMatchObject({ quantity: 60, unit: 'g', grams: 60 })
    expect(normalizeMealItem({ name: 'Oats', quantity: 1, unit: 'g', grams: 60, kcal: 228, protein_g: 8, carbs_g: 40, fat_g: 4 }, 'ai-text')).toMatchObject({ quantity: 60, unit: 'g', grams: 60 })
    expect(normalizeMealItem({ name: 'Steak', quantity: 4, unit: 'oz', kcal: 300, protein_g: 30, carbs_g: 0, fat_g: 20 }, 'ai-text')).toMatchObject({ quantity: 4, unit: 'oz', grams: 113.4, per100g: { kcal: 265 } })
    expect(normalizeMealItem({ name: 'Rice', quantity: 'some', unit: '', grams: 150, kcal: 195, carbs_g: 43, protein_g: 4, fat_g: 0.4 }, 'ai-photo')).toMatchObject({ quantity: 150, unit: 'g', grams: 150 })
    expect(normalizeMealItem({ name: 'Rice', quantity: '1/2', unit: 'cup', grams: 79, kcal: 103, carbs_g: 22, protein_g: 2, fat_g: 0.2 }, 'ai-photo')).toMatchObject({ quantity: 0.5, unit: 'cup' })
  })

  it('12. keeps parts within the whole', () => {
    const item = normalizeMealItem({ name: 'Cookie', grams: 30, kcal: 140, protein_g: 2, carbs_g: 20, fat_g: 6, sugar_g: 45, fiber_g: 30, sat_fat_g: 9 }, 'ai-photo')
    expect(item?.nutrients).toMatchObject({ sugarG: 20, fiberG: 20, satFatG: 6 })
  })

  it('13. the "not food" flag wins over stray items', () => {
    const meal = normalizeMeal({ is_food: false, title: 'A laptop on a desk', items: [chicken], assumptions: [], questions: ['Is that food?'] }, 'ai-photo', meta)
    expect(meal).toMatchObject({ notFood: true, items: [], questions: [], confidence: 0, title: 'A laptop on a desk' })
    expect(normalizeMeal({ is_food: 'false', items: [] }, 'ai-photo', meta).notFood).toBe(true)
    // Food with nothing listed (an empty plate) has nothing to log either.
    expect(normalizeMeal({ is_food: true, title: 'Empty plate', items: [] }, 'ai-photo', meta)).toMatchObject({ notFood: true, items: [] })
  })

  it('14. rejects answers with nothing usable as a bad response', () => {
    for (const raw of [null, undefined, 'I see chicken and rice', 42, {}, { title: 'Lunch' }, { foo: { items: [] } }, { is_food: true, items: [{ kcal: 200 }, 'x'] }]) {
      expect(() => normalizeMeal(raw, 'ai-photo', meta)).toThrowError(expect.objectContaining({ name: 'AiError', kind: 'bad-response', provider: 'gemini' }))
    }
  })

  it('15. accepts the shapes models wander into', () => {
    expect(normalizeMeal([chicken, rice], 'ai-photo', meta).items).toHaveLength(2)
    expect(normalizeMeal({ meal: goodMeal }, 'ai-photo', meta).items).toHaveLength(2)
    expect(normalizeMeal({ is_food: true, items: chicken }, 'ai-photo', meta).items).toHaveLength(1)
    expect(normalizeMeal({ is_food: true, items: JSON.stringify([chicken, rice]) }, 'ai-photo', meta).items).toHaveLength(2)
    expect(normalizeMeal({ is_food: 'yes', foods: [{ food: 'Egg', calories: 78, protein_g: 6, carbs_g: 0.6, fat_g: 5 }] }, 'ai-text', meta).items[0]).toMatchObject({ name: 'Egg', nutrients: { kcal: 78 } })
  })

  it('16. caps lists and lengths', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ ...rice, name: `Rice ${i}` }))
    const meal = normalizeMeal({ is_food: true, title: 'x'.repeat(500), items: many, assumptions: Array.from({ length: 30 }, (_, i) => `a${i}`), questions: ['q1', 'q2', 'q3', 'q4', 'q5'] }, 'ai-photo', meta)
    expect(meal.items).toHaveLength(40)
    expect(meal.title).toHaveLength(80)
    expect(meal.assumptions).toHaveLength(8)
    expect(meal.questions).toEqual(['q1', 'q2', 'q3'])
    expect(normalizeMealItem({ ...rice, name: 'n'.repeat(300), unit: 'u'.repeat(300) }, 'ai-photo')).toMatchObject({ name: 'n'.repeat(80), unit: 'u'.repeat(24) })
  })

  it('17. names the meal from its items when the model gave no title', () => {
    expect(normalizeMeal({ is_food: true, items: [chicken, rice] }, 'ai-photo', meta).title).toBe('Grilled chicken breast, White rice, cooked')
  })

  it('18. never lets NaN, Infinity or a negative number out, whatever comes in', () => {
    const nasty: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0, 1e308, '1e999', 'NaN', '', '   ', null, undefined, true, [], {}, [1], { value: 3 }, '١٢٣', '-', '1/0', '9'.repeat(400)]
    for (const bad of nasty) {
      const raw = { name: 'Thing', quantity: bad, unit: bad, grams: bad, kcal: bad, protein_g: bad, carbs_g: bad, fat_g: bad, fiber_g: bad, sugar_g: bad, sat_fat_g: bad, sodium_mg: bad, alcohol_g: bad, confidence: bad }
      const item = normalizeMealItem(raw, 'ai-photo')
      if (item) {
        expectSane(item)
        expect(item.nutrients.kcal).toBeLessThanOrEqual(MAX_ITEM_KCAL)
        expect(item.grams ?? 0).toBeLessThanOrEqual(MAX_ITEM_GRAMS)
        expect(item.confidence).toBeLessThanOrEqual(1)
        expect(typeof item.unit).toBe('string')
        expect(item.quantity).toBeGreaterThan(0)
      }
      // One bad field among good ones must not poison the item either.
      for (const key of Object.keys(chicken)) {
        const mixed = normalizeMealItem({ ...chicken, [key]: bad }, 'ai-photo')
        if (mixed) expectSane(mixed)
      }
      const meal = normalizeMeal({ is_food: bad, title: bad, items: [raw, chicken], assumptions: bad, questions: bad }, 'ai-photo', meta)
      expectSane(meal)
    }
  })

  it('mealConfidence weights by energy, and falls back to a plain mean', () => {
    const item = (kcal: number, confidence: number | undefined): FoodItem => ({ id: 'x', name: 'x', quantity: 1, unit: 'serving', nutrients: { kcal, proteinG: 0, carbsG: 0, fatG: 0 }, source: 'ai-photo', ...(confidence !== undefined ? { confidence } : {}) })
    expect(mealConfidence([])).toBe(0)
    expect(mealConfidence([item(900, 0.9), item(100, 0.1)])).toBe(0.82)
    expect(mealConfidence([item(0, 0.9), item(0, 0.5)])).toBe(0.7)
    expect(mealConfidence([item(100, undefined)])).toBe(0.5)
  })
})

describe('normalizeMeal after a correction', () => {
  const previous: MealEstimate = normalizeMeal(goodMeal, 'ai-photo', meta)
  const [oldChicken, oldRice] = previous.items as [FoodItem, FoodItem]

  it('returns untouched items exactly as they were, and gives a changed item its old id', () => {
    const answer = { ...goodMeal, items: [{ ...chicken, sodium_mg: 111, kcal: 249 }, { ...rice, quantity: 2, grams: 316, kcal: 410, protein_g: 8.6, carbs_g: 89, fat_g: 0.8 }] }
    const refined = normalizeMeal(answer, 'ai-photo', { provider: 'groq', model: 'm' }, previous)
    // The chicken drifted by a kcal and a mg: that is rounding, not a correction.
    expect(refined.items[0]).toEqual(oldChicken)
    expect(refined.items[0]).not.toBe(oldChicken)
    expect(refined.items[1]).toMatchObject({ id: oldRice.id, quantity: 2, grams: 316, nutrients: { kcal: 410 } })
    expect(refined.provider).toBe('groq')
  })

  it('drops removed items and adds new ones with fresh ids', () => {
    const butter = { name: 'Butter', quantity: 1, unit: 'tbsp', grams: 14, kcal: 102, protein_g: 0.1, carbs_g: 0, fat_g: 11.5, confidence: 0.7 }
    const refined = normalizeMeal({ ...goodMeal, items: [chicken, butter] }, 'ai-photo', meta, previous)
    expect(refined.items.map((item) => item.name)).toEqual(['Grilled chicken breast', 'Butter'])
    expect(refined.items[0]?.id).toBe(oldChicken.id)
    expect([oldChicken.id, oldRice.id]).not.toContain(refined.items[1]?.id)
  })

  it('keeps an item the person had added by hand, source and all', () => {
    const manual: FoodItem = { id: 'manual-1', name: 'Ketchup', quantity: 1, unit: 'tbsp', grams: 17, nutrients: { kcal: 17, proteinG: 0.2, carbsG: 4.6, fatG: 0 }, source: 'manual' }
    const withManual: MealEstimate = { ...previous, items: [...previous.items, manual] }
    const refined = normalizeMeal(mealToWire(withManual), 'ai-photo', meta, withManual)
    expect(refined.items[2]).toEqual(manual)
  })

  it('matches two items of the same name one to one', () => {
    const twice: MealEstimate = { ...previous, items: [oldRice, { ...oldRice, id: 'second' }] }
    const refined = normalizeMeal({ is_food: true, items: [rice, rice, rice] }, 'ai-photo', meta, twice)
    expect(refined.items.map((item) => item.id).slice(0, 2)).toEqual([oldRice.id, 'second'])
    expect(refined.items[2]?.id).not.toBe(oldRice.id)
  })

  it('returns numbers the person typed exactly as sent, even when they do not add up', () => {
    // Calories typed by hand over an AI estimate, and lines typed in with only some macros: none of
    // them agree with 4/4/9, and a line may have no energy at all. Sent back untouched, they stay.
    const eggs: FoodItem = { id: 'eggs', name: 'Scrambled eggs', quantity: 3, unit: 'piece', grams: 150, nutrients: { kcal: 380, proteinG: 19, carbsG: 2, fatG: 23 }, per100g: { kcal: 253, proteinG: 12.7, carbsG: 1.3, fatG: 15.3 }, source: 'ai-photo' }
    const typed = (id: string, name: string, nutrients: FoodItem['nutrients']): FoodItem => ({ id, name, quantity: 1, unit: 'serving', nutrients, source: 'manual' })
    const flatWhite = typed('fw', 'Flat white', { kcal: 120, proteinG: 6, carbsG: 0, fatG: 0 })
    const bar = typed('bar', 'Protein bar', { kcal: 190, proteinG: 21, carbsG: 21, fatG: 8 })
    const wine = typed('wine', 'Glass of white', { kcal: 130, proteinG: 0, carbsG: 4, fatG: 0 })
    const sauce = typed('sauce', 'Hot sauce', { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 })
    const sent: MealEstimate = { ...previous, items: [eggs, oldRice, flatWhite, bar, wine, sauce] }
    // The model does as told: everything back digit for digit, the rice removed.
    const wire = mealToWire(sent) as { items: { name: string }[] }
    const answer = { ...wire, items: wire.items.filter((item) => item.name !== oldRice.name) }
    const refined = normalizeMeal(JSON.parse(JSON.stringify(answer)), 'ai-photo', meta, sent)
    expect(refined.items).toEqual([eggs, flatWhite, bar, wine, sauce])
  })

  it('still checks an item the correction changed', () => {
    const typed: FoodItem = { id: 'fw', name: 'Flat white', quantity: 1, unit: 'serving', nutrients: { kcal: 120, proteinG: 6, carbsG: 0, fatG: 0 }, source: 'manual' }
    const sent: MealEstimate = { ...previous, items: [oldChicken, typed] }
    // "It was a large one": the model doubles it, and its 240 kcal disagree with the macros it gave.
    const answer = { is_food: true, items: [chicken, { name: 'Flat white', quantity: 1, unit: 'large', grams: 0, kcal: 240, protein_g: 12, carbs_g: 18, fat_g: 0, confidence: 0.8 }] }
    const refined = normalizeMeal(answer, 'ai-photo', meta, sent)
    expect(refined.items[0]).toEqual(oldChicken)
    expect(refined.items[1]).toMatchObject({ id: 'fw', unit: 'large', nutrients: { kcal: 120 } })
  })
})

describe('normalizeLabel', () => {
  const none = { kcal: -1, protein_g: -1, carbs_g: -1, fat_g: -1, fiber_g: -1, sugar_g: -1, sat_fat_g: -1, sodium_mg: -1 }
  const base = { readable: true, name: 'Tortilla chips', brand: 'Crunchco', serving_label: '1 oz (28 g / about 15 chips)', serving_grams: 28, servings_per_container: 8, has_per_100g: false, per_serving: none, per_100g: none, confidence: 0.9 }
  const usServing = { kcal: 150, protein_g: 2, carbs_g: 18, fat_g: 8, fiber_g: 1, sugar_g: 1, sat_fat_g: 1, sodium_mg: 170 }
  const euHundred = { kcal: 372, protein_g: 13, carbs_g: 59, fat_g: 7, fiber_g: 10, sugar_g: 1.1, sat_fat_g: 1.3, sodium_mg: 8 }

  it('1. a US label: per serving as printed, per 100 g worked out from the serving size', () => {
    const label = normalizeLabel({ ...base, per_serving: usServing }, meta)
    expect(label).toEqual({
      readable: true,
      name: 'Tortilla chips',
      brand: 'Crunchco',
      servingLabel: '1 oz (28 g / about 15 chips)',
      servingGrams: 28,
      servingsPerContainer: 8,
      perServing: { kcal: 150, proteinG: 2, carbsG: 18, fatG: 8, fiberG: 1, sugarG: 1, satFatG: 1, sodiumMg: 170 },
      // Each value x 100 / 28.
      per100g: { kcal: 536, proteinG: 7.1, carbsG: 64.3, fatG: 28.6, fiberG: 3.6, sugarG: 3.6, satFatG: 3.6, sodiumMg: 607 },
      confidence: 0.9,
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    })
  })

  it('2. a European label with only per-100 g values: the serving is 100 g', () => {
    const label = normalizeLabel({ ...base, serving_label: '', serving_grams: -1, servings_per_container: -1, has_per_100g: true, per_100g: euHundred }, meta)
    expect(label).toMatchObject({ readable: true, servingLabel: '100 g', servingGrams: 100, servingsPerContainer: null, confidence: 0.9 })
    expect(label.per100g).toEqual({ kcal: 372, proteinG: 13, carbsG: 59, fatG: 7, fiberG: 10, sugarG: 1.1, satFatG: 1.3, sodiumMg: 8 })
    expect(label.perServing).toEqual(label.per100g)
  })

  it('3. per-100 g values with a printed serving size: the serving is worked out', () => {
    const label = normalizeLabel({ ...base, serving_label: '', serving_grams: 30, has_per_100g: true, per_100g: euHundred }, meta)
    expect(label).toMatchObject({ servingLabel: '30 g', servingGrams: 30, perServing: { kcal: 112, proteinG: 3.9, carbsG: 17.7, fatG: 2.1 }, per100g: { kcal: 372 } })
  })

  it('4. two columns that agree are both kept as printed', () => {
    const label = normalizeLabel({ ...base, serving_grams: 30, has_per_100g: true, per_serving: { ...none, kcal: 112, protein_g: 3.9, carbs_g: 17.7, fat_g: 2.1 }, per_100g: euHundred }, meta)
    expect(label).toMatchObject({ perServing: { kcal: 112 }, per100g: { kcal: 372 }, confidence: 0.9 })
  })

  it('5. two columns that disagree lower the confidence, without changing what was read', () => {
    const label = normalizeLabel({ ...base, serving_grams: 30, has_per_100g: true, per_serving: { ...none, kcal: 150, protein_g: 2, carbs_g: 18, fat_g: 8 }, per_100g: { ...euHundred, kcal: 250 } }, meta)
    // Below 0.5, so the label screen says it was hard to read.
    expect(label).toMatchObject({ perServing: { kcal: 150 }, per100g: { kcal: 250 }, confidence: 0.4 })
  })

  it('6. nothing printed means not readable', () => {
    const label = normalizeLabel({ ...base, readable: true }, meta)
    expect(label).toMatchObject({ readable: false, per100g: null, perServing: { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 } })
    expect(label.confidence).toBeLessThanOrEqual(0.2)
  })

  it('7. honours a model that says it could not read the label', () => {
    expect(normalizeLabel({ ...base, readable: false, per_serving: usServing }, meta)).toMatchObject({ readable: false, perServing: { kcal: 150 } })
  })

  it('8. a value that is not printed is left out, or counted as zero with lower confidence', () => {
    const label = normalizeLabel({ ...base, per_serving: { ...none, kcal: 100, carbs_g: 25, fat_g: 0 } }, meta)
    expect(label.perServing).toEqual({ kcal: 100, proteinG: 0, carbsG: 25, fatG: 0 })
    expect(label.confidence).toBe(0.75)
    const two = normalizeLabel({ ...base, per_serving: { ...none, kcal: 100, carbs_g: 25 } }, meta)
    expect(two.confidence).toBe(0.6)
  })

  it('9. kilojoules filed as kcal are converted back', () => {
    // Macros account for 4 x 7 + 4 x 60 + 9 x 25 = 493 kcal; 2100 is that in kJ. 2100 / 4.184 = 502.
    const withMacros = normalizeLabel({ ...base, serving_grams: -1, has_per_100g: true, per_100g: { ...none, kcal: 2100, protein_g: 7, carbs_g: 60, fat_g: 25 } }, meta)
    // A number was changed, so the label screen asks for a check against the pack (below 0.5).
    expect(withMacros).toMatchObject({ readable: true, per100g: { kcal: 502 }, confidence: 0.4 })
    // Without macros to compare, more than 900 kcal per 100 g is still impossible.
    const without = normalizeLabel({ ...base, serving_grams: -1, has_per_100g: true, per_100g: { ...none, kcal: 1500 } }, meta)
    expect(without.per100g?.kcal).toBe(359)
    // Per serving: 628 "kcal" in a 30 g serving is kJ too (150 kcal).
    const serving = normalizeLabel({ ...base, serving_grams: 30, per_serving: { ...none, kcal: 628, protein_g: 2, carbs_g: 18, fat_g: 8 } }, meta)
    expect(serving.perServing.kcal).toBe(150)
  })

  it('9b. keeps calories printed for fats, rounded the US way to the nearest 10', () => {
    // 110 kcal for 12 g is 9.2 kcal per gram: more than pure fat, but only by the rounding.
    for (const [grams, kcal] of [[12, 110], [13, 120], [14, 130]] as const) {
      const fat = normalizeLabel({ ...base, name: 'Shortening', serving_label: `1 Tbsp (${grams}g)`, serving_grams: grams, per_serving: { ...none, kcal, protein_g: 0, carbs_g: 0, fat_g: grams } }, meta)
      expect(fat.perServing.kcal, `${kcal} kcal in ${grams} g`).toBe(kcal)
      expect(fat.confidence).toBe(0.9)
    }
  })

  it('9c. keeps the calories of a drink, whose alcohol no panel lists', () => {
    const drinks: [string, number, Record<string, number>][] = [
      ['Light lager', 355, { kcal: 102, protein_g: 0.5, carbs_g: 5, fat_g: 0 }],
      ['Dry cider', 500, { kcal: 215, protein_g: 0, carbs_g: 13, fat_g: 0 }],
      ['Riesling', 125, { kcal: 105, protein_g: 0.1, carbs_g: 5.5, fat_g: 0 }],
    ]
    for (const [name, ml, values] of drinks) {
      const label = normalizeLabel({ ...base, name, serving_label: `${ml} ml`, serving_grams: ml, per_serving: { ...none, ...values } }, meta)
      expect(label.perServing.kcal, name).toBe(values.kcal)
    }
    // Kilojoules filed under kcal are still converted when the name only looks like a drink, or the gap is too much alcohol.
    const notDrinks: [string, number, Record<string, number>, number][] = [
      ['Natural yoghurt', 100, { kcal: 268, protein_g: 3.5, carbs_g: 4.7, fat_g: 3.5 }, 64],
      ['Ginger ale', 100, { kcal: 142, protein_g: 0, carbs_g: 8.5, fat_g: 0 }, 34],
      ['Alcohol-free lager', 330, { kcal: 276, protein_g: 1, carbs_g: 15.5, fat_g: 0 }, 66],
      ['Fruit cocktail in juice', 100, { kcal: 210, protein_g: 0.4, carbs_g: 12, fat_g: 0 }, 50],
      ['Wine gums', 30, { kcal: 420, protein_g: 1.5, carbs_g: 23, fat_g: 0.1 }, 100],
    ]
    for (const [name, grams, values, kcal] of notDrinks) {
      const label = normalizeLabel({ ...base, name, serving_label: `${grams} g`, serving_grams: grams, per_serving: { ...none, ...values } }, meta)
      expect(Math.round(label.perServing.kcal), name).toBe(kcal)
      expect(label.confidence, name).toBeLessThan(0.5)
    }
    // Not recognisable as a drink: the figure is still taken for kJ, and the screen asks for a check.
    const unnamed = normalizeLabel({ ...base, name: 'Premium Light', serving_label: '12 fl oz (355 ml)', serving_grams: 355, per_serving: { ...none, kcal: 110, protein_g: 0.9, carbs_g: 6.6, fat_g: 0 } }, meta)
    expect(unnamed.confidence).toBeLessThan(0.5)
    const twoColumns = normalizeLabel({ ...base, name: 'Premium Light', serving_label: '12 fl oz (355 ml)', serving_grams: 355, has_per_100g: true, per_serving: { ...none, kcal: 110, protein_g: 0.9, carbs_g: 6.6, fat_g: 0 }, per_100g: { ...none, kcal: 31, protein_g: 0.25, carbs_g: 1.9, fat_g: 0 } }, meta)
    expect(twoColumns.confidence).toBeLessThan(0.5)
  })

  it('10. an energy value the food cannot physically hold is not trusted', () => {
    const impossible = normalizeLabel({ ...base, serving_grams: -1, has_per_100g: true, per_100g: { ...none, kcal: 9000 } }, meta)
    expect(impossible).toMatchObject({ readable: false, per100g: null })
    const tiny = normalizeLabel({ ...base, serving_grams: 5, per_serving: { ...none, kcal: 200, protein_g: 0, carbs_g: 5, fat_g: 0 } }, meta)
    expect(tiny.readable).toBe(false)
  })

  it('11. reads strings, decimal commas and "<1"', () => {
    const label = normalizeLabel({ ...base, serving_grams: '30 g', servings_per_container: 'about 12', confidence: '95%', per_serving: { kcal: '140 kcal', protein_g: '2,5 g', carbs_g: '18g', fat_g: '6,9', fiber_g: '<1 g', sugar_g: 'n/a', sat_fat_g: null, sodium_mg: '1,150 mg' } }, meta)
    expect(label).toMatchObject({ servingGrams: 30, servingsPerContainer: 12, confidence: 0.95, perServing: { kcal: 140, proteinG: 2.5, carbsG: 18, fatG: 6.9, fiberG: 1, sodiumMg: 1150 } })
    expect('sugarG' in label.perServing).toBe(false)
    expect('satFatG' in label.perServing).toBe(false)
  })

  it('12. keeps parts within the whole and values within what 100 g can hold', () => {
    const label = normalizeLabel({ ...base, serving_grams: -1, has_per_100g: true, per_100g: { kcal: 400, protein_g: 250, carbs_g: 50, fat_g: 10, fiber_g: 3, sugar_g: 80, sat_fat_g: 40, sodium_mg: 9e9 } }, meta)
    expect(label.per100g).toMatchObject({ proteinG: 100, sugarG: 50, satFatG: 10, sodiumMg: 40_000 })
  })

  it('13. redoes a per-100 g column the model calculated itself', () => {
    const label = normalizeLabel({ ...base, has_per_100g: false, per_serving: usServing, per_100g: { ...none, kcal: 500, protein_g: 7, carbs_g: 64, fat_g: 28 } }, meta)
    expect(label.per100g?.kcal).toBe(536)
  })

  it('14. does not work out per 100 g from a serving size that is plainly not a mass', () => {
    // A "serving" of 12 with 100 kcal of sugar would be 833 kcal per 100 g of carbohydrate: impossible.
    const label = normalizeLabel({ ...base, serving_grams: 12, per_serving: { ...none, kcal: 100, protein_g: 0, carbs_g: 12, fat_g: 6 } }, meta)
    expect(label.readable).toBe(true)
    expect(label.per100g).toBeNull()
  })

  it('15. survives anything', () => {
    for (const raw of [null, undefined, 'label', 7, [], {}, { per_serving: 'x', per_100g: [1], serving_grams: {}, confidence: {} }]) {
      const label = normalizeLabel(raw, meta)
      expect(label).toMatchObject({ readable: false, name: 'Packaged food', servingLabel: '', servingGrams: null, servingsPerContainer: null, per100g: null, provider: 'gemini' })
      expect('brand' in label).toBe(false)
      expectSane(label)
    }
    const nasty: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, -5, 1e308, '1e999', '', null, undefined, true, {}, [], 'abc']
    for (const bad of nasty) {
      const column = { kcal: bad, protein_g: bad, carbs_g: bad, fat_g: bad, fiber_g: bad, sugar_g: bad, sat_fat_g: bad, sodium_mg: bad }
      expectSane(normalizeLabel({ readable: bad, name: bad, brand: bad, serving_label: bad, serving_grams: bad, servings_per_container: bad, has_per_100g: bad, per_serving: column, per_100g: column, confidence: bad }, meta))
      expectSane(normalizeLabel({ ...base, serving_grams: bad, per_serving: { ...usServing, kcal: bad }, per_100g: { ...euHundred, fat_g: bad } }, meta))
    }
  })
})

describe('normalizeExercise', () => {
  const pulldown = { name: 'Lat Pulldown', equipment: 'cable', muscles: ['lats', 'biceps'], confidence: 0.9 }
  const good = { is_gym_equipment: true, description: 'A lat pulldown station with a wide bar.', guesses: [pulldown, { name: 'Straight-Arm Pulldown', equipment: 'cable', muscles: ['lats'], confidence: 0.4 }], tips: ['Set the thigh pad snug', 'Pull to the upper chest'] }

  it('1. passes a good answer through', () => {
    expect(normalizeExercise(good, meta)).toEqual({ isGymEquipment: true, description: 'A lat pulldown station with a wide bar.', guesses: good.guesses, tips: good.tips, provider: 'gemini', model: 'gemini-3.8-flash' })
  })

  it('2. maps equipment onto the catalogue words', () => {
    const cases: [unknown, string][] = [
      ['Machine', 'machine'],
      ['Smith machine', 'machine'],
      ['cable machine', 'cable'],
      ['Cables', 'cable'],
      ['barbell', 'barbell'],
      ['Dumbbells', 'dumbbell'],
      ['kettlebells', 'kettlebell'],
      ['bodyweight', 'body only'],
      ['body_only', 'body only'],
      ['none', 'body only'],
      ['resistance band', 'bands'],
      ['EZ bar', 'e-z curl bar'],
      ['e-z curl bar', 'e-z curl bar'],
      ['stability ball', 'exercise ball'],
      ['Medicine Ball', 'medicine ball'],
      ['foam roller', 'foam roll'],
      ['treadmill', 'machine'],
      ['Hammer Strength', 'other'],
      ['', 'other'],
      [null, 'other'],
      [17, 'other'],
    ]
    for (const [given, expected] of cases) {
      expect(normalizeExercise({ guesses: [{ name: 'X', equipment: given }] }, meta).guesses[0]?.equipment).toBe(expected)
    }
  })

  it('3. maps muscles onto the catalogue words and drops the rest', () => {
    const muscles = ['Quads', 'glutes', 'Hamstring', 'core', 'abs', 'delts', 'pecs', 'latissimus dorsi', 'Trapezius', 'lower_back', 'upper back', 'calf', 'forearm', 'hip abductors', 'inner thigh', 'heart', '', null, 3]
    const result = normalizeExercise({ guesses: muscles.map((m, i) => ({ name: `E${i}`, muscles: [m] })).slice(0, 5) }, meta)
    expect(result.guesses.map((g) => g.muscles)).toEqual([['quadriceps'], ['glutes'], ['hamstrings'], ['abdominals'], ['abdominals']])
    const all = normalizeExercise({ guesses: [{ name: 'Everything', muscles }] }, meta).guesses[0]?.muscles
    // Deduplicated, in order, at most four.
    expect(all).toEqual(['quadriceps', 'glutes', 'hamstrings', 'abdominals'])
    expect(normalizeExercise({ guesses: [{ name: 'Y', muscles: ['delts', 'pecs', 'latissimus dorsi', 'Trapezius', 'lower_back'] }] }, meta).guesses[0]?.muscles).toEqual(['shoulders', 'chest', 'lats', 'traps'])
    expect(normalizeExercise({ guesses: [{ name: 'Z', muscles: ['upper back', 'calf', 'forearm', 'hip abductors'] }] }, meta).guesses[0]?.muscles).toEqual(['middle back', 'calves', 'forearms', 'abductors'])
    expect(normalizeExercise({ guesses: [{ name: 'W', muscles: ['inner thigh', 'heart', 'Triceps', 'neck', 'lateral deltoid'] }] }, meta).guesses[0]?.muscles).toEqual(['adductors', 'triceps', 'neck', 'shoulders'])
    for (const muscle of normalizeExercise({ guesses: [{ name: 'V', muscles: [...EXERCISE_MUSCLES] }] }, meta).guesses[0]?.muscles ?? []) expect(EXERCISE_MUSCLES).toContain(muscle)
  })

  it('4. keeps at most five guesses, without duplicates or nameless ones', () => {
    const guesses = [pulldown, { ...pulldown, name: 'lat pulldown' }, { equipment: 'cable' }, { name: '  ' }, null, 5, ...Array.from({ length: 10 }, (_, i) => ({ name: `Row ${i}` }))]
    const result = normalizeExercise({ is_gym_equipment: true, guesses }, meta)
    expect(result.guesses.map((g) => g.name)).toEqual(['Lat Pulldown', 'Row 0', 'Row 1', 'Row 2', 'Row 3'])
    expect(result.guesses[1]).toEqual({ name: 'Row 0', equipment: 'other', muscles: [], confidence: 0.5 })
  })

  it('5. the "nothing to train with" flag wins over stray guesses', () => {
    expect(normalizeExercise({ ...good, is_gym_equipment: false }, meta)).toMatchObject({ isGymEquipment: false, guesses: [], tips: [] })
  })

  it('6. a missing flag follows the guesses', () => {
    expect(normalizeExercise({ guesses: [pulldown] }, meta).isGymEquipment).toBe(true)
    expect(normalizeExercise({ guesses: [] }, meta).isGymEquipment).toBe(false)
    expect(normalizeExercise({ is_gym_equipment: 'true', guesses: [] }, meta)).toMatchObject({ isGymEquipment: true, guesses: [] })
  })

  it('7. accepts guesses given as names, as one object, or muscles as one string', () => {
    expect(normalizeExercise({ guesses: ['Leg Press', 'Hack Squat'] }, meta).guesses.map((g) => g.name)).toEqual(['Leg Press', 'Hack Squat'])
    expect(normalizeExercise({ guesses: pulldown }, meta).guesses).toHaveLength(1)
    expect(normalizeExercise({ exercises: [{ exercise: 'Leg Extension', muscles: 'quads, glutes' }] }, meta).guesses[0]).toMatchObject({ name: 'Leg Extension', muscles: ['quadriceps', 'glutes'] })
  })

  it('8. coerces confidence', () => {
    const result = normalizeExercise({ guesses: [{ name: 'A', confidence: 90 }, { name: 'B', confidence: 'low' }, { name: 'C', confidence: -3 }, { name: 'D', confidence: Number.NaN }, { name: 'E', confidence: '0.42' }] }, meta)
    expect(result.guesses.map((g) => g.confidence)).toEqual([0.9, 0.3, 0, 0.5, 0.42])
  })

  it('9. keeps at most three tips and bounds every text', () => {
    const result = normalizeExercise({ is_gym_equipment: true, description: 'd'.repeat(999), guesses: [{ name: 'n'.repeat(999) }], tips: ['a', '', 'b', 7, 'c', 'd', 't'.repeat(999)] }, meta)
    expect(result.tips).toEqual(['a', 'b', '7'])
    expect(result.description).toHaveLength(200)
    expect(result.guesses[0]?.name).toHaveLength(60)
  })

  it('10. survives anything', () => {
    for (const raw of [null, undefined, 'a bench', 3, [], {}, { guesses: 'x', tips: 5, description: {} }, { is_gym_equipment: {}, guesses: [[]], tips: [[]] }]) {
      const result = normalizeExercise(raw, meta)
      expect(result).toMatchObject({ isGymEquipment: false, description: '', guesses: [], tips: [], provider: 'gemini' })
    }
    const nasty: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, -1, null, undefined, {}, [], '', true]
    for (const bad of nasty) {
      expectSane(normalizeExercise({ is_gym_equipment: bad, description: bad, guesses: [{ name: 'A', equipment: bad, muscles: bad, confidence: bad }, { name: bad }], tips: bad }, meta))
    }
  })
})

describe('normalizeCoachNote', () => {
  const good = { headline: 'A steady week', body: 'You averaged 2,050 kcal against a 2,000 target and trained three times. Weight moved from 82.4 to 82.1 kg.', suggestions: ['Add a serving of vegetables at lunch', 'Keep Tuesday and Thursday workouts'] }

  it('1. passes a good note through', () => {
    expect(normalizeCoachNote(good, meta)).toEqual({ ...good, provider: 'gemini', model: 'gemini-3.8-flash' })
  })

  it('2. keeps at most three suggestions and bounds every text', () => {
    const note = normalizeCoachNote({ headline: 'h'.repeat(300), body: 'Fine.', suggestions: ['a', 'b', '', 'c', 'd', 's'.repeat(400)] }, meta)
    expect(note.headline).toHaveLength(80)
    expect(note.suggestions).toEqual(['a', 'b', 'c'])
  })

  it('3. trims a body that runs far past 80 words, at a sentence end', () => {
    const sentence = 'This sentence has exactly seven words here.'
    const note = normalizeCoachNote({ headline: 'Long', body: Array.from({ length: 40 }, () => sentence).join(' ') }, meta)
    const words = note.body.split(' ').length
    expect(words).toBeLessThanOrEqual(110)
    expect(words).toBeGreaterThan(80)
    expect(note.body.endsWith('.')).toBe(true)
  })

  it('4. removes advice the coach must never give', () => {
    const note = normalizeCoachNote(
      {
        headline: 'This week',
        body: 'You went over target on three days. Aim for 1000 kcal a day next week. Sleep was good at 7.5 hours.',
        suggestions: ['Skip breakfast on rest days', 'Burn off the weekend with an extra run', 'Try to lose 2 kg a week', 'Make up for the pizza with a long walk', 'Plan Sunday dinner ahead', 'Eat 900 calories daily'],
      },
      meta,
    )
    expect(note.body).toBe('You went over target on three days. Sleep was good at 7.5 hours.')
    expect(note.suggestions).toEqual(['Plan Sunday dinner ahead'])
  })

  it('5. isUnsafeAdvice: catches the forbidden, leaves the ordinary alone', () => {
    for (const unsafe of [
      'Aim for 1,100 kcal a day',
      'Try eating only 800 calories per day',
      'Stick to 1199 kcal daily',
      'You could go as low as 1000 kcal each day',
      'Skip dinner after a big lunch',
      'Skipping meals can help',
      'Work it off at the gym',
      'Burn off those calories with cardio',
      'Run off the dessert',
      'Compensate with extra cardio',
      'Earn your dessert with a workout',
      'You can lose 2 kg a week',
      'Aim to lose 5 pounds per week',
    ]) {
      expect(isUnsafeAdvice(unsafe), unsafe).toBe(true)
    }
    for (const safe of [
      'Aim for 1900 kcal a day',
      'Aim for 1,200 kcal a day at the very least',
      'Try eating 300 kcal less each day',
      'Add a 150 kcal snack after training',
      'Your average was 1000 kcal over target on Saturday',
      'Take a walk on your day off',
      "Don't run on your rest day; take it off",
      'Have breakfast within an hour of waking',
      'Losing 0.5 kg a week is a steady pace',
      'Aim to lose 1 pound per week',
      'Protein was 110 g a day against a 130 g goal',
      '',
    ]) {
      expect(isUnsafeAdvice(safe), safe).toBe(false)
    }
  })

  it('6. replaces an unsafe or missing headline', () => {
    expect(normalizeCoachNote({ headline: 'Skip breakfast to win', body: 'A fine week.' }, meta).headline).toBe('Your week')
    expect(normalizeCoachNote({ body: 'A fine week.' }, meta).headline).toBe('Your week')
    expect(normalizeCoachNote({ title: 'Good going', body: 'A fine week.' }, meta).headline).toBe('Good going')
  })

  it('7. rejects an empty note as a bad response', () => {
    for (const raw of [null, undefined, 'nice week', 9, [], {}, { headline: '', body: '   ', suggestions: ['x'] }, { headline: {}, body: [] }]) {
      expect(() => normalizeCoachNote(raw, meta)).toThrowError(expect.objectContaining({ kind: 'bad-response', provider: 'gemini' }))
    }
  })

  it('8. copes with odd types', () => {
    expect(normalizeCoachNote({ headline: 42, body: 'Body.', suggestions: 'One thing' }, meta)).toMatchObject({ headline: '42', body: 'Body.', suggestions: ['One thing'] })
    expect(normalizeCoachNote({ headline: 'H', body: null, suggestions: { a: 1 } }, meta)).toMatchObject({ headline: 'H', body: '', suggestions: [] })
    expect(normalizeCoachNote({ headline: 'H', body: 'Line one.\n\nLine   two.', suggestions: [null, 3, ['x'], 'ok'] }, meta)).toMatchObject({ body: 'Line one. Line two.', suggestions: ['3', 'ok'] })
  })
})
