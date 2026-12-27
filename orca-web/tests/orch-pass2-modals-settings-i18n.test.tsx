import { useAppStore } from '@/store'
import { getSettingsSectionId } from '@/components/settings/navigation/settings-navigation-foundations'
import { buildSettingsNavigationMetadata } from '@/components/settings/navigation/build-settings-navigation-metadata'
import { NativeChatViewTabContext } from '@/components/native-chat/pane/ownership/native-chat-view-memory'
import { NativeChatSessionOptionPickers } from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import WorkspaceKanbanDrawer from '@/components/sidebar/workspace-board/surface/WorkspaceKanbanDrawer'
import { parseOrchCenterViewEntityId } from '@/web/orch-ui/orch-tab-actions'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { i18n } from '@/i18n/i18n'
import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import hant from '@/i18n/locales/zh-Hant.json'
import { OrchAgentControls, OrchNamingCard, OrchTeamActions } from '@/web/orch-ui/OrchAgentControls'
import { OrchProviderAccountsSection } from '@/web/orch-ui/OrchProviderAccountsSection'
import { clearOrchModelsCacheForTests } from '@/web/orch-bridge/orch-skills-accounts-api'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'
import { OrchMessageLogTab } from '@/web/orch-ui/phase2/OrchMessageLogTab'
import { OrchMirrorTab } from '@/web/orch-ui/phase2/OrchMirrorTab'
import { OrchAssignmentBoardTab } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { localizedSteps } from '@/web/orch-ui/onboarding/orch-onboarding-store'
import { getAccountsPaneSearchEntries } from '@/components/settings/accounts/accounts-search'
import { buildRosterFromStateSnapshot, groupAndSortOrchRoster } from '@/web/orch-bridge/orch-roster'

const primary = 'claude.anthropic.claude-haiku-5-5-high'
const backup = 'codex.openai.gpt-5.4-low'
const models = [
  { id: primary, backend: 'claude', model: 'claude-haiku-5-5', default_effort: 'high' },
  { id: backup, backend: 'codex', model: 'gpt-5.4', default_effort: 'low' }
]
const agents = { worker: {role: 'worker', choice: {backend:'claude', model_id: primary, effort: 'high'}} }
const worker = {...buildRosterFromStateSnapshot({agents})[0], on_backup:true, queued_model: backup, switching_model: primary}
const project = {id: 'p', roster: [worker]}
const snapshot = {agents, work_board: {items: {}}, mirror_groups: {} as Record<string, unknown>}
const post = vi.fn()
const request = vi.fn()
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({activeProject: project, activeProjectId:'p', projects:[project],
    groupedRoster: groupAndSortOrchRoster([worker]), stateSnapshotsByProject:{p:snapshot}}),
  refreshOrchProjectState: vi.fn()
}))
vi.mock('@/web/orch-bridge/orch-url', () => ({
  orchFetchJson: (...args: unknown[]) => request(...args),
  sendOrchCommand: (...args: unknown[]) => post(...args), OrchHttpError: Error
}))
vi.mock('@/web/orch-bridge/orch-chat-runtime', () => ({
  useOrchOptimisticGateState: () => ({closedGateIds:[], clearedDiscussionRevByAgent:{}}),
  isOrchDiscussionOptimisticallyCleared: () => false
}))
function mount(node: React.ReactNode) {
  return render(<TranslationScopeProvider><TooltipProvider>{node}</TooltipProvider></TranslationScopeProvider>)
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', {name}))
async function language(locale: string) {
  await act(async () => { await i18n.changeLanguage(locale) })
}
beforeEach(() => {
  vi.stubGlobal('__ORCH_WEB_SHELL__', true)
  clearOrchModelsCacheForTests()
  i18n.addResourceBundle('zh','translation',{orch:zh.orch})
  post.mockResolvedValue({})
  request.mockImplementation(async (route, options) => {
    if (route === 'models') return {models, backup_preview:{[primary]:[backup]}}
    if (route === 'messages') return {messages:[{seq:1, created:1, sender:'user',recipient:'worker',status:'answered',body:'Authored Ω'}]}
    return {ok:true, providers:{codex:{label:'Codex CLI',installed:true},claude:{label:'Claude CLI',installed:true}},
      naming_model:options.body?.naming_model ?? {backend:'claude',model:'claude-haiku-5-5',effort:'high'}}
  })
})
afterEach(async () => {
  cleanup()
  clearOrchModelsCacheForTests()
  await language('en')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('keeps keys and interpolation arguments aligned in all three catalogs', () => {
  function schema(obj: object): unknown {
    return Object.fromEntries(Object.entries(obj).map(([key,value]) => [key,
      typeof value === 'string' ? value.match(/{{.*?}}/g)?.sort() ?? [] : schema(value)]))
  }
  expect(schema(zh.orch)).toEqual(schema(en.orch))
  expect(schema(hant.orch)).toEqual(schema(en.orch))
})

it('switches live chrome and guide language while preserving message content and command ids', async () => {
  mount(<><OrchInspectorPanel /><OrchAssignmentBoardTab /><OrchMessageLogTab />
    <OrchAgentControls member={worker} projectId="p" trigger={open => <button onClick={open}>Open</button>} /></>)
  await screen.findByText('Authored Ω')
  click('Open')
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).not.toMatch(/claude\.anthropic|codex\.openai/)
  expect(dialog.querySelector('[title="'+primary+'"] svg')).toBeTruthy()
  expect(within(dialog).getByRole('button',{name:'Delete'}).getAttribute('data-variant')).toBe('ghost')
  expect(within(dialog).getByRole('button',{name:'Manage'})).toBeTruthy()
  expect(dialog.textContent).not.toMatch(/Switch Model & Backups|Compact Session|Reset Session/)
  await language('zh')
  expect(document.body.textContent).not.toMatch(/Assignment Board|Hide Done|Night Mode|Active & Recent Jobs|Pause|Done|Agent Settings|Switch Model & Backups|Compact Session|Reset Session|No jobs/)
  for (const word of ['任务板','夜间模式','智能体设置','已回答','Authored Ω']) expect(document.body.textContent).toContain(word)
  for (const step of localizedSteps()) expect(step.description).toMatch(/\p{Script=Han}/u)
  fireEvent.click(within(dialog).getByRole('radio', {name: '深度'}))
  expect(post).toHaveBeenCalledWith('SetWorkerTier',{agent:'worker',tier:'deep'},'p')
  await language('en')
  expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u)
  expect(document.body.textContent).toContain('Night Mode')
})

it('only offers paired model inheritance for critics', async () => {
  mount(<OrchTeamActions projectId="p"/>)
  click('Add Agent')
  const dialog = within(screen.getByRole('dialog'))
  for (const name of ['Worker','Fixer','Critic']) {
    fireEvent.click(dialog.getByRole('radio',{name}))
    if (name !== 'Critic') {
      expect(dialog.queryByText(/Inherit/)).toBeNull()
      expect(dialog.getByTestId('orch-add-agent-worker-model')).toBeTruthy()
    }
  }
  fireEvent.click(dialog.getByRole('radio',{name:'worker'}))
  fireEvent.click(dialog.getByRole('checkbox'))
  fireEvent.click(dialog.getByRole('button',{name:'Add Agent'}))
  expect(post).toHaveBeenCalledWith('CriticAdd',{agent:'worker',inherit_worker_model:true},'p')
})

it('discovers record providers, resolves preview by model and commits the newly selected harness', async () => {
  mount(<OrchProviderAccountsSection />)
  await screen.findByText('Claude CLI')
  screen.getByText('Codex CLI')
  await screen.findByLabelText('Remove '+backup)
  expect(document.body.textContent).not.toContain(primary)
  expect(getAccountsPaneSearchEntries().map(e=>e.title)).toContain('Auxiliary Naming Model')
  click('Change')
  const namingPicker = await screen.findByTestId('orch-naming-model-picker')
  fireEvent.click(within(namingPicker).getByRole('button'))
  fireEvent.click(await screen.findByRole('tab', { name: /Codex/i }))
  fireEvent.click(await screen.findByRole('option', { name: /gpt-5\.4/ }))
  click('Save naming model')
  await waitFor(()=>expect(request).toHaveBeenCalledWith('hub/accounts',{project:'p',body:{
    action:'set_naming_model',naming_model:{backend:'codex',model:'gpt-5.4',effort:'low'}
  }}))
})

it('requires confirmation before removing a retired mirror candidate', async () => {
  snapshot.mirror_groups={m:{id:'m',status:'selected',winner_id:'a',worker_ids:['b'],candidates:{
    b:{worker_id:'b',critic_id:'review',status:'retired',branch:'topic',worktree_rel:'tree',changed_files:[],model:backup}
  }}}
  mount(<OrchMirrorTab />)
  click('Delete retired candidate b')
  expect(screen.getByRole('dialog').textContent).toContain('b · review · topic · tree')
  expect(post).not.toHaveBeenCalled()
  click('Delete')
  expect(post).toHaveBeenCalledWith('MirrorDeleteCandidate',{mirror_id:'m',worker_id:'b'},'p')
})

it('excludes unbacked Settings destinations and search results even on Windows', () => {
  const sections = buildSettingsNavigationMetadata({
    isMac:false, isWindows:true, isWebClient:true, repos:[], mcpServersAvailable:true
  })
  const ids = sections.map(section => section.id)
  for (const id of ['stats','experimental','session-history','mcp-servers']) expect(ids).not.toContain(id)
  expect(ids).toContain('accounts')
  expect(getSettingsSectionId('stats', null, new Map())).toBe('general')
  const titles = sections.filter(section => ['terminal','git','general','accounts'].includes(section.id))
    .flatMap(section => section.searchEntries.map(entry => entry.title)).join('|')
  expect(titles).toContain('Auxiliary Naming Model')
  expect(titles).not.toMatch(/Administrator|Workspaces folder|External worktree|Git AI Author|Open in applications/i)
})

it('labels backup, switching and queued models independently in the native picker', async () => {
  mount(<NativeChatViewTabContext value={{tabId:'worker',worktreeId:'p',conversation:'local:orch:p:worker'}}>
    <NativeChatSessionOptionPickers surface={null} snapshot={[]} isWorking={false}/>
  </NativeChatViewTabContext>)
  fireEvent.click(screen.getByRole('button',{name:/haiku.*Backup/}))
  await screen.findByText('Switching · claude-haiku-5-5')
  screen.getByText('Queued · gpt-5.4')
  await language('zh')
  screen.getByText('切换中 · claude-haiku-5-5')
  screen.getByText('已排队 · gpt-5.4')
})

it('translates tab titles and unified Kanban moves without changing the assignment title', async () => {
  Object.assign(snapshot.work_board.items, {a:{id:'a',title:'Authored Ω',status:'pending',order:0}})
  // Separate WorkspaceKanbanDrawer is suppressed in Orch Web mode (unified into Assignment Board Kanban view)
  const drawer = mount(<WorkspaceKanbanDrawer open dragPreview={false} statusBarVisible={false}
    preserveOpenForMenu={false} onOpenChange={vi.fn()} onMenuOpenChange={vi.fn()} />)
  expect(drawer.container.firstChild).toBeNull()
  drawer.unmount()

  mount(<OrchAssignmentBoardTab />)
  fireEvent.click(screen.getByRole('radio', { name: 'Kanban' }))
  await screen.findByRole('button',{name:'a → Done'}, {timeout: 4000})
  await language('zh')
  expect(parseOrchCenterViewEntityId('orch-view::board')?.title).toBe('任务板')
  screen.getByRole('button',{name:'a → 已完成'})
  screen.getByText('Authored Ω')
  expect(document.body.textContent).not.toMatch(/Done|Assignment Board|Not Started|In Progress/)
  await language('en')
  expect(parseOrchCenterViewEntityId('orch-view::board')?.title).toBe('Assignment Board')
  expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u)
})

it('renames open automatic tabs in both directions and leaves user labels alone', async () => {
  const state = useAppStore.getState()
  const labels = vi.fn()
  const tab = {id:'board', contentType:'editor' as const, entityId:'orch-view::board', groupId:'g',
    worktreeId:'p', label:'Assignment Board', customLabel:'Assignment Board', color:null, sortOrder:0, createdAt:0}
  const custom = {...tab, id:'custom', customLabel:'Notes'}
  const previous = state.unifiedTabsByWorktree
  try {
    useAppStore.setState({unifiedTabsByWorktree:{p:[tab,custom]},setTabCustomLabel:labels})
    await language('zh')
    expect(labels.mock.calls).toEqual([['board','任务板']])
    useAppStore.setState({unifiedTabsByWorktree:{p:[{...tab,customLabel:'任务板'},custom]}})
    await language('en')
    expect(labels).toHaveBeenLastCalledWith('board','Assignment Board')
  } finally {
    useAppStore.setState({unifiedTabsByWorktree:previous,setTabCustomLabel:state.setTabCustomLabel})
  }
})

it('shows Loading instead of No available models on cold NamingPicker open and renders initialModels immediately', async () => {
  let resolveDiscovered: ((v: unknown) => void) | undefined
  request.mockImplementation((route, options) => {
    if (route === 'models') {
      if (options?.query?.include_discovered === 1) {
        return new Promise((resolve) => {
          resolveDiscovered = resolve
        })
      }
      return Promise.resolve({ models, backup_preview: { [primary]: [backup] } })
    }
    return Promise.resolve({
      ok: true,
      providers: {},
      naming_model: { backend: 'claude', model: 'claude-haiku-5-5', effort: 'high' }
    })
  })

  // 1. Cold NamingCard with no initialModels & no cache shows "Loading…" (never "No available models")
  clearOrchModelsCacheForTests()
  mount(<OrchNamingCard settings projectId="cold-proj" />)
  const changeBtn = await screen.findByRole('button', { name: 'Change' })
  await waitFor(() => expect(changeBtn.hasAttribute('disabled')).toBe(false))
  fireEvent.click(changeBtn)
  const dlg = await screen.findByRole('dialog')
  expect(dlg.textContent).toContain('Loading…')
  expect(dlg.textContent).not.toContain('No available models')

  await act(async () => {
    resolveDiscovered?.({ models })
  })
  const pickerWrap = within(dlg).getByTestId('orch-naming-model-picker')
  fireEvent.click(within(pickerWrap).getByRole('button'))
  expect(await screen.findByRole('option', { name: /claude-haiku-5-5/ })).toBeTruthy()
  expect(within(dlg).getByRole('button', { name: 'Save naming model' }).hasAttribute('disabled')).toBe(false)

  // 2. With initialModels passed (as from OrchProviderAccountsSection), options render on frame 0 even while include_discovered=1 is pending
  cleanup()
  clearOrchModelsCacheForTests()
  mount(<OrchNamingCard settings projectId="seeded-proj" initialModels={models} />)
  const seededBtn = await screen.findByRole('button', { name: 'Change' })
  await waitFor(() => expect(seededBtn.hasAttribute('disabled')).toBe(false))
  fireEvent.click(seededBtn)
  const seededDlg = await screen.findByRole('dialog')
  expect(seededDlg.textContent).not.toContain('No available models')
  const seededPickerWrap = within(seededDlg).getByTestId('orch-naming-model-picker')
  fireEvent.click(within(seededPickerWrap).getByRole('button'))
  expect(await screen.findByRole('option', { name: /claude-haiku-5-5/ })).toBeTruthy()
  expect(within(seededDlg).getByRole('button', { name: 'Save naming model' }).hasAttribute('disabled')).toBe(false)
})
