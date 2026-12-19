import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, EmptyState } from '@/ui'

interface Props {
  /** What failed, as the start of a sentence: "This screen". */
  what: string
  /** Called by "Close" when given (e.g. to dismiss a sheet); otherwise the button retries. */
  onReset?: () => void
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Keeps a fault in one screen from blanking the whole app. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`${this.props.what} failed`, error, info.componentStack)
  }

  private readonly retry = () => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    const stale = /dynamically imported module|Importing a module script failed|error loading dynamically/i.test(error.message)
    return (
      <div className="screen" role="alert">
        <div className="screen__body" style={{ justifyContent: 'center' }}>
          <EmptyState title={`${this.props.what} could not open`}>
            {stale ? 'Ember was updated while it was open. Reload to get the new version.' : `Your data is safe. Try again, and reload if it keeps happening. (${error.message})`}
          </EmptyState>
          <div className="btn-row">
            <Button onClick={this.retry}>{this.props.onReset ? 'Close' : 'Try again'}</Button>
            <Button variant="primary" onClick={() => window.location.reload()}>
              Reload
            </Button>
          </div>
        </div>
      </div>
    )
  }
}
