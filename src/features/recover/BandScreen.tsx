import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { BatteryCharging, Bluetooth, ChevronDown, ChevronUp, Compass, Copy, ExternalLink, RotateCw, Share2, Smartphone } from 'lucide-react'
import { goBack, navigate, useRoute } from '@/app/router'
import { band, bandLog, supportMessage, useBandValue, type BandState, type SupportHint } from '@/band'
import { addDays, todayISO } from '@/lib/dates'
import { restingHrForLoad } from '@/lib/health/baselines'
import { heartZones, zoneOf } from '@/lib/health/zones'
import { maxHeartRate } from '@/lib/nutrition/targets'
import { useDailyHealthBetween } from '@/lib/queries'
import { useProfile } from '@/lib/settings'
import type { BandDevice } from '@/lib/types'
import { formatNumber } from '@/lib/units'
import { Banner, Button, Card, Figure, ListRow, Meter, Row, Rows, Screen, Section, SettingRow, Spinner, Tag, useConfirm, useToast } from '@/ui'
import { formatAgo, formatEta, generationLabel, liveLine, nightOf, supportOverride, syncProgressLine, syncSummary } from './logic'
import { useElementWidth, useNow } from './parts'
import './recover.css'

const actions = band.actions

/** The slow-changing parts of the band's state; live heart rate is read where it is drawn. */
function useBandSlow() {
  return {
    supportHint: useBandValue((s) => s.supportHint),
    state: useBandValue((s) => s.state),
    error: useBandValue((s) => s.error),
    device: useBandValue((s) => s.device),
    battery: useBandValue((s) => s.battery),
    sync: useBandValue((s) => s.sync),
    mode: useBandValue((s) => s.mode),
    notice: useBandValue((s) => s.notice),
  }
}

/** The address that opens this screen, for pasting into another browser. */
function screenAddress(): string {
  return `${window.location.origin}${window.location.pathname}#/recover/band`
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className="recover-steps">{children}</ol>
}

function Step({ mark, children }: { mark: ReactNode; children: ReactNode }) {
  return (
    <li>
      <span className="recover-steps__mark" aria-hidden={typeof mark === 'number' ? undefined : true}>
        {mark}
      </span>
      <div className="recover-steps__body">{children}</div>
    </li>
  )
}

// ---------------------------------------------------------------- the truth about the browser

/** Where the free Safari extension that gives an iPhone its Bluetooth is installed from. */
const EXTENSION_SETUP = 'https://beacio.com/setup'

function Unsupported({ hint }: { hint: SupportHint }) {
  const toast = useToast()
  const address = screenAddress()
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address)
      toast('Address copied')
    } catch {
      toast('Could not copy. Press and hold the address to copy it.', { kind: 'error' })
    }
  }

  if (hint === 'ios-needs-extension') {
    return (
      <>
        <Banner kind="warn" title="Safari needs a free extension to reach your band">
          Safari on an iPhone or iPad has no Bluetooth of its own. A free Safari extension called beacio adds it. Setting it up takes a couple of minutes, once.
        </Banner>
        <Section title="Set it up">
          <div className="stack">
            <Steps>
              <Step mark={1}>
                <span>Install beacio.</span>
                <small>Free on the App Store, for iOS 18 or later. Its setup page has the link.</small>
                <div>
                  <a className="btn btn--sm" href={EXTENSION_SETUP} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={16} strokeWidth={2.2} aria-hidden="true" />
                    Open the setup page
                  </a>
                </div>
              </Step>
              <Step mark={2}>
                <span>Allow it in Safari.</span>
                <small>In the Settings app: Apps, Safari, Extensions, beacio. Turn on Allow Extension, and under Permissions set Other Websites to Allow.</small>
              </Step>
              <Step mark={3}>
                <span>Come back to this page and reload it.</span>
                <small>Use a normal tab: Safari switches extensions off in Private Browsing.</small>
                <div>
                  <Button size="sm" icon={<RotateCw size={16} strokeWidth={2.2} aria-hidden="true" />} onClick={() => window.location.reload()}>
                    Reload this page
                  </Button>
                </div>
              </Step>
            </Steps>
            <p className="t-small t-muted">
              If Connect then says Bluetooth is not switched on for this site: tap the page menu button in Safari's address bar, choose beacio, then Enable Web Bluetooth.
            </p>
            <p className="t-small t-muted">
              On an older iPhone, the free Bluefy browser has Bluetooth built in. It keeps its own data, so you would move yours there with a backup: Settings, Data.
            </p>
          </div>
        </Section>
      </>
    )
  }

  if (hint === 'ios-home-screen' || hint === 'ios-other-browser') {
    const homeScreen = hint === 'ios-home-screen'
    return (
      <>
        <Banner kind="warn" title="Open Ember in Safari to reach your band">
          {homeScreen
            ? 'The band needs a Safari extension, and iOS loads no extensions in an app opened from the Home Screen.'
            : 'The band needs a Safari extension, and on an iPhone or iPad only Safari itself can load one.'}
        </Banner>
        <Section title="What to do">
          <div className="stack">
            <Steps>
              <Step mark={1}>
                <span>Open this screen in Safari.</span>
                <span className="recover-address">{address}</span>
                <div className="recover-links">
                  {/* The x-safari- form of an address makes iOS hand it to Safari. */}
                  <a className="btn btn--sm" href={`x-safari-${address}`}>
                    <Compass size={16} strokeWidth={2.2} aria-hidden="true" />
                    Open in Safari
                  </a>
                  <Button size="sm" variant="ghost" icon={<Copy size={16} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void copy()}>
                    Copy this address
                  </Button>
                </div>
              </Step>
              <Step mark={2}>
                <span>Follow the steps this screen shows there.</span>
                <small>Safari needs a free extension, set up once.</small>
              </Step>
            </Steps>
            <p className="t-small t-muted">
              {homeScreen
                ? 'This Home Screen app and Safari keep separate data on an iPhone. If you have logged anything here, make a backup first and restore it in Safari, then use Ember in Safari from then on. To keep an icon that opens in Safari, add Ember to the Home Screen from Safari with Open as Web App switched off (iOS 26).'
                : 'Each browser keeps its own data. If you have logged anything here, make a backup first and restore it in Safari.'}
            </p>
            <div>
              <Button size="sm" variant="ghost" onClick={() => navigate('/settings/data')}>
                Open Settings, Data
              </Button>
            </div>
          </div>
        </Section>
      </>
    )
  }

  return (
    <Banner kind="warn" title={hint === 'insecure-context' ? 'Bluetooth needs a secure address' : 'This browser cannot reach your band'}>
      {supportMessage(hint)}
    </Banner>
  )
}

// ---------------------------------------------------------------- before connecting

function Checklist() {
  return (
    <Section title="Before you connect">
      <Steps>
        <Step mark={<BatteryCharging size={16} strokeWidth={2.2} />}>
          <span>The band is charged and within arm's reach.</span>
        </Step>
        <Step mark={<Smartphone size={16} strokeWidth={2.2} />}>
          <span>The official WHOOP app is closed.</span>
          <small>Swipe it away in the app switcher. While it runs, even in the background, it holds the band's connection.</small>
        </Step>
        <Step mark={<Bluetooth size={16} strokeWidth={2.2} />}>
          <span>Bluetooth is on.</span>
        </Step>
      </Steps>
    </Section>
  )
}

const BUSY_TEXT: Partial<Record<BandState, { title: string; detail: string }>> = {
  requesting: { title: 'Choose your band in the list', detail: 'The browser is showing nearby devices. If your band is missing, close the official WHOOP app and hold the band close.' },
  connecting: { title: 'Opening the connection', detail: 'This can take up to 20 seconds. Keep the band close.' },
  handshaking: { title: 'Greeting the band', detail: 'A few seconds, sometimes up to 20 when the band is slow to answer.' },
}

function Busy({ state }: { state: BandState }) {
  const text = BUSY_TEXT[state]
  if (!text) return null
  return (
    <Card>
      <div className="stack">
        <div className="recover-busy" role="status">
          <span className="recover-busy__spin">
            <Spinner label="Connecting" />
          </span>
          <div className="grow">
            <div className="t-h3">{text.title}</div>
            <p className="t-small t-muted">{text.detail}</p>
          </div>
        </div>
        <Button block onClick={() => void actions.disconnect()}>
          Cancel
        </Button>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- the band itself

function DeviceCard({ device, battery, connected, partly, mode, now }: { device: BandDevice; battery: number | null; connected: boolean; partly: boolean; mode: string | null; now: number }) {
  const pct = battery ?? (connected ? undefined : device.batteryPct)
  const ago = formatAgo(device.lastSyncAt, now)
  return (
    <Section title="Your band" action={connected ? <Tag tone="good">Connected</Tag> : partly ? <Tag tone="warn">Not ready</Tag> : <Tag>Not connected</Tag>}>
      <Rows>
        <Row label="Name" value={device.name} />
        <Row label="Model" value={generationLabel(device.generation)} />
        {connected || device.firmware ? <Row label="Firmware" value={device.firmware ?? 'Reading'} /> : null}
        {connected || pct !== undefined ? <Row label={connected ? 'Battery' : 'Battery when last seen'} value={pct === undefined ? 'Reading' : `${formatNumber(pct)} %`} /> : null}
        <Row label="Last sync" value={ago ? ago.replace(/^./, (c) => c.toUpperCase()) : 'Not yet'} />
        {mode === 'heart-rate' ? <Row label="Connection" value="Live heart rate only" /> : null}
        {mode === 'listen' ? <Row label="Connection" value="Listen-only" /> : null}
      </Rows>
    </Section>
  )
}

function LiveCard() {
  const live = useBandValue((s) => s.live)
  const series = useBandValue((s) => s.liveSeries)
  const profile = useProfile()
  const today = todayISO()
  const recent = useDailyHealthBetween(addDays(today, -30), today)
  const [ref, width] = useElementWidth<HTMLDivElement>()
  const now = useNow(1000)

  const hr = live && live.hr > 0 && now - live.at < 10_000 ? live.hr : undefined
  let note = 'Waiting for a reading. The band needs to sit snugly on your wrist.'
  if (hr !== undefined) {
    note = 'Updates about once a second.'
    if (profile && recent) {
      const maxHr = maxHeartRate(profile, now)
      const resting = restingHrForLoad(recent.map(nightOf), today)
      const zone = zoneOf(hr, maxHr, resting)
      const named = heartZones(maxHr, resting)[zone - 1]
      note = named ? `Zone ${zone}, ${named.name.toLowerCase()}` : 'Below zone 1'
    }
  }
  const line = liveLine(series, now, width, 56)
  return (
    <Card>
      <div className="recover-live">
        <Figure label="Heart rate, live" value={hr === undefined ? '–' : formatNumber(hr)} unit="bpm" note={note} />
        <div ref={ref} className="recover-live__line">
          {line.path ? (
            <svg width={width} height={56} viewBox={`0 0 ${width} 56`} aria-hidden="true" focusable="false">
              <path className="recover-live__path" d={line.path} />
              {line.end ? <circle className="recover-live__dot" cx={line.end.x} cy={line.end.y} r={3.5} /> : null}
            </svg>
          ) : null}
        </div>
      </div>
    </Card>
  )
}

function SyncCard({ mode, state, sync }: { mode: string | null; state: BandState; sync: ReturnType<typeof useBandSlow>['sync'] }) {
  if (mode !== 'full') {
    return (
      <Section title="History">
        <p className="t-muted">
          {mode === 'heart-rate'
            ? 'This device sends live heart rate only. It has no stored history to download.'
            : 'Listen-only mode asks the band for nothing, so history is not downloaded. Reconnect normally to sync.'}
        </p>
      </Section>
    )
  }
  if (sync.running || state === 'syncing') {
    const fraction = sync.remaining?.fraction
    const eta = formatEta(sync.remaining?.seconds)
    return (
      <Section title="History">
        <div className="stack">
          <div className="stack stack--tight">
            <div className="split">
              <span className="t-h3 grow">Downloading</span>
              <span className="t-muted t-num">{fraction !== undefined ? `${formatNumber(fraction * 100)} %` : ''}</span>
            </div>
            <Meter label="History downloaded" value={fraction ?? 0} target={1} color="var(--ember)" tall valueText={fraction !== undefined ? `${Math.round(fraction * 100)} percent` : 'Starting'} />
            <p className="t-small t-muted t-num">{[syncProgressLine(sync), eta].filter(Boolean).join(', ')}</p>
          </div>
          <p className="t-small t-faint">Keep the band close and this screen open. Everything received is saved as it arrives.</p>
          <Button block onClick={() => void actions.cancelSync()}>
            Stop
          </Button>
        </div>
      </Section>
    )
  }
  const summary = syncSummary(sync)
  return (
    <Section title="History">
      <div className="stack">
        {summary ? (
          <Banner kind={summary.tone === 'warn' ? 'warn' : summary.tone === 'good' ? 'good' : 'info'} title={summary.title}>
            {summary.detail}
          </Banner>
        ) : (
          <p className="t-muted">Download what the band recorded since the last sync. Sleep, strain and recovery are worked out from it.</p>
        )}
        <Button variant="primary" block onClick={() => void actions.syncNow()}>
          {summary && !sync.message.startsWith('Trial download') ? 'Sync again' : 'Sync history'}
        </Button>
        <div className="stack stack--tight">
          <Button block onClick={() => void actions.syncNow({ dryRun: true })}>
            Trial download
          </Button>
          <p className="t-small t-faint">
            A safe first test with a band Ember has not read before: it receives one batch and saves it without confirming it to the band, so the band still holds everything.
          </p>
        </div>
      </div>
    </Section>
  )
}

// ---------------------------------------------------------------- when something fails

async function shareLog(toast: ReturnType<typeof useToast>): Promise<void> {
  const text = actions.exportLog()
  const cancelled = (error: unknown) => error instanceof DOMException && error.name === 'AbortError'
  try {
    if (typeof navigator.share === 'function') {
      const file = typeof File === 'function' ? new File([text], 'ember-band-log.txt', { type: 'text/plain' }) : null
      if (file && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        await navigator.share({ title: 'Ember band diagnostic log', files: [file] })
        return
      }
      await navigator.share({ title: 'Ember band diagnostic log', text })
      return
    }
  } catch (error) {
    // Closing the share sheet is not a failure; anything else falls through to the clipboard.
    if (cancelled(error)) return
  }
  try {
    await navigator.clipboard.writeText(text)
    toast('Log copied. Paste it into a message to share it.')
  } catch {
    toast('The log could not be shared or copied from this browser.', { kind: 'error' })
  }
}

function ShareLog() {
  const toast = useToast()
  return (
    <div className="stack stack--tight">
      <Button block icon={<Share2 size={18} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void shareLog(toast)}>
        Share diagnostic log
      </Button>
      <p className="t-small t-faint">
        The log holds what the band sent and what Ember did, plus the band's name, which contains its serial number. It holds no heart-rate history and nothing from your profile.
      </p>
    </div>
  )
}

function Trouble({ state, error }: { state: BandState; error: string }) {
  const title = state === 'error' ? 'The band did not finish connecting' : state === 'disconnected' ? 'The connection was lost' : 'Not connected'
  return (
    <>
      <Banner kind={state === 'error' ? 'critical' : 'warn'} title={title}>
        {error}
      </Banner>
      <Section title="What to try, in order">
        <div className="stack">
          <Steps>
            <Step mark={1}>
              <span>Close the official WHOOP app.</span>
              <small>Swipe it away in the app switcher; it holds the band even in the background.</small>
            </Step>
            <Step mark={2}>
              <span>Switch Bluetooth off and on again.</span>
            </Step>
            <Step mark={3}>
              <span>Forget the band in this device's Bluetooth settings.</span>
              <small>Choose the band in the list, then "Forget this device", and connect again from here.</small>
            </Step>
            <Step mark={4}>
              <span>Put the band on its charger for a minute.</span>
            </Step>
            <Step mark={5}>
              <span>Move closer, away from other Bluetooth devices.</span>
            </Step>
          </Steps>
          <ShareLog />
        </div>
      </Section>
    </>
  )
}

// ---------------------------------------------------------------- advanced

const logTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
/** Long sentences are cut on screen so the latest lines stay scannable; the shared log has them in full. */
const LOG_LINE_MAX = 160

function useLogLines(count: number): string[] {
  const entries = useSyncExternalStore(
    (listener) => bandLog.subscribe(listener),
    () => bandLog.entries(),
    () => bandLog.entries(),
  )
  const lines: string[] = []
  for (let i = entries.length - 1; i >= 0 && lines.length < count; i--) {
    const e = entries[i]
    if (!e) continue
    const dir = e.dir === 'tx' ? 'TX' : e.dir === 'rx' ? 'RX' : e.dir === 'state' ? 'STATE' : 'NOTE'
    const text = e.text.length > LOG_LINE_MAX ? `${e.text.slice(0, LOG_LINE_MAX)}…` : e.text
    lines.push(`${logTime.format(e.t)} ${dir} ${text}`)
  }
  return lines
}

function LogView() {
  const lines = useLogLines(40)
  return (
    <div className="stack stack--tight">
      <div className="t-label">Diagnostics log, newest first</div>
      <pre className="recover-log" tabIndex={0} aria-label="Diagnostics log">
        {lines.length > 0 ? lines.join('\n') : 'Nothing logged yet. Lines appear here as soon as a band is contacted.'}
      </pre>
    </div>
  )
}

function Advanced({ supported, state, device, showShare }: { supported: boolean; state: BandState; device: BandDevice | null; showShare: boolean }) {
  const [open, setOpen] = useState(false)
  const [reprocessing, setReprocessing] = useState(false)
  const toast = useToast()
  const confirm = useConfirm()
  const linkBusy = state !== 'idle' && state !== 'disconnected'

  const reprocess = async () => {
    setReprocessing(true)
    try {
      const result = await actions.reprocess()
      toast(
        result.chunks === 0
          ? 'There is no stored band data to re-process.'
          : `Re-processed ${formatNumber(result.records)} records. ${result.days.length === 1 ? '1 day was' : `${formatNumber(result.days.length)} days were`} recalculated.`,
      )
    } catch {
      toast('Re-processing stopped with an error. Nothing was removed; try again.', { kind: 'error' })
    } finally {
      setReprocessing(false)
    }
  }

  const forget = async () => {
    if (!device) return
    const simulated = device.generation === 'sim'
    const ok = await confirm({
      title: `Forget ${device.name}?`,
      body: simulated
        ? 'The simulated band and the sample heart-rate data it produced are removed from this device.'
        : 'The band and the raw data kept for troubleshooting are removed from this device. Your heart-rate history, sleep and recovery stay. This cannot be undone here; you can connect the band again at any time.',
      confirmLabel: 'Forget band',
      danger: true,
    })
    if (!ok) return
    await actions.forget()
    toast(`${device.name} was forgotten.`)
  }

  return (
    <Section variant="list">
      <Rows>
        <ListRow
          title="Advanced"
          subtitle="Listen-only, log, stored data"
          aria-expanded={open}
          end={open ? <ChevronUp size={20} strokeWidth={2.2} aria-hidden="true" /> : <ChevronDown size={20} strokeWidth={2.2} aria-hidden="true" />}
          onClick={() => setOpen((v) => !v)}
        />
      </Rows>
      {open ? (
        <div className="recover-advanced">
          <SettingRow
            title="Listen-only mode"
            description={
              !supported
                ? 'Connects and records what the band sends without asking it for anything. Needs a browser with Bluetooth.'
                : linkBusy
                  ? 'Connects and records what the band sends without asking it for anything. Disconnect first to start it.'
                  : 'Connects and records what the band sends without asking it for anything. For a band that will not connect normally.'
            }
          >
            <Button size="sm" disabled={!supported || linkBusy} onClick={() => void actions.listenOnly()}>
              Listen
            </Button>
          </SettingRow>
          <SettingRow title="Re-process stored data" description="Decodes the saved band data again and recalculates sleep, strain and recovery. Useful after an app update.">
            <Button size="sm" loading={reprocessing} onClick={() => void reprocess()}>
              Re-process
            </Button>
          </SettingRow>
          <div className="recover-advanced__block">
            <LogView />
            {showShare ? <ShareLog /> : null}
          </div>
          <div className="recover-advanced__block recover-actions">
            {linkBusy && state !== 'error' ? (
              <Button block onClick={() => void actions.disconnect()}>
                Disconnect
              </Button>
            ) : null}
            {device ? (
              <Button block variant="danger" onClick={() => void forget()}>
                Forget this band
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </Section>
  )
}

// ---------------------------------------------------------------- the screen

/** Connecting and managing the band: what this browser can do, the connection, live heart rate, history download and troubleshooting. */
export function BandScreen(_props: Record<string, never>) {
  const route = useRoute()
  const b = useBandSlow()
  const now = useNow()
  // After a failed handshake the band may still send its heart rate; it is shown only when it does.
  const hasReading = useBandValue((s) => s.live !== null && s.live.hr > 0)

  // Development only: ?as=ios|ok|desktop|http shows the screen as another browser would, and
  // ?fixture=NAME drives the simulated band. In a production build both are always null.
  const override = import.meta.env.DEV ? supportOverride(route.query.get('as')) : null
  const fixture = import.meta.env.DEV ? route.query.get('fixture') : null
  useEffect(() => {
    if (!import.meta.env.DEV || !fixture) return
    void import('./fixtures').then((m) => m.runBandFixture(fixture))
  }, [fixture])

  const hint = override ?? b.supportHint
  const supported = hint === 'ok'
  const { state, device, error } = b
  const connected = state === 'ready' || state === 'syncing'
  const busy = state === 'requesting' || state === 'connecting' || state === 'handshaking'
  const failed = !busy && !connected && error !== null
  const linkOpenAfterError = state === 'error'
  const simulated = device?.generation === 'sim'
  const canReconnect = device !== null && (simulated || supported)

  return (
    <Screen title="Band" onBack={() => goBack('/recover')}>
      {failed && error ? <Trouble state={state} error={error} /> : null}
      {!connected && !busy && !supported ? <Unsupported hint={hint} /> : null}
      {busy ? <Busy state={state} /> : null}

      {device && !busy ? <DeviceCard device={device} battery={b.battery} connected={connected} partly={linkOpenAfterError} mode={b.mode} now={now} /> : null}
      {b.notice ? <Banner kind="info">{b.notice}</Banner> : null}
      {connected || (linkOpenAfterError && hasReading) ? <LiveCard /> : null}
      {connected ? <SyncCard mode={b.mode} state={state} sync={b.sync} /> : null}

      {!connected && !busy ? (
        <>
          {supported && !failed ? <Checklist /> : null}
          <div className="recover-actions">
            {canReconnect ? (
              <Button variant="ember" size="lg" block onClick={() => void actions.reconnect()}>
                {simulated ? 'Reconnect the simulated band' : 'Reconnect'}
              </Button>
            ) : null}
            {supported ? (
              <Button variant={canReconnect ? 'secondary' : 'ember'} size="lg" block icon={<Bluetooth size={20} strokeWidth={2.2} aria-hidden="true" />} onClick={() => void actions.connect()}>
                {canReconnect ? 'Connect another band' : 'Connect band'}
              </Button>
            ) : null}
            {!simulated ? (
              <Button variant="ghost" block onClick={() => void actions.connectSimulator()}>
                Try with a simulated band
              </Button>
            ) : null}
            {linkOpenAfterError ? (
              <Button variant="ghost" block onClick={() => void actions.disconnect()}>
                Disconnect
              </Button>
            ) : null}
          </div>
        </>
      ) : null}

      <Advanced supported={supported} state={state} device={device} showShare={!failed} />

      <Card>
        <div className="stack stack--tight">
          <div className="t-label">What Ember does to your band</div>
          <p className="t-small t-muted">
            Ember only reads from the band. It never updates the band's firmware and never erases it. Downloaded history is confirmed to the band, which lets the band free that memory, only after it is safely stored on this device.
          </p>
        </div>
      </Card>
    </Screen>
  )
}
