import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Camera, ChevronLeft, Dumbbell, Flame, Scale, Watch, type LucideIcon } from 'lucide-react'
import { PROVIDER_INFO, useAiWait, type ProviderTest } from '@/ai'
import { navigate, useRoute } from '@/app/router'
import { useWork } from '@/app/work'
import { AiWaitLines } from '@/features/food/flow/parts'
import { todayISO } from '@/lib/dates'
import { db } from '@/lib/db'
import { seedDemoData } from '@/lib/demo'
import { ACTIVITY_LABEL } from '@/lib/nutrition/targets'
import { saveWeight } from '@/lib/queries'
import { saveProfile, updateAiProvider } from '@/lib/settings'
import type { ActivityLevel, GoalType, Sex, UnitSystem } from '@/lib/types'
import { defaultUnits, formatKcal, formatWeight } from '@/lib/units'
import { Banner, Button, Card, IconButton, NumberField, Ring, Row, Rows, Segmented, Spinner } from '@/ui'
import { keyChecker } from './check'
import { onboardingFixture, STEP_ORDER, type StepId } from './fixtures'
import { Choices, ExternalButton, HeightField, KeyField, NumberedSteps, PaceChoices, PlanCard, WeightField } from './parts'
import {
  aboutErrors,
  ageFor,
  emptyDraft,
  formatRate,
  goalErrors,
  limitMessage,
  planExplanation,
  previewPlan,
  profileFromDraft,
  roughDate,
  targetWeightNote,
  type AboutErrors,
  type GoalErrors,
  type PlanPreview,
  type ProfileInput,
  type SetupDraft,
} from './plan'
import './onboarding.css'

/** The steps that count toward the progress bar. */
const NUMBERED: readonly StepId[] = ['about', 'activity', 'goal', 'plan', 'ai']

const FEATURES: readonly { icon: LucideIcon; title: string; text: string }[] = [
  { icon: Camera, title: 'Photograph meals', text: 'Calories and macros estimated from a picture.' },
  { icon: Dumbbell, title: 'Log workouts', text: 'Sets, reps and loads, with your last session beside you.' },
  { icon: Scale, title: 'Follow your weight', text: 'A trend toward your goal and a target that adapts.' },
  { icon: Watch, title: 'Read your band', text: 'Heart rate, sleep and recovery from your WHOOP band.' },
]

const UNIT_OPTIONS: readonly { value: UnitSystem; label: string }[] = [
  { value: 'metric', label: 'Metric (kg, cm)' },
  { value: 'imperial', label: 'Imperial (lb, ft)' },
]

const SEX_OPTIONS: readonly { value: Sex; title: string }[] = [
  { value: 'female', title: 'Female' },
  { value: 'male', title: 'Male' },
]

const GOAL_OPTIONS: readonly { value: GoalType; title: string; description: string }[] = [
  { value: 'lose', title: 'Lose weight', description: 'Eat a little under what you use' },
  { value: 'maintain', title: 'Stay at this weight', description: 'Eat about what you use' },
  { value: 'gain', title: 'Gain weight', description: 'Eat a little over what you use' },
]

const ACTIVITY_OPTIONS = (Object.keys(ACTIVITY_LABEL) as ActivityLevel[]).map((value) => ({ value, ...ACTIVITY_LABEL[value] }))

interface KeyState {
  value: string
  /** The outcome of the last check, and the key it was for. */
  check: ProviderTest | null
  checkedValue: string
}

function hasErrors(errors: object): boolean {
  return Object.keys(errors).length > 0
}

// ---------------------------------------------------------------- steps

function Welcome() {
  return (
    <>
      <div className="onboarding__brand">
        <Ring label="Ember" value={0.72} size={72} valueText="Ember">
          <Flame className="onboarding__flame" size={28} strokeWidth={2.2} aria-hidden="true" />
        </Ring>
        <div>
          <h1 className="t-title onboarding__head" tabIndex={-1}>Ember</h1>
          <p className="t-muted">Food, training and recovery in one place, kept on this phone.</p>
        </div>
      </div>
      <ul className="onboarding-features">
        {FEATURES.map(({ icon: Icon, title, text }) => (
          <li key={title} className="onboarding-feature">
            <span className="onboarding-feature__icon">
              <Icon size={22} strokeWidth={2.1} aria-hidden="true" />
            </span>
            <span>
              <span className="onboarding-feature__title">{title}</span>
              <span className="onboarding-feature__text">{text}</span>
            </span>
          </li>
        ))}
      </ul>
    </>
  )
}

function StepHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="onboarding__head" tabIndex={-1}>
      <h1 className="t-title">{title}</h1>
      {children ? <p className="t-muted">{children}</p> : null}
    </div>
  )
}

function AboutStep({ draft, set, errors, now }: { draft: SetupDraft; set: (patch: Partial<SetupDraft>) => void; errors: AboutErrors; now: number }) {
  const age = ageFor(draft.birthYear, now)
  return (
    <>
      <StepHead title="About you">These go into the formula that estimates how much energy your body uses.</StepHead>
      <Segmented label="Units" value={draft.units} options={UNIT_OPTIONS} onChange={(units) => set({ units })} />
      <div className="stack stack--tight">
        <div className="field__label">Sex</div>
        <Choices label="Sex" row value={draft.sex} options={SEX_OPTIONS} onChange={(sex) => set({ sex })} error={errors.sex} />
        <div className="field__hint">The energy formula has different constants for female and male bodies. Choose the one that fits yours better.</div>
      </div>
      <NumberField
        label="Year of birth"
        value={draft.birthYear}
        onChange={(birthYear) => set({ birthYear })}
        placeholder="1990"
        error={errors.birthYear}
        hint={!errors.birthYear && age !== null && age < 18 ? 'The formula was built from adults, so under 18 the plan is a rough guide.' : undefined}
      />
      {/* Remounting on a unit change re-reads the stored centimetres as feet and inches. */}
      <HeightField key={draft.units} units={draft.units} valueCm={draft.heightCm} onChange={(heightCm) => set({ heightCm })} error={errors.height} />
      <WeightField label="Current weight" units={draft.units} valueKg={draft.weightKg} onChange={(weightKg) => set({ weightKg })} error={errors.weight} />
    </>
  )
}

function ActivityStep({ draft, set, showError }: { draft: SetupDraft; set: (patch: Partial<SetupDraft>) => void; showError: boolean }) {
  return (
    <>
      <StepHead title="How active are you?">Think of a usual week, work and exercise together. You can change this later.</StepHead>
      <Choices
        label="Activity level"
        value={draft.activity}
        options={ACTIVITY_OPTIONS}
        onChange={(activity) => set({ activity })}
        error={showError && draft.activity === null ? 'Choose the level closest to your usual week.' : undefined}
      />
    </>
  )
}

function GoalStep({ draft, set, errors, now }: { draft: SetupDraft; set: (patch: Partial<SetupDraft>) => void; errors: GoalErrors; now: number }) {
  const today = todayISO(now)
  const changing = draft.goal === 'lose' || draft.goal === 'gain'
  const preview = profileFromDraft(draft, now, { allowMissingTarget: true })
  const weightKg = draft.weightKg ?? 0
  const selected = preview ? previewPlan(preview, weightKg, now, today) : null
  const limit = preview && selected ? limitMessage(selected, preview, weightKg, draft.units) : null
  const note = targetWeightNote(draft.goal, draft.targetWeightKg, draft.heightCm)
  return (
    <>
      <StepHead title="Your goal">What should your weight do from here?</StepHead>
      <Choices label="Goal" value={draft.goal} options={GOAL_OPTIONS} onChange={(goal) => set({ goal })} error={errors.goal} />
      {changing ? (
        <>
          <WeightField
            label="Target weight"
            units={draft.units}
            valueKg={draft.targetWeightKg}
            onChange={(targetWeightKg) => set({ targetWeightKg })}
            error={errors.target}
            hint={errors.target ? undefined : (note ?? (draft.weightKg !== null ? `You are at ${formatWeight(draft.weightKg, draft.units)} now.` : undefined))}
          />
          {preview ? (
            <div className="stack stack--tight">
              <h2 className="t-h3">Pace</h2>
              <PaceChoices profile={preview} weightKg={weightKg} selected={draft.pace} onSelect={(pace) => set({ pace })} now={now} today={today} />
            </div>
          ) : null}
          {limit ? <Banner title="Plan adjusted">{limit}</Banner> : null}
        </>
      ) : null}
    </>
  )
}

function PlanStep({ profile, preview, weightKg }: { profile: ProfileInput; preview: PlanPreview; weightKg: number }) {
  const limit = limitMessage(preview, profile, weightKg, profile.units)
  return (
    <>
      <StepHead title="Your plan" />
      <PlanCard preview={preview} />
      {limit ? <Banner title="Plan adjusted">{limit}</Banner> : null}
      <div className="onboarding-prose">
        {planExplanation(preview, profile, profile.units).map((sentence) => (
          <p key={sentence}>{sentence}</p>
        ))}
      </div>
    </>
  )
}

function AiStep({ state, setState, checking, wait }: { state: KeyState; setState: (next: KeyState) => void; checking: boolean; wait: { status: string; seconds: number } }) {
  const info = PROVIDER_INFO.gemini
  const current = state.check !== null && state.checkedValue === state.value.trim()
  return (
    <>
      <StepHead title="Photo estimates">
        To estimate a meal from a photo, Ember sends the picture to {info.name} using a key that is yours. The key is free and takes a minute to get.
      </StepHead>
      <Card>
        <div className="stack">
          <NumberedSteps steps={info.steps} />
          <ExternalButton href={info.keyUrl}>Open Google AI Studio</ExternalButton>
        </div>
      </Card>
      <KeyField label="Your key" value={state.value} onChange={(value) => setState({ ...state, value })} hint={`${info.keyHint} It is stored only on this phone.`} />
      {checking ? (
        <div className="onboarding-check" role="status">
          <Spinner label="Checking the key" />
          <div className="grow">
            <div className="onboarding-check__title">Checking the key</div>
            <AiWaitLines status={wait.status} seconds={wait.seconds} />
          </div>
        </div>
      ) : current && state.check ? (
        <Banner kind={state.check.ok ? 'good' : 'critical'} title={state.check.ok ? 'The key works' : 'The key did not pass the check'}>
          {state.check.message}
        </Banner>
      ) : null}
      <div className="onboarding-prose t-small">
        <p>{info.free}</p>
        <p>{info.privacy}</p>
      </div>
    </>
  )
}

function DoneStep({ profile, preview, hasKey, error }: { profile: ProfileInput; preview: PlanPreview; hasKey: boolean; error: string | null }) {
  const today = todayISO()
  const goal =
    profile.goal === 'maintain' || profile.targetWeightKg === undefined
      ? `Stay at ${formatWeight(profile.startWeightKg, profile.units)}`
      : `${profile.goal === 'lose' ? 'Down' : 'Up'} to ${formatWeight(profile.targetWeightKg, profile.units)}`
  return (
    <>
      <StepHead title="Ready">Saving stores this on your phone and nowhere else. Everything can be changed in Settings.</StepHead>
      <Card variant="list">
        <Rows>
          <Row label="Daily target" value={`${formatKcal(preview.targets.kcal)} kcal`} />
          <Row label="Goal" value={goal} />
          {preview.effectiveRateKg >= 0.005 ? (
            <Row label="Pace" value={`${formatRate(preview.effectiveRateKg, profile.units)} a week${preview.arrival ? `, by ${roughDate(preview.arrival, today)}` : ''}`} />
          ) : null}
          <Row label="First weigh-in" value={`${formatWeight(profile.startWeightKg, profile.units)}, today`} />
          <Row label="Photo estimates" value={hasKey ? 'Key added' : 'Not set up yet'} />
        </Rows>
      </Card>
      {hasKey ? null : <p className="t-small t-muted">You can add a key for photo estimates at any time in Settings. Until then, meals can be typed, searched or scanned.</p>}
      {error ? <Banner kind="critical" title="Setup could not be saved">{error}</Banner> : null}
    </>
  )
}

// ---------------------------------------------------------------- the sequence

/** First-run setup: collects what the plan needs, step by step, and saves it all at the end. */
export function Onboarding() {
  const route = useRoute()
  const fixture = useMemo(() => (import.meta.env.DEV ? onboardingFixture(route.query) : null), [route.query])
  const [now] = useState(() => Date.now())
  const [step, setStep] = useState<StepId>(fixture?.step ?? 'welcome')
  const [draft, setDraft] = useState<SetupDraft>(() => fixture?.draft ?? emptyDraft(defaultUnits()))
  const [key, setKey] = useState<KeyState>({ value: fixture?.key ?? '', check: fixture?.check ?? null, checkedValue: fixture?.key ?? '' })
  const [tried, setTried] = useState<ReadonlySet<StepId>>(() => new Set(fixture?.showErrors ? [fixture.step] : []))
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState<'sample' | 'save' | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [sampleError, setSampleError] = useState(false)
  const [keepKey, setKeepKey] = useState(Boolean(fixture?.key && fixture.check?.ok))
  const wait = useAiWait()
  const [checker] = useState(() => keyChecker())
  // Past the first screen, what was typed lives only here: a new version of the app waits until setup is done (app/updates.ts).
  const [touched, setTouched] = useState(false)
  useWork(step !== 'welcome' || touched ? { kind: 'setup' } : null)
  const body = useRef<HTMLElement>(null)
  const firstRender = useRef(true)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // Each step starts at its top, with focus on its heading so a screen reader announces it.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    window.scrollTo(0, 0)
    body.current?.querySelector<HTMLElement>('.onboarding__head')?.focus({ preventScroll: true })
  }, [step])

  const set = (patch: Partial<SetupDraft>) => setDraft((current) => ({ ...current, ...patch }))
  const today = todayISO(now)
  const about = aboutErrors(draft, now)
  const goal = goalErrors(draft)
  const profile = profileFromDraft(draft, now)
  const preview = profile && draft.weightKg !== null ? previewPlan(profile, draft.weightKg, now, today) : null

  const index = STEP_ORDER.indexOf(step)
  const go = (to: StepId) => {
    if (to !== 'welcome') setTouched(true)
    setStep(to)
  }
  const back = () => go(STEP_ORDER[Math.max(0, index - 1)] ?? 'welcome')
  const forward = () => go(STEP_ORDER[Math.min(STEP_ORDER.length - 1, index + 1)] ?? 'done')
  /** Move on if the step's answers hold up; otherwise show what is missing. */
  const advance = (valid: boolean) => {
    if (valid) forward()
    else setTried((current) => new Set(current).add(step))
  }

  const typedKey = key.value.trim()
  const keyChecked = key.check !== null && key.checkedValue === typedKey
  const keyWorks = keyChecked && key.check?.ok === true
  /** The key to save: one that passed, or one the person chose to keep after a failed check. */
  const keyToSave = typedKey && (keyWorks || keepKey) ? typedKey : ''

  /** Stop a key check that is still running: its request is cancelled and its answer will not count. */
  const resetWait = wait.reset
  const stopCheck = useCallback(() => {
    checker.stop()
    resetWait()
    setChecking(false)
  }, [checker, resetWait])

  const checkKey = async () => {
    setChecking(true)
    const waiting = wait.begin()
    const result = await checker.check(typedKey, waiting.onProgress)
    waiting.end()
    // A check that was stopped (another key typed, the step or the page left) no longer counts.
    if (!alive.current || result === null) return
    setKey((current) => ({ ...current, check: result, checkedValue: typedKey }))
    setChecking(false)
  }

  // A check runs only while its step is on screen: going back, moving on, or leaving the page stops it.
  useEffect(() => {
    if (step !== 'ai') return
    window.addEventListener('pagehide', stopCheck)
    return () => {
      window.removeEventListener('pagehide', stopCheck)
      stopCheck()
    }
  }, [step, stopCheck])

  /** Leave the key step. Any check still running is stopped. */
  const leaveKeyStep = (keep: boolean) => {
    stopCheck()
    setKeepKey(keep)
    forward()
  }

  const loadSample = async () => {
    setBusy('sample')
    setSampleError(false)
    try {
      navigate('/today', { replace: true })
      await seedDemoData()
    } catch {
      if (alive.current) {
        setSampleError(true)
        setBusy(null)
      }
    }
  }

  const save = async () => {
    if (!profile) return
    setBusy('save')
    setSaveError(null)
    try {
      const at = Date.now()
      navigate('/today', { replace: true })
      // One transaction: the app opens only once the profile, the key and the weigh-in are all stored.
      await db.transaction('rw', db.profile, db.kv, db.weights, async () => {
        if (keyToSave) await updateAiProvider('gemini', { apiKey: keyToSave })
        await saveWeight({ date: todayISO(at), time: at, kg: profile.startWeightKg })
        await saveProfile(profile)
      })
    } catch {
      if (alive.current) {
        setSaveError('The phone refused to store it. This happens when storage is full or the browser is in private mode. Free some space or leave private browsing, then save again.')
        setBusy(null)
      }
    }
  }

  let content: ReactNode
  let actions: ReactNode
  switch (step) {
    case 'welcome':
      content = (
        <>
          <Welcome />
          {sampleError ? <Banner kind="critical" title="The sample data could not be loaded">Storage on this phone may be full or blocked. Free some space, then try again.</Banner> : null}
        </>
      )
      actions = (
        <>
          <Button variant="ember" size="lg" block disabled={busy !== null} onClick={forward}>Get started</Button>
          <Button variant="ghost" block loading={busy === 'sample'} onClick={() => void loadSample()}>Look around with sample data</Button>
        </>
      )
      break
    case 'about':
      content = <AboutStep draft={draft} set={set} errors={tried.has('about') ? about : {}} now={now} />
      actions = <Button variant="primary" size="lg" block onClick={() => advance(!hasErrors(about))}>Continue</Button>
      break
    case 'activity':
      content = <ActivityStep draft={draft} set={set} showError={tried.has('activity')} />
      actions = <Button variant="primary" size="lg" block onClick={() => advance(draft.activity !== null)}>Continue</Button>
      break
    case 'goal':
      content = <GoalStep draft={draft} set={set} errors={tried.has('goal') ? goal : {}} now={now} />
      actions = <Button variant="primary" size="lg" block onClick={() => advance(!hasErrors(goal) && profile !== null)}>Continue</Button>
      break
    case 'plan':
      content = profile && preview && draft.weightKg !== null ? <PlanStep profile={profile} preview={preview} weightKg={draft.weightKg} /> : <MissingAnswers onFix={() => go('about')} />
      actions = profile ? <Button variant="primary" size="lg" block onClick={forward}>Looks good</Button> : null
      break
    case 'ai':
      content = (
        <AiStep
          state={key}
          setState={(next) => {
            // Typing a different key stops a running check and drops any earlier decision to keep the key.
            stopCheck()
            setKeepKey(false)
            setKey(next)
          }}
          checking={checking}
          wait={wait}
        />
      )
      actions = (
        <>
          {keyWorks ? (
            <Button variant="primary" size="lg" block onClick={() => leaveKeyStep(true)}>Continue</Button>
          ) : (
            <Button variant="primary" size="lg" block disabled={!typedKey} loading={checking} onClick={() => void checkKey()}>
              {checking ? 'Checking' : keyChecked ? 'Check again' : 'Check key'}
            </Button>
          )}
          {keyWorks ? null : keyChecked && typedKey && !checking ? (
            <div className="btn-row">
              <Button variant="ghost" onClick={() => leaveKeyStep(true)}>Keep this key</Button>
              <Button variant="ghost" onClick={() => leaveKeyStep(false)}>Skip for now</Button>
            </div>
          ) : (
            <Button variant="ghost" block onClick={() => leaveKeyStep(false)}>Skip for now</Button>
          )}
        </>
      )
      break
    case 'done':
      content = profile && preview ? <DoneStep profile={profile} preview={preview} hasKey={keyToSave !== ''} error={saveError} /> : <MissingAnswers onFix={() => go('about')} />
      actions = profile ? <Button variant="ember" size="lg" block loading={busy === 'save'} onClick={() => void save()}>Save and open Ember</Button> : null
      break
  }

  const numbered = NUMBERED.indexOf(step)
  const filled = step === 'done' ? NUMBERED.length : numbered + 1
  return (
    <div className="onboarding">
      {step === 'welcome' ? null : (
        <header className="onboarding__top">
          <IconButton label="Back" disabled={busy !== null} onClick={back}>
            <ChevronLeft size={28} strokeWidth={2.4} aria-hidden="true" />
          </IconButton>
          <div className="onboarding__progress" role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={NUMBERED.length} aria-valuenow={filled} aria-valuetext={numbered >= 0 ? `Step ${filled} of ${NUMBERED.length}` : 'All steps done'}>
            {NUMBERED.map((id, i) => (
              <span key={id} className={`onboarding__seg${i < filled ? ' onboarding__seg--done' : ''}`} />
            ))}
          </div>
          <span className="onboarding__count t-small t-muted t-num" aria-hidden="true">{numbered >= 0 ? `${filled} of ${NUMBERED.length}` : ''}</span>
        </header>
      )}
      <main ref={body} key={step} className={`onboarding__body${step === 'welcome' ? ' onboarding__body--center' : ''}`}>
        {content}
      </main>
      {actions ? (
        <footer className="onboarding__foot" data-dock>
          {actions}
        </footer>
      ) : null}
    </div>
  )
}

/** Shown if a later step is reached while an earlier answer is missing; in normal use this cannot happen. */
function MissingAnswers({ onFix }: { onFix: () => void }) {
  return (
    <>
      <StepHead title="A few answers are missing">The plan needs your details, activity level and goal.</StepHead>
      <Button variant="primary" onClick={onFix}>Go to About you</Button>
    </>
  )
}
