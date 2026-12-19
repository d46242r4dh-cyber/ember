/**
 * The AI layer's public contract. Everything here is exported from `@/ai`
 * (src/ai/index.ts); screens import from there and nowhere deeper.
 *
 * Calls go straight from the browser to the provider the person chose, with
 * the person's own key (Settings, Photo estimates). There is no server.
 *
 *   estimateMealFromPhoto(image: Blob, opts?: { note?; signal?; onProgress? }): Promise<MealEstimate>
 *   estimateMealFromText(description: string, opts?: { signal?; onProgress? }): Promise<MealEstimate>
 *   refineMealEstimate(previous: MealEstimate, correction: string, opts?: { image?: Blob; signal?; onProgress? }): Promise<MealEstimate>
 *   readNutritionLabel(image: Blob, opts?: { signal?; onProgress? }): Promise<LabelReading>
 *   identifyExerciseFromPhoto(image: Blob, opts?: { note?; signal?; onProgress? }): Promise<ExerciseIdentification>
 *   coachNote(summary: string, opts?: { signal?; onProgress? }): Promise<CoachNote>
 *
 *   PROVIDER_INFO: Record<AiProviderId, ProviderInfo>
 *   configuredProviders(settings: Settings): AiProviderId[]      providers that have what they need, in the person's order
 *   isAiConfigured(settings: Settings | undefined): boolean
 *   useAiConfigured(): boolean | undefined                       undefined while settings load
 *   testProvider(id, config, opts?: { onProgress?; signal? }): Promise<ProviderTest>
 *   describeAiError(error: unknown): AiErrorDescription
 *   AiError, isAiError                                           (from ./types)
 *
 *   describeAiProgress(progress: AiProgress): string             "Asking gemini-3.8-flash"
 *   elapsedText(seconds: number): string                         "12 seconds so far", '' for the first five
 *   useAiWait(): AiWait                                          status sentence and seconds of one request at a time
 *   useAiLog(): AiLogEntry[] | undefined                         the last 50 requests, oldest first, live
 *   recentAiRequests(entries, count = 10): AiLogLine[]           the latest requests, newest first, in words for a screen
 *   formatAiLog(entries, { version?, secrets? }): string         the log as plain text to copy or share
 *   clearAiLog(): Promise<AiLogEntry[]>, restoreAiLog(entries)   empty it, and undo that
 *
 * `image` is a JPEG that has already been downsized with prepareImage() from
 * `@/lib/images` (pass its `.blob`). Every call rejects with an AiError; show it
 * with describeAiError(). Aborting through `signal` rejects with kind 'aborted',
 * which screens should swallow silently.
 *
 * Every call settles within 45 seconds, or 75 with a picture (kind 'timeout'
 * past that), asks at most four models, and reports each step to `onProgress`.
 * Each HTTP request is kept in the request log (kv 'ai:log', never part of a
 * backup) without the key, the prompt, the picture or the answer.
 */
import type { AiProviderId, FoodItem, Nutrients } from '@/lib/types'

export interface MealEstimate {
  /** Short name for the meal: "Chicken burrito bowl". */
  title: string
  /**
   * One entry per distinct food or drink, ready to store: nutrients are for the
   * amount shown, `grams` and `per100g` are set when a mass was estimated, and
   * `confidence` (0..1) says how sure the model is about that item.
   */
  items: FoodItem[]
  /** What was assumed where the picture or text could not tell (cooking fat, portion size). */
  assumptions: string[]
  /** Up to three short questions whose answers would most change the total. */
  questions: string[]
  /** 0..1 for the whole meal, weighted by calories. */
  confidence: number
  /** True when there is no food or drink to estimate; `items` is then empty. */
  notFood: boolean
  provider: AiProviderId
  model: string
}

export interface LabelReading {
  /** False when the energy value could not be read; the other fields are then best effort. */
  readable: boolean
  name: string
  brand?: string
  /** The serving as printed: "2 biscuits (30 g)". Empty when the label has none. */
  servingLabel: string
  servingGrams: number | null
  servingsPerContainer: number | null
  /** Values for one serving. When the label only has per-100 g values, this is 100 g. */
  perServing: Nutrients
  per100g: Nutrients | null
  /** 0..1 */
  confidence: number
  provider: AiProviderId
  model: string
}

export interface ExerciseGuess {
  /** A standard exercise name, as exercise catalogues write it: "Lat Pulldown". */
  name: string
  /** machine, cable, barbell, dumbbell, kettlebell, body only, bands, e-z curl bar, exercise ball, medicine ball, foam roll or other. */
  equipment: string
  /** Primary muscles, in the catalogue's words: "lats", "biceps". */
  muscles: string[]
  /** 0..1 */
  confidence: number
}

export interface ExerciseIdentification {
  /** False when the picture shows nothing to train with. */
  isGymEquipment: boolean
  /** One sentence on what the picture shows. */
  description: string
  /** Exercises this equipment is used for, most likely first, at most five. */
  guesses: ExerciseGuess[]
  /** At most three short setup or form cues. */
  tips: string[]
  provider: AiProviderId
  model: string
}

export interface CoachNote {
  headline: string
  body: string
  suggestions: string[]
  provider: AiProviderId
  model: string
}

export interface ProviderInfo {
  id: AiProviderId
  /** "Google Gemini" */
  name: string
  /** One line on what the free plan allows. */
  free: string
  /** Where a key is created. Empty for the custom provider. */
  keyUrl: string
  /** What a key looks like: "Starts with AIza or AQ." */
  keyHint: string
  /** Three to five numbered steps to get a key. */
  steps: string[]
  /** What the provider may do with what is sent on its free plan. */
  privacy: string
  /** True when the provider also needs a base URL and a model name (custom). */
  needsBaseUrl: boolean
}

export interface ProviderTest {
  ok: boolean
  /** The model that answered. */
  model?: string
  /** Models the key can use, for a picker. */
  models?: string[]
  /** One plain sentence, whether it worked or not. */
  message: string
}

/** A button an error offers: try again, open Settings, Photo estimates, or reload the page. */
export interface AiErrorAction {
  label: string
  kind: 'open-ai-settings' | 'retry' | 'reload'
}

export interface AiErrorDescription {
  /** A few words: "Today's free allowance is used up". */
  title: string
  /** What happened and what to do next. */
  body: string
  /** The thing most worth offering as a button. */
  action?: AiErrorAction
  /** A second button, when there are two good ways on (busy models: try again, or choose another model in Settings). */
  secondAction?: AiErrorAction
  /** When retrying makes sense only after a wait. */
  retryAfterSec?: number
}
