import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../../shared/workspace/identity/floating-workspace-id'
import { useAppStore } from '../../../../store/index'
import { armFloatingPanelReclaimIntent } from '@/store/workspaces/floating/floating-workspace-focus-reclaim'
import { isFloatingWorkspacePanelFocused } from '@/components/floating-terminal/workspace/floating-workspace-terminal-actions'
import { selectFloatingVisibleTabCount } from '@/store/workspaces/floating/floating-workspace-panel-selector'
import { hasSplitLandingGroup } from '@/store/slices/tabs/split-landing-groups'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { getOrchHubSnapshot } from '@/web/orch-bridge/orch-hub-store'

function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

/** Capture panel ownership before prompts/removal blur it; run the captured reaction only after the close lands. */
export function captureWorkspaceEmptiedReaction(worktreeId: string): () => void {
  // Emptying the floating panel retains keyboard ownership; emptying a worktree leaves that worktree.
  if (worktreeId === FLOATING_TERMINAL_WORKTREE_ID) {
    // A focused floating browser page counts: its <webview> is the panel's activeElement.
    const panelOwned = isFloatingWorkspacePanelFocused()
    return () => {
      if (panelOwned && selectFloatingVisibleTabCount(useAppStore.getState()) === 0) {
        armFloatingPanelReclaimIntent()
      }
    }
  }
  return () => leaveWorktreeIfEmpty(worktreeId)
}

function leaveWorktreeIfEmpty(worktreeId: string): void {
  const state = useAppStore.getState()
  if (state.activeWorktreeId !== worktreeId) {
    return
  }
  if (isOrchWebMode() && getOrchHubSnapshot().activeProject) {
    // Keep activeWorktreeId bound to the selected Orch project when the last tab closes;
    // TabGroupPanel renders the Orch empty landing inside the workspace instead of clearing it.
    return
  }
  // Why: split-group closes bypass legacy Terminal.tsx; deselect the emptied worktree here or the window goes blank instead of landing.
  if (
    state.reconcileWorktreeTabModel(worktreeId).renderableTabCount === 0 &&
    !hasSplitLandingGroup(state, worktreeId)
  ) {
    state.setActiveWorktree(null)
  }
}
