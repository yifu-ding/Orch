import React from 'react'
import { ClipboardList, Kanban } from 'lucide-react'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { closeWorkspaceBoard, toggleWorkspaceBoard, useWorkspaceBoardOpenState } from '@/components/sidebar/workspace-board/surface/workspace-board-open-state'
import { openOrchCenterViewTab } from '@/web/orch-ui/orch-tab-actions'
import {
  APP_RAIL_ICON_SIZE,
  APP_RAIL_ICON_STROKE_WIDTH,
  APP_RAIL_ITEM_ATTRIBUTE,
  AppRailButton,
  RailItem
} from './AppRailButton'

export function WorkspaceBoardRailButton({ tabStop }: { tabStop: boolean }): React.JSX.Element {
  const t = useTranslate()
  const open = useWorkspaceBoardOpenState()
  const buttonRef = React.useRef<HTMLButtonElement | null>(null)
  // Same hand-off as Reveal current: if this leaves the rail while focused, focus the account button.
  React.useLayoutEffect(() => {
    const button = buttonRef.current
    return () => {
      if (!button || document.activeElement !== button) {
        return
      }
      button
        .closest('[role="toolbar"]')
        ?.querySelector<HTMLElement>(`[${APP_RAIL_ITEM_ATTRIBUTE}="account"]`)
        ?.focus({ preventScroll: true })
    }
  }, [])
  const label = t('orch.assignmentBoard.kanban', getUiLanguageTag()?.startsWith('zh') ? '看板' : 'Kanban')
  return (
    <RailItem tooltip={label}>
      <AppRailButton
        ref={buttonRef}
        itemId="workspaceBoard"
        icon={
          <Kanban size={APP_RAIL_ICON_SIZE} strokeWidth={APP_RAIL_ICON_STROKE_WIDTH} aria-hidden />
        }
        label={label}
        pressed={open}
        tabStop={tabStop}
        data-workspace-board-trigger=""
        onClick={toggleWorkspaceBoard}
      />
    </RailItem>
  )
}

export function OrchAssignmentBoardRailButton({ tabStop }: { tabStop: boolean }): React.JSX.Element {
  const t = useTranslate()
  const label = t('orch.assignmentBoard.title', getUiLanguageTag()?.startsWith('zh') ? '任务板' : 'Assignment Board')
  return (
    <RailItem tooltip={label}>
      <AppRailButton itemId="orchAssignmentBoard" label={label} tabStop={tabStop}
        icon={<ClipboardList size={APP_RAIL_ICON_SIZE} strokeWidth={APP_RAIL_ICON_STROKE_WIDTH} aria-hidden />}
        onClick={() => {
          closeWorkspaceBoard()
          openOrchCenterViewTab('board')
        }}
      />
    </RailItem>
  )
}
