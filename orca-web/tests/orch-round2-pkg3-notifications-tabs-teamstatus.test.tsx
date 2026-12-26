import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConfirmationDialogProvider } from '@/components/dismiss/confirmation/confirmation-dialog'
import ActivityInbox from '@/components/activity/inbox/ActivityInbox'
import ActivityPrototypePage from '@/components/activity/ActivityPrototypePage'
import { useActivityInboxAttention } from '@/components/activity/inbox/use-activity-inbox-dot'
import {
  extractOrchNotifications,
  resetOrchActivityInboxStateForTests
} from '@/components/activity/inbox/orch-activity-notifications'
import { SidebarActivityBody } from '@/components/sidebar/sidebar-activity-body'
import SidebarNav from '@/components/sidebar/chrome/SidebarNav'
import {
  createNotificationsApi,
  resetWebDispatchedNotificationsForTests
} from '@/web/preload-api/app/web-notifications-api'
import {
  OrchTabBarBatchCloseMenu,
  orchBatchCloseTargets
} from '@/components/tab-bar/pane-actions/OrchCloseTabItems'
import { buildTabCreateMenuOptions } from '@/components/tab-bar/create-menu/tab-create-menu-options'
import { getTabEntryOmniboxPlaceholder } from '@/components/tab-bar/create-entry/tab-create-entry-copy'
import TabGroupPanel from '@/components/tab-group/TabGroupPanel'
import {
  OPEN_ORCH_TEAM_STATUS_EVENT,
  OrchTeamStatusModal,
  resolveAgentAssignmentSummary
} from '@/web/orch-ui/OrchTeamStatusModal'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import * as orchTabActions from '@/web/orch-ui/orch-tab-actions'
import { useAppStore } from '@/store'

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

function AttentionProbe(): React.JSX.Element {
  const { agents, bots } = useActivityInboxAttention()
  return (
    <div data-testid="attention-probe" data-agents={String(agents)} data-bots={String(bots)} />
  )
}

describe('Round 2 Package 3 — Notifications, Tab Bar Batch Close, Sidebar Search & Team Status', () => {
  const originalFetch = globalThis.fetch
  let currentStatePayload: Record<string, unknown>

  async function hydrateHub(statePayload: Record<string, unknown>, roster?: Record<string, unknown>[]) {
    currentStatePayload = statePayload
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return new Response(
          JSON.stringify({
            ok: true,
            active_project_id: 'nature',
            projects: [
              {
                id: 'nature',
                name: 'Nature',
                workspace: '/workspace/nature',
                run_id: 'run-1',
                run_dir: '/workspace/nature/.orch/runs/nature/run-1',
                is_git: true,
                branch: 'main',
                paused: Boolean(statePayload.paused),
                has_orch_run: true,
                mode: 'local',
                roster: roster ?? []
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes('/api/state')) {
        return new Response(JSON.stringify(currentStatePayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }) as typeof fetch

    await act(async () => {
      await refreshOrchHubWorkspaces()
      await refreshOrchProjectState('nature')
    })
  }

  beforeEach(async () => {
    setOrchWebFlags(true)
    resetOrchActivityInboxStateForTests()
    resetWebDispatchedNotificationsForTests()
    window.history.replaceState({}, '', '/proxy/8766/')
    await hydrateHub({
      version: 2,
      paused: false,
      run: { id: 'run-1', project: 'nature', paused: false },
      agents: {},
      gates: {},
      work_board: { items: {} },
      milestones: [],
      jobs: {}
    })
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    resetOrchActivityInboxStateForTests()
    resetWebDispatchedNotificationsForTests()
    vi.restoreAllMocks()
    window.history.replaceState({}, '', '/')
  })

  it('renders native Orca empty state (never blank) when no Orch notifications exist and turns bell dot off', async () => {
    render(
      <TooltipProvider>
        <AttentionProbe />
        <ActivityInbox readFilter="all" setReadFilter={() => {}} />
      </TooltipProvider>
    )

    expect(screen.getByText('You’re all caught up')).toBeTruthy()
    expect(
      screen.getByText(
        'Open questions, agent failures, completed assignments and finished jobs show up here.'
      )
    ).toBeTruthy()
    expect(screen.getByTestId('attention-probe').getAttribute('data-agents')).toBe('false')

    cleanup()
    render(
      <TooltipProvider>
        <SidebarActivityBody
          inbox={false}
          active={true}
          readFilter="all"
          setReadFilter={() => {}}
          groupBy="worktree"
          setGroupBy={() => {}}
          query=""
          setQuery={() => {}}
        />
      </TooltipProvider>
    )
    expect(screen.getByText('You’re all caught up')).toBeTruthy()

    cleanup()
    render(
      <TooltipProvider>
        <ActivityPrototypePage />
      </TooltipProvider>
    )
    expect(screen.getByText('You’re all caught up')).toBeTruthy()
  })

  it('feeds live Orch gates, failures, completions, job finishes & dispatched notices with navigation and bell dot state', async () => {
    const openChatSpy = vi.spyOn(orchTabActions, 'openOrchAgentChatById').mockImplementation(() => {})
    const openViewSpy = vi.spyOn(orchTabActions, 'openOrchCenterViewTab').mockImplementation(() => null)
    const openInspectorSpy = vi
      .spyOn(orchTabActions, 'openOrchInspectorSidebar')
      .mockImplementation(() => {})

    await hydrateHub({
      version: 2,
      paused: false,
      run: { id: 'run-1', project: 'nature', paused: false },
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { backend: 'claude', model_id: 'claude-sonnet-4-6' } },
        'worker-1': {
          role: 'worker',
          status: 'failed',
          error: 'Build script exited with status 2',
          choice: { backend: 'codex', model_id: 'gpt-5.4' }
        }
      },
      gates: {
        g1: {
          id: 'g1',
          kind: 'question',
          agent: 'manager',
          text: 'Approve benchmark parameters?',
          created: 1700000100
        }
      },
      work_board: {
        items: {
          a1: {
            id: 'a1',
            title: 'Implement cache eviction',
            status: 'done',
            assignees: ['worker-1'],
            updated_at: 1700000200
          }
        }
      },
      milestones: [
        {
          id: 'm1',
          title: 'Phase 1 Core',
          status: 'completed',
          summary: 'Core protocol merged',
          completed_at: 1700000250
        }
      ],
      jobs: {
        'worker-1/j1': {
          id: 'worker-1/j1',
          agent: 'worker-1',
          label: 'pytest suite',
          state: 'ended',
          exit_code: 0,
          ended: 1700000300
        }
      }
    })

    const notificationsApi = createNotificationsApi()
    await act(async () => {
      await notificationsApi.dispatch?.({
        id: 'custom-1',
        title: 'Custom alert',
        body: 'Check logs',
        projectId: 'nature'
      } as never)
    })

    render(
      <TooltipProvider>
        <AttentionProbe />
        <ActivityInbox readFilter="all" setReadFilter={() => {}} />
      </TooltipProvider>
    )

    expect(screen.getByTestId('attention-probe').getAttribute('data-agents')).toBe('true')
    expect(screen.getByText('Question from manager')).toBeTruthy()
    expect(screen.getByText('worker-1 failed')).toBeTruthy()
    expect(screen.getByText('Assignment completed: Implement cache eviction')).toBeTruthy()
    expect(screen.getByText('Milestone completed: Phase 1 Core')).toBeTruthy()
    expect(screen.getByText('Job finished: pytest suite')).toBeTruthy()
    expect(screen.getByText('Custom alert')).toBeTruthy()

    fireEvent.click(screen.getByText('Question from manager'))
    expect(openChatSpy).toHaveBeenCalledWith('manager', expect.objectContaining({ id: 'nature' }))

    fireEvent.click(screen.getByText('Assignment completed: Implement cache eviction'))
    expect(openViewSpy).toHaveBeenCalledWith(
      'board',
      expect.objectContaining({ targetId: 'a1' })
    )

    fireEvent.click(screen.getByText('Milestone completed: Phase 1 Core'))
    expect(openInspectorSpy).toHaveBeenCalled()

    const dismissResult = await act(async () =>
      notificationsApi.dismiss?.({ id: 'custom-1' } as never)
    )
    expect(dismissResult).toEqual({ dismissed: 1 })
    await waitFor(() => {
      expect(screen.queryByText('Custom alert')).toBeNull()
    })
  })

  it('exposes discoverable batch close actions in the tab bar menu and preserves pinned/dirty tabs', () => {
    const closeUnifiedTab = vi.fn()
    const prevTabs = useAppStore.getState().unifiedTabsByWorktree
    const prevFiles = useAppStore.getState().openFiles
    const prevClose = useAppStore.getState().closeUnifiedTab

    const makeTab = (id: string, contentType: string, extra: Record<string, unknown> = {}) => ({
      id,
      entityId: contentType === 'agent-session' ? `orch:nature:${id}` : id,
      groupId: 'main',
      worktreeId: 'wt-1',
      contentType,
      label: id,
      customTitle: null,
      color: null,
      sortOrder: 0,
      createdAt: 1,
      isPinned: false,
      isPreview: false,
      ...extra
    })

    useAppStore.setState({
      unifiedTabsByWorktree: {
        'wt-1': [
          makeTab('saved-doc', 'editor'),
          makeTab('dirty-doc', 'editor'),
          makeTab('worker-1', 'agent-session'),
          makeTab('manager', 'agent-session', { isPinned: true }),
          makeTab('term-1', 'terminal')
        ] as never
      },
      openFiles: [
        { id: 'saved-doc', isDirty: false, filePath: '/workspace/nature/a.md' },
        { id: 'dirty-doc', isDirty: true, filePath: '/workspace/nature/b.md' }
      ] as never,
      closeUnifiedTab
    })

    try {
      const state = useAppStore.getState()
      expect(orchBatchCloseTargets(state, 'wt-1', 'main', 'saved', 'worker-1')).toEqual(['saved-doc'])
      expect(orchBatchCloseTargets(state, 'wt-1', 'main', 'agents', 'worker-1')).toEqual(['worker-1'])
      expect(orchBatchCloseTargets(state, 'wt-1', 'main', 'others', 'worker-1')).toEqual([
        'saved-doc',
        'dirty-doc',
        'term-1'
      ])
      expect(orchBatchCloseTargets(state, 'wt-1', 'main', 'all', 'worker-1')).toEqual([
        'saved-doc',
        'dirty-doc',
        'worker-1',
        'term-1'
      ])

      render(
        <TooltipProvider>
          <OrchTabBarBatchCloseMenu
            worktreeId="wt-1"
            groupId="main"
            activeUnifiedTabId="worker-1"
          />
        </TooltipProvider>
      )

      const trigger = screen.getByRole('button', { name: 'Tab actions' })
      expect(trigger.getAttribute('data-orch-tab-actions-trigger')).toBe('true')
      fireEvent.pointerDown(trigger)
      fireEvent.click(trigger)

      expect(screen.getByText('Close Saved')).toBeTruthy()
      expect(screen.getByText('Close Agent Tabs')).toBeTruthy()
      expect(screen.getByText('Close Others')).toBeTruthy()
      expect(screen.getByText('Close All')).toBeTruthy()
      expect(screen.getByText('Closing tabs never stops or closes running agents')).toBeTruthy()

      fireEvent.click(screen.getByText('Close Agent Tabs'))
      expect(closeUnifiedTab).toHaveBeenCalledWith('worker-1', {
        recordClose: 'user',
        preserveAgentSession: true
      })
    } finally {
      act(() => {
        useAppStore.setState({
          unifiedTabsByWorktree: prevTabs,
          openFiles: prevFiles,
          closeUnifiedTab: prevClose
        })
      })
    }
  })

  it('removes native New Agent launch entries in center + menu and empty tab-group landing in Orch Web mode', () => {
    const options = buildTabCreateMenuOptions({
      hasNewBrowser: false,
      hasNewMarkdown: true,
      hasOpenMarkdown: false,
      hasSimulator: false,
      simulatorIsGoTo: false,
      terminalOnly: false,
      includeOrchViews: true
    })
    expect(options.map((o) => o.kind)).toEqual([
      'new-terminal',
      'new-markdown',
      'orch-board',
      'orch-rubrics',
      'orch-mirror',
      'orch-log'
    ])
    expect(getTabEntryOmniboxPlaceholder()).not.toMatch(/agent/i)

    const prevGroups = useAppStore.getState().groupsByWorktree
    const prevTabs = useAppStore.getState().unifiedTabsByWorktree
    const prevLanding = useAppStore.getState().splitLandingGroupIds
    useAppStore.setState({
      groupsByWorktree: {
        'wt-empty': [{ id: 'g-empty', worktreeId: 'wt-empty', activeTabId: null, tabOrder: [] }] as never
      },
      unifiedTabsByWorktree: { 'wt-empty': [] },
      splitLandingGroupIds: { 'g-empty': 'wt-empty' }
    })

    try {
      render(
        <TooltipProvider>
          <ConfirmationDialogProvider>
            <TabGroupPanel
              groupId="g-empty"
              worktreeId="wt-empty"
              isVisible={true}
              isFocused={true}
              hasSplitGroups={false}
              reserveClosedExplorerToggleSpace={false}
              reserveCollapsedSidebarHeaderSpace={false}
            />
          </ConfirmationDialogProvider>
        </TooltipProvider>
      )

      expect(document.querySelector('[data-orch-empty-tab-group-landing="true"]')).toBeTruthy()
      expect(screen.getByText('Terminal')).toBeTruthy()
      expect(screen.getByText('Assignment Board')).toBeTruthy()
      expect(screen.getByText('Rubrics')).toBeTruthy()
      expect(screen.getByText('Mirror')).toBeTruthy()
      expect(screen.getByText('Message Log')).toBeTruthy()
      expect(screen.getByText('Use + Add Agent in the Team Roster to create agents.')).toBeTruthy()
      expect(screen.queryByText(/New Agent/i)).toBeNull()
      expect(screen.queryByText(/Claude Code/i)).toBeNull()
    } finally {
      useAppStore.setState({
        groupsByWorktree: prevGroups,
        unifiedTabsByWorktree: prevTabs,
        splitLandingGroupIds: prevLanding
      })
    }
  })

  it('hides the top Search box in SidebarNav in Orch Web mode', () => {
    render(
      <TooltipProvider>
        <SidebarNav />
      </TooltipProvider>
    )
    expect(screen.queryByRole('button', { name: /search/i })).toBeNull()
    expect(screen.queryByText('Search')).toBeNull()
  })

  it('renders redesigned wider OrchTeamStatusModal via custom event without status.md dump or model names', async () => {
    const openAgentTabSpy = vi
      .spyOn(orchTabActions, 'openOrchAgentChatTab')
      .mockImplementation(() => {})

    const statePayload: Record<string, unknown> = {
      version: 2,
      paused: false,
      run: { id: 'run-1', project: 'nature', paused: false, night: true },
      agents: {
        manager: {
          role: 'manager',
          status: 'working',
          choice: { backend: 'claude', model_id: 'claude-sonnet-4-6', effort: 'high' },
          assignment: 'Coordinate Round 2 UI polish across 4 packages'
        },
        'worker-1': {
          role: 'worker',
          tier: 'deep',
          status: 'waiting_for_job',
          active_tool: 'run_command',
          choice: { backend: 'codex', model_id: 'gpt-5.4', effort: 'medium' }
        },
        'critic-1': {
          role: 'critic',
          paired_with: 'worker-1',
          status: 'idle',
          choice: { backend: 'qwen', model_id: 'qwen3.8-flash', effort: 'low' },
          assignment_summary: 'Review worker-1 notifications and tab bar changes'
        },
        monitor: {
          role: 'monitor',
          status: 'idle',
          choice: { backend: 'opencode', model_id: 'gemini-3-pro' },
          summary_phrase: 'Watching active turns'
        }
      },
      open_jobs: {
        'worker-1/j9': { id: 'worker-1/j9', agent: 'worker-1', state: 'running' }
      },
      work_board: {
        items: {
          card1: {
            id: 'card1',
            title: 'Package 3 UI Polish',
            description: 'Fix notifications, tab close menu, and team status modal',
            status: 'in_progress',
            assignees: ['worker-1']
          }
        }
      }
    }

    await hydrateHub(statePayload)

    expect(
      resolveAgentAssignmentSummary(
        {
          id: 'worker-1',
          display: 'worker-1',
          role: 'worker',
          group: 'workers',
          order_key: [1, 0, 'worker-1'],
          tier: 'deep',
          status: 'waiting_for_job',
          model: 'gpt-5.4',
          backend: 'codex',
          effort: 'medium',
          paired_with: 'critic-1',
          unread: 0
        },
        statePayload
      )
    ).toBe('Package 3 UI Polish — Fix notifications, tab close menu, and team status modal')

    render(
      <TooltipProvider>
        <OrchTeamStatusModal />
      </TooltipProvider>
    )

    expect(document.querySelector('[data-orch-team-status-modal="true"]')).toBeNull()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(OPEN_ORCH_TEAM_STATUS_EVENT, { detail: { projectId: 'nature' } })
      )
    })

    const dialog = await screen.findByRole('dialog')
    expect(dialog.className).toContain('sm:max-w-3xl')
    expect(dialog.querySelector('pre')).toBeNull()
    expect(screen.getByText('Team Status')).toBeTruthy()
    expect(screen.getByText('Night Mode')).toBeTruthy()
    expect(screen.getByText('Coordinate Round 2 UI polish across 4 packages')).toBeTruthy()
    expect(
      screen.getByText(
        'Package 3 UI Polish — Fix notifications, tab close menu, and team status modal'
      )
    ).toBeTruthy()
    expect(screen.getByText('Review worker-1 notifications and tab bar changes')).toBeTruthy()
    expect(screen.getByText('Watching active turns')).toBeTruthy()
    expect(screen.getByText('Waiting · Job')).toBeTruthy()

    // Ensure ZERO model names leak into the redesigned modal
    const modalText = dialog.textContent ?? ''
    expect(modalText).not.toContain('claude-sonnet-4-6')
    expect(modalText).not.toContain('gpt-5.4')
    expect(modalText).not.toContain('qwen3.8-flash')
    expect(modalText).not.toContain('gemini-3-pro')

    // Ensure team-status raw markdown endpoint was never fetched
    const fetchCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
      String(c[0])
    )
    expect(fetchCalls.some((u) => u.includes('team-status'))).toBe(false)

    // Clicking an agent opens its chat and closes the modal
    const workerButton = dialog.querySelector('[data-orch-team-status-agent="worker-1"]')
    expect(workerButton).toBeTruthy()
    fireEvent.click(workerButton!)
    expect(openAgentTabSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'nature' }),
      expect.objectContaining({ id: 'worker-1' })
    )
    await waitFor(() => {
      expect(document.querySelector('[data-orch-team-status-modal="true"]')).toBeNull()
    })
  })

  it('extractOrchNotifications returns empty array for clean snapshots', () => {
    const items = extractOrchNotifications({
      activeProject: null,
      activeProjectId: 'nature',
      stateSnapshotsByProject: { nature: { agents: {}, gates: {}, jobs: {} } }
    })
    expect(items).toEqual([])
  })
})
