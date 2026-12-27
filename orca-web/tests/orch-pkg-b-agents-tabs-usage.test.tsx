import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import { OrchAgentControls, OrchSwitchModelDialog } from '@/web/orch-ui/OrchAgentControls'
import { buildRosterFromStateSnapshot, groupAndSortOrchRoster, waitingForJob } from '@/web/orch-bridge/orch-roster'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { useAppStore } from '@/store'
import { TooltipProvider } from '@/components/ui/tooltip'
import { OrchTeamStatusModal } from '@/web/orch-ui/OrchTeamStatusModal'
import { openOrchAgentChatTab } from '@/web/orch-ui/orch-tab-actions'
import { clearOrchModelsCacheForTests } from '@/web/orch-bridge/orch-skills-accounts-api'
import { createOrchRateLimitsApi, readOrchUsage } from '@/web/orch-bridge/orch-rate-limits-api'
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
vi.mock('@/web/orch-ui/orch-tab-actions', () => ({
  getFocusedOrchAgentId: () => null, getFocusedOrchCenterViewKind: () => null,
  openOrchAgentChatTab: vi.fn(), openOrchCenterViewTab: vi.fn()
}))

const roster = buildRosterFromStateSnapshot({
  agents: {
    manager: { role: 'manager', status: 'idle', choice: { backend: 'claude', model_id: 'a' }, backups: ['b'] },
    worker: { role: 'worker', tier: 'fast', choice: { model_id: 'a', model: 'raw', backend: 'codex', effort: 'low' },
      assignment: { line: 'Review changes' }, tools: ['read'], choices: [{ model_id: 'a' }, { model_id: 'b' }], queued_model: { model_id: 'c' } }
  },
  turns: { worker: { reply: { split_summary: { phrase: 'Reviewing' } } } },
  open_jobs: { 'worker/1': { agent: 'worker' }, 'worker/2': { agent: 'worker', ended: 1 } },
  gates: { q: { kind: 'question', agent: 'worker' } }
})
const project = { id: 'p', name: 'Test project', has_orch_run: true, roster }
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    activeProjectId: 'p', stateSnapshotsByProject: { p: {} },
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
  if (url.includes('/models')) return Response.json(models)
  if (url.includes('hub/accounts')) return Response.json(accounts)
  throw new Error(url)
})
const initialStore = useAppStore.getState()
beforeEach(() => {
  posts.length = 0
  vi.clearAllMocks()
  clearOrchModelsCacheForTests()
  window.history.replaceState(null, '', '/proxy/test/index.html')
  setActiveOrchProjectId('p', false)
  vi.stubGlobal('fetch', http)
})
afterEach(() => {
  cleanup()
  useAppStore.setState(initialStore)
  vi.restoreAllMocks()
  setActiveOrchProjectId(null, false)
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const radio = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))
const submitAdd = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add Agent' }))
const menu = (name: string) => screen.getByRole('menuitem', { name })
async function team() {
  render(<TooltipProvider><OrchTeamRosterSection /><OrchTeamStatusModal /></TooltipProvider>)
  await screen.findByRole('button', { name: 'Auxiliary Naming Model flash' })
}

function settings(id: string) {
  fireEvent.contextMenu(screen.getByTestId('orch-roster-agent-' + id))
  fireEvent.click(menu('Agent Settings'))
}

it('projects dashboard jobs, queued choice, open gates and latest activity', () => {
  expect(roster[1]).toMatchObject({ waiting_for_job: true, open_job_ids: ['worker/1'], backups: ['b'],
    model: 'a', queued_model: 'c', summary_phrase: 'Reviewing', active_tool: 'read', pending_question: true })
  expect(waitingForJob({ ...roster[1]!, job_id: '', status: 'idle' })).toBe(false)
  expect(waitingForJob({ ...roster[0]!, status: 'waiting_job' })).toBe(true)
})

it('opens the live team modal from the roster and routes the assigned worker to chat', async () => {
  await team()
  const pill = screen.getByTestId('orch-agent-status-worker')
  expect(pill.textContent).toContain('Switching')
  expect(pill.className).toContain('amber')
  expect(pill.title).toMatch(/Switching.*c/)
  click('Team Status')
  const dialog = await screen.findByRole('dialog', { name: 'Team Status' })
  const row = within(dialog).getByRole('button', { name: /Review changes/ })
  expect(row.textContent).toContain('Reviewing')
  expect(row.textContent).toContain('worker/1')
  expect(row.textContent).not.toContain('raw')
  fireEvent.click(row)
  expect(openOrchAgentChatTab).toHaveBeenCalledWith(project, expect.objectContaining({ id: 'worker' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('adds a worker with tier and catalog model', async () => {
  await team()
  click('Add Agent')
  radio('Fast')
  fireEvent.click(within(screen.getByTestId('orch-add-agent-worker-model')).getByRole('button'))
  fireEvent.click(await screen.findByRole('option', { name: /^model-b\b/ }))
  await screen.findByRole('button', { name: 'Use default model' })
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Add Agent' })).getByRole('button', { name: 'Add Agent' }))
  expect(posts[0]).toMatchObject({ type: 'WorkerAdd', role: 'worker', tier: 'fast', model_id: 'b', effort: 'low' })
})

it('pairs a critic only to the selected unpaired worker', async () => {
  await team()
  click('Add Agent')
  radio('Critic')
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add Agent' }).hasAttribute('disabled')).toBe(true)
  radio('worker')
  submitAdd()
  expect(posts[0]).toMatchObject({ type: 'CriticAdd', agent: 'worker' })
})

it('offers card controls by right-click and requires confirmation to delete', async () => {
  await team()
  fireEvent.contextMenu(screen.getByTestId('orch-roster-agent-worker'))
  expect(menu('Switch Model & Backups')).toBeTruthy()
  expect(menu('Set Tier · Deep')).toBeTruthy()
  fireEvent.click(menu('Delete'))
  expect(posts).toEqual([])
  click('Confirm delete')
  expect(posts[0]).toMatchObject({ type: 'WorkerDelete', agent: 'worker', jobs: 'finish' })
})

it('compacts only the selected worker from its card menu', async () => {
  await team()
  fireEvent.contextMenu(screen.getByTestId('orch-roster-agent-worker'))
  fireEvent.click(menu('Compact Session'))
  expect(posts[0]).toMatchObject({ type: 'CompactWorker', agent: 'worker' })
})

it('sets Deep inline on the worker Tier row in Agent Settings', async () => {
  await team()
  settings('worker')
  const tier = within(screen.getByRole('dialog')).getByLabelText('Tier')
  fireEvent.click(within(tier).getByRole('radio', { name: 'Deep' }))
  expect(posts[0]).toMatchObject({ type: 'SetWorkerTier', agent: 'worker', tier: 'deep' })
})

it('cancels the active worker job from Agent Settings', async () => {
  await team()
  settings('worker')
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Active & Recent Jobs')).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel Job' }))
  expect(posts[0]).toMatchObject({ type: 'StopJobCommand', job_id: 'worker/1' })
})

it('starts just the stopped agent using the card menu', () => {
  render(<OrchAgentControls member={{ ...roster[1]!, stopped_by_user: true }} projectId="p">
    Worker
  </OrchAgentControls>)
  fireEvent.contextMenu(screen.getByText('Worker'))
  fireEvent.click(menu('Start Agent'))
  expect(posts[0]).toMatchObject({ type: 'StartAgents', agents: ['worker'] })
})

it('waits for explicit reset confirmation on the manager', async () => {
  await team()
  fireEvent.contextMenu(screen.getByTestId('orch-roster-agent-manager'))
  fireEvent.click(menu('Reset Session'))
  expect(posts).toEqual([])
  click('Confirm reset')
  expect(posts[0]).toMatchObject({ type: 'ResetSession', agent: 'manager' })
})

it('edits the coupled backup order and confirms a busy switch without staging a message', async () => {
  await team()
  fireEvent.contextMenu(screen.getByTestId('orch-roster-agent-worker'))
  fireEvent.click(menu('Switch Model & Backups'))
  await screen.findByText('Queued — applies after current turn finishes')
  const primaryTrigger = await waitFor(() =>
    within(screen.getByTestId('orch-switch-primary-model')).getByRole('button')
  )
  fireEvent.click(primaryTrigger)
  fireEvent.click(await screen.findByRole('option', { name: /^model-b\b/ }))
  await waitFor(() =>
    expect(within(screen.getByTestId('orch-switch-primary-model')).getByRole('button').textContent).toContain('model-b')
  )
  fireEvent.keyDown(screen.getAllByRole('slider')[0]!, { key: 'End' })
  click('+ Add backup')
  fireEvent.click(await screen.findByRole('option', { name: /^model-d\b/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Move d up' }))
  click('Remove a')
  expect(posts).toHaveLength(0)
  click('Confirm switch')
  expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'worker', model: 'b', effort: 'high', backups: ['d', 'c'] })
})

it('opens the same picker from the owning chat and switches an idle manager immediately', async () => {
  render(<TooltipProvider><NativeChatViewTabContext value={{ tabId: 'manager', worktreeId: 'p', conversation: 'local:orch:p:manager' }}>
    <NativeChatSessionOptionPickers surface={null} snapshot={[]} isWorking={false} />
  </NativeChatViewTabContext></TooltipProvider>)
  const pill = document.querySelector('[data-agent-icon="claude"]')?.closest('button')
  expect(pill).toBeTruthy()
  expect(pill!.querySelector('[data-agent-icon="claude"]')).toBeTruthy()
  fireEvent.click(pill!)
  await screen.findByText('Applies immediately (agent is idle)')
  click('Backup Models')
  await screen.findByText('Switch Model & Backups')
  await waitFor(() => expect(button('Confirm switch').hasAttribute('disabled')).toBe(false))
  click('Remove b')
  click('Confirm switch')
  expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'manager', model: 'a', backups: [] })
})

it('preserves the switch dialog when the command fails', async () => {
  const onClose = vi.fn()
  render(<TooltipProvider><OrchSwitchModelDialog member={roster[0]!} projectId="p" onClose={onClose} /></TooltipProvider>)
  await waitFor(() => expect(button('Confirm switch').hasAttribute('disabled')).toBe(false))
  http.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 400 }))
  click('Confirm switch')
  await screen.findByRole('alert')
  expect(onClose).not.toHaveBeenCalled()
})

it('persists the naming picker in Support without any support agents', async () => {
  await team()
  fireEvent.click(screen.getByText('Auxiliary Naming Model'))
  const namingTrigger = await waitFor(() =>
    within(screen.getByTestId('orch-naming-model-picker')).getByRole('button')
  )
  fireEvent.click(namingTrigger)
  fireEvent.click(await screen.findByRole('option', { name: /^model-b\b/ }))
  await waitFor(() =>
    expect(within(screen.getByTestId('orch-naming-model-picker')).getByRole('button').textContent).toContain('model-b')
  )
  click('Save naming model')
  await screen.findByRole('button', { name: 'Auxiliary Naming Model model-b' })
  expect(posts[0]).toEqual({ action: 'set_naming_model', naming_model: { backend: 'codex', model: 'model-b', effort: 'low' } })
})

it.each([['Close Saved', 'saved'], ['Close Agent Tabs', 'worker']])('limits %s to eligible tabs in this group', (action, id) => {
  useAppStore.setState(store as unknown as Pick<typeof initialStore, keyof typeof store>)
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

it('renders the native usage meter and preserves account and Qwen data in the bridge', async () => {
  const rateLimits = await readOrchUsage()
  expect(rateLimits.orchProviders).toEqual(expect.arrayContaining([
    expect.objectContaining({ backend: 'qwen', session: expect.objectContaining({ usedPercent: 14 }) }),
    expect.objectContaining({ backend: 'codex', account: 'Lab', planType: 'Plus' })
  ]))
  // happy-dom has no layout. Give the native usage row enough space to avoid its overflow chip.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, this.hasAttribute('data-usage-area') ? 800 : 60, 24)
  })
  useAppStore.setState({
    rateLimits, statusBarItems: ['codex'], statusBarVisible: true, usagePercentageDisplay: 'used',
    detectedAgentIds: [], ensureDetectedAgents: vi.fn()
  })
  render(<TooltipProvider><OrchSubscriptionUsage /></TooltipProvider>)
  await waitFor(() => expect(button('Usage').textContent).toContain('37%'))
})
