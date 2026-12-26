import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import { OrchInspectorPanel } from '../src/renderer/src/web/orch-ui/phase2/OrchInspectorPanel'
import { OrchNeedsYouBar } from '../src/renderer/src/web/orch-ui/phase2/OrchNeedsYouBar'
import { OrchMobileNav } from '../src/renderer/src/web/orch-ui/phase2/OrchMobileNav'

type MockResponseBody = Record<string, unknown>

function jsonResponse(body: MockResponseBody, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeHubWorkspaceReply(paused = true) {
  return {
    ok: true,
    active_project_id: 'nature',
    projects: [
      {
        id: 'nature',
        name: 'nature',
        workspace: '/chatgpt_nas/jingzihao/nature',
        run_id: '20261215-090559',
        run_dir: '/chatgpt_nas/jingzihao/nature/.orch/runs/nature/20261215-090559',
        is_git: true,
        branch: 'main',
        paused,
        has_orch_run: true,
        mode: 'local',
        roster: [
          {
            id: 'manager',
            display: 'manager',
            role: 'manager',
            group: 'manager',
            order_key: [0, 0, ''],
            tier: 'deep',
            status: 'idle',
            model: 'claude-opus-4-6',
            backend: 'claude',
            effort: 'high',
            paired_with: '',
            unread: 2
          },
          {
            id: 'worker-1',
            display: 'worker-1',
            role: 'worker',
            group: 'workers',
            order_key: [1, 1, ''],
            tier: 'fast',
            status: 'working',
            model: 'gpt-5.4',
            backend: 'codex',
            effort: 'medium',
            paired_with: 'critic-1',
            unread: 1
          }
        ]
      }
    ]
  }
}

function makeRichStateSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    rev: 12,
    paused: true,
    run: {
      id: '20261215-090559',
      project: 'nature',
      run_dir: '/chatgpt_nas/jingzihao/nature/.orch/runs/nature/20261215-090559'
    },
    agents: {
      manager: {
        id: 'manager',
        role: 'manager',
        status: 'idle',
        unread: 2,
        choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'high' }
      },
      'worker-1': {
        id: 'worker-1',
        role: 'worker',
        tier: 'fast',
        status: 'working',
        unread: 1,
        choice: { backend: 'codex', model: 'gpt-5.4', effort: 'medium' }
      }
    },
    discussions: {},
    gates: {
      g_open: {
        id: 'g_open',
        kind: 'question',
        agent: 'manager',
        answerer: 'user',
        text: 'Which chart palette should we use for Figure 2?',
        options: [
          'Colorblind-safe Okabe-Ito (Recommended)',
          'Monochrome print grayscale',
          'Viridis sequential'
        ],
        recommended: 0,
        closed: 0,
        resolution: ''
      },
      g_worker_internal: {
        id: 'g_worker_internal',
        kind: 'question',
        agent: 'worker-1',
        answerer: 'manager',
        text: 'Internal worker question routed to manager',
        options: ['A', 'B'],
        closed: 0,
        resolution: ''
      },
      g_closed: {
        id: 'g_closed',
        kind: 'question',
        agent: 'manager',
        answerer: 'user',
        text: 'Already answered gate',
        closed: 1735000000,
        resolution: 'answered'
      }
    },
    work_board: {
      flow_revision: 'rev-3',
      items: {
        a1: {
          id: 'a1',
          title: 'Run baseline ablation study',
          status: 'done',
          order: 1,
          assignees: ['worker-1'],
          rubric_id: 'a1'
        },
        a2: {
          id: 'a2',
          title: 'Generate Figure 2 plots',
          status: 'in_progress',
          order: 2,
          assignees: ['worker-1'],
          rubric_id: 'a2'
        },
        a_dropped: {
          id: 'a_dropped',
          title: 'Obsolete experiment',
          status: 'dropped',
          order: 3
        }
      }
    },
    rubrics: {
      a1: { assignment_id: 'a1', active_version: 1, pending_version: 1 },
      a2: { assignment_id: 'a2', active_version: 1, pending_version: 2 }
    },
    mirror_groups: {
      m1: { id: 'm1', status: 'awaiting_selection' },
      m2: { id: 'm2', status: 'cancelled' }
    },
    milestone_mode: 'multiple',
    milestones: [
      {
        id: 'm1',
        title: 'Stage 1: Data ingestion',
        status: 'done',
        summary: 'Validated all 4 datasets and checksums.'
      },
      {
        id: 'm2',
        title: 'Stage 2: Figure synthesis',
        status: 'current',
        summary: 'Generating final publication-ready plots.'
      }
    ],
    golden: { path: '.orch/golden.md' },
    task_board: { path: 'task-board.md' },
    ...overrides
  }
}

describe('Phase 2 Slice D — OrchInspectorPanel, OrchNeedsYouBar, OrchMobileNav', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    setActiveOrchProjectId('nature', false)
    window.history.replaceState({}, '', '/proxy/8766/')
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  async function seedHubAndState(stateRef: { current: Record<string, unknown> }) {
    const commandCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/hub/workspaces')) {
        return jsonResponse(makeHubWorkspaceReply(Boolean(stateRef.current.paused)))
      }
      if (url.includes('/api/state')) {
        return jsonResponse(stateRef.current)
      }
      if (url.includes('/api/command')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        commandCalls.push({ url, body })
        if (body.type === 'ResumeRun') {
          stateRef.current = { ...stateRef.current, paused: false }
          return jsonResponse({ ok: true, shown: 'Run resumed' })
        }
        if (body.type === 'PauseRun') {
          stateRef.current = { ...stateRef.current, paused: true }
          return jsonResponse({ ok: true, shown: 'Run paused' })
        }
        if (body.type === 'DiscussionStart') {
          stateRef.current = {
            ...stateRef.current,
            discussions: {
              manager: { phase: 'open', question_ids: ['g_open'] }
            }
          }
          return jsonResponse({ ok: true, shown: 'Discussion started' })
        }
        if (body.type === 'DiscussionApply') {
          stateRef.current = {
            ...stateRef.current,
            discussions: {}
          }
          return jsonResponse({ ok: true, shown: 'Discussion applied' })
        }
        if (body.type === 'DiscussionEnd') {
          stateRef.current = {
            ...stateRef.current,
            discussions: {}
          }
          return jsonResponse({ ok: true, shown: 'Discussion ended' })
        }
        if (body.type === 'GateAnswer') {
          const gateId = String(body.gate_id ?? '')
          const prevGates = (stateRef.current.gates ?? {}) as Record<string, Record<string, unknown>>
          const target = prevGates[gateId]
          if (target) {
            stateRef.current = {
              ...stateRef.current,
              gates: {
                ...prevGates,
                [gateId]: {
                  ...target,
                  closed: 1735000123,
                  resolution: body.discuss ? 'moved_to_discussion' : 'answered'
                }
              }
            }
          }
          return jsonResponse({ ok: true, shown: body.discuss ? 'Moved to discussion' : 'Answered' })
        }
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ ok: true })
    })

    globalThis.fetch = fetchSpy as unknown as typeof fetch
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('nature')
    return { fetchSpy, commandCalls }
  }

  describe('OrchInspectorPanel', () => {
    it('renders run controls, Discussion mode transitions, assignments, milestones, and quick-open actions with subpath-safe URLs', async () => {
      const stateRef = { current: makeRichStateSnapshot() }
      const { commandCalls } = await seedHubAndState(stateRef)

      const onOpenCenterView = vi.fn()
      const onOpenFile = vi.fn()
      const onOpenAgentChat = vi.fn()

      render(
        <OrchInspectorPanel
          projectId="nature"
          onOpenCenterView={onOpenCenterView}
          onOpenFile={onOpenFile}
          onOpenAgentChat={onOpenAgentChat}
        />
      )

      // Run status + Pause/Resume
      expect(screen.getByTestId('orch-inspector-run-status').textContent).toBe('Paused')
      fireEvent.click(screen.getByTestId('orch-inspector-pause-toggle'))

      await waitFor(() => {
        expect(screen.getByTestId('orch-inspector-run-status').textContent).toBe('Active')
      })
      expect(commandCalls[0]?.url).toBe('/proxy/8766/api/command?project=nature')
      expect(commandCalls[0]?.body.type).toBe('ResumeRun')

      // Live -> Discussion -> Apply
      expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Live')
      fireEvent.click(screen.getByTestId('orch-inspector-discussion-start'))

      await waitFor(() => {
        expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Discussion')
      })
      expect(commandCalls[1]?.body).toMatchObject({ type: 'DiscussionStart', agent: 'manager' })
      expect(screen.getByText('Which chart palette should we use for Figure 2?')).toBeTruthy()

      fireEvent.click(screen.getByTestId('orch-inspector-discussion-apply'))
      await waitFor(() => {
        expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Live')
      })
      expect(commandCalls[2]?.body).toMatchObject({ type: 'DiscussionApply', agent: 'manager' })

      // Quick-open center views
      fireEvent.click(screen.getByTestId('orch-inspector-open-board'))
      fireEvent.click(screen.getByTestId('orch-inspector-open-rubrics'))
      fireEvent.click(screen.getByTestId('orch-inspector-open-mirror'))
      fireEvent.click(screen.getByTestId('orch-inspector-open-log'))
      expect(onOpenCenterView).toHaveBeenNthCalledWith(1, 'board')
      expect(onOpenCenterView).toHaveBeenNthCalledWith(2, 'rubrics')
      expect(onOpenCenterView).toHaveBeenNthCalledWith(3, 'mirror')
      expect(onOpenCenterView).toHaveBeenNthCalledWith(4, 'log')

      // Quick-open workspace markdown files
      fireEvent.click(screen.getByTestId('orch-inspector-open-golden'))
      fireEvent.click(screen.getByTestId('orch-inspector-open-tasks'))
      fireEvent.click(screen.getByTestId('orch-inspector-open-milestones'))
      expect(onOpenFile).toHaveBeenNthCalledWith(1, '.orch/golden.md')
      expect(onOpenFile).toHaveBeenNthCalledWith(2, 'task-board.md')
      expect(onOpenFile).toHaveBeenNthCalledWith(3, 'milestones.md')

      // Assignment progress excludes dropped cards (1 done / 2 active)
      expect(screen.getByTestId('orch-inspector-assignment-ratio').textContent).toBe('1 / 2')
      expect(screen.getByTestId('orch-inspector-assignment-a1')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-assignment-a2')).toBeTruthy()
      expect(screen.queryByTestId('orch-inspector-assignment-a_dropped')).toBeNull()

      // Clicking assignee opens chat; clicking card opens board target
      fireEvent.click(screen.getAllByText('worker-1')[0]!)
      expect(onOpenAgentChat).toHaveBeenCalledWith('worker-1')

      fireEvent.click(screen.getByText('Generate Figure 2 plots'))
      expect(onOpenCenterView).toHaveBeenCalledWith('board', 'a2')

      // Multiple-Milestone summary
      expect(screen.getByTestId('orch-inspector-milestone-mode').textContent).toBe('Multiple')
      expect(screen.getByTestId('orch-inspector-stage-m1')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-stage-m2')).toBeTruthy()
      expect(screen.getByText('Validated all 4 datasets and checksums.')).toBeTruthy()
    })

    it('renders DiscussionEnd when cancelling an open discussion and displays milestones_error alerts', async () => {
      const stateRef = {
        current: makeRichStateSnapshot({
          discussions: { manager: { phase: 'open', question_ids: [] } },
          milestones_error: 'Could not parse milestones.md heading'
        })
      }
      const { commandCalls } = await seedHubAndState(stateRef)

      render(<OrchInspectorPanel projectId="nature" />)

      expect(screen.getByRole('alert').textContent).toContain('Could not parse milestones.md heading')
      fireEvent.click(screen.getByTestId('orch-inspector-discussion-end'))

      await waitFor(() => {
        expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Live')
      })
      expect(commandCalls[0]?.body).toMatchObject({ type: 'DiscussionEnd', agent: 'manager' })
    })
  })

  describe('OrchNeedsYouBar', () => {
    it('returns null when no open user-facing ask() gates exist', async () => {
      const stateRef = {
        current: makeRichStateSnapshot({
          gates: {
            g_worker_internal: {
              id: 'g_worker_internal',
              kind: 'question',
              agent: 'worker-1',
              answerer: 'manager',
              text: 'Only for manager',
              closed: 0
            },
            g_done: {
              id: 'g_done',
              kind: 'question',
              agent: 'manager',
              answerer: 'user',
              text: 'Closed question',
              closed: 1735000000,
              resolution: 'answered'
            }
          }
        })
      }
      await seedHubAndState(stateRef)

      const { container } = render(<OrchNeedsYouBar projectId="nature" />)
      expect(container.firstChild).toBeNull()
    })

    it('renders banner + quick-answer popover with choices, (Recommended) badge, option submit, and subpath-safe command', async () => {
      const stateRef = { current: makeRichStateSnapshot() }
      const { commandCalls } = await seedHubAndState(stateRef)
      const onOpenInspector = vi.fn()

      render(<OrchNeedsYouBar projectId="nature" onOpenInspector={onOpenInspector} />)

      const bar = screen.getByTestId('orch-needs-you-bar')
      expect(bar.textContent).toContain('Needs you · 1')
      expect(bar.textContent).toContain('Which chart palette should we use for Figure 2?')

      fireEvent.click(screen.getByTestId('orch-needs-you-open-inspector'))
      expect(onOpenInspector).toHaveBeenCalledTimes(1)

      // Open quick-answer popover
      fireEvent.click(screen.getByTestId('orch-needs-you-trigger'))
      const gateCard = await screen.findByTestId('orch-needs-you-gate-g_open')
      expect(gateCard).toBeTruthy()

      // (Recommended) suffix stripped from label and shown as badge
      const opt0 = screen.getByTestId('orch-gate-option-g_open-0')
      expect(opt0.textContent).toContain('Colorblind-safe Okabe-Ito')
      expect(opt0.textContent).not.toContain('(Recommended)')
      expect(opt0.textContent).toContain('Recommended')

      // Answer button disabled before selection or free text
      const submitBtn = screen.getByTestId('orch-gate-submit-g_open') as HTMLButtonElement
      expect(submitBtn.disabled).toBe(true)

      // Choose option 1 and submit
      fireEvent.click(screen.getByTestId('orch-gate-option-g_open-1'))
      expect(submitBtn.disabled).toBe(false)
      fireEvent.click(submitBtn)

      await waitFor(() => {
        expect(screen.queryByTestId('orch-needs-you-bar')).toBeNull()
      })
      expect(commandCalls[0]?.url).toBe('/proxy/8766/api/command?project=nature')
      expect(commandCalls[0]?.body).toMatchObject({
        type: 'GateAnswer',
        gate_id: 'g_open',
        option: 1
      })
    })

    it('supports free-text answer submission and Discuss routing to agent chat', async () => {
      const stateRef = { current: makeRichStateSnapshot() }
      const { commandCalls } = await seedHubAndState(stateRef)
      const onOpenAgentChat = vi.fn()

      render(<OrchNeedsYouBar projectId="nature" onOpenAgentChat={onOpenAgentChat} />)

      fireEvent.click(screen.getByTestId('orch-needs-you-trigger'))
      const input = await screen.findByTestId('orch-gate-input-g_open')
      fireEvent.change(input, { target: { value: 'Use custom publication palette' } })
      fireEvent.click(screen.getByTestId('orch-gate-submit-g_open'))

      await waitFor(() => {
        expect(commandCalls[0]?.body).toMatchObject({
          type: 'GateAnswer',
          gate_id: 'g_open',
          text: 'Use custom publication palette'
        })
      })

      // Seed another open question to verify Discuss flow
      stateRef.current = makeRichStateSnapshot({
        gates: {
          g_discuss: {
            id: 'g_discuss',
            kind: 'question',
            agent: 'manager',
            answerer: 'user',
            text: 'Should we split Experiment 3 into two stages?',
            options: ['Yes (Recommended)', 'No'],
            closed: 0
          }
        }
      })
      await act(async () => {
        await refreshOrchProjectState('nature')
      })

      fireEvent.click(await screen.findByTestId('orch-needs-you-trigger'))
      fireEvent.click(await screen.findByTestId('orch-gate-discuss-g_discuss'))

      await waitFor(() => {
        expect(onOpenAgentChat).toHaveBeenCalledWith('manager')
      })
      expect(commandCalls[1]?.body).toMatchObject({
        type: 'GateAnswer',
        gate_id: 'g_discuss',
        discuss: true
      })
    })

    it('supports 6 choices and Enter-key submission for free text answers', async () => {
      const stateRef = {
        current: makeRichStateSnapshot({
          gates: {
            g_six: {
              id: 'g_six',
              kind: 'question',
              agent: 'manager',
              answerer: 'user',
              text: 'Select deployment target',
              options: [
                'Region A (Recommended)',
                'Region B',
                'Region C',
                'Region D',
                'Region E',
                'Region F'
              ],
              closed: 0
            }
          }
        })
      }
      const { commandCalls } = await seedHubAndState(stateRef)

      render(<OrchNeedsYouBar projectId="nature" />)
      fireEvent.click(screen.getByTestId('orch-needs-you-trigger'))

      for (let i = 0; i < 6; i++) {
        expect(await screen.findByTestId(`orch-gate-option-g_six-${i}`)).toBeTruthy()
      }

      const input = screen.getByTestId('orch-gate-input-g_six')
      fireEvent.change(input, { target: { value: 'Custom edge region' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => {
        expect(commandCalls[0]?.body).toMatchObject({
          type: 'GateAnswer',
          gate_id: 'g_six',
          text: 'Custom edge region'
        })
      })
    })
  })

  describe('OrchMobileNav', () => {
    it('renders mobile 4-tab + More bar with live unread & question badges and routes every destination', async () => {
      const stateRef = { current: makeRichStateSnapshot() }
      await seedHubAndState(stateRef)

      const onOpenCenterView = vi.fn()
      const onOpenTerminal = vi.fn()
      const onOpenSettings = vi.fn()
      const onToggleRoster = vi.fn()
      const onToggleRightSidebar = vi.fn()

      render(
        <OrchMobileNav
          projectId="nature"
          activeSurface="roster"
          onOpenCenterView={onOpenCenterView}
          onOpenTerminal={onOpenTerminal}
          onOpenSettings={onOpenSettings}
          onToggleRoster={onToggleRoster}
          onToggleRightSidebar={onToggleRightSidebar}
        />
      )

      const nav = screen.getByTestId('orch-mobile-nav')
      expect(nav.className).toContain('md:hidden')
      // Only Manager and Fixer contribute unread messages. Open questions have their own dot.
      expect(screen.getByTestId('orch-mobile-nav-unread').textContent).toBe('2')
      expect(screen.getByTestId('orch-mobile-nav-question-dot')).toBeTruthy()

      // Primary 4 tabs
      const focusChatListener = vi.fn()
      window.addEventListener('orch:mobile-focus-chat', focusChatListener)

      fireEvent.click(screen.getByTestId('orch-mobile-nav-chat'))
      expect(onToggleRoster).toHaveBeenCalledTimes(1)
      expect(focusChatListener).toHaveBeenCalledTimes(1)
      window.removeEventListener('orch:mobile-focus-chat', focusChatListener)

      fireEvent.click(screen.getByTestId('orch-mobile-nav-roster'))
      expect(onToggleRoster).toHaveBeenCalledTimes(2)

      fireEvent.click(screen.getByTestId('orch-mobile-nav-board'))
      expect(onOpenCenterView).toHaveBeenCalledWith('board')

      fireEvent.click(screen.getByTestId('orch-mobile-nav-files'))
      expect(onToggleRightSidebar).toHaveBeenCalledWith('explorer')

      // More menu destinations
      const clickMoreItem = async (testId: string) => {
        fireEvent.click(screen.getByTestId('orch-mobile-nav-more'))
        const item = await screen.findByTestId(testId)
        fireEvent.click(item)
      }

      await clickMoreItem('orch-mobile-more-inspector')
      expect(onToggleRightSidebar).toHaveBeenCalledWith('orch-inspector')

      await clickMoreItem('orch-mobile-more-git')
      expect(onToggleRightSidebar).toHaveBeenCalledWith('source-control')

      await clickMoreItem('orch-mobile-more-rubrics')
      expect(onOpenCenterView).toHaveBeenCalledWith('rubrics')

      await clickMoreItem('orch-mobile-more-mirror')
      expect(onOpenCenterView).toHaveBeenCalledWith('mirror')

      await clickMoreItem('orch-mobile-more-log')
      expect(onOpenCenterView).toHaveBeenCalledWith('log')

      await clickMoreItem('orch-mobile-more-terminal')
      expect(onOpenTerminal).toHaveBeenCalledTimes(1)

      await clickMoreItem('orch-mobile-more-settings')
      expect(onOpenSettings).toHaveBeenCalledTimes(1)
    })
  })
})
