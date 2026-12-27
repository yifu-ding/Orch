import { translate } from '@/i18n/i18n'
import { useSyncExternalStore } from 'react'

export const ORCH_ONBOARDING_STORAGE_KEY = 'orch.v2.onboarding.v1'
export const ORCH_OPEN_ONBOARDING_EVENT = 'orch:open-onboarding'

export type OrchOnboardingStepId =
  | 'projects-goal'
  | 'team-roster'
  | 'rubric-night-mode'
  | 'assignment-board'
  | 'discussion-gates'
  | 'artifacts'

export type OrchOnboardingSectionId = 'workspace' | 'workflows'

export type OrchOnboardingStep = {
  id: OrchOnboardingStepId
  order: number
  section: OrchOnboardingSectionId
  title: string
  shortTitle: string
  subtitle: string
  description: string
  workflowBadges: readonly string[]
  takeaways: readonly string[]
  tip: string
  actionLabel: string
}

export function localizedSteps(): readonly OrchOnboardingStep[] {
  return [
  {
    id: 'projects-goal',
    order: 1,
    section: 'workspace',
    title: translate('orch.onboarding.steps.projectsGoal', "Projects & Goal"),
    shortTitle: translate('orch.onboarding.steps.projectsGoal', "Projects & Goal"),
    subtitle: translate('orch.onboarding.steps.switchWorkspacesInOneHubAnd', "Switch workspaces in one hub and anchor every run to a clear Goal."),
    description:
      translate('orch.onboarding.steps.hub', 'Use the top-left Multi-Project Hub switcher to move between active projects without restarting the server, or attach a new local workspace with an initial Goal saved to .orch/goal.md.'),
    workflowBadges: [translate('orch.onboarding.steps.topLeftHubSwitcher', "Top-left Hub Switcher"), translate('orch.onboarding.steps.addProjectBrowser', "Add Project Browser"), '.orch/goal.md'],
    takeaways: [
      translate('orch.onboarding.steps.switchBetweenMultipleOrchWorkspacesFrom', "Switch between multiple Orch workspaces from a single running service while keeping URLs reverse-proxy safe."),
      translate('orch.onboarding.steps.browseHostFoldersInAddProject', "Browse host folders in Add Project and define an initial Project Goal so Manager starts aligned."),
      translate('orch.onboarding.steps.revisitOrEditWorkspaceFilesLike', "Revisit or edit workspace files like .orch/golden.md and milestones.md anytime from Inspector or Files.")
    ],
    tip: translate('orch.onboarding.steps.yourInitialGoalIsPersistedIn', "Your initial Goal is persisted in .orch/goal.md and injected into Manager context automatically."),
    actionLabel: translate('orch.onboarding.steps.openAddProject', "Open Add Project")
  },
  {
    id: 'team-roster',
    order: 2,
    section: 'workspace',
    title: translate('orch.onboarding.steps.teamRosterModelCards', "Team Roster & Model Cards"),
    shortTitle: translate('orch.onboarding.steps.teamRosterModels', "Team Roster & Models"),
    subtitle: translate('orch.onboarding.steps.inspectPairedWorkersCriticsLiveJob', "Inspect paired Workers + Critics, live job waits, and immediate or queued model switches."),
    description:
      translate('orch.onboarding.steps.theLeftTeamRosterOrdersManager', "The left Team Roster orders Manager, Workers paired with Critics, and Support agents (including the Auxiliary Naming Model). Right-click any Model Card or open Agent Settings from the composer to inspect details, switch models with backup chains, or manage sessions."),
    workflowBadges: [translate('orch.onboarding.steps.managerWorkersCritics', "Manager -> Workers + Critics"), translate('orch.onboarding.steps.orangeWaitingJob', "Orange Waiting · Job"), translate('orch.onboarding.steps.switchmodelBackups', "SwitchModel + Backups")],
    takeaways: [
      translate('orch.onboarding.steps.workersWaitingOnBackgroundTasksShow', "Workers waiting on background tasks show an orange Waiting · Job status badge and resume automatically when jobs finish."),
      translate('orch.onboarding.steps.modelSwitchingConfirmsImmediateWhenIdle', "Model switching confirms Immediate (when idle) vs Queued after current turn (when busy) and lets you edit the backup failover chain."),
      translate('orch.onboarding.steps.configureTheSupportAuxiliaryNamingModel', "Configure the Support Auxiliary Naming Model to auto-name Assignments and inspect live Team Status from the roster header.")
    ],
    tip: translate('orch.onboarding.steps.closingAChatTabNeverStops', "Closing a chat tab never stops or closes the underlying agent—reopen it anytime from the Team Roster."),
    actionLabel: translate('orch.onboarding.steps.openManagerRoster', "Open Manager & Roster")
  },
  {
    id: 'rubric-night-mode',
    order: 3,
    section: 'workflows',
    title: translate('orch.onboarding.steps.rubricMindMapDayNightMode', "Rubric Mind-Map & Day / Night Mode"),
    shortTitle: translate('orch.onboarding.steps.rubricDayNight', "Rubric & Day/Night"),
    subtitle: translate('orch.onboarding.steps.coEditEvaluationCriteriaVisuallyAnd', "Co-edit evaluation criteria visually and switch between human approval and autonomous runs."),
    description:
      translate('orch.onboarding.steps.openTheRubricCenterTabTo', "Open the Rubric center tab to refine acceptance criteria with Manager in an interactive mind-map. Expand to fullscreen for complex trees and use Run Inspector to switch between Day Mode (human approval required) vs Night Mode (audited autonomous revisions)."),
    workflowBadges: [translate('orch.onboarding.steps.mindMapCoEditor', "Mind-Map Co-Editor"), translate('orch.onboarding.steps.fullscreenToggle', "Fullscreen Toggle"), translate('orch.onboarding.steps.dayApprovalNightAuto', "Day Approval / Night Auto")],
    takeaways: [
      translate('orch.onboarding.steps.useTabToAddAChild', "Use Tab to add a child criterion, Enter for a sibling, F2 or double-click to edit, and Fullscreen for spacious editing."),
      translate('orch.onboarding.steps.inDayModeManagerProposalsWait', "In Day Mode, Manager proposals wait for your explicit Approve or Reject before activating."),
      translate('orch.onboarding.steps.toggleNightModeInRunInspector', "Toggle Night Mode in Run Inspector to allow autonomous audited revisions with a revision reason.")
    ],
    tip: translate('orch.onboarding.steps.keyboardShortcutsInsideTheRubricMind', "Keyboard shortcuts inside the Rubric mind-map respect Cmd/Ctrl browser shortcuts like page refresh and tab switching."),
    actionLabel: translate('orch.onboarding.steps.openRubricMindMap', "Open Rubric Mind-Map")
  },
  {
    id: 'assignment-board',
    order: 4,
    section: 'workflows',
    title: translate('orch.onboarding.steps.assignmentBoardDAG', "Assignment Board (DAG)"),
    shortTitle: translate('orch.onboarding.steps.assignmentBoard', "Assignment Board"),
    subtitle: translate('orch.onboarding.steps.trackParallelAndSequentialWorkStages', "Track parallel and sequential work stages synced live from Manager."),
    description:
      translate('orch.onboarding.steps.theAssignmentBoardVisualizesTasksAnd', "The Assignment Board visualizes tasks and dependencies as parallel or sequential stages. Card statuses stay auto-synced with Manager updates, and manual \"+ New Assignment\" lets you choose whether to notify Manager immediately."),
    workflowBadges: [translate('orch.onboarding.steps.parallelSequentialDAG', "Parallel & Sequential DAG"), translate('orch.onboarding.steps.autoSyncedStatus', "Auto-Synced Status"), translate('orch.onboarding.steps.optionalNotifyManager', "Optional Notify Manager")],
    takeaways: [
      translate('orch.onboarding.steps.reorderCardsWithinBranchesOrAdjust', "Reorder cards within branches or adjust dependencies with conflict-safe flow revisions."),
      translate('orch.onboarding.steps.statusesUpdateLiveFromManagerUpsert', "Statuses update live from Manager upsert_assignment tool calls—no manual bookkeeping required."),
      translate('orch.onboarding.steps.toggleNotifyManagerWhenAddingA', "Toggle \"Notify Manager\" when adding a manual assignment to either brief Manager right away or save silently to the board.")
    ],
    tip: translate('orch.onboarding.steps.clickAnyAssignmentCardToInspect', "Click any assignment card to inspect linked Rubrics, Mirror comparisons, or open the assigned Worker chat."),
    actionLabel: translate('orch.onboarding.steps.openAssignmentBoard', "Open Assignment Board")
  },
  {
    id: 'discussion-gates',
    order: 5,
    section: 'workflows',
    title: translate('orch.onboarding.steps.discussionModeGates', "Discussion Mode & Gates"),
    shortTitle: translate('orch.onboarding.steps.discussionGates', "Discussion & Gates"),
    subtitle: translate('orch.onboarding.steps.answerNeedsYouQuestionsInlineOr', "Answer Needs you questions inline or step into a private Discussion with Manager."),
    description:
      translate('orch.onboarding.steps.wheneverManagerOrAWorkerCalls', "Whenever Manager or a Worker calls ask(), the question appears both in the top Needs you bar and inline in chat. Answer directly with an option or custom text, or click Discuss to refine the plan privately before applying."),
    workflowBadges: [translate('orch.onboarding.steps.needsYouBarInlineCard', "Needs You Bar + Inline Card"), translate('orch.onboarding.steps.privateDiscussion', "Private Discussion"), translate('orch.onboarding.steps.applyDiscussion', "Apply Discussion")],
    takeaways: [
      translate('orch.onboarding.steps.answerPendingQuestionsFromEitherThe', "Answer pending questions from either the top Needs you popover or the inline chat prompt card—both resolve immediately."),
      translate('orch.onboarding.steps.inDiscussionModeManagerCanEdit', "In Discussion Mode, Manager can edit docs and boards with you without dispatching premature worker messages."),
      translate('orch.onboarding.steps.clickApplyDiscussionWithOptionalClosing', "Click Apply Discussion (with optional closing instructions, or empty) to resume Live execution cleanly.")
    ],
    tip: translate('orch.onboarding.steps.pausingARunOpensAPAUSE', "Pausing a run opens a PAUSE gate without killing in-flight turns; messages you send while paused queue safely."),
    actionLabel: translate('orch.onboarding.steps.openInspectorDiscussion', "Open Inspector & Discussion")
  },
  {
    id: 'artifacts',
    order: 6,
    section: 'workflows',
    title: translate('orch.onboarding.steps.artifactsDeliverables', "Artifacts & Deliverables"),
    shortTitle: translate('orch.onboarding.steps.artifactsPreview', "Artifacts & Preview"),
    subtitle: translate('orch.onboarding.steps.pinKeyMarkdownReportsAndHTML', "Pin key Markdown reports and HTML deliverables for 1-click review."),
    description:
      translate('orch.onboarding.steps.markAnyMdOrHtmlFile', "Right-click any .md or .html file in the File Viewer or use + in Artifacts to mark it as an Artifact. Browse all marked deliverables in one dedicated view with formatted Markdown and safe HTML previews."),
    workflowBadges: [translate('orch.onboarding.steps.mdHtmlFiles', ".md & .html Files"), translate('orch.onboarding.steps.markAsArtifact', "★ Mark as Artifact"), translate('orch.onboarding.steps.artifactsPreviewLabel', "Artifacts Preview")],
    takeaways: [
      translate('orch.onboarding.steps.pin', 'Right-click any Markdown or HTML file in the right-panel File Viewer and choose "Mark as Artifact" to pin it to the project.'),
      translate('orch.onboarding.steps.openTheArtifactsTabToFilter', "Open the Artifacts tab to filter, preview, or jump back into the editor for any marked deliverable."),
      translate('orch.onboarding.steps.artifactMarkersPersistInOrchArtifacts', "Artifact markers persist in .orch/artifacts.json so your deliverables stay organized across refreshes and proxies.")
    ],
    tip: translate('orch.onboarding.steps.useTheMarkFileAsArtifact', "Use the \"+ Mark File as Artifact\" button in Artifacts or right-click a file in the File Viewer to curate deliverables without hunting through folders."),
    actionLabel: translate('orch.onboarding.steps.openArtifactsTab', "Open Artifacts Tab")
  }
] as const

}
export const ORCH_ONBOARDING_STEPS = localizedSteps()

export const ORCH_ONBOARDING_STEP_IDS: readonly OrchOnboardingStepId[] = ORCH_ONBOARDING_STEPS.map(
  (step) => step.id
)

export type OrchOnboardingPersistedState = {
  version: 1
  completedSteps: Record<OrchOnboardingStepId, boolean>
  activeStepId: OrchOnboardingStepId
  collapsed: boolean
  dismissed: boolean
  updatedAt: number
}

export type OrchOnboardingSnapshot = OrchOnboardingPersistedState & {
  modalOpen: boolean
}

export type OrchOnboardingProgress = {
  done: number
  total: number
  percent: number
  allComplete: boolean
  nextIncompleteStepId: OrchOnboardingStepId
}

type Listener = () => void

const listeners = new Set<Listener>()

function createEmptyCompletedSteps(): Record<OrchOnboardingStepId, boolean> {
  return {
    'projects-goal': false,
    'team-roster': false,
    'rubric-night-mode': false,
    'assignment-board': false,
    'discussion-gates': false,
    artifacts: false
  }
}

export function isOrchOnboardingStepId(value: unknown): value is OrchOnboardingStepId {
  return (
    typeof value === 'string' &&
    ORCH_ONBOARDING_STEP_IDS.includes(value as OrchOnboardingStepId)
  )
}

export function getDefaultOrchOnboardingState(): OrchOnboardingPersistedState {
  return {
    version: 1,
    completedSteps: createEmptyCompletedSteps(),
    activeStepId: 'projects-goal',
    collapsed: true,
    dismissed: false,
    updatedAt: 0
  }
}

function normalizePersistedState(raw: unknown): OrchOnboardingPersistedState {
  const defaults = getDefaultOrchOnboardingState()
  if (!raw || typeof raw !== 'object') {
    return defaults
  }
  const record = raw as Partial<OrchOnboardingPersistedState>
  const completedSteps = createEmptyCompletedSteps()
  if (record.completedSteps && typeof record.completedSteps === 'object') {
    const incoming = record.completedSteps as Partial<Record<OrchOnboardingStepId, unknown>>
    for (const id of ORCH_ONBOARDING_STEP_IDS) {
      completedSteps[id] = Boolean(incoming[id])
    }
  }
  return {
    version: 1,
    completedSteps,
    activeStepId: isOrchOnboardingStepId(record.activeStepId)
      ? record.activeStepId
      : defaults.activeStepId,
    collapsed: typeof record.collapsed === 'boolean' ? record.collapsed : defaults.collapsed,
    dismissed: typeof record.dismissed === 'boolean' ? record.dismissed : defaults.dismissed,
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0
  }
}

export function readOrchOnboardingFromStorage(): OrchOnboardingPersistedState {
  if (typeof window === 'undefined' || !window.localStorage) {
    return getDefaultOrchOnboardingState()
  }
  try {
    const raw = window.localStorage.getItem(ORCH_ONBOARDING_STORAGE_KEY)
    if (!raw) {
      return getDefaultOrchOnboardingState()
    }
    return normalizePersistedState(JSON.parse(raw))
  } catch {
    return getDefaultOrchOnboardingState()
  }
}

function writeOrchOnboardingToStorage(state: OrchOnboardingPersistedState): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return
  }
  try {
    window.localStorage.setItem(ORCH_ONBOARDING_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota or private-mode write failures.
  }
}

let currentSnapshot: OrchOnboardingSnapshot = {
  ...readOrchOnboardingFromStorage(),
  modalOpen: false
}

function emitChange(): void {
  for (const listener of listeners) {
    listener()
  }
}

function updateSnapshot(
  updater: (prev: OrchOnboardingSnapshot) => OrchOnboardingSnapshot,
  persist = true
): OrchOnboardingSnapshot {
  const next = updater(currentSnapshot)
  currentSnapshot = next
  if (persist) {
    const persisted: OrchOnboardingPersistedState = {
      version: 1,
      completedSteps: { ...next.completedSteps },
      activeStepId: next.activeStepId,
      collapsed: next.collapsed,
      dismissed: next.dismissed,
      updatedAt: next.updatedAt
    }
    writeOrchOnboardingToStorage(persisted)
  }
  emitChange()
  return currentSnapshot
}

export function getOrchOnboardingProgress(
  state: Pick<OrchOnboardingPersistedState, 'completedSteps'>
): OrchOnboardingProgress {
  const total = ORCH_ONBOARDING_STEPS.length
  let done = 0
  let firstIncomplete: OrchOnboardingStepId | null = null
  for (const step of ORCH_ONBOARDING_STEPS) {
    if (state.completedSteps[step.id]) {
      done += 1
    } else if (firstIncomplete === null) {
      firstIncomplete = step.id
    }
  }
  return {
    done,
    total,
    percent: total > 0 ? Math.round((done / total) * 100) : 0,
    allComplete: done === total,
    nextIncompleteStepId: firstIncomplete ?? ORCH_ONBOARDING_STEPS[0]!.id
  }
}

export function getOrchOnboardingSnapshot(): OrchOnboardingSnapshot {
  return currentSnapshot
}

export function subscribeOrchOnboarding(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useOrchOnboardingStore(): OrchOnboardingSnapshot {
  return useSyncExternalStore(
    subscribeOrchOnboarding,
    getOrchOnboardingSnapshot,
    getOrchOnboardingSnapshot
  )
}

export function hydrateOrchOnboardingFromStorage(options?: {
  preserveModalOpen?: boolean
}): OrchOnboardingSnapshot {
  const persisted = readOrchOnboardingFromStorage()
  return updateSnapshot(
    (prev) => ({
      ...persisted,
      modalOpen: options?.preserveModalOpen ? prev.modalOpen : false
    }),
    false
  )
}

export function setOrchOnboardingActiveStep(stepId: OrchOnboardingStepId): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => ({
    ...prev,
    activeStepId: stepId,
    updatedAt: Date.now()
  }))
}

export function markOrchOnboardingStepComplete(
  stepId: OrchOnboardingStepId,
  complete = true
): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => {
    if (prev.completedSteps[stepId] === complete) {
      return prev
    }
    return {
      ...prev,
      completedSteps: {
        ...prev.completedSteps,
        [stepId]: complete
      },
      updatedAt: Date.now()
    }
  })
}

export function toggleOrchOnboardingStep(stepId: OrchOnboardingStepId): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => ({
    ...prev,
    completedSteps: {
      ...prev.completedSteps,
      [stepId]: !prev.completedSteps[stepId]
    },
    updatedAt: Date.now()
  }))
}

export function markAllOrchOnboardingComplete(): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => {
    const completedSteps = createEmptyCompletedSteps()
    for (const id of ORCH_ONBOARDING_STEP_IDS) {
      completedSteps[id] = true
    }
    return {
      ...prev,
      completedSteps,
      updatedAt: Date.now()
    }
  })
}

export function resetOrchOnboarding(): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => ({
    version: 1,
    completedSteps: createEmptyCompletedSteps(),
    activeStepId: 'projects-goal',
    collapsed: false,
    dismissed: false,
    modalOpen: prev.modalOpen,
    updatedAt: Date.now()
  }))
}

export function setOrchOnboardingCollapsed(collapsed: boolean): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => ({
    ...prev,
    collapsed,
    dismissed: false,
    updatedAt: Date.now()
  }))
}

export function dismissOrchOnboarding(): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => ({
    ...prev,
    dismissed: true,
    modalOpen: false,
    updatedAt: Date.now()
  }))
}

export function openOrchOnboardingModal(stepId?: OrchOnboardingStepId): OrchOnboardingSnapshot {
  return updateSnapshot((prev) => {
    const progress = getOrchOnboardingProgress(prev)
    const targetStep =
      stepId && isOrchOnboardingStepId(stepId)
        ? stepId
        : progress.allComplete
          ? prev.activeStepId
          : progress.nextIncompleteStepId
    return {
      ...prev,
      dismissed: false,
      activeStepId: targetStep,
      modalOpen: true,
      updatedAt: Date.now()
    }
  })
}

export function closeOrchOnboardingModal(): OrchOnboardingSnapshot {
  return updateSnapshot(
    (prev) => ({
      ...prev,
      modalOpen: false
    }),
    false
  )
}

export function requestOpenOrchOnboarding(stepId?: OrchOnboardingStepId): void {
  if (typeof window === 'undefined') {
    return
  }
  window.dispatchEvent(
    new CustomEvent<{ stepId?: OrchOnboardingStepId }>(ORCH_OPEN_ONBOARDING_EVENT, {
      detail: stepId ? { stepId } : undefined
    })
  )
}
