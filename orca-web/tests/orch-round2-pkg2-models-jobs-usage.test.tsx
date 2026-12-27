import { StatusBarSurface } from '@/components/status-bar/StatusBarSurface'
import { useAppStore } from '@/store'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { NativeChatViewTabContext } from '@/components/native-chat/pane/ownership/native-chat-view-memory'
import { NativeChatSessionOptionPickers } from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import { NativeChatComposerActions } from '@/components/native-chat/composer/controls/NativeChatComposerActions'
import { OrchTeamRosterSection } from '@/web/orch-ui/OrchTeamRosterSection'
import { OrchSwitchModelDialog } from '@/web/orch-ui/OrchAgentControls'
import { buildRosterFromStateSnapshot, cleanOrchModelName, groupAndSortOrchRoster } from '@/web/orch-bridge/orch-roster'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { createOrchRateLimitsApi } from '@/web/orch-bridge/orch-rate-limits-api'
import { fetchOrchAccounts } from '@/web/orch-bridge/orch-skills-accounts-api'
import { getVisibleUsageProvider } from '@/components/status-bar/composition/status-bar-provider-visibility'

vi.mock('@/web/orch-ui/orch-tab-actions', () => ({
  getFocusedOrchAgentId: () => null, getFocusedOrchCenterViewKind: () => null,
  openOrchAgentChatTab: vi.fn(), openOrchCenterViewTab: vi.fn()
}))
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    projects: [project], activeProject: project, groupedRoster: groupAndSortOrchRoster(roster)
  }),
  refreshOrchProjectState: vi.fn()
}))

const roster = buildRosterFromStateSnapshot({
  now: 100,
  agents: {
    manager: { role: 'manager', choice: { backend: 'claude', model_id: 'claude/opus' }, unread: 3 },
    worker: { role: 'worker', unread: 4, assignment: { line: '  Review\n results  ' },
      choice: { backend: 'codex', model_id: 'codex/openai/alpha', effort: 'low' }, backups: ['b', 'c'] },
    critic: { role: 'critic', unread: 5 }, monitor: { role: 'monitor', status: 'writing' },
    auditor: { role: 'auditor' }, fixer: { role: 'fixer', unread: 6 }
  },
  jobs: {
    'worker/1': { agent: 'worker', label: 'Test', command: 'run test', started: 90 },
    'worker/2': { agent: 'worker', label: 'Build', command: 'run build', started: 42, ended: 52, exit_code: 1 },
    other: { agent: 'monitor', label: 'Outside' }
  },
  open_jobs: { 'worker/1': { agent: 'worker' } }
})
const project = { id: 'p', roster }
const worker = roster.find(m => m.id === 'worker')!
const models = [
  { id: 'codex/openai/alpha', backend: 'codex', provider: 'openai', model: 'alpha' },
  { id: 'b', backend: 'codex', provider: 'openai', model: 'bravo' },
  { id: 'c', backend: 'codex', provider: 'openai', model: 'charlie' },
  { id: 'claude/opus', backend: 'claude', provider: 'anthropic', model: 'opus' },
  { id: 'd', backend: 'claude', provider: 'other', model: 'delta', available: false }
].map(m => ({ ...m, efforts: ['low', 'high'], default_effort: 'low' }))
const accounts = {
  ok: true, naming_model: { backend: 'codex', model: 'alpha', effort: 'low' },
  providers: [
    { backend: 'codex', active_account_id: 'lab', accounts: [{ id: 'lab', label: 'Lab' }] },
    { backend: 'claude', logged_in: true }, { backend: 'agy', logged_in: true, accounts: [{ id: 'g', active: true }] }
  ],
  usage: {
    codex: { plan: 'Plus', session: { used_percent: 37 }, updated_at: 12345 },
    claude: { weekly: { used_percent: 0 } }, agy: { weekly: { used_percent: 72 } }
  }
}
const posts: Record<string, unknown>[] = []
const http = vi.fn(async (url: string, init: RequestInit) => {
  expect(url).toContain('/proxy/example/api/')
  expect((init.headers as Record<string, string>)['X-Orch-Project']).toBe('p')
  if (init.method === 'POST') {
    const body = JSON.parse(String(init.body))
    posts.push(body)
    return Response.json({ ok: true, data: { agent: 'worker-2' }, naming_model: body.naming_model })
  }
  return Response.json(url.includes('/models') ? { models, backup_preview: { b: ['c'] } } : accounts)
})
beforeEach(() => {
  posts.length = 0
  window.history.replaceState(null, '', '/proxy/example/index.html')
  setActiveOrchProjectId('p', false)
  vi.stubGlobal('fetch', http)
})
afterEach(() => {
  cleanup()
  setActiveOrchProjectId(null, false)
  vi.unstubAllGlobals()
})

function mount(content: ReactNode) {
  return render(<TooltipProvider><NativeChatViewTabContext value={{
    tabId: 'worker', worktreeId: 'p', conversation: 'local:orch:p:worker'
  }}>{content}</NativeChatViewTabContext></TooltipProvider>)
}
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const card = (id: string) => screen.getByTestId('orch-roster-agent-' + id)

it('separates routed ids from clean labels and restricts unread counts to manager and fixer', async () => {
  expect(['claude/opus', 'openai/gpt-5.3', 'anthropic.sonnet', 'qwen/flash', 'codex.lab.alpha-high · high']
    .map(name => cleanOrchModelName(name, 'high'))).toEqual(['opus', 'gpt-5.3', 'sonnet', 'flash', 'alpha'])
  expect(roster.filter(m => m.unread).map(m => m.id)).toEqual(['manager', 'fixer'])
  expect(worker.assignment_summary).toBe('Review results')
  expect(worker.jobs?.map(j => [j.id, j.elapsed_sec, j.exit_code])).toEqual([['worker/1', 10, null], ['worker/2', 10, 1]])
  mount(<OrchTeamRosterSection />)
  await screen.findByText('Auxiliary Naming Model')
  expect(card('worker').textContent).toContain('alpha')
  expect(card('worker').textContent).not.toMatch(/codex|openai|4/)
  expect(card('worker').querySelector('[data-orch-model-effort="low"]')).toBeTruthy()
  expect(card('fixer').textContent).toContain('6')
  expect(screen.queryByLabelText(/Info for/)).toBeNull()
  const event = vi.fn()
  window.addEventListener('orch:open-team-status', event, { once: true })
  click('Team Status')
  expect(event.mock.calls[0][0].detail).toEqual({ projectId: 'p' })
})

it.each(['manager', 'worker', 'critic', 'monitor', 'auditor', 'fixer'])('guards Delete for %s', async id => {
  mount(<OrchTeamRosterSection />)
  fireEvent.contextMenu(card(id))
  const menu = await screen.findByRole('menu')
  expect(menu.textContent).not.toMatch(/Stop Agent|Close Worker/)
  const remove = within(menu).queryByRole('menuitem', { name: 'Delete' })
  if (id === 'manager') return expect(remove).toBeNull()
  fireEvent.click(remove!)
  await screen.findByRole('dialog')
  expect(posts).toHaveLength(0)
  if (['worker', 'monitor'].includes(id)) {
    screen.getByText('Let jobs finish')
    fireEvent.click(screen.getByText('Stop jobs'))
  }
  click('Confirm delete')
  expect(posts[0]).toMatchObject({ type: 'WorkerDelete', agent: id })
  if (id === 'worker' || id === 'monitor') expect(posts[0].jobs).toBe('stop')
})

it('opens settings from the owning composer and cancels only an active job', async () => {
  const noop = () => {}
  mount(<NativeChatComposerActions attachDisabled={false} dictationDisabled sendDisabled isWorking
    isDictating={false} isDictationHoldMode={false} onAttach={noop} onDictationToggle={noop}
    onDictationHoldStart={noop} onDictationHoldEnd={noop} onSend={noop}
    sessionOptionsSurface={null} sessionOptionsSnapshot={[]} />)
  click('Agent Settings')
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('run test')
  expect(dialog.textContent).toContain('ended · 10s · exit 1')
  expect(dialog.textContent).not.toContain('Outside')
  click('Cancel Job')
  expect(posts[0]).toMatchObject({ type: 'StopJobCommand', job_id: 'worker/1' })
  click('Delete')
  await screen.findByText('Let jobs finish')
  click('Confirm delete')
  expect(posts[1]).toMatchObject({ type: 'WorkerDelete', agent: 'worker', jobs: 'finish' })
})

it('uses the native searchable picker, effort slider and ordered failover list', async () => {
  mount(<OrchSwitchModelDialog projectId="p" member={worker} onClose={vi.fn()} />)
  screen.getByText('Queued — applies after current turn finishes')
  expect(document.querySelector('select')).toBeNull()
  const primaryTrigger = await waitFor(() =>
    within(screen.getByTestId('orch-switch-primary-model')).getByRole('button')
  )
  fireEvent.click(primaryTrigger)
  const search = await screen.findByPlaceholderText(/Search/i)
  fireEvent.change(search, { target: { value: 'bravo' } })
  fireEvent.click(await screen.findByRole('option', { name: /bravo/ }))
  await waitFor(() =>
    expect(within(screen.getByTestId('orch-switch-primary-model')).getByRole('button').textContent).toMatch(/bravo/i)
  )
  fireEvent.keyDown(screen.getAllByRole('slider')[0]!, { key: 'End' })
  click('+ Add backup')
  fireEvent.click(await screen.findByRole('option', { name: /alpha/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Move codex/openai/alpha up' }))
  click('Confirm switch')
  expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'worker', model: 'b',
    effort: 'high', backups: ['codex/openai/alpha', 'c'] })
})

it('switches harness in Add Agent and keeps catalog ids on the wire', async () => {
  mount(<OrchTeamRosterSection />)
  click('Add Agent')
  fireEvent.click(within(screen.getByTestId('orch-add-agent-worker-model')).getByRole('button'))
  fireEvent.click(await screen.findByRole('tab', { name: /Claude/i }))
  expect(screen.queryByText(/delta/)).toBeNull()
  fireEvent.click(await screen.findByRole('option', { name: /opus/i }))
  await screen.findByRole('button', { name: 'Use default model' })
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Add Agent' })).getByRole('button', { name: 'Add Agent' }))
  expect(posts[0]).toMatchObject({ type: 'WorkerAdd', model_id: 'claude/opus', effort: 'low' })
})

it('uses the native harness and search for naming', async () => {
  mount(<OrchTeamRosterSection />)
  await waitFor(() => expect(button('Auxiliary Naming Model alpha').hasAttribute('disabled')).toBe(false))
  click('Auxiliary Naming Model alpha')
  const namingTrigger = await waitFor(() =>
    within(screen.getByTestId('orch-naming-model-picker')).getByRole('button')
  )
  fireEvent.click(namingTrigger)
  fireEvent.click(await screen.findByRole('tab', { name: /Claude/i }))
  fireEvent.click(await screen.findByRole('option', { name: /opus/ }))
  await waitFor(() =>
    expect(within(screen.getByTestId('orch-naming-model-picker')).getByRole('button').textContent).toMatch(/opus/i)
  )
  click('Save naming model')
  expect(posts[0]).toMatchObject({ action: 'set_naming_model', naming_model: { backend: 'claude', model: 'opus' } })
})

it('renders a native chat harness pill, switches from the rail and opens Backup Models', async () => {
  mount(<NativeChatSessionOptionPickers surface={null} snapshot={[]} isWorking={false} />)
  const trigger = screen.getByRole('button', { name: /alpha/i })
  expect(trigger.querySelector('[data-agent-icon="codex"]')).toBeTruthy()
  fireEvent.click(trigger)
  await screen.findByText('Queued — applies after current turn finishes')
  const tab = await screen.findByRole('tab', { name: /Claude/i })
  fireEvent.click(tab)
  fireEvent.click(await screen.findByRole('option', { name: /opus/i }))
  fireEvent.click(await screen.findByTestId('orch-primary-model-confirm'))
  await waitFor(() => expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'worker', model: 'claude/opus' }))
  fireEvent.click(trigger)
  click('Backup Models')
  await screen.findByText('Switch Model & Backups')
})

it('shows idle timing when the manager is free', async () => {
  mount(<OrchSwitchModelDialog projectId="p" member={roster[0]} onClose={vi.fn()} />)
  screen.getByText('Applies immediately (agent is idle)')
  const trigger = await waitFor(() =>
    within(screen.getByTestId('orch-switch-primary-model')).getByRole('button')
  )
  fireEvent.click(trigger)
  await screen.findByPlaceholderText(/Search/i)
})

it('maps cached readings, accounts and zero percent to native usage snapshots', async () => {
  const api = createOrchRateLimitsApi()
  const state = await api.get()
  expect(getVisibleUsageProvider('codex', state.codex, {})).toMatchObject({
    status: 'ok', planType: 'Plus', updatedAt: 12345, session: { usedPercent: 37 }
  })
  expect(state.claude?.weekly?.usedPercent).toBe(0)
  expect(state.antigravityAccounts?.[0].rateLimits?.weekly?.usedPercent).toBe(72)
  expect(await api.readUsageForRuntimeTarget(state.codexTarget, ['codex'])).toMatchObject({
    codex: { accountId: 'lab', reading: state.codex }
  })
  http.mockRejectedValueOnce(new Error('offline'))
  expect((await fetchOrchAccounts('p')).providers).toEqual([])
})

it('switches within a harness with a single native catalog write', async () => {
  mount(<NativeChatSessionOptionPickers surface={null} snapshot={[]} isWorking defaultOpen />)
  fireEvent.click(await screen.findByRole('option', { name: /bravo/ }))
  fireEvent.click(await screen.findByTestId('orch-primary-model-confirm'))
  await waitFor(() => expect(posts).toHaveLength(1))
  expect(posts[0]).toMatchObject({ type: 'SwitchModel', agent: 'worker', model: 'b', effort: 'low' })
})

it('renders the native status bar with Orch cached meters even with no browser PATH detection', async () => {
  const original = useAppStore.getState()
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, this.hasAttribute('data-usage-area') ? 800 : 60, 24)
  })
  vi.stubGlobal('api', { agentAwake: { onChanged: () => () => {}, getStatus: async () => ({ active: false }) } })
  const state = await createOrchRateLimitsApi().get()
  useAppStore.setState({
    rateLimits: state, usagePercentageDisplay: 'used', statusBarVisible: true,
    detectedAgentIds: [], statusBarItems: ['codex'], ensureDetectedAgents: vi.fn()
  })
  try {
    mount(<StatusBarSurface floatingTerminalOpen={false} />)
    const usage = await screen.findByRole('button', { name: 'Usage' })
    expect(usage.hasAttribute('data-usage-trigger')).toBe(true)
    expect(usage.textContent).toContain('37%')
  } finally {
    cleanup()
    bounds.mockRestore()
    useAppStore.setState(original)
  }
})

it('routes an effort-only native switch to the same agent and model', async () => {
  mount(<NativeChatSessionOptionPickers surface={null} snapshot={[]} isWorking defaultOpen />)
  await screen.findByRole('option', { name: /bravo/ })
  fireEvent.keyDown(screen.getByRole('slider'), { key: 'End' })
  fireEvent.click(await screen.findByTestId('orch-primary-model-confirm'))
  await waitFor(() => expect(posts).toHaveLength(1))
  expect(posts[0]).toMatchObject({
    type: 'SwitchModel', agent: 'worker', model: 'codex/openai/alpha', effort: 'high'
  })
})

it('applies backups to the newly created id without changing its template', async () => {
  mount(<OrchTeamRosterSection />)
  click('Add Agent')
  fireEvent.click(within(screen.getByTestId('orch-add-agent-worker-model')).getByRole('button'))
  fireEvent.click(await screen.findByRole('option', { name: /bravo/ }))
  await screen.findByRole('button', { name: 'Use default model' })
  fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' })
  fireEvent.click(await screen.findByRole('button', { name: '+ Add backup' }))
  fireEvent.click(await screen.findByRole('option', { name: /alpha/ }))
  await screen.findByRole('button', { name: 'Move codex/openai/alpha up' })
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Add Agent' })).getByRole('button', { name: 'Add Agent' }))
  await waitFor(() => expect(posts).toHaveLength(2))
  expect(posts[1]).toMatchObject({ type: 'SwitchModel', agent: 'worker-2', model: 'b', backups: ['c', 'codex/openai/alpha'] })
})

it('ignores stale ids for stopped jobs and prefers current board assignments over pending ones', () => {
  const [member] = buildRosterFromStateSnapshot({
    agents: { worker: { role: 'worker', jobs: ['j'] } },
    jobs: { j: { agent: 'worker', stopped_by_user: true, state: 'running' } },
    work_board: { items: {
      pending: { assignees: ['worker'], title: 'Later' },
      active: { assignees: ['worker'], title: 'Now', status: 'current' }
    } }
  })
  expect(member).toMatchObject({ assignment_summary: 'Now', open_job_ids: [], waiting_for_job: false })
})
