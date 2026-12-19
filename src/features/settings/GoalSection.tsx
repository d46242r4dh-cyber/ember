import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { PaceChoices, PlanCard, WeightField } from '@/features/onboarding/parts'
import { formatRate, limitMessage, matchPace, paceRateKg, planExplanation, previewPlan, targetWeightError, targetWeightNote, type ProfileInput } from '@/features/onboarding/plan'
import { todayISO } from '@/lib/dates'
import { loadMeasuredTdee } from '@/lib/nutrition/adaptive'
import { ACTIVITY_LABEL, KCAL_FLOOR } from '@/lib/nutrition/targets'
import { useTargets } from '@/lib/nutrition/useTargets'
import { updateProfile, updateSettings, useSettings } from '@/lib/settings'
import type { ActivityLevel, GoalType, Profile, Settings } from '@/lib/types'
import { formatKcal, formatWeight, round } from '@/lib/units'
import { Banner, Button, Card, NumberField, Section, Segmented, SelectField, SettingRow, Skeleton, Toggle, useToast } from '@/ui'
import { Disclosure, SectionPage, useSectionDraft } from './parts'

const GOAL_OPTIONS: readonly { value: GoalType; label: string }[] = [
  { value: 'lose', label: 'Lose' },
  { value: 'maintain', label: 'Maintain' },
  { value: 'gain', label: 'Gain' },
]

const ACTIVITY_OPTIONS = (Object.keys(ACTIVITY_LABEL) as ActivityLevel[]).map((value) => ({ value, label: ACTIVITY_LABEL[value].title }))

/**
 * Bounds for a calorie target typed by hand. Under 800 kcal a day is a
 * very-low-calorie diet, which clinical guidance (NICE CG189) reserves for
 * medical supervision, so the field does not go lower.
 */
const MIN_MANUAL_KCAL = 800
const MAX_MANUAL_KCAL = 6000

interface GoalDraft {
  goal: GoalType
  targetKg: number | null
  rateKg: number
  activity: ActivityLevel
  kcal: number | null
  proteinG: number | null
  carbsG: number | null
  fatG: number | null
}

function draftOf(profile: Profile): GoalDraft {
  return {
    goal: profile.goal,
    targetKg: profile.targetWeightKg ?? null,
    rateKg: profile.weeklyRateKg,
    activity: profile.activity,
    kcal: profile.calorieTargetOverride ?? null,
    proteinG: profile.macroOverride?.proteinG ?? null,
    carbsG: profile.macroOverride?.carbsG ?? null,
    fatG: profile.macroOverride?.fatG ?? null,
  }
}

const same = (a: number | null | undefined, b: number | null | undefined, digits = 2) => (a == null || b == null ? a == b : round(a, digits) === round(b, digits))

function GoalForm({ profile, weightKg, settings, measuredTdee }: { profile: Profile; weightKg: number; settings: Settings; measuredTdee: number | null }) {
  const toast = useToast()
  const [now] = useState(() => Date.now())
  const today = todayISO(now)
  const units = profile.units
  const { draft, setDraft, restored, base: openedWith } = useSectionDraft<GoalDraft>('goal', () => draftOf(profile))
  // Open when targets are set by hand, also when that is among the changes kept from the last visit.
  const [byHand, setByHand] = useState(profile.calorieTargetOverride !== undefined || profile.macroOverride !== undefined || draft.kcal !== null || draft.proteinG !== null || draft.carbsG !== null || draft.fatG !== null)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const set = (patch: Partial<GoalDraft>) => setDraft((current) => ({ ...current, ...patch }))

  const saved = draftOf(profile)
  const changing = draft.goal !== 'maintain'
  const targetTouched = draft.goal !== saved.goal || !same(draft.targetKg, saved.targetKg)
  // A target that was fine when it was set is not questioned again just because the weight has since passed it.
  const targetError = targetTouched ? targetWeightError(draft.goal, draft.targetKg, weightKg, units) : undefined
  const targetNote = targetWeightNote(draft.goal, draft.targetKg, profile.heightCm)
  const targetKg = !changing ? (saved.goal === 'maintain' && saved.targetKg !== null ? saved.targetKg : round(weightKg, 2)) : targetError || draft.targetKg === null ? undefined : round(draft.targetKg, 2)
  const rateKg = changing ? draft.rateKg : 0

  const anyMacro = draft.proteinG !== null || draft.carbsG !== null || draft.fatG !== null
  const base: ProfileInput = { ...profile, goal: draft.goal, activity: draft.activity, weeklyRateKg: rateKg, targetWeightKg: targetKg }
  const calculated = previewPlan({ ...base, calorieTargetOverride: undefined, macroOverride: undefined }, weightKg, now, today, measuredTdee)
  const withKcal = previewPlan({ ...base, calorieTargetOverride: draft.kcal ?? undefined, macroOverride: undefined }, weightKg, now, today, measuredTdee)
  const macroOverride = anyMacro
    ? { proteinG: draft.proteinG ?? withKcal.targets.proteinG, carbsG: draft.carbsG ?? withKcal.targets.carbsG, fatG: draft.fatG ?? withKcal.targets.fatG }
    : undefined
  const next: ProfileInput = { ...base, calorieTargetOverride: draft.kcal ?? undefined, macroOverride }
  const preview = previewPlan(next, weightKg, now, today, measuredTdee)
  const limit = limitMessage(preview, next, weightKg, units)
  const macroKcal = macroOverride ? 4 * macroOverride.proteinG + 4 * macroOverride.carbsG + 9 * macroOverride.fatG : 0

  const dirty =
    draft.goal !== saved.goal ||
    draft.activity !== saved.activity ||
    (changing && !same(draft.targetKg, saved.targetKg)) ||
    (changing && !same(rateKg, saved.rateKg, 4)) ||
    !same(draft.kcal, saved.kcal, 0) ||
    !same(macroOverride?.proteinG, saved.proteinG, 0) ||
    !same(macroOverride?.carbsG, saved.carbsG, 0) ||
    !same(macroOverride?.fatG, saved.fatG, 0)

  const setGoal = (goal: GoalType) => {
    const pace = matchPace(draft.goal, draft.rateKg) ?? 'steady'
    set({ goal, rateKg: goal === 'maintain' ? draft.rateKg : paceRateKg(goal, units, pace) })
  }

  const save = async () => {
    if (targetError) return
    setSaving(true)
    setFailed(false)
    try {
      const updated = await updateProfile({ goal: next.goal, activity: next.activity, weeklyRateKg: next.weeklyRateKg, targetWeightKg: next.targetWeightKg, calorieTargetOverride: next.calorieTargetOverride, macroOverride: next.macroOverride })
      if (updated) setDraft(draftOf(updated))
      toast('Plan saved')
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  const floor = KCAL_FLOOR[profile.sex]
  return (
    <SectionPage
      title="Goal and plan"
      dirty={dirty}
      draft={{
        section: 'goal',
        value: draft,
        base: openedWith,
        restored,
        save: { label: 'Save plan', disabled: !dirty || Boolean(targetError), saving, onSave: () => void save() },
        onDiscard: () => setDraft(draftOf(profile)),
      }}
    >
      <PlanCard preview={preview} note={dirty ? 'With the changes below, not saved yet' : preview.targets.customKcal ? 'Set by hand' : undefined} />
      {limit ? <Banner title="Plan adjusted">{limit}</Banner> : null}
      <div className="settings-prose t-small t-muted">
        {planExplanation(preview, next, units).slice(0, 2).map((sentence) => (
          <p key={sentence}>{sentence}</p>
        ))}
      </div>

      <Section title="Goal">
        <div className="stack">
          <Segmented label="Goal" value={draft.goal} options={GOAL_OPTIONS} onChange={setGoal} />
          {changing ? (
            <WeightField
              label="Target weight"
              units={units}
              valueKg={draft.targetKg}
              onChange={(kg) => set({ targetKg: kg })}
              error={targetError}
              hint={targetError ? undefined : (targetNote ?? `Your last weigh-in was ${formatWeight(weightKg, units)}.`)}
            />
          ) : (
            <p className="t-small t-muted">The target is what your body uses, to hold your weight at {formatWeight(weightKg, units)}.</p>
          )}
        </div>
      </Section>

      {changing ? (
        <Section title="Pace" variant="plain">
          <PaceChoices
            profile={{ ...base, calorieTargetOverride: undefined, macroOverride: undefined }}
            weightKg={weightKg}
            selected={matchPace(draft.goal, draft.rateKg)}
            selectedRateKg={draft.rateKg}
            onSelect={(_pace, rate) => set({ rateKg: rate })}
            now={now}
            today={today}
            measuredTdee={measuredTdee}
          />
          {matchPace(draft.goal, draft.rateKg) === null ? (
            <p className="t-small t-muted" style={{ marginTop: 'var(--s2)' }}>Your pace is set to {formatRate(draft.rateKg, units)} a week. Choose one above to change it.</p>
          ) : null}
        </Section>
      ) : null}

      <Card>
        <SelectField label="Activity level" value={draft.activity} options={ACTIVITY_OPTIONS} onChange={(activity) => set({ activity })} hint={ACTIVITY_LABEL[draft.activity].description} />
      </Card>

      <Card>
        <Disclosure title="Adjust by hand" open={byHand} onToggle={() => setByHand((open) => !open)}>
          <p className="t-small t-muted">Numbers typed here replace the calculated ones until you reset them. Empty fields stay calculated.</p>
          <NumberField
            label="Calorie target"
            value={draft.kcal}
            onChange={(kcal) => set({ kcal })}
            min={MIN_MANUAL_KCAL}
            max={MAX_MANUAL_KCAL}
            suffix="kcal"
            placeholder={String(calculated.targets.kcal)}
            hint={`Calculated: ${formatKcal(calculated.targets.kcal)} kcal a day.`}
          />
          {draft.kcal !== null && draft.kcal < floor ? (
            <Banner kind="warn">This is under {formatKcal(floor)} kcal a day, the lowest the app plans for when it calculates the target itself.</Banner>
          ) : null}
          <div className="settings-macros">
            <NumberField label="Protein" value={draft.proteinG} onChange={(proteinG) => set({ proteinG })} min={0} max={600} suffix="g" placeholder={String(withKcal.targets.proteinG)} />
            <NumberField label="Carbs" value={draft.carbsG} onChange={(carbsG) => set({ carbsG })} min={0} max={1000} suffix="g" placeholder={String(withKcal.targets.carbsG)} />
            <NumberField label="Fat" value={draft.fatG} onChange={(fatG) => set({ fatG })} min={0} max={400} suffix="g" placeholder={String(withKcal.targets.fatG)} />
          </div>
          {macroOverride && Math.abs(macroKcal - preview.targets.kcal) > 50 ? (
            <p className="t-small t-muted">
              These macros add up to {formatKcal(macroKcal)} kcal, and the calorie target is {formatKcal(preview.targets.kcal)} kcal.
            </p>
          ) : null}
          <Button disabled={draft.kcal === null && !anyMacro} onClick={() => set({ kcal: null, proteinG: null, carbsG: null, fatG: null })}>
            Reset to calculated
          </Button>
        </Disclosure>
      </Card>

      {failed ? <Banner kind="critical" title="The plan could not be saved">Storage on this phone may be full. Free some space, then save again.</Banner> : null}
      <Button variant="primary" size="lg" block disabled={!dirty || Boolean(targetError)} loading={saving} onClick={() => void save()}>
        Save plan
      </Button>

      <Section title="How the target behaves">
        <SettingRow
          title="Adaptive target"
          description="After a few weeks of weigh-ins and food logs, the target follows what your body measurably uses. The measured figure is blended with the formula and never moves more than 25% away from it."
        >
          <Toggle label="Adaptive target" checked={settings.adaptiveTargets} onChange={(adaptiveTargets) => void updateSettings({ adaptiveTargets })} />
        </SettingRow>
        <SettingRow title="Add exercise calories back" description="Calories burned in a logged workout are added to that day's budget.">
          <Toggle label="Add exercise calories back" checked={settings.eatBackExercise} onChange={(eatBackExercise) => void updateSettings({ eatBackExercise })} />
        </SettingRow>
      </Section>
    </SectionPage>
  )
}

/** Settings, Goal and plan: goal, target weight, pace and activity with the plan they lead to, manual targets, and how the target behaves. */
export function GoalSection() {
  const state = useTargets()
  const settings = useSettings()
  const measured = useLiveQuery(async () => ({ tdee: await loadMeasuredTdee() }), [])
  if (!state || !settings || measured === undefined) {
    return (
      <SectionPage title="Goal and plan">
        <Skeleton height={168} />
        <Skeleton height={220} />
        <Skeleton height={260} />
      </SectionPage>
    )
  }
  return <GoalForm profile={state.profile} weightKg={state.weightKg} settings={settings} measuredTdee={settings.adaptiveTargets ? measured.tdee : null} />
}
