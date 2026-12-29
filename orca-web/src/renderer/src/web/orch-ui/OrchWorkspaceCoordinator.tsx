import { useTalkSounds } from './TalkSounds'
import React, { useEffect, useRef } from 'react'
import { useAppStore } from '@/store'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  refreshOrchHubWorkspaces,
  toOrcaRepo,
  toOrcaWorktree,
  useOrchHubStore,
  worktreeIdForOrchProject
} from '../orch-bridge/orch-hub-store'
import { OrchAddProjectModal } from './OrchAddProjectModal'
import { OrchProjectSetupCard } from './OrchProjectSetupCard'
import {
  closeOrchAgentTabs,
  ensureOrchProjectActiveInStore,
  openOrchAgentChatTab
} from './orch-tab-actions'

export function OrchWorkspaceCoordinator(): React.JSX.Element {
  const { loaded, activeProject, stateSnapshotsByProject } = useOrchHubStore()
  useTalkSounds(stateSnapshotsByProject)
  const hydrationSucceeded = useAppStoreKey('hydrationSucceeded')
  const activeWorktreeId = useAppStoreKey('activeWorktreeId')
  const worktreesByRepo = useAppStoreKey('worktreesByRepo')
  const autoOpenedProjectsRef = useRef(new Set<string>())
  const hydratedCommentsProjectsRef = useRef(new Set<string>())
  const lastSyncedProjectIdRef = useRef<string | null>(null)

  useEffect(() => {
    void refreshOrchHubWorkspaces()
  }, [])

  // Hydrate persisted review comments from backend (when controller supports /api/review-comments)
  // without ever clobbering existing browser localStorage comments when the backend returns empty.
  useEffect(() => {
    if (!loaded || !hydrationSucceeded || !activeProject) {
      return
    }
    const projectId = activeProject.id
    if (hydratedCommentsProjectsRef.current.has(projectId)) {
      return
    }
    hydratedCommentsProjectsRef.current.add(projectId)
    const worktreeId = worktreeIdForOrchProject(activeProject)
    void window.api?.worktrees
      ?.listDetected?.({ repoId: projectId })
      .then((res) => {
        const detected = res?.worktrees?.find((wt) => wt.id === worktreeId)
        const comments = detected?.diffComments
        if (!Array.isArray(comments) || comments.length === 0) return
        const state = useAppStore.getState()
        const list = state.worktreesByRepo[projectId] ?? []
        const idx = list.findIndex((wt) => wt.id === worktreeId)
        if (idx < 0) return
        const existing = list[idx]!
        if ((existing.diffComments?.length ?? 0) >= comments.length) return
        const nextList = list.slice()
        nextList[idx] = { ...existing, diffComments: comments }
        useAppStore.setState({
          worktreesByRepo: {
            ...state.worktreesByRepo,
            [projectId]: nextList
          }
        })
      })
      .catch(() => {})
  }, [loaded, hydrationSucceeded, activeProject])

  useEffect(() => {
    if (!loaded || !hydrationSucceeded || !activeProject) {
      return
    }
    const worktreeId = worktreeIdForOrchProject(activeProject)
    const repoWorktrees = worktreesByRepo[activeProject.id] ?? []
    const worktreeMissing = !repoWorktrees.some((wt) => wt.id === worktreeId)

    if (worktreeMissing) {
      const state = useAppStore.getState()
      const hasRepo = state.repos.some((r) => r.id === activeProject.id)
      useAppStore.setState({
        ...(hasRepo ? {} : { repos: [...state.repos, toOrcaRepo(activeProject)] }),
        worktreesByRepo: {
          ...state.worktreesByRepo,
          [activeProject.id]: [...repoWorktrees, toOrcaWorktree(activeProject)]
        }
      })
    }

    if (
      lastSyncedProjectIdRef.current !== activeProject.id ||
      activeWorktreeId !== worktreeId ||
      worktreeMissing
    ) {
      lastSyncedProjectIdRef.current = activeProject.id
      ensureOrchProjectActiveInStore(activeProject)
    }

    if (autoOpenedProjectsRef.current.has(activeProject.id)) {
      return
    }
    const existingTabs = useAppStore.getState().unifiedTabsByWorktree[worktreeId] ?? []
    if (existingTabs.length === 0 && activeProject.roster.length > 0) {
      autoOpenedProjectsRef.current.add(activeProject.id)
      const primary =
        activeProject.roster.find((m) => m.role === 'manager') ?? activeProject.roster[0]!
      openOrchAgentChatTab(activeProject, primary, { activate: true })
    } else if (existingTabs.length > 0) {
      autoOpenedProjectsRef.current.add(activeProject.id)
    }
  }, [loaded, hydrationSucceeded, activeProject, activeWorktreeId, worktreesByRepo])

  // Prune any open orch:<projectId>:<agentId> chat tabs when an agent is removed via API/SSE/another client.
  useEffect(() => {
    if (!loaded || !hydrationSucceeded || !activeProject) {
      return
    }
    const hasAuthoritativeRoster =
      Boolean(stateSnapshotsByProject[activeProject.id]) || activeProject.roster.length > 0
    if (!hasAuthoritativeRoster) {
      return
    }
    const liveIds = new Set(activeProject.roster.map((member) => member.id))
    const prefix = `orch:${activeProject.id}:`
    const worktreeId = worktreeIdForOrchProject(activeProject)
    const state = useAppStore.getState()
    const tabs = state.unifiedTabsByWorktree[worktreeId] ?? []
    const staleAgentIds: string[] = []
    for (const tab of tabs) {
      if (tab.contentType !== 'agent-session' || !tab.entityId.startsWith(prefix)) {
        continue
      }
      const agentId = tab.entityId.slice(prefix.length)
      if (agentId && !liveIds.has(agentId)) {
        staleAgentIds.push(agentId)
      }
    }
    if (staleAgentIds.length > 0) {
      closeOrchAgentTabs(activeProject.id, staleAgentIds)
    }
  }, [loaded, hydrationSucceeded, activeProject, stateSnapshotsByProject])

  return (
    <>
      <OrchAddProjectModal />
      <OrchProjectSetupCard />
    </>
  )
}
