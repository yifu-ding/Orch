import React, { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsRow, SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import {
  refreshOrchProjectState,
  useOrchHubStore
} from '@/web/orch-bridge/orch-hub-store'
import { sendOrchCommand } from '@/web/orch-bridge/orch-url'
import { useTranslate } from '@/i18n/use-translate'
import type { AgentPermissionChoice } from '../../../../../shared/agent-launch/permissions/tui-agent-permission-choice'
import type { AgentChatPermissionMode } from '../../../../../shared/agent-launch/permissions/agent-chat-permission-mode'

const DEFAULT_CONTEXT_COMPACT_PCT = 85
const DEFAULT_IDLE_THRESHOLD_PCT = 30
const DEFAULT_IDLE_COMPACT_MINUTES = 30
const DEFAULT_STOP_IDLE_MINUTES = 0

type OrchCompactionSnapshot = {
  run?: {
    context_compact_threshold_pct?: number
    auto_compact_threshold_pct?: number
    idle_compact_after?: number
    stop_idle_after?: number
    default_permission_mode?: string
    resume_on_usage_reset?: boolean
  }
  settings?: {
    context_compact_threshold_pct?: number
    auto_compact_threshold_pct?: number
    idle_compact_after?: number
    stop_idle_after?: number
    default_permission_mode?: string
    resume_on_usage_reset?: boolean
  }
}

export type OrchDefaultPermissionMode = 'default' | 'fullAuto' | 'bypassPermissions'

export function normalizeOrchPermissionMode(
  raw: string | undefined | null
): OrchDefaultPermissionMode | undefined {
  const clean = (raw ?? '').trim().toLowerCase()
  if (!clean) return undefined
  if (clean === 'ask' || clean === 'default') return 'default'
  if (clean === 'auto' || clean === 'fullauto' || clean === 'full_auto' || clean === 'acceptedits') {
    return 'fullAuto'
  }
  if (
    clean === 'yolo' ||
    clean === 'full-access' ||
    clean === 'full_access' ||
    clean === 'bypasspermissions' ||
    clean === 'bypass_permissions'
  ) {
    return 'bypassPermissions'
  }
  return undefined
}

export function mapOrchPermissionModeToOrcaChoice(
  raw: string | undefined | null
): AgentPermissionChoice | undefined {
  const mode = normalizeOrchPermissionMode(raw)
  if (mode === 'default') return 'ask'
  if (mode === 'fullAuto') return 'auto'
  if (mode === 'bypassPermissions') return 'full-access'
  return undefined
}

export function mapOrcaChoiceToOrchPermissionMode(
  choice: AgentPermissionChoice | AgentChatPermissionMode | string | undefined | null
): OrchDefaultPermissionMode | undefined {
  return normalizeOrchPermissionMode(choice)
}

export function mapOrchPermissionModeToChatMode(
  raw: string | undefined | null
): AgentChatPermissionMode | undefined {
  const mode = normalizeOrchPermissionMode(raw)
  if (mode === 'default') return 'ask'
  if (mode === 'fullAuto') return 'auto'
  if (mode === 'bypassPermissions') return 'full-access'
  return undefined
}

export function OrchResumeOnUsageResetRow(): React.JSX.Element {
  const t = useTranslate()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const snapshot = (
    activeProjectId ? stateSnapshotsByProject[activeProjectId] : undefined
  ) as OrchCompactionSnapshot | undefined

  const serverEnabled =
    typeof snapshot?.settings?.resume_on_usage_reset === 'boolean'
      ? snapshot.settings.resume_on_usage_reset
      : typeof snapshot?.run?.resume_on_usage_reset === 'boolean'
        ? snapshot.run.resume_on_usage_reset
        : true

  const [enabled, setEnabled] = useState(serverEnabled)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setEnabled(serverEnabled)
  }, [activeProjectId, serverEnabled])

  const handleToggle = async (): Promise<void> => {
    if (saving) return
    const next = !enabled
    setEnabled(next)
    setSaving(true)
    try {
      await sendOrchCommand(
        'ConfigureRun',
        { resume_on_usage_reset: next },
        activeProjectId || undefined
      )
      if (activeProjectId) {
        await refreshOrchProjectState(activeProjectId).catch(() => {})
      }
    } catch {
      setEnabled(!next)
    } finally {
      setSaving(false)
    }
  }

  const label = t(
    'orch.settings.resumeOnUsageReset.label',
    'Resume chats when usage limits reset'
  )

  return (
    <div data-testid="orch-resume-on-usage-reset-row">
      <SettingsSwitchRow
        label={label}
        description={t(
          'orch.settings.resumeOnUsageReset.description',
          'Automatically fail over to configured Backup models or resume turns when provider usage/rate limits reset.'
        )}
        checked={enabled}
        disabled={saving}
        ariaLabel={label}
        onChange={() => void handleToggle()}
      />
    </div>
  )
}

export function OrchContextCompactionCard({
  cacheTimer
}: {
  /** Optional embedded Prompt Cache Timer controls rendered inside this unified group. */
  cacheTimer?: React.ReactNode
} = {}): React.JSX.Element {
  const t = useTranslate()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const snapshot = (
    activeProjectId ? stateSnapshotsByProject[activeProjectId] : undefined
  ) as OrchCompactionSnapshot | undefined

  const serverContextPct =
    snapshot?.settings?.context_compact_threshold_pct ??
    snapshot?.run?.context_compact_threshold_pct ??
    DEFAULT_CONTEXT_COMPACT_PCT
  const serverIdleThresholdPct =
    snapshot?.settings?.auto_compact_threshold_pct ??
    snapshot?.run?.auto_compact_threshold_pct ??
    DEFAULT_IDLE_THRESHOLD_PCT
  const serverIdleSeconds =
    snapshot?.settings?.idle_compact_after ??
    snapshot?.run?.idle_compact_after ??
    DEFAULT_IDLE_COMPACT_MINUTES * 60
  const serverIdleMinutes = Math.max(0, Math.round(serverIdleSeconds / 60))
  const serverStopIdleSeconds =
    snapshot?.settings?.stop_idle_after ??
    snapshot?.run?.stop_idle_after ??
    DEFAULT_STOP_IDLE_MINUTES * 60
  const serverStopIdleMinutes = Math.max(0, Math.round(serverStopIdleSeconds / 60))

  const [contextPct, setContextPct] = useState<string>(String(serverContextPct))
  const [idleThresholdPct, setIdleThresholdPct] = useState<string>(String(serverIdleThresholdPct))
  const [idleMinutes, setIdleMinutes] = useState<string>(String(serverIdleMinutes))
  const [stopIdleMinutes, setStopIdleMinutes] = useState<string>(String(serverStopIdleMinutes))
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  useEffect(() => {
    setContextPct(String(serverContextPct))
    setIdleThresholdPct(String(serverIdleThresholdPct))
    setIdleMinutes(String(serverIdleMinutes))
    setStopIdleMinutes(String(serverStopIdleMinutes))
  }, [
    activeProjectId,
    serverContextPct,
    serverIdleThresholdPct,
    serverIdleMinutes,
    serverStopIdleMinutes
  ])

  const parsedContextPct = Number(contextPct)
  const parsedIdleThresholdPct = Number(idleThresholdPct)
  const parsedIdleMinutes = Number(idleMinutes)
  const parsedStopIdleMinutes = Number(stopIdleMinutes)

  const valid =
    !!activeProjectId &&
    contextPct.trim() !== '' &&
    idleThresholdPct.trim() !== '' &&
    idleMinutes.trim() !== '' &&
    stopIdleMinutes.trim() !== '' &&
    Number.isFinite(parsedContextPct) &&
    parsedContextPct >= 0 &&
    parsedContextPct <= 100 &&
    Number.isFinite(parsedIdleThresholdPct) &&
    parsedIdleThresholdPct >= 0 &&
    parsedIdleThresholdPct <= 100 &&
    Number.isFinite(parsedIdleMinutes) &&
    parsedIdleMinutes >= 0 &&
    parsedIdleMinutes <= 1440 &&
    Number.isFinite(parsedStopIdleMinutes) &&
    parsedStopIdleMinutes >= 0 &&
    parsedStopIdleMinutes <= 1440

  const stopBeforeCompact =
    valid &&
    parsedIdleMinutes > 0 &&
    parsedStopIdleMinutes > 0 &&
    parsedStopIdleMinutes < parsedIdleMinutes

  const dirty =
    parsedContextPct !== serverContextPct ||
    parsedIdleThresholdPct !== serverIdleThresholdPct ||
    parsedIdleMinutes !== serverIdleMinutes ||
    parsedStopIdleMinutes !== serverStopIdleMinutes

  const handleSave = async (): Promise<void> => {
    if (!valid || saving) return
    setSaving(true)
    setFeedback(null)
    try {
      const effectiveStopMinutes = stopBeforeCompact ? parsedIdleMinutes : parsedStopIdleMinutes
      if (stopBeforeCompact) {
        setStopIdleMinutes(String(effectiveStopMinutes))
      }
      await sendOrchCommand(
        'ConfigureRun',
        {
          context_compact_threshold_pct: Math.round(parsedContextPct),
          idle_compact_after: Math.round(parsedIdleMinutes * 60),
          auto_compact_threshold_pct: Math.round(parsedIdleThresholdPct),
          stop_idle_after: Math.round(effectiveStopMinutes * 60)
        },
        activeProjectId || undefined
      )
      if (activeProjectId) {
        await refreshOrchProjectState(activeProjectId).catch(() => {})
      }
      setFeedback({
        tone: 'ok',
        text: t(
          'orch.settings.compaction.saved',
          'Context and idle lifecycle settings saved.'
        )
      })
    } catch (error) {
      setFeedback({
        tone: 'error',
        text:
          error instanceof Error
            ? error.message
            : t('orch.settings.compaction.saveFailed', 'Could not save context settings.')
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup
      id="orch-context-compaction"
      title={t(
        'orch.settings.compaction.unifiedTitle',
        'Context, Prompt Cache & Idle Lifecycle'
      )}
      description={t(
        'orch.settings.compaction.unifiedDescription',
        'Manage active turn context compaction, provider prompt-cache TTL countdowns, idle token-saving compaction, and idle process cleanup.'
      )}
    >
      <SettingsRow
        label={t(
          'orch.settings.compaction.contextThresholdLabel',
          'Context-Threshold Auto-Compact (%)'
        )}
        description={t(
          'orch.settings.compaction.contextThresholdDescription',
          'Automatically compacts an active session at turn end when context window usage reaches this % (0 = off; also configurable in the Chat Context Usage popover).'
        )}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label={t(
                'orch.settings.compaction.contextThresholdLabel',
                'Context-Threshold Auto-Compact (%)'
              )}
              data-testid="orch-context-compact-threshold-input"
              type="number"
              min={0}
              max={100}
              step={5}
              value={contextPct}
              onChange={(event) => {
                setContextPct(event.target.value)
                setFeedback(null)
              }}
              className="w-20 text-right tabular-nums"
              density="compact"
            />
            <span className="text-xs text-muted-foreground">%</span>
          </div>
        }
      />

      {cacheTimer ? (
        <div
          data-testid="orch-embedded-cache-timer"
          data-settings-row=""
          className="py-1 [&_[data-settings-group]]:space-y-1 [&_[data-settings-group-heading]]:text-[13px] [&_[data-settings-group-heading]]:font-medium [&_[data-settings-group-card]]:rounded-none [&_[data-settings-group-card]]:border-0 [&_[data-settings-group-card]]:bg-transparent [&_[data-settings-group-card]]:px-0 [&_[data-settings-group-card]]:shadow-none [&_[data-settings-group]>div:first-child]:pt-2.5"
        >
          {cacheTimer}
        </div>
      ) : null}

      <SettingsRow
        label={t(
          'orch.settings.compaction.idleCompactLabel',
          'Idle Token-Saving Auto-Compact (minutes)'
        )}
        description={t(
          'orch.settings.compaction.idleCompactDescription',
          'Orch token-saving compaction: after an agent sits idle for N minutes (once prompt cache expires) and context exceeds the minimum % below, compact the session before its next wakeup (0 = off).'
        )}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label={t(
                'orch.settings.compaction.idleCompactLabel',
                'Idle Token-Saving Auto-Compact (minutes)'
              )}
              data-testid="orch-idle-compact-minutes-input"
              type="number"
              min={0}
              max={1440}
              step={5}
              value={idleMinutes}
              onChange={(event) => {
                setIdleMinutes(event.target.value)
                setFeedback(null)
              }}
              className="w-20 text-right tabular-nums"
              density="compact"
            />
            <span className="text-xs text-muted-foreground">{t('orch.terms.minutes', 'min')}</span>
          </div>
        }
      />

      <SettingsRow
        label={t(
          'orch.settings.compaction.idleThresholdLabel',
          'Minimum context to idle-compact (%)'
        )}
        description={t(
          'orch.settings.compaction.idleThresholdDescription',
          'Only run idle token-saving compaction when reported context window usage exceeds this percentage (0–100%).'
        )}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label={t(
                'orch.settings.compaction.idleThresholdLabel',
                'Minimum context to idle-compact (%)'
              )}
              data-testid="orch-idle-compact-threshold-input"
              type="number"
              min={0}
              max={100}
              step={5}
              value={idleThresholdPct}
              onChange={(event) => {
                setIdleThresholdPct(event.target.value)
                setFeedback(null)
              }}
              className="w-20 text-right tabular-nums"
              density="compact"
            />
            <span className="text-xs text-muted-foreground">%</span>
          </div>
        }
      />

      <SettingsRow
        label={t(
          'orch.settings.compaction.stopIdleLabel',
          'Stop Idle Agent Processes After (minutes)'
        )}
        description={t(
          'orch.settings.compaction.stopIdleDescription',
          'Cleanly stop idle CLI subprocesses after K minutes of inactivity to free RAM (session ID is preserved and resumes automatically on the next message; 0 = never). Runs after Idle Auto-Compact (>= idle compact minutes).'
        )}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label={t(
                'orch.settings.compaction.stopIdleLabel',
                'Stop Idle Agent Processes After (minutes)'
              )}
              data-testid="orch-stop-idle-minutes-input"
              type="number"
              min={0}
              max={1440}
              step={5}
              value={stopIdleMinutes}
              onChange={(event) => {
                setStopIdleMinutes(event.target.value)
                setFeedback(null)
              }}
              className="w-20 text-right tabular-nums"
              density="compact"
            />
            <span className="text-xs text-muted-foreground">{t('orch.terms.minutes', 'min')}</span>
          </div>
        }
      />

      {stopBeforeCompact ? (
        <p
          role="note"
          data-testid="orch-idle-stop-ordering-note"
          className="rounded-md border border-status-warning-border/80 bg-status-warning-background/60 px-2.5 py-1.5 text-xs text-status-warning-text"
        >
          {t(
            'orch.settings.compaction.stopIdleOrderingNote',
            'Idle Stop ({{stop}} min) must be >= Idle Auto-Compact ({{compact}} min). On save, Idle Stop will be adjusted to {{compact}} min so compaction runs first.',
            { stop: parsedStopIdleMinutes, compact: parsedIdleMinutes }
          )}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-3 py-2.5">
        <div role="status" className="min-w-0 text-xs">
          {feedback ? (
            <span
              className={
                feedback.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'
              }
            >
              {feedback.text}
            </span>
          ) : (
            <span className="text-muted-foreground">
              {t(
                'orch.settings.compaction.unifiedSummary',
                'Active: compact >= {{contextPct}}% at turn end; idle compact after {{idleMin}} min (> {{idlePct}}%); stop idle after {{stopMin}} min.',
                {
                  contextPct: serverContextPct,
                  idleMin: serverIdleMinutes,
                  idlePct: serverIdleThresholdPct,
                  stopMin: serverStopIdleMinutes
                }
              )}
            </span>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          disabled={!valid || saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving
            ? t('common.saving', 'Saving…')
            : t('orch.settings.compaction.save', 'Save policy')}
        </Button>
      </div>
    </SettingsGroup>
  )
}
