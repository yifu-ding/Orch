import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OrchProjectSetupCard } from '@/web/orch-ui/OrchProjectSetupCard'
import {
  OrchNamingCard,
  cleanOrchPickerModelName,
  filterOrchPickerModels,
  findMatchingOrchModel,
  orchEffortDescriptor,
  orchModelLabel,
  resolveOrchModelEfforts
} from '@/web/orch-ui/OrchAgentControls'
import { orchPickerEntries } from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import {
  clearOrchModelsCacheForTests,
  getCachedOrchModels,
  getCachedOrchNamingModel,
  setCachedOrchModels,
  setCachedOrchNamingModel,
  type OrchModelEntry
} from '@/web/orch-bridge/orch-skills-accounts-api'
import {
  getOrchHubSnapshot,
  refreshOrchHubWorkspaces,
  updateOrchProjectNamingModelLocal,
  type OrchHubProject
} from '@/web/orch-bridge/orch-hub-store'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeProject(overrides: Partial<OrchHubProject> = {}): OrchHubProject {
  return {
    id: 'proj-alpha',
    name: 'Project Alpha',
    workspace: '/tmp/proj-alpha',
    goal: '',
    naming_model: null,
    run_id: 'run-1',
    run_dir: '/tmp/proj-alpha/.orch/runs/run-1',
    is_git: true,
    branch: 'main',
    paused: true,
    has_orch_run: false,
    mode: 'local',
    roster: [
      {
        id: 'worker-1',
        display: 'Worker 1',
        role: 'worker',
        group: 'workers',
        order_key: [1, 0, 'worker-1'],
        tier: 'deep',
        status: 'idle',
        model: 'claude.claude-opus-5-6',
        backend: 'claude',
        effort: 'high',
        paired_with: '',
        unread: 0,
        lifecycle: 'open'
      }
    ],
    ...overrides
  }
}

describe('Pass-5 Slice 85D: New Project Setup, Instant 0ms Naming SWR, & Complete AGY/Claude Model Picker', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    clearOrchModelsCacheForTests()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    clearOrchModelsCacheForTests()
  })

  it('1. Setup modal "Edit goal.md in Editor" auto-creates .orch/goal.md, closes modal, opens editor, and CTA reads "Start"', async () => {
    const proj = makeProject({ id: 'proj-setup', goal: '', workspace: '/tmp/proj-setup' })
    const savedFiles: Array<{ path: string; content: string }> = []
    const commands: Array<{ type: string; args: Record<string, unknown> }> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse({ ok: true, active_project_id: proj.id, projects: [proj] })
      }
      if (url.includes('api/state')) {
        return jsonResponse({
          ok: true,
          paused: true,
          goal: '',
          agents: {
            'worker-1': {
              role: 'worker',
              display: 'Worker 1',
              tier: 'deep',
              status: 'idle',
              backend: 'claude',
              model: 'claude.claude-opus-5-6',
              lifecycle: 'open'
            }
          }
        })
      }
      if (url.includes('api/models')) {
        return jsonResponse({ ok: true, models: [] })
      }
      if (url.includes('api/file-save')) {
        const body = JSON.parse(String(init?.body || '{}')) as { path: string; content: string }
        savedFiles.push(body)
        return jsonResponse({ ok: true })
      }
      if (url.includes('api/file')) {
        return jsonResponse({ content: '' })
      }
      if (url.includes('api/command')) {
        const body = JSON.parse(String(init?.body || '{}')) as {
          type: string
          args?: Record<string, unknown>
        }
        commands.push({ type: body.type, args: body.args ?? {} })
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    const onOpenChange = vi.fn()
    const onOpenGoalFile = vi.fn()

    render(
      <OrchProjectSetupCard
        open
        projectId={proj.id}
        onOpenChange={onOpenChange}
        onOpenGoalFile={onOpenGoalFile}
      />
    )

    const openGoalBtn = screen.getByTestId('orch-setup-open-goal')
    expect(openGoalBtn.textContent).toMatch(/Edit goal\.md in Editor|在编辑器中编写 goal\.md/)

    const startBtn = screen.getByTestId('orch-setup-resume-run')
    expect(startBtn.textContent?.trim()).toMatch(/^(Start|开始)$/)
    expect(startBtn.textContent).not.toMatch(/Resume Run|恢复运行/)

    // Clicking Edit goal.md in Editor when goal.md doesn't exist yet saves default header, closes modal, and opens editor
    fireEvent.click(openGoalBtn)

    await waitFor(() => {
      expect(savedFiles).toEqual([{ path: '.orch/goal.md', content: '# Project Goal\n\n' }])
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(onOpenGoalFile).toHaveBeenCalledWith(
        '.orch/goal.md',
        expect.objectContaining({ id: proj.id, goal: '# Project Goal\n\n' })
      )
    })

    // Unsaved draft edits also persist before opening editor
    savedFiles.length = 0
    onOpenChange.mockClear()
    onOpenGoalFile.mockClear()

    const textarea = screen.getByTestId('orch-setup-goal-textarea')
    fireEvent.change(textarea, { target: { value: '# Custom Goal\nShip Pass-5 cleanly.' } })
    fireEvent.click(openGoalBtn)

    await waitFor(() => {
      expect(savedFiles).toEqual([
        { path: '.orch/goal.md', content: '# Custom Goal\nShip Pass-5 cleanly.' }
      ])
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(onOpenGoalFile).toHaveBeenCalledWith(
        '.orch/goal.md',
        expect.objectContaining({ id: proj.id })
      )
    })

    // Clicking Start dispatches ResumeRun
    fireEvent.click(startBtn)
    await waitFor(() => {
      expect(commands.some((c) => c.type === 'ResumeRun')).toBe(true)
    })
  })

  it('2. NamingCard renders synchronously in 0ms on project switch with ZERO "Loading…" and revalidates via quotas=0', async () => {
    const projA = makeProject({
      id: 'proj-a',
      name: 'Alpha',
      workspace: '/tmp/proj-a',
      naming_model: { backend: 'qwen', model: 'qwen3.8-flash', effort: '' }
    })
    const projB = makeProject({
      id: 'proj-b',
      name: 'Beta',
      workspace: '/tmp/proj-b',
      naming_model: { backend: 'claude', model: 'claude-haiku-5-5', effort: 'low' }
    })
    const projC = makeProject({
      id: 'proj-c',
      name: 'Gamma',
      workspace: '/tmp/proj-c',
      naming_model: null
    })

    const accountCalls: string[] = []
    let resolvePendingAccounts: ((res: Response) => void) | null = null

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse({
          ok: true,
          active_project_id: projA.id,
          projects: [projA, projB, projC]
        })
      }
      if (url.includes('api/state')) {
        return jsonResponse({ ok: true, paused: false, agents: {} })
      }
      if (url.includes('api/models')) {
        return jsonResponse({ ok: true, models: [] })
      }
      if (url.includes('api/hub/accounts')) {
        accountCalls.push(url)
        return new Promise<Response>((resolve) => {
          resolvePendingAccounts = resolve
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()

    // Seed global discovered catalog on proj-a and verify instant 0ms fallback on proj-b
    setCachedOrchModels(
      projA.id,
      { includeDiscovered: true },
      {
        models: [
          {
            id: 'discovered:claude:claude-opus-5-6',
            backend: 'claude',
            model: 'claude-opus-5-6',
            provider: 'Anthropic',
            efforts: ['low', 'medium', 'high', 'xhigh', 'max']
          }
        ]
      }
    )
    const warmedCrossProject = getCachedOrchModels(projB.id, { includeDiscovered: true })
    expect(warmedCrossProject).not.toBeNull()
    expect(warmedCrossProject?.exact).toBe(false)
    expect(warmedCrossProject?.data.models).toHaveLength(1)
    expect(warmedCrossProject?.data.models[0]?.model).toBe('claude-opus-5-6')

    // Mount NamingCard for proj-a while hub/accounts fetch is intentionally unresolved
    const { rerender } = render(<OrchNamingCard projectId={projA.id} />)
    expect(screen.queryByText(/Loading…|加载中/)).toBeNull()
    expect(screen.getByText('qwen3.8-flash')).toBeTruthy()

    await waitFor(() => {
      expect(accountCalls.some((u) => u.includes('project=proj-a') && u.includes('quotas=0'))).toBe(
        true
      )
    })

    // Resolve background revalidation with updated naming model and confirm cache + store update
    await act(async () => {
      resolvePendingAccounts?.(
        jsonResponse({
          ok: true,
          naming_model: { backend: 'qwen', model: 'qwen3.8-flash', effort: 'low' }
        })
      )
    })
    await waitFor(() => {
      expect(getCachedOrchNamingModel(projA.id)?.effort).toBe('low')
      expect(
        getOrchHubSnapshot().projects.find((p) => p.id === projA.id)?.naming_model?.effort
      ).toBe('low')
    })

    // Switch to proj-b: instant 0ms hydration from project.naming_model, ZERO "Loading…"
    rerender(<OrchNamingCard projectId={projB.id} />)
    expect(screen.queryByText(/Loading…|加载中/)).toBeNull()
    expect(screen.getByText('claude-haiku-5-5')).toBeTruthy()
    await waitFor(() => {
      expect(accountCalls.some((u) => u.includes('project=proj-b') && u.includes('quotas=0'))).toBe(
        true
      )
    })

    // Switch to proj-c (naming_model: null): instant 0ms "Disabled" state, ZERO "Loading…"
    rerender(<OrchNamingCard projectId={projC.id} />)
    expect(screen.queryByText(/Loading…|加载中/)).toBeNull()
    expect(screen.getByText(/Disabled|已禁用/)).toBeTruthy()

    // Local update helper + cache helper work cleanly
    await act(async () => {
      setCachedOrchNamingModel(projC.id, { backend: 'agy', model: 'gemini-helium', effort: 'high' })
      updateOrchProjectNamingModelLocal(projC.id, {
        backend: 'agy',
        model: 'gemini-helium',
        effort: 'high'
      })
    })
    expect(getCachedOrchNamingModel(projC.id)?.model).toBe('gemini-helium')
    expect(
      getOrchHubSnapshot().projects.find((p) => p.id === projC.id)?.naming_model?.model
    ).toBe('gemini-helium')
  })

  it('3. Preserves complete Antigravity (8 families) and Claude Code (11 entries incl. [1m], xhigh/max) lists without cross-harness collision', () => {
    const catalog: OrchModelEntry[] = [
      // Configured + discovered duplicate on SAME harness (claude) -> should merge, keep efforts
      {
        id: 'claude.claude-opus-5-6-high',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-opus-5-6',
        default_effort: 'high',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:claude:claude-opus-5-6',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-opus-5-6',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max']
      },
      {
        id: 'discovered:claude:claude-fable-5-2',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-fable-5-2',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max']
      },
      {
        id: 'discovered:claude:claude-sonnet-5-6',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-5-6',
        efforts: ['low', 'medium', 'high', 'xhigh']
      },
      {
        id: 'discovered:claude:claude-opus-5-5',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        efforts: ['low', 'medium', 'high', 'max']
      },
      {
        id: 'discovered:claude:claude-sonnet-5-5',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:claude:claude-haiku-5-5',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:claude:claude-opus-4-6',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-opus-4-6',
        efforts: ['low', 'medium', 'high', 'max']
      },
      {
        id: 'discovered:claude:claude-opus-4-6[1m]',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-opus-4-6[1m]',
        efforts: ['low', 'medium', 'high', 'max']
      },
      {
        id: 'discovered:claude:claude-sonnet-4-6',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:claude:claude-sonnet-4-6[1m]',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6[1m]',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:claude:claude-haiku-4-5',
        backend: 'claude',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        efforts: ['low', 'medium', 'high']
      },
      // Full Antigravity (agy) 8 families — including claude-opus-5-5 & claude-sonnet-5-5 served by agy,
      // plus configured + discovered gemini-helium effort variant deduping cleanly to gemini-helium
      {
        id: 'discovered:agy:gemini-4-neon',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-4-neon',
        efforts: ['low', 'medium', 'high', 'xhigh']
      },
      {
        id: 'discovered:agy:gemini-4-carbon',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-4-carbon',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'agy.gemini-helium-high',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-helium-high',
        default_effort: 'high'
      },
      {
        id: 'discovered:agy:gemini-helium',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-helium',
        efforts: ['low', 'medium', 'high', 'xhigh']
      },
      {
        id: 'discovered:agy:gemini-4-hydrogen',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-4-hydrogen',
        efforts: ['low', 'medium', 'high', 'xhigh']
      },
      {
        id: 'discovered:agy:gemini-pro-orchestrator-neon',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-pro-orchestrator-neon',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:agy:gemini-pro-orchestrator',
        backend: 'agy',
        provider: 'google',
        model: 'gemini-pro-orchestrator',
        efforts: ['low', 'medium', 'high']
      },
      {
        id: 'discovered:agy:claude-opus-5-5',
        backend: 'agy',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        efforts: ['low', 'medium', 'high', 'xhigh']
      },
      {
        id: 'discovered:agy:claude-sonnet-5-5',
        backend: 'agy',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        efforts: ['low', 'medium', 'high']
      }
    ]

    // cleanOrchPickerModelName checks
    expect(cleanOrchPickerModelName('gemini-helium-low')).toBe('gemini-helium')
    expect(cleanOrchPickerModelName('gemini-helium-medium')).toBe('gemini-helium')
    expect(cleanOrchPickerModelName('gemini-helium-high')).toBe('gemini-helium')
    expect(cleanOrchPickerModelName('gemini-helium-xhigh')).toBe('gemini-helium')
    expect(cleanOrchPickerModelName('qwen4-max')).toBe('qwen4-max')
    expect(cleanOrchPickerModelName('gemini-pro-orchestrator-neon')).toBe(
      'gemini-pro-orchestrator-neon'
    )

    const filtered = filterOrchPickerModels(catalog)
    const claudeRows = filtered.filter((m) => m.backend === 'claude')
    const agyRows = filtered.filter((m) => m.backend === 'agy')

    // All 11 distinct Claude Code models intact (duplicate claude-opus-5-6 merged into 1)
    expect(claudeRows.map((m) => orchModelLabel(m))).toEqual([
      'claude-opus-5-6',
      'claude-fable-5-2',
      'claude-sonnet-5-6',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-4-6',
      'claude-opus-4-6[1m]',
      'claude-sonnet-4-6',
      'claude-sonnet-4-6[1m]',
      'claude-haiku-4-5'
    ])

    // Merged claude-opus-5-6 preserves configured id AND supports both xhigh & max efforts
    const opus56 = claudeRows.find((m) => orchModelLabel(m) === 'claude-opus-5-6')!
    expect(opus56.id).toBe('claude.claude-opus-5-6-high')
    expect(resolveOrchModelEfforts(opus56)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    const opus56Descriptor = orchEffortDescriptor(opus56, 'xhigh', 'claude', opus56.model)
    expect(opus56Descriptor.kind.type).toBe('select')
    if (opus56Descriptor.kind.type === 'select') {
      expect(opus56Descriptor.kind.choices.map((c) => c.value)).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'max'
      ])
    }

    // All 8 Antigravity families intact (including claude-opus-5-5 & claude-sonnet-5-5 on agy!)
    expect(agyRows.map((m) => orchModelLabel(m))).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-helium',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'claude-opus-5-5',
      'claude-sonnet-5-5'
    ])

    // gemini-helium merged efforts cleanly
    const helium = agyRows.find((m) => orchModelLabel(m) === 'gemini-helium')!
    expect(resolveOrchModelEfforts(helium)).toEqual(['low', 'medium', 'high', 'xhigh'])

    // Cross-harness findMatchingOrchModel resolves agy claude-opus-5-5 to agy, NOT claude
    const matchedAgyClaude = findMatchingOrchModel(filtered, {
      backend: 'agy',
      model: 'claude-opus-5-5',
      model_name: 'claude-opus-5-5',
      effort: 'high'
    })
    expect(matchedAgyClaude?.backend).toBe('agy')
    expect(matchedAgyClaude?.id).toBe('discovered:agy:claude-opus-5-5')

    // orchPickerEntries keeps both harnesses populated cleanly with all 11 claude & 8 agy models
    const t = ((_k: string, fallback?: string) => fallback ?? _k) as unknown as Parameters<
      typeof orchPickerEntries
    >[1]
    const pickerEntries = orchPickerEntries(catalog, t)
    const claudeEntry = pickerEntries.find((e) => e.agent === 'claude')
    const agyEntry = pickerEntries.find((e) => e.agent === 'antigravity')
    const claudeCatalog =
      claudeEntry?.catalog && 'models' in claudeEntry.catalog ? claudeEntry.catalog.models : []
    const agyCatalog =
      agyEntry?.catalog && 'models' in agyEntry.catalog ? agyEntry.catalog.models : []
    expect(claudeCatalog.map((m) => m.label)).toHaveLength(11)
    expect(agyCatalog.map((m) => m.label)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-helium',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'claude-opus-5-5',
      'claude-sonnet-5-5'
    ])
  })
})
