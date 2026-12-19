import { describe, expect, it } from 'vitest'
import { kgToGo } from './goal'

describe('kgToGo, for the weight tile on Today', () => {
  it('counts down toward a goal to lose, and stops at zero once past it', () => {
    expect(kgToGo('lose', 81, 79)).toBeCloseTo(2, 9)
    expect(kgToGo('lose', 79, 79)).toBe(0)
    // 1.5 kg under the goal is not "1.5 kg to go".
    expect(kgToGo('lose', 77.5, 79)).toBe(0)
  })

  it('counts up toward a goal to gain, and stops at zero once past it', () => {
    expect(kgToGo('gain', 66, 70)).toBeCloseTo(4, 9)
    expect(kgToGo('gain', 71, 70)).toBe(0)
  })

  it('gives the distance either way from a weight being kept', () => {
    expect(kgToGo('maintain', 78.5, 77.5)).toBeCloseTo(1, 9)
    expect(kgToGo('maintain', 76.5, 77.5)).toBeCloseTo(1, 9)
  })
})
