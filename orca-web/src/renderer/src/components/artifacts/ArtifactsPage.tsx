import { useEffect, useState } from 'react'
import { Plus, RefreshCw, X } from 'lucide-react'
import { RailPage } from '@/components/rail-page/RailPage'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/class-names'
import { appStoreActions } from '@/store/actions'
import { useOrchHubStore, type OrchHubProject } from '@/web/orch-bridge/orch-hub-store'
import { openOrchWorkspaceFileTab } from '@/web/orch-ui/orch-tab-actions'
import { artifacts, useArtifactList } from './ArtifactMark'
import { WorkspaceMarkdown } from './WorkspaceMarkdown'

export default function ArtifactsPage() {
  const { activeProject } = useOrchHubStore()
  return (
    <RailPage as="main" aria-label="Artifacts">
      {activeProject ? <Workspace key={activeProject.id} project={activeProject} /> :
        <p className="p-4">Choose a project to view artifacts.</p>}
    </RailPage>
  )
}

function Workspace({ project }: { project: OrchHubProject }) {
  const { paths, busy, error, refresh, toggle } = useArtifactList(project.id)
  const [picking, setPicking] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, select] = useState('')
  const [files, setFiles] = useState<string[]>()
  const [fileError, setFileError] = useState('')
  const [revision, reload] = useState(0)
  useEffect(() => {
    if (!picking) return
    let current = true
    setFiles(undefined)
    setFileError('')
    artifacts.files(project.id).then(
      (list) => { if (current) setFiles(list) },
      (err) => { if (current) setFileError(String(err)) }
    )
    return () => { current = false }
  }, [picking, project.id, revision])

  function changeList(next: boolean) {
    setPicking(next)
    setQuery('')
    setFileError('')
  }

  const list = (picking ? files : paths)?.filter((path) =>
    path.toLowerCase().includes(query.trim().toLowerCase()))
  const path = list?.includes(selected) ? selected : list?.[0]
  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <h1 className="mr-auto text-base font-semibold">Artifacts</h1>
        <Button size="sm" variant="outline" onClick={() => changeList(!picking)}>
          {picking ? 'Done' : <><Plus /> Mark File as Artifact</>}
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="Refresh artifacts"
          onClick={() => { refresh(); reload((n) => n + 1) }}><RefreshCw /></Button>
        <Button size="icon-xs" variant="ghost" aria-label="Close artifacts"
          onClick={() => appStoreActions.closeArtifactsPage()}><X /></Button>
      </header>
      {(error || fileError) && <p className="p-2 text-sm text-destructive" role="alert">{error || fileError}</p>}
      <div className="flex min-h-0 flex-1 flex-col @min-[40rem]/rail-page:flex-row">
        <aside className="flex min-h-0 max-h-[40%] flex-col gap-2 border-r p-3 @min-[40rem]/rail-page:max-h-none @min-[40rem]/rail-page:w-72">
          <Input density="compact" aria-label="Search files" value={query}
            placeholder={picking ? 'Search Markdown and HTML…' : 'Search artifacts…'}
            onChange={(event) => setQuery(event.target.value)} />
          <div className="scrollbar-sleek space-y-1 overflow-auto text-sm">
            {list?.map((entry) => (
              <button key={entry} aria-pressed={entry === path}
                className={cn('block w-full rounded-md px-2 py-1.5 text-left wrap-anywhere hover:bg-muted',
                  path === entry && 'bg-accent text-accent-foreground')}
                onClick={() => select(entry)}>
                {paths?.includes(entry) && <span aria-hidden className="mr-2 text-amber-500">★</span>}
                {entry}
              </button>
            ))}
            {!list && !error && !fileError && 'Loading…'}
            {list?.length === 0 && (picking || query ? 'No matching files' : 'No artifacts yet')}
          </div>
        </aside>
        {path && (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col border-t">
            <div className="flex flex-wrap items-center gap-2 p-3">
              <h2 className="mr-auto min-w-0 font-mono text-xs wrap-anywhere">{path}</h2>
              <Button size="xs" variant="outline" disabled={busy || !paths} onClick={async () => {
                if (await toggle(path) && picking && !paths?.includes(path)) {
                  select(path)
                  changeList(false)
                }
              }}>{paths?.includes(path) ? 'Unmark' : 'Mark as Artifact'}</Button>
              <Button size="xs" onClick={() => {
                appStoreActions.closeArtifactsPage()
                openOrchWorkspaceFileTab(path, { project })
              }}>Open in Editor</Button>
            </div>
            <Preview key={JSON.stringify([path, revision])} project={project.id} path={path} />
          </section>
        )}
      </div>
    </>
  )
}

function Preview({ project, path }: { project: string; path: string }) {
  const [raw, setRaw] = useState(false)
  const [content, setContent] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    artifacts.preview(path, project, controller.signal).then(setContent, (err) => {
      if (!controller.signal.aborted) setError(String(err))
    })
    return () => controller.abort()
  }, [path, project])
  if (error) return <p role="alert" className="p-3 text-sm text-destructive">{error}</p>
  if (content === undefined) return <p className="p-3">Loading preview…</p>
  return (
    <>
      <Button size="xs" variant="outline" className="mr-3 self-end" onClick={() => setRaw(!raw)}>
        {raw ? 'Preview' : 'Raw'}
      </Button>
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-auto p-4">
        {raw ? <pre className="text-xs whitespace-pre-wrap wrap-anywhere">{content}</pre> :
          /\.md$/i.test(path) ? <WorkspaceMarkdown text={content} /> :
            <iframe sandbox="" referrerPolicy="no-referrer" title={path} className="h-full w-full bg-white"
              srcDoc={'<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;; img-src data:">' + content} />}
      </div>
    </>
  )
}
