import type { MealCaptureRequest } from '@/app/capture'
import { Sheet } from '@/ui'

export function MealFlow({ request, onClose }: { request: MealCaptureRequest; onClose: () => void }) {
  return (
    <Sheet open onClose={onClose} title="Log a meal">
      <p>Starting with: {request.mode}. This part of the app is being built.</p>
    </Sheet>
  )
}
