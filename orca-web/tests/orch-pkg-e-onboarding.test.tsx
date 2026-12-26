import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useAppStore } from '../src/renderer/src/store'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import {
  ORCH_ONBOARDING_STEPS,
  ORCH_ONBOARDING_STORAGE_KEY,
  ORCH_OPEN_ONBOARDING_EVENT,
  getOrchOnboardingProgress,
  getOrchOnboardingSnapshot,
  hydrateOrchOnboardingFromStorage,
  markAllOrchOnboardingComplete,
  markOrchOnboardingStepComplete,
  openOrchOnboardingModal,
  requestOpenOrchOnboarding,
  resetOrchOnboarding,
  setOrchOnboardingCollapsed,
  type OrchOnboardingStepId
} from '../src/renderer/src/web/orch-ui/onboarding/orch-onboarding-store'
import {
  OrchOnboardingGuide,
  executeOrchOnboardingStepAction
} from '../src/renderer/src/web/orch-ui/onboarding/OrchOnboardingGuide'
import { OPEN_ORCH_ADD_PROJECT_EVENT } from '../src/renderer/src/web/orch-ui/orch-tab-actions'
import * as orchTabActions from '../src/renderer/src/web/orch-ui/orch-tab-actions'
import { createWebOnboardingApi } from '../src/renderer/src/web/preload-api/app/web-onboarding-api'
import { showOnboardingFromRenderer } from '../src/renderer/src/components/onboarding/show-onboarding-event'
import { shouldShowOnboarding } from '../src/renderer/src/components/onboarding/should-show-onboarding'

function renderGuide(props?: React.ComponentProps<typeof OrchOnboardingGuide>) {
  return render(
    <TooltipProvider delayDuration={0}>
      <OrchOnboardingGuide {...props} />
    </TooltipProvider>
  )
}

describe('Package E (Task 28) — Interactive Orch v2 Onboarding Guide', () => {
  beforeEach(() => {
    window.localStorage.clear()
    ;(window as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    hydrateOrchOnboardingFromStorage()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    delete (window as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
  })

  it('defines all 6 Orch v2 core workflow milestones in order and persists per-step state to orch.v2.onboarding.v1', () => {
    expect(ORCH_ONBOARDING_STEPS.map((s) => s.id)).toEqual([
      'projects-goal',
      'team-roster',
      'rubric-night-mode',
      'assignment-board',
      'discussion-gates',
      'artifacts'
    ])

    markOrchOnboardingStepComplete('projects-goal', true)
    markOrchOnboardingStepComplete('rubric-night-mode', true)
    setOrchOnboardingCollapsed(false)

    const raw = window.localStorage.getItem(ORCH_ONBOARDING_STORAGE_KEY)
    expect(raw).toBeTruthy()
    const parsed = JSON.parse(raw!) as Record<string, unknown>
    expect(parsed.version).toBe(1)
    expect(parsed.collapsed).toBe(false)
    expect(parsed.dismissed).toBe(false)
    expect((parsed.completedSteps as Record<string, boolean>)['projects-goal']).toBe(true)
    expect((parsed.completedSteps as Record<string, boolean>)['rubric-night-mode']).toBe(true)

    // Simulate reload hydration from localStorage
    const hydrated = hydrateOrchOnboardingFromStorage()
    expect(hydrated.collapsed).toBe(false)
    expect(hydrated.completedSteps['projects-goal']).toBe(true)
    expect(hydrated.completedSteps['rubric-night-mode']).toBe(true)
    expect(getOrchOnboardingProgress(hydrated)).toMatchObject({
      done: 2,
      total: 6,
      percent: 33,
      allComplete: false,
      nextIncompleteStepId: 'team-roster'
    })

    // Corrupted JSON falls back cleanly to defaults
    window.localStorage.setItem(ORCH_ONBOARDING_STORAGE_KEY, '{broken json')
    const recovered = hydrateOrchOnboardingFromStorage()
    expect(getOrchOnboardingProgress(recovered).done).toBe(0)
    expect(recovered.collapsed).toBe(true)
    expect(recovered.dismissed).toBe(false)
  })

  it('renders docked launcher pill, expands to collapsible checklist card, persists state, and opens the full interactive modal', async () => {
    renderGuide()

    // Starts collapsed as a non-intrusive bottom-right launcher pill
    const launcher = screen.getByTestId('orch-onboarding-launcher')
    expect(launcher).toBeTruthy()
    expect(screen.getByTestId('orch-onboarding-progress-pill').textContent).toBe('0/6')
    expect(screen.queryByTestId('orch-onboarding-dock')).toBeNull()

    // Expand docked checklist card
    fireEvent.click(screen.getByTestId('orch-onboarding-expand-dock'))
    expect(screen.getByTestId('orch-onboarding-dock')).toBeTruthy()
    expect(JSON.parse(window.localStorage.getItem(ORCH_ONBOARDING_STORAGE_KEY)!).collapsed).toBe(
      false
    )

    // Toggle a milestone directly inside the docked checklist card
    fireEvent.click(screen.getByTestId('orch-onboarding-dock-check-team-roster'))
    expect(screen.getByTestId('orch-onboarding-dock-count').textContent).toBe('1/6')

    // Click a milestone row in the docked card to open the full guide modal on that step
    fireEvent.click(screen.getByTestId('orch-onboarding-dock-step-assignment-board'))
    expect(await screen.findByTestId('orch-onboarding-modal')).toBeTruthy()
    expect(screen.getByTestId('orch-onboarding-detail-title').textContent).toBe(
      'Assignment Board (DAG)'
    )
    expect(screen.getByTestId('orch-onboarding-modal-progress-badge').textContent).toBe(
      '1 of 6 complete'
    )

    // Collapse docked card after closing modal
    fireEvent.click(screen.getByTestId('orch-onboarding-close-modal'))
    await waitFor(() => {
      expect(screen.queryByTestId('orch-onboarding-modal')).toBeNull()
    })
    fireEvent.click(screen.getByTestId('orch-onboarding-collapse-dock'))
    expect(screen.getByTestId('orch-onboarding-launcher')).toBeTruthy()
    expect(JSON.parse(window.localStorage.getItem(ORCH_ONBOARDING_STORAGE_KEY)!).collapsed).toBe(
      true
    )
  })

  it('supports Mark all complete, Reset guide, Dismiss, and reopening anytime via orch:open-onboarding', async () => {
    renderGuide()

    // Open full modal from launcher pill
    fireEvent.click(screen.getByTestId('orch-onboarding-open-modal-btn'))
    expect(await screen.findByTestId('orch-onboarding-modal')).toBeTruthy()

    // Mark all complete
    fireEvent.click(screen.getByTestId('orch-onboarding-mark-all'))
    expect(screen.getByTestId('orch-onboarding-modal-progress-badge').textContent).toBe(
      'All 6 complete'
    )
    expect(getOrchOnboardingProgress(getOrchOnboardingSnapshot()).allComplete).toBe(true)

    // Reset guide
    fireEvent.click(screen.getByTestId('orch-onboarding-reset'))
    expect(screen.getByTestId('orch-onboarding-modal-progress-badge').textContent).toBe(
      '0 of 6 complete'
    )
    expect(screen.getByTestId('orch-onboarding-detail-title').textContent).toBe('Projects & Goal')

    // Dismiss hides both modal and docked launcher and persists dismissed: true
    fireEvent.click(screen.getByTestId('orch-onboarding-dismiss-modal'))
    await waitFor(() => {
      expect(screen.queryByTestId('orch-onboarding-modal')).toBeNull()
    })
    expect(screen.queryByTestId('orch-onboarding-dock-host')).toBeNull()
    expect(JSON.parse(window.localStorage.getItem(ORCH_ONBOARDING_STORAGE_KEY)!).dismissed).toBe(
      true
    )

    // Dispatching orch:open-onboarding reopens the guide modal and clears dismissed
    act(() => {
      window.dispatchEvent(
        new CustomEvent(ORCH_OPEN_ONBOARDING_EVENT, {
          detail: { stepId: 'discussion-gates' }
        })
      )
    })

    expect(await screen.findByTestId('orch-onboarding-modal')).toBeTruthy()
    expect(screen.getByTestId('orch-onboarding-detail-title').textContent).toBe(
      'Discussion Mode & Gates'
    )
    expect(getOrchOnboardingSnapshot().dismissed).toBe(false)
    expect(screen.getByTestId('orch-onboarding-dock-host')).toBeTruthy()

    // Also verify helper requestOpenOrchOnboarding selects a requested step
    act(() => {
      requestOpenOrchOnboarding('artifacts')
    })
    expect(screen.getByTestId('orch-onboarding-detail-title').textContent).toBe(
      'Artifacts & Deliverables'
    )
  })

  it('wires all 6 milestone Try/Open actions to live Orch tab/view navigation and marks steps complete', async () => {
    const addProjectSpy = vi.fn()
    window.addEventListener(OPEN_ORCH_ADD_PROJECT_EVENT, addProjectSpy)

    const primaryChatSpy = vi
      .spyOn(orchTabActions, 'focusOrOpenOrchPrimaryChatTab')
      .mockImplementation(() => {})
    const centerViewSpy = vi
      .spyOn(orchTabActions, 'openOrchCenterViewTab')
      .mockImplementation(() => 'orch-view::mock')
    const inspectorSpy = vi
      .spyOn(orchTabActions, 'openOrchInspectorSidebar')
      .mockImplementation(() => {})
    const openArtifactsSpy = vi.fn()
    useAppStore.setState({
      sidebarOpen: false,
      openArtifactsPage: openArtifactsSpy
    } as Partial<ReturnType<typeof useAppStore.getState>>)

    renderGuide()

    const stepsToVerify: OrchOnboardingStepId[] = [
      'projects-goal',
      'team-roster',
      'rubric-night-mode',
      'assignment-board',
      'discussion-gates',
      'artifacts'
    ]

    for (const stepId of stepsToVerify) {
      act(() => {
        openOrchOnboardingModal(stepId)
      })
      const tryBtn = await screen.findByTestId(`orch-onboarding-try-${stepId}`)
      fireEvent.click(tryBtn)
      await waitFor(() => {
        expect(screen.queryByTestId('orch-onboarding-modal')).toBeNull()
      })
      expect(getOrchOnboardingSnapshot().completedSteps[stepId]).toBe(true)
    }

    expect(addProjectSpy).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().sidebarOpen).toBe(true)
    expect(primaryChatSpy).toHaveBeenCalledTimes(1)
    expect(centerViewSpy).toHaveBeenCalledWith('rubrics')
    expect(centerViewSpy).toHaveBeenCalledWith('board')
    expect(inspectorSpy).toHaveBeenCalledTimes(1)
    expect(openArtifactsSpy).toHaveBeenCalledTimes(1)

    window.removeEventListener(OPEN_ORCH_ADD_PROJECT_EVENT, addProjectSpy)

    // Verify direct executeOrchOnboardingStepAction fallback when openArtifactsPage is absent
    const setActiveViewSpy = vi.fn()
    useAppStore.setState({
      openArtifactsPage: undefined,
      setActiveView: setActiveViewSpy
    } as unknown as Partial<ReturnType<typeof useAppStore.getState>>)
    executeOrchOnboardingStepAction('artifacts')
    expect(setActiveViewSpy).toHaveBeenCalledWith('artifacts')
  })

  it('supports Prev/Next step navigation and rail step toggling inside the interactive modal', async () => {
    renderGuide()
    act(() => {
      openOrchOnboardingModal('projects-goal')
    })

    expect((await screen.findByTestId('orch-onboarding-detail-title')).textContent).toBe(
      'Projects & Goal'
    )
    expect((screen.getByTestId('orch-onboarding-prev-step') as HTMLButtonElement).disabled).toBe(
      true
    )

    fireEvent.click(screen.getByTestId('orch-onboarding-next-step'))
    expect(screen.getByTestId('orch-onboarding-detail-title').textContent).toBe(
      'Team Roster & Model Cards'
    )

    // Toggle completion from detail button
    fireEvent.click(screen.getByTestId('orch-onboarding-toggle-team-roster'))
    expect(screen.getByTestId('orch-onboarding-detail-done-badge')).toBeTruthy()
    expect(screen.getByTestId('orch-onboarding-modal-progress-badge').textContent).toBe(
      '1 of 6 complete'
    )

    // Toggle back off from rail check button
    fireEvent.click(screen.getByTestId('orch-onboarding-rail-check-team-roster'))
    expect(screen.queryByTestId('orch-onboarding-detail-done-badge')).toBeNull()
    expect(screen.getByTestId('orch-onboarding-modal-progress-badge').textContent).toBe(
      '0 of 6 complete'
    )

    // Jump to last step disables Next
    fireEvent.click(screen.getByTestId('orch-onboarding-step-artifacts'))
    expect((screen.getByTestId('orch-onboarding-next-step') as HTMLButtonElement).disabled).toBe(
      true
    )
  })

  it('keeps desktop OnboardingFlow suppressed in Orch web shell and routes reopen requests to orch:open-onboarding', async () => {
    const openSpy = vi.fn()
    window.addEventListener(ORCH_OPEN_ONBOARDING_EVENT, openSpy)

    // Desktop flow stays suppressed in Orch web shell
    expect(
      shouldShowOnboarding({
        flowVersion: 1,
        closedAt: null,
        outcome: null,
        lastCompletedStep: -1,
        checklist: {
          addedRepo: false,
          choseAgent: false,
          ranFirstAgent: false,
          ranSecondAgentOnSameTask: false,
          triedCmdJ: false,
          shapedSidebar: false,
          reviewedDiff: false,
          openedPr: false,
          addedFolder: false,
          openedFile: false,
          ranAgentOnFile: false,
          dismissed: false
        }
      })
    ).toBe(false)

    // showOnboardingFromRenderer dispatches orch:open-onboarding directly
    await showOnboardingFromRenderer()
    expect(openSpy).toHaveBeenCalledTimes(1)

    // web-onboarding-api update({ closedAt: null, checklist: { dismissed: false } }) dispatches orch:open-onboarding
    const api = createWebOnboardingApi()
    const initial = await api.onboarding!.get()
    expect(initial.checklist.dismissed).toBe(true)

    const afterUpdate = await api.onboarding!.update({
      closedAt: null,
      checklist: { dismissed: false }
    })
    expect(afterUpdate.checklist.dismissed).toBe(true)
    expect(openSpy).toHaveBeenCalledTimes(2)

    // Mark all complete + reset helpers stay pure on store
    markAllOrchOnboardingComplete()
    expect(getOrchOnboardingProgress(getOrchOnboardingSnapshot()).done).toBe(6)
    resetOrchOnboarding()
    expect(getOrchOnboardingProgress(getOrchOnboardingSnapshot()).done).toBe(0)

    window.removeEventListener(ORCH_OPEN_ONBOARDING_EVENT, openSpy)
  })
})
