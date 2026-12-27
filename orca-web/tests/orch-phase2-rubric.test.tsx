import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { refreshOrchHubWorkspaces, refreshOrchProjectState } from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import {
  computeRubricNodesDiff,
  flatten,
  OrchRubricMindMap,
  OrchRubricTab,
  tree,
  type OrchRubricNodes
} from '../src/renderer/src/web/orch-ui/phase2/OrchRubricTab'

function renderWithProviders(ui: React.ReactElement) {
  return render(<TooltipProvider>{ui}</TooltipProvider>)
}

describe('OrchRubricTab pure tree / flatten / diff helpers', () => {
  it('round-trips nested criteria and computes structural (added/removed/moved) and text (edited) diffs', () => {
    const baseNodes: OrchRubricNodes = {
      n1: { id: 'n1', text: 'Verify loss curve', parent: '', order: 0, done: true },
      n2: { id: 'n2', text: 'Check GPU memory', parent: 'n1', order: 0, done: false },
      n3: { id: 'n3', text: 'Old check', parent: '', order: 1, done: false }
    }
    const root = tree(baseNodes, 'Train baseline', { n1: ['PASS'], n2: ['added'] })
    expect(root.id).toBe('orch-assignment')
    expect(root.topic).toBe('Train baseline')
    expect(root.children?.[0]?.id).toBe('n1')
    expect(root.children?.[0]?.tags).toEqual(['PASS'])
    expect(root.children?.[0]?.children?.[0]?.id).toBe('n2')
    expect(flatten(root, baseNodes)).toEqual(baseNodes)

    const nextNodes: OrchRubricNodes = {
      n1: { id: 'n1', text: 'Verify validation loss curve', parent: '', order: 0, done: true },
      n2: { id: 'n2', text: 'Check GPU memory', parent: '', order: 1, done: false },
      n4: { id: 'n4', text: 'Save checkpoint hash', parent: 'n1', order: 0, done: false }
    }
    const diff = computeRubricNodesDiff(baseNodes, nextNodes)
    expect(diff).toEqual({
      added: ['n4'],
      removed: ['n3'],
      edited: ['n1'],
      moved: ['n2']
    })
  })
})

describe('OrchRubricMindMap WPS-Mind-Map keyboard & mouse co-editor', () => {
  afterEach(() => {
    cleanup()
  })

  it.each(['Tab', 'Enter', 'F2', 'Delete', 'Backspace'] as const)(
    'handles native %s shortcut while preserving criterion IDs and done flags',
    async (key) => {
      const nodes: OrchRubricNodes = {
        n1: { id: 'n1', text: 'Verify metric', done: true, parent: '', order: 0 }
      }
      const root = tree(nodes, 'Assignment Goal')
      const changed = vi.fn()
      const { container } = renderWithProviders(
        <OrchRubricMindMap data={root} changed={changed} editable />
      )
      const map = container.querySelector('.map-container')!
      expect(map).toBeTruthy()
      const topic = screen.getByText('Verify metric').closest('me-tpc')!
      fireEvent.pointerDown(topic, { button: 0, pointerType: 'mouse' })
      fireEvent.pointerUp(topic)
      fireEvent.click(topic)
      fireEvent.keyDown(map, { key })

      if (key === 'F2') {
        expect(container.querySelector('#input-box')?.textContent).toBe('Verify metric')
        expect(changed).not.toHaveBeenCalled()
      } else {
        await waitFor(() => expect(changed).toHaveBeenCalled())
        const after = flatten(changed.mock.calls.at(-1)![0], nodes)
        if (key === 'Tab' || key === 'Enter') {
          expect(after.n1?.done).toBe(true)
          const added = Object.values(after).find((n) => n.text === 'Criterion')
          expect(added).toBeDefined()
          expect(added?.parent).toBe(key === 'Tab' ? 'n1' : '')
        } else {
          expect(Object.keys(after)).toHaveLength(0)
        }
      }
    }
  )

  it('opens inline edit on double-click of a criterion topic and syncs toolbar Undo / Redo', async () => {
    const nodes: OrchRubricNodes = {
      n1: { id: 'n1', text: 'Reproducible seed', done: false, parent: '', order: 0 }
    }
    const root = tree(nodes, 'Experiment A')
    const changed = vi.fn()
    const { container } = renderWithProviders(
      <OrchRubricMindMap data={root} changed={changed} editable />
    )

    // Double-clicking the root assignment node must not open inline edit on the assignment title
    fireEvent.doubleClick(screen.getByText('Experiment A'))
    expect(container.querySelector('#input-box')).toBeNull()

    // Double-clicking a criterion label opens inline #input-box editor
    fireEvent.doubleClick(screen.getByText('Reproducible seed'))
    expect(container.querySelector('#input-box')?.textContent).toBe('Reproducible seed')
    const inputBox = container.querySelector('#input-box') as HTMLElement
    fireEvent.blur(inputBox)

    // Add child via toolbar, then Undo and Redo and verify flattened state syncs both times
    const topic = screen.getByText('Reproducible seed').closest('me-tpc')!
    fireEvent.pointerDown(topic, { button: 0, pointerType: 'mouse' })
    fireEvent.pointerUp(topic)
    fireEvent.click(topic)
    fireEvent.click(screen.getByRole('button', { name: 'Add child (Tab)' }))
    await waitFor(() => {
      const latest = flatten(changed.mock.calls.at(-1)![0], nodes)
      expect(Object.keys(latest)).toHaveLength(2)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Undo edit' }))
    expect(Object.keys(flatten(changed.mock.calls.at(-1)![0], nodes))).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Redo edit' }))
    expect(Object.keys(flatten(changed.mock.calls.at(-1)![0], nodes))).toHaveLength(2)
  })
})

describe('OrchRubricTab Day-Mode approval, Co-Edit, Night-Mode audit, and mobile outline', () => {
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia
  let statePayload: Record<string, unknown>
  let postedRubrics: Array<{ url: string; body: Record<string, unknown> }>
  let nextRubricErrorStatus: number | null

  beforeEach(async () => {
    postedRubrics = []
    nextRubricErrorStatus = null
    setActiveOrchProjectId('nature', false)
    window.history.replaceState({}, '', '/proxy/8766/index.html')

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))

    statePayload = {
      run: { id: 'run-1', project: 'nature', workspace: '/ws/nature' },
      rev: 1,
      settings: { night: false },
      work_board: {
        flow_revision: 'rev-1',
        items: {
          a1: { id: 'a1', title: 'Evaluate benchmark', order: 0, rubric_id: 'rubric-a1' },
          a2: { id: 'a2', title: 'Write paper draft', order: 1 }
        }
      },
      rubrics: {
        'rubric-a1': {
          id: 'rubric-a1',
          assignment_id: 'a1',
          active_version: 1,
          pending_version: 2,
          versions: [
            {
              rubric_version: 1,
              base_version: 0,
              author: 'manager',
              night: false,
              reason: 'Initial criteria',
              approved_by: 'user',
              diff: { added: ['c1'] },
              nodes: {
                c1: { id: 'c1', text: 'Zero NaN losses', parent: '', order: 0, done: false }
              }
            },
            {
              rubric_version: 2,
              base_version: 1,
              author: 'manager',
              night: false,
              reason: 'Add latency bound',
              diff: { added: ['c2'], edited: ['c1'] },
              nodes: {
                c1: { id: 'c1', text: 'Zero NaN or Inf losses', parent: '', order: 0, done: false },
                c2: { id: 'c2', text: 'P95 latency under 20ms', parent: '', order: 1, done: false }
              }
            }
          ],
          verdicts: [
            {
              rubric_version: 2,
              node_id: 'c1',
              verdict: 'PASS',
              critic: 'critic-1',
              detail: 'Verified across 500 steps'
            }
          ]
        }
      }
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return new Response(
          JSON.stringify({
            ok: true,
            active_project_id: 'nature',
            projects: [
              {
                id: 'nature',
                name: 'nature',
                workspace: '/ws/nature',
                run_id: 'run-1',
                run_dir: '/ws/nature/.orch/runs/nature/run-1',
                is_git: true,
                branch: 'main',
                paused: false,
                has_orch_run: true,
                mode: 'local',
                roster: []
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('api/state')) {
        return new Response(JSON.stringify(statePayload), { status: 200 })
      }
      if (url.includes('api/rubrics')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        postedRubrics.push({ url, body })
        if (nextRubricErrorStatus) {
          const code = nextRubricErrorStatus
          nextRubricErrorStatus = null
          return new Response(
            JSON.stringify({ ok: false, error: 'Rubric changed. Reload the latest version' }),
            { status: code }
          )
        }
        return new Response(JSON.stringify({ ok: true, version: { rubric_version: 3 } }), {
          status: 200
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('nature')
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    window.matchMedia = originalMatchMedia
    window.history.replaceState({}, '', '/')
  })

  it('renders structural/text diffs, Critic verdicts, zero raw <details>/<progress>, and approves Day-Mode pending rubric over subpath URL', async () => {
    const { container } = renderWithProviders(
      <OrchRubricTab projectId="nature" initialAssignmentId="a1" />
    )

    // Zero raw unstyled HTML <details> or <progress>
    expect(container.querySelectorAll('details')).toHaveLength(0)
    expect(container.querySelectorAll('progress')).toHaveLength(0)

    // Displays pending status, structural/text diff details, and Critic verdict
    expect(screen.getByText('Pending approval')).toBeTruthy()
    expect(screen.getByText('+1 added')).toBeTruthy()
    expect(screen.getByText('~1 edited')).toBeTruthy()
    expect(screen.getByText(/Zero NaN losses → Zero NaN or Inf losses/)).toBeTruthy()
    expect(screen.getByText(/critic-1 · c1 · Verified across 500 steps/)).toBeTruthy()

    // Day-Mode Approve posts to subpath-safe `/proxy/8766/api/rubrics?project=nature`
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Looks solid' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => expect(postedRubrics).toHaveLength(1))
    expect(postedRubrics[0]?.url).toBe('/proxy/8766/api/rubrics?project=nature')
    expect(postedRubrics[0]?.body).toEqual({
      action: 'approve',
      assignment_id: 'a1',
      version: 2,
      reason: 'Looks solid'
    })
  })

  it('saves user Draft via POST api/rubrics save_draft and handles 409 conflict safely without losing local edits', async () => {
    renderWithProviders(<OrchRubricTab projectId="nature" initialAssignmentId="a1" />)

    // Switch to Outline to edit criterion text deterministically
    fireEvent.click(screen.getByRole('button', { name: 'Toggle outline' }))
    fireEvent.change(screen.getByLabelText('Criterion c2'), {
      target: { value: 'P95 latency under 15ms' }
    })
    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'Tighten latency SLO' }
    })

    // First simulate a 409 conflict and ensure local draft text is preserved
    nextRubricErrorStatus = 409
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(/Rubric changed\. Reload the latest version/)
    expect((screen.getByLabelText('Criterion c2') as HTMLInputElement).value).toBe(
      'P95 latency under 15ms'
    )

    // Retry Save cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(postedRubrics).toHaveLength(2))
    expect(postedRubrics[1]?.url).toBe('/proxy/8766/api/rubrics?project=nature')
    expect(postedRubrics[1]?.body).toMatchObject({
      action: 'save_draft',
      assignment_id: 'a1',
      base_version: 2,
      reason: 'Tighten latency SLO',
      nodes: {
        c1: expect.objectContaining({ id: 'c1', text: 'Zero NaN or Inf losses' }),
        c2: expect.objectContaining({ id: 'c2', text: 'P95 latency under 15ms' })
      }
    })
  })

  it('defaults to Outline on mobile (<=768px), renders Night-Mode Revision Audit, and enforces reason in Night Mode', async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 768px'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))

    statePayload = {
      ...statePayload,
      settings: { night: true },
      rubrics: {
        'rubric-a1': {
          id: 'rubric-a1',
          assignment_id: 'a1',
          active_version: 2,
          pending_version: 0,
          versions: [
            {
              rubric_version: 1,
              base_version: 0,
              author: 'manager',
              night: true,
              reason: 'Night auto-drafted baseline rubric',
              approved_by: 'manager',
              diff: { added: ['c1'] },
              nodes: {
                c1: { id: 'c1', text: 'Check accuracy >= 0.90', parent: '', order: 0, done: false }
              }
            },
            {
              rubric_version: 2,
              base_version: 1,
              author: 'manager',
              night: true,
              reason: 'Added calibration check after overconfident logits',
              approved_by: 'manager',
              diff: { added: ['c2'] },
              nodes: {
                c1: { id: 'c1', text: 'Check accuracy >= 0.90', parent: '', order: 0, done: false },
                c2: { id: 'c2', text: 'ECE <= 0.03', parent: '', order: 1, done: false }
              }
            }
          ],
          verdicts: [
            {
              rubric_version: 1,
              node_id: 'c1',
              verdict: 'FAIL',
              critic: 'critic-1',
              detail: 'Uncalibrated probabilities'
            }
          ]
        }
      }
    }
    await refreshOrchProjectState('nature')

    renderWithProviders(<OrchRubricTab projectId="nature" initialAssignmentId="a1" />)

    // Mobile viewport starts directly in Outline mode
    expect(screen.getByTestId('orch-rubric-outline-panel')).toBeTruthy()
    // Approve is disabled in Night Mode when current version is already active without a draft
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)

    // Night-Mode Revision Audit distinguishes Auto-created vs Auto-revised and lists verdicts
    const audit = screen.getByTestId('orch-rubric-night-audit')
    expect(within(audit).getByText('Auto-created')).toBeTruthy()
    expect(within(audit).getByText('Auto-revised from v1')).toBeTruthy()
    expect(within(audit).getByText('Added calibration check after overconfident logits')).toBeTruthy()
    expect(within(audit).getByText('c1: FAIL')).toBeTruthy()

    // Edit in outline -> Approve is disabled until Night-Mode reason is filled
    fireEvent.change(screen.getByLabelText('Criterion c2'), {
      target: { value: 'ECE <= 0.025' }
    })
    const approveBtn = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement
    expect(approveBtn.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'Stricter calibration threshold' }
    })
    expect(approveBtn.disabled).toBe(false)
    fireEvent.click(approveBtn)

    await waitFor(() => expect(postedRubrics).toHaveLength(1))
    expect(postedRubrics[0]?.body).toMatchObject({
      action: 'approve',
      assignment_id: 'a1',
      version: 2,
      base_version: 2,
      reason: 'Stricter calibration threshold'
    })
  })

  it('renders clean empty state and invokes onOpenAssignmentBoard when project has no assignments yet', async () => {
    statePayload = {
      run: { id: 'run-empty', project: 'nature' },
      work_board: { items: {}, flow_revision: 'rev-0' },
      rubrics: {}
    }
    await refreshOrchProjectState('nature')
    const onOpenBoard = vi.fn()
    renderWithProviders(
      <OrchRubricTab projectId="nature" onOpenAssignmentBoard={onOpenBoard} />
    )
    expect(screen.getByText('No assignments yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Assignment Board' }))
    expect(onOpenBoard).toHaveBeenCalledTimes(1)
  })
})
