import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { NativeChatContextUsageRing } from '@/components/native-chat/usage/NativeChatContextUsageRing'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'
import { i18n } from '@/i18n/i18n'
import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import hant from '@/i18n/locales/zh-Hant.json'
import { OrchAgentControls } from '@/web/orch-ui/OrchAgentControls'
import { buildRosterFromStateSnapshot, type OrchRosterMember } from '@/web/orch-bridge/orch-roster'
import { clearOrchModelsCacheForTests } from '@/web/orch-bridge/orch-skills-accounts-api'

const models = [
  { id: 'claude.anthropic.haiku-high', backend: 'claude', model: 'haiku', efforts: ['low','high'], default_effort: 'high' },
  { id: 'b', backend: 'codex', model: 'gpt-5', default_effort: 'low' },
  { id: 'c', backend: 'agy', model: 'flash', provider: 'Vertex' },
  { id: 'd', backend: 'opencode', model: 'OpenAI mini', provider: 'OpenAI' }
]
const member = buildRosterFromStateSnapshot({ agents: { worker: {
  role: 'worker', status: 'idle', choice: { model_id: models[0].id, backend: 'claude', effort: 'high' }
} } })[0]!
const usage = {
  projectId: 'p', agentId: 'worker', percentage: 10, estimated: false,
  usedTokens: 20000, windowTokens: 200000, rows: [{ name: 'Messages', tokens: 20000, percentage: 10 }]
}
const post = vi.fn()
const refresh = vi.fn()
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({ projects: [], stateSnapshotsByProject: {} }),
  refreshOrchProjectState: (...args: unknown[]) => refresh(...args)
}))
vi.mock('@/web/orch-bridge/orch-url', () => ({
  orchFetchJson: async () => ({ models }),
  sendOrchCommand: (...args: unknown[]) => post(...args)
}))

function mount(node: React.ReactNode) {
  render(<TranslationScopeProvider><TooltipProvider>{node}</TooltipProvider></TranslationScopeProvider>)
}
function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}
async function settings(overrides: Partial<OrchRosterMember> = {}) {
  mount(<OrchAgentControls projectId="p" member={{ ...member, ...overrides }}
    trigger={open => <button onClick={open}>Open</button>} />)
  click('Open')
  await screen.findByText('haiku')
  return screen.getByRole('dialog')
}
function ring() {
  mount(<NativeChatContextUsageRing usage={usage} />)
  fireEvent.click(screen.getByTestId('orch-context-usage-ring-trigger'))
}
beforeEach(() => {
  vi.stubGlobal('__ORCH_WEB_SHELL__', true)
  clearOrchModelsCacheForTests()
  vi.clearAllMocks()
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
})

it.each(['manager','critic','monitor','fixer','auditor'])('omits tiers even with stale tier data for %s', async role => {
  const dialog = await settings({ role, tier: 'fast' })
  expect(dialog.classList.contains('sm:max-w-[580px]')).toBe(true)
  expect(dialog.textContent).not.toMatch(/Tier|Deep|Fast|Compact Session|Reset Session|Switch Model & Backups/)
  expect(dialog.querySelector('[data-slot="dialog-footer"]')).toBeNull()
  if (role === 'manager') expect(screen.queryByText('Delete')).toBeNull()
})

it('changes worker tier inline and refreshes even when the jobs section is empty', async () => {
  const dialog = await settings({ tier: '' })
  expect(refresh).toHaveBeenCalledWith('p')
  expect(dialog.textContent).not.toMatch(/Active & Recent Jobs|No jobs|Set Tier/)
  expect(screen.getByRole('radio', { name: 'Deep' }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(screen.getByRole('radio', { name: 'Fast' }))
  await waitFor(() => expect(post).toHaveBeenCalledWith('SetWorkerTier', { agent: 'worker', tier: 'fast' }, 'p'))
  expect(screen.getByRole('dialog')).toBe(dialog)
})

it('shows missing job IDs and starts the stopped agent from its status row', async () => {
  await settings({ stopped_by_user: true, open_job_ids: ['pending'] })
  screen.getByText('Active & Recent Jobs')
  screen.getByText('pending')
  const status = screen.getByText('Status').parentElement!
  fireEvent.click(within(status).getByRole('button', { name: 'Start Agent' }))
  expect(post).toHaveBeenCalledWith('StartAgents', { agents: ['worker'] }, 'p')
})

it('combines assignment and generated phrase with a reversible disclosure', async () => {
  await settings({ assignment_summary: 'Full request', summary_phrase: '  Short phrase  ' })
  screen.getByText('Short phrase')
  expect(screen.queryByText('Summary')).toBeNull()
  expect(screen.queryByText('Full request')).toBeNull()
  click('Show full')
  screen.getByText('Full request')
  click('Show summary')
  expect(screen.queryByText('Full request')).toBeNull()
})

it.each([['Initial',' '],['Initial',' Initial '],['','Initial'],[' ',' ']])('handles assignment %s and phrase %s', async (assignment_summary, summary_phrase) => {
  await settings({ assignment_summary, summary_phrase })
  expect(screen.queryByText('Show full')).toBeNull()
  const present = Boolean(assignment_summary.trim() || summary_phrase.trim())
  expect(Boolean(screen.queryByText('Assignment'))).toBe(present)
  expect(Boolean(screen.queryByText('Initial'))).toBe(present)
})

it('shows providers and opens the native searchable picker from Model', async () => {
  const dialog = await settings({ backups: ['b','c','d'] })
  expect(dialog.textContent).not.toContain(models[0].id)
  screen.getByText('Anthropic')
  screen.getByText('Vertex')
  screen.getByText('OpenAI')
  expect(screen.getByText('Backups').parentElement!.textContent).toMatch(/1\. OpenAI.*gpt-5.*2\. Vertex.*3\. OpenAI mini/)
  fireEvent.click(screen.getByRole('button', { name: /haiku/i }))
  await screen.findByText('Backup Models')
  expect(document.querySelector('[cmdk-input]')).toBeTruthy()
  click('Backup Models')
  await screen.findByText('Save backups')
})

it('reorders, removes and adds backups without changing the primary', async () => {
  await settings({ backups: ['b','c'] })
  click('Manage')
  click('Move c up')
  click('Remove b')
  click('+ Add backup')
  fireEvent.click(await screen.findByRole('tab', { name: /OpenCode/i }))
  fireEvent.click(await screen.findByRole('option', { name: /OpenAI mini/ }))
  click('Save backups')
  expect(post).toHaveBeenCalledWith('SwitchModel', {
    agent: 'worker', model: models[0].id, effort: 'high', backups: ['c','d']
  }, 'p')
})

it('keeps the desktop breakdown and width', () => {
  vi.stubGlobal('__ORCH_WEB_SHELL__', false)
  vi.stubGlobal('__ORCA_WEB_CLIENT__', false)
  ring()
  screen.getByText('Messages')
  expect(document.querySelector('.w-72')).toBeTruthy()
  expect(screen.queryByTestId('orch-context-usage-controls')).toBeNull()
})

it('spaces web presets, prevents wrapping and shows feedback below controls', async () => {
  ring()
  expect(document.querySelector('.w-80')).toBeTruthy()
  expect(screen.queryByText('Messages')).toBeNull()
  expect(screen.queryByText('Compact Now')).toBeNull()
  expect(screen.queryByTestId('orch-context-feedback')).toBeNull()
  const presets = ['128k','200k','400k','1M'].map(label => screen.getByRole('button',{ name: label }))
  for (const node of [screen.getByText(/20k\/200k/), screen.getByText('Context-threshold auto-compact (%)'),
    screen.getByText('Context length'), ...screen.getAllByText('Set'), ...presets]) {
    expect(node.classList.contains('whitespace-nowrap')).toBe(true)
    expect(node.classList.contains('shrink-0')).toBe(true)
  }
  expect(presets[0].parentElement!.className).toContain('pt-1.5')
  expect(presets[0].parentElement!.className).toContain('gap-1.5')
  click('400k')
  const feedback = await screen.findByTestId('orch-context-feedback')
  expect(feedback.textContent).toBe('Context length set to 400k')
  expect(feedback.parentElement!.lastElementChild).toBe(feedback)
  expect(post).toHaveBeenCalledWith('ConfigureRun', { agent: 'worker', context_window: 400000 }, 'p')
})

it.each([['zh',zh.orch],['zh-Hant',hant.orch]] as const)('localizes controls and saved status in %s', async (locale, orch) => {
  for (const section of ['agentControls','contextUsage'] as const) {
    expect(Object.keys(orch[section]).sort()).toEqual(Object.keys(en.orch[section]).sort())
  }
  i18n.addResourceBundle(locale, 'translation', { orch })
  ring()
  fireEvent.click(screen.getByTestId('orch-context-threshold-apply'))
  await screen.findByText('Auto-compact set to 85%')
  await act(async () => { await i18n.changeLanguage(locale) })
  screen.getByText(orch.contextUsage.contextThreshold)
  screen.getByText(orch.contextUsage.window)
  screen.getByText(orch.contextUsage.thresholdSaved.replace('{{value}}','85'))
  cleanup()
  await settings({ assignment_summary: 'Full', summary_phrase: 'Short' })
  screen.getByText(orch.agentControls.manage)
  click(orch.agentControls.showFull)
  screen.getByText(orch.agentControls.showSummary)
})

it.each(['Compact Session', 'Set Tier · Deep', 'Reset Session', 'Switch Model & Backups'])(
  'keeps %s available from the sidebar context menu', async name => {
    mount(<OrchAgentControls projectId="p" member={member}>Worker</OrchAgentControls>)
    fireEvent.contextMenu(screen.getByText('Worker'))
    fireEvent.click(screen.getByRole('menuitem', { name }))
    if (name === 'Switch Model & Backups') {
      const primaryWrap = await screen.findByTestId('orch-switch-primary-model')
      fireEvent.click(within(primaryWrap).getByRole('button'))
      await screen.findByRole('option', { name: /haiku/ })
      screen.getByRole('button', { name: 'Confirm switch' })
    } else if (name === 'Reset Session') {
      expect(post).not.toHaveBeenCalled()
      click('Confirm reset')
      expect(post).toHaveBeenCalledWith('ResetSession', { agent: 'worker' }, 'p')
    } else if (name === 'Compact Session') {
      expect(post).toHaveBeenCalledWith('CompactWorker', { agent: 'worker' }, 'p')
    } else {
      expect(post).toHaveBeenCalledWith('SetWorkerTier', { agent: 'worker', tier: 'deep' }, 'p')
    }
  }
)
