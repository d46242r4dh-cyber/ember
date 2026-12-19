import { useEffect, useState, type ComponentType } from 'react'
import { clearAllData, seedDemoData } from '@/lib/demo'
import { EmptyState, Screen } from '@/ui'

/**
 * Development-only gallery. Any file named `SomethingDemo.tsx` under src/ that
 * exports a component called `SomethingDemo` (or a default export) can be
 * opened at #/dev/Something, without the profile gate or the tab bar.
 * Not included in production builds.
 */
const demos: Record<string, () => Promise<Record<string, unknown>>> = import.meta.env.DEV
  ? (import.meta.glob('/src/**/*Demo.tsx') as Record<string, () => Promise<Record<string, unknown>>>)
  : {}

function demoName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/Demo\.tsx$/, '')
}

let seeding: Promise<void> | null = null

/**
 * #/dev/seed replaces everything with the sample data set, #/dev/bare leaves
 * only a profile (for empty states), #/dev/clear empties the database.
 */
function DataTask({ task }: { task: 'seed' | 'bare' | 'clear' }) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    seeding ??= clearAllData().then(() => (task === 'clear' ? undefined : seedDemoData({ profileOnly: task === 'bare' })))
    void seeding.then(() => {
      document.body.dataset.seeded = 'done'
      setDone(true)
    })
  }, [task])
  return (
    <Screen title="Sample data" bare>
      <EmptyState title={done ? 'Done' : 'Working'}>{task === 'seed' ? 'Six weeks of sample data.' : task === 'bare' ? 'A profile and nothing else.' : 'All data erased.'}</EmptyState>
    </Screen>
  )
}

export function DevScreen({ name }: { name: string | undefined }) {
  if (name === 'seed' || name === 'bare' || name === 'clear') return <DataTask task={name} />
  return <DemoScreen name={name} />
}

function DemoScreen({ name }: { name: string | undefined }) {
  const [state, setState] = useState<{ Component?: ComponentType; error?: string }>({})
  const entry = Object.entries(demos).find(([path]) => demoName(path).toLowerCase() === (name ?? '').toLowerCase())

  useEffect(() => {
    let cancelled = false
    setState({})
    if (!entry) return
    const [path, load] = entry
    load()
      .then((mod) => {
        if (cancelled) return
        const picked = (mod[`${demoName(path)}Demo`] ?? mod.default) as ComponentType | undefined
        setState(picked ? { Component: picked } : { error: `${path} has no matching export.` })
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ error: e instanceof Error ? e.message : String(e) })
      })
    return () => {
      cancelled = true
    }
  }, [entry?.[0]]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!entry) {
    return (
      <Screen title="Demos" bare>
        <EmptyState title={name ? `No demo named "${name}"` : 'Demos'}>
          {Object.keys(demos).length === 0 ? 'No *Demo.tsx files found.' : Object.keys(demos).map((p) => `#/dev/${demoName(p)}`).join('   ')}
        </EmptyState>
      </Screen>
    )
  }
  if (state.error) {
    return (
      <Screen title="Demo failed" bare>
        <EmptyState title="This demo could not load">{state.error}</EmptyState>
      </Screen>
    )
  }
  const Component = state.Component
  return Component ? <Component /> : null
}
