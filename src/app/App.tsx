import { useEffect } from 'react'
import { Activity, Camera, Dumbbell, HeartPulse, House, Keyboard, LineChart, Plus, ScanBarcode, ScanLine, Scale, Search, Star, Utensils, type LucideIcon } from 'lucide-react'
import { requestPersistentStorage } from '@/lib/db'
import { useProfile, useSettings } from '@/lib/settings'
import type { ThemeChoice } from '@/lib/types'
import { FeedbackProviders, ListRow, Rows, Sheet, Spinner } from '@/ui'
import { Onboarding } from '@/features/onboarding/Onboarding'
import { TodayScreen } from '@/features/today/TodayScreen'
import { FoodScreen } from '@/features/food/FoodScreen'
import { MealFlow } from '@/features/food/MealFlow'
import { WaterSheet } from '@/features/food/WaterSheet'
import { TrainScreen } from '@/features/train/TrainScreen'
import { WorkoutScreen } from '@/features/train/WorkoutScreen'
import { ExerciseScreen } from '@/features/train/ExerciseScreen'
import { ExercisePhotoFlow } from '@/features/train/ExercisePhotoFlow'
import { ProgressScreen } from '@/features/progress/ProgressScreen'
import { WeightSheet } from '@/features/progress/WeightSheet'
import { RecoverScreen } from '@/features/recover/RecoverScreen'
import { BandScreen } from '@/features/recover/BandScreen'
import { SettingsScreen } from '@/features/settings/SettingsScreen'
import { CaptureProvider, useCapture, type CaptureRequest } from './capture'
import { Link, navigate, useRoute, type Route } from './router'

// ---------------------------------------------------------------- environment hooks

function useTheme(theme: ThemeChoice | undefined): void {
  useEffect(() => {
    const root = document.documentElement
    if (!theme || theme === 'system') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', theme)
    const dark = theme === 'dark' || (theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#000000' : '#ffffff')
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
    <nav className="tabbar" aria-label="Sections">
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
            leading={<Icon size={26} strokeWidth={2.2} aria-hidden="true" />}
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
  const { open, request } = useCapture()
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
      {known ? <RouteView route={route} /> : null}
      {showChrome ? (
        <>
          {!request ? (
            <button type="button" className="fab" onClick={() => open({ kind: 'menu' })}>
              <Plus size={26} strokeWidth={3} aria-hidden="true" />
              Log
            </button>
          ) : null}
          <TabBar current={root} />
        </>
      ) : null}
      <CaptureHost />
    </>
  )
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

  return (
    <FeedbackProviders>
      <CaptureProvider>
        {profile === undefined ? <Splash /> : profile === null ? <Onboarding /> : <Shell />}
      </CaptureProvider>
    </FeedbackProviders>
  )
}
