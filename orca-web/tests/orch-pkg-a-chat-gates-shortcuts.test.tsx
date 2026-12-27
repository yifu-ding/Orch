import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import {
  clearOrchAgentSeenStorageForTests,
  createOrchRuntimeApi,
  getOrchAgentSeenRecord,
  resetOrchOptimisticGateStateForTests
} from '../src/renderer/src/web/orch-bridge/orch-chat-runtime'
import {
  getOrchHubSnapshot,
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import { OrchNeedsYouBar } from '../src/renderer/src/web/orch-ui/phase2/OrchNeedsYouBar'
import { OrchInspectorPanel } from '../src/renderer/src/web/orch-ui/phase2/OrchInspectorPanel'
import {
  nativeChatInstallSlotState,
  useNativeChatInstallSlot
} from '../src/renderer/src/components/native-chat/host-access/NativeChatInstallSlot'
import { useNativeChatHostPermissionGate } from '../src/renderer/src/components/native-chat/host-access/use-native-chat-host-permission-gate'
import {
  ORCH_PAUSED_COMPOSER_NOTICE_COPY,
  useNativeChatHostSendGate
} from '../src/renderer/src/components/native-chat/host-access/use-native-chat-host-send-gate'
import { createCliApi } from '../src/renderer/src/web/preload-api/host-capabilities/web-cli-api'
import { respondToStructuredAgentSessionPrompt } from '../src/renderer/src/components/native-chat/prompts/structured-agent-session-prompt-response'
import { NativeChatQuestionCard } from '../src/renderer/src/components/native-chat/prompts/NativeChatQuestionCard'
import { encodeQuestionOptionId } from '../src/shared/agent-session/requests/prompts/question-option-id'
import {
  isReservedNativeBrowserShortcut,
  isWebBrowserShellMode
} from '../src/renderer/src/lib/keyboard/shortcut-platform'
import {
  addAppKeyListener,
  installAppKeyboardRouter,
  removeAppKeyListener
} from '../src/renderer/src/lib/keyboard/app-keyboard-router'
import {
  createBareOrShiftOnlyKeybindingMatcher,
  dispatchLazyAppActions
} from '../src/renderer/src/hooks/app-commands/global-keybinding-fast-path'
import { createSecondaryWindowShortcutRouter } from '../src/renderer/src/hooks/app-commands/secondary-window-shortcut-routing'
import { handleTerminalWorkspaceKeyDown } from '../src/renderer/src/components/terminal/keyboard-shortcuts/terminal-workspace-keydown'
import {
  activateTabNumberShortcut,
  shouldBypassBrowserTabNumberShortcut
} from '../src/renderer/src/lib/keyboard/tab-number-shortcuts'
import { getWebKeybindingSnapshot } from '../src/renderer/src/web/preload-api/keybindings/web-keybindings-api'

type MockBody = Record<string, unknown>

function jsonResponse(body: MockBody, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeWorkspacesPayload(projectId: string, opts?: { paused?: boolean; unread?: number }) {
  const paused = opts?.paused ?? true
  const unread = opts?.unread ?? 2
  return {
    ok: true,
    active_project_id: projectId,
    projects: [
      {
        id: projectId,
        name: projectId,
        workspace: `/tmp/${projectId}`,
        run_id: '20261226-100000',
        run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261226-100000`,
        is_git: true,
        branch: 'main',
        paused,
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
            model: 'claude-opus-4-6',
            backend: 'claude',
            effort: 'high',
            paired_with: '',
            unread
          },
          {
            id: 'worker-1',
            display: 'worker-1',
            role: 'worker',
            group: 'workers',
            order_key: [1, 0, 'worker-1'],
            tier: 'fast',
            status: 'working',
            model: 'gpt-5.4',
            backend: 'codex',
            effort: 'medium',
            paired_with: 'critic-1',
            unread: 1
          }
        ]
      }
    ]
  }
}

function makeStatePayload(
  projectId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    version: 2,
    rev: 20,
    paused: true,
    run: {
      id: '20261226-100000',
      project: projectId,
      run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261226-100000`
    },
    agents: {
      manager: {
        id: 'manager',
        display: 'Manager',
        role: 'manager',
        status: 'idle',
        unread: 2,
        choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'high' }
      },
      'worker-1': {
        id: 'worker-1',
        role: 'worker',
        tier: 'fast',
        status: 'working',
        unread: 1,
        choice: { backend: 'codex', model: 'gpt-5.4', effort: 'medium' }
      }
    },
    discussions: {},
    gates: {
      g_q1: {
        id: 'g_q1',
        kind: 'question',
        agent: 'manager',
        answerer: 'user',
        text: 'Which statistical test should Table 1 report?',
        options: [
          'Two-sided Wilcoxon signed-rank (Recommended)',
          'Paired t-test',
          'Permutation test'
        ],
        recommended: 0,
        closed: 0,
        resolution: ''
      }
    },
    work_board: { flow_revision: 'rev-1', items: {} },
    rubrics: {},
    mirror_groups: {},
    ...overrides
  }
}

describe('Package A (Task 24) — Core Chat, Gates, Discussion & Browser Shortcuts', () => {
  const originalFetch = globalThis.fetch
  const win = window as unknown as {
    __ORCH_WEB_SHELL__?: boolean
    __ORCA_WEB_CLIENT__?: boolean
  }

  beforeEach(() => {
    win.__ORCH_WEB_SHELL__ = true
    win.__ORCA_WEB_CLIENT__ = true
    window.history.replaceState({}, '', '/proxy/8766/')
    clearOrchAgentSeenStorageForTests()
    resetOrchOptimisticGateStateForTests()
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    clearOrchAgentSeenStorageForTests()
    resetOrchOptimisticGateStateForTests()
    vi.restoreAllMocks()
  })

  it('#1 Pause UX: exposes non-blocking paused composer notice + Resume action, echoes paused sends with clear queue copy, and clears stagedTargetSelection unless queued', async () => {
    const projectId = 'pkg-a-pause'
    setActiveOrchProjectId(projectId, false)
    let isPaused = true
    let switchQueued = false
    const commands: Array<{ url: string; body: Record<string, unknown> }> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return jsonResponse(makeWorkspacesPayload(projectId, { paused: isPaused, unread: 0 }))
      }
      if (url.includes('/api/state')) {
        return jsonResponse(makeStatePayload(projectId, { paused: isPaused, gates: {} }))
      }
      if (url.includes('/api/models')) {
        return jsonResponse({
          models: [
            {
              id: 'codex.gpt-5.4',
              label: 'GPT-5.4',
              backend: 'codex',
              model: 'gpt-5.4',
              default_effort: 'high',
              efforts: ['medium', 'high']
            }
          ]
        })
      }
      if (url.includes('/api/live')) {
        return jsonResponse({ items: [], next: 0, more: false })
      }
      if (url.includes('/api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        commands.push({ url, body })
        if (body.type === 'ResumeRun') {
          isPaused = false
          return jsonResponse({ ok: true, shown: 'Run resumed' })
        }
        if (body.type === 'SwitchModel') {
          return jsonResponse(
            switchQueued
              ? {
                  ok: true,
                  shown: 'Model switch queued after current turn',
                  data: { queued: true }
                }
              : { ok: true, shown: 'Switched immediately' }
          )
        }
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ ok: true, skills: [] })
    }) as unknown as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)

    // 1a. Composer send-gate shows non-blocking paused banner with 1-click Resume
    const { result: sendGateHook, rerender: rerenderGate } = renderHook(() =>
      useNativeChatHostSendGate({ kind: 'local' }, 'claude', null)
    )
    expect(sendGateHook.current.sendBlockedReason).toBeNull()
    expect(sendGateHook.current.notice?.text).toBe(ORCH_PAUSED_COMPOSER_NOTICE_COPY)
    expect(sendGateHook.current.notice?.action?.label).toBe('Resume run')

    // 1b. Sending a chat message while paused queues cleanly with the required copy echoed in thread
    const runtime = createOrchRuntimeApi()
    await runtime.call!({
      method: 'agentSession.send',
      params: {
        envelope: {
          sessionId: `orch:${projectId}:manager`,
          clientOperationId: 'pause_send_1',
          expectedRuntimeFence: 1,
          payloadFingerprint: 'fp_1'
        },
        body: {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: 'Prepare ablation table when resumed' }]
        }
      }
    })

    expect(commands[0]?.url).toBe(`/proxy/8766/api/command?project=${projectId}`)
    expect(commands[0]?.body).toMatchObject({
      type: 'Chat',
      agent: 'manager',
      text: 'Prepare ablation table when resumed',
      delivery: 'send_next'
    })

    const hist = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId: `orch:${projectId}:manager`, direction: 'tail' }
    })
    expect(hist.ok).toBe(true)
    const items = hist.ok
      ? ((
          hist.result as {
            page: {
              items: Array<{
                body: { kind: string; text?: string; blocks?: Array<{ text?: string }> }
              }>
            }
          }
        ).page.items ?? [])
      : []
    expect(
      items.some(
        (it) =>
          it.body.kind === 'message' &&
          it.body.blocks?.[0]?.text === 'Prepare ablation table when resumed'
      )
    ).toBe(true)
    expect(
      items.some(
        (it) =>
          it.body.kind === 'status' &&
          typeof it.body.text === 'string' &&
          it.body.text.includes(
            'Run is paused — active turns finish normally; your message is queued and will dispatch when the run resumes'
          )
      )
    ).toBe(true)

    // 1c. setTargetSelection clears stagedTargetSelection immediately when idle, retains only when backend queues busy switch
    const immediateSwitch = await act(async () =>
      runtime.call!({
        method: 'agentSession.setTargetSelection',
        params: {
          envelope: { sessionId: `orch:${projectId}:manager` },
          targetSelection: { agent: 'codex', options: { model: 'codex.gpt-5.4', effort: 'high' } }
        }
      })
    )
    expect(immediateSwitch.ok).toBe(true)
    const immediateVal = immediateSwitch.ok
      ? (immediateSwitch.result as { value: { stagedTargetSelection: unknown } }).value
      : null
    expect(immediateVal?.stagedTargetSelection).toBeNull()

    switchQueued = true
    const busySwitch = await act(async () =>
      runtime.call!({
        method: 'agentSession.setTargetSelection',
        params: {
          envelope: { sessionId: `orch:${projectId}:worker-1` },
          targetSelection: { agent: 'codex', options: { model: 'codex.gpt-5.4', effort: 'high' } }
        }
      })
    )
    expect(busySwitch.ok).toBe(true)
    const busyVal = busySwitch.ok
      ? (busySwitch.result as { value: { stagedTargetSelection: { agent?: string } | null } }).value
      : null
    expect(busyVal?.stagedTargetSelection?.agent).toBe('codex')

    // 1d. Clicking Resume run action clears paused composer notice
    await act(async () => {
      sendGateHook.current.notice?.action?.onClick()
    })
    rerenderGate()
    await waitFor(() => {
      expect(sendGateHook.current.notice).toBeNull()
    })
  })

  it('#2 Question answer in chat: supports agentSession.respondPrompt & respondToQuestion (options, free text, legacy encoded optionId, and Discuss) and resolves inline + top bar immediately', async () => {
    const projectId = 'pkg-a-questions'
    setActiveOrchProjectId(projectId, false)
    const stateRef = {
      current: makeStatePayload(projectId, {
        gates: {
          g_opt: {
            id: 'g_opt',
            kind: 'question',
            agent: 'manager',
            answerer: 'user',
            text: 'Pick chart palette',
            options: ['Okabe-Ito (Recommended)', 'Grayscale'],
            closed: 0
          },
          g_txt: {
            id: 'g_txt',
            kind: 'question',
            agent: 'manager',
            answerer: 'user',
            text: 'Enter figure caption prefix',
            options: [],
            closed: 0
          },
          g_legacy: {
            id: 'g_legacy',
            kind: 'question',
            agent: 'manager',
            answerer: 'user',
            text: 'Legacy encoded free-text question',
            options: ['Default'],
            closed: 0
          },
          g_disc: {
            id: 'g_disc',
            kind: 'question',
            agent: 'manager',
            answerer: 'user',
            text: 'Discuss stage split?',
            options: ['Yes', 'No'],
            closed: 0
          }
        }
      })
    }
    const commands: Array<Record<string, unknown>> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return jsonResponse(makeWorkspacesPayload(projectId, { paused: false, unread: 0 }))
      }
      if (url.includes('/api/state')) {
        // Deliberately simulate a lagging / TTL-cached state snapshot to prove optimistic resolution
        return jsonResponse(stateRef.current)
      }
      if (url.includes('/api/live')) {
        return jsonResponse({ items: [], next: 0, more: false })
      }
      if (url.includes('/api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        commands.push(body)
        return jsonResponse({ ok: true, shown: 'Answered' })
      }
      return jsonResponse({ ok: true })
    }) as unknown as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)

    const runtime = createOrchRuntimeApi()
    // Ensure manager session exists and syncs the 4 open gates
    await runtime.call!({
      method: 'agentSession.ensure',
      params: { sessionId: `orch:${projectId}:manager` }
    })

    // Render top NeedsYou bar to verify inline chat answers also clear NeedsYou bar immediately
    render(<OrchNeedsYouBar projectId={projectId} />)
    expect(screen.getByTestId('orch-needs-you-bar').textContent).toContain('Needs you · 4')

    // 2a. Direct agentSession.respondPrompt with Orca AgentSessionQuestionAnswer (`optionIds`)
    const resOpt = await act(async () =>
      runtime.call!({
        method: 'agentSession.respondPrompt',
        params: {
          envelope: { sessionId: `orch:${projectId}:manager` },
          itemId: 'question:g_opt',
          answers: [{ questionId: 'g_opt', optionIds: ['1'] }]
        }
      })
    )
    expect(resOpt.ok).toBe(true)
    expect(commands[0]).toMatchObject({
      type: 'GateAnswer',
      gate_id: 'g_opt',
      option: 1
    })

    // 2b. respondToStructuredAgentSessionPrompt (`other` free text) -> agentSession.respondToQuestion
    const mutateSpy = vi.fn(
      async (method: string, _fp: string, fields: Record<string, unknown>) => {
        const rpc = await runtime.call!({
          method,
          params: {
            envelope: { sessionId: `orch:${projectId}:manager` },
            ...fields
          }
        })
        return rpc.ok ? (rpc.result as { value: unknown }).value : null
      }
    )
    await act(async () => {
      await respondToStructuredAgentSessionPrompt({
        item: {
          itemId: 'question:g_txt',
          revision: 1,
          sequence: 1,
          observedAt: Date.now(),
          turnScope: { kind: 'thread' },
          body: {
            kind: 'question',
            question: 'Enter figure caption prefix',
            options: [],
            freeTextQuestionId: 'g_txt',
            freeTextInput: { allowEmpty: false, placeholder: 'Type an answer…' },
            resolution: {
              state: 'pending',
              selectedOptionId: null,
              resolvedBy: null,
              resolvedAt: null
            }
          }
        },
        response: {
          kind: 'answers',
          answers: [{ questionId: 'g_txt', optionIds: [], other: 'Supplementary Figure S' }]
        },
        action: {
          target: { kind: 'local' },
          write: vi.fn() as never,
          mutate: mutateSpy as never
        }
      })
    })
    expect(commands[1]).toMatchObject({
      type: 'GateAnswer',
      gate_id: 'g_txt',
      text: 'Supplementary Figure S'
    })

    // 2c. Legacy packed optionId (`encodeQuestionOptionId`)
    await act(async () => {
      await runtime.call!({
        method: 'agentSession.respondPrompt',
        params: {
          envelope: { sessionId: `orch:${projectId}:manager` },
          itemId: 'question:g_legacy',
          optionId: encodeQuestionOptionId('g_legacy', 'Decoded typed answer')
        }
      })
    })
    expect(commands[2]).toMatchObject({
      type: 'GateAnswer',
      gate_id: 'g_legacy',
      text: 'Decoded typed answer'
    })

    // 2d. Inline question card Discuss button -> GateAnswer({ gate_id, discuss: true })
    const onDiscuss = vi.fn(async () => {
      await runtime.call!({
        method: 'agentSession.respondPrompt',
        params: {
          envelope: { sessionId: `orch:${projectId}:manager` },
          itemId: 'question:g_disc',
          optionId: 'discuss'
        }
      })
    })
    render(
      <NativeChatQuestionCard
        prompt={{
          questions: [
            {
              question: 'Discuss stage split?',
              options: [{ label: 'Yes' }, { label: 'No' }],
              multiSelect: false
            }
          ]
        }}
        onAnswer={() => {}}
        onDiscuss={() => void onDiscuss()}
      />
    )
    fireEvent.click(screen.getByTestId('orch-inline-question-discuss'))
    await waitFor(() => {
      expect(commands[3]).toMatchObject({
        type: 'GateAnswer',
        gate_id: 'g_disc',
        discuss: true
      })
    })

    // All 4 gates resolved optimistically in both chat items and OrchNeedsYouBar even before state.json changed!
    await waitFor(() => {
      expect(screen.queryByTestId('orch-needs-you-bar')).toBeNull()
    })

    const pageRes = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId: `orch:${projectId}:manager`, direction: 'tail' }
    })
    const allResolved =
      pageRes.ok &&
      (
        pageRes.result as {
          page: { items: Array<{ body: { kind: string; resolution?: { state: string } } }> }
        }
      ).page.items
        .filter((i) => i.body.kind === 'question')
        .every((i) => i.body.resolution?.state === 'resolved')
    expect(allResolved).toBe(true)
  })

  it('#3 Chat history pagination beyond 500 lines & post-refresh unread badge sync in localStorage', async () => {
    const projectId = 'pkg-a-history'
    setActiveOrchProjectId(projectId, false)
    let serverUnread = 2
    const liveUrls: string[] = []

    const all700Lines = Array.from({ length: 700 }, (_, i) => ({
      n: i,
      at: 1735200000 + i,
      k: i % 10 === 0 ? 'tool' : 'text',
      s: i % 10 === 0 ? `pytest -q step_${i}` : `Historical line #${i}`
    }))

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return jsonResponse(makeWorkspacesPayload(projectId, { paused: false, unread: serverUnread }))
      }
      if (url.includes('/api/state')) {
        return jsonResponse(
          makeStatePayload(projectId, {
            paused: false,
            gates: {},
            agents: {
              manager: {
                id: 'manager',
                display: 'Manager',
                role: 'manager',
                status: 'idle',
                unread: serverUnread,
                choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'high' }
              }
            }
          })
        )
      }
      if (url.includes('/api/live')) {
        liveUrls.push(url)
        const parsed = new URL(url, 'http://127.0.0.1')
        const tail = Number(parsed.searchParams.get('tail') ?? '500')
        const beforeRaw = parsed.searchParams.get('before')
        const end = beforeRaw !== null ? Number(beforeRaw) : all700Lines.length
        const start = Math.max(0, end - tail)
        const slice = all700Lines.slice(start, end)
        return jsonResponse({
          items: slice,
          next: end,
          more: start > 0
        })
      }
      return jsonResponse({ ok: true, skills: [] })
    }) as unknown as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)
    expect(getOrchHubSnapshot().activeProject?.roster[0]?.unread).toBe(2)

    const runtime = createOrchRuntimeApi()

    // 3a. Initial tail load fetches /api/live?agent=manager&tail=500 (lines 200..699, more: true)
    const tailRes = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId: `orch:${projectId}:manager`, direction: 'tail' }
    })
    expect(tailRes.ok).toBe(true)
    const tailPage = tailRes.ok
      ? (
          tailRes.result as {
            page: {
              hasOlder: boolean
              window: { oldest: { sequence: number } | null }
              items: Array<{ itemId: string; sequence: number }>
            }
          }
        ).page
      : null
    expect(tailPage?.hasOlder).toBe(true)
    expect(tailPage?.items.length).toBe(500)
    expect(liveUrls[0]).toBe(`/proxy/8766/api/live?project=${projectId}&agent=manager&tail=500`)
    const initialOldestSeq = tailPage!.window.oldest!.sequence

    // 3b. Loading older history (`direction: 'before'`) fetches /api/live?...&tail=500&before=200 and prepends lines 0..199
    const beforeRes = await runtime.call!({
      method: 'agentSession.history',
      params: {
        sessionId: `orch:${projectId}:manager`,
        direction: 'before',
        cursor: { epoch: '1', sequence: initialOldestSeq }
      }
    })
    expect(beforeRes.ok).toBe(true)
    const beforePage = beforeRes.ok
      ? (
          beforeRes.result as {
            page: {
              hasOlder: boolean
              window: { oldest: { sequence: number } | null }
              items: Array<{ itemId: string; sequence: number }>
            }
          }
        ).page
      : null
    expect(liveUrls[1]).toBe(
      `/proxy/8766/api/live?project=${projectId}&agent=manager&tail=500&before=200`
    )
    expect(beforePage?.items.length).toBe(700)
    expect(beforePage?.hasOlder).toBe(false)
    expect(beforePage!.window.oldest!.sequence).toBeLessThan(initialOldestSeq)

    // 3c. Post-refresh unread sync: subscribing/viewing manager chat clears unread and persists seen baseline in localStorage
    const sub = await runtime.subscribe!(
      {
        method: 'agentSession.subscribe',
        params: { sessionId: `orch:${projectId}:manager` }
      },
      () => {}
    )
    expect(getOrchHubSnapshot().activeProject?.roster[0]?.unread).toBe(0)
    expect(getOrchAgentSeenRecord(projectId, 'manager')?.seenUnreadBaseline).toBe(2)

    // Unsubscribe (simulating browser page unload before refresh) while backend STILL reports unread: 2
    sub.unsubscribe()
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)
    // Stale unread: 2 does NOT falsely reappear after refresh!
    expect(getOrchHubSnapshot().activeProject?.roster[0]?.unread).toBe(0)

    // When a brand-new message arrives after refresh (backend unread increments from 2 -> 3), effective unread shows 1!
    serverUnread = 3
    await refreshOrchProjectState(projectId)
    expect(getOrchHubSnapshot().activeProject?.roster[0]?.unread).toBe(1)
  })

  it('#4 & #15 Host-CLI install probing bypass: never blocks composer on "Checking whether Claude is ready on this host…"', async () => {
    // 4a. Pure state reducer returns { kind: 'none' } immediately in Web shell even for pending/unknown observations
    expect(nativeChatInstallSlotState({ kind: 'pending' }, 'strip')).toEqual({ kind: 'none' })
    expect(
      nativeChatInstallSlotState(
        {
          kind: 'active',
          subject: { target: { kind: 'local' }, runtimeId: null, agent: 'claude' },
          snapshot: { kind: 'unknown' },
          removable: false
        },
        'hero'
      )
    ).toEqual({ kind: 'none' })

    // 4b. Hook useNativeChatInstallSlot returns { kind: 'none' } & null sendBlockedReason immediately
    const { result: slotHook } = renderHook(() =>
      useNativeChatInstallSlot(
        {
          target: { kind: 'local' },
          agent: 'claude',
          isVisible: true,
          sessionId: 'orch:nature:manager'
        },
        'strip',
        true,
        null
      )
    )
    expect(slotHook.current.slot).toEqual({ kind: 'none' })
    expect(slotHook.current.sendBlockedReason).toBeNull()
    expect(slotHook.current.unavailableHint).toBeUndefined()

    // 4c. Host permission gate also returns open immediately in Web shell
    const { result: permHook } = renderHook(() =>
      useNativeChatHostPermissionGate({ kind: 'local' }, 'claude', 'Claude')
    )
    expect(permHook.current).toEqual({ sendBlockedReason: null, notice: null })

    // 4d. createCliApi resolves ready/none immediately
    const cliStatus = (await createCliApi().getInstallStatus!()) as unknown as {
      kind?: string
      ready?: boolean
      state?: string
    }
    expect(cliStatus.kind).toBe('none')
    expect(cliStatus.ready).toBe(true)
    expect(cliStatus.state).toBe('installed')
  })

  it('#16 & #17 Apply Discussion: provides optional message input (empty or custom text) and immediately clears BOTH OrchNeedsYouBar and OrchInspectorPanel without waiting for refresh', async () => {
    const projectId = 'pkg-a-discuss'
    setActiveOrchProjectId(projectId, false)

    // Backend intentionally keeps returning stale TTL-cached open discussion + open gate on /api/state!
    const staleOpenSnapshot = makeStatePayload(projectId, {
      rev: 33,
      paused: false,
      discussions: {
        manager: { phase: 'open', question_ids: ['g_q1'] }
      }
    })
    const commands: Array<Record<string, unknown>> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/hub/workspaces')) {
        return jsonResponse(makeWorkspacesPayload(projectId, { paused: false, unread: 0 }))
      }
      if (url.includes('/api/state')) {
        return jsonResponse(staleOpenSnapshot)
      }
      if (url.includes('/api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        commands.push(body)
        return jsonResponse({
          ok: true,
          shown: 'Applied',
          confirmed: { closed_gates: ['g_q1'], discussion: null }
        })
      }
      return jsonResponse({ ok: true })
    }) as unknown as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)

    // Case A: Apply Discussion from OrchInspectorPanel with empty optional message ("")
    const view1 = render(
      <div>
        <OrchNeedsYouBar projectId={projectId} />
        <OrchInspectorPanel projectId={projectId} />
      </div>
    )

    expect(screen.getByTestId('orch-needs-you-bar')).toBeTruthy()
    expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Discussion')
    const inspectorInput = screen.getByTestId(
      'orch-inspector-discussion-apply-input'
    ) as HTMLInputElement
    expect(inspectorInput.value).toBe('')

    fireEvent.click(screen.getByTestId('orch-inspector-discussion-apply'))

    await waitFor(() => {
      // BOTH top NeedsYou bar and Inspector discussion/gate state cleared immediately despite stale /api/state!
      expect(screen.queryByTestId('orch-needs-you-bar')).toBeNull()
      expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Live')
    })
    expect(commands[0]).toMatchObject({
      type: 'DiscussionApply',
      agent: 'manager',
      text: ''
    })
    view1.unmount()

    // Case B: Apply Discussion from OrchNeedsYouBar popover with custom message instructions
    resetOrchOptimisticGateStateForTests()
    await refreshOrchProjectState(projectId)

    render(
      <div>
        <OrchNeedsYouBar projectId={projectId} />
        <OrchInspectorPanel projectId={projectId} />
      </div>
    )

    expect(screen.getByTestId('orch-needs-you-bar')).toBeTruthy()
    expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Discussion')

    fireEvent.click(screen.getByTestId('orch-needs-you-apply-discussion-trigger'))
    const barInput = await screen.findByTestId('orch-needs-you-discussion-apply-input')
    fireEvent.change(barInput, {
      target: { value: '  Use Wilcoxon signed-rank and regenerate Table 1  ' }
    })
    fireEvent.click(screen.getByTestId('orch-needs-you-discussion-apply-submit'))

    await waitFor(() => {
      expect(screen.queryByTestId('orch-needs-you-bar')).toBeNull()
      expect(screen.getByTestId('orch-inspector-mode-badge').textContent).toBe('Live')
    })
    expect(commands[1]).toMatchObject({
      type: 'DiscussionApply',
      agent: 'manager',
      text: 'Use Wilcoxon signed-rank and regenerate Table 1'
    })
  })

  it('#7 & #22 Browser shortcuts in Web mode: never calls preventDefault() on Cmd/Ctrl+R (refresh) or Cmd/Ctrl+1..9 (browser tab switching)', () => {
    expect(isWebBrowserShellMode()).toBe(true)

    // 6a. Reserved shortcut detector identifies Cmd/Ctrl+R and Cmd/Ctrl+1..9, while allowing app chords like Cmd+B / Cmd+K / Alt+1
    expect(
      isReservedNativeBrowserShortcut({ key: 'r', code: 'KeyR', metaKey: true, ctrlKey: false })
    ).toBe(true)
    expect(
      isReservedNativeBrowserShortcut({ key: 'r', code: 'KeyR', metaKey: false, ctrlKey: true })
    ).toBe(true)
    expect(
      isReservedNativeBrowserShortcut({
        key: 'R',
        code: 'KeyR',
        metaKey: true,
        shiftKey: true
      })
    ).toBe(true)
    for (let digit = 1; digit <= 9; digit++) {
      expect(
        isReservedNativeBrowserShortcut({
          key: String(digit),
          code: `Digit${digit}`,
          metaKey: true
        })
      ).toBe(true)
      expect(
        isReservedNativeBrowserShortcut({
          key: String(digit),
          code: `Digit${digit}`,
          ctrlKey: true
        })
      ).toBe(true)
    }
    expect(
      isReservedNativeBrowserShortcut({ key: 'b', code: 'KeyB', metaKey: true })
    ).toBe(false)
    expect(
      isReservedNativeBrowserShortcut({ key: '2', code: 'Digit2', altKey: true })
    ).toBe(false)

    // 6b. Central AppKeyboardRouter drops Cmd/Ctrl+R and Cmd+2 before any registered app listener can preventDefault()
    installAppKeyboardRouter(window)
    const appListener = vi.fn((e: KeyboardEvent) => e.preventDefault())
    addAppKeyListener('keydown', appListener)
    try {
      const cmdR = new KeyboardEvent('keydown', {
        key: 'r',
        code: 'KeyR',
        metaKey: true,
        bubbles: true,
        cancelable: true
      })
      window.dispatchEvent(cmdR)
      expect(cmdR.defaultPrevented).toBe(false)
      expect(appListener).not.toHaveBeenCalled()

      const ctrlR = new KeyboardEvent('keydown', {
        key: 'r',
        code: 'KeyR',
        ctrlKey: true,
        bubbles: true,
        cancelable: true
      })
      window.dispatchEvent(ctrlR)
      expect(ctrlR.defaultPrevented).toBe(false)

      const cmd2 = new KeyboardEvent('keydown', {
        key: '2',
        code: 'Digit2',
        metaKey: true,
        bubbles: true,
        cancelable: true
      })
      window.dispatchEvent(cmd2)
      expect(cmd2.defaultPrevented).toBe(false)
      expect(appListener).not.toHaveBeenCalled()

      // Non-reserved app shortcut (Cmd+B) still reaches app listeners normally
      const cmdB = new KeyboardEvent('keydown', {
        key: 'b',
        code: 'KeyB',
        metaKey: true,
        bubbles: true,
        cancelable: true
      })
      window.dispatchEvent(cmdB)
      expect(appListener).toHaveBeenCalledTimes(1)
    } finally {
      removeAppKeyListener('keydown', appListener)
    }

    // 6c. Fast-path, lazy action dispatcher (tab.rename), secondary router, terminal workspace keydown, and tab-number shortcuts all pass through without preventDefault()
    const canSkip = createBareOrShiftOnlyKeybindingMatcher('darwin')
    expect(
      canSkip(
        {
          key: 'r',
          code: 'KeyR',
          metaKey: true,
          target: document.body,
          defaultPrevented: false,
          preventDefault: () => {}
        },
        undefined,
        []
      )
    ).toBe(true)

    const renameSpy = vi.fn(() => true)
    const renamed = dispatchLazyAppActions(
      ['tab.rename'],
      () => true,
      () => new Map([['tab.rename', renameSpy]])
    )
    expect(renamed).toBe(false)
    expect(renameSpy).not.toHaveBeenCalled()

    const secondaryRouter = createSecondaryWindowShortcutRouter(vi.fn())
    const secCmd2 = new KeyboardEvent('keydown', {
      key: '2',
      code: 'Digit2',
      metaKey: true,
      cancelable: true
    })
    secondaryRouter(secCmd2, null, {
      keybindings: {},
      terminalShortcutPolicy: 'orca-first',
      floatingWorkspaceShortcutsActive: false,
      pluginCommands: []
    })
    expect(secCmd2.defaultPrevented).toBe(false)

    const termCtrlR = new KeyboardEvent('keydown', {
      key: 'r',
      code: 'KeyR',
      ctrlKey: true,
      cancelable: true
    })
    handleTerminalWorkspaceKeyDown(termCtrlR, {} as never, 'linux')
    expect(termCtrlR.defaultPrevented).toBe(false)

    expect(shouldBypassBrowserTabNumberShortcut({ key: '2', code: 'Digit2', metaKey: true })).toBe(
      true
    )
    expect(
      activateTabNumberShortcut(1, undefined, { key: '2', code: 'Digit2', metaKey: true })
    ).toBe(false)

    // 6d. Web keybinding snapshot clears Mod+R and moves Mod+1..9 off browser-reserved chords (e.g. Ctrl+Alt+1)
    const kbSnap = getWebKeybindingSnapshot()
    expect(kbSnap.overrides['tab.rename']).toEqual([])
    expect(kbSnap.overrides['workspace.selectByIndex']).not.toContain('Mod+1')
    expect(kbSnap.overrides['workspace.selectByIndex']).not.toContain('Ctrl+1')
  })
})
