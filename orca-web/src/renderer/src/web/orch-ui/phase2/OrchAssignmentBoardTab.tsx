import { useEffect, useState } from 'react'
import { Columns2, FileText, GripVertical, Kanban, Network, Pencil, Plus } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useIntlLocale } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson, OrchHttpError, sendOrchCommand } from '../../orch-bridge/orch-url'
import { dependencies, moveStage, stages, type Assignment, type MoveMode } from './assignment-dag'

export type OrchAssignmentBoardTabProps = {
  projectId?: string
  onOpenRubric?: (assignmentId: string) => void
  onOpenMirror?: (opts?: { workerId?: string; assignmentId?: string }) => void
  onOpenFile?: (relPath: string) => void
  onOpenAgentChat?: (agentId: string) => void
}

type WorkBoard = { items: Record<string, Assignment>; flow_revision: string }
type Draft = { id?: string; title: string; description: string; flow_revision?: string }
type Graph = ReturnType<typeof moveStage>
type Move = { id: string; flow_revision: string }
type BoardAction =
  | (Draft & { action: 'upsert' })
  | (Move & { action: 'move'; target_id: string; mode: MoveMode })

const WIDTH = 268
const HEIGHT = 236
const COLUMN = WIDTH + 52
const ROW = HEIGHT + 24

function statusVariant(status: string) {
  if (['done', 'completed', 'passed'].includes(status)) return 'success'
  if (['current', 'active', 'in_progress'].includes(status)) return 'default'
  if (['blocked', 'failed'].includes(status)) return 'destructive'
  return 'compactMuted'
}

type Position = { x: number; y: number }

function wire(from: Position, to: Position) {
  const x = from.x + WIDTH
  const y = from.y + HEIGHT / 2
  const end = to.y + HEIGHT / 2
  // Take long edges through the gutter above the cards they would cross.
  if (to.x - from.x > COLUMN) {
    return `M${x} ${y} h16 V8 H${to.x - 16} V${end} H${to.x}`
  }
  return `M${x} ${y} C${x + 32} ${y} ${to.x - 32} ${end} ${to.x} ${end}`
}

function FlowCanvas({
  graph,
  renderCard
}: {
  graph: Graph
  renderCard: (id: string, position: Position) => React.JSX.Element
}) {
  let columns: string[][]
  try {
    columns = stages(graph.ids, graph.after)
  } catch (error) {
    return <p role="alert" className="p-4 text-sm text-destructive">{String(error)}</p>
  }
  const coords = new Map<string, Position>()
  columns.forEach((column, col) =>
    column.forEach((id, row) => coords.set(id, { x: 20 + col * COLUMN, y: 20 + row * ROW }))
  )
  return (
    <div
      className="relative"
      style={{
        width: columns.length * COLUMN,
        height: Math.max(...columns.map((column) => column.length)) * ROW + 16
      }}
    >
      <svg
        aria-label="Assignment dependencies"
        className="pointer-events-none absolute inset-0 text-primary/60"
        width="100%"
        height="100%"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinejoin="round"
      >
        {graph.ids.flatMap((id) =>
          graph.after[id].map((parent) => {
            const to = coords.get(id)!
            const edge = parent + '→' + id
            return (
              <g key={edge}>
                <path data-edge={edge} d={wire(coords.get(parent)!, to)} />
                <circle cx={to.x} cy={to.y + HEIGHT / 2} r={3} fill="currentColor" />
              </g>
            )
          })
        )}
      </svg>
      {columns.flat().map((id) => renderCard(id, coords.get(id)!))}
    </div>
  )
}

export function OrchAssignmentBoardTab(props: OrchAssignmentBoardTabProps): React.JSX.Element {
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const pid = props.projectId ?? activeProjectId
  const snapshot = stateSnapshotsByProject[pid]
  if (!pid) return <p className="p-4 text-sm text-muted-foreground">Choose a project.</p>

  // Never carry a pending drag or a draft to a different project's board.
  return <ProjectBoard key={pid} {...props} projectId={pid} snapshot={snapshot} />
}

function ProjectBoard({
  projectId,
  snapshot,
  onOpenRubric,
  onOpenMirror,
  onOpenFile,
  onOpenAgentChat
}: OrchAssignmentBoardTabProps & { projectId: string; snapshot?: Record<string, unknown> }) {
  const title = useIntlLocale().startsWith('zh') ? '任务板' : 'Assignment Board'
  const [notifyManager, setNotifyManager] = useState(false)
  const [moving, setMoving] = useState<Move>()
  const [preview, setPreview] = useState<{ revision: string; graph: Graph }>()
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    if (snapshot) return
    void refreshOrchProjectState(projectId).then((state) => setLoadFailed(!state))
  }, [projectId, snapshot])

  if (!snapshot) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        {loadFailed ? (
          <>
            <span role="alert">Could not load assignments.</span>
            <Button size="sm" variant="outline" onClick={() => void refreshOrchProjectState(projectId)}>
              Retry
            </Button>
          </>
        ) : 'Loading assignments…'}
      </div>
    )
  }

  const board = snapshot.work_board as WorkBoard | undefined
  const revision = board?.flow_revision ?? ''
  const cards = board?.items ?? {}
  const items = Object.values(cards)
    .filter((item) => item.status !== 'dropped')
    .sort((a, b) => a.order - b.order)
  const ids = items.map((item) => item.id)
  const after = dependencies(items)
  const graph = preview?.revision === revision ? preview.graph : { ids, after }

  function edit(item?: Assignment) {
    setNotifyManager(false)
    setMoving(undefined)
    setError('')
    setDraft({
      id: item?.id,
      title: item?.title ?? '',
      description: item?.description ?? '',
      flow_revision: board?.flow_revision
    })
  }

  function closeEditor() {
    setDraft(undefined)
    setError('')
  }

  async function refreshConflict() {
    setPreview(undefined)
    const refreshed = await refreshOrchProjectState(projectId)
    if (refreshed === null) {
      setError('Board changed. Could not refresh the board. Reload to continue.')
      return
    }
    if (draft) {
      // Preserve typed text. Only another explicit Save may use the new revision.
      const latest = refreshed.work_board as WorkBoard | undefined
      const current = draft.id ? latest?.items[draft.id] : undefined
      if (draft.id && (!current || current.status === 'dropped')) {
        setError('This assignment was removed. Copy your draft before closing.')
        return
      }
      setDraft({ ...draft, flow_revision: latest?.flow_revision })
      const summary = current ? [current.title, current.description].filter(Boolean).join(' — ') : ''
      setError('Board changed. Review your draft before saving again.' + (summary ? ' The current assignment reads “' + summary + '”.' : ''))
    } else {
      setError('Board changed. Review the refreshed flow and retry.')
    }
  }

  async function submit(body: BoardAction) {
    if (busy) return
    setBusy(true)
    setError('')
    setMoving(undefined)
    try {
      if ((body.flow_revision ?? '') !== revision) {
        await refreshConflict()
        return
      }
      await orchFetchJson('assignments', { method: 'POST', project: projectId, body })
      setDraft(undefined)
      if (body.action === 'upsert' && !body.id && notifyManager) {
        try {
          await sendOrchCommand('Chat', {
            agent: 'manager',
            text: 'New assignment created on Assignment Board: ' + body.title
          }, projectId)
        } catch (error) {
          setError('Assignment saved. Could not notify Manager. ' + String(error))
        }
      }
      if ((await refreshOrchProjectState(projectId)) === null) {
        setError('Saved. Could not refresh the board. Reload to continue.')
      }
    } catch (err) {
      if (err instanceof OrchHttpError && (err.status === 409 || /stale|flow_revision/i.test(err.message))) {
        await refreshConflict()
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setBusy(false)
      setPreview(undefined)
    }
  }

  function place(target: string, mode: MoveMode) {
    if (!moving || busy || moving.id === target) return
    if (moving.flow_revision === revision) {
      setPreview({ revision, graph: moveStage(ids, after, moving.id, target, mode) })
    }
    void submit({ action: 'move', ...moving, target_id: target, mode })
  }

  const alert = error && (
    <p role="alert" className="px-3 py-2 text-xs wrap-anywhere text-destructive">{error}</p>
  )

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      aria-label={title}
      aria-busy={busy}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/20 px-3 py-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        <Button size="sm" disabled={busy} onClick={() => edit()}>
          <Plus /> New assignment
        </Button>
        <Badge className="ml-auto sm:order-last" variant="compactMuted">
          {items.length} {items.length === 1 ? 'assignment' : 'assignments'}
        </Badge>
        {moving ? (
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="truncate font-medium">Moving {moving.id}</span>
            <Button size="sm" variant="outline" onClick={() => setMoving(undefined)}>Cancel move</Button>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">
            Drag a card or tap its grip to choose where it goes.
          </span>
        )}
      </div>
      {!draft && alert}
      {draft && (
        <Dialog open onOpenChange={(open) => { if (!open) closeEditor() }}>
          <DialogContent size="form" phoneSheet scrollable busy={busy}>
            <DialogHeader>
              <DialogTitle>{draft.id ? 'Edit assignment' : 'New assignment'}</DialogTitle>
              <DialogDescription>Give the team a clear title and describe the deliverable.</DialogDescription>
            </DialogHeader>
            <form className="grid gap-3" onSubmit={(event) => {
              event.preventDefault()
              if (draft.title.trim()) void submit({ action: 'upsert', ...draft, title: draft.title.trim() })
            }}>
              <label className="grid gap-1.5 text-sm">
                Assignment title
                <Input
                  required
                  disabled={busy}
                  value={draft.title}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
              </label>
              <label className="grid gap-1.5 text-sm">
                Description
                <Textarea
                  rows={4}
                  disabled={busy}
                  value={draft.description}
                  onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                />
              </label>
              {!draft.id && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={notifyManager} disabled={busy}
                    onChange={(event) => setNotifyManager(event.target.checked)} />
                  Notify Manager
                </label>
              )}
              {alert}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={busy} onClick={closeEditor}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy || !draft.title.trim()}>Save assignment</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/10">
        {!graph.ids.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <Kanban className="size-7 text-muted-foreground" />
            <p className="text-sm font-medium">No assignments on the board</p>
            <p className="text-xs text-muted-foreground">
              Create an assignment or ask the Manager to break down the goal.
            </p>
          </div>
        ) : (
          <FlowCanvas graph={graph} renderCard={(id, pos) => {
            const card = cards[id]
            const selected = moving?.id === id
            function start() {
              setMoving({ id, flow_revision: revision })
              setError('')
            }
            return (
              <Card
                size="sm"
                key={id}
                role="group"
                aria-label={id + ' · ' + card.title}
                data-moving={selected}
                style={{ left: pos.x, top: pos.y, width: WIDTH, height: HEIGHT }}
                className={cn(
                  'absolute gap-1.5 border-border p-3 transition-[border-color,box-shadow]',
                  selected ? 'border-primary ring-2 ring-primary/30' : 'hover:border-muted-foreground/50'
                )}
                draggable={!busy}
                onDragStart={(event) => {
                  event.stopPropagation()
                  event.dataTransfer.setData('text/plain', id)
                  event.dataTransfer.effectAllowed = 'move'
                  start()
                }}
                onDragEnd={() => setMoving(undefined)}
                onDragOver={(event) => {
                  if (moving) event.preventDefault()
                }}
                onDrop={(event) => {
                  if (!moving) return
                  event.preventDefault()
                  event.stopPropagation()
                  const rect = event.currentTarget.getBoundingClientRect()
                  const x = (event.clientX - rect.left) / rect.width
                  place(id, x < 1 / 3 ? 'before' : x > 2 / 3 ? 'after' : 'parallel')
                }}
              >
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost-muted"
                    size="icon-sm"
                    className="cursor-grab max-md:size-10"
                    aria-label={'Move ' + id}
                    aria-pressed={selected}
                    title="Move assignment"
                    disabled={busy}
                    onClick={start}
                  >
                    <GripVertical />
                  </Button>
                  <span className="mr-auto truncate font-mono text-xs text-muted-foreground" title={id}>
                    {id}
                  </span>
                  {card.status && <Badge variant={statusVariant(card.status)}>{card.status}</Badge>}
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    title="Edit assignment"
                    aria-label={'Edit ' + id}
                    disabled={busy}
                    onClick={() => edit(card)}
                  >
                    <Pencil />
                  </Button>
                </div>
                <div className="min-h-0 flex-1 space-y-1 overflow-hidden">
                  <h3 className="line-clamp-2 text-sm font-semibold wrap-anywhere" title={card.title}>
                    {card.title}
                  </h3>
                  {!!card.assignees?.length && (
                    <div className="scrollbar-sleek flex gap-1 overflow-x-auto">
                      {card.assignees.map((agent) => (
                        <Button
                          key={agent}
                          variant="secondary-pill"
                          size="xs"
                          aria-label={'Open chat with ' + agent}
                          disabled={!onOpenAgentChat}
                          onClick={() => onOpenAgentChat?.(agent)}
                        >
                          {agent}
                        </Button>
                      ))}
                    </div>
                  )}
                  <p className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">
                    {card.description}
                  </p>
                </div>
                {moving && !selected ? (
                  <div className="grid grid-cols-3 gap-1 border-t pt-2">
                    {(['before', 'parallel', 'after'] as const).map((mode) => (
                      <Button
                        key={mode}
                        variant="outline"
                        size="sm"
                        className="px-1 text-xs capitalize max-md:h-11"
                        aria-label={`Move ${moving.id} ${mode} ${id}`}
                        onClick={() => place(id, mode)}
                        onDrop={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          place(id, mode)
                        }}
                      >
                        {mode}
                      </Button>
                    ))}
                  </div>
                ) : (
                  <div className="scrollbar-sleek flex items-center gap-1 overflow-x-auto border-t pt-2">
                    <Button
                      variant="ghost-muted"
                      size="sm"
                      className="text-xs"
                      aria-label={'Open rubric for ' + id}
                      disabled={!onOpenRubric}
                      onClick={() => onOpenRubric?.(id)}
                    >
                      <Network /> Rubric
                    </Button>
                    <Button
                      variant="ghost-muted"
                      size="sm"
                      className="text-xs"
                      aria-label={'Mirror assignment ' + id}
                      disabled={!onOpenMirror}
                      onClick={() => onOpenMirror?.({ assignmentId: id })}
                    >
                      <Columns2 /> Mirror
                    </Button>
                    {card.artifacts?.map((path) => (
                      <Button
                        key={path}
                        variant="ghost-muted"
                        size="icon-sm"
                        title={path}
                        aria-label={'Open ' + path}
                        disabled={!onOpenFile}
                        onClick={() => onOpenFile?.(path)}
                      >
                        <FileText />
                      </Button>
                    ))}
                  </div>
                )}
              </Card>
            )
          }} />
        )}
      </div>
    </section>
  )
}
