import React from 'react'
import {
  Columns2,
  CornerDownRight,
  Kanban,
  Loader2,
  Network,
  ScrollText,
  ShieldCheck,
  TerminalSquare,
  type LucideIcon
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { useOrchHubStore } from '../orch-bridge/orch-hub-store'
import { OrchAgentControls, OrchNamingCard, OrchTeamActions } from './OrchAgentControls'
import {
  agentIsBusy,
  cleanOrchModelName,
  openJobIds,
  showsOrchUnread,
  stripOrchMarkdown,
  waitingForJob,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'
import {
  getFocusedOrchAgentId,
  getFocusedOrchCenterViewKind,
  openOrchAgentChatTab,
  openOrchCenterViewTab,
  type OrchCenterViewKind
} from './orch-tab-actions'

const WORKBENCH_LAUNCH_ITEMS: ReadonlyArray<{
  kind: OrchCenterViewKind
  key: string
  labelEn: string
  labelZh: string
  titleEn: string
  titleZh: string
  icon: LucideIcon
}> = [
  { kind: 'board', key: 'orch.views.board', labelEn: 'Board', labelZh: '任务板', titleEn: 'Open Assignment Board', titleZh: '打开任务板', icon: Kanban },
  { kind: 'rubrics', key: 'orch.views.rubrics', labelEn: 'Rubrics', labelZh: '标准', titleEn: 'Open Rubrics Mind Map', titleZh: '打开评审标准导图', icon: Network },
  { kind: 'mirror', key: 'orch.views.mirror', labelEn: 'Mirror', labelZh: '镜像', titleEn: 'Open Mirror Comparison', titleZh: '打开镜像对比', icon: Columns2 },
  { kind: 'log', key: 'orch.views.log', labelEn: 'Log', labelZh: '日志', titleEn: 'Open Message Log', titleZh: '打开消息日志', icon: ScrollText }
]

function StatusPip({ member }: { member: OrchRosterMember }): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  if (waitingForJob(member)) {
    return <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-orange-500" />
  }
  const working = agentIsBusy(member)
  const needsYou = member.pending_question === true || member.status === 'needs_you'
  if (working) {
    return (
      <Loader2
        className="size-3 shrink-0 animate-spin text-emerald-500"
        aria-label={t('orch.status.working', isZh ? '工作中' : 'Working')}
      />
    )
  }
  return (
    <span
      aria-hidden
      className={cn(
        'size-2 shrink-0 rounded-full',
        needsYou
          ? 'bg-amber-500 ring-2 ring-amber-500/25'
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
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const isDeep = member.tier?.toLowerCase() === 'deep'
  const tierLabel =
    member.role === 'worker'
      ? isDeep
        ? t('orch.tier.deep', isZh ? '深度' : 'Deep')
        : t('orch.tier.fast', isZh ? '快速' : 'Fast')
      : null
  const modelText = cleanOrchModelName(member.model_name || member.model, member.effort)
  const cleanPhrase = member.summary_phrase ? stripOrchMarkdown(member.summary_phrase) : ''
  const activityNote = member.stopped_by_user
    ? t('orch.status.stopped', isZh ? '已停止' : 'Stopped')
    : member.active_tool
      ? `${t('orch.roster.toolPrefix', isZh ? '工具：' : 'Tool: ')}${member.active_tool}`
      : cleanPhrase
  const switchingClean = member.switching_model ? cleanOrchModelName(member.switching_model) : ''
  const isSwitchingToBackup = Boolean(switchingClean && member.switch_reason === 'backup')
  const showQueued = Boolean(member.queued_model && member.queued_model !== member.switching_model)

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
          'group flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          nested && 'pl-3',
          selected
            ? 'bg-worktree-sidebar-active text-worktree-sidebar-foreground ring-1 ring-worktree-sidebar-active-border'
            : 'text-worktree-sidebar-foreground/85 hover:bg-worktree-sidebar-foreground/6'
        )}
      >
        <div className="flex min-w-0 items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {nested ? (
              <CornerDownRight className="size-3 shrink-0 text-worktree-sidebar-foreground/45" />
            ) : null}
            <StatusPip member={member} />
            <span className="truncate text-[13px] font-medium tracking-tight">
              {member.role === 'manager'
                ? t('orch.roles.manager', isZh ? '管理者' : 'Manager')
                : member.display || member.id}
            </span>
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
            {showsOrchUnread(member.role) && member.unread > 0 ? (
              <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[10px] font-semibold text-white tabular-nums">
                {member.unread}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex min-w-0 items-center justify-between gap-2 pl-3.5 text-[11px] text-worktree-sidebar-foreground/55">
          {activityNote ? <span className="truncate">{activityNote}</span> : null}
          <span
            className={cn(
              'inline-flex min-w-0 items-center gap-1 font-mono text-[10px] opacity-80',
              activityNote ? 'shrink-0' : ''
            )}
          >
            <span className="truncate">{modelText}</span>
            {member.on_backup ? (
              <span
                data-orch-backup-badge="true"
                className="shrink-0 rounded bg-amber-500/15 px-1 py-px font-sans text-[9.5px] font-medium text-amber-700 dark:text-amber-300"
              >
                {t('orch.roster.backupBadge', isZh ? '备用' : 'Backup')}
              </span>
            ) : null}
          </span>
        </div>
        {isSwitchingToBackup ? (
          <span
            data-orch-switching-backup="true"
            className="ml-3.5 max-w-full animate-pulse self-start truncate rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
          >
            {isZh
              ? `正在切换备用模型 · ${switchingClean}`
              : `Switching to backup · ${switchingClean}`}
          </span>
        ) : switchingClean ? (
          <span className="max-w-full truncate pl-3.5 text-[11px] text-muted-foreground">
            {isZh ? `切换中 · ${switchingClean}` : `Switching · ${switchingClean}`}
          </span>
        ) : null}
        {showQueued && member.queued_model ? (
          <span className="max-w-full truncate pl-3.5 text-[11px] text-muted-foreground">
            {isZh ? '已排队' : 'Queued'} · {cleanOrchModelName(member.queued_model)}
          </span>
        ) : null}
        {waitingForJob(member) ? (
          <span
            className="ml-3.5 self-start rounded-full bg-orange-500/15 px-2 py-0.5 text-[10px] font-medium text-orange-700 dark:text-orange-300"
            title={
              isZh
                ? `运行中的任务：${openJobIds(member).join(', ') || '等待中'}。任务结束后该智能体会自动唤醒。`
                : `Open jobs: ${openJobIds(member).join(', ') || 'pending'}. This agent wakes automatically when the job finishes.`
            }
          >
            {t('orch.status.waitingJob', isZh ? '等待任务' : 'Waiting · Job')}
          </span>
        ) : null}
      </button>
    </OrchAgentControls>
  )
}

export function OrchTeamRosterSection(): React.JSX.Element | null {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { activeProject, groupedRoster } = useOrchHubStore()
  // Subscribe to tab focus changes so active agent/view highlight updates immediately
  const focusedAgentId = useAppStore(() => getFocusedOrchAgentId(activeProject))
  const focusedViewKind = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))

  if (!activeProject) {
    return null
  }

  return (
    <section
      key={activeProject.id}
      aria-label={t('orch.roster.title', isZh ? '团队列表' : 'Team Roster')}
      data-testid="orch-team-roster"
      className="flex flex-col gap-2 border-b border-worktree-sidebar-border/70 px-2 py-2.5"
    >
      {/* Sleek compact 4-button Orch workbench launch bar */}
      <div
        role="toolbar"
        aria-label={t('orch.roster.viewsToolbar', isZh ? 'Orch 视图' : 'Orch Views')}
        data-testid="orch-workbench-launch-bar"
        className="grid grid-cols-4 gap-0.5 rounded-lg border border-worktree-sidebar-border/70 bg-worktree-sidebar-foreground/[0.025] p-0.5"
      >
        {WORKBENCH_LAUNCH_ITEMS.map(({ kind, key, labelEn, labelZh, titleEn, titleZh, icon: Icon }) => {
          const active = focusedViewKind === kind
          const label = t(key, isZh ? labelZh : labelEn)
          const title = t(`${key}.open`, isZh ? titleZh : titleEn)
          return (
            <button
              key={kind}
              type="button"
              title={title}
              aria-label={title}
              aria-pressed={active}
              data-testid={`orch-launch-${kind}`}
              onClick={() => openOrchCenterViewTab(kind, { project: activeProject })}
              className={cn(
                'flex h-7 min-w-0 items-center justify-center gap-1 rounded-md px-1 text-[10.5px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                active
                  ? 'bg-worktree-sidebar-active text-worktree-sidebar-foreground ring-1 ring-worktree-sidebar-active-border'
                  : 'text-worktree-sidebar-foreground/75 hover:bg-worktree-sidebar-foreground/8 hover:text-worktree-sidebar-foreground'
              )}
            >
              <Icon className="size-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </button>
          )
        })}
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
  )
}
