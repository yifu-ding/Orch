import type { PreloadApi } from '../../../../../preload/api-types'
import type { UpdateStatus } from '../../../../../shared/updater/update-status-types'
import { translate } from '@/i18n/i18n'
import { getOrchHubSnapshot } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson, sendOrchCommand } from '../../orch-bridge/orch-url'
import { noopUnsubscribe } from '../web-storage'

export type OrchUpdateCheckResponse = {
  ok: boolean
  checked?: boolean
  version?: string
  current?: string
  branch?: string
  on_main?: boolean
  dirty?: boolean
  latest?: string
  behind?: number
  ahead?: number
  update?: boolean
  reason?: string
  error?: string
  status?: {
    state?: string
    message?: string
    at?: string
  }
}

let cachedStatus: UpdateStatus = { state: 'idle' }
let cachedCheck: OrchUpdateCheckResponse | null = null
const statusListeners = new Set<(status: UpdateStatus) => void>()

function emitStatus(next: UpdateStatus): void {
  cachedStatus = next
  for (const listener of statusListeners) {
    try {
      listener(next)
    } catch {
      // Ignore individual listener errors.
    }
  }
}

export function getLastOrchUpdateCheck(): OrchUpdateCheckResponse | null {
  return cachedCheck
}

export function resetOrchUpdaterStateForTests(): void {
  cachedStatus = { state: 'idle' }
  cachedCheck = null
  statusListeners.clear()
}

function readVersionFromState(): string {
  const snap = getOrchHubSnapshot()
  const active = snap.activeProjectId
    ? (snap.stateSnapshotsByProject[snap.activeProjectId] as
        | { update?: { version?: string; commit?: string } }
        | undefined)
    : undefined
  const version = cachedCheck?.version || active?.update?.version
  const commit = cachedCheck?.current || active?.update?.commit
  if (version && commit) return `${version}-${commit}`
  if (version) return version
  if (commit) return commit
  return 'web'
}

export function createUpdaterApi(): NonNullable<Partial<PreloadApi>['updater']> {
  const desktopOnlyMessage = 'Linux package install recovery is only available in the desktop app.'

  const runCheck = async (): Promise<void> => {
    const projectId = getOrchHubSnapshot().activeProjectId || undefined
    emitStatus({ state: 'checking' })
    try {
      const res = await orchFetchJson<OrchUpdateCheckResponse>('update-check', {
        project: projectId
      })
      cachedCheck = res
      if (res.ok === false) {
        emitStatus({
          state: 'error',
          message: res.error || 'Could not check origin/main for Orch updates.',
          retryable: true,
          failurePhase: 'check'
        } as unknown as UpdateStatus)
        return
      }
      if (res.checked === false) {
        emitStatus({
          state: 'error',
          message: res.reason || 'Run is currently busy; check again at a safe point.',
          retryable: true,
          failurePhase: 'check'
        } as unknown as UpdateStatus)
        return
      }
      if (res.update) {
        const label = res.latest
          ? `main@${res.latest} (+${res.behind ?? 1})`
          : 'origin/main'
        emitStatus({
          state: 'available',
          version: label,
          source: 'local'
        } as UpdateStatus)
        return
      }
      emitStatus({
        state: 'not-available',
        source: 'local'
      } as UpdateStatus)
    } catch (error) {
      emitStatus({
        state: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Could not reach /api/update-check.',
        retryable: true,
        failurePhase: 'check'
      } as unknown as UpdateStatus)
    }
  }

  const triggerMainPullAndRestart = async (): Promise<{
    accepted: boolean
    reason?: string
  }> => {
    const projectId = getOrchHubSnapshot().activeProjectId || undefined
    const targetVersion =
      cachedCheck?.latest ? `main@${cachedCheck.latest}` : 'origin/main'
    emitStatus({
      state: 'downloaded',
      version: targetVersion,
      installing: true,
      source: 'local'
    } as UpdateStatus)
    try {
      await sendOrchCommand('UpdateOrch', {}, projectId)
      return { accepted: true }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'UpdateOrch command failed.'
      emitStatus({
        state: 'error',
        message,
        retryable: true,
        retryAction: 'install',
        failurePhase: 'install',
        version: targetVersion
      } as UpdateStatus)
      return { accepted: false, reason: 'error' }
    }
  }

  return {
    getVersion: async () => readVersionFromState(),
    getStatus: async () => cachedStatus,
    check: runCheck,
    download: async () => {
      await triggerMainPullAndRestart()
    },
    quitAndInstall: async () => triggerMainPullAndRestart() as never,
    getInstallReadiness: () => Promise.resolve({ ok: true } as never),
    dismissNudge: () => Promise.resolve(),
    dismissAvailableUpdate: () => Promise.resolve(),
    snoozeRequiredUpdate: () => Promise.resolve(),
    getLinuxPackageInstallInstructions: () => Promise.reject(new Error(desktopOnlyMessage)),
    showLinuxPackage: () => Promise.reject(new Error(desktopOnlyMessage)),
    listBuilds: (channel) =>
      Promise.resolve({
        ok: false,
        channel,
        message: translate(
          'auto.components.settings.ReleaseChannelSection.webUnavailable',
          'Switching builds is only available in the desktop app.'
        )
      }),
    onStatus: (cb) => {
      statusListeners.add(cb)
      return () => {
        statusListeners.delete(cb)
      }
    },
    onClearDismissal: () => noopUnsubscribe
  }
}
