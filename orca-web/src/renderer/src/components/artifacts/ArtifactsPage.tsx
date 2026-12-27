import { useEffect, useState } from 'react'
import { Plus, RefreshCw, X } from 'lucide-react'
import { RailPage } from '@/components/rail-page/RailPage'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { appStoreActions } from '@/store/actions'
import { isArtifactPath } from '@/web/orch-bridge/orch-artifacts-api'
import { useOrchHubStore, type OrchHubProject } from '@/web/orch-bridge/orch-hub-store'
import { orchFetchJson } from '@/web/orch-bridge/orch-url'
import { openOrchWorkspaceFileTab } from '@/web/orch-ui/orch-tab-actions'
import {
  artifacts,
  consumePendingArtifactSelection,
  subscribeArtifactSelectionRequests,
  useArtifactList
} from './ArtifactMark'
import { WorkspaceMarkdown } from './WorkspaceMarkdown'

const ARTIFACT_FILE_SEARCH_LIMIT = 1000
const ARTIFACT_SEARCH_DEBOUNCE_MS = 180

export default function ArtifactsPage() {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { activeProject } = useOrchHubStore()
  return (
    <RailPage as="main" aria-label={t('orch.artifacts.title', isZh ? '交付物' : 'Artifacts')}>
      {activeProject ? (
        <Workspace key={activeProject.id} project={activeProject} />
      ) : (
        <p className="p-4">
          {t(
            'orch.artifacts.chooseProject',
            isZh ? '请选择一个项目以查看交付物。' : 'Choose a project to view artifacts.'
          )}
        </p>
      )}
    </RailPage>
  )
}

function Workspace({ project }: { project: OrchHubProject }) {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { paths, busy, error, refresh, toggle } = useArtifactList(project.id)
  const [picking, setPicking] = useState(false)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [selected, select] = useState(() => consumePendingArtifactSelection(project.id) ?? '')
  const [files, setFiles] = useState<string[]>()
  const [fileError, setFileError] = useState('')
  const [revision, reload] = useState(0)
  const [raw, setRaw] = useState(false)

  // Listen for direct "View in Artifacts" requests from the File Explorer context menu.
  useEffect(() => {
    const applySelection = (reqPath: string) => {
      select(reqPath)
      if (paths && !paths.includes(reqPath)) {
        setPicking(true)
      }
    }
    const initial = consumePendingArtifactSelection(project.id)
    if (initial) applySelection(initial)
    return subscribeArtifactSelectionRequests((req) => {
      if (req.project === project.id) {
        applySelection(req.path)
      }
    })
  }, [project.id, paths])

  // Debounce server-side query updates while keeping immediate empty-query loads snappy.
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setDebouncedQuery('')
      return
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), ARTIFACT_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  // Fetch candidate Markdown / HTML files from the backend with debounced `q` and a higher limit.
  useEffect(() => {
    if (!picking) return
    const controller = new AbortController()
    let current = true
    setFileError('')
    orchFetchJson<{ files: (string | { path: string })[] }>('files', {
      project: project.id,
      query: {
        ...(debouncedQuery ? { q: debouncedQuery } : {}),
        limit: ARTIFACT_FILE_SEARCH_LIMIT
      },
      signal: controller.signal
    }).then(
      (result) => {
        if (!current) return
        const entries = Array.isArray(result.files)
          ? result.files
              .map((entry) => (typeof entry === 'string' ? entry : entry.path))
              .filter(isArtifactPath)
              .sort()
          : []
        setFiles([...new Set(entries)])
      },
      (err) => {
        if (current && !controller.signal.aborted) {
          setFileError(String(err))
        }
      }
    )
    return () => {
      current = false
      controller.abort()
    }
  }, [picking, project.id, debouncedQuery, revision])

  function changeList(next: boolean) {
    setPicking(next)
    setQuery('')
    setDebouncedQuery('')
    setFileError('')
    if (next) {
      setFiles(undefined)
    }
  }

  const trimmedQuery = query.trim().toLowerCase()
  const baseList = picking ? files : paths
  const list = baseList?.filter((entry) => entry.toLowerCase().includes(trimmedQuery))
  const path =
    selected && (list?.includes(selected) || (!picking && isArtifactPath(selected) && !paths?.length && !trimmedQuery))
      ? selected
      : list?.includes(selected)
        ? selected
        : list?.[0]

  useEffect(() => {
    setRaw(false)
  }, [path])

  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <div className="mr-auto flex min-w-0 items-center gap-2">
          <h1 className="shrink-0 text-base font-semibold">
            {t('orch.artifacts.title', isZh ? '交付物' : 'Artifacts')}
          </h1>
          {path ? (
            <>
              <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">
                /
              </span>
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      data-testid="artifact-selected-path"
                      className="min-w-0 max-w-[360px] truncate rounded bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                      title={/\.html?$/i.test(path) ? undefined : path}
                    >
                      {path}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>
                    {path}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {path ? (
            <>
              <Button
                type="button"
                size="toolbar"
                variant="outline"
                data-testid="artifact-toggle-raw"
                onClick={() => setRaw((prev) => !prev)}
              >
                {raw
                  ? t('orch.artifacts.preview', isZh ? '预览' : 'Preview')
                  : t('orch.artifacts.raw', isZh ? '源码' : 'Raw')}
              </Button>
              <Button
                type="button"
                size="toolbar"
                variant="outline"
                data-testid="artifact-toggle-mark"
                disabled={busy || !paths}
                onClick={async () => {
                  if ((await toggle(path)) && picking && !paths?.includes(path)) {
                    select(path)
                    changeList(false)
                  }
                }}
              >
                {paths?.includes(path)
                  ? t('orch.artifacts.unmark', isZh ? '取消标记' : 'Unmark')
                  : t('orch.artifacts.mark', isZh ? '标记为交付物' : 'Mark as Artifact')}
              </Button>
              <Button
                type="button"
                size="toolbar"
                variant="default"
                data-testid="artifact-open-editor"
                onClick={() => {
                  appStoreActions.closeArtifactsPage()
                  openOrchWorkspaceFileTab(path, { project })
                }}
              >
                {t('orch.artifacts.openInEditor', isZh ? '在编辑器中打开' : 'Open in Editor')}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            size="toolbar"
            variant="outline"
            data-testid="artifact-pick-toggle"
            onClick={() => changeList(!picking)}
          >
            {picking ? (
              t('orch.common.done', isZh ? '完成' : 'Done')
            ) : (
              <>
                <Plus className="size-3.5" />
                {t('orch.artifacts.markFileButton', isZh ? '标记文件为交付物' : 'Mark File as Artifact')}
              </>
            )}
          </Button>
          <Button
            type="button"
            size="icon-toolbar"
            variant="ghost"
            aria-label={t('orch.artifacts.refresh', isZh ? '刷新交付物' : 'Refresh artifacts')}
            onClick={() => {
              refresh()
              reload((n) => n + 1)
            }}
          >
            <RefreshCw className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-toolbar"
            variant="ghost"
            aria-label={t('orch.artifacts.close', isZh ? '关闭交付物' : 'Close artifacts')}
            onClick={() => appStoreActions.closeArtifactsPage()}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </header>
      {(error || fileError) && (
        <p className="p-2 text-sm text-destructive" role="alert">
          {error || fileError}
        </p>
      )}
      <div className="flex min-h-0 flex-1 flex-col @min-[40rem]/rail-page:flex-row">
        <aside className="flex min-h-0 max-h-[40%] flex-col gap-2 border-r p-3 @min-[40rem]/rail-page:max-h-none @min-[40rem]/rail-page:w-72">
          <Input
            density="compact"
            aria-label={t('orch.artifacts.searchFiles', isZh ? '搜索文件' : 'Search files')}
            value={query}
            placeholder={
              picking
                ? t('orch.artifacts.searchMarkdownHtml', isZh ? '搜索 Markdown 和 HTML…' : 'Search Markdown and HTML…')
                : t('orch.artifacts.searchArtifacts', isZh ? '搜索交付物…' : 'Search artifacts…')
            }
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="scrollbar-sleek space-y-1 overflow-auto text-sm">
            {list?.map((entry) => (
              <button
                key={entry}
                aria-pressed={entry === path}
                className={cn(
                  'block w-full rounded-md px-2 py-1.5 text-left wrap-anywhere hover:bg-muted',
                  path === entry && 'bg-accent text-accent-foreground'
                )}
                onClick={() => select(entry)}
              >
                {paths?.includes(entry) && (
                  <span aria-hidden className="mr-2 text-amber-500">
                    ★
                  </span>
                )}
                {entry}
              </button>
            ))}
            {!list && !error && !fileError && t('orch.common.loading', isZh ? '加载中…' : 'Loading…')}
            {list?.length === 0 &&
              (picking || query
                ? t('orch.artifacts.noMatches', isZh ? '无匹配文件' : 'No matching files')
                : t('orch.artifacts.empty', isZh ? '暂无交付物' : 'No artifacts yet'))}
          </div>
        </aside>
        {path && (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col border-t @min-[40rem]/rail-page:border-t-0">
            <Preview
              key={JSON.stringify([path, revision])}
              project={project.id}
              path={path}
              raw={raw}
            />
          </section>
        )}
      </div>
    </>
  )
}

function Preview({ project, path, raw }: { project: string; path: string; raw: boolean }) {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const [content, setContent] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    artifacts.preview(path, project, controller.signal).then(setContent, (err) => {
      if (!controller.signal.aborted) setError(String(err))
    })
    return () => controller.abort()
  }, [path, project])
  if (error) {
    return (
      <p role="alert" className="p-3 text-sm text-destructive">
        {error}
      </p>
    )
  }
  if (content === undefined) {
    return (
      <p className="p-4 text-xs text-muted-foreground">
        {t('orch.artifacts.loadingPreview', isZh ? '正在加载预览…' : 'Loading preview…')}
      </p>
    )
  }
  return (
    <div className="scrollbar-sleek min-h-0 flex-1 overflow-auto p-4">
      {raw ? (
        <pre className="text-xs whitespace-pre-wrap wrap-anywhere">{content}</pre>
      ) : /\.md$/i.test(path) ? (
        <WorkspaceMarkdown text={content} />
      ) : (
        <iframe
          sandbox=""
          referrerPolicy="no-referrer"
          title={path}
          className="h-full w-full bg-white"
          srcDoc={
            '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;; img-src data:">' +
            content
          }
        />
      )}
    </div>
  )
}
