import { ReportButton } from '../ReportButton'
import {
  ORCH_SHOW_DONE_STORAGE_KEY,
  readOrchBooleanPreference,
  writeOrchBooleanPreference
} from '../orch-ui-primitives'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bell,
  Check,
  Columns2,
  GripVertical,
  Kanban,
  ListFilter,
  Network,
  Pencil,
  Plus
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson, OrchHttpError } from '../../orch-bridge/orch-url'
import { OrchNativeKanbanBoard } from '@/components/sidebar/workspace-board/surface/WorkspaceKanbanDrawerContent'
import {
  consumePendingOrchBoardAssignmentId,
  consumeRequestedOrchBoardViewMode,
  OPEN_ORCH_ASSIGNMENT_DETAIL_EVENT,
  subscribeRequestedOrchBoardViewMode
} from '../orch-tab-actions'
import {
  assignmentLane,
  dependencies,
  hideDone,
  moveStage,
  stages,
  transitiveReduction,
  type Assignment,
  type MoveMode
} from './assignment-dag'

export type OrchAssignmentBoardTabProps = {
  projectId?: string
  onOpenRubric?: (assignmentId: string) => void
  onOpenMirror?: (opts?: { workerId?: string; assignmentId?: string }) => void
  onOpenFile?: (relPath: string) => void
  onOpenAgentChat?: (agentId: string) => void
}

type WorkBoard = { items: Record<string, Assignment>; flow_revision: string }
type Draft = {
  id?: string
  title: string
  description: string
  flow_revision?: string
  assignees?: string[]
  flow_after?: string[]
}
type Graph = ReturnType<typeof moveStage>
type Move = { id: string; flow_revision: string }
type DropEdge = 'left' | 'right' | 'top' | 'bottom'
type DropTarget = { targetId: string; mode: MoveMode; edge: DropEdge }
type BoardAction =
  | (Draft & { action: 'upsert' })
  | { action: 'upsert'; id: string; status: ReturnType<typeof assignmentLane>; flow_revision?: string }
  | { action: 'upsert'; id: string; flow_after: string[]; flow_revision?: string }
  | (Move & { action: 'move'; target_id: string; mode: MoveMode })

// The shared catalog is outside this module. Supply localized defaults for new Orch keys.
export function useBoardTranslation(scope = 'board') {
  const translate = useTranslate()
  const chinese = useIntlLocale().toLowerCase().startsWith('zh')
  return (key: string, english: string, zh: string) =>
    translate('orch.' + scope + '.' + key, chinese ? zh : english)
}

export const DAG_CARD_WIDTH = 288
export const DAG_CARD_MAX_HEIGHT = 208
const WIDTH = DAG_CARD_WIDTH
const GAP = 24
const ESTIMATED_HEIGHT = 112
const COLUMN = WIDTH + GAP

type CardWithOptionalBody = Assignment & {
  detail?: string
  notes?: string
  goal?: string
}

export function formatBoardCardDescriptionPreview(card: CardWithOptionalBody | undefined): string {
  if (!card) return ''
  const raw = [card.description, card.detail, card.notes, card.goal].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  )
  if (!raw) return ''
  return raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, ' $1 ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function statusVariant(status: string) {
  if (['done', 'completed', 'passed'].includes(status)) return 'success'
  if (['current', 'active', 'in_progress'].includes(status)) return 'default'
  if (['blocked', 'failed'].includes(status)) return 'destructive'
  return 'compactMuted'
}

function computeDropEdge(
  clientX: number,
  clientY: number,
  rect: DOMRect
): { mode: MoveMode; edge: DropEdge } {
  const relX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5
  const relY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5
  if (relX < 0.25) return { mode: 'before', edge: 'left' }
  if (relX > 0.75) return { mode: 'after', edge: 'right' }
  return { mode: 'parallel', edge: relY < 0.5 ? 'top' : 'bottom' }
}

type Position = { x: number; y: number }

function wire(from: Position, to: Position) {
  const x = from.x + WIDTH
  const y = from.y
  const end = to.y
  // Take long edges through the gutter above the cards they would cross.
  if (to.x - from.x > COLUMN) {
    return `M${x} ${y} h10 V8 H${to.x - 10} V${end} H${to.x}`
  }
  return `M${x} ${y} C${x + 12} ${y} ${to.x - 12} ${end} ${to.x} ${end}`
}

function FlowCanvas({
  graph,
  onSelectEdge,
  renderCard
}: {
  graph: Graph
  onSelectEdge?: (parent: string, child: string) => void
  renderCard: (id: string, position: Position) => React.JSX.Element
}) {
  const t = useBoardTranslation()
  const canvas = useRef<HTMLDivElement>(null)
  const [heights, setHeights] = useState<Record<string, number>>({})
  const membership = JSON.stringify(graph.ids)
  useLayoutEffect(() => {
    if (!canvas.current) return
    const measure = (elements: Iterable<HTMLElement>) => {
      setHeights((previous) => {
        const next = { ...previous }
        let changed = false
        for (const element of elements) {
          const id = element.dataset.assignmentId
          if (id && element.offsetHeight) {
            const clamped = Math.min(DAG_CARD_MAX_HEIGHT, element.offsetHeight)
            if (next[id] !== clamped) {
              next[id] = clamped
              changed = true
            }
          }
        }
        return changed ? next : previous
      })
    }
    const cardEls = Array.from(canvas.current.querySelectorAll<HTMLElement>('[data-assignment-id]'))
    measure(cardEls)
    const observer = new ResizeObserver((entries) => {
      measure(entries.map((entry) => entry.target as HTMLElement))
    })
    cardEls.forEach((card) => observer.observe(card))
    return () => observer.disconnect()
  }, [membership])
  let columns: string[][]
  try {
    columns = stages(graph.ids, graph.after)
  } catch {
    return (
      <p role="alert" className="p-4 text-sm text-destructive">
        {t('invalid', 'Check for circular or missing dependencies.', '请检查循环或缺失的依赖关系。')}
      </p>
    )
  }
  const coords = new Map<string, Position>()
  const columnHeights = columns.map(column => column.reduce(
    (sum, id) => sum + (heights[id] ?? ESTIMATED_HEIGHT) + 14, 14
  ))
  const height = Math.max(0, ...columnHeights)
  columns.forEach((column, col) => {
    let top = 14 + (height - columnHeights[col]) / 2
    for (const id of column) {
      const cardHeight = Math.min(DAG_CARD_MAX_HEIGHT, heights[id] ?? ESTIMATED_HEIGHT)
      coords.set(id, { x: col * COLUMN, y: top + cardHeight / 2 })
      top += cardHeight + 14
    }
  })
  const canvasWidth =
    columns.length > 0 ? columns.length * WIDTH + Math.max(0, columns.length - 1) * GAP : 0
  return (
    <div
      ref={canvas}
      className="relative my-auto shrink-0"
      style={{
        width: canvasWidth,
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
        {(() => {
          const reduced = transitiveReduction(graph)
          return reduced.ids.flatMap((id) =>
            (reduced.after[id] ?? []).map((parent) => {
              const from = coords.get(parent)
              const to = coords.get(id)
              if (!from || !to) return null
              const edge = parent + '→' + id
              const d = wire(from, to)
              return (
                <g key={edge} className="group/edge">
                  <path
                    data-edge={edge}
                    d={d}
                    className="transition-colors group-hover/edge:stroke-destructive"
                  />
                  <circle
                    cx={to.x}
                    cy={to.y}
                    r={3}
                    fill="currentColor"
                    className="transition-colors group-hover/edge:fill-destructive"
                  />
                  {onSelectEdge && (
                    <path
                      d={d}
                      stroke="transparent"
                      strokeWidth={14}
                      data-testid={`board-edge-hit-${parent}-${id}`}
                      className="pointer-events-auto cursor-pointer"
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelectEdge(parent, id)
                      }}
                    >
                      <title>{t('removeEdgeHint', `Click to remove link: ${parent} → ${id}`, `点击删除连接：${parent} → ${id}`)}</title>
                    </path>
                  )}
                </g>
              )
            })
          )
        })()}
      </svg>
      {columns.flat().map((id) => renderCard(id, coords.get(id)!))}
    </div>
  )
}

export function OrchAssignmentBoardTab(props: OrchAssignmentBoardTabProps): React.JSX.Element {
  const t = useBoardTranslation()
  const { activeProjectId, projects, stateSnapshotsByProject } = useOrchHubStore()
  const pid = props.projectId ?? activeProjectId
  const snapshot = stateSnapshotsByProject[pid]
  if (!pid) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {t('choose', 'Choose a project.', '请选择项目。')}
      </p>
    )
  }
  const projectRoster = projects?.find((p) => p.id === pid)?.roster

  // Never carry a pending drag or a draft to a different project's board.
  return (
    <TooltipProvider>
      <ProjectBoard
        key={pid}
        {...props}
        projectId={pid}
        snapshot={snapshot}
        projectRoster={projectRoster}
      />
    </TooltipProvider>
  )
}

function ProjectBoard({
  projectId,
  snapshot,
  projectRoster,
  onOpenRubric,
  onOpenMirror,
  onOpenAgentChat
}: OrchAssignmentBoardTabProps & {
  projectId: string
  snapshot?: Record<string, unknown>
  projectRoster?: ReadonlyArray<{ id?: string; role?: string }>
}) {
  const t = useBoardTranslation()
  const title = t('title', 'Assignment Board', '任务板')
  const [initialPendingAssignment] = useState<string>(
    () => consumePendingOrchBoardAssignmentId(projectId) ?? ''
  )
  const [viewMode, setViewMode] = useState<'assignment' | 'kanban'>(() => {
    const requestedMode = consumeRequestedOrchBoardViewMode(projectId)
    if (initialPendingAssignment) return 'assignment'
    return requestedMode === 'kanban' ? 'kanban' : 'assignment'
  })
  const [showChildren, setShowChildren] = useState(false)
  const [showDone, setShowDone] = useState<boolean>(() =>
    readOrchBooleanPreference(ORCH_SHOW_DONE_STORAGE_KEY, false)
  )
  const [detailsId, setDetailsId] = useState(initialPendingAssignment)
  const [detailsDraft, setDetailsDraft] = useState<Draft>()
  const [createDraft, setCreateDraft] = useState<Draft>()
  const [moving, setMoving] = useState<Move>()
  const [edgeToDelete, setEdgeToDelete] = useState<{ parent: string; child: string } | null>(null)
  const [draggingId, setDraggingId] = useState('')
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const [preview, setPreview] = useState<{ revision: string; graph: Graph }>()
  const [busy, setBusy] = useState(false)
  const [hasUnnotifiedEdits, setHasUnnotifiedEdits] = useState(false)
  const [notifyFeedback, setNotifyFeedback] = useState(false)
  const [error, setError] = useState<((translate: ReturnType<typeof useBoardTranslation>) => string) | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false)
  const boardScrollRef = useRef<HTMLDivElement>(null)
  const lastScrollResetKeyRef = useRef<string>('')

  useEffect(() => {
    return subscribeRequestedOrchBoardViewMode((req) => {
      if (!req.projectId || req.projectId === projectId) {
        setViewMode(req.mode === 'kanban' ? 'kanban' : 'assignment')
      }
    })
  }, [projectId])

  useEffect(() => {
    const handleOpenDetail = (event: Event) => {
      const detail = (
        event as CustomEvent<{ assignmentId?: string; projectId?: string } | undefined>
      ).detail
      const nextId = detail?.assignmentId?.trim()
      if (!nextId) return
      if (detail?.projectId && detail.projectId !== projectId) return
      consumePendingOrchBoardAssignmentId(projectId)
      setViewMode('assignment')
      setCreateDraft(undefined)
      setDetailsDraft(undefined)
      setError(null)
      setDetailsId(nextId)
    }
    window.addEventListener(OPEN_ORCH_ASSIGNMENT_DETAIL_EVENT, handleOpenDetail)
    return () => window.removeEventListener(OPEN_ORCH_ASSIGNMENT_DETAIL_EVENT, handleOpenDetail)
  }, [projectId])

  useLayoutEffect(() => {
    const el = boardScrollRef.current
    if (!el) return
    const resetKey = `${projectId}:${viewMode}`
    if (lastScrollResetKeyRef.current !== resetKey) {
      lastScrollResetKeyRef.current = resetKey
      el.scrollLeft = 0
    }
    const checkOverflow = () => {
      setHasHorizontalOverflow(el.scrollWidth - el.clientWidth - el.scrollLeft > 2)
    }
    checkOverflow()
    const observer = new ResizeObserver(checkOverflow)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [viewMode, projectId, snapshot])

  const statusText = (status = 'pending') => {
    const labels: Record<string, string> = {
      current: '进行中',
      active: '活跃',
      in_progress: '进行中',
      running: '运行中',
      pending: '待开始',
      queued: '排队中',
      done: '已完成',
      completed: '已完成',
      passed: '已通过',
      failed: '失败',
      blocked: '受阻',
      cancelled: '已取消',
      paused: '已暂停',
      review: '评审',
      'in-progress': '进行中'
    }
    if (!labels[status]) return t('other', 'Other', '其他')
    return t('states.' + status, status.replaceAll('_', ' '), labels[status])
  }
  const modes = {
    before: t('before', 'before', '之前'),
    parallel: t('parallel', 'parallel', '并行'),
    after: t('after', 'after', '之后')
  }

  useEffect(() => {
    if (snapshot) return
    void refreshOrchProjectState(projectId).then((state) => setLoadFailed(!state))
  }, [projectId, snapshot])

  useEffect(() => {
    if (!moving) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMoving(undefined)
        setDraggingId('')
        setDropTarget(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [moving])

  useEffect(() => {
    if (!notifyFeedback) return
    const timer = window.setTimeout(() => setNotifyFeedback(false), 3000)
    return () => window.clearTimeout(timer)
  }, [notifyFeedback])

  if (!snapshot) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        {loadFailed ? (
          <>
            <span role="alert">{t('loadError', 'Could not load assignments.', '无法加载任务。')}</span>
            <Button size="toolbar" variant="outline" onClick={() => void refreshOrchProjectState(projectId)}>
              {t('retry', 'Retry', '重试')}
            </Button>
          </>
        ) : (
          <span className="inline-flex items-center gap-2">
            <LoadingSpinner className="size-3.5" />
            {t('loading', 'Loading assignments…', '正在加载任务…')}
          </span>
        )}
      </div>
    )
  }

  const board = snapshot.work_board as WorkBoard | undefined
  const revision = board?.flow_revision ?? ''
  const cards = board?.items ?? {}
  const milestones = Array.isArray(snapshot.milestones)
    ? (snapshot.milestones as Array<{ id?: string; title?: string; status?: string }>)
    : []
  const milestoneById = new Map(
    milestones.filter((m): m is { id: string; title?: string; status?: string } => Boolean(m?.id)).map((m) => [m.id, m])
  )
  const items = Object.values(cards)
    .filter((item) => item.status !== 'dropped')
    .sort((a, b) => a.order - b.order)
  const ids = items.map((item) => item.id)
  const after = dependencies(items)
  const details = cards[detailsId]
  const fullGraph = preview?.revision === revision ? preview.graph : { ids, after }
  const visible = showDone ? fullGraph : hideDone(fullGraph, cards)
  const groups = new Set(items.map(card => card.parent).filter(Boolean))
  const collapsed = groups.size > 0 && !showChildren
  const roots = visible.ids.filter(id => !cards[id]?.parent)
  // Collapse only independent child rows. Never hide a prerequisite of a visible card.
  const graph = collapsed && roots.length && roots.every(id => visible.after[id].every(p => !cards[p]?.parent))
    ? { ids: roots, after: Object.fromEntries(roots.map(id => [id, visible.after[id]])) }
    : visible

  const snapshotAgents = snapshot.agents as
    | Record<string, { role?: string; status?: string; lifecycle?: string; display?: string }>
    | undefined
  const hasManager =
    snapshotAgents !== undefined
      ? Object.entries(snapshotAgents).some(
          ([id, agent]) =>
            (agent?.role === 'manager' || id === 'manager') &&
            !['closed', 'deleted', 'retired'].includes(agent?.status ?? '') &&
            (!agent?.lifecycle || agent.lifecycle === 'open')
        )
      : projectRoster !== undefined
        ? projectRoster.some((m) => m.role === 'manager' || m.id === 'manager')
        : false

  const agentDisplayById = new Map<string, string>()
  if (snapshotAgents) {
    for (const [aid, info] of Object.entries(snapshotAgents)) {
      const alias = typeof info?.alias === 'string' && info.alias.trim() ? info.alias.trim() : ''
      const disp = typeof info?.display === 'string' && info.display.trim() ? info.display.trim() : ''
      if (alias || disp) agentDisplayById.set(aid, alias || disp)
    }
  }
  if (projectRoster) {
    for (const m of projectRoster as Array<{ id?: string; role?: string; alias?: string; display?: string }>) {
      const label = (m.alias || '').trim() || (m.display || '').trim()
      if (m.id && label && !agentDisplayById.has(m.id)) {
        agentDisplayById.set(m.id, label)
      }
    }
  }
  const formatAgentLabel = (idOrName: string): string => agentDisplayById.get(idOrName) || idOrName

  const assignableAgents: string[] =
    snapshotAgents !== undefined
      ? Object.entries(snapshotAgents)
          .filter(
            ([, agent]) =>
              agent?.role === 'worker' &&
              !['closed', 'deleted', 'retired'].includes(agent?.status ?? '') &&
              (!agent?.lifecycle || agent.lifecycle === 'open')
          )
          .map(([id]) => id)
      : (projectRoster ?? [])
          .filter((m) => m.role === 'worker' && m.id)
          .map((m) => m.id!)

  const activeEditDraft = detailsDraft ?? createDraft

  function openCreateDialog() {
    setDetailsId('')
    setDetailsDraft(undefined)
    setMoving(undefined)
    setDraggingId('')
    setDropTarget(null)
    setError(null)
    setCreateDraft({
      title: '',
      description: '',
      flow_revision: board?.flow_revision,
      assignees: [],
      flow_after: []
    })
  }

  function closeCreateDialog() {
    setCreateDraft(undefined)
    setError(null)
  }

  function closeDetailsDialog() {
    setDetailsId('')
    setDetailsDraft(undefined)
    setError(null)
  }

  function startInlineDetailsEdit(item: Assignment) {
    setMoving(undefined)
    setDraggingId('')
    setDropTarget(null)
    setError(null)
    setDetailsDraft({
      id: item.id,
      title: item.title,
      description: item.description ?? '',
      flow_revision: board?.flow_revision
    })
  }

  function cancelInlineDetailsEdit() {
    setDetailsDraft(undefined)
    setError(null)
  }

  async function refreshConflict(targetDraft?: Draft) {
    setPreview(undefined)
    const refreshed = await refreshOrchProjectState(projectId)
    if (refreshed === null) {
      setError(() => (tr) => tr('refreshError', 'Board changed. Could not refresh the board. Reload to continue.', '任务板已更改，刷新失败。请重新加载。'))
      return
    }
    const draftToPreserve = targetDraft ?? activeEditDraft
    if (draftToPreserve) {
      // Preserve typed text. Only another explicit Save may use the new revision.
      const latest = refreshed.work_board as WorkBoard | undefined
      const current = draftToPreserve.id ? latest?.items[draftToPreserve.id] : undefined
      if (draftToPreserve.id && (!current || current.status === 'dropped')) {
        setError(() => (tr) => tr('removed', 'This assignment was removed. Copy your draft before closing.', '任务已移除，请在关闭前复制草稿。'))
        return
      }
      const updated = { ...draftToPreserve, flow_revision: latest?.flow_revision }
      if (detailsDraft) {
        setDetailsDraft(updated)
      } else {
        setCreateDraft(updated)
      }
      const summary = current ? [current.title, current.description].filter(Boolean).join(' — ') : ''
      setError(() => (tr) =>
        tr('review', 'Board changed. Review your draft before saving again.', '任务板已更新，请核对草稿后重新保存。') +
        (summary ? ' · ' + summary : '')
      )
    } else {
      setError(() => (tr) => tr('retryFlow', 'Board changed. Review the refreshed flow and retry.', '任务板已更新，请核对流程后重试。'))
    }
  }

  async function submit(body: BoardAction, source: 'create' | 'details' | 'board' = 'board') {
    if (busy) return
    setBusy(true)
    setError(null)
    setMoving(undefined)
    setDraggingId('')
    setDropTarget(null)
    try {
      if ((body.flow_revision ?? '') !== revision) {
        await refreshConflict(source === 'details' ? detailsDraft : source === 'create' ? createDraft : undefined)
        return
      }
      await orchFetchJson('assignments', { method: 'POST', project: projectId, body })
      if (source === 'create') {
        setCreateDraft(undefined)
      } else if (source === 'details') {
        setDetailsDraft(undefined)
      }
      setHasUnnotifiedEdits(true)
      setNotifyFeedback(false)
      if ((await refreshOrchProjectState(projectId)) === null) {
        setError(() => (tr) => tr('refreshSaved', 'Saved. Could not refresh the board. Reload to continue.', '已保存，刷新失败。请重新加载。'))
      }
    } catch (err) {
      if (err instanceof OrchHttpError && (err.status === 409 || /stale|flow_revision/i.test(err.message))) {
        await refreshConflict(source === 'details' ? detailsDraft : source === 'create' ? createDraft : undefined)
      } else {
        setError(() => (tr) => tr('saveError', err instanceof Error ? err.message : String(err), '无法保存任务，请重试。'))
      }
    } finally {
      setBusy(false)
      setPreview(undefined)
    }
  }

  async function handleNotifyManager() {
    if (busy || !hasManager) return
    setBusy(true)
    setError(null)
    try {
      await orchFetchJson('assignments', {
        method: 'POST',
        project: projectId,
        body: { action: 'notify_manager' }
      })
      setHasUnnotifiedEdits(false)
      setNotifyFeedback(true)
    } catch (err) {
      setError(() => (tr) =>
        tr('notifyError', err instanceof Error ? err.message : 'Could not notify Manager.', '未能通知管理者。')
      )
    } finally {
      setBusy(false)
    }
  }

  function place(target: string, mode: MoveMode) {
    if (!moving || busy || moving.id === target) return
    if (moving.flow_revision === revision) {
      try {
        setPreview({ revision, graph: moveStage(ids, after, moving.id, target, mode) })
      } catch {
        setError(() => (tr) => tr('invalidMove', 'Invalid move. Check dependencies.', '移动无效，请检查依赖项。'))
        return
      }
    }
    void submit({ action: 'move', ...moving, target_id: target, mode }, 'board')
  }

  const alert = error && (
    <p role="alert" className="px-3 py-2 text-xs wrap-anywhere text-destructive">
      {error(t)}
    </p>
  )

  const visibleKanbanItems = showDone
    ? items
    : items.filter((item) => assignmentLane(item.status) !== 'done')

  const displayedCount = viewMode === 'kanban' ? visibleKanbanItems.length : graph.ids.length

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground"
      aria-label={title}
      aria-busy={busy}
      onClick={(event) => {
        if (!moving || draggingId) return
        const target = event.target as Element | null
        if (!target?.closest('[data-assignment-id]') && !target?.closest('button')) {
          setMoving(undefined)
        }
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/20 px-3 py-1.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        {groups.size > 0 && viewMode !== 'kanban' && (
          <Button size="xs" variant="outline" aria-pressed={showChildren}
            onClick={() => { setMoving(undefined); setShowChildren(!showChildren) }}>
            {showChildren ? t('collapseTasks', 'Collapse subtasks', '收起子任务')
              : t('showTasks', 'Show subtasks', '展开子任务')}
          </Button>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="default"
              size="icon-xs"
              disabled={busy}
              aria-label={t('new', 'New assignment', '新建任务')}
              onClick={openCreateDialog}
            >
              <Plus className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t('new', 'New assignment', '新建任务')}</TooltipContent>
        </Tooltip>

        <ToggleGroup
          type="single"
          variant="segmented-pill"
          value={viewMode}
          aria-label={t('viewMode', 'Board view', '视图切换')}
          onValueChange={(value) => {
            if (value === 'assignment' || value === 'kanban') {
              setMoving(undefined)
              setDraggingId('')
              setDropTarget(null)
              setViewMode(value)
            }
          }}
        >
          <ToggleGroupItem value="assignment" aria-label={t('viewAssignment', 'Assignment', '任务')}>
            <Network className="size-3" />
            {t('viewAssignment', 'Assignment', '任务')}
          </ToggleGroupItem>
          <ToggleGroupItem value="kanban" aria-label={t('kanban', 'Kanban', '看板')}>
            <Kanban className="size-3" />
            {t('kanban', 'Kanban', '看板')}
          </ToggleGroupItem>
        </ToggleGroup>

        <Popover>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  className="relative"
                  aria-label={t('filter', 'Filter assignments', '筛选任务')}
                  data-filter-active={!showDone ? 'true' : undefined}
                >
                  <ListFilter className="size-3.5" />
                  {!showDone && (
                    <span
                      data-testid="board-filter-active-dot"
                      className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary"
                    />
                  )}
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>{t('filter', 'Filter assignments', '筛选任务')}</TooltipContent>
          </Tooltip>
          <PopoverContent align="start" className="w-48 p-2">
            <label className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-accent">
              <Checkbox
                checked={!showDone}
                aria-label={t('hideDone', 'Hide Done', '隐藏已完成')}
                onCheckedChange={(checked) => {
                  const next = checked !== true
                  setMoving(undefined)
                  setShowDone(next)
                  writeOrchBooleanPreference(ORCH_SHOW_DONE_STORAGE_KEY, next)
                }}
              />
              <span>{t('hideDone', 'Hide Done', '隐藏已完成')}</span>
            </label>
          </PopoverContent>
        </Popover>

        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="relative"
                disabled={busy || !hasManager}
                aria-label={t('notify', 'Notify Manager', '通知管理者')}
                onClick={() => void handleNotifyManager()}
              >
                {notifyFeedback ? <Check className="size-3 text-status-success" /> : <Bell className="size-3" />}
                <span>
                  {notifyFeedback
                    ? t('notified', 'Notified', '已通知')
                    : t('notify', 'Notify Manager', '通知管理者')}
                </span>
                {hasUnnotifiedEdits && !notifyFeedback && (
                  <span
                    data-testid="board-unnotified-dot"
                    className="size-1.5 rounded-full bg-primary"
                  />
                )}
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {!hasManager
              ? t('noManager', 'No Manager in this project', '当前项目没有管理者')
              : hasUnnotifiedEdits
                ? t('notifyPending', 'Notify Manager of board changes', '通知管理者任务板变更')
                : t('notifyHint', 'Notify Manager to review the board', '通知管理者查看任务板')}
          </TooltipContent>
        </Tooltip>

        {moving && !draggingId && (
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <span className="truncate font-medium">
              {t('moving', 'Moving ', '正在移动 ')}
              {moving.id}
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setMoving(undefined)
                setDraggingId('')
                setDropTarget(null)
              }}
            >
              {t('cancelMove', 'Cancel move', '取消移动')}
            </Button>
          </div>
        )}

        {notifyFeedback && (
          <span role="status" className="text-xs text-status-success">
            {t('managerNotified', 'Manager notified.', '已通知管理者。')}
          </span>
        )}

        <Badge className="ml-auto sm:order-last" variant="compactMuted">
          {displayedCount}{' '}
          {displayedCount === 1 ? t('one', 'assignment', '个任务') : t('many', 'assignments', '个任务')}
        </Badge>
      </div>

      {!activeEditDraft && alert}

      {edgeToDelete && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEdgeToDelete(null)
          }}
        >
          <DialogContent data-testid="orch-board-delete-edge-dialog" className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {t('deleteEdgeTitle', 'Remove dependency link?', '删除任务依赖连接？')}
              </DialogTitle>
              <DialogDescription className="wrap-anywhere">
                <span className="font-mono text-xs">{edgeToDelete.parent}</span>
                {' → '}
                <span className="font-mono text-xs">{edgeToDelete.child}</span>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setEdgeToDelete(null)}
              >
                {t('cancel', 'Cancel', '取消')}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid="orch-board-confirm-delete-edge"
                disabled={busy}
                onClick={() => {
                  const target = cards[edgeToDelete.child]
                  const baseDeps = target?.flow_after ?? after[edgeToDelete.child] ?? []
                  const nextDeps = baseDeps.filter((p) => p !== edgeToDelete.parent)
                  const childId = edgeToDelete.child
                  setEdgeToDelete(null)
                  void submit(
                    {
                      action: 'upsert',
                      id: childId,
                      flow_after: nextDeps,
                      flow_revision: revision
                    },
                    'board'
                  )
                }}
              >
                {t('deleteEdgeConfirm', 'Remove link', '删除连接')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {details && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) closeDetailsDialog()
          }}
        >
          <DialogContent
            phoneSheet
            scrollable
            busy={busy}
            data-testid="orch-assignment-detail-dialog"
            className="gap-3.5 p-5 wrap-anywhere sm:max-w-2xl"
          >
            <DialogHeader className="gap-1.5 pr-8 text-left">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-start gap-1.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted"
                        data-testid="orch-assignment-detail-back"
                        aria-label={
                          details.parent && cards[details.parent]
                            ? t('backToParent', 'Back to parent task', '返回上一级')
                            : t('backToBoard', 'Back to board', '返回任务板')
                        }
                        disabled={busy}
                        className="mt-0.5 shrink-0"
                        onClick={() => {
                          if (details.parent && cards[details.parent]) {
                            setDetailsDraft(undefined)
                            setDetailsId(details.parent)
                          } else {
                            closeDetailsDialog()
                          }
                        }}
                      >
                        <ArrowLeft className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {details.parent && cards[details.parent]
                        ? t('backToParent', 'Back to parent task', '返回上一级')
                        : t('backToBoard', 'Back to board', '返回任务板')}
                    </TooltipContent>
                  </Tooltip>
                  <DialogTitle className="min-w-0 flex-1 text-[15px] font-semibold">
                    {details.title}
                  </DialogTitle>
                </div>
                {!detailsDraft && (
                  <div className="flex shrink-0 items-center gap-1">
                    <ReportButton
                      project={projectId}
                      scope="assignment"
                      item={details.id}
                      variant="pill"
                      onBeforeOpen={closeDetailsDialog}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-6 rounded-full px-2 text-[11px]"
                      disabled={!onOpenRubric}
                      onClick={() => {
                        closeDetailsDialog()
                        onOpenRubric?.(details.id)
                      }}
                    >
                      <Network className="size-3" /> {t('rubric', 'Rubric', '评分标准')}
                    </Button>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={t('edit', 'Edit', '编辑')}
                          disabled={busy}
                          onClick={() => startInlineDetailsEdit(details)}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{t('edit', 'Edit', '编辑')}</TooltipContent>
                    </Tooltip>
                  </div>
                )}
              </div>
              {!detailsDraft && (
                <DialogDescription className="scrollbar-sleek max-h-[42vh] overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                  {details.description || t('noDescription', 'No description', '暂无描述')}
                </DialogDescription>
              )}
            </DialogHeader>

            {detailsDraft ? (
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (detailsDraft.title.trim()) {
                    void submit(
                      { action: 'upsert', ...detailsDraft, title: detailsDraft.title.trim() },
                      'details'
                    )
                  }
                }}
              >
                <label className="grid gap-1 text-xs font-medium text-foreground">
                  {t('name', 'Assignment title', '任务标题')}
                  <Input
                    density="compact"
                    className="h-8 text-xs"
                    required
                    disabled={busy}
                    value={detailsDraft.title}
                    onChange={(event) =>
                      setDetailsDraft({ ...detailsDraft, title: event.target.value })
                    }
                  />
                </label>
                <label className="grid gap-1 text-xs font-medium text-foreground">
                  {t('description', 'Description', '描述')}
                  <Textarea
                    rows={4}
                    className="min-h-[104px] text-xs"
                    disabled={busy}
                    value={detailsDraft.description}
                    onChange={(event) =>
                      setDetailsDraft({ ...detailsDraft, description: event.target.value })
                    }
                  />
                </label>
                {alert}
                <DialogFooter className="gap-2">
                  <Button
                    type="button"
                    size="toolbar"
                    variant="outline"
                    disabled={busy}
                    onClick={cancelInlineDetailsEdit}
                  >
                    {t('cancel', 'Cancel', '取消')}
                  </Button>
                  <Button
                    type="submit"
                    size="toolbar"
                    variant="default"
                    disabled={busy || !detailsDraft.title.trim()}
                  >
                    {t('save', 'Save assignment', '保存任务')}
                  </Button>
                </DialogFooter>
              </form>
            ) : null}

            <div className="space-y-2 border-t border-border/70 pt-3 text-xs">
              <div
                data-testid="orch-detail-meta-row"
                className="flex min-w-0 items-center gap-4"
              >
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-medium text-muted-foreground">
                    {t('status', 'Status', '状态')}
                  </span>
                  <Badge variant={statusVariant(details.status || 'pending')}>
                    {statusText(details.status)}
                  </Badge>
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 font-medium text-muted-foreground">
                    {t('assignee', 'Assignee', '执行者')}
                  </span>
                  <div
                    data-testid="orch-detail-assignees-scroll"
                    className="scrollbar-sleek flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto whitespace-nowrap py-0.5"
                  >
                    {details.assignees?.length ? (
                      Array.from(new Set(details.assignees)).map((id) => (
                        <Button
                          key={id}
                          size="xs"
                          variant="outline"
                          className="h-5 shrink-0 rounded-full px-2 text-[11px]"
                          disabled={!onOpenAgentChat}
                          onClick={() => {
                            closeDetailsDialog()
                            onOpenAgentChat?.(id)
                          }}
                        >
                          {formatAgentLabel(id)}
                        </Button>
                      ))
                    ) : (
                      <span className="text-muted-foreground">{t('none', 'None', '无')}</span>
                    )}
                  </div>
                </div>
              </div>

              {details.parent ? (
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-medium text-muted-foreground">
                    {t('parentGroup', 'Parent group', '所属任务组')}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={!cards[details.parent]}
                      className="h-5 max-w-full truncate px-2 text-[11px]"
                      onClick={() => {
                        setDetailsDraft(undefined)
                        setDetailsId(details.parent!)
                      }}
                    >
                      {[details.parent, cards[details.parent]?.title].filter(Boolean).join(' · ')}
                    </Button>
                  </div>
                </div>
              ) : details.milestone_id && milestoneById.has(details.milestone_id) ? (
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-medium text-muted-foreground">
                    {t('milestone', 'Milestone', '所属里程碑')}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    <Badge variant="secondary" className="h-5 max-w-full truncate px-2 text-[11px] font-normal">
                      {[
                        details.milestone_id,
                        milestoneById.get(details.milestone_id)?.title,
                        assignmentLane(milestoneById.get(details.milestone_id)?.status) === 'done'
                          ? t('doneSuffix', 'done', '已完成')
                          : ''
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Badge>
                  </div>
                </div>
              ) : null}

              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-medium text-muted-foreground">
                  {t('dependencies', 'Dependencies', '依赖项')}
                </span>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                  {after[details.id]?.length ? (
                    after[details.id].map((id) => (
                      <Button
                        key={id}
                        size="xs"
                        variant="secondary"
                        disabled={!cards[id]}
                        className="h-5 max-w-full truncate px-2 text-[11px]"
                        onClick={() => {
                          setDetailsDraft(undefined)
                          setDetailsId(id)
                        }}
                      >
                        {[
                          id,
                          cards[id]?.title,
                          assignmentLane(cards[id]?.status) === 'done'
                            ? t('doneSuffix', 'done', '已完成')
                            : ''
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Button>
                    ))
                  ) : (
                    <span className="text-muted-foreground">{t('none', 'None', '无')}</span>
                  )}
                </div>
              </div>

              {(() => {
                const subtasks = items.filter((item) => item.parent === details.id)
                if (!subtasks.length) return null
                const doneCount = subtasks.filter(
                  (item) => assignmentLane(item.status) === 'done'
                ).length
                return (
                  <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-muted-foreground">
                        {t('subtasks', 'Subtasks', '子任务')} · {doneCount}/{subtasks.length}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        className="h-5 px-1.5 text-[11px]"
                        onClick={() => {
                          setMoving(undefined)
                          setShowChildren(true)
                          closeDetailsDialog()
                        }}
                      >
                        {t('showOnBoard', 'Show on board', '在看板展开')}
                      </Button>
                    </div>
                    <div className="scrollbar-sleek max-h-56 space-y-1 overflow-y-auto pr-0.5">
                      {subtasks.map((child) => (
                        <div
                          key={child.id}
                          className="flex min-w-0 items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2 py-1"
                        >
                          <button
                            type="button"
                            className="min-w-0 flex-1 truncate text-left text-[11px] hover:underline"
                            title={child.title}
                            onClick={() => {
                              setDetailsDraft(undefined)
                              setDetailsId(child.id)
                            }}
                          >
                            <span className="mr-1.5 font-mono text-[10px] text-muted-foreground">
                              {child.id}
                            </span>
                            {child.title}
                          </button>
                          <Badge
                            variant={statusVariant(child.status || 'pending')}
                            className="shrink-0 text-[10px]"
                          >
                            {statusText(child.status)}
                          </Badge>
                          {onOpenRubric ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost-muted"
                              className="h-5 shrink-0 px-1.5 text-[10.5px]"
                              onClick={() => {
                                closeDetailsDialog()
                                onOpenRubric(child.id)
                              }}
                            >
                              <Network className="size-2.5" /> {t('rubric', 'Rubric', '评分标准')}
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })()}
            </div>
          </DialogContent>
        </Dialog>
      )}

      {createDraft && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) closeCreateDialog()
          }}
        >
          <DialogContent
            phoneSheet
            scrollable
            busy={busy}
            data-testid="orch-create-assignment-dialog"
            className="gap-3.5 p-5 sm:max-w-lg"
          >
            <DialogHeader className="text-left">
              <DialogTitle className="text-sm font-semibold">
                {t('new', 'New assignment', '新建任务')}
              </DialogTitle>
            </DialogHeader>
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                const cleanTitle = createDraft.title.trim()
                if (cleanTitle) {
                  const payload: Draft & { action: 'upsert' } = {
                    action: 'upsert',
                    title: cleanTitle,
                    description: createDraft.description,
                    ...(createDraft.flow_revision !== undefined
                      ? { flow_revision: createDraft.flow_revision }
                      : {}),
                    ...(createDraft.assignees && createDraft.assignees.length > 0
                      ? { assignees: createDraft.assignees }
                      : {}),
                    ...(createDraft.flow_after && createDraft.flow_after.length > 0
                      ? { flow_after: createDraft.flow_after }
                      : {})
                  }
                  void submit(payload, 'create')
                }
              }}
            >
              <label className="grid gap-1 text-xs font-medium text-foreground">
                {t('name', 'Assignment title', '任务标题')}
                <Input
                  density="compact"
                  className="h-8 text-xs"
                  required
                  disabled={busy}
                  placeholder={t('titlePlaceholder', 'Short, concrete deliverable title…', '简明清晰的交付标题…')}
                  value={createDraft.title}
                  onChange={(event) => setCreateDraft({ ...createDraft, title: event.target.value })}
                />
              </label>

              {(items.length > 0 || assignableAgents.length > 0) && (
                <div className="grid grid-cols-1 gap-2.5 rounded-md border border-border/70 bg-muted/20 p-2.5 sm:grid-cols-2">
                  {items.length > 0 ? (
                    <div className="grid gap-1 text-xs">
                      <span className="font-medium text-muted-foreground">
                        {t('afterStage', 'Depends on', '前置依赖')}
                      </span>
                      <Select
                        disabled={busy}
                        value={createDraft.flow_after?.[0] ? `dep:${createDraft.flow_after[0]}` : 'dep:__none__'}
                        onValueChange={(value) => {
                          const depId = value === 'dep:__none__' ? '' : value.slice(4)
                          setCreateDraft({
                            ...createDraft,
                            flow_after: depId ? [depId] : []
                          })
                        }}
                      >
                        <SelectTrigger
                          size="xs"
                          density="compact"
                          aria-label={t('afterStage', 'Depends on', '前置依赖')}
                          className="h-7 w-full min-w-0 text-xs"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="dep:__none__">
                            {t('noDependency', 'None (start immediately)', '无（立即开始）')}
                          </SelectItem>
                          {items.map((item) => (
                            <SelectItem key={item.id} value={`dep:${item.id}`}>
                              {item.id} · {item.title}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  {assignableAgents.length > 0 ? (
                    <div className="grid gap-1 text-xs">
                      <span className="font-medium text-muted-foreground">
                        {t('assignee', 'Assignee', '执行者')}
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        {assignableAgents.map((agentId) => {
                          const selected = Boolean(createDraft.assignees?.includes(agentId))
                          return (
                            <Button
                              key={agentId}
                              type="button"
                              size="xs"
                              variant={selected ? 'secondary' : 'outline'}
                              aria-pressed={selected}
                              className={cn(
                                'h-6 rounded-full px-2 text-[11px]',
                                selected && 'border border-primary/50 text-foreground'
                              )}
                              disabled={busy}
                              onClick={() => {
                                const current = createDraft.assignees ?? []
                                const next = selected
                                  ? current.filter((a) => a !== agentId)
                                  : [...current, agentId]
                                setCreateDraft({ ...createDraft, assignees: next })
                              }}
                            >
                              {formatAgentLabel(agentId)}
                            </Button>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              )}

              <label className="grid gap-1 text-xs font-medium text-foreground">
                {t('description', 'Description', '描述')}
                <Textarea
                  rows={4}
                  className="min-h-[104px] text-xs"
                  disabled={busy}
                  placeholder={t('descriptionPlaceholder', 'Scope, acceptance criteria, or context…', '范围、验收要求或上下文…')}
                  value={createDraft.description}
                  onChange={(event) =>
                    setCreateDraft({ ...createDraft, description: event.target.value })
                  }
                />
              </label>
              {alert}
              <DialogFooter className="gap-2">
                <Button
                  type="button"
                  size="toolbar"
                  variant="outline"
                  disabled={busy}
                  onClick={closeCreateDialog}
                >
                  {t('cancel', 'Cancel', '取消')}
                </Button>
                <Button
                  type="submit"
                  size="toolbar"
                  variant="default"
                  disabled={busy || !createDraft.title.trim()}
                >
                  {t('create', 'Create', '创建')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {viewMode === 'kanban' ? (
        <OrchNativeKanbanBoard
          project={projectId}
          hideDone={!showDone}
          onOpenDetails={(item) => {
            setDetailsDraft(undefined)
            setDetailsId(item.id)
          }}
          onOpenRubric={onOpenRubric ? (item) => onOpenRubric(item.id) : undefined}
          onStatusMoved={() => setHasUnnotifiedEdits(true)}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={boardScrollRef}
          data-testid="orch-board-canvas-backdrop"
          className="scrollbar-sleek flex min-h-0 flex-1 items-start justify-start overflow-x-auto overflow-y-auto overscroll-contain bg-muted/10 px-3 py-3 pb-3"
          onScroll={(event) => {
            const el = event.currentTarget
            setHasHorizontalOverflow(el.scrollWidth - el.clientWidth - el.scrollLeft > 2)
          }}
          onClick={(event) => {
            if (!moving || draggingId) return
            const target = event.target as Element | null
            if (!target?.closest('[data-assignment-id]')) {
              setMoving(undefined)
            }
          }}
        >
          {!graph.ids.length ? (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
              <Kanban className="size-7 text-muted-foreground" />
              <p className="text-sm font-medium">
                {items.length
                  ? t('allHidden', 'All assignments are done', '所有任务已完成')
                  : t('empty', 'No assignments on the board', '暂无任务')}
              </p>
              <p className="text-xs text-muted-foreground">
                {!items.length &&
                  t('hint', 'Create an assignment or ask the Manager to break down the goal.', '创建任务或请管理者分解目标。')}
              </p>
            </div>
          ) : (
            <FlowCanvas
              graph={graph}
              onSelectEdge={(parent, child) => {
                if (busy) return
                setEdgeToDelete({ parent, child })
              }}
              renderCard={(id, pos) => {
                const card = cards[id] as CardWithOptionalBody
                const descPreview = formatBoardCardDescriptionPreview(card)
                const selected = moving?.id === id
                const cardDrop = dropTarget?.targetId === id ? dropTarget : null
                const showClickMovePills = Boolean(moving) && !draggingId && !selected

                function startClickMove() {
                  setDraggingId('')
                  setDropTarget(null)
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
                    data-card-aspect="landscape"
                    data-drop-edge={cardDrop?.edge}
                    data-drop-mode={cardDrop?.mode}
                    style={{
                      left: pos.x,
                      top: pos.y,
                      width: WIDTH,
                      maxHeight: DAG_CARD_MAX_HEIGHT,
                      transform: 'translateY(-50%)'
                    }}
                    className={cn(
                      'absolute w-[288px] min-h-36 max-h-[208px] justify-center gap-2 overflow-hidden rounded-xl border-border px-3.5 py-3 shadow-sm transition-[border-color,box-shadow]',
                      assignmentLane(card.status) === 'current' && 'border-primary/60 ring-2 ring-primary/10',
                      selected ? 'border-primary ring-2 ring-primary/30' : 'hover:border-muted-foreground/50',
                      cardDrop && 'border-primary/70'
                    )}
                    draggable={!busy}
                    onDragStart={(event) => {
                      event.stopPropagation()
                      event.dataTransfer.setData('text/plain', id)
                      event.dataTransfer.effectAllowed = 'move'
                      setDraggingId(id)
                      setDropTarget(null)
                      setMoving({ id, flow_revision: revision })
                      setError(null)
                    }}
                    onDragEnd={() => {
                      setDraggingId('')
                      setDropTarget(null)
                      setMoving(undefined)
                    }}
                    onDragOver={(event) => {
                      if (!moving || moving.id === id) return
                      event.preventDefault()
                      if (!draggingId) return
                      const rect = event.currentTarget.getBoundingClientRect()
                      const next = computeDropEdge(event.clientX, event.clientY, rect)
                      setDropTarget((prev) =>
                        prev?.targetId === id && prev.mode === next.mode && prev.edge === next.edge
                          ? prev
                          : { targetId: id, ...next }
                      )
                    }}
                    onDragLeave={(event) => {
                      if (dropTarget?.targetId !== id) return
                      const related = event.relatedTarget as Node | null
                      if (related && event.currentTarget.contains(related)) return
                      setDropTarget(null)
                    }}
                    onDrop={(event) => {
                      if (!moving || moving.id === id) return
                      event.preventDefault()
                      event.stopPropagation()
                      const rect = event.currentTarget.getBoundingClientRect()
                      const resolved =
                        dropTarget?.targetId === id && event.clientX === 0 && event.clientY === 0
                          ? dropTarget
                          : computeDropEdge(event.clientX, event.clientY, rect)
                      setDraggingId('')
                      setDropTarget(null)
                      place(id, resolved.mode)
                    }}
                  >
                    {cardDrop?.edge === 'left' && (
                      <>
                        <span
                          data-testid="drop-edge-indicator"
                          data-edge="left"
                          className="pointer-events-none absolute inset-y-1 left-0 w-1 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]"
                        />
                        <span className="pointer-events-none absolute top-1/2 left-2 z-10 -translate-y-1/2 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium capitalize text-primary-foreground shadow-xs">
                          {modes.before}
                        </span>
                      </>
                    )}
                    {cardDrop?.edge === 'right' && (
                      <>
                        <span
                          data-testid="drop-edge-indicator"
                          data-edge="right"
                          className="pointer-events-none absolute inset-y-1 right-0 w-1 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]"
                        />
                        <span className="pointer-events-none absolute top-1/2 right-2 z-10 -translate-y-1/2 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium capitalize text-primary-foreground shadow-xs">
                          {modes.after}
                        </span>
                      </>
                    )}
                    {cardDrop?.edge === 'top' && (
                      <>
                        <span
                          data-testid="drop-edge-indicator"
                          data-edge="top"
                          className="pointer-events-none absolute inset-x-1 top-0 h-1 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]"
                        />
                        <span className="pointer-events-none absolute top-1 left-1/2 z-10 -translate-x-1/2 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium capitalize text-primary-foreground shadow-xs">
                          {modes.parallel}
                        </span>
                      </>
                    )}
                    {cardDrop?.edge === 'bottom' && (
                      <>
                        <span
                          data-testid="drop-edge-indicator"
                          data-edge="bottom"
                          className="pointer-events-none absolute inset-x-1 bottom-0 h-1 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]"
                        />
                        <span className="pointer-events-none absolute bottom-1 left-1/2 z-10 -translate-x-1/2 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium capitalize text-primary-foreground shadow-xs">
                          {modes.parallel}
                        </span>
                      </>
                    )}

                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost-muted"
                        size="icon-xs"
                        className="size-5 shrink-0 cursor-grab max-md:size-7"
                        aria-label={t('moveLabel', 'Move ', '移动 ') + id}
                        aria-pressed={selected}
                        title={t('moveTitle', 'Move assignment', '移动任务')}
                        disabled={busy}
                        onClick={startClickMove}
                      >
                        <GripVertical className="size-3" />
                      </Button>
                      <span className="mr-auto truncate font-mono text-[11px] text-muted-foreground" title={id}>
                        {card.parent ? card.parent + ' / ' : card.milestone_id ? card.milestone_id + ' / ' : ''}{id}
                      </span>
                      <ReportButton project={projectId} scope="assignment" item={id} />
                      {card.status && (
                        <Badge className="shrink-0 px-1.5 py-0 text-[10px]" variant={statusVariant(card.status)}>
                          {statusText(card.status)}
                        </Badge>
                      )}
                      <Button
                        size="xs"
                        variant="outline"
                        className="h-5 shrink-0 px-1.5 text-[10.5px]"
                        disabled={busy}
                        onClick={() => {
                          setDetailsDraft(undefined)
                          setError(null)
                          setDetailsId(id)
                        }}
                      >
                        {t('details', 'Details', '详情')}
                      </Button>
                    </div>
                    <h3
                      className="line-clamp-2 text-sm font-semibold leading-snug"
                      title={card.title}
                    >
                      {card.title}
                    </h3>
                    {groups.has(id) && (
                      <button
                        type="button"
                        className="w-fit text-left text-xs text-muted-foreground hover:text-foreground hover:underline"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation()
                          setMoving(undefined)
                          setShowChildren(true)
                        }}
                      >
                        {t('taskGroup', 'Task group', '任务组')} · {items.filter(item => item.parent === id && assignmentLane(item.status) === 'done').length}
                        /{items.filter(item => item.parent === id).length}
                      </button>
                    )}
                    {descPreview ? (
                      <p
                        data-testid="orch-board-card-desc-preview"
                        className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground/85"
                        title={descPreview}
                      >
                        {descPreview}
                      </p>
                    ) : null}
                    {showClickMovePills ? (
                      <div className="grid grid-cols-3 gap-1 border-t border-border/60 pt-1">
                        {(['before', 'parallel', 'after'] as const).map((mode) => (
                          <Button
                            key={modes[mode]}
                            variant="outline"
                            size="xs"
                            className="h-5 px-1 text-[10.5px] capitalize"
                            aria-label={[t('move', 'Move', '移动'), moving!.id, modes[mode], id].join(' ')}
                            onClick={(event) => {
                              event.stopPropagation()
                              place(id, mode)
                            }}
                          >
                            {modes[mode]}
                          </Button>
                        ))}
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-1 border-t border-border/60 pt-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap">
                          {card.assignees && card.assignees.length > 0 ? (
                            <>
                              <Button
                                key={card.assignees[0]}
                                variant="secondary-pill"
                                className="h-5 max-w-[116px] shrink rounded-full bg-muted px-1.5 text-[10.5px] font-normal text-muted-foreground"
                                size="xs"
                                aria-label={t('chat', 'Open chat with ', '打开对话 ') + formatAgentLabel(card.assignees[0])}
                                disabled={!onOpenAgentChat}
                                onClick={() => onOpenAgentChat?.(card.assignees![0]!)}
                              >
                                <span className="truncate">{formatAgentLabel(card.assignees[0])}</span>
                              </Button>
                              {card.assignees.length > 1 ? (
                                <span
                                  data-testid={`orch-card-more-assignees-${id}`}
                                  title={card.assignees.map(formatAgentLabel).join(', ')}
                                  className="inline-flex h-5 shrink-0 items-center rounded-full bg-muted px-1.5 text-[10px] font-medium tabular-nums text-muted-foreground"
                                >
                                  +{card.assignees.length - 1}
                                </span>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            variant="ghost-muted"
                            size="xs"
                            className="h-5 px-1.5 text-[10.5px]"
                            aria-label={t('openRubric', 'Open rubric for ', '打开评分标准 ') + id}
                            disabled={!onOpenRubric}
                            onClick={() => onOpenRubric?.(id)}
                          >
                            <Network className="size-2.5" /> {t('rubric', 'Rubric', '评分标准')}
                          </Button>
                          <Button
                            variant="ghost-muted"
                            size="xs"
                            className="h-5 px-1.5 text-[10.5px]"
                            aria-label={t('openMirror', 'Mirror assignment ', '镜像任务 ') + id}
                            disabled={!onOpenMirror}
                            onClick={() => onOpenMirror?.({ assignmentId: id })}
                          >
                            <Columns2 className="size-2.5" /> {t('mirror', 'Mirror', '镜像')}
                          </Button>
                        </div>
                      </div>
                    )}
                  </Card>
                )
              }}
            />
          )}
        </div>
        {hasHorizontalOverflow ? (
          <div
            data-testid="orch-board-scroll-cue"
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-background/85 to-transparent"
          />
        ) : null}
        </div>
      )}
    </section>
  )
}
