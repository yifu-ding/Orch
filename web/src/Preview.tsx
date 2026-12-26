import { useContext, useMemo, useRef, useState, type PointerEvent } from 'react'
import { BoxSelect, MapPin, MessageSquarePlus, Minus, Move, Plus } from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import { apiUrl, UI } from './api'
import { Button } from './Button'
import { Radio } from './components/ui/checkbox'
import { cn } from './lib/cn'
import {
  bounds,
  csvRows,
  getMarkdownPreviewBlockRange,
  position,
  relative,
  selectedText,
  type Anchor,
  type Mark,
  type Note,
  type Point
} from './review'

export const raw = (path: string) => apiUrl('file-raw?path=' + encodeURIComponent(path))
type Review = { path: string; notes: Note[]; comment: (a: Anchor) => void }

export function Figure({
  image,
  path,
  notes,
  comment,
  first,
  alt
}: { image: string; first?: number; alt?: string } & Review) {
  const [zoom, scale] = useState(1)
  const [mode, pick] = useState('pan')
  const [offset, pan] = useState({ x: 0, y: 0 })
  const [box, draw] = useState<Mark>()
  const start = useRef<{ anchor: Point; delta: Point } | null>(null)
  const point = (e: PointerEvent<HTMLSpanElement>) =>
    position(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
  const marks = notes.filter(
    (n) => n.mark?.image === image && n.path === path && n.first === first
  )

  function mark(m: Mark, i: number) {
    return (
      <span
        className="mark"
        key={i}
        style={{
          left: m.x * 100 + '%',
          top: m.y * 100 + '%',
          width: m.width * 100 + '%',
          height: m.height * 100 + '%'
        }}
      >
        <b>{i + 1}</b>
      </span>
    )
  }

  return (
    <span className="figure my-2">
      <span className="inline-flex w-fit flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1 shadow-2xs">
        <Button
          icon={Minus}
          label="Zoom out"
          variant="ghost-muted"
          size="icon-xs"
          onClick={() => scale(Math.max(0.5, zoom / 1.25))}
        />
        <span className="px-1.5 font-mono text-2xs tabular-nums text-muted-foreground">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          icon={Plus}
          label="Zoom in"
          variant="ghost-muted"
          size="icon-xs"
          onClick={() => scale(Math.min(10, zoom * 1.25))}
        />
        <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
        <Button
          icon={Move}
          label="Pan image"
          variant="strip-icon"
          size="icon-xs"
          active={mode === 'pan'}
          onClick={() => pick('pan')}
        />
        <Button
          icon={MapPin}
          label="Place pin"
          variant="strip-icon"
          size="icon-xs"
          active={mode === 'pin'}
          onClick={() => pick('pin')}
        />
        <Button
          icon={BoxSelect}
          label="Draw box"
          variant="strip-icon"
          size="icon-xs"
          active={mode === 'box'}
          onClick={() => pick('box')}
        />
        <Button
          word="Fit"
          label="Reset zoom"
          variant="ghost-muted"
          size="xs"
          onClick={() => {
            scale(1)
            pan({ x: 0, y: 0 })
          }}
        />
      </span>
      <span className="canvas">
        <span
          className="plane"
          style={{
            transform: `translate(${offset.x}px,${offset.y}px) scale(${zoom})`,
            cursor: mode === 'pan' ? 'grab' : 'crosshair'
          }}
          onPointerDown={(e) => {
            start.current = {
              anchor: point(e),
              delta: { x: e.clientX - offset.x, y: e.clientY - offset.y }
            }
            e.currentTarget.setPointerCapture?.(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (!start.current) return
            const { anchor, delta } = start.current
            if (mode === 'pan') pan({ x: e.clientX - delta.x, y: e.clientY - delta.y })
            if (mode === 'box') draw(bounds(anchor, point(e), image))
          }}
          onPointerCancel={() => {
            start.current = null
            draw(undefined)
          }}
          onPointerUp={(e) => {
            if (!start.current) return
            const { anchor } = start.current
            start.current = null
            draw(undefined)
            if (mode !== 'pan')
              comment({
                path,
                first,
                last: first,
                quote: alt || image,
                mode: 'Figure',
                mark: bounds(anchor, mode === 'pin' ? anchor : point(e), image)
              })
          }}
        >
          <img draggable={false} alt={alt || image} src={raw(image)} />
          {marks.map((n, i) => mark(n.mark!, i))}
          {box && mark(box, marks.length)}
        </span>
      </span>
      {marks.length > 0 && (
        <span className="flex flex-col gap-1">
          {marks.map((m, i) => (
            <small
              key={m.id}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground"
            >
              <span className="inline-flex size-4 items-center justify-center rounded-full bg-media-note text-3xs font-semibold text-media-note-foreground">
                {i + 1}
              </span>
              <span>{m.text}</span>
            </small>
          ))}
        </span>
      )}
    </span>
  )
}

export function MarkdownReview({ text, path, notes, comment }: Review & { text: string }) {
  const ui = useContext(UI)
  const components = useMemo(() => {
    const lines = text.split('\n')
    const blocks: Components = {
      img: ({ node, alt, src }) => {
        const image = relative(path, String(src || ''))
        return image ? (
          <Figure {...{ image, path, alt, notes, comment }} first={node?.position?.start.line} />
        ) : (
          <span>{alt}</span>
        )
      },
      a: ({ href, children }) => {
        const local = relative(path, href || '')
        return local ? (
          <a
            href={'?review=' + encodeURIComponent(local)}
            onClick={(e) => {
              e.preventDefault()
              ui.file(local)
            }}
          >
            {children}
          </a>
        ) : (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        )
      }
    }

    for (const Tag of ['p', 'li', 'pre', 'table', 'h1', 'h2', 'h3', 'blockquote'] as const) {
      const renderer: Components['p'] = ({ node, children }) => {
        const rail = useRef<HTMLSpanElement>(null)
        const range = getMarkdownPreviewBlockRange(node)
        if (!range) return <Tag>{children}</Tag>
        const { startLine: first, endLine: last } = range
        const blockNotes = notes.filter(
          (n) =>
            n.path === path &&
            n.mode === 'Markdown' &&
            !n.mark &&
            n.first != null &&
            n.first >= first &&
            n.first <= last
        )
        const controls = (
          <span
            ref={rail}
            className="markdown-annotation-controls"
            onMouseDown={(e) => e.preventDefault()}
          >
            <span className="markdown-annotation-add">
              <Button
                icon={Plus}
                label={'Comment on lines ' + first + '–' + last}
                variant="outline"
                size="icon-xs"
                className="size-5 rounded shadow-2xs"
                onClick={() =>
                  comment({
                    path,
                    first,
                    last,
                    mode: 'Markdown',
                    quote:
                      selectedText(rail.current?.parentElement) ||
                      lines.slice(first - 1, last).join('\n')
                  })
                }
              />
            </span>
            {blockNotes.length > 0 && (
              <span className="mt-1 flex flex-col gap-1.5">
                {blockNotes.map((n) => (
                  <span
                    key={n.id}
                    className="block rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs leading-snug text-foreground shadow-2xs"
                  >
                    <span className="mb-0.5 flex items-center gap-1 font-mono text-3xs text-muted-foreground">
                      <MessageSquarePlus className="size-3 text-orch-brand" aria-hidden="true" />
                      <span>
                        L{n.first}
                        {n.last && n.last !== n.first ? `–${n.last}` : ''}
                      </span>
                    </span>
                    <span className="block">{n.text}</span>
                  </span>
                ))}
              </span>
            )}
          </span>
        )
        const cls = cn(
          'markdown-annotation-block',
          blockNotes.length > 0 && 'has-review-notes'
        )
        return Tag === 'li' ? (
          <li className={cls}>
            <span>{children}</span>
            {controls}
          </li>
        ) : (
          <div className={cls}>
            <Tag>{children}</Tag>
            {controls}
          </div>
        )
      }
      Object.assign(blocks, { [Tag]: renderer })
    }
    return blocks
  }, [text, path, notes, comment, ui])

  return (
    <div className="markdown-preview has-markdown-review-rail">
      <div className="markdown markdown-body">
        <Markdown
          components={components}
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeRaw, rehypeSanitize]}
        >
          {text}
        </Markdown>
      </div>
    </div>
  )
}

export function Lines({
  text,
  path,
  comment,
  mode
}: {
  text: string
  path: string
  mode: string
  comment: Review['comment']
}) {
  const [start, select] = useState<number>()
  const lines = text.split('\n')
  return (
    <div className="lines py-1">
      {start != null && (
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border bg-muted/90 px-3 py-1.5 text-xs backdrop-blur-sm">
          <span>From line {start + 1} · choose end line</span>
          <Button
            word="Cancel"
            label="Cancel range"
            variant="ghost"
            size="xs"
            onClick={() => select(undefined)}
          />
        </div>
      )}
      {lines.map((line, i) => (
        <div
          className="sourceLine group/line"
          data-prefix={mode === 'Diff' ? line[0] : ''}
          key={i}
        >
          <label className="sourceLine-gutter flex w-16 shrink-0 cursor-pointer items-center justify-end gap-1.5 border-r border-border/70 px-2 py-0.5 text-2xs tabular-nums text-muted-foreground select-none">
            <Radio
              name={'range' + path}
              checked={start === i}
              onChange={() => select(i)}
              className="size-3 [&_span]:size-3"
            />
            <span>{i + 1}</span>
          </label>
          <code className="min-w-0 flex-1 px-3 py-0.5 whitespace-pre-wrap break-all text-foreground">
            {line}
          </code>
          <span className="flex shrink-0 items-center pr-2 opacity-0 transition-opacity group-hover/line:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <Button
              icon={Plus}
              label={'Comment through line ' + (i + 1)}
              variant="ghost-muted"
              size="icon-xs"
              className="size-5"
              onClick={() => {
                const first = Math.min(start ?? i, i) + 1
                const last = Math.max(start ?? i, i) + 1
                comment({
                  path,
                  first,
                  last,
                  mode,
                  quote: lines.slice(first - 1, last).join('\n')
                })
                select(undefined)
              }}
            />
          </span>
        </div>
      ))}
    </div>
  )
}

export function CSV({ text }: { text: string }) {
  const rows = useMemo(() => csvRows(text), [text])
  const [page, go] = useState(0)
  const slice = rows.slice(page * 50, page * 50 + 50)
  return (
    <div className="flex flex-1 flex-col">
      <div className="scrollbar-sleek flex-1 overflow-auto p-3">
        <table className="w-full border-collapse text-xs">
          <tbody>
            {slice.map((row, i) => (
              <tr
                key={i}
                className={cn(
                  'border-b border-border',
                  page === 0 && i === 0
                    ? 'bg-muted/60 font-semibold text-foreground'
                    : 'even:bg-muted/20'
                )}
              >
                {row.map((cell, j) => (
                  <td key={j} className="border border-border px-2.5 py-1.5">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between border-t border-border bg-muted/25 px-3 py-1.5">
        <span className="text-2xs tabular-nums text-muted-foreground">
          Rows {Math.min(rows.length, page * 50 + 1)}–{Math.min(rows.length, page * 50 + 50)} of{' '}
          {rows.length}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            word="Back"
            label="Previous rows"
            variant="outline"
            size="xs"
            disabled={!page}
            onClick={() => go(page - 1)}
          />
          <Button
            word="Next"
            label="Next rows"
            variant="outline"
            size="xs"
            disabled={(page + 1) * 50 >= rows.length}
            onClick={() => go(page + 1)}
          />
        </div>
      </div>
    </div>
  )
}
