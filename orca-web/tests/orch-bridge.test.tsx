import { describe, expect, it, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  getOrchBasePath,
  orchApiUrl,
  orchWsUrl,
  ORCH_USER_COMMANDS,
  setActiveOrchProjectId
} from '../src/renderer/src/web/orch-bridge/orch-url'
import { AppearanceChatSection } from '../src/renderer/src/components/settings/appearance/chat/AppearanceChatSection'
import { createGlobalSettingsFixture } from '../src/shared/settings/global-settings-test-fixture'
import { resolveNativeChatAppearanceSettings } from '../src/shared/native-chat/settings/native-chat-appearance-settings'
import { useAppStore } from '../src/renderer/src/store/index'
import {
  buildRosterFromStateSnapshot,
  groupAndSortOrchRoster,
  type OrchRosterMember
} from '../src/renderer/src/web/orch-bridge/orch-roster'
import { installOrchPreloadApi } from '../src/renderer/src/web/orch-preload-api'
import { structuredSessionSlashCommands } from '../src/shared/agent-session/view/structured-agent-session-slash-menu'
import { dispatchStructuredAgentSessionComposerCommand } from '../src/shared/agent-session/view/structured-agent-session-composer'
import { isNativeChatSkillForAgent } from '../src/shared/native-chat/input/commands/native-chat-skill-visibility'
import { orchPanePtyId } from '../src/renderer/src/web/orch-bridge/orch-pty-api'
import { MANAGED_RUNTIME_INSTALL_RUNTIME_CAPABILITY } from '../src/shared/agent-launch/installation/managed-runtime-install'
import { AGENT_SESSION_COHERENT_MODEL_CATALOG_CAPABILITY } from '../src/shared/agent-session/capabilities/structured-agent-session-surface-capabilities'
import { refreshOrchHubWorkspaces } from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import {
  buildOrchCenterViewEntityId,
  parseOrchCenterViewEntityId
} from '../src/renderer/src/web/orch-ui/orch-tab-actions'
import { isVirtualEditorFile } from '../src/renderer/src/store/slices/editor/tabs/editor-tab-content-type'
import { getDefaultRightSidebarActivityItems } from '../src/renderer/src/components/right-sidebar/activity-bar/right-sidebar-default-activity-items'
import { OrchTeamRosterSection } from '../src/renderer/src/web/orch-ui/OrchTeamRosterSection'

describe('orch-url subpath reverse-proxy safety', () => {
  beforeEach(() => {
    setActiveOrchProjectId('nature', false)
  })

  it('resolves relative basePath for root and subpath reverse-proxy locations', () => {
    expect(getOrchBasePath('/')).toBe('/')
    expect(getOrchBasePath('/index.html')).toBe('/')
    expect(getOrchBasePath('/proxy/8766/')).toBe('/proxy/8766/')
    expect(getOrchBasePath('/proxy/8766/index.html')).toBe('/proxy/8766/')
  })

  it('builds subpath-safe API URLs with project scoping and never hardcodes root /api when under proxy', () => {
    expect(
      orchApiUrl('hub/fs', { action: 'readdir', path: 'src' }, { pathnameOverride: '/proxy/8766/' })
    ).toBe('/proxy/8766/api/hub/fs?project=nature&action=readdir&path=src')

    expect(
      orchApiUrl('hub/workspaces', undefined, {
        omitProject: true,
        pathnameOverride: '/proxy/8766/index.html'
      })
    ).toBe('/proxy/8766/api/hub/workspaces')

    expect(orchApiUrl('state', undefined, { pathnameOverride: '/' })).toBe(
      '/api/state?project=nature'
    )
  })

  it('builds ws: and wss: WebSocket URLs preserving subpath prefix and project query', () => {
    const directWs = orchWsUrl(
      'ws',
      undefined,
      { hrefOverride: 'http://127.0.0.1:8766/' }
    )
    expect(directWs.toString()).toBe('http://127.0.0.1:8766/api/ws?project=nature'.replace('http:', 'ws:'))

    const proxiedTermWs = orchWsUrl(
      'ws/terminal',
      { session: 'pty_123' },
      { hrefOverride: 'https://devbox.example.com/proxy/8766/index.html' }
    )
    expect(proxiedTermWs.toString()).toBe(
      'wss://devbox.example.com/proxy/8766/api/ws/terminal?project=nature&session=pty_123'
    )
  })
})

describe('deterministic Team Roster ordering & pairing', () => {
  it('orders Manager -> Workers (each grouped with paired Critic) -> Monitor/Fixer/Auditor regardless of insertion order', () => {
    const scrambled: OrchRosterMember[] = [
      {
        id: 'auditor',
        display: 'auditor',
        role: 'auditor',
        group: 'support',
        order_key: [0, 0, ''],
        tier: 'deep',
        status: 'idle',
        model: 'claude-opus-4-6',
        backend: 'claude',
        effort: 'high',
        paired_with: '',
        unread: 0
      },
      {
        id: 'critic-2',
        display: 'critic-2',
        role: 'critic',
        group: 'workers',
        order_key: [0, 0, ''],
        tier: 'deep',
        status: 'idle',
        model: 'gpt-5.4',
        backend: 'codex',
        effort: 'high',
        paired_with: 'worker-2',
        unread: 0
      },
      {
        id: 'worker-10',
        display: 'worker-10',
        role: 'worker',
        group: 'workers',
        order_key: [0, 0, ''],
        tier: 'fast',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        backend: 'claude',
        effort: 'medium',
        paired_with: '',
        unread: 0
      },
      {
        id: 'fixer',
        display: 'fixer',
        role: 'fixer',
        group: 'support',
        order_key: [0, 0, ''],
        tier: 'fast',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        backend: 'claude',
        effort: 'medium',
        paired_with: '',
        unread: 0
      },
      {
        id: 'worker-2',
        display: 'worker-2',
        role: 'worker',
        group: 'workers',
        order_key: [0, 0, ''],
        tier: 'deep',
        status: 'working',
        model: 'claude-opus-4-6',
        backend: 'claude',
        effort: 'high',
        paired_with: '',
        unread: 2
      },
      {
        id: 'monitor',
        display: 'monitor',
        role: 'monitor',
        group: 'support',
        order_key: [0, 0, ''],
        tier: 'fast',
        status: 'idle',
        model: 'gemini-3-flash',
        backend: 'agy',
        effort: 'low',
        paired_with: '',
        unread: 0
      },
      {
        id: 'critic-1',
        display: 'critic-1',
        role: 'critic',
        group: 'workers',
        order_key: [0, 0, ''],
        tier: 'deep',
        status: 'idle',
        model: 'gpt-5.4',
        backend: 'codex',
        effort: 'high',
        paired_with: '',
        unread: 0
      },
      {
        id: 'manager',
        display: 'manager',
        role: 'manager',
        group: 'manager',
        order_key: [0, 0, ''],
        tier: 'deep',
        status: 'idle',
        model: 'gemini-4-neon',
        backend: 'agy',
        effort: 'high',
        paired_with: '',
        unread: 1
      },
      {
        id: 'worker-1',
        display: 'worker-1',
        role: 'worker',
        group: 'workers',
        order_key: [0, 0, ''],
        tier: 'fast',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        backend: 'claude',
        effort: 'medium',
        paired_with: '',
        unread: 0
      },
      {
        id: 'worker-closed',
        display: 'worker-closed',
        role: 'worker',
        group: 'workers',
        order_key: [0, 0, ''],
        tier: 'fast',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        backend: 'claude',
        effort: 'medium',
        paired_with: '',
        unread: 0,
        lifecycle: 'closed'
      }
    ]

    const grouped = groupAndSortOrchRoster(scrambled)
    expect(grouped.ordered.map((m) => m.id)).toEqual([
      'manager',
      'worker-1',
      'critic-1',
      'worker-2',
      'critic-2',
      'worker-10',
      'monitor',
      'fixer',
      'auditor'
    ])
    expect(grouped.workerPairs).toHaveLength(3)
    expect(grouped.workerPairs[0]?.worker?.id).toBe('worker-1')
    expect(grouped.workerPairs[0]?.critic?.id).toBe('critic-1')
    expect(grouped.workerPairs[1]?.worker?.id).toBe('worker-2')
    expect(grouped.workerPairs[1]?.critic?.id).toBe('critic-2')
    expect(grouped.workerPairs[2]?.worker?.id).toBe('worker-10')
    expect(grouped.workerPairs[2]?.critic).toBeNull()
  })

  it('builds deterministic roster from raw /api/state snapshot and pairs critic-worker-N', () => {
    const roster = buildRosterFromStateSnapshot({
      agents: {
        monitor: { id: 'monitor', role: 'monitor', lifecycle: 'open', choice: { backend: 'agy', model: 'flash' } },
        'critic-worker-1': { id: 'critic-worker-1', role: 'critic', lifecycle: 'open', choice: { backend: 'codex', model: 'gpt-6.3' } },
        'worker-2': { id: 'worker-2', role: 'worker', tier: 'deep', lifecycle: 'open', choice: { backend: 'claude', model: 'opus' } },
        'worker-1': { id: 'worker-1', role: 'worker', tier: 'deep', lifecycle: 'open', choice: { backend: 'claude', model: 'opus' } },
        manager: { id: 'manager', role: 'manager', lifecycle: 'open', choice: { backend: 'codex', model: 'gpt-5.4' } }
      }
    })
    expect(roster.map((r) => r.id)).toEqual(['manager', 'worker-1', 'critic-worker-1', 'worker-2', 'monitor'])
  })
})

describe('orch-preload-api & NativeChat slash commands', () => {
  it('installs window.api with completed onboarding, Orch Sage themes, safe excluded stubs, and all UserCommand literals', async () => {
    installOrchPreloadApi()
    expect(window.api).toBeDefined()

    // Completed onboarding so no wizard blocks boot
    const onboarding = await window.api.onboarding.get()
    expect(onboarding.checklist.dismissed).toBe(true)

    // Orch Sage light & dark themes exposed to Orca's native theme registry
    const themes = await window.api.plugins.listThemes()
    expect(themes.map((t) => t.id)).toEqual([
      'plugin:orch:sage-light',
      'plugin:orch:sage-dark'
    ])

    // Safe no-ops for excluded §2.C surfaces
    expect(await window.api.wsl.isAvailable()).toBe(false)
    expect(await window.api.ssh.listTargets()).toEqual([])
    expect((await window.api.telemetryGetConsentState()).effective).toBe('disabled')

    // Required UserCommand literals remain present
    for (const required of [
      'Chat',
      'CancelTurn',
      'StopJobCommand',
      'CompactWorker',
      'ResetSession',
      'SwitchModel',
      'SetWorkerTier',
      'GateAnswer',
      'DiscussionStart',
      'DiscussionApply',
      'DiscussionEnd',
      'ConfigureRun',
      'PauseRun',
      'ResumeRun',
      'MirrorActivate',
      'MirrorCancel',
      'MirrorDeleteCandidate'
    ]) {
      expect(ORCH_USER_COMMANDS).toContain(required)
    }
  })

  it('offers /model, /effort, /compact, and /reset in NativeChat slash menu and routes /reset cleanly', async () => {
    const slash = structuredSessionSlashCommands('claude', ['clear', 'compact'], undefined, {
      compactInstructions: true
    })
    const names = slash.map((s) => s.name)
    expect(names).toContain('model')
    expect(names).toContain('effort')
    expect(names).toContain('compact')
    expect(names).toContain('reset')

    const runConversationCommand = vi.fn(async () => ({ accepted: true, error: null }))
    const outcome = await dispatchStructuredAgentSessionComposerCommand('/reset', {
      agent: 'claude',
      snapshot: [],
      invokeAction: async () => false,
      setOption: async () => false,
      conversationCommands: ['clear', 'compact'],
      runConversationCommand
    })
    expect(outcome.handled).toBe(true)
    expect(outcome.accepted).toBe(true)
    expect(runConversationCommand).toHaveBeenCalledWith('clear', undefined, undefined)
  })

  it('wires runtime.call agentSession.* to relative Orch API endpoints (/api/command, /api/blob)', async () => {
    setActiveOrchProjectId('nature', false)
    installOrchPreloadApi()
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined
      })
      return new Response(JSON.stringify({ ok: true, models: [] }), { status: 200 })
    }) as typeof fetch

    try {
      const sendRes = await window.api.runtime.call({
        method: 'agentSession.send',
        params: {
          envelope: {
            sessionId: 'orch:nature:manager',
            clientOperationId: 'op_1',
            expectedRuntimeFence: 1,
            payloadFingerprint: 'fp_1'
          },
          body: {
            kind: 'message',
            role: 'user',
            blocks: [{ type: 'text', text: 'Check experiment results' }],
            skills: [{ name: 'audit', path: '.orch/skills/audit/SKILL.md' }]
          }
        }
      })
      expect(sendRes.ok).toBe(true)
      expect(calls[0]?.url).toContain('api/command?project=nature')
      expect(calls[0]?.body).toEqual({
        id: expect.any(String),
        type: 'Chat',
        agent: 'manager',
        text: 'Check experiment results',
        delivery: 'steer',
        skills: ['audit']
      })

      await window.api.runtime.call({
        method: 'agentSession.conversationCommand',
        params: {
          envelope: {
            sessionId: 'orch:nature:worker-1',
            clientOperationId: 'op_2',
            expectedRuntimeFence: 1,
            payloadFingerprint: 'fp_2'
          },
          command: 'compact',
          instructions: 'keep tables'
        }
      })
      expect(calls.at(-1)?.body).toEqual({
        id: expect.any(String),
        type: 'CompactWorker',
        agent: 'worker-1',
        note: 'keep tables'
      })

      await window.api.runtime.call({
        method: 'agentSession.cancel',
        params: {
          envelope: {
            sessionId: 'orch:nature:worker-1',
            clientOperationId: 'op_3',
            expectedRuntimeFence: 1,
            payloadFingerprint: 'fp_3'
          }
        }
      })
      expect(calls.at(-1)?.body).toEqual({
        id: expect.any(String),
        type: 'CancelTurn',
        agent: 'worker-1'
      })
      const outlineRes = await window.api.runtime.call({
        method: 'agentSession.conversationOutline',
        params: { sessionId: 'orch:nature:manager' }
      })
      expect(outlineRes.ok).toBe(true)
      const outlinePayload = outlineRes.ok ? (outlineRes.result as { cursor?: { epoch?: string } }) : undefined
      expect(typeof outlinePayload?.cursor?.epoch).toBe('string')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders clickable - / + steppers for Text size and Code text size in AppearanceChatSection', async () => {
    installOrchPreloadApi()
    let currentSettings = createGlobalSettingsFixture({
      nativeChatAppearance: { fontSize: 14, codeFontSize: 13 }
    })
    useAppStore.setState({ settings: currentSettings })
    const applyPatch = (patch: Partial<typeof currentSettings>): void => {
      currentSettings = { ...currentSettings, ...patch }
      useAppStore.setState({ settings: currentSettings })
    }
    const { rerender } = render(
      <AppearanceChatSection
        settings={currentSettings}
        updateSettings={applyPatch}
        forceVisiblePrimary
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Increase text size' }))
    await waitFor(() => {
      expect(resolveNativeChatAppearanceSettings(currentSettings.nativeChatAppearance).fontSize).toBe(15)
    })
    rerender(
      <AppearanceChatSection
        settings={currentSettings}
        updateSettings={applyPatch}
        forceVisiblePrimary
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Decrease text size' }))
    await waitFor(() => {
      expect(resolveNativeChatAppearanceSettings(currentSettings.nativeChatAppearance).fontSize).toBe(14)
    })
    rerender(
      <AppearanceChatSection
        settings={currentSettings}
        updateSettings={applyPatch}
        forceVisiblePrimary
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Increase code text size' }))
    await waitFor(() => {
      expect(resolveNativeChatAppearanceSettings(currentSettings.nativeChatAppearance).codeFontSize).toBe(14)
    })
    rerender(
      <AppearanceChatSection
        settings={currentSettings}
        updateSettings={applyPatch}
        forceVisiblePrimary
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Decrease code text size' }))
    await waitFor(() => {
      expect(resolveNativeChatAppearanceSettings(currentSettings.nativeChatAppearance).codeFontSize).toBe(13)
    })
  })

  it('exposes discovered Project, Global, and Native skills to Codex ($), Claude (/), and AGY (/) pickers', async () => {
    installOrchPreloadApi()
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          skills: [
            { name: 'dws', scope: 'native', source: 'Claude', description: 'DingTalk helper', path: '/root/.claude/skills/dws/SKILL.md' },
            { name: 'proj-audit', scope: 'project', description: 'Project audit', path: '/ws/.orch/skills/proj-audit/SKILL.md' }
          ]
        }),
        { status: 200 }
      )
    ) as typeof fetch
    try {
      const discovered = await window.api.skills.discover({ cwd: '/ws' })
      expect(discovered.skills).toHaveLength(2)
      for (const agent of ['codex', 'claude', 'antigravity', 'opencode'] as const) {
        expect(
          discovered.skills.every((s) => isNativeChatSkillForAgent(agent, s, discovered))
        ).toBe(true)
      }
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('produces valid <= 64-char PTY session IDs compatible with /api/ws/terminal', () => {
    const id = orchPanePtyId(
      'ff85ad06-ab16-4d29-96d9-4c7a587fb346',
      'bfd244f8-24a3-4dba-af57-cecebcbc4ace'
    )
    expect(id.length).toBeLessThanOrEqual(64)
    expect(id).toMatch(/^[A-Za-z0-9_.-]{1,64}$/)
  })

  it('populates harness-first agentSession.agents, filters modelCatalog/options by harness, and handles paused-project send echo + notice', async () => {
    setActiveOrchProjectId('paused-demo', false)
    installOrchPreloadApi()
    const origFetch = globalThis.fetch
    const commandBodies: Array<Record<string, unknown>> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return new Response(
          JSON.stringify({
            ok: true,
            active_project_id: 'paused-demo',
            projects: [
              {
                id: 'paused-demo',
                name: 'paused-demo',
                workspace: '/tmp/paused-demo',
                run_id: 'r1',
                run_dir: '/tmp/paused-demo/.orch/runs/paused-demo/r1',
                is_git: false,
                branch: '',
                paused: true,
                has_orch_run: true,
                mode: 'local',
                roster: [
                  {
                    id: 'manager',
                    display: 'Manager',
                    role: 'manager',
                    group: 'manager',
                    order_key: [0, 0, 'manager'],
                    tier: 'deep',
                    status: 'idle',
                    model: 'agy.gemini-4-neon-high',
                    backend: 'agy',
                    effort: 'high',
                    paired_with: '',
                    unread: 0
                  }
                ]
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('api/hub/accounts')) {
        return new Response(
          JSON.stringify({
            ok: true,
            providers: [
              { backend: 'claude', label: 'Claude', installed: true, binary_path: 'claude', version: '2', logged_in: true, active_account_id: 'default', accounts: [] },
              { backend: 'codex', label: 'Codex', installed: true, binary_path: 'codex', version: '1', logged_in: true, active_account_id: 'default', accounts: [] },
              { backend: 'opencode', label: 'OpenCode', installed: true, binary_path: 'opencode', version: '1', logged_in: true, active_account_id: 'default', accounts: [] },
              { backend: 'agy', label: 'AGY', installed: true, binary_path: 'agy', version: '1', logged_in: true, active_account_id: 'default', accounts: [] },
              { backend: 'qwen', label: 'Qwen', installed: true, binary_path: 'qwen', version: '1', logged_in: true, active_account_id: 'default', accounts: [] },
              { backend: 'qoder', label: 'Qoder', installed: true, binary_path: 'qodercli', version: '1', logged_in: true, active_account_id: 'default', accounts: [] }
            ],
            channels: []
          }),
          { status: 200 }
        )
      }
      if (url.includes('api/models')) {
        return new Response(
          JSON.stringify({
            models: [
              { id: 'claude.opus-4-6', label: 'Claude Opus 4.6', backend: 'claude', model: 'opus-4-6', efforts: ['medium', 'high'] },
              { id: 'codex.gpt-5.4', label: 'GPT 5.4', backend: 'codex', model: 'gpt-5.4', efforts: ['medium', 'high'] },
              { id: 'agy.gemini-4-neon-high', label: 'Gemini 4 Neon High', backend: 'agy', model: 'gemini-4-neon-high', efforts: ['high'] },
              { id: 'qwen.qwen4-max', label: 'Qwen 4 Max', backend: 'qwen', model: 'qwen4-max', efforts: ['medium'] },
              { id: 'qoder.qoder-1', label: 'Qoder 1', backend: 'qoder', model: 'qoder-1', efforts: ['medium'] }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('api/command')) {
        commandBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, skills: [] }), { status: 200 })
    }) as typeof fetch

    try {
      await refreshOrchHubWorkspaces()

      // 1. Capabilities + nativeChatProviders
      const st = await window.api.runtime.getStatus()
      expect(st.capabilities).toContain(MANAGED_RUNTIME_INSTALL_RUNTIME_CAPABILITY)
      expect(st.capabilities).toContain(AGENT_SESSION_COHERENT_MODEL_CATALOG_CAPABILITY)
      const settings = await window.api.settings.get()
      expect(settings.nativeChatProviders).toMatchObject({
        claude: true,
        codex: true,
        opencode: true,
        antigravity: true,
        'qwen-code': true,
        qoder: true
      })

      // 2. agentSession.agents lists all 6 harnesses with managedRuntime + capabilities
      const agentsRes = await window.api.runtime.call({
        method: 'agentSession.agents',
        params: {}
      })
      expect(agentsRes.ok).toBe(true)
      const agentsList = agentsRes.ok
        ? ((agentsRes.result as { agents: Array<{ agent: string; managedRuntime?: boolean }> }).agents ?? [])
        : []
      expect(agentsList.map((a) => a.agent)).toEqual([
        'claude',
        'codex',
        'opencode',
        'antigravity',
        'qwen-code',
        'qoder'
      ])
      expect(agentsList.every((a) => a.managedRuntime === true)).toBe(true)

      // 3. modelCatalog filters strictly by requested harness
      const codexCat = await window.api.runtime.call({
        method: 'agentSession.modelCatalog',
        params: { sessionId: 'orch:paused-demo:manager', agent: 'codex' }
      })
      expect(codexCat.ok).toBe(true)
      const codexModels = codexCat.ok
        ? ((codexCat.result as { models: Array<{ id: string }> }).models ?? [])
        : []
      expect(codexModels.map((m) => m.id)).toEqual(['codex.gpt-5.4'])

      // 4. setTargetSelection switches harness + model via SwitchModel
      await window.api.runtime.call({
        method: 'agentSession.setTargetSelection',
        params: {
          envelope: { sessionId: 'orch:paused-demo:manager' },
          targetSelection: { agent: 'qwen-code', options: { model: 'qwen.qwen4-max', effort: 'medium' } }
        }
      })
      expect(commandBodies.at(-1)).toMatchObject({
        type: 'SwitchModel',
        agent: 'manager',
        model: 'qwen.qwen4-max',
        effort: 'medium'
      })

      // 5. Paused-project send immediately echoes user message + paused/queued inline notice
      const frames: unknown[] = []
      const sub = await window.api.runtime.subscribe(
        { method: 'agentSession.subscribe', params: { sessionId: 'orch:paused-demo:manager' } },
        (frame) => frames.push(frame)
      )
      await window.api.runtime.call({
        method: 'agentSession.send',
        params: {
          envelope: {
            sessionId: 'orch:paused-demo:manager',
            clientOperationId: 'paused_op_1',
            expectedRuntimeFence: 1,
            payloadFingerprint: 'fp_paused'
          },
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Queued while paused' }] }
        }
      })
      const histRes = await window.api.runtime.call({
        method: 'agentSession.history',
        params: { sessionId: 'orch:paused-demo:manager', direction: 'tail' }
      })
      expect(histRes.ok).toBe(true)
      const histItems = histRes.ok
        ? ((histRes.result as { page: { items: Array<{ body: { kind: string; text?: string; blocks?: Array<{ text?: string }> } }> } }).page.items ?? [])
        : []
      expect(histItems.some((it) => it.body.kind === 'message' && it.body.blocks?.[0]?.text === 'Queued while paused')).toBe(true)
      expect(
        histItems.some(
          (it) =>
            it.body.kind === 'status' &&
            typeof it.body.text === 'string' &&
            it.body.text.includes('Project is paused — message queued for Manager')
        )
      ).toBe(true)
      sub.unsubscribe()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('wires Phase 2 orch-view::* center tab entities as virtual non-disk editor tabs, exposes Right-Sidebar Inspector, and renders the 4-button workbench launch bar', async () => {
    expect(buildOrchCenterViewEntityId('board')).toBe('orch-view::board')
    expect(buildOrchCenterViewEntityId('rubrics', 'a1')).toBe('orch-view::rubrics:a1')
    expect(buildOrchCenterViewEntityId('mirror', 'worker-1', 'a1')).toBe(
      'orch-view::mirror:worker-1?assignment=a1'
    )
    expect(buildOrchCenterViewEntityId('log', 'manager')).toBe('orch-view::log:manager')

    expect(parseOrchCenterViewEntityId('orch-view::board')).toMatchObject({
      kind: 'board',
      title: 'Assignment Board',
      language: 'orch-view-board'
    })
    expect(parseOrchCenterViewEntityId('orch-view::rubrics:a1')).toMatchObject({
      kind: 'rubrics',
      targetId: 'a1',
      title: 'Rubrics',
      language: 'orch-view-rubrics'
    })
    expect(parseOrchCenterViewEntityId('orch-view::mirror:worker-1?assignment=a1')).toMatchObject({
      kind: 'mirror',
      targetId: 'worker-1',
      assignmentId: 'a1',
      title: 'Mirror',
      language: 'orch-view-mirror'
    })
    expect(parseOrchCenterViewEntityId('orch-view::log:manager')).toMatchObject({
      kind: 'log',
      targetId: 'manager',
      title: 'Message Log',
      language: 'orch-view-log'
    })
    expect(parseOrchCenterViewEntityId('README.md')).toBeNull()

    // Virtual file guard keeps orch-view::* out of disk file watches and git status lookups
    expect(isVirtualEditorFile({ mode: 'edit', filePath: 'orch-view::board' })).toBe(true)
    expect(isVirtualEditorFile({ mode: 'edit', filePath: '/ws/README.md' })).toBe(false)

    // Right-sidebar default activity items include Explorer, Git Changes, and Inspector
    const activityItems = getDefaultRightSidebarActivityItems({
      t: ((_k: string, fallback?: string) => fallback ?? '') as never,
      explorerShortcut: '',
      sourceControlShortcut: '',
      checksShortcut: '',
      portsShortcut: ''
    })
    expect(activityItems.map((it) => it.id)).toEqual([
      'explorer',
      'source-control',
      'orch-inspector'
    ])

    // OrchTeamRosterSection renders the 2-button primary workbench launch bar (Board + Rubrics; Mirror/Log moved to AppRail)
    const { unmount } = render(<OrchTeamRosterSection />)
    expect(screen.getByTestId('orch-workbench-launch-bar')).toBeTruthy()
    expect(screen.getByTestId('orch-launch-board').textContent).toContain('Board')
    expect(screen.getByTestId('orch-launch-rubrics').textContent).toContain('Rubrics')
    expect(screen.queryByTestId('orch-launch-mirror')).toBeNull()
    expect(screen.queryByTestId('orch-launch-log')).toBeNull()
    unmount()
  })
})
