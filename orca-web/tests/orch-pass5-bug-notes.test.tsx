import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { i18n } from '@/i18n/i18n'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { AppRail } from '@/components/app-rail/AppRail'
import { useAppStore } from '@/store'
import { refreshOrchHubWorkspaces } from '@/web/orch-bridge/orch-hub-store'
import { ORCH_BUG_NOTES_FILE_PATH } from '@/web/orch-ui/OrchBugNotesModal'
import * as orchTabActions from '@/web/orch-ui/orch-tab-actions'

const DISALLOWED_BUTTON_SIZES = new Set(['default', 'lg', 'icon', 'icon-lg'])

function setOrchWebFlags(enabled: boolean): void {
  ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = enabled
  ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = enabled
}

describe('Pass-5 #8 — Bottom-Left Rail Bug Notes Quick Collector', () => {
  const originalFetch = globalThis.fetch
  const originalClipboard = navigator.clipboard
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  const prevAppState = useAppStore.getState()

  beforeEach(async () => {
    setOrchWebFlags(true)
    window.history.replaceState({}, '', '/proxy/8766/')
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  })

  afterEach(async () => {
    cleanup()
    globalThis.fetch = originalFetch
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard
    })
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    useAppStore.setState(prevAppState)
    await act(async () => {
      await i18n.changeLanguage('en')
    })
    vi.restoreAllMocks()
  })

  function installMockBackend(initialMarkdown = '', options?: { bugNotes404?: boolean }) {
    let markdown = initialMarkdown
    const postCalls: Array<{ route: string; body: Record<string, unknown> }> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      const route = url.pathname.replace(/^.*\/api\//, '')
      const method = (init?.method ?? 'GET').toUpperCase()

      if (route === 'hub/workspaces') {
        return Response.json({
          ok: true,
          active_project_id: 'demo-proj',
          projects: [
            {
              id: 'demo-proj',
              name: 'Demo Project',
              workspace: '/ws/demo-proj',
              is_git: true,
              branch: 'main',
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      if (route === 'state') {
        return Response.json({ ok: true, agents: {} })
      }
      if (route === 'bug-notes') {
        if (options?.bugNotes404) {
          return new Response(JSON.stringify({ error: 'not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        if (method === 'GET') {
          return Response.json({ ok: true, content: markdown, path: ORCH_BUG_NOTES_FILE_PATH })
        }
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          postCalls.push({ route, body })
          const note = String(body.note ?? '').trim()
          const entry = `## 2026-12-27 12:00:00 UTC\n\n${note}\n`
          markdown = markdown.trim() ? `${markdown.trimEnd()}\n\n${entry}` : `# Bug Notes\n\n${entry}`
          return Response.json({ ok: true, content: markdown, path: ORCH_BUG_NOTES_FILE_PATH })
        }
      }
      if (route === 'file' && url.searchParams.get('path') === ORCH_BUG_NOTES_FILE_PATH) {
        return Response.json({ content: markdown })
      }
      if (route === 'file-save') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        postCalls.push({ route, body })
        if (body.path === ORCH_BUG_NOTES_FILE_PATH && typeof body.content === 'string') {
          markdown = body.content
        }
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    return {
      getMarkdown: () => markdown,
      postCalls
    }
  }

  function renderRail() {
    return render(
      <TranslationScopeProvider>
        <TooltipProvider>
          <AppRail listVisible />
        </TooltipProvider>
      </TranslationScopeProvider>
    )
  }

  it('renders orch-bug-notes-rail-button in Orch Web mode and opens a minimal single-textarea modal with NO title input and compact buttons', async () => {
    installMockBackend('# Bug Notes\n\n## 2026-12-27 11:00:00 UTC\n\nExisting note\n')
    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    renderRail()

    const railBtn = screen.getByTestId('orch-bug-notes-rail-button')
    expect(railBtn).toBeTruthy()
    expect(railBtn.getAttribute('data-app-rail-item')).toBe('orchBugNotes')

    fireEvent.click(railBtn)

    const modal = await screen.findByTestId('orch-bug-notes-modal')
    expect(modal).toBeTruthy()
    expect(modal.textContent).toContain('.orch/bug-notes.md')
    expect(modal.textContent).not.toMatch(/\bOrca\b/)

    // Single textarea, NO text input / title input field
    expect(modal.querySelectorAll('textarea').length).toBe(1)
    expect(modal.querySelectorAll('input').length).toBe(0)

    // Every modal button uses compact sizing (h-6 / h-7, zero h-9 / h-10)
    const buttons = modal.querySelectorAll<HTMLElement>('[data-slot="button"]')
    expect(buttons.length).toBe(4)
    for (const btn of buttons) {
      const size = btn.getAttribute('data-size') ?? 'default'
      expect(DISALLOWED_BUTTON_SIZES.has(size)).toBe(false)
      expect(btn.className).toMatch(/\b(h-6|h-7)\b/)
      expect(btn.className).not.toMatch(/\b(h-9|h-10)\b/)
    }

    await waitFor(() => {
      expect(screen.getByTestId('orch-bug-notes-summary').textContent).toContain('1 note')
    })
  })

  it('submits a note to POST /api/bug-notes, clears textarea, updates accumulated Markdown, and supports Cmd/Ctrl+Enter', async () => {
    const backend = installMockBackend('')
    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    renderRail()
    fireEvent.click(screen.getByTestId('orch-bug-notes-rail-button'))

    const textarea = (await screen.findByTestId('orch-bug-notes-textarea')) as HTMLTextAreaElement
    const submitBtn = screen.getByTestId('orch-bug-notes-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(textarea, { target: { value: 'Sidebar badge flickers on resize' } })
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(textarea.value).toBe('')
      expect(screen.getByTestId('orch-bug-notes-status').textContent).toContain(
        'Appended to .orch/bug-notes.md'
      )
    })

    expect(backend.postCalls).toHaveLength(1)
    expect(backend.postCalls[0]).toEqual({
      route: 'bug-notes',
      body: { note: 'Sidebar badge flickers on resize' }
    })
    expect(backend.getMarkdown()).toContain('Sidebar badge flickers on resize')

    // Second note via Ctrl+Enter
    fireEvent.change(textarea, { target: { value: 'Second quick capture' } })
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(textarea.value).toBe('')
      expect(screen.getByTestId('orch-bug-notes-summary').textContent).toContain('2 notes')
    })
    expect(backend.getMarkdown()).toContain('Second quick capture')
  })

  it('falls back cleanly to GET /api/file + POST /api/file-save when /api/bug-notes returns 404', async () => {
    const backend = installMockBackend('# Bug Notes\n\n## 2026-12-27 10:00:00 UTC\n\nOlder bug\n', {
      bugNotes404: true
    })
    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    renderRail()
    fireEvent.click(screen.getByTestId('orch-bug-notes-rail-button'))

    const textarea = (await screen.findByTestId('orch-bug-notes-textarea')) as HTMLTextAreaElement
    await waitFor(() => {
      expect(screen.getByTestId('orch-bug-notes-summary').textContent).toContain('1 note')
    })

    fireEvent.change(textarea, { target: { value: 'Fallback saved note' } })
    fireEvent.click(screen.getByTestId('orch-bug-notes-submit'))

    await waitFor(() => {
      expect(textarea.value).toBe('')
    })
    expect(backend.postCalls[0]?.route).toBe('file-save')
    expect(backend.postCalls[0]?.body.path).toBe(ORCH_BUG_NOTES_FILE_PATH)
    expect(backend.getMarkdown()).toContain('Older bug')
    expect(backend.getMarkdown()).toContain('Fallback saved note')
  })

  it('copies accumulated Markdown to clipboard, downloads a .md file, and opens .orch/bug-notes.md in the editor', async () => {
    const initialMd = '# Bug Notes\n\n## 2026-12-27 11:30:00 UTC\n\nCopy & download target\n'
    installMockBackend(initialMd)
    await act(async () => {
      await refreshOrchHubWorkspaces()
    })

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })

    const createObjectURLSpy = vi.fn(() => 'blob:orch-bug-notes-test')
    const revokeObjectURLSpy = vi.fn()
    URL.createObjectURL = createObjectURLSpy
    URL.revokeObjectURL = revokeObjectURLSpy

    let clickedDownloadAttr = ''
    let clickedHref = ''
    const origCreateElement = document.createElement.bind(document)
    const createElementSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options)
        if (tagName.toLowerCase() === 'a') {
          vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
            clickedDownloadAttr = (el as HTMLAnchorElement).download
            clickedHref = (el as HTMLAnchorElement).href
          })
        }
        return el
      })

    const openFileSpy = vi
      .spyOn(orchTabActions, 'openOrchWorkspaceFileTab')
      .mockImplementation(() => {})

    renderRail()
    fireEvent.click(screen.getByTestId('orch-bug-notes-rail-button'))

    await waitFor(() => {
      expect(screen.getByTestId('orch-bug-notes-summary').textContent).toContain('1 note')
    })

    // 1. Copy Markdown
    const copyBtn = screen.getByTestId('orch-bug-notes-copy')
    fireEvent.click(copyBtn)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(initialMd)
      expect(copyBtn.textContent).toContain('Copied')
    })

    // 2. Download .md
    fireEvent.click(screen.getByTestId('orch-bug-notes-download'))
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1)
    expect(clickedDownloadAttr).toBe('demo-proj-bug-notes.md')
    expect(clickedHref).toBe('blob:orch-bug-notes-test')

    // 3. Open .md in editor closes the modal
    fireEvent.click(screen.getByTestId('orch-bug-notes-open-file'))
    expect(openFileSpy).toHaveBeenCalledWith(
      ORCH_BUG_NOTES_FILE_PATH,
      expect.objectContaining({ project: expect.objectContaining({ id: 'demo-proj' }) })
    )
    await waitFor(() => {
      expect(screen.queryByTestId('orch-bug-notes-modal')).toBeNull()
    })

    createElementSpy.mockRestore()
  })
})
