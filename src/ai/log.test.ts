import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { exportBackup } from '@/lib/backup'
import { db } from '@/lib/db'
import { AI_LOG_KEY, AI_LOG_LIMIT, appendAiLog, cleanLogEntry, clearAiLog, formatAiLog, kvLogStore, readLogEntries, recentAiRequests, restoreAiLog, scrubSecrets, type AiLogStore } from './log'
import type { AiLogEntry } from './types'

const AT = new Date(2026, 11, 19, 14, 2, 11).getTime()

const entry = (extra: Partial<AiLogEntry> = {}): AiLogEntry => ({
  at: AT,
  task: 'meal-text',
  provider: 'gemini',
  model: 'gemini-3.8-flash',
  variant: 'legacy',
  status: 503,
  failure: null,
  ms: 8012,
  outcome: 'busy',
  reason: 'The model is overloaded. Please try again later.',
  ...extra,
})

/** A log store held in memory, with hooks to make it slow or broken. */
function memoryLog(initial: unknown = undefined) {
  let value: unknown = initial
  const store: AiLogStore & { value: () => unknown; failRead: boolean; failWrite: boolean } = {
    failRead: false,
    failWrite: false,
    value: () => value,
    read: async () => {
      if (store.failRead) throw new Error('timed out')
      return value
    },
    write: async (entries) => {
      if (store.failWrite) throw new Error('timed out')
      value = entries
    },
  }
  return store
}

describe('scrubSecrets', () => {
  it('removes the key itself, wherever it appears', () => {
    expect(scrubSecrets('sent my-own-secret-123 to the service', ['my-own-secret-123'])).toBe('sent [key] to the service')
    expect(scrubSecrets('key=  pasted with spaces  ', ['  pasted with spaces  '])).toBe('key=  [key]  ')
  })

  it('removes anything that looks like a key', () => {
    const gemini = `AIza${'Sy0_-xY'.repeat(5)}`
    expect(scrubSecrets(`API key ${gemini} not valid`)).toBe('API key [key] not valid')
    expect(scrubSecrets(`key AQ.${'Ab8RN6x'.repeat(4)} rejected`)).toBe('key [key] rejected')
    expect(scrubSecrets('Invalid API Key gsk_abcDEF123_xyz-9 for org')).toBe('Invalid API Key [key] for org')
    expect(scrubSecrets('No auth sk-or-v1-0123456789abcdef and sk-proj-AbC_12')).toBe('No auth [key] and [key]')
    expect(scrubSecrets('header Authorization: Bearer abc.DEF-123/xyz=, then more')).toBe('header Authorization: Bearer [key], then more')
    expect(scrubSecrets('bearer   token123')).toBe('bearer [key]')
  })

  it('leaves ordinary words and short look-alikes alone', () => {
    for (const text of ['risk-free task-meal desk-top', 'AIza is how Google keys start', 'gemini-3.8-flash is busy', 'Bearer', 'gemini-4-hydrogen']) {
      expect(scrubSecrets(text, ['k'])).toBe(text)
    }
  })
})

describe('cleanLogEntry', () => {
  it('scrubs every text field, collapses the reason to one line and cuts it at 200 characters', () => {
    const key = `AIza${'0123456789'.repeat(3)}`
    const cleaned = cleanLogEntry(entry({ model: `models/${key}`, reason: `Bad key ${key}.\n  Please   check.\n${'x'.repeat(400)}` }), [key])
    expect(JSON.stringify(cleaned)).not.toContain(key)
    expect(cleaned.model).toBe('models/[key]')
    expect(cleaned.reason.startsWith('Bad key [key]. Please check. xxx')).toBe(true)
    expect(cleaned.reason.length).toBeLessThanOrEqual(200)
    expect(cleaned.reason).not.toMatch(/\n/)
  })

  it('keeps numbers whole and plausible', () => {
    expect(cleanLogEntry(entry({ ms: 812.6 })).ms).toBe(813)
    expect(cleanLogEntry(entry({ ms: -4 })).ms).toBe(0)
  })
})

describe('readLogEntries', () => {
  it('keeps well-formed entries and drops anything else', () => {
    expect(readLogEntries(undefined)).toEqual([])
    expect(readLogEntries('nonsense')).toEqual([])
    expect(readLogEntries([entry(), { at: 'yesterday' }, null, entry({ outcome: 'answered', status: 200, reason: '' })])).toEqual([entry(), entry({ outcome: 'answered', status: 200, reason: '' })])
  })
})

describe('appendAiLog', () => {
  it('keeps the last 50 requests, oldest first, and loses none when requests finish together', async () => {
    const store = memoryLog()
    await Promise.all(Array.from({ length: AI_LOG_LIMIT + 7 }, (_, i) => appendAiLog(entry({ ms: i }), store)))
    const kept = readLogEntries(store.value())
    expect(kept).toHaveLength(AI_LOG_LIMIT)
    expect(kept.map((e) => e.ms)).toEqual(Array.from({ length: AI_LOG_LIMIT }, (_, i) => i + 7))
  })

  it('never rejects, and drops the entry rather than wiping the log when the store does not answer', async () => {
    const store = memoryLog([entry({ ms: 1 })])
    store.failRead = true
    await expect(appendAiLog(entry({ ms: 2 }), store)).resolves.toBeUndefined()
    expect(readLogEntries(store.value()).map((e) => e.ms)).toEqual([1])
    store.failRead = false
    store.failWrite = true
    await expect(appendAiLog(entry({ ms: 3 }), store)).resolves.toBeUndefined()
    store.failWrite = false
    await appendAiLog(entry({ ms: 4 }), store)
    expect(readLogEntries(store.value()).map((e) => e.ms)).toEqual([1, 4])
  })

  it('clears, and puts back what was cleared ahead of anything logged since', async () => {
    const store = memoryLog()
    await appendAiLog(entry({ ms: 1 }), store)
    await appendAiLog(entry({ ms: 2 }), store)
    const removed = await clearAiLog(store)
    expect(removed.map((e) => e.ms)).toEqual([1, 2])
    expect(readLogEntries(store.value())).toEqual([])
    await appendAiLog(entry({ ms: 3 }), store)
    await restoreAiLog(removed, store)
    expect(readLogEntries(store.value()).map((e) => e.ms)).toEqual([1, 2, 3])
  })
})

describe('formatAiLog', () => {
  it('is plain text, newest first, one line per request with every field', () => {
    const text = formatAiLog([entry({ at: AT - 60_000, outcome: 'answered', status: 200, ms: 3456, reason: '' }), entry()], { version: '2026-12-19 (abc1234)' })
    const lines = text.split('\n')
    expect(lines[0]).toBe('Ember AI requests, newest first: 2')
    expect(lines[1]).toBe('Version 2026-12-19 (abc1234)')
    expect(lines[3]).toBe('2026-12-19 14:02:11 | Described meal | gemini gemini-3.8-flash (legacy) | HTTP 503 | 8.0 s | busy | The model is overloaded. Please try again later.')
    expect(lines[4]).toBe('2026-12-19 14:01:11 | Described meal | gemini gemini-3.8-flash (legacy) | HTTP 200 | 3.5 s | answered')
  })

  it('names failures without a status and the list of models', () => {
    const text = formatAiLog([entry({ model: '', variant: 'list', status: null, failure: 'network', outcome: 'offline', ms: 31, reason: 'Could not reach the AI service.' })])
    expect(text).toContain('| gemini list of models | network | 0.0 s | offline | Could not reach the AI service.')
  })

  it('says so when there is nothing, and scrubs again on the way out', () => {
    expect(formatAiLog([])).toBe('Ember AI requests: none yet')
    const key = 'gsk_live0123456789'
    expect(formatAiLog([entry({ reason: `Invalid API Key ${key}`, provider: 'groq' })], { secrets: ['my-custom-secret'] })).not.toContain(key)
    expect(formatAiLog([entry({ reason: 'echo my-custom-secret', provider: 'custom' })], { secrets: ['my-custom-secret'] })).not.toContain('my-custom-secret')
  })
})

describe('recentAiRequests', () => {
  it('lists the latest ten, newest first, in plain words: time, model, outcome and seconds', () => {
    const log = Array.from({ length: 12 }, (_, i) => entry({ at: AT + i * 1000, ms: 1000 * i + 40 }))
    const lines = recentAiRequests(log)
    expect(lines).toHaveLength(10)
    expect(lines[0]).toEqual({ key: `${AT + 11_000}.0`, at: AT + 11_000, what: 'gemini-3.8-flash', outcome: 'Busy', tone: 'warn', seconds: '11.0 s', task: 'Described meal' })
    expect(lines.map((line) => line.at)).toEqual(Array.from({ length: 10 }, (_, i) => AT + (11 - i) * 1000))
    expect(recentAiRequests(log, 3)).toHaveLength(3)
    expect(recentAiRequests([])).toEqual([])
  })

  it('names whose list of models it was, says each outcome with a capital letter, and tells answers from failures', () => {
    const [list, answered] = recentAiRequests([
      entry({ outcome: 'answered', status: 200, reason: '' }),
      entry({ model: '', variant: 'list', provider: 'groq', status: null, failure: 'timeout', outcome: 'timed out' }),
    ])
    expect(list).toMatchObject({ what: "Groq's list of models", outcome: 'Timed out', tone: 'warn' })
    expect(answered).toMatchObject({ what: 'gemini-3.8-flash', outcome: 'Answered', tone: 'good' })
    expect(recentAiRequests([entry({ outcome: 'cancelled', status: null, failure: 'cancelled' })])[0]).toMatchObject({ outcome: 'Cancelled', tone: 'plain' })
    expect(recentAiRequests([entry({ outcome: 'blocked by the safety filter' })])[0]?.outcome).toBe('Blocked by the safety filter')
    expect(recentAiRequests([entry({ model: '', variant: 'list', provider: 'custom' })])[0]?.what).toBe("The service's list of models")
  })

  it('gives requests made in the same millisecond keys of their own, which stay put as the log grows', () => {
    const twins = [entry({ ms: 1 }), entry({ ms: 2 })]
    expect(recentAiRequests(twins).map((line) => line.key)).toEqual([`${AT}.1`, `${AT}.0`])
    expect(recentAiRequests([...twins, entry({ at: AT + 5 })]).map((line) => line.key)).toEqual([`${AT + 5}.0`, `${AT}.1`, `${AT}.0`])
  })

  it('leaves out anything that is not a well-formed entry', () => {
    expect(recentAiRequests([entry(), { at: 'never' } as unknown as AiLogEntry])).toHaveLength(1)
  })
})

describe('the stored log', () => {
  beforeEach(async () => {
    await db.kv.clear()
  })

  it("lives in the kv table under 'ai:log' and is never part of a backup", async () => {
    await appendAiLog(entry(), kvLogStore)
    expect(AI_LOG_KEY).toBe('ai:log')
    expect(readLogEntries((await db.kv.get('ai:log'))?.value)).toEqual([entry()])
    const backup = await (await exportBackup()).text()
    expect(backup).not.toContain('ai:log')
    expect(backup).not.toContain('overloaded')
  })
})
