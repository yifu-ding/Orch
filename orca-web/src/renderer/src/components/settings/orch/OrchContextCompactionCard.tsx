import React, { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsRow } from '../form-controls/SettingsFormControls'
import {
  refreshOrchProjectState,
  useOrchHubStore
} from '@/web/orch-bridge/orch-hub-store'
import { sendOrchCommand } from '@/web/orch-bridge/orch-url'
import { useTranslate } from '@/i18n/use-translate'

const DEFAULT_THRESHOLD_PCT = 30
const DEFAULT_IDLE_MINUTES = 30

export function OrchContextCompactionCard(): React.JSX.Element {
  const t = useTranslate()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const snapshot = (
    activeProjectId ? stateSnapshotsByProject[activeProjectId] : undefined
  ) as
    | {
        run?: { auto_compact_threshold_pct?: number; idle_compact_after?: number }
        settings?: { auto_compact_threshold_pct?: number; idle_compact_after?: number }
      }
    | undefined

  const serverThreshold =
    snapshot?.settings?.auto_compact_threshold_pct ??
    snapshot?.run?.auto_compact_threshold_pct ??
    DEFAULT_THRESHOLD_PCT
  const serverIdleSeconds =
    snapshot?.settings?.idle_compact_after ??
    snapshot?.run?.idle_compact_after ??
    DEFAULT_IDLE_MINUTES * 60
  const serverIdleMinutes = Math.max(0, Math.round(serverIdleSeconds / 60))

  const [thresholdPct, setThresholdPct] = useState<string>(String(serverThreshold))
  const [idleMinutes, setIdleMinutes] = useState<string>(String(serverIdleMinutes))
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  useEffect(() => {
    setThresholdPct(String(serverThreshold))
    setIdleMinutes(String(serverIdleMinutes))
  }, [activeProjectId, serverThreshold, serverIdleMinutes])

  const parsedThreshold = Number(thresholdPct)
  const parsedIdleMinutes = Number(idleMinutes)
  const valid =
    !!activeProjectId && thresholdPct.trim() !== '' && idleMinutes.trim() !== '' &&
    Number.isFinite(parsedThreshold) &&
    parsedThreshold >= 0 &&
    parsedThreshold <= 100 &&
    Number.isFinite(parsedIdleMinutes) &&
    parsedIdleMinutes >= 0 && parsedIdleMinutes <= 1440

  const dirty =
    parsedThreshold !== serverThreshold || parsedIdleMinutes !== serverIdleMinutes

  const handleSave = async (): Promise<void> => {
    if (!valid || saving) return
    setSaving(true)
    setFeedback(null)
    try {
      const idleSeconds = Math.round(parsedIdleMinutes * 60)
      await sendOrchCommand(
        'ConfigureRun',
        {
          auto_compact_threshold_pct: parsedThreshold,
          idle_compact_after: idleSeconds
        },
        activeProjectId || undefined
      )
      if (activeProjectId) {
        await refreshOrchProjectState(activeProjectId).catch(() => {})
      }
      setFeedback({
        tone: 'ok',
        text: t('orch.settings.compaction.saved', 'Context and compaction settings saved.')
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
      title={t('orch.settings.compaction.title', 'Orch Context & Compaction')}
      description={t(
        'orch.settings.compaction.description',
        'Control when idle agents automatically compact context and release subprocess memory.'
      )}
    >
      <SettingsRow
        label={t(
          'orch.settings.compaction.thresholdLabel',
          'Auto-compact context threshold (%)'
        )}
        description={t(
          'orch.settings.compaction.thresholdDescription',
          'Compact idle agent sessions once reported context window usage exceeds this percentage (0–100%).'
        )}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label={t(
                'orch.settings.compaction.thresholdLabel',
                'Auto-compact context threshold (%)'
              )}
              type="number"
              min={0}
              max={100}
              step={5}
              value={thresholdPct}
              onChange={(event) => {
                setThresholdPct(event.target.value)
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
        label={t('orch.settings.compaction.idleLabel', 'Idle auto-compact timeout (minutes)')}
        description={t(
          'orch.settings.compaction.idleDescription',
          'Continuous idle duration before Orch compacts or saves and releases an agent session.'
        )}
        control={
          <div className="flex items-center gap-2">
            <Input
              aria-label={t(
                'orch.settings.compaction.idleLabel',
                'Idle auto-compact timeout (minutes)'
              )}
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
      <div className="flex items-center justify-between gap-3 py-2.5">
        <div role="status" className="min-w-0 text-xs">
          {feedback ? (
            <span
              className={
                feedback.tone === 'error' ? 'text-destructive' : 'text-muted-foreground'
              }
            >
              {feedback.tone === 'ok' ? t('orch.settings.compaction.saved', 'Context and compaction settings saved.') : feedback.text}
            </span>
          ) : (
            <span className="text-muted-foreground">
              {t(
                'orch.settings.compaction.currentSummary',
                'Active policy: compact after {{minutes}} min idle when context > {{pct}}%.',
                { minutes: serverIdleMinutes, pct: serverThreshold }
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
