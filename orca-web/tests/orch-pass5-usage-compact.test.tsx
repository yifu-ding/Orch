import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  mapOrchRateLimits,
  mergeOrchUsageState,
  readOrchUsage,
  resetOrchUsageStateForTests,
  subscribeOrchUsage,
  type OrchUsageState
} from '@/web/orch-bridge/orch-rate-limits-api'
import { setActiveOrchProjectId } from '@/web/orch-bridge/orch-url'
import { createOrchPreloadApi } from '@/web/orch-preload-api'
import {
  buildStatusBarUsageSettings,
  getVisibleUsageProvider,
  isAntigravityUsageConfigured
} from '@/components/status-bar/composition/status-bar-provider-visibility'
import { UI_STORAGE_KEY } from '@/web/preload-api/web-storage'
import { NativeChatContextUsageRing } from '@/components/native-chat/usage/NativeChatContextUsageRing'
import { OrchContextCompactionCard } from '@/components/settings/orch/OrchContextCompactionCard'

const I18N_DIR = path.resolve(__dirname, '../src/renderer/src/i18n')
const MAIN_CSS_PATH = path.resolve(__dirname, '../src/renderer/src/assets/main.css')

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('Pass-5 Usage SWR, Antigravity visibility, Auto-compact short label & 3-locale parity', () => {
  beforeEach(() => {
    resetOrchUsageStateForTests()
    window.localStorage.clear()
    ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }).__ORCH_WEB_SHELL__ =
      true
    ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = true
    setActiveOrchProjectId('proj-a')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    resetOrchUsageStateForTests()
  })

  it('1) maps Antigravity 5h/7d buckets + synthesizes session/weekly windows and marks Antigravity configured in Orch Web mode', () => {
    const now = Date.now()
    const state = mapOrchRateLimits({
      providers: [
        {
          backend: 'agy',
          label: 'Antigravity',
          installed: true,
          logged_in: true,
          binary_path: '/usr/local/bin/agy',
          version: '1.0.0',
          active_account_id: 'agy-1',
          accounts: [
            { id: 'agy-1', label: 'Google One', email: 'dev@example.com', active: true }
          ]
        }
      ],
      usage: {
        agy: {
          tier: 'Pro',
          logged_in: true,
          status: 'ok',
          updated_at: now,
          buckets: [
            {
              id: 'agy-5h',
              name: 'Gemini 5h',
              group: 'Gemini',
              used_percent: 24,
              window_minutes: 300,
              resets_at: now + 3_600_000,
              window_name: '5h'
            },
            {
              id: 'agy-7d',
              name: 'Gemini Weekly',
              group: 'Gemini',
              used_percent: 48,
              window_minutes: 10080,
              resets_at: now + 86_400_000 * 3,
              window_name: '7d'
            }
          ]
        }
      }
    })

    expect(state.antigravity?.status).toBe('ok')
    expect(state.antigravity?.buckets).toHaveLength(2)
    expect(state.antigravity?.session?.usedPercent).toBe(24)
    expect(state.antigravity?.session?.windowMinutes).toBe(300)
    expect(state.antigravity?.weekly?.usedPercent).toBe(48)
    expect(state.antigravity?.weekly?.windowMinutes).toBe(10080)
    expect(state.antigravityAccounts).toHaveLength(1)
    expect(state.antigravityAccounts?.[0]?.rateLimits?.session?.usedPercent).toBe(24)

    const usageSettings = buildStatusBarUsageSettings({
      rateLimits: state,
      settings: null,
      remoteOwned: false,
      isWslOwner: false,
      detectedAgentIds: null
    })
    expect(usageSettings.antigravityConfigured).toBe(true)
    expect(getVisibleUsageProvider('antigravity', state.antigravity, usageSettings)).not.toBeNull()

    // Even without accounts array populated, status/activeAccountIdsByRuntime configures Antigravity in Orch Web mode
    expect(
      isAntigravityUsageConfigured({
        remoteOwned: false,
        isWslOwner: false,
        detectedAgentIds: null,
        disabledTuiAgents: undefined,
        antigravity: {
          provider: 'antigravity',
          session: null,
          weekly: null,
          buckets: [],
          updatedAt: now,
          error: null,
          status: 'ok'
        },
        antigravityAccounts: [],
        isOrchWeb: true
      })
    ).toBe(true)
  })

  it('1b) runs one-time statusBarItems v2 migration adding antigravity/claude/codex/opencode-go while respecting later manual toggles', async () => {
    // Legacy saved state without antigravity or opencode-go
    window.localStorage.setItem(
      UI_STORAGE_KEY,
      JSON.stringify({ statusBarItems: ['claude', 'codex', 'resource-usage'] })
    )
    const preload = createOrchPreloadApi()
    const first = await preload.ui!.get()
    expect(first.statusBarItems).toContain('claude')
    expect(first.statusBarItems).toContain('codex')
    expect(first.statusBarItems).toContain('antigravity')
    expect(first.statusBarItems).toContain('opencode-go')
    expect(window.localStorage.getItem('orch.orca.statusBarProvidersMigrated.v2')).toBe('1')

    // User manually disables antigravity after migration -> must stay off on subsequent reads
    await preload.ui!.set({ statusBarItems: ['claude', 'codex', 'resource-usage'] })
    const second = await preload.ui!.get()
    expect(second.statusBarItems).not.toContain('antigravity')
    expect(second.statusBarItems).toContain('claude')
  })

  it('2) preserves Claude/Antigravity via SWR across project switches, single-provider refresh, and transient full-refresh failures', async () => {
    const initialPayload = {
      providers: [
        { backend: 'claude', label: 'Claude', installed: true, logged_in: true },
        { backend: 'codex', label: 'Codex', installed: true, logged_in: true },
        { backend: 'agy', label: 'Antigravity', installed: true, logged_in: true }
      ],
      usage: {
        claude: {
          logged_in: true,
          status: 'ok',
          session: { used_percent: 33, window_minutes: 300, resets_at: Date.now() + 60_000 },
          weekly: { used_percent: 51, window_minutes: 10080, resets_at: Date.now() + 3_600_000 }
        },
        codex: {
          logged_in: true,
          status: 'ok',
          session: { used_percent: 12, window_minutes: 300, resets_at: Date.now() + 60_000 }
        },
        agy: {
          logged_in: true,
          status: 'ok',
          buckets: [
            { id: 'agy-5h', name: 'Pro 5h', used_percent: 19, window_minutes: 300 }
          ]
        }
      }
    }

    let callIndex = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      callIndex += 1
      if (url.includes('provider=codex')) {
        // Single-provider refresh omits claude & agy
        return jsonResponse({
          providers: [{ backend: 'codex', label: 'Codex', installed: true, logged_in: true }],
          usage: {
            codex: {
              logged_in: true,
              status: 'ok',
              session: { used_percent: 25, window_minutes: 300, resets_at: Date.now() + 60_000 }
            }
          }
        })
      }
      if (url.includes('refresh=1')) {
        // Transient failure on claude during full refresh (logged_in NOT false)
        return jsonResponse({
          providers: [
            { backend: 'claude', label: 'Claude', installed: true, logged_in: true },
            { backend: 'codex', label: 'Codex', installed: true, logged_in: true },
            { backend: 'agy', label: 'Antigravity', installed: true, logged_in: true }
          ],
          usage: {
            claude: {
              logged_in: true,
              status: 'error',
              error: 'Transient CLI timeout'
            },
            codex: {
              logged_in: true,
              status: 'ok',
              session: { used_percent: 28, window_minutes: 300, resets_at: Date.now() + 60_000 }
            },
            agy: {
              logged_in: true,
              status: 'ok',
              buckets: [
                { id: 'agy-5h', name: 'Pro 5h', used_percent: 21, window_minutes: 300 }
              ]
            }
          }
        })
      }
      return jsonResponse(initialPayload)
    })

    const snapshots: OrchUsageState[] = []
    const unsub = subscribeOrchUsage((s) => snapshots.push(s))

    const first = await readOrchUsage()
    expect(first.claude?.session?.usedPercent).toBe(33)
    expect(first.codex?.session?.usedPercent).toBe(12)
    expect(first.antigravity?.session?.usedPercent).toBe(19)

    // Switch project: SWR must NEVER emit an empty state clearing Claude/Antigravity
    const countBeforeSwitch = snapshots.length
    setActiveOrchProjectId('proj-b')
    await Promise.resolve()
    for (const s of snapshots.slice(countBeforeSwitch)) {
      expect(s.claude?.session?.usedPercent).toBe(33)
      expect(s.antigravity?.session?.usedPercent).toBe(19)
    }

    // Single-provider refresh for codex must keep claude & antigravity intact
    const afterSingle = await readOrchUsage({ refresh: true, provider: 'codex' })
    expect(afterSingle.codex?.session?.usedPercent).toBe(25)
    expect(afterSingle.claude?.session?.usedPercent).toBe(33)
    expect(afterSingle.claude?.weekly?.usedPercent).toBe(51)
    expect(afterSingle.antigravity?.session?.usedPercent).toBe(19)

    // Full refresh where claude transiently errors must retain claude's valid windows
    const afterFull = await readOrchUsage({ refresh: true })
    expect(afterFull.codex?.session?.usedPercent).toBe(28)
    expect(afterFull.claude?.status).toBe('ok')
    expect(afterFull.claude?.session?.usedPercent).toBe(33)
    expect(afterFull.claude?.weekly?.usedPercent).toBe(51)
    expect(afterFull.antigravity?.session?.usedPercent).toBe(21)

    // Explicit logout MUST clear claude windows
    const loggedOutIncoming = mapOrchRateLimits({
      providers: [
        {
          backend: 'claude',
          label: 'Claude',
          installed: true,
          logged_in: false,
          binary_path: '/usr/local/bin/claude',
          version: '2.0.0',
          active_account_id: '',
          accounts: []
        }
      ],
      usage: {
        claude: { logged_in: false, status: 'unavailable', failure_kind: 'missing-credentials' }
      }
    })
    const afterLogout = mergeOrchUsageState(afterFull, loggedOutIncoming, 'claude')
    expect(afterLogout.claude?.status).toBe('unavailable')
    expect(afterLogout.claude?.session).toBeNull()

    expect(callIndex).toBeGreaterThan(0)
    expect(fetchSpy).toHaveBeenCalled()
    unsub()
  })

  it('3) renders short "Auto-compact (%)" label, clean numeric inputs without +/- steppers, and global CSS spin-button suppression', () => {
    const { unmount } = render(
      <NativeChatContextUsageRing
        usage={{
          percentage: 42,
          usedTokens: 84_000,
          windowTokens: 200_000,
          estimated: false,
          rows: [],
          projectId: 'proj-a',
          agentId: 'manager',
          autoCompactThresholdPct: 85
        }}
      />
    )
    fireEvent.click(screen.getByTestId('orch-context-usage-ring-trigger'))

    const ringLabel = screen.getByText('Auto-compact (%)')
    expect(ringLabel.className).toContain('whitespace-nowrap')
    expect(screen.queryByText(/Context-threshold auto-compact/i)).toBeNull()
    const ringThresholdInput = screen.getByTestId('orch-context-threshold-input')
    expect(ringThresholdInput.className).toContain('number-input-clean')
    const ringControls = screen.getByTestId('orch-context-usage-controls')
    expect(ringControls.querySelectorAll('button')).toHaveLength(6) // 2 Set + 4 presets, zero +/- buttons
    for (const btn of Array.from(ringControls.querySelectorAll('button'))) {
      expect(btn.textContent?.trim()).not.toMatch(/^[+\-−]$/)
    }
    unmount()

    render(<OrchContextCompactionCard />)
    expect(screen.getByText('Auto-compact (%)')).toBeTruthy()
    expect(screen.queryByText(/Context-Threshold Auto-Compact/i)).toBeNull()
    const settingsInput = screen.getByTestId('orch-context-compact-threshold-input')
    expect(settingsInput.className).toContain('number-input-clean')
    for (const btn of Array.from(document.querySelectorAll('button'))) {
      expect(btn.textContent?.trim()).not.toMatch(/^[+\-−]$/)
    }

    const css = fs.readFileSync(MAIN_CSS_PATH, 'utf8')
    expect(css).toMatch(/input\[type=['"]number['"]\]\s*\{[\s\S]*?-moz-appearance:\s*textfield/)
    expect(css).toMatch(
      /input\[type=['"]number['"]\]::-webkit-inner-spin-button\s*\{[\s\S]*?-webkit-appearance:\s*none/
    )
  })

  it('4) maintains 100% 3-locale key parity across en/zh/zh-Hant, contains all Pass-5 keys, and has zero \\bOrca\\b leaks', () => {
    const flatten = (
      obj: Record<string, unknown>,
      prefix = '',
      out: Record<string, unknown> = {}
    ): Record<string, unknown> => {
      for (const [k, v] of Object.entries(obj)) {
        const full = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          flatten(v as Record<string, unknown>, full, out)
        } else {
          out[full] = v
        }
      }
      return out
    }

    const en = flatten(
      JSON.parse(fs.readFileSync(path.join(I18N_DIR, 'locales/en.json'), 'utf8')) as Record<
        string,
        unknown
      >
    )
    const zh = flatten(
      JSON.parse(fs.readFileSync(path.join(I18N_DIR, 'locales/zh.json'), 'utf8')) as Record<
        string,
        unknown
      >
    )
    const zhHant = flatten(
      JSON.parse(fs.readFileSync(path.join(I18N_DIR, 'locales/zh-Hant.json'), 'utf8')) as Record<
        string,
        unknown
      >
    )
    const enReq = flatten(
      JSON.parse(fs.readFileSync(path.join(I18N_DIR, 'en-runtime-required.json'), 'utf8')) as Record<
        string,
        unknown
      >
    )

    const enKeys = Object.keys(en).sort()
    expect(enKeys.length).toBeGreaterThan(30_000)
    expect(Object.keys(zh).sort()).toEqual(enKeys)
    expect(Object.keys(zhHant).sort()).toEqual(enKeys)

    expect(en['orch.contextUsage.contextThreshold']).toBe('Auto-compact (%)')
    expect(zh['orch.contextUsage.contextThreshold']).toBe('自动压缩 (%)')
    expect(zhHant['orch.contextUsage.contextThreshold']).toBe('自動壓縮 (%)')
    expect(en['orch.settings.compaction.contextThresholdLabel']).toBe('Auto-compact (%)')
    expect(zh['orch.settings.compaction.contextThresholdLabel']).toBe('自动压缩 (%)')
    expect(zhHant['orch.settings.compaction.contextThresholdLabel']).toBe('自動壓縮 (%)')

    const requiredPass5Keys = [
      'orch.contextUsage.contextThreshold',
      'orch.settings.compaction.contextThresholdLabel',
      'orch.inspector.start',
      'orch.inspector.startTooltip',
      'orch.projectSetup.openGoalInEditor',
      'orch.projectSetup.startRun',
      'orch.projectSetup.starting',
      'orch.projectSetup.needOneAgentToStart',
      'orch.projectSetup.readyToStart',
      'orch.bugNotes.railLabel',
      'orch.bugNotes.title',
      'orch.bugNotes.placeholder',
      'orch.bugNotes.append',
      'orch.bugNotes.saving',
      'orch.bugNotes.saved',
      'orch.bugNotes.copyMarkdown',
      'orch.bugNotes.copied',
      'orch.bugNotes.downloadMd',
      'orch.bugNotes.openInEditor'
    ]
    for (const k of requiredPass5Keys) {
      expect(en[k], `missing en[${k}]`).toBeTruthy()
      expect(zh[k], `missing zh[${k}]`).toBeTruthy()
      expect(zhHant[k], `missing zh-Hant[${k}]`).toBeTruthy()
    }

    const orcaRe = /\bOrca\b/
    for (const [label, dict] of [
      ['en.json', en],
      ['zh.json', zh],
      ['zh-Hant.json', zhHant],
      ['en-runtime-required.json', enReq]
    ] as const) {
      const leaks = Object.entries(dict).filter(
        ([, val]) => typeof val === 'string' && orcaRe.test(val)
      )
      expect(leaks, `Unexpected Orca leak in ${label}`).toEqual([])
    }
  })
})
