import { describe, expect, it } from 'vitest'
import { heldOffer, holdMessage, updateStep, type UpdateState, type UpdateTrigger } from './updates'
import type { Work } from './work'

const idle: UpdateState = { work: [], waiting: true, takenOver: false }
const logging: Work = { kind: 'logging' }
const TRIGGERS: readonly UpdateTrigger[] = ['tap', 'takeover', 'fallback']

describe('updateStep', () => {
  it('never reloads while something is in progress, whatever asks for it', () => {
    const busy: readonly (readonly Work[])[] = [[logging], [{ kind: 'settings', where: 'Goal and plan' }], [{ kind: 'workout' }], [{ kind: 'setup' }], [{ kind: 'workout' }, logging], [{ kind: 'band' }], [{ kind: 'band' }, logging]]
    for (const work of busy) {
      for (const trigger of TRIGGERS) {
        for (const takenOver of [false, true]) {
          for (const waiting of [false, true]) {
            expect(updateStep(trigger, { work, waiting, takenOver }), `${trigger} with ${work.map((w) => w.kind).join('+')}`).toBe('hold')
          }
        }
      }
    }
  })

  it('a tap with nothing open tells the waiting version to take over instead of reloading at once', () => {
    expect(updateStep('tap', idle)).toBe('activate')
  })

  it('reloads once the new version has taken over and nothing is open', () => {
    expect(updateStep('takeover', { ...idle, takenOver: true })).toBe('reload')
    expect(updateStep('takeover', { ...idle, waiting: false, takenOver: true })).toBe('reload')
  })

  it('reloads when the takeover did not come in time and nothing is open', () => {
    expect(updateStep('fallback', idle)).toBe('reload')
  })

  it('a tap after a held takeover reloads, since the new version is already in control', () => {
    expect(updateStep('tap', { work: [], waiting: true, takenOver: true })).toBe('reload')
  })

  it('a tap with no service worker to hand over to simply reloads', () => {
    expect(updateStep('tap', { work: [], waiting: false, takenOver: false })).toBe('reload')
  })

  it('a held update goes ahead once the work is finished', () => {
    const work: Work[] = [logging]
    expect(updateStep('tap', { ...idle, work })).toBe('hold')
    work.pop()
    expect(updateStep('tap', { ...idle, work })).toBe('activate')
  })
})

describe('heldOffer', () => {
  /** Plays the open-work counts through heldOffer the way PwaNotices does; returns the counts at which the update was offered. */
  const play = (start: number, counts: readonly number[]) => {
    let held = true
    let before = start
    const offeredAt: number[] = []
    for (const after of counts) {
      const next = heldOffer(held, before, after)
      if (next.release) held = false
      if (next.offer) offeredAt.push(after)
      before = after
    }
    return { offeredAt, held }
  }

  it('keeps an update held mid-workout until the workout is left, so a missed offer comes back', () => {
    // Update held in a workout; a machine photo opens over it and closes (the offer is missed while
    // lifting); then the workout is left.
    expect(play(1, [2, 1, 0])).toEqual({ offeredAt: [1, 0], held: false })
  })

  it('offers it once when the only work is finished', () => {
    expect(play(1, [0])).toEqual({ offeredAt: [0], held: false })
    expect(play(2, [0])).toEqual({ offeredAt: [0], held: false })
  })

  /**
   * Plays lists of open work through heldOffer the way PwaNotices does, with what a tap was told:
   * returns the moments (indexes into `steps`) at which the update was offered again.
   */
  const playWork = (start: readonly Work[], steps: readonly (readonly Work[])[]) => {
    let held = true
    let told: string | null = holdMessage(start)
    let before = start.length
    const offeredAt: number[] = []
    steps.forEach((work, i) => {
      const message = holdMessage(work)
      const next = heldOffer(held, before, work.length, message === told)
      if (next.offer) {
        told = message
        offeredAt.push(i)
      }
      if (next.release) {
        held = false
        told = null
      }
      before = work.length
    })
    return { offeredAt, held }
  }
  const workout: Work = { kind: 'workout' }
  const goal: Work = { kind: 'settings', where: 'Goal and plan' }

  it('does not offer it again mid-workout when a tap would only be told the same thing', () => {
    // Held in a workout; a machine photo opens and closes three times; then the workout is left.
    const photo = [workout, logging]
    expect(playWork([workout], [photo, [workout], photo, [workout], photo, [workout], []])).toEqual({ offeredAt: [6], held: false })
    // Held with Goal and plan changes kept; two meals are logged in between.
    expect(playWork([goal], [[goal, logging], [goal], [goal, logging], [goal], []])).toEqual({ offeredAt: [4], held: false })
  })

  it('offers it again mid-work when a tap would name something new to finish', () => {
    // Held while a meal was being logged in a workout: closing the meal leaves the workout to name.
    expect(playWork([workout, logging], [[workout], [workout, logging], [workout], []])).toEqual({ offeredAt: [0, 3], held: false })
  })

  it('holds an update through a band download and offers it once the band has finished', () => {
    const band: Work = { kind: 'band' }
    // Held during a download; a meal is logged meanwhile (the tap would only be told about the band again); the download ends.
    expect(playWork([band], [[band, logging], [band], []])).toEqual({ offeredAt: [2], held: false })
    // Held while a meal was being logged during a download: closing the meal leaves the band to name.
    expect(playWork([band, logging], [[band], []])).toEqual({ offeredAt: [0, 1], held: false })
    // The download ends first: a tap would still be told about the meal, so it comes back once the meal is closed.
    expect(playWork([band, logging], [[logging], []])).toEqual({ offeredAt: [1], held: false })
  })

  it('does nothing without a hold, or while nothing is finished', () => {
    expect(heldOffer(false, 2, 0)).toEqual({ offer: false, release: false })
    expect(heldOffer(true, 1, 1)).toEqual({ offer: false, release: false })
    expect(heldOffer(true, 1, 2)).toEqual({ offer: false, release: false })
    // With nothing left open it is always offered, whatever a tap was told before.
    expect(heldOffer(true, 1, 0, true)).toEqual({ offer: true, release: true })
    expect(play(1, [1, 2, 2])).toEqual({ offeredAt: [], held: true })
  })
})

describe('holdMessage', () => {
  it('says what to finish, naming the work on top first', () => {
    expect(holdMessage([logging])).toBe('Finish or close what you are logging, then update')
    expect(holdMessage([{ kind: 'workout' }])).toBe('Your workout is saved. Go back to Train, then update')
    expect(holdMessage([{ kind: 'setup' }])).toBe('Finish setting up, then update')
    expect(holdMessage([{ kind: 'settings', where: 'Goal and plan' }])).toBe('Save or discard your changes in Settings, Goal and plan, then update')
    // A meal sheet open over a workout: the sheet is what is in front of the person.
    expect(holdMessage([{ kind: 'settings', where: 'Profile' }, { kind: 'workout' }, logging])).toBe('Finish or close what you are logging, then update')
    expect(holdMessage([{ kind: 'settings', where: 'Profile' }, { kind: 'workout' }])).toBe('Your workout is saved. Go back to Train, then update')
  })

  it('asks to wait for the band, after anything the person can finish on screen', () => {
    expect(holdMessage([{ kind: 'band' }])).toBe('Wait for the band to finish, then update')
    expect(holdMessage([{ kind: 'band' }, { kind: 'band' }])).toBe('Wait for the band to finish, then update')
    // The band runs behind every screen: what is open on screen is named first, whatever started first.
    expect(holdMessage([{ kind: 'band' }, logging])).toBe('Finish or close what you are logging, then update')
    expect(holdMessage([{ kind: 'band' }, { kind: 'workout' }])).toBe('Your workout is saved. Go back to Train, then update')
    expect(holdMessage([{ kind: 'band' }, { kind: 'settings', where: 'Profile' }])).toBe('Save or discard your changes in Settings, Profile, then update')
    expect(holdMessage([{ kind: 'band' }, { kind: 'setup' }])).toBe('Finish setting up, then update')
  })

  it('still says something useful when the page is not named', () => {
    expect(holdMessage([{ kind: 'settings' }])).toBe('Save or discard your changes in Settings, the page you changed, then update')
    expect(holdMessage([])).toBe('Finish or close what you are logging, then update')
  })
})
