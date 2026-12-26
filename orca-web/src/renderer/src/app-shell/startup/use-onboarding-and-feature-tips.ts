import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { onOnboardingReopened } from '../../components/onboarding/show-onboarding-event'
import { shouldShowOnboarding } from '../../components/onboarding/should-show-onboarding'
import {
  getFeatureTipsAppOpenDecision,
  isCliFeatureTipCompleted
} from '../../components/feature-tips/feature-tip-startup-gate'
import {
  shouldSuppressAutomaticChatUiLaunchTip,
  trackChatUiFeatureTipExposure,
  trackChatUiFeatureTipShown,
  trackCmdJPaletteFeatureTipShown,
  trackOrcaCliFeatureTipShown
} from '../../components/feature-tips/feature-tip-telemetry'
import { useAppStore } from '@/store'
import { useAppStoreFields, useAppStoreKey } from '@/store/use-app-store-keys'
import { isMainWindow } from '@/lib/workspace/ownership/window-ownership-client'
import { isWebClientLocation } from '../platform/web-client-location'
import { isPairedWebClientWindow } from '../chrome/desktop-window-chrome'
import { isAppRailIntroAudience } from '../../components/app-rail/intro/app-rail-intro-audience'
import { openAppRailIntro } from '../../components/app-rail/intro/app-rail-intro-actions'
import { useBotsEnabled, useHasBot } from '../../lib/bot-catalog'
import type { OnboardingState } from '../../../../shared/onboarding/onboarding-state-types'
import { appStoreActions } from '@/store/actions'
import { selectOnboardingSettled } from '@/store/onboarding/onboarding-settled-gate'

export type OnboardingGate = ReturnType<typeof useOnboardingAndFeatureTips>

/** Keep feature-tip education suppressed until onboarding state is known. */
export function useOnboardingAndFeatureTips() {
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null)
  const [chatUiHereCornerCardOpen, setChatUiHereCornerCardOpen] = useState(false)
  const actions = appStoreActions

  const applyStartupOnboardingState = useCallback(
    (state: OnboardingState): void => {
      setOnboarding(state)
      actions.setContextualToursOnboardingVisible(false)
      actions.setContextualToursAutoEligible(false)
    },
    [actions]
  )

  return useMemo(
    () => ({
      applyStartupOnboardingState,
      onboarding,
      setOnboarding,
      shouldRender: false,
      chatUiHereCornerCardOpen,
      setChatUiHereCornerCardOpen
    }),
    [applyStartupOnboardingState, onboarding, chatUiHereCornerCardOpen]
  )
}
