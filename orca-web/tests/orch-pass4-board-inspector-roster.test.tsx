import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { i18n } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import {
  buildRosterFromStateSnapshot,
  resolveOrchAgentLifecycleBadge
} from '@/web/orch-bridge/orch-roster'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { openOrchCenterViewTab } from '@/web/orch-ui/orch-tab-actions'
import { OrchAssignmentBoardTab } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'
import { OrchMessageLogTab } from '@/web/orch-ui/phase2/OrchMessageLogTab'
import { OrchMirrorTab } from '@/web/orch-ui/phase2/OrchMirrorTab'
import { OrchRubricTab } from '@/web/orch-ui/phase2/OrchRubricTab'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import { OrchTeamStatusModal } from '@/web/orch-ui/OrchTeamStatusModal'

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
    rev: 9,
    paused: true,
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
        status: 'working',
        lifecycle: 'open',
        choice: { backend: 'codex', model_id: 'gpt-5.4', effort: 'high' }
      },
      'worker-2': {
        id: 'worker-2',
        role: 'worker',
        tier: 'fast',
        status: 'idle',
        lifecycle: 'open',
        availability_state: 'switching',
        switching_model: 'claude.anthropic.claude-sonnet-4-6',
        switch_reason: 'backup',
        choice: { backend: 'claude', model_id: 'claude-haiku-4-5', effort: 'low' }
      },
      'worker-3': {
        id: 'worker-3',
        role: 'worker',
        tier: 'fast',
        status: 'idle',
        lifecycle: 'open',
        availability_state: 'fail',
        model_failed: true,
        model_error: '429 rate limit exceeded on upstream provider',
        choice: { backend: 'agy', model_id: 'gemini-4-neon', effort: 'medium' }
      },
      'worker-4': {
        id: 'worker-4',
        role: 'worker',
        tier: 'fast',
        status: 'waiting_for_job',
        lifecycle: 'open',
        choice: { backend: 'qwen', model_id: 'qwen4-max', effort: 'xhigh' }
      },
      'worker-5': {
        id: 'worker-5',
        role: 'worker',
        tier: 'fast',
        status: 'idle',
        lifecycle: 'open',
        switching_model: 'claude.anthropic.claude-opus-5-5-high',
        choice: { backend: 'claude', model_id: 'claude-sonnet-4-6', effort: 'medium' }
      }
    },
    open_jobs: {
      'worker-4/1': {
        id: 'worker-4/1',
        agent: 'worker-4',
        label: 'Run benchmark suite',
        command: 'pytest -q',
        state: 'running',
        started: 1735000050
      }
    },
    work_board: {
      flow_revision: 'rev-p4',
      items: {
        'A-1': {
          id: 'A-1',
          title: 'Design distributed cache protocol with multi-region replication',
          description: 'Detailed protocol specification covering leases, invalidations, and recovery.',
          order: 0,
          status: 'current',
          assignees: ['worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5'],
          rubric_id: 'A-1'
        },
        'A-2': {
          id: 'A-2',
          title: 'Implement write-behind batching queue',
          description: 'Flush dirty pages in bounded micro-batches.',
          order: 1,
          status: 'pending',
          flow_after: ['A-1'],
          assignees: ['worker-2']
        },
        'A-3': {
          id: 'A-3',
          title: 'Verify recovery telemetry',
          description: 'Assert zero lost writes on restart.',
          order: 2,
          status: 'done',
          flow_after: ['A-2'],
          assignees: ['worker-1']
        }
      }
    },
    rubrics: {
      'A-1': {
        id: 'A-1',
        assignment_id: 'A-1',
        active_version: 1,
        pending_version: 0,
        versions: [
          {
            rubric_version: 1,
            base_version: 0,
            author: 'manager',
            night: false,
            reason: 'Initial',
            nodes: {
              n1: { id: 'n1', parent: '', order: 0, text: 'Zero stale reads', done: false }
            }
          }
        ]
      }
    },
    mirror_groups: {
      'mirror-1': {
        id: 'mirror-1',
        base_worker: 'worker-1',
        assignment_id: 'A-1',
        task_ref: 'A-1',
        worker_ids: ['worker-1', 'worker-2', 'worker-3'],
        critic_ids: [],
        review_enabled: false,
        status: 'selected',
        rounds_remaining: 0,
        instruction: 'Compare cache implementations',
        critic_instructions: '',
        winner_id: 'worker-1',
        selection_reason: 'Cleanest lease handling',
        selected_by: 'manager',
        created_at: 1735000000,
        started_at: 1735000010,
        completed_at: 1735000090,
        selected_at: 1735000095,
        candidates: {
          'worker-1': {
            worker_id: 'worker-1',
            critic_id: '',
            model: 'gpt-5.4',
            effort: 'high',
            branch: 'mirror/w1',
            worktree: '/tmp/w1',
            worktree_rel: '.orch/mirrors/m1/w1',
            base_commit: 'aaaa1111',
            head_commit: 'bbbb2222',
            changed_files: ['cache.py'],
            diff_stat: '1 file changed',
            worker_output: 'Implemented leases',
            critic_output: '',
            status: 'selected',
            started_at: 1735000010,
            completed_at: 1735000080,
            deleted_at: 0
          },
          'worker-2': {
            worker_id: 'worker-2',
            critic_id: '',
            model: 'claude-haiku-4-5',
            effort: 'low',
            branch: 'mirror/w2',
            worktree: '/tmp/w2',
            worktree_rel: '.orch/mirrors/m1/w2',
            base_commit: 'aaaa1111',
            head_commit: 'cccc3333',
            changed_files: ['cache.py'],
            diff_stat: '1 file changed',
            worker_output: 'Draft',
            critic_output: '',
            status: 'retired',
            started_at: 1735000010,
            completed_at: 1735000080,
            deleted_at: 0
          },
          'worker-3': {
            worker_id: 'worker-3',
            critic_id: '',
            model: 'gemini-4-neon',
            effort: 'medium',
            branch: 'mirror/w3',
            worktree: '/tmp/w3',
            worktree_rel: '.orch/mirrors/m1/w3',
            base_commit: 'aaaa1111',
            head_commit: 'dddd4444',
            changed_files: [],
            diff_stat: '',
            worker_output: '',
            critic_output: '',
            status: 'failed',
            started_at: 1735000010,
            completed_at: 1735000080,
            deleted_at: 0
          }
        }
      }
    },
    milestone_mode: 'multiple',
    milestones: [
      { id: 'm1', title: 'Stage 1: Design', status: 'done', summary: 'Protocol finalized' },
      { id: 'm2', title: 'Stage 2: Implementation', status: 'current', summary: 'Building cache core' }
    ],
    ...overrides
  }
}

function assertAllButtonsCompact(container: HTMLElement): void {
  const buttons = container.querySelectorAll<HTMLElement>(
    '[data-slot="button"], button[data-size]:not([role="checkbox"])'
  )
  expect(buttons.length).toBeGreaterThan(0)
  for (const btn of buttons) {
    const size = btn.getAttribute('data-size')
    expect(size, `Unexpected non-compact button size="${size}" on "${btn.textContent?.trim() || btn.getAttribute('aria-label')}"`).not.toBe('default')
    expect(size, `Unexpected large button size="${size}" on "${btn.textContent?.trim() || btn.getAttribute('aria-label')}"`).not.toBe('lg')
  }
}

describe('Task 80 (Pass-4 Slice C — Board Landscape & Create Redesign, Inspector Simplification & Deep-Link, Lifecycle Badges & Compact Audit)', () => {
  const originalFetch = globalThis.fetch
  let stateSnapshot: Record<string, unknown>
  let postedBodies: Array<{ pathname: string; body: Record<string, unknown> }>

  beforeEach(async () => {
    await i18n.changeLanguage('en')
    postedBodies = []
    stateSnapshot = makeStateSnapshot()
    setActiveOrchProjectId('p4', false)
    window.history.replaceState({}, '', '/proxy/8770/')
    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: 'p4::/ws/p4',
      unifiedTabsByWorktree: {},
      groupsByWorktree: { 'p4::/ws/p4': [{ id: 'g1', tabIds: [], activeTabId: null }] } as never,
      activeGroupIdByWorktree: { 'p4::/ws/p4': 'g1' }
    })

    const roster = buildRosterFromStateSnapshot(stateSnapshot)

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const parsed = new URL(url, window.location.origin)
      if (init?.method === 'POST') {
        postedBodies.push({
          pathname: parsed.pathname,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        })
      }
      if (parsed.pathname.endsWith('/api/hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: 'p4',
          projects: [
            {
              id: 'p4',
              name: 'Project 4',
              workspace: '/ws/p4',
              run_id: 'run-p4',
              run_dir: '/ws/p4/.orch/runs/p4/run-p4',
              is_git: true,
              branch: 'main',
              paused: Boolean(stateSnapshot.paused),
              has_orch_run: true,
              mode: 'local',
              roster
            }
          ]
        })
      }
      if (parsed.pathname.endsWith('/api/state')) {
        return jsonResponse(stateSnapshot)
      }
      if (parsed.pathname.endsWith('/api/models')) {
        return jsonResponse({
          models: [
            { id: 'gpt-5.4', backend: 'codex', model: 'gpt-5.4', default_effort: 'high', efforts: ['low', 'high'] },
            { id: 'claude-sonnet-4-6', backend: 'claude', model: 'claude-sonnet-4-6', default_effort: 'medium', efforts: ['medium', 'high'] }
          ]
        })
      }
      if (parsed.pathname.endsWith('/api/messages')) {
        return jsonResponse({
          messages: [
            {
              seq: 1,
              sender: 'manager',
              recipient: 'worker-1',
              body: 'Start cache design',
              created: 1735000000,
              status: 'answered',
              full_input: 'Start cache design',
              turn_output: 'Done'
            }
          ],
          more: true
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('p4')
  })

  afterEach(async () => {
    cleanup()
    await i18n.changeLanguage('en')
    globalThis.fetch = originalFetch
    useAppStore.setState(initialAppState)
    window.history.replaceState({}, '', '/')
    vi.restoreAllMocks()
  })

  it('Item #6 & #7: renders landscape 240px DAG cards, wide sm:max-w-2xl Detail dialog with single-row Status + horizontally-scrollable Assignee, and redesigned Add Assignment modal without helper prose', async () => {
    render(<OrchAssignmentBoardTab projectId="p4" onOpenAgentChat={vi.fn()} />)

    // Landscape DAG card geometry & 1-line truncated title
    const cardA1 = screen.getByRole('group', {
      name: 'A-1 · Design distributed cache protocol with multi-region replication'
    })
    expect(cardA1.getAttribute('data-card-aspect')).toBe('landscape')
    expect(cardA1.className).toContain('w-[240px]')
    expect(cardA1.className).toContain('px-3')
    expect(cardA1.className).toContain('py-2')
    expect(cardA1.className).toContain('gap-1')
    const cardTitle = within(cardA1).getByRole('heading', { level: 3 })
    expect(cardTitle.className).toContain('truncate')

    // Compact DAG card footer shows first assignee + '+4' overflow pill with full tooltip (no mid-word clipping)
    expect(within(cardA1).getByRole('button', { name: 'Open chat with worker-1' })).toBeTruthy()
    expect(within(cardA1).queryByRole('button', { name: 'Open chat with worker-2' })).toBeNull()
    const moreAssignees = within(cardA1).getByTestId('orch-card-more-assignees-A-1')
    expect(moreAssignees.textContent).toBe('+4')
    expect(moreAssignees.getAttribute('title')).toBe('worker-1, worker-2, worker-3, worker-4, worker-5')

    // Detail dialog: wide sm:max-w-2xl + single-row Status & horizontally-scrollable Assignee
    fireEvent.click(within(cardA1).getByRole('button', { name: 'Details' }))
    const detailDialog = await screen.findByTestId('orch-assignment-detail-dialog')
    expect(detailDialog.className).toContain('sm:max-w-2xl')

    const metaRow = within(detailDialog).getByTestId('orch-detail-meta-row')
    expect(metaRow.className).toContain('flex')
    expect(metaRow.className).toContain('items-center')
    expect(metaRow.textContent).toContain('Status')
    expect(metaRow.textContent).toContain('Assignee')

    const assigneeScroller = within(metaRow).getByTestId('orch-detail-assignees-scroll')
    expect(assigneeScroller.className).toContain('overflow-x-auto')
    expect(assigneeScroller.className).toContain('whitespace-nowrap')
    for (const workerId of ['worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5']) {
      expect(within(assigneeScroller).getByRole('button', { name: workerId })).toBeTruthy()
    }

    // Inline edit inside Detail uses compact toolbar Save/Cancel buttons
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Edit' }))
    expect(within(detailDialog).getByRole('button', { name: 'Cancel' }).getAttribute('data-size')).toBe('toolbar')
    expect(within(detailDialog).getByRole('button', { name: 'Save assignment' }).getAttribute('data-size')).toBe('toolbar')
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Close' }))

    // Redesigned Add Assignment modal: zero unnecessary helper prose, compact Input + Textarea + toolbar footer
    fireEvent.click(screen.getByRole('button', { name: 'New assignment' }))
    const createDialog = await screen.findByTestId('orch-create-assignment-dialog')
    expect(createDialog.textContent).not.toContain('请填写清晰的标题并描述交付内容。')
    expect(createDialog.textContent).not.toContain('Give the team a clear title')
    expect(createDialog.textContent).not.toContain('Give a clear title')

    const titleInput = within(createDialog).getByLabelText('Assignment title')
    expect(titleInput.className).toContain('h-8')
    expect(titleInput.className).toContain('text-xs')

    const descArea = within(createDialog).getByLabelText('Description')
    expect(descArea.className).toContain('min-h-[104px]')
    expect(descArea.className).toContain('text-xs')

    const cancelBtn = within(createDialog).getByRole('button', { name: 'Cancel' })
    const createBtn = within(createDialog).getByRole('button', { name: 'Create' })
    expect(cancelBtn.getAttribute('data-size')).toBe('toolbar')
    expect(createBtn.getAttribute('data-size')).toBe('toolbar')

    // Select an assignee pill and submit
    fireEvent.change(titleInput, { target: { value: 'Add cache metrics' } })
    fireEvent.click(within(createDialog).getByRole('button', { name: 'worker-1' }))
    fireEvent.change(descArea, { target: { value: 'Export hit rate counters.' } })
    fireEvent.click(createBtn)

    await waitFor(() => expect(postedBodies.length).toBe(1))
    expect(postedBodies[0]?.body).toMatchObject({
      action: 'upsert',
      title: 'Add cache metrics',
      description: 'Export hit rate counters.',
      assignees: ['worker-1']
    })
  })

  it('Item #8: simplifies Run Inspector top card to status + 3 buttons with tooltip on Night Mode, deep-links Task Board clicks to Assignment Detail, and wires Active Jobs & Milestones clicks', async () => {
    const openChatSpy = vi.fn()
    const openFileSpy = vi.fn()
    const openFileMock = vi.fn(() => 'orch-view::board')
    useAppStore.setState({ openFile: openFileMock } as never)

    render(
      <div className="flex">
        <OrchAssignmentBoardTab projectId="p4" />
        <OrchInspectorPanel
          projectId="p4"
          onOpenCenterView={(kind, targetId) => openOrchCenterViewTab(kind, { targetId })}
          onOpenAgentChat={openChatSpy}
          onOpenFile={openFileSpy}
        />
      </div>
    )

    // Run Inspector top card contains ONLY status badges + 3 compact buttons (zero external info icons or paused explainer prose)
    const runCard = screen.getByTestId('orch-inspector-run-card')
    expect(within(runCard).queryByTestId('orch-inspector-paused-explainer')).toBeNull()
    expect(within(runCard).queryByTestId('orch-inspector-info-night')).toBeNull()
    expect(within(runCard).queryByTestId('orch-inspector-info-pause')).toBeNull()
    expect(within(runCard).queryByTestId('orch-inspector-info-discussion')).toBeNull()
    expect(runCard.textContent).not.toContain('PAUSE gate open')

    const controlRow = within(runCard).getByTestId('orch-inspector-control-row')
    expect(controlRow.className).toContain('flex')
    expect(controlRow.className).not.toContain('grid-cols-3')
    const controlButtons = within(controlRow).getAllByRole('button')
    const nightSwitch = within(controlRow).getByRole('switch', { name: 'Night Mode' })
    expect(nightSwitch.className).toContain('whitespace-nowrap')
    expect(nightSwitch.className).toContain('flex-auto')
    expect(controlButtons).toHaveLength(2) // Pause/Resume + Discussion
    expect(nightSwitch).toBeTruthy()
    expect(nightSwitch.getAttribute('data-size')).toBe('xs')
    expect(within(controlRow).getByTestId('orch-inspector-pause-toggle').getAttribute('data-size')).toBe('xs')
    expect(within(controlRow).getByTestId('orch-inspector-discussion-start').getAttribute('data-size')).toBe('xs')

    // Tooltip attached directly on Night Mode button
    fireEvent.focus(nightSwitch)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).toContain('auto-approve routine rubrics')

    // Switch Board to Kanban first, then click A-2 in Inspector -> switches back to DAG view & opens A-2 Detail dialog!
    fireEvent.click(screen.getByRole('radio', { name: 'Kanban' }))
    expect(screen.getByTestId('orch-board-inline-kanban')).toBeTruthy()

    fireEvent.click(screen.getByTestId('orch-inspector-assignment-A-2'))
    const detailDialog = await screen.findByTestId('orch-assignment-detail-dialog')
    expect(within(detailDialog).getByText('Implement write-behind batching queue')).toBeTruthy()
    expect(screen.queryByTestId('orch-board-inline-kanban')).toBeNull()

    // Active Jobs row click opens owning agent chat; Cancel Job stops propagation
    fireEvent.click(screen.getByTestId('orch-inspector-job-worker-4/1'))
    expect(openChatSpy).toHaveBeenCalledWith('worker-4')

    // Milestone stage row click opens milestones.md (no dead-end rows)
    fireEvent.click(screen.getByTestId('orch-inspector-stage-m2'))
    expect(openFileSpy).toHaveBeenCalledWith('milestones.md')
  })

  it('Item #9: resolves canonical lifecycle/fail/switching badges across EN & ZH and renders them in Model Cards, Team Status, and Mirror without raw animate-spin', async () => {
    // Unit-check resolver across every canonical state
    expect(resolveOrchAgentLifecycleBadge({ status: 'idle', availability_state: 'switching', switching_model: 'claude-sonnet-4-6' })).toMatchObject({
      kind: 'switching',
      labelEn: 'Switching',
      labelZh: '切换中',
      spinning: true
    })
    expect(resolveOrchAgentLifecycleBadge({ status: 'idle', model_failed: true, model_error: 'HTTP 503' })).toMatchObject({
      kind: 'fail',
      labelEn: 'Fail',
      labelZh: '失败',
      tooltip: 'HTTP 503'
    })
    expect(resolveOrchAgentLifecycleBadge({ status: 'paused' })).toMatchObject({ kind: 'paused', labelEn: 'Paused', labelZh: '已暂停' })
    expect(resolveOrchAgentLifecycleBadge({ status: 'closed', lifecycle: 'closed' })).toMatchObject({ kind: 'closed', labelEn: 'Closed', labelZh: '已关闭' })
    expect(resolveOrchAgentLifecycleBadge({ status: 'idle', stopped_by_user: true })).toMatchObject({ kind: 'stopped', labelEn: 'Stopped', labelZh: '已停止' })
    expect(resolveOrchAgentLifecycleBadge({ status: 'working' })).toMatchObject({ kind: 'working', labelEn: 'Working', labelZh: '工作中' })
    expect(resolveOrchAgentLifecycleBadge({ status: 'idle' })).toMatchObject({ kind: 'idle', labelEn: 'Idle', labelZh: '空闲' })

    const { container } = render(
      <TooltipProvider>
        <OrchTeamRosterSection />
        <OrchTeamStatusModal open onOpenChange={() => {}} projectId="p4" />
        <OrchMirrorTab projectId="p4" />
      </TooltipProvider>
    )

    // Model Cards top-right status slot: switching, fail (with model_error tooltip), working, waiting_job, idle
    const switchingBadge = screen.getByTestId('orch-agent-status-worker-2')
    expect(switchingBadge.getAttribute('data-orch-status')).toBe('switching')
    expect(switchingBadge.textContent).toContain('Switching')
    expect(switchingBadge.querySelector('.loading-spinner')).toBeTruthy()

    const failBadge = screen.getByTestId('orch-agent-status-worker-3')
    expect(failBadge.getAttribute('data-orch-status')).toBe('fail')
    expect(failBadge.textContent).toBe('Fail')
    expect(failBadge.getAttribute('title')).toBe('429 rate limit exceeded on upstream provider')

    // Primary switching sub-line strips implicit effort suffix and localizes cleanly in EN & ZH
    const w5SwitchingTarget = screen.getByTestId('orch-roster-agent-worker-5').querySelector('[data-orch-switching-target="worker-5"]')
    expect(w5SwitchingTarget?.textContent).toBe('Switching · claude-opus-5-5')

    expect(screen.getByTestId('orch-agent-status-worker-1').getAttribute('data-orch-status')).toBe('working')
    expect(screen.getByTestId('orch-agent-status-worker-4').getAttribute('data-orch-status')).toBe('waiting_job')
    expect(screen.getByTestId('orch-agent-status-manager').getAttribute('data-orch-status')).toBe('idle')

    // Zero raw animate-spin classes on owned surfaces
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(0)

    // Team Status modal also renders switching & fail badges consistently
    const teamModal = screen.getByRole('dialog')
    expect(teamModal.querySelector('[data-orch-team-status-agent="worker-2"] [data-orch-status="switching"]')).toBeTruthy()
    expect(teamModal.querySelector('[data-orch-team-status-agent="worker-3"] [data-orch-status="fail"]')).toBeTruthy()

    // Chinese locale check for 切换中 / 失败
    cleanup()
    await i18n.changeLanguage('zh')
    render(
      <TooltipProvider>
        <OrchTeamRosterSection />
      </TooltipProvider>
    )
    expect(screen.getByTestId('orch-agent-status-worker-2').textContent).toContain('切换中')
    expect(screen.getByTestId('orch-agent-status-worker-3').textContent).toBe('失败')
    expect(
      screen.getByTestId('orch-roster-agent-worker-5').querySelector('[data-orch-switching-target="worker-5"]')?.textContent
    ).toBe('切换中 · claude-opus-5-5')
  })

  it('Systemic Sweep #5: verifies every Button across all owned surfaces and dialogs uses compact sizing (zero default/lg)', async () => {
    const view = render(
      <TooltipProvider>
        <OrchAssignmentBoardTab projectId="p4" />
        <OrchInspectorPanel projectId="p4" />
        <OrchRubricTab projectId="p4" initialAssignmentId="A-1" />
        <OrchMirrorTab projectId="p4" />
        <OrchMessageLogTab projectId="p4" />
        <OrchTeamRosterSection />
      </TooltipProvider>
    )

    await screen.findByTestId('orch-log-message-1')
    assertAllButtonsCompact(document.body)

    // Open Create Assignment dialog and verify compact buttons
    fireEvent.click(screen.getByRole('button', { name: 'New assignment' }))
    await screen.findByTestId('orch-create-assignment-dialog')
    assertAllButtonsCompact(document.body)
    fireEvent.click(within(screen.getByTestId('orch-create-assignment-dialog')).getByRole('button', { name: 'Cancel' }))

    // Open Mirror Configure dialog and verify compact buttons
    fireEvent.click(screen.getByRole('button', { name: 'Configure Mirror' }))
    await screen.findByText('Mirror · One round')
    assertAllButtonsCompact(document.body)
    fireEvent.keyDown(document.body, { key: 'Escape' })

    // Open Mirror Delete Retired Candidate confirmation dialog and verify compact buttons
    fireEvent.click(screen.getByRole('button', { name: 'Delete retired candidate worker-2' }))
    await screen.findByText('Delete retired candidate?')
    assertAllButtonsCompact(document.body)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    view.unmount()

    // Open Team Status modal and verify compact buttons
    const modalView = render(<OrchTeamStatusModal open onOpenChange={() => {}} projectId="p4" />)
    await screen.findByRole('dialog')
    assertAllButtonsCompact(document.body)
    modalView.unmount()
  })
})
