import fs from 'node:fs'
import path from 'node:path'
import React, { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  clearOrchAgentSeenStorageForTests,
  createOrchRuntimeApi,
  injectOrchStreamFrameForTests,
  resetOrchChatRuntimeSessionsForTests,
  resetOrchOptimisticGateStateForTests
} from '../src/renderer/src/web/orch-bridge/orch-chat-runtime'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState,
  worktreeIdForOrchProject
} from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import { getOrchPendingTabCwd } from '../src/renderer/src/web/orch-bridge/orch-pty-api'
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import {
  extractOrchIncomingAttributionFromSource,
  resolveOrchInputAttribution
} from '../src/renderer/src/web/orch-ui/OrchInputAttribution'
import { NativeChatUserMessageRow } from '../src/renderer/src/components/native-chat/messages/rows/NativeChatUserMessageRow'
import { NativeChatResumeInCliButton } from '../src/renderer/src/components/native-chat/pane/actions/NativeChatResumeInCliButton'
import { NativeChatSessionOptionPickerTrigger } from '../src/renderer/src/components/native-chat/session/options/controls/NativeChatSessionOptionPickerTrigger'
import { Popover } from '../src/renderer/src/components/ui/popover'
import { runNativeChatCliFork } from '../src/renderer/src/components/tab-bar/session-actions/native-chat-cli-fork-run'
import { nativeChatAppearanceStyle } from '../src/renderer/src/components/native-chat/appearance/native-chat-appearance-style'
import { createNativeChatMessageListProjection } from '../src/renderer/src/components/native-chat/conversation/projection/native-chat-message-list-projection'
import { createNativeChatConversationProjection } from '../src/renderer/src/components/native-chat/conversation/projection/native-chat-conversation-projection'
import { buildNativeChatTranscript } from '../src/renderer/src/components/native-chat/conversation/slots/native-chat-transcript-slots'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import { useAppStore } from '../src/renderer/src/store'
import { i18n } from '../src/renderer/src/i18n/i18n'
import type { AgentSessionHistoryPage } from '../src/shared/agent-session/agent-session-wire'
import { readAgentMessageSource } from '../src/shared/agent-session/journal/agent-session-message-source'
import { projectStructuredAgentSessionMessages } from '../src/shared/agent-session/view/structured-agent-session-message-projection'
import { selectStructuredAgentTurnBars } from '../src/shared/agent-session/view/structured-agent-session-turn-timing'
import { deriveNativeChatRowContent } from '../src/shared/native-chat/transcript/row-content/native-chat-row-content'
import {
  nativeChatTurnMembership,
  structuredAgentTurnAnchors
} from '../src/shared/native-chat/transcript/turns/native-chat-turn-membership'
import { nativeChatRowsInDrawOrder } from '../src/shared/native-chat/transcript/turns/native-chat-turn-grouping'
import {
  NATIVE_CHAT_UNANCHORED_TURN_KEY,
  selectNativeChatTurnStatuses
} from '../src/shared/native-chat/transcript/turns/native-chat-turn-status'
import type { NativeChatCliForkSubject } from '../src/renderer/src/lib/agent-session/resume/cli-fork/native-chat-cli-fork-preparation'

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makePass3WorkspacesPayload(projectId: string) {
  return {
    ok: true,
    active_project_id: projectId,
    projects: [
      {
        id: projectId,
        name: projectId,
        workspace: `/tmp/${projectId}`,
        run_id: '20261227-030000',
        run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261227-030000`,
        is_git: true,
        branch: 'v2-dev',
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
            model: 'claude.anthropic.claude-opus-4-6',
            backend: 'claude',
            effort: 'max',
            paired_with: '',
            unread: 0
          },
          {
            id: 'worker-1',
            display: 'worker-1',
            role: 'worker',
            group: 'workers',
            order_key: [1, 0, 'worker-1'],
            tier: 'fast',
            status: 'idle',
            model: 'codex.ali.gpt-5.4',
            backend: 'codex',
            effort: 'high',
            paired_with: 'critic-1',
            unread: 0
          },
          {
            id: 'critic-1',
            display: 'critic-1',
            role: 'critic',
            group: 'workers',
            order_key: [1, 1, 'critic-1'],
            tier: 'deep',
            status: 'idle',
            model: 'qoder.qwen3-coder-plus',
            backend: 'qoder',
            effort: 'high',
            paired_with: 'worker-1',
            unread: 0
          }
        ]
      }
    ]
  }
}

function buildTranscriptFromHistoryPage(page: AgentSessionHistoryPage) {
  const working = Boolean(page.working)
  const journal = {
    items: page.items,
    submissions: page.submissions,
    latestTurn: page.latestTurn,
    working
  }
  const rawMessages = projectStructuredAgentSessionMessages(page.items, [], page.submissions)
  const listProjected = createNativeChatMessageListProjection()(rawMessages, journal)
  const conversationMessages = createNativeChatConversationProjection()(
    listProjected.conversation,
    true
  )
  const membership = nativeChatTurnMembership(conversationMessages, journal)
  const orderedMessages = nativeChatRowsInDrawOrder(conversationMessages, membership.drawOrder)
  const orderedTurnKeys = nativeChatRowsInDrawOrder(membership.turnKeys, membership.drawOrder)
  const { settledTurns } = selectStructuredAgentTurnBars(
    page.items,
    page.submissions,
    null,
    page.latestTurn
  )
  const turnStatuses = selectNativeChatTurnStatuses(
    {},
    {
      activeTurnKey: membership.liveTurnKey ?? NATIVE_CHAT_UNANCHORED_TURN_KEY,
      isWorking: working,
      thinking: false,
      settledByTurn: settledTurns
    }
  )
  const built = buildNativeChatTranscript({
    messages: orderedMessages,
    unresolvedRowIds: membership.unresolvedRowIds,
    turnKeys: orderedTurnKeys,
    liveTurnKey: membership.liveTurnKey,
    receipts: new Map(),
    turnStatuses,
    turnDiffs: new Map(),
    expandedTurnKeys: new Set(),
    isWorking: working,
    lifecycleWorking: working
  })
  return {
    anchors: structuredAgentTurnAnchors(page.items, page.submissions, page.latestTurn),
    orderedMessages,
    orderedTurnKeys,
    turnStatuses,
    built
  }
}

describe('Pass-3 Module 1 Slice A: Chat timeline turn anchoring, attribution cards, bubble tokens & Web terminal copy', () => {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket

  beforeEach(async () => {
    ;(globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    await i18n.changeLanguage('en')
    clearOrchAgentSeenStorageForTests()
    resetOrchOptimisticGateStateForTests()
    resetOrchChatRuntimeSessionsForTests()
  })

  afterEach(async () => {
    cleanup()
    resetOrchChatRuntimeSessionsForTests()
    await i18n.changeLanguage('en')
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
    vi.restoreAllMocks()
    delete (globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
    delete (window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
  })

  it('anchors multi-input & agent-opened turns cleanly so r001 ("Worked for 36s"), r002-t01, and r002-t02 all draw their final assistant replies without cross-turn stealing', async () => {
    const pid = 'proj-pass3-timeline'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makePass3WorkspacesPayload(pid))
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 5,
          paused: false,
          run: { id: '20261227-030000', project: pid, workspace: `/tmp/${pid}` },
          agents: {
            manager: {
              id: 'manager',
              role: 'manager',
              status: 'idle',
              choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'max' }
            }
          }
        })
      }
      if (url.includes('api/live')) return jsonResponse({ items: [], pending_inputs: [], more: false })
      if (url.includes('api/skills')) return jsonResponse({ skills: [] })
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    const sessionId = `orch:${pid}:manager`
    let seq = 0
    const nextCursor = () => ({ epoch: 0, seq: ++seq })
    const t0 = 1_766_800_000

    // Exact trace of r001-t01-manager -> r002-t01-manager -> r002-t02-manager
    const events = [
      // r001-t01-manager: turn_start BEFORE input #1, mid-turn input #2, retries, tools, 6 prose blocks, duration_ms: 36087
      { agent: 'manager', kind: 'turn_start', turn: 'r001-t01-manager', cursor: nextCursor(), at: t0 },
      {
        agent: 'manager',
        kind: 'input',
        turn: 'r001-t01-manager',
        message_id: 'm-r001-1',
        sender: 'user',
        sender_role: 'user',
        text: 'Create assignment A-1 with a reviewed rubric and dispatch it to worker-1.',
        cursor: nextCursor(),
        at: t0 + 0.1
      },
      { agent: 'manager', kind: 'retry', turn: 'r001-t01-manager', text: '', cursor: nextCursor(), at: t0 + 1 },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r001-t01-manager',
        block_id: 'b1',
        text: 'Drafting assignment A-1 and its rubric first.',
        cursor: nextCursor(),
        at: t0 + 2
      },
      {
        agent: 'manager',
        kind: 'tool_start',
        turn: 'r001-t01-manager',
        tool_id: 'call-r001-1',
        label: 'upsert_assignment',
        call: 'upsert_assignment(id="A-1")',
        cursor: nextCursor(),
        at: t0 + 3
      },
      {
        agent: 'manager',
        kind: 'tool_end',
        turn: 'r001-t01-manager',
        tool_id: 'call-r001-1',
        status: 'ok',
        output_head: '{"ok":true,"id":"A-1"}',
        cursor: nextCursor(),
        at: t0 + 4
      },
      {
        agent: 'manager',
        kind: 'input',
        turn: 'r001-t01-manager',
        message_id: 'm-r001-2',
        sender: 'user',
        sender_role: 'user',
        text: 'Also include edge-case division-by-zero tests in A-1.',
        cursor: nextCursor(),
        at: t0 + 6
      },
      { agent: 'manager', kind: 'retry', turn: 'r001-t01-manager', text: '', cursor: nextCursor(), at: t0 + 7 },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r001-t01-manager',
        block_id: 'b2',
        text: 'Updating rubric v2 with division-by-zero checks.',
        cursor: nextCursor(),
        at: t0 + 9
      },
      {
        agent: 'manager',
        kind: 'tool_start',
        turn: 'r001-t01-manager',
        tool_id: 'call-r001-2',
        label: 'propose_rubric',
        call: 'propose_rubric(assignment_id="A-1")',
        cursor: nextCursor(),
        at: t0 + 11
      },
      {
        agent: 'manager',
        kind: 'tool_end',
        turn: 'r001-t01-manager',
        tool_id: 'call-r001-2',
        status: 'ok',
        output_head: '{"ok":true,"version":2}',
        cursor: nextCursor(),
        at: t0 + 13
      },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r001-t01-manager',
        block_id: 'b3',
        text: 'Checking worker-1 availability.',
        cursor: nextCursor(),
        at: t0 + 16
      },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r001-t01-manager',
        block_id: 'b4',
        text: 'Preparing dispatch instructions for worker-1 and critic-1.',
        cursor: nextCursor(),
        at: t0 + 20
      },
      {
        agent: 'manager',
        kind: 'tool_start',
        turn: 'r001-t01-manager',
        tool_id: 'call-r001-3',
        label: 'send_message',
        call: 'send_message(to="worker-1", review=true)',
        cursor: nextCursor(),
        at: t0 + 24
      },
      {
        agent: 'manager',
        kind: 'tool_end',
        turn: 'r001-t01-manager',
        tool_id: 'call-r001-3',
        status: 'ok',
        output_head: '{"ok":true,"delivered":true}',
        cursor: nextCursor(),
        at: t0 + 27
      },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r001-t01-manager',
        block_id: 'b5',
        text: 'Confirming assignment board state.',
        cursor: nextCursor(),
        at: t0 + 30
      },
      { agent: 'manager', kind: 'retry', turn: 'r001-t01-manager', text: '', cursor: nextCursor(), at: t0 + 33 },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r001-t01-manager',
        block_id: 'b6',
        text: 'The reviewed task (A-1) is dispatched to worker-1 with critic-1 verification enabled.',
        cursor: nextCursor(),
        at: t0 + 35
      },
      {
        agent: 'manager',
        kind: 'turn_end',
        turn: 'r001-t01-manager',
        status: 'completed',
        duration_ms: 36087,
        cursor: nextCursor(),
        at: t0 + 36.087
      },

      // r002-t01-manager: turn_start BEFORE worker-1's incoming report
      {
        agent: 'manager',
        kind: 'turn_start',
        turn: 'r002-t01-manager',
        cursor: nextCursor(),
        at: t0 + 50
      },
      {
        agent: 'manager',
        kind: 'input',
        turn: 'r002-t01-manager',
        message_id: 'm-r002-w1',
        sender: 'worker-1',
        sender_role: 'worker',
        text: 'Completed calc.py and unit tests; critic-1 verified 12/12 passing.',
        cursor: nextCursor(),
        at: t0 + 50.1
      },
      {
        agent: 'manager',
        kind: 'tool_start',
        turn: 'r002-t01-manager',
        tool_id: 'call-r002-1',
        label: 'upsert_assignment',
        call: 'upsert_assignment(id="A-1", status="done")',
        cursor: nextCursor(),
        at: t0 + 52
      },
      {
        agent: 'manager',
        kind: 'tool_end',
        turn: 'r002-t01-manager',
        tool_id: 'call-r002-1',
        status: 'ok',
        output_head: '{"ok":true,"status":"done"}',
        cursor: nextCursor(),
        at: t0 + 53
      },
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r002-t01-manager',
        block_id: 'b1',
        text: 'A-1 is done and marked complete on the Assignment Board.',
        cursor: nextCursor(),
        at: t0 + 55
      },
      {
        agent: 'manager',
        kind: 'turn_end',
        turn: 'r002-t01-manager',
        status: 'completed',
        duration_ms: 6120,
        cursor: nextCursor(),
        at: t0 + 56.12
      },

      // r002-t02-manager: turn_start BEFORE user "reply with ok" (plus synthesized out-of-order seq check)
      {
        agent: 'manager',
        kind: 'turn_start',
        turn: 'r002-t02-manager',
        cursor: nextCursor(),
        at: t0 + 70
      },
      {
        agent: 'manager',
        kind: 'input',
        turn: 'r002-t02-manager',
        message_id: 'm-r002-u',
        sender: 'user',
        sender_role: 'user',
        text: 'reply with ok',
        cursor: nextCursor(),
        at: t0 + 70.05
      },
      // Simulate a synthesized final block whose raw seq accidentally predates turn_start
      {
        agent: 'manager',
        kind: 'text',
        turn: 'r002-t02-manager',
        block_id: 'final',
        text: 'ok',
        cursor: { epoch: 0, seq: 1 },
        at: t0 + 71.5
      },
      {
        agent: 'manager',
        kind: 'turn_end',
        turn: 'r002-t02-manager',
        status: 'completed',
        duration_ms: 2100,
        cursor: nextCursor(),
        at: t0 + 72.1
      }
    ]

    injectOrchStreamFrameForTests(sessionId, 'snapshot', {
      working: false,
      hasOlder: false,
      cursor: { epoch: 0, seq },
      events
    })

    const histResp = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    expect(histResp.ok).toBe(true)
    const page = (histResp as { ok: true; result: { page: AgentSessionHistoryPage } }).result.page

    // Verify monotonic sequence guard bumped r002-t02's synthesized text item after turn:r002-t02-manager
    const turn3Item = page.items.find((it) => it.itemId === 'turn:r002-t02-manager')!
    const turn3ReplyItem = page.items.find(
      (it) => it.itemId === 'msg:assistant:r002-t02-manager:final'
    )!
    expect(turn3ReplyItem.sequence).toBeGreaterThan(turn3Item.sequence)

    const { anchors, turnStatuses, built } = buildTranscriptFromHistoryPage(page)

    // 1. Each turn anchors strictly to its own opening input (never stealing preceding turn's input!)
    expect(anchors.get('turn:r001-t01-manager')).toBe('msg:input:m-r001-1')
    expect(anchors.get('turn:r002-t01-manager')).toBe('msg:input:m-r002-w1')
    expect(anchors.get('turn:r002-t02-manager')).toBe('msg:input:m-r002-u')

    // 2. r001 duration_ms: 36087 produces exact "Worked for 36s" settled status
    expect(turnStatuses.completedByTurn['msg:input:m-r001-1']?.workedSeconds).toBe(36)
    expect(turnStatuses.completedByTurn['msg:input:m-r002-w1']?.workedSeconds).toBe(6)
    expect(turnStatuses.completedByTurn['msg:input:m-r002-u']?.workedSeconds).toBe(2)

    // 3. r001's final block 6 ("The reviewed task (A-1) is dispatched to worker-1...") is visibly drawn and unfolded!
    const msgSlots = built.slots.filter(
      (s): s is Extract<(typeof built.slots)[number], { kind: 'message' }> => s.kind === 'message'
    )
    const r001FinalSlot = msgSlots.find((s) =>
      s.message.blocks.some(
        (b) =>
          b.type === 'text' &&
          b.text.includes('The reviewed task (A-1) is dispatched to worker-1')
      )
    )
    expect(r001FinalSlot).toBeDefined()
    expect(r001FinalSlot!.turnKey).toBe('msg:input:m-r001-1')
    expect(r001FinalSlot!.drawsMessage).toBe(true)
    expect(r001FinalSlot!.folded).toBe(false)

    // 4. r002-t01 and r002-t02 final replies are visibly drawn in their own turns
    const r002WorkerTurnSlot = msgSlots.find((s) =>
      s.message.blocks.some(
        (b) => b.type === 'text' && b.text.includes('A-1 is done and marked complete')
      )
    )
    expect(r002WorkerTurnSlot).toBeDefined()
    expect(r002WorkerTurnSlot!.turnKey).toBe('msg:input:m-r002-w1')
    expect(r002WorkerTurnSlot!.drawsMessage).toBe(true)
    expect(r002WorkerTurnSlot!.folded).toBe(false)

    const r002OkSlot = msgSlots.find((s) =>
      s.message.blocks.some((b) => b.type === 'text' && b.text === 'ok')
    )
    expect(r002OkSlot).toBeDefined()
    expect(r002OkSlot!.turnKey).toBe('msg:input:m-r002-u')
    expect(r002OkSlot!.drawsMessage).toBe(true)
    expect(r002OkSlot!.folded).toBe(false)

    // 5. Zero turns render an orphaned "Worked for Xs" bar without a visibly drawn assistant reply!
    const turnsWithWorkedBar = new Set(
      msgSlots
        .filter((s) => s.status?.workedSeconds != null && s.turnKey)
        .map((s) => s.turnKey!)
    )
    expect(turnsWithWorkedBar.size).toBe(3)
    for (const tk of turnsWithWorkedBar) {
      const hasDrawnAssistantReply = msgSlots.some(
        (s) => s.turnKey === tk && s.message.role === 'assistant' && s.drawsMessage && !s.folded
      )
      expect(hasDrawnAssistantReply).toBe(true)
    }
  })

  it('omits typedBy ("From User · Web") on user inputs and renders OrchInputAttributionCard with role accents, Markdown, collapse & quote attribute for agent/system inputs', async () => {
    const pid = 'proj-pass3-attr'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makePass3WorkspacesPayload(pid))
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 1,
          paused: false,
          run: { id: '20261227-030000', project: pid, workspace: `/tmp/${pid}` },
          agents: {}
        })
      }
      if (url.includes('api/live')) return jsonResponse({ items: [], pending_inputs: [], more: false })
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    const sessionId = `orch:${pid}:worker-1`
    const longManagerDispatch = [
      '### Assignment A-1 Dispatch',
      '- Implement `calc.py` with safe division',
      '- Add comprehensive `unittest` coverage',
      '```python',
      'def divide(a: float, b: float) -> float:',
      '    if b == 0:',
      '        raise ValueError("division by zero")',
      '    return a / b',
      '```',
      '- Run test discovery cleanly',
      '- Verify zero lint warnings',
      '- Report commit hash back to Manager'
    ].join('\n')

    injectOrchStreamFrameForTests(sessionId, 'snapshot', {
      working: false,
      hasOlder: false,
      cursor: { epoch: 0, seq: 6 },
      events: [
        { agent: 'worker-1', kind: 'turn_start', turn: 't-u', cursor: { epoch: 0, seq: 1 }, at: 1700001000 },
        {
          agent: 'worker-1',
          kind: 'input',
          turn: 't-u',
          message_id: 'm-user-clean',
          sender: 'user',
          sender_role: 'user',
          text: 'Check status of calc.py',
          cursor: { epoch: 0, seq: 2 },
          at: 1700001001
        },
        {
          agent: 'worker-1',
          kind: 'input',
          turn: 't-u',
          message_id: 'm-mgr-dispatch',
          sender: 'manager',
          sender_role: 'manager',
          text: longManagerDispatch,
          cursor: { epoch: 0, seq: 3 },
          at: 1700001002
        },
        {
          agent: 'worker-1',
          kind: 'input',
          turn: 't-u',
          message_id: 'm-w1-peer',
          sender: 'worker-1',
          sender_role: 'worker',
          text: 'Updated **calc.py** implementation.',
          cursor: { epoch: 0, seq: 4 },
          at: 1700001003
        },
        {
          agent: 'worker-1',
          kind: 'input',
          turn: 't-u',
          message_id: 'm-sys-note',
          sender: 'orch',
          sender_role: 'system',
          text: 'Job `j-101` exited with code `0`.',
          cursor: { epoch: 0, seq: 5 },
          at: 1700001004
        }
      ]
    })

    const histResp = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    const page = (histResp as { ok: true; result: { page: AgentSessionHistoryPage } }).result.page
    const userItem = page.items.find((it) => it.itemId === 'msg:input:m-user-clean')!
    expect(userItem.body.kind).toBe('message')
    if (userItem.body.kind === 'message') {
      expect(userItem.body.typedBy).toBeUndefined()
      expect(userItem.body.from).toBeUndefined()
    }

    // Validate schema conformance & extraction for manager, worker, and system sources
    for (const [id, expectedRole] of [
      ['msg:input:m-mgr-dispatch', 'manager'],
      ['msg:input:m-w1-peer', 'worker'],
      ['msg:input:m-sys-note', 'system']
    ] as const) {
      const item = page.items.find((it) => it.itemId === id)!
      expect(item.body.kind).toBe('message')
      if (item.body.kind === 'message') {
        const parsedSource = readAgentMessageSource(item.body.from)
        expect(parsedSource).toBeDefined()
        const extracted = extractOrchIncomingAttributionFromSource(parsedSource)
        expect(extracted?.senderRole).toBe(expectedRole)
      }
    }

    // Project into NativeChatMessages and render through real NativeChatUserMessageRow
    const projectedMessages = projectStructuredAgentSessionMessages(
      page.items,
      [],
      page.submissions
    )
    const userMsg = projectedMessages.find((m) => m.id === 'msg:input:m-user-clean')!
    const mgrMsg = projectedMessages.find((m) => m.id === 'msg:input:m-mgr-dispatch')!
    const workerMsg = projectedMessages.find((m) => m.id === 'msg:input:m-w1-peer')!
    const sysMsg = projectedMessages.find((m) => m.id === 'msg:input:m-sys-note')!

    const renderRow = (msg: typeof userMsg) => {
      const derived = deriveNativeChatRowContent(msg.blocks)
      return render(
        <TooltipProvider>
          <NativeChatUserMessageRow
            message={msg}
            markdown={derived.markdown}
            prose={derived.prose}
            rowRef={createRef<HTMLDivElement>()}
            onRefolded={() => {}}
          />
        </TooltipProvider>
      )
    }

    // 1. User row has NO "From User" / "Web" / "Direct chat" label above bubble
    const { container: userDom, unmount: unmountUser } = renderRow(userMsg)
    expect(userDom.textContent).toContain('Check status of calc.py')
    expect(userDom.textContent).not.toContain('From User')
    expect(userDom.textContent).not.toContain('Direct chat')
    expect(userDom.querySelector('[data-testid^="orch-input-card-"]')).toBeNull()
    unmountUser()

    // 2. Manager incoming card: blue left accent, collapsed initially (>10 lines), expands into NativeChatMarkdown list + code block, no <hr>, quote source preserved
    const { container: mgrDom, unmount: unmountMgr } = renderRow(mgrMsg)
    const mgrCard = screen.getByTestId('orch-input-card-manager')
    expect(mgrCard.className).toContain('border-l-blue-500/55')
    expect(mgrCard.getAttribute('data-orch-collapsed')).toBe('true')
    expect(mgrDom.querySelector('hr')).toBeNull()
    expect(screen.getByTestId('orch-input-attribution-badge').textContent).toBe('From Manager')
    expect(screen.getByTestId('orch-input-body').hasAttribute('data-native-chat-quote-source')).toBe(
      true
    )

    fireEvent.click(screen.getByTestId('orch-input-collapse-toggle'))
    expect(mgrCard.getAttribute('data-orch-collapsed')).toBe('false')
    const bodyEl = screen.getByTestId('orch-input-body')
    expect(bodyEl.querySelector('ul')).not.toBeNull()
    expect(bodyEl.textContent).toContain('division by zero')
    unmountMgr()

    // 3. Worker incoming card: emerald left accent & Markdown bold rendered immediately
    const { unmount: unmountWorker } = renderRow(workerMsg)
    const workerCard = screen.getByTestId('orch-input-card-worker-1')
    expect(workerCard.className).toContain('border-l-emerald-500/55')
    expect(screen.getByTestId('orch-input-body').querySelector('strong')?.textContent).toBe(
      'calc.py'
    )
    unmountWorker()

    // 4. System incoming card: muted left accent & System badge + inline code
    const { unmount: unmountSys } = renderRow(sysMsg)
    const sysCard = screen.getByTestId('orch-input-card-orch')
    expect(sysCard.className).toContain('border-l-muted-foreground/45')
    expect(screen.getByTestId('orch-input-attribution-badge').textContent).toBe('System')
    expect(screen.getByTestId('orch-input-body').querySelector('code')?.textContent).toBe('j-101')
    unmountSys()

    // Critic role accent check
    expect(resolveOrchInputAttribution({ sender: 'critic-1', sender_role: 'critic' }).senderRole).toBe(
      'critic'
    )
  })

  it('softens --chat-user-mix and --chat-user-border-mix across light and dark themes in nativeChatAppearanceStyle and main.css', () => {
    const lightTerminalMatched = nativeChatAppearanceStyle(
      {
        theme: 'light',
        terminalUseSeparateLightTheme: true,
        terminalColorOverridesLight: { background: '#ffffff', foreground: '#111111' },
        nativeChatAppearance: { matchTerminalInterface: true }
      },
      736,
      false
    )
    expect(lightTerminalMatched['--chat-user-mix']).toBe('2.6%')
    expect(lightTerminalMatched['--chat-user-border-mix']).toBe('4.5%')

    const darkTerminalMatched = nativeChatAppearanceStyle(
      {
        theme: 'dark',
        terminalColorOverrides: { background: '#0a0a0a', foreground: '#f0f0f0' },
        nativeChatAppearance: { matchTerminalInterface: true }
      },
      736,
      true
    )
    expect(darkTerminalMatched['--chat-user-mix']).toBe('4.5%')
    expect(darkTerminalMatched['--chat-user-border-mix']).toBe('4%')

    const mainCssPath = path.resolve(
      __dirname,
      '../src/renderer/src/assets/main.css'
    )
    const css = fs.readFileSync(mainCssPath, 'utf8')
    const darkIdx = css.indexOf('\n.dark {')
    expect(darkIdx).toBeGreaterThan(0)
    const rootCss = css.slice(0, darkIdx)
    const darkCss = css.slice(darkIdx)
    expect(rootCss).toContain('--chat-user-mix: 2.6%;')
    expect(rootCss).toContain('--chat-user-border-mix: 4.5%;')
    expect(darkCss).toContain('--chat-user-mix: 4.5%;')
    expect(darkCss).toContain('--chat-user-border-mix: 4%;')
  })

  it('opens a center Web Terminal tab on NativeChatResumeInCliButton click and runNativeChatCliFork without server-connection errors', async () => {
    const pid = 'proj-pass3-term'
    const agentCwd = `/tmp/${pid}/packages/subpkg`
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makePass3WorkspacesPayload(pid))
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 1,
          paused: false,
          run: { id: '20261227-030000', project: pid, workspace: `/tmp/${pid}` },
          agents: {
            'critic-1': {
              id: 'critic-1',
              role: 'critic',
              status: 'idle',
              cwd: agentCwd,
              choice: { backend: 'qoder', model: 'qwen3-coder-plus', effort: 'high' }
            }
          }
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const project = makePass3WorkspacesPayload(pid).projects[0]!
    const worktreeId = worktreeIdForOrchProject(project as never)
    const prevOpenTerminal = useAppStore.getState().openNewTerminalTabInActiveWorkspace
    const createdTabIds: string[] = []
    const openTerminalSpy = vi.fn(async (groupId?: string) => {
      const nextId = `term-pass3-${createdTabIds.length + 1}`
      createdTabIds.push(nextId)
      useAppStore.setState((curr) => ({
        tabsByWorktree: {
          ...curr.tabsByWorktree,
          [worktreeId]: [
            ...(curr.tabsByWorktree[worktreeId] ?? []),
            { id: nextId, title: 'bash', groupId: groupId ?? 'group-main' } as never
          ]
        }
      }))
    })
    useAppStore.setState({
      activeWorktreeId: worktreeId,
      groupsByWorktree: {
        ...useAppStore.getState().groupsByWorktree,
        [worktreeId]: [{ id: 'group-main', activeTabId: 'chat-tab-1' } as never]
      },
      activeGroupIdByWorktree: {
        ...useAppStore.getState().activeGroupIdByWorktree,
        [worktreeId]: 'group-main'
      },
      tabsByWorktree: {
        ...useAppStore.getState().tabsByWorktree,
        [worktreeId]: []
      },
      openNewTerminalTabInActiveWorkspace: openTerminalSpy
    })

    try {
      // 1. Top-right NativeChatResumeInCliButton renders & opens terminal even for non-AI_VAULT agent ('qoder') with no desktop executionHostScope
      render(
        <TooltipProvider>
          <NativeChatResumeInCliButton
            tabId="chat-tab-1"
            worktreeId={worktreeId}
            nativeChat={{
              sessionId: `orch:${pid}:critic-1`,
              agent: 'qoder'
            }}
          />
        </TooltipProvider>
      )

      const btn = screen.getByRole('button', { name: 'Open a copy in terminal' })
      expect((btn as HTMLButtonElement).disabled).toBe(false)
      fireEvent.click(btn)

      await waitFor(() => {
        expect(openTerminalSpy).toHaveBeenCalledTimes(1)
      })
      expect(openTerminalSpy).toHaveBeenCalledWith('group-main')
      expect(createdTabIds[0]).toBe('term-pass3-1')
      expect(getOrchPendingTabCwd('term-pass3-1')).toBe(agentCwd)
      expect(useAppStore.getState().pendingInitialCwdByTabId['term-pass3-1']).toBe(agentCwd)

      // 2. Context-menu entry point (runNativeChatCliFork) also short-circuits cleanly to openOrchTerminalTab
      const onComplete = vi.fn()
      await runNativeChatCliFork({
        subject: {
          kind: 'chat',
          sessionId: `orch:${pid}:manager`,
          workspaceId: worktreeId,
          request: { executionHostScope: 'local' }
        } as unknown as NativeChatCliForkSubject,
        tab: { id: 'chat-tab-2', worktreeId },
        agent: 'claude',
        confirm: null,
        onComplete
      })
      await waitFor(() => {
        expect(openTerminalSpy).toHaveBeenCalledTimes(2)
      })
      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(getOrchPendingTabCwd('term-pass3-2')).toBe(`/tmp/${pid}`)
    } finally {
      useAppStore.setState({ openNewTerminalTabInActiveWorkspace: prevOpenTerminal })
    }
  })

  it('paginates multi-page older history (v2 + overlapping chunk + cursorless v1_prefix rounds) in chronological order with strictly decreasing oldest.sequence until exhausted', async () => {
    const pid = 'proj-pass3-older-pages'
    const t0 = 1_766_900_000
    const liveRequests: Array<{ before: string | null }> = []

    // Simulated /api/live pages:
    // - tail (no before): n=60..63 (v2 cursor.seq=50..53), more=true
    // - before=60 (overlap with already-loaded v2 seq=50..53 + slightly older v2 seq=1..4): n=40..43 (overlap only!), more=true
    // - before=40: n=20..23 (v1_prefix cursorless round r002), more=true
    // - before=20: n=0..3 (v1_prefix cursorless round r001), more=false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:8774')
      if (url.pathname.includes('api/hub/workspaces')) {
        return jsonResponse(makePass3WorkspacesPayload(pid))
      }
      if (url.pathname.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 12,
          paused: false,
          run: { id: '20261227-030000', project: pid, workspace: `/tmp/${pid}` },
          agents: {
            manager: {
              id: 'manager',
              role: 'manager',
              status: 'idle',
              choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'max' }
            }
          }
        })
      }
      if (url.pathname.includes('api/live')) {
        const before = url.searchParams.get('before')
        liveRequests.push({ before })
        if (!before) {
          return jsonResponse({
            items: [
              { n: 60, v: 2, agent: 'manager', kind: 'turn_start', turn: 'r003-t01', cursor: { epoch: 0, seq: 50 }, at: t0 + 300 },
              { n: 61, v: 2, agent: 'manager', kind: 'input', turn: 'r003-t01', message_id: 'm-r003', sender: 'user', sender_role: 'user', text: 'Round 3 user prompt', cursor: { epoch: 0, seq: 51 }, at: t0 + 301 },
              { n: 62, v: 2, agent: 'manager', kind: 'text', turn: 'r003-t01', block_id: 'b3', text: 'Round 3 assistant reply', cursor: { epoch: 0, seq: 52 }, at: t0 + 302 },
              { n: 63, v: 2, agent: 'manager', kind: 'turn_end', turn: 'r003-t01', cursor: { epoch: 0, seq: 53 }, at: t0 + 303 }
            ],
            pending_inputs: [],
            more: true
          })
        }
        if (before === '60') {
          // Pure overlap chunk (same v2 wire events already loaded) -> must auto-advance to before=40!
          return jsonResponse({
            items: [
              { n: 40, v: 2, agent: 'manager', kind: 'turn_start', turn: 'r003-t01', cursor: { epoch: 0, seq: 50 }, at: t0 + 300 },
              { n: 41, v: 2, agent: 'manager', kind: 'input', turn: 'r003-t01', message_id: 'm-r003', sender: 'user', sender_role: 'user', text: 'Round 3 user prompt', cursor: { epoch: 0, seq: 51 }, at: t0 + 301 }
            ],
            pending_inputs: [],
            more: true
          })
        }
        if (before === '40') {
          // Cursorless v1_prefix round r002
          return jsonResponse({
            items: [
              { n: 20, v: 2, v1_prefix: true, agent: 'manager', kind: 'turn_start', turn: 'r002-t01', at: t0 + 200 },
              { n: 21, v: 2, v1_prefix: true, agent: 'manager', kind: 'input', turn: 'r002-t01', message_id: 'm-r002', sender: 'user', sender_role: 'user', text: 'Round 2 historical prompt', at: t0 + 201 },
              { n: 22, v: 2, v1_prefix: true, agent: 'manager', kind: 'text', turn: 'r002-t01', block_id: 'b2', text: 'Round 2 historical reply', at: t0 + 202 },
              { n: 23, v: 2, v1_prefix: true, agent: 'manager', kind: 'turn_end', turn: 'r002-t01', at: t0 + 203 }
            ],
            pending_inputs: [],
            more: true
          })
        }
        if (before === '20') {
          // Cursorless v1_prefix round r001 (oldest page)
          return jsonResponse({
            items: [
              { n: 0, v: 2, v1_prefix: true, agent: 'manager', kind: 'turn_start', turn: 'r001-t01', at: t0 + 100 },
              { n: 1, v: 2, v1_prefix: true, agent: 'manager', kind: 'input', turn: 'r001-t01', message_id: 'm-r001', sender: 'user', sender_role: 'user', text: 'Round 1 earliest prompt', at: t0 + 101 },
              { n: 2, v: 2, v1_prefix: true, agent: 'manager', kind: 'text', turn: 'r001-t01', block_id: 'b1', text: 'Round 1 earliest reply', at: t0 + 102 },
              { n: 3, v: 2, v1_prefix: true, agent: 'manager', kind: 'turn_end', turn: 'r001-t01', at: t0 + 103 }
            ],
            pending_inputs: [],
            more: false
          })
        }
        return jsonResponse({ items: [], pending_inputs: [], more: false })
      }
      if (url.pathname.includes('api/skills')) return jsonResponse({ skills: [] })
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    const sessionId = `orch:${pid}:manager`

    const tailRes = (await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })) as { ok: true; result: { ok: boolean; page: AgentSessionHistoryPage } }
    const tailPage = tailRes.result.page
    expect(tailPage.hasOlder).toBe(true)
    const seq0 = tailPage.window.oldest!.sequence

    // First "Load earlier messages" click: skips overlap chunk (before=60) and loads r002 (before=40)
    const before1Res = (await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'before' }
    })) as { ok: true; result: { ok: boolean; page: AgentSessionHistoryPage } }
    const before1 = before1Res.result.page
    expect(before1.hasOlder).toBe(true)
    const seq1 = before1.window.oldest!.sequence
    expect(seq1).toBeLessThan(seq0)
    expect(liveRequests.map((r) => r.before)).toEqual([null, '60', '40'])

    // Second "Load earlier messages" click: loads r001 (before=20) and exhausts history
    const before2Res = (await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'before' }
    })) as { ok: true; result: { ok: boolean; page: AgentSessionHistoryPage } }
    const before2 = before2Res.result.page
    expect(before2.hasOlder).toBe(false)
    const seq2 = before2.window.oldest!.sequence
    expect(seq2).toBeLessThan(seq1)

    // Verify strict chronological order: Round 1 < Round 2 < Round 3 (cursorless v1_prefix never appended at bottom!)
    const userTexts = before2.items
      .filter((it) => it.body.kind === 'message' && it.body.role === 'user')
      .map((it) =>
        it.body.kind === 'message' && it.body.blocks[0]?.type === 'text' ? it.body.blocks[0].text : ''
      )
    expect(userTexts).toEqual([
      'Round 1 earliest prompt',
      'Round 2 historical prompt',
      'Round 3 user prompt'
    ])
    const assistantTexts = before2.items
      .filter((it) => it.body.kind === 'message' && it.body.role === 'assistant')
      .map((it) =>
        it.body.kind === 'message' && it.body.blocks[0]?.type === 'text' ? it.body.blocks[0].text : ''
      )
    expect(assistantTexts).toEqual([
      'Round 1 earliest reply',
      'Round 2 historical reply',
      'Round 3 assistant reply'
    ])
  })

  it('reconciles stale hasOlderWs=true to false when /api/live?tail=500 already loaded wire seq 1..250', async () => {
    const pid = 'proj-pass3-reconcile-has-older'
    const t0 = 1_766_910_000

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:8774')
      if (url.pathname.includes('api/hub/workspaces')) {
        return jsonResponse(makePass3WorkspacesPayload(pid))
      }
      if (url.pathname.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 8,
          paused: false,
          run: { id: '20261227-030000', project: pid, workspace: `/tmp/${pid}` },
          agents: {
            manager: {
              id: 'manager',
              role: 'manager',
              status: 'idle',
              choice: { backend: 'claude', model: 'claude-opus-4-6', effort: 'max' }
            }
          }
        })
      }
      if (url.pathname.includes('api/live')) {
        // /api/live?tail=500 already includes wire seq 1 through 250 with more=false
        return jsonResponse({
          items: [
            { n: 0, v: 2, agent: 'manager', kind: 'turn_start', turn: 'r001-t01', cursor: { epoch: 0, seq: 1 }, at: t0 },
            { n: 1, v: 2, agent: 'manager', kind: 'input', turn: 'r001-t01', message_id: 'm-1', sender: 'user', sender_role: 'user', text: 'First wire message', cursor: { epoch: 0, seq: 2 }, at: t0 + 1 },
            { n: 2, v: 2, agent: 'manager', kind: 'text', turn: 'r001-t01', block_id: 'b1', text: 'First wire reply', cursor: { epoch: 0, seq: 3 }, at: t0 + 2 },
            { n: 3, v: 2, agent: 'manager', kind: 'turn_end', turn: 'r001-t01', cursor: { epoch: 0, seq: 4 }, at: t0 + 3 },
            { n: 247, v: 2, agent: 'manager', kind: 'turn_start', turn: 'r002-t01', cursor: { epoch: 0, seq: 247 }, at: t0 + 200 },
            { n: 248, v: 2, agent: 'manager', kind: 'input', turn: 'r002-t01', message_id: 'm-250', sender: 'user', sender_role: 'user', text: 'Latest wire message', cursor: { epoch: 0, seq: 248 }, at: t0 + 201 },
            { n: 249, v: 2, agent: 'manager', kind: 'text', turn: 'r002-t01', block_id: 'b250', text: 'Latest wire reply', cursor: { epoch: 0, seq: 249 }, at: t0 + 202 },
            { n: 250, v: 2, agent: 'manager', kind: 'turn_end', turn: 'r002-t01', cursor: { epoch: 0, seq: 250 }, at: t0 + 203 }
          ],
          pending_inputs: [],
          more: false
        })
      }
      if (url.pathname.includes('api/skills')) return jsonResponse({ skills: [] })
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    const sessionId = `orch:${pid}:manager`

    // First, WS snapshot arrives with limit=200 (seq 247..250) and hasOlder=true
    injectOrchStreamFrameForTests(sessionId, 'snapshot', {
      hasOlder: true,
      working: false,
      cursor: { epoch: 0, seq: 250 },
      events: [
        { agent: 'manager', kind: 'turn_start', turn: 'r002-t01', cursor: { epoch: 0, seq: 247 }, at: t0 + 200 },
        { agent: 'manager', kind: 'input', turn: 'r002-t01', message_id: 'm-250', sender: 'user', sender_role: 'user', text: 'Latest wire message', cursor: { epoch: 0, seq: 248 }, at: t0 + 201 },
        { agent: 'manager', kind: 'text', turn: 'r002-t01', block_id: 'b250', text: 'Latest wire reply', cursor: { epoch: 0, seq: 249 }, at: t0 + 202 },
        { agent: 'manager', kind: 'turn_end', turn: 'r002-t01', cursor: { epoch: 0, seq: 250 }, at: t0 + 203 }
      ]
    })

    // Then tail load fetches /api/live?tail=500 which already contains wire seq 1..250 -> hasOlder MUST reconcile to false!
    const tailRes = (await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })) as { ok: true; result: { ok: boolean; page: AgentSessionHistoryPage } }
    expect(tailRes.result.page.hasOlder).toBe(false)

    // Even if another WS snapshot repeats hasOlder=true, wire seq 1 is already present so hasOlder stays false
    injectOrchStreamFrameForTests(sessionId, 'snapshot', {
      hasOlder: true,
      working: false,
      cursor: { epoch: 0, seq: 250 },
      events: []
    })
    const beforeRes = (await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'before' }
    })) as { ok: true; result: { ok: boolean; page: AgentSessionHistoryPage } }
    expect(beforeRes.result.page.hasOlder).toBe(false)
  })

  it('renders NativeChatSessionOptionPickerTrigger optionsLabel and chevron with high-contrast text-chat-foreground/80', () => {
    render(
      <TooltipProvider>
        <Popover>
          <NativeChatSessionOptionPickerTrigger
            modelLabel="Claude Opus 4.6"
            optionsLabel="High"
            accessibleName="Model and effort"
            tooltipLabel="Claude Opus 4.6 · High"
            disabled={false}
            disabledReason={null}
            dispatched={false}
            triggerRef={createRef<HTMLButtonElement>()}
            onKeyDown={() => {}}
          />
        </Popover>
      </TooltipProvider>
    )

    const effortSpan = screen.getByText('High')
    expect(effortSpan.className).toContain('text-chat-foreground/80')
    const button = screen.getByRole('button', { name: 'Model and effort' })
    const chevron = button.querySelector('svg.lucide-chevron-down')
    expect(chevron).not.toBeNull()
    expect(chevron?.getAttribute('class') ?? '').toContain('text-chat-foreground/80')
  })
})
