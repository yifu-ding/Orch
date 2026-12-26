import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import { OrchAgentControls, OrchSwitchModelDialog } from '@/web/orch-ui/OrchAgentControls'
import { buildRosterFromStateSnapshot, groupAndSortOrchRoster, waitingForJob } from '@/web/orch-bridge/orch-roster'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { createOrchRateLimitsApi } from '@/web/orch-bridge/orch-rate-limits-api'
import { OrchSubscriptionUsage } from '@/components/status-bar/OrchSubscriptionUsage'
import { OrchCloseTabItems } from '@/components/tab-bar/pane-actions/OrchCloseTabItems'
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { NativeChatSessionOptionPickers } from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import { NativeChatViewTabContext } from '@/components/native-chat/pane/ownership/native-chat-view-memory'

const tab = (id: string, contentType: string, groupId = 'main') =>
  ({ id, contentType, entityId: contentType === 'agent-session' ? 'orch:p:' + id : id, groupId })
const close = vi.fn()
const store = {
  unifiedTabsByWorktree: {
    p: [tab('saved', 'editor'), tab('dirty', 'editor'), tab('term', 'terminal'),
      tab('worker', 'agent-session'), tab('other', 'agent-session', 'split'),
      { ...tab('manager', 'agent-session'), isPinned: true }],
    q: [tab('outside', 'agent-session')]
  },
  openFiles: [{ id: 'saved', isDirty: false }, { id: 'dirty', isDirty: true }],
  closeUnifiedTab: close
}
vi.mock('@/store', () => ({
  useAppStore: Object.assign((selector: (value: unknown) => unknown) => selector(store), { getState: () => store })
}))
vi.mock('@/web/orch-ui/orch-tab-actions', () => ({
  getFocusedOrchAgentId: () => null, getFocusedOrchCenterViewKind: () => null,
  openOrchAgentChatTab: vi.fn(), openOrchCenterViewTab: vi.fn()
}))

const roster = buildRosterFromStateSnapshot({
  agents: {
    manager: { role: 'manager', status: 'idle', choice: { backend: 'claude', model_id: 'a' }, backups: ['b'] },
    worker: { role: 'worker', tier: 'fast', choice: { model_id: 'a', model: 'raw', backend: 'codex', effort: 'low' },
      tools: ['read'], choices: [{ model_id: 'a' }, { model_id: 'b' }], queued_model: { model_id: 'c' } }
  },
  turns: { worker: { reply: { split_summary: { phrase: 'Reviewing' } } } },
  open_jobs: { 'worker/1': { agent: 'worker' }, 'worker/2': { agent: 'worker', ended: 1 } },
  gates: { q: { kind: 'question', agent: 'worker' } }
})
const project = { id: 'p', has_orch_run: true, roster }
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    activeProject: project, projects: [project], groupedRoster: groupAndSortOrchRoster(roster)
  }),
  refreshOrchProjectState: vi.fn()
}))

const accounts = {
  providers: [
    { backend: 'codex', label: 'Codex', logged_in: true, accounts: [{ label: 'Lab', active: true }] },
    { backend: 'agy', label: 'AGY', logged_in: true },
    { backend: 'qwen', label: 'Qwen', logged_in: true }
  ],
  usage: {
    codex: { plan: 'Plus', session: { used_percent: 37 }, weekly: { used_percent: 0 } },
    agy: { tier: 'Pro' }, qwen: { session: { used_percent: 14 } }
  },
  naming_model: { backend: 'qwen', model: 'flash', effort: '' }
}
const models = {
  models: ['a', 'b', 'c', 'd'].map((id) => ({
    id, backend: 'codex', model: 'model-' + id, efforts: ['low', 'high'], default_effort: 'low'
  })),
  backup_preview: { b: ['a', 'c'] }
}
const posts: Record<string, unknown>[] = []
const http = vi.fn(async (url: string, init: RequestInit) => {
  expect(url).toContain('/proxy/test/api/')
  expect((init.headers as Record<string, string>)['X-Orch-Project']).toBe('p')
  if (init.method === 'POST') {
    const body = JSON.parse(String(init.body))
    posts.push(body)
    return Response.json({ ok: true, naming_model: body.naming_model })
  }
  if (url.includes('team-status')) return Response.json({ text: '# Live team' })
  if (url.includes('/models')) return Response.json(models)
  if (url.includes('hub/accounts')) return Response.json(accounts)
  throw new Error(url)
})
beforeEach(() => {
  posts.length = 0
  vi.clearAllMocks()
  window.history.replaceState(null, '', '/proxy/test/index.html')
  setActiveOrchProjectId('p', false)
  vi.stubGlobal('fetch', http)
})
afterEach(() => {
  cleanup()
  setActiveOrchProjectId(null, false)
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const pick = (name: string, value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } })
const menu = (name: string) => screen.getByRole('menuitem', { name })
async function team() {
  render(<OrchTeamRosterSection />)
  await screen.findByText('qwen/flash')
}

it('projects dashboard jobs, queued choice, open gates and latest activity', () => {
  expect(roster[1]).toMatchObject({ waiting_for_job: true, open_job_ids: ['worker/1'], backups: ['b'],
    model: 'a', queued_model: 'c', summary_phrase: 'Reviewing', active_tool: 'read', pending_question: true })
  expect(waitingForJob({ ...roster[1]!, job_id: '', status: 'idle' })).toBe(false)
  expect(waitingForJob({ ...roster[0]!, status: 'waiting_job' })).toBe(true)
})

it('shows the orange wake-up hint and live roster alongside status.md', async () => {
  await team()
  const pill = screen.getByText('Waiting · Job')
  expect(pill.className).toContain('orange')
  expect(pill.title).toMatch(/worker\/1.*wakes automatically/)
  click('Team Status')
  await screen.findByText('# Live team')
  expect(screen.getByRole('dialog').textContent).toContain('Reviewing')
})

it('adds a worker with tier and catalog model', async () => {
  await team()
  click('+ Add Agent')
  await screen.findByText('codex · model-b')
  pick('Tier', 'fast')
  pick('Model', 'b')
  click('Add Agent')
  expect(posts[0]).toMatchObject({ type: 'WorkerAdd', role: 'worker', tier: 'fast', model_id: 'b', effort: 'low' })
})

it('pairs a critic only to the selected unpaired worker', async () => {
  await team()
  click('+ Add Agent')
  pick('Role', 'critic')
  pick('Unpaired worker', 'worker')
  click('Add Agent')
  expect(posts[0]).toMatchObject({ type: 'CriticAdd', agent: 'worker' })
})

it('offers card controls by right-click and requires confirmation to close', async () => {
  await team()
  fireEvent.contextMenu(screen.getByTestId('orch-roster-agent-worker'))
  expect(menu('Switch Model & Backups')).toBeTruthy()
  expect(menu('Set Tier · Deep')).toBeTruthy()
  fireEvent.click(menu('Close Worker'))
  expect(posts).toEqual([])
  click('Confirm close')
  expect(posts[0]).toMatchObject({ type: 'WorkerClose', agent: 'worker', jobs: 'finish' })
})

it.each([
  ['Compact Session', { type: 'CompactWorker', agent: 'worker' }],
  ['Set Tier · Deep', { type: 'SetWorkerTier', agent: 'worker', tier: 'deep' }],
  ['Stop Agent', { type: 'StopAgents', agents: ['worker'] }]
] as const)('opens Info and targets only one worker for %s', async (label, payload) => {
  await team()
  click('Info for worker')
  expect(screen.getByText('Open jobs')).toBeTruthy()
  click(label)
  expect(posts[0]).toMatchObject(payload)
})

it('starts just the stopped agent using the hover popover', () => {
  render(<OrchAgentControls member={{ ...roster[1]!, stopped_by_user: true }} projectId="p">
    Worker
  </OrchAgentControls>)
  fireEvent.mouseEnter(button('Info for worker'))
  click('Start Agent')
  expect(posts[0]).toMatchObject({ type: 'StartAgents', agents: ['worker'] })
})

it('waits for explicit reset confirmation on the manager', async () => {
  await team()
  click('Info for manager')
  click('Reset Session')
  expect(posts).toEqual([])
  click('Confirm reset')
  expect(posts[0]).toMatchObject({ type: 'ResetSession', agent: 'manager' })
})

it('edits the coupled backup order and confirms a busy switch without staging a message', async () => {
  await team()
  click('Info for worker')
  click('Switch Model & Backups')
  await screen.findByText('Queued after current turn')
  await screen.findByText('codex · model-b')
  pick('Model', 'b')
  pick('Effort', 'high')
  pick('Add backup', 'd')
  click('Move d up')
  click('Remove a')
  expect(posts).toHaveLength(0)
  click('Confirm switch')
  expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'worker', model: 'b', effort: 'high', backups: ['d', 'c'] })
})

it('opens the same picker from the owning chat and switches an idle manager immediately', async () => {
  render(<NativeChatViewTabContext value={{ tabId: 'manager', worktreeId: 'p', conversation: 'local:orch:p:manager' }}>
    <NativeChatSessionOptionPickers surface={null} snapshot={[]} isWorking={false} />
  </NativeChatViewTabContext>)
  click('Switch Model & Backups')
  await screen.findByText('Immediate')
  await screen.findByText('codex · model-b')
  click('Remove b')
  click('Confirm switch')
  expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'manager', model: 'a', backups: [] })
})

it('preserves the switch dialog when the command fails', async () => {
  const onClose = vi.fn()
  render(<OrchSwitchModelDialog member={roster[0]!} projectId="p" onClose={onClose} />)
  await screen.findByText('codex · model-b')
  http.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 400 }))
  click('Confirm switch')
  await screen.findByRole('alert')
  expect(onClose).not.toHaveBeenCalled()
})

it('persists the naming picker in Support without any support agents', async () => {
  await team()
  fireEvent.click(screen.getByText('Auxiliary Naming Model'))
  await screen.findByText('codex · model-b')
  pick('Model', 'b')
  click('Save naming model')
  await screen.findByText('codex/model-b · low')
  expect(posts[0]).toEqual({ action: 'set_naming_model', naming_model: { backend: 'codex', model: 'model-b', effort: 'low' } })
})

it.each([['Close Saved', 'saved'], ['Close Agent Tabs', 'worker']])('limits %s to eligible tabs in this group', (action, id) => {
  render(<ContextMenu><ContextMenuTrigger>Tabs</ContextMenuTrigger>
    <ContextMenuContent><OrchCloseTabItems anchorId="worker" /></ContextMenuContent>
  </ContextMenu>)
  fireEvent.contextMenu(screen.getByText('Tabs'))
  expect(screen.getByText('Closing tabs never stops or closes running agents')).toBeTruthy()
  fireEvent.click(menu(action))
  expect(close).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ preserveAgentSession: true }))
  expect(posts).toEqual([])
})

it('maps native quota windows, coalesces refresh and stops publishing on unsubscribe', async () => {
  const api = createOrchRateLimitsApi()
  const update = vi.fn()
  const unsubscribe = api.onUpdate(update)
  const result = await api.get()
  expect(result.codex).toMatchObject({ planType: 'Plus', session: { usedPercent: 37 }, weekly: { usedPercent: 0 } })
  expect(result.antigravity?.planType).toBe('Pro')
  expect(http).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledWith(result)
  unsubscribe()
  update.mockClear()
  await api.refresh()
  expect(update).not.toHaveBeenCalled()
})

it('shows active CLI usage in the footer and keeps Qwen in the popover', async () => {
  render(<OrchSubscriptionUsage backend="codex" />)
  await waitFor(() => expect(button('Provider & Subscription Usage').textContent).toContain('Codex · Plus · 37% used'))
  click('Provider & Subscription Usage')
  expect(screen.getByText('Qwen')).toBeTruthy()
  expect(screen.getByText('14% used')).toBeTruthy()
  expect(screen.getByText('Lab')).toBeTruthy()
})
