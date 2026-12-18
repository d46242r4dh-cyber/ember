import { Screen, EmptyState } from '@/ui'

export function ExerciseScreen(_props: { exerciseId: string }) {
  return (
    <Screen title="Exercise">
      <EmptyState title="Exercise">This part of the app is being built.</EmptyState>
    </Screen>
  )
}
