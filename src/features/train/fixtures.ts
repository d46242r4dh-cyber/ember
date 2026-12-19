/**
 * Development only: canned states of the photo flow, so its screens can be
 * looked at without a camera, a key or the network. Loaded through a dynamic
 * import behind `import.meta.env.DEV`, so none of this is in a production build.
 * Open e.g. #/train?fixture=photo-result and start "Photograph a machine".
 */
import { AiError, type ExerciseIdentification } from '@/ai'
import type { PreparedImage } from '@/lib/images'

export interface PhotoFixture {
  /** The state to show: a result, the identifying spinner, an error after identifying, or the no-key message. */
  state: 'result' | 'working' | 'error' | 'no-key' | 'preview'
  image: PreparedImage
  result?: ExerciseIdentification
  error?: unknown
}

/** A stand-in photo: a drawn gym machine, so the layout has a real image to place. */
async function drawnPhoto(): Promise<PreparedImage> {
  const width = 960
  const height = 720
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx) {
    const wall = ctx.createLinearGradient(0, 0, 0, height)
    wall.addColorStop(0, '#39424d')
    wall.addColorStop(0.62, '#2a323b')
    wall.addColorStop(0.62, '#1b2026')
    wall.addColorStop(1, '#14181c')
    ctx.fillStyle = wall
    ctx.fillRect(0, 0, width, height)
    ctx.strokeStyle = '#c9d1d9'
    ctx.lineWidth = 16
    ctx.lineCap = 'round'
    ctx.strokeRect(330, 90, 300, 520)
    ctx.beginPath()
    ctx.moveTo(250, 150)
    ctx.lineTo(710, 150)
    ctx.moveTo(480, 90)
    ctx.lineTo(480, 150)
    ctx.stroke()
    ctx.fillStyle = '#0d1013'
    for (let i = 0; i < 9; i++) ctx.fillRect(560, 250 + i * 34, 60, 26)
    ctx.fillStyle = '#b5482a'
    ctx.fillRect(400, 430, 130, 30)
    ctx.fillRect(400, 470, 30, 120)
  }
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no canvas'))), 'image/jpeg', 0.8))
  return { blob, width, height }
}

const LAT_PULLDOWN: ExerciseIdentification = {
  isGymEquipment: true,
  description: 'A cable lat pulldown station with a wide bar, a padded seat and thigh pads.',
  guesses: [
    { name: 'Wide-Grip Lat Pulldown', equipment: 'cable', muscles: ['lats'], confidence: 0.86 },
    { name: 'Close-Grip Front Lat Pulldown', equipment: 'cable', muscles: ['lats'], confidence: 0.52 },
    { name: 'Underhand Cable Pulldowns', equipment: 'cable', muscles: ['lats', 'biceps'], confidence: 0.4 },
    { name: 'Straight-Arm Pulldown', equipment: 'cable', muscles: ['lats'], confidence: 0.3 },
    { name: 'Seated Cable Rows', equipment: 'cable', muscles: ['middle back'], confidence: 0.18 },
  ],
  tips: ['Set the thigh pad so your legs are held firmly.', 'Pull the bar to your upper chest, not behind your neck.', 'Let the weight up slowly until your arms are straight.'],
  provider: 'gemini',
  model: 'fixture',
}

const NOT_GYM: ExerciseIdentification = {
  isGymEquipment: false,
  description: 'A kitchen table with a laptop and a cup of coffee.',
  guesses: [],
  tips: [],
  provider: 'gemini',
  model: 'fixture',
}

const NO_MATCH: ExerciseIdentification = {
  isGymEquipment: true,
  description: 'A plate-loaded machine with two long handles and a chest pad.',
  guesses: [{ name: 'Zorblat Glide Press', equipment: 'machine', muscles: ['chest'], confidence: 0.4 }],
  tips: ['Set the seat so the handles line up with mid-chest.'],
  provider: 'gemini',
  model: 'fixture',
}

/** The fixture for a `fixture=` query value, or null when the name is not one of the photo flow's. */
export async function loadPhotoFixture(name: string): Promise<PhotoFixture | null> {
  switch (name) {
    case 'photo-result':
      return { state: 'result', image: await drawnPhoto(), result: LAT_PULLDOWN }
    case 'photo-notgym':
      return { state: 'result', image: await drawnPhoto(), result: NOT_GYM }
    case 'photo-nomatch':
      return { state: 'result', image: await drawnPhoto(), result: NO_MATCH }
    case 'photo-preview':
      return { state: 'preview', image: await drawnPhoto() }
    case 'photo-working':
      return { state: 'working', image: await drawnPhoto() }
    case 'photo-error':
      return { state: 'error', image: await drawnPhoto(), error: new AiError('rate-limit', 'Too many requests.', { provider: 'gemini', retryAfterSec: 30 }) }
    case 'photo-nokey':
      return { state: 'no-key', image: await drawnPhoto() }
    default:
      return null
  }
}
