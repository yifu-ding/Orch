import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { firstOpenFileById } from '@/store/slices/editor/tabs/workspace-editor-files'
import { useAppStoreFieldsWhen } from '@/store/use-app-store-keys'
import { scheduleParkedEditorModelDisposal } from '../editor/model-lifetime/retention/parked-editor-model-disposal'
import {
  EDITOR_PARK_SCOPE_ATTR,
  hasActiveDiffCommentDraft,
  useHasActiveDiffCommentDraft
} from '../diff-comments/active-diff-comment-drafts'
import {
  hasEditorFrameFlush,
  hasPendingEditorBufferChange
} from '@/store/slices/editor/buffers/editor-pending-flush'
import { ArtifactMark } from '../artifacts/ArtifactMark'
import { isArtifactPath } from '@/web/orch-bridge/orch-artifacts-api'
import { EditorRevealFlash } from './editor-reveal/EditorRevealFlash'
import { PaneCard } from './panel/PaneCard'
import { RecoverableRenderErrorBoundary } from '../error-boundaries/RecoverableRenderErrorBoundary'
import { useUnparkedEditorSlotPresence } from '../terminal/workbench/unparked-editor-slot-presence'
import { projectForWorktreePathOrId } from '@/web/orch-bridge/orch-hub-store'
import {
  openOrchAgentChatById,
  openOrchCenterViewTab,
  openOrchWorkspaceFileTab,
  ORCH_VIEW_ENTITY_PREFIX,
  parseOrchCenterViewEntityId,
  type ParsedOrchCenterView
} from '@/web/orch-ui/orch-tab-actions'
import { parseOwnedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'

export function resolveOrchCenterView(
  activeFileId: string,
  openFilePath?: string | null
): ParsedOrchCenterView | null {
  if (activeFileId.startsWith(ORCH_VIEW_ENTITY_PREFIX)) {
    const parsed = parseOrchCenterViewEntityId(activeFileId)
    if (parsed) return parsed
  }
  if (openFilePath && openFilePath.startsWith(ORCH_VIEW_ENTITY_PREFIX)) {
    const parsed = parseOrchCenterViewEntityId(openFilePath)
    if (parsed) return parsed
  }
  const owned = parseOwnedEditorFileId(activeFileId)
  if (owned?.filePath?.startsWith(ORCH_VIEW_ENTITY_PREFIX)) {
    const parsed = parseOrchCenterViewEntityId(owned.filePath)
    if (parsed) return parsed
  }
  return null
}

const EditorPanel = lazy(() => import('../editor/EditorPanel'))
const OrchAssignmentBoardTab = lazy(() =>
  import('@/web/orch-ui/phase2/OrchAssignmentBoardTab').then((m) => ({
    default: m.OrchAssignmentBoardTab
  }))
)
const OrchRubricTab = lazy(() =>
  import('@/web/orch-ui/phase2/OrchRubricTab').then((m) => ({
    default: m.OrchRubricTab
  }))
)
const OrchMirrorTab = lazy(() =>
  import('@/web/orch-ui/phase2/OrchMirrorTab').then((m) => ({
    default: m.OrchMirrorTab
  }))
)
const OrchMessageLogTab = lazy(() =>
  import('@/web/orch-ui/phase2/OrchMessageLogTab').then((m) => ({
    default: m.OrchMessageLogTab
  }))
)

// Park overflow background Monaco code/diff editors quickly (15s) to bound renderer memory.
const HIDDEN_EDITOR_PARK_DELAY_MS = 15_000
// Keep stateful viewers (media, images, TipTap, CSV) and the most recently hidden Monaco panes warm for 60s.
const STATEFUL_HIDDEN_EDITOR_PARK_DELAY_MS = 60_000

type HiddenEditor = {
  viewStateId: string
  newer: HiddenEditor | null
  older: HiddenEditor | null
  notify: () => void
}

let newest: HiddenEditor | null = null
const alwaysFalse = (): boolean => false
const noopUnsubscribe = (): void => {}

// Only the two most recently hidden panes stay warm. A mount or removal moves at most one other pane across that boundary.
function registerHiddenMonacoScope(viewStateId: string, notify: () => void): () => void {
  const entry: HiddenEditor = { viewStateId, notify, newer: null, older: newest }
  if (newest) {
    newest.newer = entry
  }
  newest = entry
  entry.older?.older?.notify()
  return () => {
    const promoted = newest === entry || newest?.older === entry ? newest?.older?.older : null
    if (entry.newer) {
      entry.newer.older = entry.older
    } else {
      newest = entry.older
    }
    if (entry.older) {
      entry.older.newer = entry.newer
    }
    promoted?.notify()
  }
}

function hasActiveMediaPlayback(slotNode: HTMLDivElement | null): boolean {
  if (!slotNode) {
    return false
  }
  for (const media of slotNode.querySelectorAll<HTMLMediaElement>('audio, video')) {
    if (!media.paused && !media.ended) {
      return true
    }
  }
  return false
}

function canSafelyParkHiddenEditor(
  fileId: string,
  viewStateId: string,
  slotNode: HTMLDivElement | null
): boolean {
  const state = useAppStore.getState()
  // Never unmount a live plugin custom-editor iframe, actively playing media, unsent review comment draft, or unflushed/dirty editor.
  if (
    hasActiveDiffCommentDraft(viewStateId) ||
    hasActiveMediaPlayback(slotNode) ||
    hasEditorFrameFlush(state, fileId) ||
    hasPendingEditorBufferChange(state, fileId)
  ) {
    return false
  }
  const openFile = firstOpenFileById(state.openFiles, fileId)
  return !openFile?.isDirty
}

type TabGroupEditorSlotProps = {
  worktreeId: string
  activeFileId: string
  activeViewStateId: string
  isVisible: boolean
  isFocused: boolean
  markdownAnnotationsEnabled: boolean
  attachEditorFileDropOwner: (node: HTMLDivElement | null) => void
}

export function TabGroupEditorSlot({
  worktreeId,
  activeFileId,
  activeViewStateId,
  isVisible,
  isFocused,
  markdownAnnotationsEnabled,
  attachEditorFileDropOwner
}: TabGroupEditorSlotProps): React.JSX.Element | null {
  const t = useTranslate()
  const [parked, setParked] = useState(!isVisible)
  // Keep split-layout release blocked until parked Monaco model disposal settles on the next tick.
  const [disposalSettled, setDisposalSettled] = useState(!isVisible)
  const hasMountedEditorRef = useRef(isVisible)
  const slotNodeRef = useRef<HTMLDivElement | null>(null)
  const attachSlotNode = useCallback(
    (node: HTMLDivElement | null) => {
      slotNodeRef.current = node
      attachEditorFileDropOwner(node)
    },
    [attachEditorFileDropOwner]
  )
  const shouldTrackParking = !isVisible && !parked
  const hasDiffCommentDraft = useHasActiveDiffCommentDraft(
    shouldTrackParking ? activeViewStateId : null
  )
  const isDirty = useAppStoreFieldsWhen(
    shouldTrackParking,
    ['openFiles'],
    (state) => firstOpenFileById(state.openFiles, activeFileId)?.isDirty === true,
    false
  )
  const openFilePath = useAppStoreFieldsWhen(
    isVisible,
    ['openFiles'],
    (state) => firstOpenFileById(state.openFiles, activeFileId)?.filePath,
    undefined
  )
  const openRelativePath = useAppStoreFieldsWhen(
    isVisible,
    ['openFiles'],
    (state) => firstOpenFileById(state.openFiles, activeFileId)?.relativePath,
    undefined
  )
  const resolvedOpenFilePath =
    openFilePath ??
    firstOpenFileById(useAppStore.getState().openFiles, activeFileId)?.filePath
  const orchCenterView = resolveOrchCenterView(activeFileId, resolvedOpenFilePath)
  const relativePath = orchCenterView ? undefined : openRelativePath
  const trackMonaco = shouldTrackParking && !isDirty && !hasDiffCommentDraft
  const subscribeWarmScope = useCallback(
    (notify: () => void) => {
      if (
        !trackMonaco ||
        !slotNodeRef.current?.querySelector('[data-editor-monaco-surface="true"]')
      ) {
        return noopUnsubscribe
      }
      return registerHiddenMonacoScope(activeViewStateId, notify)
    },
    [activeViewStateId, trackMonaco]
  )
  const isWarmMru = useSyncExternalStore(
    subscribeWarmScope,
    () =>
      trackMonaco &&
      (newest?.viewStateId === activeViewStateId ||
        newest?.older?.viewStateId === activeViewStateId),
    alwaysFalse
  )

  if (isVisible && (parked || disposalSettled)) {
    if (parked) {
      setParked(false)
    }
    if (disposalSettled) {
      setDisposalSettled(false)
    }
  }

  useUnparkedEditorSlotPresence(worktreeId, isVisible || !parked || !disposalSettled)

  useEffect(() => {
    if (!parked) {
      hasMountedEditorRef.current = true
    }
  }, [parked])

  useEffect(() => {
    if (!shouldTrackParking || isDirty || hasDiffCommentDraft) {
      return
    }
    const slotNode = slotNodeRef.current
    if (hasActiveMediaPlayback(slotNode)) {
      return
    }
    // Only confirmed Monaco code/diff views outside the MRU warm set use the short 15s parking delay.
    const isConfirmedMonacoSurface = Boolean(
      slotNode?.querySelector('[data-editor-monaco-surface="true"]')
    )
    const hasOpenFindWidget = Boolean(slotNode?.querySelector('.find-widget.visible'))
    const delayMs =
      !isConfirmedMonacoSurface || isWarmMru || hasOpenFindWidget
        ? STATEFUL_HIDDEN_EDITOR_PARK_DELAY_MS
        : HIDDEN_EDITOR_PARK_DELAY_MS
    const timer = window.setTimeout(() => {
      if (canSafelyParkHiddenEditor(activeFileId, activeViewStateId, slotNodeRef.current)) {
        setParked(true)
      }
    }, delayMs)
    return () => {
      window.clearTimeout(timer)
    }
  }, [activeFileId, activeViewStateId, hasDiffCommentDraft, isDirty, isWarmMru, shouldTrackParking])

  useEffect(() => {
    if (isVisible || !parked || !hasMountedEditorRef.current) {
      return
    }
    if (orchCenterView) {
      setDisposalSettled(true)
      return
    }
    return scheduleParkedEditorModelDisposal(activeFileId, () => setDisposalSettled(true))
  }, [activeFileId, isVisible, orchCenterView, parked])

  if (!isVisible && parked) {
    return null
  }

  if (orchCenterView) {
    const project = projectForWorktreePathOrId(worktreeId)
    return (
      <div
        ref={attachSlotNode}
        {...{ [EDITOR_PARK_SCOPE_ATTR]: activeViewStateId }}
        data-orch-center-view={orchCenterView.kind}
        className={isVisible ? 'absolute inset-0 flex min-h-0 min-w-0' : 'hidden'}
      >
        <PaneCard surfaceClassName="bg-background">
          <RecoverableRenderErrorBoundary
            boundaryId={`tab-slot.${activeViewStateId}`}
            surface="editor"
            resetKey={`${activeViewStateId}:${activeFileId}`}
          >
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                  {t('auto.components.tab.group.TabGroupPanel.814fb04c43', 'Loading view...')}
                </div>
              }
            >
              {orchCenterView.kind === 'board' ? (
                <OrchAssignmentBoardTab
                  projectId={project?.id}
                  onOpenRubric={(assignmentId) => {
                    openOrchCenterViewTab('rubrics', { project, targetId: assignmentId })
                  }}
                  onOpenMirror={(opts) => {
                    openOrchCenterViewTab('mirror', {
                      project,
                      targetId: opts?.workerId,
                      assignmentId: opts?.assignmentId
                    })
                  }}
                  onOpenFile={(relPath) => openOrchWorkspaceFileTab(relPath, { project })}
                  onOpenAgentChat={(agentId) => openOrchAgentChatById(agentId, project)}
                />
              ) : orchCenterView.kind === 'rubrics' ? (
                <OrchRubricTab
                  projectId={project?.id}
                  initialAssignmentId={orchCenterView.targetId}
                  onOpenAssignmentBoard={() => {
                    openOrchCenterViewTab('board', { project })
                  }}
                />
              ) : orchCenterView.kind === 'mirror' ? (
                <OrchMirrorTab
                  projectId={project?.id}
                  initialWorkerId={orchCenterView.targetId}
                  initialAssignmentId={orchCenterView.assignmentId}
                  onOpenFile={(relPath) => openOrchWorkspaceFileTab(relPath, { project })}
                  onOpenAgentChat={(agentId) => openOrchAgentChatById(agentId, project)}
                  onOpenAssignmentBoard={() => openOrchCenterViewTab('board', { project })}
                />
              ) : (
                <OrchMessageLogTab
                  projectId={project?.id}
                  initialAgentFilter={orchCenterView.targetId}
                  onOpenAgentChat={(agentId) => openOrchAgentChatById(agentId, project)}
                />
              )}
            </Suspense>
          </RecoverableRenderErrorBoundary>
        </PaneCard>
      </div>
    )
  }

  const artifactProject = isArtifactPath(relativePath) ? projectForWorktreePathOrId(worktreeId) : null

  // Why: capture the drop before Monaco so the file opens as a tab here.
  return (
    <div
      ref={attachSlotNode}
      {...{ [EDITOR_PARK_SCOPE_ATTR]: activeViewStateId }}
      className={isVisible ? 'absolute inset-0 flex min-h-0 min-w-0' : 'hidden'}
    >
      <PaneCard surfaceClassName="bg-editor-surface">
        {artifactProject && relativePath && (
          <ArtifactMark key={JSON.stringify([artifactProject.id, relativePath])}
            project={artifactProject.id} path={relativePath} />
        )}
        <RecoverableRenderErrorBoundary
          boundaryId={`tab-slot.${activeViewStateId}`}
          surface="editor"
          resetKey={`${activeViewStateId}:${activeFileId}`}
        >
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                {t('auto.components.tab.group.TabGroupPanel.814fb04c43', 'Loading editor...')}
              </div>
            }
          >
            <EditorPanel
              activeFileId={activeFileId}
              activeViewStateId={activeViewStateId}
              isVisible={isVisible}
              isCmdSaveOwner={isFocused}
              markdownAnnotationsEnabled={markdownAnnotationsEnabled}
            />
          </Suspense>
        </RecoverableRenderErrorBoundary>
        <EditorRevealFlash viewStateId={activeViewStateId} />
      </PaneCard>
    </div>
  )
}
