import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { i18n } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import {
  createOrchFileApi,
  ORCH_CANONICAL_WORKSPACE_MD_TEMPLATES
} from '@/web/orch-bridge/orch-fs-git-api'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { openOrchWorkspaceFileTab } from '@/web/orch-ui/orch-tab-actions'
import {
  DAG_CARD_MAX_HEIGHT,
  DAG_CARD_WIDTH,
  formatBoardCardDescriptionPreview,
  OrchAssignmentBoardTab
} from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

const initialAppState = useAppStore.getState()

function makeStateSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    rev: 1,
    paused: true,
    rounds: 0,
    turns: {},
    now: 1735000100,
    settings: { night: false },
    agents: {
      manager: {
        id: 'manager',
        role: 'manager',
        status: 'idle',
        lifecycle: 'open',
        choice: { backend: 'claude', model_id: 'claude-opus-4-6', effort: 'high' }
      },
      'worker-1': {
        id: 'worker-1',
        role: 'worker',
        tier: 'deep',
        status: 'idle',
        lifecycle: 'open',
        choice: { backend: 'codex', model_id: 'gpt-5.4', effort: 'high' }
      }
    },
    work_board: {
      flow_revision: 'rev-p5',
      items: {
        'A-1': {
          id: 'A-1',
          title: 'Design resilient event-driven assignment pipeline with bounded latency guarantees',
          description:
            '## Deliverable\n- **Implement** `ingest()` with [spec](https://example.com) and *backpressure*.\n> Verify zero dropped frames.',
          order: 0,
          status: 'current',
          assignees: ['worker-1']
        },
        'A-2': {
          id: 'A-2',
          title: 'Compact card without description',
          description: '',
          order: 1,
          status: 'pending',
          flow_after: ['A-1'],
          assignees: ['worker-1']
        },
        'A-3': {
          id: 'A-3',
          title: 'Card populated via notes fallback',
          notes: '### Notes\n1. Check `golden.md` alignment\n2. Confirm benchmarks',
          order: 2,
          status: 'done',
          flow_after: ['A-2'],
          assignees: ['worker-1']
        }
      }
    },
    rubrics: {},
    mirror_groups: {},
    golden: { path: '.orch/golden.md' },
    task_board: { path: 'task-board.md' },
    ...overrides
  }
}

function makeHubPayload(paused = true) {
  return {
    ok: true,
    active_project: 'p5',
    projects: [
      {
        id: 'p5',
        name: 'Pass5 Workspace',
        workspace: '/tmp/ws-p5',
        mode: 'local',
        active: true,
        paused,
        has_orch_run: true,
        roster: [
          {
            id: 'manager',
            display: 'Manager',
            role: 'manager',
            group: 'manager',
            order_key: [0, 0, 'manager'],
            tier: 'deep',
            status: 'idle',
            model: 'claude-opus-4-6',
            backend: 'claude',
            effort: 'high',
            paired_with: '',
            unread: 0
          },
          {
            id: 'worker-1',
            display: 'worker-1',
            role: 'worker',
            group: 'workers',
            order_key: [1, 1, 'worker-1'],
            tier: 'deep',
            status: 'idle',
            model: 'gpt-5.4',
            backend: 'codex',
            effort: 'high',
            paired_with: '',
            unread: 0
          }
        ]
      }
    ]
  }
}

describe('Pass-5 Board Proportions, Single-Row Quick Open, Auto-Create Fallback & Initial Start', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    useAppStore.setState(initialAppState, true)
    await i18n.changeLanguage('en')
    setActiveOrchProjectId('p5')
  })

  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    await i18n.changeLanguage('en')
  })

  it('#2: renders 288px Assignment Board DAG cards capped at max-h-[208px] (<= 0.75 ratio) with line-clamp-2 title & stripped markdown description preview', async () => {
    const snap = makeStateSnapshot()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/hub/workspaces')) return jsonResponse(makeHubPayload(true))
        if (url.includes('/api/state')) return jsonResponse(snap)
        return jsonResponse({ ok: true })
      })
    )

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('p5')

    render(
      <TooltipProvider>
        <OrchAssignmentBoardTab projectId="p5" />
      </TooltipProvider>
    )

    expect(DAG_CARD_WIDTH).toBe(288)
    expect(DAG_CARD_MAX_HEIGHT).toBe(208)
    expect(DAG_CARD_MAX_HEIGHT / DAG_CARD_WIDTH).toBeLessThanOrEqual(0.75)

    const cardA1 = document.querySelector<HTMLElement>('[data-assignment-id="A-1"]')!
    const cardA2 = document.querySelector<HTMLElement>('[data-assignment-id="A-2"]')!
    const cardA3 = document.querySelector<HTMLElement>('[data-assignment-id="A-3"]')!
    expect(cardA1).not.toBeNull()
    expect(cardA2).not.toBeNull()
    expect(cardA3).not.toBeNull()

    // 288px wide, capped at 208px height, sleek Kanban padding & overflow-hidden
    expect(cardA1.style.width).toBe('288px')
    expect(cardA1.style.maxHeight).toBe('208px')
    expect(cardA1.className).toContain('w-[288px]')
    expect(cardA1.className).toContain('max-h-[208px]')
    expect(cardA1.className).toContain('overflow-hidden')
    expect(cardA1.className).toContain('px-3.5')
    expect(cardA1.className).toContain('py-2.5')

    // Title uses line-clamp-2 (not single-line truncate)
    const titleEl = cardA1.querySelector('h3')!
    expect(titleEl.className).toContain('line-clamp-2')
    expect(titleEl.className).toContain('text-[13px]')

    // Description preview strips markdown syntax cleanly
    const previewA1 = within(cardA1).getByTestId('orch-board-card-desc-preview')
    expect(previewA1.className).toContain('line-clamp-2')
    expect(previewA1.textContent).toBe(
      'Deliverable Implement ingest() with spec and backpressure. Verify zero dropped frames.'
    )

    // Short card without description omits description preview
    expect(within(cardA2).queryByTestId('orch-board-card-desc-preview')).toBeNull()

    // Notes fallback also renders clean description preview
    const previewA3 = within(cardA3).getByTestId('orch-board-card-desc-preview')
    expect(previewA3.textContent).toBe('Notes Check golden.md alignment Confirm benchmarks')

    // SVG connector path starts from 288px card right edge (col 0 -> x=288)
    const edgeA1ToA2 = document.querySelector<SVGPathElement>('path[data-edge="A-1→A-2"]')!
    expect(edgeA1ToA2).not.toBeNull()
    expect(edgeA1ToA2.getAttribute('d')).toMatch(/^M288 /)

    expect(
      formatBoardCardDescriptionPreview({
        id: 'x',
        title: 't',
        order: 0,
        goal: '# Goal\n```ts\nconst ok = true\n```'
      })
    ).toBe('Goal const ok = true')
  })

  it('#5: renders all 4 Quick Open MD buttons on a single flex-nowrap row with truncate spans and full-path titles', async () => {
    const snap = makeStateSnapshot()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/hub/workspaces')) return jsonResponse(makeHubPayload(true))
        if (url.includes('/api/state')) return jsonResponse(snap)
        return jsonResponse({ ok: true })
      })
    )

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('p5')

    const onOpenFile = vi.fn()
    render(<OrchInspectorPanel projectId="p5" onOpenFile={onOpenFile} />)

    const quickOpenRow = screen.getByTestId('orch-inspector-quick-open-row')
    expect(quickOpenRow.className).toContain('flex-nowrap')
    expect(quickOpenRow.className).toContain('overflow-hidden')
    expect(quickOpenRow.className).not.toContain('flex-wrap')

    const expected: Array<[string, string, string]> = [
      ['orch-inspector-open-goal', 'goal.md', '.orch/goal.md'],
      ['orch-inspector-open-golden', 'golden.md', '.orch/golden.md'],
      ['orch-inspector-open-tasks', 'task-board.md', 'task-board.md'],
      ['orch-inspector-open-milestones', 'milestones.md', 'milestones.md']
    ]

    const buttons = within(quickOpenRow).getAllByRole('button')
    expect(buttons).toHaveLength(4)

    for (const [testId, shortName, fullPath] of expected) {
      const btn = within(quickOpenRow).getByTestId(testId)
      expect(btn.getAttribute('title')).toBe(fullPath)
      expect(btn.className).toContain('min-w-0')
      expect(btn.className).toContain('flex-1')
      const labelSpan = btn.querySelector('span.truncate')
      expect(labelSpan?.textContent).toBe(shortName)
      fireEvent.click(btn)
      expect(onOpenFile).toHaveBeenCalledWith(fullPath)
    }
  })

  it('#1: auto-creates missing canonical workspace MD files (.orch/golden.md, .orch/bug-notes.md) via Quick Open, fs.readFile, and fs.stat', async () => {
    const createdFiles = new Map<string, string>()
    const savedCalls: Array<{ path: string; content: string }> = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const parsedUrl = new URL(url, 'http://127.0.0.1:8765')
        if (url.includes('/api/hub/workspaces')) return jsonResponse(makeHubPayload(true))
        if (url.includes('/api/state')) return jsonResponse(makeStateSnapshot())
        if (parsedUrl.pathname.endsWith('/api/file') && (!init?.method || init.method === 'GET')) {
          const rel = parsedUrl.searchParams.get('path') ?? ''
          if (createdFiles.has(rel)) {
            return jsonResponse({
              content: createdFiles.get(rel),
              sha256: `sha-${rel}`,
              size: createdFiles.get(rel)!.length
            })
          }
          return jsonResponse({ ok: false, error: 'not found' }, 404)
        }
        if (parsedUrl.pathname.endsWith('/api/file-save') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as { path: string; content: string }
          createdFiles.set(body.path, body.content)
          savedCalls.push(body)
          return jsonResponse({ ok: true, sha256: `sha-${body.path}`, mtime: 1735000200 })
        }
        if (parsedUrl.pathname.endsWith('/api/hub/fs') && parsedUrl.searchParams.get('action') === 'stat') {
          const rel = parsedUrl.searchParams.get('path') ?? ''
          if (createdFiles.has(rel)) {
            return jsonResponse({
              ok: true,
              exists: true,
              entry: { kind: 'file', size: createdFiles.get(rel)!.length, mtime: 1735000200 }
            })
          }
          return jsonResponse({ ok: true, exists: false })
        }
        return jsonResponse({ ok: true })
      })
    )

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('p5')

    // 1. Direct fs.readFile on missing .orch/golden.md auto-creates with minimal heading
    const fsApi = createOrchFileApi()
    const goldenDoc = await fsApi.readFile!({ filePath: '/tmp/ws-p5/.orch/golden.md' })
    expect(goldenDoc.content).toBe('# Golden Board\n\n')
    expect(goldenDoc.isBinary).toBe(false)
    expect(savedCalls).toContainEqual({
      path: '.orch/golden.md',
      content: ORCH_CANONICAL_WORKSPACE_MD_TEMPLATES['.orch/golden.md']
    })

    // 2. Direct fs.stat on missing .orch/bug-notes.md auto-creates and returns valid file stat
    const bugNotesStat = (await fsApi.stat!({
      filePath: '/tmp/ws-p5/.orch/bug-notes.md'
    })) as unknown as { isFile: boolean; size: number }
    expect(bugNotesStat.isFile).toBe(true)
    expect(bugNotesStat.size).toBe('# Bug Notes\n\n'.length)
    expect(savedCalls).toContainEqual({
      path: '.orch/bug-notes.md',
      content: '# Bug Notes\n\n'
    })

    // 3. Quick Open via openOrchWorkspaceFileTab on missing milestones.md auto-creates before openFile
    const openFileSpy = vi.fn()
    useAppStore.setState({ openFile: openFileSpy as never })
    openOrchWorkspaceFileTab('milestones.md')

    await waitFor(() => {
      expect(savedCalls).toContainEqual({
        path: 'milestones.md',
        content: '# Milestones\n\n'
      })
      expect(openFileSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: '/tmp/ws-p5/milestones.md',
          relativePath: 'milestones.md'
        }),
        expect.anything()
      )
    })

    // 4. Non-canonical missing file still rejects cleanly (no accidental auto-creation)
    await expect(fsApi.readFile!({ filePath: '/tmp/ws-p5/does-not-exist.md' })).rejects.toThrow()
  })

  it('#6: shows Start (开始 in ZH) when paused at round 0 with 0 turns, Resume when round > 0 or turns exist, and Pause when running', async () => {
    let currentSnap = makeStateSnapshot({ paused: true, rounds: 0, turns: {} })
    const commands: Array<Record<string, unknown>> = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/api/hub/workspaces')) {
          return jsonResponse(makeHubPayload(Boolean(currentSnap.paused)))
        }
        if (url.includes('/api/state')) return jsonResponse(currentSnap)
        if (url.includes('/api/command') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
          commands.push(body)
          if (body.type === 'ResumeRun') {
            currentSnap = makeStateSnapshot({ paused: false, rounds: 0, turns: {} })
          }
          return jsonResponse({ ok: true, shown: 'Started' })
        }
        return jsonResponse({ ok: true })
      })
    )

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('p5')

    // 1. Initial unstarted paused state (EN) -> "Start", fires ResumeRun
    const { rerender } = render(<OrchInspectorPanel projectId="p5" />)
    const startBtn = screen.getByTestId('orch-inspector-pause-toggle')
    expect(startBtn.getAttribute('data-orch-run-action')).toBe('start')
    expect(startBtn.textContent?.trim()).toBe('Start')

    // Verify Chinese fallback renders "开始"
    await i18n.changeLanguage('zh')
    rerender(<OrchInspectorPanel projectId="p5" />)
    expect(screen.getByTestId('orch-inspector-pause-toggle').textContent?.trim()).toBe('开始')

    // Clicking Start dispatches ResumeRun and transitions to running ("Pause")
    await i18n.changeLanguage('en')
    rerender(<OrchInspectorPanel projectId="p5" />)
    fireEvent.click(screen.getByTestId('orch-inspector-pause-toggle'))

    await waitFor(() => {
      expect(commands).toContainEqual(expect.objectContaining({ type: 'ResumeRun' }))
      expect(screen.getByTestId('orch-inspector-pause-toggle').getAttribute('data-orch-run-action')).toBe(
        'pause'
      )
      expect(screen.getByTestId('orch-inspector-pause-toggle').textContent?.trim()).toBe('Pause')
    })

    // 2. Mid-run paused state (round > 0) -> "Resume"
    currentSnap = makeStateSnapshot({ paused: true, rounds: 2, turns: {} })
    await act(async () => {
      await refreshOrchProjectState('p5')
    })
    rerender(<OrchInspectorPanel projectId="p5" />)
    const resumeByRound = screen.getByTestId('orch-inspector-pause-toggle')
    expect(resumeByRound.getAttribute('data-orch-run-action')).toBe('resume')
    expect(resumeByRound.textContent?.trim()).toBe('Resume')

    // 3. Mid-run paused state (round == 0 but manager already ran a turn) -> "Resume"
    currentSnap = makeStateSnapshot({
      paused: true,
      rounds: 0,
      turns: { manager: { id: 'turn-1', started: 1735000010, ended: 1735000020, status: 'done' } }
    })
    await act(async () => {
      await refreshOrchProjectState('p5')
    })
    rerender(<OrchInspectorPanel projectId="p5" />)
    const resumeByTurn = screen.getByTestId('orch-inspector-pause-toggle')
    expect(resumeByTurn.getAttribute('data-orch-run-action')).toBe('resume')
    expect(resumeByTurn.textContent?.trim()).toBe('Resume')
  })
})
