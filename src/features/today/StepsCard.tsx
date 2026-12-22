import { Footprints } from 'lucide-react'
import { useCapture } from '@/app/capture'
import { useSettings } from '@/lib/settings'
import { stepGoalOf, useSteps } from '@/lib/steps'
import type { ISODate } from '@/lib/types'
import { formatNumber } from '@/lib/units'
import { Meter, Skeleton, Tile } from '@/ui'

/** Today's steps against the goal. Tapping it opens the week, the goal and a field to type a count in. */
export function StepsCard({ today }: { today: ISODate }) {
  const { open } = useCapture()
  const settings = useSettings()
  const day = useSteps(today, today)?.[0]
  if (!settings || !day) return <Skeleton height={112} />
  const goal = stepGoalOf(settings.stepGoal)
  const steps = day.steps
  return (
    <Tile
      label="Steps"
      value={steps === null ? '–' : formatNumber(steps)}
      unit={`of ${formatNumber(goal)}`}
      note={steps === null ? 'No count yet today. Your band adds one when it downloads, or tap to type it in.' : undefined}
      icon={<Footprints size={18} aria-hidden="true" />}
      onClick={() => open({ kind: 'steps' })}
    >
      {steps === null ? null : <Meter label="Steps" value={steps} target={goal} valueText={`${formatNumber(steps)} of ${formatNumber(goal)} steps`} />}
    </Tile>
  )
}
