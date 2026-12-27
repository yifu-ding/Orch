import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { useAppStore } from '@/store'
import type { Tab, TabGroup } from '#shared/workspace-layout/tab-groups/tab-types'
import {
  buildRosterFromStateSnapshot,
  groupAndSortOrchRoster,
  orchSessionId,
  type OrchRosterMember
} from '@/web/orch-bridge/orch-roster'
import {
  clearOrchModelsCacheForTests,
  type OrchModelEntry
} from '@/web/orch-bridge/orch-skills-accounts-api'
import type { OrchHubProject, OrchHubStoreSnapshot } from '@/web/orch-bridge/orch-hub-store'

const mockState = vi.hoisted(() => {
  const emptyGrouped = { advisor: [], manager: [], workerPairs: [], support: [], ordered: [] }
  const hubListeners = new Set<() => void>()
  let hubSnapshot: OrchHubStoreSnapshot = {
    loaded: true,
    loading: false,
    error: null,
    activeProjectId: 'p1',
    projects: [],
    activeProject: null,
    groupedRoster: emptyGrouped,
    stateSnapshotsByProject: {}
  }
  return {
    sendOrchCommand: vi.fn(),
    orchFetchJson: vi.fn(),
    refreshOrchProjectState: vi.fn(),
    switchOrchHubProject: vi.fn(async (..._args: unknown[]) => null),
    hubListeners,
    getHubSnapshot: () => hubSnapshot,
    setHubSnapshot: (next: OrchHubStoreSnapshot) => {
      hubSnapshot = next
      for (const listener of hubListeners) listener()
    },
    subscribeHub: (listener: () => void) => {
      hubListeners.add(listener)
      return () => hubListeners.delete(listener)
    }
  }
})

vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  getOrchHubSnapshot: () => mockState.getHubSnapshot(),
  useOrchHubStore: () => mockState.getHubSnapshot(),
  subscribeOrchHubStore: (listener: () => void) => mockState.subscribeHub(listener),
  worktreeIdForOrchProject: (p: Pick<OrchHubProject, 'id' | 'workspace'>) =>
    `${p.id}::${p.workspace}`,
  refreshOrchProjectState: (...args: unknown[]) => mockState.refreshOrchProjectState(...args),
  switchOrchHubProject: (...args: unknown[]) => mockState.switchOrchHubProject(...args)
}))

vi.mock('@/web/orch-bridge/orch-url', () => ({
  orchFetchJson: (...args: unknown[]) => mockState.orchFetchJson(...args),
  sendOrchCommand: (...args: unknown[]) => mockState.sendOrchCommand(...args),
  orchWsUrl: () => new URL('ws://127.0.0.1/api/ws/terminal')
}))

import {
  OrchAgentControls,
  OrchNamingCard,
  OrchTeamActions,
  filterOrchPickerModels,
  findMatchingOrchModel,
  orchEffortDescriptor,
  orchModelLabel,
  resolveOrchModelEfforts
} from '@/web/orch-ui/OrchAgentControls'
import {
  OrchMemberModelPicker,
  orchPickerEntries
} from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import {
  buildOrchCenterViewEntityId,
  closeOrchAgentTabs
} from '@/web/orch-ui/orch-tab-actions'
import {
  getOrchTabHistoryDebugStateForTests,
  goBackOrchTabHistory,
  goForwardOrchTabHistory,
  resetOrchTabHistoryForTests,
  useOrchTabHistory
} from '@/web/orch-ui/orch-tab-history'
import { TitlebarLeftControls } from '@/app-shell/chrome/TitlebarLeftControls'
import { navigateWorktreeHistoryFromShortcut } from '@/hooks/app-commands/workspace-shortcut-ipc-bridge'
import type { AppChromeLayout } from '@/app-shell/chrome/use-app-chrome-layout'

function mount(node: React.ReactNode) {
  return render(
    <TranslationScopeProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </TranslationScopeProvider>
  )
}

function makeProject(
  id: string,
  workspace: string,
  members: OrchRosterMember[]
): OrchHubProject {
  return {
    id,
    name: id,
    workspace,
    run_id: `run-${id}`,
    run_dir: `${workspace}/.orch/runs/1`,
    is_git: true,
    branch: 'main',
    paused: false,
    has_orch_run: true,
    mode: 'local',
    roster: groupAndSortOrchRoster(members).ordered
  }
}

function setHubProjects(
  projects: OrchHubProject[],
  activeProjectId = projects[0]?.id ?? 'p1',
  stateSnapshotsByProject: Record<string, Record<string, unknown>> = {}
) {
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null
  mockState.setHubSnapshot({
    loaded: true,
    loading: false,
    error: null,
    activeProjectId: activeProject?.id ?? activeProjectId,
    projects,
    activeProject,
    groupedRoster: activeProject ? groupAndSortOrchRoster(activeProject.roster) : groupAndSortOrchRoster([]),
    stateSnapshotsByProject
  })
}

function makeTab(partial: Partial<Tab> & Pick<Tab, 'id' | 'worktreeId' | 'groupId' | 'contentType' | 'entityId'>): Tab {
  return {
    label: partial.label ?? partial.entityId,
    customLabel: null,
    color: null,
    isPinned: false,
    isPreview: false,
    createdAt: 1,
    lastFocusedAt: 1,
    ...partial
  } as Tab
}

function makeGroup(id: string, worktreeId: string, tabOrder: string[], activeTabId: string | null): TabGroup {
  return {
    id,
    worktreeId,
    tabOrder,
    activeTabId,
    recentTabIds: activeTabId ? [activeTabId] : []
  }
}

const sampleModels: OrchModelEntry[] = [
  {
    id: 'claude.anthropic.claude-sonnet-4-6-high',
    backend: 'claude',
    model: 'claude-sonnet-4-6',
    harness_label: 'Claude',
    default_effort: 'high',
    tier: 'fast',
    efforts: []
  },
  {
    id: 'claude.custom.claude-sonnet-4-6',
    backend: 'claude-proxy',
    model: 'claude-sonnet-4-6',
    provider: 'Bedrock',
    default_effort: 'medium',
    efforts: ['low', 'medium', 'high']
  },
  {
    id: 'codex.openai.gpt-5-codex',
    backend: 'codex',
    model: 'gpt-5-codex',
    harness_label: 'Codex',
    default_effort: 'medium',
    tier: 'deep',
    efforts: []
  },
  {
    id: 'qwen.alibaba.qwen3-coder',
    backend: 'qwen',
    model: 'qwen3-coder',
    harness_label: 'Qwen',
    efforts: []
  },
  {
    id: 'command.failover-probe',
    backend: 'command',
    model: 'fail',
    label: 'failover-probe'
  },
  {
    id: 'mock.synthetic-test',
    backend: 'mock',
    model: 'mock-model'
  }
]

const originalAppStoreState = useAppStore.getState()

beforeEach(() => {
  vi.stubGlobal('__ORCH_WEB_SHELL__', true)
  clearOrchModelsCacheForTests()
  vi.clearAllMocks()
  mockState.sendOrchCommand.mockResolvedValue({ ok: true, data: { agent: 'worker-2' } })
  mockState.refreshOrchProjectState.mockResolvedValue({})
  mockState.orchFetchJson.mockImplementation(async (subpath: string) => {
    if (subpath === 'models') return { models: sampleModels }
    if (subpath === 'hub/accounts') {
      return { naming_model: { backend: 'qwen', model: 'qwen3.8-flash', effort: '' } }
    }
    return {}
  })
  useAppStore.setState({
    activeView: 'terminal',
    activeWorktreeId: null,
    activeGroupIdByWorktree: {},
    groupsByWorktree: {},
    unifiedTabsByWorktree: {},
    openFiles: [],
    activeTabTypeByWorktree: {},
    activeFileIdByWorktree: {}
  })
  resetOrchTabHistoryForTests()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useAppStore.setState({
    activeView: originalAppStoreState.activeView,
    activeWorktreeId: originalAppStoreState.activeWorktreeId,
    activeGroupIdByWorktree: originalAppStoreState.activeGroupIdByWorktree,
    groupsByWorktree: originalAppStoreState.groupsByWorktree,
    unifiedTabsByWorktree: originalAppStoreState.unifiedTabsByWorktree,
    openFiles: originalAppStoreState.openFiles
  })
  resetOrchTabHistoryForTests()
})

describe('Module 4 #1: VS Code-style Tab History Stack, TitlebarLeftControls & Shortcuts', () => {
  it('tracks surfaces across tabs/views/projects, supports Back/Forward, and handles closed recoverable vs unrecoverable tabs', () => {
    const membersP1 = buildRosterFromStateSnapshot({
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } },
        'worker-1': { role: 'worker', status: 'idle', choice: { model_id: sampleModels[2]!.id, backend: 'codex', effort: 'medium' } }
      }
    })
    const membersP2 = buildRosterFromStateSnapshot({
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } }
      }
    })
    const p1 = makeProject('p1', '/ws/p1', membersP1)
    const p2 = makeProject('p2', '/ws/p2', membersP2)
    setHubProjects([p1, p2], 'p1')

    const wt1 = 'p1::/ws/p1'
    const wt2 = 'p2::/ws/p2'

    const boardTab = makeTab({
      id: 'tab-board',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'editor',
      entityId: buildOrchCenterViewEntityId('board')
    })
    const rubricsTab = makeTab({
      id: 'tab-rubrics',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'editor',
      entityId: buildOrchCenterViewEntityId('rubrics')
    })
    const managerTab = makeTab({
      id: 'tab-manager',
      worktreeId: wt1,
      groupId: 'g2',
      contentType: 'agent-session',
      entityId: orchSessionId('p1', 'manager')
    })
    const workerTab = makeTab({
      id: 'tab-worker-1',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'agent-session',
      entityId: orchSessionId('p1', 'worker-1')
    })
    const fileTab = makeTab({
      id: 'tab-file',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'editor',
      entityId: '/ws/p1/task-board.md'
    })
    const termTab = makeTab({
      id: 'tab-term',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'terminal',
      entityId: 'pty-1'
    })
    const p2ManagerTab = makeTab({
      id: 'tab-p2-manager',
      worktreeId: wt2,
      groupId: 'g-p2',
      contentType: 'agent-session',
      entityId: orchSessionId('p2', 'manager')
    })

    const activateTabSpy = vi.fn((tabId: string, opts?: { worktreeId?: string }) => {
      const st = useAppStore.getState()
      const wt = opts?.worktreeId ?? st.activeWorktreeId!
      const tab = (st.unifiedTabsByWorktree[wt] ?? []).find((t) => t.id === tabId)
      if (!tab) return
      useAppStore.setState({
        activeWorktreeId: wt,
        activeGroupIdByWorktree: { ...st.activeGroupIdByWorktree, [wt]: tab.groupId },
        groupsByWorktree: {
          ...st.groupsByWorktree,
          [wt]: (st.groupsByWorktree[wt] ?? []).map((g) =>
            g.id === tab.groupId ? { ...g, activeTabId: tabId } : g
          )
        }
      })
    })
    const focusGroupSpy = vi.fn((wt: string, groupId: string) => {
      const st = useAppStore.getState()
      useAppStore.setState({
        activeGroupIdByWorktree: { ...st.activeGroupIdByWorktree, [wt]: groupId }
      })
    })
    const openFileSpy = vi.fn((file: { filePath: string; relativePath: string; worktreeId: string }) => {
      const st = useAppStore.getState()
      const newTab = makeTab({
        id: `reopened-${file.filePath}`,
        worktreeId: file.worktreeId,
        groupId: 'g1',
        contentType: 'editor',
        entityId: file.filePath
      })
      useAppStore.setState({
        activeView: 'terminal',
        activeWorktreeId: file.worktreeId,
        unifiedTabsByWorktree: {
          ...st.unifiedTabsByWorktree,
          [file.worktreeId]: [...(st.unifiedTabsByWorktree[file.worktreeId] ?? []), newTab]
        },
        groupsByWorktree: {
          ...st.groupsByWorktree,
          [file.worktreeId]: (st.groupsByWorktree[file.worktreeId] ?? []).map((g) =>
            g.id === 'g1' ? { ...g, tabOrder: [...g.tabOrder, newTab.id], activeTabId: newTab.id } : g
          )
        }
      })
      return file.filePath
    })

    const setActiveTab = (
      worktreeId: string,
      groupId: string,
      activeTabId: string,
      tabsByWt: Record<string, Tab[]>,
      groupsByWt: Record<string, TabGroup[]>
    ) => {
      useAppStore.setState({
        activeView: 'terminal',
        activeWorktreeId: worktreeId,
        activeGroupIdByWorktree: {
          ...useAppStore.getState().activeGroupIdByWorktree,
          [worktreeId]: groupId
        },
        unifiedTabsByWorktree: tabsByWt,
        groupsByWorktree: {
          ...groupsByWt,
          [worktreeId]: (groupsByWt[worktreeId] ?? []).map((g) =>
            g.id === groupId ? { ...g, activeTabId } : g
          )
        },
        openFiles: [
          {
            id: '/ws/p1/task-board.md',
            filePath: '/ws/p1/task-board.md',
            relativePath: 'task-board.md',
            worktreeId: wt1,
            language: 'markdown',
            isDirty: false,
            mode: 'edit'
          } as never
        ],
        activateTab: activateTabSpy as never,
        focusGroup: focusGroupSpy as never,
        openFile: openFileSpy as never
      })
    }

    const baseTabs = {
      [wt1]: [boardTab, rubricsTab, managerTab, workerTab, fileTab, termTab],
      [wt2]: [p2ManagerTab]
    }
    const baseGroups = {
      [wt1]: [
        makeGroup('g1', wt1, ['tab-board', 'tab-rubrics', 'tab-worker-1', 'tab-file', 'tab-term'], 'tab-board'),
        makeGroup('g2', wt1, ['tab-manager'], 'tab-manager')
      ],
      [wt2]: [makeGroup('g-p2', wt2, ['tab-p2-manager'], 'tab-p2-manager')]
    }

    // Visit sequence: Board -> Rubrics -> Manager -> Worker-1 -> File -> Terminal -> Settings -> Project 2
    setActiveTab(wt1, 'g1', 'tab-board', baseTabs, baseGroups)
    setActiveTab(wt1, 'g1', 'tab-rubrics', baseTabs, baseGroups)
    setActiveTab(wt1, 'g2', 'tab-manager', baseTabs, baseGroups)
    setActiveTab(wt1, 'g1', 'tab-worker-1', baseTabs, baseGroups)
    setActiveTab(wt1, 'g1', 'tab-file', baseTabs, baseGroups)
    setActiveTab(wt1, 'g1', 'tab-term', baseTabs, baseGroups)
    useAppStore.setState({ activeView: 'settings' })
    setActiveTab(wt2, 'g-p2', 'tab-p2-manager', baseTabs, baseGroups)

    expect(getOrchTabHistoryDebugStateForTests().entries).toHaveLength(8)

    // Back from Project 2 -> Settings
    expect(goBackOrchTabHistory()).toBe(true)
    expect(useAppStore.getState().activeView).toBe('settings')

    // Close ephemeral terminal tab AND delete worker-1 from roster + close worker-1 tab,
    // AND close rubrics & file tabs (which ARE recoverable!).
    useAppStore.setState({
      unifiedTabsByWorktree: {
        [wt1]: [boardTab, managerTab],
        [wt2]: [p2ManagerTab]
      }
    })
    const p1WithoutWorker = makeProject('p1', '/ws/p1', [membersP1[0]!])
    setHubProjects([p1WithoutWorker, p2], 'p1')

    // Back from Settings: skips closed ephemeral terminal tab -> reopens closed workspace file task-board.md!
    expect(goBackOrchTabHistory()).toBe(true)
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: 'task-board.md', worktreeId: wt1 }),
      expect.anything()
    )

    // Back from File: skips deleted worker-1 chat (no longer in roster) -> focuses still-open Manager tab in g2!
    expect(goBackOrchTabHistory()).toBe(true)
    expect(focusGroupSpy).toHaveBeenCalledWith(wt1, 'g2')
    expect(activateTabSpy).toHaveBeenCalledWith('tab-manager', { worktreeId: wt1 })

    // Back from Manager: reopens closed orch-view::rubrics via openOrchCenterViewTab!
    expect(goBackOrchTabHistory()).toBe(true)
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: buildOrchCenterViewEntityId('rubrics'), worktreeId: wt1 }),
      expect.anything()
    )

    // Remove p2 from hub -> going forward all the way skips removed p2 cleanly!
    setHubProjects([p1WithoutWorker], 'p1')
    expect(goForwardOrchTabHistory()).toBe(true) // Manager
    expect(goForwardOrchTabHistory()).toBe(true) // File
    expect(goForwardOrchTabHistory()).toBe(true) // Settings
    // Next forward entry is removed p2 -> must return false and stay on Settings without getting stuck
    expect(goForwardOrchTabHistory()).toBe(false)
    expect(useAppStore.getState().activeView).toBe('settings')
  })

  it('wires TitlebarLeftControls Back/Forward buttons (visible even in Settings) and shortcut bridge in Orch Web mode', () => {
    const wt1 = 'p1::/ws/p1'
    const p1 = makeProject('p1', '/ws/p1', [])
    setHubProjects([p1], 'p1')
    const tabA = makeTab({
      id: 'tA',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'editor',
      entityId: buildOrchCenterViewEntityId('board')
    })
    const activateTabSpy = vi.fn()
    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: wt1,
      activeGroupIdByWorktree: { [wt1]: 'g1' },
      unifiedTabsByWorktree: { [wt1]: [tabA] },
      groupsByWorktree: { [wt1]: [makeGroup('g1', wt1, ['tA'], 'tA')] },
      activateTab: activateTabSpy as never
    })
    useAppStore.setState({ activeView: 'settings' })

    const layout: AppChromeLayout = {
      titlebarLeftControlsRef: { current: null },
      leftTitlebarChromeLayout: { isFloating: false } as AppChromeLayout['leftTitlebarChromeLayout'],
      isFullScreen: false,
      showSidebar: false,
      savedSidebarOpen: false,
      showTitlebarAppName: false,
      activeView: 'settings'
    } as AppChromeLayout

    mount(<TitlebarLeftControls layout={layout} />)

    const backBtn = screen.getByRole('button', { name: 'Go back' }) as HTMLButtonElement
    const forwardBtn = screen.getByRole('button', { name: 'Go forward' }) as HTMLButtonElement
    expect(backBtn.disabled).toBe(false)
    expect(forwardBtn.disabled).toBe(true)

    fireEvent.click(backBtn)
    expect(useAppStore.getState().activeView).toBe('terminal')
    expect(activateTabSpy).toHaveBeenCalledWith('tA', { worktreeId: wt1 })
    expect(forwardBtn.disabled).toBe(false)

    // Shortcut bridge drives Orch tab history forward back to Settings
    act(() => {
      navigateWorktreeHistoryFromShortcut('forward')
    })
    expect(useAppStore.getState().activeView).toBe('settings')
  })

  it('caps history at 60 entries and truncates forward stack on new navigation', () => {
    const wt1 = 'p1::/ws/p1'
    setHubProjects([makeProject('p1', '/ws/p1', [])], 'p1')
    const tabs: Tab[] = []
    for (let i = 0; i < 70; i++) {
      const tab = makeTab({
        id: `t-${i}`,
        worktreeId: wt1,
        groupId: 'g1',
        contentType: 'editor',
        entityId: `/ws/p1/file-${i}.md`
      })
      tabs.push(tab)
      useAppStore.setState({
        activeView: 'terminal',
        activeWorktreeId: wt1,
        activeGroupIdByWorktree: { [wt1]: 'g1' },
        unifiedTabsByWorktree: { [wt1]: tabs.slice() },
        groupsByWorktree: { [wt1]: [makeGroup('g1', wt1, tabs.map((t) => t.id), tab.id)] }
      })
    }
    expect(getOrchTabHistoryDebugStateForTests().entries).toHaveLength(60)
    expect(goBackOrchTabHistory()).toBe(true)
    expect(getOrchTabHistoryDebugStateForTests().index).toBe(58)

    // New visit truncates forward branch
    useAppStore.setState({ activeView: 'settings' })
    const debug = getOrchTabHistoryDebugStateForTests()
    expect(debug.index).toBe(debug.entries.length - 1)
    expect(goForwardOrchTabHistory()).toBe(false)
  })
})

describe('Module 2 #3: Manager Switch-Model UI, Synthetic Filtering, Deduping & Effort Fallbacks', () => {
  it('filters out synthetic command/mock backends unless active and deduplicates orchPickerEntries by agent', () => {
    const filtered = filterOrchPickerModels(sampleModels)
    expect(filtered.map((m) => m.id)).not.toContain('command.failover-probe')
    expect(filtered.map((m) => m.id)).not.toContain('mock.synthetic-test')

    // Preserves synthetic entry ONLY if it is the exact active model
    const withActiveSynthetic = filterOrchPickerModels(sampleModels, 'command.failover-probe')
    expect(withActiveSynthetic.map((m) => m.id)).toContain('command.failover-probe')
    expect(withActiveSynthetic.map((m) => m.id)).not.toContain('mock.synthetic-test')

    // Both `claude` and `claude-proxy` map to TuiAgent `'claude'` -> merged into a single entry!
    const t = ((_key: string, fallback: string) => fallback) as never
    const entries = orchPickerEntries(sampleModels, t)
    const claudeEntries = entries.filter((e) => e.agent === 'claude')
    expect(claudeEntries).toHaveLength(1)
    expect(claudeEntries[0]!.catalog.origin === 'probe' && claudeEntries[0]!.catalog.models).toHaveLength(2)
    // No `high · fast` description emitted on models
    const claudeModels = claudeEntries[0]!.catalog.origin === 'probe' ? claudeEntries[0]!.catalog.models : []
    for (const m of claudeModels) {
      expect(m.description ?? '').not.toMatch(/high\s*·\s*fast|fast|deep/i)
    }
  })

  it('uses clean human model labels without duplicating provider text into the label string', () => {
    const singleProvider = [sampleModels[0]!, sampleModels[2]!]
    expect(orchModelLabel(sampleModels[0]!, singleProvider)).toBe('claude-sonnet-4-6')
    expect(orchModelLabel(sampleModels[2]!, singleProvider)).toBe('gpt-5-codex')

    // Provider is shown in the subtle gray detail span next to the model name, never duplicated into label
    const multiProvider = [sampleModels[0]!, sampleModels[1]!]
    expect(orchModelLabel(sampleModels[1]!, multiProvider)).toBe('claude-sonnet-4-6')
  })

  it('matches current model robustly and resolves backend fallback efforts unless level_variants is set', () => {
    const manager = buildRosterFromStateSnapshot({
      agents: {
        manager: {
          role: 'manager',
          status: 'idle',
          choice: { model_id: 'claude-sonnet-4-6', backend: 'claude', effort: 'high' }
        }
      }
    })[0]!
    expect(findMatchingOrchModel(sampleModels, manager)?.id).toBe('claude.anthropic.claude-sonnet-4-6-high')

    expect(resolveOrchModelEfforts(sampleModels[0])).toEqual(['low', 'medium', 'high', 'max'])
    expect(resolveOrchModelEfforts(sampleModels[2])).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(resolveOrchModelEfforts(sampleModels[3])).toEqual(['low', 'medium', 'high'])
    expect(
      resolveOrchModelEfforts({
        ...sampleModels[0]!,
        efforts: [],
        level_variants: { low: 'id-low', high: 'id-high' }
      } as OrchModelEntry)
    ).toEqual([])

    const desc = orchEffortDescriptor(sampleModels[2], 'medium', 'codex')
    expect(desc.settable).toBe(true)
    expect(desc.kind.type === 'select' && desc.kind.choices.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ])
  })

  it('loads /api/models immediately on mount in OrchMemberModelPicker so Effort is enabled and dispatches SwitchModel', async () => {
    const manager = buildRosterFromStateSnapshot({
      agents: {
        manager: {
          role: 'manager',
          status: 'idle',
          choice: { model_id: 'gpt-5-codex', backend: 'codex', effort: 'medium' }
        }
      }
    })[0]!

    mount(<OrchMemberModelPicker projectId="p1" member={manager} isWorking={false} />)

    // Immediately fetches `/api/models` on mount (request initialized to 1)
    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith(
        'models',
        expect.objectContaining({ project: 'p1' })
      )
    )

    // Open picker popover -> verify `fail` / `failover-probe` excluded and Effort is enabled!
    const trigger = screen.getByRole('button', { name: /gpt-5-codex/i })
    fireEvent.click(trigger)
    await screen.findByText('Backup Models')
    expect(document.body.textContent).not.toContain('failover-probe')
    expect(document.body.textContent).not.toMatch(/high\s*·\s*fast/i)

    // Effort slider/control stages the change and dispatches SwitchModel upon clicking Confirm
    const slider = document.querySelector<HTMLElement>('[role="slider"]')
    expect(slider).toBeTruthy()
    expect(slider!.getAttribute('aria-disabled')).not.toBe('true')
    fireEvent.keyDown(slider!, { key: 'ArrowRight' })
    const confirmBtn = await screen.findByTestId('orch-primary-model-confirm')
    expect(mockState.sendOrchCommand).not.toHaveBeenCalledWith('SwitchModel', expect.anything(), expect.anything())
    fireEvent.click(confirmBtn)
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'SwitchModel',
        expect.objectContaining({
          agent: 'manager',
          model: 'codex.openai.gpt-5-codex',
          effort: 'high'
        }),
        'p1'
      )
    )
  })
})

describe('Module 2 #7: Add Agent Native Proportions, Manager Role & Dual Worker/Critic Model Pickers', () => {
  it('shows compact h-7 role/tier controls, includes Manager only when missing, and supports paired vs solo WorkerAdd', async () => {
    const workerOnlyRoster = buildRosterFromStateSnapshot({
      agents: {
        'worker-1': { role: 'worker', status: 'idle', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } }
      }
    })
    setHubProjects([makeProject('p1', '/ws/p1', workerOnlyRoster)], 'p1')

    mount(<OrchTeamActions projectId="p1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }))
    const dialog = await screen.findByRole('dialog')

    // Zero managers in project -> Manager role IS offered alongside Worker, Critic, Fixer, Advisor
    for (const label of ['Manager', 'Worker', 'Critic', 'Fixer', 'Advisor']) {
      const btn = within(dialog).getByRole('radio', { name: label })
      expect(btn.className).toContain('h-7')
    }
    for (const tierLabel of ['Deep', 'Fast']) {
      const btn = within(dialog).getByRole('radio', { name: tierLabel })
      expect(btn.className).toContain('h-7')
    }

    // By default, "Include paired Critic" is checked -> BOTH Worker Model & Critic Model pickers appear
    const includeCritic = within(dialog).getByRole('checkbox', { name: /Include paired Critic/i })
    expect(includeCritic.getAttribute('aria-checked')).toBe('true')
    const workerSection = within(dialog).getByTestId('orch-add-agent-worker-model')
    const criticSection = within(dialog).getByTestId('orch-add-agent-critic-model')
    expect(workerSection).toBeTruthy()
    expect(criticSection).toBeTruthy()

    // Wait for catalog to load, then pick independent Worker Model and Critic Model via native searchable pickers
    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith('models', expect.objectContaining({ project: 'p1' }))
    )

    // Pick Worker Model: claude-sonnet-4-6 (Anthropic provider shown in subtle gray detail)
    fireEvent.click(within(workerSection).getByRole('button'))
    expect(document.querySelector('[cmdk-input]')).toBeTruthy()
    fireEvent.click(await screen.findByRole('option', { name: /claude-sonnet-4-6.*Anthropic/i }))

    // Pick Critic Model: gpt-5-codex (switch to Codex tab in native switcher)
    fireEvent.click(within(criticSection).getByRole('button'))
    fireEvent.click(await screen.findByRole('tab', { name: /Codex/i }))
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5-codex/i }))

    // Submit paired worker+critic
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Agent' }))
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'WorkerAdd',
        expect.objectContaining({
          role: 'worker',
          tier: 'deep',
          model_id: 'claude.anthropic.claude-sonnet-4-6-high',
          worker_only: false,
          critic_model_id: 'codex.openai.gpt-5-codex',
          critic_effort: 'medium'
        }),
        'p1'
      )
    )
  })

  it('hides Manager role when manager exists and sends worker_only: true when paired Critic is unchecked', async () => {
    const withManager = buildRosterFromStateSnapshot({
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } }
      }
    })
    setHubProjects([makeProject('p1', '/ws/p1', withManager)], 'p1')

    mount(<OrchTeamActions projectId="p1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }))
    const dialog = await screen.findByRole('dialog')

    expect(within(dialog).queryByRole('radio', { name: 'Manager' })).toBeNull()
    expect(within(dialog).getByRole('radio', { name: 'Advisor' })).toBeTruthy()

    // Uncheck "Include paired Critic" -> hides Critic Model picker
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Include paired Critic/i }))
    expect(within(dialog).queryByTestId('orch-add-agent-critic-model')).toBeNull()
    expect(within(dialog).getByTestId('orch-add-agent-worker-model')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Agent' }))
    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
        'WorkerAdd',
        expect.objectContaining({
          role: 'worker',
          worker_only: true
        }),
        'p1'
      )
    )
    const callArgs = mockState.sendOrchCommand.mock.calls[0]![1] as Record<string, unknown>
    expect(callArgs.critic_model_id).toBeUndefined()
  })
})

describe('Module 2 #9: Fixer & Advisor Periodic Wakeup Timer UI', () => {
  it.each(['fixer', 'advisor'] as const)(
    'renders Wakeup Interval & Prompt for %s and dispatches SetFixerTimer',
    async (role) => {
      const agentId = role === 'fixer' ? 'fixer-1' : 'advisor-1'
      const member: OrchRosterMember = {
        id: agentId,
        display: agentId,
        role,
        group: 'support',
        order_key: [2, 0, agentId],
        tier: 'deep',
        status: 'idle',
        model: sampleModels[0]!.id,
        backend: 'claude',
        effort: 'high',
        paired_with: '',
        unread: 0
      }
      setHubProjects([makeProject('p1', '/ws/p1', [member])], 'p1', {
        p1: {
          agents: {
            [agentId]: { check_minutes: 15, check_prompt: 'Check build health' }
          }
        }
      })

      mount(
        <OrchAgentControls
          projectId="p1"
          member={member}
          trigger={(open) => <button onClick={open}>Open Settings</button>}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }))
      const timerSection = await screen.findByTestId('orch-agent-wakeup-timer')

      const minutesInput = within(timerSection).getByLabelText(/Wakeup Interval/i) as HTMLInputElement
      const promptTextarea = within(timerSection).getByLabelText(/Wakeup Prompt/i) as HTMLTextAreaElement
      expect(minutesInput.value).toBe('15')
      expect(promptTextarea.value).toBe('Check build health')

      fireEvent.change(minutesInput, { target: { value: '30' } })
      fireEvent.change(promptTextarea, { target: { value: 'Review open blockers' } })
      fireEvent.click(within(timerSection).getByRole('button', { name: 'Save' }))

      await waitFor(() =>
        expect(mockState.sendOrchCommand).toHaveBeenCalledWith(
          'SetFixerTimer',
          { agent: agentId, minutes: 30, prompt: 'Review open blockers' },
          'p1'
        )
      )
    }
  )

  it('omits Periodic Wakeup timer section for non-fixer/non-advisor roles', async () => {
    const worker = buildRosterFromStateSnapshot({
      agents: {
        'worker-1': { role: 'worker', status: 'idle', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } }
      }
    })[0]!
    setHubProjects([makeProject('p1', '/ws/p1', [worker])], 'p1')

    mount(
      <OrchAgentControls
        projectId="p1"
        member={worker}
        trigger={(open) => <button onClick={open}>Open Worker</button>}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Worker' }))
    await screen.findByRole('dialog')
    expect(screen.queryByTestId('orch-agent-wakeup-timer')).toBeNull()
  })
})

describe('Module 2 #12 & #13: Close Open Tabs on WorkerDelete & Optional Naming Model', () => {
  it('closes open tabs for deleted worker and its paired critic across all tab groups upon WorkerDelete', async () => {
    const members = buildRosterFromStateSnapshot({
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } },
        'worker-1': { role: 'worker', status: 'idle', paired_with: 'critic-1', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } },
        'critic-1': { role: 'critic', status: 'idle', paired_with: 'worker-1', choice: { model_id: sampleModels[0]!.id, backend: 'claude', effort: 'high' } }
      }
    })
    const p1 = makeProject('p1', '/ws/p1', members)
    setHubProjects([p1], 'p1')
    const wt1 = 'p1::/ws/p1'

    const managerTab = makeTab({
      id: 't-mgr',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'agent-session',
      entityId: orchSessionId('p1', 'manager')
    })
    const workerTab = makeTab({
      id: 't-w1',
      worktreeId: wt1,
      groupId: 'g1',
      contentType: 'agent-session',
      entityId: orchSessionId('p1', 'worker-1')
    })
    const criticTab = makeTab({
      id: 't-c1',
      worktreeId: wt1,
      groupId: 'g2',
      contentType: 'agent-session',
      entityId: orchSessionId('p1', 'critic-1')
    })

    const closedTabIds: string[] = []
    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: wt1,
      activeGroupIdByWorktree: { [wt1]: 'g1' },
      unifiedTabsByWorktree: { [wt1]: [managerTab, workerTab, criticTab] },
      groupsByWorktree: {
        [wt1]: [
          makeGroup('g1', wt1, ['t-mgr', 't-w1'], 't-w1'),
          makeGroup('g2', wt1, ['t-c1'], 't-c1')
        ]
      },
      closeUnifiedTab: ((tabId: string) => {
        closedTabIds.push(tabId)
        const st = useAppStore.getState()
        useAppStore.setState({
          unifiedTabsByWorktree: {
            ...st.unifiedTabsByWorktree,
            [wt1]: (st.unifiedTabsByWorktree[wt1] ?? []).filter((t) => t.id !== tabId)
          }
        })
        return { closedTabId: tabId, wasLastTab: false, worktreeId: wt1 }
      }) as never
    })

    const worker = members.find((m) => m.id === 'worker-1')!
    mount(
      <OrchAgentControls
        projectId="p1"
        member={worker}
        trigger={(open) => <button onClick={open}>Open Worker</button>}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Worker' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm delete' }))

    await waitFor(() =>
      expect(mockState.sendOrchCommand).toHaveBeenCalledWith('WorkerDelete', { agent: 'worker-1' }, 'p1')
    )
    await waitFor(() => {
      expect(useAppStore.getState().unifiedTabsByWorktree[wt1]!.map((t) => t.id)).toEqual(['t-mgr'])
    })
    expect(closedTabIds).toContain('t-w1')
    expect(closedTabIds).toContain('t-c1')
  })

  it('closeOrchAgentTabs directly removes matching agent tabs across multiple groups', () => {
    const wt1 = 'p1::/ws/p1'
    setHubProjects([makeProject('p1', '/ws/p1', [])], 'p1')
    useAppStore.setState({
      unifiedTabsByWorktree: {
        [wt1]: [
          makeTab({ id: 't1', worktreeId: wt1, groupId: 'g1', contentType: 'agent-session', entityId: orchSessionId('p1', 'fixer-1') }),
          makeTab({ id: 't2', worktreeId: wt1, groupId: 'g2', contentType: 'editor', entityId: buildOrchCenterViewEntityId('board') })
        ]
      },
      closeUnifiedTab: ((tabId: string) => {
        const st = useAppStore.getState()
        useAppStore.setState({
          unifiedTabsByWorktree: {
            ...st.unifiedTabsByWorktree,
            [wt1]: (st.unifiedTabsByWorktree[wt1] ?? []).filter((t) => t.id !== tabId)
          }
        })
        return { closedTabId: tabId, wasLastTab: false, worktreeId: wt1 }
      }) as never
    })
    closeOrchAgentTabs('p1', ['fixer-1'])
    expect(useAppStore.getState().unifiedTabsByWorktree[wt1]!.map((t) => t.id)).toEqual(['t2'])
  })

  it('supports "None (Disabled)" in OrchNamingCard / NamingPicker and renders "Disabled" cleanly', async () => {
    mockState.orchFetchJson.mockImplementation(async (subpath: string, init?: { body?: Record<string, unknown> }) => {
      if (subpath === 'models') return { models: sampleModels }
      if (subpath === 'hub/accounts') {
        if (init?.body?.action === 'set_naming_model') {
          return { naming_model: init.body.naming_model }
        }
        return { naming_model: { backend: 'qwen', model: 'qwen3.8-flash', effort: '' } }
      }
      return {}
    })

    mount(<OrchNamingCard projectId="p1" settings initialModels={sampleModels} />)
    await screen.findByText('qwen3.8-flash')

    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    const dialog = await screen.findByRole('dialog')

    fireEvent.click(within(dialog).getByRole('button', { name: 'None (Disabled)' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save naming model' }))

    await waitFor(() =>
      expect(mockState.orchFetchJson).toHaveBeenCalledWith(
        'hub/accounts',
        expect.objectContaining({
          project: 'p1',
          body: {
            action: 'set_naming_model',
            naming_model: { backend: 'none', model: '', effort: '' }
          }
        })
      )
    )

    await screen.findByText('Disabled')
  })
})
