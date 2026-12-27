import { useCallback, useMemo, useRef, useState } from 'react'
import {
  Columns2,
  FilePlus,
  Kanban,
  MessageSquare,
  Network,
  ScrollText,
  TerminalSquare,
  X
} from 'lucide-react'
import { useAppStore } from '../../store/index'
import type { AppState } from '../../store/types'
import { TabGroupHeaderStrip } from './panel/TabGroupHeaderStrip'
import { PaneCard } from './panel/PaneCard'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { useTranslate } from '@/i18n/use-translate'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import {
  focusOrOpenOrchPrimaryChatTab,
  openOrchCenterViewTab
} from '@/web/orch-ui/orch-tab-actions'
import { openNewTerminalTabInWorkspace } from '@/store/terminals/tabs/creation/terminal-active-workspace-creation'
import { showClientCreationActionError } from '@/lib/workspace/creation/surface-policy/client-creation-action-error'
import {
  ALL_OUTER_EDGES,
  tabGroupOuterEdgeAttributes,
  tabGroupPaneFrameAttributes,
  type TabGroupEdgeTouch
} from './panel/tab-group-frame'
import { TabGroupBodyDroppable } from './drag/TabGroupBodyDroppable'
import type { HoveredTabInsertion } from './drag/tab-insertion'
import { tabGroupBodyAnchorName } from './retained-pane/tab-group-body-anchor'
import { registerTabGroupBody } from './retained-pane/tab-group-body-geometry'
import { observeTabGroupBodyGridSize } from '@/runtime/sync-runtime-graph/graph-sync-scheduler'
import {
  toVisibleTabType,
  type Tab,
  type TabContentType,
  type TabGroup
} from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { isStructuredTab } from '../../../../shared/agent-session/view/structured-agent-session-tab'
import { useEditorGroupFileDropOwner } from '../editor/file-drop/use-editor-group-file-drop-owner'
import { useBotForWorkspace } from '../bots/bot-workspace'
import { BotPausedBanner } from '../bots/BotPausedBanner'
import { useWindowBackdropActive } from '@/app-shell/appearance/window-backdrop'
import { SplitPaneLanding } from './landing/SplitPaneLanding'
import Landing from '../onboarding/landing/Landing'
import {
  AllTabsElsewhereNotice,
  useAllTabsElsewhere
} from '../terminal/workbench/AllTabsElsewhereNotice'
import { isSplitLandingGroup } from '@/store/slices/tabs/split-landing-groups'
import { TabGroupEditorSlot } from './TabGroupEditorSlot'
import { RecoverableRenderErrorBoundary } from '../error-boundaries/RecoverableRenderErrorBoundary'
import { useIsQuickCommandEditorOpen } from '../tab-bar/quick-commands/quick-command-editor-presence'
import { captureWorkspaceEmptiedReaction } from '../../lib/workspace/tabs/close/workspace-emptied-reaction'
import { isFocusKeepingPress } from '@/lib/overlay-interaction/focus-keeping-press'
import { dispatchWorkspaceTabCommand } from '@/lib/workspace/tabs/workspace-tab-commands'

const EMPTY_GROUPS: readonly TabGroup[] = []
const EMPTY_UNIFIED_TABS: readonly Tab[] = []

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

function OrchEmptyTabGroupLanding({
  worktreeId,
  groupId,
  autoFocus,
  onClosePane,
  header
}: {
  worktreeId: string
  groupId: string
  autoFocus: boolean
  onClosePane: (() => void) | undefined
  header?: React.ReactNode
}): React.JSX.Element {
  const t = useTranslate()
  const hub = useOrchHubStore()
  const activeProject = hub.activeProject ?? hub.projects[0] ?? null
  const hasManager =
    !activeProject ||
    activeProject.roster.length === 0 ||
    activeProject.roster.some((member) => member.role === 'manager' || member.id === 'manager')
  const [query, setQuery] = useState('')

  // Root unsplit empty workspace reuses the deduplicated Orch Landing layout (2 primary buttons + 4 quick entries).
  if (!onClosePane) {
    return (
      <PaneCard className="absolute inset-0" surfaceClassName="bg-background">
        <div
          data-orch-empty-tab-group-landing="true"
          className="relative min-h-0 flex-1 overflow-auto scrollbar-sleek"
        >
          <Landing header={header} />
        </div>
      </PaneCard>
    )
  }

  const q = query.trim().toLowerCase()

  const actions = [
    {
      id: 'chat',
      label: hasManager
        ? t('orch.landing.openManagerChat', 'Open Manager Chat')
        : t('orch.landing.openTeamChat', 'Open Team Chat'),
      icon: MessageSquare,
      keywords: 'manager team chat agent conversation',
      onSelect: () => {
        focusOrOpenOrchPrimaryChatTab(activeProject)
      }
    },
    {
      id: 'board',
      label: t('orch.tabBar.views.board', 'Assignment Board'),
      icon: Kanban,
      keywords: 'assignment board tasks dag',
      onSelect: () => {
        openOrchCenterViewTab('board', { targetGroupId: groupId })
      }
    },
    {
      id: 'rubrics',
      label: t('orch.tabBar.views.rubrics', 'Rubrics'),
      icon: Network,
      keywords: 'rubrics mind map criteria',
      onSelect: () => {
        openOrchCenterViewTab('rubrics', { targetGroupId: groupId })
      }
    },
    {
      id: 'terminal',
      label: t('components.tabGroup.splitPaneLanding.terminal', 'Terminal'),
      icon: TerminalSquare,
      keywords: 'terminal shell bash pty',
      onSelect: () => {
        void openNewTerminalTabInWorkspace(useAppStore.getState, worktreeId, groupId).catch(
          showClientCreationActionError
        )
      }
    },
    {
      id: 'mirror',
      label: t('orch.tabBar.views.mirror', 'Mirror'),
      icon: Columns2,
      keywords: 'mirror compare candidates',
      onSelect: () => {
        openOrchCenterViewTab('mirror', { targetGroupId: groupId })
      }
    },
    {
      id: 'log',
      label: t('orch.tabBar.views.log', 'Message Log'),
      icon: ScrollText,
      keywords: 'message log audit history',
      onSelect: () => {
        openOrchCenterViewTab('log', { targetGroupId: groupId })
      }
    },
    {
      id: 'markdown',
      label: t('components.tabGroup.splitPaneLanding.markdown', 'New Markdown'),
      icon: FilePlus,
      keywords: 'markdown file note',
      onSelect: () => {
        void useAppStore
          .getState()
          .openNewMarkdownInActiveWorkspace(groupId)
          .catch(showClientCreationActionError)
      }
    }
  ].filter(
    (action) =>
      !q ||
      action.label.toLowerCase().includes(q) ||
      action.keywords.includes(q)
  )

  return (
    <PaneCard
      className="absolute inset-0"
      surfaceClassName="bg-background"
    >
      <div
        data-orch-empty-tab-group-landing="true"
        className="order-2 min-h-0 flex-1 overflow-auto scrollbar-sleek"
      >
        <div className="flex min-h-full w-full flex-col items-center justify-center gap-4 px-4 py-10">
          {header}
          <div className="split-pane-landing @container w-full max-w-[380px]">
            <Command
              density="card"
              label={t('orch.tabGroup.emptyLandingLabel', 'Open a view or terminal')}
              shouldFilter={false}
              loop
              className="h-auto overflow-hidden"
            >
              <CommandInput
                autoFocus={autoFocus}
                value={query}
                onValueChange={setQuery}
                placeholder={t(
                  'orch.tabGroup.emptyLandingPlaceholder',
                  'Filter terminal and Orch views…'
                )}
              />
              <CommandList data-focus-behavior="page">
                <CommandEmpty>
                  {t('components.tabGroup.splitPaneLanding.noMatches', 'No matches')}
                </CommandEmpty>
                <CommandGroup>
                  {actions.map((action) => (
                    <CommandItem
                      key={action.id}
                      value={action.id}
                      selection="palette"
                      onSelect={action.onSelect}
                    >
                      <action.icon className="text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{action.label}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </CommandList>
            </Command>
          </div>
          <p className="text-center text-xs text-muted-foreground">
            {t(
              'orch.tabGroup.addAgentHint',
              'Use + Add Agent in the Team Roster to create agents.'
            )}
          </p>
        </div>
      </div>
      {onClosePane ? (
        <div className="order-1 flex h-6 shrink-0 items-center justify-end pr-0.5">
          <Button
            type="button"
            variant="ghost-muted-inset"
            size="icon-xs"
            aria-label={t('components.tabGroup.splitPaneLanding.closePane', 'Close pane')}
            onClick={onClosePane}
          >
            <X className="size-3" />
          </Button>
        </div>
      ) : null}
    </PaneCard>
  )
}

export type TabGroupBodyState = {
  activeTabId: string | null
  activeTabEntityId: string | null
  activeTabContentType: TabContentType | null
  activeTabIsStructured: boolean
  showsSplitLanding: boolean
  groupIsEmpty: boolean
}

/** Caches per-workspace bucket identities before searching so unchanged workspaces skip traversal. */
export function createTabGroupBodyStateSelector(): (
  state: AppState,
  worktreeId: string,
  groupId: string
) => TabGroupBodyState {
  let lastWorktreeId: string | null = null
  let lastGroupId: string | null = null
  let lastGroups: readonly TabGroup[] | undefined
  let lastUnifiedTabs: readonly Tab[] | undefined
  let lastLandingWorktreeId: string | undefined
  let last: TabGroupBodyState | null = null
  return (state, worktreeId, groupId) => {
    const groups = state.groupsByWorktree[worktreeId]
    const unifiedTabs = state.unifiedTabsByWorktree[worktreeId]
    const landingWorktreeId = state.splitLandingGroupIds?.[groupId]
    if (
      last !== null &&
      lastWorktreeId === worktreeId &&
      lastGroupId === groupId &&
      lastGroups === groups &&
      lastUnifiedTabs === unifiedTabs &&
      lastLandingWorktreeId === landingWorktreeId
    ) {
      return last
    }
    lastWorktreeId = worktreeId
    lastGroupId = groupId
    lastGroups = groups
    lastUnifiedTabs = unifiedTabs
    lastLandingWorktreeId = landingWorktreeId
    const group = (groups ?? EMPTY_GROUPS).find((candidate) => candidate.id === groupId)
    const activeItemId = group?.activeTabId ?? null
    const activeTab = activeItemId
      ? (unifiedTabs ?? EMPTY_UNIFIED_TABS).find(
          (candidate) => candidate.groupId === groupId && candidate.id === activeItemId
        )
      : undefined
    const activeTabId = activeTab?.id ?? null
    const activeTabEntityId = activeTab?.entityId ?? null
    const activeTabContentType = activeTab?.contentType ?? null
    const activeTabIsStructured =
      activeTab !== undefined && (isStructuredTab(activeTab) || activeTab.contentType === 'room')
    const showsSplitLanding = isSplitLandingGroup(state, worktreeId, group)
    const groupIsEmpty = (group?.tabOrder.length ?? 0) === 0
    if (
      last &&
      last.activeTabId === activeTabId &&
      last.activeTabEntityId === activeTabEntityId &&
      last.activeTabContentType === activeTabContentType &&
      last.activeTabIsStructured === activeTabIsStructured &&
      last.showsSplitLanding === showsSplitLanding &&
      last.groupIsEmpty === groupIsEmpty
    ) {
      return last
    }
    last = {
      activeTabId,
      activeTabEntityId,
      activeTabContentType,
      activeTabIsStructured,
      showsSplitLanding,
      groupIsEmpty
    }
    return last
  }
}

export default function TabGroupPanel({
  groupId,
  worktreeId,
  isVisible,
  isFocused,
  hasSplitGroups,
  isTopEdge = true,
  isShellTopStrip = false,
  outerEdges = ALL_OUTER_EDGES,
  markdownAnnotationsEnabled = true,
  reservedRightWidth,
  reserveClosedExplorerToggleSpace,
  reserveCollapsedSidebarHeaderSpace,
  stripLeading,
  stripTrailing,
  hoveredTabInsertion = null
}: {
  groupId: string
  worktreeId: string
  isVisible: boolean
  isFocused: boolean
  hasSplitGroups: boolean
  isTopEdge?: boolean
  isShellTopStrip?: boolean
  outerEdges?: TabGroupEdgeTouch
  /** Off for scratch workspaces (the floating panel) whose markdown is not a review surface. */
  markdownAnnotationsEnabled?: boolean
  reservedRightWidth?: number
  reserveClosedExplorerToggleSpace: boolean
  reserveCollapsedSidebarHeaderSpace: boolean
  /** Window chrome drawn inside the strip when the strip is the window's only bar (tab windows). */
  stripLeading?: React.ReactNode
  stripTrailing?: React.ReactNode
  isTabDragActive?: boolean
  hoveredTabInsertion?: HoveredTabInsertion | null
}): React.JSX.Element {
  const [selectBodyState] = useState(createTabGroupBodyStateSelector)
  const {
    activeTabId,
    activeTabEntityId,
    activeTabContentType,
    activeTabIsStructured,
    showsSplitLanding,
    groupIsEmpty
  } = useAppStore((state) => selectBodyState(state, worktreeId, groupId))
  // Every tab moved to tab windows: keep the new-tab landing and say where they went.
  const allTabsElsewhere = useAllTabsElsewhere(worktreeId, isVisible && groupIsEmpty)
  // Keep the strip mounted only while visible or while its quick-command dialog is open.
  const quickCommandEditorOpen = useIsQuickCommandEditorOpen(worktreeId)
  // A bot's page chrome sits in the top-right strip, the one that spacing flag marks, so splits show it once.
  const bot = useBotForWorkspace(reserveClosedExplorerToggleSpace ? worktreeId : null)

  const focusGroup = useCallback(() => {
    useAppStore.getState().focusGroup(worktreeId, groupId)
  }, [groupId, worktreeId])

  const closeGroup = useCallback(() => {
    const whenEmptied = captureWorkspaceEmptiedReaction(worktreeId)
    const state = useAppStore.getState()
    const items = [...(state.unifiedTabsByWorktree[worktreeId] ?? [])].filter(
      (item) => item.groupId === groupId
    )
    for (const item of items) {
      dispatchWorkspaceTabCommand({
        type: 'close',
        target: { kind: 'tab', worktreeId, tabId: item.id },
        skipEmptyCheck: true
      })
    }
    state.closeEmptyGroup(worktreeId, groupId)
    whenEmptied()
  }, [groupId, worktreeId])

  const bodyNodeRef = useRef<HTMLDivElement | null>(null)
  const setBodyDropRefRef = useRef<((node: HTMLDivElement | null) => void) | null>(null)
  const setBodyRef = useCallback(
    (node: HTMLDivElement | null) => {
      bodyNodeRef.current = node
      setBodyDropRefRef.current?.(node)
      if (!node) {
        return undefined
      }
      const unregisterBody = registerTabGroupBody(groupId, node)
      const stopGridSizeReport = observeTabGroupBodyGridSize(node)
      return () => {
        unregisterBody()
        stopGridSizeReport()
        bodyNodeRef.current = null
        setBodyDropRefRef.current?.(null)
      }
    },
    [groupId]
  )
  const attachEditorFileDropOwner = useEditorGroupFileDropOwner({ worktreeId, groupId })
  const backdropActive = useWindowBackdropActive()
  // Why: per-group anchor-name lets the worktree-level overlay position panes without remounting live surfaces.
  const bodyAnchorName = tabGroupBodyAnchorName(groupId)
  // Why: memoize so a fresh style object each render doesn't break downstream memoization keyed on referential equality.
  const bodyAnchorStyle = useMemo(
    () => ({ anchorName: bodyAnchorName }) as React.CSSProperties,
    [bodyAnchorName]
  )

  return (
    <div
      // Why: store focus, not DOM focus, so clicking the sidebar or a dialog keeps the active tab's underline.
      data-unfocused-split-group={hasSplitGroups && !isFocused ? '' : undefined}
      data-split-group={hasSplitGroups ? '' : undefined}
      // Why: the strip paints the active pane's surface (main.css); chat and terminal panes don't use --background.
      data-active-chat-surface={activeTabIsStructured ? '' : undefined}
      data-active-terminal-surface={activeTabContentType === 'terminal' ? '' : undefined}
      {...tabGroupPaneFrameAttributes(hasSplitGroups)}
      className="group/tab-group relative flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden"
      onPointerDown={(event) => {
        // Closing a tab or pane must not activate it on press.
        if (!isFocusKeepingPress(event.target, event.button)) {
          focusGroup()
        }
      }}
      // Why: keyboard/AT focus can enter a split group without a pointer event.
      onFocusCapture={focusGroup}
    >
      {/* Each visible split needs its own strip; hidden workspaces keep only a height-preserving spacer so body overlay anchors stay exact with zero strip subscriptions. */}
      {isVisible || quickCommandEditorOpen ? (
        <TabGroupHeaderStrip
          groupId={groupId}
          worktreeId={worktreeId}
          isFocused={isFocused}
          hasSplitGroups={hasSplitGroups}
          isTopEdge={isTopEdge}
          isShellTopStrip={isShellTopStrip}
          reservedRightWidth={reservedRightWidth}
          reserveClosedExplorerToggleSpace={reserveClosedExplorerToggleSpace}
          reserveCollapsedSidebarHeaderSpace={reserveCollapsedSidebarHeaderSpace}
          leading={stripLeading}
          trailing={stripTrailing}
          hoveredTabInsertion={hoveredTabInsertion}
        />
      ) : (
        <div
          className={`shrink-0 ${isTopEdge ? 'h-(--app-header-height)' : 'h-(--split-tab-strip-height)'}`}
          aria-hidden="true"
        />
      )}

      {bot?.paused ? (
        <BotPausedBanner
          bot={bot}
          {...tabGroupOuterEdgeAttributes(outerEdges, isTopEdge && !isShellTopStrip)}
        />
      ) : null}
      <TabGroupBodyDroppable
        groupId={groupId}
        worktreeId={worktreeId}
        bodyNodeRef={bodyNodeRef}
        setBodyDropRefRef={setBodyDropRefRef}
      />
      <div
        ref={setBodyRef}
        data-tab-group-body-id={groupId}
        {...tabGroupOuterEdgeAttributes(
          outerEdges,
          (isTopEdge && !isShellTopStrip) || Boolean(bot?.paused)
        )}
        data-translucent-tab-body={
          activeTabContentType === 'terminal' || (activeTabIsStructured && backdropActive)
            ? ''
            : undefined
        }
        data-worktree-id={worktreeId}
        className="relative isolate flex-1 min-h-0 overflow-hidden"
        style={bodyAnchorStyle}
      >
        {/* Why: the empty anchor places the agent-sessions tip in terminal-area content. */}
        {isFocused ? (
          <div
            className="pointer-events-none absolute inset-x-0 top-1/4 h-px"
            data-contextual-tour-target="workspace-agent-terminal-tip"
            data-active-content-type={activeTabContentType ?? undefined}
          />
        ) : null}
        {activeTabId &&
          activeTabEntityId &&
          activeTabContentType &&
          toVisibleTabType(activeTabContentType) === 'editor' && (
            <RecoverableRenderErrorBoundary
              boundaryId={`tab-slot.${activeTabId}`}
              surface="editor"
              resetKey={`${activeTabId}:${activeTabEntityId}`}
            >
              <TabGroupEditorSlot
                worktreeId={worktreeId}
                activeFileId={activeTabEntityId}
                activeViewStateId={activeTabId}
                isVisible={isVisible}
                isFocused={isFocused}
                markdownAnnotationsEnabled={markdownAnnotationsEnabled}
                attachEditorFileDropOwner={attachEditorFileDropOwner}
              />
            </RecoverableRenderErrorBoundary>
          )}

        {isVisible && (showsSplitLanding || allTabsElsewhere || (isOrchWebMode() && groupIsEmpty)) ? (
          isOrchWebMode() ? (
            <OrchEmptyTabGroupLanding
              worktreeId={worktreeId}
              groupId={groupId}
              autoFocus={isFocused}
              onClosePane={hasSplitGroups ? closeGroup : undefined}
              header={allTabsElsewhere ? <AllTabsElsewhereNotice windows={allTabsElsewhere} /> : null}
            />
          ) : (
            <SplitPaneLanding
              worktreeId={worktreeId}
              groupId={groupId}
              autoFocus={isFocused}
              onClosePane={hasSplitGroups ? closeGroup : undefined}
              header={allTabsElsewhere ? <AllTabsElsewhereNotice windows={allTabsElsewhere} /> : null}
            />
          )
        ) : null}
      </div>
    </div>
  )
}
