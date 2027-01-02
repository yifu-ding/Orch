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
import { LoadingSpinner, SpinnerFrame } from '@/components/ui/LoadingSpinner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { cn } from '@/lib/class-names'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import {
  refreshOrchProjectState,
  useOrchHubStore,
  type OrchHubProject
} from '../orch-bridge/orch-hub-store'
import {
  agentIsBusy,
  groupAndSortOrchRoster,
  normalizeOrchDisplayName,
  openJobIds,
  resolveOrchAgentLifecycleBadge,
  stripOrchMarkdown,
  waitingForJob,
  type OrchAgentLifecycleBadgeKind,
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

function isZhLocale(): boolean {
  return getUiLanguageTag().toLowerCase().startsWith('zh')
}

function tr(t: Translate, key: string, en: string, zh: string): string {
  return t(key, isZhLocale() ? zh : en)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen = 280): string | null {
  if (typeof value !== 'string') return null
  const normalized = stripOrchMarkdown(value)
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
    cleanText(raw.text, 200) ??
    cleanText(raw.line, 200)
  if (title && summary && !summary.toLowerCase().startsWith(title.toLowerCase())) {
    return `${title} — ${summary}`
  }
  return title ?? summary
}

const DONE_STATUSES = new Set(['done', 'completed', 'passed', 'archived'])
const ACTIVE_STATUSES = new Set(['current', 'in_progress', 'active', 'running', 'working', 'review', 'blocked'])

function collectAllWorkItems(snapshot: Record<string, unknown> | undefined): Record<string, unknown>[] {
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

function collectWorkItems(snapshot: Record<string, unknown> | undefined): Record<string, unknown>[] {
  return collectAllWorkItems(snapshot).filter((item) => {
    const status = String(item.status || '').toLowerCase()
    return !DONE_STATUSES.has(status) && status !== 'dropped'
  })
}

function extractGoalHeadline(goalRaw: unknown): string | null {
  if (typeof goalRaw !== 'string') return null
  for (const rawLine of goalRaw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    // Skip pure markdown divider lines or bare top-level generic headers
    if (/^[-*_]{3,}$/.test(trimmed)) continue
    if (/^#+\s*(?:goal|project\s+goal|目标|项目目标)\s*$/i.test(trimmed)) continue
    const cleaned = cleanText(trimmed, 100)
    if (cleaned) return cleaned
  }
  return null
}

function buildManagerCoordinatorSummary(
  snapshot: Record<string, unknown> | undefined,
  projectGoal?: string
): string {
  const zh = isZhLocale()
  const run = isRecord(snapshot?.run) ? snapshot.run : undefined
  const goalHead =
    extractGoalHeadline(projectGoal) ??
    extractGoalHeadline(run?.goal) ??
    extractGoalHeadline(snapshot?.goal)

  const milestoneBoard = isRecord(snapshot?.milestone_board) ? snapshot.milestone_board : undefined
  const rawMilestones = milestoneBoard?.milestones ?? snapshot?.milestones
  const milestones: Record<string, unknown>[] = Array.isArray(rawMilestones)
    ? rawMilestones.filter(isRecord)
    : isRecord(rawMilestones)
      ? Object.values(rawMilestones).filter(isRecord)
      : []
  const currentMilestone = milestones.find((m) =>
    ['current', 'in_progress', 'active'].includes(String(m.status || '').toLowerCase())
  )
  const milestoneTitle = currentMilestone ? cleanText(currentMilestone.title, 70) : null

  const allItems = collectAllWorkItems(snapshot).filter(
    (item) => String(item.status || '').toLowerCase() !== 'dropped'
  )
  const total = allItems.length
  const doneCount = allItems.filter((item) =>
    DONE_STATUSES.has(String(item.status || '').toLowerCase())
  ).length
  const activeCount = total - doneCount

  const parts: string[] = []
  if (goalHead) parts.push(goalHead)
  if (milestoneTitle && (!goalHead || !goalHead.toLowerCase().includes(milestoneTitle.toLowerCase()))) {
    parts.push(zh ? `里程碑：${milestoneTitle}` : `Milestone: ${milestoneTitle}`)
  }
  if (total > 0) {
    parts.push(
      zh
        ? `${activeCount} 进行中 · ${doneCount}/${total} 已完成`
        : `${activeCount} active · ${doneCount}/${total} done`
    )
  }
  if (parts.length > 0) {
    const joined = parts.join(' · ')
    return joined.length > 160 ? `${joined.slice(0, 159)}…` : joined
  }
  return zh ? '协调项目运行' : 'Coordinating project run'
}

type ActiveStatusJob = {
  id: string
  agent: string
  label: string
  command: string
  startedMs: number
  elapsedSec: number
}

const TERMINAL_JOB_STATE_RE =
  /^(ended|lost|done|failed|stopped|completed|cancelled|canceled|exited|finished|killed|succeeded|success|terminated|timed_out)$/i

function parseJobTimestampMs(value: unknown): number {
  if (value === null || value === undefined || value === '' || value === false) return 0
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : 0
  }
  const str = String(value).trim()
  if (!str) return 0
  const n = Number(str)
  if (Number.isFinite(n)) {
    return n > 0 ? (n < 1e12 ? n * 1000 : n) : 0
  }
  const parsed = Date.parse(str)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function formatElapsedDuration(totalSeconds: number, zh: boolean): string {
  const secs = Math.max(0, Math.floor(totalSeconds))
  if (secs < 60) return zh ? `${secs}秒` : `${secs}s`
  const mins = Math.floor(secs / 60)
  const remSecs = secs % 60
  if (mins < 60) return zh ? `${mins}分${remSecs}秒` : `${mins}m ${remSecs}s`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return zh ? `${hours}时${remMins}分` : `${hours}h ${remMins}m`
}

function collectActiveJobs(
  snapshot: Record<string, unknown> | undefined,
  roster: readonly OrchRosterMember[],
  nowMs: number
): ActiveStatusJob[] {
  const rawById = new Map<string, Record<string, unknown>>()
  if (snapshot) {
    for (const source of [snapshot.jobs, snapshot.open_jobs]) {
      if (!isRecord(source) && !Array.isArray(source)) continue
      for (const [key, entry] of Object.entries(source)) {
        if (!isRecord(entry) && typeof entry !== 'string') continue
        const fields = isRecord(entry) ? entry : {}
        const id = String(fields.id ?? fields.job_id ?? (typeof entry === 'string' ? entry : key))
        if (!id) continue
        rawById.set(id, { ...rawById.get(id), ...fields })
      }
    }
  }

  for (const member of roster) {
    for (const job of member.jobs ?? []) {
      if (!job?.id) continue
      rawById.set(job.id, {
        ...rawById.get(job.id),
        id: job.id,
        agent: job.agent || member.id,
        label: job.label,
        command: job.command,
        state: job.state,
        started: job.started,
        ended: job.ended,
        elapsed_sec: job.elapsed_sec,
        exit_code: job.exit_code
      })
    }
    for (const id of openJobIds(member)) {
      if (!id || rawById.has(id)) continue
      rawById.set(id, { id, agent: member.id, label: id, state: 'running' })
    }
  }

  const active: ActiveStatusJob[] = []
  for (const [id, job] of rawById.entries()) {
    const startedMs = parseJobTimestampMs(job.started)
    const endedMs = parseJobTimestampMs(job.ended)
    const reported = String(job.state || job.status || 'running')
    const isRunning =
      !endedMs &&
      !job.stopped_by_user &&
      typeof job.exit_code !== 'number' &&
      !TERMINAL_JOB_STATE_RE.test(reported)
    if (!isRunning) continue
    const elapsedSec =
      startedMs > 0
        ? Math.max(0, Math.floor((nowMs - startedMs) / 1000))
        : Math.max(0, Math.floor(Number(job.elapsed_sec) || 0))
    active.push({
      id,
      agent: String(job.agent || job.owner || ''),
      label: String(job.label || id),
      command: String(job.command || ''),
      startedMs,
      elapsedSec
    })
  }
  return active.sort((a, b) => b.startedMs - a.startedMs || a.id.localeCompare(b.id))
}

function standingDutySummary(role: string): string | null {
  const zh = isZhLocale()
  switch (role.toLowerCase()) {
    case 'advisor':
      return zh
        ? '顾问评审、策略建议与定期巡检'
        : 'Advisory review, strategy & periodic check-ins'
    case 'monitor':
      return zh
        ? '监控活跃执行者与后台任务'
        : 'Standing watch over active workers & background jobs'
    case 'fixer':
      return zh
        ? '按需故障排查与运行时修复'
        : 'On-demand troubleshooting & runtime repair'
    case 'auditor':
      return zh
        ? '独立进度与评审标准合规审计'
        : 'Independent progress & rubric compliance audit'
    default:
      return null
  }
}

function normalizeForDedup(text: string | null | undefined): string {
  if (!text) return ''
  return stripOrchMarkdown(text)
    .replace(/(?:\.{2,3}|…)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Resolve a clean, human-readable Assignment Summary for an agent without leaking model names,
 * raw status.md dumps, or falling back to chat output reports (`last_report` / `summary_phrase`).
 */
export function resolveAgentAssignmentSummary(
  member: OrchRosterMember & { assignment_summary?: string },
  snapshot: Record<string, unknown> | undefined,
  projectGoal?: string
): string | null {
  const role = (member.role || 'worker').toLowerCase()
  const zh = isZhLocale()

  // Match active (non-done, non-dropped) assigned work_board cards.
  const activeCards = collectWorkItems(snapshot)
  const cards = activeCards.filter((card) => {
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
      const rank = (s: string) => (ACTIVE_STATUSES.has(s) ? 0 : 1)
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

  // Role-specific truthful fallbacks (never fall back to reply/split_summary/summary_phrase!)
  if (role === 'manager') {
    return buildManagerCoordinatorSummary(snapshot, projectGoal)
  }

  if (role === 'critic') {
    const activeReviews = isRecord(snapshot?.active_reviews) ? snapshot.active_reviews : undefined
    const rev = isRecord(activeReviews?.[member.id]) ? (activeReviews?.[member.id] as Record<string, unknown>) : undefined
    const revWorker = typeof rev?.worker === 'string' && rev.worker.trim() ? rev.worker.trim() : member.paired_with
    if (rev && (rev.active === true || agentIsBusy(member)) && revWorker) {
      return zh ? `评审 ${revWorker}` : `Reviewing ${revWorker}`
    }
    if (member.paired_with) {
      const reviewCard = activeCards.find((card) => {
        const st = String(card.status || '').toLowerCase()
        const assignees = Array.isArray(card.assignees)
          ? card.assignees.filter((a): a is string => typeof a === 'string')
          : []
        return st === 'review' && assignees.includes(member.paired_with)
      })
      const reviewTitle = reviewCard ? cleanText(reviewCard.title, 120) : null
      if (reviewTitle) {
        return zh ? `评审 ${reviewTitle}` : `Reviewing ${reviewTitle}`
      }
    }
    return null
  }

  const duty = standingDutySummary(role)
  if (duty) return duty

  return null
}

function roleBadgeLabel(member: OrchRosterMember, t: Translate): string {
  const role = (member.role || 'worker').toLowerCase()
  if (role === 'advisor') return tr(t, 'orch.roles.advisor', 'Advisor', '顾问')
  if (role === 'manager') return tr(t, 'orch.roles.manager', 'Manager', '管理者')
  if (role === 'worker') {
    const isDeep = (member.tier || '').toLowerCase() === 'deep'
    return isDeep
      ? tr(t, 'orch.roles.workerDeep', 'Worker · Deep', '执行者 · 深度')
      : tr(t, 'orch.roles.workerFast', 'Worker · Fast', '执行者 · 快速')
  }
  if (role === 'critic') return tr(t, 'orch.roles.critic', 'Critic', '评审者')
  if (role === 'monitor') return tr(t, 'orch.roles.monitor', 'Monitor', '监控')
  if (role === 'fixer') return tr(t, 'orch.roles.fixer', 'Fixer', '修复')
  if (role === 'auditor') return tr(t, 'orch.roles.auditor', 'Auditor', '审计')
  return role.charAt(0).toUpperCase() + role.slice(1)
}

function roleDotColor(role: string): string {
  switch (role.toLowerCase()) {
    case 'advisor':
      return 'bg-indigo-500'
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
  kind: OrchAgentLifecycleBadgeKind
  label: string
  variant: 'success' | 'warning' | 'destructive' | 'compactMuted' | 'secondary'
  pulse?: boolean
  spinning?: boolean
  tooltip?: string
}

function resolveStatusPresentation(member: OrchRosterMember, t: Translate): StatusPresentation {
  const lifecycle = resolveOrchAgentLifecycleBadge(member)
  if (lifecycle.kind === 'switching') {
    return {
      kind: 'switching',
      label: tr(t, 'orch.status.switching', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'warning',
      spinning: true,
      tooltip: lifecycle.tooltip
    }
  }
  if (lifecycle.kind === 'fail') {
    return {
      kind: 'fail',
      label: tr(t, 'orch.status.fail', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'destructive',
      tooltip: lifecycle.tooltip
    }
  }
  if (lifecycle.kind === 'closed') {
    return {
      kind: 'closed',
      label: tr(t, 'orch.status.closed', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'compactMuted'
    }
  }
  if (lifecycle.kind === 'stopped') {
    return {
      kind: 'stopped',
      label: tr(t, 'orch.status.stopped', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'compactMuted'
    }
  }
  if (lifecycle.kind === 'paused') {
    return {
      kind: 'paused',
      label: tr(t, 'orch.status.paused', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'warning'
    }
  }
  if (lifecycle.kind === 'needs_you') {
    return {
      kind: 'needs_you',
      label: tr(t, 'orch.status.needsYou', 'Needs you', '需要您处理'),
      variant: 'warning'
    }
  }
  if (lifecycle.kind === 'waiting_job') {
    return {
      kind: 'waiting_job',
      label: tr(t, 'orch.status.waitingJob', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'warning'
    }
  }
  if (lifecycle.kind === 'working') {
    return {
      kind: 'working',
      label: tr(t, 'orch.status.working', lifecycle.labelEn, lifecycle.labelZh),
      variant: 'success',
      pulse: true
    }
  }
  return {
    kind: 'idle',
    label: tr(t, 'orch.status.idle', lifecycle.labelEn, lifecycle.labelZh),
    variant: 'compactMuted'
  }
}

function AgentStatusRow({
  member,
  assignmentSummary,
  activeJobs = [],
  indented = false,
  onOpenChat,
  t
}: {
  member: OrchRosterMember
  assignmentSummary: string | null
  activeJobs?: readonly ActiveStatusJob[]
  indented?: boolean
  onOpenChat: (member: OrchRosterMember) => void
  t: Translate
}): React.JSX.Element {
  const zh = isZhLocale()
  const status = resolveStatusPresentation(member, t)
  const jobs = openJobIds(member)
  const displayName = member.alias || normalizeOrchDisplayName(member.display, member.id, member.role)
  const isSupportRole =
    member.group === 'support' ||
    ['advisor', 'monitor', 'fixer', 'auditor'].includes((member.role || '').toLowerCase())

  const rawSecondary = cleanText(member.last_report || member.summary_phrase || '', 220)
  const normAssign = normalizeForDedup(assignmentSummary)
  const normSecondary = normalizeForDedup(rawSecondary)
  const isDuplicateReport =
    Boolean(normAssign && normSecondary) &&
    (normSecondary === normAssign ||
      normAssign.startsWith(normSecondary) ||
      normSecondary.startsWith(normAssign))
  const secondaryPhrase = rawSecondary && !isDuplicateReport ? rawSecondary : null

  const fieldLabel = isSupportRole
    ? tr(t, 'orch.teamStatus.duty', 'Duty', '职责')
    : tr(t, 'orch.teamStatus.assignment', 'Assignment', '任务')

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
            {displayName}
          </span>
        </span>
        <Badge variant="compactOutline" className="text-[10px]">
          {roleBadgeLabel(member, t)}
        </Badge>
        {member.role === 'critic' && member.paired_with ? (
          <span className="text-[11px] text-muted-foreground">
            {zh ? `配对 ${member.paired_with}` : `paired with ${member.paired_with}`}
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
              <span>
                {jobs.length === 1
                  ? jobs[0]
                  : zh
                    ? `${jobs.length} 个任务`
                    : `${jobs.length} jobs`}
              </span>
            </Badge>
          ) : null}
          <Badge
            variant={status.variant}
            data-orch-status={status.kind}
            title={status.tooltip ?? status.label}
            className="gap-1 text-[11px]"
          >
            {status.spinning ? (
              <LoadingSpinner className="size-2.5" />
            ) : status.kind === 'needs_you' ? (
              <CircleHelp className="size-3" aria-hidden />
            ) : status.kind === 'fail' ? (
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
          {fieldLabel}
        </span>
        <p
          data-orch-assignment-summary={member.id}
          className={cn(
            'min-w-0 flex-1 text-xs leading-relaxed break-words',
            assignmentSummary ? 'text-foreground/90' : 'italic text-muted-foreground'
          )}
        >
          {assignmentSummary ??
            tr(t, 'orch.teamStatus.noActiveAssignment', 'No active assignment', '暂无活动任务')}
        </p>
      </div>

      {activeJobs.length > 0 ? (
        <div
          data-orch-agent-active-jobs={member.id}
          className="space-y-1 pl-4"
        >
          {activeJobs.map((job) => (
            <div
              key={job.id}
              className="flex flex-wrap items-center gap-1.5 rounded-md border border-orange-500/25 bg-orange-500/[0.06] px-2 py-1 text-[11px]"
            >
              <Briefcase className="size-3 shrink-0 text-orange-600 dark:text-orange-400" aria-hidden />
              <span className="font-medium text-foreground">{job.label}</span>
              {job.command ? (
                <code className="max-w-72 truncate font-mono text-[10px] text-muted-foreground">
                  {job.command}
                </code>
              ) : null}
              <span className="ml-auto font-mono text-[10px] tabular-nums text-orange-700 dark:text-orange-300">
                {formatElapsedDuration(job.elapsedSec, zh)}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {secondaryPhrase ? (
        <div
          data-orch-last-report={member.id}
          className="flex items-center gap-1.5 pl-4 text-[11px] text-muted-foreground"
        >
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
  const zh = isZhLocale()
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

  const serverNowMs = parseJobTimestampMs(snapshot?.now)
  const [clockMs, setClockMs] = useState(Date.now)
  const serverNowAnchorMs = useMemo(() => Date.now(), [serverNowMs])
  const effectiveNowMs = serverNowMs
    ? serverNowMs + Math.max(0, clockMs - serverNowAnchorMs)
    : clockMs

  const activeJobs = useMemo(
    () => collectActiveJobs(snapshot, grouped.ordered, effectiveNowMs),
    [snapshot, grouped.ordered, effectiveNowMs]
  )

  useEffect(() => {
    if (!open || activeJobs.length === 0) return
    const timer = window.setInterval(() => setClockMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, activeJobs.length])

  const memberById = useMemo(() => {
    const map = new Map<string, OrchRosterMember>()
    for (const m of grouped.ordered) map.set(m.id, m)
    return map
  }, [grouped.ordered])

  const activeJobsByAgent = useMemo(() => {
    const map = new Map<string, ActiveStatusJob[]>()
    for (const job of activeJobs) {
      if (!job.agent) continue
      const list = map.get(job.agent)
      if (list) list.push(job)
      else map.set(job.agent, [job])
    }
    return map
  }, [activeJobs])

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

  const advisorHeading = tr(t, 'orch.teamStatus.advisor', 'Advisor', '顾问')
  const managerHeading = tr(t, 'orch.teamStatus.manager', 'Manager', '管理者')
  const workersHeading = tr(t, 'orch.teamStatus.workersAndCritics', 'Workers & Critics', '执行者与评审者')
  const supportHeading = tr(t, 'orch.teamStatus.support', 'Support', '支持角色')
  const activeJobsHeading = tr(t, 'orch.teamStatus.activeJobs', 'Active Jobs', '运行中任务')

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
              {tr(t, 'orch.teamStatus.title', 'Team Status', '团队状态')}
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
              {runMeta.paused
                ? tr(t, 'orch.status.paused', 'Paused', '已暂停')
                : tr(t, 'orch.status.running', 'Running', '运行中')}
            </Badge>
            {runMeta.night ? (
              <Badge variant="secondary" className="gap-1">
                <Moon className="size-2.5" aria-hidden />
                {tr(t, 'orch.runMode.night', 'Night Mode', '夜间模式')}
              </Badge>
            ) : null}
            {runMeta.inDiscussion ? (
              <Badge variant="warning">
                {tr(t, 'orch.runMode.discussion', 'Discussion Mode', '讨论模式')}
              </Badge>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="ml-auto"
              disabled={refreshing || !resolvedProjectId}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? (
                <SpinnerFrame className="size-3">
                  <RefreshCw className="block size-full" />
                </SpinnerFrame>
              ) : (
                <RefreshCw className="size-3" />
              )}
              {tr(t, 'orch.teamStatus.refresh', 'Refresh', '刷新')}
            </Button>
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            {runMeta.totalCount === 0
              ? tr(t, 'orch.teamStatus.emptyRoster', 'No active agents in this project.', '当前项目暂无活跃智能体。')
              : zh
                ? `${runMeta.totalCount} 个智能体 · ${runMeta.workingCount} 个工作中 · ${runMeta.waitingCount} 个等待中 · 点击智能体打开对话。`
                : `${runMeta.totalCount} agents · ${runMeta.workingCount} working · ${runMeta.waitingCount} waiting · Click an agent to open its chat.`}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 scrollbar-sleek">
          {activeJobs.length > 0 ? (
            <section
              aria-label={activeJobsHeading}
              data-testid="orch-team-status-active-jobs"
              className="space-y-1.5 rounded-lg border border-orange-500/30 bg-orange-500/[0.06] px-3 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Briefcase className="size-3.5 text-orange-600 dark:text-orange-400" aria-hidden />
                  <h3 className="text-[11px] font-semibold tracking-wider text-orange-800 uppercase dark:text-orange-200">
                    {activeJobsHeading}
                  </h3>
                </div>
                <Badge variant="compactWarning" className="tabular-nums text-[10px]">
                  {activeJobs.length}
                </Badge>
              </div>
              <div className="space-y-1">
                {activeJobs.map((job) => (
                  <div
                    key={job.id}
                    className="flex flex-wrap items-center gap-2 rounded-md bg-background/70 px-2 py-1 text-xs"
                  >
                    <span className="font-medium text-foreground">{job.label}</span>
                    {job.agent ? (
                      <Badge variant="compactOutline" className="text-[10px]">
                        {memberById.get(job.agent)?.alias || memberById.get(job.agent)?.display || job.agent}
                      </Badge>
                    ) : null}
                    {job.command ? (
                      <code className="max-w-sm truncate font-mono text-[11px] text-muted-foreground">
                        {job.command}
                      </code>
                    ) : null}
                    <span className="ml-auto font-mono text-[11px] tabular-nums text-orange-700 dark:text-orange-300">
                      {formatElapsedDuration(job.elapsedSec, zh)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {grouped.ordered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border py-10 text-center">
              <Users className="size-5 text-muted-foreground" aria-hidden />
              <p className="text-sm font-medium text-foreground">
                {tr(t, 'orch.teamStatus.noAgents', 'No active team members', '暂无活跃团队成员')}
              </p>
              <p className="text-xs text-muted-foreground">
                {tr(
                  t,
                  'orch.teamStatus.noAgentsHint',
                  'Use + Add Agent in the Team Roster to spin up workers or critics.',
                  '使用团队列表中的 + 添加智能体 来启动执行者或评审者。'
                )}
              </p>
            </div>
          ) : (
            <>
              {grouped.advisor.length > 0 ? (
                <section aria-label={advisorHeading} data-status-section="advisor" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {advisorHeading}
                  </h3>
                  <div className="space-y-2">
                    {grouped.advisor.map((member) => (
                      <AgentStatusRow
                        key={member.id}
                        member={member}
                        assignmentSummary={resolveAgentAssignmentSummary(member, snapshot, project?.goal)}
                        activeJobs={activeJobsByAgent.get(member.id)}
                        onOpenChat={handleOpenChat}
                        t={t}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {grouped.manager.length > 0 ? (
                <section aria-label={managerHeading} data-status-section="manager" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {managerHeading}
                  </h3>
                  <div className="space-y-2">
                    {grouped.manager.map((member) => (
                      <AgentStatusRow
                        key={member.id}
                        member={member}
                        assignmentSummary={resolveAgentAssignmentSummary(member, snapshot, project?.goal)}
                        activeJobs={activeJobsByAgent.get(member.id)}
                        onOpenChat={handleOpenChat}
                        t={t}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {grouped.workerPairs.length > 0 ? (
                <section aria-label={workersHeading} data-status-section="workers" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {workersHeading}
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
                            assignmentSummary={resolveAgentAssignmentSummary(pair.worker, snapshot, project?.goal)}
                            activeJobs={activeJobsByAgent.get(pair.worker.id)}
                            onOpenChat={handleOpenChat}
                            t={t}
                          />
                        ) : null}
                        {pair.critic ? (
                          <AgentStatusRow
                            member={pair.critic}
                            assignmentSummary={resolveAgentAssignmentSummary(pair.critic, snapshot, project?.goal)}
                            activeJobs={activeJobsByAgent.get(pair.critic.id)}
                            indented={Boolean(pair.worker)}
                            onOpenChat={handleOpenChat}
                            t={t}
                          />
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {grouped.support.length > 0 ? (
                <section aria-label={supportHeading} data-status-section="support" className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {supportHeading}
                  </h3>
                  <div className="space-y-2">
                    {grouped.support.map((member) => (
                      <AgentStatusRow
                        key={member.id}
                        member={member}
                        assignmentSummary={resolveAgentAssignmentSummary(member, snapshot, project?.goal)}
                        activeJobs={activeJobsByAgent.get(member.id)}
                        onOpenChat={handleOpenChat}
                        t={t}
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
