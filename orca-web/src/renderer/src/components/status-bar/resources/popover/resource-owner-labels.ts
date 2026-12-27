import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

export type ResourceOwnerKey = 'orca' | 'browsers' | 'agents' | 'yourProcesses' | 'teammates'

function isOrchWebShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__)
  )
}

export function resourceOwnerLabels(t: Translate = translate): Record<ResourceOwnerKey, string> {
  return {
    orca: isOrchWebShell() ? 'Orch' : t('resourceManager.owner.orca', 'Orch'),
    browsers: t('resourceManager.owner.browser', 'Browser'),
    agents: t('resourceManager.owner.agents', 'Agents'),
    yourProcesses: t('resourceManager.owner.otherTerminals', 'Other terminals'),
    teammates: t('resourceManager.owner.teammates', 'Teammates')
  }
}
