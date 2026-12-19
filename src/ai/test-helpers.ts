/**
 * Fakes for the AI layer's tests: a fetch that records what was asked and
 * answers from a script, an in-memory AiMemory, and adapter deps with a fake
 * clock and sleep. Imported by *.test.ts files only.
 */
import type { AdapterDeps, AiMemory, AiRequest } from './types'

export interface FakeCall {
  url: string
  method: string
  headers: Record<string, string>
  /** The parsed JSON request body, when there was one. */
  body: unknown
  signal: AbortSignal | undefined
}

export type Responder = (call: FakeCall, index: number) => Response | Promise<Response>

/** A JSON response with the given status. */
export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

/** A fetch that never touches the network: it records each call and answers with `responder`. */
export function fakeFetch(responder: Responder): { fetch: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = []
  const fetchFake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FakeCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal ?? undefined,
    }
    calls.push(call)
    return responder(call, calls.length - 1)
  }) as typeof fetch
  return { fetch: fetchFake, calls }
}

/** An AiMemory held in a Map, open for inspection. */
export function memoryStore(initial: Record<string, unknown> = {}): AiMemory & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(initial))
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
    },
  }
}

export interface TestDeps extends AdapterDeps {
  memory: AiMemory & { data: Map<string, unknown> }
  /** Every wait the code asked for, in milliseconds. Waits return at once and advance the clock. */
  slept: number[]
  clock: { now: number }
}

/** Adapter deps with a fake clock (starting 2026-12-19T12:00:00Z), a recording sleep and an empty memory. */
export function testDeps(fetchFake: typeof fetch, overrides: Partial<AdapterDeps> = {}): TestDeps {
  const clock = { now: Date.UTC(2026, 11, 19, 12, 0, 0) }
  const slept: number[] = []
  return {
    fetch: fetchFake,
    now: () => clock.now,
    memory: memoryStore(),
    timeoutMs: 5000,
    sleep: async (ms) => {
      slept.push(ms)
      clock.now += ms
    },
    slept,
    clock,
    ...overrides,
  } as TestDeps
}

/** A small request; pass `images` to make it a photo request. */
export function testRequest(overrides: Partial<AiRequest> = {}): AiRequest {
  return {
    task: 'meal-photo',
    weight: 'full',
    system: 'SYSTEM',
    text: 'TEXT',
    images: [{ mime: 'image/jpeg', base64: 'QUJD' }],
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } }, required: [] } } }, required: ['ok'] },
    schemaName: 'test_schema',
    maxOutputTokens: 1000,
    detail: 'high',
    ...overrides,
  }
}
