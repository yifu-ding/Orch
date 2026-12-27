import { useTranslate } from '@/i18n/use-translate'
import React, { useCallback, useEffect, useMemo } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  FolderGit2,
  GitBranch,
  Maximize2,
  MessageSquareMore,
  Network,
  RotateCcw,
  Sparkles,
  Users,
  X
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store'
import {
  focusOrOpenOrchPrimaryChatTab,
  openOrchCenterViewTab,
  openOrchInspectorSidebar,
  requestOpenOrchAddProjectModal
} from '../orch-tab-actions'
import {
  localizedSteps,
  ORCH_ONBOARDING_STORAGE_KEY,
  ORCH_OPEN_ONBOARDING_EVENT,
  closeOrchOnboardingModal,
  dismissOrchOnboarding,
  getOrchOnboardingProgress,
  hydrateOrchOnboardingFromStorage,
  isOrchOnboardingStepId,
  markAllOrchOnboardingComplete,
  markOrchOnboardingStepComplete,
  openOrchOnboardingModal,
  resetOrchOnboarding,
  setOrchOnboardingActiveStep,
  setOrchOnboardingCollapsed,
  toggleOrchOnboardingStep,
  useOrchOnboardingStore,
  type OrchOnboardingStep,
  type OrchOnboardingStepId
} from './orch-onboarding-store'

export type OrchOnboardingGuideProps = {
  /** Optional custom handler invoked instead of default live navigation (useful for tests/embedding). */
  onNavigateStep?: (stepId: OrchOnboardingStepId) => void
}

const STEP_ICONS: Record<OrchOnboardingStepId, React.ComponentType<{ className?: string }>> = {
  'projects-goal': FolderGit2,
  'team-roster': Users,
  'rubric-night-mode': Network,
  'assignment-board': GitBranch,
  'discussion-gates': MessageSquareMore,
  artifacts: Sparkles
}

function OnboardingProgressRing({
  done,
  total,
  className
}: {
  done: number
  total: number
  className?: string
}): React.JSX.Element {
  const safeTotal = Math.max(total, 1)
  const safeDone = Math.min(Math.max(done, 0), safeTotal)
  const radius = 7
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - safeDone / safeTotal)
  const allComplete = safeDone === safeTotal

  return (
    <span
      className={cn(
        'relative inline-flex size-5 shrink-0 items-center justify-center',
        allComplete ? 'text-emerald-600 dark:text-emerald-400' : 'text-foreground',
        className
      )}
      aria-hidden="true"
    >
      <svg className="size-5 -rotate-90" viewBox="0 0 20 20">
        <circle
          cx="10"
          cy="10"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="opacity-20"
        />
        <circle
          cx="10"
          cy="10"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className="transition-[stroke-dashoffset] duration-300 ease-out"
        />
      </svg>
    </span>
  )
}

export function executeOrchOnboardingStepAction(stepId: OrchOnboardingStepId): void {
  switch (stepId) {
    case 'projects-goal': {
      requestOpenOrchAddProjectModal()
      return
    }
    case 'team-roster': {
      const store = useAppStore.getState()
      if (!store.sidebarOpen) {
        useAppStore.setState({ sidebarOpen: true })
      }
      focusOrOpenOrchPrimaryChatTab()
      return
    }
    case 'rubric-night-mode': {
      openOrchCenterViewTab('rubrics')
      return
    }
    case 'assignment-board': {
      openOrchCenterViewTab('board')
      return
    }
    case 'discussion-gates': {
      openOrchInspectorSidebar()
      return
    }
    case 'artifacts': {
      const store = useAppStore.getState()
      if (typeof store.openArtifactsPage === 'function') {
        store.openArtifactsPage()
      } else if (typeof store.setActiveView === 'function') {
        store.setActiveView('artifacts')
      }
      return
    }
  }
}

function MilestoneSectionGroup({
  title,
  steps,
  completedSteps,
  activeStepId,
  onSelectStep,
  onToggleStep
}: {
  title: string
  steps: readonly OrchOnboardingStep[]
  completedSteps: Record<OrchOnboardingStepId, boolean>
  activeStepId: OrchOnboardingStepId
  onSelectStep: (stepId: OrchOnboardingStepId) => void
  onToggleStep: (stepId: OrchOnboardingStepId) => void
}): React.JSX.Element {
  const tr = useTranslate()
  const doneCount = steps.filter((step) => completedSteps[step.id]).length

  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 px-1">
        <h4 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
          {title}
        </h4>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {doneCount}/{steps.length}
        </span>
      </div>
      <div className="space-y-0.5">
        {steps.map((step) => {
          const done = completedSteps[step.id]
          const active = activeStepId === step.id
          return (
            <div
              key={step.id}
              className={cn(
                'flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors',
                active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'
              )}
            >
              <button
                type="button"
                aria-label={done ? tr('orch.onboarding.markIncomplete', "Mark {{value0}} incomplete", { value0: step.title }) : tr('orch.onboarding.markComplete', "Mark {{value0}} complete", { value0: step.title })}
                aria-pressed={done}
                data-testid={`orch-onboarding-rail-check-${step.id}`}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleStep(step.id)
                }}
                className={cn(
                  'flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  done
                    ? 'border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500 dark:text-zinc-950'
                    : 'border-border bg-background text-muted-foreground hover:border-foreground/50'
                )}
              >
                {done ? (
                  <Check className="size-3" strokeWidth={3} />
                ) : (
                  <span className="text-[11px] font-medium tabular-nums">{step.order}</span>
                )}
              </button>
              <button
                type="button"
                aria-current={active ? 'step' : undefined}
                data-testid={`orch-onboarding-step-${step.id}`}
                onClick={() => onSelectStep(step.id)}
                className={cn(
                  'min-w-0 flex-1 cursor-pointer truncate text-left text-[13px] leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xs',
                  active
                    ? 'font-medium text-foreground'
                    : done
                      ? 'text-muted-foreground'
                      : 'text-foreground'
                )}
              >
                {step.shortTitle}
              </button>
            </div>
          )
        })}
      </div>
    </section>
  )
}

export function OrchOnboardingGuide({
  onNavigateStep
}: OrchOnboardingGuideProps = {}): React.JSX.Element | null {
  const tr = useTranslate()
  const state = useOrchOnboardingStore()
  const progress = useMemo(() => getOrchOnboardingProgress(state), [state])

  useEffect(() => {
    const handleOpenEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ stepId?: unknown }>).detail
      const requested = isOrchOnboardingStepId(detail?.stepId) ? detail.stepId : undefined
      openOrchOnboardingModal(requested)
    }

    const handleStorage = (event: StorageEvent): void => {
      if (event.key === ORCH_ONBOARDING_STORAGE_KEY) {
        hydrateOrchOnboardingFromStorage({ preserveModalOpen: true })
      }
    }

    window.addEventListener(ORCH_OPEN_ONBOARDING_EVENT, handleOpenEvent)
    window.addEventListener('storage', handleStorage)
    return () => {
      window.removeEventListener(ORCH_OPEN_ONBOARDING_EVENT, handleOpenEvent)
      window.removeEventListener('storage', handleStorage)
    }
  }, [])

  const ORCH_ONBOARDING_STEPS = useMemo(localizedSteps, [tr])
  const activeStep = useMemo(
    () =>
      ORCH_ONBOARDING_STEPS.find((step) => step.id === state.activeStepId) ??
      ORCH_ONBOARDING_STEPS[0]!,
    [state.activeStepId, ORCH_ONBOARDING_STEPS]
  )
  const activeStepIndex = ORCH_ONBOARDING_STEPS.findIndex((step) => step.id === activeStep.id)
  const activeDone = state.completedSteps[activeStep.id]
  const ActiveIcon = STEP_ICONS[activeStep.id]

  const workspaceSteps = useMemo(
    () => ORCH_ONBOARDING_STEPS.filter((step) => step.section === 'workspace'),
    [ORCH_ONBOARDING_STEPS]
  )
  const workflowSteps = useMemo(
    () => ORCH_ONBOARDING_STEPS.filter((step) => step.section === 'workflows'),
    [ORCH_ONBOARDING_STEPS]
  )

  const handleTryStep = useCallback(
    (stepId: OrchOnboardingStepId) => {
      markOrchOnboardingStepComplete(stepId, true)
      closeOrchOnboardingModal()
      if (onNavigateStep) {
        onNavigateStep(stepId)
      } else {
        executeOrchOnboardingStepAction(stepId)
      }
    },
    [onNavigateStep]
  )

  const handlePreviousStep = useCallback(() => {
    const prev = ORCH_ONBOARDING_STEPS[Math.max(0, activeStepIndex - 1)]
    if (prev) {
      setOrchOnboardingActiveStep(prev.id)
    }
  }, [activeStepIndex])

  const handleNextStep = useCallback(() => {
    const next =
      ORCH_ONBOARDING_STEPS[Math.min(ORCH_ONBOARDING_STEPS.length - 1, activeStepIndex + 1)]
    if (next) {
      setOrchOnboardingActiveStep(next.id)
    }
  }, [activeStepIndex])

  return (
    <>
      {!state.dismissed ? (
        <div
          className="pointer-events-auto fixed right-4 bottom-9 z-40 hidden md:block"
          data-testid="orch-onboarding-dock-host"
        >
          {state.collapsed ? (
            <div
              data-testid="orch-onboarding-launcher"
              className="flex items-center gap-1 rounded-full border border-border bg-card/95 p-1 pl-2.5 text-card-foreground shadow-floating backdrop-blur-sm"
            >
              <button
                type="button"
                data-testid="orch-onboarding-expand-dock"
                onClick={() => setOrchOnboardingCollapsed(false)}
                className="flex cursor-pointer items-center gap-2 rounded-full py-0.5 pr-1 text-xs font-medium text-foreground transition-colors hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <OnboardingProgressRing done={progress.done} total={progress.total} />
                <span>{tr('orch.onboarding.gettingStarted', "Getting started")}</span>
                <Badge
                  variant={progress.allComplete ? 'success' : 'secondary'}
                  className="h-4 px-1.5 text-[10px] tabular-nums"
                  data-testid="orch-onboarding-progress-pill"
                >
                  {progress.done}/{progress.total}
                </Badge>
                <ChevronUp className="size-3.5 text-muted-foreground" />
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={tr('orch.onboarding.openFullInteractiveGuide', "Open full interactive guide")}
                title={tr('orch.onboarding.openFullInteractiveGuide', "Open full interactive guide")}
                data-testid="orch-onboarding-open-modal-btn"
                onClick={() => openOrchOnboardingModal()}
                className="size-6 rounded-full text-muted-foreground hover:text-foreground"
              >
                <Maximize2 className="size-3" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={tr('orch.onboarding.dismissGettingStartedGuide', "Dismiss getting started guide")}
                title={tr('orch.onboarding.dismiss', "Dismiss")}
                data-testid="orch-onboarding-dismiss-launcher"
                onClick={() => dismissOrchOnboarding()}
                className="size-6 rounded-full text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </Button>
            </div>
          ) : (
            <Card
              size="notice"
              data-testid="orch-onboarding-dock"
              className="w-[336px] overflow-hidden rounded-xl border border-border bg-card/98 text-card-foreground shadow-floating backdrop-blur-sm"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <OnboardingProgressRing done={progress.done} total={progress.total} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {tr('orch.onboarding.orchV2Guide', "Orch v2 Guide")}
                      </span>
                      <Badge
                        variant={progress.allComplete ? 'success' : 'secondary'}
                        className="h-4 px-1.5 text-[10px] tabular-nums"
                        data-testid="orch-onboarding-dock-count"
                      >
                        {progress.done}/{progress.total}
                      </Badge>
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={tr('orch.onboarding.openFullInteractiveGuide', "Open full interactive guide")}
                    title={tr('orch.onboarding.openFullGuide', "Open full guide")}
                    data-testid="orch-onboarding-dock-expand-modal"
                    onClick={() => openOrchOnboardingModal()}
                    className="size-6 text-muted-foreground hover:text-foreground"
                  >
                    <Maximize2 className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={tr('orch.onboarding.collapseGettingStartedCard', "Collapse getting started card")}
                    title={tr('orch.onboarding.collapse', "Collapse")}
                    data-testid="orch-onboarding-collapse-dock"
                    onClick={() => setOrchOnboardingCollapsed(true)}
                    className="size-6 text-muted-foreground hover:text-foreground"
                  >
                    <ChevronDown className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={tr('orch.onboarding.dismissGettingStartedGuide', "Dismiss getting started guide")}
                    title={tr('orch.onboarding.dismiss', "Dismiss")}
                    data-testid="orch-onboarding-dismiss-dock"
                    onClick={() => dismissOrchOnboarding()}
                    className="size-6 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              </div>

              <div className="px-3.5 pt-2.5 pb-1">
                <Progress
                  value={progress.percent}
                  className="h-1.5 bg-muted"
                  data-testid="orch-onboarding-dock-progress"
                />
              </div>

              <div className="max-h-[268px] space-y-0.5 overflow-y-auto px-2 py-1.5 scrollbar-sleek">
                {ORCH_ONBOARDING_STEPS.map((step) => {
                  const done = state.completedSteps[step.id]
                  return (
                    <div
                      key={step.id}
                      className="group flex items-center gap-2 rounded-md px-1.5 py-1.5 transition-colors hover:bg-accent/70"
                    >
                      <button
                        type="button"
                        aria-label={
                          done ? tr('orch.onboarding.markIncomplete', "Mark {{value0}} incomplete", { value0: step.title }) : tr('orch.onboarding.markComplete', "Mark {{value0}} complete", { value0: step.title })
                        }
                        aria-pressed={done}
                        data-testid={`orch-onboarding-dock-check-${step.id}`}
                        onClick={() => toggleOrchOnboardingStep(step.id)}
                        className={cn(
                          'flex size-4.5 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          done
                            ? 'border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500 dark:text-zinc-950'
                            : 'border-border bg-background text-muted-foreground hover:border-foreground/50'
                        )}
                      >
                        {done ? (
                          <Check className="size-2.5" strokeWidth={3} />
                        ) : (
                          <span className="text-[10px] font-medium tabular-nums">{step.order}</span>
                        )}
                      </button>
                      <button
                        type="button"
                        data-testid={`orch-onboarding-dock-step-${step.id}`}
                        onClick={() => openOrchOnboardingModal(step.id)}
                        className={cn(
                          'min-w-0 flex-1 cursor-pointer truncate text-left text-xs leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xs',
                          done ? 'text-muted-foreground line-through decoration-border' : 'font-medium text-foreground'
                        )}
                      >
                        {step.title}
                      </button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid={`orch-onboarding-dock-try-${step.id}`}
                        onClick={() => handleTryStep(step.id)}
                        className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        {tr('orch.onboarding.try', "Try")}
                        <ArrowUpRight className="size-3" />
                      </Button>
                    </div>
                  )
                })}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-border bg-muted/25 px-3 py-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="orch-onboarding-dock-mark-all"
                  onClick={() =>
                    progress.allComplete ? resetOrchOnboarding() : markAllOrchOnboardingComplete()
                  }
                  className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {progress.allComplete ? tr('orch.onboarding.resetGuide', "Reset guide") : tr('orch.onboarding.markAllComplete', "Mark all complete")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  data-testid="orch-onboarding-dock-open-guide"
                  onClick={() => openOrchOnboardingModal()}
                  className="h-6 gap-1 px-2.5 text-[11px]"
                >
                  <Compass className="size-3" />
                  {tr('orch.onboarding.openGuide', "Open guide")}
                </Button>
              </div>
            </Card>
          )}
        </div>
      ) : null}

      <Dialog
        open={state.modalOpen}
        onOpenChange={(open) => {
          if (open) {
            openOrchOnboardingModal()
          } else {
            closeOrchOnboardingModal()
          }
        }}
      >
        <DialogContent
          data-testid="orch-onboarding-modal"
          className="grid h-[min(680px,calc(100vh-2rem))] w-[min(940px,calc(100vw-2rem))] max-w-none grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-none"
        >
          <DialogHeader className="gap-2 border-b border-border px-6 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3 pr-8">
              <div className="flex items-center gap-2.5">
                <OnboardingProgressRing done={progress.done} total={progress.total} />
                <DialogTitle className="text-base font-semibold tracking-tight">
                  {tr('orch.onboarding.gettingStartedWithOrchV2', "Getting started with Orch v2")}
                </DialogTitle>
                <Badge
                  variant={progress.allComplete ? 'success' : 'secondary'}
                  className="text-[11px] tabular-nums"
                  data-testid="orch-onboarding-modal-progress-badge"
                >
                  {progress.allComplete
                    ? tr('orch.onboarding.allComplete', 'All {{total}} complete', {total: progress.total})
                    : tr('orch.onboarding.ofComplete', "{{value0}} of {{value1}} complete", { value0: progress.done, value1: progress.total })}
                </Badge>
              </div>
              <span className="text-xs tabular-nums text-muted-foreground">
                {progress.percent}%
              </span>
            </div>
            <DialogDescription className="text-xs text-muted-foreground">
              {tr('orch.onboarding.walkThroughOrchV2SSix', "Walk through Orch v2's six core multi-agent workflows and launch any surface in one click.")}
            </DialogDescription>
            <Progress
              value={progress.percent}
              className="h-1.5 bg-muted"
              data-testid="orch-onboarding-modal-progress"
            />
          </DialogHeader>

          <div className="grid min-h-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[248px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]">
            <nav
              aria-label={tr('orch.onboarding.orchOnboardingMilestones', "Orch onboarding milestones")}
              className="max-h-[180px] space-y-4 overflow-y-auto border-b border-border bg-muted/15 px-4 py-4 scrollbar-sleek md:max-h-none md:border-r md:border-b-0"
            >
              <MilestoneSectionGroup
                title={tr('orch.onboarding.workspaceTeam', "Workspace & Team")}
                steps={workspaceSteps}
                completedSteps={state.completedSteps}
                activeStepId={activeStep.id}
                onSelectStep={setOrchOnboardingActiveStep}
                onToggleStep={toggleOrchOnboardingStep}
              />
              <MilestoneSectionGroup
                title={tr('orch.onboarding.coreWorkflows', "Core Workflows")}
                steps={workflowSteps}
                completedSteps={state.completedSteps}
                activeStepId={activeStep.id}
                onSelectStep={setOrchOnboardingActiveStep}
                onToggleStep={toggleOrchOnboardingStep}
              />
            </nav>

            <section
              data-testid="orch-onboarding-detail"
              className="flex min-h-0 flex-col overflow-y-auto px-6 py-5 scrollbar-sleek"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="text-[11px] tabular-nums">
                    {tr('orch.onboarding.milestone', "Milestone")} {activeStep.order} {tr('orch.onboarding.of', "of")} {ORCH_ONBOARDING_STEPS.length}
                  </Badge>
                  {activeDone ? (
                    <Badge
                      variant="success"
                      className="gap-1 text-[11px]"
                      data-testid="orch-onboarding-detail-done-badge"
                    >
                      <Check className="size-3" />
                      {tr('orch.onboarding.completed', "Completed")}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={activeStepIndex <= 0}
                    data-testid="orch-onboarding-prev-step"
                    onClick={handlePreviousStep}
                    className="h-7 gap-1 px-2 text-xs"
                  >
                    <ArrowLeft className="size-3" />
                    {tr('orch.onboarding.prev', "Prev")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={activeStepIndex >= ORCH_ONBOARDING_STEPS.length - 1}
                    data-testid="orch-onboarding-next-step"
                    onClick={handleNextStep}
                    className="h-7 gap-1 px-2 text-xs"
                  >
                    {tr('orch.onboarding.next', "Next")}
                    <ArrowRight className="size-3" />
                  </Button>
                </div>
              </div>

              <div className="mt-4 flex items-start gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-foreground">
                  <ActiveIcon className="size-5" />
                </span>
                <div className="min-w-0">
                  <h3
                    className="text-lg font-semibold tracking-tight text-foreground"
                    data-testid="orch-onboarding-detail-title"
                  >
                    {activeStep.title}
                  </h3>
                  <p className="mt-0.5 text-sm text-muted-foreground">{activeStep.subtitle}</p>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-1.5">
                {activeStep.workflowBadges.map((label, idx) => (
                  <React.Fragment key={label}>
                    <Badge variant="secondary" className="rounded-md px-2 py-0.5 text-[11px]">
                      {label}
                    </Badge>
                    {idx < activeStep.workflowBadges.length - 1 ? (
                      <ArrowRight
                        className="size-3 text-muted-foreground/60"
                        aria-hidden="true"
                      />
                    ) : null}
                  </React.Fragment>
                ))}
              </div>

              <p className="mt-4 text-sm leading-relaxed text-foreground/90">
                {activeStep.description}
              </p>

              <div className="mt-5 rounded-lg border border-border bg-muted/25 p-4">
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                  {tr('orch.onboarding.keyTakeaways', "Key takeaways")}
                </div>
                <ul className="mt-2.5 space-y-2">
                  {activeStep.takeaways.map((item) => (
                    <li
                      key={item}
                      className="flex items-start gap-2.5 text-[13px] leading-snug text-foreground"
                    >
                      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="mt-4 rounded-md border border-border/70 bg-background px-3.5 py-2.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{tr('orch.onboarding.tip', "Tip:")} </span>
                {activeStep.tip}
              </div>

              <div className="mt-6 flex flex-wrap items-center gap-2.5">
                <Button
                  type="button"
                  variant="default"
                  size="toolbar"
                  data-testid={`orch-onboarding-try-${activeStep.id}`}
                  onClick={() => handleTryStep(activeStep.id)}
                  className="gap-1.5"
                >
                  {activeStep.actionLabel}
                  <ArrowUpRight className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="toolbar"
                  data-testid={`orch-onboarding-toggle-${activeStep.id}`}
                  onClick={() => toggleOrchOnboardingStep(activeStep.id)}
                  className="gap-1.5"
                >
                  <Check className="size-3.5" />
                  {activeDone ? tr('orch.onboarding.markIncompleteLabel', "Mark incomplete") : tr('orch.onboarding.markStepComplete', "Mark step complete")}
                </Button>
              </div>
            </section>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-6 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={progress.allComplete}
                data-testid="orch-onboarding-mark-all"
                onClick={() => markAllOrchOnboardingComplete()}
                className="h-7 gap-1.5 px-2.5 text-xs"
              >
                <Check className="size-3" />
                {tr('orch.onboarding.markAllComplete', "Mark all complete")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="orch-onboarding-reset"
                onClick={() => resetOrchOnboarding()}
                className="h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="size-3" />
                {tr('orch.onboarding.resetGuide', "Reset guide")}
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="orch-onboarding-dismiss-modal"
                onClick={() => dismissOrchOnboarding()}
                className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              >
                {tr('orch.onboarding.dismiss', "Dismiss")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="orch-onboarding-close-modal"
                onClick={() => closeOrchOnboardingModal()}
                className="h-7 px-3 text-xs"
              >
                {tr('orch.onboarding.close', "Close")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

export default OrchOnboardingGuide
