import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { NativeChatModelCombobox } from '@/components/native-chat/session/options/controls/NativeChatModelCombobox'
import {
  OrchMemberModelPicker,
  orchPickerEntries
} from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import {
  OrchSwitchModelDialog,
  fallbackOrchEfforts,
  orchEffortDescriptor,
  orchModelLabel,
  resolveOrchModelEfforts,
  sanitizeOrchEffortForModel
} from '@/web/orch-ui/OrchAgentControls'
import { clearOrchModelsCacheForTests, type OrchModelEntry } from '@/web/orch-bridge/orch-skills-accounts-api'
import { mapOrchBackendToOrcaAgent, type OrchRosterMember } from '@/web/orch-bridge/orch-roster'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'

const refreshSpy = vi.fn(async (_projectId?: string) => {})

vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    activeProjectId: 'mod8',
    projects: [],
    stateSnapshotsByProject: {}
  }),
  refreshOrchProjectState: (projectId?: string) => refreshSpy(projectId)
}))

const CATALOG_MODELS: OrchModelEntry[] = [
  {
    id: 'codex/openai/gpt-5.4',
    backend: 'codex',
    harness_label: 'Codex',
    provider: 'OpenAI',
    model: 'gpt-5.4',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    default_effort: 'medium',
    available: true
  },
  {
    id: 'qwen/dashscope/qwen4-max',
    backend: 'qwen',
    harness_label: 'Qwen',
    provider: 'DashScope',
    model: 'qwen4-max',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    default_effort: 'high',
    available: true
  },
  {
    id: 'qwen/zenmux/qwen4-max',
    backend: 'qwen',
    harness_label: 'Qwen',
    provider: 'ZenMux',
    model: 'qwen4-max',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    default_effort: 'high',
    available: true
  },
  {
    id: 'agy/google/gemini-3-pro',
    backend: 'agy',
    harness_label: 'Antigravity',
    provider: 'Google',
    model: 'gemini-3-pro',
    efforts: [],
    default_effort: 'medium',
    available: true
  },
  {
    id: 'claude/anthropic/claude-opus-4-6',
    backend: 'claude',
    harness_label: 'Claude',
    provider: 'Anthropic',
    model: 'claude-opus-4-6',
    efforts: ['low', 'medium', 'high', 'max'],
    default_effort: 'high',
    available: true
  }
]

const MEMBER: OrchRosterMember = {
  id: 'worker-1',
  display: 'Worker 1',
  role: 'worker',
  group: 'workers',
  order_key: [1, 1, ''],
  tier: 'deep',
  status: 'idle',
  model: 'codex/openai/gpt-5.4',
  model_name: 'gpt-5.4',
  backend: 'codex',
  effort: 'medium',
  paired_with: '',
  unread: 0,
  backups: ['claude/anthropic/claude-opus-4-6']
}

describe('Task 63 — Module 8 Unified Orca Model Picker, Provider Detail, Discovered Catalog & Effort', () => {
  const requestedUrls: string[] = []
  const postedBodies: Record<string, unknown>[] = []

  beforeEach(() => {
    requestedUrls.length = 0
    postedBodies.length = 0
    refreshSpy.mockClear()
    clearOrchModelsCacheForTests()
    window.history.replaceState(null, '', '/proxy/8770/')
    setActiveOrchProjectId('mod8', false)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        requestedUrls.push(url)
        if (init?.method === 'POST') {
          postedBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>)
          return Response.json({ ok: true })
        }
        if (url.includes('/api/models')) {
          return Response.json({ models: CATALOG_MODELS, backup_preview: {} })
        }
        return Response.json({ ok: true })
      })
    )
  })

  afterEach(() => {
    cleanup()
    clearOrchModelsCacheForTests()
    setActiveOrchProjectId(null, false)
    vi.unstubAllGlobals()
  })

  it('1. loads full auto-discovered catalog by default (include_discovered=1)', async () => {
    render(
      <TooltipProvider>
        <OrchMemberModelPicker projectId="mod8" member={MEMBER} isWorking={false} />
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(requestedUrls.some((u) => u.includes('/api/models') && u.includes('include_discovered=1'))).toBe(true)
    })
  })

  it('2. displays subtle gray provider text next to every model name without duplicating provider in label, and searches by provider', async () => {
    const qwenRows = CATALOG_MODELS.filter((m) => m.backend === 'qwen')
    // orchModelLabel returns clean model name only — no "(DashScope)" or "· DashScope" duplication
    expect(orchModelLabel(qwenRows[0]!, qwenRows)).toBe('qwen4-max')
    expect(orchModelLabel(qwenRows[1]!, qwenRows)).toBe('qwen4-max')

    const entries = orchPickerEntries(CATALOG_MODELS, ((_k: string, d?: string) => d ?? '') as never)
    const qwenEntry = entries.find((e) => e.agent === mapOrchBackendToOrcaAgent('qwen'))
    const qwenModels = qwenEntry && 'models' in qwenEntry.catalog ? qwenEntry.catalog.models : []
    expect(qwenModels.map((m) => [m.label, m.description])).toEqual([
      ['qwen4-max', 'DashScope'],
      ['qwen4-max', 'ZenMux']
    ])

    // NativeChatModelCombobox renders description in subtle gray text and filters when typing provider name
    const onSelect = vi.fn()
    render(
      <NativeChatModelCombobox
        choices={[
          { value: 'qwen/dashscope/qwen4-max', label: 'qwen4-max', description: 'DashScope' },
          { value: 'qwen/zenmux/qwen4-max', label: 'qwen4-max', description: 'ZenMux' },
          { value: 'codex/openai/gpt-5.4', label: 'gpt-5.4', description: 'OpenAI' }
        ]}
        currentValue="codex/openai/gpt-5.4"
        readOnly={false}
        readOnlyReason={null}
        busy={false}
        onSelect={onSelect}
      />
    )

    const dashOption = screen.getByRole('option', { name: /qwen4-max.*DashScope/i })
    expect(dashOption.textContent).toContain('DashScope')
    expect(dashOption.textContent).not.toContain('(DashScope)')

    const searchInput = screen.getByPlaceholderText('Search models…')
    fireEvent.change(searchInput, { target: { value: 'ZenMux' } })
    expect(screen.getByRole('option', { name: /qwen4-max.*ZenMux/i })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /DashScope/i })).toBeNull()
    expect(screen.queryByRole('option', { name: /gpt-5\.4/i })).toBeNull()

    // AgentLaunchSetupPanel inside OrchMemberModelPicker also renders gray provider text next to model name
    cleanup()
    render(
      <TooltipProvider>
        <OrchMemberModelPicker projectId="mod8" member={MEMBER} isWorking={false} defaultOpen />
      </TooltipProvider>
    )
    const openAiRow = await screen.findByRole('option', { name: /gpt-5\.4.*OpenAI/i })
    const grayProvider = openAiRow.querySelector('.text-muted-foreground')
    expect(grayProvider?.textContent).toBe('OpenAI')
  })

  it('3. reuses the exact unified Orca popover model picker for both Primary and Backup models and dispatches SwitchModel', async () => {
    render(
      <TooltipProvider>
        <OrchMemberModelPicker projectId="mod8" member={MEMBER} isWorking={false} defaultOpen />
      </TooltipProvider>
    )

    await screen.findByRole('option', { name: /gpt-5\.4/i })
    fireEvent.click(screen.getByRole('button', { name: 'Backup Models' }))

    const dialog = await screen.findByRole('dialog', { name: 'Switch Model & Backups' })
    // No crude legacy ToggleGroup harness bar or <select> inside the dialog
    expect(dialog.querySelector('select')).toBeNull()
    expect(within(dialog).queryByLabelText('Harness')).toBeNull()

    // Click + Add backup -> opens unified Orca SessionOptionPopover + NativeChatHarnessSwitcherPopover
    fireEvent.click(within(dialog).getByRole('button', { name: '+ Add backup' }))
    const qwenTab = await screen.findByRole('tab', { name: /Qwen/i })
    fireEvent.click(qwenTab)
    const dashBackupOption = await screen.findByRole('option', { name: /qwen4-max.*DashScope/i })
    fireEvent.click(dashBackupOption)

    // Backup added and popover closed cleanly; now save
    await waitFor(() => {
      expect(within(dialog).getByTestId('orch-backup-row-1')).toBeTruthy()
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm switch' }))
    await waitFor(() => expect(postedBodies).toHaveLength(1))
    expect(postedBodies[0]).toMatchObject({
      type: 'SwitchModel',
      agent: 'worker-1',
      model: 'codex/openai/gpt-5.4',
      effort: 'medium',
      backups: ['claude/anthropic/claude-opus-4-6', 'qwen/dashscope/qwen4-max']
    })
    expect(refreshSpy).toHaveBeenCalledWith('mod8')
  })

  it('4. honors qwen4-max xhigh & agy fallback efforts and never misparses -max model tiers as effort="max"', async () => {
    // Explicit catalog efforts honored
    expect(resolveOrchModelEfforts(CATALOG_MODELS[1], 'qwen')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ])

    // Antigravity (agy) empty efforts -> fallback ['low', 'medium', 'high', 'xhigh'] (never [])
    expect(fallbackOrchEfforts('agy')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(resolveOrchModelEfforts(CATALOG_MODELS[3], 'agy')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ])

    // Qwen fallback: xhigh on -max / qwq / pro, standard low/medium/high otherwise
    expect(fallbackOrchEfforts('qwen', 'qwen4-max')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(fallbackOrchEfforts('qwen', 'qwen3-max')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(fallbackOrchEfforts('qwen', 'qwen-max')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(fallbackOrchEfforts('qwen', 'qwq-32b')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(fallbackOrchEfforts('qwen', 'qwen3-pro')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(fallbackOrchEfforts('qwen', 'qwen3-coder-plus')).toEqual(['low', 'medium', 'high'])

    // Never misparse -max in qwen4-max / qwen-max / qwen3-max / glm-4-max as effort="max"
    for (const modelName of ['qwen4-max', 'qwen-max', 'qwen3-max', 'glm-4-max']) {
      expect(sanitizeOrchEffortForModel(modelName, 'max')).toBe('')
      expect(sanitizeOrchEffortForModel(modelName, 'xhigh')).toBe('xhigh')
      expect(
        orchModelLabel({
          id: `qwen/dashscope/${modelName}`,
          backend: 'qwen',
          model: modelName,
          default_effort: 'max'
        })
      ).toBe(modelName)
    }
    // Claude "max" effort remains valid
    expect(sanitizeOrchEffortForModel('claude-opus-4-6', 'max')).toBe('max')

    const qwenDesc = orchEffortDescriptor(CATALOG_MODELS[1], 'max', 'qwen', 'qwen4-max')
    expect(qwenDesc.kind.type === 'select' && qwenDesc.kind.choices.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ])
    expect(qwenDesc.kind.type === 'select' && qwenDesc.kind.currentValue).toBeUndefined()

    // Interactive SwitchModel on agy member -> Effort slider enabled with xhigh
    const agyMember: OrchRosterMember = {
      ...MEMBER,
      id: 'worker-agy',
      backend: 'agy',
      model: 'agy/google/gemini-3-pro',
      model_name: 'gemini-3-pro',
      effort: 'medium',
      backups: []
    }
    render(
      <TooltipProvider>
        <OrchSwitchModelDialog projectId="mod8" member={agyMember} onClose={vi.fn()} />
      </TooltipProvider>
    )
    const slider = await screen.findByRole('slider')
    expect(slider.getAttribute('aria-disabled')).not.toBe('true')
    fireEvent.keyDown(slider, { key: 'End' })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm switch' }))
    await waitFor(() => expect(postedBodies).toHaveLength(1))
    expect(postedBodies[0]).toMatchObject({
      type: 'SwitchModel',
      agent: 'worker-agy',
      model: 'agy/google/gemini-3-pro',
      effort: 'xhigh'
    })
  })
})
