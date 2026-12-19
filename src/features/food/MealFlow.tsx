import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { describeAiError, useAiConfigured, type MealEstimate } from '@/ai'
import type { MealCaptureRequest, MealMode } from '@/app/capture'
import { navigate, useRoute } from '@/app/router'
import { isISODate, todayISO } from '@/lib/dates'
import type { FoodHit } from '@/lib/food/search'
import { newId } from '@/lib/id'
import { photoRecord, photoStored, savePhoto } from '@/lib/images'
import { useTargets } from '@/lib/nutrition/useTargets'
import { deleteMeal, MEAL_SLOT_LABEL, restoreMeal, saveAsSavedFood, saveMeal, slotForTime, touchSavedFood, useMeal, useMeals, useWorkoutsOn } from '@/lib/queries'
import { useSettings } from '@/lib/settings'
import type { FoodItem, SavedFood } from '@/lib/types'
import { Banner, Button, Sheet, Skeleton, useConfirm, useToast } from '@/ui'
import { EditorBody, EditorFooter, useRefine } from './flow/Editor'
import { FlowTitle, NoKeyBody, type Shot } from './flow/parts'
import { AmountBody, AmountFooter, SavedBody, SearchBody, useAmountPicker, useFoodSearch } from './flow/pickers'
import { BarcodeBody, DescribeBody, DescribeFooter, LabelBody, LabelFooter, PhotoBody, PhotoFooter, useBarcodeStart, useDescribeStart, useLabelStart, usePhotoStart } from './flow/starts'
import { blankItem, copySavedItems } from './logic/amounts'
import { dayBudgetKcal, timeForNewMeal } from './logic/day'
import { draftFromMeal, draftReducer, isDirty, newDraft, toMealInput, type MealDraft } from './logic/draft'
import { keptChoice, keptStack, offerLine, type KeptMeal } from './logic/kept'
import { claimKeptMeal, declineKeptMeal, discardPhotoIfUnused, dropKeptMeal, forgetKeptMeal, logSavedFood, putAwayMeal, readKeptMeal, storedImage, undoNewMeal } from './store'
import './food.css'

type StepKind = 'photo' | 'describe' | 'barcode' | 'label' | 'search' | 'saved' | 'amount' | 'editor'

const TITLES: Record<StepKind, string> = {
  photo: 'Photograph a meal',
  describe: 'Describe a meal',
  barcode: 'Scan a barcode',
  label: 'Read a nutrition label',
  search: 'Search foods',
  saved: 'Saved meals',
  amount: 'How much?',
  editor: 'New meal',
}

const NEEDS_AI: Record<string, string> = {
  photo: 'Estimating from a photo',
  describe: 'Estimating from a description',
  label: 'Reading a label',
}

/** How long a deleted meal's photo is kept so that Undo can bring the meal back whole. */
const PHOTO_GRACE_MS = 12_000

/**
 * One sheet that carries the person from any starting point to a saved meal.
 * Each starting point adds items to the same draft and ends in the editor;
 * editing an existing meal is the editor on its own.
 */
export function MealFlow({ request, onClose }: { request: MealCaptureRequest; onClose: () => void }) {
  const [now] = useState(() => Date.now())
  const today = todayISO(now)
  const toast = useToast()
  const confirm = useConfirm()
  const route = useRoute()
  const configured = useAiConfigured()
  const settings = useSettings()
  const targets = useTargets()
  const editId = request.editId
  const stored = useMeal(editId)

  const [initial, setInitial] = useState<MealDraft>(() => {
    const date = request.date !== undefined && isISODate(request.date) && request.date <= today ? request.date : today
    const slot = request.slot ?? slotForTime(now)
    const draft = newDraft({ id: newId(), date, slot, time: timeForNewMeal(date, slot, now) })
    return !editId && request.mode === 'manual' ? { ...draft, items: [blankItem()] } : draft
  })
  const [draft, dispatch] = useReducer(draftReducer, initial)
  const [stack, setStack] = useState<StepKind[]>(() => [editId || request.mode === 'manual' ? 'editor' : request.mode])
  const [openItem, setOpenItem] = useState<string | null>(() => (!editId && request.mode === 'manual' ? (initial.items[0]?.id ?? null) : null))
  const [saving, setSaving] = useState(false)
  const [noKeyShown, setNoKeyShown] = useState(false)
  const top = stack[stack.length - 1] ?? 'editor'

  const dayMeals = useMeals(draft.date)
  const dayWorkouts = useWorkoutsOn(draft.date)
  const budgetKcal = targets && dayWorkouts && settings ? dayBudgetKcal(targets.targets.kcal, dayWorkouts, settings.eatBackExercise) : null

  // Editing: load the stored meal into the draft once it arrives.
  const loaded = useRef(false)
  useEffect(() => {
    if (!editId || !stored || loaded.current) return
    loaded.current = true
    const fromStored = draftFromMeal(stored)
    setInitial(fromStored)
    dispatch({ type: 'restore', draft: fromStored })
  }, [editId, stored])

  const goEditor = useCallback(() => setStack(['editor']), [])
  const push = useCallback((step: StepKind) => setStack((s) => [...s, step]), [])
  const pop = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), [])
  const swap = useCallback((step: StepKind) => setStack((s) => [...s.slice(0, -1), step]), [])

  const onEstimate = useCallback(
    (estimate: MealEstimate) => {
      dispatch({ type: 'estimate', estimate })
      goEditor()
    },
    [goEditor],
  )

  const amount = useAmountPicker()
  const openAmount = amount.open
  const onHit = useCallback(
    (hit: FoodHit) => {
      openAmount(hit)
      push('amount')
    },
    [openAmount, push],
  )

  const photo = usePhotoStart(onEstimate)
  const describe = useDescribeStart(onEstimate)
  const label = useLabelStart()
  const barcode = useBarcodeStart(onHit)
  const search = useFoodSearch()
  const refine = useRefine()

  const addItems = (items: FoodItem[], extra: { savedId?: string; title?: string; photoId?: string } = {}) => {
    dispatch({ type: 'addItems', items, ...extra })
    goEditor()
  }

  const addBlank = (name = '') => {
    const item = { ...blankItem(), name }
    dispatch({ type: 'addItems', items: [item] })
    setOpenItem(item.id)
    goEditor()
  }

  // Each step starts at the top of the sheet.
  const bodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    bodyRef.current?.parentElement?.scrollTo(0, 0)
  }, [top])

  // Development only: canned states, see ./fixtures.
  const fixtureName = import.meta.env.DEV ? route.query.get('fixture') : null
  useEffect(() => {
    if (!import.meta.env.DEV || !fixtureName) return
    let live = true
    void import('./fixtures')
      .then(({ loadMealFixture }) => loadMealFixture(fixtureName))
      .then((fixture) => {
        if (!live || !fixture) return
        if (fixture.noKey) setNoKeyShown(true)
        if (fixture.photo) {
          photo.photo.set(fixture.photo.image)
          if (fixture.photo.state === 'working') photo.task.setWorking(true)
          if (fixture.photo.state === 'error') photo.task.setError(describeAiError(fixture.photo.error))
          if (fixture.photo.state === 'not-food') photo.setNotFood(true)
          if (fixture.photo.note) photo.setNote(fixture.photo.note)
        }
        if (fixture.estimate) {
          dispatch({ type: 'estimate', estimate: fixture.estimate })
          setStack(['editor'])
          if (fixture.openFirst) setOpenItem(fixture.estimate.items[0]?.id ?? null)
          if (fixture.refineError) refine.task.setError(describeAiError(fixture.refineError))
        }
        if (fixture.describe) {
          describe.setText(fixture.describe.text)
          if (fixture.describe.state === 'working') describe.task.setWorking(true)
        }
        if (fixture.label) {
          label.photo.set(fixture.label.image)
          if (fixture.label.reading) label.setReading(fixture.label.reading)
        }
        if (fixture.barcode) {
          if (fixture.barcode.hit) {
            openAmount(fixture.barcode.hit)
            setStack(['barcode', 'amount'])
          } else barcode.show(fixture.barcode.phase ?? 'missing', fixture.barcode.code ?? '', fixture.barcode.message)
        }
        if (fixture.search) {
          search.setQuery(fixture.search.query)
          if (fixture.search.online) search.showOnline(fixture.search.online)
        }
      })
    return () => {
      live = false
    }
    // The canned state is applied once, when the flow opens.
  }, [fixtureName]) // eslint-disable-line react-hooks/exhaustive-deps

  const usingFixture = import.meta.env.DEV && Boolean(fixtureName)
  const keyless = noKeyShown || (configured === false && !usingFixture)

  const hasWork =
    isDirty(draft, initial) ||
    photo.photo.shot !== null ||
    describe.text.trim() !== '' ||
    label.photo.shot !== null ||
    refine.hasText

  const stop = () => {
    photo.task.cancel()
    describe.task.cancel()
    label.task.cancel()
    refine.task.cancel()
  }

  // ---------------------------------------------------------------- put away while the page is hidden (logic/kept.ts)

  /** Every read and write of the kept meal, one after another: a put-away still running ends before the sheet forgets it. */
  const keeping = useRef<Promise<void>>(Promise.resolve())
  const queue = useCallback((job: () => Promise<void>) => {
    keeping.current = keeping.current.then(job).catch(() => undefined)
  }, [])
  /**
   * This sheet's mark on the meal it puts away. Closing forgets the kept meal only when it carries
   * this mark (the sheet put it away, or took it up again), so with Ember open in two tabs one
   * sheet never forgets the other's meal.
   */
  const [sheet] = useState(() => newId())
  /** Set when the sheet closes for good: nothing is put away after that. */
  const closed = useRef(false)
  /** The picked photo as written for the kept meal: written once, and a meal saved from it uses the same copy while it is there. */
  const keptShot = useRef<{ shot: Shot; id: string } | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** What the sheet holds right now, as it would be kept; null when there is nothing worth keeping. */
  const holding = useRef<() => { kept: KeptMeal; shot: Shot | null } | null>(() => null)
  holding.current = () => {
    if (usingFixture || (editId && !initial.existing)) return null
    const shot = photo.photo.shot
    const steps = keptStack({ stack, editing: Boolean(editId), dirty: isDirty(draft, initial), shot: shot !== null, describe: describe.text, correction: refine.correction })
    if (!steps) return null
    const { existing, ...rest } = draft
    const edit = existing ?? initial.existing
    return {
      kept: { v: 1, at: Date.now(), sheet, ...(edit ? { edit: { id: edit.id, updatedAt: edit.updatedAt } } : {}), stack: steps, draft: rest, describe: describe.text, note: photo.note, correction: refine.correction },
      shot,
    }
  }

  // An iPhone can close the app at any moment once it is in the background: write down what is here whenever the page is hidden.
  useEffect(() => {
    const putAway = () => {
      if (closed.current) return
      const now = holding.current()
      queue(async () => {
        if (!now) {
          // Nothing left worth keeping: what this sheet put away before is out of date.
          await forgetKeptMeal(sheet, keptShot.current?.id)
          return
        }
        const { shot } = now
        if (!shot) {
          await putAwayMeal(now.kept)
          return
        }
        // The copy stored before is used again while it is there; otherwise the picture is stored
        // again with the meal, in the same write. Without room for it the meal is kept without it.
        const held = keptShot.current
        const record = await photoRecord(shot.image).catch(() => null)
        const shotId = await putAwayMeal(now.kept, { reuse: held && held.shot === shot ? held.id : undefined, record })
        if (shotId) keptShot.current = { shot, id: shotId }
      })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') putAway()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', putAway)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', putAway)
    }
  }, [queue, sheet])

  /** The sheet is closing for good (saved, cancelled, deleted): forget the meal it put away, unless another sheet has put one away since. */
  const finish = () => {
    closed.current = true
    const own = keptShot.current?.id
    queue(() => forgetKeptMeal(sheet, own))
  }

  // When the sheet opens, look for a meal put away earlier and offer it back. Never restored without asking.
  const [offer, setOffer] = useState<KeptMeal | null>(null)
  const looked = useRef(false)
  useEffect(() => {
    if (looked.current || usingFixture || (editId && stored === undefined)) return
    looked.current = true
    queue(async () => {
      const kept = await readKeptMeal()
      if (!kept) return
      const choice = keptChoice(kept, { editId, stored: editId ? (stored ?? null) : undefined }, Date.now())
      if (choice === 'drop') await dropKeptMeal()
      else if (choice === 'offer' && mounted.current) setOffer(kept)
    })
  }, [editId, stored, usingFixture, queue])

  // Once the person starts on something else the offer has had its chance; the kept meal stays until it is replaced.
  useEffect(() => {
    if (offer && hasWork) setOffer(null)
  }, [offer, hasWork])

  const pickUp = async (kept: KeptMeal) => {
    setOffer(null)
    // From now on the kept meal is this sheet's to forget.
    queue(() => claimKeptMeal(kept, sheet))
    const image = kept.shotId ? await storedImage(kept.shotId).catch(() => null) : null
    if (!mounted.current || closed.current) return
    dispatch({ type: 'restore', draft: { ...kept.draft, ...(initial.existing ? { existing: initial.existing } : {}) } })
    describe.setText(kept.describe)
    photo.setNote(kept.note)
    refine.setCorrection(kept.correction)
    if (image && kept.shotId) {
      const shot = photo.photo.set(image)
      if (shot) keptShot.current = { shot, id: kept.shotId }
    }
    setOpenItem(null)
    setStack(kept.stack)
  }

  const startOver = () => {
    const declined = offer
    setOffer(null)
    if (declined) queue(() => declineKeptMeal(declined))
  }

  const requestClose = async () => {
    if (saving) return
    if (hasWork && !noKeyShown) {
      const ok = await confirm(
        editId
          ? { title: 'Discard your changes?', body: 'The meal will stay as it was.', confirmLabel: 'Discard changes', cancelLabel: 'Keep editing' }
          : { title: 'Discard this meal?', body: 'It has not been saved yet.', confirmLabel: 'Discard meal', cancelLabel: 'Keep going' },
      )
      if (!ok) return
    }
    stop()
    finish()
    onClose()
  }

  const openSettings = async () => {
    if (hasWork && !noKeyShown) {
      const ok = await confirm({ title: 'Leave this meal?', body: 'Opening Settings closes this meal, and it has not been saved yet.', confirmLabel: 'Open Settings', cancelLabel: 'Stay here' })
      if (!ok) return
    }
    stop()
    finish()
    onClose()
    navigate('/settings/ai')
  }

  const save = async () => {
    if (saving) return
    setSaving(true)
    try {
      const before = draft.existing
      let photoId = draft.photoId
      const shot = photo.photo.shot
      if (!photoId && shot) {
        // The copy already written for the kept meal, when there is one and it is still there (a
        // sheet in another tab may have dropped it): the photo is stored once.
        const held = keptShot.current
        photoId = held && held.shot === shot && (await photoStored(held.id)) ? held.id : await savePhoto(shot.image)
      }
      const meal = await saveMeal(toMealInput({ ...draft, ...(photoId ? { photoId } : {}) }))
      if (draft.keepSaved) await saveAsSavedFood(meal.title, { items: meal.items, ...(photoId ? { photoId } : {}) })
      for (const id of draft.savedIds) await touchSavedFood(id)
      stop()
      finish()
      onClose()
      toast(before ? 'Meal updated' : `Saved to ${MEAL_SLOT_LABEL[meal.slot].toLowerCase()}`, {
        action: { label: 'Undo', onClick: () => void (before ? restoreMeal(before) : undoNewMeal(meal)) },
      })
    } catch {
      setSaving(false)
      toast('The meal could not be saved. Check that this device has free storage and try again.', { kind: 'error' })
    }
  }

  const remove = async () => {
    if (!editId || saving) return
    setSaving(true)
    try {
      const removed = await deleteMeal(editId)
      stop()
      finish()
      onClose()
      if (!removed) return
      let undone = false
      // The photo outlives the meal for a moment so Undo can restore both.
      window.setTimeout(() => {
        if (!undone) void discardPhotoIfUnused(removed.photoId)
      }, PHOTO_GRACE_MS)
      toast('Meal deleted', {
        duration: PHOTO_GRACE_MS - 2000,
        action: {
          label: 'Undo',
          onClick: () => {
            undone = true
            void restoreMeal(removed)
          },
        },
      })
    } catch {
      setSaving(false)
      toast('The meal could not be deleted. Try again.', { kind: 'error' })
    }
  }

  const logSaved = async (saved: SavedFood) => {
    if (saving) return
    setSaving(true)
    try {
      const meal = await logSavedFood(saved, { date: draft.date, time: draft.time, slot: draft.slot })
      finish()
      onClose()
      toast(`${saved.name} added to ${MEAL_SLOT_LABEL[meal.slot].toLowerCase()}`, { action: { label: 'Undo', onClick: () => void undoNewMeal(meal) } })
    } catch {
      setSaving(false)
      toast('The meal could not be added. Check that this device has free storage and try again.', { kind: 'error' })
    }
  }

  const startKeyless = (mode: MealMode) => {
    setNoKeyShown(false)
    if (mode === 'manual') addBlank()
    else setStack([mode])
  }

  let title = TITLES[top]
  let body: ReactNode
  let footer: ReactNode

  if (editId && stored === undefined) {
    title = 'Edit meal'
    body = <Skeleton height={320} />
  } else if (editId && stored === null && !loaded.current) {
    title = 'Edit meal'
    body = <Banner title="This meal is no longer here">It may have been deleted on another screen. Close this and pick a meal from the diary.</Banner>
    footer = (
      <Button size="lg" block onClick={onClose}>
        Close
      </Button>
    )
  } else if ((top === 'photo' || top === 'describe' || top === 'label') && configured === undefined && !usingFixture) {
    body = <Skeleton height={220} />
  } else if ((top === 'photo' || top === 'describe' || top === 'label') && keyless) {
    body = <NoKeyBody what={NEEDS_AI[top] ?? 'This'} onPick={startKeyless} />
    footer = (
      <Button variant="primary" size="lg" block onClick={() => void openSettings()}>
        Set up a free key
      </Button>
    )
  } else {
    switch (top) {
      case 'photo':
        body = <PhotoBody ctl={photo} onSettings={() => void openSettings()} />
        // Before a photo is picked the two choices are in the body, so there is no footer to draw.
        footer = photo.photo.shot ? (
          <PhotoFooter
            ctl={photo}
            onDescribe={() => {
              photo.clear()
              setStack(['describe'])
            }}
          />
        ) : undefined
        break
      case 'describe':
        body = <DescribeBody ctl={describe} onSettings={() => void openSettings()} />
        footer = <DescribeFooter ctl={describe} />
        break
      case 'label':
        body = <LabelBody ctl={label} onSettings={() => void openSettings()} />
        footer = label.photo.shot ? (
          <LabelFooter
            ctl={label}
            onAdd={(item) => {
              label.clear()
              addItems([item])
            }}
            onManual={() => {
              label.clear()
              addBlank()
            }}
          />
        ) : undefined
        break
      case 'barcode':
        body = <BarcodeBody ctl={barcode} onSearch={() => swap('search')} onLabel={() => swap('label')} onManual={() => addBlank()} />
        break
      case 'search':
        body = <SearchBody ctl={search} onPick={onHit} onManual={() => addBlank(search.query.trim())} />
        break
      case 'saved':
        body = (
          <SavedBody
            slotLabel={MEAL_SLOT_LABEL[draft.slot].toLowerCase()}
            onLog={(saved) => void logSaved(saved)}
            onAdjust={(saved) => addItems(copySavedItems(saved), { savedId: saved.id, title: saved.name, ...(saved.photoId ? { photoId: saved.photoId } : {}) })}
            onSearch={() => setStack(['search'])}
            onManual={() => addBlank()}
          />
        )
        break
      case 'amount':
        body = <AmountBody ctl={amount} />
        footer = (
          <AmountFooter
            ctl={amount}
            onAdd={(item, hit) => {
              barcode.reset()
              addItems([item], hit.savedId ? { savedId: hit.savedId } : {})
            }}
          />
        )
        break
      case 'editor':
        title = editId ? 'Edit meal' : 'New meal'
        body = (
          <EditorBody
            draft={draft}
            dispatch={dispatch}
            photoUrl={photo.photo.shot?.url}
            photoBlob={photo.photo.shot?.image.blob}
            dayMeals={dayMeals}
            budgetKcal={budgetKcal}
            today={today}
            openItem={openItem}
            setOpenItem={setOpenItem}
            refine={refine}
            canRefine={configured === true || usingFixture}
            onAdd={(how) => {
              if (how === 'manual') addBlank()
              else {
                if (how === 'barcode') barcode.reset()
                push(how)
              }
            }}
            onSettings={() => void openSettings()}
          />
        )
        footer = <EditorFooter draft={draft} dispatch={dispatch} saving={saving} busy={refine.task.working} onSave={() => void save()} onDelete={editId ? () => void remove() : undefined} />
        break
    }
  }

  return (
    <Sheet
      open
      full
      onClose={() => void requestClose()}
      dismissible={!hasWork}
      title={<FlowTitle text={title} onBack={stack.length > 1 ? pop : undefined} />}
      footer={footer || undefined}
    >
      <div ref={bodyRef} className="food-body" key={top}>
        {offer && !hasWork ? <KeptOffer text={offerLine(offer, now)} onContinue={() => void pickUp(offer)} onStartOver={startOver} /> : null}
        {body}
      </div>
    </Sheet>
  )
}

/** One line at the top of a new sheet: the meal put away earlier, offered back. Nothing comes back unless asked for. */
function KeptOffer({ text, onContinue, onStartOver }: { text: string; onContinue: () => void; onStartOver: () => void }) {
  return (
    <div className="food-kept" role="status">
      <span className="food-kept__text">{text}</span>
      <span className="food-kept__actions">
        <Button size="sm" variant="ghost" onClick={onStartOver}>
          Start over
        </Button>
        <Button size="sm" variant="primary" onClick={onContinue}>
          Continue
        </Button>
      </span>
    </div>
  )
}
