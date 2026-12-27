import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import {
  buildRosterFromStateSnapshot,
  cleanOrchModelName,
  formatOrchAgentTabTitle,
  groupAndSortOrchRoster,
  normalizeOrchDisplayName,
  normalizeOrchRoster,
  resolveOrchEffectiveEffort,
  showsOrchUnread,
  type OrchRosterMember
} from '@/web/orch-bridge/orch-roster'
import {
  refreshOrchHubWorkspaces,
  type OrchHubProject
} from '@/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import { OrchTeamStatusModal } from '@/web/orch-ui/OrchTeamStatusModal'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'
import { OrchAddProjectModal } from '@/web/orch-ui/OrchAddProjectModal'
import {
  hasRunnableOrchAgent,
  needsOrchProjectSetup,
  OrchProjectSetupCard
} from '@/web/orch-ui/OrchProjectSetupCard'
import { OrchWorkspaceCoordinator } from '@/web/orch-ui/OrchWorkspaceCoordinator'
import {
  OPEN_ORCH_ADD_PROJECT_EVENT,
  openOrchAgentChatTab,
  openOrchWorkspaceFileTab
} from '@/web/orch-ui/orch-tab-actions'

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

describe('Task 52 (Pass-3 Module 2 Slice 2) — Roster, Model Cards, Advisor, Team Status Jobs & Project Setup', () => {
  const originalFetch = globalThis.fetch
  const originalResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/proxy/8770/')
    setActiveOrchProjectId('demo', false)
    useAppStore.setState({
      hydrationSucceeded: true,
      unifiedTabsByWorktree: {}
    })
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    globalThis.ResizeObserver = originalResizeObserver
    useAppStore.setState(initialAppState)
    setActiveOrchProjectId(null, false)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('orders Advisor above Manager, normalizes "the *" display/tab titles, infers baked effort, and supports Advisor unread', () => {
    const built = buildRosterFromStateSnapshot({
      agents: {
        manager: {
          role: 'manager',
          display: 'The Manager',
          status: 'idle',
          unread: 2,
          choice: { backend: 'claude', model_id: 'claude-opus-4-6', effort: 'max' }
        },
        advisor: {
          role: 'advisor',
          display: 'the advisor',
          status: 'idle',
          unread: 3,
          check_minutes: 15,
          check_prompt: 'Check milestone blockers',
          choice: { backend: 'codex', model_id: 'codex.gpt-5.4-xhigh', effort: '' }
        },
        'worker-1': {
          role: 'worker',
          tier: 'deep',
          status: 'working',
          unread: 5,
          choice: { backend: 'codex', model_id: 'codex.gpt-5.4-high', effort: '' }
        },
        monitor: {
          role: 'monitor',
          display: 'the monitor',
          status: 'idle',
          choice: { backend: 'qwen', model_id: 'qwen3-coder', effort: 'low' }
        },
        auditor: {
          role: 'auditor',
          display: 'The Auditor',
          status: 'idle',
          choice: { backend: 'agy', model_id: 'gemini-2.5-pro-medium', effort: '' }
        }
      }
    })

    expect(built.map((m) => m.id)).toEqual(['advisor', 'manager', 'worker-1', 'monitor', 'auditor'])
    expect(built[0]).toMatchObject({
      id: 'advisor',
      group: 'advisor',
      order_key: [-1, 0, 'advisor'],
      display: 'Advisor',
      unread: 3,
      effort: 'xhigh',
      check_minutes: 15,
      check_prompt: 'Check milestone blockers'
    })
    expect(built[1]).toMatchObject({
      id: 'manager',
      group: 'manager',
      order_key: [0, 0, 'manager'],
      display: 'Manager',
      effort: 'max'
    })
    expect(built[2]).toMatchObject({ id: 'worker-1', unread: 0, effort: 'high' })
    expect(built[3]?.display).toBe('Monitor')
    expect(built[4]?.display).toBe('Auditor')

    expect(showsOrchUnread('advisor')).toBe(true)
    expect(showsOrchUnread('manager')).toBe(true)
    expect(showsOrchUnread('fixer')).toBe(true)
    expect(showsOrchUnread('worker')).toBe(false)

    expect(normalizeOrchDisplayName('the monitor', 'monitor', 'monitor')).toBe('Monitor')
    expect(normalizeOrchDisplayName('The Auditor', 'auditor', 'auditor')).toBe('Auditor')
    expect(formatOrchAgentTabTitle({ id: 'monitor', display: 'the monitor', role: 'monitor', tier: 'fast' })).toBe('Monitor')
    expect(formatOrchAgentTabTitle({ id: 'auditor', display: 'The Auditor', role: 'auditor', tier: 'fast' })).toBe('Auditor')
    expect(formatOrchAgentTabTitle({ id: 'advisor', display: 'the advisor', role: 'advisor', tier: 'deep' })).toBe('Advisor')

    expect(resolveOrchEffectiveEffort('codex.gpt-5.4-xhigh', '')).toBe('xhigh')
    expect(cleanOrchModelName('codex.gpt-5.4-xhigh', 'xhigh')).toBe('gpt-5.4')
    expect(resolveOrchEffectiveEffort('qwen4-max', '')).toBe('')
    expect(cleanOrchModelName('qwen4-max', 'max')).toBe('qwen4-max')
    expect(resolveOrchEffectiveEffort('claude-opus-4-6', 'max')).toBe('max')

    const normalized = normalizeOrchRoster(built)
    expect(normalized[0]?.id).toBe('advisor')
    expect(groupAndSortOrchRoster(built).advisor).toHaveLength(1)
  })

  it('adapts top 4 workbench buttons to icon-only on narrow sidebars with Tooltips and streamlines Model Cards with top-right Waiting · N jobs + unified model row', async () => {
    const resizeListeners: Array<(entries: Array<{ contentRect: { width: number } }>) => void> = []
    class MockResizeObserver {
      private cb: (entries: Array<{ contentRect: { width: number } }>) => void
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
        this.cb = cb
        resizeListeners.push(cb)
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    const snapshot = {
      version: 2,
      paused: false,
      now: 1700000120,
      agents: {
        manager: {
          role: 'manager',
          display: 'The Manager',
          status: 'idle',
          choice: { backend: 'claude', model_id: 'claude-opus-4-6-max', effort: '' }
        },
        advisor: {
          role: 'advisor',
          display: 'the advisor',
          status: 'idle',
          unread: 1,
          choice: { backend: 'codex', model_id: 'codex.gpt-5.4-xhigh', effort: '' }
        },
        'worker-1': {
          role: 'worker',
          tier: 'deep',
          status: 'waiting_for_job',
          summary_phrase: 'SECRET_PREVIEW_SHOULD_NOT_APPEAR_ON_CARD',
          active_tool: 'run_shell_should_not_appear',
          choice: { backend: 'codex', model_id: 'codex.gpt-5.4-high', effort: '' }
        },
        monitor: {
          role: 'monitor',
          display: 'The Monitor',
          status: 'idle',
          choice: { backend: 'qwen', model_id: 'qwen3-coder', effort: 'low' }
        }
      },
      open_jobs: {
        'worker-1/1': {
          id: 'worker-1/1',
          agent: 'worker-1',
          label: 'Run benchmark',
          command: 'pytest -q',
          state: 'running',
          started: 1700000000
        },
        'worker-1/2': {
          id: 'worker-1/2',
          agent: 'worker-1',
          label: 'Build wheel',
          command: 'python -m build',
          state: 'running',
          started: 1700000060
        }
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
              goal: 'Ship v2',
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
      if (url.includes('hub/accounts')) {
        return jsonResponse({
          providers: [],
          usage: {},
          naming_model: { backend: 'qwen', model: 'qwen3-flash', effort: '' }
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    render(
      <TooltipProvider>
        <OrchTeamRosterSection />
      </TooltipProvider>
    )

    // Wide mode initially -> shows visible labels for Board + Rubrics (Mirror & Log moved to AppRail)
    const toolbar = screen.getByTestId('orch-workbench-launch-bar')
    expect(toolbar.getAttribute('data-compact')).toBe('false')
    expect(within(toolbar).getAllByRole('button')).toHaveLength(2)
    expect(within(toolbar).getByText('Board')).toBeTruthy()
    expect(within(toolbar).getByText('Rubrics')).toBeTruthy()
    expect(within(toolbar).queryByText('Mirror')).toBeNull()
    expect(within(toolbar).queryByText('Log')).toBeNull()

    // Narrow sidebar (< 236px) -> collapses cleanly to icon-only while preserving aria-label/title
    act(() => {
      for (const cb of resizeListeners) {
        cb([{ contentRect: { width: 184 } }])
      }
    })
    expect(toolbar.getAttribute('data-compact')).toBe('true')
    expect(within(toolbar).queryByText('Board')).toBeNull()
    expect(screen.getByTestId('orch-launch-board').getAttribute('data-icon-only')).toBe('true')
    expect(screen.getByTestId('orch-launch-board').getAttribute('aria-label')).toBe('Open Assignment Board')

    // Advisor renders ABOVE Manager in the DOM
    const rosterEl = screen.getByTestId('orch-team-roster')
    const agentButtons = Array.from(rosterEl.querySelectorAll('[data-testid^="orch-roster-agent-"]'))
    expect(agentButtons.map((el) => el.getAttribute('data-testid'))).toEqual([
      'orch-roster-agent-advisor',
      'orch-roster-agent-manager',
      'orch-roster-agent-worker-1',
      'orch-roster-agent-monitor'
    ])

    // Clean Monitor display (no "The Monitor")
    const monitorCard = screen.getByTestId('orch-roster-agent-monitor')
    expect(monitorCard.textContent).toContain('Monitor')
    expect(monitorCard.textContent).not.toContain('The Monitor')

    // Model Card has NO input/summary or active tool preview text
    const workerCard = screen.getByTestId('orch-roster-agent-worker-1')
    expect(workerCard.textContent).not.toContain('SECRET_PREVIEW_SHOULD_NOT_APPEAR_ON_CARD')
    expect(workerCard.textContent).not.toContain('run_shell_should_not_appear')

    // Top-right Waiting · 2 jobs status badge
    const waitingBadge = screen.getByTestId('orch-agent-status-worker-1')
    expect(waitingBadge.textContent).toBe('Waiting · 2 jobs')
    expect(waitingBadge.getAttribute('data-orch-status')).toBe('waiting_job')
    expect(waitingBadge.getAttribute('data-orch-waiting-jobs')).toBe('2')

    // Unified model row: Harness Icon + clean model name + inferred effort
    const workerModelRow = workerCard.querySelector('[data-orch-model-row="worker-1"]')!
    expect(workerModelRow.querySelector('[data-agent-icon="codex"]')).toBeTruthy()
    expect(workerModelRow.textContent).toContain('gpt-5.4')
    expect(workerModelRow.textContent).not.toContain('gpt-5.4-high')
    expect(workerModelRow.querySelector('[data-orch-model-effort="high"]')?.textContent).toBe('high')

    const advisorModelRow = screen.getByTestId('orch-roster-agent-advisor').querySelector('[data-orch-model-row="advisor"]')!
    expect(advisorModelRow.querySelector('[data-agent-icon="codex"]')).toBeTruthy()
    expect(advisorModelRow.querySelector('[data-orch-model-effort="xhigh"]')?.textContent).toBe('xhigh')

    // Configured project (has goal + agents) does NOT show setup banner
    expect(screen.queryByTestId('orch-project-setup-banner')).toBeNull()
  })

  it('shows active Jobs in Team Status only when running jobs exist, and orders Advisor above Manager', async () => {
    let currentState: Record<string, unknown> = {
      version: 2,
      paused: false,
      now: 1700000095,
      agents: {
        manager: { role: 'manager', display: 'The Manager', status: 'idle', choice: { backend: 'claude', model_id: 'claude-opus-4-6' } },
        advisor: { role: 'advisor', display: 'the advisor', status: 'idle', choice: { backend: 'codex', model_id: 'gpt-5.4' } },
        'worker-1': { role: 'worker', tier: 'fast', status: 'waiting_for_job', choice: { backend: 'codex', model_id: 'gpt-5.4' } }
      },
      jobs: {
        j1: {
          id: 'j1',
          agent: 'worker-1',
          label: 'Train baseline',
          command: 'python train.py --epochs 10',
          state: 'running',
          started: 1700000000
        },
        j_done: {
          id: 'j_done',
          agent: 'worker-1',
          label: 'Completed prep',
          command: 'python prep.py',
          state: 'done',
          started: 1699999000,
          ended: 1699999500,
          exit_code: 0
        }
      }
    }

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
              goal: 'Train model',
              run_id: 'r1',
              run_dir: '/tmp/demo/.orch/runs/demo/r1',
              is_git: true,
              branch: 'main',
              paused: false,
              has_orch_run: true,
              mode: 'local',
              roster: buildRosterFromStateSnapshot(currentState)
            }
          ]
        })
      }
      if (url.includes('/api/state')) return jsonResponse(currentState)
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    const { rerender } = render(<OrchTeamStatusModal open onOpenChange={() => {}} projectId="demo" />)
    const dialog = await screen.findByRole('dialog')

    // Active jobs banner + per-agent running job details appear (completed job excluded)
    const jobsBanner = within(dialog).getByTestId('orch-team-status-active-jobs')
    expect(jobsBanner.textContent).toContain('Train baseline')
    expect(jobsBanner.textContent).toContain('python train.py --epochs 10')
    expect(jobsBanner.textContent).toContain('1m 35s')
    expect(jobsBanner.textContent).not.toContain('Completed prep')

    const workerJobs = dialog.querySelector('[data-orch-agent-active-jobs="worker-1"]')
    expect(workerJobs?.textContent).toContain('Train baseline')

    // Advisor section appears strictly before Manager section
    const sections = Array.from(dialog.querySelectorAll('[data-status-section]')).map((el) =>
      el.getAttribute('data-status-section')
    )
    expect(sections.indexOf('advisor')).toBeGreaterThanOrEqual(0)
    expect(sections.indexOf('advisor')).toBeLessThan(sections.indexOf('manager'))

    // Now switch to ZERO active jobs -> render NOTHING for jobs (no placeholder!)
    currentState = {
      ...currentState,
      agents: {
        manager: { role: 'manager', status: 'idle', choice: { backend: 'claude', model_id: 'claude-opus-4-6' } },
        'worker-1': { role: 'worker', tier: 'fast', status: 'idle', choice: { backend: 'codex', model_id: 'gpt-5.4' } }
      },
      jobs: {
        j_done: {
          id: 'j_done',
          agent: 'worker-1',
          label: 'Completed prep',
          command: 'python prep.py',
          state: 'done',
          started: 1699999000,
          ended: 1699999500,
          exit_code: 0
        }
      }
    }
    await refreshOrchHubWorkspaces()
    rerender(<OrchTeamStatusModal open onOpenChange={() => {}} projectId="demo" />)

    await waitFor(() => {
      expect(screen.queryByTestId('orch-team-status-active-jobs')).toBeNull()
    })
    expect(dialog.querySelector('[data-orch-agent-active-jobs]')).toBeNull()
    expect(dialog.textContent).not.toMatch(/no active jobs/i)
  })

  it('adds goal.md to OrchInspectorPanel Quick Open alongside golden.md, task-board.md, and milestones.md', async () => {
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
              goal: 'Build',
              run_id: 'r1',
              run_dir: '/tmp/demo/.orch/runs/demo/r1',
              is_git: true,
              branch: 'main',
              paused: true,
              has_orch_run: true,
              mode: 'local',
              roster: []
            }
          ]
        })
      }
      if (url.includes('/api/state')) {
        return jsonResponse({ version: 2, paused: true, agents: {} })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    const onOpenFile = vi.fn()
    render(<OrchInspectorPanel projectId="demo" onOpenFile={onOpenFile} />)

    const goalBtn = screen.getByTestId('orch-inspector-open-goal')
    expect(goalBtn.textContent).toContain('goal.md')
    fireEvent.click(goalBtn)
    expect(onOpenFile).toHaveBeenCalledWith('.orch/goal.md')

    // Also works without onOpenFile prop via openOrchWorkspaceFileTab fallback
    cleanup()
    render(<OrchInspectorPanel projectId="demo" />)
    fireEvent.click(screen.getByTestId('orch-inspector-open-goal'))
    expect(openOrchWorkspaceFileTab).toHaveBeenCalledWith(
      '.orch/goal.md',
      expect.objectContaining({ project: expect.objectContaining({ id: 'demo' }) })
    )
  })

  it('supports "create project first, then guide" flow with optional Manager/Naming, inline goal.md save, Resume gating, and manager-less coordinator', async () => {
    const commands: Array<Record<string, unknown>> = []
    const fileSaves: Array<Record<string, unknown>> = []
    let projects: OrchHubProject[] = [
      {
        id: 'existing',
        name: 'Existing',
        workspace: '/tmp/existing',
        goal: 'Already configured',
        run_id: 'r0',
        run_dir: '/tmp/existing/.orch/runs/existing/r0',
        is_git: true,
        branch: 'main',
        paused: false,
        has_orch_run: true,
        mode: 'local',
        roster: buildRosterFromStateSnapshot({
          agents: {
            'worker-1': { role: 'worker', tier: 'fast', status: 'idle', choice: { backend: 'codex', model_id: 'gpt-5.4' } }
          }
        })
      }
    ]
    let activeId = 'existing'

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (url.includes('hub/workspaces') && init?.method === 'POST') {
        if (body.action === 'browse_dir') {
          return jsonResponse({ ok: true, path: '/tmp/fresh-proj', parent: '/tmp', entries: [] })
        }
        if (body.action === 'add') {
          const added: OrchHubProject = {
            id: 'fresh-proj',
            name: 'Fresh Proj',
            workspace: String(body.path),
            goal: String(body.goal || ''),
            run_id: 'r1',
            run_dir: '/tmp/fresh-proj/.orch/runs/fresh-proj/r1',
            is_git: true,
            branch: 'main',
            paused: true,
            has_orch_run: true,
            mode: 'local',
            roster: []
          }
          projects = [...projects, added]
          activeId = added.id
          return jsonResponse({ ok: true, active_project_id: added.id, project: added })
        }
        if (body.action === 'switch') {
          activeId = String(body.project_id)
          return jsonResponse({ ok: true })
        }
      }
      if (url.includes('hub/workspaces')) {
        return jsonResponse({ ok: true, active_project_id: activeId, projects })
      }
      if (url.includes('/api/state')) {
        const current = projects.find((p) => p.id === activeId)
        const agents: Record<string, unknown> = {}
        for (const m of current?.roster ?? []) {
          agents[m.id] = { role: m.role, tier: m.tier, status: m.status, choice: { backend: m.backend, model_id: m.model } }
        }
        return jsonResponse({
          version: 2,
          paused: current?.paused ?? true,
          goal: current?.goal ?? '',
          agents
        })
      }
      if (url.includes('/api/file-save')) {
        fileSaves.push(body)
        return jsonResponse({ ok: true })
      }
      if (url.includes('/api/command')) {
        commands.push(body)
        if (body.type === 'ResumeRun') {
          projects = projects.map((p) => (p.id === activeId ? { ...p, paused: false } : p))
        }
        return jsonResponse({ ok: true, shown: 'OK' })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    // 1. Coordinator auto-opens worker-1 cleanly when project has 0 managers
    render(<OrchWorkspaceCoordinator />)
    await waitFor(() => {
      expect(openOrchAgentChatTab).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'existing' }),
        expect.objectContaining({ id: 'worker-1' }),
        expect.objectContaining({ activate: true })
      )
    })

    // 2. Open Add Project modal and create project immediately with just directory (no goal, 0 agents)
    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_ORCH_ADD_PROJECT_EVENT))
    })
    await screen.findByDisplayValue('/tmp/fresh-proj')
    fireEvent.click(screen.getByRole('button', { name: 'Add Project' }))

    // 3. Project Setup Card proactively surfaces for the unconfigured paused project (wider modal; Manager-optional note lives in tooltip, not static body)
    const setupCard = await screen.findByTestId('orch-project-setup-card')
    expect(setupCard.className).toContain('sm:max-w-2xl')
    expect(setupCard.textContent).not.toContain('Manager is optional')

    // Resume Run is disabled while 0 runnable agents exist
    const resumeBtn = within(setupCard).getByTestId('orch-setup-resume-run') as HTMLButtonElement
    expect(resumeBtn.disabled).toBe(true)

    // Save inline goal -> writes .orch/goal.md
    fireEvent.change(within(setupCard).getByTestId('orch-setup-goal-textarea'), {
      target: { value: 'Ship standalone worker benchmark' }
    })
    fireEvent.click(within(setupCard).getByTestId('orch-setup-save-goal'))
    await waitFor(() => {
      expect(fileSaves).toContainEqual({
        path: '.orch/goal.md',
        content: 'Ship standalone worker benchmark'
      })
    })

    // Helper checks: 0 runnable agents vs single worker (0 managers!)
    const soloWorker: OrchRosterMember[] = buildRosterFromStateSnapshot({
      agents: {
        'worker-1': { role: 'worker', tier: 'deep', status: 'idle', choice: { backend: 'codex', model_id: 'gpt-5.4' } }
      }
    })
    expect(hasRunnableOrchAgent([])).toBe(false)
    expect(hasRunnableOrchAgent(soloWorker)).toBe(true)
    expect(needsOrchProjectSetup({ goal: '', roster: soloWorker })).toBe(true)
    expect(needsOrchProjectSetup({ goal: 'Done', roster: [] })).toBe(true)
    expect(needsOrchProjectSetup({ goal: 'Done', roster: soloWorker })).toBe(false)

    // 4. Add a single worker (no manager!) -> Resume Run unlocks and sends ResumeRun
    projects = projects.map((p) => (p.id === 'fresh-proj' ? { ...p, roster: soloWorker } : p))
    await refreshOrchHubWorkspaces()

    await waitFor(() => {
      expect((screen.getByTestId('orch-setup-resume-run') as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(screen.getByTestId('orch-setup-resume-run'))
    await waitFor(() => {
      expect(commands).toContainEqual(expect.objectContaining({ type: 'ResumeRun' }))
    })
  })

  it('reopens OrchProjectSetupCard from compact Project Setup banner in OrchTeamRosterSection when unconfigured', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'empty-proj',
          projects: [
            {
              id: 'empty-proj',
              name: 'Empty Proj',
              workspace: '/tmp/empty-proj',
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
      if (url.includes('/api/state')) {
        return jsonResponse({ version: 2, paused: true, agents: {} })
      }
      if (url.includes('hub/accounts')) {
        return jsonResponse({ providers: [], usage: {} })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    render(
      <TooltipProvider>
        <OrchTeamRosterSection />
        <OrchProjectSetupCard />
      </TooltipProvider>
    )

    const banner = screen.getByTestId('orch-project-setup-banner')
    expect(banner.textContent).toContain('Project Setup')
    fireEvent.click(banner)

    const card = await screen.findByTestId('orch-project-setup-card')
    fireEvent.click(within(card).getByTestId('orch-setup-open-goal'))
    expect(openOrchWorkspaceFileTab).toHaveBeenCalledWith(
      '.orch/goal.md',
      expect.objectContaining({ project: expect.objectContaining({ id: 'empty-proj' }) })
    )
  })

  it('renders OrchAddProjectModal cleanly even when user skips goal completely', async () => {
    const postActions: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (url.includes('hub/workspaces') && init?.method === 'POST') {
        postActions.push(String(body.action))
        if (body.action === 'browse_dir') {
          return jsonResponse({ ok: true, path: '/tmp/quick', parent: '/tmp', entries: [] })
        }
        if (body.action === 'add') {
          return jsonResponse({
            ok: true,
            active_project_id: 'quick',
            project: {
              id: 'quick',
              name: 'quick',
              workspace: '/tmp/quick',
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
          })
        }
        return jsonResponse({ ok: true })
      }
      if (url.includes('hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'quick',
          projects: [
            {
              id: 'quick',
              name: 'quick',
              workspace: '/tmp/quick',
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
      return jsonResponse({ ok: true })
    }) as typeof fetch

    render(<OrchAddProjectModal />)
    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_ORCH_ADD_PROJECT_EVENT))
    })
    await screen.findByDisplayValue('/tmp/quick')
    fireEvent.click(screen.getByRole('button', { name: 'Add Project' }))
    await waitFor(() => {
      expect(postActions).toEqual(['browse_dir', 'add', 'switch'])
    })
  })
})
