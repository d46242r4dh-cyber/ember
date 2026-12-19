import { navigate } from '@/app/router'
import { useCapture } from '@/app/capture'
import { diffDays, todayISO } from '@/lib/dates'
import { useCoach } from '@/lib/nutrition/coach'
import type { Insight, InsightActionKind } from '@/lib/nutrition/insights'
import { useKv } from '@/lib/settings'
import type { ISODate } from '@/lib/types'
import { Banner, Button, type BannerKind } from '@/ui'

/** Shared with the Progress tab, so an insight hidden there stays hidden here. */
const HIDDEN_KEY = 'progress:hiddenInsights'
const HIDE_DAYS = 14
const NOTHING_HIDDEN: Record<string, ISODate> = {}

/** Said elsewhere on this screen already. */
const NOT_ON_TODAY = new Set(['connect-band'])

const KIND: Record<Insight['tone'], BannerKind> = { good: 'good', info: 'info', warn: 'warn' }

/** The one thing most worth knowing today, from the same coach that fills the Progress tab. */
export function CoachNote() {
  const coach = useCoach(8)
  const hidden = useKv<Record<string, ISODate>>(HIDDEN_KEY, NOTHING_HIDDEN)
  const { open } = useCapture()
  if (!coach || !hidden) return null

  const today = todayISO()
  const isHidden = (id: string) => {
    const on = hidden[id]
    if (!on) return false
    const age = diffDays(on, today)
    return age >= 0 && age < HIDE_DAYS
  }
  const insight = coach.insights.find((item) => !NOT_ON_TODAY.has(item.id) && (item.tone === 'warn' || !isHidden(item.id)))
  if (!insight) return null

  const run = (kind: InsightActionKind) => {
    switch (kind) {
      case 'log-meal':
        return open({ kind: 'meal', mode: 'photo' })
      case 'log-weight':
        return open({ kind: 'weight' })
      case 'start-workout':
        return navigate('/train')
      case 'open-targets':
        return navigate('/settings/goal')
      case 'connect-band':
        return navigate('/recover/band')
      case 'open-recover':
        return navigate('/recover')
      case 'open-progress':
        return navigate('/progress')
    }
  }
  const action = insight.action

  return (
    <Banner
      kind={KIND[insight.tone]}
      title={insight.title}
      actions={
        action ? (
          <Button size="sm" onClick={() => run(action.kind)}>
            {action.label}
          </Button>
        ) : undefined
      }
    >
      {insight.body}
    </Banner>
  )
}
