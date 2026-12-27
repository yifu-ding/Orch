import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { buildOwnedEditorFileId } from '@/store/slices/editor/file-ids/editor-file-ids'
import { resolveOrchCenterView } from '@/components/tab-group/TabGroupEditorSlot'
import { OrchAssignmentBoardTab } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { OrchMirrorTab } from '@/web/orch-ui/phase2/OrchMirrorTab'
import { OrchRubricMindMap, OrchRubricTab, tree, type OrchRubricNodes } from '@/web/orch-ui/phase2/OrchRubricTab'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '@/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'

type PostedCall = { url: string; route: string; body: Record<string, unknown> }

describe('Pass-3 Modules 3 & 4 — Assignment Board, Mirror Navigation & Rubric Overhaul', () => {
  const originalFetch = globalThis.fetch
  let statePayload: Record<string, unknown>
  let postedCalls: PostedCall[]
  let modelsPayload: Array<Record<string, unknown>>

  beforeEach(async () => {
    postedCalls = []
    modelsPayload = [
      { id: 'alpha', backend: 'claude', model: 'claude-sonnet', default_effort: 'high', efforts: ['low', 'high'] },
      { id: 'beta', backend: 'codex', model: 'gpt-5', default_effort: 'medium', efforts: ['medium'] }
    ]
    setActiveOrchProjectId('p3', false)
    window.history.replaceState({}, '', '/proxy/9001/index.html')

    statePayload = {
      rev: 1,
      settings: { night: false },
      agents: {
        manager: { id: 'manager', role: 'manager', status: 'idle', lifecycle: 'open' },
        'worker-1': { id: 'worker-1', role: 'worker', status: 'idle', lifecycle: 'open' }
      },
      work_board: {
        flow_revision: 'rev-1',
        items: {
          'A-1': {
            id: 'A-1',
            title: 'Design API schema',
            description: 'Document endpoints',
            order: 0,
            status: 'current',
            assignees: ['worker-1'],
            artifacts: ['docs/spec.md']
          },
          'A-2': {
            id: 'A-2',
            title: 'Implement worker loop',
            description: 'Add retries',
            order: 1,
            status: 'pending',
            flow_after: ['A-1']
          },
          'A-3': {
            id: 'A-3',
            title: 'Ship release notes',
            order: 2,
            status: 'done',
            flow_after: ['A-2']
          }
        }
      },
      rubrics: {
        'rubric-A-1': {
          id: 'rubric-A-1',
          assignment_id: 'A-1',
          active_version: 1,
          pending_version: 2,
          versions: [
            {
              rubric_version: 1,
              base_version: 0,
              author: 'manager',
              night: false,
              reason: 'Initial',
              approved_by: 'user',
              nodes: {
                c1: { id: 'c1', text: 'Schema validates cleanly', parent: '', order: 0, done: false }
              }
            },
            {
              rubric_version: 2,
              base_version: 1,
              author: 'manager',
              night: false,
              reason: 'Add error contract',
              diff: { added: ['c2'] },
              nodes: {
                c1: { id: 'c1', text: 'Schema validates cleanly', parent: '', order: 0, done: false },
                c2: { id: 'c2', text: '400 errors include field path', parent: '', order: 1, done: false }
              }
            }
          ]
        }
      },
      mirror_groups: {}
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const parsed = new URL(url, window.location.href)
      const route = parsed.pathname.replace(/^\/proxy\/9001\/api\//, '')
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        postedCalls.push({ url, route, body })
      }
      if (route === 'hub/workspaces') {
        return Response.json({
          ok: true,
          active_project_id: 'p3',
          projects: [
            {
              id: 'p3',
              name: 'Project 3',
              workspace: '/ws/p3',
              run_id: 'run-1',
              run_dir: '/ws/p3/.orch/runs/p3/run-1',
              is_git: true,
              branch: 'main',
              paused: false,
              has_orch_run: true,
              mode: 'local',
              roster: [
                { id: 'manager', role: 'manager', display: 'Manager' },
                { id: 'worker-1', role: 'worker', display: 'Worker 1' }
              ]
            }
          ]
        })
      }
      if (route === 'state') {
        return Response.json(statePayload)
      }
      if (route === 'models') {
        return Response.json({ models: modelsPayload })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState('p3')
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    window.history.replaceState({}, '', '/')
  })

  it('M3 #1 & #2: uses compact + icon button, Filter popover for Hide Done, and inline 2-in-1 Assignment/Kanban toggle', async () => {
    render(<OrchAssignmentBoardTab projectId="p3" />)

    // Compact '+' icon button keeps aria-label="New assignment" without text sprawl
    const newBtn = screen.getByRole('button', { name: 'New assignment' })
    expect(newBtn.getAttribute('data-size')).toBe('icon-xs')
    expect(newBtn.textContent?.trim()).toBe('')

    // Hide Done is not a top-row button; it lives inside the Filter popover with active dot indicator
    expect(screen.queryByRole('button', { name: 'Hide Done' })).toBeNull()
    expect(screen.queryByTestId('board-filter-active-dot')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Filter assignments' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide Done' }))
    expect(screen.getByTestId('board-filter-active-dot')).toBeTruthy()
    expect(screen.queryByText('Ship release notes')).toBeNull()

    // DAG backdrop uses left-aligned horizontal scroll (no justify-center clipping) with compact 212px cards
    const dagBackdrop = screen.getByTestId('orch-board-canvas-backdrop')
    expect(dagBackdrop.className).toContain('justify-start')
    expect(dagBackdrop.className).toContain('px-3')
    expect(dagBackdrop.className).toContain('overflow-x-auto')
    expect(dagBackdrop.className).not.toContain('justify-center')
    expect(screen.getByRole('group', { name: 'A-1 · Design API schema' }).className).toContain(
      'w-[13.25rem]'
    )

    // Re-show Done and switch to unified native Orca Kanban view
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide Done' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Kanban' }))

    const kanban = screen.getByTestId('orch-board-inline-kanban')
    expect(kanban.hasAttribute('data-workspace-board-lane-grid')).toBe(true)
    expect(kanban.className).toContain('justify-start')
    expect(kanban.className).toContain('px-4')
    expect(kanban.className).not.toContain('justify-center')
    expect(screen.getByTestId('orch-kanban-lane-pending')).toBeTruthy()
    expect(screen.getByTestId('orch-kanban-lane-current')).toBeTruthy()
    expect(screen.getByTestId('orch-kanban-lane-done')).toBeTruthy()
    expect(within(kanban).getByRole('region', { name: 'Not Started' })).toBeTruthy()
    expect(within(kanban).getByRole('region', { name: 'In Progress' })).toBeTruthy()
    expect(within(kanban).getByRole('region', { name: 'Done' })).toBeTruthy()
    // Card footer stays single-row non-wrapping
    const cardFooter = screen.getByTestId('orch-kanban-card-footer-A-2')
    expect(cardFooter.className).toContain('flex-nowrap')
    expect(cardFooter.className).toContain('whitespace-nowrap')

    // Move A-2 to In Progress via inline Kanban button -> POST /api/assignments action: 'upsert'
    fireEvent.click(within(kanban).getByRole('button', { name: 'A-2 → In Progress' }))
    await waitFor(() => expect(postedCalls).toHaveLength(1))
    expect(postedCalls[0]).toMatchObject({
      route: 'assignments',
      body: { action: 'upsert', id: 'A-2', status: 'current', flow_revision: 'rev-1' }
    })

    // Drag-drop A-1 onto Done column in inline Kanban
    const cardA1 = within(kanban).getByRole('group', { name: 'A-1 · Design API schema' })
    const doneLane = within(kanban).getByRole('region', { name: 'Done' })
    const dt = new DataTransfer()
    fireEvent.dragStart(cardA1, { dataTransfer: dt })
    fireEvent.dragOver(doneLane, { dataTransfer: dt })
    fireEvent.drop(doneLane, { dataTransfer: dt })
    await waitFor(() => expect(postedCalls).toHaveLength(2))
    expect(postedCalls[1]?.body).toMatchObject({
      action: 'upsert',
      id: 'A-1',
      status: 'done',
      flow_revision: 'rev-1'
    })
  })

  it('M4 #6 (Board): edits take effect without auto-notify, shows unnotified dot, posts notify_manager, and disables when no Manager exists', async () => {
    render(<OrchAssignmentBoardTab projectId="p3" />)

    // Create assignment: no Notify Manager checkbox, no auto-chat command
    fireEvent.click(screen.getByRole('button', { name: 'New assignment' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull()
    fireEvent.change(screen.getByLabelText('Assignment title'), { target: { value: 'Add benchmarks' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save assignment' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(postedCalls.map((c) => c.route)).toEqual(['assignments'])
    expect(postedCalls[0]?.body).toMatchObject({ action: 'upsert', title: 'Add benchmarks' })

    // Unnotified indicator dot appears on toolbar Notify Manager button
    expect(screen.getByTestId('board-unnotified-dot')).toBeTruthy()

    // Explicit Notify Manager button calls POST /api/assignments { action: 'notify_manager' }
    fireEvent.click(screen.getByRole('button', { name: 'Notify Manager' }))
    await waitFor(() => expect(postedCalls).toHaveLength(2))
    expect(postedCalls[1]).toMatchObject({
      route: 'assignments',
      body: { action: 'notify_manager' }
    })
    expect(screen.queryByTestId('board-unnotified-dot')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Manager notified')

    // When project has no Manager, Notify Manager button is disabled
    cleanup()
    statePayload = {
      ...statePayload,
      agents: { 'worker-1': { id: 'worker-1', role: 'worker', status: 'idle', lifecycle: 'open' } }
    }
    await refreshOrchProjectState('p3')
    render(<OrchAssignmentBoardTab projectId="p3" />)
    expect((screen.getByRole('button', { name: 'Notify Manager' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('M3 #3, #5 & #6: click-move cancels on Escape/outside-click, removes card artifact previews, and drag highlights edges without showing Before/Parallel/After buttons', async () => {
    render(<OrchAssignmentBoardTab projectId="p3" />)

    // M3 #5: no bottom artifact preview buttons
    expect(screen.queryByRole('button', { name: 'Open docs/spec.md' })).toBeNull()

    // M3 #3: click grip enters click-move mode with slim Before/Parallel/After pills; Escape cancels
    fireEvent.click(screen.getByRole('button', { name: 'Move A-1' }))
    expect(screen.getByRole('button', { name: 'Move A-1 before A-2' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Move A-1 before A-2' })).toBeNull()

    // Clicking empty canvas backdrop also cancels click-move mode
    fireEvent.click(screen.getByRole('button', { name: 'Move A-1' }))
    expect(screen.getByRole('button', { name: 'Move A-1 after A-2' })).toBeTruthy()
    fireEvent.click(screen.getByTestId('orch-board-canvas-backdrop'))
    expect(screen.queryByRole('button', { name: 'Move A-1 after A-2' })).toBeNull()

    // M3 #6: active drag suppresses Before/Parallel/After buttons and highlights left/right/top/bottom edges
    const from = screen.getByRole('group', { name: 'A-2 · Implement worker loop' })
    const to = screen.getByRole('group', { name: 'A-1 · Design API schema' })
    vi.spyOn(to, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200))
    const dt = new DataTransfer()

    fireEvent.dragStart(from, { dataTransfer: dt })
    // Must NOT show Before / Parallel / After buttons during active drag
    expect(screen.queryByRole('button', { name: 'Move A-2 before A-1' })).toBeNull()

    // relX < 0.25 -> left edge ('before')
    fireEvent(to, new MouseEvent('dragover', { clientX: 30, clientY: 100, bubbles: true, cancelable: true }))
    expect(to.getAttribute('data-drop-edge')).toBe('left')
    expect(to.getAttribute('data-drop-mode')).toBe('before')

    // relX > 0.75 -> right edge ('after')
    fireEvent(to, new MouseEvent('dragover', { clientX: 260, clientY: 100, bubbles: true, cancelable: true }))
    expect(to.getAttribute('data-drop-edge')).toBe('right')
    expect(to.getAttribute('data-drop-mode')).toBe('after')

    // 0.25 <= relX <= 0.75, relY < 0.5 -> top edge ('parallel')
    fireEvent(to, new MouseEvent('dragover', { clientX: 150, clientY: 40, bubbles: true, cancelable: true }))
    expect(to.getAttribute('data-drop-edge')).toBe('top')
    expect(to.getAttribute('data-drop-mode')).toBe('parallel')

    // 0.25 <= relX <= 0.75, relY >= 0.5 -> bottom edge ('parallel')
    fireEvent(to, new MouseEvent('dragover', { clientX: 150, clientY: 160, bubbles: true, cancelable: true }))
    expect(to.getAttribute('data-drop-edge')).toBe('bottom')
    expect(to.getAttribute('data-drop-mode')).toBe('parallel')

    // Drop commits parallel move and clears highlight
    fireEvent(to, new MouseEvent('drop', { clientX: 150, clientY: 160, bubbles: true, cancelable: true }))
    fireEvent.dragEnd(from, { dataTransfer: dt })
    await waitFor(() => expect(postedCalls).toHaveLength(1))
    expect(postedCalls[0]?.body).toEqual({
      action: 'move',
      id: 'A-2',
      target_id: 'A-1',
      mode: 'parallel',
      flow_revision: 'rev-1'
    })
    expect(to.getAttribute('data-drop-edge')).toBeNull()
  })

  it('M3 #7: Card Detail edits in place via top-right pencil icon; Cancel stays in Detail view and Save returns to updated Detail view', async () => {
    render(<OrchAssignmentBoardTab projectId="p3" />)

    const card = within(screen.getByRole('group', { name: 'A-1 · Design API schema' }))
    fireEvent.click(card.getByRole('button', { name: 'Details' }))
    const dialog = screen.getByRole('dialog', { name: 'Design API schema' })

    // Compact top-right pencil button & Rubric pill
    const editBtn = within(dialog).getByRole('button', { name: 'Edit' })
    expect(editBtn.getAttribute('data-size')).toBe('icon-xs')
    expect(within(dialog).getByRole('button', { name: 'Rubric' }).getAttribute('data-size')).toBe('xs')

    // Click pencil -> in-place edit inside the SAME dialog
    fireEvent.click(editBtn)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    fireEvent.change(within(dialog).getByLabelText('Assignment title'), {
      target: { value: 'Unsaved change' }
    })

    // Cancel exits edit mode and stays in Card Detail view
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('dialog', { name: 'Design API schema' })).toBeTruthy()
    expect(within(dialog).getByText('Document endpoints')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Edit' })).toBeTruthy()

    // Edit again and Save -> updates via upsert and returns to updated Detail view
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit' }))
    fireEvent.change(within(dialog).getByLabelText('Assignment title'), {
      target: { value: 'Design v2 API schema' }
    })
    const items = (statePayload.work_board as { items: Record<string, { title: string }> }).items
    items['A-1'].title = 'Design v2 API schema'
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save assignment' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save assignment' })).toBeNull()
    )
    expect(screen.getByRole('dialog', { name: 'Design v2 API schema' })).toBeTruthy()
    expect(postedCalls[0]?.body).toMatchObject({
      action: 'upsert',
      id: 'A-1',
      title: 'Design v2 API schema',
      description: 'Document endpoints'
    })
  })

  it('M3 #4: resolves wrapped owned editor IDs for Mirror/Rubrics/Board and renders contextual Mirror navigation and empty-worker guidance', async () => {
    // 1. Direct orch-view ID
    expect(resolveOrchCenterView('orch-view::mirror?assignment=A-1')).toMatchObject({
      kind: 'mirror',
      assignmentId: 'A-1'
    })
    // 2. Wrapped buildOwnedEditorFileId
    const wrapped = buildOwnedEditorFileId('orch-view::mirror?assignment=A-1', '/ws/p3', 'local')
    expect(resolveOrchCenterView(wrapped)).toMatchObject({
      kind: 'mirror',
      assignmentId: 'A-1'
    })
    // 3. Fallback from openFile.filePath
    expect(resolveOrchCenterView('custom-tab-id', 'orch-view::rubrics:A-2')).toMatchObject({
      kind: 'rubrics',
      targetId: 'A-2'
    })

    // 4. MirrorTab shows back button and contextual card for initialAssignmentId with eligible worker
    const onBack = vi.fn()
    render(
      <OrchMirrorTab
        projectId="p3"
        initialAssignmentId="A-1"
        onOpenAssignmentBoard={onBack}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Assignment Board' }))
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('orch-mirror-context-card')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Configure Mirror for A-1' })).toBeTruthy()

    // 5. When zero eligible workers exist, clearly explains adding an open Worker in Team Roster
    cleanup()
    statePayload = {
      ...statePayload,
      agents: { manager: { id: 'manager', role: 'manager', status: 'idle', lifecycle: 'open' } }
    }
    await refreshOrchProjectState('p3')
    render(<OrchMirrorTab projectId="p3" initialAssignmentId="A-1" />)
    expect(
      screen.getByText('Add an open Worker in Team Roster to run a Mirror comparison')
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Configure Mirror for A-1' })).toBeNull()
  })

  it('M4 #2, #3, #4, #5: searchable assignment selector, single-row merged toolbar, outline trash icon, and locked root assignment title', async () => {
    render(
      <TooltipProvider>
        <OrchRubricTab projectId="p3" initialAssignmentId="A-1" />
      </TooltipProvider>
    )

    // M4 #3: single-row merged top toolbar holds assignment picker, version select, badges, and Outline toggle
    const toolbar = screen.getByTestId('orch-rubric-toolbar')
    expect(within(toolbar).getByRole('combobox', { name: 'Assignment rubric' })).toBeTruthy()
    expect(within(toolbar).getByRole('combobox', { name: 'Rubric version' })).toBeTruthy()
    expect(within(toolbar).getByText('Pending approval')).toBeTruthy()
    expect(within(toolbar).getByRole('button', { name: 'Toggle outline' })).toBeTruthy()

    // M4 #2: searchable Popover + Command filters by ID and title
    fireEvent.click(within(toolbar).getByRole('combobox', { name: 'Assignment rubric' }))
    const searchInput = await screen.findByPlaceholderText(/Search assignment by ID or title/)
    fireEvent.change(searchInput, { target: { value: 'A-2' } })
    expect(screen.getByText('Implement worker loop')).toBeTruthy()
    fireEvent.click(screen.getByText('Implement worker loop'))
    expect(within(screen.getByTestId('orch-rubric-toolbar')).getByText('Implement worker loop')).toBeTruthy()

    // Switch back to A-1 and inspect Outline trash icon button (M4 #4)
    fireEvent.click(within(screen.getByTestId('orch-rubric-toolbar')).getByRole('combobox', { name: 'Assignment rubric' }))
    fireEvent.change(await screen.findByPlaceholderText(/Search assignment by ID or title/), {
      target: { value: 'Design API' }
    })
    fireEvent.click(screen.getByText('Design API schema'))

    fireEvent.click(screen.getByRole('button', { name: 'Toggle outline' }))
    const deleteBtn = screen.getByRole('button', { name: 'Delete Schema validates cleanly' })
    expect(deleteBtn.getAttribute('data-size')).toBe('icon-xs')
    expect(deleteBtn.getAttribute('data-variant')).toBe('ghost-destructive')
    expect(deleteBtn.textContent?.trim()).toBe('')

    // M4 #5: locked root Assignment title cannot be renamed via double-click or F2
    cleanup()
    const nodes: OrchRubricNodes = {
      c1: { id: 'c1', text: 'Check schema', parent: '', order: 0, done: false }
    }
    const changed = vi.fn()
    const { container } = render(
      <TooltipProvider>
        <OrchRubricMindMap data={tree(nodes, 'Locked Assignment Title')} changed={changed} editable />
      </TooltipProvider>
    )
    const rootTopic = screen.getByText('Locked Assignment Title')
    fireEvent.doubleClick(rootTopic)
    expect(container.querySelector('#input-box')).toBeNull()

    const rootMeTpc = rootTopic.closest('me-tpc')!
    fireEvent.pointerDown(rootMeTpc, { button: 0, pointerType: 'mouse' })
    fireEvent.pointerUp(rootMeTpc)
    fireEvent.click(rootMeTpc)
    const map = container.querySelector('.map-container')!
    fireEvent.keyDown(map, { key: 'F2' })
    expect(container.querySelector('#input-box')).toBeNull()
  })

  it('M4 #6 & #7: displays server-saved draft with Saved draft badge and decouples Save, Notify Manager, and Approve payloads', async () => {
    // Seed server-saved rubric.draft
    const rubric = (statePayload.rubrics as Record<string, Record<string, unknown>>)['rubric-A-1']
    rubric.draft = {
      base_version: 2,
      reason: 'Need stricter timeout check',
      markdown_path: 'rubrics/A-1.md',
      nodes: {
        c1: { id: 'c1', text: 'Schema validates cleanly', parent: '', order: 0, done: false },
        c2: { id: 'c2', text: '400 errors include field path and code', parent: '', order: 1, done: false }
      }
    }
    await refreshOrchProjectState('p3')

    render(
      <TooltipProvider>
        <OrchRubricTab projectId="p3" initialAssignmentId="A-1" />
      </TooltipProvider>
    )

    // Saved draft badge shown, distinct from Active and Unsaved edits; reason prefilled
    expect(screen.getByText('Saved draft')).toBeTruthy()
    expect(screen.queryByText('Unsaved edits')).toBeNull()
    expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe(
      'Need stricter timeout check'
    )

    // Edit in outline -> Unsaved edits badge appears, Save calls action: 'save_draft'
    fireEvent.click(screen.getByRole('button', { name: 'Toggle outline' }))
    expect((screen.getByLabelText('Criterion c2') as HTMLTextAreaElement).value).toBe(
      '400 errors include field path and code'
    )
    fireEvent.change(screen.getByLabelText('Criterion c2'), {
      target: { value: '400 errors include field path, code, and hint' }
    })
    expect(screen.getByText('Unsaved edits')).toBeTruthy()

    // 1. Save Draft
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(postedCalls).toHaveLength(1))
    expect(postedCalls[0]).toMatchObject({
      route: 'rubrics',
      body: {
        action: 'save_draft',
        assignment_id: 'A-1',
        base_version: 2,
        reason: 'Need stricter timeout check',
        nodes: expect.objectContaining({
          c2: expect.objectContaining({ text: '400 errors include field path, code, and hint' })
        })
      }
    })

    // 2. Notify Manager
    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'Please refine error codes' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Notify Manager' }))
    await waitFor(() => expect(postedCalls).toHaveLength(2))
    expect(postedCalls[1]).toMatchObject({
      route: 'rubrics',
      body: {
        action: 'notify_manager',
        assignment_id: 'A-1',
        base_version: 2,
        reason: 'Please refine error codes'
      }
    })

    // 3. Approve with saved draft includes nodes & base_version
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(postedCalls).toHaveLength(3))
    expect(postedCalls[2]).toMatchObject({
      route: 'rubrics',
      body: {
        action: 'approve',
        assignment_id: 'A-1',
        version: 2,
        base_version: 2,
        nodes: expect.objectContaining({
          c2: expect.objectContaining({ text: '400 errors include field path and code' })
        })
      }
    })
  })
})
