import type { JsonSchema } from './types'

/**
 * Pull a JSON value out of model text. Models asked for JSON usually return
 * exactly that, but some wrap it in a code fence or add a sentence around it.
 * Returns undefined when nothing parses.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const direct = tryParse(trimmed)
  if (direct !== undefined) return direct

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fence?.[1]) {
    const fenced = tryParse(fence[1].trim())
    if (fenced !== undefined) return fenced
  }

  // Fall back to the outermost {...} or [...] span.
  for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
    const start = trimmed.indexOf(open)
    const end = trimmed.lastIndexOf(close)
    if (start !== -1 && end > start) {
      const sliced = tryParse(trimmed.slice(start, end + 1))
      if (sliced !== undefined) return sliced
    }
  }
  return undefined
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A finite number from a number or numeric string, else the fallback. */
export function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'string') {
    // First number in the text, so "180 g" and "1,5" both work.
    const match = /-?\d+(?:[.,]\d+)?/.exec(value)
    if (!match) return fallback
    const parsed = Number(match[0].replace(',', '.'))
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback
}

export function bool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Up to `max` non-empty strings, each cut to `maxLength` characters. */
export function strings(value: unknown, max: number, maxLength = 200): string[] {
  return list(value)
    .map((v) => str(v))
    .filter((s) => s.length > 0)
    .slice(0, max)
    .map((s) => (s.length > maxLength ? `${s.slice(0, maxLength - 1)}…` : s))
}

/** Confidence as 0..1 whether the model answered 0.8, 80, or "high". */
export function confidence(value: unknown, fallback = 0.5): number {
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase()
    if (word === 'high') return 0.85
    if (word === 'medium') return 0.6
    if (word === 'low') return 0.3
  }
  let n = num(value, Number.NaN)
  if (!Number.isFinite(n)) return fallback
  if (n > 1) n /= 100
  return Math.min(1, Math.max(0, n))
}

/** OpenAI's strict mode wants additionalProperties: false on every object. */
export function strictSchema(schema: JsonSchema): Record<string, unknown> {
  if (schema.type === 'object') {
    const properties: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(schema.properties)) properties[key] = strictSchema(child)
    return { ...schema, properties, additionalProperties: false }
  }
  if (schema.type === 'array') return { ...schema, items: strictSchema(schema.items) }
  return { ...schema }
}
