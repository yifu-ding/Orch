import type { PreloadApi } from '../../../../preload/api-types'
import { createEmptyRateLimitState } from '../../../../shared/agent-usage/rate-limits/rate-limit-state-factory'
import type {
  ProviderApiSpend,
  ProviderRateLimits,
  RateLimitState,
  RateLimitWindow
} from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { getActiveOrchProjectId, orchFetchJson, subscribeActiveOrchProjectId } from './orch-url'
import type { OrchAccountsResponse, OrchApiSpend, OrchUsageCounter } from './orch-skills-accounts-api'

type Accounts = Pick<OrchAccountsResponse, 'providers' | 'usage'>
export type OrchReading = Pick<ProviderRateLimits, 'session' | 'weekly' | 'monthly' | 'planType'> & {
  backend: string
  label: string
  account?: string
  tier?: string
  installed: boolean
  loggedIn: boolean
  apiSpend?: ProviderApiSpend | null
  turnsToday?: number
}

// Qwen and Qoder have no native Orca provider key. Keep their readings under their own names.
export type OrchUsageState = RateLimitState & { orchProviders: OrchReading[]; stale?: boolean }

function counter(value: OrchUsageCounter | undefined, minutes: number): RateLimitWindow | null {
  if (!value || !Number.isFinite(value.used_percent)) return null
  return {
    usedPercent: Math.max(0, Math.min(100, value.used_percent)),
    windowMinutes: value.window_minutes || minutes,
    resetsAt: value.resets_at ?? null,
    resetDescription: null
  }
}

function parseApiSpend(raw: OrchApiSpend | undefined): ProviderApiSpend | null {
  if (!raw) return null
  const tokens = typeof raw.tokens === 'number' && Number.isFinite(raw.tokens) ? Math.max(0, Math.round(raw.tokens)) : 0
  const costUsd = typeof raw.cost_usd === 'number' && Number.isFinite(raw.cost_usd) ? raw.cost_usd : null
  if (tokens <= 0 && costUsd === null) return null
  return {
    day: raw.day || new Date().toISOString().slice(0, 10),
    costUsd,
    partlyUnpriced: !raw.prices_known,
    tokens,
    pricesKnown: Boolean(raw.prices_known)
  }
}

export function mapOrchRateLimits(accounts: Accounts): OrchUsageState {
  const state: OrchUsageState = { ...createEmptyRateLimitState(), orchProviders: [] }
  for (const provider of accounts.providers ?? []) {
    const { backend, label } = provider
    const usage = accounts.usage?.[backend]
    const loggedIn = Boolean(provider.logged_in || usage?.logged_in)
    const installed = Boolean(provider.installed)
    const windows = {
      planType: usage?.plan || usage?.tier || null,
      session: counter(usage?.session, 300),
      weekly: counter(usage?.weekly, 10080),
      monthly: counter(usage?.monthly, 43200)
    }
    const hasUsage = Boolean(windows.session || windows.weekly || windows.monthly)
    const apiSpend = parseApiSpend(usage?.api_spend)
    if (!loggedIn && !installed && !usage?.plan && !usage?.tier && !hasUsage && !apiSpend) continue
    const account = provider.accounts?.find((a) => a.active || a.id === provider.active_account_id)
    state.orchProviders.push({
      ...windows,
      backend,
      label: label || backend,
      tier: usage?.tier,
      installed,
      loggedIn,
      account: account?.email || account?.label,
      apiSpend,
      turnsToday: usage?.api_spend?.turns_today
    })
    const key = backend === 'agy' ? 'antigravity' : backend === 'opencode' ? 'opencodeGo' : backend
    if (key === 'claude' || key === 'codex' || key === 'antigravity' || key === 'opencodeGo') {
      const accountId = account?.id || provider.active_account_id || null
      const accountMeta =
        key === 'claude' || key === 'codex'
          ? { readingAccount: { accountId, runtime: 'host' as const, wslDistro: null } }
          : key === 'antigravity'
            ? { account: { id: accountId, email: account?.email || null } }
            : {}

      let reading: ProviderRateLimits
      if (hasUsage) {
        reading = {
          ...windows,
          provider: key === 'opencodeGo' ? 'opencode-go' : key,
          status: 'ok',
          error: null,
          updatedAt: usage?.updated_at ?? Date.now(),
          usageMetadata: {
            source: 'cli',
            ...accountMeta
          }
        }
      } else if (apiSpend) {
        reading = {
          ...windows,
          provider: key === 'opencodeGo' ? 'opencode-go' : key,
          status: 'ok',
          error: null,
          updatedAt: usage?.updated_at ?? Date.now(),
          apiSpend,
          usageMetadata: {
            source: 'cli',
            apiKeyBilling: true,
            ...accountMeta
          }
        }
      } else {
        reading = {
          ...windows,
          provider: key === 'opencodeGo' ? 'opencode-go' : key,
          status: 'unavailable',
          error: loggedIn
            ? 'Local CLI ready — no quota endpoint exposed (0 tokens recorded today)'
            : 'Not signed in',
          updatedAt: usage?.updated_at ?? Date.now(),
          usageMetadata: {
            source: 'cli',
            failureKind: loggedIn ? 'usage-unavailable' : 'missing-credentials',
            ...accountMeta
          }
        }
      }

      state[key] = reading
      if (key === 'opencodeGo' && (loggedIn || hasUsage || apiSpend)) {
        state.opencodeGoApiKeyConfigured = true
      }
      if (key === 'antigravity') {
        state.antigravityAccounts = (provider.accounts ?? []).map((a) => ({
          accountId: a.id,
          email: a.email ?? null,
          displayName: a.label,
          active: a.id === accountId,
          rateLimits: a.id === accountId ? reading : null
        }))
      }
    }
  }
  return state
}

const listeners = new Set<(state: OrchUsageState) => void>()
let last: { project: string | null; state: OrchUsageState } | undefined
let pending: { project: string | null; promise: Promise<OrchUsageState> } | undefined
let poll: ReturnType<typeof setInterval> | undefined
let coldRetryTimer: ReturnType<typeof setTimeout> | undefined
const retriedColdProjects = new Set<string>()
let unsubscribe: (() => void) | undefined

function hasAnyOrchUsageMetrics(state: OrchUsageState): boolean {
  return state.orchProviders.some((p) =>
    Boolean(p.apiSpend || p.session || p.weekly || p.monthly)
  )
}

export function resetOrchUsageStateForTests(): void {
  last = undefined
  pending = undefined
  retriedColdProjects.clear()
  clearTimeout(coldRetryTimer)
  coldRetryTimer = undefined
}

export function readOrchUsage(): Promise<OrchUsageState> {
  const project = getActiveOrchProjectId()
  if (pending?.project === project) return pending.promise
  const promise: Promise<OrchUsageState> = orchFetchJson<Accounts>('hub/accounts', { project })
    .then(mapOrchRateLimits)
    .catch(() => ({
      ...(last?.project === project ? last.state : mapOrchRateLimits({ providers: [] })),
      stale: true
    }))
    .then((state) => {
      if (pending?.promise === promise && project === getActiveOrchProjectId()) {
        last = { project, state }
        for (const listener of listeners) listener(state)
        const projectKey = project ?? '__default__'
        if (!state.stale && state.orchProviders.length > 0 && !hasAnyOrchUsageMetrics(state)) {
          if (!retriedColdProjects.has(projectKey)) {
            retriedColdProjects.add(projectKey)
            clearTimeout(coldRetryTimer)
            coldRetryTimer = setTimeout(() => {
              if (project === getActiveOrchProjectId()) {
                void readOrchUsage()
              }
            }, 1500)
          }
        } else if (hasAnyOrchUsageMetrics(state)) {
          retriedColdProjects.delete(projectKey)
        }
      }
      return state
    })
    .finally(() => { if (pending?.promise === promise) pending = undefined })
  pending = { project, promise }
  return promise
}

export function subscribeOrchUsage(callback: (state: OrchUsageState) => void) {
  listeners.add(callback)
  if (listeners.size === 1) {
    unsubscribe = subscribeActiveOrchProjectId(() => {
      last = undefined
      clearTimeout(coldRetryTimer)
      for (const listener of listeners) listener(mapOrchRateLimits({ providers: [] }))
      void readOrchUsage()
    })
    poll = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) void readOrchUsage()
    }, 60_000)
    void readOrchUsage()
  }
  if (last?.project === getActiveOrchProjectId()) callback(last.state)
  return () => {
    listeners.delete(callback)
    if (!listeners.size) {
      clearInterval(poll)
      clearTimeout(coldRetryTimer)
      unsubscribe?.()
    }
  }
}

export function createOrchRateLimitsApi(): NonNullable<PreloadApi['rateLimits']> {
  const refresh = readOrchUsage
  const noOp = async () => {}
  return {
    get: refresh, refresh, onUpdate: subscribeOrchUsage,
    refreshOnOwnerReturn: async () => { await refresh() },
    refreshCodexForTarget: refresh, refreshClaudeForTarget: refresh,
    claudeTargetRefreshIncludesInactive: false,
    consumeCodexResetCredit: async () => ({ outcome: 'noCredit', state: await refresh() }),
    useClaudeResetGrant: async () => ({ outcome: 'ineligible', state: await refresh() }),
    fetchInactiveClaudeAccounts: noOp, fetchInactiveCodexAccounts: noOp,
    fetchInactiveAntigravityAccounts: noOp,
    refreshGrok: refresh, refreshKimi: refresh, refreshCursor: refresh, refreshCopilot: refresh,
    refreshOpenCodeGo: refresh, refreshZcode: refresh, refreshDeepSeek: refresh, refreshAntigravity: refresh,
    readUsageForRuntimeTarget: async (target, providers) => {
      if (target.runtime !== 'host') return null
      const state = await refresh()
      return Object.fromEntries(providers.flatMap(key => {
        const reading = state[key]
        return reading ? [[key, { reading, accountId: reading.usageMetadata?.readingAccount?.accountId ?? null }]] : []
      }))
    },
    readAntigravityUsageForTarget: async target => {
      if (target.runtime !== 'host') return null
      const state = await refresh()
      return { reading: state.antigravity, accounts: state.antigravityAccounts ?? [] }
    }
  }
}
