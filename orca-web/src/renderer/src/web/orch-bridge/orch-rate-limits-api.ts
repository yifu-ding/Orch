import type { PreloadApi } from '../../../../preload/api-types'
import { createEmptyRateLimitState } from '../../../../shared/agent-usage/rate-limits/rate-limit-state-factory'
import type {
  ExtraUsageBalance,
  ProviderApiSpend,
  ProviderRateLimits,
  ProviderRateLimitStatus,
  RateLimitBucket,
  RateLimitState,
  RateLimitWindow,
  UsageRateLimitFailureKind,
  UsageRateLimitSource
} from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { getActiveOrchProjectId, orchFetchJson, subscribeActiveOrchProjectId } from './orch-url'
import type { OrchAccountsResponse, OrchApiSpend, OrchUsageCounter } from './orch-skills-accounts-api'

type OrchRawUsageCounter = OrchUsageCounter & {
  reset_description?: string | null
  resetDescription?: string | null
}

type OrchRawExtraUsage = {
  enabled?: boolean
  disabled_reason?: string | null
  disabledReason?: string | null
  resets_at?: number | null
  resetsAt?: number | null
  unit?: 'currency' | 'credits' | string
  balance?: number | null
  currency_code?: string
  currencyCode?: string
  spent?: number | null
  spend_limit?: number | null
  spendLimit?: number | null
  spent_percent?: number | null
  spentPercent?: number | null
  unlimited?: boolean
}

type OrchRawCredits = {
  available_count?: number
  availableCount?: number
  total_earned_count?: number
  totalEarnedCount?: number
  next_expires_at?: number | null
  nextExpiresAt?: number | null
  credits?: Array<{
    status?: string
    expires_at?: number | null
    expiresAt?: number | null
    granted_at?: number | null
    grantedAt?: number | null
  }>
  has_credits?: boolean
  hasCredits?: boolean
  unlimited?: boolean
  balance?: number | string | null
}

type OrchRawUsageBucket = {
  id?: string
  name?: string
  group?: string
  used_percent?: number
  usedPercent?: number
  window_minutes?: number
  windowMinutes?: number
  resets_at?: number | null
  resetsAt?: number | null
  window_name?: string
  windowName?: string
  reset_description?: string | null
  resetDescription?: string | null
}

type OrchRawUsageEntry = NonNullable<OrchAccountsResponse['usage']>[string] & {
  session?: OrchRawUsageCounter | null
  weekly?: OrchRawUsageCounter | null
  monthly?: OrchRawUsageCounter | null
  buckets?: OrchRawUsageBucket[] | null
  status?: string
  error?: string | null
  failure_kind?: string | null
  failureKind?: string | null
  source?: string | null
  api_key_billing?: boolean
  extra_usage?: OrchRawExtraUsage | null
  extraUsage?: OrchRawExtraUsage | null
  credits?: OrchRawCredits | number | null
  reset_credits?: OrchRawCredits | null
}

type Accounts = Pick<OrchAccountsResponse, 'providers'> & {
  usage?: Record<string, OrchRawUsageEntry>
}

export type OrchReading = Pick<
  ProviderRateLimits,
  'session' | 'weekly' | 'monthly' | 'planType' | 'extraUsage' | 'buckets'
> & {
  backend: string
  label: string
  account?: string
  tier?: string
  installed: boolean
  loggedIn: boolean
  status?: ProviderRateLimitStatus
  error?: string | null
  failureKind?: UsageRateLimitFailureKind
  apiSpend?: ProviderApiSpend | null
  turnsToday?: number
}

// Qwen and Qoder have no native Orca provider key. Keep their readings under their own names.
export type OrchUsageState = RateLimitState & { orchProviders: OrchReading[]; stale?: boolean }

export type OrchRateLimitsApi = NonNullable<PreloadApi['rateLimits']> & {
  refreshProvider: (provider: string) => Promise<OrchUsageState>
}

const VALID_FAILURE_KINDS = new Set<UsageRateLimitFailureKind>([
  'missing-credentials',
  'stale-token',
  'refreshable-credentials-without-token',
  'delegated-refresh-required',
  'deferred-by-live-session',
  'keychain-unavailable',
  'missing-scope',
  'no-subscription',
  'network',
  'server',
  'parse',
  'rate-limited',
  'cli-unavailable',
  'usage-unavailable',
  'usage-not-reported',
  'unknown'
])

const VALID_SOURCES = new Set<UsageRateLimitSource>(['oauth', 'cli', 'web', 'live-session'])

function normalizeFailureKind(raw: unknown): UsageRateLimitFailureKind | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().toLowerCase() as UsageRateLimitFailureKind
  return VALID_FAILURE_KINDS.has(cleaned) ? cleaned : undefined
}

function normalizeUsageSource(raw: unknown): UsageRateLimitSource {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().toLowerCase() as UsageRateLimitSource
    if (VALID_SOURCES.has(cleaned)) return cleaned
  }
  return 'cli'
}

function normalizeProviderStatus(raw: unknown): ProviderRateLimitStatus | undefined {
  if (raw === 'idle' || raw === 'fetching' || raw === 'ok' || raw === 'error' || raw === 'unavailable') {
    return raw
  }
  return undefined
}

function counter(value: OrchRawUsageCounter | null | undefined, minutes: number): RateLimitWindow | null {
  if (!value || !Number.isFinite(value.used_percent)) return null
  return {
    usedPercent: Math.max(0, Math.min(100, value.used_percent)),
    windowMinutes: value.window_minutes || minutes,
    resetsAt: value.resets_at ?? null,
    resetDescription: value.reset_description ?? value.resetDescription ?? null
  }
}

function parseExtraUsage(
  rawExtra: OrchRawExtraUsage | null | undefined,
  rawCredits: OrchRawCredits | number | null | undefined
): ExtraUsageBalance | null {
  if (rawExtra && typeof rawExtra === 'object') {
    const enabled = Boolean(rawExtra.enabled)
    const disabledReason = rawExtra.disabled_reason ?? rawExtra.disabledReason ?? null
    const resetsAt = rawExtra.resets_at ?? rawExtra.resetsAt ?? null
    const isCredits =
      rawExtra.unit === 'credits' ||
      (rawExtra.unit !== 'currency' &&
        typeof rawExtra.unlimited === 'boolean' &&
        rawExtra.currency_code === undefined &&
        rawExtra.currencyCode === undefined)
    if (isCredits) {
      return {
        unit: 'credits',
        enabled,
        disabledReason,
        resetsAt,
        balance:
          typeof rawExtra.balance === 'number' && Number.isFinite(rawExtra.balance)
            ? rawExtra.balance
            : 0,
        unlimited: Boolean(rawExtra.unlimited)
      }
    }
    return {
      unit: 'currency',
      enabled,
      disabledReason,
      resetsAt,
      balance:
        typeof rawExtra.balance === 'number' && Number.isFinite(rawExtra.balance)
          ? rawExtra.balance
          : null,
      currencyCode: rawExtra.currency_code || rawExtra.currencyCode || 'USD',
      spent:
        typeof rawExtra.spent === 'number' && Number.isFinite(rawExtra.spent)
          ? rawExtra.spent
          : null,
      spendLimit:
        typeof rawExtra.spend_limit === 'number' && Number.isFinite(rawExtra.spend_limit)
          ? rawExtra.spend_limit
          : typeof rawExtra.spendLimit === 'number' && Number.isFinite(rawExtra.spendLimit)
            ? rawExtra.spendLimit
            : null,
      spentPercent:
        typeof rawExtra.spent_percent === 'number' && Number.isFinite(rawExtra.spent_percent)
          ? rawExtra.spent_percent
          : typeof rawExtra.spentPercent === 'number' && Number.isFinite(rawExtra.spentPercent)
            ? rawExtra.spentPercent
            : null
    }
  }
  if (rawCredits && typeof rawCredits === 'object') {
    const hasBalanceShape =
      'has_credits' in rawCredits ||
      'hasCredits' in rawCredits ||
      'unlimited' in rawCredits ||
      'balance' in rawCredits
    if (hasBalanceShape) {
      const numericBalance =
        typeof rawCredits.balance === 'number'
          ? rawCredits.balance
          : typeof rawCredits.balance === 'string' && rawCredits.balance.trim()
            ? Number(rawCredits.balance)
            : 0
      const balance = Number.isFinite(numericBalance) ? numericBalance : 0
      const unlimited = Boolean(rawCredits.unlimited)
      const enabled = Boolean(rawCredits.has_credits ?? rawCredits.hasCredits ?? (unlimited || balance > 0))
      return {
        unit: 'credits',
        enabled,
        disabledReason: null,
        resetsAt: null,
        balance,
        unlimited
      }
    }
  }
  return null
}

function parseResetCredits(
  rawCredits: OrchRawCredits | number | null | undefined,
  rawResetCredits: OrchRawCredits | null | undefined
): ProviderRateLimits['rateLimitResetCredits'] {
  if (typeof rawCredits === 'number' && Number.isFinite(rawCredits)) {
    return { availableCount: Math.max(0, Math.trunc(rawCredits)) }
  }
  const src =
    rawResetCredits && typeof rawResetCredits === 'object'
      ? rawResetCredits
      : rawCredits &&
          typeof rawCredits === 'object' &&
          ('available_count' in rawCredits ||
            'availableCount' in rawCredits ||
            Array.isArray(rawCredits.credits))
        ? rawCredits
        : null
  if (!src) return null
  const availableCount =
    typeof src.available_count === 'number'
      ? src.available_count
      : typeof src.availableCount === 'number'
        ? src.availableCount
        : Array.isArray(src.credits)
          ? src.credits.filter((c) => !c.status || c.status === 'available').length
          : 0
  return {
    availableCount: Math.max(0, Math.trunc(availableCount)),
    ...(typeof src.total_earned_count === 'number'
      ? { totalEarnedCount: src.total_earned_count }
      : typeof src.totalEarnedCount === 'number'
        ? { totalEarnedCount: src.totalEarnedCount }
        : {}),
    ...(src.next_expires_at !== undefined || src.nextExpiresAt !== undefined
      ? { nextExpiresAt: src.next_expires_at ?? src.nextExpiresAt ?? null }
      : {}),
    ...(Array.isArray(src.credits)
      ? {
          credits: src.credits.map((c) => ({
            status: c.status ?? 'available',
            expiresAt: c.expires_at ?? c.expiresAt ?? null,
            grantedAt: c.granted_at ?? c.grantedAt ?? null
          }))
        }
      : {})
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

function parseBuckets(rawBuckets: OrchRawUsageBucket[] | null | undefined): RateLimitBucket[] {
  if (!Array.isArray(rawBuckets)) return []
  const result: RateLimitBucket[] = []
  for (const b of rawBuckets) {
    if (!b || typeof b !== 'object') continue
    const rawPct = typeof b.used_percent === 'number' ? b.used_percent : b.usedPercent
    if (typeof rawPct !== 'number' || !Number.isFinite(rawPct)) continue
    const rawMin = typeof b.window_minutes === 'number' ? b.window_minutes : b.windowMinutes
    const rawResets = b.resets_at !== undefined ? b.resets_at : b.resetsAt
    const windowName = b.window_name ?? b.windowName
    result.push({
      ...(b.id ? { id: b.id } : {}),
      name: b.name || b.group || b.id || 'Quota',
      ...(b.group ? { group: b.group } : {}),
      ...(windowName ? { windowName } : {}),
      usedPercent: Math.max(0, Math.min(100, rawPct)),
      windowMinutes: typeof rawMin === 'number' && Number.isFinite(rawMin) ? rawMin : 0,
      resetsAt:
        typeof rawResets === 'number' && Number.isFinite(rawResets) ? rawResets : null,
      resetDescription: b.reset_description ?? b.resetDescription ?? null
    })
  }
  return result
}

function synthesizeWindowFromBucket(
  bucket: RateLimitBucket,
  fallbackMinutes: number
): RateLimitWindow {
  return {
    usedPercent: bucket.usedPercent,
    windowMinutes: bucket.windowMinutes > 0 ? bucket.windowMinutes : fallbackMinutes,
    resetsAt: bucket.resetsAt ?? null,
    resetDescription: bucket.resetDescription ?? null
  }
}

function pickSessionBucket(buckets: readonly RateLimitBucket[]): RateLimitBucket | null {
  if (buckets.length === 0) return null
  const shortWindow = buckets
    .filter(
      (b) =>
        (b.windowMinutes > 0 && b.windowMinutes <= 720) ||
        /\b5h\b|session|short/i.test(`${b.id ?? ''} ${b.windowName ?? ''} ${b.name}`)
    )
    .sort((a, b) => (a.windowMinutes || 300) - (b.windowMinutes || 300))
  if (shortWindow.length > 0) return shortWindow[0]
  const byReset = [...buckets].sort((a, b) => {
    const ra = a.resetsAt ?? Number.POSITIVE_INFINITY
    const rb = b.resetsAt ?? Number.POSITIVE_INFINITY
    if (ra !== rb) return ra - rb
    const ma = a.windowMinutes > 0 ? a.windowMinutes : Number.POSITIVE_INFINITY
    const mb = b.windowMinutes > 0 ? b.windowMinutes : Number.POSITIVE_INFINITY
    return ma - mb
  })
  return byReset[0] ?? buckets[0]
}

function pickWeeklyBucket(
  buckets: readonly RateLimitBucket[],
  sessionBucket: RateLimitBucket | null
): RateLimitBucket | null {
  if (buckets.length === 0) return null
  const weeklyMatch = buckets
    .filter(
      (b) =>
        b.windowMinutes >= 1440 ||
        /\b7d\b|week/i.test(`${b.id ?? ''} ${b.windowName ?? ''} ${b.name}`)
    )
    .sort((a, b) => (b.windowMinutes || 10080) - (a.windowMinutes || 10080))
  if (weeklyMatch.length > 0) return weeklyMatch[0]
  const distinctLonger = buckets
    .filter((b) => b !== sessionBucket && b.windowMinutes > (sessionBucket?.windowMinutes ?? 0))
    .sort((a, b) => b.windowMinutes - a.windowMinutes)
  return distinctLonger[0] ?? null
}

export function mapOrchRateLimits(accounts: Accounts): OrchUsageState {
  const state: OrchUsageState = { ...createEmptyRateLimitState(), orchProviders: [] }
  for (const provider of accounts.providers ?? []) {
    const { backend, label } = provider
    const usage =
      accounts.usage?.[backend] ??
      (backend === 'agy' ? accounts.usage?.antigravity : undefined) ??
      (backend === 'antigravity' ? accounts.usage?.agy : undefined)
    const loggedIn = Boolean(provider.logged_in || usage?.logged_in)
    const installed = Boolean(provider.installed)
    const extraUsage = parseExtraUsage(usage?.extra_usage ?? usage?.extraUsage, usage?.credits)
    const rateLimitResetCredits = parseResetCredits(usage?.credits, usage?.reset_credits)
    const buckets = parseBuckets(usage?.buckets)
    const rawSession = counter(usage?.session, 300)
    const rawWeekly = counter(usage?.weekly, 10080)
    const sessionBucket = !rawSession && buckets.length > 0 ? pickSessionBucket(buckets) : null
    const weeklyBucket =
      !rawWeekly && buckets.length > 0 ? pickWeeklyBucket(buckets, sessionBucket) : null
    const windows = {
      planType: usage?.plan || usage?.tier || null,
      session: rawSession ?? (sessionBucket ? synthesizeWindowFromBucket(sessionBucket, 300) : null),
      weekly: rawWeekly ?? (weeklyBucket ? synthesizeWindowFromBucket(weeklyBucket, 10080) : null),
      monthly: counter(usage?.monthly, 43200),
      ...(buckets.length > 0 ? { buckets } : {}),
      ...(extraUsage ? { extraUsage } : {}),
      ...(rateLimitResetCredits ? { rateLimitResetCredits } : {})
    }
    const hasUsage = Boolean(
      windows.session || windows.weekly || windows.monthly || extraUsage || buckets.length > 0
    )
    const apiSpend = parseApiSpend(usage?.api_spend)
    const explicitStatus = normalizeProviderStatus(usage?.status)
    const explicitFailureKind = normalizeFailureKind(usage?.failure_kind ?? usage?.failureKind)
    const explicitError = typeof usage?.error === 'string' && usage.error.trim() ? usage.error.trim() : null
    if (
      !loggedIn &&
      !installed &&
      !usage?.plan &&
      !usage?.tier &&
      !hasUsage &&
      !apiSpend &&
      !explicitStatus &&
      !explicitError
    ) {
      continue
    }
    const account = provider.accounts?.find((a) => a.active || a.id === provider.active_account_id)
    const isApiKeyBilled =
      usage?.api_key_billing === true ||
      account?.auth_kind === 'api_key' ||
      account?.auth_kind === 'api-key'

    state.orchProviders.push({
      ...windows,
      backend,
      label: label || backend,
      tier: usage?.tier,
      installed,
      loggedIn,
      account: account?.email || account?.label,
      ...(explicitStatus ? { status: explicitStatus } : {}),
      ...(explicitError ? { error: explicitError } : {}),
      ...(explicitFailureKind ? { failureKind: explicitFailureKind } : {}),
      ...(isApiKeyBilled && apiSpend ? { apiSpend } : {}),
      turnsToday: usage?.api_spend?.turns_today
    })

    const key = backend === 'agy' ? 'antigravity' : backend === 'opencode' ? 'opencodeGo' : backend
    if (key === 'claude' || key === 'codex' || key === 'antigravity' || key === 'opencodeGo') {
      const accountId = account?.id || provider.active_account_id || null
      const source = normalizeUsageSource(usage?.source)
      const accountMeta =
        key === 'claude' || key === 'codex'
          ? { readingAccount: { accountId, runtime: 'host' as const, wslDistro: null } }
          : key === 'antigravity'
            ? { account: { id: accountId, email: account?.email || null } }
            : {}

      let reading: ProviderRateLimits
      if (hasUsage && explicitStatus !== 'error' && explicitStatus !== 'unavailable') {
        reading = {
          ...windows,
          provider: key === 'opencodeGo' ? 'opencode-go' : key,
          status: explicitStatus === 'fetching' ? 'fetching' : 'ok',
          error: explicitError,
          updatedAt: usage?.updated_at ?? Date.now(),
          usageMetadata: {
            source,
            ...(explicitFailureKind ? { failureKind: explicitFailureKind } : {}),
            ...accountMeta
          }
        }
      } else if (
        isApiKeyBilled &&
        apiSpend &&
        explicitStatus !== 'unavailable' &&
        explicitFailureKind !== 'missing-credentials' &&
        explicitFailureKind !== 'no-subscription'
      ) {
        reading = {
          ...windows,
          provider: key === 'opencodeGo' ? 'opencode-go' : key,
          status: explicitStatus ?? 'ok',
          error: explicitError,
          updatedAt: usage?.updated_at ?? Date.now(),
          apiSpend,
          usageMetadata: {
            source,
            apiKeyBilling: true,
            ...(explicitFailureKind ? { failureKind: explicitFailureKind } : {}),
            ...accountMeta
          }
        }
      } else {
        const status: ProviderRateLimitStatus =
          explicitStatus && explicitStatus !== 'ok' ? explicitStatus : 'unavailable'
        const failureKind: UsageRateLimitFailureKind =
          explicitFailureKind ?? (loggedIn ? 'usage-unavailable' : 'missing-credentials')
        reading = {
          ...windows,
          provider: key === 'opencodeGo' ? 'opencode-go' : key,
          status,
          error:
            explicitError ??
            (loggedIn ? 'Quota unavailable' : 'Not signed in'),
          updatedAt: usage?.updated_at ?? Date.now(),
          usageMetadata: {
            source,
            failureKind,
            ...accountMeta
          }
        }
      }

      state[key] = reading
      if (key === 'opencodeGo' && hasUsage) {
        state.opencodeGoApiKeyConfigured = true
      }
      if (key === 'antigravity') {
        const mappedAccounts = (provider.accounts ?? []).map((a) => ({
          accountId: a.id,
          email: a.email ?? null,
          displayName: a.label,
          active: a.id === accountId,
          rateLimits: a.id === accountId ? reading : null
        }))
        state.antigravityAccounts =
          mappedAccounts.length > 0
            ? mappedAccounts
            : loggedIn || hasUsage
              ? [
                  {
                    accountId: accountId ?? 'default',
                    email: account?.email ?? null,
                    displayName: account?.label ?? 'Antigravity',
                    active: true,
                    rateLimits: reading
                  }
                ]
              : []
      }
    }
  }
  return state
}

type RateLimitProviderSlot = 'claude' | 'codex' | 'antigravity' | 'opencodeGo'

const SLOT_BACKENDS: Record<RateLimitProviderSlot, readonly string[]> = {
  claude: ['claude'],
  codex: ['codex'],
  antigravity: ['agy', 'antigravity'],
  opencodeGo: ['opencode', 'opencode-go', 'opencodego']
}

function normalizeProviderFilter(
  provider?: string
): { slot?: RateLimitProviderSlot; backends: Set<string> } | null {
  const cleaned = provider?.trim().toLowerCase()
  if (!cleaned) return null
  if (cleaned === 'agy' || cleaned === 'antigravity') {
    return { slot: 'antigravity', backends: new Set(SLOT_BACKENDS.antigravity) }
  }
  if (cleaned === 'opencode' || cleaned === 'opencode-go' || cleaned === 'opencodego') {
    return { slot: 'opencodeGo', backends: new Set(SLOT_BACKENDS.opencodeGo) }
  }
  if (cleaned === 'claude' || cleaned === 'codex') {
    return { slot: cleaned, backends: new Set([cleaned]) }
  }
  return { backends: new Set([cleaned]) }
}

function hasReadingWindows(
  reading:
    | Pick<ProviderRateLimits, 'session' | 'weekly' | 'monthly' | 'buckets' | 'extraUsage'>
    | null
    | undefined
): boolean {
  return Boolean(
    reading &&
      (reading.session ||
        reading.weekly ||
        reading.monthly ||
        reading.extraUsage ||
        (reading.buckets && reading.buckets.length > 0))
  )
}

function isExplicitlyLoggedOut(
  reading: ProviderRateLimits | null | undefined,
  orchProv?: OrchReading
): boolean {
  return Boolean(
    orchProv?.loggedIn === false || reading?.usageMetadata?.failureKind === 'missing-credentials'
  )
}

function preserveProviderReading(
  prev: ProviderRateLimits | null | undefined,
  next: ProviderRateLimits | null | undefined,
  nextOrch?: OrchReading
): ProviderRateLimits | null {
  if (!next) return prev ?? null
  if (!prev) return next
  if (hasReadingWindows(next) && next.status !== 'error' && next.status !== 'unavailable') {
    return next
  }
  if (hasReadingWindows(prev) && !isExplicitlyLoggedOut(next, nextOrch)) {
    return {
      ...prev,
      planType: next.planType ?? prev.planType,
      session: next.session ?? prev.session,
      weekly: next.weekly ?? prev.weekly,
      monthly: next.monthly ?? prev.monthly,
      ...(next.buckets?.length
        ? { buckets: next.buckets }
        : prev.buckets?.length
          ? { buckets: prev.buckets }
          : {}),
      ...(next.extraUsage
        ? { extraUsage: next.extraUsage }
        : prev.extraUsage
          ? { extraUsage: prev.extraUsage }
          : {}),
      ...(next.rateLimitResetCredits
        ? { rateLimitResetCredits: next.rateLimitResetCredits }
        : prev.rateLimitResetCredits
          ? { rateLimitResetCredits: prev.rateLimitResetCredits }
          : {}),
      ...(next.apiSpend
        ? { apiSpend: next.apiSpend }
        : prev.apiSpend
          ? { apiSpend: prev.apiSpend }
          : {}),
      status: 'ok',
      error: null,
      updatedAt: prev.updatedAt,
      usageMetadata: prev.usageMetadata ?? next.usageMetadata
    }
  }
  return next
}

function preserveOrchReading(
  prev: OrchReading | undefined,
  next: OrchReading | undefined
): OrchReading | undefined {
  if (!next) return prev
  if (!prev) return next
  if (hasReadingWindows(next) && next.status !== 'error' && next.status !== 'unavailable') {
    return next
  }
  if (
    hasReadingWindows(prev) &&
    next.loggedIn !== false &&
    next.failureKind !== 'missing-credentials'
  ) {
    return {
      ...prev,
      ...next,
      planType: next.planType ?? prev.planType,
      session: next.session ?? prev.session,
      weekly: next.weekly ?? prev.weekly,
      monthly: next.monthly ?? prev.monthly,
      ...(next.buckets?.length
        ? { buckets: next.buckets }
        : prev.buckets?.length
          ? { buckets: prev.buckets }
          : {}),
      ...(next.extraUsage
        ? { extraUsage: next.extraUsage }
        : prev.extraUsage
          ? { extraUsage: prev.extraUsage }
          : {}),
      status: 'ok',
      error: null
    }
  }
  return next
}

function syncAntigravityAccounts(
  accounts: OrchUsageState['antigravityAccounts'],
  reading: ProviderRateLimits | null | undefined
): OrchUsageState['antigravityAccounts'] {
  if (!accounts || accounts.length === 0) return accounts
  return accounts.map((acc) => (acc.active ? { ...acc, rateLimits: reading ?? acc.rateLimits } : acc))
}

export function mergeOrchUsageState(
  previous: OrchUsageState | undefined,
  incoming: OrchUsageState,
  requestedProvider?: string
): OrchUsageState {
  if (!previous) return incoming
  const filter = normalizeProviderFilter(requestedProvider)
  if (filter) {
    const merged: OrchUsageState = {
      ...previous,
      stale: incoming.stale,
      orchProviders: [...previous.orchProviders]
    }
    const incomingOrch = incoming.orchProviders.find((p) =>
      filter.backends.has(p.backend.toLowerCase())
    )
    const prevIdx = merged.orchProviders.findIndex((p) =>
      filter.backends.has(p.backend.toLowerCase())
    )
    const prevOrch = prevIdx >= 0 ? merged.orchProviders[prevIdx] : undefined
    const mergedOrch = preserveOrchReading(prevOrch, incomingOrch)
    if (mergedOrch) {
      if (prevIdx >= 0) {
        merged.orchProviders[prevIdx] = mergedOrch
      } else {
        merged.orchProviders.push(mergedOrch)
      }
    }
    if (filter.slot) {
      const slot = filter.slot
      merged[slot] = preserveProviderReading(previous[slot], incoming[slot], incomingOrch)
      if (slot === 'antigravity') {
        const baseAccounts = incoming.antigravityAccounts?.length
          ? incoming.antigravityAccounts
          : previous.antigravityAccounts
        merged.antigravityAccounts = syncAntigravityAccounts(baseAccounts, merged.antigravity)
      }
      if (slot === 'opencodeGo' && incoming.opencodeGoApiKeyConfigured) {
        merged.opencodeGoApiKeyConfigured = true
      }
    }
    return merged
  }

  const prevOrchByBackend = new Map(
    previous.orchProviders.map((p) => [p.backend.toLowerCase(), p] as const)
  )
  const seenBackends = new Set<string>()
  const mergedOrchProviders: OrchReading[] = []
  for (const nextOrch of incoming.orchProviders) {
    const key = nextOrch.backend.toLowerCase()
    seenBackends.add(key)
    const mergedEntry = preserveOrchReading(prevOrchByBackend.get(key), nextOrch)
    if (mergedEntry) mergedOrchProviders.push(mergedEntry)
  }
  for (const prevOrch of previous.orchProviders) {
    const key = prevOrch.backend.toLowerCase()
    if (!seenBackends.has(key) && hasReadingWindows(prevOrch)) {
      mergedOrchProviders.push(prevOrch)
    }
  }

  const merged: OrchUsageState = {
    ...previous,
    ...incoming,
    orchProviders: mergedOrchProviders,
    opencodeGoApiKeyConfigured: Boolean(
      incoming.opencodeGoApiKeyConfigured || previous.opencodeGoApiKeyConfigured
    )
  }
  for (const slot of ['claude', 'codex', 'antigravity', 'opencodeGo'] as const) {
    const backends = SLOT_BACKENDS[slot]
    const nextOrch = incoming.orchProviders.find((p) =>
      backends.includes(p.backend.toLowerCase())
    )
    merged[slot] = preserveProviderReading(previous[slot], incoming[slot], nextOrch)
  }
  const baseAccounts = incoming.antigravityAccounts?.length
    ? incoming.antigravityAccounts
    : previous.antigravityAccounts
  merged.antigravityAccounts = syncAntigravityAccounts(baseAccounts, merged.antigravity)
  return merged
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
    Boolean(
      p.session ||
        p.weekly ||
        p.monthly ||
        p.extraUsage ||
        p.apiSpend ||
        (p.buckets && p.buckets.length > 0)
    )
  )
}

export function resetOrchUsageStateForTests(): void {
  last = undefined
  pending = undefined
  retriedColdProjects.clear()
  clearTimeout(coldRetryTimer)
  coldRetryTimer = undefined
}

export function readOrchUsage(options?: {
  refresh?: boolean
  provider?: string
}): Promise<OrchUsageState> {
  const project = getActiveOrchProjectId()
  const forceRefresh = options?.refresh === true || Boolean(options?.provider)
  if (!forceRefresh && pending?.project === project) return pending.promise
  const query: Record<string, string | number> = {}
  if (options?.refresh) {
    query.refresh = 1
  }
  if (options?.provider) {
    query.provider = options.provider
  }
  const hasQuery = Object.keys(query).length > 0
  const promise: Promise<OrchUsageState> = orchFetchJson<Accounts>('hub/accounts', {
    project,
    ...(hasQuery ? { query } : {})
  })
    .then((accounts) =>
      mergeOrchUsageState(last?.state, mapOrchRateLimits(accounts), options?.provider)
    )
    .catch(() => ({
      ...(last?.state ?? mapOrchRateLimits({ providers: [] })),
      stale: true
    }))
    .then((state) => {
      const isCurrent = forceRefresh || pending?.promise === promise
      if (isCurrent) {
        last = { project, state }
        for (const listener of listeners) listener(state)
        const projectKey = project ?? '__default__'
        if (
          !forceRefresh &&
          !state.stale &&
          state.orchProviders.length > 0 &&
          !hasAnyOrchUsageMetrics(state)
        ) {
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
    .finally(() => {
      if (pending?.promise === promise) pending = undefined
    })
  if (!forceRefresh) {
    pending = { project, promise }
  }
  return promise
}

export function subscribeOrchUsage(callback: (state: OrchUsageState) => void) {
  listeners.add(callback)
  if (listeners.size === 1) {
    unsubscribe = subscribeActiveOrchProjectId(() => {
      // Quota is host-level CLI account usage: keep last.state visible (SWR) while revalidating.
      clearTimeout(coldRetryTimer)
      void readOrchUsage()
    })
    poll = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) void readOrchUsage()
    }, 60_000)
    void readOrchUsage()
  }
  if (last) callback(last.state)
  return () => {
    listeners.delete(callback)
    if (!listeners.size) {
      clearInterval(poll)
      clearTimeout(coldRetryTimer)
      unsubscribe?.()
    }
  }
}

export function createOrchRateLimitsApi(): OrchRateLimitsApi {
  const get = () => readOrchUsage()
  const refresh = () => readOrchUsage({ refresh: true })
  const refreshProvider = (provider: string) =>
    readOrchUsage({ refresh: true, ...(provider ? { provider } : {}) })
  const noOp = async () => {}
  return {
    get,
    refresh,
    refreshProvider,
    onUpdate: subscribeOrchUsage,
    refreshOnOwnerReturn: async () => {
      await refresh()
    },
    refreshCodexForTarget: () => refreshProvider('codex'),
    refreshClaudeForTarget: () => refreshProvider('claude'),
    claudeTargetRefreshIncludesInactive: false,
    consumeCodexResetCredit: async () => ({ outcome: 'noCredit', state: await refreshProvider('codex') }),
    useClaudeResetGrant: async () => ({ outcome: 'ineligible', state: await refreshProvider('claude') }),
    fetchInactiveClaudeAccounts: noOp,
    fetchInactiveCodexAccounts: noOp,
    fetchInactiveAntigravityAccounts: noOp,
    refreshGrok: () => refreshProvider('grok'),
    refreshKimi: () => refreshProvider('kimi'),
    refreshCursor: () => refreshProvider('cursor'),
    refreshCopilot: () => refreshProvider('copilot'),
    refreshOpenCodeGo: () => refreshProvider('opencode-go'),
    refreshZcode: () => refreshProvider('zcode'),
    refreshDeepSeek: () => refreshProvider('deepseek'),
    refreshAntigravity: () => refreshProvider('antigravity'),
    readUsageForRuntimeTarget: async (target, providers) => {
      if (target.runtime !== 'host') return null
      const state = await get()
      return Object.fromEntries(
        providers.flatMap((key) => {
          const reading = state[key]
          return reading
            ? [[key, { reading, accountId: reading.usageMetadata?.readingAccount?.accountId ?? null }]]
            : []
        })
      )
    },
    readAntigravityUsageForTarget: async (target) => {
      if (target.runtime !== 'host') return null
      const state = await get()
      return { reading: state.antigravity, accounts: state.antigravityAccounts ?? [] }
    }
  }
}
