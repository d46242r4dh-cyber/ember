import { Screen, EmptyState } from '@/ui'

export function ProgressScreen(_props: Record<string, never>) {
  return (
    <Screen title="Progress">
      <EmptyState title="Progress">This part of the app is being built.</EmptyState>
    </Screen>
  )
}
