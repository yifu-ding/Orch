import React from 'react'
import { ChevronRight } from 'lucide-react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { DropdownMenuLateItemsFocus } from '@/components/ui/dropdown-menu-late-items-focus'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { formatApiSpend } from '../../../../../shared/agent-usage/display/api-spend-format'
import {
  getUsageWindowSections,
  hasUsageData
} from '../../../../../shared/agent-usage/display/usage-provider-windows'
import { usageAfterReset } from '../../../../../shared/agent-usage/display/usage-after-reset'
import type { ProviderRateLimits } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { OrchReading, OrchUsageState } from '@/web/orch-bridge/orch-rate-limits-api'
import { UsageRosterPanel, UsageRow } from './UsageRosterPanel'
import { UsageHeaderRefreshButton, UsageOptionsMenu } from './UsageOptionsMenu'
import { UsageMachineSwitcher } from './UsageMachineSwitcher'
import { ClaudeSwitcherMenu } from '../accounts/ClaudeSwitcherMenu'
import { CodexSwitcherMenu } from '../accounts/CodexSwitcherMenu'
import { AntigravitySwitcherMenu } from '../accounts/AntigravitySwitcherMenu'
import { ProviderDetailsMenu, UsageProviderRefreshContext } from './ProviderDetailsMenu'
import { isOwnerNotSetUpPlaceholder } from './owner-usage-rate-limits'
import { getUsageRosterRowState } from './usage-roster-row-state'
import { needsUsageRefresh } from './usage-row-actions'
import { sortUsageRosterProviders } from './usage-headline-sections'
import { useResetCountdownClock } from './useResetCountdownClock'
import type { useStatusBarController } from '../composition/use-status-bar-controller'

type StatusBarController = NonNullable<ReturnType<typeof useStatusBarController>>

function isOrchWebShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__)
  )
}

function harnessDisplayName(reading: OrchReading): string {
  const b = reading.backend.toLowerCase()
  if (b === 'qwen' || b === 'qwen-code') return 'Qwen Code'
  if (b === 'qoder') return 'Qoder'
  if (b === 'agy' || b === 'antigravity') return 'Antigravity'
  if (b === 'opencode') return 'OpenCode'
  if (b === 'codex') return 'Codex'
  if (b === 'claude') return 'Claude'
  return reading.label || reading.backend
}

function formatHarnessMetric(reading: OrchReading, locale: string, isZh: boolean): string {
  if (reading.session) return `${Math.round(reading.session.usedPercent)}%`
  if (reading.weekly) return `${Math.round(reading.weekly.usedPercent)}%`
  if (reading.monthly) return `${Math.round(reading.monthly.usedPercent)}%`
  if (reading.apiSpend) {
    const formatted = formatApiSpend(reading.apiSpend, locale)
    if (formatted.tokens) {
      return isZh ? `${formatted.amount} tok 今日` : `${formatted.amount} tok today`
    }
    return isZh ? `${formatted.amount} 今日` : `${formatted.amount} today`
  }
  return '--'
}

/** The usage menu's roster and per-provider drill-ins; split out because the menu starts closed. */
export function StatusBarUsageMenuPanel({
  controller
}: {
  controller: StatusBarController
}): React.JSX.Element {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const rateLimits = useAppStore((s) => s.rateLimits) as OrchUsageState | undefined
  const orchProviders = Array.isArray(rateLimits?.orchProviders) ? rateLimits.orchProviders : []
  const panelId = React.useId()

  const {
    anyFetching,
    canSignInFromUsageRow,
    handleManageAccounts,
    handleOpenProviderAccounts,
    handleRefresh,
    handleRefreshProvider,
    handleUsageDetails,
    isProviderRefreshing,
    isRefreshing,
    ownerUsage,
    remoteOwner,
    rosterProviders,
    statusBarUsageMode,
    usageMachine,
    usagePercentageDisplay
  } = controller

  const actionsAvailable =
    remoteOwner === null ||
    remoteOwner.environmentId !== null ||
    remoteOwner.wslDistro !== undefined

  const renderProviderRow = (
    p: ProviderRateLimits,
    rowNode: React.ReactNode,
    renderRowWithAction: (action: React.ReactNode) => React.ReactNode
  ): React.ReactNode => {
    // Why: a placeholder has nothing to drill into; its row opens the host's accounts.
    if (isOwnerNotSetUpPlaceholder(p)) {
      return null
    }
    // Claude/Codex detail panels also expose account switching and runtime controls.
    if (p.provider === 'claude') {
      return (
        <ClaudeSwitcherMenu
          claude={p}
          ownerUsage={ownerUsage}
          asSubmenu
          triggerContent={rowNode}
          renderTriggerContent={renderRowWithAction}
        />
      )
    }
    if (p.provider === 'codex') {
      return (
        <CodexSwitcherMenu
          codex={p}
          ownerUsage={ownerUsage}
          asSubmenu
          triggerContent={rowNode}
          renderTriggerContent={renderRowWithAction}
        />
      )
    }
    if (p.provider === 'antigravity') {
      return (
        <AntigravitySwitcherMenu
          antigravity={p}
          ownerUsage={ownerUsage}
          asSubmenu
          triggerContent={rowNode}
        />
      )
    }
    return (
      <ProviderDetailsMenu
        provider={p}
        asSubmenu
        triggerContent={rowNode}
        ariaLabel={t(
          'auto.components.status.bar.UsageRosterPanel.openDetails',
          isZh ? '打开用量详情' : 'Open usage details'
        )}
      />
    )
  }

  const now = useResetCountdownClock(
    rosterProviders.flatMap((provider) => {
      const resets = getUsageWindowSections(provider).flatMap((section) =>
        section.window ? [section.window.resetsAt] : []
      )
      const retryAtMs = provider.status === 'error' ? provider.usageMetadata?.retryAtMs : undefined
      return typeof retryAtMs === 'number' && Number.isFinite(retryAtMs)
        ? [...resets, retryAtMs]
        : resets
    })
  )

  const refreshContext = React.useMemo(
    () =>
      actionsAvailable
        ? {
            onRefreshProvider: (provider: ProviderRateLimits['provider']) =>
              void handleRefreshProvider(provider),
            isProviderRefreshing
          }
        : null,
    [actionsAvailable, handleRefreshProvider, isProviderRefreshing]
  )

  if (!isOrchWebShell()) {
    return (
      <UsageRosterPanel
        // Why: a WSL distro's accounts are managed on this device, so its rows stay actionable.
        actionsAvailable={actionsAvailable}
        providers={rosterProviders}
        display={usagePercentageDisplay}
        machine={usageMachine}
        statusBarUsageMode={statusBarUsageMode}
        isRefreshing={isRefreshing || anyFetching}
        onRefresh={handleRefresh}
        isProviderRefreshing={isProviderRefreshing}
        onRefreshProvider={(provider) => void handleRefreshProvider(provider)}
        onOpenProvider={handleOpenProviderAccounts}
        onSignIn={handleOpenProviderAccounts}
        canSignIn={canSignInFromUsageRow}
        onManageAccounts={handleManageAccounts}
        onUsageDetails={handleUsageDetails}
        renderRow={renderProviderRow}
      />
    )
  }

  const sorted = sortUsageRosterProviders(
    rosterProviders.map((provider) => usageAfterReset(provider, now))
  )
  const showMachineSwitcher =
    usageMachine !== undefined &&
    (usageMachine.hasOtherMachines || usageMachine.pickedHostId !== null)

  return (
    <div className="@container w-full text-xs" data-orch-usage-menu-panel="true">
      <div className="flex items-center justify-between gap-2 px-3.5 pb-2 pt-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground">
          <span className="shrink-0 text-[13px] font-semibold text-foreground">
            {t('auto.components.status.bar.UsageRosterPanel.title', isZh ? '用量' : 'Usage')}
          </span>
          {showMachineSwitcher && usageMachine ? (
            <UsageMachineSwitcher machine={usageMachine} />
          ) : (
            <span className="truncate text-[11px]">
              ·{' '}
              {t(
                'auto.components.status.bar.UsageRosterPanel.allAgents',
                isZh ? '全部智能体' : 'all agents'
              )}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <UsageHeaderRefreshButton
            disabled={!actionsAvailable}
            isRefreshing={isRefreshing || anyFetching}
            onRefresh={handleRefresh}
          />
          <UsageOptionsMenu />
        </div>
      </div>
      <div className="border-t border-border/70" />
      {sorted.map((p) => {
        const reading = rosterProviders.find(({ provider }) => provider === p.provider) ?? p
        const hasAnyWindow = hasUsageData(p)
        const state = getUsageRosterRowState(p, hasAnyWindow, t, statusBarUsageMode)
        const showSignInAction =
          actionsAvailable && state.kind === 'sign-in' && canSignInFromUsageRow(p.provider)
        const noteId = state.note ? `${panelId}-note-${p.provider}` : undefined
        const providerRefreshing = isProviderRefreshing(p.provider)
        const showRowRefresh =
          actionsAvailable && !showSignInAction && needsUsageRefresh(reading, now)
        const buildRow = (action?: React.ReactNode): React.ReactNode => (
          <UsageRow
            noteId={noteId}
            p={p}
            display={usagePercentageDisplay}
            state={state}
            showSignInAction={showSignInAction}
            now={now}
            mode={statusBarUsageMode}
            onRefresh={showRowRefresh ? () => void handleRefreshProvider(p.provider) : undefined}
            isRefreshing={providerRefreshing}
            action={action}
          />
        )
        const rowNode = buildRow()
        if (showSignInAction) {
          return (
            <DropdownMenuItem
              key={p.provider}
              onSelect={() => handleOpenProviderAccounts(p.provider)}
              className="w-full cursor-pointer rounded-none px-3.5 py-2.5"
            >
              {rowNode}
            </DropdownMenuItem>
          )
        }
        const custom = actionsAvailable ? renderProviderRow(reading, rowNode, buildRow) : null
        if (custom) {
          return (
            <UsageProviderRefreshContext.Provider key={p.provider} value={refreshContext}>
              {custom}
            </UsageProviderRefreshContext.Provider>
          )
        }
        return (
          <DropdownMenuItem
            key={p.provider}
            aria-describedby={noteId}
            disabled={!actionsAvailable}
            onSelect={() => handleOpenProviderAccounts(p.provider)}
            className="w-full cursor-pointer rounded-none px-3.5 py-2.5"
          >
            {rowNode}
          </DropdownMenuItem>
        )
      })}
      {orchProviders.length > 0 ? (
        <>
          <div className="border-t border-border/70" />
          <div
            data-orch-local-cli-usage-summary="true"
            className="space-y-1.5 px-3.5 py-2.5"
          >
            <div className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
              {t('orch.usage.localClis', isZh ? '本地 CLI 摘要' : 'Local CLI Harnesses')}
            </div>
            <div className="grid grid-cols-1 gap-1">
              {orchProviders.map((item) => {
                const metric = formatHarnessMetric(item, intlLocale, isZh)
                const statusLabel = item.loggedIn
                  ? t('orch.usage.signedIn', isZh ? '已登录' : 'Ready')
                  : t('orch.usage.notSignedIn', isZh ? '未登录' : 'Not signed in')
                return (
                  <div
                    key={item.backend}
                    data-orch-cli-summary-row={item.backend}
                    className="flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={
                          item.loggedIn
                            ? 'size-1.5 shrink-0 rounded-full bg-emerald-500'
                            : 'size-1.5 shrink-0 rounded-full bg-muted-foreground/40'
                        }
                        aria-hidden
                      />
                      <span className="truncate font-medium text-foreground">
                        {harnessDisplayName(item)}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {statusLabel}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {metric}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </>
      ) : null}
      <div className="border-t border-border/70" />
      <DropdownMenuItem
        disabled={!actionsAvailable}
        onSelect={handleManageAccounts}
        className="w-full cursor-pointer justify-between rounded-none px-3.5 py-2.5 text-[13px] text-foreground"
      >
        {t(
          'auto.components.status.bar.StatusBar.75ded02687',
          isZh ? '管理账户…' : 'Manage Accounts…'
        )}
        <ChevronRight size={14} className="text-muted-foreground" />
      </DropdownMenuItem>
      <DropdownMenuLateItemsFocus />
    </div>
  )
}
