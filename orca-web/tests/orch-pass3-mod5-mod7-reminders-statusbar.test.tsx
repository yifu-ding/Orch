import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/dropdown-menu'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AGENT_CLI_UPDATE_RUNTIME_CAPABILITY } from '../src/shared/agent-launch/installation/agent-cli-update'
import type { MemorySnapshot } from '../src/shared/diagnostics/process-stats-types'
import {
  createOrchRuntimeApi,
  extractOrchSystemReminders,
  getOrchMessageReminders,
  injectOrchStreamFrameForTests,
  resetOrchChatRuntimeSessionsForTests
} from '@/web/orch-bridge/orch-chat-runtime'
import {
  OrchInputAttributionCard,
  OrchSystemReminderDisclosure,
  buildOrchAgentMessageSource,
  resolveOrchInputAttribution
} from '@/web/orch-ui/OrchInputAttribution'
import { NativeChatUserMessageRow } from '@/components/native-chat/messages/rows/NativeChatUserMessageRow'
import {
  createOrchRateLimitsApi,
  mapOrchRateLimits,
  resetOrchUsageStateForTests
} from '@/web/orch-bridge/orch-rate-limits-api'
import { StatusBarUsageMenuPanel } from '@/components/status-bar/usage/StatusBarUsageMenuPanel'
import { createOrchPreloadApi } from '@/web/orch-preload-api'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { UI_STORAGE_KEY } from '@/web/preload-api/web-storage'
import { useAppStore } from '@/store'

describe('Pass 3 Modules 5 & 7 — Collapsible System Reminders & Native Status Bar Wiring', () => {
  const originalFetch = globalThis.fetch
  const prevAppState = useAppStore.getState()

  beforeEach(() => {
    ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = true
    ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    window.history.replaceState({}, '', '/proxy/8770/')
    setActiveOrchProjectId('demo', false)
    window.localStorage.clear()
    resetOrchChatRuntimeSessionsForTests()
    resetOrchUsageStateForTests()
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    resetOrchChatRuntimeSessionsForTests()
    resetOrchUsageStateForTests()
    setActiveOrchProjectId(null, false)
    useAppStore.setState(prevAppState)
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  describe('Module 5 #3 — Collapsible Chat System Reminder Block', () => {
    it('extracts & deduplicates reminders from both ev.reminders and <system-reminder> XML blocks while keeping body clean', () => {
      const { cleanText, reminders } = extractOrchSystemReminders(
        [
          'Please check the assignment board.',
          '',
          '<system-reminder>',
          'Board file was edited in UI. Re-read task-board.md.',
          '</system-reminder>',
          '',
          '<system-reminder>',
          'Keep your reply concise.',
          '</system-reminder>'
        ].join('\n'),
        ['Board file was edited in UI. Re-read task-board.md.', '  ']
      )

      expect(cleanText).toBe('Please check the assignment board.')
      expect(cleanText).not.toContain('<system-reminder>')
      expect(reminders).toEqual([
        'Board file was edited in UI. Re-read task-board.md.',
        'Keep your reply concise.'
      ])
    })

    it('stores reminders per message itemId from WS stream input events and renders collapsed-by-default disclosure in both AttributionCard and UserBubble rows', () => {
      const sessionId = 'orch:demo:manager'
      injectOrchStreamFrameForTests(sessionId, 'snapshot', {
        epoch: '1',
        events: [
          {
            kind: 'turn_start',
            turn: 't1',
            cursor: { epoch: 1, seq: 1 }
          },
          {
            kind: 'input',
            turn: 't1',
            message_id: 'm-user-1',
            sender: 'user',
            text: 'Ship the fix.\n\n<system-reminder>\nUser edited task-board.md\n</system-reminder>',
            reminders: ['User edited task-board.md', 'Active rubric v2 is pending'],
            cursor: { epoch: 1, seq: 2 }
          },
          {
            kind: 'input',
            turn: 't1',
            message_id: 'm-worker-1',
            sender: 'worker-1',
            sender_role: 'worker',
            text: 'Task A-1 finished.\n\n<system-reminder>\nWorker exited cleanly\n</system-reminder>',
            cursor: { epoch: 1, seq: 3 }
          }
        ]
      })

      expect(getOrchMessageReminders('msg:input:m-user-1')).toEqual([
        'User edited task-board.md',
        'Active rubric v2 is pending'
      ])
      expect(getOrchMessageReminders('msg:input:m-worker-1')).toEqual(['Worker exited cleanly'])

      // 1. Direct User message row renders collapsed disclosure below NativeChatUserBubble
      const userRef = React.createRef<HTMLDivElement>()
      const onRefolded = vi.fn()
      render(
        <TooltipProvider>
          <NativeChatUserMessageRow
            message={{
              id: 'msg:input:m-user-1',
              role: 'user',
              content: 'Ship the fix.',
              timestamp: 1700000000000
            } as never}
            markdown="Ship the fix."
            prose={[{ type: 'text', text: 'Ship the fix.' }] as never}
            rowRef={userRef}
            onRefolded={onRefolded}
          />
        </TooltipProvider>
      )

      const userToggle = screen.getByTestId('orch-system-reminder-toggle')
      expect(userToggle.getAttribute('aria-expanded')).toBe('false')
      expect(userToggle.textContent).toContain('System Reminders (2)')
      expect(screen.queryByTestId('orch-system-reminder-panel')).toBeNull()

      fireEvent.click(userToggle)
      expect(userToggle.getAttribute('aria-expanded')).toBe('true')
      const panel = screen.getByTestId('orch-system-reminder-panel')
      expect(panel.textContent).toContain('User edited task-board.md')
      expect(panel.textContent).toContain('Active rubric v2 is pending')

      fireEvent.click(userToggle)
      expect(userToggle.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryByTestId('orch-system-reminder-panel')).toBeNull()

      // 2. Agent-attributed input row renders collapsed disclosure inside OrchInputAttributionCard
      cleanup()
      const attr = resolveOrchInputAttribution({ sender: 'worker-1', sender_role: 'worker' })
      const agentFrom = buildOrchAgentMessageSource(attr, 'demo')
      const agentRef = React.createRef<HTMLDivElement>()
      render(
        <TooltipProvider>
          <NativeChatUserMessageRow
            message={{
              id: 'msg:input:m-worker-1',
              role: 'user',
              from: agentFrom,
              content: 'Task A-1 finished.',
              timestamp: 1700000000100
            } as never}
            markdown="Task A-1 finished."
            prose={[{ type: 'text', text: 'Task A-1 finished.' }] as never}
            rowRef={agentRef}
            onRefolded={onRefolded}
          />
        </TooltipProvider>
      )

      const card = screen.getByTestId('orch-input-card-worker-1')
      const cardToggle = card.querySelector('[data-testid="orch-system-reminder-toggle"]') as HTMLButtonElement
      expect(cardToggle).toBeTruthy()
      expect(cardToggle.getAttribute('aria-expanded')).toBe('false')
      expect(cardToggle.textContent).toContain('System Reminder')
      expect(card.querySelector('[data-testid="orch-system-reminder-panel"]')).toBeNull()

      fireEvent.click(cardToggle)
      expect(cardToggle.getAttribute('aria-expanded')).toBe('true')
      expect(card.querySelector('[data-testid="orch-system-reminder-panel"]')?.textContent).toContain(
        'Worker exited cleanly'
      )

      // 3. Resetting sessions clears reminder store
      resetOrchChatRuntimeSessionsForTests()
      expect(getOrchMessageReminders('msg:input:m-user-1')).toEqual([])
    })

    it('renders nothing when OrchSystemReminderDisclosure receives empty reminders', () => {
      const { container } = render(<OrchSystemReminderDisclosure reminders={[]} />)
      expect(container.firstChild).toBeNull()

      const attr = resolveOrchInputAttribution({ sender: 'orch', sender_role: 'system' })
      render(<OrchInputAttributionCard text="Clean update" attribution={attr} reminders={[]} />)
      expect(screen.queryByTestId('orch-system-reminder-toggle')).toBeNull()
    })
  })

  describe('Module 7 #8 — Native Orca Bottom Status Bar Wiring', () => {
    it('maps full /api/hub/accounts quota fields (5h/7d/monthly/plan/extra_usage/credits/status/error/failure_kind) without fake tok today chips and passes refresh/provider query params', async () => {
      const fetchedUrls: string[] = []
      const nowMs = Date.now()
      const payload = {
        ok: true,
        providers: [
          {
            backend: 'claude',
            label: 'Claude',
            installed: true,
            binary_path: '/bin/claude',
            version: '1.2',
            logged_in: true,
            active_account_id: 'c1',
            accounts: [{ id: 'c1', label: 'Pro Account', email: 'dev@example.com', active: true }]
          },
          {
            backend: 'codex',
            label: 'Codex',
            installed: true,
            binary_path: '/bin/codex',
            version: '0.9',
            logged_in: true,
            active_account_id: 'x1',
            accounts: [{ id: 'x1', label: 'Plus', active: true }]
          },
          {
            backend: 'agy',
            label: 'Antigravity',
            installed: true,
            binary_path: '/bin/agy',
            version: '1.0',
            logged_in: true,
            active_account_id: 'g1',
            accounts: [{ id: 'g1', label: 'Work', active: true }]
          },
          {
            backend: 'opencode',
            label: 'OpenCode',
            installed: true,
            binary_path: '/bin/opencode',
            version: '0.5',
            logged_in: true,
            active_account_id: 'o1',
            accounts: [{ id: 'o1', label: 'Go', active: true }]
          }
        ],
        usage: {
          claude: {
            plan: 'max',
            logged_in: true,
            status: 'ok',
            updated_at: nowMs,
            session: { used_percent: 28, window_minutes: 300, resets_at: nowMs + 3_600_000 },
            weekly: { used_percent: 14, window_minutes: 10080, resets_at: nowMs + 86_400_000 },
            extra_usage: {
              enabled: true,
              unit: 'currency' as const,
              currency_code: 'USD',
              spent: 4.5,
              spend_limit: 50,
              spent_percent: 9,
              balance: 45.5
            },
            api_spend: { day: '2026-12-27', tokens: 999000, cost_usd: null, prices_known: false }
          },
          codex: {
            plan: 'plus',
            logged_in: true,
            status: 'ok',
            updated_at: nowMs,
            session: { used_percent: 55, window_minutes: 300 },
            weekly: { used_percent: 33, window_minutes: 10080 },
            credits: { available_count: 2, total_earned_count: 3 }
          },
          agy: {
            logged_in: true,
            status: 'error',
            error: 'OAuth token expired',
            failure_kind: 'stale-token',
            updated_at: nowMs
          },
          opencode: {
            logged_in: true,
            plan: 'go',
            monthly: { used_percent: 40, window_minutes: 43200 },
            updated_at: nowMs
          }
        }
      }

      const mapped = mapOrchRateLimits(payload)
      expect(mapped.claude).toMatchObject({
        provider: 'claude',
        status: 'ok',
        planType: 'max',
        updatedAt: nowMs,
        session: { usedPercent: 28, windowMinutes: 300 },
        weekly: { usedPercent: 14, windowMinutes: 10080 },
        extraUsage: {
          unit: 'currency',
          enabled: true,
          currencyCode: 'USD',
          spent: 4.5,
          spendLimit: 50,
          spentPercent: 9,
          balance: 45.5
        }
      })
      // Non-API-key subscription CLI must never synthesize fake apiSpend / tok today chip
      expect(mapped.claude?.apiSpend).toBeUndefined()
      expect(mapped.claude?.usageMetadata?.apiKeyBilling).toBeUndefined()

      expect(mapped.codex).toMatchObject({
        provider: 'codex',
        status: 'ok',
        planType: 'plus',
        session: { usedPercent: 55, windowMinutes: 300 },
        weekly: { usedPercent: 33, windowMinutes: 10080 },
        rateLimitResetCredits: { availableCount: 2, totalEarnedCount: 3 }
      })

      expect(mapped.antigravity).toMatchObject({
        provider: 'antigravity',
        status: 'error',
        error: 'OAuth token expired',
        usageMetadata: { failureKind: 'stale-token' }
      })

      expect(mapped.opencodeGo).toMatchObject({
        provider: 'opencode-go',
        status: 'ok',
        planType: 'go',
        monthly: { usedPercent: 40, windowMinutes: 43200 }
      })

      // Render native StatusBarUsageMenuPanel -> must render native UsageRosterPanel with 5h/7d bars and zero custom orch panel
      useAppStore.setState({ rateLimits: mapped })
      render(
        <TooltipProvider>
          <DropdownMenu open>
            <DropdownMenuContent>
              <StatusBarUsageMenuPanel
                controller={{
                  anyFetching: false,
                  canSignInFromUsageRow: () => false,
                  handleManageAccounts: vi.fn(),
                  handleOpenProviderAccounts: vi.fn(),
                  handleRefresh: vi.fn(),
                  handleRefreshProvider: vi.fn(async () => {}),
                  handleUsageDetails: vi.fn(),
                  isProviderRefreshing: () => false,
                  isRefreshing: false,
                  ownerUsage: mapped,
                  remoteOwner: null,
                  rosterProviders: [mapped.claude!, mapped.codex!, mapped.antigravity!],
                  statusBarUsageMode: 'verbose',
                  usageMachine: undefined,
                  usagePercentageDisplay: 'used'
                } as never}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </TooltipProvider>
      )
      expect(document.querySelector('[data-orch-usage-menu-panel="true"]')).toBeNull()
      expect(document.body.textContent).toContain('28%')
      expect(document.body.textContent).toContain('55%')
      expect(document.body.textContent).not.toContain('tok today')

      // Verify refresh() and refreshProvider(provider) pass query params to /api/hub/accounts
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        fetchedUrls.push(String(input))
        return Response.json(payload)
      }) as typeof fetch

      const api = createOrchRateLimitsApi()
      await api.get()
      await api.refresh()
      await api.refreshProvider('claude')
      await api.refreshCodexForTarget({ runtime: 'host', wslDistro: null })

      expect(fetchedUrls[0]).toContain('/proxy/8770/api/hub/accounts')
      expect(fetchedUrls[0]).not.toContain('refresh=1')
      expect(fetchedUrls[1]).toContain('refresh=1')
      expect(fetchedUrls[1]).not.toContain('provider=')
      expect(fetchedUrls[2]).toContain('refresh=1')
      expect(fetchedUrls[2]).toContain('provider=claude')
      expect(fetchedUrls[3]).toContain('refresh=1')
      expect(fetchedUrls[3]).toContain('provider=codex')
    })

    it('wires memory.getSnapshot, pty.listSessions, statusBarItems resource-usage default migration, and resources/pty listSessions RPCs', async () => {
      const sampleSnapshot: MemorySnapshot = {
        app: {
          cpu: 3.2,
          memory: 120 * 1024 * 1024,
          main: { cpu: 2.0, memory: 80 * 1024 * 1024 },
          renderer: { cpu: 1.0, memory: 30 * 1024 * 1024 },
          other: { cpu: 0.2, memory: 10 * 1024 * 1024 },
          history: [120 * 1024 * 1024]
        },
        worktrees: [],
        host: {
          totalMemory: 16 * 1024 * 1024 * 1024,
          freeMemory: 8 * 1024 * 1024 * 1024,
          availableMemory: 10 * 1024 * 1024 * 1024,
          availableMemorySource: 'proc-meminfo',
          usedMemory: 6 * 1024 * 1024 * 1024,
          memoryUsagePercent: 37.5,
          cpuCoreCount: 8,
          loadAverage1m: 0.42
        },
        processMemoryMetric: 'rss',
        totalCpu: 3.2,
        totalMemory: 120 * 1024 * 1024,
        collectedAt: 1700000500000
      }

      // Seed legacy saved UI state without 'resource-usage' to confirm one-time migration enables it
      window.localStorage.setItem(
        UI_STORAGE_KEY,
        JSON.stringify({ statusBarItems: ['claude', 'codex'] })
      )

      let failResources = false
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/hub/resources')) {
          if (failResources) {
            return new Response('unavailable', { status: 503 })
          }
          return Response.json({
            ok: true,
            snapshot: sampleSnapshot,
            ptySessions: [{ id: 'pty-1', cwd: '/tmp/toy', title: 'bash', agentOwnership: 'absent' }],
            observedAt: 1700000500000
          })
        }
        return Response.json({ ok: true })
      }) as typeof fetch

      const preload = createOrchPreloadApi()
      const ui = await preload.ui!.get()
      expect(ui.statusBarItems).toContain('resource-usage')

      const snap = await preload.memory!.getSnapshot({ resourceManagerView: true })
      expect(snap).toEqual(sampleSnapshot)

      const ptyList = await preload.pty!.listSessions()
      expect(ptyList.some((s) => s.id === 'pty-1')).toBe(true)

      const runtime = createOrchRuntimeApi()
      const rpcPty = await runtime.call!({ method: 'pty.listSessions', params: {} })
      expect(rpcPty.ok).toBe(true)
      expect((rpcPty as { result: { sessions: Array<{ id: string }> } }).result.sessions).toEqual([
        { id: 'pty-1', cwd: '/tmp/toy', title: 'bash', agentOwnership: 'absent' }
      ])

      const rpcRes = await runtime.call!({ method: 'resources.listSessions', params: {} })
      expect(rpcRes.ok).toBe(true)
      expect((rpcRes as { result: { observedAt: number } }).result.observedAt).toBe(1700000500000)

      // Graceful failure handling without throwing
      failResources = true
      expect(await preload.memory!.getSnapshot({ resourceManagerView: true })).toBeNull()
      const rpcFallback = await runtime.call!({ method: 'resources.listSessions', params: {} })
      expect(rpcFallback.ok).toBe(true)
      expect((rpcFallback as { result: { sessions: unknown[] } }).result.sessions).toEqual([])
    })

    it('advertises agent-cli-update.v1 capability and routes check/run/subscribe RPCs to /api/hub/cli-updates with graceful fallbacks', async () => {
      const cliRequests: Array<{ url: string; body: Record<string, unknown> }> = []
      let failCli = false
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/api/hub/cli-updates')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          cliRequests.push({ url, body })
          if (failCli) {
            throw new Error('network down')
          }
          if (body.action === 'check') {
            return Response.json({
              updates: [
                {
                  agent: 'claude',
                  installedVersion: '1.0.0',
                  latestVersion: '1.1.0',
                  command: 'npm i -g @anthropic-ai/claude-code',
                  runnable: true
                }
              ],
              current: ['codex']
            })
          }
          return Response.json({ ok: true })
        }
        return Response.json({ ok: true })
      }) as typeof fetch

      const runtime = createOrchRuntimeApi()
      const status = await runtime.getStatus!()
      expect(status.capabilities).toContain(AGENT_CLI_UPDATE_RUNTIME_CAPABILITY)

      const sub = await runtime.subscribe!(
        { method: 'agentCliUpdate.subscribe', params: null },
        vi.fn()
      )
      expect(typeof sub.unsubscribe).toBe('function')
      sub.unsubscribe()

      const checkRes = await runtime.call!({
        method: 'agentCliUpdate.check',
        params: { agents: ['claude', 'codex'] }
      })
      expect(checkRes.ok).toBe(true)
      expect((checkRes as { result: { updates: Array<{ agent: string }>; current: string[] } }).result).toMatchObject({
        updates: [{ agent: 'claude', installedVersion: '1.0.0', latestVersion: '1.1.0' }],
        current: ['codex']
      })
      expect(cliRequests[0]?.body).toEqual({ action: 'check', agents: ['claude', 'codex'] })

      const runRes = await runtime.call!({
        method: 'agentCliUpdate.run',
        params: { agent: 'claude' }
      })
      expect(runRes.ok).toBe(true)
      expect((runRes as { result: { ok: boolean } }).result).toEqual({ ok: true })
      expect(cliRequests[1]?.body).toEqual({ action: 'run', agent: 'claude' })

      // Graceful fallbacks on error
      failCli = true
      const checkErr = await runtime.call!({ method: 'agentCliUpdate.check', params: {} })
      expect(checkErr.ok).toBe(true)
      expect((checkErr as { result: { updates: unknown[]; current: unknown[] } }).result).toEqual({
        updates: [],
        current: []
      })

      const runErr = await runtime.call!({ method: 'agentCliUpdate.run', params: { agent: 'claude' } })
      expect(runErr.ok).toBe(true)
      expect((runErr as { result: { ok: boolean; output: string } }).result.ok).toBe(false)
      expect((runErr as { result: { ok: boolean; output: string } }).result.output).toContain(
        'network down'
      )
    })
  })
})
