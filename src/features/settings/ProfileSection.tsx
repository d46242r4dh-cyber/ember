import { useState } from 'react'
import { birthYearError, heightError } from '@/features/onboarding/plan'
import { HeightField } from '@/features/onboarding/parts'
import { updateProfile, useProfile } from '@/lib/settings'
import type { Profile, Sex, UnitSystem } from '@/lib/types'
import { round } from '@/lib/units'
import { Banner, Button, Card, NumberField, Segmented, Skeleton, TextField, useToast } from '@/ui'
import { SectionPage, useSectionDraft } from './parts'

const SEX_OPTIONS: readonly { value: Sex; label: string }[] = [
  { value: 'female', label: 'Female' },
  { value: 'male', label: 'Male' },
]

const UNIT_OPTIONS: readonly { value: UnitSystem; label: string }[] = [
  { value: 'metric', label: 'Metric (kg, cm)' },
  { value: 'imperial', label: 'Imperial (lb, ft)' },
]

interface ProfileDraft {
  name: string
  sex: Sex
  birthYear: number | null
  heightCm: number | null
  units: UnitSystem
}

function draftOf(profile: Profile): ProfileDraft {
  return { name: profile.name ?? '', sex: profile.sex, birthYear: profile.birthYear, heightCm: profile.heightCm, units: profile.units }
}

function ProfileForm({ profile }: { profile: Profile }) {
  const toast = useToast()
  const [now] = useState(() => Date.now())
  const { draft, setDraft, restored, base: openedWith } = useSectionDraft<ProfileDraft>('profile', () => draftOf(profile))
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const set = (patch: Partial<ProfileDraft>) => setDraft((current) => ({ ...current, ...patch }))

  const yearError = birthYearError(draft.birthYear, now)
  const tallError = heightError(draft.heightCm, draft.units)
  const dirty =
    draft.name.trim() !== (profile.name ?? '') ||
    draft.sex !== profile.sex ||
    draft.birthYear !== profile.birthYear ||
    draft.units !== profile.units ||
    (draft.heightCm === null ? true : round(draft.heightCm, 1) !== round(profile.heightCm, 1))

  const save = async () => {
    if (yearError || tallError || draft.birthYear === null || draft.heightCm === null) return
    setSaving(true)
    setFailed(false)
    try {
      const name = draft.name.trim()
      await updateProfile({ name: name || undefined, sex: draft.sex, birthYear: draft.birthYear, heightCm: round(draft.heightCm, 1), units: draft.units })
      toast('Profile saved')
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  const invalid = Boolean(yearError || tallError)
  return (
    <SectionPage
      title="Profile"
      dirty={dirty}
      draft={{
        section: 'profile',
        value: draft,
        base: openedWith,
        restored,
        save: { label: 'Save changes', disabled: !dirty || invalid, saving, onSave: () => void save() },
        onDiscard: () => setDraft(draftOf(profile)),
      }}
    >
      <Card>
        <div className="stack">
          <TextField label="Name" value={draft.name} onChange={(name) => set({ name })} placeholder="Optional" autoCapitalize="words" maxLength={40} enterKeyHint="done" />
          <div className="stack stack--tight">
            <div className="field__label">Sex</div>
            <Segmented label="Sex" value={draft.sex} options={SEX_OPTIONS} onChange={(sex) => set({ sex })} />
            <div className="field__hint">Used by the energy formula, which has different constants for female and male bodies.</div>
          </div>
          <NumberField label="Year of birth" value={draft.birthYear} onChange={(birthYear) => set({ birthYear })} error={yearError} />
          <HeightField key={draft.units} units={draft.units} valueCm={draft.heightCm} onChange={(heightCm) => set({ heightCm })} error={tallError} />
        </div>
      </Card>
      <Card>
        <div className="stack stack--tight">
          <div className="field__label">Units</div>
          <Segmented label="Units" value={draft.units} options={UNIT_OPTIONS} onChange={(units) => set({ units })} />
          <div className="field__hint">Everything is stored in metric and shown in the units you choose, so switching loses nothing.</div>
        </div>
      </Card>
      <p className="t-small t-muted">Your weight is not set here. Log a weigh-in and the plan follows it.</p>
      {failed ? <Banner kind="critical" title="The profile could not be saved">Storage on this phone may be full. Free some space, then save again.</Banner> : null}
      <Button variant="primary" size="lg" block disabled={!dirty || invalid} loading={saving} onClick={() => void save()}>
        Save changes
      </Button>
    </SectionPage>
  )
}

/** Settings, Profile: name, sex, year of birth, height and units. */
export function ProfileSection() {
  const profile = useProfile()
  if (!profile) {
    return (
      <SectionPage title="Profile">
        <Skeleton height={420} />
      </SectionPage>
    )
  }
  return <ProfileForm profile={profile} />
}
