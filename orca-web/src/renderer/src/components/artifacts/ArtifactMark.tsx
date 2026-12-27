import { useEffect, useState } from 'react'
import { Star } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { createOrchArtifactsPreloadApi } from '@/web/orch-bridge/orch-artifacts-api'

export const artifacts = createOrchArtifactsPreloadApi()

type PendingArtifactSelection = { project: string; path: string }
let pendingSelection: PendingArtifactSelection | null = null
const selectionListeners = new Set<(req: PendingArtifactSelection) => void>()

export function requestOpenArtifactSelection(project: string, path: string): void {
  const req = { project, path }
  pendingSelection = req
  for (const listener of selectionListeners) {
    listener(req)
  }
}

export function consumePendingArtifactSelection(project: string): string | null {
  if (pendingSelection && pendingSelection.project === project) {
    const path = pendingSelection.path
    pendingSelection = null
    return path
  }
  return null
}

export function subscribeArtifactSelectionRequests(
  listener: (req: PendingArtifactSelection) => void
): () => void {
  selectionListeners.add(listener)
  return () => {
    selectionListeners.delete(listener)
  }
}

export function useArtifactList(project: string) {
  const [paths, setPaths] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  function refresh() {
    setError('')
    setRevision((v) => v + 1)
  }
  useEffect(() => artifacts.subscribe((id) => {
    if (id === project) setRevision((v) => v + 1)
  }), [project])
  useEffect(() => {
    let current = true
    artifacts.list(project).then(
      (list) => { if (current) setPaths(list) },
      (err) => { if (current) setError(String(err)) }
    )
    return () => { current = false }
  }, [project, revision])

  async function toggle(path: string) {
    if (!paths || busy) return
    setBusy(true)
    setError('')
    try {
      setPaths(await (paths.includes(path) ? artifacts.unmark : artifacts.mark)(path, project))
      return true
    } catch (err) {
      setError(String(err))
      return false
    } finally {
      setBusy(false)
    }
  }
  return { paths, busy, error, toggle, refresh }
}

export function ArtifactMark({ project, path }: { project: string; path: string }) {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { paths, busy, error, toggle, refresh } = useArtifactList(project)
  const marked = paths?.includes(path)
  const markLabel = t('orch.artifacts.mark', isZh ? '标记为交付物' : 'Mark as Artifact')
  const artifactLabel = t('orch.artifacts.marked', isZh ? '交付物' : 'Artifact')
  const unmarkTitle = t('orch.artifacts.unmarkTitle', isZh ? '取消标记交付物' : 'Unmark artifact')
  return (
    <div className="flex shrink-0 items-center justify-end gap-2 border-b px-2 py-1">
      {error && <span role="alert" className="truncate text-xs text-destructive">{error}</span>}
      {error && (
        <Button size="xs" variant="ghost" className="h-6 text-xs" onClick={refresh}>
          {t('orch.common.retry', isZh ? '重试' : 'Retry')}
        </Button>
      )}
      <Button
        size="xs"
        variant={marked ? 'secondary' : 'outline'}
        className="h-6 rounded-full text-xs"
        disabled={!paths || busy}
        aria-pressed={!!marked}
        onClick={() => void toggle(path)}
        title={marked ? unmarkTitle : markLabel}
      >
        <Star className={marked ? 'fill-current text-amber-500' : ''} />
        {marked ? artifactLabel : markLabel}
      </Button>
    </div>
  )
}
