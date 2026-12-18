import { Screen, EmptyState } from '@/ui'

export function SettingsScreen(_props: { section?: string }) {
  return (
    <Screen title="Settings">
      <EmptyState title="Settings">This part of the app is being built.</EmptyState>
    </Screen>
  )
}
