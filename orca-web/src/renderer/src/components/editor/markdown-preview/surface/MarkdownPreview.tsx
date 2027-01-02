import { useCallback, useRef } from 'react'
import { MessageSquarePlus } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT } from '@/lib/list-interaction/virtualized-scrolling/useVirtualizedScrollAnchor'
import type { MarkdownDocument } from '../../../../../../shared/file-listing/file-document'
import { MarkdownPreviewSurface } from './MarkdownPreviewSurface'
import type { MarkdownPreviewProps } from '../render-tree/markdown-preview-types'
import { useMarkdownPreviewAnnotationRenderers } from '../review/use-markdown-preview-annotation-renderers'
import { MarkdownPreviewAnnotationContext } from '../review/markdown-preview-annotation-context'
import {
  MarkdownPreviewDocIndexContext,
  useMarkdownPreviewComponents
} from '../render-tree/use-markdown-preview-components'
import { MarkdownPreviewImageContext } from '../render-tree/MarkdownPreviewImage'
import { useMarkdownPreviewFoundation } from './use-markdown-preview-foundation'
import { useMarkdownPreviewReviewActions } from '../review/use-markdown-preview-review-actions'
import { exceedsMarkdownRichModeSizeLimit } from '../../markdown/render-mode/markdown-rich-size-limit'
import { useMarkdownPreviewDocument } from '../document-worker/use-markdown-preview-document'
import { useMarkdownPreviewDocumentSearch } from '../search/use-markdown-preview-document-search'
import type { VirtualMarkdownPreviewNavigation } from '../viewport/use-markdown-preview-navigation'
import { useMarkdownPreviewViewport } from '../viewport/use-markdown-preview-viewport'
import {
  readMarkdownPreviewChatSelection,
  readMarkdownPreviewCommentSelection,
  type MarkdownPreviewCommentSelection
} from '../review/markdown-preview-chat-selection'
import { SelectionAddToChatPopover } from '../../../native-chat/selection-quotes/SelectionAddToChatPopover'
import { openAddToChatMenuAt } from '../../../native-chat/selection-quotes/add-to-chat-point-menu'
import { formatNativeChatQuote } from '../../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'

const EMPTY_MARKDOWN_DOCUMENTS: MarkdownDocument[] = []

export default function MarkdownPreview({
  content,
  filePath,
  sourceFileId = null,
  sourceWorktreeId = null,
  sourceRelativePath = null,
  sourceRuntimeEnvironmentId = undefined,
  scrollCacheKey,
  initialAnchor = null,
  onInitialAnchorSettled,
  showTableOfContents = false,
  onCloseTableOfContents,
  markdownDocuments = EMPTY_MARKDOWN_DOCUMENTS,
  onOpenDocument,
  markdownAnnotationsEnabled = false
}: MarkdownPreviewProps): React.JSX.Element {
  const t = useTranslate()
  const incomingLargePreview = exceedsMarkdownRichModeSizeLimit(content)
  const largeNavigationRef = useRef<VirtualMarkdownPreviewNavigation | null>(null)
  const commentSelectionRef = useRef<MarkdownPreviewCommentSelection | null>(null)
  const foundation = useMarkdownPreviewFoundation({
    content,
    filePath,
    sourceFileId,
    sourceWorktreeId,
    sourceRuntimeEnvironmentId,
    showTableOfContents,
    markdownDocuments,
    markdownAnnotationsEnabled,
    largePreview: incomingLargePreview
  })
  const { rootRef } = foundation
  const largePreview = exceedsMarkdownRichModeSizeLimit(foundation.renderedContent)
  const recordBeforeSwap = useCallback(() => {
    rootRef.current?.dispatchEvent(new Event(VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT))
  }, [rootRef])
  const documentState = useMarkdownPreviewDocument(
    foundation.renderedContent,
    largePreview,
    recordBeforeSwap
  )
  const annotationsEnabled = markdownAnnotationsEnabled && !documentState.refreshing
  const largeDocument = documentState.status === 'ready' ? documentState.document : null
  const largeClient = documentState.status === 'ready' ? documentState.client : null
  const documentSearch = useMarkdownPreviewDocumentSearch(largeClient, foundation, largePreview)
  const viewport = useMarkdownPreviewViewport({
    foundation,
    scrollCacheKey,
    initialAnchor,
    onInitialAnchorSettled,
    content,
    markdownAnnotationsEnabled: annotationsEnabled,
    largePreview,
    largeDocument,
    largeNavigationRef
  })
  const reviewActions = useMarkdownPreviewReviewActions({ foundation, viewport })
  const displayedContent =
    documentState.status === 'ready' ? documentState.content : foundation.renderedContent
  const annotationRenderers = useMarkdownPreviewAnnotationRenderers({
    foundation: { ...foundation, renderedContent: displayedContent },
    reviewActions,
    filePath,
    content: displayedContent,
    markdownAnnotationsEnabled
  })
  const { components, previewImageContext } = useMarkdownPreviewComponents({
    foundation,
    viewport,
    filePath,
    onOpenDocument
  })

  // The open file's own workspace and path, so folder workspaces get the action too.
  const chatWorktreeId = sourceWorktreeId
  const chatRelativePath = sourceRelativePath
  const commentSelectionEnabled =
    annotationsEnabled &&
    foundation.commentOwner !== null &&
    foundation.sourceWorktree !== null &&
    foundation.sourceRelativePath !== null

  return (
    <MarkdownPreviewAnnotationContext value={annotationRenderers}>
      <MarkdownPreviewImageContext value={previewImageContext}>
        <MarkdownPreviewDocIndexContext value={foundation.markdownDocumentIndex}>
          <MarkdownPreviewSurface
            largePreview={largePreview}
            documentState={documentState}
            documentSearch={documentSearch}
            largeNavigationRef={largeNavigationRef}
            scrollCacheKey={scrollCacheKey}
            foundation={foundation}
            viewport={viewport}
            reviewActions={reviewActions}
            components={components}
            filePath={filePath}
            showTableOfContents={showTableOfContents}
            onCloseTableOfContents={onCloseTableOfContents}
          />
        </MarkdownPreviewDocIndexContext>
      </MarkdownPreviewImageContext>
      <SelectionAddToChatPopover
        rootRef={foundation.rootRef}
        enabled={
          commentSelectionEnabled || (chatWorktreeId !== null && chatRelativePath !== null)
        }
        label={
          commentSelectionEnabled
            ? t('auto.components.editor.MarkdownPreview.addComment', 'Add Comment')
            : undefined
        }
        icon={commentSelectionEnabled ? <MessageSquarePlus /> : undefined}
        readQuotable={(root) => {
          if (commentSelectionEnabled) {
            const target = readMarkdownPreviewCommentSelection(root)
            commentSelectionRef.current = target
            return target
              ? { text: `${target.blockKey}\0${target.selectedText}`, range: target.range }
              : null
          }
          commentSelectionRef.current = null
          return chatRelativePath === null
            ? null
            : readMarkdownPreviewChatSelection(root, displayedContent, chatRelativePath)
        }}
        onAdd={(text, button) => {
          if (commentSelectionEnabled) {
            const target = commentSelectionRef.current
            if (target) {
              foundation.setAnnotationSelection({
                blockKey: target.blockKey,
                selectedText: target.selectedText
              })
              foundation.setReviewRailOpen(true)
              foundation.setActiveAnnotationBlockKey(target.blockKey)
            }
            return
          }
          if (chatWorktreeId) {
            openAddToChatMenuAt({
              worktreeId: chatWorktreeId,
              quote: formatNativeChatQuote(text),
              launchSource: 'native_chat',
              x: button.left,
              y: button.bottom
            })
          }
        }}
      />
    </MarkdownPreviewAnnotationContext>
  )
}
