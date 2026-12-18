import { Screen, EmptyState } from '@/ui'

export function FoodScreen(_props: { date?: string }) {
  return (
    <Screen title="Food">
      <EmptyState title="Food">This part of the app is being built.</EmptyState>
    </Screen>
  )
}
