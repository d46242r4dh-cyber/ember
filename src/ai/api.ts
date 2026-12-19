/**
 * The AI layer's public contract. Everything here is exported from `@/ai`
 * (src/ai/index.ts); screens import from there and nowhere deeper.
 *
 * Calls go straight from the browser to the provider the person chose, with
 * the person's own key (Settings, Photo estimates). There is no server.
 *
 *   estimateMealFromPhoto(image: Blob, opts?: { note?: string; signal?: AbortSignal }): Promise<MealEstimate>
 *   estimateMealFromText(description: string, opts?: { signal?: AbortSignal }): Promise<MealEstimate>
 *   refineMealEstimate(previous: MealEstimate, correction: string, opts?: { image?: Blob; signal?: AbortSignal }): Promise<MealEstimate>
 *   readNutritionLabel(image: Blob, opts?: { signal?: AbortSignal }): Promise<LabelReading>
 *   identifyExerciseFromPhoto(image: Blob, opts?: { note?: string; signal?: AbortSignal }): Promise<ExerciseIdentification>
 *   coachNote(summary: string, opts?: { signal?: AbortSignal }): Promise<CoachNote>
 *
 *   PROVIDER_INFO: Record<AiProviderId, ProviderInfo>
 *   configuredProviders(settings: Settings): AiProviderId[]      providers that have what they need, in the person's order
 *   isAiConfigured(settings: Settings | undefined): boolean
 *   useAiConfigured(): boolean | undefined                       undefined while settings load
 *   testProvider(id: AiProviderId, config: AiProviderSettings): Promise<ProviderTest>
 *   describeAiError(error: unknown): AiErrorDescription
 *   AiError, isAiError                                           (from ./types)
 *
 * `image` is a JPEG that has already been downsized with prepareImage() from
 * `@/lib/images` (pass its `.blob`). Every call rejects with an AiError; show it
 * with describeAiError(). Aborting through `signal` rejects with kind 'aborted',
 * which screens should swallow silently.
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

export interface AiErrorDescription {
  /** A few words: "Today's free allowance is used up". */
  title: string
  /** What happened and what to do next. */
  body: string
  /** The one thing worth offering as a button. */
  action?: { label: string; kind: 'open-ai-settings' | 'retry' }
  /** When retrying makes sense only after a wait. */
  retryAfterSec?: number
}
