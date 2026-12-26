import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  Briefcase,
  CircleHelp,
  Clock,
  MessageSquare,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Users,
  Wrench
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import {
  refreshOrchProjectState,
  useOrchHubStore,
  type OrchHubProject
} from '../orch-bridge/orch-hub-store'
import {
  agentIsBusy,
  groupAndSortOrchRoster,
  openJobIds,
  waitingForJob,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'
import { openOrchAgentChatTab } from './orch-tab-actions'

export const OPEN_ORCH_TEAM_STATUS_EVENT = 'orch:open-team-status'

export function requestOpenOrchTeamStatusModal(projectId?: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(OPEN_ORCH_TEAM_STATUS_EVENT, {
        detail: projectId ? { projectId } : undefined
      })
    )
  }
}

export type OrchTeamStatusModalProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onClose?: () => void
  projectId?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen = 280): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized
}

function extractTextField(raw: unknown): string | null {
  if (typeof raw === 'string') return cleanText(raw)
  if (!isRecord(raw)) return null
  const title = cleanText(raw.title, 120)
  const summary =
    cleanText(raw.summary, 200) ??
    cleanText(raw.description, 200) ??
    cleanText(raw.body, 200) ??
    cleanText(raw.text, 200)
  if (title && summary && !summary.toLowerCase().startsWith(title.toLowerCase())) {
    return `${title} — ${summary}`
  }
  return title ?? summary
}

function collectWorkItems(snapshot: Record<string, unknown> | undefined): Record<string, unknown>[] {
  if (!snapshot) return []
  const workBoard = isRecord(snapshot.work_board) ? snapshot.work_board : undefined
  const raw = workBoard?.items ?? snapshot.assignments
  if (Array.isArray(raw)) {
    return raw.filter(isRecord)
  }
  if (isRecord(raw)) {
    return Object.entries(raw).flatMap(([id, value]) =>
      isRecord(value) ? [{ id, ...value }] : []
    )
  }
  return []
}

const DONE_STATUSES = new Set(['done', 'completed', 'passed', 'archived'])
const ACTIVE_STATUSES = new Set(['in_progress', 'active', 'running', 'working', 'review'])

/**
 * Resolve a clean, human-readable Assignment Summary for an agent without leaking model names or raw status.md dumps.
 */
export function resolveAgentAssignmentSummary(
  member: OrchRosterMember & { assignment_summary?: string },
  snapshot: Record<string, unknown> | undefined
): string | null {
  // Match assigned work_board cards (prefer active / non-done cards).
  const cards = collectWorkItems(snapshot).filter((card) => {
    const assignees = Array.isArray(card.assignees)
      ? card.assignees.filter((a): a is string => typeof a === 'string')
      : typeof card.assignee === 'string'
        ? [card.assignee]
        : []
    return assignees.includes(member.id)
  })
  const bestCardSummary = (() => {
    if (cards.length === 0) return null
    const sorted = cards.slice().sort((a, b) => {
      const sa = String(a.status || '').toLowerCase()
      const sb = String(b.status || '').toLowerCase()
      const rank = (s: string) => (ACTIVE_STATUSES.has(s) ? 0 : DONE_STATUSES.has(s) ? 2 : 1)
      return rank(sa) - rank(sb)
    })
    return extractTextField(sorted[0])
  })()

  const fromMember = cleanText(member.assignment_summary)
  if (fromMember) {
    if (
      bestCardSummary &&
      bestCardSummary.toLowerCase().startsWith(fromMember.toLowerCase()) &&
      bestCardSummary.length > fromMember.length
    ) {
      return bestCardSummary
    }
    return fromMember
  }

  const agentsMap = isRecord(snapshot?.agents) ? snapshot.agents : undefined
  const rawAgentVal = agentsMap?.[member.id]
  const rawAgent = isRecord(rawAgentVal) ? rawAgentVal : undefined
  if (rawAgent) {
    const direct =
      extractTextField(rawAgent.assignment_summary) ??
      extractTextField(rawAgent.assignment) ??
      extractTextField(rawAgent.current_task) ??
      extractTextField(rawAgent.task)
    if (direct) return direct
  }

  if (bestCardSummary) return bestCardSummary

  const turnsMap = isRecord(snapshot?.turns) ? snapshot.turns : undefined
  const rawTurnVal = turnsMap?.[member.id]
  const rawTurn = isRecord(rawTurnVal) ? rawTurnVal : undefined
  if (rawTurn) {
    const reply = isRecord(rawTurn.reply) ? rawTurn.reply : undefined
    const splitSummary = isRecord(reply?.split_summary) ? reply.split_summary : undefined
    const fromTurn =
      extractTextField(rawTurn.assignment) ??
      extractTextField(rawTurn.input) ??
      cleanText(splitSummary?.sentence) ??
      cleanText(splitSummary?.phrase)
    if (fromTurn) return fromTurn
  }

  const fromAgentLastInput = rawAgent
    ? extractTextField(rawAgent.last_input) ??
      extractTextField(isRecord(rawAgent.summary) ? rawAgent.summary.sentence : undefined)
    : null
  if (fromAgentLastInput) return fromAgentLastInput

  return cleanText(member.summary_phrase)
}

function roleBadgeLabel(member: OrchRosterMember): string {
  const role = (member.role || 'worker').toLowerCase()
  if (role === 'manager') return 'Manager'
  if (role === 'worker') {
    const tier = (member.tier || '').toLowerCase() === 'deep' ? 'Deep' : 'Fast'
    return `Worker · ${tier}`
  }
  if (role === 'critic') return 'Critic'
  return role.charAt(0).toUpperCase() + role.slice(1)
}

function roleDotColor(role: string): string {
  switch (role.toLowerCase()) {
    case 'manager':
      return 'bg-emerald-500'
    case 'worker':
      return 'bg-sky-500'
    case 'critic':
      return 'bg-amber-500'
    default:
      return 'bg-violet-500'
  }
}

type StatusPresentation = {
  label: string
  variant: 'success' | 'warning' | 'destructive' | 'compactMuted' | 'secondary'
  pulse?: boolean
}

function resolveStatusPresentation(member: OrchRosterMember): StatusPresentation {
  const status = (member.status || 'idle').toLowerCase()
  if (member.stopped_by_user || status === 'stopped') {
    return { label: 'Stopped', variant: 'compactMuted' }
  }
  if (['error', 'failed', 'crashed', 'dead'].includes(status)) {
    return { label: 'Failed', variant: 'destructive' }
  }
  if (member.pending_question) {
    return { label: 'Needs you', variant: 'warning' }
  }
  if (waitingForJob(member)) {
    return { label: 'Waiting · Job', variant: 'warning' }
  }
  if (['writing', 'running', 'working', 'busy', 'switching'].includes(status)) {
    return { label: 'Working', variant: 'success', pulse: true }
  }
  return { label: 'Idle', variant: 'compactMuted' }
}

function AgentStatusRow({
  member,
  assignmentSummary,
  indented = false,
  onOpenChat
}: {
  member: OrchRosterMember
  assignmentSummary: string | null
  indented?: boolean
  onOpenChat: (member: OrchRosterMember) => void
}): React.JSX.Element {
  const status = resolveStatusPresentation(member)
  const jobs = openJobIds(member)
  const secondaryPhrase =
    member.summary_phrase &&
    assignmentSummary &&
    member.summary_phrase.trim() !== assignmentSummary.trim()
      ? member.summary_phrase.trim()
      : null

  return (
    <button
      type="button"
      data-orch-team-status-agent={member.id}
      onClick={() => onOpenChat(member)}
      className={cn(
        'group flex w-full flex-col gap-1.5 rounded-lg border border-border/70 bg-card/60 px-3 py-2.5 text-left transition-colors hover:border-border hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        indented && 'ml-5 w-[calc(100%-1.25rem)] border-dashed bg-muted/25'
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              roleDotColor(member.role),
              status.pulse && 'animate-pulse'
            )}
            aria-hidden
          />
          <span className="truncate text-[13px] font-semibold text-foreground">
            {member.display || member.id}
          </span>
        </span>
        <Badge variant="compactOutline" className="text-[10px]">
          {roleBadgeLabel(member)}
        </Badge>
        {member.role === 'critic' && member.paired_with ? (
          <span className="text-[11px] text-muted-foreground">
            paired with {member.paired_with}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {member.active_tool ? (
            <Badge variant="compactSubtle" className="gap-1 text-[10px]">
              <Wrench className="size-2.5" aria-hidden />
              <span className="max-w-36 truncate">{member.active_tool}</span>
            </Badge>
          ) : null}
          {jobs.length > 0 ? (
            <Badge variant="compactWarning" className="gap-1 text-[10px]">
              <Briefcase className="size-2.5" aria-hidden />
              <span>{jobs.length === 1 ? jobs[0] : `${jobs.length} jobs`}</span>
            </Badge>
          ) : null}
          <Badge variant={status.variant} className="text-[11px]">
            {status.label === 'Needs you' ? (
              <CircleHelp className="size-3" aria-hidden />
            ) : status.label === 'Failed' ? (
              <AlertCircle className="size-3" aria-hidden />
            ) : null}
            {status.label}
          </Badge>
          <MessageSquare
            className="size-3.5 text-muted-foreground/60 opacity-0 transition-opacity group-hover:opacity-100"
            aria-hidden
          />
        </div>
      </div>

      <div className="flex items-start gap-2 pl-4">
        <span className="shrink-0 pt-0.5 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
          Assignment
        </span>
        <p
          data-orch-assignment-summary={member.id}
          className={cn(
            'min-w-0 flex-1 text-xs leading-relaxed break-words',
            assignmentSummary ? 'text-foreground/90' : 'italic text-muted-foreground'
          )}
        >
          {assignmentSummary ?? 'No active assignment'}
        </p>
      </div>

      {secondaryPhrase ? (
        <div className="flex items-center gap-1.5 pl-4 text-[11px] text-muted-foreground">
          <Clock className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{secondaryPhrase}</span>
        </div>
      ) : null}
    </button>
  )
}

export function OrchTeamStatusModal({
  open: controlledOpen,
  onOpenChange,
  onClose,
  projectId: propProjectId
}: OrchTeamStatusModalProps = {}): React.JSX.Element {
  const t = useTranslate()
  const { activeProject, activeProjectId, projects, stateSnapshotsByProject } = useOrchHubStore()
  const [internalOpen, setInternalOpen] = useState(false)
  const [eventProjectId, setEventProjectId] = useState<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)

  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : internalOpen

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalOpen(next)
      }
      onOpenChange?.(next)
      if (!next) {
        onClose?.()
      }
    },
    [isControlled, onOpenChange, onClose]
  )

  useEffect(() => {
    const handleOpen = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string } | undefined>).detail
      if (detail?.projectId) {
        setEventProjectId(detail.projectId)
      }
      setOpen(true)
    }
    window.addEventListener(OPEN_ORCH_TEAM_STATUS_EVENT, handleOpen)
    return () => window.removeEventListener(OPEN_ORCH_TEAM_STATUS_EVENT, handleOpen)
  }, [setOpen])

  const resolvedProjectId = propProjectId ?? eventProjectId ?? activeProjectId
  const project: OrchHubProject | null = useMemo(
    () => projects.find((p) => p.id === resolvedProjectId) ?? activeProject,
    [projects, resolvedProjectId, activeProject]
  )
  const snapshot = resolvedProjectId ? stateSnapshotsByProject[resolvedProjectId] : undefined

  useEffect(() => {
    if (open && resolvedProjectId && !stateSnapshotsByProject[resolvedProjectId]) {
      void refreshOrchProjectState(resolvedProjectId)
    }
  }, [open, resolvedProjectId, stateSnapshotsByProject])

  const grouped = useMemo(
    () => groupAndSortOrchRoster(project?.roster ?? []),
    [project?.roster]
  )

  const runMeta = useMemo(() => {
    const run = isRecord(snapshot?.run) ? snapshot.run : undefined
    const discussion = isRecord(snapshot?.discussion) ? snapshot.discussion : undefined
    const paused = project?.paused === true || snapshot?.paused === true || run?.paused === true
    const night = run?.night === true || (isRecord(snapshot?.settings) && snapshot.settings.night === true)
    const inDiscussion =
      typeof discussion?.phase === 'string' &&
      discussion.phase !== '' &&
      discussion.phase !== 'idle' &&
      discussion.phase !== 'closed'
    const workingCount = grouped.ordered.filter((m) => agentIsBusy(m) && !waitingForJob(m)).length
    const waitingCount = grouped.ordered.filter((m) => waitingForJob(m) || m.pending_question).length
    return {
      paused,
      night,
      inDiscussion,
      workingCount,
      waitingCount,
      totalCount: grouped.ordered.length
    }
  }, [snapshot, project?.paused, grouped.ordered])

  const handleRefresh = useCallback(async () => {
    if (!resolvedProjectId || refreshing) return
    setRefreshing(true)
    try {
      await refreshOrchProjectState(resolvedProjectId)
    } finally {
      setRefreshing(false)
    }
  }, [resolvedProjectId, refreshing])

  const handleOpenChat = useCallback(
    (member: OrchRosterMember) => {
      if (project) {
        openOrchAgentChatTab(project, member)
      }
      setOpen(false)
    },
    [project, setOpen]
  )

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        data-orch-team-status-modal="true"
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
      >
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12 text-left">
          <div className="flex flex-wrap items-center gap-2">
            <Users className="size-4 text-muted-foreground" aria-hidden />
            <DialogTitle className="text-base font-semibold">
              {t('orch.teamStatus.title', 'Team Status')}
            </DialogTitle>
            {project?.name ? (
              <Badge variant="compactOutline">{project.name}</Badge>
            ) : null}
            <Badge variant={runMeta.paused ? 'warning' : 'success'} className="gap-1">
              {runMeta.paused ? (
                <Pause className="size-2.5" aria-hidden />
              ) : (
                <Play className="size-2.5" aria-hidden />
              )}
              {runMeta.paused ? 'Paused' : 'Running'}
            </Badge>
            {runMeta.night ? (
              <Badge variant="secondary" className="gap-1">
                <Moon className="size-2.5" aria-hidden />
                Night Mode
              </Badge>
            ) : null}
            {runMeta.inDiscussion ? (
              <Badge variant="warning">Discussion Mode</Badge>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="ml-auto"
              disabled={refreshing || !resolvedProjectId}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw className={cn('size-3', refreshing && 'animate-spin')} />
              {t('orch.teamStatus.refresh', 'Refresh')}
            </Button>
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            {runMeta.totalCount === 0
              ? t('orch.teamStatus.emptyRoster', 'No active agents in this project.')
              : `${runMeta.totalCount} agents · ${runMeta.workingCount} working · ${runMeta.waitingCount} waiting · Click an agent to open its chat.`}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 scrollbar-sleek">
          {grouped.ordered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border py-10 text-center">
              <Users className="size-5 text-muted-foreground" aria-hidden />
              <p className="text-sm font-medium text-foreground">
                {t('orch.teamStatus.noAgents', 'No active team members')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(
                  'orch.teamStatus.noAgentsHint',
                  'Use + Add Agent in the Team Roster to spin up workers or critics.'
                )}
              </p>
            </div>
          ) : (
            <>
              {grouped.manager.length > 0 ? (
                <section aria-label="Manager" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Manager
                  </h3>
                  <div className="space-y-2">
                    {grouped.manager.map((member) => (
                      <AgentStatusRow
                        key={member.id}
                        member={member}
                        assignmentSummary={resolveAgentAssignmentSummary(member, snapshot)}
                        onOpenChat={handleOpenChat}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {grouped.workerPairs.length > 0 ? (
                <section aria-label="Workers and Critics" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Workers &amp; Critics
                  </h3>
                  <div className="space-y-2">
                    {grouped.workerPairs.map((pair, idx) => (
                      <div
                        key={pair.worker?.id ?? pair.critic?.id ?? idx}
                        className="space-y-1.5"
                      >
                        {pair.worker ? (
                          <AgentStatusRow
                            member={pair.worker}
                            assignmentSummary={resolveAgentAssignmentSummary(pair.worker, snapshot)}
                            onOpenChat={handleOpenChat}
                          />
                        ) : null}
                        {pair.critic ? (
                          <AgentStatusRow
                            member={pair.critic}
                            assignmentSummary={resolveAgentAssignmentSummary(pair.critic, snapshot)}
                            indented={Boolean(pair.worker)}
                            onOpenChat={handleOpenChat}
                          />
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {grouped.support.length > 0 ? (
                <section aria-label="Support" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Support
                  </h3>
                  <div className="space-y-2">
                    {grouped.support.map((member) => (
                      <AgentStatusRow
                        key={member.id}
                        member={member}
                        assignmentSummary={resolveAgentAssignmentSummary(member, snapshot)}
                        onOpenChat={handleOpenChat}
                      />
                    ))}
                  </div>
                </section>
              ) : null}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default OrchTeamStatusModal
