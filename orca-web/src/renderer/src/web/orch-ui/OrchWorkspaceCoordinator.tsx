import React, { useEffect, useRef } from 'react'
import { useAppStore } from '@/store'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  refreshOrchHubWorkspaces,
  useOrchHubStore,
  worktreeIdForOrchProject
} from '../orch-bridge/orch-hub-store'
import { OrchAddProjectModal } from './OrchAddProjectModal'
import { ensureOrchProjectActiveInStore, openOrchAgentChatTab } from './orch-tab-actions'

export function OrchWorkspaceCoordinator(): React.JSX.Element {
  const { loaded, activeProject } = useOrchHubStore()
  const hydrationSucceeded = useAppStoreKey('hydrationSucceeded')
  const autoOpenedProjectsRef = useRef(new Set<string>())
  const lastSyncedProjectIdRef = useRef<string | null>(null)

  useEffect(() => {
    void refreshOrchHubWorkspaces()
  }, [])

  useEffect(() => {
    if (!loaded || !hydrationSucceeded || !activeProject) {
      return
    }
    const worktreeId = worktreeIdForOrchProject(activeProject)
    if (lastSyncedProjectIdRef.current !== activeProject.id) {
      lastSyncedProjectIdRef.current = activeProject.id
      ensureOrchProjectActiveInStore(activeProject)
    }
    if (autoOpenedProjectsRef.current.has(activeProject.id)) {
      return
    }
    const existingTabs = useAppStore.getState().unifiedTabsByWorktree[worktreeId] ?? []
    if (existingTabs.length === 0 && activeProject.roster.length > 0) {
      autoOpenedProjectsRef.current.add(activeProject.id)
      const manager =
        activeProject.roster.find((m) => m.role === 'manager') ?? activeProject.roster[0]!
      openOrchAgentChatTab(activeProject, manager, { activate: true })
    } else if (existingTabs.length > 0) {
      autoOpenedProjectsRef.current.add(activeProject.id)
    }
  }, [loaded, hydrationSucceeded, activeProject])

  return <OrchAddProjectModal />
}
