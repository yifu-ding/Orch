import { ClipboardList, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { isOrchWorkspaceBoard } from '../../../../../../shared/settings/workspace-board-availability'
import { DEFAULT_STATUS_VISUALS } from '../../../../../../shared/workspace/status/workspace-status-defaults'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import { openOrchCenterViewTab } from '@/web/orch-ui/orch-tab-actions'
import { useBoardTranslation } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import type { Assignment } from '@/web/orch-ui/phase2/assignment-dag'
import { useOrchKanbanProjection } from '../projection/use-workspace-kanban-board-projection'
import { useOrchKanbanStatusActions } from './use-workspace-kanban-status-actions'
import { WorkspaceKanbanLaneFrame } from '../viewport/WorkspaceKanbanStatusLane'
import { WorkspaceKanbanAssignmentCard } from './WorkspaceKanbanCard'
import WorkspaceKanbanSheet from './WorkspaceKanbanSheet'
import React, { useCallback, useMemo, useRef } from 'react'
import { useAppStore } from '@/store'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { selectWorkspaceListOpen } from '@/components/app-rail/app-rail-layout'
import { useAllWorktrees } from '@/store/slices/worktrees/listing/use-worktree-catalog'
import { useRepoMap } from '@/store/repos/use-repository-catalog'
import { useWorkspaceStatusDocumentDrop } from '../../worktree-list/drag/use-workspace-status-drop'
import { useWorkspaceKanbanAreaSelection } from '../selection/use-workspace-kanban-area-selection'
import { useWorkspaceKanbanCardPointerDrag } from '../drag/use-workspace-kanban-card-pointer-drag'
import { useWorkspaceKanbanColumnResize } from '../viewport/use-workspace-kanban-column-resize'
import { useWorkspaceKanbanCreateWorktree } from './use-workspace-kanban-create-worktree'
import { useWorkspaceKanbanSelection } from '../selection/use-workspace-kanban-selection'
import { useWorkspaceKanbanShiftWheelScroll } from '../viewport/use-workspace-kanban-shift-wheel-scroll'
import { useWorkspaceKanbanOutsideDismiss } from './use-workspace-kanban-outside-dismiss'
import { useWorkspaceBoardTaskStatusSync } from '../projection/use-workspace-board-task-status-sync'
import { useWorkspaceKanbanStatusActions } from './use-workspace-kanban-status-actions'
import { useWorkspaceKanbanWorktreeActions } from './use-workspace-kanban-worktree-actions'
import type { Worktree } from '../../../../../../shared/worktree/types'
import { useContextualTour } from '@/components/contextual-tours/use-contextual-tour'
import { getWorktreeHostIdentity } from '../../../../../../shared/worktree/host-qualified-identity'
import WorkspaceKanbanDrawerView from './WorkspaceKanbanDrawerView'
import { useWorkspaceKanbanBoardProjection } from '../projection/use-workspace-kanban-board-projection'
import { useWorkspaceKanbanNativeDrag } from '../drag/use-workspace-kanban-native-drag'
import { useWorkspaceKanbanRenderLifecycle } from './use-workspace-kanban-render-lifecycle'
import { buildWorktreeManualOrderCatalog } from '../../worktree-list/drag/worktree-manual-order-catalog'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import {
  useAllOfferedWorkspaceStatuses,
  useWorkspaceBoardStatuses
} from '../../workspace-status/presentation/use-workspace-board-statuses'
import type { WorkspaceKanbanDrawerProps } from './WorkspaceKanbanDrawer'
import { appStoreActions } from '@/store/actions'

function WorktreeDrawerContent({
  leftSidebarStyle,
  open,
  statusBarVisible,
  dragPreview,
  preserveOpenForMenu,
  onOpenChange,
  onMenuOpenChange
}: WorkspaceKanbanDrawerProps): React.JSX.Element {
  const allWorktrees = useAllWorktrees()
  const folderWorkspaces = useAppStore((s) => selectFolderWorkspaces(s))
  const repoMap = useRepoMap()
  const activeWorktreeId = useAppStoreKey('activeWorktreeId')
  const activeWorkspaceExecutionHostId = useAppStoreKey('activeWorkspaceExecutionHostId')
  const updateWorktreeMeta = appStoreActions.updateWorktreeMeta
  const updateWorktreesMeta = appStoreActions.updateWorktreesMeta
  const localWorkspaceStatuses = useAppStoreKey('workspaceStatuses')
  const boardStatuses = useWorkspaceBoardStatuses()
  const hostManagedStatuses = useMemo(() => {
    const localIds = new Set(localWorkspaceStatuses.map(({ id }) => id))
    return boardStatuses.filter(({ id }) => !localIds.has(id))
  }, [boardStatuses, localWorkspaceStatuses])
  const offeredStatuses = useAllOfferedWorkspaceStatuses()
  const setWorkspaceStatuses = appStoreActions.setWorkspaceStatuses
  const syncTaskStatusFromWorkspaceBoard = useAppStoreKey('syncTaskStatusFromWorkspaceBoard')
  const setSyncTaskStatusFromWorkspaceBoard = appStoreActions.setSyncTaskStatusFromWorkspaceBoard
  const workspaceBoardColumnWidth = useAppStoreKey('workspaceBoardColumnWidth')
  const setWorkspaceBoardColumnWidth = appStoreActions.setWorkspaceBoardColumnWidth
  const sortBy = useAppStoreKey('sortBy')
  const sidebarOpen = useAppStore(selectWorkspaceListOpen)
  const sidebarWidth = useAppStoreKey('sidebarWidth')
  const boardRef = useRef<HTMLDivElement>(null)
  const laneScrollerRef = useRef<HTMLDivElement>(null)
  const areaSelectionOverlayRef = useRef<HTMLDivElement>(null)
  const { createWorktreeForStatus } = useWorkspaceKanbanCreateWorktree()
  const manualOrderCatalog = useMemo(
    () => buildWorktreeManualOrderCatalog({ worktrees: allWorktrees, folderWorkspaces }),
    [allWorktrees, folderWorkspaces]
  )
  const {
    activeWorktreeIdentity,
    boardDragGroups,
    boardWorktrees,
    laneFullWorktreeIds,
    laneViews,
    renderedBoardWorktrees,
    search: { query, setQuery, clearQuery, matchingWorktreeIds, hasQuery, isQueryTooLarge },
    worktreeById,
    worktreeByKey,
    worktreesByStatus
  } = useWorkspaceKanbanBoardProjection({
    activeWorktreeId,
    activeWorkspaceExecutionHostId,
    allWorktrees,
    open,
    repoMap,
    sortBy,
    workspaceStatuses: boardStatuses
  })
  const {
    selectedWorktreeIds,
    selectedWorktrees,
    selectionAnchorId,
    updateSelectionForGesture,
    updateSelectionForArea,
    clearSelection,
    selectForContextMenu
  } = useWorkspaceKanbanSelection(open, boardWorktrees, renderedBoardWorktrees)
  const { handleAreaSelectionPointerDown } = useWorkspaceKanbanAreaSelection({
    open,
    boardRef,
    overlayRef: areaSelectionOverlayRef,
    selectedWorktreeIds,
    selectionAnchorId,
    updateSelectionForArea
  })
  const { columnWidth, isResizingColumn, onColumnResizeStart, onColumnResizeKeyDown } =
    useWorkspaceKanbanColumnResize(workspaceBoardColumnWidth, setWorkspaceBoardColumnWidth)
  const maybeSyncWorkspaceBoardTaskStatuses = useWorkspaceBoardTaskStatusSync({
    enabled: syncTaskStatusFromWorkspaceBoard,
    worktreesByKey: worktreeByKey,
    workspaceStatuses: offeredStatuses
  })
  const {
    dropPointerDraggedWorktreesInStatus,
    dropWorktreesAtEndOfStatus,
    moveWorktreeToStatus,
    moveWorktreesToStatus,
    pinWorktree,
    pinWorktrees,
    shouldWriteDropManualOrder
  } = useWorkspaceKanbanWorktreeActions({
    boardDragGroups,
    laneFullWorktreeIds,
    laneViews,
    maybeSyncTaskStatuses: maybeSyncWorkspaceBoardTaskStatuses,
    sortBy,
    updateWorktreeMeta,
    updateWorktreesMeta,
    workspaceStatuses: boardStatuses,
    worktreeById,
    worktreeByKey,
    manualOrderCatalog,
    worktreesByStatus
  })
  // Drag/context actions must exclude hidden selected cards while selection anchoring still retains the full set.
  const renderedSelectedWorktrees = useMemo(
    () =>
      matchingWorktreeIds
        ? selectedWorktrees.filter((worktree) =>
            matchingWorktreeIds.has(getWorktreeHostIdentity(worktree))
          )
        : selectedWorktrees,
    [matchingWorktreeIds, selectedWorktrees]
  )
  // Narrow the context-menu payload because its selection callback closes over unfiltered cards.
  const selectRenderedForContextMenu = useCallback(
    (event: React.MouseEvent<HTMLElement>, worktree: Worktree): readonly Worktree[] => {
      const selection = selectForContextMenu(event, worktree)
      return matchingWorktreeIds
        ? selection.filter((item) => matchingWorktreeIds.has(getWorktreeHostIdentity(item)))
        : selection
    },
    [matchingWorktreeIds, selectForContextMenu]
  )
  const {
    dragOverStatus,
    handleDragFinish,
    handleDragLeave,
    handleDragOver,
    handleDrop,
    handlePinDragLeave,
    handlePinDragOver,
    pinDragOver,
    setDragOverStatus,
    setPinDragOver
  } = useWorkspaceKanbanNativeDrag(dropWorktreesAtEndOfStatus)
  const { isPointerDragActiveRef, onCardPointerDownCapture } = useWorkspaceKanbanCardPointerDrag({
    open,
    boardRef,
    selectedWorktreeIds,
    selectedWorktrees: renderedSelectedWorktrees,
    onDropWorktreesInStatus: dropPointerDraggedWorktreesInStatus,
    onPinWorktrees: pinWorktrees,
    onDragTargetChange: setDragOverStatus,
    onShouldShowDropIndicator: shouldWriteDropManualOrder,
    onPinDragTargetChange: setPinDragOver
  })
  const handleWorktreeActivate = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])
  const handleHeaderClose = useCallback(() => {
    // Only the board’s own close paths bypass its explicit drag/outside-dismiss rules.
    onOpenChange(false)
  }, [onOpenChange])
  const {
    handleRenameStatus,
    handleChangeStatusColor,
    handleChangeStatusIcon,
    handleMoveStatus,
    handleAddStatus,
    handleRemoveStatus
  } = useWorkspaceKanbanStatusActions({
    allWorktrees,
    workspaceStatuses: localWorkspaceStatuses,
    boardStatuses,
    setWorkspaceStatuses,
    updateWorktreeMeta
  })

  useWorkspaceStatusDocumentDrop(
    boardRef,
    moveWorktreeToStatus,
    pinWorktree,
    handleDragFinish,
    open,
    {
      onMoveWorktreesToStatus: dropWorktreesAtEndOfStatus,
      onPinWorktrees: pinWorktrees
    }
  )

  const renderCards = useWorkspaceKanbanRenderLifecycle({
    boardRef,
    clearSelection,
    open,
    selectedCount: selectedWorktreeIds.size
  })

  useWorkspaceKanbanShiftWheelScroll(boardRef, laneScrollerRef, open, isPointerDragActiveRef)
  useWorkspaceKanbanOutsideDismiss({ open, boardRef, preserveOpenForMenu, onOpenChange })
  useContextualTour('workspace-board', open && !dragPreview, 'workspace_board_visible')

  return (
    <WorkspaceKanbanDrawerView
      areaSelectionOverlayRef={areaSelectionOverlayRef}
      boardRef={boardRef}
      dragPreview={dragPreview}
      leftSidebarStyle={leftSidebarStyle}
      onAreaSelectionPointerDown={handleAreaSelectionPointerDown}
      onCardPointerDownCapture={onCardPointerDownCapture}
      onOpenChange={onOpenChange}
      onPinDragLeave={handlePinDragLeave}
      onPinDragOver={handlePinDragOver}
      open={open}
      pinDragOver={pinDragOver}
      preserveOpenForMenu={preserveOpenForMenu}
      sidebarOpen={sidebarOpen}
      sidebarWidth={sidebarWidth}
      statusBarVisible={statusBarVisible}
      headerProps={{
        selectedCount: renderedSelectedWorktrees.length,
        query,
        isFiltering: hasQuery,
        isTooLarge: isQueryTooLarge,
        matchCount: matchingWorktreeIds?.size ?? boardWorktrees.length,
        totalCount: boardWorktrees.length,
        onQueryChange: setQuery,
        onClearQuery: clearQuery,
        workspaceStatuses: localWorkspaceStatuses,
        hostManagedStatuses,
        syncTaskStatusFromWorkspaceBoard,
        onSyncTaskStatusFromWorkspaceBoardChange: setSyncTaskStatusFromWorkspaceBoard,
        onRenameStatus: handleRenameStatus,
        onChangeStatusColor: handleChangeStatusColor,
        onChangeStatusIcon: handleChangeStatusIcon,
        onMoveStatus: handleMoveStatus,
        onRemoveStatus: handleRemoveStatus,
        onAddStatus: handleAddStatus,
        onFilterMenuOpenChange: onMenuOpenChange,
        onClose: handleHeaderClose
      }}
      laneGridProps={{
        laneScrollerRef,
        statuses: boardStatuses,
        laneViews,
        laneFullWorktreeIds,
        hasQuery,
        repoMap,
        activeWorktreeIdentity,
        columnWidth,
        isResizingColumn,
        dragOverStatus,
        renderCards,
        selectedWorktreeIds,
        selectedWorktrees: renderedSelectedWorktrees,
        onDragOver: handleDragOver,
        onDragLeave: handleDragLeave,
        onDrop: handleDrop,
        onActivate: handleWorktreeActivate,
        onSelectionGesture: updateSelectionForGesture,
        onContextMenuSelect: selectRenderedForContextMenu,
        onAssignWorkspaceStatus: moveWorktreesToStatus,
        onCreateWorktree: createWorktreeForStatus,
        onColumnResizeStart,
        onColumnResizeKeyDown
      }}
    />
  )
}

export default function WorkspaceKanbanDrawerContent(props: WorkspaceKanbanDrawerProps) {
  return isOrchWorkspaceBoard() ? <OrchDrawer {...props} /> : <WorktreeDrawerContent {...props} />
}

function OrchDrawer(props: WorkspaceKanbanDrawerProps) {
  const { activeProjectId } = useOrchHubStore()
  return <OrchProjectDrawer key={activeProjectId} project={activeProjectId} {...props} />
}

function OrchProjectDrawer({ project, ...props }: WorkspaceKanbanDrawerProps & { project: string }) {
  const t = useBoardTranslation('kanban')
  const boardRef = useRef<HTMLDivElement>(null)
  const sidebarOpen = useAppStore(selectWorkspaceListOpen)
  const sidebarWidth = useAppStoreKey('sidebarWidth')
  const resize = useWorkspaceKanbanColumnResize(
    useAppStoreKey('workspaceBoardColumnWidth'), appStoreActions.setWorkspaceBoardColumnWidth
  )
  useWorkspaceKanbanOutsideDismiss({ ...props, boardRef })
  const [showDone, setShowDone] = React.useState(true)
  const [drag, setDrag] = React.useState<Assignment>()
  const [target, setTarget] = React.useState('')
  const { lanes, revision } = useOrchKanbanProjection(project)
  const { move, busy, error } = useOrchKanbanStatusActions(project, revision)
  const statuses = [
    { id: 'pending', label: t('pending', 'Not Started', '未开始'), ...DEFAULT_STATUS_VISUALS.todo },
    { id: 'current', label: t('current', 'In Progress', '进行中'), ...DEFAULT_STATUS_VISUALS['in-progress'] },
    { id: 'done', label: t('done', 'Done', '已完成'), ...DEFAULT_STATUS_VISUALS.completed }
  ] as const
  function activate(targetId?: string) {
    props.onOpenChange(false)
    if (targetId) openOrchCenterViewTab('rubrics', { targetId })
    else openOrchCenterViewTab('board')
  }
  return (
    <WorkspaceKanbanSheet {...props} sidebarOpen={sidebarOpen} sidebarWidth={sidebarWidth} boardRef={boardRef}>
      <SheetHeader className="flex-row flex-wrap items-center gap-2 border-b px-4 py-2">
        <SheetTitle className="mr-auto text-sm">{t('kanban', 'Kanban', '看板')}</SheetTitle>
        <SheetDescription className="sr-only">{t('dragHint', 'Drag assignments between columns.', '在列之间拖动任务。')}</SheetDescription>
        <Button size="sm" variant="outline" onClick={() => activate()}>
          <ClipboardList /> {t('title', 'Assignment Board', '任务板')}
        </Button>
        <Button size="sm" variant="outline" aria-pressed={showDone} onClick={() => setShowDone(!showDone)}>
          {showDone ? t('hideDone', 'Hide Done', '隐藏已完成') : t('showDone', 'Show Done', '显示已完成')}
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label={t('close', 'Close', '关闭')}
          onClick={() => props.onOpenChange(false)}><X /></Button>
      </SheetHeader>
      {error && <p role="alert" className="px-3 text-xs text-destructive">{error === 'Could not refresh assignments.' ? t('refreshFailed', 'Could not refresh assignments.', '无法刷新任务。') : error}</p>}
      <div ref={boardRef} data-workspace-board-lane-grid="" aria-busy={busy}
        className="scrollbar-sleek flex min-h-0 flex-1 gap-3 overflow-x-auto p-3">
        {statuses.map(status => {
          const id = status.id
          if (!showDone && id === 'done') return null
          return (
            <div key={id} className="h-full min-w-[14.5rem] flex-1" style={{ maxWidth: resize.columnWidth }}>
              <WorkspaceKanbanLaneFrame {...resize} status={status} statusLabel={status.label}
                count={lanes[id].length} isDragTarget={target === id}
                onDragOver={event => {
                  if (!drag) return
                  event.preventDefault()
                  setTarget(id)
                }}
                onDragLeave={() => setTarget('')}
                onDrop={event => {
                  if (!drag) return
                  event.preventDefault()
                  event.stopPropagation()
                  void move(drag, id)
                  setDrag(undefined)
                  setTarget('')
                }}>
                {lanes[id].map((item, index) => (
                  <WorkspaceKanbanAssignmentCard key={item.id} item={item} index={index} busy={busy}
                    destinations={statuses.filter(other => other.id !== id)}
                    onMove={next => void move(item, next)} onActivate={() => activate(item.id)}
                    onDrag={item => { setDrag(item); setTarget('') }} />
                ))}
              </WorkspaceKanbanLaneFrame>
            </div>
          )
        })}
      </div>
    </WorkspaceKanbanSheet>
  )
}
