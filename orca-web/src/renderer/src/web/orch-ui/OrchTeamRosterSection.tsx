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
import { useAppStore } from '@/store'
import { useOrchHubStore } from '../orch-bridge/orch-hub-store'
import type { OrchRosterMember } from '../orch-bridge/orch-roster'
import {
  getFocusedOrchAgentId,
  getFocusedOrchCenterViewKind,
  openOrchAgentChatTab,
  openOrchCenterViewTab,
  type OrchCenterViewKind
} from './orch-tab-actions'

const WORKBENCH_LAUNCH_ITEMS: ReadonlyArray<{
  kind: OrchCenterViewKind
  label: string
  title: string
  icon: LucideIcon
}> = [
  { kind: 'board', label: 'Board', title: 'Open Assignment Board', icon: Kanban },
  { kind: 'rubrics', label: 'Rubrics', title: 'Open Rubrics Mind Map', icon: Network },
  { kind: 'mirror', label: 'Mirror', title: 'Open Mirror Comparison', icon: Columns2 },
  { kind: 'log', label: 'Log', title: 'Open Message Log', icon: ScrollText }
]

function shortModelLabel(model: string, effort?: string): string {
  const clean = model
    .replace(/^(claude|codex|opencode|agy|qwen|qoder)\./i, '')
    .replace(/^(anthropic|openai|google)\./i, '')
  return effort ? `${clean} · ${effort}` : clean
}

function StatusPip({ member }: { member: OrchRosterMember }): React.JSX.Element {
  const working = member.status === 'working' || member.status === 'running'
  const needsYou = member.pending_question === true || member.status === 'needs_you'
  if (working) {
    return <Loader2 className="size-3 shrink-0 animate-spin text-emerald-500" aria-label="Working" />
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
  selected,
  nested = false,
  onSelect
}: {
  member: OrchRosterMember
  selected: boolean
  nested?: boolean
  onSelect: () => void
}): React.JSX.Element {
  const tierLabel =
    member.role === 'worker' ? (member.tier?.toLowerCase() === 'deep' ? 'Deep' : 'Fast') : null
  const modelText = shortModelLabel(member.model, member.effort)
  const activityNote = member.active_tool
    ? `Tool: ${member.active_tool}`
    : member.summary_phrase || ''

  return (
    <button
      type="button"
      onClick={onSelect}
      data-testid={`orch-roster-agent-${member.id}`}
      data-agent-role={member.role}
      data-agent-group={member.group}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'group flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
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
            {member.role === 'manager' ? 'Manager' : member.display || member.id}
          </span>
          {tierLabel ? (
            <span
              className={cn(
                'rounded px-1 py-px text-[10px] font-medium',
                tierLabel === 'Deep'
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-worktree-sidebar-foreground/10 text-worktree-sidebar-foreground/75'
              )}
            >
              {tierLabel}
            </span>
          ) : null}
          {member.role === 'critic' ? (
            <span className="rounded bg-sky-500/12 px-1 py-px text-[10px] font-medium text-sky-700 dark:text-sky-300">
              Critic
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {member.unread > 0 ? (
            <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[10px] font-semibold text-white tabular-nums">
              {member.unread}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex min-w-0 items-center justify-between gap-2 pl-3.5 text-[11px] text-worktree-sidebar-foreground/55">
        {activityNote ? <span className="truncate">{activityNote}</span> : null}
        <span className={cn('truncate font-mono text-[10px] opacity-80', activityNote ? 'shrink-0' : '')}>
          {modelText}
        </span>
      </div>
    </button>
  )
}

export function OrchTeamRosterSection(): React.JSX.Element | null {
  const { activeProject, groupedRoster } = useOrchHubStore()
  // Subscribe to tab focus changes so active agent/view highlight updates immediately
  const focusedAgentId = useAppStore(() => getFocusedOrchAgentId(activeProject))
  const focusedViewKind = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))

  if (!activeProject || (groupedRoster.ordered.length === 0 && !activeProject.has_orch_run)) {
    return null
  }

  return (
    <section
      aria-label="Team Roster"
      data-testid="orch-team-roster"
      className="flex flex-col gap-2 border-b border-worktree-sidebar-border/70 px-2 py-2.5"
    >
      {/* Sleek compact 4-button Orch workbench launch bar */}
      <div
        role="toolbar"
        aria-label="Orch Views"
        data-testid="orch-workbench-launch-bar"
        className="grid grid-cols-4 gap-0.5 rounded-lg border border-worktree-sidebar-border/70 bg-worktree-sidebar-foreground/[0.025] p-0.5"
      >
        {WORKBENCH_LAUNCH_ITEMS.map(({ kind, label, title, icon: Icon }) => {
          const active = focusedViewKind === kind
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
          Team Roster
        </span>
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
            activeProject.paused
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
          )}
        >
          {activeProject.paused ? 'Paused' : 'Active'}
        </span>
      </div>

      {/* 1. Manager */}
      {groupedRoster.manager.length > 0 ? (
        <div className="flex flex-col gap-1" data-roster-section="manager">
          {groupedRoster.manager.map((manager) => (
            <div
              key={manager.id}
              className="rounded-lg border border-worktree-sidebar-border/70 bg-worktree-sidebar-foreground/[0.03] p-0.5"
            >
              <RosterAgentButton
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
            <span>Workers</span>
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
                  <RosterAgentButton
                    member={pair.worker}
                    selected={focusedAgentId === pair.worker.id}
                    onSelect={() => openOrchAgentChatTab(activeProject, pair.worker!)}
                  />
                ) : null}
                {pair.worker && pair.critic ? (
                  <div className="mx-2 my-0.5 border-t border-worktree-sidebar-border/60" />
                ) : null}
                {pair.critic ? (
                  <RosterAgentButton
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
      {groupedRoster.support.length > 0 ? (
        <div className="flex flex-col gap-1 pt-0.5" data-roster-section="support">
          <div className="flex items-center gap-1 px-1 text-[10px] font-semibold tracking-wider text-worktree-sidebar-foreground/45 uppercase">
            <ShieldCheck className="size-3" />
            <span>Support</span>
          </div>
          <div className="flex flex-col gap-0.5 rounded-lg border border-worktree-sidebar-border/60 bg-worktree-sidebar-foreground/[0.02] p-0.5">
            {groupedRoster.support.map((sup) => (
              <RosterAgentButton
                key={sup.id}
                member={sup}
                selected={focusedAgentId === sup.id}
                onSelect={() => openOrchAgentChatTab(activeProject, sup)}
              />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  )
}
