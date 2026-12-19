import { useBandValue } from '@/band'
import { Section, Tag } from '@/ui'
import { bandCheckView } from './logic'
import { useNow } from './parts'

/**
 * The band check: what Ember learned about the band when it connected (software, battery, clock,
 * whether it answers, recording, what waits to be downloaded, live heart rate, the last
 * download), in plain words, with one line on what it means when something is wrong. No command
 * is sent for it. Kept after the connection ends, labelled as from the last connection.
 */
export function BandCheckCard({ connected }: { connected: boolean }) {
  const check = useBandValue((s) => s.check)
  const lastDownload = useBandValue((s) => s.device?.lastDownload ?? null)
  const lastSyncAt = useBandValue((s) => s.device?.lastSyncAt ?? null)
  const now = useNow(30_000)
  if (!check) return null
  const view = bandCheckView(check, { now, connected, lastDownload, lastSyncAt })
  const tag = view.running ? <Tag>Checking</Tag> : view.warnings > 0 ? <Tag tone="warn">{view.warnings === 1 ? '1 thing to look at' : `${view.warnings} things to look at`}</Tag> : null
  return (
    <Section title="Band check" action={tag}>
      <div className="stack stack--tight">
        <p className="t-small t-muted">{view.heading}</p>
        <div className="rows recover-device recover-check">
          {view.rows.map((row) => (
            <div key={row.key} className="recover-check__item">
              <div className="row row--flush">
                <span className="row__label">{row.label}</span>
                <span className={`row__value recover-check__value--${row.status}`}>{row.value}</span>
              </div>
              {row.meaning ? <p className="t-small recover-check__meaning">{row.meaning}</p> : null}
            </div>
          ))}
        </div>
      </div>
    </Section>
  )
}
