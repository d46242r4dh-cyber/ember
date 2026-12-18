import type { ISODate } from '@/lib/types'
import { Sheet } from '@/ui'

export function WeightSheet({ onClose }: { date?: ISODate; onClose: () => void }) {
  return (
    <Sheet open onClose={onClose} title="Log weight">
      <p>This part of the app is being built.</p>
    </Sheet>
  )
}
