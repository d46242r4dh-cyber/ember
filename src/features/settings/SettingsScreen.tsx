import { useEffect, useState } from 'react'
import { Camera, Database, Info, Palette, SlidersHorizontal, Target, UserRound, Watch } from 'lucide-react'
import { configuredProviders, PROVIDER_INFO } from '@/ai'
import { navigate, useRoute } from '@/app/router'
import { formatClock, formatDay, toISODate } from '@/lib/dates'
import { useTargets } from '@/lib/nutrition/useTargets'
import { useDevices } from '@/lib/queries'
import { useSettings } from '@/lib/settings'
import type { GoalType, Settings, ThemeChoice } from '@/lib/types'
import { formatHeight, formatKcal, formatVolume } from '@/lib/units'
import { Card, ListRow, Rows, Screen, Skeleton } from '@/ui'
import { AboutSection, APP_VERSION } from './AboutSection'
import { AiSection } from './AiSection'
import { DataSection } from './DataSection'
import { GoalSection } from './GoalSection'
import { openSection } from './parts'
import { DisplaySection, THEME_LABEL, TrackingSection } from './PreferenceSections'
import { ProfileSection } from './ProfileSection'
import './settings.css'

const SECTIONS = ['profile', 'goal', 'ai', 'display', 'tracking', 'data', 'about'] as const
type SectionId = (typeof SECTIONS)[number]

const GOAL_WORDS: Record<GoalType, string> = { lose: 'Lose weight', maintain: 'Stay at this weight', gain: 'Gain weight' }

function aiSummary(settings: Settings): string {
  const ready = configuredProviders(settings)
  const first = ready[0]
  if (!first) return 'No key yet'
  return ready.length === 1 ? `${PROVIDER_INFO[first].name} is ready` : `${PROVIDER_INFO[first].name} and ${ready.length - 1} more are ready`
}

function trackingSummary(settings: Settings, units: 'metric' | 'imperial'): string {
  const water = settings.waterGoalMl > 0 ? `Water ${formatVolume(settings.waterGoalMl, units)}` : 'Water off'
  const rest = settings.restTimerSec > 0 ? `rest ${formatClock(settings.restTimerSec)}` : 'rest timer off'
  return `${water}, ${rest}`
}

function SettingsList() {
  const state = useTargets()
  const settings = useSettings()
  const devices = useDevices()

  if (!state || !settings) {
    return (
      <Screen title="Settings" onBack={() => navigate('/today', { replace: true })} bare>
        <Skeleton height={136} />
        <Skeleton height={264} />
        <Skeleton height={136} />
      </Screen>
    )
  }

  const { profile, targets } = state
  const theme: ThemeChoice = settings.theme
  const band = devices?.[0]
  return (
    <Screen title="Settings" onBack={() => navigate('/today', { replace: true })} bare>
      <Card variant="list">
        <Rows>
          <ListRow
            title="Profile"
            subtitle={`${profile.name ? `${profile.name}, ` : ''}${formatHeight(profile.heightCm, profile.units)}, ${profile.units === 'imperial' ? 'imperial units' : 'metric units'}`}
            leading={<UserRound size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('profile')}
          />
          <ListRow
            title="Goal and plan"
            subtitle={`${GOAL_WORDS[profile.goal]}, ${formatKcal(targets.kcal)} kcal a day`}
            leading={<Target size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('goal')}
          />
        </Rows>
      </Card>

      <Card variant="list">
        <Rows>
          <ListRow
            title="Photo estimates"
            subtitle={aiSummary(settings)}
            leading={<Camera size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('ai')}
          />
          <ListRow
            title="Display"
            subtitle={THEME_LABEL[theme]}
            leading={<Palette size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('display')}
          />
          <ListRow
            title="Tracking"
            subtitle={trackingSummary(settings, profile.units)}
            leading={<SlidersHorizontal size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('tracking')}
          />
          <ListRow
            title="Band"
            subtitle={devices === undefined ? '\u00a0' : band ? band.name : 'Not connected'}
            leading={<Watch size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => navigate('/recover/band')}
          />
        </Rows>
      </Card>

      <Card variant="list">
        <Rows>
          <ListRow
            title="Data and backup"
            subtitle={settings.lastBackupAt > 0 ? `Last backup ${formatDay(toISODate(settings.lastBackupAt)).toLowerCase()}` : 'No backup yet'}
            leading={<Database size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('data')}
          />
          <ListRow
            title="About"
            subtitle={`Version ${APP_VERSION}`}
            leading={<Info size={22} strokeWidth={2.1} aria-hidden="true" />}
            chevron
            onClick={() => openSection('about')}
          />
        </Rows>
      </Card>
    </Screen>
  )
}

/** Settings: the list of sections at #/settings, and one section's page at #/settings/SECTION. */
export function SettingsScreen({ section }: { section?: string }) {
  const route = useRoute()
  const known = section === undefined || (SECTIONS as readonly string[]).includes(section)

  // The band has its own screen; anything else unknown falls back to the list.
  useEffect(() => {
    if (section === 'band') navigate('/recover/band', { replace: true })
    else if (!known) navigate('/settings', { replace: true })
  }, [section, known])

  // Development only: #/settings/ai?fixture=NAME puts the stored settings into a state worth looking at
  // before the page is drawn. In a production build `fixture` is always null and none of this runs.
  const fixture = import.meta.env.DEV ? route.query.get('fixture') : null
  const [applied, setApplied] = useState<string | null>(null)
  useEffect(() => {
    if (!import.meta.env.DEV || !fixture) return
    let cancelled = false
    void import('./fixtures')
      .then((m) => m.applySettingsFixture(fixture))
      .finally(() => {
        if (!cancelled) setApplied(fixture)
      })
    return () => {
      cancelled = true
    }
  }, [fixture])
  if (fixture && applied !== fixture) return null

  switch (section as SectionId | undefined) {
    case 'profile':
      return <ProfileSection />
    case 'goal':
      return <GoalSection />
    case 'ai':
      return <AiSection />
    case 'display':
      return <DisplaySection />
    case 'tracking':
      return <TrackingSection />
    case 'data':
      return <DataSection />
    case 'about':
      return <AboutSection />
    default:
      return known ? <SettingsList /> : null
  }
}
