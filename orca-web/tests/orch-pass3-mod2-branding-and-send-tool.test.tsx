import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { i18n } from '../src/renderer/src/i18n/i18n'
import Landing from '../src/renderer/src/components/onboarding/landing/Landing'
import { LandingBrand } from '../src/renderer/src/components/onboarding/landing/landing-layout'
import TabGroupPanel from '../src/renderer/src/components/tab-group/TabGroupPanel'
import { NativeChatToolLine } from '../src/renderer/src/components/native-chat/tools/lines/NativeChatToolLine'
import { NativeChatVisualOwnerContext } from '../src/renderer/src/components/native-chat/media/visuals/native-chat-visual-owner'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import { ConfirmationDialogContext } from '../src/renderer/src/components/dismiss/confirmation/confirmation-dialog-context'
import { useAppStore } from '../src/renderer/src/store'
import { createOrchFileApi } from '../src/renderer/src/web/orch-bridge/orch-fs-git-api'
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
import { setActiveOrchProjectId } from '../src/renderer/src/web/orch-bridge/orch-url'
import { OPEN_ORCH_ADD_PROJECT_EVENT } from '../src/renderer/src/web/orch-ui/orch-tab-actions'
import {
  formatOrchSendMessageBody,
  isOrchSendMessageToolName,
  nativeChatToolLineLabel,
  parseOrchSendMessageInput
} from '../src/shared/native-chat/tools/native-chat-tool-line-label'
import { nativeChatToolRowVerb } from '../src/renderer/src/components/native-chat/tools/lines/native-chat-tool-line-label'
import {
  isOrchSendMessageCall,
  nativeChatWorkRunMember,
  nativeChatWorkRunSpans
} from '../src/shared/native-chat/transcript/folding/native-chat-work-run'
import { projectStructuredItemsToNativeChat } from '../src/shared/agent-session/view/structured-agent-session-projection'
import type { AgentSessionHistoryPage } from '../src/shared/agent-session/agent-session-wire'
import type {
  NativeChatMessage,
  NativeChatToolCallBlock,
  NativeChatToolResultBlock
} from '../src/shared/native-chat/native-chat-types'

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeWorkspacesPayload(
  projectId: string,
  options?: { withManager?: boolean; empty?: boolean }
) {
  if (options?.empty) {
    return {
      ok: true,
      active_project_id: '',
      projects: []
    }
  }
  const withManager = options?.withManager !== false
  const roster = [
    ...(withManager
      ? [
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
            effort: 'high',
            paired_with: '',
            unread: 0
          }
        ]
      : []),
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
    }
  ]
  return {
    ok: true,
    active_project_id: projectId,
    projects: [
      {
        id: projectId,
        name: projectId,
        workspace: `/tmp/${projectId}`,
        run_id: '20261227-050000',
        run_dir: `/tmp/${projectId}/.orch/runs/${projectId}/20261227-050000`,
        is_git: true,
        branch: 'v2-dev',
        paused: false,
        has_orch_run: true,
        mode: 'local',
        roster
      }
    ]
  }
}

describe('Pass-3 Modules 2 & 3 Slice 4: Branding, Empty Landing, Virtual FS Guard & send_message Attribution', () => {
  const originalFetch = globalThis.fetch
  const originalWindowApi = (window as unknown as { api?: unknown }).api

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
    ;(window as unknown as { api?: unknown }).api = originalWindowApi
    vi.restoreAllMocks()
    delete (globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
    delete (window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
  })

  it('ships minimalist geometric Orch SVG logo + favicon and points index.html favicon to orch-mark.svg', () => {
    const logoSvg = fs.readFileSync(path.resolve(__dirname, '../resources/logo.svg'), 'utf8')
    const markSvg = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/src/assets/app-icons/orch-mark.svg'),
      'utf8'
    )
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8')

    expect(logoSvg).toContain('<svg')
    expect(logoSvg).toContain('viewBox="0 0 64 64"')
    expect(logoSvg).toContain('<circle')
    expect(logoSvg).not.toContain('Inkscape')

    expect(markSvg).toContain('<svg')
    expect(markSvg).toContain('viewBox="0 0 64 64"')
    expect(markSvg).toContain('prefers-color-scheme: dark')

    expect(indexHtml).toContain(
      '<link rel="icon" type="image/svg+xml" href="./src/assets/app-icons/orch-mark.svg" />'
    )
    expect(indexHtml).not.toContain('orca-blue-preview.webp')
    expect(indexHtml).toContain('<title>Orch</title>')
  })

  it('renders theme-adaptive Orch brand mark and clean Orch quick actions in Landing (with Manager, without Manager, and zero projects)', async () => {
    // 1. With Manager present
    const pid = 'proj-landing-mgr'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeWorkspacesPayload(pid))
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 1,
          paused: false,
          run: { id: '20261227-050000', project: pid, workspace: `/tmp/${pid}` },
          agents: {}
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()

    const openFileSpy = vi.fn(() => 'orch-view::board')
    const openTerminalSpy = vi.fn()
    const setActiveViewSpy = vi.fn()
    const setActiveWorktreeSpy = vi.fn()
    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })

    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      groupsByWorktree: {
        [worktreeId]: [{ id: 'g1', worktreeId, tabOrder: [], activeTabId: null }]
      },
      activeGroupIdByWorktree: { [worktreeId]: 'g1' },
      unifiedTabsByWorktree: { [worktreeId]: [] },
      openFile: openFileSpy as never,
      openNewTerminalTabInActiveWorkspace: openTerminalSpy as never,
      setActiveView: setActiveViewSpy as never,
      setActiveWorktree: setActiveWorktreeSpy as never
    } as never)

    const { container, unmount } = render(<Landing />)

    expect(container.textContent).toContain('Orch')
    expect(container.textContent).not.toMatch(/\bORCA\b/)
    expect(container.textContent).not.toContain('Star on GitHub')
    expect(container.textContent).not.toContain('Create worktree')
    expect(container.textContent).not.toContain('Move up workspace')
    expect(container.textContent).not.toContain('Move down workspace')

    const brandMark = screen.getByTestId('orch-landing-brand-mark')
    expect(brandMark.className).toContain('bg-card')
    expect(brandMark.className).toContain('border-border')
    expect(screen.getByAltText('Orch logo')).toBeTruthy()

    const primaryActions = screen.getByTestId('orch-landing-primary-actions')
    expect(primaryActions.querySelectorAll('button')).toHaveLength(2)
    expect(screen.getByTestId('orch-landing-open-chat').textContent).toContain('Open Manager Chat')
    expect(screen.getByTestId('orch-landing-open-inspector').textContent).toContain('Inspector')

    const quickEntries = screen.getByTestId('orch-landing-quick-entries')
    expect(quickEntries.querySelectorAll('button')).toHaveLength(4)
    expect(screen.getByTestId('orch-landing-entry-board').textContent).toContain(
      'Open Assignment Board'
    )
    expect(screen.getByTestId('orch-landing-entry-rubrics').textContent).toContain('Open Rubrics')
    expect(screen.getByTestId('orch-landing-entry-terminal').textContent).toContain('Open Terminal')
    expect(screen.getByTestId('orch-landing-entry-skills').textContent).toContain('Open Skills')

    fireEvent.click(screen.getByTestId('orch-landing-entry-board'))
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'orch-view::board' }),
      expect.anything()
    )

    fireEvent.click(screen.getByTestId('orch-landing-entry-rubrics'))
    expect(openFileSpy).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'orch-view::rubrics' }),
      expect.anything()
    )

    fireEvent.click(screen.getByTestId('orch-landing-entry-terminal'))
    expect(openTerminalSpy).toHaveBeenCalledWith('g1')

    fireEvent.click(screen.getByTestId('orch-landing-entry-skills'))
    expect(setActiveViewSpy).toHaveBeenCalledWith('skills')
    unmount()

    // 2. Active project with NO Manager -> "Open Team Chat"
    const pidNoMgr = 'proj-landing-nomgr'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse(makeWorkspacesPayload(pidNoMgr, { withManager: false }))
      }
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 1,
          paused: false,
          run: { id: '20261227-050000', project: pidNoMgr, workspace: `/tmp/${pidNoMgr}` },
          agents: {}
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pidNoMgr)
    await refreshOrchHubWorkspaces()

    const { unmount: unmountNoMgr } = render(<Landing />)
    expect(screen.getByTestId('orch-landing-open-chat').textContent).toContain('Open Team Chat')
    unmountNoMgr()

    // 3. Zero projects -> clean Add Project CTA dispatching OPEN_ORCH_ADD_PROJECT_EVENT
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) {
        return jsonResponse(makeWorkspacesPayload('none', { empty: true }))
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId('')
    await refreshOrchHubWorkspaces()

    const addProjectEventSpy = vi.fn()
    window.addEventListener(OPEN_ORCH_ADD_PROJECT_EVENT, addProjectEventSpy)
    const { container: emptyDom, unmount: unmountEmpty } = render(<Landing />)
    expect(emptyDom.textContent).not.toContain('Create worktree')
    expect(emptyDom.textContent).not.toContain('Star on GitHub')
    const addBtn = screen.getByTestId('orch-landing-add-project')
    expect(addBtn.textContent).toContain('Add Project')
    fireEvent.click(addBtn)
    expect(addProjectEventSpy).toHaveBeenCalledTimes(1)
    window.removeEventListener(OPEN_ORCH_ADD_PROJECT_EVENT, addProjectEventSpy)
    unmountEmpty()

    // Brand component standalone check in ZH locale (must still say Orch, not ORCA!)
    await i18n.changeLanguage('zh')
    const { container: zhBrand } = render(<LandingBrand />)
    expect(zhBrand.textContent).toContain('Orch')
    expect(zhBrand.textContent).not.toContain('ORCA')
  })

  it('includes Open Manager Chat in OrchEmptyTabGroupLanding alongside Assignment Board, Rubrics, Terminal, Mirror, and Message Log with zero Orca branding', async () => {
    const pid = 'proj-empty-group'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeWorkspacesPayload(pid))
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 1,
          paused: false,
          run: { id: '20261227-050000', project: pid, workspace: `/tmp/${pid}` },
          agents: {}
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()

    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })
    useAppStore.setState({
      activeView: 'terminal',
      activeWorktreeId: worktreeId,
      groupsByWorktree: {
        [worktreeId]: [{ id: 'grp-empty', worktreeId, tabOrder: [], activeTabId: null }]
      },
      activeGroupIdByWorktree: { [worktreeId]: 'grp-empty' },
      unifiedTabsByWorktree: { [worktreeId]: [] },
      splitLandingGroupIds: { 'grp-empty': worktreeId }
    } as never)

    const { container, rerender } = render(
      <ConfirmationDialogContext.Provider value={async () => true}>
        <TooltipProvider>
          <TabGroupPanel
            groupId="grp-empty"
            worktreeId={worktreeId}
            isVisible={true}
            isFocused={true}
            hasSplitGroups={false}
            reserveClosedExplorerToggleSpace={false}
            reserveCollapsedSidebarHeaderSpace={false}
          />
        </TooltipProvider>
      </ConfirmationDialogContext.Provider>
    )

    // Root unsplit empty tab group reuses the deduplicated Orch Landing layout
    const landing = container.querySelector('[data-orch-empty-tab-group-landing="true"]')
    expect(landing).not.toBeNull()
    const rootText = landing!.textContent ?? ''
    expect(rootText).toContain('Open Manager Chat')
    expect(rootText).toContain('Inspector')
    expect(rootText).toContain('Open Assignment Board')
    expect(rootText).toContain('Open Rubrics')
    expect(rootText).toContain('Open Terminal')
    expect(rootText).toContain('Open Skills')
    expect(rootText).not.toMatch(/\bOrca\b/i)

    // Secondary split pane retains the compact Command view picker with zero Orca branding
    rerender(
      <ConfirmationDialogContext.Provider value={async () => true}>
        <TooltipProvider>
          <TabGroupPanel
            groupId="grp-empty"
            worktreeId={worktreeId}
            isVisible={true}
            isFocused={true}
            hasSplitGroups={true}
            reserveClosedExplorerToggleSpace={false}
            reserveCollapsedSidebarHeaderSpace={false}
          />
        </TooltipProvider>
      </ConfirmationDialogContext.Provider>
    )
    const splitLanding = container.querySelector('[data-orch-empty-tab-group-landing="true"]')
    expect(splitLanding).not.toBeNull()
    const splitText = splitLanding!.textContent ?? ''
    expect(splitText).toContain('Open Manager Chat')
    expect(splitText).toContain('Assignment Board')
    expect(splitText).toContain('Rubrics')
    expect(splitText).toContain('Terminal')
    expect(splitText).toContain('Mirror')
    expect(splitText).toContain('Message Log')
    expect(splitText).not.toMatch(/\bOrca\b/i)
  })

  it('guards synthetic orch-view::* paths in orch-fs-git-api readFile and stat without hitting /api/file or /api/hub/fs', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse({ error: 'should not be called' }, 404))
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const fsApi = createOrchFileApi()
    const doc = await fsApi.readFile!({ filePath: 'orch-view::board' })
    expect(doc.content).toBe('')
    expect(doc.isBinary).toBe(false)
    expect(doc.mimeType).toBe('text/plain')

    const statRes = await fsApi.stat!({ filePath: 'orch-view::rubrics:A-1' })
    expect((statRes as { isFile?: boolean }).isFile).toBe(true)
    expect(statRes.isDirectory).toBe(false)
    expect(statRes.size).toBe(0)

    const exists = await fsApi.pathExists!({ filePath: 'orch-view::log' })
    expect(exists).toBe(true)

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps send_message outside folded work runs and formats recipient attribution cleanly across running, completed, and failed states', () => {
    expect(isOrchSendMessageToolName('send_message')).toBe(true)
    expect(isOrchSendMessageToolName('mcp__orch__send_message')).toBe(true)
    expect(isOrchSendMessageToolName('orch__send_message')).toBe(true)
    expect(isOrchSendMessageToolName('read_file')).toBe(false)

    const runningCall: NativeChatToolCallBlock = {
      type: 'tool-call',
      name: 'mcp__orch__send_message',
      callId: 'c1',
      state: 'running',
      input: { to: 'worker-1', body: 'Build calculator' }
    }
    const completedReviewCall: NativeChatToolCallBlock = {
      type: 'tool-call',
      name: 'send_message',
      callId: 'c2',
      state: 'completed',
      input: {
        to: 'worker-1',
        body: 'Implement safe_div',
        review: true,
        critic_instructions: 'Check division by zero'
      }
    }
    const failedCall: NativeChatToolCallBlock = {
      type: 'tool-call',
      name: 'mcp__orch__send_message',
      callId: 'c3',
      state: 'failed',
      input: { recipient: 'worker-2', body: 'Run tests' }
    }

    const runningLabel = nativeChatToolLineLabel(runningCall)
    expect(runningLabel.verb).toBe('sendingMessage')
    expect(nativeChatToolRowVerb(runningLabel.verb!)).toBe('Sending message')
    expect(runningLabel.target).toBe('→ worker-1')
    expect(runningLabel.command).toBe(false)
    expect(runningLabel.commandDetail).toBeNull()

    const completedLabel = nativeChatToolLineLabel(completedReviewCall)
    expect(completedLabel.verb).toBe('sentMessage')
    expect(nativeChatToolRowVerb(completedLabel.verb!)).toBe('Sent message')
    expect(completedLabel.target).toBe('→ worker-1 · review')
    expect(completedLabel.target).not.toContain('{"to"')

    const failedLabel = nativeChatToolLineLabel(failedCall)
    expect(failedLabel.verb).toBe('failedSendMessage')
    expect(nativeChatToolRowVerb(failedLabel.verb!)).toBe('Failed to send')
    expect(failedLabel.target).toBe('→ worker-2')

    // Work-run folding exclusion check
    expect(isOrchSendMessageCall(completedReviewCall)).toBe(true)
    const msgSend: NativeChatMessage = {
      id: 'm-send',
      role: 'assistant',
      timestamp: 0,
      source: 'transcript',
      blocks: [completedReviewCall]
    }
    const msgRead1: NativeChatMessage = {
      id: 'm-read-1',
      role: 'assistant',
      timestamp: 0,
      source: 'transcript',
      blocks: [{ type: 'tool-call', name: 'read_file', callId: 'r1', state: 'completed', input: { path: 'a.py' } }]
    }
    const msgRead2: NativeChatMessage = {
      id: 'm-read-2',
      role: 'assistant',
      timestamp: 0,
      source: 'transcript',
      blocks: [{ type: 'tool-call', name: 'read_file', callId: 'r2', state: 'completed', input: { path: 'b.py' } }]
    }

    expect(nativeChatWorkRunMember(msgSend, false, false)).toBeNull()
    expect(nativeChatWorkRunMember(msgRead1, false, false)).toBe('tool')

    // Even surrounded by normal tools, send_message splits the run and is never folded
    const spans = nativeChatWorkRunSpans([
      { member: nativeChatWorkRunMember(msgRead1, false, false), draws: true, scope: 't1' },
      { member: nativeChatWorkRunMember(msgSend, false, false), draws: true, scope: 't1' },
      { member: nativeChatWorkRunMember(msgRead2, false, false), draws: true, scope: 't1' }
    ])
    expect(spans).toEqual([])

    // Truncated JSON parsing fallback
    const parsedTrunc = parseOrchSendMessageInput(
      undefined,
      '{"to":"worker-1","review":true,"body":"Please implement **safe_div** and handle...'
    )
    expect(parsedTrunc.to).toBe('worker-1')
    expect(parsedTrunc.review).toBe(true)
    expect(parsedTrunc.truncated).toBe(true)
    expect(
      formatOrchSendMessageBody({
        body: 'Task body',
        review: true,
        critic_instructions: 'Verify edge cases.'
      })
    ).toContain('[Paired Critic Review Instructions]')
  })

  it('keeps send_message collapsed with zero heavy payload and lazily expands full formatted body via readToolOutput + /api/messages fallback on click', async () => {
    const pid = 'proj-send-lazy'
    let messagesFetchCount = 0
    const fullDispatchedBody =
      'Please implement **safe_div** in `calc.py` and verify zero division raises `ValueError`.'
    const criticNotes = 'Verify negative numbers, floats, and zero-division unit tests.'

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api/hub/workspaces')) return jsonResponse(makeWorkspacesPayload(pid))
      if (url.includes('api/state')) {
        return jsonResponse({
          version: 2,
          rev: 3,
          paused: false,
          run: { id: '20261227-050000', project: pid, workspace: `/tmp/${pid}` },
          agents: {}
        })
      }
      if (url.includes('api/live')) return jsonResponse({ items: [], pending_inputs: [], more: false })
      if (url.includes('api/messages')) {
        messagesFetchCount += 1
        return jsonResponse({
          messages: [
            {
              id: 'm-dispatch-77',
              sender: 'manager',
              recipient: 'worker-1',
              turn: 'r001-t01-manager',
              body: fullDispatchedBody,
              review: true,
              critic_instructions: criticNotes,
              created: 1766801001
            }
          ],
          more: false
        })
      }
      return jsonResponse({ ok: true })
    }) as typeof fetch

    setActiveOrchProjectId(pid)
    await refreshOrchHubWorkspaces()
    await refreshOrchProjectState(pid)

    const runtime = createOrchRuntimeApi()
    ;(window as unknown as { api: { runtime: typeof runtime } }).api = { runtime }
    const sessionId = `orch:${pid}:manager`

    // Inject a truncated wire `ev.call` for mcp__orch__send_message
    injectOrchStreamFrameForTests(sessionId, 'snapshot', {
      working: false,
      hasOlder: false,
      cursor: { epoch: 0, seq: 3 },
      events: [
        {
          agent: 'manager',
          kind: 'turn_start',
          turn: 'r001-t01-manager',
          cursor: { epoch: 0, seq: 1 },
          at: 1766801000
        },
        {
          agent: 'manager',
          kind: 'tool_start',
          turn: 'r001-t01-manager',
          tool_id: 'call-send-77',
          label: 'mcp__orch__send_message',
          call: '{"to":"worker-1","review":true,"body":"Please implement **safe_div**...',
          cursor: { epoch: 0, seq: 2 },
          at: 1766801001
        },
        {
          agent: 'manager',
          kind: 'tool_end',
          turn: 'r001-t01-manager',
          tool_id: 'call-send-77',
          label: '',
          status: 'ok',
          output_head: '{"ok":true,"message_id":"m-dispatch-77"}',
          cursor: { epoch: 0, seq: 3 },
          at: 1766801002
        }
      ]
    })

    const histResp = await runtime.call!({
      method: 'agentSession.history',
      params: { sessionId, direction: 'tail' }
    })
    expect(histResp.ok).toBe(true)
    const page = (histResp as { ok: true; result: { page: AgentSessionHistoryPage } }).result.page
    const sendItem = page.items.find((it) => it.itemId === 'tool:call-send-77')!
    expect(sendItem).toBeDefined()
    expect(sendItem.shortened).toBe(true)
    expect(sendItem.body.kind).toBe('tool-call')
    if (sendItem.body.kind === 'tool-call') {
      expect(sendItem.body.input).toMatchObject({ to: 'worker-1', review: true })
      expect(sendItem.body.output?.head).toBe('')
      expect(sendItem.body.output?.digest).toBe('orch-send:call-send-77')
      expect(sendItem.body.output?.truncated).toBe(true)
      expect(sendItem.body.output?.byteLength).toBeGreaterThanOrEqual(1)
    }

    // Project journal item -> NativeChatMessage blocks -> render NativeChatToolLine
    const projected = projectStructuredItemsToNativeChat([sendItem])
    expect(projected).toHaveLength(1)
    const [callBlock, resultBlock] = projected[0]!.blocks as [
      NativeChatToolCallBlock,
      NativeChatToolResultBlock
    ]
    expect(resultBlock.fullOutputItemId).toBe('tool:call-send-77')

    const worktreeId = worktreeIdForOrchProject({ id: pid, workspace: `/tmp/${pid}` })
    const { container } = render(
      <NativeChatVisualOwnerContext.Provider
        value={{ target: { kind: 'local' }, sessionId, worktreeId }}
      >
        <NativeChatToolLine block={callBlock} result={resultBlock} />
      </NativeChatVisualOwnerContext.Provider>
    )

    // Collapsed by default: shows Sent message + → worker-1 · review, zero raw JSON, zero detail DOM, zero /api/messages fetch
    const button = container.querySelector('button[aria-expanded]') as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('Sent message')
    expect(screen.getByTestId('orch-send-message-recipient').textContent).toContain('→ worker-1')
    expect(screen.getByTestId('orch-send-message-recipient').textContent).toContain('review')
    expect(container.textContent).not.toContain('{"to"')
    expect(container.querySelector('pre')).toBeNull()
    expect(screen.queryByTestId('orch-send-message-detail')).toBeNull()
    expect(messagesFetchCount).toBe(0)

    // Click to expand: lazily calls agentSession.item -> /api/messages and renders clean Markdown + Paired Critic Review Instructions
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')

    await waitFor(() => {
      expect(messagesFetchCount).toBe(1)
      const detail = screen.getByTestId('orch-send-message-detail')
      expect(detail.textContent).toContain('verify zero division raises')
      expect(detail.textContent).toContain('[Paired Critic Review Instructions]')
      expect(detail.textContent).toContain(criticNotes)
    })

    const detailEl = screen.getByTestId('orch-send-message-detail')
    expect(detailEl.querySelector('strong')?.textContent).toBe('safe_div')
    expect(detailEl.querySelector('code')?.textContent).toBe('calc.py')
    expect(detailEl.textContent).not.toContain('{"to"')

    // Complete JSON send_message resolves lazily from per-session map without hitting /api/messages
    const countBeforeComplete = messagesFetchCount
    injectOrchStreamFrameForTests(sessionId, 'batch', {
      working: false,
      cursor: { epoch: 0, seq: 5 },
      events: [
        {
          agent: 'manager',
          kind: 'tool_start',
          turn: 'r001-t02-manager',
          tool_id: 'call-send-88',
          label: 'send_message',
          call: JSON.stringify({
            to: 'worker-1',
            body: 'Run `pytest` and report coverage.',
            review: true,
            critic_instructions: 'Confirm 100% branch coverage on safe_div.'
          }),
          cursor: { epoch: 0, seq: 4 },
          at: 1766801100
        },
        {
          agent: 'manager',
          kind: 'tool_end',
          turn: 'r001-t02-manager',
          tool_id: 'call-send-88',
          status: 'ok',
          output_head: '{"ok":true}',
          cursor: { epoch: 0, seq: 5 },
          at: 1766801101
        }
      ]
    })
    const completeResp = await runtime.call!({
      method: 'agentSession.item',
      params: { sessionId, itemId: 'tool:call-send-88' }
    })
    expect(completeResp.ok).toBe(true)
    const hydrated = (
      completeResp as { ok: true; result: { item: { body: { kind: string; output?: { head: string } } } } }
    ).result.item
    expect(hydrated.body.kind).toBe('tool-call')
    expect(hydrated.body.output?.head).toContain('Run `pytest` and report coverage.')
    expect(hydrated.body.output?.head).toContain('[Paired Critic Review Instructions]')
    expect(hydrated.body.output?.head).toContain('Confirm 100% branch coverage on safe_div.')
    expect(messagesFetchCount).toBe(countBeforeComplete)
  })
})
