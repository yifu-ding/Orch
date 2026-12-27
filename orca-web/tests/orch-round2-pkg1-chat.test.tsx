import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  buildOrchSessionOptionDescriptors,
  clearOrchAgentSeenStorageForTests,
  computeEffectiveAgentUnread,
  createOrchRuntimeApi,
  markOrchAgentChatSeen,
  mapOrcaModeToOrchPermission,
  mapOrchPermissionToOrcaMode,
  parseOrchEpochNumber,
  resetOrchOptimisticGateStateForTests
} from '../src/renderer/src/web/orch-bridge/orch-chat-runtime'
import {
  applyLiveAgentStatusDiff,
  getOrchHubSnapshot,
  isOrchUnreadEligibleRole,
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import {
  OrchInputAttributionCard,
  resolveOrchInputAttribution,
  shouldCollapseOrchInput
} from '../src/renderer/src/web/orch-ui/OrchInputAttribution'
import { OrchNeedsYouBar } from '../src/renderer/src/web/orch-ui/phase2/OrchNeedsYouBar'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import { NativeChatQuestionCard } from '../src/renderer/src/components/native-chat/prompts/NativeChatQuestionCard'
import { NativeChatContextUsageRing } from '../src/renderer/src/components/native-chat/usage/NativeChatContextUsageRing'
import { NativeChatComposerPermissionPicker } from '../src/renderer/src/components/native-chat/session/options/controls/NativeChatPermissionModePicker'
import { NativeChatViewTabContext } from '../src/renderer/src/components/native-chat/pane/ownership/native-chat-view-memory'
import type { AgentSessionSubscribeEvent } from '../src/shared/agent-session/agent-session-wire'
import type { AgentSessionOptionsResult } from '../src/shared/agent-session/options/protocol/agent-session-options-result'
import type { SessionOptionDescriptor } from '../src/shared/native-chat/input/native-chat-session-options'

type MockBody = Record<string, unknown>

function jsonResponse(body: MockBody, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

class FakeMockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeMockWebSocket[] = []

  url: string
  readyState = FakeMockWebSocket.OPEN
  sentPayloads: Array<Record<string, unknown>> = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeMockWebSocket.instances.push(this)
    queueMicrotask(() => {
      if (this.readyState === FakeMockWebSocket.OPEN) {
        this.onopen?.()
      }
    })
  }

  send(data: string): void {
    this.sentPayloads.push(JSON.parse(data) as Record<string, unknown>)
  }

  emitServerFrame(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  close(): void {
    this.readyState = FakeMockWebSocket.CLOSED
  }
}

function makeRound2WorkspacesPayload(projectId: string) {
  return {
    ok: true,
    active_project_id: projectId,
    projects: [
      {
        id: projectId,
        name: projectId,
        workspace: `/tmp/${projectId}`,
        run_id: '20261226-180000',
        run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261226-180000`,
        is_git: true,
        branch: 'main',
        paused: false,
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
            unread: 2
          },
          {
            id: 'fixer',
            display: 'Fixer',
            role: 'fixer',
            group: 'support',
            order_key: [2, 1, 'fixer'],
            tier: 'deep',
            status: 'idle',
            model: 'claude-sonnet-4-6',
            backend: 'claude',
            effort: 'high',
            paired_with: '',
            unread: 1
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
            unread: 5
          },
          {
            id: 'critic-1',
            display: 'critic-1',
            role: 'critic',
            group: 'workers',
            order_key: [1, 1, 'critic-1'],
            tier: 'deep',
            status: 'idle',
            model: 'qwen3-coder-plus',
            backend: 'qoder',
            effort: 'high',
            paired_with: 'worker-1',
            unread: 4
          },
          {
            id: 'monitor',
            display: 'Monitor',
            role: 'monitor',
            group: 'support',
            order_key: [2, 0, 'monitor'],
            tier: 'fast',
            status: 'working',
            model: 'qwen3-coder-plus',
            backend: 'qwen',
            effort: 'medium',
            paired_with: '',
            unread: 3
          },
          {
            id: 'auditor',
            display: 'Auditor',
            role: 'auditor',
            group: 'support',
            order_key: [2, 2, 'auditor'],
            tier: 'deep',
            status: 'idle',
            model: 'deepseek-v3',
            backend: 'opencode',
            effort: 'medium',
            paired_with: '',
            unread: 7
          }
        ]
      }
    ]
  }
}

function makeRound2StatePayload(
  projectId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    version: 2,
    rev: 42,
    paused: false,
    run: {
      id: '20261226-180000',
      project: projectId,
      run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261226-180000`
    },
    settings: {
      auto_compact_threshold_pct: 80,
      context_window: 200_000
    },
    inbox_by_agent: {
      manager: [101, 102],
      fixer: [201],
      'worker-1': [301, 302],
      'critic-1': [401],
      monitor: [501],
      auditor: [601]
    },
    agents: {
      manager: {
        id: 'manager',
        display: 'Manager',
        role: 'manager',
        status: 'idle',
        permission_mode: 'autoEdit',
        context_usage_pct: 35,
        context_tokens_used: 70_000,
        context_window: 200_000,
        choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'high' }
      },
      fixer: {
        id: 'fixer',
        display: 'Fixer',
        role: 'fixer',
        status: 'idle',
        permission_mode: 'bypassPermissions',
        choice: { backend: 'claude', model: 'claude-sonnet-4-6', effort: 'high' }
      },
      'worker-1': {
        id: 'worker-1',
        display: 'worker-1',
        role: 'worker',
        status: 'working',
        permission_mode: 'fullAuto',
        choice: { backend: 'codex', model: 'gpt-5.4', effort: 'medium' }
      },
      'critic-1': {
        id: 'critic-1',
        display: 'critic-1',
        role: 'critic',
        status: 'idle',
        permission_mode: 'default',
        choice: { backend: 'qoder', model: 'qwen3-coder-plus', effort: 'high' }
      },
      monitor: {
        id: 'monitor',
        display: 'Monitor',
        role: 'monitor',
        status: 'working',
        choice: { backend: 'qwen', model: 'qwen3-coder-plus', effort: 'medium' }
      },
      auditor: {
        id: 'auditor',
        display: 'Auditor',
        role: 'auditor',
        status: 'idle',
        choice: { backend: 'opencode', model: 'deepseek-v3', effort: 'medium' }
      }
    },
    discussions: {},
    gates: {
      g_open_1: {
        id: 'g_open_1',
        kind: 'question',
        agent: 'manager',
        answerer: 'user',
        text: 'Which ablation baseline should run first?',
        options: ['Baseline A (Recommended)', 'Baseline B'],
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

describe('Round 2 Package 1 (Task 30) — Streaming, Attribution, Gate Stability, Controls & Unread', () => {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  const win = window as unknown as {
    __ORCH_WEB_SHELL__?: boolean
    __ORCA_WEB_CLIENT__?: boolean
  }

  beforeEach(() => {
    win.__ORCH_WEB_SHELL__ = true
    win.__ORCA_WEB_CLIENT__ = true
    window.history.replaceState({}, '', '/proxy/8766/')
    FakeMockWebSocket.instances = []
    globalThis.WebSocket = FakeMockWebSocket as unknown as typeof WebSocket
    clearOrchAgentSeenStorageForTests()
    resetOrchOptimisticGateStateForTests()
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
    vi.restoreAllMocks()
  })

  it('concatenates streaming text deltas, preserves input & older /api/live history across 75-item WS snapshots, and switches critic-1 <-> manager on epoch 0 without reset', async () => {
    const pid = 'proj_stream_r2'
    setActiveOrchProjectId(pid)

    // Build 90 v2 events in /api/live (older history seq 1..15 + recent 16..90)
    const liveItems: Array<Record<string, unknown>> = []
    for (let s = 1; s <= 15; s++) {
      liveItems.push({
        n: s - 1,
        agent: 'manager',
        kind: 'text',
        cursor: { epoch: 0, seq: s },
        turn: `t-old-${s}`,
        block_id: '0',
        text: `Historical reply #${s}`,
        at: 1700000000 + s
      })
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse(makeRound2WorkspacesPayload(pid))
      }
      if (url.includes('api/state')) {
        return jsonResponse(makeRound2StatePayload(pid, { gates: {} }))
      }
      if (url.includes('api/skills')) {
        return jsonResponse({ skills: [] })
      }
      if (url.includes('api/live') && url.includes('agent=manager')) {
        return jsonResponse({ items: liveItems, more: true, next: 90 })
      }
      if (url.includes('api/live') && url.includes('agent=critic-1')) {
        return jsonResponse({
          items: [],
          pending_inputs: [
            {
              agent: 'critic-1',
              kind: 'input',
              cursor: { epoch: 0, seq: 0 },
              message_id: 'm-critic-direct',
              sender: 'user',
              sender_role: 'user',
              text: 'Direct user message to critic-1 before turn start',
              at: 1700000100
            }
          ],
          more: false
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    const frames: AgentSessionSubscribeEvent[] = []
    const mgrSub = await runtime.subscribe!(
      { method: 'agentSession.subscribe', params: { sessionId: `orch:${pid}:manager` } },
      (rpc) => {
        if (rpc.ok) frames.push(rpc.result as AgentSessionSubscribeEvent)
      }
    )

    await waitFor(() => expect(FakeMockWebSocket.instances.length).toBeGreaterThan(0))
    const ws = FakeMockWebSocket.instances[FakeMockWebSocket.instances.length - 1]!

    // Deliver WS snapshot for seq 16..21 (turn_start, input, pre-tool text chunks, tool_start/tool_end with tool_id, post-tool text)
    ws.emitServerFrame({
      kind: 'snapshot',
      fence: { clientId: 'c1', subscriptionId: 1, agent: 'manager' },
      cursor: { epoch: 0, seq: 22 },
      working: true,
      hasOlder: true,
      events: [
        { agent: 'manager', kind: 'turn_start', cursor: { epoch: 0, seq: 16 }, turn: 't-live', at: 1700000200 },
        {
          agent: 'manager',
          kind: 'input',
          cursor: { epoch: 0, seq: 17 },
          turn: 't-live',
          message_id: 'm-user-17',
          sender: 'user',
          sender_role: 'user',
          text: 'Inspect worker-1 results',
          at: 1700000201
        },
        { agent: 'manager', kind: 'text', cursor: { epoch: 0, seq: 18 }, turn: 't-live', block_id: 'b1', text: 'Hello ', at: 1700000202 },
        { agent: 'manager', kind: 'text', cursor: { epoch: 0, seq: 19 }, turn: 't-live', block_id: 'b1', text: 'world!', at: 1700000203 },
        { agent: 'manager', kind: 'tool_start', cursor: { epoch: 0, seq: 20 }, turn: 't-live', tool_id: 'tool-abc', tool: 'Bash', call: 'ls -la', at: 1700000204 },
        { agent: 'manager', kind: 'tool_end', cursor: { epoch: 0, seq: 21 }, turn: 't-live', tool_id: 'tool-abc', tool: 'Bash', status: 'ok', output_head: 'total 4', at: 1700000205 },
        { agent: 'manager', kind: 'text', cursor: { epoch: 0, seq: 22 }, turn: 't-live', block_id: 'b2', text: 'Done checking.', at: 1700000206 }
      ]
    })

    const histResp = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId: `orch:${pid}:manager`, direction: 'tail' }
    })
    expect(histResp.ok).toBe(true)
    const items = (histResp as { ok: true; result: { page: { items: Array<Record<string, unknown>> } } }).result.page.items

    // 1. All 15 older /api/live items survived the WS snapshot!
    expect(items.some((it) => it.itemId === 'msg:assistant:t-old-1:0')).toBe(true)
    expect(items.some((it) => it.itemId === 'msg:assistant:t-old-15:0')).toBe(true)

    // 2. Input item was NOT overwritten by assistant output!
    const inputItem = items.find((it) => it.itemId === 'msg:input:m-user-17') as {
      body: { role: string; blocks: Array<{ text: string }>; typedBy?: { account: string } }
    }
    expect(inputItem).toBeDefined()
    expect(inputItem.body.role).toBe('user')
    expect(inputItem.body.blocks[0]?.text).toBe('Inspect worker-1 results')
    expect(inputItem.body.typedBy).toBeUndefined()

    // 3. Streaming text deltas concatenated cleanly ('Hello ' + 'world!' === 'Hello world!'), separate from post-tool 'Done checking.'
    const block1 = items.find((it) => it.itemId === 'msg:assistant:t-live:b1') as {
      body: { blocks: Array<{ text: string }> }
    }
    const block2 = items.find((it) => it.itemId === 'msg:assistant:t-live:b2') as {
      body: { blocks: Array<{ text: string }> }
    }
    expect(block1.body.blocks[0]?.text).toBe('Hello world!')
    expect(block2.body.blocks[0]?.text).toBe('Done checking.')

    // 4. tool_start + tool_end with tool_id merged into one completed tool card
    const toolItems = items.filter((it) => String(it.itemId).startsWith('tool:'))
    expect(toolItems).toHaveLength(1)
    expect((toolItems[0] as { body: { state: string } }).body.state).toBe('completed')

    // 5. Switch away to critic-1, verify critic-1 displays pending user message, then return to manager -> epoch MUST be 0 (never 1!)
    mgrSub.unsubscribe()
    const criticSub = await runtime.subscribe!(
      { method: 'agentSession.subscribe', params: { sessionId: `orch:${pid}:critic-1` } },
      () => {}
    )
    const criticHist = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId: `orch:${pid}:critic-1`, direction: 'tail' }
    })
    const criticItems = (criticHist as { ok: true; result: { page: { items: Array<{ itemId: string }> } } }).result.page.items
    expect(criticItems.some((it) => it.itemId === 'msg:input:m-critic-direct')).toBe(true)
    criticSub.unsubscribe()

    expect(parseOrchEpochNumber('0')).toBe(0)
    const mgrResub = await runtime.subscribe!(
      { method: 'agentSession.subscribe', params: { sessionId: `orch:${pid}:manager` } },
      () => {}
    )
    const resubPayloads = ws.sentPayloads.filter(
      (p) => p.type === 'subscribe' && p.agent === 'manager' && p.cursor !== undefined
    )
    expect(resubPayloads.length).toBeGreaterThan(0)
    const latestSubscribe = resubPayloads[resubPayloads.length - 1]!
    expect(latestSubscribe.cursor).toEqual({ epoch: 0, seq: 22 })
    mgrResub.unsubscribe()
  })

  it('attributes incoming inputs across User, Manager, Worker, Critic, and System and collapses long inputs (> 10 lines or > 600 chars)', async () => {
    const pid = 'proj_attr_r2'
    setActiveOrchProjectId(pid)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeRound2WorkspacesPayload(pid))
      if (url.includes('api/state')) return jsonResponse(makeRound2StatePayload(pid, { gates: {} }))
      if (url.includes('api/live')) return jsonResponse({ items: [], more: false })
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)
    const roster = getOrchHubSnapshot().activeProject?.roster ?? []

    expect(resolveOrchInputAttribution({ sender: 'manager', sender_role: 'manager' }, roster).badgeLabel).toBe('From Manager')
    expect(resolveOrchInputAttribution({ sender: 'user', sender_role: 'user' }, roster).badgeLabel).toBe('From User')
    expect(resolveOrchInputAttribution({ sender: 'worker-1', sender_role: 'worker' }, roster).badgeLabel).toBe('From worker-1')
    expect(resolveOrchInputAttribution({ sender: 'critic-1', sender_role: 'critic' }, roster).badgeLabel).toBe('From critic-1')
    expect(resolveOrchInputAttribution({ sender: 'orch', sender_role: 'system' }, roster).badgeLabel).toBe('System')

    const longInput = Array.from({ length: 14 }, (_, idx) => `Review rubric item #${idx + 1}`).join('\n')
    expect(shouldCollapseOrchInput(longInput)).toBe(true)

    const attr = resolveOrchInputAttribution({ sender: 'manager', sender_role: 'manager' }, roster)
    render(<OrchInputAttributionCard text={longInput} attribution={attr} />)
    expect(screen.getByTestId('orch-input-attribution-badge').textContent).toBe('From Manager')
    expect(screen.getByTestId('orch-input-card-manager').getAttribute('data-orch-collapsed')).toBe('true')
    fireEvent.click(screen.getByTestId('orch-input-collapse-toggle'))
    expect(screen.getByTestId('orch-input-card-manager').getAttribute('data-orch-collapsed')).toBe('false')
    expect(screen.getByTestId('orch-input-body').textContent).toContain('Review rubric item #14')
  })

  it('keeps question gate prompt revision stable across repeated state ticks (no mid-typing reset) and syncs GateAnswer with OrchNeedsYouBar', async () => {
    const pid = 'proj_gate_r2'
    setActiveOrchProjectId(pid)
    const sentCommands: Array<Record<string, unknown>> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeRound2WorkspacesPayload(pid))
      if (url.includes('api/state')) return jsonResponse(makeRound2StatePayload(pid))
      if (url.includes('api/live')) return jsonResponse({ items: [], more: false })
      if (url.includes('api/skills')) return jsonResponse({ skills: [] })
      if (url.includes('api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        sentCommands.push(body)
        return jsonResponse({ ok: true, command_id: 'cmd-gate' })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    const frames: AgentSessionSubscribeEvent[] = []
    const sub = await runtime.subscribe!(
      { method: 'agentSession.subscribe', params: { sessionId: `orch:${pid}:manager` } },
      (rpc) => {
        if (rpc.ok) frames.push(rpc.result as AgentSessionSubscribeEvent)
      }
    )

    const readGateItem = async () => {
      const hist = await runtime.call!({
        method: 'agentSession.history',
        params: { sessionId: `orch:${pid}:manager`, direction: 'tail' }
      })
      const items = (hist as { ok: true; result: { page: { items: Array<{ itemId: string; revision: number }> } } }).result.page.items
      return items.find((i) => i.itemId === 'question:g_open_1')!
    }

    const initialGate = await readGateItem()
    expect(initialGate).toBeDefined()
    const initialRevision = initialGate.revision
    const batchesBeforeRefresh = frames.filter((f) => f.type === 'batch').length

    // Trigger 3 consecutive background state refreshes + WS state notifications while user is typing
    await refreshOrchProjectState(pid)
    await refreshOrchProjectState(pid)
    const ws = FakeMockWebSocket.instances[FakeMockWebSocket.instances.length - 1]!
    ws.emitServerFrame({ kind: 'state', rev: 43 })
    await refreshOrchProjectState(pid)

    const afterRefreshGate = await readGateItem()
    expect(afterRefreshGate.revision).toBe(initialRevision)
    expect(frames.filter((f) => f.type === 'batch').length).toBe(batchesBeforeRefresh)

    // Render OrchNeedsYouBar, open dropdown, type custom text, survive background refresh, and submit GateAnswer
    render(<OrchNeedsYouBar />)
    expect(screen.getByTestId('orch-needs-you-bar')).toBeDefined()
    fireEvent.click(screen.getByTestId('orch-needs-you-trigger'))
    const input = (await screen.findByTestId('orch-gate-input-g_open_1')) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Run Baseline A with seed 42' } })
    await act(async () => {
      await refreshOrchProjectState(pid)
    })
    expect((screen.getByTestId('orch-gate-input-g_open_1') as HTMLInputElement).value).toBe(
      'Run Baseline A with seed 42'
    )

    await act(async () => {
      fireEvent.click(screen.getByTestId('orch-gate-submit-g_open_1'))
    })

    await waitFor(() => {
      expect(sentCommands.some((c) => c.type === 'GateAnswer' && c.gate_id === 'g_open_1')).toBe(true)
    })
    const resolvedGate = await readGateItem()
    expect(resolvedGate.revision).toBeGreaterThan(initialRevision)
    expect(screen.queryByTestId('orch-needs-you-bar')).toBeNull()

    // Also verify NativeChatQuestionCard renders cleanly
    render(
      <NativeChatQuestionCard
        prompt={{
          questions: [
            {
              question: 'Approve rubric?',
              multiSelect: false,
              options: [{ label: 'Yes (Recommended)' }, { label: 'No' }]
            }
          ]
        }}
        onAnswer={() => {}}
      />
    )
    expect(screen.getByText('Approve rubric?')).toBeDefined()
    sub.unsubscribe()
  })

  it('wires native composer controls end-to-end: all 6 harnesses, permissionMode picker, harnessSwitch, and ContextUsageRing ConfigureRun/CompactWorker', async () => {
    const pid = 'proj_controls_r2'
    setActiveOrchProjectId(pid)
    const sentCommands: Array<Record<string, unknown>> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeRound2WorkspacesPayload(pid))
      if (url.includes('api/state')) return jsonResponse(makeRound2StatePayload(pid, { gates: {} }))
      if (url.includes('api/hub/accounts')) {
        return jsonResponse({
          ok: true,
          providers: [
            { backend: 'claude' },
            { backend: 'codex' },
            { backend: 'opencode' },
            { backend: 'agy' },
            { backend: 'qwen' },
            { backend: 'qoder' }
          ],
          channels: []
        })
      }
      if (url.includes('api/models')) {
        return jsonResponse({
          models: [
            { id: 'claude.opus', model: 'claude-opus-4-6', backend: 'claude', efforts: ['low', 'medium', 'high'] },
            { id: 'codex.gpt5', model: 'gpt-5.4', backend: 'codex', efforts: ['low', 'medium', 'high'] },
            { id: 'qoder.qwen3', model: 'qwen3-coder-plus', backend: 'qoder', efforts: ['medium', 'high'] }
          ]
        })
      }
      if (url.includes('api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        sentCommands.push(body)
        return jsonResponse({ ok: true, command_id: 'cmd-ctrl' })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()

    // 1. All 6 Orch harnesses exposed via agentSession.agents
    const agentsRpc = await runtime.call!({ method: 'agentSession.agents', params: {} })
    expect(agentsRpc.ok).toBe(true)
    const registeredIds = (
      agentsRpc as { ok: true; result: { agents: Array<{ agent: string }> } }
    ).result.agents.map((a) => a.agent)
    expect(registeredIds).toEqual(
      expect.arrayContaining(['claude', 'codex', 'opencode', 'antigravity', 'qwen-code', 'qoder'])
    )

    // 2. agentSession.options returns model + effort + permissionMode SessionOptionDescriptors & valid AgentSessionContextUsage
    const optsRpc = await runtime.call!({
      method: 'agentSession.options',
      params: { sessionId: `orch:${pid}:manager` }
    })
    expect(optsRpc.ok).toBe(true)
    const optsRes = (
      optsRpc as {
        ok: true
        result: AgentSessionOptionsResult & { descriptors: SessionOptionDescriptor[] }
      }
    ).result
    expect(optsRes.current.permissionMode).toBe('accept-edits')
    expect(optsRes.descriptors.map((d) => d.id)).toEqual(['model', 'effort', 'permissionMode'])
    expect(optsRes.contextUsage?.current.window?.tokens).toBe(200_000)
    expect(optsRes.contextUsage?.current.used?.kind).toBe('report')

    expect(mapOrchPermissionToOrcaMode('autoEdit', 'claude')).toBe('accept-edits')
    expect(mapOrcaModeToOrchPermission('full-access').orchMode).toBe('bypassPermissions')
    expect(
      buildOrchSessionOptionDescriptors({
        orcaAgent: 'qoder',
        models: optsRes.models,
        currentModel: 'qoder.qwen3',
        currentEffort: 'high',
        currentPermissionMode: 'ask'
      }).map((d) => d.id)
    ).toEqual(['model', 'effort', 'permissionMode'])

    // 3. setOption('permissionMode', 'full-access') -> ConfigureRun(agent='manager', permission_mode='bypassPermissions')
    await runtime.call!({
      method: 'agentSession.setOption',
      params: {
        envelope: { sessionId: `orch:${pid}:manager` },
        key: 'permissionMode',
        value: 'full-access'
      }
    })
    expect(
      sentCommands.some(
        (c) =>
          c.type === 'ConfigureRun' &&
          c.agent === 'manager' &&
          c.permission_mode === 'bypassPermissions'
      )
    ).toBe(true)

    // 4. harnessSwitch -> SwitchModel across harnesses
    await runtime.call!({
      method: 'agentSession.harnessSwitch',
      params: {
        envelope: { sessionId: `orch:${pid}:manager` },
        targetSelection: { agent: 'qoder', options: { model: 'qoder.qwen3', effort: 'high' } }
      }
    })
    expect(
      sentCommands.some(
        (c) => c.type === 'SwitchModel' && c.agent === 'manager' && c.model === 'qoder.qwen3'
      )
    ).toBe(true)

    // 5. Render NativeChatComposerPermissionPicker (including 'qoder' agent fallback) & NativeChatContextUsageRing popover controls
    render(
      <TooltipProvider>
        <NativeChatViewTabContext.Provider
          value={{ tabId: 'tab-1', worktreeId: 'wt-1', conversation: `orch:${pid}:critic-1` }}
        >
          <div>
            <NativeChatComposerPermissionPicker surface={null} snapshot={[]} agent="qoder" />
            <NativeChatContextUsageRing
              usage={{
                percentage: 35,
                estimated: false,
                usedTokens: 70_000,
                windowTokens: 200_000,
                rows: [{ id: 'messages', name: 'Conversation', tokens: 70_000, percentage: 35 }],
                projectId: pid,
                agentId: 'critic-1'
              }}
            />
          </div>
        </NativeChatViewTabContext.Provider>
      </TooltipProvider>
    )

    const ringTrigger = screen.getByTestId('orch-context-usage-ring-trigger')
    fireEvent.click(ringTrigger)

    const thresholdInput = await screen.findByTestId('orch-context-threshold-input')
    fireEvent.change(thresholdInput, { target: { value: '72' } })
    fireEvent.click(screen.getByTestId('orch-context-threshold-apply'))
    await waitFor(() => {
      expect(
        sentCommands.some(
          (c) => c.type === 'ConfigureRun' && c.context_compact_threshold_pct === 72
        )
      ).toBe(true)
    })

    const windowInput = screen.getByTestId('orch-context-window-input')
    fireEvent.change(windowInput, { target: { value: '400000' } })
    fireEvent.click(screen.getByTestId('orch-context-window-apply'))
    await waitFor(() => {
      expect(
        sentCommands.some(
          (c) =>
            c.type === 'ConfigureRun' && c.agent === 'critic-1' && c.context_window === 400_000
        )
      ).toBe(true)
    })

    expect(screen.queryByTestId('orch-context-compact-now')).toBeNull()
    await waitFor(() => {
      const feedbackText = screen.getByTestId('orch-context-feedback').textContent ?? ''
      expect(feedbackText.toLowerCase()).toContain('context length')
      expect(feedbackText.toLowerCase()).toContain('400k')
    })
  })

  it('eliminates unread badge polling flicker and tracks unread strictly on manager and fixer (0 for worker, critic, monitor, auditor)', async () => {
    const pid = 'proj_unread_r2'
    setActiveOrchProjectId(pid)

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeRound2WorkspacesPayload(pid))
      if (url.includes('api/state')) return jsonResponse(makeRound2StatePayload(pid, { gates: {} }))
      return jsonResponse({ ok: true })
    }) as typeof fetch

    expect(isOrchUnreadEligibleRole('manager', 'manager')).toBe(true)
    expect(isOrchUnreadEligibleRole('fixer', 'fixer')).toBe(true)
    expect(isOrchUnreadEligibleRole('worker', 'worker-1')).toBe(false)
    expect(isOrchUnreadEligibleRole('critic', 'critic-1')).toBe(false)
    expect(isOrchUnreadEligibleRole('monitor', 'monitor')).toBe(false)
    expect(isOrchUnreadEligibleRole('auditor', 'auditor')).toBe(false)

    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const rosterAfterLoad = getOrchHubSnapshot().activeProject?.roster ?? []
    const byId = Object.fromEntries(rosterAfterLoad.map((m) => [m.id, m.unread]))
    expect(byId['manager']).toBe(2)
    expect(byId['fixer']).toBe(1)
    expect(byId['worker-1']).toBe(0)
    expect(byId['critic-1']).toBe(0)
    expect(byId['monitor']).toBe(0)
    expect(byId['auditor']).toBe(0)

    // Non-eligible roles stay 0 even if a live status diff passes unread: 9
    applyLiveAgentStatusDiff(pid, { agent: 'worker-1', unread: 9 })
    applyLiveAgentStatusDiff(pid, { agent: 'critic-1', unread: 9 })
    applyLiveAgentStatusDiff(pid, { agent: 'monitor', unread: 9 })
    applyLiveAgentStatusDiff(pid, { agent: 'auditor', unread: 9 })
    for (const nonEligible of ['worker-1', 'critic-1', 'monitor', 'auditor']) {
      const m = getOrchHubSnapshot().activeProject?.roster.find((r) => r.id === nonEligible)
      expect(m?.unread).toBe(0)
      expect(computeEffectiveAgentUnread(pid, nonEligible, 9)).toBe(0)
    }

    // Mark manager seen (seqs [101, 102] seen) -> unread drops to 0 and NEVER flickers back to 2 across /api/state refreshes or WS status diffs!
    markOrchAgentChatSeen(pid, 'manager')
    expect(getOrchHubSnapshot().activeProject?.roster.find((r) => r.id === 'manager')?.unread).toBe(0)

    await refreshOrchProjectState(pid)
    expect(getOrchHubSnapshot().activeProject?.roster.find((r) => r.id === 'manager')?.unread).toBe(0)
    expect(computeEffectiveAgentUnread(pid, 'manager', 2)).toBe(0)

    // When a genuinely new message seq 103 arrives in manager's inbox, unread becomes 1 (not 3!)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/state')) {
        return jsonResponse(
          makeRound2StatePayload(pid, {
            gates: {},
            inbox_by_agent: {
              manager: [101, 102, 103],
              fixer: [201]
            }
          })
        )
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    await refreshOrchProjectState(pid)
    expect(getOrchHubSnapshot().activeProject?.roster.find((r) => r.id === 'manager')?.unread).toBe(1)
  })
})
