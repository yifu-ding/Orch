import type { OnboardingState } from '../../../../shared/onboarding/onboarding-state-types'
import { ORCH_OPEN_ONBOARDING_EVENT } from '../../web/orch-ui/onboarding/orch-onboarding-store'

const ONBOARDING_REOPENED_EVENT = 'orca:onboarding-reopened'

export async function showOnboardingFromRenderer(): Promise<void> {
  if (
    typeof window !== 'undefined' &&
    Boolean((window as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__)
  ) {
    window.dispatchEvent(new CustomEvent(ORCH_OPEN_ONBOARDING_EVENT))
    return
  }
  const nextOnboarding = await window.api.onboarding.update({
    closedAt: null,
    outcome: null,
    lastCompletedStep: -1,
    // Manual reopening clears dismissal while preserving activation history.
    checklist: { dismissed: false }
  })
  window.dispatchEvent(
    new CustomEvent<OnboardingState>(ONBOARDING_REOPENED_EVENT, { detail: nextOnboarding })
  )
}

export function onOnboardingReopened(callback: (state: OnboardingState) => void): () => void {
  const listener = (event: Event): void => {
    callback((event as CustomEvent<OnboardingState>).detail)
  }
  window.addEventListener(ONBOARDING_REOPENED_EVENT, listener)
  return () => window.removeEventListener(ONBOARDING_REOPENED_EVENT, listener)
}
