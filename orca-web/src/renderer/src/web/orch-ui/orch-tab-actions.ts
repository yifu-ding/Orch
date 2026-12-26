import { useAppStore } from '@/store'
import { openStructuredAgentSessionProvisionalTab } from '@/lib/agent-session/launch/structured-agent-session-launch-surface'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import {
  worktreeIdForOrchProject,
  type OrchHubProject
} from '../orch-bridge/orch-hub-store'
import { applyOrchLayoutCommand } from '../orch-bridge/orch-layout-host'
import {
  formatOrchAgentTabTitle,
  mapOrchBackendToOrcaAgent,
  orchSessionId,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'

export const OPEN_ORCH_ADD_PROJECT_EVENT = 'orch:open-add-project'

export function requestOpenOrchAddProjectModal(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_ORCH_ADD_PROJECT_EVENT))
  }
}

export function ensureOrchProjectActiveInStore(project: OrchHubProject): string {
  const worktreeId = worktreeIdForOrchProject(project)
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  if (state.activeWorktreeId !== worktreeId) {
    state.setActiveWorktree(worktreeId)
  }
  return worktreeId
}

export function openOrchAgentChatTab(
  project: OrchHubProject,
  member: OrchRosterMember,
  options?: { activate?: boolean }
): void {
  const worktreeId = ensureOrchProjectActiveInStore(project)
  const sessionId = orchSessionId(project.id, member.id)
  const agent = mapOrchBackendToOrcaAgent(member.backend)
  const tab = openStructuredAgentSessionProvisionalTab({
    worktreeId,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    sessionId,
    agent,
    activate: options?.activate !== false
  })
  const title = formatOrchAgentTabTitle(member)
  applyOrchLayoutCommand({
    type: 'renameTab',
    workspace: worktreeId,
    tabId: tab.id,
    kind: 'custom',
    title
  })
  const state = useAppStore.getState()
  if (typeof state.setTabCustomTitle === 'function') {
    state.setTabCustomTitle(tab.id, title)
  }
}

export function getFocusedOrchAgentId(project: OrchHubProject | null): string | null {
  if (!project) return null
  const worktreeId = worktreeIdForOrchProject(project)
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal' || state.activeWorktreeId !== worktreeId) {
    return null
  }
  const activeGroupId = state.activeGroupIdByWorktree[worktreeId]
  const groups = state.groupsByWorktree[worktreeId] ?? []
  const group = groups.find((g) => g.id === activeGroupId) ?? groups[0]
  const activeTabId = group?.activeTabId
  if (!activeTabId) return null
  const tabs = state.unifiedTabsByWorktree[worktreeId] ?? []
  const tab = tabs.find((t) => t.id === activeTabId)
  if (!tab?.entityId) return null
  const prefix = `orch:${project.id}:`
  return tab.entityId.startsWith(prefix) ? tab.entityId.slice(prefix.length) : null
}
