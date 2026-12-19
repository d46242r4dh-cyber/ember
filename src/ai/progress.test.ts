import { describe, expect, it } from 'vitest'
import { describeAiProgress, elapsedText } from './progress'
import type { AiMoveOn } from './types'

describe('describeAiProgress', () => {
  it('says each step in plain words', () => {
    expect(describeAiProgress({ step: 'models', provider: 'gemini' })).toBe('Finding the models your key can use')
    expect(describeAiProgress({ step: 'asking', provider: 'gemini', model: 'gemini-3.8-flash' })).toBe('Asking gemini-3.8-flash')
    expect(describeAiProgress({ step: 'next', provider: 'gemini', model: 'gemini-3.8-flash', why: 'busy', next: 'gemini-3.6-flash' })).toBe('gemini-3.8-flash is busy. Trying gemini-3.6-flash.')
    expect(describeAiProgress({ step: 'waiting', provider: 'gemini', seconds: 12.2 })).toBe("Waiting 13 seconds for Google's per-minute limit")
    expect(describeAiProgress({ step: 'waiting', provider: 'groq', seconds: 1 })).toBe("Waiting 1 second for Groq's per-minute limit")
    expect(describeAiProgress({ step: 'waiting', provider: 'custom', seconds: 4 })).toBe("Waiting 4 seconds for the service's per-minute limit")
  })

  it('names the reason a model was left, and the one asked next', () => {
    const words: Record<AiMoveOn, string> = {
      busy: 'm1 is busy. Trying m2.',
      slow: 'm1 is slow. Trying m2.',
      limit: 'm1 has reached its free limit. Trying m2.',
      unavailable: 'm1 is not available. Trying m2.',
      unreadable: "m1's answer could not be read. Trying m2.",
    }
    for (const [why, sentence] of Object.entries(words)) {
      expect(describeAiProgress({ step: 'next', provider: 'groq', model: 'm1', why: why as AiMoveOn, next: 'm2' })).toBe(sentence)
    }
  })
})

describe('elapsedText', () => {
  it('says nothing for the first five seconds, then counts whole seconds', () => {
    expect(elapsedText(0)).toBe('')
    expect(elapsedText(4.9)).toBe('')
    expect(elapsedText(5)).toBe('5 seconds so far')
    expect(elapsedText(12.7)).toBe('12 seconds so far')
    expect(elapsedText(Number.NaN)).toBe('')
  })
})
