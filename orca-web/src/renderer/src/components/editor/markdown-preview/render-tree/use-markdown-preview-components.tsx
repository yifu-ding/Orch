import React, { useContext, useMemo } from 'react'
import type { Components } from 'react-markdown'
import type { MarkdownDocument } from '../../../../../../shared/file-listing/file-document'
import CodeBlockCopyButton from './CodeBlockCopyButton'
import {
  MarkdownPreviewImage,
  MarkdownPreviewImageContext,
  type MarkdownPreviewImageContextValue
} from './MarkdownPreviewImage'
import MermaidBlock from '../../diagrams/MermaidBlock'
import { useMermaidDiagramExpand } from '../../diagrams/use-mermaid-diagram-expand'
import {
  getMarkdownDocLinkAnchor,
  getMarkdownDocumentIndex,
  parseMarkdownDocLinkHref,
  resolveMarkdownDocLink
} from '../../markdown/documents/markdown-doc-links'
import {
  getMarkdownPreviewAnnotationQuote,
  getMarkdownPreviewBlockRange,
  hasMarkdownPreviewNestedBlock
} from '../review/markdown-preview-block-model'
import { cn } from '@/lib/class-names'
import { preventMiddleButtonDefault } from '@/components/tab-bar/strip/middle-button-default-guard'
import {
  handleMarkdownPreviewLinkAuxClick,
  handleMarkdownPreviewLinkClick,
  isMarkdownPreviewExternalHttpHref
} from '../links/markdown-preview-link-actions'
import { isMarkdownPreviewOpenModifier } from '../../markdown/link-routing/markdown-preview-links'
import type { MarkdownPreviewPositionNode } from './markdown-preview-types'
import {
  MarkdownPreviewInsideAnnotatedBlockContext,
  useInsideMarkdownAnnotatedBlock,
  useMarkdownPreviewAnnotations
} from '../review/markdown-preview-annotation-context'
import type { MarkdownPreviewFoundation } from '../surface/use-markdown-preview-foundation'
import type { MarkdownPreviewViewport } from '../viewport/use-markdown-preview-viewport'
import { DocumentMarkdownImageCarousel } from '../../document-images/MarkdownImageCarousel'
import {
  hasMarkdownCarouselCodeClass,
  parseMarkdownImageCarousel
} from '../../../../../../shared/markdown/markdown-carousel'
import { getMarkdownPreviewTreeText } from './markdown-preview-tree-content'
import { ChevronRight, FileText, Sparkles } from 'lucide-react'
import { MarkdownGitHubCallout } from '@/components/comment-markdown/markdown-github-callout'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { readGitHubCalloutKind } from '../../../../../../shared/github/markdown/github-callouts'
import { useTranslate } from '@/i18n/use-translate'

// A fresh listing updates wiki links without reparsing the entire Markdown body.
export const MarkdownPreviewDocIndexContext = React.createContext(getMarkdownDocumentIndex([]))

function hasMermaidCodeClass(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (/language-mermaid/.test(value) || /^language-mermaid(?:\s|$)/i.test(value))
  )
}

function mermaidLinkHref(event: React.MouseEvent): string | undefined {
  const link = event.target instanceof Element ? event.target.closest('a') : null
  if (!link || !event.currentTarget.contains(link)) {
    return undefined
  }
  return link.getAttribute('href') ?? link.getAttribute('xlink:href') ?? undefined
}

function annotatedHeading(
  Heading: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
): NonNullable<Components['h1']> {
  return function MarkdownPreviewHeading({ node, children, ...props }) {
    const { wrapAnnotatedBlock } = useMarkdownPreviewAnnotations()
    const insideAnnotatedBlock = useInsideMarkdownAnnotatedBlock()
    return wrapAnnotatedBlock(
      Heading,
      node as MarkdownPreviewPositionNode,
      <Heading {...props} tabIndex={-1}>
        {children}
      </Heading>,
      { nested: insideAnnotatedBlock }
    )
  }
}

// Why: review-note state reaches blocks through context; new component types would remount the
// whole document and reset its scroll position.
function jumpToVmlTarget(trigger: HTMLElement, targetId: string): void {
  const root = trigger.closest('.markdown-preview')
  const target = root?.querySelector<HTMLElement>(`#${CSS.escape(targetId)}`)
  if (!target) return
  for (let p = target.parentElement; p; p = p.parentElement) {
    if (p.tagName === 'DETAILS') (p as HTMLDetailsElement).open = true
  }
  target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  target.classList.remove('vml-target-flash')
  void target.offsetWidth
  target.classList.add('vml-target-flash')
  window.setTimeout(() => target.classList.remove('vml-target-flash'), 1200)
}

function renderCalloutTitle(fallback: string, rawParts: unknown): React.ReactNode {
  if (typeof rawParts !== 'string') return fallback
  try {
    const parts = JSON.parse(rawParts) as Array<{
      text?: string
      refId?: string
      label?: string
      missing?: string
    }>
    if (!Array.isArray(parts) || parts.length === 0) return fallback
    return parts.map((part, idx) => {
      if (part.refId && part.label) {
        return (
          <a
            key={idx}
            href={`#${part.refId}`}
            className="vml-ref-link"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              jumpToVmlTarget(event.currentTarget, part.refId!)
            }}
          >
            {part.label}
          </a>
        )
      }
      if (part.missing) {
        return (
          <span key={idx} className="vml-ref-missing">
            {part.missing}
          </span>
        )
      }
      return <span key={idx}>{part.text ?? ''}</span>
    })
  } catch {
    return fallback
  }
}

const annotatedBlockComponents = {
  pre: function MarkdownPreviewPre({ node, children, ...props }) {
    const { wrapAnnotatedBlock } = useMarkdownPreviewAnnotations()
    const insideAnnotatedBlock = useInsideMarkdownAnnotatedBlock()
    const { imageContext, onModifierClick } = useContext(MarkdownPreviewImageContext)
    const code = node?.children.find((c) => c.type === 'element' && c.tagName === 'code')
    const classes =
      code?.type === 'element' && Array.isArray(code.properties.className)
        ? code.properties.className
        : []
    const images =
      code && classes.some(hasMarkdownCarouselCodeClass)
        ? parseMarkdownImageCarousel(getMarkdownPreviewTreeText(code))
        : null
    return wrapAnnotatedBlock(
      'pre',
      node,
      images ? (
        <DocumentMarkdownImageCarousel
          images={images}
          imageContext={imageContext}
          onModifierClick={onModifierClick}
        />
      ) : (
        <CodeBlockCopyButton {...props} wrapInPre={!hasMermaidCodeClass(classes.join(' '))}>
          {children}
        </CodeBlockCopyButton>
      ),
      { nested: insideAnnotatedBlock }
    )
  },
  img: MarkdownPreviewImage,
  p: function MarkdownPreviewParagraph({ node, children, ...props }) {
    const { wrapAnnotatedBlock } = useMarkdownPreviewAnnotations()
    const insideAnnotatedBlock = useInsideMarkdownAnnotatedBlock()
    return wrapAnnotatedBlock(
      'p',
      node as MarkdownPreviewPositionNode,
      <p {...props}>{children}</p>,
      { nested: insideAnnotatedBlock }
    )
  },
  blockquote: function MarkdownPreviewBlockquote({ node, children, ...props }) {
    const { wrapAnnotatedBlock } = useMarkdownPreviewAnnotations()
    const insideAnnotatedBlock = useInsideMarkdownAnnotatedBlock()
    const rawKind = node?.properties.dataCallout
    const calloutKind =
      rawKind === 'summary' || rawKind === 'example' ? rawKind : readGitHubCalloutKind(rawKind)
    const calloutTitle =
      typeof node?.properties.dataCalloutTitle === 'string' && node.properties.dataCalloutTitle.trim()
        ? node.properties.dataCalloutTitle.trim()
        : undefined
    const renderedTitle = calloutTitle
      ? renderCalloutTitle(calloutTitle, node?.properties.dataCalloutTitleRefs)
      : undefined
    const calloutFold =
      node?.properties.dataCalloutFold === 'open' || node?.properties.dataCalloutFold === 'closed'
        ? node.properties.dataCalloutFold
        : undefined
    const customIcon =
      calloutKind === 'summary' ? (
        <FileText aria-hidden className="markdown-callout-icon size-[1em] shrink-0" />
      ) : calloutKind === 'example' ? (
        <Sparkles aria-hidden className="markdown-callout-icon size-[1em] shrink-0" />
      ) : null
    let body: React.ReactNode
    if (calloutKind && calloutFold) {
      body = (
        <details
          className="markdown-callout markdown-callout-fold"
          data-callout={calloutKind}
          open={calloutFold === 'open'}
        >
          <summary className="markdown-callout-summary">
            <ChevronRight aria-hidden className="markdown-callout-chevron size-3.5 shrink-0" />
            {customIcon}
            <span>{renderedTitle ?? calloutKind}</span>
          </summary>
          <div className="markdown-callout-body">{children}</div>
        </details>
      )
    } else if (calloutKind === 'summary' || calloutKind === 'example') {
      body = (
        <div role="note" data-callout={calloutKind} className="markdown-callout">
          <div className="markdown-callout-title flex items-center gap-1.5 font-semibold">
            {customIcon}
            <span>{renderedTitle ?? (calloutKind === 'summary' ? 'Summary' : 'Example')}</span>
          </div>
          <div className="markdown-callout-body">{children}</div>
        </div>
      )
    } else if (calloutKind) {
      body = (
        <MarkdownGitHubCallout
          kind={calloutKind}
          title={renderedTitle}
          className="markdown-callout"
        >
          {children}
        </MarkdownGitHubCallout>
      )
    } else {
      body = <blockquote {...props}>{children}</blockquote>
    }
    return wrapAnnotatedBlock('blockquote', node as MarkdownPreviewPositionNode, body, {
      nested: insideAnnotatedBlock
    })
  },
  table: function MarkdownPreviewTable({ node, children, ...props }) {
    const { wrapAnnotatedBlock } = useMarkdownPreviewAnnotations()
    const insideAnnotatedBlock = useInsideMarkdownAnnotatedBlock()
    return wrapAnnotatedBlock(
      'table',
      node as MarkdownPreviewPositionNode,
      <table {...props}>{children}</table>,
      { nested: insideAnnotatedBlock }
    )
  },
  li: function MarkdownPreviewListItem({ node, children, ...props }) {
    const {
      activeAnnotationBlockKey,
      getMarkdownCommentsForRange,
      handleAnnotatedMarkdownBlockClick,
      renderAnnotationControls
    } = useMarkdownPreviewAnnotations()
    const insideAnnotatedBlock = useInsideMarkdownAnnotatedBlock()
    const positionNode = node as MarkdownPreviewPositionNode
    const range = hasMarkdownPreviewNestedBlock(positionNode)
      ? null
      : getMarkdownPreviewBlockRange(positionNode)
    if (!range) {
      return <li {...props}>{children}</li>
    }
    if (insideAnnotatedBlock) {
      return (
        <li {...props} data-source-line={range.startLine} data-source-end-line={range.endLine}>
          {children}
        </li>
      )
    }
    const blockKey = `li:${range.startLine}-${range.endLine}`
    const controls = renderAnnotationControls(
      range,
      blockKey,
      getMarkdownPreviewAnnotationQuote(children)
    )
    if (!controls) {
      // Why: the list wrapper reserves the review-note grid column, so skip it like wrapAnnotatedBlock.
      return (
        <li {...props} data-source-line={range.startLine} data-source-end-line={range.endLine}>
          {children}
        </li>
      )
    }
    return (
      <li {...props}>
        <div
          className={cn(
            'markdown-annotation-list-block',
            getMarkdownCommentsForRange(range).length > 0 && 'has-review-notes',
            activeAnnotationBlockKey === blockKey && 'is-adding-note'
          )}
          data-source-line={range.startLine}
          data-source-end-line={range.endLine}
          data-annotation-block-key={blockKey}
          onClick={(event) => handleAnnotatedMarkdownBlockClick(range, event)}
        >
          <MarkdownPreviewInsideAnnotatedBlockContext.Provider value={true}>
            <span className="markdown-annotation-list-content">{children}</span>
          </MarkdownPreviewInsideAnnotatedBlockContext.Provider>
          {controls}
        </div>
      </li>
    )
  },
  h1: annotatedHeading('h1'),
  h2: annotatedHeading('h2'),
  h3: annotatedHeading('h3'),
  h4: annotatedHeading('h4'),
  h5: annotatedHeading('h5'),
  h6: annotatedHeading('h6')
} satisfies Components

export function useMarkdownPreviewComponents({
  foundation,
  viewport,
  filePath,
  onOpenDocument
}: {
  foundation: MarkdownPreviewFoundation
  viewport: Pick<MarkdownPreviewViewport, 'scrollToAnchor'>
  filePath: string
  onOpenDocument?: (
    document: MarkdownDocument,
    options?: { anchor?: string | null }
  ) => void | Promise<void>
}): { components: Components; previewImageContext: MarkdownPreviewImageContextValue } {
  const {
    activateMarkdownLink,
    isMac,
    imageRuntimeContext,
    sourceRoutingWorktreeId,
    worktreeRoot,
    resolvedSourceRuntimeEnvironmentId,
    sourceOwner,
    worktreesByRepo,
    sourceWorktree,
    openFile,
    openMarkdownPreview,
    setMarkdownViewMode
  } = foundation
  const t = useTranslate()
  const { scrollToAnchor } = viewport
  const expandMermaidDiagram = useMermaidDiagramExpand()
  // Why: saving a review note rewrites the worktree rows. Links read them at click time so that
  // write cannot rebuild components and remount images and Mermaid diagrams.
  const readWorktreeRouting = useLatestHandler(() => ({ worktreesByRepo, sourceWorktree }))

  const onModifierClick = useLatestHandler(
    (event: React.MouseEvent<HTMLImageElement>, src?: string) => {
      if (
        !isMarkdownPreviewOpenModifier(event, isMac) ||
        !src ||
        !sourceRoutingWorktreeId ||
        !worktreeRoot
      ) {
        return false
      }
      event.preventDefault()
      event.stopPropagation()
      void activateMarkdownLink(src, {
        sourceFilePath: filePath,
        worktreeId: sourceRoutingWorktreeId,
        worktreeRoot,
        runtimeEnvironmentId: resolvedSourceRuntimeEnvironmentId,
        sourceOwner
      })
      return true
    }
  )
  const previewImageContext = useMemo<MarkdownPreviewImageContextValue>(
    () => ({ imageContext: { filePath, runtimeContext: imageRuntimeContext }, onModifierClick }),
    [filePath, imageRuntimeContext, onModifierClick]
  )

  const components = useMemo<Components>(() => {
    const linkContext = {
      isMac,
      sourceOwner,
      sourceRoutingWorktreeId,
      resolvedSourceRuntimeEnvironmentId,
      worktreeRoot,
      activateMarkdownLink,
      openFile,
      openMarkdownPreview,
      setMarkdownViewMode,
      scrollToAnchor
    }
    const linkAction = (event: React.MouseEvent, href: string | undefined) => ({
      event,
      href,
      filePath,
      context: { ...linkContext, ...readWorktreeRouting() }
    })
    const guardMermaidMiddleButton = (event: React.MouseEvent): void => {
      if (
        event.button === 1 &&
        isMarkdownPreviewExternalHttpHref(mermaidLinkHref(event), filePath)
      ) {
        preventMiddleButtonDefault(event)
      }
    }

    return {
      ...annotatedBlockComponents,
      figure: function MarkdownPreviewFigure({ node, children, style, ...props }) {
        const rawWidth = node?.properties.dataVmlWidth
        const numWidth = typeof rawWidth === 'string' ? Number(rawWidth) : NaN
        const nextStyle =
          Number.isFinite(numWidth) && numWidth > 0 && numWidth <= 1
            ? { ...style, width: `${numWidth * 100}%` }
            : style
        return (
          <figure {...props} style={nextStyle}>
            {children}
          </figure>
        )
      },
      div: function MarkdownPreviewDiv({ node, children, className, style, ...props }) {
        const rawWidth = node?.properties.dataVmlWidth
        const numWidth = typeof rawWidth === 'string' ? Number(rawWidth) : NaN
        const nextStyle =
          typeof className === 'string' &&
          className.includes('vml-row') &&
          Number.isFinite(numWidth) &&
          numWidth > 0 &&
          numWidth <= 1
            ? { ...style, width: `${numWidth * 100}%`, marginInline: 'auto' }
            : style
        return (
          <div {...props} className={className} style={nextStyle}>
            {children}
          </div>
        )
      },
      a: function MarkdownPreviewAnchor({ href, children, className, ...props }) {
        if (
          typeof href === 'string' &&
          href.startsWith('#') &&
          typeof className === 'string' &&
          (className.includes('vml-ref-link') || className.includes('vml-heading-link'))
        ) {
          const targetId = href.slice(1)
          return (
            <a
              {...props}
              href={href}
              className={className}
              onClick={(event) => {
                event.preventDefault()
                jumpToVmlTarget(event.currentTarget, targetId)
              }}
              style={{ cursor: 'pointer' }}
            >
              {children}
            </a>
          )
        }
        const docLinkTarget = parseMarkdownDocLinkHref(href)
        if (docLinkTarget !== null) {
          const index = React.use(MarkdownPreviewDocIndexContext)
          const resolution = resolveMarkdownDocLink(docLinkTarget, index)
          const title =
            resolution.status === 'ambiguous'
              ? t(
                  'auto.components.editor.MarkdownPreview.docLinkAmbiguous',
                  'Document link is ambiguous'
                )
              : t('auto.components.editor.MarkdownPreview.docLinkNotFound', 'Document not found')

          const handleDocLinkClick = (event: React.MouseEvent<HTMLAnchorElement>): void => {
            event.preventDefault()
            if (resolution.status === 'resolved' && onOpenDocument) {
              void onOpenDocument(resolution.document, {
                anchor: getMarkdownDocLinkAnchor(resolution.heading)
              })
            }
          }

          return (
            <a
              {...props}
              href={href}
              className={`${className ?? ''} ${
                resolution.status === 'resolved' ? 'markdown-doc-link' : 'markdown-doc-link-broken'
              }`.trim()}
              title={resolution.status === 'resolved' ? undefined : title}
              onClick={handleDocLinkClick}
            >
              {children}
            </a>
          )
        }

        const isMiddleClickable = isMarkdownPreviewExternalHttpHref(href, filePath)

        return (
          <a
            {...props}
            href={href}
            className={className}
            onMouseDown={isMiddleClickable ? preventMiddleButtonDefault : undefined}
            onMouseUp={isMiddleClickable ? preventMiddleButtonDefault : undefined}
            onAuxClick={
              isMiddleClickable
                ? (event) => handleMarkdownPreviewLinkAuxClick(linkAction(event, href))
                : undefined
            }
            onClick={(event) => void handleMarkdownPreviewLinkClick(linkAction(event, href))}
            style={{ cursor: 'pointer' }}
          >
            {children}
          </a>
        )
      },
      code: ({ className, children, ...props }) => {
        if (hasMermaidCodeClass(className)) {
          return (
            <div
              onClickCapture={(event) => {
                const href = mermaidLinkHref(event)
                if (href) {
                  // Handle the SVG link before the diagram's click-to-expand handler.
                  event.stopPropagation()
                  void handleMarkdownPreviewLinkClick(linkAction(event, href))
                }
              }}
              onMouseDown={guardMermaidMiddleButton}
              onMouseUp={guardMermaidMiddleButton}
              onAuxClick={(event) =>
                handleMarkdownPreviewLinkAuxClick(linkAction(event, mermaidLinkHref(event)))
              }
            >
              <MermaidBlock content={String(children).trimEnd()} onExpand={expandMermaidDiagram} />
            </div>
          )
        }
        return (
          <code className={className} {...props}>
            {children}
          </code>
        )
      }
    }
  }, [
    filePath,
    activateMarkdownLink,
    expandMermaidDiagram,
    isMac,
    onOpenDocument,
    openFile,
    openMarkdownPreview,
    readWorktreeRouting,
    scrollToAnchor,
    setMarkdownViewMode,
    sourceOwner,
    resolvedSourceRuntimeEnvironmentId,
    sourceRoutingWorktreeId,
    t,
    worktreeRoot
  ])

  return { components, previewImageContext }
}
