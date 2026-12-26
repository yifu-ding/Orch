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

  it('builds deterministic roster from raw /api/state snapshot', () => {
    const roster = buildRosterFromStateSnapshot({
      agents: {
        monitor: { id: 'monitor', role: 'monitor', lifecycle: 'open', choice: { backend: 'agy', model: 'flash' } },
        'worker-1': { id: 'worker-1', role: 'worker', tier: 'deep', lifecycle: 'open', choice: { backend: 'claude', model: 'opus' } },
        manager: { id: 'manager', role: 'manager', lifecycle: 'open', choice: { backend: 'codex', model: 'gpt-5.4' } }
      }
    })
    expect(roster.map((r) => r.id)).toEqual(['manager', 'worker-1', 'monitor'])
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
        type: 'Chat',
        target: 'manager',
        text: 'Check experiment results',
        delivery_preference: 'steer',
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
        type: 'CancelTurn',
        agent: 'worker-1'
      })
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
})
