import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { i18n } from '@/i18n/i18n'
import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import {
  OrchMemberModelPicker,
  orchPickerEntries
} from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import { NativeChatContextUsageRing } from '@/components/native-chat/usage/NativeChatContextUsageRing'
import {
  OrchAgentControls,
  OrchSwitchModelDialog,
  OrchTeamActions,
  filterOrchPickerModels,
  normalizeOrchProviderLabel
} from '@/web/orch-ui/OrchAgentControls'
import { OrchProviderAccountsSection } from '@/web/orch-ui/OrchProviderAccountsSection'
import { OrchProjectSetupCard } from '@/web/orch-ui/OrchProjectSetupCard'
import { OrchAddProjectModal } from '@/web/orch-ui/OrchAddProjectModal'
import {
  OrchContextCompactionCard,
  OrchResumeOnUsageResetRow
} from '@/components/settings/orch/OrchContextCompactionCard'
import { AgentCacheTimerSection } from '@/components/settings/agents/behavior/AgentCacheTimerSection'
import { AgentLaunchSettingsSection } from '@/components/settings/agents/launch/AgentLaunchSettingsSection'
import { GeneralUpdateSettingsSection } from '@/components/settings/updates/GeneralUpdateSettingsSection'
import { renderProjectSettingsSections } from '@/components/settings/page/settings-project-section-renderer'
import { clearOrchModelsCache, type OrchModelEntry } from '@/web/orch-bridge/orch-skills-accounts-api'
import { buildRosterFromStateSnapshot, type OrchRosterMember } from '@/web/orch-bridge/orch-roster'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import type { GlobalSettings } from '../src/shared/settings/global-settings-types'
import { useAppStore } from '@/store'

const COMPACT_BUTTON_SIZES = new Set([
  'toolbar',
  'xs',
  'xs-tight',
  'xs-compact',
  'icon-toolbar',
  'icon-xs'
])

function assertCompactButtonGeometry(container: ParentNode, contextLabel: string): void {
  const buttons = Array.from(container.querySelectorAll<HTMLElement>('button[data-slot="button"]'))
  expect(buttons.length, `${contextLabel}: expected at least one button`).toBeGreaterThan(0)
  for (const btn of buttons) {
    const size = btn.getAttribute('data-size') ?? ''
    expect(
      COMPACT_BUTTON_SIZES.has(size),
      `${contextLabel}: button "${btn.textContent?.trim() || btn.getAttribute('aria-label') || ''}" has non-compact data-size="${size}"`
    ).toBe(true)
  }
}

const CATALOG_MODELS: OrchModelEntry[] = [
  {
    id: 'claude/anthropic/claude-opus-4-6',
    backend: 'claude',
    harness_label: 'Claude',
    provider: 'Anthropic',
    model: 'claude-opus-4-6',
    efforts: ['low', 'medium', 'high', 'max'],
    default_effort: 'high',
    available: true
  },
  {
    id: 'claude/anthropic/claude-sonnet-4-6',
    backend: 'claude',
    harness_label: 'Claude',
    provider: 'Anthropic',
    model: 'claude-sonnet-4-6',
    efforts: ['low', 'medium', 'high', 'max'],
    default_effort: 'medium',
    available: true
  },
  {
    id: 'codex/openai/gpt-5.4',
    backend: 'codex',
    harness_label: 'Codex',
    provider: 'OpenAI',
    model: 'gpt-5.4',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    default_effort: 'medium',
    available: true
  }
]

const mockState = vi.hoisted(() => ({
  activeProjectId: 'p4',
  snapshot: {
    settings: {
      context_compact_threshold_pct: 85,
      auto_compact_threshold_pct: 30,
      idle_compact_after: 1800,
      stop_idle_after: 0,
      default_permission_mode: 'bypassPermissions',
      resume_on_usage_reset: true,
      auto_update: false
    },
    agents: {
      manager: {
        id: 'manager',
        role: 'manager',
        status: 'idle',
        cwd: '/ws/p4',
        choice: {
          backend: 'claude',
          model_id: 'claude/anthropic/claude-opus-4-6',
          effort: 'high'
        }
      },
      'worker-1': {
        id: 'worker-1',
        role: 'worker',
        tier: 'deep',
        status: 'fail',
        switching_model: 'codex/openai/gpt-5.4',
        cwd: '/ws/p4',
        choice: {
          backend: 'claude',
          model_id: 'claude/anthropic/claude-opus-4-6',
          effort: 'high'
        }
      }
    }
  } as Record<string, unknown>,
  projects: [] as Array<Record<string, unknown>>,
  refreshProject: vi.fn(async () => {}),
  orchFetchJson: vi.fn(
    (_route?: string, _opts?: Record<string, unknown>): Promise<unknown> =>
      Promise.resolve({ ok: true })
  ),
  sendOrchCommand: vi.fn(async (..._args: unknown[]) => ({ ok: true, data: { agent: 'worker-2' } }))
}))

vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    activeProjectId: mockState.activeProjectId,
    activeProject: mockState.projects[0] ?? null,
    projects: mockState.projects,
    groupedRoster: {
      manager: [],
      ordered: [],
      workerPairs: [],
      fixers: [],
      advisors: []
    },
    stateSnapshotsByProject: { [mockState.activeProjectId]: mockState.snapshot }
  }),
  getOrchHubSnapshot: () => ({
    activeProjectId: mockState.activeProjectId,
    activeProject: mockState.projects[0] ?? null,
    projects: mockState.projects,
    stateSnapshotsByProject: { [mockState.activeProjectId]: mockState.snapshot }
  }),
  refreshOrchProjectState: (...args: unknown[]) => mockState.refreshProject(...(args as [])),
  switchOrchHubProject: vi.fn(async () => {}),
  removeOrchHubProject: vi.fn(async () => {}),
  addOrchHubProject: vi.fn(async () => mockState.projects[0]),
  browseOrchHubDirectory: vi.fn(async () => ({ path: '/ws', parent: '/', entries: [] })),
  updateOrchProjectGoalLocal: vi.fn()
}))

vi.mock('@/web/orch-bridge/orch-url', async (orig) => {
  const actual = await orig<typeof import('@/web/orch-bridge/orch-url')>()
  return {
    ...actual,
    orchFetchJson: (route: string, opts?: Record<string, unknown>) =>
      mockState.orchFetchJson(route, opts),
    sendOrchCommand: (...args: unknown[]) => mockState.sendOrchCommand(...args)
  }
})

function wrap(node: React.ReactNode) {
  return render(
    <TranslationScopeProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </TranslationScopeProvider>
  )
}

describe('Task 79 — Pass-4 Slice B (Primary Model Confirm, Context Popover Cleanup, Settings De-clutter & Compact Buttons)', () => {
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
    nativeChatPermissionMode: 'full-access',
    promptCacheTimerEnabled: true,
    promptCacheTtlMs: 300_000
  } as GlobalSettings

  let roster: OrchRosterMember[]

  beforeEach(() => {
    vi.stubGlobal('__ORCH_WEB_SHELL__', true)
    vi.stubGlobal('api', {
      preflight: {
        detectAgents: vi.fn(async () => ['claude']),
        refreshAgents: vi.fn(async () => ({ agents: ['claude'] }))
      },
      platform: { get: () => ({ platform: 'linux' }) },
      updater: { check: vi.fn(async () => ({})), quitAndInstall: vi.fn(async () => ({ accepted: true })) }
    })
    setActiveOrchProjectId('p4', false)
    clearOrchModelsCache()
    mockState.refreshProject.mockClear()
    mockState.sendOrchCommand.mockReset().mockResolvedValue({ ok: true, data: { agent: 'worker-2' } })
    mockState.orchFetchJson.mockImplementation(async (route?: string) => {
      if (route === 'models') {
        return { models: CATALOG_MODELS, backup_preview: {} }
      }
      if (route === 'hub/accounts') {
        return {
          ok: true,
          providers: [
            {
              backend: 'claude',
              label: 'Claude CLI',
              installed: true,
              logged_in: true,
              binary_path: '/usr/bin/claude'
            }
          ],
          channels: [],
          naming_model: { backend: 'claude', model: 'claude-opus-4-6', effort: 'high' }
        }
      }
      return { ok: true }
    })
    roster = buildRosterFromStateSnapshot(mockState.snapshot)
    mockState.projects = [
      {
        id: 'p4',
        name: 'Project Four',
        workspace: '/ws/p4',
        paused: true,
        is_git: true,
        branch: 'main',
        goal: 'Ship Pass-4 polish',
        roster
      }
    ]
  })

  afterEach(async () => {
    cleanup()
    clearOrchModelsCache()
    useAppStore.setState(initialStore)
    setActiveOrchProjectId(null, false)
    await act(async () => {
      await i18n.changeLanguage('en')
    })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('1a. NativeChatSessionOptionPickers (OrchMemberModelPicker) stages primary model & effort until Confirm, and Cancel reverts without calling SwitchModel', async () => {
    const manager = roster.find((m) => m.id === 'manager')!
    wrap(
      <OrchMemberModelPicker
        projectId="p4"
        member={manager}
        initialModels={CATALOG_MODELS}
        isWorking={false}
        defaultOpen
      />
    )

    // Same-harness model click stages change without dispatching SwitchModel
    const sonnetOption = await screen.findByRole('option', { name: /claude-sonnet-4-6/i })
    fireEvent.click(sonnetOption)

    const confirmBar = await screen.findByTestId('orch-primary-model-confirm-bar')
    expect(confirmBar.textContent).toContain('claude-sonnet-4-6')
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()
    assertCompactButtonGeometry(confirmBar, 'OrchMemberModelPicker confirm bar')

    // Clicking Cancel reverts staged change and still does NOT dispatch SwitchModel
    fireEvent.click(screen.getByTestId('orch-primary-model-cancel'))
    await waitFor(() => {
      expect(screen.queryByTestId('orch-primary-model-confirm-bar')).toBeNull()
    })
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()

    // Cross-harness pick (Codex -> gpt-5.4) also stages cleanly and only sends SwitchModel on Confirm
    fireEvent.click(await screen.findByRole('tab', { name: /Codex/i }))
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5\.4/i }))

    const codexBar = await screen.findByTestId('orch-primary-model-confirm-bar')
    expect(codexBar.textContent).toContain('gpt-5.4')
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('orch-primary-model-confirm'))
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'SwitchModel',
        { agent: 'manager', model: 'codex/openai/gpt-5.4', effort: 'medium' },
        'p4'
      )
    )
    expect(mockState.refreshProject).toHaveBeenCalledWith('p4')
  })

  it('1b. OrchAgentControls Agent Settings & Switch Model modal require Confirm for primary switch, render fail/switching badges, and use compact buttons everywhere', async () => {
    const failedWorker: OrchRosterMember = {
      ...roster.find((m) => m.id === 'worker-1')!,
      status: 'fail',
      switching_model: 'codex/openai/gpt-5.4'
    }
    wrap(
      <OrchAgentControls
        projectId="p4"
        member={failedWorker}
        trigger={(open) => (
          <button type="button" onClick={open}>
            Open Settings
          </button>
        )}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }))
    const dialog = await screen.findByRole('dialog')

    // Lifecycle badges: fail (destructive) + switching (compactWarning)
    const statusBadge = screen.getByTestId('orch-agent-status-badge')
    expect(statusBadge.getAttribute('data-variant')).toBe('destructive')
    const switchingBadge = screen.getByTestId('orch-agent-switching-badge')
    expect(switchingBadge.getAttribute('data-variant')).toBe('compactWarning')

    assertCompactButtonGeometry(dialog, 'OrchAgentControls Agent Settings')

    // Opening inline model picker inside Agent Settings also stages until Confirm
    fireEvent.click(within(dialog).getByRole('button', { name: /claude-opus-4-6/i }))
    fireEvent.click(await screen.findByRole('option', { name: /claude-sonnet-4-6/i }))
    await screen.findByTestId('orch-primary-model-confirm-bar')
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('orch-primary-model-cancel'))
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()

    // Check OrchSwitchModelDialog compact footer buttons & staging
    cleanup()
    const onClose = vi.fn()
    wrap(
      <OrchSwitchModelDialog projectId="p4" member={failedWorker} onClose={onClose} />
    )
    const switchDialog = await screen.findByRole('dialog')
    assertCompactButtonGeometry(switchDialog, 'OrchSwitchModelDialog')

    // Change effort slider -> staged only, zero SwitchModel until Confirm switch
    const slider = await screen.findByRole('slider')
    fireEvent.keyDown(slider, { key: 'Home' })
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()

    fireEvent.click(within(switchDialog).getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
    expect(mockState.sendOrchCommand).not.toHaveBeenCalled()

    // Check AddAgent modal has compact Cancel + Add Agent buttons
    cleanup()
    wrap(<OrchTeamActions projectId="p4" />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }))
    const addDialog = await screen.findByRole('dialog')
    expect(within(addDialog).getByRole('button', { name: 'Cancel' })).toBeTruthy()
    assertCompactButtonGeometry(addDialog, 'AddAgent modal')
  })

  it('2. NativeChatContextUsageRing popover omits the verbose threshold explanation in both en and zh', async () => {
    i18n.addResourceBundle('en', 'translation', { orch: en.orch }, true, true)
    i18n.addResourceBundle('zh', 'translation', { orch: zh.orch }, true, true)

    wrap(
      <NativeChatContextUsageRing
        usage={{
          projectId: 'p4',
          agentId: 'manager',
          percentage: 42,
          usedTokens: 84_000,
          windowTokens: 200_000,
          rows: [],
          estimated: false
        }}
      />
    )
    fireEvent.click(screen.getByTestId('orch-context-usage-ring-trigger'))
    const controls = await screen.findByTestId('orch-context-usage-controls')
    expect(controls.textContent).not.toMatch(/Compacts an active turn when context hits/i)
    expect(controls.textContent).not.toMatch(/Auto-compacts when an active turn reaches/i)
    assertCompactButtonGeometry(controls, 'NativeChatContextUsageRing controls')

    await act(async () => {
      await i18n.changeLanguage('zh')
    })
    expect(controls.textContent).not.toContain('当活跃轮次的上下文达到此百分比时自动压缩')
    expect(controls.textContent).not.toContain('独立于空闲省 Token 压缩')
  })

  it('3. Settings sections render de-cluttered copy with zero verbose paragraphs, zero Orca leaks, and compact button geometry', async () => {
    i18n.addResourceBundle('zh', 'translation', { orch: zh.orch }, true, true)
    const updateSettings = vi.fn()

    const { container } = wrap(
      <div className="space-y-6">
        <OrchContextCompactionCard
          cacheTimer={
            <AgentCacheTimerSection settings={baseSettings} updateSettings={updateSettings} />
          }
        />
        <OrchResumeOnUsageResetRow />
        <AgentLaunchSettingsSection
          settings={baseSettings}
          updateSettings={updateSettings}
          hostScope={{ target: { kind: 'local' }, available: true }}
          renderPermissions={() => null}
        />
        <GeneralUpdateSettingsSection />
        <OrchProviderAccountsSection />
        {renderProjectSettingsSections({
          model: { activeSectionId: 'projects', settingsProjectList: [] },
          actions: { scrollToSection: vi.fn() }
        } as never)}
      </div>
    )

    await screen.findByText('Claude CLI')

    const textEn = container.textContent ?? ''
    // Verbose English paragraphs removed
    expect(textEn).not.toContain('Automatically fail over to configured Backup models')
    expect(textEn).not.toContain('Manage active turn context compaction')
    expect(textEn).not.toContain('Auto-discovers local CLI logins')
    expect(textEn).not.toContain('Manage workspaces attached to this Orch Hub')
    expect(textEn).not.toContain('After Claude’s cache expires, your next message resends')
    expect(textEn).not.toContain('Defaults for new agents on the selected host')
    expect(textEn).not.toContain('Set what agents can do without asking')
    // Zero visible Orca strings
    expect(textEn).not.toMatch(/\bOrca\b/)
    // Compact button geometry guardrail
    assertCompactButtonGeometry(container, 'Settings sections')

    // Verify in zh locale as well (specifically the prompt-cited verbose sentence is gone!)
    await act(async () => {
      await i18n.changeLanguage('zh')
    })
    const textZh = container.textContent ?? ''
    expect(textZh).not.toContain('当提供商配额或速率限制重置时，自动故障转移到已配置的备用模型或恢复轮次')
    expect(textZh).not.toMatch(/\bOrca\b/)

    // Also audit OrchProjectSetupCard & OrchAddProjectModal button geometry
    cleanup()
    const setupRender = wrap(<OrchProjectSetupCard open onOpenChange={vi.fn()} projectId="p4" />)
    const setupDialog = await screen.findByTestId('orch-project-setup-card')
    assertCompactButtonGeometry(setupDialog, 'OrchProjectSetupCard')
    setupRender.unmount()

    wrap(<OrchAddProjectModal />)
    act(() => {
      window.dispatchEvent(new CustomEvent('orch:open-add-project'))
    })
    const addProjDialog = await screen.findByRole('dialog')
    assertCompactButtonGeometry(addProjDialog, 'OrchAddProjectModal')
  })

  it('4. deduplicates configured vs discovered:* models with clean provider labels while preserving distinct multi-provider routes', async () => {
    const rawCatalog: OrchModelEntry[] = [
      {
        id: 'claude.claude-haiku-5-5-high',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        efforts: ['low', 'medium', 'high'],
        default_effort: 'high',
        available: true
      },
      {
        id: 'discovered:claude:claude-haiku-5-5',
        backend: 'claude',
        provider: 'discovered:claude:claude-haiku-5-5',
        model: 'claude-haiku-5-5',
        efforts: ['low', 'medium', 'high', 'max'],
        available: true
      },
      {
        id: 'claude.claude-opus-5-5-high',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        efforts: ['high'],
        default_effort: 'high',
        available: true
      },
      {
        id: 'discovered:claude:claude-opus-5-5',
        backend: 'claude',
        provider: '',
        model: 'claude-opus-5-5',
        efforts: ['low', 'medium', 'high', 'max'],
        available: true
      },
      {
        id: 'qwen.dashscope.qwen4-max',
        backend: 'qwen',
        provider: 'DashScope',
        model: 'qwen4-max',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        available: true
      },
      {
        id: 'qwen.tokenplan.qwen4-max',
        backend: 'qwen',
        provider: 'Token Plan',
        model: 'qwen4-max',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        available: true
      },
      {
        id: 'discovered:codex:gpt-5.4',
        backend: 'codex',
        provider: 'openai',
        model: 'gpt-5.4',
        available: true
      },
      {
        id: 'discovered:agy:gemini-3-pro',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-3-pro',
        available: true
      }
    ]

    expect(
      normalizeOrchProviderLabel({
        id: 'discovered:claude:claude-haiku-5-5',
        backend: 'claude',
        provider: 'discovered:claude:claude-haiku-5-5',
        model: 'claude-haiku-5-5'
      })
    ).toBe('Anthropic')
    expect(
      normalizeOrchProviderLabel({ id: 'x', backend: 'codex', provider: 'openai', model: 'gpt-5.4' })
    ).toBe('OpenAI')
    expect(
      normalizeOrchProviderLabel({ id: 'x', backend: 'agy', provider: 'google', model: 'gemini' })
    ).toBe('Google')
    expect(
      normalizeOrchProviderLabel({
        id: 'qwen4-max-qianwen',
        backend: 'claude',
        provider: '',
        model: 'qwen4-max',
        label: 'qwen4-max（CNY 10/30 /1M，千问）'
      })
    ).toBe('千问')
    expect(
      normalizeOrchProviderLabel({
        id: 'x',
        backend: 'claude',
        provider: '',
        model: 'ccs-claude-qianwenai--qwen3.8-max[1M]',
        label: 'qwen3.8-max（千问AI平台（按量付费））'
      })
    ).toBe('千问AI平台（按量付费）')
    expect(
      normalizeOrchProviderLabel({
        id: 'x',
        backend: 'claude',
        provider: '',
        model: 'ccs-claude-glm--glm-5.4[1m]',
        label: 'Ccs Claude Glm Glm 5.4 (1M context)'
      })
    ).toBe('glm')

    const deduped = filterOrchPickerModels(rawCatalog)
    const claudeRows = deduped.filter((m) => m.backend === 'claude')
    expect(claudeRows.map((m) => [m.id, m.provider, m.efforts])).toEqual([
      ['claude.claude-haiku-5-5-high', 'Anthropic', ['low', 'medium', 'high', 'max']],
      ['claude.claude-opus-5-5-high', 'Anthropic', ['high', 'low', 'medium', 'max']]
    ])

    // Multi-provider Qwen routes with distinct providers MUST both remain listed
    const qwenRows = deduped.filter((m) => m.backend === 'qwen')
    expect(qwenRows.map((m) => [m.id, m.provider])).toEqual([
      ['qwen.dashscope.qwen4-max', 'DashScope'],
      ['qwen.tokenplan.qwen4-max', 'Token Plan']
    ])

    // When the active agent uses a discovered:* ID, prefer the active ID while keeping clean provider label
    const activeDiscovered = filterOrchPickerModels(rawCatalog, 'discovered:claude:claude-haiku-5-5')
    const haikuWinner = activeDiscovered.find((m) => m.model === 'claude-haiku-5-5')
    expect(haikuWinner?.id).toBe('discovered:claude:claude-haiku-5-5')
    expect(haikuWinner?.provider).toBe('Anthropic')

    // Render OrchMemberModelPicker with duplicate rawCatalog -> single claude-haiku-5-5 row, clean "Anthropic", zero "discovered:" text
    const entries = orchPickerEntries(rawCatalog, ((_k: string, d?: string) => d ?? '') as never)
    const claudeEntry = entries.find((e) => e.agent === 'claude')
    const claudeModels = claudeEntry && 'models' in claudeEntry.catalog ? claudeEntry.catalog.models : []
    expect(claudeModels.map((m) => [m.label, m.description])).toEqual([
      ['claude-haiku-5-5', 'Anthropic'],
      ['claude-opus-5-5', 'Anthropic']
    ])

    const haikuMember: OrchRosterMember = {
      ...roster.find((m) => m.id === 'manager')!,
      model: 'claude.claude-haiku-5-5-high',
      model_name: 'claude-haiku-5-5',
      backend: 'claude',
      effort: 'high'
    }
    mockState.orchFetchJson.mockImplementation(async (route?: string) => {
      if (route === 'models') return { models: rawCatalog, backup_preview: {} }
      return { ok: true }
    })
    wrap(
      <OrchMemberModelPicker
        projectId="p4"
        member={haikuMember}
        initialModels={rawCatalog}
        isWorking={false}
        defaultOpen
      />
    )
    const haikuOptions = await screen.findAllByRole('option', { name: /claude-haiku-5-5/i })
    expect(haikuOptions).toHaveLength(1)
    expect(haikuOptions[0]!.textContent).toContain('Anthropic')
    expect(document.body.textContent).not.toContain('discovered:')
  })
})
