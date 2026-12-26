import { useContext, useState } from 'react'
import { FileText, GripVertical, Kanban, Network, Pencil } from 'lucide-react'
import { activeCards, api, ApiError, UI, useTask, type Card, type Snapshot } from './api'
import { Button } from './Button'
import { Badge, type BadgeVariant } from './components/ui/badge'
import { Input } from './components/ui/input'
import { Textarea } from './components/ui/textarea'
import { cn } from './lib/cn'
import { Comparisons, Mirror } from './Mirror'

type Edges = Record<string, string[]>
type Mode = 'before' | 'after' | 'parallel'

export function dependencies(items: Card[]) {
  const edges: Edges = Object.create(null)
  let active: string[] = []
  let previous: string[] = []
  let peer = ''
  for (const item of items) {
    let inherited = previous
    if (item.kind === 'parallel' && peer) {
      if (!active.length) active = [peer]
      inherited = edges[peer]
      active.push(item.id)
    } else if (item.status === 'current') {
      active.push(item.id)
    } else {
      inherited = active.length ? active : previous
      previous = [item.id]
      active = []
    }
    edges[item.id] = [...(item.flow_after ?? inherited)]
    peer = item.id
  }
  return edges
}

export function stages(ids: string[], after: Edges) {
  const remaining = new Set(ids)
  const level = new Map<string, number>()
  const groups: string[][] = []
  while (remaining.size) {
    const ready = ids.filter((id) => remaining.has(id) && after[id].every((p) => level.has(p)))
    if (!ready.length) throw Error('Missing dependency or circular flow')
    for (const id of ready) {
      const n = Math.max(-1, ...after[id].map((p) => level.get(p)!)) + 1
      ;(groups[n] ??= []).push(id)
      level.set(id, n)
      remaining.delete(id)
    }
  }
  return groups
}

export function moveStage(
  ids: string[],
  after: Edges,
  source: string,
  target: string,
  mode: Mode
) {
  if (source === target) return { ids, after }
  const peers = stages(ids, after).find((g) => g.includes(target))
  if (!peers || !ids.includes(source)) throw Error('Assignment removed. Reload the board.')
  const edges = Object.fromEntries(ids.map((id) => [id, [...after[id]]]))
  const parallel = mode === 'parallel'
  const slots = parallel && peers.includes(source) ? peers : ids
  if (slots === ids) {
    for (const id of ids)
      if (edges[id].includes(source)) {
        const rest = edges[id].filter((p) => p !== source)
        edges[id] = [
          ...rest,
          ...edges[source].filter((p) => !rest.some((r) => r === p || edges[r].includes(p)))
        ]
      }
    if (mode === 'before') {
      edges[source] = edges[target]
      edges[target] = [source]
    } else {
      edges[source] = parallel ? [...edges[target]] : [target]
      for (const id of ids)
        if (id !== source)
          edges[id] = edges[id].flatMap((p) =>
            p !== target ? [p] : parallel ? [target, source] : [source]
          )
    }
  }
  const order = slots.filter((id) => id !== source)
  order.splice(order.indexOf(target) + Number(mode !== 'before'), 0, source)
  let i = 0
  const sorted = ids.map((id) => (slots.includes(id) ? order[i++] : id))
  stages(sorted, edges)
  return { ids: sorted, after: edges }
}

function statusBadgeVariant(status?: string): BadgeVariant {
  if (['done', 'completed', 'passed'].includes(status ?? '')) return 'success'
  if (['current', 'active', 'in_progress'].includes(status ?? '')) return 'brand'
  if (['blocked', 'failed'].includes(status ?? '')) return 'destructive'
  return 'compactMuted'
}

const COL_STRIDE = 268
const ROW_STRIDE = 226
const CARD_W = 232
const CARD_H = 204

export function Board({ snap }: { snap: Snapshot }) {
  const ui = useContext(UI)
  const { busy, run } = useTask()
  const items = activeCards(snap)
  const byId = snap.work_board?.items ?? {}
  const revision = snap.work_board?.flow_revision
  const [moving, move] = useState<{ id: string; revision?: string }>()
  const [preview, show] = useState<ReturnType<typeof moveStage>>()
  const [editing, edit] = useState<Partial<Card>>()
  const [error, warn] = useState('')
  const ids = items.map((c) => c.id)
  const edges = dependencies(items)
  const graph = preview ?? { ids, after: edges }
  let groups: string[][]
  try {
    groups = stages(graph.ids, graph.after)
  } catch (e) {
    return (
      <p role="alert" className="p-4 text-xs text-destructive">
        {String(e)}
      </p>
    )
  }

  const coords = new Map<string, { x: number; y: number }>()
  groups.forEach((group, col) =>
    group.forEach((id, row) => coords.set(id, { x: col * COL_STRIDE, y: row * ROW_STRIDE }))
  )

  function reset() {
    move(undefined)
    show(undefined)
  }

  function submit(body: object) {
    void run(async () => {
      warn('')
      try {
        await api('assignments', body)
        edit(undefined)
        ui.refresh()
      } catch (e) {
        if (e instanceof ApiError && (e.status === 409 || /revision|stale/i.test(e.message))) {
          warn('Board changed. Review the refreshed flow and retry.')
          ui.refresh()
        } else throw e
      } finally {
        reset()
      }
    })
  }

  function place(target: string, mode: Mode) {
    if (!moving || moving.id === target) return
    if (moving.revision !== revision) {
      warn('Board changed. Select the assignment again.')
      reset()
      ui.refresh()
      return
    }
    show(moveStage(ids, edges, moving.id, target, mode))
    submit({
      action: 'move',
      id: moving.id,
      target_id: target,
      mode,
      flow_revision: moving.revision
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3.5 py-2">
        <Button
          word="New"
          label="New assignment"
          variant="default"
          size="toolbar"
          onClick={() => edit({ title: '' })}
        />
        {moving ? (
          <div className="flex items-center gap-1.5">
            <Badge variant="brand">Move {moving.id}</Badge>
            <Button
              word="Cancel"
              label="Cancel move"
              variant="ghost"
              size="toolbar"
              onClick={reset}
            />
          </div>
        ) : (
          <small className="text-xs text-muted-foreground">
            Drag a card or click Grip to reorder sequential and parallel stages.
          </small>
        )}
        <Badge variant="compactMuted" className="ml-auto">
          {items.length} {items.length === 1 ? 'assignment' : 'assignments'}
        </Badge>
      </div>

      {error && (
        <div className="border-b border-destructive/25 bg-destructive/10 px-3.5 py-2">
          <p role="alert" className="text-xs font-medium text-destructive">
            {error}
          </p>
        </div>
      )}

      {editing && (
        <div className="mx-3.5 mt-3 shrink-0 space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs">
          <Input
            aria-label="Assignment title"
            value={editing.title}
            placeholder="Assignment title"
            onChange={(e) => edit({ ...editing, title: e.target.value })}
          />
          <Textarea
            rows={2}
            aria-label="Description"
            placeholder="Scope, deliverables, or acceptance notes…"
            value={editing.description ?? ''}
            onChange={(e) => edit({ ...editing, description: e.target.value })}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              word="Cancel"
              label="Cancel edit"
              variant="ghost"
              size="toolbar"
              onClick={() => edit(undefined)}
            />
            <Button
              word="Save"
              label="Save assignment"
              variant="default"
              size="toolbar"
              disabled={!editing.title?.trim() || busy}
              onClick={() =>
                submit({
                  action: 'upsert',
                  id: editing.id,
                  title: editing.title,
                  description: editing.description
                })
              }
            />
          </div>
        </div>
      )}

      <div className="dag-canvas scrollbar-sleek min-h-0 flex-1 overflow-auto">
        {graph.ids.length === 0 ? (
          <div className="empty">
            <Kanban className="size-7 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">No assignments on the board</p>
            <p className="text-xs text-muted-foreground">
              Create an assignment or ask the Manager to decompose the goal.
            </p>
          </div>
        ) : (
          <div
            className="flow"
            style={{
              width: Math.max(1, groups.length) * COL_STRIDE,
              height: Math.max(1, ...groups.map((g) => g.length)) * ROW_STRIDE
            }}
          >
            <svg width="100%" height="100%" aria-label="Assignment dependencies">
              {graph.ids.flatMap((id) =>
                graph.after[id].map((p) => {
                  const a = coords.get(p)!
                  const b = coords.get(id)!
                  const yMidA = a.y + CARD_H / 2
                  const yMidB = b.y + CARD_H / 2
                  return (
                    <g key={JSON.stringify([p, id])}>
                      <path
                        data-edge={p + '→' + id}
                        d={`M${a.x + CARD_W} ${yMidA} C${a.x + CARD_W + 22} ${yMidA} ${b.x - 22} ${yMidB} ${b.x} ${yMidB}`}
                      />
                      <circle
                        cx={b.x}
                        cy={yMidB}
                        r={3}
                        fill="var(--orch-brand)"
                        stroke="none"
                      />
                    </g>
                  )
                })
              )}
            </svg>

            {graph.ids.map((id) => {
              const c = byId[id]
              const pos = coords.get(id)!
              const start = () => {
                move({ id, revision })
                warn('')
              }
              const isMoving = moving?.id === id

              return (
                <section
                  key={id}
                  data-moving={isMoving}
                  style={{ left: pos.x, top: pos.y, width: CARD_W, height: CARD_H }}
                  draggable={!busy}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', id)
                    start()
                  }}
                  onDragEnd={() => move(undefined)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault()
                    const r = e.currentTarget.getBoundingClientRect()
                    const x = (e.clientX - r.left) / r.width
                    place(id, x < 0.33 ? 'before' : x > 0.67 ? 'after' : 'parallel')
                  }}
                  className={cn(
                    'absolute flex flex-col justify-between rounded-xl border bg-card p-3 text-card-foreground shadow-xs transition-[border-color,box-shadow]',
                    isMoving
                      ? 'border-orch-brand ring-2 ring-orch-brand/30'
                      : 'border-border hover:border-muted-foreground/35'
                  )}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <Button
                        icon={GripVertical}
                        label={'Move ' + id}
                        variant="ghost-muted"
                        size="icon-xs"
                        className="cursor-grab"
                        onClick={start}
                      />
                      <span className="truncate font-mono text-2xs text-muted-foreground">
                        {id}
                      </span>
                      {c.status && (
                        <Badge variant={statusBadgeVariant(c.status)} className="ml-auto">
                          {c.status}
                        </Badge>
                      )}
                      <Button
                        icon={Pencil}
                        label={'Edit ' + id}
                        variant="ghost-muted"
                        size="icon-xs"
                        onClick={() => edit(c)}
                      />
                    </div>

                    <strong className="line-clamp-2 block text-[13px] font-semibold leading-snug text-foreground">
                      {c.title}
                    </strong>

                    {c.assignees && c.assignees.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {c.assignees.map((who) => (
                          <Badge key={who} variant="compactMuted" className="gap-1">
                            <span className="size-1.5 rounded-full bg-(--role-worker)" />
                            {who}
                          </Badge>
                        ))}
                      </div>
                    )}

                    {c.description && (
                      <p className="line-clamp-2 text-xs leading-snug text-muted-foreground">
                        {c.description}
                      </p>
                    )}
                  </div>

                  {moving && moving.id !== id ? (
                    <div className="grid grid-cols-3 gap-1 border-t border-border pt-2">
                      {(['before', 'parallel', 'after'] as const).map((mode) => (
                        <span
                          key={mode}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            place(id, mode)
                          }}
                        >
                          <Button
                            word={mode}
                            label={'Move ' + moving.id + ' ' + mode + ' ' + id}
                            variant="outline"
                            size="xs"
                            className="w-full px-1 text-2xs capitalize"
                            onClick={() => place(id, mode)}
                          />
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1 border-t border-border/70 pt-2">
                      <Button
                        icon={Network}
                        label={'Open rubric for ' + id}
                        variant="ghost-muted"
                        size="icon-xs"
                        onClick={() => ui.rubric(id)}
                      />
                      <Mirror
                        snap={snap}
                        assignment={id}
                        label={'Mirror assignment ' + id}
                      />
                      {c.artifacts?.slice(0, 3).map((path) => (
                        <Button
                          key={path}
                          icon={FileText}
                          label={'Open ' + path}
                          variant="ghost-muted"
                          size="icon-xs"
                          onClick={() => ui.file(path)}
                        />
                      ))}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
        <Comparisons snap={snap} />
      </div>
    </div>
  )
}
