import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Camera, Images, Plus, Search, Sparkles } from 'lucide-react'
import { describeAiError, identifyExerciseFromPhoto, isAiError, useAiConfigured, useAiWait, type AiErrorDescription, type ExerciseIdentification } from '@/ai'
import { navigate, useRoute } from '@/app/router'
import { prepareImage, type PreparedImage } from '@/lib/images'
import { aiErrorButtons, AiWaitLines, CancelButton } from '@/features/food/flow/parts'
import { matchExercise, saveCustomExercise, useExerciseCatalog } from '@/lib/training/exercises'
import type { ExerciseDef } from '@/lib/types'
import { Banner, Button, Card, ListRow, Rows, Sheet, Skeleton, Spinner, Tag, TextField, useConfirm, useToast } from '@/ui'
import { addExerciseToWorkout } from './actions'
import { ExercisePicker } from './ExercisePicker'
import { holdKeyboard, releaseKeyboard } from './focus'
import { workoutPath } from './hooks'
import { describeExercise } from './logic/labels'
import './train.css'

type Phase = 'idle' | 'preparing' | 'working'

interface Shot {
  image: PreparedImage
  /** Object URL for showing the photo; revoked when it is replaced or the flow closes. */
  url: string
}

/**
 * Photograph a machine or an exercise station, have it named, pick the
 * exercise, and land in the workout with the cursor in the first weight field.
 */
export function ExercisePhotoFlow({ workoutId, onClose }: { workoutId?: string; onClose: () => void }) {
  const toast = useToast()
  const confirm = useConfirm()
  const route = useRoute()
  const configured = useAiConfigured()
  const { exercises: catalog, loading: catalogLoading } = useExerciseCatalog()

  const [shot, setShot] = useState<Shot | null>(null)
  const [note, setNote] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [result, setResult] = useState<ExerciseIdentification | null>(null)
  const [error, setError] = useState<AiErrorDescription | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const [adding, setAdding] = useState(false)
  const [noKeyFixture, setNoKeyFixture] = useState(false)

  const cameraInput = useRef<HTMLInputElement>(null)
  const libraryInput = useRef<HTMLInputElement>(null)
  const controller = useRef<AbortController | null>(null)
  const shotUrl = useRef<string | null>(null)
  const wait = useAiWait()

  const replaceShot = (image: PreparedImage | null) => {
    if (shotUrl.current) URL.revokeObjectURL(shotUrl.current)
    shotUrl.current = image ? URL.createObjectURL(image.blob) : null
    setShot(image && shotUrl.current ? { image, url: shotUrl.current } : null)
  }

  // Leaving the flow stops a request in flight and frees the preview.
  useEffect(() => () => {
    controller.current?.abort()
    if (shotUrl.current) URL.revokeObjectURL(shotUrl.current)
  }, [])

  // Development only: canned states, see ./fixtures.
  const fixtureName = import.meta.env.DEV ? route.query.get('fixture') : null
  useEffect(() => {
    if (!import.meta.env.DEV || !fixtureName) return
    let live = true
    void import('./fixtures')
      .then(({ loadPhotoFixture }) => loadPhotoFixture(fixtureName))
      .then((fixture) => {
        if (!live || !fixture) return
        replaceShot(fixture.image)
        if (fixture.state === 'result' && fixture.result) setResult(fixture.result)
        if (fixture.state === 'working') setPhase('working')
        if (fixture.state === 'error') setError(describeAiError(fixture.error))
        if (fixture.state === 'no-key') setNoKeyFixture(true)
      })
    return () => {
      live = false
    }
  }, [fixtureName])

  const matches = useMemo(() => (result?.isGymEquipment ? matchExercise(catalog, result.guesses, 5) : []), [catalog, result])
  const best = matches[0]?.exercise
  const others = matches.slice(1).map((m) => m.exercise)
  const topGuess = result?.guesses[0]

  const onFile = async (file: File | undefined) => {
    if (!file) return
    controller.current?.abort()
    setPhase('preparing')
    setResult(null)
    setError(null)
    setProblem(null)
    try {
      replaceShot(await prepareImage(file))
    } catch {
      setProblem('That file could not be read as a photo. Try another one.')
    } finally {
      setPhase('idle')
    }
  }

  const identify = async () => {
    if (!shot) return
    controller.current?.abort()
    const request = new AbortController()
    controller.current = request
    const waiting = wait.begin()
    setPhase('working')
    setError(null)
    setProblem(null)
    try {
      const trimmed = note.trim()
      const found = await identifyExerciseFromPhoto(shot.image.blob, { ...(trimmed ? { note: trimmed } : {}), signal: request.signal, onProgress: waiting.onProgress })
      if (request.signal.aborted) return
      setResult(found)
      setPhase('idle')
    } catch (e) {
      // Cancel already put the flow back on the photo; an aborted request has nothing to report.
      if (request.signal.aborted || (isAiError(e) && e.kind === 'aborted')) return
      setError(describeAiError(e))
      setPhase('idle')
    } finally {
      waiting.end()
    }
  }

  const cancel = () => {
    controller.current?.abort()
    controller.current = null
    wait.reset()
    setPhase('idle')
  }

  const choose = async (def: ExerciseDef) => {
    if (adding) return
    setAdding(true)
    // Opens the keypad while this is still a tap, so the weight field can take it over (see ./focus).
    holdKeyboard()
    try {
      const added = await addExerciseToWorkout({
        def,
        ...(workoutId ? { workoutId } : {}),
        ...(shot ? { photo: shot.image } : {}),
        ...(result?.isGymEquipment && result.tips.length > 0 ? { tips: result.tips } : {}),
      })
      const path = workoutPath(added.workoutId)
      const alreadyThere = route.path === path
      onClose()
      navigate(workoutPath(added.workoutId, added.entryId), { replace: alreadyThere })
      toast(added.existing ? `${def.name} is already in this workout` : added.started ? `Workout started with ${def.name}` : `${def.name} added`)
    } catch {
      releaseKeyboard()
      setAdding(false)
      toast('The exercise could not be added. Check that this device has free storage and try again.', { kind: 'error' })
    }
  }

  const createFromGuess = async () => {
    if (!topGuess || adding) return
    try {
      const def = await saveCustomExercise({ name: topGuess.name, equipment: topGuess.equipment, primaryMuscles: topGuess.muscles })
      await choose(def)
    } catch {
      toast('That exercise could not be saved. Search for it by name instead.', { kind: 'error' })
    }
  }

  const close = async () => {
    if (adding) return
    if (shot && !noKeyFixture) {
      const ok = await confirm({ title: 'Discard this photo?', body: 'It has not been added to a workout yet.', confirmLabel: 'Discard photo', cancelLabel: 'Keep it' })
      if (!ok) return
    }
    controller.current?.abort()
    onClose()
  }

  const openSettings = () => {
    controller.current?.abort()
    onClose()
    navigate('/settings/ai')
  }

  const inputs = (
    <>
      <input ref={cameraInput} className="visually-hidden" type="file" accept="image/*" capture="environment" tabIndex={-1} aria-hidden="true" onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = '' }} />
      <input ref={libraryInput} className="visually-hidden" type="file" accept="image/*" tabIndex={-1} aria-hidden="true" onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = '' }} />
    </>
  )
  const takeButton = (label: string, variant: 'ember' | 'secondary' = 'ember') => (
    <Button variant={variant} size="lg" block icon={<Camera size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => cameraInput.current?.click()}>
      {label}
    </Button>
  )
  const libraryButton = (
    <Button size="lg" block icon={<Images size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => libraryInput.current?.click()}>
      Choose from library
    </Button>
  )
  const searchButton = (label: string) => (
    <Button variant="ghost" block icon={<Search size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => setSearching(true)}>
      {label}
    </Button>
  )

  if (searching) {
    return <ExercisePicker open onClose={() => setSearching(false)} onPick={(def) => void choose(def)} title="Find the exercise" />
  }

  const keyless = noKeyFixture || (configured === false && !(import.meta.env.DEV && fixtureName))
  let body: ReactNode
  let footer: ReactNode

  if (configured === undefined) {
    body = <Skeleton height={160} />
  } else if (keyless) {
    body = (
      <Banner title="Identifying a photo needs a free AI key">
        The photo is sent to an AI service that you connect with your own key. Setting one up takes about a minute.
      </Banner>
    )
    footer = (
      <div className="train-foot">
        <Button variant="primary" size="lg" block onClick={openSettings}>
          Set up in Settings
        </Button>
        {searchButton('Search exercises instead')}
      </div>
    )
  } else if (!shot) {
    body = (
      <div className="stack">
        <p className="t-muted">Photograph the machine or the station you are about to use. Ember names the exercise, then you type your sets, reps and weight.</p>
        {problem ? <Banner kind="warn" title="The photo could not be used">{problem}</Banner> : null}
        {phase === 'preparing' ? <Skeleton height={56} /> : null}
      </div>
    )
    footer = (
      <div className="train-foot">
        {takeButton('Take a photo')}
        {libraryButton}
        {searchButton('Search exercises instead')}
      </div>
    )
  } else if (phase === 'working') {
    body = (
      <div className="train-photo train-photo--busy">
        <img src={shot.url} alt="Your photo" />
        <div className="train-photo__busy" role="status">
          <Spinner label="Identifying" />
          <div style={{ width: '100%' }}>
            <div className="t-h3">Looking at the photo</div>
            <AiWaitLines status={wait.status} seconds={wait.seconds} muted={false} />
          </div>
        </div>
      </div>
    )
    // In the place of Identify: a quick second tap on that is ignored rather than cancelling the request.
    footer = <CancelButton task={{ cancel }} size="lg" block />
  } else if (result && !result.isGymEquipment) {
    body = (
      <div className="stack">
        <div className="train-shot">
          <img src={shot.url} alt="Your photo" />
          <p className="t-muted">{result.description}</p>
        </div>
        <Banner title="No gym equipment found in this photo">Try another photo with the whole machine in view, or find the exercise by name.</Banner>
      </div>
    )
    footer = (
      <div className="train-foot">
        {takeButton('Take another photo')}
        {libraryButton}
        {searchButton('Search exercises instead')}
      </div>
    )
  } else if (result) {
    body = (
      <div className="stack">
        <div className="train-shot">
          <img src={shot.url} alt="Your photo" />
          <p>{result.description}</p>
        </div>
        {catalogLoading && matches.length === 0 ? (
          <Skeleton height={120} />
        ) : best ? (
          <>
            <Card className="train-best" onClick={() => void choose(best)} label={`Add ${best.name}`}>
              <Tag tone="ember">Best match</Tag>
              <span className="t-h3 train-best__name" style={{ display: 'block' }}>{best.name}</span>
              <span className="t-small t-muted" style={{ display: 'block' }}>{describeExercise(best)}</span>
            </Card>
            {others.length > 0 ? (
              <section className="stack stack--tight" aria-label="Other possibilities">
                <h3 className="t-small t-muted train-picker__label">It could also be</h3>
                <Rows>
                  {others.map((def) => (
                    <ListRow
                      key={def.id}
                      title={def.name}
                      subtitle={describeExercise(def)}
                      end={<Plus size={20} strokeWidth={2.2} aria-hidden="true" className="train-faint" />}
                      disabled={adding}
                      onClick={() => void choose(def)}
                    />
                  ))}
                </Rows>
              </section>
            ) : null}
          </>
        ) : (
          <Banner title="No matching exercise in the list">
            {topGuess ? `The photo looks like \u201c${topGuess.name}\u201d, which is not in the exercise list. Add it as your own, or search by another name.` : 'Search for the exercise by name, or try another photo.'}
          </Banner>
        )}
      </div>
    )
    footer = (
      <div className="train-foot">
        {best ? (
          <Button variant="ember" size="lg" block loading={adding} icon={<Plus size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void choose(best)}>
            Add {best.name}
          </Button>
        ) : topGuess ? (
          <Button variant="ember" size="lg" block loading={adding} icon={<Plus size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void createFromGuess()}>
            Add &ldquo;{topGuess.name}&rdquo;
          </Button>
        ) : null}
        {searchButton(best ? 'None of these' : 'Search exercises')}
      </div>
    )
  } else {
    body = (
      <div className="stack">
        <div className="train-photo">
          <img src={shot.url} alt="Your photo" />
        </div>
        {/* Try again is the footer's main button here, so the banner offers only the other ways out. */}
        {error ? (
          <Banner kind="warn" title={error.title} actions={aiErrorButtons({ error, onSettings: openSettings })}>
            {error.body} Your photo is kept.
          </Banner>
        ) : null}
        {problem ? <Banner kind="warn" title="The photo could not be used">{problem}</Banner> : null}
        <TextField label="Note (optional)" value={note} maxLength={200} placeholder="For example: the label says chest press" enterKeyHint="done" onChange={setNote} />
      </div>
    )
    footer = (
      <div className="train-foot">
        <Button variant="ember" size="lg" block loading={phase === 'preparing'} icon={<Sparkles size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void identify()}>
          {error ? 'Try again' : 'Identify'}
        </Button>
        <div className="btn-row">
          <Button onClick={() => cameraInput.current?.click()}>Retake</Button>
          <Button onClick={() => setSearching(true)}>Search instead</Button>
        </div>
      </div>
    )
  }

  return (
    <Sheet open onClose={() => void close()} title="Photograph a machine" footer={footer} dismissible={!shot}>
      {inputs}
      {body}
    </Sheet>
  )
}
