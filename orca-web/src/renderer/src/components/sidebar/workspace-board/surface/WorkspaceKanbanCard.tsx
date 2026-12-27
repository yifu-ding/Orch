import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import type { Assignment, assignmentLane } from '@/web/orch-ui/phase2/assignment-dag'
import React from 'react'
import { Network, Pin } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { WorkspaceStatus, Worktree } from '../../../../../../shared/worktree/types'
import { getWorktreeHostIdentity } from '../../../../../../shared/worktree/host-qualified-identity'
import WorktreeCard from '../../workspace-card/surface/WorktreeCard'
import { useTranslate } from '@/i18n/use-translate'
import { useUiLanguageRevision } from '@/i18n/use-ui-language-revision'

type WorkspaceKanbanCardProps = {
  worktree: Worktree
  // Virtualization breaks DOM-index ordering; drop math needs the full lane position.
  laneIndex: number
  repo: Repo | undefined
  showProjectNameBadge?: boolean
  isActive: boolean
  isSelected: boolean
  selectedWorktrees?: readonly Worktree[]
  nativeDragEnabled?: boolean
  onActivate: () => void
  onSelectionGesture: (event: React.MouseEvent<HTMLElement>, worktreeId: string) => boolean
  onContextMenuSelect: (
    event: React.MouseEvent<HTMLElement>,
    worktree: Worktree
  ) => readonly Worktree[]
  onAssignWorkspaceStatus?: (worktreeIds: readonly string[], status: WorkspaceStatus) => void
}

function WorkspaceKanbanCard({
  worktree,
  laneIndex,
  repo,
  showProjectNameBadge,
  isActive,
  isSelected,
  selectedWorktrees,
  nativeDragEnabled = true,
  onActivate,
  onSelectionGesture,
  onContextMenuSelect,
  onAssignWorkspaceStatus
}: WorkspaceKanbanCardProps): React.JSX.Element {
  const t = useTranslate()
  useUiLanguageRevision()
  const worktreeIdentity = getWorktreeHostIdentity(worktree)
  const contextWorktrees =
    isSelected && selectedWorktrees && selectedWorktrees.length > 0 ? selectedWorktrees : undefined

  return (
    <div
      className="relative rounded-lg data-[workspace-board-card-area-selected=true]:ring-1 data-[workspace-board-card-area-selected=true]:ring-worktree-sidebar-ring/40"
      data-workspace-board-card-id={worktreeIdentity}
      data-workspace-board-worktree-id={worktree.id}
      data-workspace-board-card-index={laneIndex}
      data-workspace-board-card-mode="detailed"
      data-workspace-board-card-selected={isSelected ? 'true' : 'false'}
      data-workspace-board-pointer-draggable={nativeDragEnabled ? undefined : 'true'}
    >
      {worktree.isPinned ? (
        <Badge
          variant="outline"
          className="pointer-events-none absolute right-2 top-1.5 z-10 flex size-4 items-center justify-center rounded-full bg-background/90 p-0 text-muted-foreground"
          aria-label={t('auto.components.sidebar.WorkspaceKanbanCard.cefae8983e', 'Pinned')}
        >
          <Pin className="size-2.5" />
        </Badge>
      ) : null}
      <WorktreeCard
        worktree={worktree}
        repo={repo}
        showProjectNameBadge={showProjectNameBadge}
        isActive={isActive}
        isMultiSelected={isSelected}
        selectedWorktrees={contextWorktrees}
        nativeDragEnabled={nativeDragEnabled}
        onActivate={onActivate}
        onSelectionGesture={(event) => onSelectionGesture(event, worktreeIdentity)}
        onContextMenuSelect={(event) => onContextMenuSelect(event, worktree)}
        onAssignWorkspaceStatus={onAssignWorkspaceStatus}
      />
    </div>
  )
}

export default React.memo(WorkspaceKanbanCard)

type Lane = ReturnType<typeof assignmentLane>

export function WorkspaceKanbanAssignmentCard({
  item,
  index,
  busy,
  destinations,
  detailsLabel = 'Details',
  rubricLabel = 'Rubric',
  openRubricPrefix = 'Open rubric for ',
  onMove,
  onActivate,
  onOpenDetails,
  onOpenRubric,
  onDrag
}: {
  item: Assignment
  index: number
  busy: boolean
  destinations: { id: Lane; label: string }[]
  detailsLabel?: string
  rubricLabel?: string
  openRubricPrefix?: string
  onMove: (lane: Lane) => void
  onActivate?: () => void
  onOpenDetails?: () => void
  onOpenRubric?: () => void
  onDrag: (item?: Assignment) => void
}) {
  const handleDetails = onOpenDetails ?? onActivate
  return (
    <Card
      size="sm"
      role="group"
      aria-label={`${item.id} · ${item.title || item.id}`}
      data-workspace-board-card-id={item.id}
      data-workspace-board-card-index={index}
      draggable={!busy}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', item.id)
        onDrag(item)
      }}
      onDragEnd={() => onDrag()}
      className="mb-2 gap-1.5 rounded-lg p-2.5 hover:border-worktree-sidebar-ring"
    >
      <div className="flex items-center gap-1">
        <span className="mr-auto truncate font-mono text-2xs text-muted-foreground">
          {item.id}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {onOpenRubric ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              className="h-5 shrink-0 px-1.5 text-[11px]"
              aria-label={openRubricPrefix + item.id}
              onClick={onOpenRubric}
            >
              <Network className="size-3" /> {rubricLabel}
            </Button>
          ) : null}
          {handleDetails ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-5 shrink-0 px-1.5 text-[11px]"
              disabled={busy}
              onClick={handleDetails}
            >
              {detailsLabel}
            </Button>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        className="grid gap-1 rounded text-left text-[13px] font-medium leading-snug wrap-anywhere hover:underline"
        onClick={handleDetails}
      >
        <span className="line-clamp-2">{item.title || item.id}</span>
        {item.description?.trim() ? (
          <span className="line-clamp-2 text-xs font-normal text-muted-foreground">
            {item.description}
          </span>
        ) : null}
      </button>
      {item.assignees?.length ? (
        <div className="flex flex-wrap gap-1">
          {item.assignees.map((assignee) => (
            <Badge key={assignee} variant="compactMuted">
              {assignee}
            </Badge>
          ))}
        </div>
      ) : null}
      <div
        data-testid={`orch-kanban-card-footer-${item.id}`}
        className="flex flex-nowrap items-center gap-1 overflow-hidden border-t pt-1.5 whitespace-nowrap"
      >
        {destinations.map(({ id, label }) => (
          <Button
            key={id}
            type="button"
            size="xs"
            variant="outline"
            className="h-5 min-w-0 shrink truncate px-1.5 text-[11px]"
            disabled={busy}
            aria-label={`${item.id} → ${label}`}
            onClick={() => onMove(id)}
          >
            <span className="truncate">→ {label}</span>
          </Button>
        ))}
      </div>
    </Card>
  )
}
