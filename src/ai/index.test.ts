import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { updateAiProvider } from '@/lib/settings'
import * as ai from './index'
import { fakeFetch, jsonResponse, type FakeCall } from './test-helpers'

const photo = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], { type: 'image/jpeg' })
const PHOTO_BASE64 = '/9j/4AECAw=='

const meal = {
  is_food: true,
  title: 'Eggs on toast',
  items: [
    { name: 'Fried egg', quantity: 2, unit: 'piece', grams: 92, kcal: 180, protein_g: 12.5, carbs_g: 0.8, fat_g: 14, fiber_g: 0, sugar_g: 0.4, sat_fat_g: 4, sodium_mg: 190, alcohol_g: 0, confidence: 0.8 },
    { name: 'Buttered toast', quantity: 1, unit: 'slice', grams: 40, kcal: 135, protein_g: 3.5, carbs_g: 17, fat_g: 6, fiber_g: 1, sugar_g: 1.5, sat_fat_g: 3, sodium_mg: 210, alcohol_g: 0, confidence: 0.6 },
  ],
  assumptions: ['Eggs fried in about a teaspoon of butter'],
  questions: [],
}

/** A Gemini stand-in: lists one model and answers every generateContent call with `answer`. */
function gemini(answer: unknown) {
  return fakeFetch((call) =>
    call.method === 'GET'
      ? jsonResponse(200, { models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }] })
      : jsonResponse(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }] }),
  )
}

const post = (calls: FakeCall[]) => calls.find((c) => c.method === 'POST')
const partsOf = (call: FakeCall | undefined) => (call?.body as { contents: { parts: Record<string, unknown>[] }[] }).contents[0]?.parts ?? []
const systemOf = (call: FakeCall | undefined) => (call?.body as { systemInstruction: { parts: { text: string }[] } }).systemInstruction.parts[0]?.text ?? ''
const generationOf = (call: FakeCall | undefined) => (call?.body as { generationConfig: Record<string, unknown> }).generationConfig

beforeEach(async () => {
  await db.kv.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the public API', () => {
  it('exports exactly what the contract lists', () => {
    expect(Object.keys(ai).sort()).toEqual(
      [
        'AiError',
        'PROVIDER_INFO',
        'clearAiLog',
        'coachNote',
        'configuredProviders',
        'describeAiError',
        'describeAiProgress',
        'elapsedText',
        'estimateMealFromPhoto',
        'estimateMealFromText',
        'formatAiLog',
        'identifyExerciseFromPhoto',
        'isAiConfigured',
        'isAiError',
        'readNutritionLabel',
        'recentAiRequests',
        'refineMealEstimate',
        'restoreAiLog',
        'testProvider',
        'useAiConfigured',
        'useAiLog',
        'useAiWait',
      ].sort(),
    )
  })

  it('tells onProgress what it is doing and keeps each request in the log, without the key or the words sent', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaSyProgressTestKey0123456789' })
    vi.stubGlobal('fetch', gemini(meal).fetch)
    const steps: string[] = []
    await ai.estimateMealFromText('two fried eggs on toast', { onProgress: (p) => steps.push(ai.describeAiProgress(p)) })
    expect(steps).toEqual(['Finding the models your key can use', 'Asking gemini-3.8-flash'])
    await vi.waitFor(async () => expect((await db.kv.get('ai:log'))?.value).toHaveLength(2))
    const text = ai.formatAiLog((await db.kv.get('ai:log'))?.value as ai.AiLogEntry[])
    // Newest first: the answer, then the list of models fetched before it.
    expect(text).toMatch(/\| Described meal \| gemini gemini-3\.8-flash \(legacy\) \| HTTP 200 \| \d+\.\d s \| answered\n/)
    expect(text).toMatch(/\| Described meal \| gemini list of models \| HTTP 200 \| \d+\.\d s \| answered$/)
    expect(text).not.toMatch(/AIzaSyProgress|eggs/)
  })

  it('rejects with no-key before anything is set up, and describeAiError explains it', async () => {
    const { fetch, calls } = gemini(meal)
    vi.stubGlobal('fetch', fetch)
    const error = await ai.estimateMealFromPhoto(photo).catch((e: unknown) => e)
    expect(ai.isAiError(error)).toBe(true)
    expect(error).toMatchObject({ kind: 'no-key' })
    expect(ai.describeAiError(error).action).toEqual({ label: 'Open Settings', kind: 'open-ai-settings' })
    expect(calls).toHaveLength(0)
  })

  it('estimateMealFromPhoto: sends the photo and the note with the stored key, returns stored-ready items', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const { fetch, calls } = gemini(meal)
    vi.stubGlobal('fetch', fetch)
    const estimate = await ai.estimateMealFromPhoto(photo, { note: 'fried in butter' })
    expect(estimate).toMatchObject({ title: 'Eggs on toast', notFood: false, provider: 'gemini', model: 'gemini-3.8-flash', assumptions: ['Eggs fried in about a teaspoon of butter'], questions: [] })
    expect(estimate.items.map((item) => [item.name, item.source, item.nutrients.kcal, item.grams])).toEqual([
      ['Fried egg', 'ai-photo', 180, 92],
      ['Buttered toast', 'ai-photo', 135, 40],
    ])
    // (0.8 x 180 + 0.6 x 135) / 315
    expect(estimate.confidence).toBe(0.71)
    const sent = post(calls)
    expect(sent?.headers['x-goog-api-key']).toBe('AIzaTest')
    expect(partsOf(sent)).toEqual([{ inlineData: { mimeType: 'image/jpeg', data: PHOTO_BASE64 } }, { text: "Estimate this meal.\n\nThe person's note: fried in butter" }])
    expect(generationOf(sent)).toMatchObject({ maxOutputTokens: 8192, mediaResolution: 'MEDIA_RESOLUTION_HIGH' })
    expect(systemOf(sent)).toContain('registered dietitian')
  })

  it('remembers what it learned in the kv table under ai: keys', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    vi.stubGlobal('fetch', gemini(meal).fetch)
    await ai.estimateMealFromPhoto(photo)
    const keys = (await db.kv.toArray()).map((row) => row.key).filter((key) => key !== 'settings')
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.every((key) => key.startsWith('ai:'))).toBe(true)
    expect(JSON.stringify(await db.kv.toArray())).not.toContain('AIzaTest"}') // the key itself is only in settings
    expect(keys.join(' ')).not.toContain('AIzaTest')
  })

  it('estimateMealFromText: no picture, text source', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const { fetch, calls } = gemini(meal)
    vi.stubGlobal('fetch', fetch)
    const estimate = await ai.estimateMealFromText('  two fried eggs on buttered toast ')
    expect(estimate.items.every((item) => item.source === 'ai-text')).toBe(true)
    expect(partsOf(post(calls))).toEqual([{ text: "Estimate this meal.\n\nThe person's description: two fried eggs on buttered toast" }])
    expect(generationOf(post(calls))).toMatchObject({ maxOutputTokens: 4096 })
    expect(generationOf(post(calls)).mediaResolution).toBeUndefined()
  })

  it('refineMealEstimate: sends the previous estimate and the correction, keeps untouched items exactly', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    vi.stubGlobal('fetch', gemini(meal).fetch)
    const first = await ai.estimateMealFromPhoto(photo)

    const corrected = { ...meal, items: [{ ...meal.items[0], quantity: 3, grams: 138, kcal: 270, protein_g: 18.8, carbs_g: 1.2, fat_g: 21 }, meal.items[1]] }
    const second = gemini(corrected)
    vi.stubGlobal('fetch', second.fetch)
    const refined = await ai.refineMealEstimate(first, 'it was three eggs', { image: photo })
    expect(refined.items[0]).toMatchObject({ id: first.items[0]?.id, quantity: 3, nutrients: { kcal: 270 }, source: 'ai-photo' })
    expect(refined.items[1]).toEqual(first.items[1])
    const parts = partsOf(post(second.calls))
    expect(parts[0]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: PHOTO_BASE64 } })
    expect(String(parts[1]?.text)).toContain('"name":"Fried egg"')
    expect(String(parts[1]?.text)).toContain("The person's correction: it was three eggs")

    // Without the photo, and for an estimate that began as text, new items are text items.
    const third = gemini({ ...meal, items: [...meal.items, { name: 'Orange juice', quantity: 1, unit: 'glass', grams: 250, kcal: 112, protein_g: 1.7, carbs_g: 26, fat_g: 0.5, confidence: 0.7 }] })
    vi.stubGlobal('fetch', third.fetch)
    const textFirst = { ...first, items: first.items.map((item) => ({ ...item, source: 'ai-text' as const })) }
    const withJuice = await ai.refineMealEstimate(textFirst, 'and a glass of orange juice')
    expect(withJuice.items[2]).toMatchObject({ name: 'Orange juice', source: 'ai-text' })
    expect(partsOf(post(third.calls))).toHaveLength(1)
  })

  it('readNutritionLabel: transcribes through the label prompt', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const none = { kcal: -1, protein_g: -1, carbs_g: -1, fat_g: -1, fiber_g: -1, sugar_g: -1, sat_fat_g: -1, sodium_mg: -1 }
    const { fetch, calls } = gemini({ readable: true, name: 'Oat biscuits', brand: 'Bakers', serving_label: '2 biscuits (30 g)', serving_grams: 30, servings_per_container: 10, has_per_100g: true, per_serving: { ...none, kcal: 140, protein_g: 2, carbs_g: 19, fat_g: 6 }, per_100g: { ...none, kcal: 467, protein_g: 6.7, carbs_g: 63, fat_g: 20 }, confidence: 0.92 })
    vi.stubGlobal('fetch', fetch)
    const label = await ai.readNutritionLabel(photo)
    expect(label).toMatchObject({ readable: true, name: 'Oat biscuits', brand: 'Bakers', servingLabel: '2 biscuits (30 g)', servingGrams: 30, servingsPerContainer: 10, perServing: { kcal: 140 }, per100g: { kcal: 467 }, confidence: 0.92, provider: 'gemini' })
    expect(systemOf(post(calls))).toContain('Never estimate')
    expect(generationOf(post(calls))).toMatchObject({ maxOutputTokens: 4096, mediaResolution: 'MEDIA_RESOLUTION_HIGH' })
  })

  it('identifyExerciseFromPhoto: a light job on the lighter model at medium detail', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const { fetch, calls } = gemini({ is_gym_equipment: true, description: 'A leg extension machine.', guesses: [{ name: 'Leg Extension', equipment: 'machine', muscles: ['quadriceps'], confidence: 0.95 }], tips: ['Line the knee up with the pivot'] })
    vi.stubGlobal('fetch', fetch)
    const result = await ai.identifyExerciseFromPhoto(photo, { note: 'blue one by the window' })
    expect(result).toEqual({ isGymEquipment: true, description: 'A leg extension machine.', guesses: [{ name: 'Leg Extension', equipment: 'machine', muscles: ['quadriceps'], confidence: 0.95 }], tips: ['Line the knee up with the pivot'], provider: 'gemini', model: 'gemini-3.5-flash-lite' })
    expect(post(calls)?.url).toContain('gemini-3.5-flash-lite')
    expect(generationOf(post(calls))).toMatchObject({ maxOutputTokens: 2048, mediaResolution: 'MEDIA_RESOLUTION_MEDIUM' })
    expect(String(partsOf(post(calls))[1]?.text)).toContain('blue one by the window')
  })

  it('coachNote: from the caller\'s summary, with unsafe advice removed', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const { fetch, calls } = gemini({ headline: 'Steady', body: 'You averaged 2,050 kcal against 2,000.', suggestions: ['Skip breakfast twice', 'Keep the Thursday session'] })
    vi.stubGlobal('fetch', fetch)
    const note = await ai.coachNote('Average intake 2050 kcal, target 2000.')
    expect(note).toEqual({ headline: 'Steady', body: 'You averaged 2,050 kcal against 2,000.', suggestions: ['Keep the Thursday session'], provider: 'gemini', model: 'gemini-3.8-flash' })
    expect(partsOf(post(calls))).toEqual([{ text: "This week's summary:\nAverage intake 2050 kcal, target 2000." }])
  })

  it('falls back to the second provider and says who answered', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaBad' })
    await updateAiProvider('groq', { apiKey: 'gsk_good' })
    const { fetch } = fakeFetch((call) => {
      if (call.url.includes('generativelanguage')) return jsonResponse(400, { error: { message: 'API key not valid. Please pass a valid API key.', details: [{ reason: 'API_KEY_INVALID' }] } })
      if (call.method === 'GET') return jsonResponse(200, { data: [{ id: 'qwen/qwen3.8-27b', active: true }] })
      return jsonResponse(200, { model: 'qwen/qwen3.8-27b', choices: [{ message: { content: JSON.stringify(meal) }, finish_reason: 'stop' }] })
    })
    vi.stubGlobal('fetch', fetch)
    expect(await ai.estimateMealFromPhoto(photo)).toMatchObject({ provider: 'groq', model: 'qwen/qwen3.8-27b', title: 'Eggs on toast' })
  })

  it('every call rejects with an AiError: garbled answers, refusals, offline', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    vi.stubGlobal('fetch', gemini({ unexpected: 'shape' }).fetch)
    await expect(ai.estimateMealFromPhoto(photo)).rejects.toMatchObject({ name: 'AiError', kind: 'bad-response', provider: 'gemini' })
    await expect(ai.coachNote('summary')).rejects.toMatchObject({ kind: 'bad-response' })

    vi.stubGlobal('fetch', fakeFetch(() => jsonResponse(200, { promptFeedback: { blockReason: 'SAFETY' } })).fetch)
    const refused = await ai.estimateMealFromPhoto(photo).catch((e: unknown) => e)
    expect(refused).toMatchObject({ name: 'AiError', kind: 'blocked', provider: 'gemini' })
    expect(ai.describeAiError(refused).title).toBe('The service declined this one')

    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')))
    const offline = await ai.readNutritionLabel(photo).catch((e: unknown) => e)
    expect(offline).toMatchObject({ kind: 'network' })
    expect(ai.describeAiError(offline).body).toMatch(/offline/)
  })

  it('rejects empty input without calling anyone', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const { fetch, calls } = gemini(meal)
    vi.stubGlobal('fetch', fetch)
    await expect(ai.estimateMealFromPhoto(new Blob([]))).rejects.toMatchObject({ name: 'AiError', kind: 'bad-response' })
    await expect(ai.estimateMealFromText('   ')).rejects.toMatchObject({ name: 'AiError', kind: 'bad-response' })
    await expect(ai.coachNote('')).rejects.toMatchObject({ name: 'AiError' })
    const first = await ai.estimateMealFromText('eggs')
    calls.length = 0
    await expect(ai.refineMealEstimate(first, ' ')).rejects.toMatchObject({ name: 'AiError' })
    expect(calls).toHaveLength(0)
  })

  it('aborting rejects with kind aborted, before and during the request', async () => {
    await updateAiProvider('gemini', { apiKey: 'AIzaTest' })
    const before = new AbortController()
    before.abort()
    const { fetch, calls } = gemini(meal)
    vi.stubGlobal('fetch', fetch)
    for (const call of [
      () => ai.estimateMealFromPhoto(photo, { signal: before.signal }),
      () => ai.estimateMealFromText('eggs', { signal: before.signal }),
      () => ai.readNutritionLabel(photo, { signal: before.signal }),
      () => ai.identifyExerciseFromPhoto(photo, { signal: before.signal }),
      () => ai.coachNote('week', { signal: before.signal }),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'AiError', kind: 'aborted' })
    }
    expect(calls).toHaveLength(0)

    const during = new AbortController()
    vi.stubGlobal('fetch', (_input: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
    const pending = ai.estimateMealFromPhoto(photo, { signal: during.signal })
    setTimeout(() => during.abort(), 10)
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('testProvider and configuredProviders work from the public entry', async () => {
    const settings = await updateAiProvider('groq', { apiKey: 'gsk_x' })
    expect(ai.configuredProviders(settings)).toEqual(['groq'])
    expect(ai.isAiConfigured(settings)).toBe(true)
    vi.stubGlobal('fetch', fakeFetch(() => jsonResponse(401, { error: { message: 'Invalid API Key', code: 'invalid_api_key' } })).fetch)
    expect(await ai.testProvider('groq', { apiKey: 'gsk_x', model: '' })).toEqual({ ok: false, message: 'Groq did not accept this key.' })
  })
})
