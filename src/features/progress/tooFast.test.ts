import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { addDays, startOfDayMs } from '@/lib/dates'
import { loadCoach, type CoachState } from '@/lib/nutrition/coach'
import type { ISODate, Profile } from '@/lib/types'
import { goalOutlook, goalPaceStat, paceFigure, statusWords } from './logic'

/*
 * The coach's "too fast" warning (Today and Progress) and the goal card on the
 * same Progress screen must tell the same story: no "too early to tell" or
 * planned pace beside a warning that quotes a measured one, and no warning
 * while the card has the pace on hold.
 */

const START: ISODate = '2026-11-01'
const day = (n: number): ISODate => addDays(START, n)
const morning = (n: number) => startOfDayMs(day(n)) + 8 * 3_600_000

const PROFILE: Profile = {
  id: 'me',
  sex: 'male',
  birthYear: 1990,
  heightCm: 180,
  startWeightKg: 80,
  activity: 'moderate',
  units: 'metric',
  goal: 'lose',
  targetWeightKg: 70,
  weeklyRateKg: 0.5,
  createdAt: startOfDayMs(START),
  updatedAt: 0,
}

/** A man of 80 kg losing about 1.04 kg a week (1.3%), weighed every morning and typed to one decimal: the review's 17 mornings, then 20 more. */
const SCALE = [
  80.3, 79.7, 79.8, 79.3, 79.6, 79.3, 79, 79.2, 78.6, 78.7, 78.7, 78.2, 78.3, 78, 78.1, 77.6, 77.6,
  ...Array.from({ length: 20 }, (_, i) => Math.round((77.6 - (1.04 / 7) * (i + 1) + [0.2, -0.3, 0.1, 0.3, -0.2][i % 5]!) * 10) / 10),
]

async function coachOn(scale: readonly number[], lastWeighIn: number, today: number, profile: Profile = PROFILE): Promise<CoachState> {
  await Promise.all(db.tables.map((table) => table.clear()))
  await db.profile.put(profile)
  await db.weights.bulkPut(scale.slice(0, lastWeighIn + 1).map((kg, d) => ({ id: `w${d}`, date: day(d), time: morning(d) - 3_600_000, kg })))
  const coach = await loadCoach(morning(today), 10)
  if (!coach) throw new Error('no coach')
  return coach
}

/** What the goal card shows, worked out from the coach exactly as GoalCard does. */
function goalCard(coach: CoachState, today: number, weighInDays: number) {
  const tooFast = coach.tooFast
  const goal = coach.input.profile.goal
  const status = statusWords(coach.projection.status, goal, weighInDays > 0 && tooFast !== null)
  const outlook = goalOutlook({
    goal,
    projection: coach.projection,
    startKg: PROFILE.startWeightKg,
    plannedWeeklyKg: Math.abs(coach.targets.expectedWeeklyChangeKg),
    units: 'metric',
    today: day(today),
    weighInDays,
    pace: coach.pace,
    tooFast,
  })
  const pace = goalPaceStat(coach.weeklyRateKg, tooFast, coach.targets.expectedWeeklyChangeKg || 0)
  return { tag: status.label, paceLabel: pace.label, pace: paceFigure(pace.weeklyKg, 'metric').replace('\u2212', ''), headline: outlook.headline, detail: outlook.detail ?? '' }
}

const warningOf = (coach: CoachState) => coach.insights.find((i) => i.id === 'losing-too-fast')

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
})

describe('the "too fast" warning and the goal card', () => {
  it('agree on every morning of a man losing 1.3% of his weight a week', async () => {
    let warned = 0
    for (let n = 14; n < SCALE.length; n++) {
      const coach = await coachOn(SCALE, n, n)
      const warning = warningOf(coach)
      const card = goalCard(coach, n, n + 1)
      const at = `day ${n + 1}: ${JSON.stringify(card)}`
      expect(warning !== undefined, at).toBe(coach.tooFast !== null)
      if (warning) {
        warned++
        expect(card.tag, at).toBe('Too fast')
        expect(card.headline, at).not.toMatch(/too early|on hold/i)
        // Both quote the same pace.
        expect(warning.body, at).toContain(`Your weigh-ins show you losing about ${card.pace} kg a week`)
      } else {
        expect(card.tag, at).not.toBe('Too fast')
      }
    }
    // Warned from about his third week on, every morning.
    expect(warned).toBeGreaterThanOrEqual(15)
  }, 60_000)

  it('on the review\'s day 17 neither claims a pace yet', async () => {
    const coach = await coachOn(SCALE, 16, 16)
    expect(warningOf(coach)).toBeUndefined()
    expect(goalCard(coach, 16, 17)).toMatchObject({ tag: 'Too early to tell', paceLabel: 'Planned pace' })
    expect(goalCard(coach, 16, 17).headline).toMatch(/^Too early to tell your pace: about \d+ more weigh-ins\.$/)
  })

  it('shows the rough pace when a loss well over the limit is caught before the pace is confident', async () => {
    // Losing 2% a week (1.6 kg) with ordinary scatter: warned on day 15, a week before the pace is confident.
    const steep = Array.from({ length: 15 }, (_, d) => Math.round((80 - (1.6 / 7) * d + [0.3, -0.2, 0.1, -0.3, 0.2][d % 5]!) * 10) / 10)
    const coach = await coachOn(steep, 14, 14)
    expect(coach.pace.confident).toBe(false)
    expect(coach.weeklyRateKg).toBeNull()
    const warning = warningOf(coach)
    const card = goalCard(coach, 14, 15)
    expect(warning).toBeDefined()
    expect(card).toMatchObject({ tag: 'Too fast', paceLabel: 'Rough pace', headline: 'Losing faster than 1% of your weight a week.' })
    expect(card.detail).toMatch(/^An exact pace and a goal date need (about \d+|a few) more weigh-ins\.$/)
    expect(warning?.body).toContain(`Your weigh-ins show you losing about ${card.pace} kg a week`)
  })

  it('both stop once the last weigh-in is more than a week old', async () => {
    // His 21st morning is warned; nine days later the pace is on hold, and so is the warning.
    expect(warningOf(await coachOn(SCALE, 20, 20))).toBeDefined()
    expect(warningOf(await coachOn(SCALE, 20, 27))).toBeDefined()
    const later = await coachOn(SCALE, 20, 29)
    expect(later.pace.reason).toBe('stale')
    expect(later.tooFast).toBeNull()
    expect(warningOf(later)).toBeUndefined()
    const card = goalCard(later, 29, 21)
    expect(card.headline).toBe('Your last weigh-in was 9 days ago, so your pace is on hold until you weigh in again.')
    expect(card.tag).not.toBe('Too fast')
  })

  it('says "Moving away", not "Too fast", when his goal is to gain or to keep his weight', async () => {
    for (const goal of ['gain', 'maintain'] as const) {
      const profile: Profile = goal === 'gain' ? { ...PROFILE, goal, targetWeightKg: 86, weeklyRateKg: 0.25 } : { ...PROFILE, goal, targetWeightKg: 80 }
      const coach = await coachOn(SCALE, 36, 36, profile)
      const card = goalCard(coach, 36, 37)
      const warning = warningOf(coach)
      const at = `${goal}: ${JSON.stringify(card)} ${warning?.body ?? 'no warning'}`
      expect(card.tag, at).toBe('Moving away')
      expect(card.detail, at).toBe('You are losing more than 1% of your weight a week, which is hard on muscle and energy.')
      expect(warning?.body, at).toContain(goal === 'gain' ? 'while your goal is to gain' : 'while your goal is to keep your weight')
      expect(warning?.body, at).not.toMatch(/bring it back to a pace/)
    }
  })

  it('goes on hold, not to "Ahead", when he stops weighing in once his pace is confident', async () => {
    // On his last morning the pace is confident and too fast.
    const last = await coachOn(SCALE, 36, 36)
    expect(last.pace.confident).toBe(true)
    expect(goalCard(last, 36, 37).tag).toBe('Too fast')
    for (const quiet of [8, 9, 14, 21]) {
      const later = await coachOn(SCALE, 36, 36 + quiet)
      const card = goalCard(later, 36 + quiet, 37)
      const at = `${quiet} days later: ${JSON.stringify(card)}`
      expect(later.pace.reason, at).toBe('stale')
      // No status, no measured date, no dashed line, no "Ahead of plan" note and no warning.
      expect(later.projection.status, at).toBe('no-data')
      expect(later.weeklyRateKg, at).toBeNull()
      expect(card.tag, at).toBe('Too early to tell')
      expect(card.paceLabel, at).toBe('Planned pace')
      expect(card.headline, at).toBe(`Your last weigh-in was ${quiet} days ago, so your pace is on hold until you weigh in again.`)
      expect(later.insights.map((i) => i.id), at).not.toContain('goal-progress')
      expect(warningOf(later), at).toBeUndefined()
    }
  })
})
