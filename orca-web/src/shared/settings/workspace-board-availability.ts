/** Main-owned Workspace board rollout state; only the profile loader writes it. */
export type WorkspaceBoardRolloutSettings = {
  /** Frozen at first load: existing profiles keep the Workspace board; new ones never see it. */
  workspaceBoardAvailable?: boolean
}

/**
 * Fail-open: only a profile the loader stamped as new hides the board, so a settings record
 * that lacks the stamp (a paired web client, an older host) keeps today's board.
 */
export function isWorkspaceBoardAvailable(
  settings: WorkspaceBoardRolloutSettings | null | undefined
): boolean {
  return isOrchWorkspaceBoard() || settings?.workspaceBoardAvailable !== false
}

export function isOrchWorkspaceBoard(): boolean {
  if (typeof window === 'undefined') return false
  const shell = window as Window & { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return !!(shell.__ORCH_WEB_SHELL__ || shell.__ORCA_WEB_CLIENT__ ||
    shell.location?.pathname?.endsWith('/web-index.html'))
}
