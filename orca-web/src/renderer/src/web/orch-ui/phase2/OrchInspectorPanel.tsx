import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useTranslate } from '@/i18n/use-translate'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileText,
  Flag,
  Kanban,
  ListChecks,
  MessageSquare,
  Network,
  Pause,
  Play,
  RefreshCw,
  ScrollText,
  Sparkles
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/class-names'
import {
  clearOrchDiscussionOptimisticOverride,
  isOrchDiscussionOptimisticallyCleared,
  markOrchDiscussionOptimisticallyCleared,
  useOrchOptimisticGateState
} from '../../orch-bridge/orch-chat-runtime'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { sendOrchCommand } from '../../orch-bridge/orch-url'

export type OrchCenterViewKind = 'board' | 'rubrics' | 'mirror' | 'log'

export type OrchInspectorPanelProps = {
  projectId?: string
  onOpenCenterView?: (kind: OrchCenterViewKind, targetId?: string) => void
  onOpenFile?: (relPath: string) => void
  onOpenAgentChat?: (agentId: string) => void
}

type InspectorAgent = {
  id?: string
  role?: string
  status?: string
}

type InspectorGate = {
  id: string
  kind?: string
  agent?: string
  text?: string
  answerer?: string
  closed?: number | boolean
  resolution?: string
}

type InspectorDiscussion = {
  phase?: string
  question_ids?: string[]
}

type InspectorWorkCard = {
  id: string
  title?: string
  status?: string
  order?: number
  assignees?: string[]
  rubric_id?: string
  milestone_id?: string
}

type InspectorMilestone = {
  id: string
  title?: string
  status?: string
  summary?: string
}

type InspectorRubric = {
  assignment_id?: string
  active_version?: number
  pending_version?: number
}

type InspectorMirrorGroup = {
  id?: string
  status?: string
}

const DONE_CARD_STATUSES = new Set(['done', 'completed', 'passed'])
const ACTIVE_CARD_STATUSES = new Set(['in_progress', 'active', 'running', 'working', 'review'])
const ACTIVE_MIRROR_STATUSES = new Set(['armed', 'running', 'awaiting_selection'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveManagerId(agents: Record<string, InspectorAgent>): string {
  for (const [id, agent] of Object.entries(agents)) {
    if (agent?.role === 'manager') {
      return agent.id || id
    }
  }
  return 'manager'
}

function cardStatusTone(status?: string): 'success' | 'warning' | 'compactMuted' {
  const normalized = (status ?? '').toLowerCase()
  if (DONE_CARD_STATUSES.has(normalized)) return 'success'
  if (ACTIVE_CARD_STATUSES.has(normalized)) return 'warning'
  return 'compactMuted'
}

function milestoneStatusTone(status?: string): 'success' | 'warning' | 'compactMuted' {
  const normalized = (status ?? '').toLowerCase()
  if (normalized === 'done' || normalized === 'completed' || normalized === 'accepted') {
    return 'success'
  }
  if (normalized === 'current' || normalized === 'active' || normalized === 'in_progress') {
    return 'warning'
  }
  return 'compactMuted'
}

export function OrchInspectorPanel({
  projectId,
  onOpenCenterView,
  onOpenFile,
  onOpenAgentChat
}: OrchInspectorPanelProps): React.JSX.Element {
  const tr = useTranslate()
  const { activeProject, activeProjectId, projects, stateSnapshotsByProject } = useOrchHubStore()
  const pid = projectId ?? activeProjectId
  const project = useMemo(
    () => projects.find((p) => p.id === pid) ?? activeProject,
    [projects, pid, activeProject]
  )
  const rawSnap = pid ? stateSnapshotsByProject[pid] : undefined
  const snap = (rawSnap ?? {}) as Record<string, unknown>
  const optimistic = useOrchOptimisticGateState(pid)

  const [showDone, setShowDone] = useState(true)
  const night = isRecord(snap.settings) && snap.settings.night === true
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stagesOpen, setStagesOpen] = useState(true)
  const [applyDiscussionText, setApplyDiscussionText] = useState('')

  useEffect(() => {
    if (pid && !stateSnapshotsByProject[pid]) {
      void refreshOrchProjectState(pid)
    }
  }, [pid, stateSnapshotsByProject])

  const parsed = useMemo(() => {
    const agentsMap: Record<string, InspectorAgent> = {}
    if (isRecord(snap.agents)) {
      for (const [id, raw] of Object.entries(snap.agents)) {
        if (isRecord(raw)) {
          agentsMap[id] = {
            id: typeof raw.id === 'string' ? raw.id : id,
            role: typeof raw.role === 'string' ? raw.role : undefined,
            status: typeof raw.status === 'string' ? raw.status : undefined
          }
        }
      }
    }

    const managerId = resolveManagerId(agentsMap)
    const paused = typeof snap.paused === 'boolean' ? snap.paused : (project?.paused ?? false)
    const snapRev = typeof snap.rev === 'number' ? snap.rev : undefined
    const closedGateSet = new Set(optimistic.closedGateIds)

    let discussion: InspectorDiscussion | null = null
    if (isRecord(snap.discussions)) {
      const rawDisc = snap.discussions[managerId]
      const discCleared =
        pid && rawDisc && isRecord(rawDisc) && rawDisc.phase === 'open'
          ? isOrchDiscussionOptimisticallyCleared(pid, managerId, snapRev)
          : false
      if (isRecord(rawDisc) && !discCleared) {
        discussion = {
          phase: typeof rawDisc.phase === 'string' ? rawDisc.phase : undefined,
          question_ids: Array.isArray(rawDisc.question_ids)
            ? rawDisc.question_ids.filter((q): q is string => typeof q === 'string' && !closedGateSet.has(q))
            : undefined
        }
      }
    }

    const gatesMap: Record<string, InspectorGate> = {}
    const openUserGates: InspectorGate[] = []
    if (isRecord(snap.gates)) {
      for (const [id, raw] of Object.entries(snap.gates)) {
        if (!isRecord(raw)) continue
        const gateId = typeof raw.id === 'string' ? raw.id : id
        const isOptimisticallyClosed = closedGateSet.has(gateId)
        const gate: InspectorGate = {
          id: gateId,
          kind: typeof raw.kind === 'string' ? raw.kind : undefined,
          agent: typeof raw.agent === 'string' ? raw.agent : undefined,
          text: typeof raw.text === 'string' ? raw.text : undefined,
          answerer: typeof raw.answerer === 'string' ? raw.answerer : undefined,
          closed: isOptimisticallyClosed
            ? true
            : typeof raw.closed === 'number' || typeof raw.closed === 'boolean'
              ? raw.closed
              : undefined,
          resolution: typeof raw.resolution === 'string' ? raw.resolution : undefined
        }
        gatesMap[gate.id] = gate
        const isOpen = !gate.closed && !gate.resolution && !isOptimisticallyClosed
        const agentRole = gate.agent ? agentsMap[gate.agent]?.role : undefined
        const isUserFacing =
          gate.kind === 'question' &&
          isOpen &&
          gate.answerer !== 'manager' &&
          (gate.answerer === 'user' ||
            gate.agent === 'manager' ||
            agentRole === 'manager' ||
            Object.keys(agentsMap).length === 0)
        if (isUserFacing) {
          openUserGates.push(gate)
        }
      }
    }

    const cards: InspectorWorkCard[] = []
    if (isRecord(snap.work_board) && isRecord(snap.work_board.items)) {
      for (const [id, raw] of Object.entries(snap.work_board.items)) {
        if (!isRecord(raw)) continue
        const status = typeof raw.status === 'string' ? raw.status : 'pending'
        if (status === 'dropped') continue
        cards.push({
          id: typeof raw.id === 'string' ? raw.id : id,
          title: typeof raw.title === 'string' ? raw.title : id,
          status,
          order: typeof raw.order === 'number' ? raw.order : 0,
          assignees: Array.isArray(raw.assignees)
            ? raw.assignees.filter((a): a is string => typeof a === 'string')
            : [],
          rubric_id: typeof raw.rubric_id === 'string' ? raw.rubric_id : undefined,
          milestone_id: typeof raw.milestone_id === 'string' ? raw.milestone_id : undefined
        })
      }
      cards.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
    }

    const doneCount = cards.filter((c) => DONE_CARD_STATUSES.has((c.status ?? '').toLowerCase())).length
    const progressPct = cards.length > 0 ? Math.round((doneCount / cards.length) * 100) : 0

    const rubricsMap: Record<string, InspectorRubric> = {}
    let pendingRubricCount = 0
    if (isRecord(snap.rubrics)) {
      for (const [id, raw] of Object.entries(snap.rubrics)) {
        if (!isRecord(raw)) continue
        const activeVersion = typeof raw.active_version === 'number' ? raw.active_version : 0
        const pendingVersion = typeof raw.pending_version === 'number' ? raw.pending_version : 0
        rubricsMap[id] = {
          assignment_id: typeof raw.assignment_id === 'string' ? raw.assignment_id : id,
          active_version: activeVersion,
          pending_version: pendingVersion
        }
        if (pendingVersion > activeVersion) {
          pendingRubricCount += 1
        }
      }
    }

    let activeMirrorCount = 0
    if (isRecord(snap.mirror_groups)) {
      for (const raw of Object.values(snap.mirror_groups)) {
        if (!isRecord(raw)) continue
        const group = raw as InspectorMirrorGroup
        if (group.status && ACTIVE_MIRROR_STATUSES.has(group.status)) {
          activeMirrorCount += 1
        }
      }
    }

    const milestoneMode = snap.milestone_mode === 'multiple' ? 'multiple' : 'single'
    const milestonesError =
      typeof snap.milestones_error === 'string' ? snap.milestones_error : ''
    const milestones: InspectorMilestone[] = Array.isArray(snap.milestones)
      ? snap.milestones
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item, idx) => ({
            id: typeof item.id === 'string' ? item.id : `m${idx + 1}`,
            title: typeof item.title === 'string' ? item.title : tr('orch.inspector.stage', "Stage {{value0}}", { value0: idx + 1 }),
            status: typeof item.status === 'string' ? item.status : 'pending',
            summary: typeof item.summary === 'string' ? item.summary : ''
          }))
      : []

    const currentStage =
      milestones.find((s) => s.status === 'current' || s.status === 'active') ?? milestones[0]

    const goldenPath =
      isRecord(snap.golden) && typeof snap.golden.path === 'string' && snap.golden.path
        ? snap.golden.path
        : '.orch/golden.md'
    const taskBoardPath =
      isRecord(snap.task_board) && typeof snap.task_board.path === 'string' && snap.task_board.path
        ? snap.task_board.path
        : 'task-board.md'
    const milestonesPath = 'milestones.md'

    return {
      managerId,
      paused,
      discussion,
      gatesMap,
      openUserGates,
      cards,
      doneCount,
      progressPct,
      rubricsMap,
      pendingRubricCount,
      activeMirrorCount,
      milestoneMode,
      milestonesError,
      milestones,
      currentStage,
      goldenPath,
      taskBoardPath,
      milestonesPath
    }
  }, [tr, snap, project?.paused, pid, optimistic.closedGateIds, optimistic.clearedDiscussionRevByAgent])

  const runCommand = useCallback(
    async (
      actionKey: string,
      command: 'ConfigureRun' | 'StopJobCommand' | 'PauseRun' | 'ResumeRun' | 'DiscussionStart' | 'DiscussionApply' | 'DiscussionEnd',
      fields: Record<string, unknown> = {}
    ) => {
      if (busyAction) return
      setBusyAction(actionKey)
      setError(null)
      setNotice(null)
      try {
        const res = await sendOrchCommand(command, fields, pid)
        if (res.shown) {
          setNotice(res.shown)
        }
        const targetAgent =
          typeof fields.agent === 'string' && fields.agent ? fields.agent : parsed.managerId
        if (pid && command === 'DiscussionStart') {
          clearOrchDiscussionOptimisticOverride(pid, targetAgent)
        } else if (pid && (command === 'DiscussionApply' || command === 'DiscussionEnd')) {
          const confirmed = isRecord((res as Record<string, unknown>).confirmed)
            ? ((res as Record<string, unknown>).confirmed as Record<string, unknown>)
            : null
          const closedFromReply = Array.isArray(confirmed?.closed_gates)
            ? confirmed.closed_gates.filter((g): g is string => typeof g === 'string')
            : []
          const gateIdsToClear =
            command === 'DiscussionApply'
              ? [
                  ...(parsed.discussion?.question_ids ?? []),
                  ...parsed.openUserGates.map((g) => g.id),
                  ...closedFromReply
                ]
              : closedFromReply
          markOrchDiscussionOptimisticallyCleared(pid, targetAgent, gateIdsToClear)
          setApplyDiscussionText('')
        }
        await refreshOrchProjectState(pid)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyAction(null)
      }
    },
    [busyAction, pid, parsed.managerId, parsed.discussion?.question_ids, parsed.openUserGates]
  )

  const handleRefresh = useCallback(async () => {
    if (!pid || refreshing) return
    setRefreshing(true)
    setError(null)
    try {
      await refreshOrchProjectState(pid)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshing(false)
    }
  }, [pid, refreshing])

  const visibleCards = parsed.cards.filter(card =>
    showDone || !DONE_CARD_STATUSES.has((card.status ?? '').toLowerCase()))
  const discussionPhase = parsed.discussion?.phase
  const isDiscussionOpen = discussionPhase === 'open'
  const isDiscussionApplying = discussionPhase === 'applying'

  return (
    <div
      data-testid="orch-inspector-panel"
      className="scrollbar-sleek flex h-full min-h-0 flex-col gap-3 overflow-y-auto px-3 py-3 text-foreground"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              {tr('orch.inspector.runInspector', "Run Inspector")}
            </h2>
            {parsed.openUserGates.length > 0 ? (
              <Badge variant="compactWarning" className="tabular-nums">
                {parsed.openUserGates.length} {tr('orch.inspector.needsYou', "needs you")}
              </Badge>
            ) : null}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          aria-label={tr('orch.inspector.refreshInspectorState', "Refresh inspector state")}
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
        </Button>
      </div>

      {/* Run Lifecycle + Live/Discussion Mode */}
      <Card size="sm" className="border-border/80 bg-card/85">
        <CardContent className="space-y-2.5 px-3">
          <div className="flex items-center justify-between gap-2 text-xs font-medium">
            {tr('orch.inspector.nightMode', "Night Mode")}
            <Button size="xs" variant={night ? 'default' : 'outline'} role="switch"
              aria-label={tr('orch.inspector.nightMode', "Night Mode")} aria-checked={night} disabled={!rawSnap || !!busyAction}
              onClick={() => void runCommand('night', 'ConfigureRun', { night: !night })}>
              {night ? tr('orch.inspector.night', "Night") : tr('orch.inspector.day', "Day")}
            </Button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="text-xs font-medium text-foreground">{tr('orch.inspector.run', "Run")}</span>
              <Badge
                data-testid="orch-inspector-run-status"
                variant={parsed.paused ? 'warning' : 'success'}
                className="text-[11px]"
              >
                {parsed.paused ? tr('orch.inspector.paused', "Paused") : tr('orch.inspector.active', "Active")}
              </Badge>
            </div>
            <Button
              type="button"
              data-testid="orch-inspector-pause-toggle"
              variant={parsed.paused ? 'default' : 'outline'}
              size="xs"
              disabled={busyAction !== null}
              onClick={() =>
                void runCommand('run-toggle', parsed.paused ? 'ResumeRun' : 'PauseRun')
              }
            >
              {parsed.paused ? (
                <>
                  <Play className="size-3" />
                  <span>{tr('orch.inspector.resume', "Resume")}</span>
                </>
              ) : (
                <>
                  <Pause className="size-3" />
                  <span>{tr('orch.inspector.pause', "Pause")}</span>
                </>
              )}
            </Button>
          </div>

          {parsed.paused ? (
            <div
              data-testid="orch-inspector-paused-explainer"
              className="rounded-md border border-status-warning-border/80 bg-status-warning-background/70 px-2 py-1.5 text-[11px] leading-snug text-status-warning-text"
            >
              {tr('orch.inspector.pauseGateOpenActiveTurnsJobs', "PAUSE gate open — active turns & jobs finish normally; auto-dispatch pauses after active turns finish, and new chat messages queue until resumed.")}
            </div>
          ) : null}

          <Separator />

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-foreground">{tr('orch.inspector.mode', "Mode")}</span>
                {isDiscussionOpen ? (
                  <Badge
                    data-testid="orch-inspector-mode-badge"
                    variant="warning"
                    className="text-[11px]"
                  >
                    {tr('orch.inspector.discussion', "Discussion")}
                  </Badge>
                ) : isDiscussionApplying ? (
                  <Badge
                    data-testid="orch-inspector-mode-badge"
                    variant="warning"
                    className="text-[11px]"
                  >
                    {tr('orch.inspector.applying', "Applying")}
                  </Badge>
                ) : (
                  <Badge
                    data-testid="orch-inspector-mode-badge"
                    variant="success"
                    className="text-[11px]"
                  >
                    {tr('orch.inspector.live', "Live")}
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-1">
                {isDiscussionOpen ? (
                  <>
                    <Button
                      type="button"
                      data-testid="orch-inspector-discussion-apply"
                      variant="default"
                      size="xs"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runCommand('discussion-apply', 'DiscussionApply', {
                          agent: parsed.managerId,
                          text: applyDiscussionText.trim()
                        })
                      }
                    >
                      {tr('orch.inspector.apply', "Apply")}
                    </Button>
                    <Button
                      type="button"
                      data-testid="orch-inspector-discussion-end"
                      variant="ghost"
                      size="xs"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runCommand('discussion-end', 'DiscussionEnd', {
                          agent: parsed.managerId
                        })
                      }
                    >
                      {tr('orch.inspector.end', "End")}
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    data-testid="orch-inspector-discussion-start"
                    variant="outline"
                    size="xs"
                    disabled={busyAction !== null || isDiscussionApplying}
                    onClick={() =>
                      void runCommand('discussion-start', 'DiscussionStart', {
                        agent: parsed.managerId
                      })
                    }
                  >
                    <Sparkles className="size-3" />
                    <span>{tr('orch.inspector.discuss', "Discuss")}</span>
                  </Button>
                )}
              </div>
            </div>

            {isDiscussionOpen ? (
              <Input
                density="compact"
                aria-label={tr('orch.inspector.optionalApplyDiscussionMessage', "Optional Apply Discussion message")}
                data-testid="orch-inspector-discussion-apply-input"
                placeholder={tr('orch.inspector.optionalMessageWhenApplyingDiscussion', "Optional message when applying discussion…")}
                value={applyDiscussionText}
                disabled={busyAction !== null}
                onChange={(e) => setApplyDiscussionText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && busyAction === null) {
                    e.preventDefault()
                    void runCommand('discussion-apply', 'DiscussionApply', {
                      agent: parsed.managerId,
                      text: applyDiscussionText.trim()
                    })
                  }
                }}
              />
            ) : null}

            {isDiscussionOpen &&
            parsed.discussion?.question_ids &&
            parsed.discussion.question_ids.length > 0 ? (
              <div className="space-y-1">
                {parsed.discussion.question_ids.map((qid) => {
                  const gate = parsed.gatesMap[qid]
                  if (!gate?.text) return null
                  return (
                    <div
                      key={qid}
                      className="rounded-md border border-status-warning-border bg-status-warning-background px-2 py-1 text-[11px] leading-snug text-status-warning-text"
                    >
                      {gate.text}
                    </div>
                  )
                })}
              </div>
            ) : null}

            {onOpenAgentChat ? (
              <div className="flex items-center justify-between pt-0.5 text-[11px] text-muted-foreground">
                <span>{tr('orch.inspector.coordinator', "Coordinator:")} {parsed.managerId === 'manager' ? tr('orch.terms.manager', 'Manager') : parsed.managerId}</span>
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="xs-compact"
                  onClick={() => onOpenAgentChat(parsed.managerId)}
                >
                  <MessageSquare className="size-3" />
                  <span>{tr('orch.inspector.openChat', "Open chat")}</span>
                </Button>
              </div>
            ) : null}
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
            >
              <OrchRequestFeedback detail={error} />
            </div>
          ) : null}
          {notice ? (
            <div
              role="status"
              className="rounded-md border border-border bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground"
            >
              <OrchRequestFeedback detail={notice} success />
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Quick-Open Center Views & Workspace Docs */}
      <Card size="sm" className="border-border/80 bg-card/85">
        <CardContent className="space-y-2.5 px-3">
          <div className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            {tr('orch.inspector.quickOpen', "Quick Open")}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <Button
              type="button"
              data-testid="orch-inspector-open-board"
              variant="outline"
              size="xs"
              className="justify-between px-2"
              onClick={() => onOpenCenterView?.('board')}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <Kanban className="size-3 text-muted-foreground" />
                <span>{tr('orch.inspector.board', "Board")}</span>
              </span>
              {parsed.cards.length > 0 ? (
                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                  {parsed.doneCount}/{parsed.cards.length}
                </span>
              ) : null}
            </Button>

            <Button
              type="button"
              data-testid="orch-inspector-open-rubrics"
              variant="outline"
              size="xs"
              className="justify-between px-2"
              onClick={() => onOpenCenterView?.('rubrics')}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <Network className="size-3 text-muted-foreground" />
                <span>{tr('orch.inspector.rubrics', "Rubrics")}</span>
              </span>
              {parsed.pendingRubricCount > 0 ? (
                <Badge variant="compactWarning" className="px-1 py-0 text-[10px] tabular-nums">
                  {parsed.pendingRubricCount}
                </Badge>
              ) : null}
            </Button>

            <Button
              type="button"
              data-testid="orch-inspector-open-mirror"
              variant="outline"
              size="xs"
              className="justify-between px-2"
              onClick={() => onOpenCenterView?.('mirror')}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <Columns2 className="size-3 text-muted-foreground" />
                <span>{tr('orch.inspector.mirror', "Mirror")}</span>
              </span>
              {parsed.activeMirrorCount > 0 ? (
                <Badge variant="compactOutline" className="px-1 py-0 text-[10px] tabular-nums">
                  {parsed.activeMirrorCount}
                </Badge>
              ) : null}
            </Button>

            <Button
              type="button"
              data-testid="orch-inspector-open-log"
              variant="outline"
              size="xs"
              className="justify-start px-2"
              onClick={() => onOpenCenterView?.('log')}
            >
              <ScrollText className="size-3 text-muted-foreground" />
              <span>{tr('orch.inspector.log', "Log")}</span>
            </Button>
          </div>

          <Separator />

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              data-testid="orch-inspector-open-golden"
              variant="secondary"
              size="xs"
              className="h-6 px-2 text-[11px]"
              onClick={() => onOpenFile?.(parsed.goldenPath)}
            >
              <BookOpen className="size-3 text-muted-foreground" />
              <span>golden.md</span>
            </Button>

            <Button
              type="button"
              data-testid="orch-inspector-open-tasks"
              variant="secondary"
              size="xs"
              className="h-6 px-2 text-[11px]"
              onClick={() => onOpenFile?.(parsed.taskBoardPath)}
            >
              <ListChecks className="size-3 text-muted-foreground" />
              <span>task-board.md</span>
            </Button>

            <Button
              type="button"
              data-testid="orch-inspector-open-milestones"
              variant="secondary"
              size="xs"
              className="h-6 px-2 text-[11px]"
              onClick={() => onOpenFile?.(parsed.milestonesPath)}
            >
              <FileText className="size-3 text-muted-foreground" />
              <span>milestones.md</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      <InspectorJobs snap={snap} busy={!!busyAction}
        cancel={(job_id) => void runCommand('cancel-' + job_id, 'StopJobCommand', { job_id })} />

      {/* Assignment Progress */}
      <Card size="sm" className="border-border/80 bg-card/85">
        <CardContent className="space-y-2.5 px-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              {tr('orch.inspector.assignments', "Assignments")}
            </span>
            <Button variant="outline" size="xs" aria-pressed={showDone}
              onClick={() => setShowDone(!showDone)}>{showDone ? tr('orch.inspector.hideDone', "Hide Done") : tr('orch.inspector.showDone', "Show Done")}</Button>
            <span
              data-testid="orch-inspector-assignment-ratio"
              className="font-mono text-[11px] font-medium tabular-nums text-muted-foreground"
            >
              {parsed.doneCount} / {parsed.cards.length}
            </span>
          </div>

          <button
            type="button"
            aria-label={tr('orch.inspector.openAssignmentBoard', "Open assignment board")}
            className="block w-full rounded-md py-1 text-left transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onClick={() => onOpenCenterView?.('board')}
          >
            <Progress value={parsed.progressPct} aria-label={tr('orch.inspector.assignmentProgress', "Assignment progress")} />
          </button>

          {visibleCards.length === 0 ? (
            <p className="text-xs text-muted-foreground">{tr('orch.inspector.noActiveAssignmentsYet', "No active assignments yet.")}</p>
          ) : (
            <div className="space-y-1.5" data-testid="orch-inspector-assignment-list">
              {visibleCards.map((card) => {
                const hasRubric = Boolean(card.rubric_id || parsed.rubricsMap[card.id])
                const isDone = DONE_CARD_STATUSES.has((card.status ?? '').toLowerCase())
                return (
                  <div
                    key={card.id}
                    data-testid={`orch-inspector-assignment-${card.id}`}
                    className="rounded-lg border border-border/70 bg-background/70 p-2 transition-colors hover:border-border"
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-start gap-1.5 text-left text-xs font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        onClick={() => onOpenCenterView?.('board', card.id)}
                      >
                        {isDone ? (
                          <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-status-success" />
                        ) : (
                          <span
                            aria-hidden
                            className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60"
                          />
                        )}
                        <span className="line-clamp-2 leading-snug">{card.title || card.id}</span>
                      </button>
                      <Badge
                        variant={cardStatusTone(card.status)}
                        className="shrink-0 px-1.5 py-0 text-[10px]"
                      >
                        {tr('orch.terms.' + (card.status || 'pending').toLowerCase(), (card.status || 'pending') ?? '')}
                      </Badge>
                    </div>

                    {(card.assignees && card.assignees.length > 0) || hasRubric ? (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        {card.assignees?.map((assignee) => (
                          <button
                            key={assignee}
                            type="button"
                            onClick={() => onOpenAgentChat?.(assignee)}
                            className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground transition-colors hover:bg-accent"
                          >
                            {assignee}
                          </button>
                        ))}
                        {hasRubric ? (
                          <button
                            type="button"
                            onClick={() => onOpenCenterView?.('rubrics', card.id)}
                            className="ml-auto inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <Network className="size-2.5" />
                            <span>{tr('orch.inspector.rubric', "Rubric")}</span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Milestones Stage Summary */}
      <Card size="sm" className="border-border/80 bg-card/85">
        <CardContent className="space-y-2 px-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Flag className="size-3 text-muted-foreground" />
              <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {tr('orch.inspector.milestones', "Milestones")}
              </span>
            </div>
            <Badge
              data-testid="orch-inspector-milestone-mode"
              variant="compactOutline"
              className="text-[10px]"
            >
              {parsed.milestoneMode === 'multiple' ? tr('orch.inspector.multiple', "Multiple") : tr('orch.inspector.single', "Single")}
            </Badge>
          </div>

          {parsed.milestonesError ? (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
            >
              <AlertTriangle className="mt-0.5 size-3 shrink-0" />
              <OrchRequestFeedback detail={parsed.milestonesError} />
            </div>
          ) : null}

          {parsed.milestoneMode === 'multiple' || parsed.milestones.length > 0 ? (
            <div className="space-y-2" data-testid="orch-inspector-milestones-section">
              {parsed.currentStage ? (
                <div className="rounded-lg border border-border/75 bg-muted/35 px-2.5 py-2">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-xs font-semibold text-foreground">
                      {parsed.currentStage.title}
                    </span>
                    <Badge
                      variant={milestoneStatusTone(parsed.currentStage.status)}
                      className="shrink-0 px-1.5 py-0 text-[10px]"
                    >
                      {tr('orch.terms.' + (parsed.currentStage.status ?? '').toLowerCase(), (parsed.currentStage.status) ?? '')}
                    </Badge>
                  </div>
                  {parsed.currentStage.summary ? (
                    <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                      {parsed.currentStage.summary}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {parsed.milestones.length > 0 ? (
                <Collapsible open={stagesOpen} onOpenChange={setStagesOpen}>
                  <CollapsibleTrigger variant="summary" className="px-2 py-1 text-xs">
                    <span className="inline-flex items-center gap-1 font-medium text-foreground">
                      {stagesOpen ? (
                        <ChevronDown className="size-3.5 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3.5 text-muted-foreground" />
                      )}
                      <span>
                        {parsed.milestones.length}{' '}
                        {parsed.milestones.length === 1 ? tr('orch.inspector.stageOne','stage') : tr('orch.inspector.stages','stages')}
                      </span>
                    </span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {stagesOpen ? tr('orch.inspector.hide', "Hide") : tr('orch.inspector.show', "Show")}
                    </span>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-1 space-y-1.5">
                    {parsed.milestones.map((stage) => (
                      <div
                        key={stage.id}
                        data-testid={`orch-inspector-stage-${stage.id}`}
                        className="rounded-md border border-border/70 bg-background/70 px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-foreground">
                            {stage.title}
                          </span>
                          <Badge
                            variant={milestoneStatusTone(stage.status)}
                            className="shrink-0 px-1.5 py-0 text-[10px]"
                          >
                            {tr('orch.terms.' + (stage.status ?? '').toLowerCase(), (stage.status) ?? '')}
                          </Badge>
                        </div>
                        {stage.summary ? (
                          <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                            {stage.summary}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </CollapsibleContent>
                </Collapsible>
              ) : null}
            </div>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {tr('orch.inspector.singleMilestoneModeActiveEdit', "Single milestone mode active. Edit")}{' '}
              <button
                type="button"
                className="font-mono text-foreground underline underline-offset-2"
                onClick={() => onOpenFile?.(parsed.milestonesPath)}
              >
                milestones.md
              </button>{' '}
              {tr('orch.inspector.toReviewOrExpandStages', "to review or expand stages.")}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function jobTime(value: unknown): number {
  const n = Number(value)
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n
  return Date.parse(String(value)) || 0
}

function InspectorJobs({ snap, busy, cancel }: {
  snap: Record<string, unknown>
  busy: boolean
  cancel: (id: string) => void
}) {
  const tr = useTranslate()
  const jobs = new Map<string, Record<string, unknown>>()
  for (const source of [snap.jobs, snap.open_jobs]) {
    if (!isRecord(source) && !Array.isArray(source)) continue
    for (const [key, raw] of Object.entries(source)) {
      if (!isRecord(raw) && typeof raw !== 'string') continue
      const fields = isRecord(raw) ? raw : {}
      const id = String(fields.id ?? fields.job_id ?? (typeof raw === 'string' ? raw : key))
      jobs.set(id, { ...jobs.get(id), ...fields })
    }
  }
  const rows = Array.from(jobs, ([id, job]) => {
    const started = jobTime(job.started)
    const ended = jobTime(job.ended)
    const reported = String(job.state || job.status || 'running')
    const state = job.stopped_by_user ? 'stopped' : ended && reported === 'running' ? 'ended' : reported
    const active = !ended && !job.stopped_by_user && typeof job.exit_code !== 'number' &&
      !/^(ended|lost|done|failed|stopped|completed|cancelled|canceled|exited|finished|killed|succeeded|success|terminated|timed_out)$/i.test(state)
    return { id, job, started, ended, state, active }
  }).sort((a, b) => (b.ended || b.started) - (a.ended || a.started))
  const active = rows.filter(row => row.active)
  const serverNow = jobTime(snap.now)
  const [clock, setClock] = useState(Date.now)
  const offset = useMemo(() => serverNow ? serverNow - Date.now() : 0, [serverNow])
  const now = clock + offset
  useEffect(() => {
    if (!active.length) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active.length])
  return (
    <Card size="sm">
      <CardContent className="space-y-2 px-3 text-xs">
        <h3 className="font-semibold">{tr('orch.inspector.activeRecentJobs', "Active & Recent Jobs")}</h3>
        {!rows.length && <p className="text-muted-foreground">{tr('orch.inspector.noJobsYet', "No jobs yet.")}</p>}
        {[...active, ...rows.filter(row => !row.active).slice(0, 5)].map(row => {
          const { job, id, started, ended, state } = row
          const duration = started && (ended || row.active)
            ? Math.max(0, Math.floor(((ended || now) - started) / 1000)) + tr('orch.terms.seconds', 's')
            : String(job.elapsed ?? (job.elapsed_sec != null ? job.elapsed_sec + tr('orch.terms.seconds', 's') : '—'))
          return (
            <div key={id} className="space-y-1 border-t pt-2 wrap-anywhere">
              <strong>{String(job.label || id)}</strong>
              <code className="block text-muted-foreground">{String(job.command ?? '')}</code>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="compactMuted">{tr('orch.terms.' + (state ?? '').toLowerCase(), (state) ?? '')}</Badge>
                <span className="tabular-nums" title={tr('orch.inspector.elapsed', "Elapsed")}>{duration}</span>
                {row.active && <Button size="xs" variant="outline" disabled={busy}
                  onClick={() => cancel(id)}>{tr('orch.inspector.cancelJob', "Cancel Job")}</Button>}
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}
