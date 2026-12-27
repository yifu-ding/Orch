import { appStoreActions } from '@/store/actions'
import { memo, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { lazyWithLocalRetry, lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { usePluginViewCaptureStore } from '@/store/plugins/capture/plugin-view-capture'
import { pendingCreationOpensNativeChat } from '@/lib/workspace/creation/pending-worktree-creation'
import { showsFloatingRightSidebarToggle } from '@/store/slices/right-sidebar/right-sidebar-visibility'
import { RightSidebar } from '@/components/right-sidebar/right-sidebar-preload'
import { withTerminalWebglPrime } from '@/lib/pane-manager/terminal-rendering/terminal-webgl-chunk-prime'
import Sidebar from '../components/sidebar/index'
import { AppRail } from '../components/app-rail/AppRail'
import { RecoverableRenderErrorBoundary } from '../components/error-boundaries/RecoverableRenderErrorBoundary'
import { FloatingTerminalToggleButton } from '../components/floating-terminal/trigger/FloatingTerminalToggleButton'
import { TerminalWorkbenchContainer } from '../components/terminal/workbench/TerminalWorkbenchContainer'
import type { VirtualizedScrollAnchor } from '../lib/list-interaction/virtualized-scrolling/useVirtualizedScrollAnchor'
import {
  BotDialogMounts,
  RightSidebarLazyHost,
  SharedBotPendingPageHost
} from './AppWorkspaceShellLazyHosts'
import { TitlebarLeftControls } from './chrome/TitlebarLeftControls'
import { AppShellLeftColumn } from './chrome/AppShellLeftColumn'
import { useRailPageFocusRecovery } from './chrome/use-rail-page-focus-recovery'
import { RightSidebarToggle } from './chrome/RightSidebarToggle'
import { TitlebarMainStrip } from './chrome/TitlebarMainStrip'
import type { AppChromeLayout } from './chrome/use-app-chrome-layout'
import type { LeftSidebarStyleVariables } from './appearance/left-sidebar-appearance'
import type { FloatingWorkspacePanelState } from '../components/floating-terminal/workspace/use-floating-workspace-panel'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import {
  collapseMobileSidebarsIfNarrow,
  focusOrOpenOrchPrimaryChatTab,
  getFocusedOrchCenterViewKind,
  isMobileShellViewport,
  openOrchAgentChatById,
  openOrchCenterViewTab,
  openOrchInspectorSidebar,
  openOrchTerminalTab
} from '@/web/orch-ui/orch-tab-actions'
import { OrchNeedsYouBar } from '@/web/orch-ui/phase2/OrchNeedsYouBar'
import { OrchMobileNav, type OrchMobileNavProps } from '@/web/orch-ui/phase2/OrchMobileNav'

// Skips the shell render each workspace switch causes; its props only change on toggle.
const MemoFloatingTerminalToggleButton = memo(FloatingTerminalToggleButton)

const Landing = lazy(() => import('../components/onboarding/landing/Landing'))
const WorktreeCreationPanel = lazy(
  () => import('../components/worktree-creation/WorktreeCreationPanel')
)
const PendingNativeChatCreation = lazyWithLocalRetry(
  () => import('../components/worktree-creation/PendingNativeChatCreation')
)
const TaskPage = lazy(() => import('../components/task-page/TaskPage'))
const AutomationsPage = lazy(() => import('../components/automations/AutomationsPage'))
const ActivityPrototypePage = lazy(() => import('../components/activity/ActivityPrototypePage'))
const Settings = lazy(() => import('../components/settings/Settings'))
const SkillsPage = lazy(() => import('../components/skills/SkillsPage'))
const ArtifactsPage = lazy(() => import('../components/artifacts/ArtifactsPage'))
const WorkspaceSpacePage = lazy(() => import('../components/workspace-space/WorkspaceSpacePage'))
const MobilePage = lazy(() => import('../components/mobile/MobilePage'))
const PluginsPage = lazy(() => import('../components/plugins/PluginsPage'))
const Terminal = lazy(
  withTerminalWebglPrime(() => import('../components/terminal/workbench/Terminal'))
)

type WorktreeSidebarScrollRefs = {
  scrollOffsetRef: React.MutableRefObject<number>
  scrollAnchorRef: React.MutableRefObject<VirtualizedScrollAnchor>
}

function WorktreeSidebar({
  layout,
  scrollRefs
}: {
  layout: AppChromeLayout
  scrollRefs: WorktreeSidebarScrollRefs
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <RecoverableRenderErrorBoundary
      boundaryId="sidebar.worktrees"
      surface="sidebar"
      resetKey={layout.activeView}
      title={t('auto.App.1468601e7b', 'The workspace list hit an error.')}
      description={
        layout.leftTitlebarChromeLayout.shouldMount
          ? t(
              'auto.App.bdc71dddc9',
              'The active workspace remains open. Retry the list or switch views.'
            )
          : t(
              'auto.App.cba0fafda5',
              'The active page remains open. Retry the list or switch views.'
            )
      }
    >
      <Sidebar
        worktreeScrollOffsetRef={scrollRefs.scrollOffsetRef}
        worktreeScrollAnchorRef={scrollRefs.scrollAnchorRef}
      />
    </RecoverableRenderErrorBoundary>
  )
}

// A chat-bound creation shows the chat itself, usable before its worktree exists.
function PendingCreationSurface(props: {
  creationId: string
  reserveCollapsedSidebarHeaderSpace: boolean
}): React.JSX.Element {
  const opensChat = useAppStoreKey('pendingWorktreeCreations', (pendingWorktreeCreations) => {
    const entry = pendingWorktreeCreations[props.creationId]
    return entry ? pendingCreationOpensNativeChat(entry) : false
  })
  return opensChat ? (
    <PendingNativeChatCreation fallback={null} {...props} />
  ) : (
    <WorktreeCreationPanel {...props} />
  )
}

function SkillsPageRoute(): React.JSX.Element | null {
  const available = useAppStoreKey('settings', (settings) => settings?.skillsPageAvailable)
  // A paired browser can change hosts while the page is open or in navigation history.
  useEffect(() => {
    if (available === false) {
      appStoreActions.closeSkillsPage()
    }
  }, [available])
  return available ? <SkillsPage /> : null
}

function ActivePage({ layout }: { layout: AppChromeLayout }): React.JSX.Element {
  const { activeView, activePendingCreationId, creationLayoutActive } = layout
  return (
    <>
      {activeView === 'settings' ? <Settings /> : null}
      {activeView === 'skills' ? <SkillsPageRoute /> : null}
      {activeView === 'artifacts' ? <ArtifactsPage /> : null}
      {activeView === 'tasks' ? <TaskPage /> : null}
      {activeView === 'automations' ? <AutomationsPage /> : null}
      {activeView === 'activity' ? <ActivityPrototypePage /> : null}
      {activeView === 'space' ? <WorkspaceSpacePage /> : null}
      {activeView === 'mobile' ? <MobilePage /> : null}
      {activeView === 'plugins' ? <PluginsPage /> : null}
      <BotDialogMounts />
      {activeView === 'terminal' && creationLayoutActive && activePendingCreationId ? (
        <PendingCreationSurface
          creationId={activePendingCreationId}
          reserveCollapsedSidebarHeaderSpace={layout.leftTitlebarChromeLayout.isFloating}
        />
      ) : null}
      {layout.showLanding ? <Landing /> : null}
    </>
  )
}

export function AppWorkspaceShell(props: {
  layout: AppChromeLayout
  floatingWorkspace: FloatingWorkspacePanelState
}): React.JSX.Element {
  const t = useTranslate()
  const { layout, floatingWorkspace } = props
  const titlebarLeftControls = <TitlebarLeftControls layout={layout} />
  const pageColumnRef = useRef<HTMLDivElement | null>(null)
  useRailPageFocusRecovery(pageColumnRef)
  const titlebarMainStrip = <TitlebarMainStrip layout={layout} />
  // Keep scroll memory above sidebar view remounts to preserve list position.
  const scrollOffsetRef = useRef(0)
  const scrollAnchorRef = useRef<VirtualizedScrollAnchor>(null)
  const sidebarScrollRefs = { scrollOffsetRef, scrollAnchorRef }
  const { setOpenWithFocus } = floatingWorkspace
  // `orca plugin shot` captures the right sidebar, which the parked launcher floats over.
  const capturingPluginShot = usePluginViewCaptureStore((s) => s.capturing)
  const toggleFloatingWorkspace = useCallback(
    () => setOpenWithFocus((open) => !open),
    [setOpenWithFocus]
  )

  const leftListOpen = layout.showSidebar && layout.sidebarOpen
  const physicalLeftPanelOpen = layout.panelsSwapped
    ? layout.showRightSidebarControls && layout.rightSidebarOpen
    : leftListOpen
  // Without a docked left rail or open left panel, inset the card's left edge so its rounded corners stay framed.
  const insetCardLeft =
    layout.appRailWidth === 0 && !physicalLeftPanelOpen && layout.activeView !== 'settings'
  const cardLeftTint: LeftSidebarStyleVariables | undefined =
    !layout.panelsSwapped && leftListOpen && layout.leftSidebarStyle
      ? { '--shell-card-left-tint': layout.leftSidebarStyle['--worktree-sidebar'] }
      : undefined
  // With a docked rail and collapsed left panel, keep the top 36px on the frame so traffic lights and left controls
  // never cross the card edge; the rounded card starts cleanly below the header row.
  const cardBelowHeader = layout.appRailWidth > 0 && layout.leftTitlebarChromeLayout.isFloating
  // Keep the workspace panel flush against the open right-side panel's 1px seam instead of separating them.
  const connectedToRightSidebar = layout.panelsSwapped
    ? leftListOpen
    : layout.showRightSidebarControls && layout.rightSidebarOpen
  // Defer fetching RightSidebar until opened, then retain it when closed so plugin panels survive toggles.
  const [hasOpenedRightSidebar, setHasOpenedRightSidebar] = useState(layout.rightSidebarOpen)
  if (layout.rightSidebarOpen && !hasOpenedRightSidebar) {
    setHasOpenedRightSidebar(true)
  }
  const shouldMountRightSidebar =
    layout.showRightSidebarControls && (layout.rightSidebarOpen || hasOpenedRightSidebar)

  const { activeProject } = useOrchHubStore()
  const activeWorktreeId = useAppStoreKey('activeWorktreeId')
  const focusedCenterView = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))
  const activeFileId = useAppStore((s) =>
    s.activeWorktreeId ? (s.activeFileIdByWorktree[s.activeWorktreeId] ?? null) : null
  )
  const rightSidebarHost = shouldMountRightSidebar ? (
    <RightSidebarLazyHost layout={layout}>
      <RecoverableRenderErrorBoundary
        boundaryId="right-sidebar"
        surface="right-sidebar"
        resetKey={
          layout.rightSidebarTab === 'explorer'
            ? `${layout.rightSidebarTab}:${layout.rightSidebarExplorerView}`
            : layout.rightSidebarTab
        }
        title={t('auto.App.ed6b168d00', 'The right sidebar hit an error.')}
        description={t(
          'auto.App.8d1e160ed1',
          'Retry the sidebar or switch tabs to reload this surface.'
        )}
      >
        <RightSidebar />
      </RecoverableRenderErrorBoundary>
    </RightSidebarLazyHost>
  ) : null
  const mobileBootCollapsedRef = useRef(false)
  const prevMobileFileIdRef = useRef<string | null>(activeFileId)

  // On <= 768px mobile viewports, start on the full-width center surface so sidebars don't squeeze chat.
  useEffect(() => {
    if (mobileBootCollapsedRef.current) return
    mobileBootCollapsedRef.current = true
    if (isMobileShellViewport()) {
      collapseMobileSidebarsIfNarrow()
    }
  }, [])

  // When a file is opened from the mobile Files sidebar, close the mobile right sidebar to reveal the file.
  useEffect(() => {
    const prev = prevMobileFileIdRef.current
    prevMobileFileIdRef.current = activeFileId
    if (
      activeFileId &&
      activeFileId !== prev &&
      isMobileShellViewport() &&
      layout.rightSidebarOpen &&
      layout.rightSidebarTab === 'explorer'
    ) {
      appStoreActions.setRightSidebarOpen(false)
    }
  }, [activeFileId, layout.rightSidebarOpen, layout.rightSidebarTab])

  // Listen for `orch:mobile-focus-chat` dispatched by OrchMobileNav's Chat button.
  useEffect(() => {
    const handleFocusChat = (): void => {
      focusOrOpenOrchPrimaryChatTab()
    }
    window.addEventListener('orch:mobile-focus-chat', handleFocusChat)
    return () => window.removeEventListener('orch:mobile-focus-chat', handleFocusChat)
  }, [])

  const mobileActiveSurface: NonNullable<OrchMobileNavProps['activeSurface']> = leftListOpen
    ? 'roster'
    : layout.rightSidebarOpen
      ? layout.rightSidebarTab === 'explorer'
        ? 'files'
        : 'more'
      : layout.activeView !== 'terminal'
        ? 'more'
        : focusedCenterView === 'board'
          ? 'board'
          : focusedCenterView !== null
            ? 'more'
            : 'chat'

  return (
    // Avoid active-worktree reset keys that remount whole surfaces during wake.
    <RecoverableRenderErrorBoundary
      boundaryId="app.workspace-shell"
      surface="workspace-shell"
      resetKey={layout.activeView}
      title={t('auto.App.df1d56bf87', 'The workspace shell hit an error.')}
      description={t(
        'auto.App.8504ddf267',
        'The app is still running. Retry the shell or use the menu to report the crash details.'
      )}
    >
      <OrchNeedsYouBar
        projectId={activeProject?.id}
        onOpenAgentChat={(agentId) => openOrchAgentChatById(agentId, activeProject)}
        onOpenInspector={() => openOrchInspectorSidebar()}
      />
      {/* With or without the rail, the frame draws one card around the panes (main.css [data-shell-card]) so tabs
          and sidebar look the same either way; the content column paints nothing of its own. */}
      <div
        className="app-shell-frame relative flex flex-row flex-1 min-h-0 overflow-hidden"
        data-shell-card=""
        data-panels-swapped={layout.panelsSwapped ? 'true' : undefined}
        data-shell-card-no-status-bar={layout.statusBarShown === false ? '' : undefined}
        data-workspace-window={layout.workspaceWindowMode ? '' : undefined}
        data-bot-window={layout.botWindowMode ? '' : undefined}
      >
        {/* Keep the non-workspace titlebar from spanning the right sidebar. */}
        <div
          className={cn(
            'flex flex-col flex-1 min-w-0 min-h-0',
            layout.rightSidebarOpen && 'max-md:hidden'
          )}
        >
          {/* Workspace tab groups reach the top; other pages retain the titlebar. */}
          {!layout.leftTitlebarChromeLayout.shouldMount ? (
            <div className="titlebar">
              <div
                className="flex items-center shrink-0 mr-2"
                // Why: a rail page lays the left segment out as Workspaces does for the saved state, so Back/Forward
                // keep their x across the switch.
                style={
                  layout.listHiddenByRailPage && layout.savedSidebarOpen
                    ? {
                        width: layout.appRailWidth + layout.sidebarWidth,
                        alignSelf: 'stretch',
                        marginRight: 0
                      }
                    : undefined
                }
              >
                {titlebarLeftControls}
              </div>
              {titlebarMainStrip}
            </div>
          ) : null}
          <div className="flex flex-row flex-1 min-h-0 overflow-hidden">
            <AppShellLeftColumn
              layout={layout}
              titlebarLeftControls={titlebarLeftControls}
              rail={<AppRail listVisible={leftListOpen} style={layout.leftSidebarStyle} />}
              list={<WorktreeSidebar layout={layout} scrollRefs={sidebarScrollRefs} />}
              swappedPanel={layout.panelsSwapped ? rightSidebarHost : undefined}
            />
            {/* Keeps the card's frame-colored shadow off the sidebar (main.css). */}
            <div
              className={cn(
                'flex flex-1 min-w-0 min-h-0 overflow-clip',
                leftListOpen && 'max-md:hidden'
              )}
              data-shell-card-slot=""
            >
              <div
                className="flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden"
                data-workspace-shell-content=""
                data-shell-card-inset-left={insetCardLeft ? '' : undefined}
                data-shell-card-below-header={cardBelowHeader ? '' : undefined}
                data-shell-card-right-connected={connectedToRightSidebar ? '' : undefined}
                data-shell-card-settings={layout.activeView === 'settings' ? '' : undefined}
                data-shell-card-page={layout.terminalWorkbenchVisible ? undefined : ''}
                style={cardLeftTint}
              >
                {/* Every page sits under the top bar; window controls and board sheets rely on it. */}
                {layout.stackedSidebarOpen ? (
                  <div className="titlebar">{titlebarMainStrip}</div>
                ) : null}
                {/* Why: overflow-clip (not hidden) so focus or scrollIntoView can't scroll the frame and expose a strip below the page. */}
                <div className="relative flex flex-1 min-w-0 min-h-0 overflow-clip">
                  {/* Use the frame edge below any top banner and hide on <=768px where OrchMobileNav owns Files/Inspector. */}
                  {showsFloatingRightSidebarToggle(layout) && (
                    <div
                      data-window-controls-inset=""
                      className="absolute top-0 right-(--window-controls-width) z-10 hidden h-(--app-header-height) items-center pb-px right-sidebar-header-no-drag md:flex"
                    >
                      <RightSidebarToggle />
                    </div>
                  )}
                  <div
                    ref={pageColumnRef}
                    data-app-page-column=""
                    // Isolate non-workspace pages so sticky headers stay below the rail, sidebar handles, and floating panels.
                    className={
                      layout.terminalWorkbenchVisible
                        ? 'relative flex flex-1 min-w-0 min-h-0 flex-col'
                        : 'relative isolate flex flex-1 min-w-0 min-h-0 flex-col'
                    }
                  >
                    {layout.shouldMountTerminalWorkbench ? (
                      <TerminalWorkbenchContainer isVisible={layout.terminalWorkbenchVisible}>
                        <Suspense fallback={null}>
                          <RecoverableRenderErrorBoundary
                            boundaryId="terminal.workbench"
                            surface="terminal-workbench"
                            resetKey={`${layout.activeView}:${activeWorktreeId ?? ''}:${activeFileId ?? ''}:${focusedCenterView ?? ''}`}
                            title={t(
                              'auto.App.5a9519aef0',
                              'The workspace workbench hit an error.'
                            )}
                            description={t(
                              'auto.App.98d4ea2823',
                              'Terminal, browser, or editor rendering failed in this workspace. Retry to remount it.'
                            )}
                          >
                            <Terminal />
                          </RecoverableRenderErrorBoundary>
                        </Suspense>
                      </TerminalWorkbenchContainer>
                    ) : null}
                    <Suspense fallback={null}>
                      <RecoverableRenderErrorBoundary
                        boundaryId={`page.${layout.activeView}`}
                        surface="page"
                        resetKey={layout.activeView}
                        title={t('auto.App.b7a714db1e', 'This page hit an error.')}
                        description={t(
                          'auto.App.03a14f6b5b',
                          'Retry the page or navigate to another Orca surface.'
                        )}
                      >
                        <ActivePage layout={layout} />
                      </RecoverableRenderErrorBoundary>
                    </Suspense>
                    <SharedBotPendingPageHost />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        {/* Retain the shell for stable layout while heavy panels disconnect; when swapped on desktop, the Left Panel (WorktreeSidebar) sits on the right side of the center workspace card. */}
        {layout.panelsSwapped ? (
          layout.showSidebar ? (
            <div
              key="swapped-worktree-sidebar"
              data-swapped-right-panel="worktree-sidebar"
              className={cn(
                'flex min-h-0 shrink-0',
                leftListOpen
                  ? 'border-l border-sidebar-border bg-worktree-sidebar'
                  : 'w-0 overflow-hidden'
              )}
              style={leftListOpen ? layout.leftSidebarStyle : undefined}
            >
              <WorktreeSidebar layout={layout} scrollRefs={sidebarScrollRefs} />
            </div>
          ) : null
        ) : (
          rightSidebarHost
        )}
        {/* Why: outside the content column so the parked launcher stays above the right sidebar too; hide while Settings is shown (unless open) so it never covers Settings switches. */}
        {floatingWorkspace.showToggleButton &&
        !capturingPluginShot &&
        (layout.activeView !== 'settings' || floatingWorkspace.open) ? (
          <div className="hidden md:contents">
            <MemoFloatingTerminalToggleButton
              open={floatingWorkspace.open}
              onToggle={toggleFloatingWorkspace}
            />
          </div>
        ) : null}
      </div>
      <OrchMobileNav
        projectId={activeProject?.id}
        activeSurface={mobileActiveSurface}
        onOpenCenterView={(kind) => {
          openOrchCenterViewTab(kind, { project: activeProject })
        }}
        onOpenTerminal={() => openOrchTerminalTab(activeProject)}
        onOpenSettings={() => {
          collapseMobileSidebarsIfNarrow()
          appStoreActions.openSettingsPage()
        }}
        onToggleRoster={() => {
          const s = useAppStore.getState()
          if (s.activeView !== 'terminal') {
            s.setActiveView('terminal')
          }
          if (s.rightSidebarOpen) {
            s.setRightSidebarOpen(false)
          }
          useAppStore.setState({ sidebarOpen: !leftListOpen })
        }}
        onToggleRightSidebar={(tab = 'explorer') => {
          const s = useAppStore.getState()
          if (s.activeView !== 'terminal') {
            s.setActiveView('terminal')
          }
          if (s.sidebarOpen) {
            useAppStore.setState({ sidebarOpen: false })
          }
          if (s.rightSidebarOpen && s.rightSidebarTab === tab) {
            s.setRightSidebarOpen(false)
            return
          }
          if (tab === 'explorer') {
            s.showRightSidebarFiles()
          } else {
            s.setRightSidebarOpen(true)
            s.setRightSidebarTab(tab)
          }
        }}
      />
    </RecoverableRenderErrorBoundary>
  )
}
