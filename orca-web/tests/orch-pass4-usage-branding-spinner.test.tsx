import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/dropdown-menu'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import {
  handleSpinnerAnimationStart,
  isSharedClockAnimation
} from '@/components/ui/shared-animation-clock'
import { RecoverableRenderErrorBoundary } from '@/components/error-boundaries/RecoverableRenderErrorBoundary'
import { StatusBarSurface } from '@/components/status-bar/StatusBarSurface'
import { StatusBarUsageMenuPanel } from '@/components/status-bar/usage/StatusBarUsageMenuPanel'
import { AntigravitySwitcherMenu } from '@/components/status-bar/accounts/AntigravitySwitcherMenu'
import { resolveAccountIds } from '@/runtime/provider-accounts/sign-in/use-reduced-agy-account-list'
import {
  createOrchRuntimeApi,
  resetOrchChatRuntimeSessionsForTests
} from '@/web/orch-bridge/orch-chat-runtime'
import {
  mapOrchRateLimits,
  resetOrchUsageStateForTests
} from '@/web/orch-bridge/orch-rate-limits-api'
import { createOrchPreloadApi } from '@/web/orch-preload-api'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { i18n } from '@/i18n/i18n'
import { useAppStore } from '@/store'

const ROOT_DIR = path.resolve(__dirname, '..')
const LOCALES_DIR = path.join(ROOT_DIR, 'src/renderer/src/i18n/locales')
const MAIN_CSS_PATH = path.join(ROOT_DIR, 'src/renderer/src/assets/main.css')

function flattenJson(
  obj: Record<string, unknown>,
  prefix = ''
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenJson(v as Record<string, unknown>, full))
    } else {
      out[full] = v
    }
  }
  return out
}

function buildLiveAccountsPayload() {
  const nowMs = Date.now()
  return {
    ok: true,
    providers: [
      {
        backend: 'claude',
        label: 'Claude',
        installed: true,
        binary_path: '/usr/bin/claude',
        version: '2.1.0',
        logged_in: true,
        active_account_id: 'claude-pro-1',
        accounts: [
          {
            id: 'claude-pro-1',
            label: 'Claude Pro',
            email: 'claude@example.com',
            active: true
          }
        ]
      },
      {
        backend: 'codex',
        label: 'Codex',
        installed: true,
        binary_path: '/usr/bin/codex',
        version: '0.45.0',
        logged_in: true,
        active_account_id: 'codex-plus-1',
        accounts: [
          {
            id: 'codex-plus-1',
            label: 'Codex Plus',
            email: 'codex@example.com',
            active: true
          }
        ]
      },
      {
        backend: 'agy',
        label: 'Antigravity',
        installed: true,
        binary_path: '/usr/bin/agy',
        version: '1.4.0',
        logged_in: true,
        active_account_id: 'agy-work-1',
        accounts: [
          {
            id: 'agy-work-1',
            label: 'Work Google',
            email: 'agy@example.com',
            auth_kind: 'google',
            active: true
          }
        ]
      }
    ],
    channels: [],
    usage: {
      claude: {
        plan: 'max',
        logged_in: true,
        status: 'ok',
        updated_at: nowMs,
        session: { used_percent: 34, window_minutes: 300, resets_at: nowMs + 3_600_000 },
        weekly: { used_percent: 18, window_minutes: 10080, resets_at: nowMs + 86_400_000 }
      },
      codex: {
        plan: 'plus',
        logged_in: true,
        status: 'ok',
        updated_at: nowMs,
        session: { used_percent: 42, window_minutes: 300, resets_at: nowMs + 3_600_000 },
        weekly: { used_percent: 25, window_minutes: 10080, resets_at: nowMs + 86_400_000 }
      },
      agy: {
        plan: 'pro',
        logged_in: true,
        status: 'ok',
        updated_at: nowMs,
        session: { used_percent: 21, window_minutes: 300, resets_at: nowMs + 3_600_000 },
        weekly: { used_percent: 9, window_minutes: 10080, resets_at: nowMs + 86_400_000 },
        buckets: [
          {
            id: 'gemini-5h',
            name: 'Gemini Models · 5h',
            group: 'Gemini Models',
            used_percent: 21,
            window_minutes: 300,
            resets_at: nowMs + 3_600_000
          },
          {
            id: 'gemini-weekly',
            name: 'Gemini Models · Weekly',
            group: 'Gemini Models',
            used_percent: 9,
            window_minutes: 10080,
            resets_at: nowMs + 86_400_000
          },
          {
            id: '3p-5h',
            name: 'Claude and GPT models · 5h',
            group: 'Claude and GPT models',
            used_percent: 65,
            window_minutes: 300,
            resets_at: nowMs + 7_200_000
          },
          {
            id: '3p-weekly',
            name: 'Claude and GPT models · Weekly',
            group: 'Claude and GPT models',
            used_percent: 31,
            window_minutes: 10080,
            resets_at: nowMs + 172_800_000
          }
        ]
      }
    }
  }
}

describe('Pass-4 Slice A — Usage Widget Crash Fix, Zero-Orca Gate & 60fps GPU Spinner', () => {
  const originalFetch = globalThis.fetch
  const prevAppState = useAppStore.getState()
  const prevApi = (window as unknown as { api?: unknown }).api

  beforeEach(() => {
    ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = true
    ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    window.history.replaceState({}, '', '/')
    setActiveOrchProjectId('demo', false)
    window.localStorage.clear()
    resetOrchChatRuntimeSessionsForTests()
    resetOrchUsageStateForTests()
  })

  afterEach(async () => {
    cleanup()
    globalThis.fetch = originalFetch
    ;(window as unknown as { api?: unknown }).api = prevApi
    resetOrchChatRuntimeSessionsForTests()
    resetOrchUsageStateForTests()
    setActiveOrchProjectId(null, false)
    useAppStore.setState(prevAppState)
    window.localStorage.clear()
    await i18n.changeLanguage('en')
    vi.restoreAllMocks()
  })

  describe('1. Bottom-Left 5h/7d Usage Widget Crash Fix (Local Owner + Antigravity Buckets)', () => {
    it('handles accounts.antigravity* and accounts.claude/codex* RPCs + preload activeAccountIdsByRuntime + maps multi-pool buckets', async () => {
      const payload = buildLiveAccountsPayload()
      const posted: Array<{ url: string; body: Record<string, unknown> }> = []
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === 'POST') {
          posted.push({ url, body: JSON.parse(String(init.body ?? '{}')) })
        }
        if (url.includes('/api/hub/accounts')) {
          return Response.json(payload)
        }
        return Response.json({ ok: true })
      }) as typeof fetch

      const runtime = createOrchRuntimeApi()
      const preload = createOrchPreloadApi()

      // Antigravity login subscribe emits valid initial revision frame
      const events: unknown[] = []
      const sub = await runtime.subscribe!(
        { method: 'accounts.antigravityLoginSubscribe', params: null },
        (resp) => events.push(resp)
      )
      await Promise.resolve()
      expect(events.length).toBe(1)
      expect(events[0]).toMatchObject({
        ok: true,
        result: { loginRevision: 0, followId: 'orch-local' }
      })
      sub.unsubscribe()

      // Antigravity List returns valid AntigravityAccountState with accounts array
      const listResp = await runtime.call!({
        method: 'accounts.antigravityList',
        params: { runtime: 'host' }
      })
      expect(listResp.ok).toBe(true)
      expect((listResp as { result: Record<string, unknown> }).result).toMatchObject({
        activeAccountId: 'agy-work-1',
        selectedAccountId: 'agy-work-1',
        restoresSelectionAtLaunch: false,
        currentAccount: {
          subject: 'agy-work-1',
          email: 'agy@example.com'
        },
        accounts: [
          expect.objectContaining({
            id: 'agy-work-1',
            email: 'agy@example.com',
            displayName: 'Work Google'
          })
        ]
      })

      // Antigravity Select forwards switch_cli_account
      const selectResp = await runtime.call!({
        method: 'accounts.antigravitySelect',
        params: { target: { runtime: 'host' }, accountId: 'agy-work-1' }
      })
      expect(selectResp.ok).toBe(true)
      expect(
        posted.some(
          (req) =>
            req.body.action === 'switch_cli_account' &&
            req.body.backend === 'agy' &&
            req.body.account_id === 'agy-work-1'
        )
      ).toBe(true)

      // Preload claudeAccounts & codexAccounts include activeAccountIdsByRuntime
      const claudeList = await preload.claudeAccounts!.list()
      expect(claudeList.activeAccountId).toBe('claude-pro-1')
      expect(claudeList.activeAccountIdsByRuntime).toEqual({ host: 'claude-pro-1', wsl: {} })

      const codexList = await preload.codexAccounts!.list()
      expect(codexList.activeAccountId).toBe('codex-plus-1')
      expect(codexList.activeAccountIdsByRuntime).toEqual({ host: 'codex-plus-1', wsl: {} })

      // Bucket mapping converts used_percent/window_minutes/resets_at & marks bucket-only provider as ok
      const mapped = mapOrchRateLimits(payload)
      expect(mapped.antigravity?.status).toBe('ok')
      expect(mapped.antigravity?.buckets).toHaveLength(4)
      expect(mapped.antigravity?.buckets?.[0]).toMatchObject({
        id: 'gemini-5h',
        name: 'Gemini Models · 5h',
        group: 'Gemini Models',
        usedPercent: 21,
        windowMinutes: 300,
        resetDescription: null
      })
      expect(mapped.antigravity?.buckets?.[2]).toMatchObject({
        id: '3p-5h',
        group: 'Claude and GPT models',
        usedPercent: 65,
        windowMinutes: 300
      })

      // Bucket-only payload (no top-level session/weekly) still sets status: 'ok'
      const bucketOnly = mapOrchRateLimits({
        providers: [payload.providers[2]],
        usage: {
          agy: {
            logged_in: true,
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Gemini Models',
                group: 'Gemini Models',
                used_percent: 50,
                window_minutes: 300,
                window_name: '5h'
              }
            ]
          }
        }
      })
      expect(bucketOnly.antigravity?.status).toBe('ok')
      expect(bucketOnly.antigravity?.buckets?.[0]?.windowName).toBe('5h')
    })

    it('mounts real StatusBarSurface + StatusBarUsageMenuPanel with non-null local owner in EN and ZH without triggering boundary errors', async () => {
      const payload = buildLiveAccountsPayload()
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/hub/accounts')) {
          return Response.json(payload)
        }
        return Response.json({ ok: true })
      }) as typeof fetch

      const preload = createOrchPreloadApi()
      ;(window as unknown as { api: unknown }).api = preload
      const mapped = mapOrchRateLimits(payload)

      useAppStore.setState({
        statusBarVisible: true,
        statusBarItems: ['claude', 'codex', 'antigravity', 'resource-usage'],
        rateLimits: mapped,
        usagePercentageDisplay: 'used',
        statusBarUsageMode: 'verbose',
        detectedAgentIds: null
      })

      const zhCatalog = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, 'zh.json'), 'utf-8')
      ) as Record<string, unknown>
      i18n.addResourceBundle('zh', 'translation', zhCatalog, true, true)

      for (const lang of ['en', 'zh'] as const) {
        await i18n.changeLanguage(lang)
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

        // 1. Mount real StatusBarSurface and verify the bottom-left usage trigger mounts & opens cleanly
        const { unmount } = render(
          <TooltipProvider>
            <StatusBarSurface floatingTerminalOpen={false} />
          </TooltipProvider>
        )
        const trigger = document.querySelector('[data-usage-trigger]') as HTMLButtonElement
        expect(trigger).toBeTruthy()
        expect(document.querySelector('[data-measure-chip="claude"]')?.textContent).toContain('34%')
        expect(document.querySelector('[data-measure-chip="codex"]')?.textContent).toContain('42%')
        expect(document.querySelector('[data-measure-chip="antigravity"]')?.textContent).toContain(
          '21%'
        )

        // Click the real StatusBarSurface usage trigger and verify the lazy-loaded menu renders with 0 errors
        fireEvent.pointerDown(trigger)
        fireEvent.click(trigger)
        await waitFor(() => {
          expect(screen.queryByRole('alert')).toBeNull()
        })

        // 2. Mount StatusBarUsageMenuPanel directly with non-null local owner (same shape as useOwnerUsageRateLimits)
        const localOwnerUsage = {
          rateLimits: mapped,
          owner: { target: { kind: 'local' as const }, wslHostDistro: null },
          remoteOwner: null,
          remoteUnreachable: false,
          accounts: null,
          pausedAccounts: undefined,
          refreshRemote: null
        }

        render(
          <TooltipProvider>
            <DropdownMenu open>
              <DropdownMenuContent>
                <RecoverableRenderErrorBoundary
                  boundaryId="status-bar.usage-menu"
                  surface="overlay"
                  compact
                >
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
                      ownerUsage: localOwnerUsage,
                      remoteOwner: null,
                      rosterProviders: [mapped.claude!, mapped.codex!, mapped.antigravity!],
                      statusBarUsageMode: 'verbose',
                      usageMachine: undefined,
                      usagePercentageDisplay: 'used'
                    } as never}
                  />
                </RecoverableRenderErrorBoundary>
              </DropdownMenuContent>
            </DropdownMenu>
          </TooltipProvider>
        )

        // Allow AntigravitySwitcherForOwner's useAgyAccountList RPC to settle and drill into provider rows
        await waitFor(() => {
          expect(document.body.textContent).toContain('34%')
          expect(document.body.textContent).toContain('42%')
          expect(document.body.textContent).toContain('21%')
        })

        // Verify all 3 provider switcher triggers (Claude, Codex, Antigravity) render and respond to hover/focus without crashing
        for (const label of ['Claude', 'Codex', 'Antigravity']) {
          const providerRow = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
            (el) => el.textContent?.includes(label)
          )
          expect(providerRow).toBeTruthy()
          fireEvent.pointerMove(providerRow!)
          fireEvent.focus(providerRow!)
        }

        // Zero error boundary alerts, zero Orca branding leaks, and dead "Usage details & history" hidden
        expect(screen.queryByRole('alert')).toBeNull()
        expect(document.body.textContent).not.toContain('hit an error')
        expect(document.body.textContent).not.toContain('遇到了错误')
        expect(document.body.textContent).not.toContain('Usage details & history')
        expect(document.body.textContent).not.toMatch(/\bOrca\b/)
        expect(errorSpy).not.toHaveBeenCalled()

        errorSpy.mockRestore()
        unmount()
        cleanup()
      }
    })

    it('guards AntigravitySwitcherMenu and resolveAccountIds against malformed state missing accounts array', () => {
      const malformed = {} as never
      expect(
        resolveAccountIds(malformed, { activeAccountId: 'fb-1', selectedAccountId: 'fb-1' })
      ).toEqual({ activeAccountId: 'fb-1', selectedAccountId: 'fb-1' })

      const mapped = mapOrchRateLimits(buildLiveAccountsPayload())
      expect(() =>
        render(
          <TooltipProvider>
            <DropdownMenu open>
              <DropdownMenuContent>
                <AntigravitySwitcherMenu
                  antigravity={mapped.antigravity!}
                  ownerUsage={{
                    rateLimits: mapped,
                    owner: null,
                    remoteOwner: null,
                    remoteUnreachable: false,
                    accounts: null,
                    pausedAccounts: undefined,
                    refreshRemote: null
                  }}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </TooltipProvider>
        )
      ).not.toThrow()
    })
  })

  describe('2. Permanent Zero-Orca Regression Gate & Locale Copy De-cluttering', () => {
    it('enforces 100% key parity across en/zh/zh-Hant and zero user-visible Orca strings', () => {
      const enRaw = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf-8')
      ) as Record<string, unknown>
      const zhRaw = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, 'zh.json'), 'utf-8')
      ) as Record<string, unknown>
      const zhHantRaw = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, 'zh-Hant.json'), 'utf-8')
      ) as Record<string, unknown>

      const en = flattenJson(enRaw)
      const zh = flattenJson(zhRaw)
      const zhHant = flattenJson(zhHantRaw)

      const enKeys = Object.keys(en).sort()
      const zhKeys = Object.keys(zh).sort()
      const zhHantKeys = Object.keys(zhHant).sort()

      expect(zhKeys).toEqual(enKeys)
      expect(zhHantKeys).toEqual(enKeys)

      const urlRe = /https?:\/\/\S+/g
      const orcaWordRe = /\bOrca\b/
      for (const [lang, flat] of [
        ['en', en],
        ['zh', zh],
        ['zh-Hant', zhHant]
      ] as const) {
        const leaks: string[] = []
        for (const [k, v] of Object.entries(flat)) {
          if (typeof v !== 'string') continue
          const stripped = v.replace(urlRe, '')
          if (orcaWordRe.test(stripped)) {
            leaks.push(`${lang}:${k}=${v}`)
          }
        }
        expect(leaks).toEqual([])
      }

      // Verify concise de-cluttered copy in settings / context / board
      expect(en['orch.settings.resumeOnUsageReset.description']).toBe(
        'Auto-failover or resume on quota reset'
      )
      expect(zh['orch.settings.resumeOnUsageReset.description']).toBe(
        '限额重置时自动切换备用模型或恢复'
      )
      expect(String(en['orch.contextUsage.contextThresholdHint']).length).toBeLessThanOrEqual(45)
      expect(String(zh['orch.contextUsage.contextThresholdHint']).length).toBeLessThanOrEqual(30)
      expect(String(en['orch.board.describe']).length).toBeLessThanOrEqual(40)
    })

    it('enforces zero user-visible Orca fallback strings across components/native-chat and components/settings', () => {
      const srcRoot = path.join(ROOT_DIR, 'src/renderer/src')
      const strRe = /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)/g
      const urlRe = /https?:\/\/\S+/g
      const orcaWordRe = /\bOrca\b/
      const leaks: string[] = []

      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            walk(full)
          } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
            const rel = path.relative(srcRoot, full)
            const lines = fs.readFileSync(full, 'utf-8').split('\n')
            for (let i = 0; i < lines.length; i += 1) {
              const trimmed = lines[i]!.trim()
              if (
                trimmed.startsWith('//') ||
                trimmed.startsWith('*') ||
                trimmed.startsWith('/*') ||
                trimmed.startsWith('import ') ||
                trimmed.startsWith('{/*')
              ) {
                continue
              }
              for (const m of lines[i]!.matchAll(strRe)) {
                const inner = m[0].slice(1, -1)
                if (!orcaWordRe.test(inner)) continue
                if (inner !== 'Orca' && !inner.includes(' ') && /[/.:-]/.test(inner)) continue
                const stripped = inner.replace(urlRe, '')
                if (orcaWordRe.test(stripped)) {
                  leaks.push(`${rel}:${i + 1}: ${inner.slice(0, 100)}`)
                }
              }
            }
          }
        }
      }

      walk(path.join(srcRoot, 'components/native-chat'))
      walk(path.join(srcRoot, 'components/settings'))
      walk(path.join(ROOT_DIR, 'src/shared/agent-session/failures'))
      expect(leaks).toEqual([])

      // Also verify bundled English runtime catalog en-runtime-required.json has zero Orca leaks
      const enRequiredRaw = JSON.parse(
        fs.readFileSync(path.join(srcRoot, 'i18n/en-runtime-required.json'), 'utf-8')
      ) as Record<string, unknown>
      const enRequired = flattenJson(enRequiredRaw)
      const reqLeaks: string[] = []
      for (const [k, v] of Object.entries(enRequired)) {
        if (typeof v !== 'string') continue
        const stripped = v.replace(urlRe, '')
        if (orcaWordRe.test(stripped)) {
          reqLeaks.push(`${k}=${v}`)
        }
      }
      expect(reqLeaks).toEqual([])
    })

    it('settles agentSession.cancel cleanly with turn_id even when backend CancelTurn rejects', async () => {
      const sentBodies: Array<Record<string, unknown>> = []
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          sentBodies.push(JSON.parse(String(init.body ?? '{}')))
          return new Response(JSON.stringify({ ok: false, error: 'turn already settled' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        return Response.json({ ok: true })
      }) as typeof fetch

      const runtime = createOrchRuntimeApi()
      const res = await runtime.call!({
        method: 'agentSession.cancel',
        params: {
          envelope: { sessionId: 'orch:demo:manager' },
          turnId: 'turn-42'
        }
      })

      expect(res.ok).toBe(true)
      expect((res as { result: Record<string, unknown> }).result).toMatchObject({
        ok: true,
        value: {
          turnId: 'turn-42',
          cancelled: true
        }
      })
      expect(sentBodies[0]).toMatchObject({
        type: 'CancelTurn',
        agent: 'manager',
        turn_id: 'turn-42'
      })
    })

    it('renders Orch branding (never Orca) and compact xs buttons in RecoverableRenderErrorBoundary in EN and ZH', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const Boom = (): React.JSX.Element => {
        throw new Error('synthetic crash')
      }

      // English
      await i18n.changeLanguage('en')
      render(
        <RecoverableRenderErrorBoundary boundaryId="test.en" surface="overlay" reportAsCrash={false}>
          <Boom />
        </RecoverableRenderErrorBoundary>
      )
      expect(screen.getByRole('alert').textContent).toContain('This part of Orch hit an error.')
      expect(screen.getByRole('alert').textContent).not.toMatch(/\bOrca\b/)
      const retryBtn = document.querySelector('[data-chunk-recovery="test.en"]') as HTMLButtonElement
      expect(retryBtn?.getAttribute('data-size')).toBe('xs')
      cleanup()

      // Chinese
      const zhCatalog = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, 'zh.json'), 'utf-8')
      ) as Record<string, unknown>
      i18n.addResourceBundle('zh', 'translation', zhCatalog, true, true)
      await i18n.changeLanguage('zh')
      render(
        <RecoverableRenderErrorBoundary boundaryId="test.zh" surface="overlay" reportAsCrash={false}>
          <Boom />
        </RecoverableRenderErrorBoundary>
      )
      expect(screen.getByRole('alert').textContent).toContain('Orch 的这一部分遇到了错误')
      expect(screen.getByRole('alert').textContent).not.toMatch(/\bOrca\b/)
      errorSpy.mockRestore()
    })
  })

  describe('3. 60fps GPU-Composited Loading Spinner', () => {
    it('defines smooth linear GPU animation in main.css with zero steps() and does not anchor spinner to startTime=0', () => {
      const css = fs.readFileSync(MAIN_CSS_PATH, 'utf-8')
      const blockMatch = css.match(
        /@keyframes\s+agent-spinner-rotate\s*\{[\s\S]*?\.loading-spinner\s*\{[\s\S]*?\}/
      )
      expect(blockMatch).toBeTruthy()
      const block = blockMatch![0]
      expect(block).toContain('rotate(0deg)')
      expect(block).toContain('rotate(360deg)')
      expect(block).toContain('linear infinite')
      expect(block).toContain('will-change: transform')
      expect(block).not.toContain('steps(')
      expect(block).not.toContain('86400turn')

      // Shared clock no longer snaps smooth linear spinner animations
      const fakeAnim = {
        animationName: 'agent-spinner-rotate',
        playState: 'running',
        startTime: 1234
      } as unknown as Animation
      expect(isSharedClockAnimation(fakeAnim)).toBe(false)
      handleSpinnerAnimationStart({
        animationName: 'agent-spinner-rotate',
        nativeEvent: { animation: fakeAnim }
      } as never)
      expect(fakeAnim.startTime).toBe(1234)
    })

    it('renders LoadingSpinner cleanly with .loading-spinner frame and motion-reduce fallback', () => {
      const { container } = render(<LoadingSpinner className="size-4" />)
      const frame = container.querySelector('span.loading-spinner')
      expect(frame).toBeTruthy()
      expect(frame?.className).toContain('motion-reduce:hidden')
      expect(frame?.querySelector('svg')).toBeTruthy()
      const reducedFallback = container.querySelector('svg.motion-safe\\:hidden')
      expect(reducedFallback).toBeTruthy()
    })
  })
})
