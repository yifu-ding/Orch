import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { getExplorerTreeView } from '@/store/slices/right-sidebar/right-sidebar-route'
import { useShallow } from '@/store/shallow'
import { SYNC_FIT_PANES_EVENT } from '@/constants/terminal'
import { canShowRightSidebarForView } from '@/store/slices/right-sidebar/right-sidebar-visibility'
import { resolveLeftSidebarStyleVariables } from '@/app-shell/appearance/left-sidebar-appearance'
import { resolveLeftTitlebarChromeLayout } from '@/app-shell/chrome/titlebar-left-chrome'
import { selectWorktreeCreationSurfaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import {
  isBotWindow,
  isSecondarySidebarWindow,
  isSingleWorkspaceWindow,
  useWindowSupportsStatusBar
} from '@/lib/workspace/ownership/window-ownership-client'
import { useAppStore } from '../../store/index'
import { useAppStoreFields, useAppStoreKey } from '@/store/use-app-store-keys'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { selectActiveTerminalChromeState } from './active-terminal-chrome-selector'
import {
  selectAppRailVisible,
  selectAppRailWidth,
  selectRailPageHidesWorkspaceList,
  showsWorkspaceSidebarForView
} from '../../components/app-rail/app-rail-layout'
import {
  hasRequestedBackgroundTerminalWorktreeMount,
  subscribeBackgroundTerminalWorktreeMountRequests
} from '../../components/terminal/workspace-mounting/background-terminal-worktree-mount'
import { useWindowWidth } from '@/components/right-sidebar/layout/use-window-width'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { hasSplitLandingGroup } from '@/store/slices/tabs/split-landing-groups'

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

export type AppChromeLayout = ReturnType<typeof useAppChromeLayout>

/** Derive titlebar, tab-strip ownership and surface mount decisions from store state. */
export function useAppChromeLayout() {
  const workspaceWindowMode = isSingleWorkspaceWindow()
  const botWindowMode = isBotWindow()
  const secondarySidebarMode = isSecondarySidebarWindow()
  const supportsStatusBar = useWindowSupportsStatusBar()
  const activeView = useAppStoreKey('activeView')
  const savedSidebarOpen = useAppStoreKey('sidebarOpen')
  const sidebarWidth = useAppStoreKey('sidebarWidth')
  // With the rail on, a rail page fills the width: the list collapses for layout only and the saved state is kept.
  const listHiddenByRailPage = useAppStore(selectRailPageHidesWorkspaceList)
  const sidebarOpen = savedSidebarOpen && !listHiddenByRailPage
  const rightSidebarOpen = useAppStoreKey('rightSidebarOpen')
  const rightSidebarTab = useAppStoreKey('rightSidebarTab')
  const rightSidebarExplorerView = useAppStore(getExplorerTreeView)
  const isFullScreen = useAppStoreKey('isFullScreen')
  const statusBarVisible = useAppStoreKey('statusBarVisible')
  const {
    showTitlebarAppNameSetting,
    leftSidebarAppearanceMode,
    leftSidebarTintColor,
    leftSidebarTintOpacity,
    swapLeftAndRightPanelsSetting
  } = useAppStoreFields(
    ['settings'],
    useShallow((s) => ({
      showTitlebarAppNameSetting: s.settings?.showTitlebarAppName,
      leftSidebarAppearanceMode: s.settings?.leftSidebarAppearanceMode,
      leftSidebarTintColor: s.settings?.leftSidebarTintColor,
      leftSidebarTintOpacity: s.settings?.leftSidebarTintOpacity,
      swapLeftAndRightPanelsSetting: s.settings?.swapLeftAndRightPanels
    }))
  )
  const windowWidth = useWindowWidth()
  const isMobileViewport = typeof windowWidth === 'number' && windowWidth <= 768
  const panelsSwapped = swapLeftAndRightPanelsSetting === true && !isMobileViewport
  const appRailVisible = useAppStore(selectAppRailVisible) && !workspaceWindowMode && !isMobileViewport
  // Zero while the rail auto-hides or on <= 768px mobile where OrchMobileNav owns bottom navigation.
  const rawAppRailWidth = useAppStore(selectAppRailWidth)
  const appRailWidth = workspaceWindowMode || isMobileViewport ? 0 : rawAppRailWidth
  const activePendingCreationId = useAppStoreKey('activePendingCreationId')
  const startupSessionHydrated = useAppStoreKey('startupSessionHydrated')
  const orchWebMode = isOrchWebMode()
  // Booleans only: App owns this hook, and raw active ids would re-render the whole app on every workspace switch.
  const {
    hasActiveWorktree,
    hasTabBar,
    activeTabCanExpand,
    effectiveActiveTabExpanded,
    orchEmptyWorkspaceWithoutLayout
  } = useAppStore(
    useShallow((s) => {
      const chrome = selectActiveTerminalChromeState(s)
      const activeWt = chrome.activeWorktreeId
      const activeTabs = activeWt ? (s.unifiedTabsByWorktree[activeWt] ?? []) : []
      const activeGroups = activeWt ? (s.groupsByWorktree[activeWt] ?? []) : []
      const activeHasLayout = Boolean(
        activeWt &&
          (s.layoutByWorktree[activeWt] ||
            s.activeGroupIdByWorktree[activeWt] ||
            activeGroups.length > 0)
      )
      return {
        hasActiveWorktree: activeWt !== null,
        hasTabBar: chrome.tabCount >= 2,
        activeTabCanExpand: chrome.activeTabCanExpand,
        effectiveActiveTabExpanded: chrome.effectiveActiveTabExpanded,
        orchEmptyWorkspaceWithoutLayout:
          orchWebMode &&
          activeWt !== null &&
          activeTabs.length === 0 &&
          !hasSplitLandingGroup(s, activeWt) &&
          !activeHasLayout
      }
    })
  )
  const backgroundTerminalMountRequested = useSyncExternalStore(
    subscribeBackgroundTerminalWorktreeMountRequests,
    hasRequestedBackgroundTerminalWorktreeMount,
    hasRequestedBackgroundTerminalWorktreeMount
  )

  const leftSidebarStyle = useMemo(
    () =>
      resolveLeftSidebarStyleVariables(
        leftSidebarAppearanceMode
          ? {
              leftSidebarAppearanceMode,
              leftSidebarTintColor,
              leftSidebarTintOpacity
            }
          : null
      ),
    [leftSidebarAppearanceMode, leftSidebarTintColor, leftSidebarTintOpacity]
  )

  // Floating tabs need workbench unsaved-close/quit protection even without an active workspace.
  const floatingWorkspaceHasTabs = useAppStoreKey(
    'unifiedTabsByWorktree',
    (unifiedTabsByWorktree) =>
      (unifiedTabsByWorktree[FLOATING_TERMINAL_WORKTREE_ID]?.length ?? 0) > 0
  )
  const canMountTerminalWorkbenchNow =
    hasActiveWorktree || backgroundTerminalMountRequested || floatingWorkspaceHasTabs
  // Use state so discarded renders cannot leak the mount latch; the OR below covers this render.
  const [hasMountedTerminalWorkbench, setHasMountedTerminalWorkbench] = useState(false)
  if (canMountTerminalWorkbenchNow && !hasMountedTerminalWorkbench) {
    setHasMountedTerminalWorkbench(true)
  }
  // Lazy-mount for tabs, then retain hidden panes through temporary null selection during sleep/shutdown.
  const shouldMountTerminalWorkbench = canMountTerminalWorkbenchNow || hasMountedTerminalWorkbench
  // Creation owns faux chrome throughout; retain the previous workspace without its real chrome.
  const creationLayoutActive = useAppStore(selectWorktreeCreationSurfaceShown)
  const workspaceChromeActive =
    activeView === 'terminal' && hasActiveWorktree && !creationLayoutActive
  // Activity/Space own full pages and hide the workspace sidebar; popped-out windows show a scoped sidebar.
  const showSidebar = showsWorkspaceSidebarForView(activeView)
  const showRightSidebarControls = canShowRightSidebarForView(activeView)
  // The panel physically docked beside the leftmost rail: Left Panel normally, or Right Panel when swapped on desktop.
  const physicalLeftPanelOpen = panelsSwapped
    ? showRightSidebarControls && rightSidebarOpen
    : showSidebar && sidebarOpen
  // Tasks/Landing/Artifacts/Skills keep sidebar-width chrome when a panel is docked on the left; creation suppresses stacked chrome.
  const stackedSidebarOpen =
    !workspaceChromeActive && !creationLayoutActive && physicalLeftPanelOpen
  // Creation retains sidebar chrome; workspaceChromeActive gates the workspace tabs.
  const leftTitlebarChromeLayout = useMemo(
    () =>
      resolveLeftTitlebarChromeLayout({
        workspaceChromeActive,
        stackedSidebarOpen,
        creationLayoutActive,
        sidebarOpen: physicalLeftPanelOpen
      }),
    [workspaceChromeActive, stackedSidebarOpen, creationLayoutActive, physicalLeftPanelOpen]
  )

  // Fit terminals before paint in the width-change frame to avoid transient wrong sizes.
  useLayoutEffect(() => {
    window.dispatchEvent(new CustomEvent(SYNC_FIT_PANES_EVENT))
  }, [sidebarOpen, rightSidebarOpen, appRailWidth, panelsSwapped])

  const titlebarLeftControlsRef = useRef<HTMLDivElement | null>(null)
  const [collapsedSidebarHeaderWidth, setCollapsedSidebarHeaderWidth] = useState(0)
  useLayoutEffect(() => {
    const controls = titlebarLeftControlsRef.current
    if (!controls) {
      return
    }

    const updateWidth = (): void => {
      setCollapsedSidebarHeaderWidth(controls.getBoundingClientRect().width)
    }

    updateWidth()
    const observer = new ResizeObserver(updateWidth)
    observer.observe(controls)
    return () => observer.disconnect()
  }, [
    isFullScreen,
    showTitlebarAppNameSetting,
    showSidebar,
    leftTitlebarChromeLayout.isFloating,
    sidebarOpen,
    appRailWidth
  ])

  const showTitlebarAppName = showTitlebarAppNameSetting !== false
  const effectiveCollapsedSidebarHeaderWidth = Math.max(
    0,
    collapsedSidebarHeaderWidth - appRailWidth
  )
  const showTitlebarExpandButton = workspaceChromeActive && !hasTabBar && effectiveActiveTabExpanded
  const statusBarShown = statusBarVisible && supportsStatusBar

  return useMemo(
    () => ({
      activeView,
      activePendingCreationId,
      activeTabCanExpand,
      appRailVisible,
      appRailWidth,
      botWindowMode,
      // Tab strips start right of the rail, so they only reserve the header's overhang past it.
      collapsedSidebarHeaderWidth: effectiveCollapsedSidebarHeaderWidth,
      creationLayoutActive,
      // Until the session restore picks the active workspace, "none" only means "not yet": no empty-state flash.
      // In Orch Web mode, if activeWorktreeId stays bound with zero tabs and no group layout, still show Landing.
      showLanding:
        activeView === 'terminal' &&
        startupSessionHydrated &&
        (!hasActiveWorktree || orchEmptyWorkspaceWithoutLayout) &&
        !creationLayoutActive &&
        !workspaceWindowMode &&
        !secondarySidebarMode,
      isFullScreen,
      isMobileViewport,
      leftSidebarStyle,
      leftTitlebarChromeLayout,
      panelsSwapped,
      rightSidebarExplorerView,
      rightSidebarOpen,
      rightSidebarTab,
      shouldMountTerminalWorkbench,
      showSidebar,
      // Keep the pending composer in the same viewport as the workspace it hands off to.
      showRightSidebarControls,
      showTitlebarAppName,
      showTitlebarExpandButton,
      // Whether the list shows (the saved state, except collapsed on a rail page).
      sidebarOpen,
      // The user's saved choice and width; rail pages size the titlebar's left segment from them.
      savedSidebarOpen,
      sidebarWidth,
      listHiddenByRailPage,
      stackedSidebarOpen,
      statusBarShown,
      // Retained workbench panes need a separate visibility condition.
      terminalWorkbenchVisible: workspaceChromeActive && !orchEmptyWorkspaceWithoutLayout,
      titlebarLeftControlsRef,
      workspaceChromeActive,
      workspaceWindowMode
    }),
    [
      activePendingCreationId,
      activeTabCanExpand,
      activeView,
      appRailVisible,
      appRailWidth,
      botWindowMode,
      creationLayoutActive,
      effectiveCollapsedSidebarHeaderWidth,
      hasActiveWorktree,
      isFullScreen,
      isMobileViewport,
      leftSidebarStyle,
      leftTitlebarChromeLayout,
      listHiddenByRailPage,
      orchEmptyWorkspaceWithoutLayout,
      panelsSwapped,
      rightSidebarExplorerView,
      rightSidebarOpen,
      rightSidebarTab,
      savedSidebarOpen,
      secondarySidebarMode,
      shouldMountTerminalWorkbench,
      showRightSidebarControls,
      showSidebar,
      showTitlebarAppName,
      showTitlebarExpandButton,
      sidebarOpen,
      sidebarWidth,
      stackedSidebarOpen,
      startupSessionHydrated,
      statusBarShown,
      workspaceChromeActive,
      workspaceWindowMode
    ]
  )
}
