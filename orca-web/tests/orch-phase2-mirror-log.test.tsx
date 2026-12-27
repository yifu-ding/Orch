import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OrchMirrorTab } from '@/web/orch-ui/phase2/OrchMirrorTab'
import { OrchMessageLogTab } from '@/web/orch-ui/phase2/OrchMessageLogTab'

const hub = vi.hoisted(() => ({
  activeProjectId: 'elsewhere',
  stateSnapshotsByProject: {} as Record<string, unknown>,
  refresh: vi.fn()
}))
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => hub,
  refreshOrchProjectState: hub.refresh
}))

const agents = {
  manager: { id: 'manager', role: 'manager' },
  b: { id: 'b', role: 'worker' },
  a: { id: 'a', role: 'worker' }
}
const candidate = (id: string, status: string) => ({
  worker_id: id, status, model: 'alpha', effort: 'high', branch: 'branch-' + id,
  worktree_rel: 'trees/' + id, changed_files: ['plan.md'], diff_stat: '+12',
  worker_output: 'Output ' + id, critic_output: 'Review ' + id
})
function snapshot(status: string) {
  hub.stateSnapshotsByProject.demo = {
    agents,
    work_board: { items: { task: { id: 'task', title: 'Plan' } } },
    mirror_groups: { round: {
      id: 'round', base_worker: 'a', status, worker_ids: ['a', 'b'],
      winner_id: status === 'selected' ? 'a' : '', selection_reason: 'Best plan',
      candidates: {
        a: candidate('a', status === 'cancelled' ? 'retired' : status),
        b: candidate('b', status === 'armed' ? 'armed' : 'retired')
      }
    } }
  }
}

const request = vi.fn()
const response = (body: unknown) => new Response(JSON.stringify(body))
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
function posted() {
  const call = request.mock.calls.find(([url]) => url.endsWith('/api/command?project=demo'))
  return call && JSON.parse(call[1].body)
}

beforeEach(() => {
  snapshot('cancelled')
  request.mockReset().mockImplementation((url: string) => Promise.resolve(response(
    url.includes('/models?') ? { models: [
      { id: 'offline', available: false }, { id: 'alpha', default_effort: 'high' }, { id: 'beta' }
    ] } : { ok: true }
  )))
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  hub.refresh.mockClear()
})

it('hydrates a missing project without issuing a command', () => {
  render(<OrchMirrorTab projectId="missing" />)
  expect(hub.refresh).toHaveBeenCalledWith('missing')
  expect(request).not.toHaveBeenCalled()
})

it('allows a cancelled base to run again with two to four user-chosen candidates', async () => {
  render(<OrchMirrorTab projectId="demo" initialAssignmentId="task" />)
  click('Configure Mirror')
  await screen.findByLabelText('Model 2')
  expect(request.mock.calls[0][0]).toContain('/api/models?project=demo')
  expect(screen.getByLabelText('Remove candidate 1').matches(':disabled')).toBe(true)
  click('Add candidate')
  click('Add candidate')
  expect(screen.getByLabelText('Add candidate').matches(':disabled')).toBe(true)
  click('Remove candidate 4')
  click('Remove candidate 3')
  fireEvent.click(screen.getByRole('checkbox'))
  expect(posted()).toBeUndefined()
  click('Activate Mirror')
  await waitFor(() => expect(hub.refresh).toHaveBeenCalledWith('demo'))
  expect(posted()).toMatchObject({
    type: 'MirrorActivate', base_worker: 'a', assignment_id: 'task', review_enabled: true,
    candidates: [{ model: 'alpha', effort: 'high' }, { model: 'beta' }]
  })
})

it('blocks busy workers and lets the user cancel an armed round', async () => {
  snapshot('armed')
  render(<OrchMirrorTab projectId="demo" />)
  click('Configure Mirror')
  await screen.findByLabelText('Model 2')
  expect(screen.getByLabelText('Activate Mirror').matches(':disabled')).toBe(true)
  click('Close')
  click('Cancel round')
  await waitFor(() => expect(posted()).toMatchObject({ type: 'MirrorCancel', mirror_id: 'round' }))
})

it('opens isolated evidence and only deletes a retired loser after confirmation', async () => {
  snapshot('selected')
  const file = vi.fn()
  const chat = vi.fn()
  render(<OrchMirrorTab projectId="demo" onOpenFile={file} onOpenAgentChat={chat} />)
  for (const value of ['Best plan', 'Output a', 'Review b', 'branch-b', 'Winner · a']) {
    screen.getByText(value)
  }
  expect(screen.getAllByText('+12')).toHaveLength(2)
  screen.getByText(/preserved until you delete/)
  click('Preview plan.md in b')
  click('Open Talk for a')
  expect(file).toHaveBeenCalledWith('trees/b/plan.md')
  expect(chat).toHaveBeenCalledWith('a')
  expect(screen.queryByLabelText('Delete retired candidate a')).toBeNull()
  click('Delete retired candidate b')
  screen.getByText('Delete retired candidate?')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(posted()).toBeUndefined()
  click('Delete retired candidate b')
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(posted()).toMatchObject({
    type: 'MirrorDeleteCandidate', mirror_id: 'round', worker_id: 'b'
  }))
})

it('pages without duplicates, opens either chat and resets the cursor on search', async () => {
  const chat = vi.fn()
  const message = (seq: number) => ({ seq, sender: 'manager', recipient: 'a',
    body: 'Message ' + seq, created: 500, status: 'delivered' })
  request.mockResolvedValueOnce(response({ messages: [message(6)], more: true }))
    .mockResolvedValueOnce(response({ messages: [message(6), message(5)], more: false }))
    .mockResolvedValueOnce(response({ messages: [], more: false }))
  render(<OrchMessageLogTab projectId="demo" initialAgentFilter="a" onOpenAgentChat={chat} />)
  await screen.findByText('Message 6')
  expect(request.mock.calls[0][0]).toContain('/api/messages?project=demo&agent=a&q=&limit=50')
  click('Talk to manager')
  click('Talk to a')
  expect(chat.mock.calls).toEqual([['manager'], ['a']])
  click('Load older messages')
  await screen.findByText('Message 5')
  expect(request.mock.calls[1][0]).toContain('before=6')
  expect(screen.getAllByText('Message 6')).toHaveLength(1)
  fireEvent.change(screen.getByLabelText('Search messages'), { target: { value: 'x & y' } })
  await screen.findByText('No matching messages')
  expect(request.mock.calls[2][0]).toContain('q=x+%26+y')
  expect(request.mock.calls[2][0]).not.toContain('before=')
})

it('changes the agent filter and ignores an old response from a previous project', async () => {
  const pending = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(response({ messages: [], more: false }))
    .mockResolvedValueOnce(response({ messages: [], more: false }))
  const view = render(<OrchMessageLogTab projectId="other" />)
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  view.rerender(<OrchMessageLogTab projectId="demo" />)
  await screen.findByText('No matching messages')
  expect(request.mock.calls[0][1].signal.aborted).toBe(true)
  pending.resolve(response({ messages: [{ seq: 1, body: 'Stale' }], more: false }))
  fireEvent.click(screen.getByRole('button', { name: 'Filter agents' }))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'b' }))
  await waitFor(() => {
    expect(request.mock.calls[2]?.[0]).toContain('project=demo&agent=b')
    expect(request.mock.calls[2]?.[0]).toContain('agents=b')
  })
  expect(screen.queryByText('Stale')).toBeNull()
})
