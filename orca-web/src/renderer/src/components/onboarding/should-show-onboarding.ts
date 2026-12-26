import type { OnboardingState } from '../../../../shared/onboarding/onboarding-state-types'

// Keep the visibility gate separate so App can lazy-load the flow without eagerly importing its chunk.
export function shouldShowOnboarding(onboarding: OnboardingState | null): boolean {
  if (
    typeof window !== 'undefined' &&
    Boolean((window as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__)
  ) {
    return false
  }
  return onboarding !== null && onboarding.closedAt === null
}
