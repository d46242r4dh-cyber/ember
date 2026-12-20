import { useEffect, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { AlarmClock, Compass, Watch } from 'lucide-react'
import { navigate, useRoute } from '@/app/router'
import { band, preferredDevice, useBandValue } from '@/band'
import { HOUR_MS, addDays, formatDay, startOfDayMs, todayISO } from '@/lib/dates'
import { db } from '@/lib/db'
import { restingHrForLoad } from '@/lib/health/baselines'
import type { HealthMetric } from '@/lib/health/explain'
import { heartZones } from '@/lib/health/zones'
import { maxHeartRate } from '@/lib/nutrition/targets'
import { hasBandData, useDailyHealth, useDailyHealthBetween, useDevices, useSleepsBetween } from '@/lib/queries'
import { useProfile } from '@/lib/settings'
import type { ISODate } from '@/lib/types'
import { Button, Card, DaySwitcher, Dial, EmptyState, IconButton, Screen, Skeleton, useToast } from '@/ui'
import { AlarmRow } from './AlarmRow'
import { BandStatus } from './BandStatus'
import { dayBounds, mainSleep, nightOf, recoveryBreakdown } from './logic'
import { ExplainSheet } from './parts'
import { HeartSection, Hero, RecoverySection, SleepSection, TrendsSection } from './sections'
import './recover.css'

/** Days of summaries the baselines are folded over; the same reach the health store uses. */
const HISTORY_DAYS = 120
/** Simulated history to load for "See it with a simulated band": enough nights for a first recovery score. */
const DEMO_HISTORY_SECONDS = 5 * 86_400

/** True once the band has left anything on this device, minute rows included (hasBandData); undefined while that is being read. */
function useHasBandData(): boolean | undefined {
  return useLiveQuery(hasBandData, [])
}

function Loading() {
  return (
    <>
      <Card>
        <Skeleton height={124} />
      </Card>
      <Card>
        <Skeleton height={190} />
      </Card>
      <Card>
        <Skeleton height={260} />
      </Card>
    </>
  )
}

/**
 * The tab in the iPhone Home Screen app, or another iPhone browser, with nothing from a band: the
 * band syncs only in Safari, which keeps its data apart, so the night and the alarm are there.
 * Says so up front instead of offering a connect button that cannot work here.
 */
function InSafari({ homeScreen }: { homeScreen: boolean }) {
  const address = `${window.location.origin}${window.location.pathname}#/recover`
  return (
    <Card>
      <div className="dials" aria-hidden="true">
        <Dial label="Recovery" value={null} />
        <Dial label="Strain" value={null} />
        <Dial label="Sleep" value={null} />
      </div>
      <EmptyState
        title="Your sleep and band alarm are in Safari"
        action={
          <div className="recover-welcome__actions">
            {/* The x-safari- form of an address makes iOS hand it to Safari. */}
            <a className="btn btn--ember btn--block" href={`x-safari-${address}`}>
              <Compass size={18} strokeWidth={2.2} aria-hidden="true" />
              Open Ember in Safari
            </a>
            <Button variant="ghost" block onClick={() => navigate('/recover/band')}>
              How to keep one Ember
            </Button>
          </div>
        }
      >
        {homeScreen
          ? "On an iPhone the Home Screen app can't use Bluetooth, and it keeps its own data, apart from Safari. Your band syncs in Ember in Safari, so your sleep, sleep stages and band alarm are there."
          : "On an iPhone only Safari can reach the band, and each browser keeps its own data. Your band syncs in Ember in Safari, so your sleep, sleep stages and band alarm are there."}
      </EmptyState>
    </Card>
  )
}

/** What the tab is for, before any band has been here. */
function Welcome() {
  const hint = useBandValue((s) => s.supportHint)
  if (hint === 'ios-home-screen' || hint === 'ios-other-browser') return <InSafari homeScreen={hint === 'ios-home-screen'} />
  return <ConnectWelcome />
}

function ConnectWelcome() {
  const state = useBandValue((s) => s.state)
  const sync = useBandValue((s) => s.sync)
  const toast = useToast()
  const [starting, setStarting] = useState(false)
  const working = starting || sync.running || state === 'connecting' || state === 'handshaking'

  const trySimulator = async () => {
    setStarting(true)
    try {
      await band.actions.connectSimulator({ historySeconds: DEMO_HISTORY_SECONDS, recordsPerBatch: 600 })
      const snapshot = band.getSnapshot()
      if (snapshot.state !== 'ready') {
        toast(snapshot.error ?? 'The simulated band did not start. Try again.', { kind: 'error' })
        return
      }
      await band.actions.syncNow()
      // With a real band's data on this device the simulator is shown but not stored; say so instead of showing nothing.
      const notice = band.getSnapshot().notice
      if (notice) toast(notice, { duration: 8000 })
    } finally {
      setStarting(false)
    }
  }

  return (
    <>
      <Card>
        <div className="dials" aria-hidden="true">
          <Dial label="Recovery" value={null} />
          <Dial label="Strain" value={null} />
          <Dial label="Sleep" value={null} />
        </div>
        <EmptyState
          title="Your band's numbers appear here"
          action={
            <div className="recover-welcome__actions">
              <Button variant="ember" block icon={<Watch size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => navigate('/recover/band')}>
                Connect your band
              </Button>
              <Button variant="ghost" block loading={working} onClick={() => void trySimulator()}>
                {working ? 'Loading sample data' : 'See it with a simulated band'}
              </Button>
            </div>
          }
        >
          Sleep, resting heart rate, heart-rate variability, strain and recovery, worked out on this device from what your own band records.
        </EmptyState>
      </Card>
      <AlarmRow />
    </>
  )
}

function Day({ date, today, onInfo, onDate }: { date: ISODate; today: ISODate; onInfo: (metric: HealthMetric) => void; onDate: (date: ISODate) => void }) {
  const profile = useProfile()
  const health = useDailyHealth(date)
  const history = useDailyHealthBetween(addDays(date, -HISTORY_DAYS), date)
  const sleeps = useSleepsBetween(date, date)
  // The night starts the evening before, so the minute rows are read from noon of the previous day.
  const from = startOfDayMs(date) - 12 * HOUR_MS
  const to = dayBounds(date).to
  // A live query keeps its last answer while the next one loads, so after a change of day the rows
  // would still be the other day's for a moment, and the night would read as having no record.
  // The answer carries its range, and an answer for another range counts as still loading.
  const read = useLiveQuery(async () => ({ from, to, rows: await db.hrMinutes.where('t').between(from, to, true, false).toArray() }), [from, to])
  const minutes = read && read.from === from && read.to === to ? read.rows : undefined

  const breakdown = useMemo(() => (health === undefined || history === undefined ? undefined : recoveryBreakdown(health, history, date)), [health, history, date])

  if (profile === undefined || health === undefined || history === undefined || sleeps === undefined || minutes === undefined || breakdown === undefined) return <Loading />

  const isToday = date === today
  const session = mainSleep(sleeps)
  const naps = sleeps.filter((s) => s.isNap)
  const dayStart = startOfDayMs(date)
  const hasMinutes = minutes.some((m) => m.t >= dayStart && m.n > 0)
  const nothing = health === null && sleeps.length === 0 && !hasMinutes

  // Zones need a maximum and a resting heart rate; the same two the health store uses for strain.
  const maxHr = profile ? maxHeartRate(profile, dayStart) : 180
  const restingHr = restingHrForLoad(history.map(nightOf), date)
  const zones = heartZones(maxHr, restingHr)

  return (
    <>
      <Hero health={health} breakdown={breakdown} isToday={isToday} onInfo={onInfo} />
      {nothing ? (
        <Card>
          <p className="t-muted">
            {isToday
              ? 'Nothing from the band for today yet. Connect and sync to bring it in.'
              : `The band left no data for ${formatDay(date, today).toLowerCase()}. It may have been off your wrist or not synced in time.`}
          </p>
        </Card>
      ) : (
        <>
          <SleepSection session={session} naps={naps} minutes={minutes} isToday={isToday} onInfo={onInfo} onPrevious={() => onDate(addDays(date, -1))} />
          {isToday ? <AlarmRow /> : null}
          <HeartSection date={date} health={health} minutes={minutes} zones={zones} maxHr={maxHr} restingHr={restingHr} onInfo={onInfo} />
        </>
      )}
      {nothing && isToday ? <AlarmRow /> : null}
      <TrendsSection history={history} date={date} onInfo={onInfo} />
      {health?.sleepMin !== undefined ? <RecoverySection health={health} breakdown={breakdown} onInfo={onInfo} /> : null}
      <p className="t-small t-faint recover-note">These numbers are estimates for training guidance, not medical measurements.</p>
    </>
  )
}

/** The Recover tab: sleep, heart rate, strain and recovery from the person's own band, one day at a time. */
export function RecoverScreen(_props: Record<string, never>) {
  const today = todayISO()
  const route = useRoute()
  const [date, setDate] = useState<ISODate>(today)
  const [info, setInfo] = useState<HealthMetric | null>(null)
  const hasData = useHasBandData()
  const devices = useDevices()

  // Development only: #/recover?fixture=NAME drives the simulated band into a state worth looking at.
  const fixture = import.meta.env.DEV ? route.query.get('fixture') : null
  useEffect(() => {
    if (!import.meta.env.DEV || !fixture) return
    void import('./fixtures').then((m) => m.runBandFixture(fixture))
  }, [fixture])

  const ready = hasData !== undefined && devices !== undefined
  return (
    <Screen
      title="Recover"
      actions={
        <>
          <IconButton label="Band alarm" onClick={() => navigate('/recover/band?show=alarm')}>
            <AlarmClock size={24} strokeWidth={2} aria-hidden="true" />
          </IconButton>
          <IconButton label="Band" onClick={() => navigate('/recover/band')}>
            <Watch size={24} strokeWidth={2} aria-hidden="true" />
          </IconButton>
        </>
      }
      subheader={hasData ? <DaySwitcher date={date} onChange={setDate} max={today} /> : undefined}
    >
      {!ready ? (
        <Loading />
      ) : (
        <>
          <BandStatus known={preferredDevice(devices) ?? undefined} />
          {hasData ? <Day date={date} today={today} onInfo={setInfo} onDate={setDate} /> : <Welcome />}
        </>
      )}
      <ExplainSheet metric={info} onClose={() => setInfo(null)} />
    </Screen>
  )
}
