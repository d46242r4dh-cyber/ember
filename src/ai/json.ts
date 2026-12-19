import type { JsonSchema } from './types'

/**
 * Pull a JSON value out of model text. Models asked for JSON usually return
 * exactly that, but some wrap it in a code fence, think aloud first, or add a
 * sentence around it. Returns undefined when nothing parses.
 *
 * Only a complete top-level value is ever returned: when an answer was cut off
 * mid-object this gives undefined rather than some inner fragment that happens
 * to be well formed.
 */
export function extractJson(text: string): unknown {
  const trimmed = stripThinking(text).trim()
  if (!trimmed) return undefined
  const direct = tryParse(trimmed)
  if (direct !== undefined) {
    // Some models return the JSON encoded once more as a string.
    if (typeof direct === 'string' && /^\s*[{[]/.test(direct)) return tryParse(direct.trim()) ?? direct
    return direct
  }

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fence?.[1]) {
    const fenced = tryParse(fence[1].trim())
    if (fenced !== undefined) return fenced
  }
  return firstBalanced(trimmed)
}

/** Drop the reasoning some open models print before the answer (<think>…</think>). */
function stripThinking(text: string): string {
  const closed = text.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')
  // An opening tag with no end means the answer never started.
  const open = /<(?:think|thinking)>/i.exec(closed)
  return open ? closed.slice(0, open.index) : closed
}

/** The first complete {...} or [...] span that parses. Stops at a span that never closes. */
function firstBalanced(text: string): unknown {
  let from = 0
  for (let tries = 0; tries < 8; tries++) {
    const start = nextOpener(text, from)
    if (start === -1) return undefined
    const end = matchingClose(text, start)
    if (end === -1) return undefined
    const parsed = tryParse(text.slice(start, end + 1))
    if (parsed !== undefined) return parsed
    from = end + 1
  }
  return undefined
}

function nextOpener(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{' || ch === '[') return i
  }
  return -1
}

/** Index of the bracket that closes the one at `start`, honouring strings and escapes; -1 when it never closes. */
function matchingClose(text: string, start: number): number {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    // The commonest slip in model JSON is a comma before a closing bracket.
    const repaired = text.replace(/,(\s*[}\]])/g, '$1')
    if (repaired === text) return undefined
    try {
      return JSON.parse(repaired) as unknown
    } catch {
      return undefined
    }
  }
}

/** True for a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VULGAR: Record<string, number> = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3 }

/**
 * A finite number from a number or from text that starts with one, else the
 * fallback. Reads "180 g", "1,5" (decimal comma), "1,200 kcal" (thousands),
 * "1/2 cup", "1 1/2" and "½". A range such as "2-3" gives its first number.
 */
export function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!text) return fallback
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
    const direct = Number(text)
    return Number.isFinite(direct) ? direct : fallback
  }

  const match = /-?(?:\d[\d.,]*|\.\d+)|[½¼¾⅓⅔]/.exec(text)
  if (!match) return fallback
  const rest = text.slice(match.index)

  // Household fractions: "1/2", "1 1/2", "½", "1½".
  const mixed = /^(\d+)\s*([½¼¾⅓⅔])|^(\d+)\s+(\d+)\s*\/\s*(\d+)/.exec(rest)
  if (mixed) {
    const whole = Number(mixed[1] ?? mixed[3])
    const part = mixed[2] ? (VULGAR[mixed[2]] ?? 0) : ratio(mixed[4], mixed[5])
    if (part !== undefined) return whole + part
  }
  const simple = /^([½¼¾⅓⅔])|^(\d+)\s*\/\s*(\d+)/.exec(rest)
  if (simple) {
    const part = simple[1] ? VULGAR[simple[1]] : ratio(simple[2], simple[3])
    if (part !== undefined) return part
  }

  const parsed = Number(plainNumber(match[0]))
  return Number.isFinite(parsed) ? parsed : fallback
}

/** a/b for the small denominators people use in kitchens; undefined otherwise ("120/80" is not a fraction). */
function ratio(a: string | undefined, b: string | undefined): number | undefined {
  const top = Number(a)
  const bottom = Number(b)
  if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom < 2 || bottom > 16 || top >= bottom * 10) return undefined
  return top / bottom
}

/** Turn "1,234.5", "1.234,5", "1,5" or "1,200" into something Number() reads. */
function plainNumber(raw: string): string {
  const token = raw.replace(/[.,]+$/, '')
  const dot = token.lastIndexOf('.')
  const comma = token.lastIndexOf(',')
  if (dot !== -1 && comma !== -1) {
    // The later separator is the decimal mark, the other groups thousands.
    return dot > comma ? token.replace(/,/g, '') : token.replace(/\./g, '').replace(',', '.')
  }
  if (comma !== -1) {
    // "1,200" groups thousands; "1,5" and "0,250" are decimals.
    if (/^-?[1-9]\d{0,2}(?:,\d{3})+$/.test(token)) return token.replace(/,/g, '')
    return token.indexOf(',') === comma ? token.replace(',', '.') : token.replace(/,/g, '')
  }
  if (dot !== -1 && token.indexOf('.') !== dot) return token.replace(/\./g, '')
  return token
}

/** A trimmed string from a string or a finite number, else the fallback. */
export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback
}

/** A boolean from true/false, "true"/"false", "yes"/"no" or 1/0, else the fallback. */
export function bool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (value === 1) return true
  if (value === 0) return false
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase()
    if (word === 'true' || word === 'yes' || word === '1') return true
    if (word === 'false' || word === 'no' || word === '0') return false
  }
  return fallback
}

/** The value when it is an array, else an empty one. */
export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Up to `max` non-empty strings, each cut to `maxLength` characters. */
export function strings(value: unknown, max: number, maxLength = 200): string[] {
  const source = typeof value === 'string' ? [value] : list(value)
  return source
    .map((v) => str(v))
    .filter((s) => s.length > 0)
    .slice(0, max)
    .map((s) => (s.length > maxLength ? `${s.slice(0, maxLength - 1)}…` : s))
}

/** Confidence as 0..1 whether the model answered 0.8, 80, "80%" or "high". */
export function confidence(value: unknown, fallback = 0.5): number {
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase()
    if (word === 'high' || word === 'very high') return 0.85
    if (word === 'medium' || word === 'moderate') return 0.6
    if (word === 'low' || word === 'very low') return 0.3
  }
  let n = num(value, Number.NaN)
  if (!Number.isFinite(n)) return fallback
  if (n > 1) n /= 100
  return Math.min(1, Math.max(0, n))
}

/**
 * The schema as OpenAI's strict mode wants it: additionalProperties false on
 * every object, and every property listed as required.
 */
export function strictSchema(schema: JsonSchema): Record<string, unknown> {
  if (schema.type === 'object') {
    const properties: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(schema.properties)) properties[key] = strictSchema(child)
    return { ...schema, properties, required: Object.keys(schema.properties), additionalProperties: false }
  }
  if (schema.type === 'array') return { ...schema, items: strictSchema(schema.items) }
  return { ...schema }
}
