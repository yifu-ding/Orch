import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Columns2, FileText, GripVertical, Kanban, Network, Plus } from 'lucide-react'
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
import { toggleWorkspaceBoard } from '@/components/sidebar/workspace-board/surface/workspace-board-open-state'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson, OrchHttpError, sendOrchCommand } from '../../orch-bridge/orch-url'
import { hideDone, dependencies, moveStage, stages, type Assignment, type MoveMode } from './assignment-dag'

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

// The shared catalog is outside this module. Supply localized defaults for new Orch keys.
export function useBoardTranslation(scope = 'board') {
  const translate = useTranslate()
  const chinese = getUiLanguageTag()?.startsWith('zh')
  return (key: string, english: string, zh: string) =>
    translate('orch.' + scope + '.' + key, chinese ? zh : english)
}

const WIDTH = 308
const ESTIMATED_HEIGHT = 180
const COLUMN = WIDTH + 52

function statusVariant(status: string) {
  if (['done', 'completed', 'passed'].includes(status)) return 'success'
  if (['current', 'active', 'in_progress'].includes(status)) return 'default'
  if (['blocked', 'failed'].includes(status)) return 'destructive'
  return 'compactMuted'
}

type Position = { x: number; y: number }

function wire(from: Position, to: Position) {
  const x = from.x + WIDTH
  const y = from.y
  const end = to.y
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
  const t = useBoardTranslation()
  const canvas = useRef<HTMLDivElement>(null)
  const [heights, setHeights] = useState<Record<string, number>>({})
  const membership = JSON.stringify(graph.ids)
  useLayoutEffect(() => {
    if (!canvas.current) return
    const observer = new ResizeObserver(entries => {
      setHeights(previous => {
        const next = { ...previous }
        let changed = false
        for (const entry of entries) {
          const element = entry.target as HTMLElement
          const id = element.dataset.assignmentId
          if (id && element.offsetHeight && next[id] !== element.offsetHeight) {
            next[id] = element.offsetHeight
            changed = true
          }
        }
        return changed ? next : previous
      })
    })
    canvas.current.querySelectorAll('[data-assignment-id]').forEach(card => observer.observe(card))
    return () => observer.disconnect()
  }, [membership])
  let columns: string[][]
  try {
    columns = stages(graph.ids, graph.after)
  } catch {
    return <p role="alert" className="p-4 text-sm text-destructive">{t('invalid', 'Check for circular or missing dependencies.', '请检查循环或缺失的依赖关系。')}</p>
  }
  const coords = new Map<string, Position>()
  let height = 0
  columns.forEach((column, col) => {
    let top = 20
    for (const id of column) {
      const cardHeight = heights[id] ?? ESTIMATED_HEIGHT
      coords.set(id, { x: 20 + col * COLUMN, y: top + cardHeight / 2 })
      top += cardHeight + 24
    }
    height = Math.max(height, top)
  })
  return (
    <div
      ref={canvas}
      className="relative"
      style={{
        width: columns.length * COLUMN,
        height
      }}
    >
      <svg
        aria-label={t('dependencyGraph', 'Assignment dependencies', '任务依赖关系')}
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
                <circle cx={to.x} cy={to.y} r={3} fill="currentColor" />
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
  const t = useBoardTranslation()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const pid = props.projectId ?? activeProjectId
  const snapshot = stateSnapshotsByProject[pid]
  if (!pid) return <p className="p-4 text-sm text-muted-foreground">{t('choose', 'Choose a project.', '请选择项目。')}</p>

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
  const t = useBoardTranslation()
  const title = t('title', 'Assignment Board', '任务板')
  const [showDone, setShowDone] = useState(true)
  const [detailsId, setDetailsId] = useState('')
  const statusText = (status = 'pending') => {
    const labels: Record<string, string> = {
      current: '进行中', active: '活跃', in_progress: '进行中', running: '运行中',
      pending: '待开始', queued: '排队中', done: '已完成', completed: '已完成',
      passed: '已通过', failed: '失败', blocked: '受阻', cancelled: '已取消', paused: '已暂停', review: '评审', 'in-progress': '进行中'
    }
    if (!labels[status]) return t('other', 'Other', '其他')
    return t('states.' + status, status.replaceAll('_', ' '), labels[status])
  }
  const modes = {
    before: t('before', 'before', '之前'),
    parallel: t('parallel', 'parallel', '并行'),
    after: t('after', 'after', '之后')
  }
  const [notifyManager, setNotifyManager] = useState(false)
  const [moving, setMoving] = useState<Move>()
  const [preview, setPreview] = useState<{ revision: string; graph: Graph }>()
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<((translate: ReturnType<typeof useBoardTranslation>) => string) | null>(null)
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
            <span role="alert">{t('loadError', 'Could not load assignments.', '无法加载任务。')}</span>
            <Button size="sm" variant="outline" onClick={() => void refreshOrchProjectState(projectId)}>
              {t('retry', 'Retry', '重试')}
            </Button>
          </>
        ) : t('loading', 'Loading assignments…', '正在加载任务…')}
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
  const details = cards[detailsId]
  const fullGraph = preview?.revision === revision ? preview.graph : { ids, after }

  const graph = showDone ? fullGraph : hideDone(fullGraph, cards)

  function edit(item?: Assignment) {
    setDetailsId('')
    setNotifyManager(false)
    setMoving(undefined)
    setError(null)
    setDraft({
      id: item?.id,
      title: item?.title ?? '',
      description: item?.description ?? '',
      flow_revision: board?.flow_revision
    })
  }

  function closeEditor() {
    setDraft(undefined)
    setError(null)
  }

  async function refreshConflict() {
    setPreview(undefined)
    const refreshed = await refreshOrchProjectState(projectId)
    if (refreshed === null) {
      setError(() => t => t('refreshError', 'Board changed. Could not refresh the board. Reload to continue.', '任务板已更改，刷新失败。请重新加载。'))
      return
    }
    if (draft) {
      // Preserve typed text. Only another explicit Save may use the new revision.
      const latest = refreshed.work_board as WorkBoard | undefined
      const current = draft.id ? latest?.items[draft.id] : undefined
      if (draft.id && (!current || current.status === 'dropped')) {
        setError(() => t => t('removed', 'This assignment was removed. Copy your draft before closing.', '任务已移除，请在关闭前复制草稿。'))
        return
      }
      setDraft({ ...draft, flow_revision: latest?.flow_revision })
      const summary = current ? [current.title, current.description].filter(Boolean).join(' — ') : ''
      setError(() => t => t('review', 'Board changed. Review your draft before saving again.', '任务板已更新，请核对草稿后重新保存。') + (summary ? ' · ' + summary : ''))
    } else {
      setError(() => t => t('retryFlow', 'Board changed. Review the refreshed flow and retry.', '任务板已更新，请核对流程后重试。'))
    }
  }

  async function submit(body: BoardAction) {
    if (busy) return
    setBusy(true)
    setError(null)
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
            text: t('created', 'New assignment created on Assignment Board: ', '任务板已创建新任务：') + body.title
          }, projectId)
        } catch (error) {
          setError(() => t => t('notifyError', 'Assignment saved. Could not notify Manager. ' + String(error), '任务已保存，但未能通知管理者。'))
        }
      }
      if ((await refreshOrchProjectState(projectId)) === null) {
        setError(() => t => t('refreshSaved', 'Saved. Could not refresh the board. Reload to continue.', '已保存，刷新失败。请重新加载。'))
      }
    } catch (err) {
      if (err instanceof OrchHttpError && (err.status === 409 || /stale|flow_revision/i.test(err.message))) {
        await refreshConflict()
      } else {
        setError(() => t => t('saveError', err instanceof Error ? err.message : String(err), '无法保存任务，请重试。'))
      }
    } finally {
      setBusy(false)
      setPreview(undefined)
    }
  }

  function place(target: string, mode: MoveMode) {
    if (!moving || busy || moving.id === target) return
    if (moving.flow_revision === revision) {
      try {
        setPreview({ revision, graph: moveStage(ids, after, moving.id, target, mode) })
      } catch {
        setError(() => t => t('invalidMove', 'Invalid move. Check dependencies.', '移动无效，请检查依赖项。'))
        return
      }
    }
    void submit({ action: 'move', ...moving, target_id: target, mode })
  }

  const alert = error && (
    <p role="alert" className="px-3 py-2 text-xs wrap-anywhere text-destructive">{error(t)}</p>
  )

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      aria-label={title}
      aria-busy={busy}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/20 px-3 py-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        <Button variant="default" size="sm" disabled={busy} onClick={() => edit()}>
          <Plus /> {t('new', 'New assignment', '新建任务')}
        </Button>
        <Button size="sm" variant="outline" onClick={toggleWorkspaceBoard}>
          <Kanban /> {t('kanban', 'Kanban', '看板')}
        </Button>
        <Button size="sm" variant="outline" aria-pressed={showDone} onClick={() => {
          setMoving(undefined)
          setShowDone(!showDone)
        }}>{showDone ? t('hideDone', 'Hide Done', '隐藏已完成') : t('showDone', 'Show Done', '显示已完成')}</Button>
        <Badge className="ml-auto sm:order-last" variant="compactMuted">
          {graph.ids.length} {graph.ids.length === 1 ? t('one', 'assignment', '个任务') : t('many', 'assignments', '个任务')}
        </Badge>
        {moving ? (
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="truncate font-medium">{t('moving', 'Moving ', '正在移动 ')}{moving.id}</span>
            <Button size="sm" variant="outline" onClick={() => setMoving(undefined)}>{t('cancelMove', 'Cancel move', '取消移动')}</Button>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">
            {t('drag', 'Drag a card or tap its grip to choose where it goes.', '拖动卡片或点击手柄选择位置。')}
          </span>
        )}
      </div>
      {!draft && alert}
      {details && (
        <Dialog open onOpenChange={open => { if (!open) setDetailsId('') }}>
          <DialogContent size="form" phoneSheet scrollable className="wrap-anywhere">
            <DialogHeader>
              <DialogTitle>{details.title}</DialogTitle>
              <DialogDescription className="whitespace-pre-wrap">
                {details.description || t('noDescription', 'No description', '暂无描述')}
              </DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-[auto_1fr] items-center gap-3 text-sm [&_dt]:text-muted-foreground">
              <dt>{t('status', 'Status', '状态')}</dt>
              <dd><Badge variant={statusVariant(details.status || 'pending')}>{statusText(details.status)}</Badge></dd>
              <dt>{t('workers', 'Workers', '执行者')}</dt>
              <dd className="flex flex-wrap gap-1">{details.assignees?.length ? details.assignees.map(id =>
                <Button key={id} size="xs" variant="outline" className="rounded-full" disabled={!onOpenAgentChat}
                  onClick={() => { setDetailsId(''); onOpenAgentChat?.(id) }}>{id}</Button>) : t('none', 'None', '无')}</dd>
              <dt className={after[details.id]?.length === 1 ? 'sr-only' : ''}>{t('dependencies', 'Dependencies', '依赖项')}</dt>
              <dd className="flex min-w-0 flex-wrap gap-1">{after[details.id]?.length ? after[details.id].map(id =>
                <Button key={id} size="xs" variant="secondary" disabled={!cards[id]} className="h-auto max-w-full whitespace-normal text-left"
                  onClick={() => setDetailsId(id)}>{[after[details.id]?.length === 1 && t('dependencies', 'Dependencies', '依赖项'), id, cards[id]?.title].filter(Boolean).join(' · ')}</Button>) : t('none', 'None', '无')}</dd>
            </dl>
            <DialogFooter>
              <Button variant="outline" disabled={!onOpenRubric} onClick={() => {
                setDetailsId('')
                onOpenRubric?.(details.id)
              }}>{t('rubric', 'Rubric', '评分标准')}</Button>
              <Button disabled={busy} onClick={() => edit(details)}>{t('edit', 'Edit', '编辑')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {draft && (
        <Dialog open onOpenChange={(open) => { if (!open) closeEditor() }}>
          <DialogContent size="form" phoneSheet scrollable busy={busy}>
            <DialogHeader>
              <DialogTitle>{draft.id ? t('editTitle', 'Edit assignment', '编辑任务') : t('new', 'New assignment', '新建任务')}</DialogTitle>
              <DialogDescription>{t('describe', 'Give the team a clear title and describe the deliverable.', '请填写清晰的标题并描述交付内容。')}</DialogDescription>
            </DialogHeader>
            <form className="grid gap-3" onSubmit={(event) => {
              event.preventDefault()
              if (draft.title.trim()) void submit({ action: 'upsert', ...draft, title: draft.title.trim() })
            }}>
              <label className="grid gap-1.5 text-sm">
                {t('name', 'Assignment title', '任务标题')}
                <Input
                  required
                  disabled={busy}
                  value={draft.title}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
              </label>
              <label className="grid gap-1.5 text-sm">
                {t('description', 'Description', '描述')}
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
                  {t('notify', 'Notify Manager', '通知管理者')}
                </label>
              )}
              {alert}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={busy} onClick={closeEditor}>
                  {t('cancel', 'Cancel', '取消')}
                </Button>
                <Button type="submit" disabled={busy || !draft.title.trim()}>{t('save', 'Save assignment', '保存任务')}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/10">
        {!graph.ids.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <Kanban className="size-7 text-muted-foreground" />
            <p className="text-sm font-medium">{items.length ? t('allHidden', 'All assignments are done', '所有任务已完成') : t('empty', 'No assignments on the board', '暂无任务')}</p>
            <p className="text-xs text-muted-foreground">
              {!items.length && t('hint', 'Create an assignment or ask the Manager to break down the goal.', '创建任务或请管理者分解目标。')}
            </p>
          </div>
        ) : (
          <FlowCanvas graph={graph} renderCard={(id, pos) => {
            const card = cards[id]
            const selected = moving?.id === id
            function start() {
              setMoving({ id, flow_revision: revision })
              setError(null)
            }
            return (
              <Card
                size="sm"
                key={id}
                role="group"
                aria-label={id + ' · ' + card.title}
                data-moving={selected}
                data-assignment-id={id}
                style={{ left: pos.x, top: pos.y, width: WIDTH, transform: 'translateY(-50%)' }}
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
                    aria-label={t('moveLabel', 'Move ', '移动 ') + id}
                    aria-pressed={selected}
                    title={t('moveTitle', 'Move assignment', '移动任务')}
                    disabled={busy}
                    onClick={start}
                  >
                    <GripVertical />
                  </Button>
                  <span className="mr-auto truncate font-mono text-xs text-muted-foreground" title={id}>
                    {id}
                  </span>
                  {card.status && <Badge variant={statusVariant(card.status)}>{statusText(card.status)}</Badge>}
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => setDetailsId(id)}>
                    {t('details', 'Details', '详情')}
                  </Button>
                </div>
                <div className="space-y-1 overflow-hidden">
                  <h3 className="line-clamp-2 text-[13px] font-medium leading-snug wrap-anywhere" title={card.title}>
                    {card.title}
                  </h3>
                  {!!card.assignees?.length && (
                    <div className="scrollbar-sleek flex gap-1 overflow-x-auto">
                      {card.assignees.map((agent) => (
                        <Button
                          key={agent}
                          variant="secondary-pill"
                          className="h-5 shrink-0 rounded-full bg-muted px-2 text-[11px] font-normal text-muted-foreground"
                          size="xs"
                          aria-label={t('chat', 'Open chat with ', '打开对话 ') + agent}
                          disabled={!onOpenAgentChat}
                          onClick={() => onOpenAgentChat?.(agent)}
                        >
                          {agent}
                        </Button>
                      ))}
                    </div>
                  )}
                  {card.description?.trim() && <p className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">
                    {card.description}
                  </p>}
                </div>
                {moving && !selected ? (
                  <div className="grid grid-cols-3 gap-1 border-t pt-2">
                    {(['before', 'parallel', 'after'] as const).map((mode) => (
                      <Button
                        key={modes[mode]}
                        variant="outline"
                        size="sm"
                        className="px-1 text-xs capitalize max-md:h-11"
                        aria-label={[t('move', 'Move', '移动'), moving.id, modes[mode], id].join(' ')}
                        onClick={() => place(id, mode)}
                        onDrop={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          place(id, mode)
                        }}
                      >
                        {modes[mode]}
                      </Button>
                    ))}
                  </div>
                ) : (
                  <div className="scrollbar-sleek flex items-center gap-1 overflow-x-auto border-t pt-2">
                    <Button
                      variant="ghost-muted"
                      size="sm"
                      className="text-xs"
                      aria-label={t('openRubric', 'Open rubric for ', '打开评分标准 ') + id}
                      disabled={!onOpenRubric}
                      onClick={() => onOpenRubric?.(id)}
                    >
                      <Network /> {t('rubric', 'Rubric', '评分标准')}
                    </Button>
                    <Button
                      variant="ghost-muted"
                      size="sm"
                      className="text-xs"
                      aria-label={t('openMirror', 'Mirror assignment ', '镜像任务 ') + id}
                      disabled={!onOpenMirror}
                      onClick={() => onOpenMirror?.({ assignmentId: id })}
                    >
                      <Columns2 /> {t('mirror', 'Mirror', '镜像')}
                    </Button>
                    {card.artifacts?.map((path) => (
                      <Button
                        key={path}
                        variant="ghost-muted"
                        size="icon-sm"
                        title={path}
                        aria-label={t('open', 'Open ', '打开 ') + path}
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
