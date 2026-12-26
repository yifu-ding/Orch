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

export const ORCH_ONBOARDING_STEPS: readonly OrchOnboardingStep[] = [
  {
    id: 'projects-goal',
    order: 1,
    section: 'workspace',
    title: 'Projects & Goal',
    shortTitle: 'Projects & Goal',
    subtitle: 'Switch workspaces in one hub and anchor every run to a clear Goal.',
    description:
      'Use the top-left Multi-Project Hub switcher to move between active projects without restarting the server, or attach a new local workspace with an initial Goal saved to .orch/goal.md.',
    workflowBadges: ['Top-left Hub Switcher', 'Add Project Browser', '.orch/goal.md'],
    takeaways: [
      'Switch between multiple Orch workspaces from a single running service while keeping URLs reverse-proxy safe.',
      'Browse host folders in Add Project and define an initial Project Goal so Manager starts aligned.',
      'Revisit or edit workspace files like .orch/golden.md and milestones.md anytime from Inspector or Files.'
    ],
    tip: 'Your initial Goal is persisted in .orch/goal.md and injected into Manager context automatically.',
    actionLabel: 'Open Add Project'
  },
  {
    id: 'team-roster',
    order: 2,
    section: 'workspace',
    title: 'Team Roster & Model Cards',
    shortTitle: 'Team Roster & Models',
    subtitle: 'Inspect paired Workers + Critics, live job waits, and immediate or queued model switches.',
    description:
      'The left Team Roster orders Manager, Workers paired with Critics, and Support agents (including the Auxiliary Naming Model). Right-click any Model Card or click its Info icon to inspect details, switch models with backup chains, or manage sessions.',
    workflowBadges: ['Manager -> Workers + Critics', 'Orange Waiting · Job', 'SwitchModel + Backups'],
    takeaways: [
      'Workers waiting on background tasks show an orange Waiting · Job status badge and resume automatically when jobs finish.',
      'Model switching confirms Immediate (when idle) vs Queued after current turn (when busy) and lets you edit the backup failover chain.',
      'Configure the Support Auxiliary Naming Model to auto-name Assignments and inspect live Team Status from the roster header.'
    ],
    tip: 'Closing a chat tab never stops or closes the underlying agent—reopen it anytime from the Team Roster.',
    actionLabel: 'Open Manager & Roster'
  },
  {
    id: 'rubric-night-mode',
    order: 3,
    section: 'workflows',
    title: 'Rubric Mind-Map & Day / Night Mode',
    shortTitle: 'Rubric & Day/Night',
    subtitle: 'Co-edit evaluation criteria visually and switch between human approval and autonomous runs.',
    description:
      'Open the Rubric center tab to refine acceptance criteria with Manager in an interactive mind-map. Expand to fullscreen for complex trees and toggle Day Mode (human approval required) vs Night Mode (audited autonomous revisions).',
    workflowBadges: ['Mind-Map Co-Editor', 'Fullscreen Toggle', 'Day Approval / Night Auto'],
    takeaways: [
      'Use Tab to add a child criterion, Enter for a sibling, F2 or double-click to edit, and Fullscreen for spacious editing.',
      'In Day Mode, Manager proposals wait for your explicit Approve or Reject before activating.',
      'Toggle Night Mode directly in the Rubric toolbar to allow autonomous audited revisions with a revision reason.'
    ],
    tip: 'Keyboard shortcuts inside the Rubric mind-map respect Cmd/Ctrl browser shortcuts like page refresh and tab switching.',
    actionLabel: 'Open Rubric Mind-Map'
  },
  {
    id: 'assignment-board',
    order: 4,
    section: 'workflows',
    title: 'Assignment Board (DAG)',
    shortTitle: 'Assignment Board',
    subtitle: 'Track parallel and sequential work stages synced live from Manager.',
    description:
      'The Assignment Board visualizes tasks and dependencies as parallel or sequential stages. Card statuses stay auto-synced with Manager updates, and manual "+ New Assignment" lets you choose whether to notify Manager immediately.',
    workflowBadges: ['Parallel & Sequential DAG', 'Auto-Synced Status', 'Optional Notify Manager'],
    takeaways: [
      'Reorder cards within branches or adjust dependencies with conflict-safe flow revisions.',
      'Statuses update live from Manager upsert_assignment tool calls—no manual bookkeeping required.',
      'Toggle "Notify Manager" when adding a manual assignment to either brief Manager right away or save silently to the board.'
    ],
    tip: 'Click any assignment card to inspect linked Rubrics, Mirror comparisons, or open the assigned Worker chat.',
    actionLabel: 'Open Assignment Board'
  },
  {
    id: 'discussion-gates',
    order: 5,
    section: 'workflows',
    title: 'Discussion Mode & Gates',
    shortTitle: 'Discussion & Gates',
    subtitle: 'Answer Needs you questions inline or step into a private Discussion with Manager.',
    description:
      'Whenever Manager or a Worker calls ask(), the question appears both in the top Needs you bar and inline in chat. Answer directly with an option or custom text, or click Discuss to refine the plan privately before applying.',
    workflowBadges: ['Needs You Bar + Inline Card', 'Private Discussion', 'Apply Discussion'],
    takeaways: [
      'Answer pending questions from either the top Needs you popover or the inline chat prompt card—both resolve immediately.',
      'In Discussion Mode, Manager can edit docs and boards with you without dispatching premature worker messages.',
      'Click Apply Discussion (with optional closing instructions, or empty) to resume Live execution cleanly.'
    ],
    tip: 'Pausing a run opens a PAUSE gate without killing in-flight turns; messages you send while paused queue safely.',
    actionLabel: 'Open Inspector & Discussion'
  },
  {
    id: 'artifacts',
    order: 6,
    section: 'workflows',
    title: 'Artifacts & Deliverables',
    shortTitle: 'Artifacts & Preview',
    subtitle: 'Pin key Markdown reports and HTML deliverables for 1-click review.',
    description:
      'Mark any .md or .html file as an Artifact directly from the editor header or the Artifacts page. Browse all marked deliverables in one dedicated view with formatted Markdown and safe HTML previews.',
    workflowBadges: ['.md & .html Files', '★ Mark as Artifact', 'Artifacts Preview'],
    takeaways: [
      'Click "Mark as Artifact" in the top-right bar of any Markdown or HTML editor tab to pin it to the project.',
      'Open the Artifacts tab to filter, preview, or jump back into the editor for any marked deliverable.',
      'Artifact markers persist in .orch/artifacts.json so your deliverables stay organized across refreshes and proxies.'
    ],
    tip: 'Use the "+ Mark File as Artifact" picker inside the Artifacts tab to curate reports without hunting through folders.',
    actionLabel: 'Open Artifacts Tab'
  }
] as const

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
