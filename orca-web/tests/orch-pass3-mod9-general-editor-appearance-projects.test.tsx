import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import {
  createUpdaterApi,
  getLastOrchUpdateCheck,
  resetOrchUpdaterStateForTests
} from '@/web/preload-api/app/web-updater-api'
import { GeneralUpdateSettingsSection } from '@/components/settings/updates/GeneralUpdateSettingsSection'
import { GeneralPane } from '@/components/settings/general/GeneralPane'
import { GeneralConfirmationsSection } from '@/components/settings/general/GeneralConfirmationsSection'
import { GeneralSearchResults } from '@/components/settings/general/GeneralSearchResults'
import { GeneralEditorSettingsSection } from '@/components/settings/editor/GeneralEditorSettingsSection'
import { getGeneralEditorSearchDescriptors } from '@/components/settings/editor/general-editor-search'
import { applyUIZoom, getStoredWebUIZoomLevel, syncZoomCSSVar } from '@/app-shell/chrome/ui-zoom'
import { UIZoomControl } from '@/components/settings/appearance/UIZoomControl'
import { AppearanceZoomSetting } from '@/components/settings/appearance/AppearanceZoomSetting'
import { AppearanceWindowSidebarSection } from '@/components/settings/appearance/AppearanceWindowSidebarSection'
import { AppearanceSidebarAdvancedSettings } from '@/components/settings/appearance/AppearanceSidebarAdvancedSettings'
import { StatusBarUsageFormatSetting } from '@/components/settings/appearance/StatusBarUsageFormatSetting'
import { AutoSaveDelaySetting } from '@/components/settings/editor/AutoSaveDelaySetting'
import { getStatusBarToggles } from '@/components/settings/appearance/appearance-status-bar-search'
import { buildSettingsNavigationMetadata } from '@/components/settings/navigation/build-settings-navigation-metadata'
import { PROJECT_SETTINGS_SECTION_ID } from '@/components/settings/navigation/settings-navigation-types'
import { SettingsSidebar } from '@/components/settings/navigation/SettingsSidebar'
import { ActiveSettingsSectionProvider } from '@/components/settings/section-layout/SettingsSection'
import { renderProjectSettingsSections } from '@/components/settings/page/settings-project-section-renderer'
import { classifyInputSourceId } from '@/lib/keyboard-layout/input-source-id'
import { createOptionAsAltProbe } from '@/lib/keyboard-layout/option-as-alt-probe'
import { createOrchPreloadApi } from '@/web/orch-preload-api'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import * as orchTabActions from '@/web/orch-ui/orch-tab-actions'
import type { GlobalSettings } from '../src/shared/settings/global-settings-types'
import type { UpdateStatus } from '../src/shared/updater/update-status-types'

const initialAppState = useAppStore.getState()

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

function jsonResp(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('Task 69 (Pass-3 Module 9 Frontend Slice B — General, Editor, Appearance/Zoom, Nav Pruning & Projects)', () => {
  const originalFetch = globalThis.fetch
  const originalApi = (window as unknown as { api?: unknown }).api
  const originalConfirm = window.confirm

  beforeEach(() => {
    vi.clearAllMocks()
    setOrchWebFlags(true)
    resetOrchUpdaterStateForTests()
    window.localStorage.clear()
    document.documentElement.style.zoom = ''
    delete document.documentElement.dataset.uiZoomPercent
    window.history.replaceState(null, '', '/proxy/8770/')
    useAppStore.setState({
      settingsSearchQuery: '',
      updateStatus: { state: 'idle' } as UpdateStatus
    })
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    ;(window as unknown as { api?: unknown }).api = originalApi
    window.confirm = originalConfirm
    window.localStorage.clear()
    document.documentElement.style.zoom = ''
    delete document.documentElement.dataset.uiZoomPercent
    useAppStore.setState(initialAppState)
    setOrchWebFlags(false)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('keeps updater error-free for busy/non-main/offline checks, auto-checks on mount, and persists Auto-update toggle', async () => {
    const postBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    let postUpdateCheckShouldFail = false

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return jsonResp({
          ok: true,
          active_project_id: 'demo',
          projects: [
            {
              id: 'demo',
              name: 'Demo',
              workspace: '/tmp/demo',
              is_git: true,
              branch: 'v2-dev',
              paused: true,
              has_orch_run: true,
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      if (url.includes('/api/state')) {
        return jsonResp({
          version: 2,
          paused: true,
          settings: { auto_update: false },
          update: { version: '2.0.0', commit: 'abc1234' },
          agents: {}
        })
      }
      if (url.includes('/api/update-check') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        postBodies.push({ url, body })
        if (postUpdateCheckShouldFail) {
          return jsonResp({ ok: false, error: 'unsupported' }, 404)
        }
        return jsonResp({
          ok: true,
          checked: true,
          version: '2.0.0',
          current: 'abc1234',
          branch: 'v2-dev',
          on_main: false,
          auto_update: Boolean(body.enabled)
        })
      }
      if (url.includes('/api/update-check')) {
        return jsonResp({
          ok: true,
          checked: false,
          version: '2.0.0',
          current: 'abc1234',
          branch: 'v2-dev',
          on_main: false,
          auto_update: false,
          reason: 'Run is busy; check again later.'
        })
      }
      if (url.includes('/api/command')) {
        postBodies.push({ url, body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown> })
        return jsonResp({ ok: true })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('demo')

    const statuses: UpdateStatus[] = []
    const updaterApi = createUpdaterApi()
    updaterApi.onStatus((s) => statuses.push(s))
    ;(window as unknown as { api?: unknown }).api = { updater: updaterApi }

    // 1. Direct check on busy/v2-dev emits 'not-available', NEVER 'error'
    await updaterApi.check()
    expect(statuses.some((s) => s.state === 'error')).toBe(false)
    expect(statuses.at(-1)?.state).toBe('not-available')
    expect(getLastOrchUpdateCheck()?.branch).toBe('v2-dev')

    // 2. Auto-check on mount displays v2-dev@abc1234 immediately without error, and switch persists via POST /api/update-check
    resetOrchUpdaterStateForTests()
    const freshApi = createUpdaterApi()
    ;(window as unknown as { api?: unknown }).api = { updater: freshApi }

    render(<GeneralUpdateSettingsSection />)
    await screen.findByText('v2-dev@abc1234')
    const toggle = screen.getByRole('switch', { name: /Auto-update Orch from origin\/main/i })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(postBodies).toContainEqual(
        expect.objectContaining({
          body: { action: 'set_auto_update', enabled: true }
        })
      )
    })
    expect(screen.getByTestId('orch-auto-update-feedback').textContent).toContain('v2-dev')

    // 3. Fallback to ConfigureRun when POST /api/update-check is unavailable
    postUpdateCheckShouldFail = true
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(postBodies).toContainEqual(
        expect.objectContaining({
          body: expect.objectContaining({ type: 'ConfigureRun', auto_update: false })
        })
      )
    })
  })

  it('deduplicates GeneralPane (links to Agents instead of duplicating compaction form), trims confirmations, and filters search subpages', () => {
    const onOpenSection = vi.fn()
    const baseSettings = {
      ...(initialAppState.settings as GlobalSettings),
      confirmClosePinnedTab: true,
      editorPreviewTabsEnabled: true
    }

    ;(window as unknown as { api?: unknown }).api = {
      ...(originalApi as Record<string, unknown> | undefined),
      updater: { check: vi.fn(async () => {}) },
      settings: {}
    }

    render(
      <TooltipProvider>
        <GeneralPane
          settings={baseSettings}
          updateSettings={vi.fn()}
          fontSuggestions={[]}
          onSelectSubPage={vi.fn()}
          nestedSections={[]}
          onOpenSection={onOpenSection}
        />
      </TooltipProvider>
    )

    // Links to Agents instead of duplicating OrchContextCompactionCard inputs
    expect(screen.queryByLabelText(/Auto-compact context threshold/i)).toBeNull()
    const agentsLink = screen.getByText('Context, Auto-Compact & Idle Lifecycle')
    fireEvent.click(agentsLink)
    expect(onOpenSection).toHaveBeenCalledWith('agents')

    // Confirmations keeps ONLY confirmClosePinnedTab in Orch Web mode
    cleanup()
    const updateSettings = vi.fn()
    render(<GeneralConfirmationsSection settings={baseSettings} updateSettings={updateSettings} />)
    const switches = screen.getAllByRole('switch')
    expect(switches).toHaveLength(1)

    // GeneralSearchResults excludes hidden desktop workspace subpages (folder, worktrees, open-in)
    cleanup()
    render(<GeneralSearchResults query="worktree" onSelect={vi.fn()} />)
    expect(screen.queryByText(/Worktrees/i)).toBeNull()
  })

  it('audits Editor settings in Orch Web mode: hides Format on save, Inline Git blame, and Markdown review notes while keeping wired Monaco controls', () => {
    const baseSettings = {
      ...(initialAppState.settings as GlobalSettings),
      editorWordWrap: true,
      editorMinimapEnabled: false,
      editorInlineBlame: false,
      markdownReviewToolsEnabled: true
    }

    render(
      <TooltipProvider>
        <GeneralEditorSettingsSection
          settings={baseSettings}
          updateSettings={vi.fn()}
          fontSuggestions={[]}
        />
      </TooltipProvider>
    )

    // Unwired desktop controls are hidden
    expect(screen.queryByText('Format on save')).toBeNull()
    expect(screen.queryByText('Inline Git blame')).toBeNull()
    expect(screen.queryByText('Markdown review notes')).toBeNull()

    // Wired Monaco / Diff / Markdown controls remain visible
    expect(screen.getByText('Minimap')).toBeTruthy()
    expect(screen.getByText('Wrap lines in the editor')).toBeTruthy()
    expect(screen.getByText('Default Markdown view')).toBeTruthy()
    expect(screen.getByText('Rich Markdown spellcheck')).toBeTruthy()

    // Search descriptors omit hidden controls in Orch Web mode
    const descriptorTitles = getGeneralEditorSearchDescriptors().map((d) => d.entry.title)
    expect(descriptorTitles).not.toContain('Format on save')
    expect(descriptorTitles).not.toContain('Inline Git blame')
    expect(descriptorTitles).not.toContain('Markdown review notes')
    expect(descriptorTitles).toContain('Minimap')
  })

  it('applies real browser UI zoom in Web mode and prunes dead desktop Appearance / Status Bar controls', () => {
    let memZoom = 0
    ;(window as unknown as { api?: unknown }).api = {
      ui: {
        getZoomLevel: () => memZoom,
        setZoomLevel: (l: number) => {
          memZoom = l
        },
        set: vi.fn()
      }
    }

    // AppearanceZoomSetting is now visible in Orch Web mode
    render(
      <TooltipProvider>
        <AppearanceZoomSetting forceVisible />
      </TooltipProvider>
    )
    expect(screen.getByText('UI zoom')).toBeTruthy()

    // Clicking Zoom in scales documentElement.style.zoom and persists to localStorage
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(document.documentElement.dataset.uiZoomPercent).toBe('110')
    expect(document.documentElement.style.zoom).toBe('110%')
    expect(getStoredWebUIZoomLevel()).toBe(0.5)

    // Startup restore via syncZoomCSSVar re-applies stored zoom
    document.documentElement.style.zoom = ''
    delete document.documentElement.dataset.uiZoomPercent
    syncZoomCSSVar()
    expect(document.documentElement.dataset.uiZoomPercent).toBe('110')
    expect(document.documentElement.style.zoom).toBe('110%')

    // Reset restores 100%
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(document.documentElement.dataset.uiZoomPercent).toBe('100')
    expect(document.documentElement.style.zoom).toBe('')
    applyUIZoom(0)

    // AppearanceWindowSidebarSection hides SidebarSectionsSetting and AppearanceSidebarAdvancedSettings returns null
    cleanup()
    const baseSettings = {
      ...(initialAppState.settings as GlobalSettings),
      swapLeftAndRightPanels: false
    }
    render(
      <TooltipProvider>
        <AppearanceWindowSidebarSection settings={baseSettings} updateSettings={vi.fn()} />
        <AppearanceSidebarAdvancedSettings settings={baseSettings} updateSettings={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('switch', { name: 'Swap Left and Right Panels' })).toBeTruthy()
    expect(screen.queryByText('Sidebar sections')).toBeNull()
    expect(screen.queryByText('Show Tasks button')).toBeNull()
    expect(screen.queryByText('Show Automations button')).toBeNull()
    expect(screen.queryByText('Show Orca Mobile button')).toBeNull()

    // Status bar toggles contain ONLY Orch-backed items
    const statusToggleIds = getStatusBarToggles().map((t) => t.id)
    expect(statusToggleIds).toEqual(['claude', 'codex', 'opencode-go', 'antigravity', 'resource-usage'])
    expect(statusToggleIds).not.toContain('ssh')
    expect(statusToggleIds).not.toContain('ports')
    expect(statusToggleIds).not.toContain('git-blame')
    expect(statusToggleIds).not.toContain('grok')
  })

  it('prunes unbacked Settings navigation sections and replaces desktop accounts search entries with Orch keywords', () => {
    const sections = buildSettingsNavigationMetadata({
      isMac: false,
      isWindows: false,
      isWebClient: true,
      repos: [],
      mcpServersAvailable: true
    })
    const ids = sections.map((s) => s.id)
    for (const removed of [
      'orchestration',
      'integrations',
      'mcp-servers',
      'session-history',
      'experimental',
      'stats',
      'usage',
      'commit-message-ai',
      'plugins',
      'automations',
      'mobile'
    ]) {
      expect(ids).not.toContain(removed)
    }

    const accounts = sections.find((s) => s.id === 'accounts')!
    expect(accounts).toBeTruthy()
    const accountCorpus = accounts.searchEntries
      .flatMap((e) => [e.title, e.description ?? '', ...(e.keywords ?? [])])
      .join(' ')
    expect(accountCorpus).toContain('CLI harnesses')
    expect(accountCorpus).toContain('BASE_URL')
    expect(accountCorpus).toContain('Auxiliary Naming Model')
    expect(accountCorpus).toContain('backup failover')
    expect(accountCorpus).not.toMatch(/Grok|Copilot|Mistral|ZCode/i)
  })

  it('renders unified Projects & Workspaces settings with Add, Switch, and confirmed non-destructive Remove', async () => {
    const postActions: Array<Record<string, unknown>> = []
    let projects = [
      {
        id: 'proj-a',
        name: 'Alpha Repo',
        workspace: '/work/alpha',
        is_git: true,
        branch: 'main',
        paused: false,
        has_orch_run: true,
        mode: 'local',
        roster: [
          { id: 'manager', role: 'manager', display: 'Manager', group: 'manager', order_key: [0, 0, 'manager'], tier: 'deep', status: 'idle', model: 'claude', backend: 'claude', effort: '', paired_with: '', unread: 0 },
          { id: 'worker-1', role: 'worker', display: 'worker-1', group: 'workers', order_key: [1, 0, 'worker-1'], tier: 'fast', status: 'idle', model: 'codex', backend: 'codex', effort: '', paired_with: '', unread: 0 }
        ]
      },
      {
        id: 'proj-b',
        name: 'Beta Repo',
        workspace: '/work/beta',
        is_git: false,
        branch: '',
        paused: true,
        has_orch_run: false,
        mode: 'workspace_only',
        roster: []
      }
    ]
    let activeId = 'proj-a'

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        postActions.push(body)
        if (body.action === 'switch') {
          activeId = String(body.project_id)
        } else if (body.action === 'remove') {
          projects = projects.filter((p) => p.id !== body.project_id)
        }
        return jsonResp({ ok: true, active_project_id: activeId, projects })
      }
      if (url.includes('/api/hub/workspaces')) {
        return jsonResp({ ok: true, active_project_id: activeId, projects })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    const addModalSpy = vi.spyOn(orchTabActions, 'requestOpenOrchAddProjectModal').mockImplementation(() => {})
    const confirmSpy = vi.fn(() => true)
    window.confirm = confirmSpy

    const fakeContext = {
      actions: { scrollToSection: vi.fn() }
    } as unknown as Parameters<typeof renderProjectSettingsSections>[0]

    render(
      <ActiveSettingsSectionProvider value={PROJECT_SETTINGS_SECTION_ID}>
        {renderProjectSettingsSections(fakeContext)}
      </ActiveSettingsSectionProvider>
    )

    // Header + Add Project button invokes OrchAddProjectModal
    fireEvent.click(screen.getByTestId('orch-settings-add-project'))
    expect(addModalSpy).toHaveBeenCalledTimes(1)

    // Row A: Current, Active, git branch, 2 agents, Selected (disabled)
    const rowA = screen.getByTestId('orch-settings-project-row-proj-a')
    expect(rowA.textContent).toContain('Alpha Repo')
    expect(rowA.textContent).toContain('/work/alpha')
    expect(rowA.textContent).toContain('Current')
    expect(rowA.textContent).toContain('Active')
    expect(rowA.textContent).toContain('main')
    expect(rowA.textContent).toContain('2 agents')
    const switchA = screen.getByTestId('orch-settings-project-switch-proj-a') as HTMLButtonElement
    expect(switchA.disabled).toBe(true)
    expect(switchA.textContent).toContain('Selected')

    // Row B: Paused, 0 agents, Switch enabled -> calls switchOrchHubProject
    const rowB = screen.getByTestId('orch-settings-project-row-proj-b')
    expect(rowB.textContent).toContain('Beta Repo')
    expect(rowB.textContent).toContain('Paused')
    expect(rowB.textContent).toContain('0 agents')
    fireEvent.click(screen.getByTestId('orch-settings-project-switch-proj-b'))
    await waitFor(() => {
      expect(postActions).toContainEqual({ action: 'switch', project_id: 'proj-b' })
    })

    // Remove confirms non-destructive detach and calls removeOrchHubProject
    fireEvent.click(within(rowB).getByTestId('orch-settings-project-remove-proj-b'))
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith(expect.stringMatching(/without deleting/i))
      expect(postActions).toContainEqual({ action: 'remove', project_id: 'proj-b' })
    })
  })

  it('keeps Settings -> Projects rendered (never blank) for repo-<id> sections and makes Projects sidebar header selectable', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return jsonResp({
          ok: true,
          active_project_id: 'toy_repo',
          projects: [
            {
              id: 'toy_repo',
              name: 'toy_repo',
              workspace: '/tmp/toy_repo',
              is_git: true,
              branch: 'main',
              paused: false,
              has_orch_run: true,
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    // 1. Clicking repo-toy_repo renders HubSettings with toy_repo highlighted (never blank)
    const fakeContext = {
      model: { activeSectionId: 'repo-toy_repo', settingsProjectList: [] },
      actions: { scrollToSection: vi.fn() }
    } as unknown as Parameters<typeof renderProjectSettingsSections>[0]

    render(
      <ActiveSettingsSectionProvider value="repo-toy_repo">
        {renderProjectSettingsSections(fakeContext)}
      </ActiveSettingsSectionProvider>
    )
    expect(screen.getByTestId('orch-settings-projects-list')).toBeTruthy()
    const row = screen.getByTestId('orch-settings-project-row-toy_repo')
    expect(row.getAttribute('data-focused-project')).toBe('true')

    // 2. SettingsSidebar renders a clickable Projects header targeting PROJECT_SETTINGS_SECTION_ID
    cleanup()
    const onSelectSection = vi.fn()
    render(
      <TooltipProvider>
        <SettingsSidebar
          activeSectionId="general"
          settings={initialAppState.settings as GlobalSettings}
          pageGroups={[]}
          pageRows={[]}
          repoSections={[]}
          projectTree={[]}
          searchCandidates={[]}
          onBack={vi.fn()}
          onSelectSection={onSelectSection}
          onOpenSearchResult={vi.fn()}
        />
      </TooltipProvider>
    )
    fireEvent.click(screen.getByTestId('orch-settings-nav-projects'))
    expect(onSelectSection).toHaveBeenCalledWith(PROJECT_SETTINGS_SECTION_ID)
  })

  it('prevents keyboard-layout probe pageerrors in Orch preload API and eliminates Orca brand leaks in Editor/Appearance copy', async () => {
    // 1. Preload API returns null for keyboard layout queries and classifyInputSourceId guards non-strings
    const preloadApi = createOrchPreloadApi()
    expect(await preloadApi.app?.getKeyboardInputSourceId()).toBeNull()
    expect(await preloadApi.app?.getKeyboardLayoutSnapshot()).toBeNull()
    expect(classifyInputSourceId({} as unknown as string)).toBe('unknown')
    expect(classifyInputSourceId(null)).toBe('unknown')
    expect(classifyInputSourceId('com.apple.keylayout.US')).toBe('meta')

    ;(window as unknown as { api?: unknown }).api = preloadApi
    const probe = createOptionAsAltProbe(window)
    await expect(probe.refresh()).resolves.toBeUndefined()
    probe.dispose()

    // 2. AutoSaveDelaySetting & StatusBarUsageFormatSetting have zero \bOrca\b branding leaks
    const baseSettings = {
      ...(initialAppState.settings as GlobalSettings),
      editorAutoSaveDelayMs: 1000
    }
    const { container } = render(
      <TooltipProvider>
        <AutoSaveDelaySetting settings={baseSettings} updateSettings={vi.fn()} />
        <StatusBarUsageFormatSetting
          format={{ template: '' }}
          onChange={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(container.textContent).toContain('Orch')
    expect(container.textContent).not.toMatch(/\bOrca\b/)
  })
})
