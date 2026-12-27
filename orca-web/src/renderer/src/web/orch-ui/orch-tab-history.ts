import { useEffect, useSyncExternalStore } from 'react'
import { useAppStore } from '@/store'
import type { TopLevelView } from '../../../../shared/ui-chrome/ui-chrome-types'
import type { Tab, TabContentType } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import {
  getOrchHubSnapshot,
  subscribeOrchHubStore,
  switchOrchHubProject,
  worktreeIdForOrchProject,
  type OrchHubProject,
  type OrchHubStoreSnapshot
} from '../orch-bridge/orch-hub-store'
import {
  ORCH_VIEW_ENTITY_PREFIX,
  openOrchAgentChatById,
  openOrchCenterViewTab,
  openOrchWorkspaceFileTab,
  parseOrchCenterViewEntityId,
  parseOrchChatSessionTarget
} from './orch-tab-actions'

export const MAX_ORCH_TAB_HISTORY = 60

export type OrchTabHistoryEntry = {
  key: string
  activeView: TopLevelView
  worktreeId: string | null
  groupId?: string | null
  tabId?: string | null
  contentType?: TabContentType | null
  entityId?: string | null
  filePath?: string | null
  relativePath?: string | null
  projectId?: string | null
}

type OrchTabHistorySnapshot = {
  canGoBack: boolean
  canGoForward: boolean
}

type AppStoreState = ReturnType<typeof useAppStore.getState>

export function isOrchWebMode(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return Boolean(w.__ORCH_WEB_SHELL__ || w.__ORCA_WEB_CLIENT__)
}

let entries: OrchTabHistoryEntry[] = []
let currentIndex = -1
let isReplaying = false
let subscribed = false
let snapshot: OrchTabHistorySnapshot = { canGoBack: false, canGoForward: false }
const listeners = new Set<() => void>()

function findProjectForEntry(
  entry: Pick<OrchTabHistoryEntry, 'projectId' | 'worktreeId' | 'entityId'>,
  hubSnap: OrchHubStoreSnapshot
): OrchHubProject | null {
  const parsedChat = parseOrchChatSessionTarget(entry.entityId)
  if (parsedChat) {
    const byChat = hubSnap.projects.find((p) => p.id === parsedChat.projectId)
    if (byChat) return byChat
  }
  if (entry.projectId) {
    const byId = hubSnap.projects.find((p) => p.id === entry.projectId)
    if (byId) return byId
  }
  if (entry.worktreeId) {
    const byWorktree = hubSnap.projects.find(
      (p) => worktreeIdForOrchProject(p) === entry.worktreeId || p.workspace === entry.worktreeId
    )
    if (byWorktree) return byWorktree
  }
  return null
}

function captureCurrentEntry(
  state: AppStoreState,
  hubSnap: OrchHubStoreSnapshot
): OrchTabHistoryEntry | null {
  const activeView = state.activeView
  if (!activeView) return null

  if (activeView !== 'terminal') {
    return {
      key: `view:${activeView}`,
      activeView,
      worktreeId: state.activeWorktreeId ?? null
    }
  }

  const worktreeId = state.activeWorktreeId
  if (!worktreeId) return null

  const groups = state.groupsByWorktree?.[worktreeId] ?? []
  const activeGroupId = state.activeGroupIdByWorktree?.[worktreeId] ?? null
  const activeGroup =
    (activeGroupId ? groups.find((g) => g.id === activeGroupId) : undefined) ?? groups[0] ?? null
  const tabs = state.unifiedTabsByWorktree?.[worktreeId] ?? []
  const activeTabId = activeGroup?.activeTabId ?? null
  const activeTab = activeTabId ? tabs.find((t) => t.id === activeTabId) : null

  const matchedProject = hubSnap.projects.find(
    (p) => worktreeIdForOrchProject(p) === worktreeId || p.workspace === worktreeId
  )

  if (activeTab) {
    const parsedChat = parseOrchChatSessionTarget(activeTab.entityId)
    const projectId = matchedProject?.id ?? parsedChat?.projectId ?? null
    if (activeTab.contentType === 'editor') {
      const parsedView = parseOrchCenterViewEntityId(activeTab.entityId)
      if (parsedView) {
        return {
          key: `tab:${worktreeId}:orch-view:${activeTab.entityId}`,
          activeView: 'terminal',
          worktreeId,
          groupId: activeTab.groupId ?? activeGroup?.id ?? null,
          tabId: activeTab.id,
          contentType: 'editor',
          entityId: activeTab.entityId,
          projectId
        }
      }
      const openFile = (state.openFiles ?? []).find(
        (f) => f.id === activeTab.entityId || f.filePath === activeTab.entityId
      )
      const filePath = openFile?.filePath ?? activeTab.entityId
      const relativePath = openFile?.relativePath ?? null
      return {
        key: `tab:${worktreeId}:editor:${filePath}`,
        activeView: 'terminal',
        worktreeId,
        groupId: activeTab.groupId ?? activeGroup?.id ?? null,
        tabId: activeTab.id,
        contentType: 'editor',
        entityId: activeTab.entityId,
        filePath,
        relativePath,
        projectId
      }
    }

    if (activeTab.contentType === 'agent-session') {
      return {
        key: `tab:${worktreeId}:agent:${activeTab.entityId}`,
        activeView: 'terminal',
        worktreeId,
        groupId: activeTab.groupId ?? activeGroup?.id ?? null,
        tabId: activeTab.id,
        contentType: 'agent-session',
        entityId: activeTab.entityId,
        projectId
      }
    }

    return {
      key: `tab:${worktreeId}:${activeTab.contentType}:${activeTab.id}:${activeTab.entityId}`,
      activeView: 'terminal',
      worktreeId,
      groupId: activeTab.groupId ?? activeGroup?.id ?? null,
      tabId: activeTab.id,
      contentType: activeTab.contentType,
      entityId: activeTab.entityId,
      projectId
    }
  }

  // Fallback for editor selection without unified tab entry (e.g., partial hydration/tests).
  if (state.activeTabTypeByWorktree?.[worktreeId] === 'editor') {
    const activeFileId = state.activeFileIdByWorktree?.[worktreeId]
    if (activeFileId) {
      const openFile = (state.openFiles ?? []).find(
        (f) => f.id === activeFileId || f.filePath === activeFileId
      )
      const parsedView = parseOrchCenterViewEntityId(activeFileId)
      const filePath = openFile?.filePath ?? activeFileId
      return {
        key: parsedView
          ? `tab:${worktreeId}:orch-view:${activeFileId}`
          : `tab:${worktreeId}:editor:${filePath}`,
        activeView: 'terminal',
        worktreeId,
        groupId: activeGroup?.id ?? null,
        tabId: null,
        contentType: 'editor',
        entityId: activeFileId,
        filePath: parsedView ? null : filePath,
        relativePath: parsedView ? null : (openFile?.relativePath ?? null),
        projectId: matchedProject?.id ?? null
      }
    }
  }

  // If the worktree currently has open tabs but none is active yet, treat as transient.
  if (tabs.length > 0) {
    return null
  }

  return {
    key: `worktree:${worktreeId}`,
    activeView: 'terminal',
    worktreeId,
    projectId: matchedProject?.id ?? null
  }
}

function findOpenTabForEntry(entry: OrchTabHistoryEntry, state: AppStoreState): Tab | null {
  if (!entry.worktreeId) return null
  const tabs = state.unifiedTabsByWorktree?.[entry.worktreeId] ?? []
  if (tabs.length === 0) return null
  if (entry.tabId) {
    const byId = tabs.find((t) => t.id === entry.tabId)
    if (byId) return byId
  }
  if (entry.entityId && entry.contentType && entry.contentType !== 'terminal') {
    const byEntity = tabs.find(
      (t) => t.contentType === entry.contentType && t.entityId === entry.entityId
    )
    if (byEntity) return byEntity
  }
  return null
}

function isProjectStillPresent(
  entry: OrchTabHistoryEntry,
  state: AppStoreState,
  hubSnap: OrchHubStoreSnapshot
): boolean {
  if (!entry.worktreeId) return false
  if (hubSnap.projects.length > 0 || hubSnap.loaded) {
    const project = findProjectForEntry(entry, hubSnap)
    if (project) return true
    // If entry belonged to an Orch project and that project is no longer in hub, it was removed.
    if (entry.projectId || entry.worktreeId.includes('::')) {
      return false
    }
  }
  const hasTabs = (state.unifiedTabsByWorktree?.[entry.worktreeId] ?? []).length > 0
  if (hasTabs || state.activeWorktreeId === entry.worktreeId) return true
  for (const worktrees of Object.values(state.worktreesByRepo ?? {})) {
    if (worktrees?.some((wt) => wt.id === entry.worktreeId)) return true
  }
  return false
}

function canResolveEntry(
  entry: OrchTabHistoryEntry,
  state: AppStoreState,
  hubSnap: OrchHubStoreSnapshot
): boolean {
  if (entry.activeView !== 'terminal') {
    return true
  }
  if (!entry.worktreeId) {
    return false
  }
  if (!isProjectStillPresent(entry, state, hubSnap)) {
    return false
  }

  // If the tab is still open in that worktree, it is directly activatable.
  const openTab = findOpenTabForEntry(entry, state)
  if (openTab) {
    return true
  }

  // Worktree-level entry without a specific tab.
  if (!entry.tabId && !entry.entityId) {
    return true
  }

  // Closed tab: check if it is a recoverable Orch surface.
  const project = findProjectForEntry(entry, hubSnap)
  if (!project) {
    return false
  }

  if (entry.contentType === 'editor') {
    const parsedView = parseOrchCenterViewEntityId(entry.entityId)
    if (parsedView) {
      return true
    }
    const targetPath = entry.relativePath || entry.filePath || entry.entityId || ''
    if (targetPath && !targetPath.startsWith(ORCH_VIEW_ENTITY_PREFIX)) {
      return true
    }
    return false
  }

  if (entry.contentType === 'agent-session') {
    const parsedChat = parseOrchChatSessionTarget(entry.entityId)
    if (!parsedChat || parsedChat.projectId !== project.id) {
      return false
    }
    return project.roster.some(
      (m) => m.id === parsedChat.agentId && (!m.lifecycle || m.lifecycle === 'open')
    )
  }

  // Closed ephemeral terminal tabs or unknown tabs are unrecoverable.
  return false
}

function findNextValidIndex(
  direction: -1 | 1,
  state: AppStoreState,
  hubSnap: OrchHubStoreSnapshot
): number | null {
  const activeKey = entries[currentIndex]?.key ?? null
  for (let i = currentIndex + direction; i >= 0 && i < entries.length; i += direction) {
    const candidate = entries[i]
    if (!candidate) continue
    if (activeKey && candidate.key === activeKey) continue
    if (canResolveEntry(candidate, state, hubSnap)) {
      return i
    }
  }
  return null
}

function recomputeSnapshotAndEmit(): void {
  const state = useAppStore.getState()
  const hubSnap = getOrchHubSnapshot()
  const nextCanGoBack = findNextValidIndex(-1, state, hubSnap) !== null
  const nextCanGoForward = findNextValidIndex(1, state, hubSnap) !== null
  if (snapshot.canGoBack !== nextCanGoBack || snapshot.canGoForward !== nextCanGoForward) {
    snapshot = { canGoBack: nextCanGoBack, canGoForward: nextCanGoForward }
    for (const listener of listeners) {
      listener()
    }
  }
}

function pushEntry(entry: OrchTabHistoryEntry): void {
  const head = entries[currentIndex]
  if (head && head.key === entry.key) {
    // Keep tabId/groupId fresh if the same logical surface was reopened under a new tab id.
    entries[currentIndex] = entry
    recomputeSnapshotAndEmit()
    return
  }

  const next = entries.slice(0, currentIndex + 1)
  next.push(entry)
  if (next.length > MAX_ORCH_TAB_HISTORY) {
    next.splice(0, next.length - MAX_ORCH_TAB_HISTORY)
  }
  entries = next
  currentIndex = entries.length - 1
  recomputeSnapshotAndEmit()
}

function handleStoreChange(): void {
  if (isReplaying) return
  const state = useAppStore.getState()
  const hubSnap = getOrchHubSnapshot()
  const captured = captureCurrentEntry(state, hubSnap)
  if (captured) {
    pushEntry(captured)
  } else {
    recomputeSnapshotAndEmit()
  }
}

function ensureSubscribed(): void {
  if (subscribed) return
  subscribed = true
  useAppStore.subscribe(() => {
    handleStoreChange()
  })
  subscribeOrchHubStore(() => {
    recomputeSnapshotAndEmit()
  })
  const initial = captureCurrentEntry(useAppStore.getState(), getOrchHubSnapshot())
  if (initial) {
    pushEntry(initial)
  }
}

function activateEntry(entry: OrchTabHistoryEntry, entryIndex: number): boolean {
  const state = useAppStore.getState()
  const hubSnap = getOrchHubSnapshot()
  if (!canResolveEntry(entry, state, hubSnap)) {
    return false
  }

  if (entry.activeView !== 'terminal') {
    state.setActiveView(entry.activeView)
    return true
  }

  const worktreeId = entry.worktreeId
  if (!worktreeId) return false

  const project = findProjectForEntry(entry, hubSnap)
  if (project && project.id !== hubSnap.activeProjectId) {
    void switchOrchHubProject(project.id).catch(() => {})
  }

  const openTab = findOpenTabForEntry(entry, state)
  if (openTab) {
    if (state.activeView !== 'terminal') {
      state.setActiveView('terminal')
    }
    if (state.activeWorktreeId !== worktreeId) {
      state.setActiveWorktree(worktreeId)
    }
    if (openTab.groupId && typeof state.focusGroup === 'function') {
      state.focusGroup(worktreeId, openTab.groupId)
    }
    if (typeof state.activateTab === 'function') {
      state.activateTab(openTab.id, { worktreeId })
    }
    return true
  }

  if (!entry.tabId && !entry.entityId) {
    if (state.activeView !== 'terminal') {
      state.setActiveView('terminal')
    }
    if (state.activeWorktreeId !== worktreeId) {
      state.setActiveWorktree(worktreeId)
    }
    return true
  }

  if (!project) return false

  if (entry.contentType === 'editor') {
    const parsedView = parseOrchCenterViewEntityId(entry.entityId)
    if (parsedView) {
      openOrchCenterViewTab(parsedView.kind, {
        project,
        targetId: parsedView.targetId,
        assignmentId: parsedView.assignmentId,
        activate: true
      })
      const refreshed = captureCurrentEntry(useAppStore.getState(), getOrchHubSnapshot())
      if (refreshed && refreshed.key === entry.key) {
        entries[entryIndex] = refreshed
      }
      return true
    }
    const targetPath = entry.relativePath || entry.filePath || entry.entityId || ''
    if (targetPath && !targetPath.startsWith(ORCH_VIEW_ENTITY_PREFIX)) {
      openOrchWorkspaceFileTab(targetPath, { project })
      const refreshed = captureCurrentEntry(useAppStore.getState(), getOrchHubSnapshot())
      if (refreshed && refreshed.key === entry.key) {
        entries[entryIndex] = refreshed
      }
      return true
    }
    return false
  }

  if (entry.contentType === 'agent-session') {
    const parsedChat = parseOrchChatSessionTarget(entry.entityId)
    if (!parsedChat || parsedChat.projectId !== project.id) {
      return false
    }
    const stillInRoster = project.roster.some(
      (m) => m.id === parsedChat.agentId && (!m.lifecycle || m.lifecycle === 'open')
    )
    if (!stillInRoster) {
      return false
    }
    openOrchAgentChatById(parsedChat.agentId, project)
    const refreshed = captureCurrentEntry(useAppStore.getState(), getOrchHubSnapshot())
    if (refreshed && refreshed.key === entry.key) {
      entries[entryIndex] = refreshed
    }
    return true
  }

  return false
}

function navigate(direction: -1 | 1): boolean {
  ensureSubscribed()
  const state = useAppStore.getState()
  const hubSnap = getOrchHubSnapshot()
  const targetIndex = findNextValidIndex(direction, state, hubSnap)
  if (targetIndex === null) {
    recomputeSnapshotAndEmit()
    return false
  }
  const targetEntry = entries[targetIndex]
  if (!targetEntry) {
    return false
  }

  const prevReplaying = isReplaying
  isReplaying = true
  try {
    const ok = activateEntry(targetEntry, targetIndex)
    if (!ok) {
      return false
    }
    currentIndex = targetIndex
    return true
  } finally {
    isReplaying = prevReplaying
    recomputeSnapshotAndEmit()
  }
}

export function goBackOrchTabHistory(): boolean {
  return navigate(-1)
}

export function goForwardOrchTabHistory(): boolean {
  return navigate(1)
}

function subscribeSnapshot(listener: () => void): () => void {
  ensureSubscribed()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): OrchTabHistorySnapshot {
  ensureSubscribed()
  return snapshot
}

export function useOrchTabHistory(): {
  canGoBack: boolean
  canGoForward: boolean
  goBack: () => boolean
  goForward: () => boolean
} {
  const snap = useSyncExternalStore(subscribeSnapshot, getSnapshot, getSnapshot)
  useEffect(() => {
    ensureSubscribed()
    if (entries.length === 0) {
      const captured = captureCurrentEntry(useAppStore.getState(), getOrchHubSnapshot())
      if (captured) {
        pushEntry(captured)
      }
    }
  }, [])
  return {
    canGoBack: snap.canGoBack,
    canGoForward: snap.canGoForward,
    goBack: goBackOrchTabHistory,
    goForward: goForwardOrchTabHistory
  }
}

export function resetOrchTabHistoryForTests(options?: { seedCurrent?: boolean }): void {
  ensureSubscribed()
  entries = []
  currentIndex = -1
  isReplaying = false
  if (options?.seedCurrent) {
    const captured = captureCurrentEntry(useAppStore.getState(), getOrchHubSnapshot())
    if (captured) {
      entries = [captured]
      currentIndex = 0
    }
  }
  snapshot = { canGoBack: false, canGoForward: false }
  for (const listener of listeners) {
    listener()
  }
}

export function getOrchTabHistoryDebugStateForTests(): {
  entries: readonly OrchTabHistoryEntry[]
  index: number
} {
  return { entries: entries.slice(), index: currentIndex }
}

ensureSubscribed()
