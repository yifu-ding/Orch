import { useEffect, useState } from 'react'
import { Star } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { createOrchArtifactsPreloadApi } from '@/web/orch-bridge/orch-artifacts-api'

export const artifacts = createOrchArtifactsPreloadApi()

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
  const { paths, busy, error, toggle, refresh } = useArtifactList(project)
  const marked = paths?.includes(path)
  return (
    <div className="flex shrink-0 items-center justify-end gap-2 border-b px-2 py-1">
      {error && <span role="alert" className="truncate text-xs text-destructive">{error}</span>}
      {error && <Button size="xs" variant="ghost" onClick={refresh}>Retry</Button>}
      <Button size="xs" variant={marked ? 'secondary' : 'outline'} className="rounded-full"
        disabled={!paths || busy} aria-pressed={!!marked} onClick={() => void toggle(path)}
        title={marked ? 'Unmark artifact' : 'Mark as Artifact'}>
        <Star className={marked ? 'fill-current text-amber-500' : ''} />
        {marked ? 'Artifact' : 'Mark as Artifact'}
      </Button>
    </div>
  )
}
