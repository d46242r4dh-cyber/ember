/**
 * The AI layer's public API; the contract is described in ./api.
 * Screens import from '@/ai' and nowhere deeper.
 */
import { blobToBase64 } from '@/lib/images'
import type { CoachNote, ExerciseIdentification, LabelReading, MealEstimate } from './api'
import { runAi } from './providers'
import {
  coachRequest,
  exerciseRequest,
  labelRequest,
  mealPhotoRequest,
  mealRefineRequest,
  mealTextRequest,
  normalizeCoachNote,
  normalizeExercise,
  normalizeLabel,
  normalizeMeal,
} from './tasks'
import { AiError, type AiImage } from './types'

export type { AiErrorDescription, CoachNote, ExerciseGuess, ExerciseIdentification, LabelReading, MealEstimate, ProviderInfo, ProviderTest } from './api'
export { PROVIDER_INFO, configuredProviders, describeAiError, isAiConfigured, testProvider, useAiConfigured } from './providers'
export { AiError, isAiError } from './types'
export type { AiErrorKind } from './types'

function stopIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AiError('aborted', 'Cancelled.')
}

/** A prepared photo as the base64 the providers take. Rejects with AiError when the blob is empty or unreadable. */
async function toAiImage(image: Blob, signal: AbortSignal | undefined): Promise<AiImage> {
  stopIfAborted(signal)
  if (!(image instanceof Blob) || image.size === 0) throw new AiError('bad-response', 'The photo is empty.')
  let base64: string
  try {
    base64 = await blobToBase64(image)
  } catch {
    throw new AiError('bad-response', 'The photo could not be read.')
  }
  stopIfAborted(signal)
  return { mime: image.type || 'image/jpeg', base64 }
}

function needText(text: string, what: string): string {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!trimmed) throw new AiError('bad-response', `There is no ${what} to work from.`)
  return trimmed
}

/** Estimate a meal from a photo (a JPEG from prepareImage), with an optional note from the person. */
export async function estimateMealFromPhoto(image: Blob, opts: { note?: string; signal?: AbortSignal } = {}): Promise<MealEstimate> {
  const picture = await toAiImage(image, opts.signal)
  const reply = await runAi(mealPhotoRequest(picture, opts.note, opts.signal))
  return normalizeMeal(reply.json, 'ai-photo', reply)
}

/** Estimate a meal from a written description ("two eggs on toast with butter"). */
export async function estimateMealFromText(description: string, opts: { signal?: AbortSignal } = {}): Promise<MealEstimate> {
  stopIfAborted(opts.signal)
  const reply = await runAi(mealTextRequest(needText(description, 'description'), opts.signal))
  return normalizeMeal(reply.json, 'ai-text', reply)
}

/**
 * Correct an earlier estimate with one sentence from the person ("it was two
 * slices, and no butter"). Items the correction does not touch keep their
 * exact numbers and ids. Pass the photo again when there is one.
 */
export async function refineMealEstimate(previous: MealEstimate, correction: string, opts: { image?: Blob; signal?: AbortSignal } = {}): Promise<MealEstimate> {
  stopIfAborted(opts.signal)
  const said = needText(correction, 'correction')
  const picture = opts.image ? await toAiImage(opts.image, opts.signal) : undefined
  const reply = await runAi(mealRefineRequest(previous, said, picture, opts.signal))
  // New and changed items carry the kind of source the estimate started from.
  const fromPhoto = previous.items.some((item) => item.source === 'ai-photo') || (picture !== undefined && !previous.items.some((item) => item.source === 'ai-text'))
  return normalizeMeal(reply.json, fromPhoto ? 'ai-photo' : 'ai-text', reply, previous)
}

/** Read the nutrition panel on a pack. Transcribes; a label that cannot be read comes back with `readable: false`. */
export async function readNutritionLabel(image: Blob, opts: { signal?: AbortSignal } = {}): Promise<LabelReading> {
  const picture = await toAiImage(image, opts.signal)
  const reply = await runAi(labelRequest(picture, opts.signal))
  return normalizeLabel(reply.json, reply)
}

/** Name the exercise or exercises a piece of gym equipment in a photo is used for. */
export async function identifyExerciseFromPhoto(image: Blob, opts: { note?: string; signal?: AbortSignal } = {}): Promise<ExerciseIdentification> {
  const picture = await toAiImage(image, opts.signal)
  const reply = await runAi(exerciseRequest(picture, opts.note, opts.signal))
  return normalizeExercise(reply.json, reply)
}

/** A short, kind weekly note from the caller's plain-text summary of the week. */
export async function coachNote(summary: string, opts: { signal?: AbortSignal } = {}): Promise<CoachNote> {
  stopIfAborted(opts.signal)
  const reply = await runAi(coachRequest(needText(summary, 'summary'), opts.signal))
  return normalizeCoachNote(reply.json, reply)
}
