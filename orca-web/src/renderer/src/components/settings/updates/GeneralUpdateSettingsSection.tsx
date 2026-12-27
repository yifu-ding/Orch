import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useAppStore } from '../../../store/index'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { appStoreActions } from '@/store/actions'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import { GeneralRemoteServerUpdates } from './GeneralRemoteServerUpdates'
import { ReleaseChannelSection } from './ReleaseChannelSection'
import { UpdateDelaySetting } from './UpdateDelaySetting'
import { AutomaticUpdatesSetting } from './AutomaticUpdatesSetting'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { useNow } from '@/lib/window-activity/use-now'
import {
  getOrcaCloudTeamCapabilities,
  teamDisablesUpdatesFor
} from '../../../../../shared/orca-profiles/orca-cloud-team-policy'
import { resolveAutomaticUpdateMode } from '../../../../../shared/updater/automatic-update-mode'
import { getBuiltInAppIconUrl } from '../appearance/app-icon-urls'
import { UpdateStatusRow } from './UpdateStatusRow'
import { getUpdateStatusRowModel } from './update-status-row-model'
import { matchesSettingsSearch } from '../search/settings-search'
import { getGeneralUpdatesTitleSearchEntries } from '../general/general-search'
import { getCheckForUpdatesSearchEntry } from './updates-search'
import { Button } from '@/components/ui/button'
import { Loader2, RefreshCw, RotateCw } from 'lucide-react'
import {
  getLastOrchUpdateCheck,
  setOrchAutoUpdatePreference
} from '@/web/preload-api/app/web-updater-api'
import {
  refreshOrchProjectState,
  useOrchHubStore
} from '@/web/orch-bridge/orch-hub-store'

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

function OrchMainBranchUpdatesSection({
  showAllRows
}: {
  showAllRows: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const updateStatus = useAppStoreKey('updateStatus')
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const activeSnapshot = activeProjectId
    ? (stateSnapshotsByProject[activeProjectId] as
        | {
            settings?: { auto_update?: boolean }
            update?: {
              version?: string
              commit?: string
              status?: { state?: string; message?: string; at?: string }
            }
          }
        | undefined)
    : undefined
  const stateUpdate = activeSnapshot?.update
  const [checking, setChecking] = useState(false)
  const [applying, setApplying] = useState(false)
  const [savingAutoUpdate, setSavingAutoUpdate] = useState(false)
  const [autoUpdateFeedback, setAutoUpdateFeedback] = useState<string | null>(null)
  const [localAutoUpdate, setLocalAutoUpdate] = useState<boolean | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [checkInfo, setCheckInfo] = useState(() => getLastOrchUpdateCheck())
  const didAutoCheckRef = useRef(false)

  useEffect(() => {
    if (didAutoCheckRef.current || checkInfo !== null) {
      return
    }
    const updaterCheck = window.api?.updater?.check
    if (typeof updaterCheck !== 'function') {
      return
    }
    didAutoCheckRef.current = true
    let cancelled = false
    setChecking(true)
    void updaterCheck()
      .then(() => {
        if (!cancelled) {
          setCheckInfo(getLastOrchUpdateCheck())
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCheckInfo(getLastOrchUpdateCheck())
        }
      })
      .finally(() => {
        if (!cancelled) {
          setChecking(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [checkInfo])

  const version = checkInfo?.version || stateUpdate?.version || 'v2'
  const commit = checkInfo?.current || stateUpdate?.commit || ''
  const branch = checkInfo?.branch || 'main'
  const autoUpdateEnabled =
    localAutoUpdate ?? activeSnapshot?.settings?.auto_update ?? checkInfo?.auto_update ?? false
  const canApply =
    Boolean(checkInfo?.update) ||
    updateStatus.state === 'available' ||
    (updateStatus.state === 'downloaded' && !updateStatus.installing)

  const handleToggleAutoUpdate = async (): Promise<void> => {
    if (savingAutoUpdate) return
    const next = !autoUpdateEnabled
    setSavingAutoUpdate(true)
    setLocalAutoUpdate(next)
    setLocalError(null)
    setAutoUpdateFeedback(null)
    try {
      const updated = await setOrchAutoUpdatePreference(next, activeProjectId || undefined)
      if (updated) {
        setCheckInfo(updated)
      }
      if (activeProjectId) {
        void refreshOrchProjectState(activeProjectId).catch(() => {})
      }
      setAutoUpdateFeedback(
        next
          ? branch !== 'main'
            ? t(
                'orch.updater.autoUpdateEnabledDev',
                isZh
                  ? `已开启自动更新（当前分支 ${branch} 为开发分支，将保持安全暂停，仅在干净的 main 分支自动拉取）。`
                  : `Auto-update enabled (safely paused on development branch ${branch}; applies only on a clean main checkout).`
              )
            : t(
                'orch.updater.autoUpdateEnabled',
                isZh
                  ? '已开启自动更新：将在空闲或暂停的安全时机检查 origin/main 并自动重启恢复。'
                  : 'Auto-update enabled: Orch will check origin/main at safe idle/paused points and restart with --resume.'
              )
          : t(
              'orch.updater.autoUpdateDisabled',
              isZh ? '已关闭自动更新。' : 'Auto-update disabled.'
            )
      )
    } catch (error) {
      setLocalAutoUpdate(!next)
      setLocalError(
        readIpcErrorDetail(error) ??
          t('orch.updater.autoUpdateError', isZh ? '保存自动更新设置失败。' : 'Could not update auto-update preference.')
      )
    } finally {
      setSavingAutoUpdate(false)
    }
  }

  const handleCheck = async (): Promise<void> => {
    setChecking(true)
    setLocalError(null)
    try {
      await window.api.updater.check()
      setCheckInfo(getLastOrchUpdateCheck())
    } catch (error) {
      setLocalError(readIpcErrorDetail(error) ?? t('orch.updater.checkError', 'Could not check for updates.'))
    } finally {
      setChecking(false)
    }
  }

  const handlePullAndRestart = async (): Promise<void> => {
    if (
      applying ||
      (typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm(
          t(
            'orch.updater.confirm',
            'Restart Orch to apply the update? Active connections will be interrupted.'
          )
        ))
    ) {
      return
    }
    setApplying(true)
    setLocalError(null)
    try {
      const res = await window.api.updater.quitAndInstall()
      if (!res?.accepted) {
        setLocalError(t('orch.updater.rejected', 'Update request was not accepted.'))
      }
    } catch (error) {
      setLocalError(readIpcErrorDetail(error) ?? t('orch.updater.startError', 'Failed to start Orch main-branch update.'))
    } finally {
      setApplying(false)
    }
  }

  let statusLine = t('orch.updater.idle', 'Checks origin/main for fast-forward updates.')
  if (checking || updateStatus.state === 'checking') {
    statusLine = t('orch.updater.checking', 'Checking origin/main…')
  } else if (applying || (updateStatus.state === 'downloaded' && updateStatus.installing)) {
    statusLine = t('orch.updater.restarting', 'Pulling origin/main and restarting Orch gracefully…')
  } else if (localError) {
    statusLine = localError
  } else if (updateStatus.state === 'error') {
    statusLine = updateStatus.message || t('orch.updater.error', 'Update check failed.')
  } else if (checkInfo?.branch && checkInfo.branch !== 'main') {
    statusLine = t(
      'orch.updater.nonMain',
      'On branch {{branch}} ({{current}}). Main-branch auto-pull applies only on clean main.',
      { branch: checkInfo.branch, current: checkInfo.current ?? commit }
    )
  } else if (checkInfo?.checked === false && checkInfo.reason) {
    statusLine = checkInfo.reason
  } else if (checkInfo?.update) {
    statusLine = t(
      'orch.updater.available',
      '{{behind}} new commit(s) on origin/main ({{latest}}). Ready to pull & restart.',
      { behind: checkInfo.behind ?? 1, latest: checkInfo.latest ?? 'origin/main' }
    )
  } else if (checkInfo?.checked) {
    statusLine = checkInfo.dirty
      ? t('orch.updater.dirty', 'Checkout has uncommitted changes; pull manually.')
      : t('orch.updater.upToDate', 'Up to date with origin/main ({{current}}).', {
          current: checkInfo.current ?? commit
        })
  } else if (stateUpdate?.status?.message) {
    statusLine = `${stateUpdate.status.state ?? 'update'}: ${stateUpdate.status.message}`
  }

  const autoUpdateTitle = t(
    'orch.updater.autoUpdateTitle',
    isZh ? '从 origin/main 自动更新 Orch' : 'Auto-update Orch from origin/main'
  )
  const autoUpdateDescription = t(
    'orch.updater.autoUpdateDescription',
    isZh
      ? '在干净的 main 分支空闲或暂停时自动检查 origin/main 并快进重启（--resume）；在 v2-dev 等开发分支上自动拉取保持安全暂停。'
      : 'When enabled on a clean main checkout, checks origin/main at safe idle/paused points and fast-forwards with --resume. Safely paused on development branches such as v2-dev.'
  )

  return (
    <SettingsGroup
      key="updates"
      title={t('settings.general.about.title', 'Updates')}
      description={t(
        'orch.updater.description',
        'Pull fast-forward commits from origin/main and restart Orch with --resume.'
      )}
    >
      <SearchableSetting
        title={t('orch.updater.checkTitle', 'Orch main-branch updates')}
        description={t(
          'orch.updater.checkDescription',
          'Check origin/main and gracefully restart the Orch backend.'
        )}
        keywords={[
          ...(getCheckForUpdatesSearchEntry().keywords ?? []),
          'main',
          'git',
          'pull',
          'orch',
          'auto-update',
          'automatic'
        ]}
        forceVisible={showAllRows}
      >
        <div
          className="flex flex-wrap items-center justify-between gap-3 py-2"
          data-orch-updater-project={activeProjectId || ''}
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              <span>Orch {version}</span>
              {commit ? (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {branch}@{commit}
                </span>
              ) : null}
            </div>
            <p
              role="status"
              className={
                localError || updateStatus.state === 'error'
                  ? 'text-xs text-destructive'
                  : 'text-xs text-muted-foreground'
              }
            >
              {statusLine}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={checking || applying}
              onClick={() => void handleCheck()}
            >
              {checking ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 size-3.5" />
              )}
              {t('orch.updater.checkButton', 'Check origin/main')}
            </Button>
            {canApply ? (
              <Button
                type="button"
                size="sm"
                disabled={checking || applying}
                onClick={() => void handlePullAndRestart()}
              >
                {applying ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <RotateCw className="mr-1.5 size-3.5" />
                )}
                {t('orch.updater.pullRestartButton', 'Pull & Restart')}
              </Button>
            ) : null}
          </div>
        </div>
      </SearchableSetting>

      <SearchableSetting
        title={autoUpdateTitle}
        description={autoUpdateDescription}
        keywords={['auto-update', 'automatic updates', 'origin/main', 'resume', 'orch', '自动更新']}
        forceVisible={showAllRows}
      >
        <div className="space-y-1.5">
          <SettingsSwitchRow
            label={autoUpdateTitle}
            description={autoUpdateDescription}
            checked={autoUpdateEnabled}
            disabled={savingAutoUpdate}
            onChange={() => void handleToggleAutoUpdate()}
            ariaLabel={autoUpdateTitle}
          />
          {autoUpdateFeedback ? (
            <p
              role="status"
              data-testid="orch-auto-update-feedback"
              className="text-xs text-muted-foreground"
            >
              {autoUpdateFeedback}
            </p>
          ) : null}
        </div>
      </SearchableSetting>
    </SettingsGroup>
  )
}

export function GeneralUpdateSettingsSection({
  headerAction
}: { headerAction?: React.ReactNode } = {}): React.JSX.Element {
  const t = useTranslate()
  const updateStatus = useAppStoreKey('updateStatus')
  // Why: searching the card's name (or its old About name) means the whole card, not rows that also match.
  const searchQuery = useAppStoreKey('settingsSearchQuery')
  const showAllRows = matchesSettingsSearch(searchQuery, getGeneralUpdatesTitleSearchEntries())
  if (isOrchWebMode()) {
    return <OrchMainBranchUpdatesSection showAllRows={showAllRows} />
  }
  // Older hosts omit error versions; retain the target for accurate failure copy. Derived state,
  // not a ref, so the render stays pure.
  const [retainedVersion, setRetainedVersion] = useState<string | null>(null)
  const nextRetainedVersion =
    'version' in updateStatus && updateStatus.version
      ? updateStatus.version
      : updateStatus.state === 'checking' ||
          updateStatus.state === 'idle' ||
          updateStatus.state === 'not-available'
        ? // Clear old targets on clean/new cycles so later check failures cannot look like stale download failures.
          null
        : retainedVersion
  if (nextRetainedVersion !== retainedVersion) {
    setRetainedVersion(nextRetainedVersion)
  }

  const [appVersion, setAppVersion] = useState<string | null>(null)
  const installTarget = useAppStoreKey('retainedUpdateTarget')
  const appIcon = useAppStoreKey('settings', (settings) => settings?.appIcon)
  const automaticUpdateMode = useAppStoreKey('settings', (settings) =>
    resolveAutomaticUpdateMode(settings)
  )
  const teamPolicy = useAppStoreKey(
    'orcaProfileAuthStatus',
    (orcaProfileAuthStatus) => getOrcaCloudTeamCapabilities(orcaProfileAuthStatus)?.teamPolicy
  )
  const teamDelayDays = teamPolicy?.updateDelayDays
  const updatesDisabledByTeam = teamDisablesUpdatesFor(teamPolicy, appVersion)
  // The delay only matters when something will check: hidden when the team turns updates off, or
  // when the user turned checks off and the team neither sets a delay nor forces updates.
  const showUpdateDelay =
    !updatesDisabledByTeam &&
    (automaticUpdateMode !== 'off' ||
      teamDelayDays !== undefined ||
      teamPolicy?.forceUpdates === true)
  const [failedRestartTarget, setFailedRestartTarget] = useState<typeof installTarget>(null)
  const showManualRestart =
    updateStatus.installOnQuit === true &&
    (updateStatus.state === 'error' ||
      (updateStatus.state === 'downloaded' &&
        !updateStatus.installing &&
        installTarget !== null &&
        failedRestartTarget === installTarget))
  const now = useNow(
    60_000,
    updateStatus.state === 'not-available' && Boolean(updateStatus.delayedUpdate)
  )
  // Hide channel switching behind Option/Alt-click because it can downgrade to unvetted builds.
  const [channelSwitcherRevealed, setChannelSwitcherRevealed] = useState(false)

  useEffect(() => {
    let cancelled = false
    void window.api.updater.getVersion().then((version) => {
      if (!cancelled) {
        setAppVersion(version)
      }
    })
    return () => {
      cancelled = true
    }
  }, [])

  const handleRestartToUpdate = (): void => {
    appStoreActions.setUpdateStartedInSettings(true)
    const unmark = (): void => appStoreActions.setUpdateStartedInSettings(false)
    void window.api.updater
      .quitAndInstall()
      // A refused or failed request emits no status, so its mark must not claim a later run.
      .then((admission) => !admission.accepted && unmark())
      .catch((error: unknown) => {
        unmark()
        setFailedRestartTarget(installTarget)
        // Read the status now, not when the click happened: macOS may have staged it meanwhile.
        if (!useAppStore.getState().updateStatus.installOnQuit) {
          toast.error(
            t(
              'auto.components.UpdateCard.restartToInstallFailed',
              'Could not restart to install the update.'
            ),
            { description: readIpcErrorDetail(error) }
          )
        }
      })
  }

  const handleDownload = (): void => {
    appStoreActions.setUpdateStartedInSettings(true)
    void window.api.updater.download().catch((error) => {
      appStoreActions.setUpdateStartedInSettings(false)
      toast.error(
        t(
          'auto.components.settings.GeneralUpdateSettingsSection.02dc082e70',
          'Could not start the update download.'
        ),
        { description: readIpcErrorDetail(error) }
      )
    })
  }

  const model = getUpdateStatusRowModel(updateStatus, {
    showManualRestart,
    retainedVersion: nextRetainedVersion,
    canSkipDelay: teamDelayDays === undefined,
    updatesDisabledByTeam,
    now
  })

  return (
    <SettingsGroup
      key="updates"
      title={t('settings.general.about.title', 'Updates')}
      action={
        // The header sits 4px in; this lines a ghost action's text up with the rows' 20px right edge.
        headerAction ? <div className="pe-2">{headerAction}</div> : undefined
      }
      onHeaderClick={(event) => {
        // Only the title reveals channels; an Option-click on the header's Star must stay a star.
        const onAction = event.target instanceof Element && event.target.closest('button')
        if (event.altKey && !onAction) {
          setChannelSwitcherRevealed((revealed) => !revealed)
        }
      }}
    >
      <SearchableSetting
        title={t(
          'auto.components.settings.GeneralUpdateSettingsSection.6d27bd46e3',
          'Check for updates'
        )}
        description={t(
          'auto.components.settings.GeneralUpdateSettingsSection.ceb579abaf',
          'Check for app updates and install a newer Orca version.'
        )}
        keywords={getCheckForUpdatesSearchEntry().keywords}
        forceVisible={showAllRows}
      >
        <UpdateStatusRow
          model={model}
          status={updateStatus}
          appVersion={appVersion}
          iconUrl={getBuiltInAppIconUrl(appIcon)}
          onDownload={handleDownload}
          onRestart={handleRestartToUpdate}
        />
      </SearchableSetting>
      {isWebClientLocation() ? null : (
        <AutomaticUpdatesSetting appVersion={appVersion} forceVisible={showAllRows} />
      )}
      {showUpdateDelay ? <UpdateDelaySetting forceVisible={showAllRows} /> : null}
      {channelSwitcherRevealed ? <ReleaseChannelSection /> : null}
      <GeneralRemoteServerUpdates forceVisible={showAllRows} />
    </SettingsGroup>
  )
}
