/**
 * Development only: canned states of the meal flow, so its screens can be
 * looked at without a camera, a key or the network. Loaded through a dynamic
 * import behind `import.meta.env.DEV`, so none of this is in a production build.
 * Open e.g. #/food?flow=photo&fixture=estimate (see FoodScreen for `flow`).
 */
import { AiError, type LabelReading, type MealEstimate } from '@/ai'
import type { FoodHit } from '@/lib/food/search'
import type { PreparedImage } from '@/lib/images'
import type { FoodItem, Nutrients } from '@/lib/types'
import type { OnlineState } from './flow/pickers'
import type { BarcodePhase } from './flow/starts'

export interface MealFixture {
  /** Show the "needs a key" explanation whatever the settings say. */
  noKey?: boolean
  photo?: { image: PreparedImage; state?: 'working' | 'error' | 'not-food'; error?: unknown; note?: string }
  /** Go to the editor with this estimate. */
  estimate?: MealEstimate
  /** Open the first item of the estimate for editing. */
  openFirst?: boolean
  refineError?: unknown
  describe?: { text: string; state?: 'working' }
  label?: { image: PreparedImage; reading?: LabelReading }
  barcode?: { hit?: FoodHit; phase?: BarcodePhase; code?: string; message?: string }
  search?: { query: string; online?: OnlineState }
}

function canvasOf(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return { canvas, ctx: canvas.getContext('2d') }
}

function toImage(canvas: HTMLCanvasElement): Promise<PreparedImage> {
  return new Promise<PreparedImage>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve({ blob, width: canvas.width, height: canvas.height }) : reject(new Error('no canvas'))), 'image/jpeg', 0.85),
  )
}

/** A stand-in meal photo: a drawn plate of eggs, toast and greens, so the layout has a real image to place. */
function drawnPlate(): Promise<PreparedImage> {
  const { canvas, ctx } = canvasOf(1200, 900)
  if (ctx) {
    const table = ctx.createLinearGradient(0, 0, 1200, 900)
    table.addColorStop(0, '#5a4636')
    table.addColorStop(1, '#2f241c')
    ctx.fillStyle = table
    ctx.fillRect(0, 0, 1200, 900)
    ctx.strokeStyle = 'rgba(0,0,0,0.18)'
    ctx.lineWidth = 3
    for (let y = 60; y < 900; y += 110) {
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(1200, y + 24)
      ctx.stroke()
    }
    ctx.fillStyle = 'rgba(0,0,0,0.35)'
    ctx.beginPath()
    ctx.ellipse(612, 478, 372, 352, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#f3efe6'
    ctx.beginPath()
    ctx.ellipse(600, 450, 370, 350, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = '#ddd6c8'
    ctx.lineWidth = 10
    ctx.beginPath()
    ctx.ellipse(600, 450, 290, 272, 0, 0, Math.PI * 2)
    ctx.stroke()
    // Two slices of toast.
    for (const [x, y, turn] of [[430, 340, -0.25], [520, 420, 0.12]] as const) {
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(turn)
      ctx.fillStyle = '#8a5a2b'
      ctx.beginPath()
      ctx.roundRect(-120, -95, 240, 190, 34)
      ctx.fill()
      ctx.fillStyle = '#d9a55a'
      ctx.beginPath()
      ctx.roundRect(-102, -78, 204, 156, 26)
      ctx.fill()
      ctx.restore()
    }
    // Scrambled eggs.
    ctx.fillStyle = '#f2c94c'
    for (const [x, y, r] of [[700, 520, 92], [770, 470, 70], [650, 590, 74], [760, 580, 66], [690, 450, 58]] as const) {
      ctx.beginPath()
      ctx.ellipse(x, y, r, r * 0.8, 0.4, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.fillStyle = '#f7dc7d'
    for (const [x, y, r] of [[690, 500, 40], [760, 540, 30], [668, 580, 26]] as const) {
      ctx.beginPath()
      ctx.ellipse(x, y, r, r * 0.7, 0.2, 0, Math.PI * 2)
      ctx.fill()
    }
    // Greens and tomato.
    ctx.fillStyle = '#4f8f3a'
    for (const [x, y, r] of [[470, 610, 54], [540, 640, 46], [430, 560, 40]] as const) {
      ctx.beginPath()
      ctx.ellipse(x, y, r, r * 0.6, -0.6, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.fillStyle = '#c8402f'
    for (const [x, y] of [[800, 330], [850, 380]] as const) {
      ctx.beginPath()
      ctx.arc(x, y, 34, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  return toImage(canvas)
}

/** A stand-in photo of a nutrition panel. */
function drawnLabel(): Promise<PreparedImage> {
  const { canvas, ctx } = canvasOf(900, 1100)
  if (ctx) {
    ctx.fillStyle = '#d9d2c3'
    ctx.fillRect(0, 0, 900, 1100)
    ctx.fillStyle = '#fbfaf6'
    ctx.fillRect(90, 90, 720, 920)
    ctx.strokeStyle = '#1c1c1c'
    ctx.lineWidth = 6
    ctx.strokeRect(90, 90, 720, 920)
    ctx.fillStyle = '#1c1c1c'
    ctx.font = '700 64px sans-serif'
    ctx.fillText('Nutrition', 124, 180)
    ctx.fillRect(124, 210, 652, 14)
    ctx.font = '500 34px sans-serif'
    const rows = ['Serving size 170 g', 'Energy 160 kcal', 'Protein 17 g', 'Carbohydrate 6 g', 'of which sugars 6 g', 'Fat 8 g', 'of which saturates 5 g', 'Salt 0.15 g']
    rows.forEach((row, i) => {
      ctx.fillText(row, 124, 290 + i * 84)
      ctx.fillRect(124, 312 + i * 84, 652, 2)
    })
  }
  return toImage(canvas)
}

function ai(id: string, name: string, quantity: number, unit: string, grams: number, nutrients: Nutrients, confidence: number): FoodItem {
  const per = (value: number) => Math.round((value * 1000) / grams) / 10
  return {
    id,
    name,
    quantity,
    unit,
    grams,
    nutrients,
    per100g: { kcal: Math.round((nutrients.kcal * 100) / grams), proteinG: per(nutrients.proteinG), carbsG: per(nutrients.carbsG), fatG: per(nutrients.fatG) },
    confidence,
    source: 'ai-photo',
  }
}

const BREAKFAST: MealEstimate = {
  title: 'Scrambled eggs on sourdough',
  items: [
    ai('fx-eggs', 'Scrambled eggs', 3, 'egg', 165, { kcal: 278, proteinG: 19.2, carbsG: 2.4, fatG: 21.1, fiberG: 0, sugarG: 1.8, satFatG: 7.4, sodiumMg: 310 }, 0.82),
    ai('fx-toast', 'Sourdough toast', 2, 'slice', 76, { kcal: 198, proteinG: 7.6, carbsG: 38.4, fatG: 1.4, fiberG: 1.8, sugarG: 1.6, satFatG: 0.3, sodiumMg: 380 }, 0.78),
    ai('fx-butter', 'Butter', 10, 'g', 10, { kcal: 72, proteinG: 0.1, carbsG: 0, fatG: 8.1, fiberG: 0, sugarG: 0, satFatG: 5.1, sodiumMg: 64 }, 0.38),
    ai('fx-greens', 'Rocket and cherry tomatoes', 1, 'handful', 60, { kcal: 14, proteinG: 1.1, carbsG: 2.2, fatG: 0.3, fiberG: 1, sugarG: 1.7, satFatG: 0, sodiumMg: 12 }, 0.7),
  ],
  assumptions: ['Three medium eggs, scrambled with a little butter', 'Toast is buttered, about a teaspoon per slice', 'No oil on the greens'],
  questions: ['Was there cheese in the eggs?', 'How much butter was on the toast?'],
  confidence: 0.74,
  notFood: false,
  provider: 'gemini',
  model: 'gemini-2.5-flash',
}

const YOGHURT_LABEL: LabelReading = {
  readable: true,
  name: 'Greek style yoghurt',
  brand: 'Hillside Dairy',
  servingLabel: '170 g',
  servingGrams: 170,
  servingsPerContainer: 3,
  perServing: { kcal: 160, proteinG: 17, carbsG: 6, fatG: 8, sugarG: 6, satFatG: 5, sodiumMg: 60 },
  per100g: { kcal: 94, proteinG: 10, carbsG: 3.5, fatG: 4.7, sugarG: 3.5, satFatG: 2.9, sodiumMg: 35 },
  confidence: 0.91,
  provider: 'gemini',
  model: 'gemini-2.5-flash',
}

const OAT_BISCUITS: FoodHit = {
  key: 'off:5000000000017',
  name: 'Rough oatcakes',
  brand: 'Glen Mill',
  source: 'off',
  per100g: { kcal: 436, proteinG: 10.2, carbsG: 58.6, fatG: 16.4, fiberG: 8.6, sugarG: 0.9, satFatG: 4.3, sodiumMg: 590 },
  perServing: { kcal: 92, proteinG: 2.1, carbsG: 12.3, fatG: 3.4, fiberG: 1.8, sugarG: 0.2, satFatG: 0.9, sodiumMg: 124 },
  servingGrams: 21,
  servingLabel: '2 oatcakes (21 g)',
  portions: [],
  barcode: '5000000000017',
  scanned: true,
}

const ONLINE_HITS: FoodHit[] = [
  { ...OAT_BISCUITS, key: 'off:1', scanned: false },
  {
    key: 'off:2',
    name: 'Oat drink barista',
    brand: 'Northfield',
    source: 'off',
    per100g: { kcal: 59, proteinG: 1, carbsG: 6.6, fatG: 3, sugarG: 4 },
    servingGrams: 250,
    servingLabel: '250 ml',
    portions: [],
    perMl: true,
  },
  {
    key: 'off:3',
    name: 'Porridge oats',
    brand: 'Glen Mill',
    source: 'off',
    per100g: { kcal: 374, proteinG: 11, carbsG: 60, fatG: 8, fiberG: 9 },
    servingGrams: 40,
    servingLabel: '40 g',
    portions: [],
  },
]

/** The canned state called `name`, or null when there is none. */
export async function loadMealFixture(name: string): Promise<MealFixture | null> {
  switch (name) {
    case 'preview':
      return { photo: { image: await drawnPlate(), note: 'Eggs cooked in butter' } }
    case 'estimating':
      return { photo: { image: await drawnPlate(), state: 'working' } }
    case 'error':
      return { photo: { image: await drawnPlate(), state: 'error', error: new AiError('quota', 'Daily quota exceeded.', { provider: 'gemini', status: 429, retryAfterSec: 5 * 3600 }) } }
    case 'rate-limit':
      return { photo: { image: await drawnPlate(), state: 'error', error: new AiError('rate-limit', 'Too many requests.', { provider: 'gemini', status: 429, retryAfterSec: 24 }) } }
    case 'not-food':
      return { photo: { image: await drawnLabel(), state: 'not-food' } }
    case 'estimate':
      return { photo: { image: await drawnPlate() }, estimate: BREAKFAST }
    case 'estimate-item':
      return { photo: { image: await drawnPlate() }, estimate: BREAKFAST, openFirst: true }
    case 'refine-error':
      return { photo: { image: await drawnPlate() }, estimate: BREAKFAST, refineError: new AiError('network', 'Failed to fetch.', { provider: 'gemini' }) }
    case 'describe-working':
      return { describe: { text: '2 scrambled eggs, 2 slices of sourdough with butter, a flat white', state: 'working' } }
    case 'label':
      return { label: { image: await drawnLabel(), reading: YOGHURT_LABEL } }
    case 'label-unreadable':
      return { label: { image: await drawnPlate(), reading: { ...YOGHURT_LABEL, readable: false, name: '', confidence: 0 } } }
    case 'barcode-found':
      return { barcode: { hit: OAT_BISCUITS } }
    case 'barcode-missing':
      return { barcode: { phase: 'missing', code: '5000000000017' } }
    case 'barcode-looking':
      return { barcode: { phase: 'looking', code: '5000000000017' } }
    case 'online':
      return { search: { query: 'oat', online: { phase: 'done', query: 'oat', hits: ONLINE_HITS } } }
    case 'online-limit':
      return { search: { query: 'oat', online: { phase: 'failed', query: 'oat', message: 'Too many lookups in a minute. Try again in 40 s.' } } }
    case 'query':
      return { search: { query: 'chicken' } }
    case 'no-key':
      return { noKey: true }
    default:
      return null
  }
}
