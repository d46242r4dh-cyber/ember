import { Screen, EmptyState } from '@/ui'

export function WorkoutScreen(_props: { workoutId: string }) {
  return (
    <Screen title="Workout">
      <EmptyState title="Workout">This part of the app is being built.</EmptyState>
    </Screen>
  )
}
