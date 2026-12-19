import { Watch } from 'lucide-react'
import { navigate } from '@/app/router'
import { band, useBandValue } from '@/band'
import type { BandDevice } from '@/lib/types'
import { formatNumber } from '@/lib/units'
import { Button, Card, Meter, useToast } from '@/ui'
import { bandStatusLine, formatAgo, formatEta, syncHeadline, syncProgressLine, syncSummary } from './logic'
import { useNow } from './parts'

/**
 * The line at the top of the Recover tab once a band is known: when it last
 * synced, with "Sync now" while connected or "Connect" when not, and the
 * download's progress while one runs. While Ember reconnects by itself, or
 * another Ember tab has the band, the line says so and offers no button.
 */
export function BandStatus({ known }: { known: BandDevice | undefined }) {
  const state = useBandValue((s) => s.state)
  const mode = useBandValue((s) => s.mode)
  const sync = useBandValue((s) => s.sync)
  const current = useBandValue((s) => s.device)
  const reconnecting = useBandValue((s) => s.auto.running)
  const otherTab = useBandValue((s) => s.owner === 'other-tab' && s.supported)
  const now = useNow()
  const toast = useToast()
  const device = current ?? known
  if (!device) return null

  const connected = state === 'ready' || state === 'syncing'
  const busy = state === 'requesting' || state === 'connecting' || state === 'handshaking'
  const lastSync = device.lastSyncAt
  const ago = formatAgo(lastSync, now)

  const syncNow = async () => {
    await band.actions.syncNow()
    const summary = syncSummary(band.getSnapshot().sync, { connected: true })
    if (!summary) return
    if (summary.tone === 'warn') toast('The download did not finish. Open the band screen to see why.', { kind: 'error', action: { label: 'Open', onClick: () => navigate('/recover/band') } })
    else toast(summary.title)
  }

  if (sync.running) {
    const waiting = sync.wait !== null
    const fraction = waiting ? undefined : sync.remaining?.fraction
    const eta = waiting ? '' : formatEta(sync.remaining?.seconds)
    const headline = syncHeadline(sync)
    return (
      <Card>
        <div className="stack stack--tight">
          <div className="split">
            <span className="recover-band__name grow">{headline === 'Downloading' ? 'Downloading history' : headline}</span>
            <span className="t-small t-muted t-num">{fraction !== undefined ? `${formatNumber(fraction * 100)} %` : ''}</span>
          </div>
          <Meter label="History downloaded" value={fraction ?? 0} target={1} color="var(--ember)" valueText={waiting ? 'Waiting' : fraction !== undefined ? `${Math.round(fraction * 100)} percent` : 'Starting'} />
          <span className="t-small t-muted t-num">{[syncProgressLine(sync), eta].filter(Boolean).join(', ')}</span>
        </div>
      </Card>
    )
  }

  const line = bandStatusLine({ state, reconnecting, otherTab, ago })

  return (
    <Card>
      <div className="split">
        <button type="button" className="recover-band grow" onClick={() => navigate('/recover/band')} aria-label={`${device.name}. ${line}. Open the band screen`}>
          <span className="recover-band__icon">
            <Watch size={20} strokeWidth={2.1} aria-hidden="true" />
          </span>
          <span className="grow">
            <span className="recover-band__name">{device.name}</span>
            <span className="recover-band__line t-num">{line}</span>
          </span>
        </button>
        {connected && mode === 'full' ? (
          <Button size="sm" variant="primary" className="recover-tap" onClick={() => void syncNow()}>
            Sync now
          </Button>
        ) : !connected && !reconnecting && !otherTab ? (
          <Button size="sm" className="recover-tap" loading={busy} onClick={() => navigate('/recover/band')}>
            Connect
          </Button>
        ) : null}
      </div>
    </Card>
  )
}
