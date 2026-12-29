import type { Options as ReactMarkdownOptions } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import rehypeSlug from 'rehype-slug'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Root } from 'hast'
import { visitParents } from 'unist-util-visit-parents'
import { remarkMarkdownDocLinks } from '../../markdown/documents/markdown-doc-links'
import { MARKDOWN_FRONT_MATTER_FORMATS } from '../../markdown/source-scanning/markdown-frontmatter'
import { rehypeVmlNumbering, remarkVmlBlocks } from './markdown-preview-vml'
import {
  GITHUB_CALLOUT_SANITIZE_ATTRIBUTE,
  readGitHubCalloutKind
} from '../../../../../../shared/github/markdown/github-callouts'
import { remarkGitHubCallouts } from '../../../../../../shared/markdown/remark-github-callouts'

const OBSIDIAN_CALLOUT_MARKER = /^\[!([\w-]+)\]([+-])?(?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/
const OBSIDIAN_CALLOUT_KIND_MAP: Record<string, string> = {
  summary: 'summary',
  abstract: 'summary',
  tldr: 'summary',
  note: 'note',
  info: 'note',
  todo: 'note',
  tip: 'tip',
  hint: 'tip',
  success: 'tip',
  check: 'tip',
  done: 'tip',
  important: 'important',
  warning: 'warning',
  attention: 'warning',
  question: 'warning',
  help: 'warning',
  faq: 'warning',
  caution: 'caution',
  danger: 'caution',
  error: 'caution',
  failure: 'caution',
  fail: 'caution',
  missing: 'caution',
  bug: 'caution',
  example: 'example'
}

// Handle Obsidian-style callouts (inline title, collapsible +/-, summary/tldr/info/etc.)
// that strict GitHub alert syntax leaves as plain blockquotes.
function remarkObsidianCallouts() {
  return (tree: unknown) => {
    const visit = (node: unknown): void => {
      if (!isMdastNodeLike(node)) return
      if (node.type === 'blockquote') {
        const quote = node as {
          children?: Array<{ type?: string; children?: Array<{ type?: string; value?: string }> }>
          data?: { hProperties?: Record<string, unknown> }
        }
        if (!readGitHubCalloutKind(quote.data?.hProperties?.dataCallout)) {
          const firstPara = quote.children?.[0]
          const firstText = firstPara?.type === 'paragraph' ? firstPara.children?.[0] : undefined
          if (firstText?.type === 'text' && typeof firstText.value === 'string') {
            const match = OBSIDIAN_CALLOUT_MARKER.exec(firstText.value)
            if (match) {
              const rawKind = match[1].toLowerCase()
              const kind = OBSIDIAN_CALLOUT_KIND_MAP[rawKind] ?? 'note'
              const fold = match[2] === '-' ? 'closed' : match[2] === '+' ? 'open' : undefined
              const title = match[3]?.trim() || rawKind.charAt(0).toUpperCase() + rawKind.slice(1)
              const remainder = firstText.value.slice(match[0].length)
              if (remainder) {
                firstText.value = remainder
              } else {
                const next = firstPara?.children?.[1]
                firstPara?.children?.splice(0, next?.type === 'break' ? 2 : 1)
                if ((firstPara?.children?.length ?? 0) === 0) {
                  quote.children?.splice(0, 1)
                }
              }
              quote.data = {
                ...quote.data,
                hProperties: {
                  ...quote.data?.hProperties,
                  dataCallout: kind,
                  dataCalloutTitle: title,
                  ...(fold ? { dataCalloutFold: fold } : {})
                }
              }
            }
          }
        }
      }
      if (node.type !== 'list' && Array.isArray(node.children)) {
        for (const child of node.children) visit(child)
      }
    }
    visit(tree)
  }
}
import { remarkLineBreaks } from '../../../../../../shared/markdown/remark-line-breaks'
import { remarkSkipImpossibleGfm } from '../../../../../../shared/markdown/remark-gfm-probes'
import { remarkGfmTagFilter } from '../../../../../../shared/markdown/remark-gfm-tag-filter'
import { remarkAutolinkLiteralProseBoundary } from '@/lib/markdown/remark-autolink-literal-prose-boundary'
import { rehypePierreHighlight } from '@/lib/markdown/markdown-code-highlight'
import { MARKDOWN_MATH_KATEX_SETTINGS } from '../../../../../../shared/markdown/markdown-math-rules'
import { remarkSingleDollarMath } from '../../../../../../shared/markdown/chat-markdown-math'
import {
  escapeLiteralPercent,
  filesystemPathToFileUri
} from '../../../../../../shared/file-links/file-uri-path'
import { toSameFolderFileLinkHref } from '../../../../../../shared/file-links/file-link-location'

const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/

function windowsDriveHrefToFileUri(rawHref: string): string {
  const suffixIndex = rawHref.search(/[?#]/)
  const pathPart = suffixIndex === -1 ? rawHref : rawHref.slice(0, suffixIndex)
  const suffix = suffixIndex === -1 ? '' : rawHref.slice(suffixIndex)
  let decodedPath = pathPart
  try {
    // Decode existing %XX escapes once while leaving bare % (e.g. 100%.md) literal before encoding.
    decodedPath = decodeURIComponent(escapeLiteralPercent(pathPart))
  } catch {
    decodedPath = pathPart
  }
  const baseUri = filesystemPathToFileUri(decodedPath)
  if (!suffix) {
    return baseUri
  }
  const url = new URL(baseUri)
  if (suffix.startsWith('#')) {
    url.hash = suffix
    return url.toString()
  }
  const hashIndex = suffix.indexOf('#')
  url.search = hashIndex === -1 ? suffix : suffix.slice(0, hashIndex)
  if (hashIndex !== -1) {
    url.hash = suffix.slice(hashIndex)
  }
  return url.toString()
}

type MdastNodeLike = { type?: unknown; url?: unknown; children?: unknown }

function isMdastNodeLike(value: unknown): value is MdastNodeLike {
  return typeof value === 'object' && value !== null
}

// Keep local file destinations from being mistaken for URL protocols by the sanitizer.
function remarkLocalFileLinks() {
  return (tree: unknown) => {
    const visit = (node: unknown): void => {
      if (!isMdastNodeLike(node)) {
        return
      }
      if (
        (node.type === 'link' || node.type === 'image' || node.type === 'definition') &&
        typeof node.url === 'string'
      ) {
        const url = node.url
        if (WINDOWS_DRIVE_PATH_PATTERN.test(url)) {
          try {
            node.url = windowsDriveHrefToFileUri(url)
          } catch {
            node.url = ''
          }
        } else if (node.type !== 'image') {
          node.url = toSameFolderFileLinkHref(url)
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          visit(child)
        }
      }
    }
    visit(tree)
  }
}

// Why: GitHub links also jump to `<a name>`; as an id it goes through the same sanitizer and anchor lookup.
function rehypeNamedAnchorIds() {
  return (tree: Root): void => {
    visitParents(tree, 'element', ({ tagName, properties }) => {
      if (tagName === 'a' && properties.name && !properties.id) {
        properties.id = properties.name
      }
    })
  }
}

// Authored ids are prefixed by the sanitizer; heading slugs are not.
export const MARKDOWN_PREVIEW_HTML_ID_PREFIX = 'user-content-'

const markdownPreviewSanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: MARKDOWN_PREVIEW_HTML_ID_PREFIX,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    'details',
    'summary',
    'figure',
    'figcaption',
    'mark',
    'kbd',
    'sub',
    'sup',
    'ins'
  ],
  protocols: {
    ...defaultSchema.protocols,
    // Why: keep file:// through sanitize so the click handler can open the target.
    href: [...(defaultSchema.protocols?.href ?? []), 'file'],
    // attachment: is inert in a browser; notebook cells map it to the cell's own image data.
    src: [...(defaultSchema.protocols?.src ?? []), 'file', 'attachment']
  },
  attributes: {
    ...defaultSchema.attributes,
    '*': [...(defaultSchema.attributes?.['*'] ?? []), 'id'],
    a: [
      ...(defaultSchema.attributes?.a ?? []),
      'href',
      'title',
      ['className', /^vml-[\w-]+$/],
      'dataVmlRef',
      'dataVmlHeading'
    ],
    p: [
      ...(defaultSchema.attributes?.p ?? []),
      ['className', /^vml-[\w-]+$/],
      'dataVmlTarget'
    ],
    figure: [
      ['className', /^vml-[\w-]+$/],
      'id',
      'dataVmlTarget',
      'dataVmlWidth'
    ],
    figcaption: [
      ['className', /^vml-[\w-]+$/],
      'id',
      'dataVmlTarget'
    ],
    blockquote: [
      ...(defaultSchema.attributes?.blockquote ?? []),
      [
        GITHUB_CALLOUT_SANITIZE_ATTRIBUTE[0],
        'summary',
        'example',
        ...GITHUB_CALLOUT_SANITIZE_ATTRIBUTE.slice(1)
      ],
      'dataCalloutTitle',
      ['dataCalloutFold', 'open', 'closed']
    ],
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ['className', /^language-[\w-]+$/, 'math-inline', 'math-display']
    ],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ['className', /^language-[\w-]+$/, /^vml-[\w-]+$/],
      'align',
      'dataVmlWidth',
      'dataVmlHeight',
      'dataVmlCols'
    ],
    details: [
      ...(defaultSchema.attributes?.details ?? []),
      'open',
      ['className', 'orca-details'],
      ['dataOrcaToggle', 'heading-1', 'heading-2', 'heading-3', 'heading-4', 'heading-5']
    ],
    h1: [...(defaultSchema.attributes?.h1 ?? []), 'id'],
    h2: [...(defaultSchema.attributes?.h2 ?? []), 'id'],
    h3: [...(defaultSchema.attributes?.h3 ?? []), 'id'],
    h4: [...(defaultSchema.attributes?.h4 ?? []), 'id'],
    h5: [...(defaultSchema.attributes?.h5 ?? []), 'id'],
    h6: [...(defaultSchema.attributes?.h6 ?? []), 'id'],
    img: [...(defaultSchema.attributes?.img ?? []), 'src', 'alt', 'title', 'width', 'height'],
    input: [...(defaultSchema.attributes?.input ?? []), 'type', 'checked', 'disabled'],
    pre: [...(defaultSchema.attributes?.pre ?? []), ['className', /^language-[\w-]+$/]],
    span: [...(defaultSchema.attributes?.span ?? []), ['className', /^hljs(?:-[\w-]+)?$/]],
    td: [...(defaultSchema.attributes?.td ?? []), 'align'],
    th: [...(defaultSchema.attributes?.th ?? []), 'align']
  }
}

// Obsidian-style ==highlight== syntax outside code blocks/inline code.
const HIGHLIGHT_RE = /==([^=\s](?:[^=\n]*[^=\s])?)==/g

function remarkHighlight() {
  return (tree: unknown) => {
    const visit = (node: unknown): void => {
      if (!isMdastNodeLike(node) || !Array.isArray(node.children)) return
      if (node.type === 'code' || node.type === 'inlineCode') return
      const next: unknown[] = []
      for (const child of node.children) {
        if (
          isMdastNodeLike(child) &&
          child.type === 'text' &&
          typeof (child as { value?: unknown }).value === 'string'
        ) {
          const text = (child as { value: string }).value
          HIGHLIGHT_RE.lastIndex = 0
          if (!HIGHLIGHT_RE.test(text)) {
            next.push(child)
            continue
          }
          HIGHLIGHT_RE.lastIndex = 0
          let last = 0
          let match: RegExpExecArray | null
          while ((match = HIGHLIGHT_RE.exec(text)) !== null) {
            if (match.index > last) {
              next.push({ type: 'text', value: text.slice(last, match.index) })
            }
            next.push({
              type: 'highlight',
              data: { hName: 'mark' },
              children: [{ type: 'text', value: match[1] }]
            })
            last = match.index + match[0].length
          }
          if (last < text.length) {
            next.push({ type: 'text', value: text.slice(last) })
          }
        } else {
          visit(child)
          next.push(child)
        }
      }
      node.children = next
    }
    visit(tree)
  }
}

type MarkdownPluginList = NonNullable<ReactMarkdownOptions['remarkPlugins']>
export const MARKDOWN_REMARK_PLUGINS: MarkdownPluginList = [
  remarkGfm,
  remarkSkipImpossibleGfm,
  remarkAutolinkLiteralProseBoundary,
  remarkCjkFriendly,
  remarkGitHubCallouts,
  remarkObsidianCallouts,
  remarkHighlight,
  remarkVmlBlocks,
  remarkLineBreaks,
  remarkGfmTagFilter,
  [remarkFrontmatter, MARKDOWN_FRONT_MATTER_FORMATS],
  // Single dollars follow chat's rule so prices stay prose; remark-math keeps `$$`.
  [remarkMath, { singleDollarTextMath: false }],
  remarkSingleDollarMath,
  remarkLocalFileLinks,
  remarkMarkdownDocLinks
]
export const MARKDOWN_REHYPE_NORMALIZATION_PLUGINS: MarkdownPluginList = [
  rehypeNamedAnchorIds,
  [rehypeSanitize, markdownPreviewSanitizeSchema],
  rehypeSlug,
  rehypeVmlNumbering
]
export const MARKDOWN_REHYPE_EXPANSION_PLUGINS: MarkdownPluginList = [
  rehypePierreHighlight,
  [rehypeKatex, MARKDOWN_MATH_KATEX_SETTINGS]
]

// Sanitize raw HTML before math and syntax expansion.
export const MARKDOWN_REHYPE_PLUGINS: MarkdownPluginList = [
  rehypeRaw,
  ...MARKDOWN_REHYPE_NORMALIZATION_PLUGINS,
  ...MARKDOWN_REHYPE_EXPANSION_PLUGINS
]
