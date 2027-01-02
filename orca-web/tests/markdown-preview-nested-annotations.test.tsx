import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { MarkdownPreviewAnnotationContext } from '@/components/editor/markdown-preview/review/markdown-preview-annotation-context'
import { readMarkdownPreviewCommentSelection } from '@/components/editor/markdown-preview/review/markdown-preview-chat-selection'
import { useMarkdownPreviewAnnotationRenderers } from '@/components/editor/markdown-preview/review/use-markdown-preview-annotation-renderers'
import { useMarkdownPreviewComponents } from '@/components/editor/markdown-preview/render-tree/use-markdown-preview-components'
import type { DiffComment } from '../../../../shared/file-review/diff-comment-types'

vi.mock('@/components/editor/markdown-preview/review/MarkdownPreviewAnnotationComposer', () => ({
  MarkdownPreviewAnnotationComposer: () => <div data-testid="composer" />,
  MarkdownPreviewSingleNoteSendMenu: () => <button type="button" aria-label="Send" />
}))

vi.mock('@/components/diff-comments/DiffCommentCard', () => ({
  DiffCommentCard: ({ body, quote }: { body: string; quote?: string }) => (
    <div data-testid="note-card" data-quote={quote ?? ''}>
      {body}
    </div>
  )
}))

function makePos(startLine: number, endLine: number) {
  return {
    start: { line: startLine, column: 1 },
    end: { line: endLine, column: 1 }
  }
}

function Harness({ comments }: { comments: DiffComment[] }) {
  const content = [
    '> [!summary] 结论',
    '>',
    '> 1. 模拟器：1 分钟 V4.1 与 5 分钟 V4.2 的主轨均通过全部硬门并冻结。',
    '> 2. 按表型选药：持续高压亚层加深镇静。',
    '',
    '- 独立列表项'
  ].join('\n')

  const foundation = {
    commentOwner: {
      kind: 'worktree' as const,
      worktreeId: 'wt-1',
      authority: { endpoint: { kind: 'self' as const }, at: 'local' }
    },
    sourceWorktree: { id: 'wt-1', path: '/tmp/wt' },
    sourceRelativePath: 'report.md',
    activeAnnotationBlockKey: null,
    setActiveAnnotationBlockKey: vi.fn(),
    annotationSelection: null,
    setAnnotationSelection: vi.fn(),
    activeReviewCommentId: null,
    setActiveReviewCommentId: vi.fn(),
    setReviewRailOpen: vi.fn(),
    attentionReviewCommentId: null,
    addDiffComment: vi.fn(async () => true),
    clearDeliveredDiffComments: vi.fn(),
    copiedReviewNoteId: null,
    deleteDiffComment: vi.fn(),
    renderedContent: content,
    updateDiffComment: vi.fn(async () => true),
    activateMarkdownLink: vi.fn(),
    isMac: true,
    imageRuntimeContext: null,
    sourceRoutingWorktreeId: 'wt-1',
    worktreeRoot: '/tmp/wt',
    resolvedSourceRuntimeEnvironmentId: undefined,
    sourceOwner: null,
    worktreesByRepo: {},
    openFile: vi.fn(),
    openMarkdownPreview: vi.fn(),
    setMarkdownViewMode: vi.fn()
  } as unknown as Parameters<typeof useMarkdownPreviewAnnotationRenderers>[0]['foundation']

  const reviewActions = {
    getMarkdownCommentsForRange: (range: { startLine: number; endLine: number }) =>
      comments.filter((c) => range.startLine <= c.lineNumber && c.lineNumber <= range.endLine),
    handleAnnotatedMarkdownBlockClick: vi.fn(),
    handleCopyMarkdownReviewNote: vi.fn(),
    handleCopyMarkdownReviewNotes: vi.fn(),
    scrollToReviewNote: vi.fn()
  } as unknown as Parameters<typeof useMarkdownPreviewAnnotationRenderers>[0]['reviewActions']

  const annotations = useMarkdownPreviewAnnotationRenderers({
    foundation,
    reviewActions,
    filePath: '/tmp/wt/report.md',
    content,
    markdownAnnotationsEnabled: true
  })

  const { components } = useMarkdownPreviewComponents({
    foundation,
    viewport: { scrollToAnchor: vi.fn() },
    filePath: '/tmp/wt/report.md'
  })

  const Blockquote = components.blockquote as React.ComponentType<any>
  const Li = components.li as React.ComponentType<any>
  const P = components.p as React.ComponentType<any>

  return (
    <MarkdownPreviewAnnotationContext.Provider value={annotations}>
      <Blockquote
        node={{
          tagName: 'blockquote',
          properties: { dataCallout: 'summary', dataCalloutTitle: '结论' },
          position: makePos(1, 4),
          children: []
        }}
      >
        <ol>
          <Li node={{ tagName: 'li', properties: {}, position: makePos(3, 3), children: [] }}>
            模拟器：1 分钟 V4.1 与 5 分钟 V4.2 的主轨均通过全部硬门并冻结。
          </Li>
          <Li node={{ tagName: 'li', properties: {}, position: makePos(4, 4), children: [] }}>
            <P node={{ tagName: 'p', properties: {}, position: makePos(4, 4), children: [] }}>
              按表型选药：持续高压亚层加深镇静。
            </P>
          </Li>
        </ol>
      </Blockquote>
      <ul>
        <Li node={{ tagName: 'li', properties: {}, position: makePos(6, 6), children: [] }}>
          独立列表项
        </Li>
      </ul>
    </MarkdownPreviewAnnotationContext.Provider>
  )
}

describe('MarkdownPreview nested block annotations', () => {
  it('renders a single note card when a comment targets a list item or paragraph inside a callout blockquote', () => {
    const comments: DiffComment[] = [
      {
        id: 'note-1',
        worktreeId: 'wt-1',
        filePath: 'report.md',
        source: 'markdown',
        lineNumber: 3,
        selectedText: '模拟器：1 分钟 V4.1 与 5 分钟 V4.2 的主轨均',
        body: '删掉',
        side: 'modified',
        createdAt: 1
      },
      {
        id: 'note-2',
        worktreeId: 'wt-1',
        filePath: 'report.md',
        source: 'markdown',
        lineNumber: 4,
        selectedText: '按表型选药',
        body: '保留',
        side: 'modified',
        createdAt: 2
      }
    ]

    const { container } = render(<Harness comments={comments} />)

    // Each comment inside the callout renders exactly once (on the outer callout rail), never duplicated inside <li> or <p>.
    expect(container.querySelectorAll('[data-markdown-review-note-id="note-1"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-markdown-review-note-id="note-2"]')).toHaveLength(1)
    expect(container.querySelectorAll('.markdown-annotation-block')).toHaveLength(1)
    // Only the top-level list item outside the callout gets its own list annotation wrapper.
    expect(container.querySelectorAll('.markdown-annotation-list-block')).toHaveLength(1)
  })

  it('still renders a note card on top-level list items outside a blockquote', () => {
    const comments: DiffComment[] = [
      {
        id: 'note-top',
        worktreeId: 'wt-1',
        filePath: 'report.md',
        source: 'markdown',
        lineNumber: 6,
        selectedText: '独立列表项',
        body: '改一下',
        side: 'modified',
        createdAt: 3
      }
    ]

    const { container } = render(<Harness comments={comments} />)

    expect(container.querySelectorAll('[data-markdown-review-note-id="note-top"]')).toHaveLength(1)
  })

  it('reads comment selection from document text inside an annotated block and ignores note controls', () => {
    const comments: DiffComment[] = [
      {
        id: 'note-1',
        worktreeId: 'wt-1',
        filePath: 'report.md',
        source: 'markdown',
        lineNumber: 3,
        selectedText: '模拟器',
        body: '删掉',
        side: 'modified',
        createdAt: 1
      }
    ]
    const { container } = render(<Harness comments={comments} />)
    const textNode = container.querySelector('li')?.firstChild
    expect(textNode).toBeTruthy()
    const range = document.createRange()
    range.setStart(textNode!, 0)
    range.setEnd(textNode!, 3)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const picked = readMarkdownPreviewCommentSelection(container)
    expect(picked?.blockKey).toBe('blockquote:1-4')
    expect(picked?.selectedText).toBe('模拟器')

    // Selecting text inside a rendered Note card must not offer Add Comment.
    const noteText = container.querySelector('[data-testid="note-card"]')?.firstChild
    expect(noteText).toBeTruthy()
    const noteRange = document.createRange()
    noteRange.setStart(noteText!, 0)
    noteRange.setEnd(noteText!, 2)
    selection.removeAllRanges()
    selection.addRange(noteRange)
    expect(readMarkdownPreviewCommentSelection(container)).toBeNull()
    selection.removeAllRanges()
  })
})
