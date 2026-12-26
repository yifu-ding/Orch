import { useSyncExternalStore } from 'react'
import { createListenerSet } from '../../../../../../shared/collections/listener-set'

let open = false
const listeners = createListenerSet()

/** Mirrors the sidebar's board panel state for controls outside it (the app rail's board button). */
export function setWorkspaceBoardOpenState(next: boolean): void {
  if (next === open) {
    return
  }
  open = next
  listeners.notify()
}

const getOpen = (): boolean => open

export function useWorkspaceBoardOpenState(): boolean {
  return useSyncExternalStore(listeners.subscribe, getOpen, getOpen)
}

export const TOGGLE_WORKSPACE_BOARD_EVENT = 'orca:toggle-workspace-board'
export const CLOSE_WORKSPACE_BOARD_EVENT = 'orca:close-workspace-board'

export function toggleWorkspaceBoard(): void {
  window.dispatchEvent(new Event(TOGGLE_WORKSPACE_BOARD_EVENT))
}

export function closeWorkspaceBoard(): void {
  window.dispatchEvent(new Event(CLOSE_WORKSPACE_BOARD_EVENT))
}
