import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { withFallback, getFallbackResult } from '@/web/preload-api/web-fallback-api'
import { RecoverableRenderErrorBoundary } from '@/components/error-boundaries/RecoverableRenderErrorBoundary'
import { LazyChunkLoadError } from '@/app-shell/startup/lazy-with-retry'
import { AppRail } from '@/components/app-rail/AppRail'
import {
  OrchMessageLogRailButton,
  OrchMirrorRailButton
} from '@/components/app-rail/WorkspaceBoardRailButton'
import { selectRailPageHidesWorkspaceList } from '@/components/app-rail/app-rail-layout'
import {
  canShowRightSidebarForView,
  showsFloatingRightSidebarToggle
} from '@/store/slices/right-sidebar/right-sidebar-visibility'
import {
  getSidebarEntries,
  getSwapLeftAndRightPanelsEntry
} from '@/components/settings/appearance/appearance-sidebar-search'
import { matchesSettingsSearch } from '@/components/settings/search/settings-search'
import { AppearanceWindowSidebarSection } from '@/components/settings/appearance/AppearanceWindowSidebarSection'
import { AppShellLeftColumn } from '@/app-shell/chrome/AppShellLeftColumn'
import { AppWorkspaceShell } from '@/app-shell/AppWorkspaceShell'
import { useAppChromeLayout } from '@/app-shell/chrome/use-app-chrome-layout'
import { TabGroupEditorSlot } from '@/components/tab-group/TabGroupEditorSlot'
import * as orchTabActions from '@/web/orch-ui/orch-tab-actions'
import type { GlobalSettings } from '../src/shared/settings/global-settings-types'

let throwInMockBoard = false

vi.mock('@/web/orch-ui/phase2/OrchAssignmentBoardTab', () => ({
  OrchAssignmentBoardTab: () => {
    if (throwInMockBoard) {
      throw new Error('Board render failure')
    }
    return <div data-testid="mock-orch-board-tab">OrchBoard</div>
  }
}))

vi.mock('@/web/orch-ui/phase2/OrchRubricTab', () => ({
  OrchRubricTab: () => <div data-testid="mock-orch-rubric-tab">OrchRubrics</div>
}))

vi.mock('@/components/sidebar/index', () => ({
  default: () => <div data-testid="mock-worktree-sidebar">WorktreeSidebar</div>
}))

vi.mock('@/components/right-sidebar/right-sidebar-preload', () => {
  const RightSidebar = Object.assign(
    () => <div data-testid="mock-right-sidebar">RightSidebar</div>,
    {
      preload: vi.fn(),
      isLoaded: () => true,
      load: () => Promise.resolve(() => <div data-testid="mock-right-sidebar">RightSidebar</div>)
    }
  )
  return { RightSidebar }
})

vi.mock('@/components/terminal/workbench/Terminal', () => ({
  default: () => <div data-testid="mock-terminal-workbench">TerminalWorkbench</div>
}))

vi.mock('@/components/artifacts/ArtifactsPage', () => ({
  default: () => <div data-testid="mock-artifacts-page">ArtifactsPage</div>
}))

vi.mock('@/components/skills/SkillsPage', () => ({
  default: () => <div data-testid="mock-skills-page">SkillsPage</div>
}))

vi.mock('@/app-shell/chrome/TitlebarLeftControls', () => ({
  TitlebarLeftControls: () => <div data-testid="mock-titlebar-left">TitlebarLeftControls</div>
}))

vi.mock('@/app-shell/chrome/TitlebarMainStrip', () => ({
  TitlebarMainStrip: () => <div data-testid="mock-titlebar-main">TitlebarMainStrip</div>
}))

vi.mock('@/web/orch-ui/phase2/OrchNeedsYouBar', () => ({
  OrchNeedsYouBar: () => null
}))

vi.mock('@/web/orch-ui/phase2/OrchMobileNav', () => ({
  OrchMobileNav: () => null
}))

const initialAppState = useAppStore.getState()

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

function ThrowingChild({ shouldThrow, error }: { shouldThrow: boolean; error?: Error }): React.JSX.Element {
  if (shouldThrow) {
    throw error ?? new Error('Tab render explosion')
  }
  return <div data-testid="healthy-child">Healthy content</div>
}

function ShellHarness(): React.JSX.Element {
  const layout = useAppChromeLayout()
  const floatingWorkspace = {
    open: false,
    setOpenWithFocus: vi.fn(),
    showToggleButton: false
  } as unknown as Parameters<typeof AppWorkspaceShell>[0]['floatingWorkspace']
  return (
    <TooltipProvider>
      <AppWorkspaceShell layout={layout} floatingWorkspace={floatingWorkspace} />
    </TooltipProvider>
  )
}

describe('Task 59 (Pass-3 Workbench Stability & Modules 5 & 7 Slice B)', () => {
  const originalConsoleError = console.error
  const originalConsoleWarn = console.warn
  const originalInnerWidth = window.innerWidth

  beforeEach(() => {
    vi.clearAllMocks()
    throwInMockBoard = false
    setOrchWebFlags(true)
    window.sessionStorage.clear()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    console.error = vi.fn()
    console.warn = vi.fn()
  })

  afterEach(() => {
    cleanup()
    useAppStore.setState(initialAppState)
    setOrchWebFlags(false)
    window.sessionStorage.clear()
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalInnerWidth
    })
    console.error = originalConsoleError
    console.warn = originalConsoleWarn
    vi.restoreAllMocks()
  })

  it('hardens web-fallback-api against explicit undefined namespaces and returns {} for get/read/fetch/check methods', async () => {
    const api = withFallback(
      {
        runtimeEnvironments: {
          managedOrcad: undefined,
          portForwards: undefined,
          wslHosts: undefined
        }
      } as Record<string, unknown>,
      []
    ) as unknown as {
      then?: unknown
      runtimeEnvironments: {
        managedOrcad: { getSnapshot: () => Promise<Record<string, unknown>> }
        portForwards: { readConfig: () => Promise<Record<string, unknown>> }
        wslHosts: { checkAvailability: () => Promise<Record<string, unknown>> }
      }
      missingNs: {
        fetchDetails: () => Promise<Record<string, unknown>>
        isReady: () => Promise<boolean>
        listItems: () => Promise<unknown[]>
        getHealthStatus: () => Promise<unknown[]>
      }
    }

    // Promise/thenable safety preserved
    expect(api.then).toBeUndefined()

    // Explicit undefined properties return chained fallback proxies instead of throwing TypeError
    const { ok } = await api.runtimeEnvironments.managedOrcad.getSnapshot()
    expect(ok).toBeUndefined()
    expect(await api.runtimeEnvironments.portForwards.readConfig()).toEqual({})
    expect(await api.runtimeEnvironments.wslHosts.checkAvailability()).toEqual({})
    expect(await api.missingNs.fetchDetails()).toEqual({})

    // Boolean / array / status / zoom fallback rules remain intact
    expect(await api.missingNs.isReady()).toBe(false)
    expect(await api.missingNs.listItems()).toEqual([])
    expect(await api.missingNs.getHealthStatus()).toEqual([])
    expect(getFallbackResult(['ui', 'getZoomLevel'], [])).toBe(0)
  })

  it('recovers stale lazy-chunk errors with debounced reload + explicit Reload button and auto-resets on resetKey change', () => {
    const reloadSpy = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy }
    })

    try {
      const chunkErr = new LazyChunkLoadError(
        new Error('Failed to fetch dynamically imported module'),
        'board'
      )
      const { rerender } = render(
        <RecoverableRenderErrorBoundary boundaryId="tab-slot.t1" surface="editor" resetKey="t1:a">
          <ThrowingChild shouldThrow error={chunkErr} />
        </RecoverableRenderErrorBoundary>
      )

      // One-time debounced reload attempted on stale chunk error
      expect(reloadSpy).toHaveBeenCalledTimes(1)
      const reloadBtn = screen.getByTestId('chunk-reload-page-button')
      expect(reloadBtn.textContent).toContain('Application updated — Reload page')
      fireEvent.click(reloadBtn)
      expect(reloadSpy).toHaveBeenCalledTimes(2)

      // A second stale chunk crash within the debounce window does NOT auto-reload again (no reload loop)
      rerender(
        <RecoverableRenderErrorBoundary boundaryId="tab-slot.t1" surface="editor" resetKey="t2:b">
          <ThrowingChild shouldThrow error={chunkErr} />
        </RecoverableRenderErrorBoundary>
      )
      expect(reloadSpy).toHaveBeenCalledTimes(2)

      // Switching resetKey to a healthy tab immediately recovers the boundary
      rerender(
        <RecoverableRenderErrorBoundary boundaryId="tab-slot.t1" surface="editor" resetKey="t3:c">
          <ThrowingChild shouldThrow={false} />
        </RecoverableRenderErrorBoundary>
      )
      expect(screen.getByTestId('healthy-child')).toBeTruthy()
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation
      })
    }
  })

  it('isolates a crashing center tab inside TabGroupEditorSlot and recovers immediately when switching tabs', async () => {
    throwInMockBoard = true
    const { rerender } = render(
      <div>
        <div data-testid="sibling-tab-strip">TabStripStillAlive</div>
        <TabGroupEditorSlot
          worktreeId="wt-1"
          activeFileId="orch-view::board"
          activeViewStateId="tab-board"
          isVisible
          isFocused
          markdownAnnotationsEnabled={false}
          attachEditorFileDropOwner={() => {}}
        />
      </div>
    )

    // Crashing Board tab is contained by its own per-tab boundary; sibling tab strip survives
    expect(screen.getByTestId('sibling-tab-strip')).toBeTruthy()
    const alert = await screen.findByRole('alert')
    expect(alert.querySelector('[data-chunk-recovery="tab-slot.tab-board"]')).toBeTruthy()

    // Switching to another tab (Rubrics) immediately resets and renders cleanly
    throwInMockBoard = false
    rerender(
      <div>
        <div data-testid="sibling-tab-strip">TabStripStillAlive</div>
        <TabGroupEditorSlot
          worktreeId="wt-1"
          activeFileId="orch-view::rubrics"
          activeViewStateId="tab-rubrics"
          isVisible
          isFocused
          markdownAnnotationsEnabled={false}
          attachEditorFileDropOwner={() => {}}
        />
      </div>
    )
    expect(await screen.findByTestId('mock-orch-rubric-tab')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('adds Mirror and Message Log to AppRail, removes Reveal current, and splits Orch Guide & Settings into direct rail buttons', () => {
    const openTabSpy = vi
      .spyOn(orchTabActions, 'openOrchCenterViewTab')
      .mockImplementation(() => null)
    const focusedSpy = vi
      .spyOn(orchTabActions, 'getFocusedOrchCenterViewKind')
      .mockReturnValue('mirror')
    const onboardingSpy = vi.fn()
    window.addEventListener('orch:open-onboarding', onboardingSpy)

    useAppStore.setState({
      activeView: 'terminal',
      sidebarBody: 'workspaces',
      sidebarOpen: true,
      settings: {
        ...initialAppState.settings,
        experimentalAppRail: true,
        skillsPageAvailable: true,
        showSkillsButton: true,
        showArtifactsButton: true
      } as GlobalSettings
    })

    render(
      <TooltipProvider>
        <AppRail listVisible />
      </TooltipProvider>
    )

    // Reveal current and combined account menu are gone in Orch Web mode
    expect(document.querySelector('[data-app-rail-item="revealCurrent"]')).toBeNull()
    expect(document.querySelector('[data-app-rail-item="account"]')).toBeNull()

    // Dedicated Mirror and Message Log rail buttons exist, highlight accurately, and open center views
    const mirrorBtn = document.querySelector<HTMLButtonElement>('[data-app-rail-item="orchMirror"]')
    const logBtn = document.querySelector<HTMLButtonElement>('[data-app-rail-item="orchLog"]')
    expect(mirrorBtn).toBeTruthy()
    expect(logBtn).toBeTruthy()
    expect(mirrorBtn?.getAttribute('aria-current')).toBe('page')
    expect(logBtn?.getAttribute('aria-current')).toBeNull()

    fireEvent.click(mirrorBtn!)
    expect(openTabSpy).toHaveBeenCalledWith('mirror')
    fireEvent.click(logBtn!)
    expect(openTabSpy).toHaveBeenCalledWith('log')

    // Separate direct Orch Guide and Settings rail buttons
    const guideBtn = screen.getByRole('button', { name: 'Orch Guide' })
    const settingsBtn = screen.getByRole('button', { name: 'Settings' })
    expect(guideBtn.getAttribute('data-app-rail-item')).toBe('orchGuide')
    expect(settingsBtn.getAttribute('data-app-rail-item')).toBe('orchSettings')

    fireEvent.click(guideBtn)
    expect(onboardingSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(settingsBtn)
    expect(useAppStore.getState().activeView).toBe('settings')
    expect(settingsBtn.getAttribute('aria-current')).toBe('page')

    // Verify standalone Mirror/Log rail buttons reflect 'log' active state cleanly
    cleanup()
    focusedSpy.mockReturnValue('log')
    useAppStore.setState({ activeView: 'terminal' })
    render(
      <TooltipProvider>
        <OrchMirrorRailButton tabStop />
        <OrchMessageLogRailButton tabStop={false} />
      </TooltipProvider>
    )
    expect(screen.getByRole('button', { name: 'Mirror' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('button', { name: 'Message Log' }).getAttribute('aria-current')).toBe('page')

    window.removeEventListener('orch:open-onboarding', onboardingSpy)
  })

  it('allows Artifacts and Skills to coexist with both Left Panel and Right Panel', async () => {
    const railOnState = {
      settings: { experimentalAppRail: true, appRailAutoHide: false },
      appRailIntroStage: null
    }

    // Left Panel stays visible on Artifacts & Skills, while other rail pages still hide it
    expect(selectRailPageHidesWorkspaceList({ ...railOnState, activeView: 'artifacts' })).toBe(false)
    expect(selectRailPageHidesWorkspaceList({ ...railOnState, activeView: 'skills' })).toBe(false)
    expect(selectRailPageHidesWorkspaceList({ ...railOnState, activeView: 'tasks' })).toBe(true)
    expect(selectRailPageHidesWorkspaceList({ ...railOnState, activeView: 'automations' })).toBe(true)

    // Right Panel is supported on Artifacts & Skills, while Settings still suppresses it
    expect(canShowRightSidebarForView('artifacts')).toBe(true)
    expect(canShowRightSidebarForView('skills')).toBe(true)
    expect(canShowRightSidebarForView('terminal')).toBe(true)
    expect(canShowRightSidebarForView('settings')).toBe(false)

    // Floating Right Sidebar toggle supports Artifacts/Skills when no TitlebarMainStrip is mounted,
    // and suppresses duplication when TitlebarMainStrip is already mounted
    expect(
      showsFloatingRightSidebarToggle({
        activeView: 'artifacts',
        workspaceChromeActive: false,
        creationLayoutActive: false,
        rightSidebarOpen: false
      })
    ).toBe(true)
    expect(
      showsFloatingRightSidebarToggle({
        activeView: 'skills',
        workspaceChromeActive: false,
        creationLayoutActive: false,
        rightSidebarOpen: false,
        stackedSidebarOpen: true
      })
    ).toBe(false)

    // Mount AppWorkspaceShell on Artifacts with both sidebars open -> all three coexist simultaneously
    useAppStore.setState({
      activeView: 'artifacts',
      sidebarOpen: true,
      rightSidebarOpen: true,
      activeWorktreeId: 'wt-1',
      settings: {
        ...initialAppState.settings,
        experimentalAppRail: true,
        skillsPageAvailable: true,
        swapLeftAndRightPanels: false
      } as GlobalSettings
    })

    const { rerender } = render(<ShellHarness />)
    expect(screen.getByTestId('mock-worktree-sidebar')).toBeTruthy()
    expect(await screen.findByTestId('mock-artifacts-page')).toBeTruthy()
    expect(screen.getByTestId('mock-right-sidebar')).toBeTruthy()

    // Switch to Skills -> both Left Panel and Right Panel remain visible alongside SkillsPage
    act(() => {
      useAppStore.setState({ activeView: 'skills' })
    })
    rerender(<ShellHarness />)
    expect(screen.getByTestId('mock-worktree-sidebar')).toBeTruthy()
    expect(await screen.findByTestId('mock-skills-page')).toBeTruthy()
    expect(screen.getByTestId('mock-right-sidebar')).toBeTruthy()
  })

  it('registers Swap Left and Right Panels in Settings Appearance search and toggles swapLeftAndRightPanels', () => {
    const entry = getSwapLeftAndRightPanelsEntry()
    expect(entry.title).toBe('Swap Left and Right Panels')
    expect(getSidebarEntries().some((item) => item.title === entry.title)).toBe(true)
    expect(matchesSettingsSearch('swap', [entry])).toBe(true)
    expect(matchesSettingsSearch('互换', [entry])).toBe(true)

    const updateSettings = vi.fn()
    useAppStore.setState({ settingsSearchQuery: '' })
    render(
      <TooltipProvider>
        <AppearanceWindowSidebarSection
          settings={{ ...(initialAppState.settings as GlobalSettings), swapLeftAndRightPanels: false }}
          updateSettings={updateSettings}
        />
      </TooltipProvider>
    )

    const toggle = screen.getByRole('switch', { name: 'Swap Left and Right Panels' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    expect(updateSettings).toHaveBeenCalledWith({ swapLeftAndRightPanels: true })
  })

  it('swaps Left Panel and Right Panel around the center workspace card on desktop while keeping AppRail far left, and ignores swap on mobile', () => {
    useAppStore.setState({
      activeView: 'terminal',
      sidebarOpen: true,
      rightSidebarOpen: true,
      activeWorktreeId: 'wt-1',
      settings: {
        ...initialAppState.settings,
        experimentalAppRail: true,
        swapLeftAndRightPanels: true
      } as GlobalSettings
    })

    const { container } = render(<ShellHarness />)

    const frame = container.querySelector('[data-shell-card]')
    expect(frame?.getAttribute('data-panels-swapped')).toBe('true')

    const rail = container.querySelector('[role="toolbar"][aria-label="App tools"]')!
    const rightSidebar = screen.getByTestId('mock-right-sidebar')
    const centerSlot = container.querySelector('[data-shell-card-slot]')!
    const worktreeSidebar = screen.getByTestId('mock-worktree-sidebar')

    // DOM order: AppRail -> RightSidebar (left of center) -> Center Workspace Card -> WorktreeSidebar (right of center)
    expect(Boolean(rail.compareDocumentPosition(rightSidebar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(rightSidebar.compareDocumentPosition(centerSlot) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(centerSlot.compareDocumentPosition(worktreeSidebar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(container.querySelector('[data-swapped-left-panel="right-sidebar"]')).toBeTruthy()
    expect(container.querySelector('[data-swapped-right-panel="worktree-sidebar"]')).toBeTruthy()

    // Mobile viewport (<= 768px): never swaps panels
    cleanup()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    const mobileRender = render(<ShellHarness />)
    expect(mobileRender.container.querySelector('[data-shell-card]')?.getAttribute('data-panels-swapped')).toBeNull()
  })

  it('renders AppShellLeftColumn cleanly with swappedPanel when panelsSwapped is true', () => {
    render(
      <AppShellLeftColumn
        layout={{
          appRailVisible: true,
          showSidebar: true,
          sidebarOpen: true,
          showRightSidebarControls: true,
          rightSidebarOpen: true,
          panelsSwapped: true,
          listHiddenByRailPage: false,
          leftTitlebarChromeLayout: { shouldMount: true, isFloating: false },
          leftSidebarStyle: undefined
        }}
        titlebarLeftControls={<div data-testid="hdr">hdr</div>}
        rail={<div data-testid="rail">rail</div>}
        list={<div data-testid="list">list</div>}
        swappedPanel={<div data-testid="swapped-right">swapped-right</div>}
      />
    )
    expect(screen.getByTestId('hdr')).toBeTruthy()
    expect(screen.getByTestId('rail')).toBeTruthy()
    expect(screen.getByTestId('swapped-right')).toBeTruthy()
    expect(screen.queryByTestId('list')).toBeNull()
  })
})
