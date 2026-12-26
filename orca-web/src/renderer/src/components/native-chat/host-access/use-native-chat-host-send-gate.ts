import { useState } from 'react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'
import { refreshOrchProjectState, useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import { sendOrchCommand } from '@/web/orch-bridge/orch-url'
import type { AgentType } from '../../../../../shared/agent-status/contracts/agent-status-types'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import {
  useNativeChatHostPermissionGate,
  type NativeChatHostPermissionGate
} from './use-native-chat-host-permission-gate'
import { useNativeChatHostOutage, type NativeChatHostOutage } from './use-native-chat-host-outage'
import { useNativeChatHostOutageNotice } from './use-native-chat-host-outage-notice'

export const ORCH_PAUSED_COMPOSER_NOTICE_COPY =
  'Run is paused — active turns finish normally; your message is queued and will dispatch when the run resumes'

function isOrchWebShellActive(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return Boolean(w.__ORCH_WEB_SHELL__ || w.__ORCA_WEB_CLIENT__)
}

/** Why Send waits on the chat's host: a stopped WSL distro only Start may boot, or a host that is reconnecting or offline. */
export function nativeChatHostOutageSendBlockedReason(
  outage: NativeChatHostOutage | null,
  t: Translate
): string | null {
  if (!outage) {
    return null
  }
  if (outage.kind === 'stopped') {
    return t('components.native-chat.hostOutage.startToSend', 'Start {{distro}} to send.', {
      distro: outage.hostLabel
    })
  }
  return outage.kind === 'offline'
    ? t('components.native-chat.hostOutage.offline', '{{hostName}} is offline', {
        hostName: outage.hostLabel
      })
    : t('components.native-chat.hostOutage.reconnecting', '{{hostName}} is reconnecting…', {
        hostName: outage.hostLabel
      })
}

/** `target`'s host outage as Send's hold reason and as its live row's words; null while it answers. */
export function useNativeChatHostOutageTexts(target: RuntimeClientTarget | null): {
  sendBlockedReason: string | null
  noticeText: string | null
} {
  const outage = useNativeChatHostOutage(target)
  const noticeText = useNativeChatHostOutageNotice(outage)?.text ?? null
  return {
    sendBlockedReason: nativeChatHostOutageSendBlockedReason(outage, useTranslate()),
    noticeText
  }
}

/** What holds Send on the chat's host: its permission check, or a host outage.
 *  In Orch Web Shell, a paused run shows a clear non-blocking composer notice with a 1-click Resume action while keeping Send enabled (queuing messages cleanly). */
export function useNativeChatHostSendGate(
  target: RuntimeClientTarget,
  agent: AgentType,
  outage: NativeChatHostOutage | null
): NativeChatHostPermissionGate {
  const t = useTranslate()
  const orchShell = isOrchWebShellActive()
  const { activeProject, activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const [resuming, setResuming] = useState(false)
  const permission = useNativeChatHostPermissionGate(target, agent, structuredAgentLabel(agent))
  const outageReason = nativeChatHostOutageSendBlockedReason(outage, t)

  if (orchShell) {
    const rawSnap = activeProjectId ? stateSnapshotsByProject[activeProjectId] : undefined
    const isPaused =
      typeof rawSnap?.paused === 'boolean' ? rawSnap.paused : Boolean(activeProject?.paused)
    if (isPaused && activeProjectId) {
      return {
        sendBlockedReason: null,
        notice: {
          key: `orch-paused:${activeProjectId}`,
          kind: 'host',
          tone: 'warning',
          text: ORCH_PAUSED_COMPOSER_NOTICE_COPY,
          action: {
            label: resuming ? 'Resuming…' : 'Resume run',
            disabled: resuming,
            onClick: () => {
              if (resuming) return
              setResuming(true)
              void sendOrchCommand('ResumeRun', {}, activeProjectId)
                .then(() => refreshOrchProjectState(activeProjectId))
                .finally(() => setResuming(false))
            }
          }
        }
      }
    }
  }

  if (permission.sendBlockedReason !== null || outageReason === null) {
    return permission
  }
  return { ...permission, sendBlockedReason: outageReason }
}
