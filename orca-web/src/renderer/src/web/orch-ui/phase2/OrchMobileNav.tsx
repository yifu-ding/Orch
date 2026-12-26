import { useTranslate } from '@/i18n/use-translate'
import React, { useMemo, useState } from 'react'
import {
  Columns2,
  FolderOpen,
  GitBranch,
  Kanban,
  MessageSquare,
  MoreHorizontal,
  Network,
  ScrollText,
  Settings,
  SlidersHorizontal,
  TerminalSquare,
  Users
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/class-names'
import { useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import type { OrchCenterViewKind } from './OrchInspectorPanel'

export type { OrchCenterViewKind }

export type OrchMobileNavProps = {
  projectId?: string
  activeSurface?: 'chat' | 'roster' | 'board' | 'files' | 'more'
  onOpenCenterView?: (kind: OrchCenterViewKind) => void
  onOpenTerminal?: () => void
  onOpenSettings?: () => void
  onToggleRoster?: () => void
  onToggleRightSidebar?: (tab?: 'explorer' | 'source-control' | 'orch-inspector') => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function OrchMobileNav({
  projectId,
  activeSurface = 'chat',
  onOpenCenterView,
  onOpenTerminal,
  onOpenSettings,
  onToggleRoster,
  onToggleRightSidebar
}: OrchMobileNavProps): React.JSX.Element {
  const tr = useTranslate()
  const { activeProject, activeProjectId, projects, stateSnapshotsByProject } = useOrchHubStore()
  const [moreOpen, setMoreOpen] = useState(false)

  const pid = projectId ?? activeProjectId
  const project = useMemo(
    () => projects.find((p) => p.id === pid) ?? activeProject,
    [projects, pid, activeProject]
  )
  const snap = (pid ? stateSnapshotsByProject[pid] : undefined) as
    | Record<string, unknown>
    | undefined

  const { unreadCount, openQuestionCount, paused } = useMemo(() => {
    const roster = project?.roster ?? []
    const totalUnread = roster.reduce((sum, member) => sum + Math.max(0, member.unread ?? 0), 0)
    let questions = 0
    if (snap && isRecord(snap.gates)) {
      for (const raw of Object.values(snap.gates)) {
        if (!isRecord(raw)) continue
        if (
          raw.kind === 'question' &&
          !raw.closed &&
          !(typeof raw.resolution === 'string' && raw.resolution.trim()) &&
          raw.answerer !== 'manager'
        ) {
          questions += 1
        }
      }
    }
    const isPaused =
      snap && typeof snap.paused === 'boolean' ? snap.paused : (project?.paused ?? false)
    return { unreadCount: totalUnread, openQuestionCount: questions, paused: isPaused }
  }, [project, snap])

  const handleChatClick = () => {
    setMoreOpen(false)
    if (activeSurface === 'roster') {
      onToggleRoster?.()
    } else if (activeSurface === 'files') {
      onToggleRightSidebar?.()
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('orch:mobile-focus-chat', {
          detail: { projectId: pid }
        })
      )
    }
  }

  const runMoreAction = (fn?: () => void) => {
    setMoreOpen(false)
    fn?.()
  }

  const tabButtonClass = (active: boolean) =>
    cn(
      'relative flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-md px-1 py-1.5 text-[11px] font-medium transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring',
      active
        ? 'bg-accent/70 text-foreground'
        : 'text-muted-foreground hover:bg-accent/40 hover:text-foreground'
    )

  const menuItemClass =
    'flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs font-medium text-foreground transition-colors outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring'

  return (
    <nav
      aria-label={tr('orch.mobile.mobileNavigation', "Mobile navigation")}
      data-testid="orch-mobile-nav"
      data-active-surface={activeSurface}
      className="z-40 grid shrink-0 grid-cols-5 items-center gap-0.5 border-t border-border bg-background/95 px-1.5 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom,0px))] backdrop-blur-md md:hidden"
    >
      <button
        type="button"
        data-testid="orch-mobile-nav-chat"
        aria-label={tr('orch.mobile.chat', "Chat")}
        aria-current={activeSurface === 'chat' ? 'page' : undefined}
        className={tabButtonClass(activeSurface === 'chat')}
        onClick={handleChatClick}
      >
        <span className="relative inline-flex">
          <MessageSquare className="size-4" aria-hidden="true" />
          {openQuestionCount > 0 ? (
            <span
              data-testid="orch-mobile-nav-question-dot"
              aria-label={tr('orch.mobile.pendingQuestions', "{{value0}} pending questions", { value0: openQuestionCount })}
              className="absolute -top-0.5 -right-1 size-2 rounded-full bg-status-warning ring-2 ring-background"
            />
          ) : null}
        </span>
        <span>{tr('orch.mobile.chat', "Chat")}</span>
      </button>

      <button
        type="button"
        data-testid="orch-mobile-nav-roster"
        aria-label={tr('orch.mobile.team', "Team")}
        aria-current={activeSurface === 'roster' ? 'page' : undefined}
        className={tabButtonClass(activeSurface === 'roster')}
        onClick={() => {
          setMoreOpen(false)
          onToggleRoster?.()
        }}
      >
        <span className="relative inline-flex">
          <Users className="size-4" aria-hidden="true" />
          {unreadCount > 0 ? (
            <span
              data-testid="orch-mobile-nav-unread"
              className="absolute -top-1.5 -right-2.5 inline-flex min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[9px] leading-3.5 font-semibold text-white tabular-nums"
            >
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          ) : null}
        </span>
        <span>{tr('orch.mobile.team', "Team")}</span>
      </button>

      <button
        type="button"
        data-testid="orch-mobile-nav-board"
        aria-label={tr('orch.mobile.board', "Board")}
        aria-current={activeSurface === 'board' ? 'page' : undefined}
        className={tabButtonClass(activeSurface === 'board')}
        onClick={() => {
          setMoreOpen(false)
          onOpenCenterView?.('board')
        }}
      >
        <Kanban className="size-4" aria-hidden="true" />
        <span>{tr('orch.mobile.board', "Board")}</span>
      </button>

      <button
        type="button"
        data-testid="orch-mobile-nav-files"
        aria-label={tr('orch.mobile.files', "Files")}
        aria-current={activeSurface === 'files' ? 'page' : undefined}
        className={tabButtonClass(activeSurface === 'files')}
        onClick={() => {
          setMoreOpen(false)
          onToggleRightSidebar?.('explorer')
        }}
      >
        <FolderOpen className="size-4" aria-hidden="true" />
        <span>{tr('orch.mobile.files', "Files")}</span>
      </button>

      <Popover open={moreOpen} onOpenChange={setMoreOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="orch-mobile-nav-more"
            aria-label={tr('orch.mobile.more', "More")}
            aria-expanded={moreOpen}
            aria-current={activeSurface === 'more' ? 'page' : undefined}
            className={tabButtonClass(activeSurface === 'more' || moreOpen)}
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
            <span>{tr('orch.mobile.more', "More")}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          tone="menu"
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={10}
          className="w-56 p-1.5"
        >
          <div className="flex items-center justify-between gap-2 px-2 py-1.5">
            <span className="truncate text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              {project?.name ? project.name : tr('orch.mobile.workspace', "Workspace")}
            </span>
            {paused ? (
              <Badge variant="compactWarning" className="text-[10px]">
                {tr('orch.mobile.paused', "Paused")}
              </Badge>
            ) : null}
          </div>

          <Separator className="my-1" />

          <div role="menu" aria-label={tr('orch.mobile.moreWorkspaceDestinations', "More workspace destinations")} className="space-y-0.5">
            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-inspector"
              className={menuItemClass}
              onClick={() => runMoreAction(() => onToggleRightSidebar?.('orch-inspector'))}
            >
              <span className="inline-flex items-center gap-2">
                <SlidersHorizontal className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.inspector', "Inspector")}</span>
              </span>
              {openQuestionCount > 0 ? (
                <Badge variant="compactWarning" className="tabular-nums">
                  {openQuestionCount}
                </Badge>
              ) : null}
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-git"
              className={menuItemClass}
              onClick={() => runMoreAction(() => onToggleRightSidebar?.('source-control'))}
            >
              <span className="inline-flex items-center gap-2">
                <GitBranch className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.gitChanges', "Git Changes")}</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-rubrics"
              className={menuItemClass}
              onClick={() => runMoreAction(() => onOpenCenterView?.('rubrics'))}
            >
              <span className="inline-flex items-center gap-2">
                <Network className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.rubrics', "Rubrics")}</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-mirror"
              className={menuItemClass}
              onClick={() => runMoreAction(() => onOpenCenterView?.('mirror'))}
            >
              <span className="inline-flex items-center gap-2">
                <Columns2 className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.mirror', "Mirror")}</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-log"
              className={menuItemClass}
              onClick={() => runMoreAction(() => onOpenCenterView?.('log'))}
            >
              <span className="inline-flex items-center gap-2">
                <ScrollText className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.messageLog', "Message Log")}</span>
              </span>
            </button>

            <Separator className="my-1" />

            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-terminal"
              className={menuItemClass}
              onClick={() => runMoreAction(onOpenTerminal)}
            >
              <span className="inline-flex items-center gap-2">
                <TerminalSquare className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.terminal', "Terminal")}</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="orch-mobile-more-settings"
              className={menuItemClass}
              onClick={() => runMoreAction(onOpenSettings)}
            >
              <span className="inline-flex items-center gap-2">
                <Settings className="size-3.5 text-muted-foreground" />
                <span>{tr('orch.mobile.settings', "Settings")}</span>
              </span>
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </nav>
  )
}
