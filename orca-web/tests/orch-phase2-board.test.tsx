import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dependencies,
  moveStage,
  stages,
  type Assignment
} from '@/web/orch-ui/phase2/assignment-dag'
import { OrchAssignmentBoardTab } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { refreshOrchProjectState } from '@/web/orch-bridge/orch-hub-store'

describe('assignment graph', () => {
  it('projects implicit lanes and preserves explicit roots and joins', () => {
    const after = dependencies([
      { id: 'a' },
      { id: 'b', status: 'current' },
      { id: 'c', status: 'current' },
      { id: 'gone', status: 'dropped' },
      { id: 'd', kind: 'parallel' },
      { id: 'e', flow_after: null },
      { id: 'x', flow_after: [] },
      { id: 'join', flow_after: ['e', 'x'] }
    ])
    expect(after).toEqual({
      a: [], b: ['a'], c: ['a'], d: ['a'], e: ['b', 'c', 'd'], x: [], join: ['e', 'x']
    })
    expect(stages(['join', 'e', 'd', 'c', 'x', 'a', 'b'], after)).toEqual([
      ['x', 'a'], ['d', 'c', 'b'], ['e'], ['join']
    ])
  })

  it('splices only the source and target branches and preserves peer slots', () => {
    const after = { a: [], b: ['a'], c: ['b'], x: [], y: ['x'], z: ['y'] }
    const ids = Object.keys(after)
    const expected = { ...after, c: ['a'], b: ['c'] }
    expect(moveStage(ids, after, 'c', 'a', 'after').after).toEqual(expected)
    expect(moveStage(ids, after, 'c', 'b', 'before').after).toEqual(expected)
    expect(moveStage(ids, after, 'c', 'x', 'parallel').after).toEqual({
      ...after, c: [], y: ['x', 'c']
    })
    expect(moveStage(ids, after, 'a', 'x', 'parallel')).toEqual({
      ids: ['x', 'b', 'c', 'a', 'y', 'z'], after
    })
    expect(stages(ids, after)).toEqual([['a', 'x'], ['b', 'y'], ['c', 'z']])
  })

  it('bypasses a moved parent without duplicating the remaining path to a join', () => {
    const after = { a: [], b: ['a'], c: ['a'], d: ['b', 'c'] }
    expect(moveStage(Object.keys(after), after, 'b', 'd', 'after').after).toEqual({
      a: [], b: ['d'], c: ['a'], d: ['c']
    })
    expect(after.d).toEqual(['b', 'c'])
  })

  it('rejects invalid flows and missing targets', () => {
    expect(() => stages(['a'], { a: ['gone'] })).toThrow(/Missing dependency/)
    expect(() => stages(['a', 'b'], { a: ['b'], b: ['a'] })).toThrow(/Circular/)
    expect(() => moveStage(['a'], { a: [] }, 'a', 'gone', 'after')).toThrow(/removed/)
  })
})

function sample(): Record<string, Assignment> {
  return {
    b: { id: 'b', title: 'Publish', order: 2 },
    gone: { id: 'gone', title: 'Archived', status: 'dropped', order: 1 },
    a: {
      id: 'a', title: 'Draft', description: 'Outline', order: 0, status: 'current',
      assignees: ['worker-2'], artifacts: ['notes/plan.md']
    }
  }
}

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const wire = (edge: string) => document.querySelector(`path[data-edge="${edge}"]`)

describe('OrchAssignmentBoardTab', () => {
  let revision: string
  let items: Record<string, Assignment>
  let project: string
  let index = 0
  const post = vi.fn<() => Promise<Response>>()
  const http = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'POST') return post()
    if (url.split('?')[0] !== '/proxy/test/api/state') throw new Error('Unexpected GET ' + url)
    return Response.json({ work_board: { items, flow_revision: revision } })
  })

  beforeEach(() => {
    project = 'board-' + ++index
    revision = 'r1'
    items = sample()
    post.mockReset().mockImplementation(async () => Response.json({ ok: true }))
    http.mockClear()
    vi.stubGlobal('fetch', http)
    window.history.replaceState(null, '', '/proxy/test/index.html')
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  async function openBoard() {
    const view = render(<OrchAssignmentBoardTab projectId={project} />)
    await screen.findByText('Draft')
    return view
  }

  function editDraft() {
    const card = within(screen.getByRole('group', { name: 'a · Draft' }))
    fireEvent.click(card.getByRole('button', { name: 'Details' }))
    const details = within(screen.getByRole('dialog', { name: 'Draft' }))
    details.getByText('Outline')
    fireEvent.click(details.getByRole('button', { name: 'Edit' }))
  }

  function expectPost(body: object) {
    expect(post).toHaveBeenCalledTimes(1)
    expect(http).toHaveBeenCalledWith('/proxy/test/api/assignments?project=' + project, expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'X-Orch-Project': project }),
      body: expect.any(String)
    }))
    const [, init] = http.mock.calls.find(([, options]) => options.method === 'POST')!
    expect(JSON.parse(String(init.body))).toEqual(body)
  }

  it('hydrates the active project, draws live edges and routes shortcuts without card document previews', async () => {
    const actions = {
      onOpenRubric: vi.fn(), onOpenMirror: vi.fn(), onOpenFile: vi.fn(), onOpenAgentChat: vi.fn()
    }
    render(<OrchAssignmentBoardTab {...actions} />)
    await screen.findByText('Draft')
    expect(http.mock.calls[0][0]).toBe('/proxy/test/api/state')
    expect(screen.queryByText('Archived')).toBeNull()
    expect(wire('a→b')).toBeTruthy()
    click('Open rubric for a')
    click('Mirror assignment a')
    expect(screen.queryByRole('button', { name: 'Open notes/plan.md' })).toBeNull()
    click('Open chat with worker-2')
    expect(actions.onOpenRubric).toHaveBeenCalledWith('a')
    expect(actions.onOpenMirror).toHaveBeenCalledWith({ assignmentId: 'a' })
    expect(actions.onOpenFile).not.toHaveBeenCalled()
    expect(actions.onOpenAgentChat).toHaveBeenCalledWith('worker-2')
    expect(post).not.toHaveBeenCalled()
  })

  it('uses the touch controls, rolls back on 409 and refreshes without retrying', async () => {
    await openBoard()
    post.mockImplementationOnce(async () => {
      revision = 'r2'
      items.b.title = 'Updated'
      return Response.json({ error: 'Conflict' }, { status: 409 })
    })
    click('Move a')
    click('Move a after b')
    expect(wire('b→a')).toBeTruthy()
    expect((await screen.findByRole('alert')).textContent).toMatch(/Board changed/)
    expectPost({ action: 'move', id: 'a', target_id: 'b', mode: 'after', flow_revision: 'r1' })
    expect(screen.getByText('Updated')).toBeTruthy()
    expect(wire('a→b')).toBeTruthy()
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('detects an intervening state update before posting a touch move', async () => {
    await openBoard()
    click('Move b')
    revision = 'r2'
    await act(async () => { await refreshOrchProjectState(project) })
    click('Move b parallel a')
    await screen.findByText(/Board changed/)
    expect(post).not.toHaveBeenCalled()
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('clears the move on project switch even if the two revisions match', async () => {
    const view = await openBoard()
    click('Move b')
    view.rerender(<OrchAssignmentBoardTab projectId="another" />)
    await screen.findByText('Draft')
    expect(screen.queryByText('Cancel move')).toBeNull()
    expect(post).not.toHaveBeenCalled()
  })

  it.each([[10, 'before'], [150, 'parallel'], [290, 'after']] as const)(
    'drops at x=%s as %s',
    async (clientX, mode) => {
      await openBoard()
      const from = screen.getByRole('group', { name: 'b · Publish' })
      const to = screen.getByRole('group', { name: 'a · Draft' })
      vi.spyOn(to, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 236))
      const dataTransfer = new DataTransfer()
      fireEvent.dragStart(from, { dataTransfer })
      fireEvent.dragOver(to, { dataTransfer })
      // happy-dom lacks DragEvent. Use a bubbling mouse event to retain clientX.
      fireEvent(to, new MouseEvent('drop', { clientX, bubbles: true, cancelable: true }))
      fireEvent.dragEnd(from, { dataTransfer })
      await waitFor(() => expect(http).toHaveBeenCalledTimes(3))
      expectPost({ action: 'move', id: 'b', target_id: 'a', mode, flow_revision: 'r1' })
    }
  )

  it('creates from the empty state and rejects blank titles', async () => {
    items = {}
    render(<OrchAssignmentBoardTab projectId={project} />)
    await screen.findByText('No assignments on the board')
    click('New assignment')
    const title = screen.getByLabelText('Assignment title')
    fireEvent.change(title, { target: { value: '  ' } })
    expect(button('Save assignment').hasAttribute('disabled')).toBe(true)
    fireEvent.change(title, { target: { value: 'New task' } })
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Check output' } })
    items.a = { id: 'a', title: 'New task', order: 0 }
    click('Save assignment')
    await screen.findByText('New task')
    expectPost({ action: 'upsert', title: 'New task', description: 'Check output', flow_revision: 'r1' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('preserves an edit on conflict and waits for a second save with the new revision', async () => {
    await openBoard()
    editDraft()
    fireEvent.change(screen.getByLabelText('Assignment title'), { target: { value: 'My draft' } })
    post.mockImplementationOnce(async () => {
      revision = 'r2'
      items.a.title = 'Remote draft'
      return Response.json({ error: 'Stale' }, { status: 409 })
    })
    click('Save assignment')
    expect((await screen.findByRole('alert')).textContent).toContain('Remote draft')
    expect(screen.getByDisplayValue('My draft')).toBeTruthy()
    expect(post).toHaveBeenCalledTimes(1)
    http.mockClear()
    post.mockClear()
    items.a.title = 'My draft'
    click('Save assignment')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save assignment' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'My draft' })).toBeTruthy()
    expectPost({ action: 'upsert', id: 'a', title: 'My draft', description: 'Outline', flow_revision: 'r2' })
  })

  it('edits only title and description in place and returns to Detail view on Cancel', async () => {
    await openBoard()
    post.mockImplementationOnce(async () => Response.json({ error: 'Invalid title' }, { status: 400 }))
    editDraft()
    expect(screen.getByDisplayValue('Outline')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Assignment title'), { target: { value: 'Revise' } })
    click('Save assignment')
    await screen.findByText('Invalid title')
    expect(screen.getByDisplayValue('Revise')).toBeTruthy()
    expectPost({ action: 'upsert', id: 'a', title: 'Revise', description: 'Outline', flow_revision: 'r1' })
    click('Cancel')
    const detailDialog = within(screen.getByRole('dialog', { name: 'Draft' }))
    expect(detailDialog.getByText('Outline')).toBeTruthy()
    expect(detailDialog.getByRole('button', { name: 'Edit' })).toBeTruthy()
    expect(detailDialog.queryByRole('button', { name: 'Save assignment' })).toBeNull()
  })
})
