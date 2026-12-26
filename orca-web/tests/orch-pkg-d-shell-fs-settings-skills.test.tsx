import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  shouldShowArtifactsButton,
  shouldShowAutomationsButton,
  shouldShowMobileButton
} from '@/components/sidebar/chrome/SidebarNav'
import { isRailDestinationShown } from '@/components/app-rail/app-rail-destinations'
import {
  OrchAssignmentBoardRailButton,
  WorkspaceBoardRailButton
} from '@/components/app-rail/WorkspaceBoardRailButton'
import { RevealCurrentRailButton } from '@/components/app-rail/RevealCurrentRailButton'
import { HelpMenuItems } from '@/components/sidebar/chrome/HelpMenuItems'
import { AppRailAccountMenuContent } from '@/components/app-rail/AppRailAccountMenuContent'
import { sidebarSectionVisibility } from '@/components/sidebar/sidebar-section-visibility'
import { getCmdJQuickActions } from '@/components/cmd-j/quick-actions'
import { buildCmdJBrowserNavigationAction } from '@/components/cmd-j/browser-navigation-action'
import { createOrchFileApi } from '@/web/orch-bridge/orch-fs-git-api'
import { buildSearchRows } from '@/components/right-sidebar/file-explorer/content-search/search-rows'
import { getSearchMatchPreviewParts } from '@/components/right-sidebar/file-explorer/content-search/search-match-preview'
import { NativeChatComposerWorkspace } from '@/components/native-chat/composer/controls/NativeChatComposerWorkspace'
import { NativeChatComposerBranchPicker } from '@/components/native-chat/composer/controls/NativeChatComposerBranchPicker'
import { NativeChatDictationButton } from '@/components/native-chat/composer/controls/NativeChatDictationButton'
import { buildSettingsNavigationMetadata } from '@/components/settings/navigation/build-settings-navigation-metadata'
import { AgentStatusHooksSetting } from '@/components/settings/agents/behavior/AgentStatusHooksSetting'
import { OrchContextCompactionCard } from '@/components/settings/orch/OrchContextCompactionCard'
import {
  createUpdaterApi,
  resetOrchUpdaterStateForTests
} from '@/web/preload-api/app/web-updater-api'
import { GeneralUpdateSettingsSection } from '@/components/settings/updates/GeneralUpdateSettingsSection'
import {
  createOrchSkillsPreloadApi,
  isOrchHarnessBuiltinSkill
} from '@/web/orch-bridge/orch-skills-accounts-api'
import {
  filterSkills,
  isHarnessBuiltinDiscoveredSkill
} from '@/components/skills/catalog/skills-filter'
import { SkillsFilterToolbar } from '@/components/skills/catalog/SkillsFilterToolbar'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState,
  switchOrchHubProject
} from '@/web/orch-bridge/orch-hub-store'
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/dropdown-menu'
import { TooltipProvider } from '@/components/ui/tooltip'
import * as orchTabActions from '@/web/orch-ui/orch-tab-actions'

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

describe('Package D — Shell Slimming, File Search, Composer, Settings/Updater & Skills', () => {
  const originalFetch = globalThis.fetch

  beforeEach(async () => {
    setOrchWebFlags(true)
    resetOrchUpdaterStateForTests()
    window.history.replaceState({}, '', '/proxy/8766/')
    let currentActiveId = 'nature'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'))
          if (body.action === 'switch' && body.id) {
            currentActiveId = body.id
          }
        }
        return new Response(
          JSON.stringify({
            ok: true,
            active_project_id: currentActiveId,
            projects: [
              {
                id: 'nature',
                name: 'Nature',
                workspace: '/workspace/nature',
                is_git: true,
                branch: 'main',
                mode: 'local',
                port: 8766
              },
              {
                id: 'plain-folder',
                name: 'Plain Folder',
                workspace: '/workspace/plain',
                is_git: false,
                branch: '',
                mode: 'local',
                port: 8766
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes('/api/state')) {
        return new Response(
          JSON.stringify({
            version: 2,
            run: { id: 'r1', status: 'paused', paused: true },
            settings: { auto_compact_threshold_pct: 35, idle_compact_after: 1800 },
            update: { version: '2.0.0', commit: 'abc1234' },
            agents: {}
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('nature')
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('hides unused destinations, keeps Artifacts visible and separates Kanban from Assignment Board', () => {
    expect(shouldShowAutomationsButton({ showAutomationsButton: true })).toBe(false)
    expect(shouldShowMobileButton({ showMobileButton: true })).toBe(false)
    expect(shouldShowArtifactsButton({ showArtifactsButton: false })).toBe(true)

    const railState = {
      settings: {
        skillsPageAvailable: true,
        showSkillsButton: true,
        showArtifactsButton: false,
        showAutomationsButton: true,
        showTasksButton: true,
        showPluginsButton: true,
        showMobileButton: true
      } as never
    }
    expect(isRailDestinationShown(railState, 'artifacts')).toBe(true)
    expect(isRailDestinationShown(railState, 'skills')).toBe(true)
    expect(isRailDestinationShown(railState, 'automations')).toBe(false)
    expect(isRailDestinationShown(railState, 'tasks')).toBe(false)
    expect(isRailDestinationShown(railState, 'plugins')).toBe(false)
    expect(isRailDestinationShown(railState, 'mobile')).toBe(false)

    // Duplicate bottom-left project/bots sections hidden in Orch web mode (#9)
    expect(sidebarSectionVisibility(null, true)).toEqual({
      projects: false,
      bots: false,
      threads: false
    })

    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const openTabSpy = vi
      .spyOn(orchTabActions, 'openOrchCenterViewTab')
      .mockImplementation(() => null)
    render(
      <TooltipProvider>
        <WorkspaceBoardRailButton tabStop />
        <OrchAssignmentBoardRailButton tabStop={false} />
      </TooltipProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Kanban' }))
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'orca:toggle-workspace-board' }))
    expect(openTabSpy).not.toHaveBeenCalled()

    dispatch.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Assignment Board' }))
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'orca:close-workspace-board' }))
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'orca:toggle-workspace-board' }))
    expect(openTabSpy).toHaveBeenCalledExactlyOnceWith('board')
    expect(orchTabActions.buildOrchCenterViewEntityId(openTabSpy.mock.calls[0]![0])).toBe('orch-view::board')

    // Preserved items (#28, #32) remain exported components
    expect(typeof RevealCurrentRailButton).toBe('function')
    expect(typeof NativeChatDictationButton).toBe('function')
  })

  it('hides Send Feedback (#5), Resources (#37), and Web browser Cmd+K commands (#31), and dispatches orch:open-onboarding', () => {
    const onboardingSpy = vi.fn()
    window.addEventListener('orch:open-onboarding', onboardingSpy)
    const ref = { current: 0 }

    render(
      <DropdownMenu open>
        <DropdownMenuContent>
          <HelpMenuItems
            milestones={null}
            dividers="default"
            isRestartingOrca={false}
            onRestartOrca={vi.fn()}
            onOpenFeedback={vi.fn()}
            lastShowOnboardingAtRef={ref}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    )

    expect(screen.queryByText('Send Feedback')).toBeNull()
    expect(screen.queryByText('Discord')).toBeNull()
    expect(screen.queryByText('GitHub')).toBeNull()
    const guideItem = screen.getByText('Getting Started / Orch Guide')
    fireEvent.click(guideItem)
    expect(onboardingSpy).toHaveBeenCalledTimes(1)
    window.removeEventListener('orch:open-onboarding', onboardingSpy)

    cleanup()
    const triggerRef = { current: null }
    const viewAtOpenRef = { current: null }
    render(
      <DropdownMenu open>
        <AppRailAccountMenuContent
          account={null}
          help={{ dialog: null, itemProps: { onOpenFeedback: vi.fn() } } as never}
          milestones={null}
          settingsActive={false}
          settingsLabel="Settings"
          onOpenSettings={vi.fn()}
          onRequestSignOut={vi.fn()}
          triggerRef={triggerRef}
          viewAtOpenRef={viewAtOpenRef}
        />
      </DropdownMenu>
    )
    expect(screen.queryByText('Send Feedback')).toBeNull()
    expect(screen.queryByText('Resources')).toBeNull()
    expect(screen.getByText('Getting Started / Orch Guide')).toBeTruthy()

    // Cmd+K excludes browser actions (#31) and includes Open Artifacts (#29)
    const actions = getCmdJQuickActions()
    const ids = actions.map((a) => a.id)
    expect(ids).not.toContain('new-browser-tab')
    expect(ids).not.toContain('new-browser-tab-split-right')
    expect(ids).toContain('orch-open-artifacts')
    expect(buildCmdJBrowserNavigationAction('https://example.com')).toBeNull()
  })

  it('fixes File Explorer search crash (#20) with subpath-safe /api/hub/fs and valid lineContent', async () => {
    const requestedUrls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.includes('/api/files')) {
        return new Response(JSON.stringify({ files: ['README.md', 'src/app.ts'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.includes('/api/hub/fs')) {
        return new Response(
          JSON.stringify({
            ok: true,
            results: [{ path: 'src/app.ts', line: 12, preview: 'const needle = 42', kind: 'content' }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const fsApi = createOrchFileApi()

    // Empty listFiles query uses /api/files fallback instead of empty hub/fs search
    const initialFiles = await fsApi.listFiles!({ rootPath: '/workspace/nature' })
    expect(initialFiles).toEqual(['README.md', 'src/app.ts'])
    expect(requestedUrls[0]).toContain('/proxy/8766/api/files')

    // Non-empty search returns lineContent compatible with buildSearchRows + getSearchMatchPreviewParts
    const searchRes = await fsApi.search!({
      rootPath: '/workspace/nature',
      query: 'needle'
    })
    expect(searchRes.totalMatches).toBe(1)
    expect(searchRes.files[0].matches[0].lineContent).toBe('const needle = 42')
    const rows = buildSearchRows(searchRes, new Set())
    expect(rows).toHaveLength(2)
    const matchRow = rows[1]
    expect(matchRow.type).toBe('match')
    if (matchRow.type === 'match') {
      const parts = getSearchMatchPreviewParts(matchRow.match)
      expect(parts.match).toBe('needle')
    }
    expect(requestedUrls.some((u) => u.includes('/proxy/8766/api/hub/fs') && u.includes('op=search'))).toBe(true)
  })

  it('hides composer folder selector and renders read-only branch badge ONLY for Git projects (#27)', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <NativeChatComposerWorkspace terminalTabId="t1" />
      </TooltipProvider>
    )
    // Git project shows read-only branch badge, no folder button, no switch-branch button
    const badge = document.querySelector('[data-orch-readonly-branch="true"]')
    expect(badge?.textContent).toContain('main')
    expect(screen.queryByRole('button', { name: /switch branch/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /copy/i })).toBeNull()

    // Non-Git project hides the branch badge completely
    await act(async () => {
      await switchOrchHubProject('plain-folder')
    })
    rerender(
      <TooltipProvider>
        <NativeChatComposerWorkspace terminalTabId="t1" />
      </TooltipProvider>
    )
    expect(document.querySelector('[data-orch-readonly-branch="true"]')).toBeNull()

    // Direct NativeChatComposerBranchPicker also returns null for non-Git project
    const { container } = render(
      <NativeChatComposerBranchPicker
        worktreeId="w1"
        worktreePath="/workspace/plain"
        hostId="local"
        repoId="r1"
        branch="main"
        turnActive={false}
        textClassName=""
        fallback={null}
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it('audits Settings (#33, #34, #39), saves Context & Compaction (#36), and wires main-branch Updater (#38)', async () => {
    const sections = buildSettingsNavigationMetadata({
      isMac: false,
      isWindows: false,
      isWebClient: true,
      repos: []
    })
    const ids = sections.map((s) => s.id)
    expect(ids).toContain('terminal')
    expect(ids).toContain('general')
    expect(ids).toContain('agents')
    expect(ids).not.toContain('developer-permissions')
    expect(ids).not.toContain('plugins')
    expect(ids).not.toContain('automations')
    expect(ids).not.toContain('mobile')
    expect(ids).not.toContain('orchestration')

    // Agent Status Hooks hidden (#34)
    const { container: hooksContainer } = render(
      <AgentStatusHooksSetting settings={{} as never} updateSettings={vi.fn()} />
    )
    expect(hooksContainer.firstChild).toBeNull()

    // Context & Compaction saves via ConfigureRun (#36)
    const sentCommands: Array<{ url: string; body: Record<string, unknown> }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/command')) {
        sentCommands.push({ url, body: JSON.parse(String(init?.body || '{}')) })
        return new Response(JSON.stringify({ ok: true, shown: 'Updated' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.includes('/api/update-check')) {
        return new Response(
          JSON.stringify({
            ok: true,
            checked: true,
            version: '2.0.0',
            current: 'abc1234',
            branch: 'main',
            on_main: true,
            dirty: false,
            latest: 'def5678',
            behind: 2,
            ahead: 0,
            update: true
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes('/api/state')) {
        return new Response(
          JSON.stringify({
            version: 2,
            run: { status: 'paused' },
            settings: { auto_compact_threshold_pct: 50, idle_compact_after: 2700 },
            agents: {}
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    render(<OrchContextCompactionCard />)
    const pctInput = screen.getByLabelText(/Auto-compact context threshold/i) as HTMLInputElement
    const idleInput = screen.getByLabelText(/Idle auto-compact timeout/i) as HTMLInputElement
    expect(pctInput.value).toBe('35')
    expect(idleInput.value).toBe('30')
    fireEvent.change(pctInput, { target: { value: '50' } })
    fireEvent.change(idleInput, { target: { value: '45' } })
    fireEvent.click(screen.getByRole('button', { name: /Save policy/i }))

    await waitFor(() => {
      expect(sentCommands.some((c) => c.body.type === 'ConfigureRun')).toBe(true)
    })
    const cfgCmd = sentCommands.find((c) => c.body.type === 'ConfigureRun')!
    expect(cfgCmd.url).toContain('/proxy/8766/api/command')
    expect(cfgCmd.body.auto_compact_threshold_pct).toBe(50)
    expect(cfgCmd.body.idle_compact_after).toBe(2700)

    // Updater API + UI checks /api/update-check and sends UpdateOrch (#38)
    const updaterApi = createUpdaterApi()
    ;(window as unknown as { api: { updater: typeof updaterApi } }).api = {
      ...(window as unknown as { api?: Record<string, unknown> }).api,
      updater: updaterApi
    } as never

    cleanup()
    render(<GeneralUpdateSettingsSection />)
    fireEvent.click(screen.getByRole('button', { name: /Check origin\/main/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Pull & Restart/i })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /Pull & Restart/i }))
    await waitFor(() => {
      expect(sentCommands.some((c) => c.body.type === 'UpdateOrch')).toBe(true)
    })
  })

  it('defaults Skills view to user + Orch built-ins and toggles harness built-ins (#40)', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          skills: [
            {
              name: 'my-project-skill',
              scope: 'project',
              source: 'Orch (Project)',
              source_tag: 'user',
              editable: true,
              description: 'Custom project workflow'
            },
            {
              name: 'orch-core',
              scope: 'orch_builtin',
              source: 'Orch (Built-in)',
              source_tag: 'orch_builtin',
              editable: false,
              description: 'Orch built-in helper'
            },
            {
              name: 'claude-native-builtin',
              scope: 'native',
              source: 'Claude',
              source_tag: 'harness_builtin',
              editable: false,
              description: 'Harness built-in'
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as typeof fetch

    expect(isOrchHarnessBuiltinSkill({ scope: 'native', source_tag: 'harness_builtin', editable: false })).toBe(true)
    expect(isOrchHarnessBuiltinSkill({ scope: 'orch_builtin', source_tag: 'orch_builtin', editable: false })).toBe(false)
    expect(isOrchHarnessBuiltinSkill({ scope: 'project', source_tag: 'user', editable: true })).toBe(false)

    const skillsApi = createOrchSkillsPreloadApi()
    const discovered = await skillsApi.discover!({ worktreeId: 'orch::nature' })
    expect(discovered.skills).toHaveLength(3)
    expect(discovered.skills.filter(isHarnessBuiltinDiscoveredSkill).map((s) => s.name)).toEqual([
      'claude-native-builtin'
    ])

    // Default filter excludes harness built-ins
    const defaultVisible = filterSkills(discovered.skills, {
      query: '',
      sourceKind: 'all',
      agent: 'all',
      showHarnessBuiltins: false
    })
    expect(defaultVisible.map((s) => s.name)).toEqual(['my-project-skill', 'orch-core'])

    // Enabling toggle reveals all skills including harness built-ins
    const allVisible = filterSkills(discovered.skills, {
      query: '',
      sourceKind: 'all',
      agent: 'all',
      showHarnessBuiltins: true
    })
    expect(allVisible.map((s) => s.name)).toEqual([
      'my-project-skill',
      'orch-core',
      'claude-native-builtin'
    ])

    // Toolbar switch toggles showHarnessBuiltins
    const onFiltersChange = vi.fn()
    render(
      <SkillsFilterToolbar
        view="skills"
        filters={{ query: '', sourceKind: 'all', agent: 'all', showHarnessBuiltins: false }}
        agentOptions={[]}
        sourceCounts={{ home: 1, repo: 1, bundled: 0, plugin: 0 }}
        totalCount={2}
        resultCount={2}
        harnessBuiltinCount={1}
        linkCount={0}
        linkCountKnown
        onOpenSharedLinks={vi.fn()}
        onSelectSource={vi.fn()}
        onFiltersChange={onFiltersChange}
      />
    )
    const toggle = screen.getByRole('switch', { name: /Show harness built-in skills/i })
    fireEvent.click(toggle)
    expect(onFiltersChange).toHaveBeenCalledWith(
      expect.objectContaining({ showHarnessBuiltins: true })
    )
  })
})
