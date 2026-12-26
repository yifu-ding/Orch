import React from 'react'
import { Kanban } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { useWorkspaceBoardOpenState } from '@/components/sidebar/workspace-board/surface/workspace-board-open-state'
import { openOrchCenterViewTab } from '@/web/orch-ui/orch-tab-actions'
import {
  APP_RAIL_ICON_SIZE,
  APP_RAIL_ICON_STROKE_WIDTH,
  APP_RAIL_ITEM_ATTRIBUTE,
  AppRailButton,
  RailItem
} from './AppRailButton'

/** Assignment Board button on the rail; opens the Orch Assignment DAG Board center tab. */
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
  const label = t('orch.assignmentBoard.title', 'Assignment Board')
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
        onClick={() => openOrchCenterViewTab('board')}
      />
    </RailItem>
  )
}
