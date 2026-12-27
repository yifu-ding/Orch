import React from 'react'
import { AlertTriangle, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { isLazyChunkLoadError } from '@/app-shell/startup/lazy-with-retry'
import { isKnownDynamicImportFailure } from '@/app-shell/startup/lazy-chunk-recovery-guards'
import { reportReactErrorBoundaryCrash } from '@/diagnostics/crash-reporting/react-error-boundary-reporting'
import type { ReactErrorBoundaryReportArgs } from '../../../../shared/crash-reporting/crash-reporting'
import { getUiLanguageTag, translate } from '@/i18n/i18n'

const CHUNK_RELOAD_DEBOUNCE_STORAGE_KEY = 'orch:error-boundary-chunk-reload-at'
const CHUNK_RELOAD_DEBOUNCE_MS = 30_000

function isStaleChunkError(error: unknown): boolean {
  return isLazyChunkLoadError(error) || isKnownDynamicImportFailure(error)
}

function attemptDebouncedChunkReload(): boolean {
  if (typeof window === 'undefined') {
    return false
  }
  try {
    const raw = window.sessionStorage.getItem(CHUNK_RELOAD_DEBOUNCE_STORAGE_KEY)
    const lastAttemptAt = raw ? Number(raw) : Number.NaN
    const now = Date.now()
    if (Number.isFinite(lastAttemptAt) && now - lastAttemptAt < CHUNK_RELOAD_DEBOUNCE_MS) {
      return false
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_DEBOUNCE_STORAGE_KEY, String(now))
    window.location.reload()
    return true
  } catch {
    return false
  }
}

function reloadWindow(): void {
  if (typeof window === 'undefined') {
    return
  }
  try {
    window.location.reload()
  } catch {
    // Best-effort in browser environments where reload may be stubbed or restricted.
  }
}

type BoundaryFallbackArgs = {
  error: Error | null
  reset: () => void
}

type Props = {
  boundaryId: string
  surface: ReactErrorBoundaryReportArgs['surface'] | 'editor'
  children: React.ReactNode
  className?: string
  compact?: boolean
  reportAsCrash?: boolean
  resetKey?: string | number | boolean | null
  onReset?: () => void
  retryButtonRef?: React.Ref<HTMLButtonElement>
  title?: string
  description?: string
  fallback?: (args: BoundaryFallbackArgs) => React.ReactNode
}

type State = {
  error: Error | null
  resetKey: Props['resetKey']
}

export class RecoverableRenderErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null, resetKey: this.props.resetKey }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (props.resetKey !== state.resetKey) {
      return { error: null, resetKey: props.resetKey }
    }
    return null
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error(`[${this.props.boundaryId}] render crash contained by boundary`, error, errorInfo)
    if (isStaleChunkError(error)) {
      attemptDebouncedChunkReload()
      // Contained by this fallback; recovery breadcrumbs live on the load path.
      return
    }
    if (this.props.reportAsCrash === false) {
      return
    }
    const reportSurface: ReactErrorBoundaryReportArgs['surface'] =
      this.props.surface === 'editor' ? 'code-editor' : this.props.surface
    void reportReactErrorBoundaryCrash({
      boundaryId: this.props.boundaryId,
      surface: reportSurface,
      error,
      errorInfo
    })
  }

  handleReset = (): void => {
    this.props.onReset?.()
    this.setState({ error: null })
  }

  render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children
    }

    if (this.props.fallback) {
      return this.props.fallback({ error: this.state.error, reset: this.handleReset })
    }

    const staleChunk = isStaleChunkError(this.state.error)
    const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')

    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground',
          this.props.compact ? 'min-h-9 py-2' : 'h-full min-h-0 py-8',
          this.props.className
        )}
        role="alert"
      >
        <div className="flex size-8 items-center justify-center rounded-full border border-destructive/25 bg-destructive/10 text-destructive">
          <AlertTriangle className="size-4" />
        </div>
        <div className="space-y-1">
          <div className="font-medium text-foreground">
            {staleChunk
              ? translate(
                  'orch.errorBoundary.staleChunkTitle',
                  isZh ? '应用已更新 — 请刷新页面' : 'Application updated — Reload page'
                )
              : (this.props.title ??
                translate(
                  'auto.components.error.boundaries.RecoverableRenderErrorBoundary.ab855c11f4',
                  'This part of Orch hit an error.'
                ))}
          </div>
          <div className="max-w-md text-xs">
            {staleChunk
              ? translate(
                  'orch.errorBoundary.staleChunkDescription',
                  isZh
                    ? '页面资源已在服务端重新构建，刷新后即可加载最新版本。'
                    : 'A newer build is available on the server. Reload the page to load the latest bundle.'
                )
              : (this.props.description ??
                translate(
                  'auto.components.error.boundaries.RecoverableRenderErrorBoundary.34a189ae0f',
                  'The rest of the app is still running. Retry this surface or switch away and come back.'
                ))}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {staleChunk ? (
            <Button
              data-testid="chunk-reload-page-button"
              data-chunk-reload={this.props.boundaryId}
              type="button"
              variant="default"
              size="xs"
              onClick={reloadWindow}
            >
              <RotateCw className="size-3.5" />
              {translate(
                'orch.errorBoundary.reloadPage',
                isZh ? '应用已更新 — 刷新页面' : 'Application updated — Reload page'
              )}
            </Button>
          ) : null}
          <Button
            ref={this.props.retryButtonRef}
            data-chunk-recovery={this.props.boundaryId}
            type="button"
            variant="outline"
            size="xs"
            onClick={this.handleReset}
          >
            <RotateCw className="size-3.5" />
            {translate(
              'auto.components.error.boundaries.RecoverableRenderErrorBoundary.55001880db',
              'Retry'
            )}
          </Button>
        </div>
      </div>
    )
  }
}
