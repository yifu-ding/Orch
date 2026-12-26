import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { createPatch } from 'diff'
import {
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Pencil,
  Search,
  Trash,
  X
} from 'lucide-react'
import { api, ApiError, UI, uid, useDraft, useTask, type Snapshot } from './api'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { CollapsibleDetails } from './components/ui/collapsible'
import { Input } from './components/ui/input'
import { LoadingSpinner } from './components/ui/LoadingSpinner'
import { Select } from './components/ui/select'
import { Textarea } from './components/ui/textarea'
import { cn } from './lib/cn'
import { CSV, Figure, Lines, MarkdownReview, raw } from './Preview'
import { batch, locationOf, selectedText, type Anchor, type Note } from './review'

type Doc = {
  path: string
  kind: string
  sha256: string
  content?: string
  diff?: string
  mtime: number
}
type FileEntry = { path: string; special?: string; mtime: number }
type Request = { path: string }
type Tab = {
  path: string
  doc?: Doc
  text?: string
  conflict?: { content: string; sha: string }
}

const dirty = (tab: Tab) => tab.doc && tab.text !== tab.doc.content

export default function Files({
  snap,
  request,
  visible
}: {
  snap: Snapshot
  request?: Request
  visible: boolean
}) {
  const ui = useContext(UI)
  const { busy, run } = useTask()
  const [tabs, set] = useState<Tab[]>([])
  const [path, choose] = useState('')
  const [mode, show] = useState('Preview')
  const [picker, pick] = useState(!request)
  const [query, search] = useState('')
  const [files, list] = useState<FileEntry[]>([])
  const [error, warn] = useState('')
  const [notes, update, ready] = useDraft<Note[]>('review:' + snap.run.id, [])
  const [anchor, comment] = useState<Anchor>()
  const [text, write] = useState('')
  const [editing, edit] = useState('')
  const agents = Object.values(snap.agents).filter((a) =>
    ['manager', 'worker', 'critic'].includes(a.role)
  )
  const [recipient, route] = useState(
    agents.find((a) => a.role === 'manager')?.id || agents[0]?.id || ''
  )
  const tab = tabs.find((t) => t.path === path)
  const doc = tab?.doc
  const documentRef = useRef<HTMLDivElement>(null)
  const latest = useRef(0)

  const patch = useCallback(
    (key: string, changes: Partial<Tab>) =>
      set((old) => old.map((t) => (t.path === key ? { ...t, ...changes } : t))),
    []
  )

  const open = useCallback((key: string) => {
    choose(key)
    show('Preview')
    pick(false)
    warn('')
    set((old) => (old.some((t) => t.path === key) ? old : [...old, { path: key }]))
  }, [])

  useEffect(() => {
    if (request?.path) open(request.path)
  }, [request, open])

  useEffect(() => {
    if (!visible) return
    let live = true
    const timer = setTimeout(
      () =>
        api<{ files: FileEntry[] }>('files?q=' + encodeURIComponent(query))
          .then((r) => {
            if (live) list(r.files)
          })
          .catch((e) => {
            if (live) warn(e.message)
          }),
      120
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [visible, query, snap.rev])

  const reload = useCallback(
    async (key: string) => {
      const generation = ++latest.current
      try {
        const result = await api<Doc>('file?path=' + encodeURIComponent(key))
        if (generation === latest.current) {
          patch(key, { doc: result, text: result.content, conflict: undefined })
          warn('')
        }
      } catch (e) {
        if (generation === latest.current) warn(e instanceof Error ? e.message : String(e))
      }
    },
    [patch]
  )

  useEffect(() => {
    if (path && !doc) void reload(path)
  }, [path, doc, reload])

  useEffect(() => {
    if (!tabs.some(dirty)) return
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [tabs])

  function close(t: Tab) {
    if (dirty(t) && !window.confirm('Discard unsaved changes to ' + t.path + '?')) return
    const next = tabs.filter((item) => item !== t)
    set(next)
    if (t.path === path) {
      const other = next.at(-1)
      if (other) open(other.path)
      else {
        choose('')
        pick(true)
      }
    }
  }

  function save() {
    if (!doc || !tab) return
    void run(async () => {
      try {
        const saved = await api<{ sha256: string }>('file-save', {
          path,
          content: tab.text,
          expected_sha256: doc.sha256
        })
        patch(path, {
          doc: { ...doc, sha256: saved.sha256, content: tab.text, mtime: 0, diff: undefined },
          conflict: undefined
        })
        show('Preview')
        ui.refresh()
        ui.notice('Saved ' + path)
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 409) throw e
        patch(path, {
          conflict: { content: e.detail.current_content, sha: e.detail.current_sha256 }
        })
        show('Diff')
      }
    })
  }

  function deliver(stage: boolean) {
    const message = batch(notes)
    void run(async () => {
      if (stage) ui.talk(recipient, message)
      else await ui.command('Chat', { agent: recipient, text: message, delivery: 'send_next' })
      update([])
    })
  }

  const changed = !!doc?.mtime && files.some((f) => f.path === path && f.mtime > doc.mtime)
  const source = tab?.text ?? doc?.diff ?? ''

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="scrollbar-none flex min-h-9 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-muted/25 px-2.5 py-1">
        <Button
          icon={FolderOpen}
          label="Workspace files"
          variant="strip-icon"
          size="strip-icon"
          active={picker}
          onClick={() => pick(!picker)}
        />
        {tabs.map((t) => {
          const isCurrent = path === t.path && !picker
          return (
            <div
              key={t.path}
              className={cn(
                'inline-flex h-pill shrink-0 items-center gap-1 rounded-md border pl-2 pr-1 text-xs transition-colors',
                isCurrent
                  ? 'border-border bg-background font-medium text-foreground shadow-2xs'
                  : 'border-transparent bg-transparent text-muted-foreground hover:bg-pill-hover-bg hover:text-foreground'
              )}
            >
              <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <a
                href={'?review=' + encodeURIComponent(t.path)}
                title={t.path}
                aria-current={path === t.path ? 'page' : undefined}
                className="max-w-40 truncate hover:no-underline"
                onClick={(e) => {
                  e.preventDefault()
                  open(t.path)
                }}
              >
                {dirty(t) ? '● ' : ''}
                {t.path.split('/').at(-1)}
              </a>
              <Button
                icon={X}
                label={'Close ' + t.path}
                variant="ghost-muted"
                size="icon-xs"
                className="size-4 rounded-sm"
                onClick={() => close(t)}
              />
            </div>
          )
        })}
      </div>

      {error && (
        <div className="border-b border-destructive/25 bg-destructive/10 px-3 py-1.5">
          <p role="alert" className="text-xs font-medium text-destructive">
            {error}
          </p>
        </div>
      )}

      {picker && (
        <div
          className={cn(
            'flex flex-col border-b border-border bg-muted/15',
            tab ? 'max-h-60 shrink-0' : 'min-h-0 flex-1'
          )}
        >
          <div className="relative border-b border-border/70 px-3 py-2">
            <Search
              className="pointer-events-none absolute top-1/2 left-5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              density="compact"
              aria-label="Search files"
              placeholder="Search workspace files…"
              value={query}
              className="pl-7"
              onChange={(e) => search(e.target.value)}
            />
          </div>
          <div className="scrollbar-sleek flex-1 overflow-y-auto p-1.5">
            {files.length === 0 ? (
              <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                No workspace files match "{query || '*'}".
              </p>
            ) : (
              files.map((f) => (
                <a
                  key={f.path}
                  href={'?review=' + encodeURIComponent(f.path)}
                  onClick={(e) => {
                    e.preventDefault()
                    open(f.path)
                  }}
                  className={cn(
                    'flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 font-mono text-xs transition-colors hover:bg-accent hover:no-underline',
                    f.path === path ? 'bg-accent font-medium text-foreground' : 'text-foreground/85'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{f.path}</span>
                  </span>
                  {f.special && <Badge variant="compactMuted">{f.special}</Badge>}
                </a>
              ))
            )}
          </div>
        </div>
      )}

      {tab && (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-background px-2.5 py-1.5">
            <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
              <Button
                word="Preview"
                label="Preview file"
                variant="strip-pill"
                size="xs"
                active={mode === 'Preview'}
                onClick={() => show('Preview')}
              />
              {doc?.content != null &&
                (['Source', 'Diff', 'Edit'] as const).map((m) => (
                  <Button
                    key={m}
                    word={m}
                    label={m + ' file'}
                    variant="strip-pill"
                    size="xs"
                    active={m === mode}
                    onClick={() => show(m)}
                  />
                ))}
            </div>

            <span className="min-w-0 flex-1 truncate px-1 font-mono text-2xs text-muted-foreground">
              {path}
            </span>

            {doc?.content != null && dirty(tab) && (
              <Button
                word="Save"
                label="Save file"
                variant="default"
                size="toolbar"
                disabled={busy || !!tab.conflict}
                onClick={save}
              />
            )}
            <Button
              word="Note"
              label="Comment on file"
              variant="outline"
              size="toolbar"
              onClick={() =>
                comment({
                  path,
                  mode,
                  quote: selectedText(documentRef.current) || path
                })
              }
            />
            <Button
              icon={ExternalLink}
              label="Open in new tab"
              variant="ghost-muted"
              size="icon-toolbar"
              onClick={() =>
                window.open('?review=' + encodeURIComponent(path), '_blank', 'noopener')
              }
            />
          </div>

          {(tab.conflict || !!changed) && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-2">
              <p role="alert" className="text-xs font-medium text-status-warning-text">
                File changed on disk. Your edits are preserved.
              </p>
              <div className="flex items-center gap-1.5">
                <Button
                  word="Reload"
                  label="Reload from disk"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    if (!dirty(tab) || window.confirm('Discard local changes?')) {
                      show('Preview')
                      void reload(path)
                    }
                  }}
                />
                {tab.conflict?.sha && doc && (
                  <Button
                    word="Merge"
                    label="Keep local text against latest revision for manual merge"
                    variant="default"
                    size="xs"
                    onClick={() => {
                      patch(path, {
                        doc: {
                          ...doc,
                          content: tab.conflict!.content,
                          sha256: tab.conflict!.sha
                        },
                        conflict: undefined
                      })
                      show('Edit')
                    }}
                  />
                )}
              </div>
            </div>
          )}

          <div
            ref={documentRef}
            className="document scrollbar-sleek flex min-h-0 flex-1 flex-col overflow-auto bg-background"
            key={path}
          >
            {!doc ? (
              !error && (
                <div className="empty">
                  <LoadingSpinner />
                  <span className="text-xs">Loading…</span>
                </div>
              )
            ) : mode === 'Edit' ? (
              <Textarea
                mono
                aria-label="Edit contents"
                value={source}
                spellCheck={false}
                className="min-h-full flex-1 resize-none rounded-none border-0 bg-editor-surface p-4 shadow-none focus-visible:ring-0"
                onChange={(e) => patch(path, { text: e.target.value })}
              />
            ) : mode === 'Diff' || mode === 'Source' || doc.kind === 'diff' ? (
              <Lines
                key={mode}
                path={path}
                comment={comment}
                mode={mode === 'Source' ? 'Source' : 'Diff'}
                text={
                  mode === 'Diff'
                    ? dirty(tab) || tab.conflict
                      ? createPatch(path, tab.conflict?.content ?? doc.content ?? '', source)
                      : (doc.diff ?? (doc.kind === 'diff' ? source : 'No changes'))
                    : source
                }
              />
            ) : doc.kind === 'markdown' ? (
              <MarkdownReview {...{ path, notes, comment }} text={source} />
            ) : doc.kind === 'image' ? (
              <div className="p-4">
                <Figure {...{ path, notes, comment }} image={path} />
              </div>
            ) : doc.kind === 'html' ? (
              <iframe
                title="Sandboxed HTML preview"
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                src={raw(path)}
                className="block min-h-[360px] w-full flex-1 border-0 bg-white"
              />
            ) : doc.kind === 'csv' ? (
              <CSV text={source} />
            ) : doc.kind === 'binary' ? (
              <div className="empty">
                <a
                  href={raw(path)}
                  download
                  className="inline-flex items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-xs hover:bg-accent"
                >
                  <Download className="size-3.5" aria-hidden="true" />
                  <span>Download {path.split('/').at(-1)}</span>
                </a>
              </div>
            ) : (
              <Lines {...{ path, comment }} text={source} mode="Source" />
            )}
          </div>
        </>
      )}

      {anchor && (
        <div className="shrink-0 space-y-2 border-t border-border bg-card p-3 shadow-floating">
          <small className="block truncate font-mono text-2xs text-muted-foreground">
            {locationOf(anchor)}
          </small>
          <Textarea
            autoFocus
            rows={2}
            aria-label="Review comment"
            placeholder="Write an inline review note…"
            value={text}
            onChange={(e) => write(e.target.value)}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              word="Cancel"
              label="Cancel comment"
              variant="ghost"
              size="toolbar"
              onClick={() => {
                comment(undefined)
                write('')
                edit('')
              }}
            />
            <Button
              word="Add"
              label="Save comment"
              variant="default"
              size="toolbar"
              disabled={!ready || busy || !text.trim()}
              onClick={() => {
                const nextNote = { ...anchor, text, id: editing || uid() }
                update(
                  editing ? notes.map((n) => (n.id === editing ? nextNote : n)) : [...notes, nextNote]
                )
                comment(undefined)
                write('')
                edit('')
              }}
            />
          </div>
        </div>
      )}

      {!!notes.length && (
        <div className="shrink-0 space-y-2 border-t border-border bg-muted/35 px-3 py-2">
          <CollapsibleDetails
            summary={`${notes.length} ${notes.length === 1 ? 'comment' : 'comments'} ready`}
          >
            <div className="scrollbar-sleek max-h-36 space-y-1 overflow-y-auto pr-1">
              {notes.map((n) => (
                <div
                  key={n.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                >
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-mono text-2xs text-muted-foreground">
                      {locationOf(n)}
                    </span>{' '}
                    · {n.text}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      icon={Pencil}
                      label="Edit comment"
                      variant="ghost-muted"
                      size="icon-xs"
                      onClick={() => {
                        comment(n)
                        edit(n.id)
                        write(n.text)
                      }}
                    />
                    <Button
                      icon={Trash}
                      label="Remove comment"
                      variant="ghost-destructive"
                      size="icon-xs"
                      disabled={busy}
                      onClick={() => update(notes.filter((x) => x !== n))}
                    />
                  </div>
                </div>
              ))}
            </div>
          </CollapsibleDetails>
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              size="xs"
              aria-label="Route comments"
              value={recipient}
              onChange={(e) => route(e.target.value)}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.id}
                </option>
              ))}
            </Select>
            <div className="ml-auto flex items-center gap-1.5">
              <Button
                word="Stage"
                label="Stage in Talk composer"
                variant="outline"
                size="toolbar"
                disabled={!recipient || busy}
                onClick={() => deliver(true)}
              />
              <Button
                word="Send"
                label={'Send ' + notes.length + ' comments'}
                variant="default"
                size="toolbar"
                disabled={!recipient || busy}
                onClick={() => deliver(false)}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
