import React from 'react'
import { ClipboardList, Columns2, Kanban, ScrollText } from 'lucide-react'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  closeWorkspaceBoard,
  toggleWorkspaceBoard,
  useWorkspaceBoardOpenState
} from '@/components/sidebar/workspace-board/surface/workspace-board-open-state'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import { getFocusedOrchCenterViewKind, openOrchCenterViewTab } from '@/web/orch-ui/orch-tab-actions'
import { navigateFromRail, returnToTerminalView } from './app-rail-navigation'
import {
  APP_RAIL_ICON_SIZE,
  APP_RAIL_ICON_STROKE_WIDTH,
  APP_RAIL_ITEM_ATTRIBUTE,
  AppRailButton,
  RailItem
} from './AppRailButton'

function openOrchRailCenterView(kind: 'board' | 'mirror' | 'log'): void {
  const run = (): void => {
    if (useAppStore.getState().activeView !== 'terminal') {
      returnToTerminalView(useAppStore)
    }
    closeWorkspaceBoard()
    openOrchCenterViewTab(kind)
  }
  if (useAppStore.getState().activeView === 'settings') {
    navigateFromRail(run)
  } else {
    run()
  }
}

export function WorkspaceBoardRailButton({ tabStop }: { tabStop: boolean }): React.JSX.Element {
  const t = useTranslate()
  const open = useWorkspaceBoardOpenState()
  const buttonRef = React.useRef<HTMLButtonElement | null>(null)
  // Same hand-off as Reveal current: if this leaves the rail while focused, focus the bottom settings/account button.
  React.useLayoutEffect(() => {
    const button = buttonRef.current
    return () => {
      if (!button || document.activeElement !== button) {
        return
      }
      const toolbar = button.closest('[role="toolbar"]')
      ;(
        toolbar?.querySelector<HTMLElement>(`[${APP_RAIL_ITEM_ATTRIBUTE}="account"]`) ??
        toolbar?.querySelector<HTMLElement>(`[${APP_RAIL_ITEM_ATTRIBUTE}="orchSettings"]`)
      )?.focus({ preventScroll: true })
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
  const { activeProject } = useOrchHubStore()
  const activeView = useAppStoreKey('activeView')
  const focusedCenterView = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))
  const active = activeView === 'terminal' && focusedCenterView === 'board'
  const label = t(
    'orch.assignmentBoard.title',
    getUiLanguageTag()?.startsWith('zh') ? '任务板' : 'Assignment Board'
  )
  return (
    <RailItem tooltip={label}>
      <AppRailButton
        itemId="orchAssignmentBoard"
        label={label}
        active={active}
        tabStop={tabStop}
        icon={
          <ClipboardList
            size={APP_RAIL_ICON_SIZE}
            strokeWidth={APP_RAIL_ICON_STROKE_WIDTH}
            aria-hidden
          />
        }
        onClick={() => openOrchRailCenterView('board')}
      />
    </RailItem>
  )
}

export function OrchMirrorRailButton({ tabStop }: { tabStop: boolean }): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag()?.toLowerCase().startsWith('zh')
  const { activeProject } = useOrchHubStore()
  const activeView = useAppStoreKey('activeView')
  const focusedCenterView = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))
  const active = activeView === 'terminal' && focusedCenterView === 'mirror'
  const label = t('orch.tabBar.views.mirror', isZh ? '镜像对比' : 'Mirror')
  return (
    <RailItem tooltip={label}>
      <AppRailButton
        itemId="orchMirror"
        label={label}
        active={active}
        tabStop={tabStop}
        icon={
          <Columns2 size={APP_RAIL_ICON_SIZE} strokeWidth={APP_RAIL_ICON_STROKE_WIDTH} aria-hidden />
        }
        onClick={() => openOrchRailCenterView('mirror')}
      />
    </RailItem>
  )
}

export function OrchMessageLogRailButton({ tabStop }: { tabStop: boolean }): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag()?.toLowerCase().startsWith('zh')
  const { activeProject } = useOrchHubStore()
  const activeView = useAppStoreKey('activeView')
  const focusedCenterView = useAppStore(() => getFocusedOrchCenterViewKind(activeProject))
  const active = activeView === 'terminal' && focusedCenterView === 'log'
  const label = t('orch.tabBar.views.log', isZh ? '消息日志' : 'Message Log')
  return (
    <RailItem tooltip={label}>
      <AppRailButton
        itemId="orchLog"
        label={label}
        active={active}
        tabStop={tabStop}
        icon={
          <ScrollText
            size={APP_RAIL_ICON_SIZE}
            strokeWidth={APP_RAIL_ICON_STROKE_WIDTH}
            aria-hidden
          />
        }
        onClick={() => openOrchRailCenterView('log')}
      />
    </RailItem>
  )
}
