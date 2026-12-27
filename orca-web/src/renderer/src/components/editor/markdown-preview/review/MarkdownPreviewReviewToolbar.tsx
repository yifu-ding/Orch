import { SendNotesSlot } from '../../review-note-delivery/SendNotesButton'
import { NotesSendMenu } from '../../review-note-delivery/NotesSendMenu'
import {
  diffNotesClearRequest,
  NotesMenuCopyClearItems,
  useClearNotesConfirm
} from '../../review-note-delivery/notes-copy-clear'
import type { MarkdownPreviewFoundation } from '../surface/use-markdown-preview-foundation'
import type { MarkdownPreviewReviewActions } from './use-markdown-preview-review-actions'

export function MarkdownPreviewReviewToolbar({
  foundation,
  reviewActions,
  filePath
}: {
  foundation: MarkdownPreviewFoundation
  reviewActions: MarkdownPreviewReviewActions
  filePath: string
}): React.JSX.Element | null {
  const {
    markdownReviewNotes,
    commentOwner,
    notesKnown,
    sourceWorktree,
    unsentMarkdownReviewScope,
    clearDeliveredDiffComments,
    reviewRailOpen
  } = foundation
  const { handleCopyMarkdownReviewNotes } = reviewActions
  const clearConfirm = useClearNotesConfirm()

  // The toggle button now lives in EditorPanelHeader; only show the batch send bar when open with notes.
  if (!reviewRailOpen || !sourceWorktree || markdownReviewNotes.length === 0) {
    return clearConfirm.dialog ? <>{clearConfirm.dialog}</> : null
  }

  return (
    <div className="markdown-review-toolbar">
      <SendNotesSlot fitContent>
        <NotesSendMenu
          // Until the shown copy is listed its notes are unknown, not all sent.
          owner={notesKnown ? commentOwner : null}
          worktreeId={sourceWorktree.id}
          groupId={sourceWorktree.id}
          modeIdParts={['markdown-notes', sourceWorktree.id, filePath, 'preview-toolbar']}
          scopes={unsentMarkdownReviewScope}
          batchTrigger={{}}
          menuFooter={
            commentOwner ? (
              <NotesMenuCopyClearItems
                onCopy={() => void handleCopyMarkdownReviewNotes()}
                onClear={() =>
                  clearConfirm.requestClear(
                    diffNotesClearRequest(commentOwner, markdownReviewNotes, filePath)
                  )
                }
              />
            ) : null
          }
          onDelivered={(notes) =>
            void (commentOwner && clearDeliveredDiffComments(commentOwner, notes))
          }
        />
      </SendNotesSlot>
      {clearConfirm.dialog}
    </div>
  )
}
