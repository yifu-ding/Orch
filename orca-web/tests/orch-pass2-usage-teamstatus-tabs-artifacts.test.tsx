import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConfirmationDialogProvider } from '@/components/dismiss/confirmation/confirmation-dialog'
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/dropdown-menu'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { i18n } from '@/i18n/i18n'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { useAppStore } from '@/store'
import {
  mapOrchRateLimits,
  readOrchUsage,
  resetOrchUsageStateForTests,
  subscribeOrchUsage,
  type OrchUsageState
} from '@/web/orch-bridge/orch-rate-limits-api'
import { createOrchSkillsPreloadApi } from '@/web/orch-bridge/orch-skills-accounts-api'
import {
  buildRosterFromStateSnapshot,
  stripOrchMarkdown
} from '@/web/orch-bridge/orch-roster'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import { ProviderSegment } from '@/components/status-bar/usage/StatusBarProviderSegment'
import { StatusBarUsageMenuPanel } from '@/components/status-bar/usage/StatusBarUsageMenuPanel'
import {
  OrchTeamStatusModal,
  resolveAgentAssignmentSummary
} from '@/web/orch-ui/OrchTeamStatusModal'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import {
  extractOrchNotifications,
  resetOrchActivityInboxStateForTests
} from '@/components/activity/inbox/orch-activity-notifications'
import { OrchActivityInbox } from '@/components/activity/inbox/OrchActivityInbox'
import { OrchTabBarBatchCloseMenu } from '@/components/tab-bar/pane-actions/OrchCloseTabItems'
import { TabGroupStripActions } from '@/components/tab-group/panel/TabGroupStripActions'
import { NativeChatPaneHeader } from '@/components/native-chat/pane/actions/NativeChatPaneHeader'
import ArtifactsPage from '@/components/artifacts/ArtifactsPage'
import { ArtifactMark } from '@/components/artifacts/ArtifactMark'
import { FileExplorerRowContextMenu } from '@/components/right-sidebar/file-explorer/panel/file-explorer-row-context-menu'

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

async function setUiLang(lang: 'en' | 'zh'): Promise<void> {
  await act(async () => {
    await i18n.changeLanguage(lang)
  })
}

describe('Pass 2 Pkg 3 — Usage, Team Status, Roster/Backup, Single Mobile Menu & Artifacts', () => {
  const originalFetch = globalThis.fetch
  const prevAppState = useAppStore.getState()

  beforeEach(async () => {
    setOrchWebFlags(true)
    resetOrchActivityInboxStateForTests()
    resetOrchUsageStateForTests()
    await setUiLang('en')
    window.history.replaceState({}, '', '/proxy/8766/')
  })

  afterEach(async () => {
    cleanup()
    globalThis.fetch = originalFetch
    resetOrchActivityInboxStateForTests()
    resetOrchUsageStateForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
    await setUiLang('en')
    useAppStore.setState(prevAppState)
    window.history.replaceState({}, '', '/')
  })

  it('maps 5h/7d rate-limit windows and unavailable states cleanly into native UsageRosterPanel and includes qwen-code skill owner', async () => {
    const state = mapOrchRateLimits({
      providers: [
        { backend: 'codex', label: 'Codex', installed: true, binary_path: '/bin/codex', version: '1', logged_in: true, active_account_id: 'a1', accounts: [{ id: 'a1', label: 'Main', active: true }] },
        { backend: 'claude', label: 'Claude', installed: true, binary_path: '/bin/claude', version: '1', logged_in: true, active_account_id: 'c1', accounts: [{ id: 'c1', label: 'Pro', active: true }] },
        { backend: 'agy', label: 'Antigravity', installed: true, binary_path: '/bin/agy', version: '1', logged_in: true, active_account_id: 'g1', accounts: [{ id: 'g1', label: 'G', active: true }] },
        { backend: 'opencode', label: 'OpenCode', installed: true, binary_path: '/bin/oc', version: '1', logged_in: false, active_account_id: '', accounts: [] },
        { backend: 'qwen', label: 'Qwen Code', installed: true, binary_path: '/bin/qwen', version: '1', logged_in: true, active_account_id: '', accounts: [] },
        { backend: 'qoder', label: 'Qoder', installed: true, binary_path: '/bin/qoder', version: '1', logged_in: true, active_account_id: '', accounts: [] }
      ],
      usage: {
        codex: {
          plan: 'Plus',
          logged_in: true,
          session: { used_percent: 42, window_minutes: 300 },
          weekly: { used_percent: 18, window_minutes: 10080 },
          updated_at: 1000
        },
        claude: {
          plan: 'Max',
          logged_in: true,
          session: { used_percent: 61, window_minutes: 300 },
          weekly: { used_percent: 25, window_minutes: 10080 },
          // Subscription CLIs must not synthesize fake `tok today` apiSpend chips
          api_spend: { day: '2026-12-26', tokens: 482000, cost_usd: null, prices_known: false, turns_today: 5 }
        },
        agy: { logged_in: true },
        opencode: { logged_in: false },
        qwen: { logged_in: true },
        qoder: { logged_in: true }
      }
    })

    // Case A: real 5h/7d % windows
    expect(state.codex?.status).toBe('ok')
    expect(state.codex?.session?.usedPercent).toBe(42)
    expect(state.codex?.session?.windowMinutes).toBe(300)
    expect(state.codex?.weekly?.usedPercent).toBe(18)
    expect(state.codex?.weekly?.windowMinutes).toBe(10080)
    expect(state.codex?.apiSpend).toBeUndefined()

    // Case B: Claude subscription quota windows without fake apiSpend chip
    expect(state.claude?.status).toBe('ok')
    expect(state.claude?.session?.usedPercent).toBe(61)
    expect(state.claude?.weekly?.usedPercent).toBe(25)
    expect(state.claude?.apiSpend).toBeUndefined()
    expect(state.claude?.usageMetadata?.apiKeyBilling).toBeUndefined()

    // Case C: logged in with no quota endpoint -> status unavailable (never 'ok' with empty sections)
    expect(state.antigravity?.status).toBe('unavailable')
    expect(state.antigravity?.error).toBe('Quota unavailable')
    expect(state.antigravity?.usageMetadata?.failureKind).toBe('usage-unavailable')

    // Case D: not signed in -> status unavailable + missing-credentials
    expect(state.opencodeGo?.status).toBe('unavailable')
    expect(state.opencodeGo?.error).toBe('Not signed in')
    expect(state.opencodeGo?.usageMetadata?.failureKind).toBe('missing-credentials')

    // Render ProviderSegments to verify real DOM output (5h/7d % + --)
    const { container } = render(
      <div>
        <ProviderSegment p={state.claude} mode="compact" display="used" />
        <ProviderSegment p={state.antigravity} mode="compact" display="used" />
      </div>
    )
    expect(container.textContent).toContain('61%')
    expect(container.textContent).not.toContain('tok today')
    expect(container.textContent).toContain('--')

    // Verify StatusBarUsageMenuPanel renders native Orca UsageRosterPanel (zero custom orch panel / tok today)
    useAppStore.setState({ rateLimits: state })
    const manageSpy = vi.fn()
    cleanup()
    render(
      <TooltipProvider>
        <DropdownMenu open>
          <DropdownMenuContent>
            <StatusBarUsageMenuPanel
              controller={{
                anyFetching: false,
                canSignInFromUsageRow: () => false,
                handleManageAccounts: manageSpy,
                handleOpenProviderAccounts: vi.fn(),
                handleRefresh: vi.fn(),
                handleRefreshProvider: vi.fn(async () => {}),
                handleUsageDetails: vi.fn(),
                isProviderRefreshing: () => false,
                isRefreshing: false,
                ownerUsage: state,
                remoteOwner: null,
                rosterProviders: [state.codex!, state.claude!, state.antigravity!],
                statusBarUsageMode: 'verbose',
                usageMachine: undefined,
                usagePercentageDisplay: 'used'
              } as never}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>
    )

    expect(document.querySelector('[data-orch-usage-menu-panel="true"]')).toBeNull()
    expect(document.querySelector('[data-orch-local-cli-usage-summary="true"]')).toBeNull()
    expect(document.body.textContent).not.toContain('tok today')
    expect(document.body.textContent).toContain('42%')
    expect(document.body.textContent).toContain('61%')
    expect(screen.getByText('Manage Accounts…')).toBeTruthy()

    // Skill discovery includes 'qwen-code'
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ skills: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    ) as typeof fetch
    const skillsApi = createOrchSkillsPreloadApi()
    const discovered = await skillsApi.discover?.({} as never)
    expect(discovered?.sources.some((s) => s.owner === 'qwen-code')).toBe(true)
  })

  it('strips Markdown in roster previews, deduplicates Team Status ASSIGNMENT, and localizes EN/ZH cleanly', async () => {
    expect(stripOrchMarkdown('*总判定：PASS')).toBe('总判定：PASS')
    expect(stripOrchMarkdown('**总判定**：PASS')).toBe('总判定：PASS')
    expect(stripOrchMarkdown('## Summary of `calc.py` and [Report](docs/r.md)')).toBe(
      'Summary of calc.py and Report'
    )
    expect(stripOrchMarkdown('2 * 3 = 6 in C# #42 foo_bar')).toBe('2 * 3 = 6 in C# #42 foo_bar')

    const snapshot: Record<string, unknown> = {
      version: 2,
      paused: false,
      run: { id: 'r1', project: 'demo', goal: '# Goal\nShip calculator CLI with unit tests' },
      milestone_board: {
        milestones: [{ id: 'm1', title: 'Core CLI', status: 'current' }]
      },
      agents: {
        manager: {
          role: 'manager',
          status: 'idle',
          choice: { backend: 'claude', model_id: 'claude-sonnet-4-6' },
          summary_phrase: 'Run verification complete: CL...'
        },
        'worker-1': {
          role: 'worker',
          tier: 'fast',
          status: 'idle',
          choice: { backend: 'codex', model_id: 'codex.ali.gpt-5.4', effort: 'high', name: 'backup-1' },
          summary_phrase: '*总判定：PASS',
          switch: { target: { model_id: 'claude/opus' }, reason: 'backup' },
          model_history: [
            {
              at: 1700000500,
              model: 'codex.ali.gpt-5.4',
              reason: 'backup',
              detail: 'Primary binary missing'
            }
          ]
        },
        'critic-1': {
          role: 'critic',
          paired_with: 'worker-1',
          status: 'idle',
          choice: { backend: 'qwen', model_id: 'qwen3.8-flash' }
        },
        monitor: {
          role: 'monitor',
          status: 'idle',
          choice: { backend: 'qwen', model_id: 'qwen3.8-flash' }
        }
      },
      turns: {
        manager: {
          reply: {
            split_summary: {
              phrase: 'Run verification complete: CL...',
              sentence: 'Run verification complete: CLI calculator verified PASS'
            }
          }
        },
        'critic-1': {
          reply: {
            split_summary: {
              phrase: 'Old review reply',
              sentence: 'Old review reply should never become ASSIGNMENT'
            }
          }
        }
      },
      work_board: {
        items: {
          done1: {
            id: 'done1',
            title: 'Old finished task',
            status: 'done',
            assignees: ['worker-1', 'critic-1']
          },
          active1: {
            id: 'active1',
            title: 'Implement parser',
            status: 'in_progress',
            assignees: ['worker-2']
          }
        }
      },
      gates: {},
      jobs: {}
    }

    const roster = buildRosterFromStateSnapshot(snapshot)
    const w1 = roster.find((m) => m.id === 'worker-1')!
    expect(w1.summary_phrase).toBe('总判定：PASS')
    expect(w1.on_backup).toBe(true)
    expect(w1.switching_model).toBe('claude/opus')
    expect(w1.switch_reason).toBe('backup')
    expect(w1.queued_model).toBe('')

    // Manager ASSIGNMENT uses goal + milestone + board counts (never turns.manager.reply!)
    const manager = roster.find((m) => m.id === 'manager')!
    const managerAssign = resolveAgentAssignmentSummary(manager, snapshot)
    expect(managerAssign).toContain('Ship calculator CLI with unit tests')
    expect(managerAssign).toContain('Milestone: Core CLI')
    expect(managerAssign).toContain('1 active · 1/2 done')
    expect(managerAssign).not.toContain('Run verification complete')

    // Done work_board cards are excluded; critic does NOT fall back to turns['critic-1'].reply
    const critic = roster.find((m) => m.id === 'critic-1')!
    expect(resolveAgentAssignmentSummary(critic, snapshot)).toBeNull()

    // Support role gets standing duty summary
    const monitor = roster.find((m) => m.id === 'monitor')!
    expect(resolveAgentAssignmentSummary(monitor, snapshot)).toContain('Standing watch')

    // Hydrate hub and render Team Roster + Team Status + Activity Inbox
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return Response.json({
          ok: true,
          active_project_id: 'demo',
          projects: [
            {
              id: 'demo',
              name: 'Demo',
              workspace: '/ws/demo',
              run_id: 'r1',
              run_dir: '/ws/demo/.orch/runs/demo/r1',
              is_git: true,
              branch: 'main',
              paused: false,
              has_orch_run: true,
              mode: 'local',
              roster
            }
          ]
        })
      }
      if (url.includes('/api/state')) return Response.json(snapshot)
      if (url.includes('/api/hub/accounts')) return Response.json({ ok: true, providers: [], channels: [] })
      return Response.json({ ok: true })
    }) as typeof fetch

    await act(async () => {
      await refreshOrchHubWorkspaces()
      await refreshOrchProjectState('demo')
    })

    // 1. Streamlined Pass-3 Model Card shows Harness Icon + Clean Model Name + Effort,
    //    omits summary/input preview text, and preserves Backup + Switching to backup pills
    render(
      <TooltipProvider>
        <OrchTeamRosterSection />
      </TooltipProvider>
    )
    const w1Card = screen.getByTestId('orch-roster-agent-worker-1')
    expect(w1Card.textContent).not.toContain('总判定：PASS')
    expect(w1Card.textContent).not.toContain('*总判定：PASS')
    const w1ModelRow = w1Card.querySelector('[data-orch-model-row="worker-1"]')
    expect(w1ModelRow?.querySelector('[data-agent-icon="codex"]')).toBeTruthy()
    expect(w1ModelRow?.textContent).toContain('gpt-5.4 high')
    const w1EffortEl = w1ModelRow?.querySelector('[data-orch-model-effort="high"]')
    expect(w1EffortEl).toBeTruthy()
    expect(w1EffortEl?.className).toBe('')
    expect(screen.getByTestId('orch-agent-status-worker-1').getAttribute('data-orch-status')).toBe('switching')
    expect(w1Card.querySelector('[data-orch-backup-badge="true"]')?.textContent).toBe('Backup')
    expect(w1Card.querySelector('[data-orch-switching-backup="true"]')?.textContent).toContain(
      'Switching to backup · opus'
    )

    // 2. Activity notifications emit backup failover items (EN & ZH)
    const hubSnap = {
      activeProject: { id: 'demo', name: 'Demo', roster } as never,
      activeProjectId: 'demo',
      stateSnapshotsByProject: { demo: snapshot }
    }
    const enNotes = extractOrchNotifications(hubSnap)
    expect(enNotes.some((n) => n.title.includes('switched to backup gpt-5.4'))).toBe(true)
    expect(enNotes.some((n) => n.title.includes('failing over to opus'))).toBe(true)

    cleanup()
    await setUiLang('zh')
    render(
      <TooltipProvider>
        <OrchTeamStatusModal open projectId="demo" />
        <OrchActivityInbox readFilter="all" setReadFilter={() => {}} />
      </TooltipProvider>
    )
    expect(screen.getByText('团队状态')).toBeTruthy()
    expect(screen.getByText('刷新')).toBeTruthy()
    expect(screen.getAllByText('暂无活动任务')).toHaveLength(2)
    expect(screen.getByText('监控活跃执行者与后台任务')).toBeTruthy()
    expect(screen.getByText('worker-1 已切换至备用模型 gpt-5.4')).toBeTruthy()
    // Team Status still displays stripped Markdown report text cleanly
    const w1Report = document.querySelector('[data-orch-last-report="worker-1"]')
    expect(w1Report?.textContent).toContain('总判定：PASS')
    expect(w1Report?.textContent).not.toContain('*总判定：PASS')

    // Duplicate secondary line suppression: when manager assignment_summary equals prefix of last_report
    cleanup()
    await setUiLang('en')
    const dupSnapshot: Record<string, unknown> = {
      ...snapshot,
      agents: {
        manager: {
          role: 'manager',
          status: 'idle',
          assignment_summary: 'Verify calculator CLI tests',
          summary_phrase: 'Verify calculator CLI...',
          last_report: 'Verify calculator CLI tests',
          choice: { backend: 'claude', model_id: 'claude-sonnet-4-6' }
        }
      }
    }
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return Response.json({
          ok: true,
          active_project_id: 'demo',
          projects: [
            {
              id: 'demo',
              name: 'Demo',
              workspace: '/ws/demo',
              run_id: 'r1',
              run_dir: '/ws/demo/.orch/runs/demo/r1',
              is_git: true,
              branch: 'main',
              paused: false,
              has_orch_run: true,
              mode: 'local',
              roster: buildRosterFromStateSnapshot(dupSnapshot)
            }
          ]
        })
      }
      return Response.json(dupSnapshot)
    }) as typeof fetch
    await act(async () => {
      await refreshOrchHubWorkspaces()
      await refreshOrchProjectState('demo')
    })
    render(
      <TooltipProvider>
        <OrchTeamStatusModal open projectId="demo" />
      </TooltipProvider>
    )
    expect(document.querySelector('[data-orch-last-report="manager"]')).toBeNull()
  })

  it('hides standalone Tab actions on mobile (<768px) and merges batch-close items into TabGroupPaneActionsMenu', async () => {
    const closeUnifiedTab = vi.fn()
    useAppStore.setState({
      groupsByWorktree: {
        'wt-m': [{ id: 'g1', worktreeId: 'wt-m', activeTabId: 'tab-1', tabOrder: ['tab-1', 'tab-2'] }] as never
      },
      unifiedTabsByWorktree: {
        'wt-m': [
          {
            id: 'tab-1',
            entityId: 'orch:demo:manager',
            groupId: 'g1',
            worktreeId: 'wt-m',
            contentType: 'agent-session',
            label: 'Manager',
            isPinned: false,
            isPreview: false
          },
          {
            id: 'tab-2',
            entityId: 'file-a',
            groupId: 'g1',
            worktreeId: 'wt-m',
            contentType: 'editor',
            label: 'notes.md',
            isPinned: false,
            isPreview: false
          }
        ] as never
      },
      openFiles: [{ id: 'file-a', isDirty: false, filePath: '/ws/demo/notes.md' }] as never,
      closeUnifiedTab
    })

    const { rerender } = render(
      <TooltipProvider>
        <ConfirmationDialogProvider>
          <OrchTabBarBatchCloseMenu worktreeId="wt-m" groupId="g1" activeUnifiedTabId="tab-1" />
          <TabGroupStripActions
            worktreeId="wt-m"
            groupId="g1"
            isFocused={true}
            hasSplitGroups={false}
          />
          <NativeChatPaneHeader
            tabId="tab-1"
            worktreeId="wt-m"
            groupId="g1"
            nativeChat={{ sessionId: 'orch:demo:manager', agent: 'claude' }}
            focused={true}
            colorScheme="light"
          />
        </ConfirmationDialogProvider>
      </TooltipProvider>
    )

    // Standalone desktop Tab actions trigger is hidden on <768px via `hidden md:inline-flex`
    const standaloneTrigger = document.querySelector('[data-orch-tab-actions-trigger="true"]')
    expect(standaloneTrigger?.className).toContain('hidden')
    expect(standaloneTrigger?.className).toContain('md:inline-flex')

    // On mobile (<768px) with single group, TabGroupStripActions hides so bottom `More` is the sole `...` trigger
    const stripActions = document.querySelector('.group\\/strip-actions')
    expect(stripActions?.className).toContain('max-md:hidden')
    expect(document.querySelector('[data-pane-actions-menu-trigger]')).toBeNull()

    // NativeChatPaneHeader hides on mobile (<768px) and adds pill backdrop on desktop
    const paneHeader = document.querySelector('.pane-title-bar')
    expect(paneHeader?.className).toContain('max-md:hidden')
    const paneHeaderActions = document.querySelector('.pane-title-actions')
    expect(paneHeaderActions?.className).toContain('bg-background/85')

    // When split groups exist on desktop, Pane Actions trigger carries all 4 batch-close items + safety note
    rerender(
      <TooltipProvider>
        <ConfirmationDialogProvider>
          <OrchTabBarBatchCloseMenu worktreeId="wt-m" groupId="g1" activeUnifiedTabId="tab-1" />
          <TabGroupStripActions
            worktreeId="wt-m"
            groupId="g1"
            isFocused={true}
            hasSplitGroups={true}
          />
        </ConfirmationDialogProvider>
      </TooltipProvider>
    )
    const paneTrigger = document.querySelector('[data-pane-actions-menu-trigger]') as HTMLButtonElement
    expect(paneTrigger).toBeTruthy()
    fireEvent.pointerDown(paneTrigger)
    fireEvent.click(paneTrigger)

    expect(await screen.findByText('Close Saved')).toBeTruthy()
    expect(screen.getByText('Close Agent Tabs')).toBeTruthy()
    expect(screen.getByText('Close Others')).toBeTruthy()
    expect(screen.getByText('Close All')).toBeTruthy()
    expect(screen.getByText('Closing tabs never stops or closes running agents')).toBeTruthy()

    fireEvent.click(screen.getByText('Close Saved'))
    expect(closeUnifiedTab).toHaveBeenCalledWith('tab-2', {
      recordClose: 'user',
      preserveAgentSession: true
    })
  })

  it('adds Artifact context menu items for .md/.html files and sends debounced q + limit in ArtifactsPage (EN & ZH)', async () => {
    const fileQueries: string[] = []
    let manifestContent: string | undefined = JSON.stringify(['docs/report.md'])
    const openArtifactsSpy = vi.fn()
    useAppStore.setState({ openArtifactsPage: openArtifactsSpy })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      const route = url.pathname.replace(/^.*\/api\//, '')
      if (route === 'hub/workspaces') {
        return Response.json({
          ok: true,
          active_project_id: 'demo',
          projects: [
            {
              id: 'demo',
              name: 'Demo',
              workspace: '/ws/demo',
              run_id: 'r1',
              run_dir: '/ws/demo/.orch/runs/demo/r1',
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
      if (route === 'state') return Response.json({ agents: {}, work_board: { items: {} } })
      if (route === 'files') {
        fileQueries.push(url.search)
        const q = url.searchParams.get('q') ?? ''
        const list = q.includes('deep')
          ? ['docs/deep-report.html']
          : ['docs/report.md', 'docs/deep-report.html', 'src/index.ts']
        return Response.json({ files: list })
      }
      if (route === 'file' && url.searchParams.get('path') === '.orch/artifacts.json') {
        return manifestContent
          ? Response.json({ content: manifestContent, sha256: 'abc' })
          : Response.json({}, { status: 404 })
      }
      if (route === 'file') {
        return Response.json({ content: '# Report Content' })
      }
      if (route === 'file-save') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.path === '.orch/artifacts.json') manifestContent = body.content
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    // 1. FileExplorerRowContextMenu shows Unmark Artifact + View in Artifacts for marked .md
    const mdNode = {
      name: 'report.md',
      path: '/ws/demo/docs/report.md',
      relativePath: 'docs/report.md',
      isDirectory: false
    } as never
    render(
      <TooltipProvider>
        <ContextMenu>
          <ContextMenuTrigger>
            <div>row-md</div>
          </ContextMenuTrigger>
          <FileExplorerRowContextMenu
            node={mdNode}
            isExpanded={false}
            deleteShortcutLabel="Del"
            connectionId={null}
            runtimeDownloadContext={null}
            canCollapseFolderSubtree={false}
            targetDir="/ws/demo/docs"
            targetDepth={1}
            selectionSize={1}
            onViewFile={vi.fn()}
            onCopyPaths={vi.fn()}
            onStartNew={vi.fn()}
            onStartRename={vi.fn()}
            onDuplicate={vi.fn()}
            onAddFolderAsProject={vi.fn()}
            canAddAsProject={false}
            onOpenInTerminal={vi.fn()}
            onRequestDelete={vi.fn()}
            onCollapseFolderSubtree={vi.fn()}
            onFindInFolder={vi.fn()}
          />
        </ContextMenu>
      </TooltipProvider>
    )
    fireEvent.contextMenu(screen.getByText('row-md'))
    expect(await screen.findByText('Unmark Artifact')).toBeTruthy()
    fireEvent.click(screen.getByText('View in Artifacts'))
    expect(openArtifactsSpy).toHaveBeenCalledTimes(1)

    // 2. ArtifactsPage passes debounced q + limit=1000 and localizes reactively in ZH
    cleanup()
    render(
      <TranslationScopeProvider>
        <ArtifactMark project="demo" path="docs/report.md" />
        <ArtifactsPage />
      </TranslationScopeProvider>
    )
    await screen.findByText('docs/report.md')
    fireEvent.click(screen.getByRole('button', { name: /Mark File as Artifact/i }))
    const input = await screen.findByLabelText('Search files')
    fireEvent.change(input, { target: { value: 'deep' } })
    await waitFor(
      () => {
        expect(fileQueries.some((q) => q.includes('q=deep') && q.includes('limit=1000'))).toBe(true)
      },
      { timeout: 1500 }
    )
    expect((await screen.findAllByText('docs/deep-report.html')).length).toBeGreaterThanOrEqual(1)

    await setUiLang('zh')
    expect(screen.getByRole('heading', { name: '交付物' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '完成' })).toBeTruthy()
  })

  it('schedules a single 1500ms self-healing follow-up readOrchUsage retry when initial cold load has zero usage metrics', async () => {
    vi.useFakeTimers()
    let accountsCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('api/hub/accounts')) {
        accountsCalls += 1
        return new Response(
          JSON.stringify({
            ok: true,
            providers: [
              {
                backend: 'claude',
                label: 'Claude',
                installed: true,
                binary_path: '/bin/claude',
                version: '1.0',
                logged_in: true,
                active_account_id: 'c1',
                accounts: [{ id: 'c1', label: 'Local CLI session', active: true }]
              }
            ],
            usage: {
              claude:
                accountsCalls === 1
                  ? { logged_in: true }
                  : {
                      logged_in: true,
                      plan: 'Pro',
                      session: { used_percent: 35, window_minutes: 300 },
                      weekly: { used_percent: 12, window_minutes: 10080 }
                    }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const received: OrchUsageState[] = []
    const unsub = subscribeOrchUsage((st) => received.push(st))
    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(accountsCalls).toBe(1)
      expect(received[received.length - 1]?.claude?.status).toBe('unavailable')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600)
      })
      expect(accountsCalls).toBe(2)
      expect(received[received.length - 1]?.claude?.status).toBe('ok')
      expect(received[received.length - 1]?.claude?.session?.usedPercent).toBe(35)
      expect(received[received.length - 1]?.claude?.weekly?.usedPercent).toBe(12)

      // Once hydrated (or retried), does not spam extra 1.5s retries
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(accountsCalls).toBe(2)
      await readOrchUsage()
    } finally {
      unsub()
    }
  })
})
