import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConfirmationDialogContext } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { NativeChatComposerWorkspace } from '@/components/native-chat/composer/controls/NativeChatComposerWorkspace'
import Landing from '@/components/onboarding/landing/Landing'
import TabGroupPanel from '@/components/tab-group/TabGroupPanel'
import { captureWorkspaceEmptiedReaction } from '@/lib/workspace/tabs/close/workspace-emptied-reaction'
import { createWorkspaceTabCloseCommands } from '@/lib/workspace/tabs/close/workspace-tab-close-commands'
import { useRunningTerminalCloseConfirmStore } from '@/store/slices/tabs/closing/running-terminal-close-confirm'
import { useAppChromeLayout } from '@/app-shell/chrome/use-app-chrome-layout'
import { OrchWorkspaceCoordinator } from '@/web/orch-ui/OrchWorkspaceCoordinator'
import { OPEN_ORCH_PROJECT_SETUP_EVENT } from '@/web/orch-ui/OrchProjectSetupCard'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState,
  worktreeIdForOrchProject
} from '@/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { useAppStore } from '@/store'
import { i18n } from '@/i18n/i18n'

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function setOrchWebFlags(enabled: boolean): void {
  if (enabled) {
    ;(globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = true
  } else {
    delete (globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
    delete (window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
    delete (window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__
  }
}

function makeProject(
  id: string,
  options?: { isGit?: boolean; branch?: string; withManager?: boolean; hasRun?: boolean; rosterEmpty?: boolean }
) {
  const roster = options?.rosterEmpty
    ? []
    : [
        ...(options?.withManager !== false
          ? [
              {
                id: 'manager',
                display: 'Manager',
                role: 'manager',
                group: 'manager',
                order_key: [0, 0, 'manager'],
                tier: 'deep',
                status: 'idle',
                model: 'claude.anthropic.claude-opus-4-6',
                backend: 'claude',
                effort: 'high',
                paired_with: '',
                unread: 0
              }
            ]
          : []),
        {
          id: 'worker-1',
          display: 'worker-1',
          role: 'worker',
          group: 'workers',
          order_key: [1, 0, 'worker-1'],
          tier: 'fast',
          status: 'idle',
          model: 'codex.ali.gpt-5.4',
          backend: 'codex',
          effort: 'high',
          paired_with: '',
          unread: 0
        }
      ]
  return {
    id,
    name: id,
    workspace: `/tmp/${id}`,
    run_id: options?.hasRun === false ? '' : '20261227-060000',
    run_dir: options?.hasRun === false ? '' : `/tmp/${id}/.orch/runs/${id}/20261227-060000`,
    is_git: options?.isGit !== false,
    branch: options?.branch ?? 'v2-dev',
    paused: false,
    has_orch_run: options?.hasRun !== false,
    mode: 'local',
    roster
  }
}

describe('Pass-3 Module 8 — Composer Git Branch Removal, Deduplicated Empty State, No Refresh Setup Popup & Workspace Binding Stability', () => {
  const originalFetch = globalThis.fetch

  beforeEach(async () => {
    setOrchWebFlags(true)
    await i18n.changeLanguage('en')
    window.history.replaceState({}, '', '/proxy/8766/')
  })

  afterEach(async () => {
    cleanup()
    globalThis.fetch = originalFetch
    await i18n.changeLanguage('en')
    setOrchWebFlags(false)
    vi.restoreAllMocks()
  })

  it('#4 completely hides the Git branch display below the chat composer in Orch Web mode', async () => {
    const pid = 'mod8-git-proj'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: pid,
          projects: [makeProject(pid, { isGit: true, branch: 'main' })]
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()

    const { container } = render(
      <TooltipProvider>
        <NativeChatComposerWorkspace terminalTabId="tab-1" />
      </TooltipProvider>
    )

    expect(container.firstChild).toBeNull()
    expect(container.querySelector('[data-orch-readonly-branch="true"]')).toBeNull()
    expect(container.textContent).toBe('')
  })

  it('#5 renders strictly 2 primary buttons and 4 non-overlapping quick entries in Landing and root empty TabGroupPanel', async () => {
    const pid = 'mod8-landing'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: pid,
          projects: [makeProject(pid)]
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()

    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })
    const openFileSpy = vi.fn(() => 'orch-view::board')
    const openTerminalSpy = vi.fn()
    const setActiveViewSpy = vi.fn()
    const setRightSidebarOpenSpy = vi.fn()
    const setRightSidebarTabSpy = vi.fn()

    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      groupsByWorktree: {
        [worktreeId]: [{ id: 'g-root', worktreeId, tabOrder: [], activeTabId: null }]
      },
      activeGroupIdByWorktree: { [worktreeId]: 'g-root' },
      unifiedTabsByWorktree: { [worktreeId]: [] },
      splitLandingGroupIds: {},
      openFile: openFileSpy as never,
      openNewTerminalTabInActiveWorkspace: openTerminalSpy as never,
      setActiveView: setActiveViewSpy as never,
      setRightSidebarOpen: setRightSidebarOpenSpy as never,
      setRightSidebarTab: setRightSidebarTabSpy as never
    } as never)

    const { unmount } = render(<Landing />)

    const primaryContainer = screen.getByTestId('orch-landing-primary-actions')
    const primaryButtons = Array.from(primaryContainer.querySelectorAll('button'))
    expect(primaryButtons).toHaveLength(2)
    const primaryLabels = primaryButtons.map((b) => (b.textContent ?? '').trim())
    expect(primaryLabels).toEqual(['Open Manager Chat', 'Inspector'])

    const entriesContainer = screen.getByTestId('orch-landing-quick-entries')
    const entryButtons = Array.from(entriesContainer.querySelectorAll('button'))
    expect(entryButtons).toHaveLength(4)
    const entryLabels = entryButtons.map((b) => (b.textContent ?? '').trim())
    expect(entryLabels).toEqual([
      'Open Assignment Board',
      'Open Rubrics',
      'Open Terminal',
      'Open Skills'
    ])

    // Strictly zero overlap between primary buttons and quick entries
    for (const label of primaryLabels) {
      expect(entryLabels).not.toContain(label)
    }

    // Wire actions: Inspector, Board, Rubrics, Terminal, Skills
    fireEvent.click(screen.getByTestId('orch-landing-open-inspector'))
    expect(setRightSidebarOpenSpy).toHaveBeenCalledWith(true)
    expect(setRightSidebarTabSpy).toHaveBeenCalledWith('orch-inspector')

    fireEvent.click(screen.getByTestId('orch-landing-entry-board'))
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'orch-view::board' }),
      expect.anything()
    )

    fireEvent.click(screen.getByTestId('orch-landing-entry-rubrics'))
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'orch-view::rubrics' }),
      expect.anything()
    )

    fireEvent.click(screen.getByTestId('orch-landing-entry-terminal'))
    expect(openTerminalSpy).toHaveBeenCalledWith('g-root')

    fireEvent.click(screen.getByTestId('orch-landing-entry-skills'))
    expect(setActiveViewSpy).toHaveBeenCalledWith('skills')
    unmount()

    // Closing all tabs in root unsplit TabGroupPanel (without splitLandingGroupIds) renders the unified Landing
    const { container } = render(
      <ConfirmationDialogContext.Provider value={async () => true}>
        <TooltipProvider>
          <TabGroupPanel
            groupId="g-root"
            worktreeId={worktreeId}
            isVisible={true}
            isFocused={true}
            hasSplitGroups={false}
            reserveClosedExplorerToggleSpace={false}
            reserveCollapsedSidebarHeaderSpace={false}
          />
        </TooltipProvider>
      </ConfirmationDialogContext.Provider>
    )

    expect(container.querySelector('[data-orch-empty-tab-group-landing="true"]')).not.toBeNull()
    expect(screen.getByTestId('orch-landing-primary-actions').querySelectorAll('button')).toHaveLength(2)
    expect(screen.getByTestId('orch-landing-quick-entries').querySelectorAll('button')).toHaveLength(4)
  })

  it('#1a never auto-pops Project Setup or sends PauseRun on page load/refresh', async () => {
    const pid = 'mod8-needs-setup'
    const sentCommands: Array<Record<string, unknown>> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: pid,
          projects: [makeProject(pid, { hasRun: false, rosterEmpty: true })]
        })
      }
      if (url.includes('api/command')) {
        sentCommands.push(JSON.parse(String(init?.body || '{}')))
        return jsonResponse({ ok: true })
      }
      if (url.includes('api/models')) {
        return jsonResponse({ models: [] })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    const setupOpenSpy = vi.fn()
    window.addEventListener(OPEN_ORCH_PROJECT_SETUP_EVENT, setupOpenSpy)

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()

    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })
    useAppStore.setState({
      hydrationSucceeded: true,
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      repos: [],
      worktreesByRepo: {},
      unifiedTabsByWorktree: { [worktreeId]: [] }
    } as never)

    render(<OrchWorkspaceCoordinator />)

    await waitFor(() => {
      const state = useAppStore.getState()
      expect(state.activeWorktreeId).toBe(worktreeId)
      expect((state.worktreesByRepo[pid] ?? []).some((wt) => wt.id === worktreeId)).toBe(true)
    })

    expect(setupOpenSpy).not.toHaveBeenCalled()
    expect(sentCommands.some((cmd) => cmd.type === 'PauseRun')).toBe(false)
    window.removeEventListener(OPEN_ORCH_PROJECT_SETUP_EVENT, setupOpenSpy)
  })

  it('#6 keeps activeWorktreeId permanently bound on last-tab close, recovers drift in coordinator, and shows Landing if layout is absent', async () => {
    const pid = 'mod8-stable-binding'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: pid,
          projects: [makeProject(pid, { rosterEmpty: true })]
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()

    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })
    const setActiveWorktreeSpy = vi.fn((next: string | null) => {
      useAppStore.setState({ activeWorktreeId: next })
    })

    useAppStore.setState({
      hydrationSucceeded: true,
      startupSessionHydrated: true,
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      repos: [],
      worktreesByRepo: {},
      unifiedTabsByWorktree: { [worktreeId]: [] },
      groupsByWorktree: {},
      layoutByWorktree: {},
      activeGroupIdByWorktree: {},
      splitLandingGroupIds: {},
      reconcileWorktreeTabModel: () => ({ renderableTabCount: 0, activeRenderableTabId: null }),
      setActiveWorktree: setActiveWorktreeSpy as never
    } as never)

    // 1. Closing the last tab in Orch Web mode MUST NOT clear activeWorktreeId to null
    const reaction = captureWorkspaceEmptiedReaction(worktreeId)
    reaction()
    expect(setActiveWorktreeSpy).not.toHaveBeenCalledWith(null)
    expect(useAppStore.getState().activeWorktreeId).toBe(worktreeId)

    // 2. If activeWorktreeId ever drifts to null, OrchWorkspaceCoordinator immediately rebinds it
    render(<OrchWorkspaceCoordinator />)
    await waitFor(() => {
      expect(useAppStore.getState().activeWorktreeId).toBe(worktreeId)
    })

    act(() => {
      useAppStore.setState({ activeWorktreeId: null })
    })

    await waitFor(() => {
      expect(useAppStore.getState().activeWorktreeId).toBe(worktreeId)
    })

    // 3. useAppChromeLayout shows Landing when activeWorktreeId is bound with zero tabs & no group layout
    let latestLayout: ReturnType<typeof useAppChromeLayout> | null = null
    function LayoutProbe(): React.JSX.Element | null {
      latestLayout = useAppChromeLayout()
      return null
    }
    render(<LayoutProbe />)
    expect(latestLayout!.showLanding).toBe(true)
    expect(latestLayout!.terminalWorkbenchVisible).toBe(false)
    expect(useAppStore.getState().activeWorktreeId).toBe(worktreeId)
  })

  it('prunes stale orch:<projectId>:<agentId> chat tabs when an agent is removed via API/SSE and closes Orch chat tabs without Stop confirmation prompt', async () => {
    const pid = 'mod8-prune-close'
    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })
    let includeTemp = true

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        const base = makeProject(pid)
        if (includeTemp) {
          base.roster.push({
            id: 'worker-temp',
            display: 'worker-temp',
            role: 'worker',
            group: 'workers',
            order_key: [1, 1, 'worker-temp'],
            tier: 'fast',
            status: 'idle',
            model: 'codex.ali.gpt-5.4',
            backend: 'codex',
            effort: 'high',
            paired_with: '',
            unread: 0
          })
        }
        return jsonResponse({ ok: true, active_project_id: pid, projects: [base] })
      }
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: includeTemp ? 1 : 2,
          paused: false,
          run: { id: '20261227-060000', project: pid, workspace: `/tmp/${pid}` },
          agents: includeTemp
            ? {
                manager: { id: 'manager', role: 'manager', status: 'working' },
                'worker-1': { id: 'worker-1', role: 'worker', status: 'idle' },
                'worker-temp': { id: 'worker-temp', role: 'worker', status: 'idle' }
              }
            : {
                manager: { id: 'manager', role: 'manager', status: 'working' },
                'worker-1': { id: 'worker-1', role: 'worker', status: 'idle' }
              }
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const closedTabIds: string[] = []
    const mgrTab = {
      id: 'tab-mgr',
      groupId: 'g1',
      worktreeId,
      contentType: 'agent-session' as const,
      entityId: `orch:${pid}:manager`,
      label: 'Manager',
      agentSessionAgent: 'claude' as const
    }
    const tempTab = {
      id: 'tab-temp',
      groupId: 'g1',
      worktreeId,
      contentType: 'agent-session' as const,
      entityId: `orch:${pid}:worker-temp`,
      label: 'worker-temp',
      agentSessionAgent: 'codex' as const
    }

    useAppStore.setState({
      hydrationSucceeded: true,
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      groupsByWorktree: {
        [worktreeId]: [{ id: 'g1', worktreeId, tabOrder: ['tab-mgr', 'tab-temp'], activeTabId: 'tab-temp' }]
      },
      activeGroupIdByWorktree: { [worktreeId]: 'g1' },
      unifiedTabsByWorktree: { [worktreeId]: [mgrTab, tempTab] },
      closeUnifiedTab: vi.fn((tabId: string) => {
        closedTabIds.push(tabId)
        useAppStore.setState((s) => ({
          unifiedTabsByWorktree: {
            ...s.unifiedTabsByWorktree,
            [worktreeId]: (s.unifiedTabsByWorktree[worktreeId] ?? []).filter((t) => t.id !== tabId)
          }
        }))
        return true
      }) as never
    } as never)

    render(<OrchWorkspaceCoordinator />)

    // Delete worker-temp via backend state update -> coordinator automatically closes tab-temp while keeping tab-mgr
    includeTemp = false
    await act(async () => {
      await refreshOrchHubWorkspaces()
      await refreshOrchProjectState(pid)
    })

    await waitFor(() => {
      expect(closedTabIds).toContain('tab-temp')
    })
    expect(closedTabIds).not.toContain('tab-mgr')

    // Closing an active Orch agent chat tab bypasses "Stop <Agent> in this chat?" confirmation modal
    const confirmSpy = vi.fn()
    useRunningTerminalCloseConfirmStore.setState({
      requestRunningTerminalCloseConfirm: confirmSpy as never
    })
    const { closeItem } = createWorkspaceTabCloseCommands({
      worktreeId,
      groupTabs: [mgrTab as never]
    })
    closeItem('tab-mgr')
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(closedTabIds).toContain('tab-mgr')
  })
})
