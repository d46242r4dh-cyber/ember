import { lazy, Suspense, useCallback, useEffect, useRef, type ComponentType } from 'react'
import { Activity, Camera, Dumbbell, HeartPulse, House, Keyboard, LineChart, Plus, ScanBarcode, ScanLine, Scale, Search, Star, Utensils, type LucideIcon } from 'lucide-react'
import { requestPersistentStorage } from '@/lib/db'
import { useProfile, useSettings } from '@/lib/settings'
import type { ThemeChoice } from '@/lib/types'
import { FeedbackProviders, ListRow, Rows, Sheet, Spinner, useToast } from '@/ui'
import { ErrorBoundary } from './ErrorBoundary'
import { CaptureProvider, useCapture, type CaptureRequest } from './capture'
import { DevScreen } from './Dev'
import { applyUpdate, startPwa, updateOfferedAgain, usePwaStatus } from './pwa'
import { Link, navigate, useRoute, type Route } from './router'
import { heldOffer, holdMessage, UPDATE_TOAST_KEY } from './updates'
import { unfinishedWork, useUnfinishedWork } from './work'

// ---------------------------------------------------------------- screens

/**
 * Every screen is its own chunk, so the first paint only carries the shell and
 * a fault in one screen cannot take the others down. They are all fetched in
 * the background right after start, which keeps tab changes instant.
 */
const loaders = {
  Onboarding: () => import('@/features/onboarding/Onboarding').then((m) => ({ default: m.Onboarding })),
  TodayScreen: () => import('@/features/today/TodayScreen').then((m) => ({ default: m.TodayScreen })),
  FoodScreen: () => import('@/features/food/FoodScreen').then((m) => ({ default: m.FoodScreen })),
  MealFlow: () => import('@/features/food/MealFlow').then((m) => ({ default: m.MealFlow })),
  WaterSheet: () => import('@/features/food/WaterSheet').then((m) => ({ default: m.WaterSheet })),
  NapSheet: () => import('@/features/today/NapSheet').then((m) => ({ default: m.NapSheet })),
  StepsSheet: () => import('@/features/today/StepsSheet').then((m) => ({ default: m.StepsSheet })),
  TrainScreen: () => import('@/features/train/TrainScreen').then((m) => ({ default: m.TrainScreen })),
  WorkoutScreen: () => import('@/features/train/WorkoutScreen').then((m) => ({ default: m.WorkoutScreen })),
  ExerciseScreen: () => import('@/features/train/ExerciseScreen').then((m) => ({ default: m.ExerciseScreen })),
  ExercisePhotoFlow: () => import('@/features/train/ExercisePhotoFlow').then((m) => ({ default: m.ExercisePhotoFlow })),
  ProgressScreen: () => import('@/features/progress/ProgressScreen').then((m) => ({ default: m.ProgressScreen })),
  WeightSheet: () => import('@/features/progress/WeightSheet').then((m) => ({ default: m.WeightSheet })),
  RecoverScreen: () => import('@/features/recover/RecoverScreen').then((m) => ({ default: m.RecoverScreen })),
  BandScreen: () => import('@/features/recover/BandScreen').then((m) => ({ default: m.BandScreen })),
  SettingsScreen: () => import('@/features/settings/SettingsScreen').then((m) => ({ default: m.SettingsScreen })),
}

const Onboarding = lazy(loaders.Onboarding)
const TodayScreen = lazy(loaders.TodayScreen)
const FoodScreen = lazy(loaders.FoodScreen)
const MealFlow = lazy(loaders.MealFlow)
const WaterSheet = lazy(loaders.WaterSheet)
const NapSheet = lazy(loaders.NapSheet)
const StepsSheet = lazy(loaders.StepsSheet)
const TrainScreen = lazy(loaders.TrainScreen)
const WorkoutScreen = lazy(loaders.WorkoutScreen)
const ExerciseScreen = lazy(loaders.ExerciseScreen)
const ExercisePhotoFlow = lazy(loaders.ExercisePhotoFlow)
const ProgressScreen = lazy(loaders.ProgressScreen)
const WeightSheet = lazy(loaders.WeightSheet)
const RecoverScreen = lazy(loaders.RecoverScreen)
const BandScreen = lazy(loaders.BandScreen)
const SettingsScreen = lazy(loaders.SettingsScreen)

function usePreloadScreens(ready: boolean): void {
  useEffect(() => {
    if (!ready) return
    const run = () => {
      for (const load of Object.values(loaders) as (() => Promise<{ default: ComponentType<never> }>)[]) void load().catch(() => undefined)
    }
    const timer = window.setTimeout(run, 1200)
    return () => window.clearTimeout(timer)
  }, [ready])
}

// ---------------------------------------------------------------- environment hooks

const THEME_KEY = 'ember:theme'

/**
 * Applies the chosen theme. Dark is the default; index.html applies the stored
 * choice before the first paint, and this keeps it in step with Settings.
 */
function useTheme(theme: ThemeChoice | undefined): void {
  useEffect(() => {
    if (!theme) return
    const root = document.documentElement
    if (theme === 'system') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', theme)
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // Private browsing can refuse storage; the theme still applies for this visit.
    }
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const paint = () => {
      const light = theme === 'light' || (theme === 'system' && media.matches)
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#ffffff' : '#151b21')
    }
    paint()
    media.addEventListener('change', paint)
    return () => media.removeEventListener('change', paint)
  }, [theme])
}

/**
 * Publishes the visible viewport height (--vvh) and the height covered by the
 * on-screen keyboard (--kb) so bottom sheets stay above the keyboard on iOS,
 * where the layout viewport does not shrink when it opens.
 */
function useViewportVars(): void {
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const root = document.documentElement
    const update = () => {
      const covered = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
      root.style.setProperty('--vvh', `${Math.round(vv.height)}px`)
      root.style.setProperty('--kb', `${Math.round(covered)}px`)
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])
}

// ---------------------------------------------------------------- tabs

const TABS: readonly { to: string; label: string; icon: LucideIcon }[] = [
  { to: '/today', label: 'Today', icon: House },
  { to: '/food', label: 'Food', icon: Utensils },
  { to: '/train', label: 'Train', icon: Dumbbell },
  { to: '/recover', label: 'Recover', icon: HeartPulse },
  { to: '/progress', label: 'Progress', icon: LineChart },
]

function TabBar({ current }: { current: string }) {
  return (
    <nav className="tabbar" aria-label="Sections" data-dock>
      <div className="tabbar__list">
        {TABS.map(({ to, label, icon: Icon }) => {
          const active = current === to.slice(1)
          return (
            <Link key={to} to={to} className="tabbar__tab" aria-current={active ? 'page' : undefined}>
              <Icon size={24} strokeWidth={active ? 2.6 : 2.1} aria-hidden="true" />
              <span>{label}</span>
            </Link>
          )
        })}
      </div>
    </nav>
  )
}

// ---------------------------------------------------------------- log menu and capture host

const LOG_ACTIONS: readonly { title: string; subtitle: string; icon: LucideIcon; request: CaptureRequest }[] = [
  { title: 'Photograph a meal', subtitle: 'Calories and macros estimated from the photo', icon: Camera, request: { kind: 'meal', mode: 'photo' } },
  { title: 'Describe a meal', subtitle: 'Type what you ate in your own words', icon: Keyboard, request: { kind: 'meal', mode: 'describe' } },
  { title: 'Scan a barcode', subtitle: 'Packaged food, exact label values', icon: ScanBarcode, request: { kind: 'meal', mode: 'barcode' } },
  { title: 'Photograph a nutrition label', subtitle: 'Reads the label for you', icon: ScanLine, request: { kind: 'meal', mode: 'label' } },
  { title: 'Search foods', subtitle: 'Look up a food by name', icon: Search, request: { kind: 'meal', mode: 'search' } },
  { title: 'Saved meals', subtitle: 'Log something you eat often', icon: Star, request: { kind: 'meal', mode: 'saved' } },
  { title: 'Photograph a machine', subtitle: 'Identify the exercise, then log your sets', icon: Activity, request: { kind: 'exercise-photo' } },
  { title: 'Log weight', subtitle: 'Add today\u2019s weigh-in', icon: Scale, request: { kind: 'weight' } },
]

function LogMenu({ onPick, onClose }: { onPick: (request: CaptureRequest) => void; onClose: () => void }) {
  return (
    <Sheet open onClose={onClose} title="Log">
      <Rows>
        {LOG_ACTIONS.map(({ title, subtitle, icon: Icon, request }) => (
          <ListRow
            key={title}
            title={title}
            subtitle={subtitle}
            leading={<Icon size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => onPick(request)}
          />
        ))}
      </Rows>
    </Sheet>
  )
}

function CaptureHost() {
  const { request, open, close } = useCapture()
  if (!request) return null
  switch (request.kind) {
    case 'menu':
      return <LogMenu onPick={open} onClose={close} />
    case 'meal':
      return <MealFlow key={`${request.mode}:${request.editId ?? ''}`} request={request} onClose={close} />
    case 'weight':
      return <WeightSheet {...(request.date ? { date: request.date } : {})} onClose={close} />
    case 'exercise-photo':
      return <ExercisePhotoFlow {...(request.workoutId ? { workoutId: request.workoutId } : {})} onClose={close} />
    case 'water':
      return <WaterSheet {...(request.date ? { date: request.date } : {})} onClose={close} />
    case 'steps':
      return <StepsSheet onClose={close} />
    case 'nap':
      return <NapSheet {...(request.editId ? { editId: request.editId } : {})} {...(request.start ? { start: request.start } : {})} onClose={close} />
  }
}

// ---------------------------------------------------------------- routes

const TAB_ROOTS = new Set(['today', 'food', 'train', 'recover', 'progress'])

function RouteView({ route }: { route: Route }) {
  const [a, b, c] = route.parts
  switch (a) {
    case 'today':
      return <TodayScreen />
    case 'food':
      return <FoodScreen {...(b ? { date: b } : {})} />
    case 'train':
      if (b === 'workout' && c) return <WorkoutScreen workoutId={c} />
      if (b === 'exercise' && c) return <ExerciseScreen exerciseId={c} />
      return <TrainScreen />
    case 'recover':
      if (b === 'band') return <BandScreen />
      return <RecoverScreen />
    case 'progress':
      return <ProgressScreen />
    case 'settings':
      return <SettingsScreen {...(b ? { section: b } : {})} />
    default:
      return null
  }
}

function Shell() {
  const route = useRoute()
  const { open, close, request } = useCapture()
  const root = route.parts[0] ?? ''
  const known = TAB_ROOTS.has(root) || root === 'settings'

  useEffect(() => {
    if (!known) navigate('/today', { replace: true })
  }, [known])

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [route.path])

  // The floating Log button belongs to the top-level tabs only.
  const showChrome = TAB_ROOTS.has(root) && route.parts.length <= (root === 'food' ? 2 : 1)

  return (
    <>
      {known ? (
        <ErrorBoundary key={route.path} what="This screen">
          <Suspense fallback={null}>
            <RouteView route={route} />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      {showChrome ? (
        <>
          {!request ? (
            <button type="button" className="fab" aria-label="Log" title="Log" data-dock onClick={() => open({ kind: 'menu' })}>
              <Plus size={30} strokeWidth={2.6} aria-hidden="true" />
            </button>
          ) : null}
          <TabBar current={root} />
        </>
      ) : null}
      <ErrorBoundary key={request ? request.kind : 'none'} what="This step" onReset={close}>
        <Suspense fallback={null}>
          <CaptureHost />
        </Suspense>
      </ErrorBoundary>
    </>
  )
}

/**
 * Says when the app is stored for offline use, and when a new version is waiting. Updating
 * reloads the page, so while anything is in progress (work.ts) Update says what to finish
 * first, and the update is offered again once some of that work is finished.
 */
function PwaNotices() {
  const toast = useToast()
  const { updateReady, offlineReady, held } = usePwaStatus()
  const work = useUnfinishedWork()
  const open = work.length

  useEffect(() => {
    startPwa()
  }, [])

  // The notice and the message a held tap gets share a key, so a new offer replaces both: never two at once.
  const offerUpdate = useCallback(() => {
    toast('A new version of Ember is ready', {
      duration: 45_000,
      key: UPDATE_TOAST_KEY,
      action: {
        label: 'Update',
        onClick: () => {
          if (applyUpdate() === 'hold') toast(holdMessage(unfinishedWork()), { duration: 6000, key: UPDATE_TOAST_KEY })
        },
      },
    })
  }, [toast])

  useEffect(() => {
    if (updateReady) offerUpdate()
  }, [updateReady, offerUpdate])

  // A held update comes back once nothing is open, and before that each time something is finished
  // and a tap on Update would name something new to finish. It stays held until nothing is open
  // (heldOffer), so an offer missed in the middle of a workout comes back once the workout is left too.
  const wasOpen = useRef(open)
  // What a tap on Update was told, or would have been, when the update was last held or offered.
  const told = useRef<string | null>(null)
  useEffect(() => {
    if (!held) told.current = null
    else if (told.current === null) told.current = holdMessage(work)
  }, [held, work])
  useEffect(() => {
    const message = holdMessage(work)
    const next = heldOffer(held, wasOpen.current, open, message === told.current)
    wasOpen.current = open
    if (next.offer) told.current = message
    if (next.release) updateOfferedAgain()
    if (next.offer) offerUpdate()
  }, [open, held, offerUpdate, work])

  useEffect(() => {
    if (offlineReady) toast('Ember is stored on this device and works offline')
  }, [offlineReady, toast])

  return null
}

function Splash() {
  return (
    <div style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center' }}>
      <Spinner label="Opening Ember" />
    </div>
  )
}

export function App() {
  const profile = useProfile()
  const settings = useSettings()
  useTheme(settings?.theme)
  useViewportVars()

  useEffect(() => {
    if (profile) void requestPersistentStorage()
  }, [profile])

  // A meal put away while logging (food/logic/kept.ts) that is too old to offer back goes, with its photo.
  const ready = Boolean(profile)
  useEffect(() => {
    if (ready) void import('@/features/food/store').then((store) => store.dropStaleKeptMeal()).catch(() => undefined)
  }, [ready])

  usePreloadScreens(ready)

  const route = useRoute()
  const dev = import.meta.env.DEV && route.parts[0] === 'dev'

  return (
    <FeedbackProviders>
      <CaptureProvider>
        <PwaNotices />
        {dev ? (
          <DevScreen name={route.parts[1]} />
        ) : profile === undefined ? (
          <Splash />
        ) : profile === null ? (
          <ErrorBoundary what="Setup">
            <Suspense fallback={<Splash />}>
              <Onboarding />
            </Suspense>
          </ErrorBoundary>
        ) : (
          <Shell />
        )}
      </CaptureProvider>
    </FeedbackProviders>
  )
}
