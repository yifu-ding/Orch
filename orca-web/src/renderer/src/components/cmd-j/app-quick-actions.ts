import { RotateCw, School } from 'lucide-react'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { showOnboardingFromRenderer } from '@/components/onboarding/show-onboarding-event'
import { translate } from '@/i18n/i18n'
import { restartOrcaFromUi } from '@/lib/app-restart/restart-orca-from-ui'
import type { CmdJQuickAction } from './quick-actions'

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

export function getAppQuickActions(): CmdJQuickAction[] {
  const orchWeb = isOrchWebMode()
  return [
    ...(orchWeb
      ? []
      : [
          {
            id: 'restart-orca',
            kind: 'action' as const,
            title: translate(
              'auto.components.sidebar.SidebarSettingsHelpMenu.ad3d3ed7f1',
              'Restart Orca'
            ),
            description: '',
            icon: RotateCw,
            verbKeywords: ['restart orca', 'restart'],
            isAvailable: () => ({ available: true as const }),
            run: async () => {
              restartOrcaFromUi(translate)
              return { status: 'ok' as const }
            }
          }
        ]),
    {
      id: 'open-onboarding',
      kind: 'action',
      title: orchWeb
        ? translate('orch.help.gettingStarted', 'Getting Started / Orch Guide')
        : translate('auto.components.sidebar.SidebarSettingsHelpMenu.b7e4d2a19c', 'Onboarding'),
      description: orchWeb ? 'Open the interactive Orch v2 Getting Started guide.' : '',
      icon: School,
      verbKeywords: ['onboarding', 'getting started', 'orch guide', 'welcome', 'setup wizard'],
      isAvailable: () => ({ available: true }),
      run: async () => {
        if (orchWeb) {
          window.dispatchEvent(new CustomEvent('orch:open-onboarding'))
          return { status: 'ok' }
        }
        await showOnboardingFromRenderer()
        return { status: 'ok' }
      }
    }
  ]
}
