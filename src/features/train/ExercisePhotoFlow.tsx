import { Sheet } from '@/ui'

export function ExercisePhotoFlow({ onClose }: { workoutId?: string; onClose: () => void }) {
  return (
    <Sheet open onClose={onClose} title="Scan a machine">
      <p>This part of the app is being built.</p>
    </Sheet>
  )
}
