import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  clearOrchAgentSeenStorageForTests,
  createOrchRuntimeApi,
  injectOrchStreamFrameForTests,
  resetOrchChatRuntimeSessionsForTests,
  resetOrchOptimisticGateStateForTests
} from '../src/renderer/src/web/orch-bridge/orch-chat-runtime'
import { createOrchFileApi } from '../src/renderer/src/web/orch-bridge/orch-fs-git-api'
import { createOrchPtyApi } from '../src/renderer/src/web/orch-bridge/orch-pty-api'
import {
  refreshOrchHubWorkspaces,
  refreshOrchProjectState
} from '../src/renderer/src/web/orch-bridge/orch-hub-store'
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import { structuredAgentSessionQueueSendsNext } from '../src/shared/agent-session/view/structured-agent-session-queue-sends-next'
import { isAgentSessionConversationCommandResult } from '../src/shared/agent-session/conversation-context/agent-session-conversation-command'
import {
  parseNativeChatResumeDraft,
  withNativeChatResumeCommand
} from '../src/renderer/src/components/native-chat/composer/pickers/use-native-chat-resume-command'
import {
  deriveComposerAutocomplete,
  isSkillPickerTriggered
} from '../src/shared/native-chat/input/composer/native-chat-composer-autocomplete'
import { getNativeChatAgentProfile } from '../src/shared/native-chat/input/commands/native-chat-agent-profiles'
import {
  OrchInputAttributionCard,
  resolveOrchInputAttribution
} from '../src/renderer/src/web/orch-ui/OrchInputAttribution'
import { ReviewNotesSendMenuContent } from '../src/renderer/src/components/editor/review-note-delivery/ReviewNotesSendMenuContent'
import { DropdownMenu, DropdownMenuContent } from '../src/renderer/src/components/ui/dropdown-menu'
import { readNativeChatComposerDraft } from '../src/renderer/src/components/native-chat/drafts/native-chat-composer-draft-store'
import { structuredAgentSessionDraftScopeKey } from '../src/renderer/src/components/native-chat/drafts/native-chat-draft-scope'
import { i18n } from '../src/renderer/src/i18n/i18n'
import TerminalPaneHeaderOverlay from '../src/renderer/src/components/terminal-pane/titles/TerminalPaneHeaderOverlay'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'

type MockJson = Record<string, unknown>

function jsonResp(body: MockJson, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeWorkspaces(projectId: string, paused = false) {
  return {
    ok: true,
    active_project_id: projectId,
    projects: [
      {
        id: projectId,
        name: projectId,
        workspace: `/tmp/${projectId}`,
        run_id: '20261226-200000',
        run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261226-200000`,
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
            model: 'claude.anthropic.claude-sonnet-4-6',
            backend: 'claude',
            effort: 'high',
            paired_with: 'worker-1',
            unread: 0
          }
        ]
      }
    ]
  }
}

describe('Task 40 Pass-2: Queue/Stop reconciliation, slash/skill commands, terminal, file search & selection quote', () => {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket

  beforeEach(async () => {
    ;(globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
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
    delete (globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
  })

  it('reconciles queuedMessages, nextQueuedMessageId, lingering turns, paused bubbles & queue mutations cleanly', async () => {
    const projectId = 'proj-pass2-q'
    let paused = false
    let managerWaiting = 0
    let managerRemovable: string[] = []
    let managerInsertable: string[] = []
    let managerStatus = 'writing'
    let refuseInsert = false
    const commandsSent: Array<{ type: string; payload: Record<string, unknown> }> = []
    let msgCounter = 100

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResp(makeWorkspaces(projectId, paused))
      }
      if (url.includes('api/state')) {
        return jsonResp({
          version: 2,
          rev: 10,
          paused,
          run: { id: 'r1', project: projectId, workspace: `/tmp/${projectId}` },
          agents: {
            manager: {
              id: 'manager',
              role: 'manager',
              status: managerStatus,
              waiting: managerWaiting,
              removable_messages: [...managerRemovable],
              insertable_messages: [...managerInsertable],
              choice: {
                backend: 'claude',
                model_id: 'claude.anthropic.claude-opus-4-6',
                model: 'claude-opus-4-6',
                effort: 'max'
              }
            }
          }
        })
      }
      if (url.includes('api/live')) {
        return jsonResp({ items: [], pending_inputs: [], more: false })
      }
      if (url.includes('api/skills')) {
        return jsonResp({ skills: [] })
      }
      if (url.includes('api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const cmdType = String(body.type ?? '')
        commandsSent.push({ type: cmdType, payload: body })
        if (cmdType === 'InsertWaitingMessage' && refuseInsert) {
          return jsonResp({ ok: false, error: 'Steer insert unavailable' }, 409)
        }
        if (cmdType === 'Chat') {
          const mid = `routing-msg-${++msgCounter}`
          if (body.delivery === 'send_next') {
            managerWaiting += 1
            managerRemovable.push(mid)
            managerInsertable.push(mid)
          }
          return jsonResp({ ok: true, data: { message_id: mid } })
        }
        if (cmdType === 'RemoveWaitingMessage') {
          const mid = String(body.message_id ?? '')
          managerRemovable = managerRemovable.filter((x) => x !== mid)
          managerInsertable = managerInsertable.filter((x) => x !== mid)
          managerWaiting = managerRemovable.length
          return jsonResp({ ok: true })
        }
        return jsonResp({ ok: true })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(projectId)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)

    const runtime = createOrchRuntimeApi()
    const sessionId = `orch:${projectId}:manager`
    const frames: Array<Record<string, unknown>> = []
    await runtime.subscribe!(
      { method: 'agentSession.subscribe', params: { sessionId } },
      (resp) => {
        if (resp.ok) frames.push(resp.result as Record<string, unknown>)
      }
    )

    // 1. Start a running turn on manager
    injectOrchStreamFrameForTests(sessionId, 'batch', {
      working: true,
      cursor: { epoch: 1, seq: 1 },
      events: [{ kind: 'turn_start', turn: 'r001-t01', cursor: { epoch: 1, seq: 1 } }]
    })

    // 2. User submits follow-up with queue-if-active -> queued card + send_next with stored orchMessageId
    const sendRes = await runtime.call!({
      method: 'agentSession.send',
      params: {
        envelope: { sessionId, clientOperationId: 'op_1' },
        delivery: 'queue-if-active',
        body: { blocks: [{ type: 'text', text: 'Build calc.py with tests' }] }
      }
    })
    expect(sendRes.ok).toBe(true)
    const histWhileWorking = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    const pageWorking = (histWhileWorking as { ok: true; result: { page: Record<string, unknown> } }).result.page
    expect((pageWorking.queuedMessages as unknown[]).length).toBe(1)
    expect(pageWorking.nextQueuedMessageId).toBeTruthy()
    expect(pageWorking.working).toBe(true)

    // 3. Backend consumes the input (`StreamKind.INPUT` matching message_id) and finishes turn WITHOUT turn_end (working: false)
    managerWaiting = 0
    managerRemovable = []
    managerInsertable = []
    managerStatus = 'idle'
    injectOrchStreamFrameForTests(sessionId, 'batch', {
      working: false,
      cursor: { epoch: 1, seq: 2 },
      events: [
        {
          kind: 'input',
          message_id: 'routing-msg-101',
          sender: 'user',
          text: 'Build calc.py with tests',
          turn: 'r001-t02',
          cursor: { epoch: 1, seq: 2 }
        }
      ]
    })

    const histAfterConsume = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    const pageAfter = (histAfterConsume as { ok: true; result: { page: Record<string, unknown> } }).result.page
    expect(pageAfter.queuedMessages).toEqual([])
    expect(pageAfter.nextQueuedMessageId).toBeNull()
    expect(pageAfter.working).toBe(false)
    expect(
      structuredAgentSessionQueueSendsNext(
        {
          queuedMessages: (pageAfter.queuedMessages as never) ?? [],
          queuePause: (pageAfter.queuePause as never) ?? null,
          nextQueuedMessageId: (pageAfter.nextQueuedMessageId as string | null) ?? null
        },
        {
          agent: 'claude',
          isWorking: Boolean(pageAfter.working),
          isMonitoring: false
        }
      )
    ).toBe(false)
    const latestTurn = pageAfter.latestTurn as { turn: { state: string } } | null
    expect(latestTurn?.turn.state).toBe('completed')

    // 4. Queue mutation actions: Steer (`InsertWaitingMessage`), Edit (`RemoveWaitingMessage` + `Chat`), Delete (`RemoveWaitingMessage`)
    injectOrchStreamFrameForTests(sessionId, 'batch', {
      working: true,
      cursor: { epoch: 1, seq: 3 },
      events: [{ kind: 'turn_start', turn: 'r001-t03', cursor: { epoch: 1, seq: 3 } }]
    })
    const qA = await runtime.call!({
      method: 'agentSession.send',
      params: {
        envelope: { sessionId, clientOperationId: 'op_2' },
        delivery: 'queue-if-active',
        body: { blocks: [{ type: 'text', text: 'Draft one' }] }
      }
    })
    const qAId = ((qA as { ok: true; result: { value: { queued: { messageId: string } } } }).result.value.queued.messageId)
    await runtime.call!({
      method: 'agentSession.queuedMessageUpdate',
      params: {
        envelope: { sessionId },
        messageId: qAId,
        body: { blocks: [{ type: 'text', text: 'Draft one edited' }] }
      }
    })
    expect(commandsSent.some((c) => c.type === 'RemoveWaitingMessage' && c.payload.message_id === 'routing-msg-102')).toBe(true)

    await runtime.call!({
      method: 'agentSession.queuedMessageSend',
      params: { envelope: { sessionId }, messageId: qAId }
    })
    expect(commandsSent.some((c) => c.type === 'InsertWaitingMessage' && c.payload.message_id === 'routing-msg-103')).toBe(true)

    const qB = await runtime.call!({
      method: 'agentSession.send',
      params: {
        envelope: { sessionId, clientOperationId: 'op_3' },
        delivery: 'queue-if-active',
        body: { blocks: [{ type: 'text', text: 'Delete me' }] }
      }
    })
    const qBId = ((qB as { ok: true; result: { value: { queued: { messageId: string } } } }).result.value.queued.messageId)
    await runtime.call!({
      method: 'agentSession.queuedMessageDelete',
      params: { envelope: { sessionId }, messageId: qBId }
    })
    expect(commandsSent.some((c) => c.type === 'RemoveWaitingMessage' && c.payload.message_id === 'routing-msg-104')).toBe(true)

    // 5. Paused state: queuePause set with nextQueuedMessageId === null, and status:paused:local:* pruned on resume
    injectOrchStreamFrameForTests(sessionId, 'batch', { working: false, cursor: { epoch: 1, seq: 4 }, events: [] })
    paused = true
    await refreshOrchProjectState(projectId)

    await runtime.call!({
      method: 'agentSession.send',
      params: {
        envelope: { sessionId, clientOperationId: 'op_paused_direct' },
        body: { blocks: [{ type: 'text', text: 'Direct paused message' }] }
      }
    })
    await runtime.call!({
      method: 'agentSession.send',
      params: {
        envelope: { sessionId, clientOperationId: 'op_paused_queued' },
        delivery: 'queue-if-active',
        body: { blocks: [{ type: 'text', text: 'Queued paused message' }] }
      }
    })
    const histPaused = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    const pagePaused = (histPaused as { ok: true; result: { page: Record<string, unknown> } }).result.page
    expect(pagePaused.queuePause).toEqual({ kind: 'manual', reason: 'Run is paused' })
    expect(pagePaused.nextQueuedMessageId).toBeNull()
    expect(
      (pagePaused.items as Array<{ itemId: string }>).some((it) =>
        it.itemId.startsWith('status:paused:local:')
      )
    ).toBe(true)

    // Resume run -> status:paused:local:* is pruned immediately
    paused = false
    managerWaiting = 0
    managerRemovable = []
    managerInsertable = []
    await refreshOrchProjectState(projectId)

    const histResumed = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    const pageResumed = (histResumed as { ok: true; result: { page: Record<string, unknown> } }).result.page
    expect(pageResumed.queuePause).toBeNull()
    expect(
      (pageResumed.items as Array<{ itemId: string }>).some((it) =>
        it.itemId.startsWith('status:paused:local:')
      )
    ).toBe(false)
  })

  it('handles /compact & /reset conversationCommand contract, cross-harness /model, mcpServers.* safety, /resume suppression & $ skills across all 6 harnesses', async () => {
    const projectId = 'proj-pass2-slash'
    const commandsSent: Array<{ type: string; payload: Record<string, unknown> }> = []
    let failCompact = false

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResp(makeWorkspaces(projectId, false))
      if (url.includes('api/state')) {
        return jsonResp({
          version: 2,
          rev: 1,
          paused: false,
          run: { id: 'r1', project: projectId, workspace: `/tmp/${projectId}` },
          agents: {
            manager: {
              id: 'manager',
              role: 'manager',
              status: 'idle',
              choice: {
                backend: 'claude',
                model_id: 'claude.anthropic.claude-opus-4-6',
                model: 'claude-opus-4-6',
                effort: 'max'
              }
            }
          }
        })
      }
      if (url.includes('api/models')) {
        return jsonResp({
          models: [
            {
              id: 'claude.anthropic.claude-opus-4-6',
              backend: 'claude',
              model: 'claude-opus-4-6',
              label: 'Claude Opus 4.6',
              efforts: ['low', 'medium', 'high', 'max'],
              default_effort: 'high'
            },
            {
              id: 'codex.ali.gpt-5.4',
              backend: 'codex',
              model: 'gpt-5.4',
              label: 'GPT-5.4',
              efforts: ['low', 'medium', 'high'],
              default_effort: 'high'
            }
          ]
        })
      }
      if (url.includes('api/live')) return jsonResp({ items: [], pending_inputs: [], more: false })
      if (url.includes('api/skills')) return jsonResp({ skills: [{ name: 'ablation-audit', scope: 'project' }] })
      if (url.includes('api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        commandsSent.push({ type: String(body.type ?? ''), payload: body })
        if (body.type === 'CompactWorker' && failCompact) {
          return jsonResp({ ok: false, error: 'An open agent session is required.' }, 409)
        }
        return jsonResp({ ok: true })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(projectId)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(projectId)

    const runtime = createOrchRuntimeApi()
    const sessionId = `orch:${projectId}:manager`

    // 1. Capabilities exclude 'mcp-servers.v1' & mcpServers.* returns safe empty arrays
    const status = await runtime.getStatus!()
    expect(status.capabilities).not.toContain('mcp-servers.v1')
    for (const method of ['mcpServers.list', 'mcpServers.problems', 'mcpServers.discover', 'mcpServers.sessions.stale']) {
      const mcpRes = await runtime.call!({ method, params: {} })
      expect(mcpRes.ok).toBe(true)
      const val = (mcpRes as { ok: true; result: { servers: unknown[]; problems: unknown[] } }).result
      expect(Array.isArray(val.servers)).toBe(true)
      expect(Array.isArray(val.problems)).toBe(true)
    }

    // 2. /compact returns valid AgentSessionConversationCommandResult (completed and unknown+error on refusal)
    const compactOk = await runtime.call!({
      method: 'agentSession.conversationCommand',
      params: { envelope: { sessionId }, command: 'compact', instructions: 'Keep equations' }
    })
    expect(compactOk.ok).toBe(true)
    const compactVal = (compactOk as { ok: true; result: { value: unknown } }).result.value
    expect(isAgentSessionConversationCommandResult(compactVal)).toBe(true)
    expect(compactVal).toEqual({ command: 'compact', state: 'completed' })

    failCompact = true
    const compactRefused = await runtime.call!({
      method: 'agentSession.conversationCommand',
      params: { envelope: { sessionId }, command: 'compact' }
    })
    const refusedVal = (compactRefused as { ok: true; result: { value: unknown } }).result.value
    expect(isAgentSessionConversationCommandResult(refusedVal)).toBe(true)
    expect(refusedVal).toMatchObject({ command: 'compact', state: 'unknown' })

    // 3. /reset / /clear emits a `type: 'reset'` subscribe frame and returns `{ command: 'clear', state: 'completed' }`
    const observedFrames: Array<{ type: string }> = []
    await runtime.subscribe!(
      { method: 'agentSession.subscribe', params: { sessionId } },
      (ev) => {
        if (ev.ok) observedFrames.push(ev.result as { type: string })
      }
    )
    injectOrchStreamFrameForTests(sessionId, 'batch', {
      working: false,
      cursor: { epoch: 1, seq: 1 },
      events: [{ kind: 'text', text: 'Old assistant text', cursor: { epoch: 1, seq: 1 } }]
    })
    const clearRes = await runtime.call!({
      method: 'agentSession.conversationCommand',
      params: { envelope: { sessionId }, command: 'clear' }
    })
    const clearVal = (clearRes as { ok: true; result: { value: unknown } }).result.value
    expect(isAgentSessionConversationCommandResult(clearVal)).toBe(true)
    expect(clearVal).toEqual({ command: 'clear', state: 'completed' })
    expect(observedFrames.some((f) => f.type === 'reset')).toBe(true)

    // 4. Cross-harness `/model gpt-5.4` resolves short model name across backends & clamps effort (`max` -> `high`)
    const optsRes = await runtime.call!({
      method: 'agentSession.options',
      params: { sessionId }
    })
    const optsModels = ((optsRes as { ok: true; result: { models: Array<{ id: string }> } }).result.models)
    expect(optsModels.map((m) => m.id)).toContain('codex.ali.gpt-5.4')

    await runtime.call!({
      method: 'agentSession.setOption',
      params: { envelope: { sessionId }, key: 'model', value: 'gpt-5.4' }
    })
    expect(commandsSent).toContainEqual({
      type: 'SwitchModel',
      payload: expect.objectContaining({
        agent: 'manager',
        model: 'codex.ali.gpt-5.4',
        effort: 'high'
      })
    })

    // 5. `/resume` suppressed under __ORCH_WEB_SHELL__
    const baseCmds = [{ name: 'compact', description: 'Compact' }]
    expect(withNativeChatResumeCommand(baseCmds).map((c) => c.name)).toEqual(['compact'])
    expect(parseNativeChatResumeDraft('/resume foo')).toBeNull()

    // 6. `$` skill autocomplete opens across all 6 harnesses (`claude`, `codex`, `opencode`, `antigravity`, `qwen-code`, `qoder-cn`)
    const reportedSkills = [{ name: 'ablation-audit', description: 'Audit skill', path: '.orch/skills/ablation-audit/SKILL.md' }]
    for (const agent of ['claude', 'codex', 'opencode', 'antigravity', 'qwen-code', 'qoder-cn'] as const) {
      const profile = getNativeChatAgentProfile(agent)
      expect(isSkillPickerTriggered('$abl', profile)).toBe(true)
      const ac = deriveComposerAutocomplete(
        '$abl',
        4,
        [],
        [
          {
            id: 'project:ablation-audit',
            name: 'ablation-audit',
            description: 'Audit skill',
            providers: ['claude', 'codex', 'agent-skills'],
            sourceKind: 'repo',
            sourceLabel: 'Project',
            rootPath: '/tmp/.orch/skills',
            rootPaths: ['/tmp/.orch/skills'],
            directoryPath: '/tmp/.orch/skills/ablation-audit',
            skillFilePath: '/tmp/.orch/skills/ablation-audit/SKILL.md',
            installed: true,
            updatedAt: 1
          }
        ],
        profile,
        undefined,
        null,
        reportedSkills
      )
      expect(ac.mode).toBe('slash')
      if (ac.mode === 'slash') {
        expect(ac.prefix).toBe('$')
        expect(ac.skillsEnabled).toBe(true)
        expect(ac.items.some((it) => it.kind === 'skill' && it.token === '$ablation-audit')).toBe(true)
      }
    }
  })

  it('hides Switch-to-Chat in Terminal header, replays pre-attach PTY bytes, fixes File Search & routes Selection Add-to-Chat to Orch Roster', async () => {
    const projectId = 'proj-pass2-fs'
    const commandsSent: Array<Record<string, unknown>> = []

    // 1. Terminal header hides TerminalPaneResumeInChatButton & Hand Off to Agent under __ORCH_WEB_SHELL__
    const managedPane = {
      id: 1,
      leafId: '00000000-0000-4000-8000-000000000001' as never,
      ptyId: 'pane_tab1_leaf1',
      container: document.createElement('div'),
      terminal: {} as never,
      fitAddon: {} as never
    }
    const { container: headerDom } = render(
      <TooltipProvider>
        <TerminalPaneHeaderOverlay
          tabId="tab-1"
          worktreeId="/tmp/proj-pass2-fs"
          cwd="/tmp/proj-pass2-fs"
          showAlwaysOnHeaders={true}
          showSplitButton={false}
          isTabPinned={false}
          paneCount={1}
          hasPaneHeader={true}
          activePaneId={1}
          panes={[managedPane as never]}
          paneTitles={{ 1: 'bash' }}
          sessionRestoredBannerPaneIds={new Map()}
          paneTitleOverlayRects={{
            1: { left: 0, top: 0, width: 800, height: 28, splitSide: 'right' } as never
          }}
          renamingPaneId={null}
          renameValue=""
          renameInputRef={{ current: null }}
          titleUsesLightSurface={false}
          paneTitleBackground="#111"
          terminalContentVisible={true}
          hiddenStartupStyle={{}}
          managerRef={{ current: null }}
          paneTransportsRef={{ current: new Map() }}
          canShowTerminal={false}
          canResumeInNewNativeChat={true}
          canContinueAgentSessionInNewSession={true}
          onSplitPane={() => {}}
          onBeginPaneDrag={() => {}}
          onActivatePaneTitleInteraction={() => {}}
          onPaneTitleContextMenu={() => {}}
          onStartRename={() => {}}
          onRemoveTitle={() => {}}
          onClosePane={() => {}}
          onRenameValueChange={() => {}}
          onRenameSubmit={() => {}}
          onRenameCancel={() => {}}
          onRenameBlur={() => {}}
        />
      </TooltipProvider>
    )
    expect(headerDom.textContent).not.toContain('Switch to Chat')
    expect(headerDom.querySelector('[aria-label="Hand Off to Agent"]')).toBeNull()

    // 2. PTY pre-subscribe replay buffer flushes cleanly when onData subscribes after spawn
    class FakePtyWs {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(_url: string) {
        queueMicrotask(() => {
          this.onopen?.()
          this.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'root@orch:/workspace$ ' }) })
          this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) })
        })
      }
      send(_data: string) {}
      close() {}
    }
    globalThis.WebSocket = FakePtyWs as unknown as typeof WebSocket

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResp(makeWorkspaces(projectId, false))
      if (url.includes('api/hub/fs') && init?.method === 'POST') {
        return jsonResp({ ok: false, error: 'forbidden' }, 403)
      }
      if (url.includes('api/file-save')) {
        return jsonResp({ ok: true, sha256: 'saved_sha_1' })
      }
      if (url.includes('api/hub/fs') && url.includes('mode=files')) {
        return jsonResp({
          matches: [{ file: 'src/calc.py', kind: 'file' }, { file: 'tests/test_calc.py', kind: 'file' }]
        })
      }
      if (url.includes('api/hub/fs') && url.includes('mode=content')) {
        return jsonResp({
          matches: [
            { file: 'src/calc.py', line: 0, preview: 'src/calc.py', kind: 'file' },
            {
              file: 'src/calc.py',
              line: 14,
              column: 9,
              match_length: 7,
              preview: '    def compute(x: int) -> int:',
              kind: 'content'
            }
          ],
          truncated: false
        })
      }
      if (url.includes('api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        commandsSent.push(body)
        return jsonResp({ ok: true })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(projectId)
    await refreshOrchHubWorkspaces()

    const pty = createOrchPtyApi()
    await pty.spawn!({ sessionId: 'pane_tab1_leaf1', cols: 80, rows: 24 })
    const receivedChunks: string[] = []
    const unsubPty = pty.onData!((ev) => {
      if (ev.id === 'pane_tab1_leaf1') receivedChunks.push(ev.data)
    })
    expect(receivedChunks.join('')).toContain('root@orch:/workspace$ ')
    unsubPty()

    // 3. File Search: `files.searchPaths` returns RuntimeFileListResult; `search` handles undefined rootPath + worktree selector + exact column + 403 file-save fallback
    const runtime = createOrchRuntimeApi()
    const pathRes = await runtime.call!({
      method: 'files.searchPaths',
      params: { worktree: `path:/tmp/${projectId}`, query: 'calc', limit: 10 }
    })
    expect(pathRes.ok).toBe(true)
    const pathList = (pathRes as { ok: true; result: { files: Array<{ relativePath: string }>; quickOpenSearchVersion: number } }).result
    expect(pathList.quickOpenSearchVersion).toBe(2)
    expect(pathList.files.map((f) => f.relativePath)).toEqual(['src/calc.py', 'tests/test_calc.py'])

    const fsApi = createOrchFileApi()
    const contentRes = await fsApi.search!({
      worktree: `path:/tmp/${projectId}`,
      query: 'compute',
      caseSensitive: true
    } as never)
    expect(contentRes.totalMatches).toBe(1) // filename hit filtered out!
    expect(contentRes.files[0]?.relativePath).toBe('src/calc.py')
    expect(contentRes.files[0]?.matches[0]).toEqual({
      line: 14,
      column: 9,
      lineContent: '    def compute(x: int) -> int:',
      matchLength: 7
    })

    const saveRes = await fsApi.writeFile!({
      filePath: `/tmp/${projectId}/.orch/goal.md`,
      content: '# Updated Goal\n'
    } as never)
    expect((saveRes as unknown as { status: string }).status).toBe('written')

    // 4. OrchInputAttributionCard has `data-native-chat-quote-source` and localizes EN <-> ZH
    const attr = resolveOrchInputAttribution({ sender: 'manager', sender_role: 'manager' })
    const longText = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: verify rubric item`).join('\n')
    const { rerender } = render(<OrchInputAttributionCard text={longText} attribution={attr} />)
    expect(screen.getByTestId('orch-input-body').hasAttribute('data-native-chat-quote-source')).toBe(true)
    expect(screen.getByTestId('orch-input-attribution-badge').textContent).toBe('From Manager')
    expect(screen.getByTestId('orch-input-collapse-toggle').textContent).toContain('Show all (12 lines)')

    await act(async () => {
      await i18n.changeLanguage('zh-CN')
    })
    rerender(<OrchInputAttributionCard text={longText} attribution={attr} />)
    expect(screen.getByTestId('orch-input-attribution-badge').textContent).toContain('来自总控')
    expect(screen.getByTestId('orch-input-collapse-toggle').textContent).toContain('展开全部')
    await act(async () => {
      await i18n.changeLanguage('en')
    })

    // 5. ReviewNotesSendMenuContent replaces "New agent" with Orch Team Roster targets & appends quote to target draft
    render(
      <TooltipProvider>
        <DropdownMenu open={true}>
          <DropdownMenuContent>
            <ReviewNotesSendMenuContent
              worktreeId={`/tmp/${projectId}`}
              groupId="group-1"
              prompt="> Quoted paragraph from spec"
              mode="add-to-chat"
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>
    )
    expect(screen.queryByText('New agent')).toBeNull()
    const workerTarget = screen.getByTestId('orch-send-note-target-worker-1')
    expect(workerTarget.textContent).toContain('worker-1')
    fireEvent.click(workerTarget)
    const workerScope = structuredAgentSessionDraftScopeKey(`orch:${projectId}:worker-1`)
    expect(readNativeChatComposerDraft(workerScope).text).toContain('Quoted paragraph from spec')
  })
})
