import type { PreloadApi } from '../../../../../preload/api-types'
import {
  ONBOARDING_FLOW_VERSION,
  getDefaultOnboardingState
} from '../../../../../shared/onboarding/onboarding-defaults'
import type { OnboardingState } from '../../../../../shared/onboarding/onboarding-state-types'
import {
  ORCH_OPEN_ONBOARDING_EVENT
} from '../../orch-ui/onboarding/orch-onboarding-store'
import { ONBOARDING_STORAGE_KEY, readJson, writeJson } from '../web-storage'

function isOrchWebShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__)
  )
}

export function getStoredOnboarding(): OnboardingState {
  const storedRaw = window.localStorage.getItem(ONBOARDING_STORAGE_KEY)
  if (storedRaw) {
    const stored = readJson(ONBOARDING_STORAGE_KEY, getDefaultOnboardingState())
    if (stored.checklist.dismissed) {
      return stored
    }
    const closed = closeWebOnboarding(stored)
    writeJson(ONBOARDING_STORAGE_KEY, closed)
    return closed
  }
  const closed = closeWebOnboarding(getDefaultOnboardingState())
  // Why: paired clients already have an Orca server; skip desktop first-run onboarding that would probe browser-local tools.
  writeJson(ONBOARDING_STORAGE_KEY, closed)
  return closed
}

export function closeWebOnboarding(base: OnboardingState): OnboardingState {
  return {
    ...base,
    flowVersion: ONBOARDING_FLOW_VERSION,
    closedAt: Date.now(),
    outcome: 'dismissed',
    checklist: {
      ...base.checklist,
      dismissed: true
    }
  }
}

export function createWebOnboardingApi(): Partial<PreloadApi> {
  return {
    onboarding: {
      get: () => Promise.resolve(getStoredOnboarding()),
      update: async (updates) => {
        const current = getStoredOnboarding()
        const reopeningInOrchShell =
          isOrchWebShell() &&
          (updates.closedAt === null || updates.checklist?.dismissed === false)
        if (reopeningInOrchShell) {
          window.dispatchEvent(new CustomEvent(ORCH_OPEN_ONBOARDING_EVENT))
          return current
        }
        const next: OnboardingState = {
          ...current,
          ...updates,
          flowVersion: ONBOARDING_FLOW_VERSION,
          checklist: {
            ...current.checklist,
            ...updates.checklist
          }
        }
        writeJson(ONBOARDING_STORAGE_KEY, next)
        return next
      },
      // Why: the browser client has no profile from before Chat UI left Experimental.
      getChatUiLaunchTipVariant: () => Promise.resolve('none')
    }
  }
}
