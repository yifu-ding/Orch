import type { Root as HastRoot, Element as HastElement, ElementContent } from 'hast'

type MdastNode = {
  type: string
  value?: string
  url?: string
  alt?: string | null
  title?: string | null
  children?: MdastNode[]
  data?: { hName?: string; hProperties?: Record<string, unknown> }
}

type VmlRowOptions = {
  width?: number
  widths?: number[]
  height?: number
  captions?: string[]
}

type VmlOptions = {
  v?: number
  type?: string
  frameWidth?: number
  cols?: number
  gap?: number
  rows?: VmlRowOptions[]
}

const VML_OPEN_RE = /^\s*<!--\s*vml\s+(\{[\s\S]*?\})\s*-->\s*$/
const VML_CLOSE_RE = /^\s*<!--\s*\/vml\s*-->\s*$/
const TARGET_TAG_RE = /\s*\{#((?:tbl|fig):[\w.-]+)\}\s*$/
const OBSIDIAN_IMAGE_RE = /!\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]/g
const INLINE_REF_RE = /@(?:fig|tbl):[\w-]+(?:\.[\w-]+)*|\[\[#([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g

function expandObsidianImageEmbeds(node: MdastNode): void {
  if (!node.children || node.type === 'code' || node.type === 'inlineCode') return
  const next: MdastNode[] = []
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('![[')) {
      OBSIDIAN_IMAGE_RE.lastIndex = 0
      let last = 0
      let match: RegExpExecArray | null
      let replaced = false
      while ((match = OBSIDIAN_IMAGE_RE.exec(child.value)) !== null) {
        replaced = true
        if (match.index > last) {
          next.push({ type: 'text', value: child.value.slice(last, match.index) })
        }
        const target = match[1]!.trim()
        const meta = match[2]?.trim()
        const alt = meta && !/^\d+$/.test(meta) ? meta : target.split('/').pop() || target
        next.push({
          type: 'image',
          url: target,
          alt,
          title: null
        })
        last = match.index + match[0].length
      }
      if (replaced) {
        if (last < child.value.length) {
          next.push({ type: 'text', value: child.value.slice(last) })
        }
        continue
      }
    } else {
      expandObsidianImageEmbeds(child)
    }
    next.push(child)
  }
  node.children = next
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback
}

function textContentOfMdast(node: MdastNode): string {
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(textContentOfMdast).join('')
}

function textContentOfHast(node: { type: string; value?: string; children?: unknown[] }): string {
  if (node.type === 'text' && typeof node.value === 'string') return node.value
  if (!Array.isArray(node.children)) return ''
  return node.children
    .map((child) => textContentOfHast(child as { type: string; value?: string; children?: unknown[] }))
    .join('')
}

function stripTrailingTagFromMdast(node: MdastNode): string | null {
  const full = textContentOfMdast(node)
  const match = TARGET_TAG_RE.exec(full)
  if (!match) return null
  const key = match[1]
  // Walk backwards from the last text leaf to remove the trailing `{#tbl:...}` / `{#fig:...}` cleanly.
  const trimLast = (cur: MdastNode): boolean => {
    if (cur.type === 'text' && typeof cur.value === 'string') {
      const m = TARGET_TAG_RE.exec(cur.value)
      if (m) {
        cur.value = cur.value.slice(0, m.index)
        return true
      }
      return false
    }
    const children = cur.children
    if (!children) return false
    for (let i = children.length - 1; i >= 0; i -= 1) {
      if (trimLast(children[i]!)) return true
    }
    return false
  }
  if (!trimLast(node)) {
    // Fallback if the tag spanned nodes (rare): don't corrupt content, still attach the label.
    return key
  }
  return key
}

function extractTagFromCaptionText(raw: string): { text: string; key: string | null } {
  const match = TARGET_TAG_RE.exec(raw)
  if (!match) return { text: raw, key: null }
  return { text: raw.slice(0, match.index).trim(), key: match[1]! }
}

function buildInlineRefNodes(text: string): MdastNode[] | null {
  INLINE_REF_RE.lastIndex = 0
  if (!INLINE_REF_RE.test(text)) return null
  INLINE_REF_RE.lastIndex = 0
  const out: MdastNode[] = []
  let last = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_REF_RE.exec(text)) !== null) {
    if (match.index > last) {
      out.push({ type: 'text', value: text.slice(last, match.index) })
    }
    const raw = match[0]
    if (raw.startsWith('@')) {
      const key = raw.slice(1)
      out.push({
        type: 'link',
        url: `#vml-ref:${encodeURIComponent(key)}`,
        data: {
          hProperties: {
            className: ['vml-ref-link'],
            dataVmlRef: key
          }
        },
        children: [{ type: 'text', value: raw }]
      })
    } else {
      const heading = (match[1] ?? '').trim()
      const alias = (match[2] ?? '').trim() || heading
      out.push({
        type: 'link',
        url: `#vml-heading:${encodeURIComponent(heading)}`,
        data: {
          hProperties: {
            className: ['vml-heading-link'],
            dataVmlHeading: heading
          }
        },
        children: [{ type: 'text', value: alias }]
      })
    }
    last = match.index + raw.length
  }
  if (last < text.length) {
    out.push({ type: 'text', value: text.slice(last) })
  }
  return out
}

function convertInlineRefs(node: MdastNode): void {
  if (!node.children || node.type === 'code' || node.type === 'inlineCode' || node.type === 'link') {
    return
  }
  const nextChildren: MdastNode[] = []
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const expanded = buildInlineRefNodes(child.value)
      if (expanded) {
        nextChildren.push(...expanded)
        continue
      }
    } else {
      convertInlineRefs(child)
    }
    nextChildren.push(child)
  }
  node.children = nextChildren
}

function isImageOnlyParagraph(node: MdastNode): boolean {
  if (node.type !== 'paragraph' || !node.children?.length) return false
  let hasImage = false
  for (const child of node.children) {
    if (child.type === 'image') {
      hasImage = true
    } else if (child.type === 'text' && !(child.value ?? '').trim()) {
      continue
    } else {
      return false
    }
  }
  return hasImage
}

function convertVmlGroup(options: VmlOptions, inner: MdastNode[]): MdastNode[] {
  const rows = Array.isArray(options.rows) ? options.rows : []
  if (options.type === 'text' || rows.length === 0) {
    // Text/table VML block: keep inner markdown intact, mark trailing `{#tbl:...}` captions.
    for (const child of inner) {
      if (child.type === 'paragraph') {
        const key = stripTrailingTagFromMdast(child)
        if (key) {
          child.data = {
            ...child.data,
            hProperties: {
              ...child.data?.hProperties,
              className: ['vml-caption'],
              dataVmlTarget: key
            }
          }
        }
      }
    }
    return [
      {
        type: 'vmlLayout',
        data: {
          hName: 'div',
          hProperties: {
            className: ['vml-layout'],
            ...(typeof options.frameWidth === 'number'
              ? { dataVmlWidth: String(clampNumber(options.frameWidth, 0.2, 1, 1)) }
              : {}),
            ...(typeof options.cols === 'number' && options.cols > 1
              ? { dataVmlCols: String(Math.round(clampNumber(options.cols, 1, 4, 1))) }
              : {})
          }
        },
        children: inner
      }
    ]
  }

  // Image gallery VML block: turn each image-only paragraph into a `<div class="vml-row">` of `<figure>`.
  const out: MdastNode[] = []
  let rowIndex = 0
  for (const child of inner) {
    if (!isImageOnlyParagraph(child)) {
      if (child.type === 'paragraph') {
        const key = stripTrailingTagFromMdast(child)
        if (key) {
          child.data = {
            ...child.data,
            hProperties: {
              ...child.data?.hProperties,
              className: ['vml-caption'],
              dataVmlTarget: key
            }
          }
        }
      }
      out.push(child)
      continue
    }
    const row = rows[rowIndex] ?? {}
    rowIndex += 1
    const images = (child.children ?? []).filter((c) => c.type === 'image')
    const figures: MdastNode[] = images.map((img, idx) => {
      const rawCaption = typeof row.captions?.[idx] === 'string' ? row.captions[idx]! : ''
      const { text: captionText, key } = extractTagFromCaptionText(rawCaption)
      const figChildren: MdastNode[] = [img]
      if (captionText || key) {
        figChildren.push({
          type: 'vmlFigcaption',
          data: {
            hName: 'figcaption',
            hProperties: {
              className: ['vml-caption']
            }
          },
          children: captionText ? [{ type: 'text', value: captionText }] : []
        })
      }
      return {
        type: 'vmlFigure',
        data: {
          hName: 'figure',
          hProperties: {
            className: ['vml-figure'],
            ...(key ? { dataVmlTarget: key } : {}),
            ...(typeof row.widths?.[idx] === 'number'
              ? { dataVmlWidth: String(clampNumber(row.widths[idx], 0.05, 100, 1)) }
              : {})
          }
        },
        children: figChildren
      }
    })
    out.push({
      type: 'vmlRow',
      data: {
        hName: 'div',
        hProperties: {
          className: ['vml-row'],
          ...(typeof row.width === 'number'
            ? { dataVmlWidth: String(clampNumber(row.width, 0.2, 1, 1)) }
            : {}),
          ...(typeof row.height === 'number'
            ? { dataVmlHeight: String(Math.round(clampNumber(row.height, 80, 900, 240))) }
            : {}),
          dataVmlCols: String(figures.length)
        }
      },
      children: figures
    })
  }
  return out
}

function processBlockChildren(children: MdastNode[]): MdastNode[] {
  const out: MdastNode[] = []
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!
    if (child.type === 'html' && typeof child.value === 'string') {
      const openMatch = VML_OPEN_RE.exec(child.value)
      if (openMatch) {
        let options: VmlOptions = {}
        try {
          options = JSON.parse(openMatch[1]!) as VmlOptions
        } catch {
          options = {}
        }
        const inner: MdastNode[] = []
        let closed = false
        while (i + 1 < children.length) {
          i += 1
          const next = children[i]!
          if (next.type === 'html' && typeof next.value === 'string' && VML_CLOSE_RE.test(next.value)) {
            closed = true
            break
          }
          inner.push(next)
        }
        if (closed) {
          out.push(...convertVmlGroup(options, inner))
          continue
        }
        // Unclosed comment: keep original nodes untouched.
        out.push(child, ...inner)
        continue
      }
    }
    if (child.type === 'paragraph') {
      const key = stripTrailingTagFromMdast(child)
      if (key) {
        child.data = {
          ...child.data,
          hProperties: {
            ...child.data?.hProperties,
            className: ['vml-caption'],
            dataVmlTarget: key
          }
        }
      }
    }
    out.push(child)
  }
  return out
}

/**
 * Preview-only support for Obsidian Adjustable Media (`<!-- vml {...} -->`) blocks,
 * `{#tbl:...}` / `{#fig:...}` caption anchors, `@tbl:...` / `@fig:...` cross-references,
 * and `[[#Heading|Alias]]` section jump links.
 */
export function remarkVmlBlocks(): (tree: unknown) => void {
  return (tree: unknown) => {
    const root = tree as MdastNode
    if (!root || !Array.isArray(root.children)) return
    expandObsidianImageEmbeds(root)
    root.children = processBlockChildren(root.children)
    convertInlineRefs(root)
  }
}

function toDomId(key: string): string {
  return 'vml-' + key.replace(/[^a-zA-Z0-9_-]+/g, '-')
}

function normalizeHeading(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

function walkHast(node: HastRoot | HastElement, visitor: (el: HastElement) => void): void {
  if (node.type === 'element') {
    visitor(node)
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (child.type === 'element') {
        walkHast(child, visitor)
      }
    }
  }
}

/**
 * Runs after rehypeSanitize & rehypeSlug to number `{#fig:...}` / `{#tbl:...}` captions,
 * resolve `@tbl:...` / `@fig:...` links to `Table N` / `Figure N`, and wire `[[#Heading]]`
 * links to rehypeSlug heading IDs.
 */
export function rehypeVmlNumbering(): (tree: HastRoot) => void {
  return (tree: HastRoot) => {
    const counts = { fig: 0, tbl: 0 }
    const targets = new Map<string, { id: string; label: string }>()
    const headings = new Map<string, string>()

    walkHast(tree, (el) => {
      if (/^h[1-6]$/.test(el.tagName) && typeof el.properties.id === 'string' && el.properties.id) {
        const headingText = normalizeHeading(textContentOfHast(el))
        if (headingText && !headings.has(headingText)) {
          headings.set(headingText, el.properties.id)
        }
      }
      const rawTarget = el.properties.dataVmlTarget
      if (typeof rawTarget === 'string' && (rawTarget.startsWith('fig:') || rawTarget.startsWith('tbl:'))) {
        const kind = rawTarget.startsWith('fig:') ? 'fig' : 'tbl'
        counts[kind] += 1
        const label = (kind === 'fig' ? 'Figure ' : 'Table ') + counts[kind]
        const id = toDomId(rawTarget)
        el.properties.id = id
        targets.set(rawTarget, { id, label })

        const captionEl =
          el.tagName === 'figure'
            ? (el.children.find((c): c is HastElement => c.type === 'element' && c.tagName === 'figcaption') ?? el)
            : el
        const prefixNode: ElementContent = {
          type: 'element',
          tagName: 'strong',
          properties: { className: ['vml-caption-label'] },
          children: [{ type: 'text', value: `${label}. ` }]
        }
        captionEl.children.unshift(prefixNode)
      }
    })

    walkHast(tree, (el) => {
      // Resolve @tbl:... / @fig:... references inside callout titles (e.g. `> [!example] @tbl:foo - 另外发现`).
      if (typeof el.properties.dataCalloutTitle === 'string' && /@(?:fig|tbl):/.test(el.properties.dataCalloutTitle)) {
        const rawTitle = el.properties.dataCalloutTitle
        const titleRefRe = /@(?:fig|tbl):[\w-]+(?:\.[\w-]+)*/g
        const parts: Array<{ text?: string; refId?: string; label?: string; missing?: string }> = []
        let last = 0
        let plain = ''
        let match: RegExpExecArray | null
        while ((match = titleRefRe.exec(rawTitle)) !== null) {
          if (match.index > last) {
            const chunk = rawTitle.slice(last, match.index)
            parts.push({ text: chunk })
            plain += chunk
          }
          const key = match[0].slice(1)
          const target = targets.get(key)
          if (target) {
            parts.push({ refId: target.id, label: target.label })
            plain += target.label
          } else {
            parts.push({ missing: match[0] })
            plain += match[0]
          }
          last = match.index + match[0].length
        }
        if (last < rawTitle.length) {
          const tail = rawTitle.slice(last)
          parts.push({ text: tail })
          plain += tail
        }
        el.properties.dataCalloutTitle = plain
        el.properties.dataCalloutTitleRefs = JSON.stringify(parts)
      }
      if (el.tagName !== 'a') return
      const ref = el.properties.dataVmlRef
      if (typeof ref === 'string') {
        const target = targets.get(ref)
        if (target) {
          el.properties.href = `#${target.id}`
          el.properties.className = ['vml-ref-link']
          el.children = [{ type: 'text', value: target.label }]
        } else {
          el.properties.className = ['vml-ref-missing']
          delete el.properties.href
        }
        return
      }
      const heading = el.properties.dataVmlHeading
      if (typeof heading === 'string') {
        const headingId = headings.get(normalizeHeading(heading))
        if (headingId) {
          el.properties.href = `#${headingId}`
          el.properties.className = ['vml-heading-link']
        } else {
          el.properties.className = ['vml-ref-missing']
          delete el.properties.href
        }
      }
    })
  }
}
