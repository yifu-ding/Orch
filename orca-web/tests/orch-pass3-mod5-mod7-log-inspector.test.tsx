import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { OrchMessageLogTab } from '@/web/orch-ui/phase2/OrchMessageLogTab'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeWorkspaceReply(paused = false) {
  return {
    ok: true,
    active_project_id: 'demo',
    projects: [
      {
        id: 'demo',
        name: 'demo',
        workspace: '/tmp/demo',
        run_id: 'run-58',
        run_dir: '/tmp/demo/.orch/runs/demo/run-58',
        is_git: true,
        branch: 'main',
        paused,
        has_orch_run: true,
        mode: 'local',
        roster: [
          { id: 'manager', display: 'Manager', role: 'manager', status: 'idle' },
          { id: 'worker-1', display: 'Worker 1', role: 'worker', status: 'working' },
          { id: 'critic-1', display: 'Critic 1', role: 'critic', status: 'idle' }
        ]
      }
    ]
  }
}

function makeStateSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    rev: 5,
    paused: false,
    settings: { night: false },
    agents: {
      manager: { id: 'manager', role: 'manager', status: 'idle' },
      'worker-1': { id: 'worker-1', role: 'worker', status: 'working' },
      'critic-1': { id: 'critic-1', role: 'critic', status: 'idle' }
    },
    discussions: {},
    gates: {},
    work_board: {
      items: {
        a1: {
          id: 'a1',
          title: 'Completed task',
          status: 'done',
          order: 1,
          assignees: ['worker-1'],
          milestone_id: 'm1'
        },
        a2: {
          id: 'a2',
          title: 'Active task without rubric',
          status: 'in_progress',
          order: 2,
          assignees: ['worker-1'],
          milestone_id: 'm2'
        }
      }
    },
    rubrics: {},
    mirror_groups: {},
    milestone_mode: 'multiple',
    milestones: [
      { id: 'm1', title: 'Stage 1: Setup', status: 'done', summary: 'Initialized repo' },
      { id: 'm2', title: 'Stage 2: Core work', status: 'current', summary: 'Implementing features' }
    ],
    jobs: {},
    ...overrides
  }
}

describe('Task 58 — Pass-3 Modules 5 & 7 (Message Log & Run Inspector)', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    setActiveOrchProjectId('demo', false)
    window.history.replaceState({}, '', '/proxy/8766/')
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  async function seedState(
    stateRef: { current: Record<string, unknown> },
    onMessages?: (url: URL) => unknown
  ) {
    const commandCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const messageUrls: string[] = []

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input.toString()
      const parsed = new URL(rawUrl, window.location.origin)

      if (parsed.pathname.endsWith('/api/hub/workspaces')) {
        return jsonResponse(makeWorkspaceReply(Boolean(stateRef.current.paused)))
      }
      if (parsed.pathname.endsWith('/api/state')) {
        return jsonResponse(stateRef.current)
      }
      if (parsed.pathname.endsWith('/api/messages')) {
        messageUrls.push(rawUrl)
        return jsonResponse(onMessages ? onMessages(parsed) : { messages: [], more: false })
      }
      if (parsed.pathname.endsWith('/api/command')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        commandCalls.push({ url: rawUrl, body })
        if (body.type === 'ConfigureRun' && typeof body.night === 'boolean') {
          stateRef.current = {
            ...stateRef.current,
            settings: { ...(stateRef.current.settings as Record<string, unknown>), night: body.night }
          }
        }
        if (body.type === 'PauseRun') {
          stateRef.current = { ...stateRef.current, paused: true }
        }
        if (body.type === 'ResumeRun') {
          stateRef.current = { ...stateRef.current, paused: false }
        }
        if (body.type === 'DiscussionStart') {
          stateRef.current = {
            ...stateRef.current,
            discussions: { manager: { phase: 'open', question_ids: [] } }
          }
        }
        if (body.type === 'DiscussionApply' || body.type === 'DiscussionEnd') {
          stateRef.current = { ...stateRef.current, discussions: {} }
        }
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ ok: true })
    })

    globalThis.fetch = fetchSpy as unknown as typeof fetch
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('demo')
    return { fetchSpy, commandCalls, messageUrls }
  }

  describe('Part A — OrchMessageLogTab (M5 #1 & #2)', () => {
    it('M5 #1: replaces single Select with Orca-style multi-select Filter popover, queries agents=..., filters client-side, and clears filters', async () => {
      const stateRef = { current: makeStateSnapshot() }
      const allMessages = [
        { seq: 10, sender: 'manager', recipient: 'worker-1', body: 'Msg manager->worker', created: 1000, status: 'delivered' },
        { seq: 11, sender: 'worker-1', recipient: 'critic-1', body: 'Msg worker->critic', created: 1010, status: 'answered' },
        { seq: 12, sender: 'critic-1', recipient: 'manager', body: 'Msg critic->manager', created: 1020, status: 'delivered' }
      ]

      const { messageUrls } = await seedState(stateRef, () => ({
        messages: allMessages,
        more: false
      }))

      render(<OrchMessageLogTab projectId="demo" initialAgentFilter="worker-1" />)

      // Single-agent Select is gone; multi-select Filter button has count badge = 1
      expect(screen.queryByLabelText('Filter agent')).toBeNull()
      const filterBtn = screen.getByRole('button', { name: 'Filter agents' })
      expect(screen.getByTestId('orch-log-agent-filter-count').textContent).toBe('1')

      // Initial query sends agent=worker-1 and agents=worker-1; client-side filters out critic->manager
      await screen.findByText('Msg manager->worker')
      expect(screen.getByText('Msg worker->critic')).toBeTruthy()
      expect(screen.queryByText('Msg critic->manager')).toBeNull()
      expect(messageUrls[0]).toContain('agent=worker-1')
      expect(messageUrls[0]).toContain('agents=worker-1')

      // Open popover and select a second agent smoothly without closing
      fireEvent.click(filterBtn)
      const criticCheckbox = await screen.findByRole('checkbox', { name: 'critic-1' })
      fireEvent.click(criticCheckbox)

      // Popover stays open, badge shows 2, query passes agents=worker-1,critic-1 without single agent=
      expect(screen.getByTestId('orch-log-agent-filter-count').textContent).toBe('2')
      expect(screen.getByRole('checkbox', { name: 'worker-1' })).toBeTruthy()
      await waitFor(() => expect(messageUrls.length).toBeGreaterThanOrEqual(2))
      const secondUrl = new URL(messageUrls[messageUrls.length - 1]!, window.location.origin)
      expect(secondUrl.searchParams.get('agents')).toBe('worker-1,critic-1')
      expect(secondUrl.searchParams.get('agent')).toBeNull()
      // Now critic->manager also matches because critic-1 is selected
      await screen.findByText('Msg critic->manager')

      // Clear filters resets selection and removes count badge
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
      expect(screen.queryByTestId('orch-log-agent-filter-count')).toBeNull()
      await waitFor(() => expect(messageUrls.length).toBeGreaterThanOrEqual(3))
      const thirdUrl = new URL(messageUrls[messageUrls.length - 1]!, window.location.origin)
      expect(thirdUrl.searchParams.get('agents')).toBeNull()
      expect(thirdUrl.searchParams.get('agent')).toBeNull()
    })

    it('M5 #2: opens expanded Message Info modal with full_input (<system-reminder>), turn_output, metadata, and empty-output fallback while inner buttons stop propagation', async () => {
      const stateRef = { current: makeStateSnapshot() }
      const chatSpy = vi.fn()
      const listMessages = [
        {
          seq: 42,
          sender: 'manager',
          recipient: 'worker-1',
          body: 'Implement parser fixes',
          created: 1700000000,
          status: 'answered'
        },
        {
          seq: 43,
          sender: 'worker-1',
          recipient: 'manager',
          body: 'Status ping with no reply turn',
          created: 1700000050,
          status: 'delivered'
        }
      ]

      const { messageUrls } = await seedState(stateRef, (url) => {
        if (url.searchParams.get('seq') === '42' && url.searchParams.get('full') === '1') {
          return {
            messages: [
              {
                ...listMessages[0],
                full_input:
                  'Implement parser fixes\n\n<system-reminder>\nKeep diffs scoped to owned files.\n</system-reminder>',
                turn_output: 'Fixed parser edge case and verified all 12 unit tests pass.',
                reply_turn: 'r1-t007-worker1',
                turn_duration_ms: 2450,
                skills: ['testing', 'typescript']
              }
            ],
            more: false
          }
        }
        if (url.searchParams.get('seq') === '43' && url.searchParams.get('full') === '1') {
          return {
            messages: [{ ...listMessages[1], full_input: 'Status ping with no reply turn' }],
            more: false
          }
        }
        return { messages: listMessages, more: false }
      })

      render(<OrchMessageLogTab projectId="demo" onOpenAgentChat={chatSpy} />)
      await screen.findByText('Implement parser fixes')

      // Inner buttons stop propagation and do NOT open the modal
      fireEvent.click(screen.getAllByRole('button', { name: 'Talk to manager' })[0]!)
      expect(chatSpy).toHaveBeenCalledWith('manager')
      expect(screen.queryByTestId('orch-log-message-info-dialog')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Raw message 42' }))
      expect(screen.queryByTestId('orch-log-message-info-dialog')).toBeNull()

      // Clicking card opens the Message Info modal and fetches seq=42&full=1
      fireEvent.click(screen.getByTestId('orch-log-message-42'))
      const dialog = await screen.findByTestId('orch-log-message-info-dialog')
      expect(within(dialog).getByText('Message Info — #42')).toBeTruthy()

      await waitFor(() => {
        expect(messageUrls.some((u) => u.includes('seq=42') && u.includes('full=1'))).toBe(true)
      })

      // Structured metadata
      await within(dialog).findByText('r1-t007-worker1')
      expect(within(dialog).getByText('2.45s')).toBeTruthy()
      expect(within(dialog).getByText('testing')).toBeTruthy()
      expect(within(dialog).getByText('typescript')).toBeTruthy()

      // Both panels render full content including <system-reminder>
      const inputSection = within(dialog).getByTestId('orch-log-info-input')
      expect(inputSection.textContent).toContain('Input Received')
      expect(inputSection.textContent).toContain('<system-reminder>')
      expect(inputSection.textContent).toContain('Keep diffs scoped to owned files.')

      const outputSection = within(dialog).getByTestId('orch-log-info-output')
      expect(outputSection.textContent).toContain('Output Produced')
      expect(outputSection.textContent).toContain(
        'Fixed parser edge case and verified all 12 unit tests pass.'
      )

      // Toggle Markdown / Raw inside the modal and confirm <system-reminder> stays visible
      fireEvent.click(within(dialog).getByRole('button', { name: 'Markdown' }))
      expect(within(dialog).getByTestId('orch-log-info-input').textContent).toContain(
        '<system-reminder>'
      )

      // Close modal via Close button
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByTestId('orch-log-message-info-dialog')).toBeNull())

      // Inspect message #43 via explicit Info button -> shows muted empty output message
      fireEvent.click(screen.getByRole('button', { name: 'Inspect message 43' }))
      const dialog43 = await screen.findByTestId('orch-log-message-info-dialog')
      await within(dialog43).findByText('No turn output recorded for this message')
    })
  })

  describe('Part B — OrchInspectorPanel (M7 #5, #6, #7, #9)', () => {
    it('M7 #5, #7, #9: renders single-row Night/Pause/Discussion controls with Info popovers, removes Open chat & Coordinator, keeps Milestones, and moves Hide Done to Filter popover', async () => {
      const stateRef = { current: makeStateSnapshot() }
      const { commandCalls } = await seedState(stateRef)

      render(<OrchInspectorPanel projectId="demo" onOpenAgentChat={vi.fn()} />)

      // Single-row control bar contains all 3 controls
      const row = screen.getByTestId('orch-inspector-control-row')
      const nightSwitch = within(row).getByRole('switch', { name: 'Night Mode' })
      const pauseToggle = within(row).getByTestId('orch-inspector-pause-toggle')
      const discussStart = within(row).getByTestId('orch-inspector-discussion-start')
      expect(nightSwitch).toBeTruthy()
      expect(pauseToggle).toBeTruthy()
      expect(discussStart).toBeTruthy()

      // Redundant Open chat & Coordinator: Manager removed
      expect(screen.queryByRole('button', { name: /open chat/i })).toBeNull()
      expect(screen.queryByText(/Coordinator:/i)).toBeNull()

      // Each of the 3 controls has an Info icon button opening a clear explanation
      fireEvent.click(within(row).getByTestId('orch-inspector-info-night'))
      expect(await screen.findByText(/auto-approve routine rubrics/i)).toBeTruthy()

      fireEvent.click(within(row).getByTestId('orch-inspector-info-pause'))
      expect(await screen.findByText(/stops auto-dispatch afterward/i)).toBeTruthy()

      fireEvent.click(within(row).getByTestId('orch-inspector-info-discussion'))
      expect(await screen.findByText(/brainstorm and plan safely/i)).toBeTruthy()

      // Toggle Night Mode -> ConfigureRun { night: true }
      fireEvent.click(nightSwitch)
      await waitFor(() => {
        expect(commandCalls[0]?.body).toMatchObject({ type: 'ConfigureRun', night: true })
      })
      await waitFor(() => {
        expect(nightSwitch.getAttribute('aria-checked')).toBe('true')
      })

      // Discussion start renders Apply + End + input cleanly
      fireEvent.click(discussStart)
      await screen.findByTestId('orch-inspector-discussion-apply')
      expect(screen.getByTestId('orch-inspector-discussion-end')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-discussion-apply-input')).toBeTruthy()

      // M7 #7: Milestones mini-panel intact & assignments without rubrics render normally
      expect(screen.getByTestId('orch-inspector-milestone-mode').textContent).toBe('Multiple')
      expect(screen.getByTestId('orch-inspector-stage-m1')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-stage-m2')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-assignment-a2')).toBeTruthy()

      // M7 #9: No standalone Hide Done button; lives inside Filter assignments popover with active dot
      expect(screen.queryByRole('button', { name: 'Hide Done' })).toBeNull()
      expect(screen.queryByTestId('inspector-filter-active-dot')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Filter assignments' }))
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Hide Done' }))
      expect(screen.getByTestId('inspector-filter-active-dot')).toBeTruthy()
      expect(screen.queryByTestId('orch-inspector-assignment-a1')).toBeNull()
      expect(screen.getByTestId('orch-inspector-assignment-a2')).toBeTruthy()

      fireEvent.click(screen.getByRole('checkbox', { name: 'Hide Done' }))
      expect(screen.queryByTestId('inspector-filter-active-dot')).toBeNull()
      expect(screen.getByTestId('orch-inspector-assignment-a1')).toBeTruthy()
    })

    it('M7 #6: renders collapsible Active Jobs for running + <=60s finished jobs, hides >60s old jobs, and auto-expires after 1 minute', async () => {
      vi.useFakeTimers()
      const baseMs = 1_735_000_000_000
      vi.setSystemTime(baseMs)
      const nowSec = baseMs / 1000

      // 1. Only stale job (> 60s old) -> card hidden completely
      const staleStateRef = {
        current: makeStateSnapshot({
          now: nowSec,
          jobs: {
            j_stale: {
              id: 'j_stale',
              label: 'Old benchmark',
              command: 'python bench.py',
              state: 'done',
              started: nowSec - 180,
              ended: nowSec - 90
            }
          }
        })
      }
      await seedState(staleStateRef)
      const { unmount } = render(<OrchInspectorPanel projectId="demo" />)
      expect(screen.queryByTestId('orch-inspector-active-jobs')).toBeNull()
      expect(screen.queryByText('Active & Recent Jobs')).toBeNull()
      unmount()

      // 2. Running job + job finished 30s ago + job finished 120s ago -> shows only first 2, collapsible
      const mixedStateRef = {
        current: makeStateSnapshot({
          now: nowSec,
          jobs: {
            j_run: {
              id: 'j_run',
              label: 'Running train',
              command: 'python train.py',
              state: 'running',
              started: nowSec - 15
            },
            j_recent: {
              id: 'j_recent',
              label: 'Recent eval',
              command: 'python eval.py',
              state: 'done',
              started: nowSec - 60,
              ended: nowSec - 30
            },
            j_old: {
              id: 'j_old',
              label: 'Expired prep',
              command: 'python prep.py',
              state: 'done',
              started: nowSec - 200,
              ended: nowSec - 120
            }
          }
        })
      }
      await seedState(mixedStateRef)
      const view = render(<OrchInspectorPanel projectId="demo" />)

      expect(screen.getByTestId('orch-inspector-active-jobs')).toBeTruthy()
      expect(screen.getByText('Active Jobs')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-active-jobs-count').textContent).toBe('2')
      expect(screen.getByTestId('orch-inspector-job-j_run')).toBeTruthy()
      expect(screen.getByTestId('orch-inspector-job-j_recent')).toBeTruthy()
      expect(screen.queryByTestId('orch-inspector-job-j_old')).toBeNull()

      // Collapsible toggle hides and re-shows jobs
      fireEvent.click(screen.getByTestId('orch-inspector-active-jobs-toggle'))
      expect(screen.queryByTestId('orch-inspector-job-j_run')).toBeNull()
      fireEvent.click(screen.getByTestId('orch-inspector-active-jobs-toggle'))
      expect(screen.getByTestId('orch-inspector-job-j_run')).toBeTruthy()
      view.unmount()

      // 3. Recently-ended-only job (ended 50s ago) disappears automatically after 20s via 10s interval
      const expiringStateRef = {
        current: makeStateSnapshot({
          now: nowSec,
          jobs: {
            j_expiring: {
              id: 'j_expiring',
              label: 'Finishing soon',
              command: 'pytest',
              state: 'done',
              started: nowSec - 80,
              ended: nowSec - 50
            }
          }
        })
      }
      await seedState(expiringStateRef)
      render(<OrchInspectorPanel projectId="demo" />)

      expect(screen.getByTestId('orch-inspector-job-j_expiring')).toBeTruthy()

      await act(async () => {
        vi.advanceTimersByTime(20_000)
      })

      expect(screen.queryByTestId('orch-inspector-job-j_expiring')).toBeNull()
      expect(screen.queryByTestId('orch-inspector-active-jobs')).toBeNull()
    })
  })
})
