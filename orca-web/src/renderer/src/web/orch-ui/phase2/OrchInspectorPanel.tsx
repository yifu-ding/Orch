import { ReportButton } from '../ReportButton'
import { hasOpenOrchManager } from '../OrchProjectSetupCard'
import { SoundSettings } from '../TalkSounds'
import {
  ORCH_SHOW_DONE_STORAGE_KEY,
  formatOrchJobElapsed,
  readOrchBooleanPreference,
  writeOrchBooleanPreference
} from '../orch-ui-primitives'
import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileText,
  Flag,
  Info,
  Kanban,
  ListChecks,
  ListFilter,
  Moon,
  Network,
  Pause,
  Play,
  RefreshCw,
  ScrollText,
  Sparkles,
  Target
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { LoadingSpinner, SpinnerFrame } from '@/components/ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import {
  clearOrchDiscussionOptimisticOverride,
  isOrchDiscussionOptimisticallyCleared,
  markOrchDiscussionOptimisticallyCleared,
  useOrchOptimisticGateState
} from '../../orch-bridge/orch-chat-runtime'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import {
  resolveOrchAgentLifecycleBadge,
  type OrchRosterMember
} from '../../orch-bridge/orch-roster'
import { sendOrchCommand } from '../../orch-bridge/orch-url'
import {
  openOrchAgentChatById,
  openOrchCenterViewTab,
  openOrchWorkspaceFileTab
} from '../orch-tab-actions'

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
  options?: string[]
  recommended?: number | null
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
  parent?: string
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
  const intlLocale = useIntlLocale()
  const isZh = intlLocale.toLowerCase().startsWith('zh')
  const { activeProject, activeProjectId, projects, stateSnapshotsByProject } = useOrchHubStore()
  const pid = projectId ?? activeProjectId
  const project = useMemo(
    () => projects.find((p) => p.id === pid) ?? activeProject,
    [projects, pid, activeProject]
  )
  const rawSnap = pid ? stateSnapshotsByProject[pid] : undefined
  const snap = (rawSnap ?? {}) as Record<string, unknown>
  const optimistic = useOrchOptimisticGateState(pid)

  const [showDone, setShowDone] = useState<boolean>(() =>
    readOrchBooleanPreference(ORCH_SHOW_DONE_STORAGE_KEY, false)
  )
  const [showAllAssignments, setShowAllAssignments] = useState(false)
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
    const runObj = isRecord(snap.run) ? snap.run : undefined
    const rawRound =
      typeof snap.round === 'number'
        ? snap.round
        : typeof snap.rounds === 'number'
          ? snap.rounds
          : typeof runObj?.round === 'number'
            ? runObj.round
            : 0
    const round = Number.isFinite(rawRound) && rawRound > 0 ? rawRound : 0
    let turnsCount = 0
    if (typeof snap.turns_count === 'number' && Number.isFinite(snap.turns_count)) {
      turnsCount = Math.max(0, snap.turns_count)
    } else if (typeof snap.turnsCount === 'number' && Number.isFinite(snap.turnsCount)) {
      turnsCount = Math.max(0, snap.turnsCount)
    } else if (isRecord(snap.turns)) {
      turnsCount = Object.values(snap.turns).filter((t) => {
        if (!isRecord(t)) return Boolean(t)
        return Boolean(t.id || t.started || t.ended || t.status)
      }).length
    } else if (Array.isArray(snap.turns)) {
      turnsCount = snap.turns.length
    }
    const isInitialStart = paused && round === 0 && turnsCount === 0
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
            ? rawDisc.question_ids.filter((q): q is string => typeof q === 'string')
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
          options: Array.isArray(raw.options)
            ? raw.options.filter((opt): opt is string => typeof opt === 'string')
            : undefined,
          recommended: typeof raw.recommended === 'number' ? raw.recommended : null,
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
          parent: typeof raw.parent === 'string' && raw.parent ? raw.parent : undefined,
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
    const childrenByParent = new Map<string, InspectorWorkCard[]>()
    for (const c of cards) {
      if (!c.parent) continue
      const list = childrenByParent.get(c.parent) ?? []
      list.push(c)
      childrenByParent.set(c.parent, list)
    }
    const taskGroups = cards
      .filter((c) => !c.parent && childrenByParent.has(c.id))
      .map((group) => {
        const children = childrenByParent.get(group.id) ?? []
        const childDone = children.filter((ch) =>
          DONE_CARD_STATUSES.has((ch.status ?? '').toLowerCase())
        ).length
        return { ...group, childDone, childTotal: children.length }
      })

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

    const goalPath = '.orch/goal.md'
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
      round,
      turnsCount,
      isInitialStart,
      discussion,
      gatesMap,
      openUserGates,
      cards,
      taskGroups,
      doneCount,
      progressPct,
      rubricsMap,
      pendingRubricCount,
      activeMirrorCount,
      milestoneMode,
      milestonesError,
      milestones,
      currentStage,
      goalPath,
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
      if (command === 'ResumeRun' && !hasOpenOrchManager(project?.roster) && !parsed.managerId) {
        setError(
          tr(
            'orch.projectSetup.needManagerToStart',
            'Please add a Manager agent before starting the project.'
          )
        )
        return
      }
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
    [busyAction, pid, project?.roster, parsed.managerId, parsed.discussion?.question_ids, parsed.openUserGates, tr]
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

  const rosterById = useMemo(() => {
    const map = new Map<string, OrchRosterMember>()
    for (const member of project?.roster ?? []) {
      map.set(member.id, member)
    }
    return map
  }, [project?.roster])

  const openAgentChat = useCallback(
    (agentId: string) => {
      if (onOpenAgentChat) {
        onOpenAgentChat(agentId)
      } else {
        openOrchAgentChatById(agentId, project)
      }
    },
    [onOpenAgentChat, project]
  )

  const openAssignmentDetail = useCallback(
    (assignmentId: string) => {
      if (onOpenCenterView) {
        onOpenCenterView('board', assignmentId)
      } else {
        openOrchCenterViewTab('board', {
          project,
          boardViewMode: 'dag',
          assignmentId
        })
      }
    },
    [onOpenCenterView, project]
  )

  const openWorkspaceFile = useCallback(
    (relPath: string) => {
      if (onOpenFile) {
        onOpenFile(relPath)
      } else {
        openOrchWorkspaceFileTab(relPath, { project })
      }
    },
    [onOpenFile, project]
  )

  const visibleCards = parsed.cards.filter(card =>
    showDone || !DONE_CARD_STATUSES.has((card.status ?? '').toLowerCase()))
  const DEFAULT_VISIBLE_ASSIGNMENTS = 5
  const hasMoreAssignments = visibleCards.length > DEFAULT_VISIBLE_ASSIGNMENTS
  const displayedCards =
    showAllAssignments || !hasMoreAssignments
      ? visibleCards
      : visibleCards.slice(0, DEFAULT_VISIBLE_ASSIGNMENTS)
  const hiddenAssignmentsCount = visibleCards.length - displayedCards.length
  const discussionPhase = parsed.discussion?.phase
  const isDiscussionOpen = discussionPhase === 'open'
  const isDiscussionApplying = discussionPhase === 'applying'

  return (
    <TooltipProvider delayDuration={200}>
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
            {refreshing ? (
              <SpinnerFrame className="size-3.5">
                <RefreshCw className="block size-full" />
              </SpinnerFrame>
            ) : (
              <RefreshCw className="size-3.5" />
            )}
          </Button>
        </div>

        {/* Simplified Run Lifecycle + Night Mode + Discussion Card */}
        <Card
          size="sm"
          data-testid="orch-inspector-run-card"
          className="border-border/80 bg-card/85"
        >
          <CardContent className="space-y-2 px-3">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <Badge
                data-testid="orch-inspector-run-status"
                variant={parsed.paused ? 'warning' : 'success'}
                className="text-[11px]"
              >
                {parsed.paused ? tr('orch.inspector.paused', "Paused") : tr('orch.inspector.active', "Active")}
              </Badge>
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

            <div
              data-testid="orch-inspector-control-row"
              className="flex items-center gap-1"
            >
              {/* Night Mode (with embedded info icon + tooltip directly on button) */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="xs"
                    variant={night ? 'default' : 'outline'}
                    role="switch"
                    data-testid="orch-inspector-night-toggle"
                    className="flex-auto px-1.5 text-[11px] whitespace-nowrap"
                    aria-label={tr('orch.inspector.nightMode', "Night Mode")}
                    aria-checked={night}
                    disabled={!rawSnap || !!busyAction}
                    onClick={() => void runCommand('night', 'ConfigureRun', { night: !night })}
                  >
                    <Moon className="size-3 shrink-0" aria-hidden="true" />
                    <span>{tr('orch.inspector.nightMode', "Night Mode")}</span>
                    <Info className="size-2.5 shrink-0 opacity-65" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-60 text-xs leading-snug">
                  {tr(
                    'orch.inspector.nightModeTooltip',
                    'Night Mode lets agents auto-approve routine rubrics and continue working autonomously without waiting for manual approvals.'
                  )}
                </TooltipContent>
              </Tooltip>

              {/* Start / Pause / Resume */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    data-testid="orch-inspector-pause-toggle"
                    data-orch-run-action={
                      parsed.isInitialStart ? 'start' : parsed.paused ? 'resume' : 'pause'
                    }
                    variant={parsed.paused ? 'default' : 'outline'}
                    size="xs"
                    className="flex-auto px-1.5 text-[11px] whitespace-nowrap"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runCommand('run-toggle', parsed.paused ? 'ResumeRun' : 'PauseRun')
                    }
                  >
                    {parsed.isInitialStart ? (
                      <>
                        <Play className="size-3 shrink-0" />
                        <span>{tr('orch.inspector.start', isZh ? '开始' : 'Start')}</span>
                      </>
                    ) : parsed.paused ? (
                      <>
                        <Play className="size-3 shrink-0" />
                        <span>{tr('orch.inspector.resume', isZh ? '继续' : 'Resume')}</span>
                      </>
                    ) : (
                      <>
                        <Pause className="size-3 shrink-0" />
                        <span>{tr('orch.inspector.pause', isZh ? '暂停' : 'Pause')}</span>
                      </>
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-60 text-xs leading-snug">
                  {parsed.isInitialStart
                    ? tr(
                        'orch.inspector.startTooltip',
                        isZh
                          ? '启动项目 —— 智能体将读取 .orch/goal.md 并开始工作。'
                          : 'Start the project — agents will read .orch/goal.md and begin working.'
                      )
                    : tr(
                        'orch.inspector.pauseTooltip',
                        'Pause lets active turns and jobs finish normally, stops auto-dispatch afterward, and queues new messages until resumed.'
                      )}
                </TooltipContent>
              </Tooltip>

              {/* Discussion */}
              {isDiscussionOpen ? (
                <div className="flex flex-auto items-center gap-1">
                  <Button
                    type="button"
                    data-testid="orch-inspector-discussion-apply"
                    variant="default"
                    size="xs"
                    className="flex-auto px-1.5 text-[11px] whitespace-nowrap"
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
                    variant="outline"
                    size="xs"
                    className="flex-auto px-1.5 text-[11px] whitespace-nowrap"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runCommand('discussion-end', 'DiscussionEnd', {
                        agent: parsed.managerId
                      })
                    }
                  >
                    {tr('orch.inspector.end', "End")}
                  </Button>
                </div>
              ) : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      data-testid="orch-inspector-discussion-start"
                      variant="outline"
                      size="xs"
                      className="flex-auto px-1.5 text-[11px] whitespace-nowrap"
                      disabled={busyAction !== null || isDiscussionApplying}
                      onClick={() =>
                        void runCommand('discussion-start', 'DiscussionStart', {
                          agent: parsed.managerId
                        })
                      }
                    >
                      <Sparkles className="size-3 shrink-0" />
                      <span>{tr('orch.inspector.discussion', "Discussion")}</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-60 text-xs leading-snug">
                    {tr(
                      'orch.inspector.discussionTooltip',
                      'Discussion mode holds live dispatch so you can brainstorm and plan safely with the Manager, then Apply or End.'
                    )}
                  </TooltipContent>
                </Tooltip>
              )}
              {project && <SoundSettings members={project.roster} night={night} />}
            </div>

            {(() => {
              const roundsUsed = typeof snap.rounds === 'number' ? snap.rounds : 0
              const roundLimitVal =
                isRecord(snap.settings) && typeof snap.settings.round_limit === 'number'
                  ? snap.settings.round_limit
                  : 0
              const remaining = roundLimitVal - roundsUsed
              if (roundLimitVal <= 0 || remaining >= 50) return null
              const message =
                remaining <= 0
                  ? isZh
                    ? `轮次已达上限（${roundsUsed}/${roundLimitVal}），是否增加 50 轮？`
                    : `Round limit reached (${roundsUsed}/${roundLimitVal}) — add 50 rounds?`
                  : isZh
                    ? `当前剩余 ${remaining} 轮（不足 50），是否增加 50 轮？`
                    : `Only ${remaining} rounds left — add 50 rounds?`
              return (
                <div
                  data-testid="orch-inspector-round-limit-warning"
                  className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1 text-[11px] text-destructive"
                >
                  <span className="min-w-0 leading-snug">{message}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="orch-inspector-add-50-rounds"
                    disabled={busyAction !== null}
                    className="h-5 shrink-0 border-destructive/40 px-1.5 text-[10px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() =>
                      void runCommand('add-rounds', 'ConfigureRun', {
                        round_limit: roundLimitVal + 50
                      })
                    }
                  >
                    {isZh ? '+50 轮' : '+50 rounds'}
                  </Button>
                </div>
              )
            })()}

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
              <div className="space-y-1.5">
                {parsed.discussion.question_ids.map((qid) => {
                  const gate = parsed.gatesMap[qid]
                  if (!gate?.text && !(gate?.options && gate.options.length > 0)) return null
                  return (
                    <div
                      key={qid}
                      className="min-w-0 space-y-1.5 overflow-hidden rounded-md border border-status-warning-border bg-status-warning-background px-2 py-1.5 text-[11px] leading-snug break-words [overflow-wrap:anywhere] text-status-warning-text"
                    >
                      {gate.text ? <div className="font-medium">{gate.text}</div> : null}
                      {gate.options && gate.options.length > 0 ? (
                        <div className="space-y-1">
                          {gate.options.map((rawOpt, idx) => {
                            const cleaned = rawOpt.replace(/\s*\((?:recommended)\)\s*$/i, '')
                            const isRec = cleaned !== rawOpt || gate.recommended === idx
                            const selected = applyDiscussionText.trim() === cleaned.trim()
                            return (
                              <button
                                key={`${qid}-opt-${idx}`}
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => setApplyDiscussionText(cleaned)}
                                className={cn(
                                  'flex w-full items-start gap-1.5 rounded border px-1.5 py-1 text-left text-[11px] leading-snug transition-colors',
                                  selected
                                    ? 'border-primary/70 bg-primary/15 text-foreground'
                                    : 'border-status-warning-border/60 bg-background/70 text-foreground/90 hover:bg-accent/60'
                                )}
                              >
                                <span className="mt-px shrink-0 font-mono text-[10px] text-muted-foreground">
                                  {idx + 1}.
                                </span>
                                <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                                  {cleaned}
                                  {isRec ? (
                                    <Badge
                                      variant="compactOutline"
                                      className="ml-1 px-1 py-0 text-[9px] font-normal"
                                    >
                                      {tr('orch.needsYou.recommended', 'Recommended')}
                                    </Badge>
                                  ) : null}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : null}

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

          <div
            data-testid="orch-inspector-quick-open-row"
            className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  data-testid="orch-inspector-open-goal"
                  variant="secondary"
                  size="xs"
                  title={parsed.goalPath}
                  className="h-6 min-w-0 flex-1 gap-1 px-1.5 text-[11px]"
                  onClick={() =>
                    onOpenFile
                      ? onOpenFile(parsed.goalPath)
                      : openOrchWorkspaceFileTab(parsed.goalPath, { project })
                  }
                >
                  <Target className="size-2.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">goal.md</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="font-mono text-[11px]">
                {parsed.goalPath}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  data-testid="orch-inspector-open-golden"
                  variant="secondary"
                  size="xs"
                  title={parsed.goldenPath}
                  className="h-6 min-w-0 flex-1 gap-1 px-1.5 text-[11px]"
                  onClick={() =>
                    onOpenFile
                      ? onOpenFile(parsed.goldenPath)
                      : openOrchWorkspaceFileTab(parsed.goldenPath, { project })
                  }
                >
                  <BookOpen className="size-2.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">golden.md</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="font-mono text-[11px]">
                {parsed.goldenPath}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  data-testid="orch-inspector-open-tasks"
                  variant="secondary"
                  size="xs"
                  title={parsed.taskBoardPath}
                  className="h-6 min-w-0 flex-1 gap-1 px-1.5 text-[11px]"
                  onClick={() =>
                    onOpenFile
                      ? onOpenFile(parsed.taskBoardPath)
                      : openOrchWorkspaceFileTab(parsed.taskBoardPath, { project })
                  }
                >
                  <ListChecks className="size-2.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">task-board.md</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="font-mono text-[11px]">
                {parsed.taskBoardPath}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  data-testid="orch-inspector-open-milestones"
                  variant="secondary"
                  size="xs"
                  title={parsed.milestonesPath}
                  className="h-6 min-w-0 flex-1 gap-1 px-1.5 text-[11px]"
                  onClick={() =>
                    onOpenFile
                      ? onOpenFile(parsed.milestonesPath)
                      : openOrchWorkspaceFileTab(parsed.milestonesPath, { project })
                  }
                >
                  <FileText className="size-2.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">milestones.md</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="font-mono text-[11px]">
                {parsed.milestonesPath}
              </TooltipContent>
            </Tooltip>
          </div>
        </CardContent>
      </Card>

      <InspectorJobs
        snap={snap}
        busy={!!busyAction}
        rosterById={rosterById}
        onOpenAgentChat={openAgentChat}
        cancel={(job_id) => void runCommand('cancel-' + job_id, 'StopJobCommand', { job_id })}
      />

      {/* Assignment Progress */}
      <Card size="sm" className="border-border/80 bg-card/85">
        <CardContent className="space-y-2.5 px-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              {tr('orch.inspector.assignments', "Assignments")}
            </span>
            <div className="flex items-center gap-1.5">
              <Popover>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="outline"
                        className="relative"
                        aria-label={tr('orch.inspector.filterAssignments', 'Filter assignments')}
                        data-filter-active={!showDone ? 'true' : undefined}
                      >
                        <ListFilter className="size-3.5" />
                        {!showDone ? (
                          <span
                            data-testid="inspector-filter-active-dot"
                            className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary"
                          />
                        ) : null}
                      </Button>
                    </PopoverTrigger>
                  </TooltipTrigger>
                  <TooltipContent>
                    {tr('orch.inspector.filterAssignments', 'Filter assignments')}
                  </TooltipContent>
                </Tooltip>
                <PopoverContent align="end" className="w-44 p-2">
                  <label className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-accent">
                    <Checkbox
                      checked={!showDone}
                      aria-label={tr('orch.inspector.hideDone', 'Hide Done')}
                      onCheckedChange={(checked) => {
                        const next = checked !== true
                        setShowDone(next)
                        writeOrchBooleanPreference(ORCH_SHOW_DONE_STORAGE_KEY, next)
                      }}
                    />
                    <span>{tr('orch.inspector.hideDone', 'Hide Done')}</span>
                  </label>
                </PopoverContent>
              </Popover>
              <span
                data-testid="orch-inspector-assignment-ratio"
                className="font-mono text-[11px] font-medium tabular-nums text-muted-foreground"
              >
                {parsed.doneCount} / {parsed.cards.length}
              </span>
            </div>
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
            <div className="space-y-1.5">
              <div
                className={cn(
                  'space-y-1.5',
                  showAllAssignments && 'max-h-[420px] overflow-y-auto pr-0.5'
                )}
                data-testid="orch-inspector-assignment-list"
              >
                {displayedCards.map((card) => {
                const hasRubric = Boolean(card.rubric_id || parsed.rubricsMap[card.id])
                const isDone = DONE_CARD_STATUSES.has((card.status ?? '').toLowerCase())
                return (
                  <div
                    key={card.id}
                    data-testid={`orch-inspector-assignment-${card.id}`}
                    onClick={() => openAssignmentDetail(card.id)}
                    className="cursor-pointer rounded-lg border border-border/70 bg-background/70 p-2 transition-colors hover:border-border hover:bg-accent/30"
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-start gap-1.5 text-left text-xs font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        onClick={(e) => {
                          e.stopPropagation()
                          openAssignmentDetail(card.id)
                        }}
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
                        {card.assignees?.map((assignee) => {
                          const member =
                            rosterById.get(assignee) ??
                            Array.from(rosterById.values()).find(
                              (m) =>
                                (m.alias || '').toLowerCase() === assignee.toLowerCase() ||
                                (m.display || '').toLowerCase() === assignee.toLowerCase()
                            )
                          const displayLabel = member?.alias || member?.display || assignee
                          const targetAgentId = member?.id || assignee
                          const lifecycle = member ? resolveOrchAgentLifecycleBadge(member) : null
                          return (
                            <button
                              key={assignee}
                              type="button"
                              title={lifecycle?.tooltip}
                              onClick={(e) => {
                                e.stopPropagation()
                                openAgentChat(targetAgentId)
                              }}
                              className={cn(
                                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                                lifecycle?.kind === 'fail'
                                  ? 'bg-destructive/15 text-destructive hover:bg-destructive/20'
                                  : lifecycle?.kind === 'switching'
                                    ? 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                                    : 'bg-secondary text-secondary-foreground hover:bg-accent'
                              )}
                            >
                              {lifecycle?.kind === 'switching' ? (
                                <LoadingSpinner className="size-2.5" />
                              ) : null}
                              <span>{displayLabel}</span>
                            </button>
                          )
                        })}
                        {hasRubric ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              if (onOpenCenterView) {
                                onOpenCenterView('rubrics', card.id)
                              } else {
                                openOrchCenterViewTab('rubrics', { project, targetId: card.id })
                              }
                            }}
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
              {hasMoreAssignments ? (
                <button
                  type="button"
                  data-testid="orch-inspector-assignments-show-more"
                  onClick={() => setShowAllAssignments((prev) => !prev)}
                  className="flex w-full items-center justify-center gap-1 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {showAllAssignments
                    ? tr('orch.inspector.showLess', 'Show less')
                    : `${tr('orch.inspector.showMore', 'Show more')} (+${hiddenAssignmentsCount})`}
                </button>
              ) : null}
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
            <div className="flex items-center gap-1.5">
              {pid && parsed.milestones.length === 0 && <ReportButton project={pid} scope="project" item="project" />}
              <Badge
                data-testid="orch-inspector-milestone-mode"
                variant="compactOutline"
                className="text-[10px]"
              >
                {parsed.milestoneMode === 'multiple'
                  ? tr('orch.inspector.multiple', "Multiple")
                  : parsed.milestones.length === 0 && parsed.taskGroups.length > 0
                    ? isZh ? '任务组' : 'Task groups'
                    : tr('orch.inspector.single', "Single")}
              </Badge>
            </div>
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
                <div className="block w-full rounded-lg border border-border/75 bg-muted/35 px-2.5 py-2 text-left">
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className="truncate text-xs font-semibold text-foreground"
                      title={parsed.currentStage.title}
                    >
                      {parsed.currentStage.title}
                    </span>
                    <Badge
                      variant={milestoneStatusTone(parsed.currentStage.status)}
                      className="shrink-0 px-1.5 py-0 text-[10px]"
                    >
                      {tr('orch.terms.' + (parsed.currentStage.status ?? '').toLowerCase(), (parsed.currentStage.status) ?? '')}
                    </Badge>
                  </div>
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
                  <CollapsibleContent className="mt-1 max-h-[220px] space-y-1.5 overflow-y-auto pr-0.5">
                    {parsed.milestones.map((stage) => (
                      <div
                        key={stage.id}
                        data-testid={`orch-inspector-stage-${stage.id}`}
                        className="block w-full rounded-md border border-border/70 bg-background/70 px-2.5 py-1.5 text-left text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="truncate font-medium text-foreground"
                            title={stage.title}
                          >
                            {stage.title}
                          </span>
                          {pid && <ReportButton project={pid} scope="milestone" item={stage.id} />}
                          <Badge
                            variant={milestoneStatusTone(stage.status)}
                            className="shrink-0 px-1.5 py-0 text-[10px]"
                          >
                            {tr('orch.terms.' + (stage.status ?? '').toLowerCase(), (stage.status) ?? '')}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </CollapsibleContent>
                </Collapsible>
              ) : null}
            </div>
          ) : parsed.taskGroups.length > 0 ? (
            <div className="space-y-2" data-testid="orch-inspector-task-groups-section">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {isZh
                  ? '原多里程碑已迁移至任务板任务组，并行与依赖以任务板为准。'
                  : 'Stages live as task groups on the Assignment Board so concurrency and dependencies stay in one place.'}
              </p>
              <Collapsible open={stagesOpen} onOpenChange={setStagesOpen}>
                <CollapsibleTrigger variant="summary" className="px-2 py-1 text-xs">
                  <span className="inline-flex items-center gap-1 font-medium text-foreground">
                    {stagesOpen ? (
                      <ChevronDown className="size-3.5 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    )}
                    <span>
                      {isZh
                        ? `${parsed.taskGroups.length} 个任务组`
                        : `${parsed.taskGroups.length} ${parsed.taskGroups.length === 1 ? 'task group' : 'task groups'}`}
                    </span>
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {stagesOpen ? tr('orch.inspector.hide', "Hide") : tr('orch.inspector.show', "Show")}
                  </span>
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-1 max-h-[220px] space-y-1.5 overflow-y-auto pr-0.5">
                  {parsed.taskGroups.map((group) => (
                    <button
                      key={group.id}
                      type="button"
                      data-testid={`orch-inspector-group-${group.id}`}
                      className="flex w-full items-center justify-between gap-2 rounded-md border border-border/70 bg-background/70 px-2.5 py-1.5 text-left text-xs hover:border-primary/50 hover:bg-muted/30"
                      onClick={() => openAssignmentDetail(group.id)}
                    >
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={group.title}>
                        <span className="mr-1.5 font-mono text-[10px] text-muted-foreground">{group.id}</span>
                        {group.title}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                        {group.childDone}/{group.childTotal}
                      </span>
                      <Badge
                        variant={milestoneStatusTone(group.status)}
                        className="shrink-0 px-1.5 py-0 text-[10px]"
                      >
                        {tr('orch.terms.' + (group.status ?? '').toLowerCase(), group.status ?? '')}
                      </Badge>
                    </button>
                  ))}
                </CollapsibleContent>
              </Collapsible>
            </div>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {tr('orch.inspector.singleMilestoneModeActiveEdit', "Single milestone mode active. Edit")}{' '}
              <button
                type="button"
                className="font-mono text-foreground underline underline-offset-2"
                onClick={() => openWorkspaceFile(parsed.milestonesPath)}
              >
                milestones.md
              </button>{' '}
              {tr('orch.inspector.toReviewOrExpandStages', "to review or expand stages.")}
            </p>
          )}
        </CardContent>
      </Card>
      </div>
    </TooltipProvider>
  )
}

function jobTime(value: unknown): number {
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n
  if (typeof value === 'string' && value.trim()) return Date.parse(value) || 0
  return 0
}

const FINISHED_JOB_WINDOW_MS = 60_000

function InspectorJobs({
  snap,
  busy,
  rosterById,
  onOpenAgentChat,
  cancel
}: {
  snap: Record<string, unknown>
  busy: boolean
  rosterById: Map<string, OrchRosterMember>
  onOpenAgentChat: (agentId: string) => void
  cancel: (id: string) => void
}) {
  const tr = useTranslate()
  const intlLocale = useIntlLocale()
  const isZh = intlLocale.toLowerCase().startsWith('zh')
  const [open, setOpen] = useState(true)
  const [expandedJobCmds, setExpandedJobCmds] = useState<Record<string, boolean>>({})
  const [, setTick] = useState(0)

  const serverNow = jobTime(snap.now)
  const serverSyncRef = useRef<{ serverNow: number; localNow: number }>({
    serverNow,
    localNow: Date.now()
  })
  if (serverSyncRef.current.serverNow !== serverNow) {
    serverSyncRef.current = { serverNow, localNow: Date.now() }
  }
  const localNow = Date.now()
  const now = serverNow
    ? serverNow + Math.max(0, localNow - serverSyncRef.current.localNow)
    : localNow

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
    const active =
      !ended &&
      !job.stopped_by_user &&
      typeof job.exit_code !== 'number' &&
      !/^(ended|lost|done|failed|stopped|completed|cancelled|canceled|exited|finished|killed|succeeded|success|terminated|timed_out)$/i.test(
        state
      )
    return { id, job, started, ended, state, active }
  }).sort((a, b) => (b.ended || b.started) - (a.ended || a.started))

  const active = rows.filter((row) => row.active)
  const recentFinished = rows.filter(
    (row) => !row.active && row.ended > 0 && now - row.ended <= FINISHED_JOB_WINDOW_MS
  )
  const visibleRows = [...active, ...recentFinished]

  useEffect(() => {
    if (active.length > 0) {
      const timer = window.setInterval(() => setTick((n) => n + 1), 1000)
      return () => window.clearInterval(timer)
    }
    if (recentFinished.length > 0) {
      const timer = window.setInterval(() => setTick((n) => n + 1), 10_000)
      return () => window.clearInterval(timer)
    }
    return undefined
  }, [active.length, recentFinished.length])

  if (visibleRows.length === 0) return null

  return (
    <Card size="sm" data-testid="orch-inspector-active-jobs" className="border-border/80 bg-card/85">
      <CardContent className="px-3 text-xs">
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger
            variant="summary"
            data-testid="orch-inspector-active-jobs-toggle"
            className="w-full px-0 py-0.5 text-xs"
          >
            <span className="inline-flex items-center gap-1.5 font-semibold tracking-wider text-muted-foreground uppercase">
              {open ? (
                <ChevronDown className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" />
              )}
              <span>{tr('orch.inspector.activeJobs', 'Active Jobs')}</span>
            </span>
            <Badge
              variant="compactMuted"
              data-testid="orch-inspector-active-jobs-count"
              className="tabular-nums"
            >
              {visibleRows.length}
            </Badge>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 max-h-[260px] space-y-2 overflow-y-auto pr-0.5">
            {visibleRows.map((row) => {
              const { job, id, started, ended, state } = row
              const jobAgent =
                (typeof job.agent === 'string' && job.agent.trim()) ||
                (typeof job.owner === 'string' && job.owner.trim()) ||
                (id.includes('/') ? id.split('/')[0]!.trim() : '')
              const agentMember = jobAgent ? rosterById.get(jobAgent) : undefined
              const agentLifecycle = agentMember
                ? resolveOrchAgentLifecycleBadge(agentMember)
                : null
              const duration =
                started && (ended || row.active)
                  ? formatOrchJobElapsed(((ended || now) - started) / 1000)
                  : job.elapsed_sec != null
                    ? formatOrchJobElapsed(Number(job.elapsed_sec))
                    : String(job.elapsed ?? '—')
              return (
                <div
                  key={id}
                  data-testid={`orch-inspector-job-${id}`}
                  role={jobAgent ? 'button' : undefined}
                  tabIndex={jobAgent ? 0 : undefined}
                  onClick={jobAgent ? () => onOpenAgentChat(jobAgent) : undefined}
                  onKeyDown={
                    jobAgent
                      ? (e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault()
                            onOpenAgentChat(jobAgent)
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    'space-y-1 rounded-md border-t border-border/70 pt-2 wrap-anywhere',
                    jobAgent &&
                      'cursor-pointer px-1.5 pb-1.5 transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                  )}
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <strong
                      className="line-clamp-2 text-[12px] leading-snug font-medium"
                      title={String(job.label || id)}
                    >
                      {String(job.label || id)}
                    </strong>
                    {jobAgent ? (
                      <Badge
                        variant={
                          agentLifecycle?.kind === 'fail'
                            ? 'destructive'
                            : agentLifecycle?.kind === 'switching'
                              ? 'warning'
                              : 'compactOutline'
                        }
                        className="shrink-0 gap-1 font-mono text-[10px]"
                      >
                        {agentLifecycle?.kind === 'switching' ? (
                          <LoadingSpinner className="size-2.5" />
                        ) : null}
                        {agentMember?.alias || agentMember?.display || jobAgent}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={row.active ? 'warning' : 'compactMuted'}>
                      {tr('orch.terms.' + (state ?? '').toLowerCase(), state ?? '')}
                    </Badge>
                    <span className="tabular-nums text-[11px] text-muted-foreground" title={tr('orch.inspector.elapsed', "Elapsed")}>
                      {duration}
                    </span>
                    {String(job.command ?? '').trim() ? (
                      <button
                        type="button"
                        data-testid={`orch-inspector-job-cmd-toggle-${id}`}
                        aria-expanded={Boolean(expandedJobCmds[id])}
                        title={tr('orch.inspector.toggleCommand', 'Show raw command')}
                        onClick={(e) => {
                          e.stopPropagation()
                          setExpandedJobCmds((prev) => ({ ...prev, [id]: !prev[id] }))
                        }}
                        className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-mono text-[10px] text-muted-foreground/75 transition-colors hover:bg-muted/70 hover:text-foreground"
                      >
                        {expandedJobCmds[id] ? (
                          <ChevronDown className="size-2.5" />
                        ) : (
                          <ChevronRight className="size-2.5" />
                        )}
                        <span>cmd</span>
                      </button>
                    ) : null}
                    {row.active ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation()
                          cancel(id)
                        }}
                      >
                        {tr('orch.inspector.cancelJob', "Cancel Job")}
                      </Button>
                    ) : null}
                  </div>
                  {expandedJobCmds[id] && String(job.command ?? '').trim() ? (
                    <code
                      data-testid={`orch-inspector-job-cmd-${id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="block max-h-28 overflow-y-auto rounded bg-muted/50 px-1.5 py-1 font-mono text-[10.5px] break-all text-muted-foreground select-text"
                    >
                      {String(job.command ?? '')}
                    </code>
                  ) : null}
                </div>
              )
            })}
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  )
}
