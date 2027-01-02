import React, { useEffect, useRef, useState } from 'react'
import {
  CornerDownRight,
  Kanban,
  Network,
  ShieldCheck,
  Sparkles,
  TerminalSquare,
  type LucideIcon
} from 'lucide-react'
import { AgentVariantIcon } from '@/components/agent/icons/AgentVariantIcon'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { getOrchServerNowSec, useOrchHubStore } from '../orch-bridge/orch-hub-store'
import { sendOrchCommand } from '../orch-bridge/orch-url'
import { OrchAgentControls, OrchNamingCard, OrchTeamActions } from './OrchAgentControls'
import {
  cleanOrchModelName,
  mapOrchBackendToOrcaAgent,
  normalizeOrchDisplayName,
  openJobIds,
  resolveOrchAgentLifecycleBadge,
  resolveOrchEffectiveEffort,
  showsOrchUnread,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'
import {
  needsOrchProjectSetup,
  requestOpenOrchProjectSetup
} from './OrchProjectSetupCard'
import {
  getFocusedOrchAgentId,
  getFocusedOrchCenterViewKind,
  openOrchAgentChatTab,
  openOrchCenterViewTab,
  type OrchCenterViewKind
} from './orch-tab-actions'

const WORKBENCH_COMPACT_WIDTH_PX = 236

const WORKBENCH_LAUNCH_ITEMS: ReadonlyArray<{
  kind: OrchCenterViewKind
  key: string
  labelEn: string
  labelZh: string
  fullEn: string
  fullZh: string
  titleEn: string
  titleZh: string
  icon: LucideIcon
}> = [
  {
    kind: 'board',
    key: 'orch.views.board',
    labelEn: 'Board',
    labelZh: '任务板',
    fullEn: 'Assignment Board',
    fullZh: '任务板',
    titleEn: 'Open Assignment Board',
    titleZh: '打开任务板',
    icon: Kanban
  },
  {
    kind: 'rubrics',
    key: 'orch.views.rubrics',
    labelEn: 'Rubrics',
    labelZh: '标准',
    fullEn: 'Rubrics',
    fullZh: '评审标准',
    titleEn: 'Open Rubrics Mind Map',
    titleZh: '打开评审标准导图',
    icon: Network
  }
]

function StatusPip({ member }: { member: OrchRosterMember }): React.JSX.Element {
  const t = useTranslate()
  const isZh = useIntlLocale().toLowerCase().startsWith('zh')
  const lifecycle = resolveOrchAgentLifecycleBadge(member)
  if (lifecycle.kind === 'switching') {
    return (
      <span
        className="inline-flex shrink-0 items-center text-amber-500"
        aria-label={t('orch.status.switching', isZh ? '切换中' : 'Switching')}
      >
        <LoadingSpinner className="size-3" />
      </span>
    )
  }
  if (lifecycle.kind === 'fail') {
    return (
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full bg-destructive ring-2 ring-destructive/20"
      />
    )
  }
  const rawStatus = (member.status || '').trim().toLowerCase()
  const isActivelyWorking = ['writing', 'running', 'working', 'busy'].includes(rawStatus)
  if (lifecycle.kind === 'working' || isActivelyWorking) {
    return (
      <span
        className="inline-flex shrink-0 items-center text-green-500 dark:text-green-400"
        aria-label={t('orch.status.working', isZh ? '工作中' : 'Working')}
      >
        <LoadingSpinner className="size-3.5 [&_svg]:stroke-[2.75] drop-shadow-[0_0_4px_rgba(34,197,94,0.55)]" />
      </span>
    )
  }
  if (lifecycle.kind === 'compacting') {
    return (
      <span
        className="inline-flex shrink-0 items-center text-violet-500 dark:text-violet-400"
        aria-label={t('orch.status.compacting', isZh ? '压缩中' : 'Compacting')}
      >
        <LoadingSpinner className="size-3.5 [&_svg]:stroke-[2.75]" />
      </span>
    )
  }
  if (lifecycle.kind === 'waiting_job') {
    return <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-orange-500" />
  }
  if (lifecycle.kind === 'batching') {
    return <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-sky-500" />
  }
  const needsYou = lifecycle.kind === 'needs_you'
  return (
    <span
      aria-hidden
      className={cn(
        'size-2 shrink-0 rounded-full',
        needsYou
          ? 'bg-amber-500 ring-2 ring-amber-500/25'
          : member.role === 'advisor'
            ? 'bg-indigo-500/85'
            : member.role === 'manager'
              ? 'bg-emerald-500/85'
              : member.role === 'critic'
                ? 'bg-sky-500/80'
                : member.group === 'support'
                  ? 'bg-violet-500/75'
                  : 'bg-worktree-sidebar-foreground/35'
      )}
    />
  )
}

function RosterAgentButton({
  member,
  projectId,
  selected,
  nested = false,
  onSelect
}: {
  member: OrchRosterMember
  projectId: string
  selected: boolean
  nested?: boolean
  onSelect: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const isZh = useIntlLocale().toLowerCase().startsWith('zh')
  const isDeep = member.tier?.toLowerCase() === 'deep'
  const tierLabel =
    member.role === 'worker'
      ? isDeep
        ? t('orch.tier.deep', isZh ? '深度' : 'Deep')
        : t('orch.tier.fast', isZh ? '快速' : 'Fast')
      : null
  const cleanDisplay = normalizeOrchDisplayName(member.display, member.id, member.role)
  const displayName =
    member.role === 'manager' && cleanDisplay.toLowerCase() === 'manager'
      ? t('orch.roles.manager', isZh ? '管理者' : 'Manager')
      : member.role === 'advisor' && cleanDisplay.toLowerCase() === 'advisor'
        ? t('orch.roles.advisor', isZh ? '顾问' : 'Advisor')
        : member.role === 'monitor' && cleanDisplay.toLowerCase() === 'monitor'
          ? t('orch.roles.monitor', isZh ? '监控者' : 'Monitor')
          : member.role === 'auditor' && cleanDisplay.toLowerCase() === 'auditor'
            ? t('orch.roles.auditor', isZh ? '审计者' : 'Auditor')
            : member.role === 'fixer' && cleanDisplay.toLowerCase() === 'fixer'
              ? t('orch.roles.fixer', isZh ? '修复者' : 'Fixer')
              : cleanDisplay
  const effectiveEffort = resolveOrchEffectiveEffort(
    member.model_name || member.model,
    member.effort,
    member.model,
    member.backend
  )
  const modelText = cleanOrchModelName(member.model_name || member.model, effectiveEffort)
  const orcaAgent = mapOrchBackendToOrcaAgent(member.backend)
  const openJobs = openJobIds(member)
  const [batchNow, setBatchNow] = useState(() => getOrchServerNowSec(projectId))
  const [skippingBatch, setSkippingBatch] = useState(false)
  const rawBatchUntil = typeof member.batch_until === 'number' ? member.batch_until : 0
  useEffect(() => {
    const initialNow = getOrchServerNowSec(projectId)
    setBatchNow(initialNow)
    if (!(rawBatchUntil > initialNow)) {
      setSkippingBatch(false)
      return
    }
    const id = window.setInterval(() => {
      const now = getOrchServerNowSec(projectId)
      setBatchNow(now)
      if (now >= rawBatchUntil) {
        window.clearInterval(id)
      }
    }, 1000)
    return () => window.clearInterval(id)
  }, [projectId, rawBatchUntil])

  const handleSkipBatch = (e: React.MouseEvent | React.KeyboardEvent): void => {
    e.stopPropagation()
    e.preventDefault()
    if (skippingBatch) return
    setSkippingBatch(true)
    void sendOrchCommand('SkipBatch', { agent: member.id }, projectId).catch(() => {
      setSkippingBatch(false)
    })
  }

  const lifecycle = resolveOrchAgentLifecycleBadge(member, batchNow)
  const statusKind = lifecycle.kind
  const isWaitingForJob = statusKind === 'waiting_job'
  const statusLabel =
    statusKind === 'compacting'
      ? isZh
        ? lifecycle.labelZh
        : lifecycle.labelEn
      : statusKind === 'batching'
      ? isZh
        ? lifecycle.labelZh
        : lifecycle.labelEn
      : statusKind === 'waiting_job'
      ? openJobs.length > 0
        ? isZh
          ? `等待 · ${openJobs.length} 个任务`
          : `Waiting · ${openJobs.length} ${openJobs.length === 1 ? 'job' : 'jobs'}`
        : t('orch.status.waitingJob', isZh ? '等待任务' : 'Waiting · Job')
      : statusKind === 'switching'
        ? t('orch.status.switching', isZh ? '切换中' : 'Switching')
        : statusKind === 'fail'
          ? t('orch.status.fail', isZh ? '失败' : 'Fail')
          : statusKind === 'working'
            ? t('orch.status.working', isZh ? '工作中' : 'Working')
            : statusKind === 'needs_you'
              ? t('orch.status.needsYou', isZh ? '需处理' : 'Needs you')
              : statusKind === 'paused'
                ? t('orch.status.paused', isZh ? '已暂停' : 'Paused')
                : statusKind === 'closed'
                  ? t('orch.status.closed', isZh ? '已关闭' : 'Closed')
                  : statusKind === 'stopped'
                    ? t('orch.status.stopped', isZh ? '已停止' : 'Stopped')
                    : t('orch.status.idle', isZh ? '空闲' : 'Idle')
  const statusBadgeClass =
    statusKind === 'switching'
      ? 'inline-flex items-center gap-1 bg-amber-500/15 text-amber-700 dark:text-amber-300'
      : statusKind === 'compacting'
        ? 'inline-flex items-center gap-1 bg-violet-500/15 font-medium text-violet-700 dark:text-violet-300'
        : statusKind === 'fail'
        ? 'bg-destructive/15 text-destructive'
        : statusKind === 'waiting_job'
          ? 'bg-orange-500/15 text-orange-700 tabular-nums dark:text-orange-300'
          : statusKind === 'batching'
            ? 'cursor-pointer bg-sky-500/15 font-medium text-sky-700 tabular-nums transition-colors hover:bg-sky-500/25 active:scale-[0.97] dark:text-sky-300 dark:hover:bg-sky-500/30'
            : statusKind === 'working'
            ? 'bg-green-500/20 font-semibold text-green-600 dark:bg-green-500/20 dark:text-green-400'
            : statusKind === 'needs_you' || statusKind === 'paused'
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              : statusKind === 'stopped' || statusKind === 'closed'
                ? 'bg-worktree-sidebar-foreground/10 text-worktree-sidebar-foreground/65'
                : 'bg-worktree-sidebar-foreground/8 text-worktree-sidebar-foreground/55'
  const statusTooltip =
    statusKind === 'compacting'
      ? isZh
        ? '正在压缩对话上下文，完成后自动继续。'
        : 'Compacting conversation context…'
      : statusKind === 'batching'
      ? isZh
        ? '点击立即跳过汇总窗口并开始下一轮'
        : 'Click to skip batching and start the next turn now'
      : isWaitingForJob
    ? isZh
      ? `运行中的任务：${openJobs.join(', ') || '等待中'}。任务结束后该智能体会自动唤醒。`
      : `Open jobs: ${openJobs.join(', ') || 'pending'}. This agent wakes automatically when the job finishes.`
    : lifecycle.tooltip || undefined
  const switchingEffort = member.switching_model
    ? resolveOrchEffectiveEffort(member.switching_model)
    : ''
  const switchingClean = member.switching_model
    ? cleanOrchModelName(member.switching_model, switchingEffort)
    : ''
  const isSwitchingToBackup = Boolean(switchingClean && member.switch_reason === 'backup')
  const showQueued = Boolean(member.queued_model && member.queued_model !== member.switching_model)
  const queuedEffort = member.queued_model
    ? resolveOrchEffectiveEffort(member.queued_model)
    : ''
  const queuedClean = member.queued_model
    ? cleanOrchModelName(member.queued_model, queuedEffort)
    : ''

  const isActivelyWorking = ['writing', 'running', 'working', 'busy'].includes(
    (member.status || '').trim().toLowerCase()
  )
  const showDualWorkingAndJob = isActivelyWorking && isWaitingForJob

  const statusBadgeEl = showDualWorkingAndJob ? (
    <span
      data-testid={`orch-agent-status-${member.id}`}
      data-orch-status="working"
      data-orch-waiting-jobs={openJobs.length || undefined}
      className="inline-flex shrink-0 items-center gap-1"
    >
      <span className="shrink-0 rounded-full bg-green-500/20 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-green-600 dark:bg-green-500/20 dark:text-green-400">
        {t('orch.status.working', isZh ? '工作中' : 'Working')}
      </span>
      <span
        className="shrink-0 rounded-full bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-orange-700 tabular-nums dark:text-orange-300"
        title={statusTooltip ?? statusLabel}
      >
        {openJobs.length > 0
          ? isZh
            ? `${openJobs.length} 任务`
            : `${openJobs.length} ${openJobs.length === 1 ? 'job' : 'jobs'}`
          : isZh
            ? '等待任务'
            : 'Job'}
      </span>
    </span>
  ) : statusKind === 'batching' ? (
    <span
      role="button"
      tabIndex={0}
      onClick={handleSkipBatch}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') handleSkipBatch(e)
      }}
      data-testid={`orch-agent-status-${member.id}`}
      data-orch-status="batching"
      className={cn(
        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap',
        statusBadgeClass
      )}
      title={statusTooltip ?? statusLabel}
    >
      {skippingBatch ? (isZh ? '跳过中…' : 'Skipping…') : statusLabel}
    </span>
  ) : (
    <span
      data-testid={`orch-agent-status-${member.id}`}
      data-orch-status={statusKind}
      data-orch-waiting-jobs={isWaitingForJob ? openJobs.length : undefined}
      className={cn(
        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap',
        statusBadgeClass
      )}
      title={statusTooltip ?? statusLabel}
    >
      {statusKind === 'switching' || statusKind === 'compacting' ? (
        <LoadingSpinner className="size-2.5" />
      ) : null}
      {statusLabel}
    </span>
  )

  return (
    <OrchAgentControls member={member} projectId={projectId}>
      <button
        type="button"
        onClick={onSelect}
        data-testid={`orch-roster-agent-${member.id}`}
        data-agent-role={member.role}
        data-agent-group={member.group}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'group flex min-w-0 flex-1 flex-col gap-1 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          nested && 'pl-3',
          selected
            ? 'bg-worktree-sidebar-active text-worktree-sidebar-foreground ring-1 ring-worktree-sidebar-active-border'
            : 'text-worktree-sidebar-foreground/85 hover:bg-worktree-sidebar-foreground/6'
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {nested ? (
              <CornerDownRight className="size-3 shrink-0 text-worktree-sidebar-foreground/45" />
            ) : null}
            <StatusPip member={member} />
            <span
              className="min-w-0 truncate text-[13px] font-medium tracking-tight"
              title={member.alias || displayName}
            >
              {member.alias || displayName}
            </span>
            {member.role === 'advisor' && cleanDisplay.toLowerCase() !== 'advisor' ? (
              <span className="rounded bg-indigo-500/15 px-1 py-px text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                {t('orch.roles.advisor', isZh ? '顾问' : 'Advisor')}
              </span>
            ) : null}
            {tierLabel ? (
              <span
                className={cn(
                  'rounded px-1 py-px text-[10px] font-medium',
                  isDeep
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-worktree-sidebar-foreground/10 text-worktree-sidebar-foreground/75'
                )}
              >
                {tierLabel}
              </span>
            ) : null}
            {member.role === 'critic' ? (
              <span className="rounded bg-sky-500/12 px-1 py-px text-[10px] font-medium text-sky-700 dark:text-sky-300">
                {t('orch.roles.critic', isZh ? '评审者' : 'Critic')}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {statusTooltip ? (
              <Tooltip>
                <TooltipTrigger asChild>{statusBadgeEl}</TooltipTrigger>
                <TooltipContent side="top" className="max-w-64 text-xs leading-snug">
                  {statusTooltip}
                </TooltipContent>
              </Tooltip>
            ) : (
              statusBadgeEl
            )}
            {showsOrchUnread(member.role) && member.unread > 0 ? (
              <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[10px] font-semibold text-white tabular-nums">
                {member.unread}
              </span>
            ) : null}
          </div>
        </div>

        <div
          data-orch-model-row={member.id}
          className="flex min-w-0 items-center gap-1.5 pl-3.5 text-[11px] text-muted-foreground"
        >
          <span data-agent-icon={orcaAgent} aria-hidden="true" className="inline-flex shrink-0">
            <AgentVariantIcon agent={orcaAgent} className="size-3 shrink-0" />
          </span>
          <span className="truncate font-normal text-muted-foreground">
            {modelText}
            {effectiveEffort ? (
              <>
                {' '}
                <span data-orch-model-effort={effectiveEffort}>
                  {t(`orch.terms.${effectiveEffort.toLowerCase()}`, effectiveEffort)}
                </span>
              </>
            ) : null}
          </span>
          {member.on_backup ? (
            <span
              data-orch-backup-badge="true"
              className="shrink-0 rounded bg-amber-500/15 px-1 py-px font-sans text-[9.5px] font-medium text-amber-700 dark:text-amber-300"
            >
              {t('orch.roster.backupBadge', isZh ? '备用' : 'Backup')}
            </span>
          ) : null}
        </div>
        {isSwitchingToBackup ? (
          <span
            data-orch-switching-backup="true"
            className="ml-3.5 max-w-full animate-pulse self-start truncate rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
          >
            {`${t('orch.roster.switchingToBackup', isZh ? '正在切换备用模型' : 'Switching to backup')} · ${switchingClean}`}
          </span>
        ) : switchingClean ? (
          <span
            data-orch-switching-target={member.id}
            className="max-w-full truncate pl-3.5 text-[11px] text-muted-foreground"
          >
            {`${t('orch.agentControls.switchingLabel', isZh ? '切换中' : 'Switching')} · ${switchingClean}`}
          </span>
        ) : null}
        {showQueued && queuedClean ? (
          <span className="max-w-full truncate pl-3.5 text-[11px] text-muted-foreground">
            {`${t('orch.roster.queued', isZh ? '已排队' : 'Queued')} · ${queuedClean}`}
          </span>
        ) : null}
      </button>
    </OrchAgentControls>
  )
}

export function OrchTeamRosterSection(): React.JSX.Element | null {
  const t = useTranslate()
  const isZh = useIntlLocale().toLowerCase().startsWith('zh')
  const { activeProject, groupedRoster } = useOrchHubStore()
  // Subscribe to tab focus changes so active agent/view highlight updates immediately
  const focusedAgentId = useAppStore(() => getFocusedOrchAgentId(activeProject))
  const focusedViewKind = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const [compactToolbar, setCompactToolbar] = useState(false)

  useEffect(() => {
    const el = toolbarRef.current
    if (!el) return
    const syncWidth = (width: number) => {
      if (width > 0) {
        setCompactToolbar(width < WORKBENCH_COMPACT_WIDTH_PX)
      }
    }
    syncWidth(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const width = entry.contentRect?.width ?? el.getBoundingClientRect().width
      syncWidth(width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [activeProject?.id])

  if (!activeProject) {
    return null
  }

  // Never show a permanent Project Setup banner on already-initialized projects (has_orch_run or non-empty roster).
  const showSetupBanner =
    !activeProject.has_orch_run &&
    activeProject.roster.length === 0 &&
    needsOrchProjectSetup(activeProject)

  return (
    <TooltipProvider delayDuration={300}>
      <section
        key={activeProject.id}
        aria-label={t('orch.roster.title', isZh ? '团队列表' : 'Team Roster')}
        data-testid="orch-team-roster"
        className="flex flex-col gap-2 border-b border-worktree-sidebar-border/70 px-2 py-2.5"
      >
        {/* Width-adaptive 2-button Orch workbench launch bar (Board + Rubrics; Mirror & Log live on the Activity Rail) */}
        <div
          ref={toolbarRef}
          role="toolbar"
          aria-label={t('orch.roster.viewsToolbar', isZh ? 'Orch 视图' : 'Orch Views')}
          data-testid="orch-workbench-launch-bar"
          data-compact={compactToolbar ? 'true' : 'false'}
          className="@container grid grid-cols-2 gap-0.5 rounded-lg border border-worktree-sidebar-border/70 bg-worktree-sidebar-foreground/[0.025] p-0.5"
        >
          {WORKBENCH_LAUNCH_ITEMS.map(
            ({ kind, key, labelEn, labelZh, fullEn, fullZh, titleEn, titleZh, icon: Icon }) => {
              const active = focusedViewKind === kind
              const label = t(key, isZh ? labelZh : labelEn)
              const fullTitle = t(`orch.tabBar.${kind}`, isZh ? fullZh : fullEn)
              const title = t(`${key}.open`, isZh ? titleZh : titleEn)
              return (
                <Tooltip key={kind}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      title={title}
                      aria-label={title}
                      aria-pressed={active}
                      data-testid={`orch-launch-${kind}`}
                      data-icon-only={compactToolbar ? 'true' : 'false'}
                      onClick={() => openOrchCenterViewTab(kind, { project: activeProject })}
                      className={cn(
                        'flex h-7 min-w-0 items-center justify-center gap-1 rounded-md px-1 text-[10.5px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        active
                          ? 'bg-worktree-sidebar-active text-worktree-sidebar-foreground ring-1 ring-worktree-sidebar-active-border'
                          : 'text-worktree-sidebar-foreground/75 hover:bg-worktree-sidebar-foreground/8 hover:text-worktree-sidebar-foreground'
                      )}
                    >
                      <Icon
                        className={cn(compactToolbar ? 'size-3.5' : 'size-2.5', 'shrink-0')}
                        aria-hidden="true"
                      />
                      {!compactToolbar ? <span className="truncate">{label}</span> : null}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>
                    {fullTitle}
                  </TooltipContent>
                </Tooltip>
              )
            }
          )}
        </div>

      <div className="flex items-center justify-between px-1">
        <span className="text-[11px] font-semibold tracking-wider text-worktree-sidebar-foreground/55 uppercase">
          {t('orch.roster.title', isZh ? '团队列表' : 'Team Roster')}
        </span>
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
            activeProject.paused
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
          )}
        >
          {activeProject.paused
            ? t('orch.status.paused', isZh ? '已暂停' : 'Paused')
            : t('orch.status.active', isZh ? '运行中' : 'Active')}
        </span>
      </div>

      <OrchTeamActions projectId={activeProject.id} />

      {showSetupBanner ? (
        <button
          type="button"
          data-testid="orch-project-setup-banner"
          onClick={() => requestOpenOrchProjectSetup(activeProject.id)}
          className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-left text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:text-amber-200"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Sparkles className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {t('orch.projectSetup.banner', isZh ? '项目配置引导' : 'Project Setup')}
            </span>
          </span>
          <span className="shrink-0 text-[10px] opacity-80">
            {activeProject.roster.length === 0
              ? t('orch.projectSetup.needsTeam', isZh ? '待配团队' : 'Add team')
              : t('orch.projectSetup.needsGoal', isZh ? '待写目标' : 'Add goal')}
          </span>
        </button>
      ) : null}

      {/* 0. Advisor (always ordered ABOVE Manager) */}
      {groupedRoster.advisor.length > 0 ? (
        <div className="flex flex-col gap-1" data-roster-section="advisor">
          {groupedRoster.advisor.map((advisor) => (
            <div
              key={advisor.id}
              className="rounded-lg border border-indigo-500/30 bg-indigo-500/[0.04] p-0.5"
            >
              <RosterAgentButton
                projectId={activeProject.id}
                member={advisor}
                selected={focusedAgentId === advisor.id}
                onSelect={() => openOrchAgentChatTab(activeProject, advisor)}
              />
            </div>
          ))}
        </div>
      ) : null}

      {/* 1. Manager */}
      {groupedRoster.manager.length > 0 ? (
        <div className="flex flex-col gap-1" data-roster-section="manager">
          {groupedRoster.manager.map((manager) => (
            <div
              key={manager.id}
              className="rounded-lg border border-worktree-sidebar-border/70 bg-worktree-sidebar-foreground/[0.03] p-0.5"
            >
              <RosterAgentButton projectId={activeProject.id}
                member={manager}
                selected={focusedAgentId === manager.id}
                onSelect={() => openOrchAgentChatTab(activeProject, manager)}
              />
            </div>
          ))}
        </div>
      ) : null}

      {/* 2. Workers grouped cohesively with paired Critics */}
      {groupedRoster.workerPairs.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-roster-section="workers">
          <div className="flex items-center gap-1 px-1 text-[10px] font-semibold tracking-wider text-worktree-sidebar-foreground/45 uppercase">
            <TerminalSquare className="size-3" />
            <span>{t('orch.roster.workers', isZh ? '执行者' : 'Workers')}</span>
          </div>
          {groupedRoster.workerPairs.map((pair, idx) => {
            const key = pair.worker?.id ?? pair.critic?.id ?? `pair-${idx}`
            return (
              <div
                key={key}
                data-testid={`orch-worker-pair-${key}`}
                className="flex flex-col rounded-lg border border-worktree-sidebar-border/75 bg-worktree-sidebar-foreground/[0.025] p-0.5"
              >
                {pair.worker ? (
                  <RosterAgentButton projectId={activeProject.id}
                    member={pair.worker}
                    selected={focusedAgentId === pair.worker.id}
                    onSelect={() => openOrchAgentChatTab(activeProject, pair.worker!)}
                  />
                ) : null}
                {pair.worker && pair.critic ? (
                  <div className="mx-2 my-0.5 border-t border-worktree-sidebar-border/60" />
                ) : null}
                {pair.critic ? (
                  <RosterAgentButton projectId={activeProject.id}
                    member={pair.critic}
                    nested={Boolean(pair.worker)}
                    selected={focusedAgentId === pair.critic.id}
                    onSelect={() => openOrchAgentChatTab(activeProject, pair.critic!)}
                  />
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      {/* 3. Support roles (Monitor, Fixer, Auditor) in dedicated bottom group */}
      <div className="flex flex-col gap-1 pt-0.5" data-roster-section="support">
        <div className="flex items-center gap-1 px-1 text-[10px] font-semibold tracking-wider text-worktree-sidebar-foreground/45 uppercase">
          <ShieldCheck className="size-3" />
          <span>{t('orch.roster.support', isZh ? '支持角色' : 'Support')}</span>
        </div>
        {groupedRoster.support.length > 0 && (
          <div className="flex flex-col gap-0.5 rounded-lg border border-worktree-sidebar-border/60 bg-worktree-sidebar-foreground/[0.02] p-0.5">
            {groupedRoster.support.map((sup) => (
              <RosterAgentButton projectId={activeProject.id}
                key={sup.id}
                member={sup}
                selected={focusedAgentId === sup.id}
                onSelect={() => openOrchAgentChatTab(activeProject, sup)}
              />
            ))}
          </div>
        )}
        <OrchNamingCard projectId={activeProject.id} />
      </div>
    </section>
    </TooltipProvider>
  )
}
