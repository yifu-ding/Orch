import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { i18n } from '@/i18n/i18n'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { useAppStore } from '@/store'
import { refreshOrchHubWorkspaces } from '@/web/orch-bridge/orch-hub-store'
import { previewOrchSkillFromPath } from '@/web/orch-bridge/orch-skills-accounts-api'
import ArtifactsPage from '@/components/artifacts/ArtifactsPage'
import { ArtifactMark } from '@/components/artifacts/ArtifactMark'
import {
  TabGroupEditorSlot,
  resolveOrchCenterView
} from '@/components/tab-group/TabGroupEditorSlot'
import { OrchCreateSkillButton } from '@/web/orch-ui/OrchCreateSkillButton'
import { SkillsPageHeader } from '@/components/skills/catalog/SkillsPageHeader'
import { SkillDetailDialog } from '@/components/skills/catalog/SkillDetailDialog'
import {
  localizedSteps,
  openOrchOnboardingModal,
  closeOrchOnboardingModal
} from '@/web/orch-ui/onboarding/orch-onboarding-store'
import { OrchOnboardingGuide } from '@/web/orch-ui/onboarding/OrchOnboardingGuide'
import WebConnect from '@/web/pairing/WebConnect'
import type { DiscoveredSkill } from '../src/shared/skills/discovery/skills'

vi.mock('@/components/editor/EditorPanel', () => ({
  default: ({ activeFileId }: { activeFileId: string }) => (
    <div data-testid="mock-editor-panel">{activeFileId}</div>
  )
}))

const DISALLOWED_BUTTON_SIZES = new Set(['default', 'lg', 'icon', 'icon-lg'])

function assertAllButtonsCompact(root: ParentNode): void {
  const buttons = root.querySelectorAll<HTMLElement>('[data-slot="button"]')
  expect(buttons.length).toBeGreaterThan(0)
  for (const btn of buttons) {
    const size = btn.getAttribute('data-size') ?? 'default'
    expect(
      DISALLOWED_BUTTON_SIZES.has(size),
      `Expected compact data-size on button "${btn.textContent?.trim() || btn.getAttribute('aria-label')}", got "${size}"`
    ).toBe(false)
  }
}

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

async function setUiLang(lang: 'en' | 'zh'): Promise<void> {
  await act(async () => {
    await i18n.changeLanguage(lang)
  })
}

function makeSkill(overrides: Partial<DiscoveredSkill> = {}): DiscoveredSkill {
  return {
    id: 'project:deploy-guide',
    name: 'deploy-guide',
    description: 'Deploy checklist',
    providers: ['claude', 'codex'],
    sourceKind: 'repo',
    sourceLabel: 'Project (.orch/skills)',
    rootPath: '/ws/demo/.orch/skills',
    rootPaths: ['/ws/demo/.orch/skills'],
    directoryPath: '/ws/demo/.orch/skills/deploy-guide',
    skillFilePath: '/ws/demo/.orch/skills/deploy-guide/SKILL.md',
    installed: true,
    updatedAt: Date.UTC(2026, 5, 10),
    ...overrides
  }
}

describe('Pass-4 Slice D — Artifacts single-header, Editor top-bar removal & New Skill modal redesign', () => {
  const originalFetch = globalThis.fetch
  const originalApi = (window as unknown as { api?: unknown }).api
  const prevAppState = useAppStore.getState()

  beforeEach(async () => {
    setOrchWebFlags(true)
    window.history.replaceState({}, '', '/proxy/8766/')
    await setUiLang('en')
    closeOrchOnboardingModal()
  })

  afterEach(async () => {
    cleanup()
    closeOrchOnboardingModal()
    globalThis.fetch = originalFetch
    ;(window as unknown as { api?: unknown }).api = originalApi
    useAppStore.setState(prevAppState)
    await setUiLang('en')
    vi.restoreAllMocks()
  })

  it('renders ArtifactsPage Raw/Preview, Unmark, and Open in Editor inside the single <header> row (EN & ZH) with zero extra bars', async () => {
    let manifestContent = JSON.stringify(['docs/report.md'])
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
              is_git: true,
              branch: 'main',
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      if (route === 'file' && url.searchParams.get('path') === '.orch/artifacts.json') {
        return Response.json({ content: manifestContent, sha256: 'sha1' })
      }
      if (route === 'file' && url.searchParams.get('path') === 'docs/report.md') {
        return Response.json({ content: '# Deliverable Title\n\nSummary paragraph.\n' })
      }
      if (route === 'file-save') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.path === '.orch/artifacts.json') manifestContent = body.content
        return Response.json({ ok: true })
      }
      if (route === 'files') {
        return Response.json({ files: ['docs/report.md', 'docs/page.html'] })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    const closeSpy = vi.fn()
    useAppStore.setState({ closeArtifactsPage: closeSpy })

    const { container } = render(
      <TranslationScopeProvider>
        <ArtifactsPage />
      </TranslationScopeProvider>
    )

    // Wait for artifact preview to render
    await screen.findByRole('heading', { name: 'Deliverable Title' })

    const headers = container.querySelectorAll('header')
    expect(headers.length).toBe(1)
    const header = headers[0]!

    // All selected-artifact controls live inside the single <header> row
    expect(within(header).getByRole('heading', { name: 'Artifacts' })).toBeTruthy()
    expect(within(header).getByTestId('artifact-selected-path').textContent).toBe('docs/report.md')
    const rawBtn = within(header).getByTestId('artifact-toggle-raw')
    const unmarkBtn = within(header).getByTestId('artifact-toggle-mark')
    const openEditorBtn = within(header).getByTestId('artifact-open-editor')
    const pickBtn = within(header).getByTestId('artifact-pick-toggle')
    expect(rawBtn.textContent).toBe('Raw')
    expect(unmarkBtn.textContent).toBe('Unmark')
    expect(openEditorBtn.textContent).toBe('Open in Editor')
    expect(pickBtn.textContent).toContain('Mark File as Artifact')

    // Zero extra sub-header row or standalone Raw button inside <section>
    const section = container.querySelector('section')!
    expect(section).toBeTruthy()
    expect(section.querySelector('h2')).toBeNull()
    expect(section.querySelectorAll('[data-slot="button"]').length).toBe(0)

    // Raw/Preview toggle works directly from the single top header
    fireEvent.click(rawBtn)
    expect(rawBtn.textContent).toBe('Preview')
    expect(section.querySelector('pre')?.textContent).toContain('# Deliverable Title')
    fireEvent.click(rawBtn)
    expect(rawBtn.textContent).toBe('Raw')
    expect(within(section).getByRole('heading', { name: 'Deliverable Title' })).toBeTruthy()

    // Compact button sizing check across ArtifactsPage
    assertAllButtonsCompact(container)

    // Verify zh-CN labels inside the single <header>
    await setUiLang('zh')
    expect(within(header).getByRole('heading', { name: '交付物' })).toBeTruthy()
    expect(within(header).getByTestId('artifact-toggle-mark').textContent).toBe('取消标记')
    expect(within(header).getByTestId('artifact-open-editor').textContent).toBe('在编辑器中打开')
    expect(within(header).getByTestId('artifact-pick-toggle').textContent).toContain('标记文件为交付物')
  })

  it('removes the redundant top "Mark as Artifact" / "标记为交付物" bar from TabGroupEditorSlot above open .md and .html files', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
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
              is_git: true,
              branch: 'main',
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      if (route === 'file' && url.searchParams.get('path') === '.orch/artifacts.json') {
        return Response.json({ content: JSON.stringify(['docs/report.md']), sha256: 'sha1' })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    const worktreeId = 'demo::/ws/demo'
    useAppStore.setState({
      openFiles: [
        {
          id: 'file-md',
          filePath: '/ws/demo/docs/report.md',
          relativePath: 'docs/report.md',
          worktreeId,
          language: 'markdown',
          isDirty: false,
          mode: 'edit'
        },
        {
          id: 'file-html',
          filePath: '/ws/demo/docs/report.html',
          relativePath: 'docs/report.html',
          worktreeId,
          language: 'html',
          isDirty: false,
          mode: 'edit'
        }
      ] as never
    })

    // Open .md file in EN
    const { rerender } = render(
      <TranslationScopeProvider>
        <TabGroupEditorSlot
          worktreeId={worktreeId}
          activeFileId="file-md"
          activeViewStateId="vs-md"
          isVisible
          isFocused
          markdownAnnotationsEnabled={false}
          attachEditorFileDropOwner={vi.fn()}
        />
      </TranslationScopeProvider>
    )

    expect(await screen.findByTestId('mock-editor-panel')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Mark as Artifact|Artifact|标记为交付物|交付物/i })).toBeNull()

    // Open .html file in ZH
    await setUiLang('zh')
    rerender(
      <TranslationScopeProvider>
        <TabGroupEditorSlot
          worktreeId={worktreeId}
          activeFileId="file-html"
          activeViewStateId="vs-html"
          isVisible
          isFocused
          markdownAnnotationsEnabled={false}
          attachEditorFileDropOwner={vi.fn()}
        />
      </TranslationScopeProvider>
    )

    expect(await screen.findByTestId('mock-editor-panel')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Mark as Artifact|Artifact|标记为交付物|交付物/i })).toBeNull()

    // orch-view::* routing remains intact
    expect(resolveOrchCenterView('orch-view::board')).toEqual(
      expect.objectContaining({ kind: 'board' })
    )
    expect(resolveOrchCenterView('orch-view::mirror?assignment=A-1')).toEqual(
      expect.objectContaining({
        kind: 'mirror',
        assignmentId: 'A-1'
      })
    )

    // Onboarding artifacts step references File Viewer / Artifacts instead of editor header
    await setUiLang('en')
    const artifactsStep = localizedSteps().find((s) => s.id === 'artifacts')
    expect(artifactsStep?.description).toContain('File Viewer')
    expect(artifactsStep?.takeaways[0]).toContain('File Viewer')
  })

  it('supports manual creation and From Markdown Path (Load preview & direct submit) in redesigned OrchCreateSkillButton', async () => {
    const postedBodies: Array<Record<string, unknown>> = []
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
              is_git: true,
              branch: 'main',
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      if (route === 'files') {
        return Response.json({ files: ['docs/deploy.md', 'README.md', 'src/index.ts'] })
      }
      if (route === 'skills' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        postedBodies.push(body)
        if (body.action === 'preview_path') {
          return Response.json({
            ok: true,
            preview: {
              name: 'deploy-checklist',
              description: 'Loaded from frontmatter',
              content: '# Deploy Checklist\n\n1. Build\n2. Verify\n',
              resolved_path: '/ws/demo/docs/deploy.md'
            }
          })
        }
        return Response.json({ ok: true, skill: { name: body.name ?? 'quick-guide' } })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    ;(window as unknown as { api: unknown }).api = {
      fs: {
        listMarkdownDocuments: vi.fn(async () => [
          { name: 'deploy.md', basename: 'deploy.md', relativePath: 'docs/deploy.md', filePath: '/ws/demo/docs/deploy.md' },
          { name: 'README.md', basename: 'README.md', relativePath: 'README.md', filePath: '/ws/demo/README.md' }
        ]),
        readFile: vi.fn(async () => ({
          content: '---\nname: fallback-skill\ndescription: From client fallback\n---\n\n# Body\n'
        }))
      }
    }

    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    const { container } = render(
      <TranslationScopeProvider>
        <OrchCreateSkillButton />
      </TranslationScopeProvider>
    )

    // 1. Trigger button uses compact toolbar size
    const trigger = screen.getByTestId('orch-new-skill-button')
    expect(trigger.getAttribute('data-size')).toBe('toolbar')
    fireEvent.click(trigger)

    const dialog = await screen.findByTestId('orch-new-skill-dialog')
    assertAllButtonsCompact(dialog)

    // 2. Manual creation flow
    fireEvent.change(screen.getByTestId('orch-skill-name-input'), {
      target: { value: 'manual-skill' }
    })
    fireEvent.change(screen.getByTestId('orch-skill-description-input'), {
      target: { value: 'Manual summary' }
    })
    fireEvent.change(screen.getByTestId('orch-skill-instructions-input'), {
      target: { value: '# Manual\n\nSteps.' }
    })
    fireEvent.click(screen.getByTestId('orch-skill-save-btn'))

    await waitFor(() => {
      expect(screen.queryByTestId('orch-new-skill-dialog')).toBeNull()
    })
    expect(postedBodies[0]).toEqual({
      scope: 'project',
      name: 'manual-skill',
      description: 'Manual summary',
      content: '# Manual\n\nSteps.'
    })

    // 3. From Markdown Path flow with workspace suggestion + Load preview
    fireEvent.click(screen.getByTestId('orch-new-skill-button'))
    await screen.findByTestId('orch-new-skill-dialog')
    fireEvent.click(screen.getByTestId('orch-skill-mode-path'))

    const suggestion = await screen.findByTestId('orch-skill-md-suggestion-docs/deploy.md')
    fireEvent.click(suggestion)

    await waitFor(() => {
      expect((screen.getByTestId('orch-skill-name-input') as HTMLInputElement).value).toBe(
        'deploy-checklist'
      )
      expect((screen.getByTestId('orch-skill-description-input') as HTMLInputElement).value).toBe(
        'Loaded from frontmatter'
      )
      expect((screen.getByTestId('orch-skill-instructions-input') as HTMLTextAreaElement).value).toContain(
        '# Deploy Checklist'
      )
      expect(screen.getByTestId('orch-skill-resolved-path').textContent).toContain(
        '/ws/demo/docs/deploy.md'
      )
    })

    assertAllButtonsCompact(screen.getByTestId('orch-new-skill-dialog'))

    fireEvent.click(screen.getByTestId('orch-skill-save-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('orch-new-skill-dialog')).toBeNull()
    })
    expect(postedBodies[1]).toEqual({
      action: 'preview_path',
      source_path: 'docs/deploy.md'
    })
    expect(postedBodies[2]).toEqual({
      scope: 'project',
      source_path: 'docs/deploy.md',
      name: 'deploy-checklist',
      description: 'Loaded from frontmatter',
      content: '# Deploy Checklist\n\n1. Build\n2. Verify\n'
    })

    // 4. From Markdown Path direct submit WITHOUT clicking Load
    fireEvent.click(screen.getByTestId('orch-new-skill-button'))
    await screen.findByTestId('orch-new-skill-dialog')
    fireEvent.click(screen.getByTestId('orch-skill-mode-path'))
    fireEvent.change(screen.getByTestId('orch-skill-source-path-input'), {
      target: { value: '~/.orch/notes/quick-guide.md' }
    })
    const saveBtn = screen.getByTestId('orch-skill-save-btn') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(screen.queryByTestId('orch-new-skill-dialog')).toBeNull()
    })
    expect(postedBodies[3]).toEqual({
      scope: 'project',
      source_path: '~/.orch/notes/quick-guide.md'
    })

    // 5. Client-side readFile fallback in previewOrchSkillFromPath when preview_path returns empty
    globalThis.fetch = vi.fn(async () => Response.json({})) as typeof fetch
    const fallbackPreview = await previewOrchSkillFromPath({
      sourcePath: 'docs/fallback.md',
      projectId: 'demo'
    })
    expect(fallbackPreview).toEqual({
      name: 'fallback-skill',
      description: 'From client fallback',
      content: '# Body\n',
      resolved_path: 'docs/fallback.md'
    })

    expect(container).toBeTruthy()
  })

  it('supports Upload Zip mode with preview, file list display, and import submit in OrchCreateSkillButton', async () => {
    const postedBodies: Array<Record<string, unknown>> = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        postedBodies.push(body)
        if (body.action === 'preview_zip') {
          return Response.json({
            ok: true,
            preview: {
              name: 'zip-analyzer',
              description: 'Bundled analysis skill',
              content: '# Zip Analyzer\n\nRun scripts/run.py\n',
              files: ['SKILL.md', 'scripts/run.py', 'references/spec.md'],
              file_count: 3,
              total_bytes: 512,
              filename: 'zip-analyzer.zip'
            }
          })
        }
        return Response.json({ ok: true, skill: { name: body.name ?? 'zip-analyzer', scope: body.scope ?? 'project' } })
      }
      return Response.json({ files: [] })
    }) as typeof fetch

    render(
      <TooltipProvider>
        <TranslationScopeProvider>
          <OrchCreateSkillButton />
        </TranslationScopeProvider>
      </TooltipProvider>
    )

    fireEvent.click(screen.getByTestId('orch-new-skill-button'))
    await screen.findByTestId('orch-new-skill-dialog')
    fireEvent.click(screen.getByTestId('orch-skill-mode-zip'))

    const fileInput = screen.getByTestId('orch-skill-zip-file-input') as HTMLInputElement
    const fakeZip = new File([new Uint8Array([80, 75, 5, 6])], 'zip-analyzer.zip', { type: 'application/zip' })
    fireEvent.change(fileInput, { target: { files: [fakeZip] } })

    await screen.findByTestId('orch-skill-zip-file-list')
    expect((screen.getByTestId('orch-skill-name-input') as HTMLInputElement).value).toBe('zip-analyzer')
    expect((screen.getByTestId('orch-skill-description-input') as HTMLInputElement).value).toBe('Bundled analysis skill')
    expect(screen.getByTestId('orch-skill-zip-file-list').textContent).toContain('scripts/run.py')

    fireEvent.click(screen.getByTestId('orch-skill-save-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('orch-new-skill-dialog')).toBeNull()
    })

    expect(postedBodies[0]).toMatchObject({ action: 'preview_zip', filename: 'zip-analyzer.zip' })
    expect(postedBodies[1]).toMatchObject({
      action: 'import_zip',
      filename: 'zip-analyzer.zip',
      scope: 'project',
      name: 'zip-analyzer',
      description: 'Bundled analysis skill'
    })
  })

  it('keeps all buttons compact across SkillsPageHeader, SkillDetailDialog, ArtifactMark, and OrchOnboardingGuide', async () => {
    ;(window as unknown as { api: unknown }).api = {
      fs: {
        readFile: vi.fn(async () => ({ content: '# Guide\n\nDetails.' }))
      }
    }

    const { container } = render(
      <TooltipProvider>
        <TranslationScopeProvider>
          <SkillsPageHeader
            skillCount={1}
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
          <ArtifactMark project="demo" path="docs/report.md" />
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
        </TranslationScopeProvider>
      </TooltipProvider>
    )

    await screen.findByRole('heading', { name: 'Guide' })
    assertAllButtonsCompact(container)
    assertAllButtonsCompact(screen.getByTestId('skill-detail-dialog'))

    cleanup()
    openOrchOnboardingModal('artifacts')
    render(
      <TranslationScopeProvider>
        <OrchOnboardingGuide />
      </TranslationScopeProvider>
    )
    const onboardingModal = await screen.findByTestId('orch-onboarding-modal')
    assertAllButtonsCompact(onboardingModal)
  })

  it('keeps WebConnect compact with Orch copy and zero animate-spin or standalone Orca fallback strings across owned shell directories', () => {
    const { container } = render(
      <TranslationScopeProvider>
        <WebConnect initialPairingInput={null} onConnected={vi.fn()} />
      </TranslationScopeProvider>
    )
    expect(screen.getByRole('heading', { name: 'Connect to Orch' })).toBeTruthy()
    expect(container.textContent).not.toMatch(/\bOrca\b/)
    assertAllButtonsCompact(container)

    const rendererSrcRoot = path.resolve(__dirname, '../src/renderer/src')

    // 1. Zero raw animate-spin spinners in owned Orch chrome / pairing files
    const spinnerCheckedFiles = [
      'web/pairing/WebConnect.tsx',
      'web/orch-ui/OrchProjectSwitcher.tsx',
      'web/orch-ui/OrchInputAttribution.tsx',
      'web/orch-ui/OrchCreateSkillButton.tsx',
      'web/orch-ui/phase2/OrchNeedsYouBar.tsx',
      'web/orch-ui/phase2/OrchMobileNav.tsx',
      'components/onboarding/landing/Landing.tsx',
      'components/sidebar/workspace-board/surface/WorkspaceKanbanCard.tsx',
      'components/sidebar/workspace-board/surface/WorkspaceKanbanDrawerContent.tsx'
    ]
    for (const relFile of spinnerCheckedFiles) {
      const content = fs.readFileSync(path.join(rendererSrcRoot, relFile), 'utf8')
      expect(content, `Unexpected animate-spin in ${relFile}`).not.toContain('animate-spin')
    }

    // 2. Zero user-visible t(..., '...Orca...') / translate(..., '...Orca...') fallback strings
    const scanTargets = [
      'app-shell',
      'components/onboarding',
      'components/artifacts',
      'components/skills',
      'components/sidebar',
      'components/right-sidebar',
      'components/terminal-pane',
      'components/activity',
      'web/pairing/WebConnect.tsx',
      'web/orch-ui/OrchProjectSwitcher.tsx',
      'web/orch-ui/OrchInputAttribution.tsx',
      'web/orch-ui/OrchCreateSkillButton.tsx',
      'web/orch-ui/phase2/OrchNeedsYouBar.tsx',
      'web/orch-ui/phase2/OrchMobileNav.tsx',
      'web/orch-ui/onboarding'
    ]
    const collectFiles = (targetPath: string): string[] => {
      if (!fs.existsSync(targetPath)) return []
      const stat = fs.statSync(targetPath)
      if (stat.isFile()) return [targetPath]
      const results: string[] = []
      for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
        const child = path.join(targetPath, entry.name)
        if (entry.isDirectory()) {
          results.push(...collectFiles(child))
        } else if (
          (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
          !entry.name.endsWith('.test.ts') &&
          !entry.name.endsWith('.test.tsx') &&
          !entry.name.includes('fixture')
        ) {
          results.push(child)
        }
      }
      return results
    }

    const i18nFallbackOrcaRegex =
      /\b(?:t|tr|translate)\(\s*['"`][^'"`]+['"`]\s*,\s*['"`][^'"`]*\bOrca\b[^'"`]*['"`]/
    const standaloneOrcaInLiteral = /['"`][^'"`\n]*\bOrca\b[^'"`\n]*['"`]/
    const offending: string[] = []
    for (const relTarget of scanTargets) {
      for (const filePath of collectFiles(path.join(rendererSrcRoot, relTarget))) {
        const source = fs.readFileSync(filePath, 'utf8')
        if (i18nFallbackOrcaRegex.test(source)) {
          offending.push(path.relative(rendererSrcRoot, filePath))
          continue
        }
        // Also check single-line string literals (skipping comments/imports)
        for (const line of source.split('\n')) {
          const trimmed = line.trim()
          if (
            trimmed.startsWith('//') ||
            trimmed.startsWith('*') ||
            trimmed.startsWith('/*') ||
            trimmed.startsWith('import ')
          ) {
            continue
          }
          const codePart = line.replace(/\/\/.*$/, '')
          if (standaloneOrcaInLiteral.test(codePart)) {
            offending.push(`${path.relative(rendererSrcRoot, filePath)}: ${trimmed.slice(0, 100)}`)
            break
          }
        }
      }
    }
    expect(offending).toEqual([])
  })
})
