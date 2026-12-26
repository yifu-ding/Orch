import { selectBotsEnabled } from '@/lib/bots-enabled'
import { isSecondaryAppWindow } from '@/lib/workspace/ownership/window-ownership-client'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import type { AppState } from '@/store/types'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'

export const SIDEBAR_SECTIONS_ID = 'sidebar-sections'

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

export function sidebarSectionVisibility(settings: GlobalSettings | null, botsEnabled: boolean) {
  if (isOrchWebMode()) {
    return { projects: false, bots: false, threads: false }
  }
  const bots = botsEnabled && settings?.showBotsSection !== false
  const threads = settings?.showThreadsSection === true
  // Projects stays available if a feature is disabled or blocked by team policy.
  const projects = settings?.showProjectsSection !== false || (!bots && !threads)
  return { projects, bots, threads }
}

export function selectProjectsListed(
  state: Pick<AppState, 'settings' | 'orcaProfileAuthStatus'>
): boolean {
  return (
    isSecondaryAppWindow() ||
    sidebarSectionVisibility(state.settings, selectBotsEnabled(state)).projects
  )
}

/** Whether bot workspaces are listed under Bots; when not, Projects lists them. Popped-out windows ignore section choices. */
export function selectBotsListed(
  state: Pick<AppState, 'settings' | 'orcaProfileAuthStatus'>
): boolean {
  const enabled = selectBotsEnabled(state)
  return isSecondaryAppWindow() ? enabled : sidebarSectionVisibility(state.settings, enabled).bots
}
