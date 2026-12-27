import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import {
  buildRosterFromStateSnapshot,
  cleanOrchModelName,
  resolveOrchEffectiveEffort
} from '@/web/orch-bridge/orch-roster'
import {
  refreshOrchHubWorkspaces,
  type OrchHubProject
} from '@/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import {
  needsOrchProjectSetup,
  OPEN_ORCH_PROJECT_SETUP_EVENT,
  OrchProjectSetupCard
} from '@/web/orch-ui/OrchProjectSetupCard'
import { OrchAddProjectModal } from '@/web/orch-ui/OrchAddProjectModal'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import { OPEN_ORCH_ADD_PROJECT_EVENT } from '@/web/orch-ui/orch-tab-actions'

vi.mock('@/web/orch-ui/orch-tab-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/web/orch-ui/orch-tab-actions')>()
  return {
    ...actual,
    getFocusedOrchAgentId: vi.fn(() => null),
    getFocusedOrchCenterViewKind: vi.fn(() => null),
    ensureOrchProjectActiveInStore: vi.fn((p: OrchHubProject) => `${p.id}::${p.workspace}`),
    openOrchAgentChatTab: vi.fn(),
    openOrchCenterViewTab: vi.fn(),
    openOrchWorkspaceFileTab: vi.fn()
  }
})

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

const initialAppState = useAppStore.getState()

describe('Task 64 (Pass-3 Module 8 Frontend — Setup Modal Polish, Left Panel Cleanup & Model Card Hierarchy)', () => {
  const originalFetch = globalThis.fetch
  const originalApi = (window as unknown as { api?: unknown }).api

  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/proxy/8770/')
    setActiveOrchProjectId('demo', false)
    useAppStore.setState({ hydrationSucceeded: true, unifiedTabsByWorktree: {} })
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    ;(window as unknown as { api?: unknown }).api = originalApi
    useAppStore.setState(initialAppState)
    setActiveOrchProjectId(null, false)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('preserves qwen4-max / *-max model names and never infers "max" as an implicit effort suffix', () => {
    // Implicit effort inference must NEVER treat "-max" or " max" as effort
    expect(resolveOrchEffectiveEffort('qwen4-max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('qwen.dashscope.qwen4-max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('qwen-4 max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('Qwen4-Max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('qwen3.8-max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('qwen3-max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('qwen-max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('glm-4-max', '')).toBe('')
    expect(resolveOrchEffectiveEffort('minimax', '')).toBe('')
    expect(resolveOrchEffectiveEffort('claude-opus-4-6-max', '')).toBe('')

    // Explicit effort="max" still works, and low/medium/high/xhigh implicit suffixes still work
    expect(resolveOrchEffectiveEffort('claude-opus-4-6', 'max')).toBe('max')
    expect(resolveOrchEffectiveEffort('qwen.dashscope.qwen4-max', 'xhigh')).toBe('xhigh')
    expect(resolveOrchEffectiveEffort('codex.gpt-5.4-high', '')).toBe('high')
    expect(resolveOrchEffectiveEffort('codex.gpt-5.4-xhigh', '')).toBe('xhigh')

    // cleanOrchModelName preserves *-max and " max" intact even if effort === "max"
    expect(cleanOrchModelName('qwen4-max', '')).toBe('qwen4-max')
    expect(cleanOrchModelName('qwen4-max', 'max')).toBe('qwen4-max')
    expect(cleanOrchModelName('qwen.dashscope.qwen4-max', 'xhigh')).toBe('qwen4-max')
    expect(cleanOrchModelName('qwen-4 max', '')).toBe('qwen-4 max')
    expect(cleanOrchModelName('Qwen4-Max', 'high')).toBe('Qwen4-Max')
    expect(cleanOrchModelName('qwen3.8-max', '')).toBe('qwen3.8-max')
    expect(cleanOrchModelName('qwen3-max', 'max')).toBe('qwen3-max')
    expect(cleanOrchModelName('qwen-max', 'max')).toBe('qwen-max')
    expect(cleanOrchModelName('glm-4-max', 'max')).toBe('glm-4-max')
    expect(cleanOrchModelName('minimax', 'max')).toBe('minimax')
    expect(cleanOrchModelName('claude.anthropic.claude-haiku-4-5-high', 'high')).toBe('claude-haiku-4-5')
    expect(cleanOrchModelName('agy.google.gemini-4-neon-high', 'xhigh')).toBe('gemini-4-neon')
    expect(cleanOrchModelName('agy.google.gemini-4-carbon-low', 'high')).toBe('gemini-4-carbon')
    expect(cleanOrchModelName('claude.anthropic.claude-haiku-5-5-high', 'medium')).toBe('claude-haiku-5-5')
    expect(cleanOrchModelName('qwen.dashscope.qwen4-max', 'xhigh')).toBe('qwen4-max')
  })

  it('renders plain muted-gray "model effort" text without effort pills, top-right status badges on every card, and omits Project Setup on initialized projects', async () => {
    const snapshot = {
      version: 2,
      paused: false,
      now: 1700000100,
      agents: {
        manager: {
          role: 'manager',
          status: 'idle',
          choice: { backend: 'qwen', model_id: 'qwen.dashscope.qwen4-max', effort: 'xhigh' }
        },
        'worker-1': {
          role: 'worker',
          tier: 'deep',
          status: 'working',
          choice: { backend: 'claude', model_id: 'claude.anthropic.claude-haiku-4-5-high', effort: 'high' }
        },
        'worker-2': {
          role: 'worker',
          tier: 'fast',
          status: 'waiting_for_job',
          choice: { backend: 'codex', model_id: 'codex.gpt-5.4', effort: 'medium' }
        },
        'worker-3': {
          role: 'worker',
          tier: 'fast',
          status: 'error',
          choice: { backend: 'agy', model_id: 'agy.google.gemini-4-neon-high', effort: 'xhigh' }
        },
        monitor: {
          role: 'monitor',
          status: 'idle',
          stopped_by_user: true,
          choice: { backend: 'qwen', model_id: 'qwen-4 max', effort: '' }
        }
      },
      gates: {
        g1: { kind: 'question', agent: 'manager', closed: false }
      },
      open_jobs: {
        'worker-2/1': { id: 'worker-2/1', agent: 'worker-2', label: 'Run', command: 'pytest', state: 'running', started: 1700000050 },
        'worker-2/2': { id: 'worker-2/2', agent: 'worker-2', label: 'Lint', command: 'ruff', state: 'running', started: 1700000060 }
      }
    }

    const roster = buildRosterFromStateSnapshot(snapshot)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'demo',
          projects: [
            {
              id: 'demo',
              name: 'Demo',
              workspace: '/tmp/demo',
              // Even with empty cached goal, an initialized project (has_orch_run + roster) must NOT show Project Setup banner!
              goal: '',
              run_id: 'r1',
              run_dir: '/tmp/demo/.orch/runs/demo/r1',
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
      if (url.includes('/api/state')) return jsonResponse(snapshot)
      if (url.includes('hub/accounts')) return jsonResponse({ providers: [], usage: {} })
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    // Initialized project does not need first-time setup and never renders setup banner in Left Panel
    expect(needsOrchProjectSetup({ goal: '', roster, has_orch_run: true })).toBe(false)

    render(
      <TooltipProvider>
        <OrchTeamRosterSection />
      </TooltipProvider>
    )

    expect(screen.queryByTestId('orch-project-setup-banner')).toBeNull()

    // Plain gray space-separated model + effort (no pill/badge classes on effort)
    const mgrRow = screen.getByTestId('orch-roster-agent-manager').querySelector('[data-orch-model-row="manager"]')!
    expect(mgrRow.textContent).toBe('qwen4-max xhigh')
    const mgrEffort = mgrRow.querySelector('[data-orch-model-effort="xhigh"]')!
    expect(mgrEffort.className).toBe('')

    const w1Row = screen.getByTestId('orch-roster-agent-worker-1').querySelector('[data-orch-model-row="worker-1"]')!
    expect(w1Row.textContent).toBe('claude-haiku-4-5 high')

    const monRow = screen.getByTestId('orch-roster-agent-monitor').querySelector('[data-orch-model-row="monitor"]')!
    expect(monRow.textContent).toBe('qwen-4 max')
    expect(monRow.querySelector('[data-orch-model-effort]')).toBeNull()

    // Top-right runtime status badges present on EVERY card with semantic statuses
    expect(screen.getByTestId('orch-agent-status-manager').getAttribute('data-orch-status')).toBe('needs_you')
    expect(screen.getByTestId('orch-agent-status-manager').textContent).toBe('Needs you')

    expect(screen.getByTestId('orch-agent-status-worker-1').getAttribute('data-orch-status')).toBe('working')
    expect(screen.getByTestId('orch-agent-status-worker-1').textContent).toBe('Working')

    expect(screen.getByTestId('orch-agent-status-worker-2').getAttribute('data-orch-status')).toBe('waiting_job')
    expect(screen.getByTestId('orch-agent-status-worker-2').textContent).toBe('Waiting · 2 jobs')

    expect(screen.getByTestId('orch-agent-status-worker-3').getAttribute('data-orch-status')).toBe('error')
    expect(screen.getByTestId('orch-agent-status-worker-3').textContent).toBe('Failed')

    expect(screen.getByTestId('orch-agent-status-monitor').getAttribute('data-orch-status')).toBe('stopped')
    expect(screen.getByTestId('orch-agent-status-monitor').textContent).toBe('Stopped')
  })

  it('loads existing .orch/goal.md from disk when OrchProjectSetupCard opens, widens modal, moves Manager-optional note to tooltip, and uses compact footer buttons', async () => {
    const readFileMock = vi.fn(async ({ filePath }: { filePath: string }) => ({
      content: `# Disk Goal\nLoaded from ${filePath}`
    }))
    ;(window as unknown as { api?: unknown }).api = { fs: { readFile: readFileMock } }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'fresh',
          projects: [
            {
              id: 'fresh',
              name: 'Fresh Project',
              workspace: '/tmp/fresh',
              goal: '',
              run_id: '',
              run_dir: '',
              is_git: true,
              branch: 'main',
              paused: true,
              has_orch_run: false,
              mode: 'workspace_only',
              roster: []
            }
          ]
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    render(<OrchProjectSetupCard open onOpenChange={() => {}} projectId="fresh" />)

    const dialog = await screen.findByTestId('orch-project-setup-card')
    // Wider modal + taller textarea
    expect(dialog.className).toContain('sm:max-w-2xl')
    const textarea = within(dialog).getByTestId('orch-setup-goal-textarea') as HTMLTextAreaElement
    expect(textarea.className).toContain('min-h-[160px]')
    expect(textarea.className).toContain('sm:min-h-[200px]')

    // Loads existing .orch/goal.md from disk even when cached project.goal was empty
    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith({ filePath: '/tmp/fresh/.orch/goal.md' })
      expect(textarea.value).toBe('# Disk Goal\nLoaded from /tmp/fresh/.orch/goal.md')
    })

    // Static "Manager is optional" block is removed from modal body
    expect(dialog.textContent).not.toContain('Manager is optional')

    // Compact slim footer buttons
    const keepPausedBtn = within(dialog).getByTestId('orch-setup-keep-paused')
    const resumeBtn = within(dialog).getByTestId('orch-setup-resume-run')
    expect(keepPausedBtn.className).toContain('h-7')
    expect(resumeBtn.className).toContain('h-7')

    // Hovering / focusing "+ Add Agent" opens the tooltip containing "Manager is optional"
    const addAgentBtn = within(dialog).getByTestId('orch-setup-add-agent')
    fireEvent.focus(addAgentBtn)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).toContain('Manager is optional')
    expect(tooltip.textContent).toContain('Auxiliary Naming Model is also optional')
  })

  it('falls back to GET /api/file?path=.orch/goal.md when window.api.fs.readFile is unavailable', async () => {
    ;(window as unknown as { api?: unknown }).api = undefined
    const fetchedUrls: string[] = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes('hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'fallback-proj',
          projects: [
            {
              id: 'fallback-proj',
              name: 'Fallback Project',
              workspace: '/tmp/fallback-proj',
              goal: '',
              run_id: '',
              run_dir: '',
              is_git: false,
              branch: '',
              paused: true,
              has_orch_run: false,
              mode: 'workspace_only',
              roster: []
            }
          ]
        })
      }
      if (url.includes('/api/file')) {
        return jsonResponse({ content: 'Goal loaded from /api/file endpoint' })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    render(<OrchProjectSetupCard open onOpenChange={() => {}} projectId="fallback-proj" />)
    const textarea = (await screen.findByTestId('orch-setup-goal-textarea')) as HTMLTextAreaElement
    await waitFor(() => {
      expect(textarea.value).toBe('Goal loaded from /api/file endpoint')
    })
    expect(fetchedUrls.some((u) => u.includes('/api/file') && u.includes('.orch%2Fgoal.md'))).toBe(true)
  })

  it('OrchAddProjectModal skips Project Setup when attaching an already-initialized project (has_orch_run + roster)', async () => {
    const setupSpy = vi.fn()
    window.addEventListener(OPEN_ORCH_PROJECT_SETUP_EVENT, setupSpy)

    const existingRoster = buildRosterFromStateSnapshot({
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { backend: 'claude', model_id: 'claude-sonnet-4-6' } }
      }
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (url.includes('hub/workspaces') && init?.method === 'POST') {
        if (body.action === 'browse_dir') {
          return jsonResponse({ ok: true, path: '/tmp/existing-orch', parent: '/tmp', entries: [] })
        }
        if (body.action === 'add') {
          return jsonResponse({
            ok: true,
            active_project_id: 'existing-orch',
            project: {
              id: 'existing-orch',
              name: 'Existing Orch',
              workspace: '/tmp/existing-orch',
              goal: '',
              run_id: 'r1',
              run_dir: '/tmp/existing-orch/.orch/runs/existing-orch/r1',
              is_git: true,
              branch: 'main',
              paused: true,
              has_orch_run: true,
              mode: 'local',
              roster: existingRoster
            }
          })
        }
        return jsonResponse({ ok: true })
      }
      if (url.includes('hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'existing-orch',
          projects: [
            {
              id: 'existing-orch',
              name: 'Existing Orch',
              workspace: '/tmp/existing-orch',
              goal: '',
              run_id: 'r1',
              run_dir: '/tmp/existing-orch/.orch/runs/existing-orch/r1',
              is_git: true,
              branch: 'main',
              paused: true,
              has_orch_run: true,
              mode: 'local',
              roster: existingRoster
            }
          ]
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    render(<OrchAddProjectModal />)
    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_ORCH_ADD_PROJECT_EVENT))
    })
    await screen.findByDisplayValue('/tmp/existing-orch')
    fireEvent.click(screen.getByRole('button', { name: 'Add Project' }))

    await waitFor(() => {
      expect(screen.queryByDisplayValue('/tmp/existing-orch')).toBeNull()
    })
    expect(setupSpy).not.toHaveBeenCalled()
    window.removeEventListener(OPEN_ORCH_PROJECT_SETUP_EVENT, setupSpy)
  })
})
