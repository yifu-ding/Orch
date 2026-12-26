import { Files, MessageSquareX } from 'lucide-react'
import { ContextMenuItem } from '@/components/ui/context-menu'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { isEditorTabContentType, isVirtualEditorFile } from '@/store/slices/editor/tabs/editor-tab-content-type'

type TabState = Pick<AppState, 'unifiedTabsByWorktree' | 'openFiles'>

export function orchCloseTargets(state: TabState, anchorId: string, kind: 'saved' | 'agents') {
  const tabs = Object.values(state.unifiedTabsByWorktree).find((items) => items.some((t) => t.id === anchorId))
  const anchor = tabs?.find((tab) => tab.id === anchorId)
  if (!anchor || !tabs) return []
  const saved = new Set(state.openFiles.filter((file) => !file.isDirty && !isVirtualEditorFile(file)).map((file) => file.id))
  return tabs.filter((tab) => {
    if (tab.isPinned || tab.groupId !== anchor.groupId) return false
    if (kind === 'agents') return tab.contentType === 'agent-session' && tab.entityId.startsWith('orch:')
    return isEditorTabContentType(tab.contentType) && saved.has(tab.entityId)
  }).map((tab) => tab.id)
}

export function OrchCloseTabItems({ anchorId }: { anchorId: string }) {
  const canCloseSaved = useAppStore((s) => orchCloseTargets(s, anchorId, 'saved').length > 0)
  const canCloseAgents = useAppStore((s) => orchCloseTargets(s, anchorId, 'agents').length > 0)
  function close(kind: 'saved' | 'agents') {
    const state = useAppStore.getState()
    // Check dirty and pinned flags again when the user picks the action.
    for (const id of orchCloseTargets(state, anchorId, kind)) {
      state.closeUnifiedTab(id, { recordClose: 'user', preserveAgentSession: true })
    }
  }
  return (
    <>
      <ContextMenuItem disabled={!canCloseSaved} onSelect={() => close('saved')}>
        <Files /> Close Saved
      </ContextMenuItem>
      <ContextMenuItem disabled={!canCloseAgents} onSelect={() => close('agents')}>
        <MessageSquareX /> Close Agent Tabs
      </ContextMenuItem>
      <p className="max-w-56 px-2 py-1 text-[11px] whitespace-normal text-muted-foreground">
        Closing tabs never stops or closes running agents
      </p>
    </>
  )
}
