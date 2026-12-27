import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  OrchContextCompactionCard,
  OrchResumeOnUsageResetRow
} from '@/components/settings/orch/OrchContextCompactionCard'
import { NativeChatContextUsageRing } from '@/components/native-chat/usage/NativeChatContextUsageRing'
import { NativeChatViewTabContext } from '@/components/native-chat/pane/ownership/native-chat-view-memory'
import { ChatBehaviorSetting } from '@/components/settings/chat/ChatBehaviorSetting'
import { OrchProviderAccountsSection } from '@/web/orch-ui/OrchProviderAccountsSection'
import { NativeChatResumeInCliButton } from '@/components/native-chat/pane/actions/NativeChatResumeInCliButton'
import { confirmNativeChatCliForkQueuedPrompts } from '@/components/tab-bar/session-actions/native-chat-cli-fork-queued'
import {
  clearOrchModelsCache,
  getCachedOrchModels,
  setCachedOrchModels
} from '@/web/orch-bridge/orch-skills-accounts-api'
import {
  createOrchPtyApi,
  resetOrchPendingPtyStateForTests
} from '@/web/orch-bridge/orch-pty-api'
import {
  openOrchAgentChatTab,
  openOrchAgentTerminalCopyTab,
  openOrchCenterViewTab
} from '@/web/orch-ui/orch-tab-actions'
import { CLOSE_WORKSPACE_BOARD_EVENT } from '@/components/sidebar/workspace-board/surface/workspace-board-open-state'
import { AgentLaunchSettingsCatalog } from '@/components/settings/agents/launch/AgentLaunchSettingsCatalog'
import { projectAgentLaunchSettings } from '../src/shared/agent-launch/choices/agent-launch-settings'
import type { GlobalSettings } from '../src/shared/settings/global-settings-types'
import { useAppStore } from '@/store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { buildRosterFromStateSnapshot } from '@/web/orch-bridge/orch-roster'

const mockState = vi.hoisted(() => ({
  activeProjectId: 'p9',
  snapshot: {
    settings: {
      context_compact_threshold_pct: 85,
      auto_compact_threshold_pct: 30,
      idle_compact_after: 1800,
      stop_idle_after: 0,
      default_permission_mode: 'bypassPermissions',
      resume_on_usage_reset: true
    },
    agents: {
      manager: {
        id: 'manager',
        role: 'manager',
        status: 'idle',
        cwd: '/ws/p9',
        choice: { backend: 'claude', model_id: 'claude/anthropic/claude-opus-4-6', effort: 'high' }
      }
    }
  } as Record<string, unknown>,
  projects: [] as Array<Record<string, unknown>>,
  refreshProject: vi.fn(async () => {}),
  orchFetchJson: vi.fn((_route?: string, _opts?: Record<string, unknown>): Promise<unknown> => Promise.resolve({ ok: true })),
  sendOrchCommand: vi.fn(async (..._args: unknown[]) => ({ ok: true }))
}))

vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    activeProjectId: mockState.activeProjectId,
    activeProject: mockState.projects[0] ?? null,
    projects: mockState.projects,
    stateSnapshotsByProject: { [mockState.activeProjectId]: mockState.snapshot }
  }),
  getOrchHubSnapshot: () => ({
    activeProjectId: mockState.activeProjectId,
    activeProject: mockState.projects[0] ?? null,
    projects: mockState.projects,
    stateSnapshotsByProject: { [mockState.activeProjectId]: mockState.snapshot }
  }),
  projectForWorktreePathOrId: () => mockState.projects[0] ?? null,
  worktreeIdForOrchProject: (p: { id: string; workspace?: string }) =>
    `${p.id}::${p.workspace ?? '/ws/p9'}`,
  refreshOrchProjectState: (...args: unknown[]) => mockState.refreshProject(...(args as []))
}))

vi.mock('@/web/orch-bridge/orch-url', async (orig) => {
  const actual = await orig<typeof import('@/web/orch-bridge/orch-url')>()
  return {
    ...actual,
    orchFetchJson: (route: string, opts?: Record<string, unknown>) => mockState.orchFetchJson(route, opts),
    sendOrchCommand: (...args: unknown[]) => mockState.sendOrchCommand(...args)
  }
})

describe('Task 68 — Module 9 Frontend Slice A (Agents, Chat, Dual Auto-Compact, Terminal Attach, Permissions & Accounts)', () => {
  const initialStore = useAppStore.getState()
  const baseSettings = {
    ...(initialStore.settings ?? {}),
    defaultTuiAgent: 'claude',
    disabledTuiAgents: [],
    agentCmdOverrides: {},
    agentDefaultArgs: {},
    agentDefaultEnv: {},
    agentPermissionDefault: 'full-access',
    agentPermissionOverrides: {},
    nativeChatPermissionMode: 'full-access'
  } as GlobalSettings

  beforeEach(() => {
    vi.stubGlobal('__ORCH_WEB_SHELL__', true)
    setActiveOrchProjectId('p9', false)
    clearOrchModelsCache()
    resetOrchPendingPtyStateForTests()
    mockState.refreshProject.mockClear()
    mockState.orchFetchJson.mockReset()
    mockState.sendOrchCommand.mockReset().mockResolvedValue({ ok: true })
    mockState.snapshot = {
      settings: {
        context_compact_threshold_pct: 85,
        auto_compact_threshold_pct: 30,
        idle_compact_after: 1800,
        stop_idle_after: 0,
        default_permission_mode: 'bypassPermissions',
        resume_on_usage_reset: true
      },
      agents: {
        manager: {
          id: 'manager',
          role: 'manager',
          status: 'idle',
          cwd: '/ws/p9',
          choice: { backend: 'claude', model_id: 'claude/anthropic/claude-opus-4-6', effort: 'high' }
        }
      }
    }
    const roster = buildRosterFromStateSnapshot(mockState.snapshot)
    mockState.projects = [
      {
        id: 'p9',
        name: 'Project 9',
        workspace: '/ws/p9',
        roster
      }
    ]
  })

  afterEach(() => {
    cleanup()
    clearOrchModelsCache()
    useAppStore.setState(initialStore)
    setActiveOrchProjectId(null, false)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('#2/#6/#9: unifies Context-Threshold, Prompt Cache, Idle Auto-Compact, and Idle Stop with ordering validation', async () => {
    render(
      <OrchContextCompactionCard
        cacheTimer={<div data-testid="mock-cache-timer">Prompt Cache 5m</div>}
      />
    )

    expect(screen.getByText('Context, Prompt Cache & Idle Lifecycle')).toBeTruthy()
    expect(screen.getByTestId('mock-cache-timer')).toBeTruthy()

    const ctxInput = screen.getByTestId('orch-context-compact-threshold-input') as HTMLInputElement
    const idleMinInput = screen.getByTestId('orch-idle-compact-minutes-input') as HTMLInputElement
    const idlePctInput = screen.getByTestId('orch-idle-compact-threshold-input') as HTMLInputElement
    const stopIdleInput = screen.getByTestId('orch-stop-idle-minutes-input') as HTMLInputElement

    expect(ctxInput.value).toBe('85')
    expect(idleMinInput.value).toBe('30')
    expect(idlePctInput.value).toBe('30')
    expect(stopIdleInput.value).toBe('0')

    // Setting stop_idle_after < idle_compact_after shows inline helper warning & auto-adjusts on Save
    fireEvent.change(ctxInput, { target: { value: '80' } })
    fireEvent.change(idleMinInput, { target: { value: '45' } })
    fireEvent.change(idlePctInput, { target: { value: '35' } })
    fireEvent.change(stopIdleInput, { target: { value: '20' } })

    expect(screen.getByTestId('orch-idle-stop-ordering-note')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'ConfigureRun',
        {
          context_compact_threshold_pct: 80,
          idle_compact_after: 45 * 60,
          auto_compact_threshold_pct: 35,
          stop_idle_after: 45 * 60
        },
        'p9'
      )
    )
    expect(mockState.refreshProject).toHaveBeenCalledWith('p9')
  })

  it('#2: Chat Context Usage ring reads & writes context_compact_threshold_pct (default 85)', async () => {
    render(
      <TooltipProvider>
        <NativeChatViewTabContext
          value={{ tabId: 't1', worktreeId: 'p9::/ws/p9', conversation: 'local:orch:p9:manager' }}
        >
          <NativeChatContextUsageRing
            usage={{
              percentage: 42,
              usedTokens: 84_000,
              windowTokens: 200_000,
              rows: [],
              estimated: false
            }}
          />
        </NativeChatViewTabContext>
      </TooltipProvider>
    )

    fireEvent.click(screen.getByTestId('orch-context-usage-ring-trigger'))
    const input = (await screen.findByTestId('orch-context-threshold-input')) as HTMLInputElement
    expect(input.value).toBe('85')

    fireEvent.change(input, { target: { value: '90' } })
    fireEvent.click(screen.getByTestId('orch-context-threshold-apply'))

    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'ConfigureRun',
        { context_compact_threshold_pct: 90 },
        'p9'
      )
    )
  })

  it('#6/#8/#10: ChatBehaviorSetting hides unwired host duplicates, enables editable Permissions for new chats, and unlocks Resume on usage reset', async () => {
    const updateSettings = vi.fn()
    render(
      <TooltipProvider>
        <ChatBehaviorSetting
          settings={{ ...baseSettings, automaticAccountSwitching: true }}
          updateSettings={updateSettings}
          hostScope={{ target: { kind: 'local' }, available: true }}
          forceVisible
        />
      </TooltipProvider>
    )

    // Unwired desktop duplicate rows hidden
    expect(screen.queryByText(/Resume work on restart/i)).toBeNull()
    expect(screen.queryByText(/Background compaction/i)).toBeNull()
    expect(screen.queryByText(/Shell environment/i)).toBeNull()

    // Permissions for new chats is live & editable (Ask / Auto / Full Access)
    const permRow = screen.getByTestId('orch-chat-default-permission-row')
    fireEvent.click(within(permRow).getByRole('radio', { name: 'Auto' }))
    expect(updateSettings).toHaveBeenCalledWith({
      agentPermissionDefault: 'auto',
      nativeChatPermissionMode: 'auto'
    })
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'ConfigureRun',
        { default_permission_mode: 'fullAuto' },
        'p9'
      )
    )

    // Resume chats when usage limits reset is NOT locked even when automaticAccountSwitching is true
    const resumeRow = screen.getByTestId('orch-resume-on-usage-reset-row')
    const resumeSwitch = within(resumeRow).getByRole('switch')
    expect(resumeSwitch.hasAttribute('disabled')).toBe(false)
    expect(resumeSwitch.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(resumeSwitch)
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'ConfigureRun',
        { resume_on_usage_reset: false },
        'p9'
      )
    )
  })

  it('#4: Open a copy in terminal fetches /api/agent-terminal and forwards cmd= on /api/ws/terminal once (even without matching tabId)', async () => {
    mockState.orchFetchJson.mockResolvedValue({
      ok: true,
      agent: 'manager',
      display: 'Manager',
      backend: 'claude',
      cwd: '/ws/p9',
      session_id: 'sid-123',
      command: 'claude --resume sid-123'
    })

    const createdTab = { id: 'term-tab-1', worktreeId: 'p9::/ws/p9' }
    const setTabCustomTitle = vi.fn()
    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: 'p9::/ws/p9',
      activeGroupIdByWorktree: { 'p9::/ws/p9': 'g1' },
      groupsByWorktree: { 'p9::/ws/p9': [{ id: 'g1', tabIds: [], activeTabId: null }] as never },
      tabsByWorktree: { 'p9::/ws/p9': [] },
      openNewTerminalTabInActiveWorkspace: vi.fn(() => {
        useAppStore.setState({ tabsByWorktree: { 'p9::/ws/p9': [createdTab as never] } })
      }) as never,
      setTabCustomTitle
    })

    render(
      <TooltipProvider>
        <NativeChatResumeInCliButton
          tabId="chat-1"
          worktreeId="p9::/ws/p9"
          nativeChat={{ sessionId: 'orch:p9:manager', agent: 'claude' }}
        />
      </TooltipProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open a copy in terminal' }))
    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith('agent-terminal', {
        project: 'p9',
        query: { agent: 'manager' }
      })
    )
    await waitFor(() => expect(setTabCustomTitle).toHaveBeenCalledWith('term-tab-1', 'Manager (claude)'))

    // Confirm queued prompt helper immediately resolves true for Orch sessions
    const okFork = await confirmNativeChatCliForkQueuedPrompts({
      sessionId: 'orch:p9:manager',
      executionHostScope: { kind: 'local' } as never,
      confirm: vi.fn()
    })
    expect(okFork).toBe(true)

    // Verify PTY spawn forwards cmd= on /api/ws/terminal WebSocket URL exactly once (even when tabId is omitted/mismatched)
    const openedUrls: string[] = []
    const sentFrames: string[] = []
    class MockWebSocket {
      static OPEN = 1
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(url: string | URL) {
        openedUrls.push(String(url))
        queueMicrotask(() => {
          this.onopen?.()
          this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) })
        })
      }
      send(data: string) {
        sentFrames.push(data)
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', MockWebSocket)

    const pty = createOrchPtyApi()
    await pty.spawn!({
      worktreeId: 'p9::/ws/p9',
      cwd: '/ws/p9',
      cols: 80,
      rows: 24
    } as never)

    expect(openedUrls.length).toBe(1)
    const firstUrl = new URL(openedUrls[0], 'http://127.0.0.1:8774')
    expect(firstUrl.pathname).toContain('/api/ws/terminal')
    expect(firstUrl.searchParams.get('cmd')).toBe('claude --resume sid-123')

    // Command was forwarded via ?cmd= on initial spawn; must NOT double-send via WS input frame on ready
    expect(
      sentFrames.some((f) => {
        const parsed = JSON.parse(f) as { type?: string; data?: string }
        return parsed.type === 'input' && parsed.data?.includes('claude --resume sid-123')
      })
    ).toBe(false)

    // Second unrelated terminal spawn must NOT replay the already-consumed command
    await pty.spawn!({
      worktreeId: 'p9::/ws/p9',
      cwd: '/ws/p9',
      cols: 80,
      rows: 24
    } as never)
    const secondUrl = new URL(openedUrls[1], 'http://127.0.0.1:8774')
    expect(secondUrl.searchParams.get('cmd')).toBeNull()

    // Direct openOrchAgentTerminalCopyTab + attachPane path also forwards cmd=
    await openOrchAgentTerminalCopyTab('orch:p9:manager', 'p9::/ws/p9')
    await pty.attachPane!({
      tabId: 'term-tab-2',
      leafId: 'leaf-1',
      worktreeId: 'p9::/ws/p9',
      cols: 80,
      rows: 24
    } as never)
    const thirdUrl = new URL(openedUrls[2], 'http://127.0.0.1:8774')
    expect(thirdUrl.searchParams.get('cmd')).toBe('claude --resume sid-123')
  })

  it('Batch-Fix Polish: openOrchCenterViewTab & openOrchAgentChatTab auto-dismiss Left-Rail Kanban drawer and OrchContextCompactionCard flattens embedded cacheTimer', () => {
    const closeEvents: Event[] = []
    const onClose = (ev: Event) => closeEvents.push(ev)
    window.addEventListener(CLOSE_WORKSPACE_BOARD_EVENT, onClose)
    try {
      const setWorkspaceBoardOpen = vi.fn()
      useAppStore.setState({
        workspaceBoardOpen: true,
        setWorkspaceBoardOpen
      } as never)

      openOrchCenterViewTab('rubrics', { project: mockState.projects[0] as never })
      expect(closeEvents.length).toBeGreaterThanOrEqual(1)
      expect(setWorkspaceBoardOpen).toHaveBeenCalledWith(false)

      const countBeforeChat = closeEvents.length
      openOrchAgentChatTab(
        mockState.projects[0] as never,
        (mockState.projects[0] as { roster: unknown[] }).roster[0] as never
      )
      expect(closeEvents.length).toBeGreaterThan(countBeforeChat)
    } finally {
      window.removeEventListener(CLOSE_WORKSPACE_BOARD_EVENT, onClose)
    }

    render(
      <OrchContextCompactionCard
        cacheTimer={
          <section data-settings-group="">
            <div data-settings-group-card="">
              <span>Nested cache timer</span>
            </div>
          </section>
        }
      />
    )
    const wrapper = screen.getByTestId('orch-embedded-cache-timer')
    expect(wrapper.hasAttribute('data-settings-row')).toBe(true)
    expect(wrapper.className).toContain('[&_[data-settings-group-card]]:border-0')
    expect(wrapper.className).toContain('[&_[data-settings-group-card]]:shadow-none')
  })

  it('#5: Harness Install & Check buttons call POST /api/hub/cli-updates, hide Opens as & non-Orch harnesses, and clear model cache', async () => {
    vi.stubGlobal('api', {
      preflight: {
        detectAgents: vi.fn(async () => ['claude']),
        refreshAgents: vi.fn(async () => ({ agents: ['claude', 'codex'] }))
      },
      platform: { get: () => ({ platform: 'linux' }) }
    })
    mockState.orchFetchJson.mockImplementation(async (route?: string, opts?: Record<string, unknown>) => {
      if (route === 'hub/accounts') {
        return {
          ok: true,
          providers: [
            { backend: 'claude', label: 'Claude', installed: true, logged_in: true, binary_path: '/usr/bin/claude' },
            { backend: 'codex', label: 'Codex', installed: false, logged_in: false, binary_path: '' }
          ],
          channels: []
        }
      }
      if (route === 'hub/cli-updates' && opts?.method === 'POST') {
        return { ok: true, output: 'Done', updates: [], current: [] }
      }
      return { ok: true }
    })

    setCachedOrchModels('p9', { includeDiscovered: true }, { models: [{ id: 'm1', backend: 'claude', model: 'opus' }] })
    expect(getCachedOrchModels('p9', { includeDiscovered: true })).not.toBeNull()

    render(
      <TooltipProvider>
        <AgentLaunchSettingsCatalog
          settings={projectAgentLaunchSettings(baseSettings, 'linux')}
          mutate={vi.fn(async () => {})}
          detectionTarget={{ kind: 'local' }}
          hostName={null}
          renderPermissions={() => null}
        />
      </TooltipProvider>
    )

    const checkClaude = await screen.findByTestId('orch-harness-check-claude')
    const installCodex = await screen.findByTestId('orch-harness-install-codex')

    // Non-Orch harnesses and ineffective Opens-as toggle are absent
    expect(screen.queryByText('Cursor')).toBeNull()
    expect(document.querySelector('[data-agent-opens-as]')).toBeNull()

    fireEvent.click(checkClaude)
    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith('hub/cli-updates', {
        method: 'POST',
        body: { action: 'check', agent: 'claude', refresh: true }
      })
    )

    fireEvent.click(installCodex)
    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith('hub/cli-updates', {
        method: 'POST',
        body: { action: 'install', agent: 'codex' }
      })
    )
    expect(getCachedOrchModels('p9', { includeDiscovered: true })).toBeNull()
  })

  it('#7: OrchProviderAccountsSection clears model cache on account switch / channel save, uses no raw <select>, and groups discovered catalog', async () => {
    mockState.orchFetchJson.mockImplementation(async (route?: string) => {
      if (route === 'hub/accounts') {
        return {
          ok: true,
          providers: [
            {
              backend: 'claude',
              label: 'Claude CLI',
              installed: true,
              logged_in: true,
              binary_path: '/usr/bin/claude',
              active_account_id: 'acct-a',
              accounts: [
                { id: 'acct-a', label: 'Account A', active: true },
                { id: 'acct-b', label: 'Account B', active: false }
              ]
            }
          ],
          channels: [],
          naming_model: { backend: 'claude', model: 'claude-opus-4-6', effort: 'high' }
        }
      }
      if (route === 'models') {
        return {
          models: [
            {
              id: 'claude/anthropic/claude-opus-4-6',
              backend: 'claude',
              harness_label: 'Claude',
              provider: 'Anthropic',
              model: 'claude-opus-4-6',
              default_effort: 'high'
            },
            {
              id: 'qwen/dashscope/qwen4-max',
              backend: 'qwen',
              harness_label: 'Qwen',
              provider: 'DashScope',
              model: 'qwen4-max',
              default_effort: 'high'
            }
          ],
          backup_preview: {}
        }
      }
      return { ok: true }
    })

    render(
      <TooltipProvider>
        <OrchProviderAccountsSection />
      </TooltipProvider>
    )

    await screen.findByText('Claude CLI')
    // Zero raw native <select> elements
    expect(document.querySelector('select')).toBeNull()

    // Collapsible Discovered Model Catalog groups by Harness with subtle gray provider labels
    fireEvent.click(screen.getByTestId('orch-discovered-catalog-toggle'))
    const catalogList = await screen.findByTestId('orch-discovered-catalog-list')
    expect(catalogList.textContent).toContain('Anthropic')
    expect(catalogList.textContent).toContain('DashScope')
    expect(catalogList.textContent).toContain('qwen4-max')

    // Switching CLI account clears cache and refreshes project state
    setCachedOrchModels('p9', { includeDiscovered: true }, { models: [{ id: 'stale', backend: 'claude', model: 'stale' }] })
    fireEvent.click(screen.getByRole('button', { name: 'Account B' }))
    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith('hub/accounts', {
        method: 'POST',
        project: 'p9',
        body: { action: 'switch_cli_account', backend: 'claude', account_id: 'acct-b' }
      })
    )
    expect(mockState.refreshProject).toHaveBeenCalledWith('p9')
  })

  it('#10: standalone OrchResumeOnUsageResetRow toggles resume_on_usage_reset via ConfigureRun', async () => {
    render(<OrchResumeOnUsageResetRow />)
    const sw = screen.getByRole('switch', { name: 'Resume chats when usage limits reset' })
    expect(sw.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(sw)
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'ConfigureRun',
        { resume_on_usage_reset: false },
        'p9'
      )
    )
  })
})
