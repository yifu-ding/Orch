import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConfirmationDialogContext } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import {
  SkillDetailDialog,
  stripSkillFrontmatter
} from '@/components/skills/catalog/SkillDetailDialog'
import { SkillsFilterToolbar } from '@/components/skills/catalog/SkillsFilterToolbar'
import { SkillsList } from '@/components/skills/catalog/SkillsList'
import { SkillsPageHeader } from '@/components/skills/catalog/SkillsPageHeader'
import { SkillsSelectionHeader } from '@/components/skills/catalog/SkillsSelectionHeader'
import SkillsPage from '@/components/skills/SkillsPage'
import { SkillsPageDialogs } from '@/components/skills/SkillsPageDialogs'
import { sourceKindLabel } from '@/components/skills/presentation/skill-display-labels'
import {
  filterSkills,
  isHarnessBuiltinDiscoveredSkill
} from '@/components/skills/catalog/skills-filter'
import { createOrchSkillsPreloadApi } from '@/web/orch-bridge/orch-skills-accounts-api'
import { refreshOrchHubWorkspaces } from '@/web/orch-bridge/orch-hub-store'
import { createShellApi } from '@/web/preload-api/browser/web-shell-api'
import { useAppStore } from '@/store'
import { i18n } from '@/i18n/i18n'
import type { DiscoveredSkill } from '../src/shared/skills/discovery/skills'

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

function makeSkill(overrides: Partial<DiscoveredSkill> = {}): DiscoveredSkill {
  return {
    id: 'project:deploy-guide',
    name: 'deploy-guide',
    description: 'Fallback summary for deploy-guide',
    providers: ['claude', 'codex'],
    sourceKind: 'repo',
    sourceLabel: 'Project (.orch/skills)',
    rootPath: '/workspace/nature/.orch/skills',
    rootPaths: ['/workspace/nature/.orch/skills'],
    directoryPath: '/workspace/nature/.orch/skills/deploy-guide',
    skillFilePath: '/workspace/nature/.orch/skills/deploy-guide/SKILL.md',
    installed: true,
    updatedAt: Date.UTC(2026, 5, 10),
    ...overrides
  }
}

describe('Pass-3 Module 6 — Skills UI Overhaul (Items #1–#6)', () => {
  const originalFetch = globalThis.fetch
  const originalApi = (window as unknown as { api?: unknown }).api

  beforeEach(async () => {
    setOrchWebFlags(true)
    window.history.replaceState({}, '', '/proxy/8766/')
    await i18n.changeLanguage('en')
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
                is_git: true,
                branch: 'main',
                mode: 'local',
                port: 8766
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    await refreshOrchHubWorkspaces()
    useAppStore.setState({
      activeView: 'skills',
      activeWorktreeId: 'nature::/workspace/nature'
    })
  })

  afterEach(async () => {
    cleanup()
    globalThis.fetch = originalFetch
    ;(window as unknown as { api?: unknown }).api = originalApi
    await i18n.changeLanguage('en')
    vi.restoreAllMocks()
  })

  it('#1 widens SkillDetailDialog, strips YAML frontmatter, and asynchronously renders full Markdown body with description fallback', async () => {
    expect(
      stripSkillFrontmatter(
        '---\nname: modc-proj-skill\ndescription: Module C project skill\n---\n\n# Deployment Guide\n\nBody text\n'
      )
    ).toBe('# Deployment Guide\n\nBody text\n')

    const readFileMock = vi.fn(async () => ({
      content:
        '---\nname: deploy-guide\ndescription: Should not render as Setext heading\n---\n\n# Deployment Guide\n\n- Check staging\n- Run smoke tests\n',
      isBinary: false,
      isImage: false,
      mimeType: 'text/markdown',
      size: 128
    }))
    useAppStore.setState({
      runtimeEnvironmentCatalogSettled: true,
      runtimeEnvironments: []
    })
    ;(window as unknown as { api: unknown }).api = {
      fs: { readFile: readFileMock },
      shell: createShellApi()
    }

    const skill = makeSkill()
    render(
      <SkillDetailDialog
        skill={skill}
        agentByRootPath={new Map()}
        sourceLabels={new Map()}
        deletable
        deleteDisabledReason={null}
        onOpenChange={vi.fn()}
        onDelete={vi.fn()}
        onReveal={vi.fn()}
        ownerHostId="local"
      />
    )

    const dialog = screen.getByTestId('skill-detail-dialog')
    expect(dialog.className).toContain('sm:max-w-4xl')
    expect(dialog.className).toContain('w-[min(92vw,56rem)]')
    // Subtitle deduplicates repeated scope prefix ("Project (.orch/skills)" instead of "Project · Project (.orch/skills)")
    expect(dialog.textContent).toContain('Project (.orch/skills)')
    expect(dialog.textContent).not.toContain('Project · Project (.orch/skills)')
    // Duplicate inline Edit file button next to Path is removed (single Open in Editor footer button remains)
    expect(screen.queryByTestId('skill-detail-path-open-editor')).toBeNull()

    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith({ filePath: skill.skillFilePath })
      expect(screen.getByRole('heading', { name: 'Deployment Guide' })).toBeTruthy()
      expect(screen.getByText('Check staging')).toBeTruthy()
      expect(screen.getByText('Run smoke tests')).toBeTruthy()
    })
    const markdownRegion = screen.getByTestId('skill-detail-markdown')
    expect(markdownRegion.textContent).not.toContain('name: deploy-guide')
    expect(markdownRegion.textContent).not.toContain('Should not render as Setext heading')

    // Unreadable file falls back cleanly to skill.description
    cleanup()
    const failingReadFile = vi.fn(async () => {
      throw new Error('ENOENT')
    })
    useAppStore.setState({
      runtimeEnvironmentCatalogSettled: true,
      runtimeEnvironments: []
    })
    ;(window as unknown as { api: unknown }).api = {
      fs: { readFile: failingReadFile },
      shell: createShellApi()
    }
    render(
      <SkillDetailDialog
        skill={skill}
        agentByRootPath={new Map()}
        sourceLabels={new Map()}
        deletable
        deleteDisabledReason={null}
        onOpenChange={vi.fn()}
        onDelete={vi.fn()}
        onReveal={vi.fn()}
        ownerHostId="local"
      />
    )

    await waitFor(() => {
      expect(screen.getByText('Fallback summary for deploy-guide')).toBeTruthy()
    })
  })

  it('#2 opens SKILL.md directly in center editor from SkillDetailDialog footer, Path action, and SkillRow', async () => {
    const openFileSpy = vi.fn()
    const setActiveViewSpy = vi.fn()
    useAppStore.setState({
      openFile: openFileSpy as never,
      setActiveView: setActiveViewSpy as never
    })
    useAppStore.setState({
      runtimeEnvironmentCatalogSettled: true,
      runtimeEnvironments: []
    })
    ;(window as unknown as { api: unknown }).api = {
      fs: { readFile: vi.fn(async () => ({ content: '# Skill Body' })) },
      shell: createShellApi()
    }

    const onOpenChange = vi.fn()
    const projectSkill = makeSkill()
    render(
      <SkillDetailDialog
        skill={projectSkill}
        agentByRootPath={new Map()}
        sourceLabels={new Map()}
        deletable
        deleteDisabledReason={null}
        onOpenChange={onOpenChange}
        onDelete={vi.fn()}
        onReveal={vi.fn()}
        ownerHostId="local"
      />
    )

    fireEvent.click(screen.getByTestId('skill-detail-open-editor'))
    expect(openFileSpy).toHaveBeenCalledWith(
      {
        filePath: projectSkill.skillFilePath,
        relativePath: '.orch/skills/deploy-guide/SKILL.md',
        worktreeId: 'nature::/workspace/nature',
        language: 'markdown',
        readOnly: false,
        mode: 'edit'
      },
      {
        preview: false,
        focusEditor: true,
        suppressActiveRuntimeFallback: true
      }
    )
    expect(setActiveViewSpy).toHaveBeenCalledWith('terminal')
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Built-in skill opens read-only via the single Open in Editor footer button (no duplicate Path edit button)
    cleanup()
    openFileSpy.mockClear()
    setActiveViewSpy.mockClear()
    const builtinSkill = makeSkill({
      id: 'orch_builtin:orch-core',
      name: 'orch-core',
      sourceKind: 'bundled',
      sourceLabel: 'Orch (Built-in)',
      skillFilePath: '~/.orch/native-skills/orch-core/SKILL.md'
    })
    render(
      <SkillDetailDialog
        skill={builtinSkill}
        agentByRootPath={new Map()}
        sourceLabels={new Map()}
        deletable={false}
        deleteDisabledReason="Built-in"
        onOpenChange={vi.fn()}
        onDelete={vi.fn()}
        onReveal={vi.fn()}
        ownerHostId="local"
      />
    )

    expect(screen.queryByTestId('skill-detail-path-open-editor')).toBeNull()
    fireEvent.click(screen.getByTestId('skill-detail-open-editor'))
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: '~/.orch/native-skills/orch-core/SKILL.md',
        relativePath: 'orch-core/SKILL.md',
        language: 'markdown',
        readOnly: true,
        mode: 'edit'
      }),
      expect.objectContaining({
        preview: false,
        focusEditor: true,
        suppressActiveRuntimeFallback: true
      })
    )
    expect(setActiveViewSpy).toHaveBeenCalledWith('terminal')

    // SkillRow quick action opens the skill directly in the editor
    cleanup()
    openFileSpy.mockClear()
    setActiveViewSpy.mockClear()
    render(
      <TooltipProvider>
        <SkillsList
          skills={[projectSkill]}
          allSkills={[projectSkill]}
          local
          ownerHostId="local"
          agentByRootPath={new Map()}
          sourceLabels={new Map()}
          selectedIds={new Set()}
          selectionMode={null}
          deleteSupported
          deleteUnsupportedReason={null}
          onSelectedChange={vi.fn()}
          onSelectResults={vi.fn()}
          onDelete={vi.fn()}
        />
      </TooltipProvider>
    )

    fireEvent.click(screen.getByTestId('skill-row-open-editor-deploy-guide'))
    expect(openFileSpy).toHaveBeenCalledTimes(1)
    expect(setActiveViewSpy).toHaveBeenCalledWith('terminal')
  })

  it('#3 & #4 use slim button proportions and hide Plugin, Shared links, Share skill, Install from link, and Manage installs', async () => {
    render(
      <TooltipProvider>
        <SkillsPageHeader
          skillCount={3}
          refreshing={false}
          onRefresh={vi.fn()}
          sourceEntries={[]}
          scannedSourceCount={0}
          hostLabel={null}
          onClose={vi.fn()}
          deleteSupported
          deleteUnsupportedReason={null}
          onStartDelete={vi.fn()}
        />
        <SkillsFilterToolbar
          view="skills"
          filters={{ query: '', sourceKind: 'all', agent: 'all', showHarnessBuiltins: false }}
          agentOptions={[]}
          sourceCounts={{ home: 1, repo: 1, bundled: 1, plugin: 0 }}
          totalCount={3}
          resultCount={3}
          harnessBuiltinCount={1}
          onSelectSource={vi.fn()}
          onFiltersChange={vi.fn()}
        />
        <SkillsSelectionHeader
          refresh={null}
          title="Select skills to delete"
          icon={<span />}
          actionIcon={<span />}
          actionLabel="Delete 1 skill"
          destructive
          selectedCount={1}
          eligibleCount={1}
          onSelectAll={vi.fn()}
          onClear={vi.fn()}
          onCancel={vi.fn()}
          onSubmit={vi.fn()}
        />
      </TooltipProvider>
    )

    // Simplified scopes present; Plugin & Shared links removed
    expect(screen.getByRole('radio', { name: /All/i })).toBeTruthy()
    expect(screen.getByRole('radio', { name: /Global/i })).toBeTruthy()
    expect(screen.getByRole('radio', { name: /Project/i })).toBeTruthy()
    expect(screen.getByRole('radio', { name: /Built-in/i })).toBeTruthy()
    expect(screen.queryByRole('radio', { name: /Plugin/i })).toBeNull()
    expect(screen.queryByRole('radio', { name: /Shared links/i })).toBeNull()

    // Unimplemented header buttons hidden
    expect(screen.queryByText(/Install from link/i)).toBeNull()
    expect(screen.queryByText(/Manage installs/i)).toBeNull()
    expect(screen.queryByText(/Share skills/i)).toBeNull()
    expect(screen.queryByText(/Shared links/i)).toBeNull()

    // Slim button heights
    const selectionAction = screen.getByRole('button', { name: 'Delete 1 skill' })
    expect(selectionAction.className).toContain('h-7')
    expect(selectionAction.className).toContain('text-xs')

    // SkillDetailDialog omits Share skill and uses compact h-7 footer buttons
    cleanup()
    useAppStore.setState({
      runtimeEnvironmentCatalogSettled: true,
      runtimeEnvironments: []
    })
    ;(window as unknown as { api: unknown }).api = {
      fs: { readFile: vi.fn(async () => ({ content: '# Doc' })) },
      shell: createShellApi()
    }
    render(
      <SkillDetailDialog
        skill={makeSkill()}
        agentByRootPath={new Map()}
        sourceLabels={new Map()}
        deletable
        deleteDisabledReason={null}
        onOpenChange={vi.fn()}
        onDelete={vi.fn()}
        onReveal={vi.fn()}
        ownerHostId="local"
      />
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Doc' })).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: /Share skill/i })).toBeNull()
    expect(screen.getByRole('button', { name: /Reveal file/i }).className).toContain('h-7')
    expect(screen.getByTestId('skill-detail-open-editor').className).toContain('h-7')
  })

  it('#5 repurposes Reveal file and web-shell-api openInFileManager to Right-Panel File Explorer or editor fallback', async () => {
    const showRightSidebarFilesSpy = vi.fn()
    const revealInExplorerSpy = vi.fn()
    const openFileSpy = vi.fn()
    const setActiveViewSpy = vi.fn()
    const toastInfoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '' as never)

    useAppStore.setState({
      activeView: 'skills',
      activeWorktreeId: 'nature::/workspace/nature',
      showRightSidebarFiles: showRightSidebarFilesSpy as never,
      revealInExplorer: revealInExplorerSpy as never,
      openFile: openFileSpy as never,
      setActiveView: setActiveViewSpy as never
    })
    useAppStore.setState({
      runtimeEnvironmentCatalogSettled: true,
      runtimeEnvironments: []
    })
    ;(window as unknown as { api: unknown }).api = {
      fs: { readFile: vi.fn(async () => ({ content: '# Skill' })) },
      shell: createShellApi()
    }

    const projectSkill = makeSkill()
    const globalSkill = makeSkill({
      id: 'global:claude-helper',
      name: 'claude-helper',
      sourceKind: 'home',
      sourceLabel: 'Global (~/.orch/skills)',
      rootPath: '~/.claude/skills',
      rootPaths: ['~/.claude/skills'],
      directoryPath: '~/.claude/skills/claude-helper',
      skillFilePath: '~/.claude/skills/claude-helper/SKILL.md'
    })

    render(
      <TooltipProvider>
        <SkillsList
          skills={[projectSkill, globalSkill]}
          allSkills={[projectSkill, globalSkill]}
          local
          ownerHostId="local"
          agentByRootPath={new Map()}
          sourceLabels={new Map()}
          selectedIds={new Set()}
          selectionMode={null}
          deleteSupported
          deleteUnsupportedReason={null}
          onSelectedChange={vi.fn()}
          onSelectResults={vi.fn()}
          onDelete={vi.fn()}
        />
      </TooltipProvider>
    )

    // Project skill inside workspace reveals and highlights in Right Panel File Explorer
    fireEvent.click(screen.getByText('deploy-guide'))
    fireEvent.click(screen.getByRole('button', { name: /Reveal file/i }))
    expect(showRightSidebarFilesSpy).toHaveBeenCalledTimes(1)
    expect(revealInExplorerSpy).toHaveBeenCalledWith(
      'nature::/workspace/nature',
      '/workspace/nature/.orch/skills/deploy-guide/SKILL.md'
    )
    expect(openFileSpy).not.toHaveBeenCalled()
    expect(setActiveViewSpy).toHaveBeenCalledWith('terminal')

    // Global skill outside workspace opens Right Panel File Explorer AND opens SKILL.md in editor + info toast
    showRightSidebarFilesSpy.mockClear()
    revealInExplorerSpy.mockClear()
    openFileSpy.mockClear()
    setActiveViewSpy.mockClear()
    toastInfoSpy.mockClear()

    fireEvent.click(screen.getByText('claude-helper'))
    fireEvent.click(screen.getByRole('button', { name: /Reveal file/i }))
    expect(showRightSidebarFilesSpy).toHaveBeenCalledTimes(1)
    expect(revealInExplorerSpy).not.toHaveBeenCalled()
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: '~/.claude/skills/claude-helper/SKILL.md',
        language: 'markdown',
        mode: 'edit'
      }),
      expect.objectContaining({
        preview: false,
        focusEditor: true,
        suppressActiveRuntimeFallback: true
      })
    )
    expect(toastInfoSpy).toHaveBeenCalledTimes(1)

    // Direct web-shell-api openInFileManager routes identically in Orch Web mode
    showRightSidebarFilesSpy.mockClear()
    revealInExplorerSpy.mockClear()
    openFileSpy.mockClear()
    toastInfoSpy.mockClear()
    const shellApi = createShellApi()
    const res = await shellApi.openInFileManager!(
      '/workspace/nature/.orch/skills/deploy-guide/SKILL.md',
      'local'
    )
    expect(res).toEqual({ ok: true })
    expect(showRightSidebarFilesSpy).toHaveBeenCalledTimes(1)
    expect(revealInExplorerSpy).toHaveBeenCalledWith(
      'nature::/workspace/nature',
      '/workspace/nature/.orch/skills/deploy-guide/SKILL.md'
    )

    showRightSidebarFilesSpy.mockClear()
    revealInExplorerSpy.mockClear()
    openFileSpy.mockClear()
    toastInfoSpy.mockClear()
    const extRes = await shellApi.openInFileManager!(
      '~/.claude/skills/global-helper/SKILL.md',
      'local'
    )
    expect(extRes).toEqual({ ok: true })
    expect(showRightSidebarFilesSpy).toHaveBeenCalledTimes(1)
    expect(revealInExplorerSpy).not.toHaveBeenCalled()
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: '~/.claude/skills/global-helper/SKILL.md',
        language: 'markdown'
      }),
      expect.objectContaining({ preview: false, focusEditor: true })
    )
    expect(toastInfoSpy).toHaveBeenCalledTimes(1)
  })

  it('#6 simplifies Global/Project/Built-in scope labels (EN & ZH), maps Orch discovery scopes, and hides Bundle share dialog', async () => {
    expect(sourceKindLabel('home')).toBe('Global')
    expect(sourceKindLabel('repo')).toBe('Project')
    expect(sourceKindLabel('bundled')).toBe('Built-in')

    await i18n.changeLanguage('zh')
    expect(sourceKindLabel('home')).toBe('全局')
    expect(sourceKindLabel('repo')).toBe('项目')
    expect(sourceKindLabel('bundled')).toBe('内置')
    await i18n.changeLanguage('en')

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          skills: [
            {
              name: 'ws-user-skill',
              scope: 'global',
              source_tag: 'user',
              path: '/workspace/nature/.orch/skills/ws-user-skill/SKILL.md',
              editable: true
            },
            {
              name: 'home-user-skill',
              scope: 'global',
              source_tag: 'user',
              path: '~/.orch/skills/home-user-skill/SKILL.md',
              editable: true
            },
            {
              name: 'orch-core',
              scope: 'orch_builtin',
              source_tag: 'orch_builtin',
              editable: false
            },
            {
              name: 'claude-native',
              scope: 'native',
              source_tag: 'harness_builtin',
              editable: false
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as typeof fetch

    const skillsApi = createOrchSkillsPreloadApi()
    const discovered = await skillsApi.discover!({ worktreeId: 'nature::/workspace/nature' })
    const byName = new Map(discovered.skills.map((s) => [s.name, s]))

    expect(byName.get('ws-user-skill')?.sourceKind).toBe('repo')
    expect(byName.get('home-user-skill')?.sourceKind).toBe('home')
    expect(byName.get('orch-core')?.sourceKind).toBe('bundled')
    expect(byName.get('claude-native')?.sourceKind).toBe('bundled')

    // Orch built-in is NOT hidden as a harness built-in; harness built-in IS hidden by default
    expect(isHarnessBuiltinDiscoveredSkill(byName.get('orch-core')!)).toBe(false)
    expect(isHarnessBuiltinDiscoveredSkill(byName.get('claude-native')!)).toBe(true)
    const defaultVisible = filterSkills(discovered.skills, {
      query: '',
      sourceKind: 'all',
      agent: 'all',
      showHarnessBuiltins: false
    })
    expect(defaultVisible.map((s) => s.name)).toEqual([
      'ws-user-skill',
      'home-user-skill',
      'orch-core'
    ])

    // Bundle share-package dialog stays hidden even if shareSkills are passed
    const { container } = render(
      <SkillsPageDialogs
        shareSkills={[makeSkill(), makeSkill({ id: 'project:other', name: 'other' })]}
        installLink="https://example.com/share/abc"
        installOpen
        managementOpen
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it('offers 1-click Show built-in skills in SkillsList empty state when built-ins are hidden', () => {
    const nativeBuiltin = makeSkill({
      id: 'native:claude-builtin',
      name: 'claude-builtin',
      sourceKind: 'bundled',
      sourceLabel: 'Harness Built-in',
      rootPath: '~/.orch/native-skills',
      skillFilePath: '~/.orch/native-skills/claude-builtin/SKILL.md'
    })
    const onShowBuiltIn = vi.fn()
    const onClearFilters = vi.fn()

    render(
      <TooltipProvider>
        <SkillsList
          skills={[]}
          allSkills={[nativeBuiltin]}
          local
          ownerHostId="local"
          agentByRootPath={new Map()}
          sourceLabels={new Map()}
          selectedIds={new Set()}
          selectionMode={null}
          deleteSupported
          deleteUnsupportedReason={null}
          onSelectedChange={vi.fn()}
          onSelectResults={vi.fn()}
          onDelete={vi.fn()}
          showBuiltIn={false}
          builtInCount={1}
          onShowBuiltIn={onShowBuiltIn}
          onClearFilters={onClearFilters}
        />
      </TooltipProvider>
    )

    fireEvent.click(screen.getByTestId('skills-show-builtin-btn'))
    expect(onShowBuiltIn).toHaveBeenCalledTimes(1)

    // Clear filters also enables built-ins when 0 custom skills exist
    onShowBuiltIn.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(onClearFilters).toHaveBeenCalledTimes(1)
    expect(onShowBuiltIn).toHaveBeenCalledTimes(1)
  })

  it('renders live SkillsPage with 0 custom skills + built-ins and reveals built-ins via both Show built-in skills and Clear filters', async () => {
    const builtinSkills = [
      makeSkill({
        id: 'native:claude-builtin-1',
        name: 'claude-builtin-1',
        description: 'Built-in helper 1',
        sourceKind: 'bundled',
        sourceLabel: 'Harness Built-in',
        rootPath: '~/.orch/native-skills',
        rootPaths: ['~/.orch/native-skills'],
        skillFilePath: '~/.orch/native-skills/claude-builtin-1/SKILL.md'
      }),
      makeSkill({
        id: 'native:claude-builtin-2',
        name: 'claude-builtin-2',
        description: 'Built-in helper 2',
        sourceKind: 'bundled',
        sourceLabel: 'Harness Built-in',
        rootPath: '~/.orch/native-skills',
        rootPaths: ['~/.orch/native-skills'],
        skillFilePath: '~/.orch/native-skills/claude-builtin-2/SKILL.md'
      })
    ]
    useAppStore.setState({
      runtimeEnvironmentCatalogSettled: true,
      runtimeEnvironments: []
    })
    ;(window as unknown as { api: unknown }).api = {
      skills: {
        discover: vi.fn(async () => ({
          skills: builtinSkills,
          sources: [],
          scannedAt: Date.now()
        })),
        deleteSupported: vi.fn(async () => true)
      },
      shell: createShellApi()
    }

    const mockConfirm = vi.fn(async () => true)

    // 1. Clicking "Show built-in skills" reveals the hidden built-ins
    const { unmount } = render(
      <ConfirmationDialogContext.Provider value={mockConfirm}>
        <TooltipProvider>
          <SkillsPage />
        </TooltipProvider>
      </ConfirmationDialogContext.Provider>
    )
    const showBtn = await screen.findByTestId('skills-show-builtin-btn')
    expect(showBtn.textContent).toContain('Show built-in skills')
    fireEvent.click(showBtn)
    await waitFor(() => {
      expect(screen.getByText('claude-builtin-1')).toBeTruthy()
      expect(screen.getByText('claude-builtin-2')).toBeTruthy()
    })
    unmount()

    // 2. Clicking "Clear filters" when 0 custom skills exist also reveals built-ins (never a dead end)
    render(
      <ConfirmationDialogContext.Provider value={mockConfirm}>
        <TooltipProvider>
          <SkillsPage />
        </TooltipProvider>
      </ConfirmationDialogContext.Provider>
    )
    const clearBtn = await screen.findByRole('button', { name: 'Clear filters' })
    fireEvent.click(clearBtn)
    await waitFor(() => {
      expect(screen.getByText('claude-builtin-1')).toBeTruthy()
      expect(screen.getByText('claude-builtin-2')).toBeTruthy()
    })
  })
})
