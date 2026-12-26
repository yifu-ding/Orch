import React from 'react'
import { CopyX, Files, ListX, MessageSquareX, MoreHorizontal } from 'lucide-react'
import { ContextMenuItem } from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import {
  isEditorTabContentType,
  isVirtualEditorFile
} from '@/store/slices/editor/tabs/editor-tab-content-type'

type TabState = Pick<AppState, 'unifiedTabsByWorktree' | 'openFiles'>

export type OrchBatchCloseKind = 'saved' | 'agents' | 'others' | 'all'

export function orchCloseTargets(state: TabState, anchorId: string, kind: 'saved' | 'agents') {
  const tabs = Object.values(state.unifiedTabsByWorktree).find((items) =>
    items.some((t) => t.id === anchorId)
  )
  const anchor = tabs?.find((tab) => tab.id === anchorId)
  if (!anchor || !tabs) return []
  const saved = new Set(
    state.openFiles
      .filter((file) => !file.isDirty && !isVirtualEditorFile(file))
      .map((file) => file.id)
  )
  return tabs
    .filter((tab) => {
      if (tab.isPinned || tab.groupId !== anchor.groupId) return false
      if (kind === 'agents') {
        return tab.contentType === 'agent-session' && tab.entityId.startsWith('orch:')
      }
      return isEditorTabContentType(tab.contentType) && saved.has(tab.entityId)
    })
    .map((tab) => tab.id)
}

export function orchBatchCloseTargets(
  state: TabState,
  worktreeId: string,
  groupId: string,
  kind: OrchBatchCloseKind,
  activeUnifiedTabId?: string | null
): string[] {
  const tabs = state.unifiedTabsByWorktree[worktreeId] ?? []
  const groupTabs = tabs.filter((tab) => tab.groupId === groupId)
  if (groupTabs.length === 0) return []
  const saved = new Set(
    state.openFiles
      .filter((file) => !file.isDirty && !isVirtualEditorFile(file))
      .map((file) => file.id)
  )
  return groupTabs
    .filter((tab) => {
      if (tab.isPinned) return false
      if (kind === 'saved') {
        return isEditorTabContentType(tab.contentType) && saved.has(tab.entityId)
      }
      if (kind === 'agents') {
        return tab.contentType === 'agent-session' && tab.entityId.startsWith('orch:')
      }
      if (kind === 'others') {
        return Boolean(activeUnifiedTabId) && tab.id !== activeUnifiedTabId
      }
      return true
    })
    .map((tab) => tab.id)
}

export function executeOrchBatchClose(
  worktreeId: string,
  groupId: string,
  kind: OrchBatchCloseKind,
  activeUnifiedTabId?: string | null
): number {
  const state = useAppStore.getState()
  const targets = orchBatchCloseTargets(state, worktreeId, groupId, kind, activeUnifiedTabId)
  for (const id of targets) {
    state.closeUnifiedTab(id, { recordClose: 'user', preserveAgentSession: true })
  }
  return targets.length
}

export function OrchCloseTabItems({ anchorId }: { anchorId: string }) {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const canCloseSaved = useAppStore((s) => orchCloseTargets(s, anchorId, 'saved').length > 0)
  const canCloseAgents = useAppStore((s) => orchCloseTargets(s, anchorId, 'agents').length > 0)
  function close(kind: 'saved' | 'agents') {
    const state = useAppStore.getState()
    // Check dirty and pinned flags again when the user picks the action.
    for (const id of orchCloseTargets(state, anchorId, kind)) {
      state.closeUnifiedTab(id, { recordClose: 'user', preserveAgentSession: true })
    }
  }
  return (
    <>
      <ContextMenuItem disabled={!canCloseSaved} onSelect={() => close('saved')}>
        <Files /> {t('orch.tabBar.closeSaved', isZh ? '关闭已保存标签' : 'Close Saved')}
      </ContextMenuItem>
      <ContextMenuItem disabled={!canCloseAgents} onSelect={() => close('agents')}>
        <MessageSquareX />{' '}
        {t('orch.tabBar.closeAgentTabs', isZh ? '关闭智能体标签' : 'Close Agent Tabs')}
      </ContextMenuItem>
      <p className="max-w-56 px-2 py-1 text-[11px] whitespace-normal text-muted-foreground">
        {t(
          'orch.tabBar.closeTabsNote',
          isZh
            ? '关闭标签页不会停止或删除运行中的智能体'
            : 'Closing tabs never stops or closes running agents'
        )}
      </p>
    </>
  )
}

/**
 * Shared dropdown items for batch-closing tabs in a group (used both in desktop `Tab actions`
 * and inside `TabGroupPaneActionsMenu` so narrow/mobile viewports display a single `...` menu).
 */
export function OrchBatchCloseDropdownItems({
  worktreeId,
  groupId,
  activeUnifiedTabId
}: {
  worktreeId: string
  groupId: string
  activeUnifiedTabId: string | null
}): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const savedCount = useAppStore(
    (s) => orchBatchCloseTargets(s, worktreeId, groupId, 'saved', activeUnifiedTabId).length
  )
  const agentCount = useAppStore(
    (s) => orchBatchCloseTargets(s, worktreeId, groupId, 'agents', activeUnifiedTabId).length
  )
  const othersCount = useAppStore(
    (s) => orchBatchCloseTargets(s, worktreeId, groupId, 'others', activeUnifiedTabId).length
  )
  const allCount = useAppStore(
    (s) => orchBatchCloseTargets(s, worktreeId, groupId, 'all', activeUnifiedTabId).length
  )

  return (
    <>
      <DropdownMenuItem
        disabled={savedCount === 0}
        onSelect={() => executeOrchBatchClose(worktreeId, groupId, 'saved', activeUnifiedTabId)}
      >
        <Files className="size-3.5 shrink-0" />
        <span className="flex-1">
          {t('orch.tabBar.closeSaved', isZh ? '关闭已保存标签' : 'Close Saved')}
        </span>
        {savedCount > 0 ? (
          <span className="text-[11px] tabular-nums text-muted-foreground">{savedCount}</span>
        ) : null}
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={agentCount === 0}
        onSelect={() => executeOrchBatchClose(worktreeId, groupId, 'agents', activeUnifiedTabId)}
      >
        <MessageSquareX className="size-3.5 shrink-0" />
        <span className="flex-1">
          {t('orch.tabBar.closeAgentTabs', isZh ? '关闭智能体标签' : 'Close Agent Tabs')}
        </span>
        {agentCount > 0 ? (
          <span className="text-[11px] tabular-nums text-muted-foreground">{agentCount}</span>
        ) : null}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={othersCount === 0}
        onSelect={() => executeOrchBatchClose(worktreeId, groupId, 'others', activeUnifiedTabId)}
      >
        <CopyX className="size-3.5 shrink-0" />
        <span className="flex-1">
          {t('orch.tabBar.closeOthers', isZh ? '关闭其他标签' : 'Close Others')}
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={allCount === 0}
        onSelect={() => executeOrchBatchClose(worktreeId, groupId, 'all', activeUnifiedTabId)}
      >
        <ListX className="size-3.5 shrink-0" />
        <span className="flex-1">
          {t('orch.tabBar.closeAll', isZh ? '关闭全部标签' : 'Close All')}
        </span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <p className="max-w-56 px-2 py-1 text-[11px] whitespace-normal text-muted-foreground">
        {t(
          'orch.tabBar.closeTabsNote',
          isZh
            ? '关闭标签页不会停止或删除运行中的智能体'
            : 'Closing tabs never stops or closes running agents'
        )}
      </p>
    </>
  )
}

export function OrchTabBarBatchCloseMenu({
  worktreeId,
  groupId,
  activeUnifiedTabId,
  className
}: {
  worktreeId: string
  groupId: string
  activeUnifiedTabId: string | null
  className?: string
}): React.JSX.Element | null {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const label = t('orch.tabBar.tabActions', isZh ? '标签页操作' : 'Tab actions')

  return (
    <DropdownMenu modal={false}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-orch-tab-actions-trigger="true"
              className={cn(
                // Hidden on narrow/mobile viewports (< 768px) where TabGroupPaneActionsMenu serves as the single `...` button.
                'my-auto ml-0.5 hidden h-pill w-pill shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-pill-hover-bg hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:inline-flex',
                className
              )}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              aria-label={label}
              title={label}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {label}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="w-56 max-w-[calc(100vw-1rem)]"
      >
        <OrchBatchCloseDropdownItems
          worktreeId={worktreeId}
          groupId={groupId}
          activeUnifiedTabId={activeUnifiedTabId}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
