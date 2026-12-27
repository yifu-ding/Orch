import { useAppStateValue } from '@/store/retained-views/app-state-view'
import { useChatSettingsOwnPermissions } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability'
import { toast } from 'sonner'
import { getAgentLabel } from '@/lib/agent-catalog/agent-catalog'
import type { TuiAgent } from '../../../../../../shared/agent-launch/catalog/tui-agent'
import { wholeAgentEnvironmentUpdates } from '../../../../../../shared/agent-launch/choices/agent-launch-permission-updates'
import { useRef } from 'react'
import { useAppStore } from '@/store/index'
import {
  agentLaunchSettingsMutationUpdates,
  projectAgentLaunchSettings,
  type AgentLaunchSettingsMutation
} from '../../../../../../shared/agent-launch/choices/agent-launch-settings'
import type { GlobalSettings } from '../../../../../../shared/settings/global-settings-types'
import {
  AgentLaunchSettingsCatalog,
  type AgentPermissionsRenderer
} from './AgentLaunchSettingsCatalog'
import { AgentLaunchSettingsLoading } from './AgentLaunchSettingsLoading'
import { HostAgentLaunchSettings } from './HostAgentLaunchSettings'
import { SettingsHostScopeUnavailableNotice } from '../../host-scope/SettingsHostScopePicker'
import type { SettingsHostScope } from '../../host-scope/settings-host-scope'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import { useTranslate } from '@/i18n/use-translate'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import {
  useAgentPermissionOverrideNotice,
  type SelectPermissionOverrides
} from '../permissions/agent-permission-override-notice'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { refreshOrchProjectState, useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import { sendOrchCommand } from '@/web/orch-bridge/orch-url'
import {
  mapOrcaChoiceToOrchPermissionMode,
  mapOrchPermissionModeToChatMode,
  mapOrchPermissionModeToOrcaChoice
} from '../../orch/OrchContextCompactionCard'

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

export function AgentLaunchSettingsSection({
  settings,
  updateSettings,
  hostScope,
  renderPermissions
}: {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void | Promise<void>
  /** Host chosen in the Settings host menu; launch settings are edited in that host's store. */
  hostScope: SettingsHostScope
  renderPermissions: AgentPermissionsRenderer
}): React.JSX.Element {
  const environmentId = runtimeTargetEnvironmentId(hostScope.target)
  const environment = useAppStateValue((state) =>
    environmentId ? state.runtimeEnvironments.find((entry) => entry.id === environmentId) : null
  )
  return (
    <section className="space-y-10">
      {!environmentId ? (
        <LocalAgentLaunchSettings
          settings={settings}
          updateSettings={updateSettings}
          renderPermissions={renderPermissions}
        />
      ) : environment ? (
        <HostAgentLaunchSettings
          key={`${environmentId}:${environment.pairingRevision ?? environment.createdAt}`}
          environmentId={environmentId}
          pairingRevision={environment.pairingRevision ?? environment.createdAt}
          hostName={environment.name}
          renderPermissions={renderPermissions}
        />
      ) : !hostScope.available ? (
        <SettingsHostScopeUnavailableNotice />
      ) : (
        <AgentLaunchSettingsLoading />
      )}
    </section>
  )
}

function LocalAgentLaunchSettings({
  settings,
  updateSettings,
  renderPermissions
}: {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void | Promise<void>
  renderPermissions: AgentPermissionsRenderer
}): React.JSX.Element {
  const t = useTranslate()
  const orchWebMode = isOrchWebMode()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const snapSettings = (
    activeProjectId ? stateSnapshotsByProject[activeProjectId]?.settings : undefined
  ) as { default_permission_mode?: string } | undefined
  const orchDefaultPermissionChoice = orchWebMode
    ? mapOrchPermissionModeToOrcaChoice(snapSettings?.default_permission_mode)
    : undefined
  const effectiveSettings: GlobalSettings =
    orchWebMode && orchDefaultPermissionChoice
      ? {
          ...settings,
          agentPermissionDefault: orchDefaultPermissionChoice,
          nativeChatPermissionMode:
            mapOrchPermissionModeToChatMode(snapSettings?.default_permission_mode) ??
            settings.nativeChatPermissionMode
        }
      : settings
  const notify = useAgentPermissionOverrideNotice()
  const chatOwnSupported = useChatSettingsOwnPermissions()
  const tail = useRef<Promise<void> | null>(null)
  const enqueue = (operation: () => Promise<void>): Promise<void> => {
    const write = (tail.current ?? Promise.resolve()).catch(() => {}).then(operation)
    tail.current = write
    return write
  }
  const current = () => useAppStore.getState().settings ?? effectiveSettings
  const permissions = (latest = current()) => {
    return latest.agentPermissionDefault
      ? { default: latest.agentPermissionDefault, overrides: latest.agentPermissionOverrides ?? {} }
      : undefined
  }
  const failed = (agent: TuiAgent | undefined) => (error: unknown) => {
    toast.error(
      agent
        ? t(
            'settings.agents.localSaveFailedAgent',
            '{{agent}} settings could not be saved. Try again.',
            { agent: getAgentLabel(agent) }
          )
        : t('settings.agents.localSaveFailed', 'Agent settings could not be saved. Try again.')
    )
    throw error
  }
  const write = (
    agent: TuiAgent | undefined,
    compute: (current: GlobalSettings, platform: NodeJS.Platform) => Partial<GlobalSettings>
  ): Promise<GlobalSettings> => {
    return Promise.resolve()
      .then(async () => {
        const latest = current()
        const updates = compute(latest, window.api.platform.get().platform)
        let acknowledged = latest
        if (Object.keys(updates).length) {
          await useAppStore.getState().updateSettingsOrThrow(updates, (settings) => {
            acknowledged = settings
          })
        }
        return acknowledged
      })
      .catch(failed(agent))
  }
  const apply = (agent: TuiAgent | undefined, compute: Parameters<typeof write>[1]) =>
    enqueue(async () => {
      await write(agent, compute)
    })
  const follow = (select: SelectPermissionOverrides) =>
    enqueue(async () => {
      let agent: TuiAgent | undefined
      let attempted = false
      try {
        for (agent of select(permissions(await window.api.settings.get()))) {
          if (select(permissions(await window.api.settings.get())).includes(agent)) {
            attempted = true
            await callRuntimeRpc(LOCAL_DETECTION_TARGET, 'settings.mutateAgentLaunch', {
              type: 'permission',
              agent,
              choice: 'default'
            })
          }
        }
      } catch (error) {
        failed(agent)(error)
      } finally {
        if (attempted) {
          await useAppStore.getState().fetchSettings({ deferOwnerWorktreeVisibilityDefaults: true })
        }
      }
    })
  const mutate = (mutation: AgentLaunchSettingsMutation): Promise<void> =>
    enqueue(async () => {
      const before = permissions()
      if (mutation.type === 'launch-choices') {
        try {
          await callRuntimeRpc(LOCAL_DETECTION_TARGET, 'settings.mutateAgentLaunch', mutation)
          await useAppStore.getState().fetchSettings({ deferOwnerWorktreeVisibilityDefaults: true })
        } catch (error) {
          failed(mutation.agent)(error)
        }
        return
      }
      const after = await write(
        mutation.type !== 'default' && 'agent' in mutation ? mutation.agent : undefined,
        (latest, platform) => {
          const base = agentLaunchSettingsMutationUpdates(latest, mutation, platform)
          if (orchWebMode && (mutation.type === 'permission' || mutation.type === 'permissions')) {
            const rawChoice = mutation.type === 'permission' ? mutation.choice : mutation.mode
            const chatMode = mapOrchPermissionModeToChatMode(rawChoice)
            const orcaChoice = mapOrchPermissionModeToOrcaChoice(rawChoice)
            return {
              ...base,
              ...(orcaChoice ? { agentPermissionDefault: orcaChoice } : {}),
              ...(chatMode ? { nativeChatPermissionMode: chatMode } : {})
            }
          }
          return base
        }
      )
      if (orchWebMode && (mutation.type === 'permission' || mutation.type === 'permissions')) {
        const rawChoice = mutation.type === 'permission' ? mutation.choice : mutation.mode
        const orchMode = mapOrcaChoiceToOrchPermissionMode(rawChoice)
        if (orchMode) {
          await sendOrchCommand(
            'ConfigureRun',
            { default_permission_mode: orchMode },
            activeProjectId || undefined
          ).catch(() => {})
          if (activeProjectId) {
            await refreshOrchProjectState(activeProjectId).catch(() => {})
          }
        }
      }
      notify(before, permissions(after), mutation, follow)
    })
  const saveEnvironment = (agent: TuiAgent, requested: Record<string, string>): Promise<void> =>
    apply(agent, (current, platform) =>
      wholeAgentEnvironmentUpdates(current, agent, requested, platform)
    )

  return (
    <AgentLaunchSettingsCatalog
      settings={projectAgentLaunchSettings(effectiveSettings, window.api.platform.get().platform)}
      mutate={mutate}
      detectionTarget={LOCAL_DETECTION_TARGET}
      hostName={null}
      renderPermissions={renderPermissions}
      nativeChatPermissionsSupported
      chatOwnSupported={chatOwnSupported}
      local={{ settings: effectiveSettings, updateSettings, saveEnvironment }}
    />
  )
}

const LOCAL_DETECTION_TARGET = { kind: 'local' } as const
