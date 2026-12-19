import { describe, expect, it } from 'vitest'
import { startWork, subscribeWork, unfinishedWork } from './work'

describe('unfinished work', () => {
  it('lists what is open, in the order it was started, until each part is finished', () => {
    const doneMeal = startWork({ kind: 'logging' })
    const doneGoal = startWork({ kind: 'settings', where: 'Goal and plan' })
    expect(unfinishedWork()).toEqual([{ kind: 'logging' }, { kind: 'settings', where: 'Goal and plan' }])
    doneMeal()
    expect(unfinishedWork()).toEqual([{ kind: 'settings', where: 'Goal and plan' }])
    doneGoal()
    expect(unfinishedWork()).toEqual([])
  })

  it('counts the same kind of work twice when it is open twice, and a second "finished" changes nothing', () => {
    const a = startWork({ kind: 'workout' })
    const b = startWork({ kind: 'workout' })
    a()
    a()
    expect(unfinishedWork()).toHaveLength(1)
    b()
    expect(unfinishedWork()).toHaveLength(0)
  })

  it('tells listeners about each change, with a new list each time', () => {
    const seen: number[] = []
    const stop = subscribeWork(() => seen.push(unfinishedWork().length))
    const before = unfinishedWork()
    const done = startWork({ kind: 'setup' })
    expect(unfinishedWork()).not.toBe(before)
    done()
    done()
    stop()
    startWork({ kind: 'setup' })()
    expect(seen).toEqual([1, 0])
  })
})
