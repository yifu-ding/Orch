import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { defaultRangeExtractor } from '@tanstack/react-virtual'
import {
  ArrowDown,
  Check,
  ChevronRight,
  FileText,
  MessageSquare,
  Sparkles,
  Wrench
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { apiUrl, UI } from './api'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { CollapsibleDetails } from './components/ui/collapsible'
import { LoadingSpinner } from './components/ui/LoadingSpinner'
import { cn } from './lib/cn'
import { selectedText } from './review'
import type { Item, State } from './structured-agent-session-reducer'
import { useNativeChatToolRunWindow } from './use-native-chat-tool-run-window'
import { useNativeChatTranscriptWindow } from './use-native-chat-transcript-window'

type Tool = { key: string; item: Item }
type Slot = { key: string; item: Item; tools?: Tool[] }

export function slotsOf(state: State) {
  const slots: Slot[] = []
  const calls = new Map<string, number>()

  for (const item of state.items) {
    const key = JSON.stringify([state.cursor?.epoch, item.seq])
    if (item.type === 'tool_start' || item.type === 'tool_end') {
      const turn = item.turn_id || key
      const last = slots.at(-1)
      let tools = last?.item.turn_id === item.turn_id ? last?.tools : undefined
      if (!tools) {
        calls.clear()
        tools = []
        slots.push({ key, item, tools })
      }
      const callKey = item.tool_id ? JSON.stringify([turn, item.tool_id]) : key
      const start = item.type === 'tool_end' && item.tool_id ? (calls.get(callKey) ?? -1) : -1
      if (start >= 0) {
        const prior = tools[start].item
        tools[start] = {
          key: callKey,
          item: {
            ...prior,
            ...item,
            call: item.call || prior.call,
            label: item.label || prior.label
          }
        }
      } else {
        calls.set(callKey, tools.length)
        tools.push({ key: callKey, item })
      }
    } else {
      const last = slots.at(-1)
      if (
        last &&
        item.block_id &&
        ['text', 'thinking'].includes(item.type) &&
        last.item.type === item.type &&
        last.item.turn_id === item.turn_id &&
        last.item.block_id === item.block_id
      ) {
        last.item = { ...last.item, text: (last.item.text ?? '') + (item.text ?? '') }
      } else {
        slots.push({ key, item })
      }
    }
  }
  return slots
}

export function ToolRun({ rows }: { rows: Tool[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const expanded = rows.length > 20
  const view = useNativeChatToolRunWindow({
    rows,
    getScrollElement: () => ref.current,
    isVisible: true,
    drawsEveryRow: !expanded,
    enabled: expanded,
    rangeExtractor: defaultRangeExtractor
  })
  return (
    <div
      className="tools scrollbar-sleek max-h-72 overflow-y-auto rounded-lg border border-chat-code-border bg-chat-code-surface/65 p-1.5"
      data-virtual={expanded}
      ref={ref}
    >
      <div style={{ position: 'relative', height: expanded ? view.totalSize : undefined }}>
        {view.drawn.map(({ index, start }) => {
          const { key, item } = rows[index]
          return (
            <div
              key={key}
              data-index={index}
              ref={expanded ? view.measureRow : undefined}
              style={expanded ? { position: 'absolute', width: '100%', top: start } : undefined}
            >
              <ToolOutput item={item} />
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function Talk({
  state,
  scroll,
  append
}: {
  append(text: string): void
  state: State
  scroll(top: number, end: boolean, selected: boolean): void
}) {
  const slots = useMemo(() => slotsOf(state), [state.items, state.cursor?.epoch])
  const keys = useMemo(() => slots.map((s) => s.key), [slots])
  const { scrollRef, total, virtualItems, measureRow } = useNativeChatTranscriptWindow(
    keys,
    state.browsing,
    state.scrollTop
  )
  useLayoutEffect(() => {
    const el = scrollRef.current!
    function update() {
      scroll(
        el.scrollTop,
        el.scrollHeight - el.clientHeight - el.scrollTop < 3,
        !!selectedText(el)
      )
    }
    el.addEventListener('scroll', update)
    document.addEventListener('selectionchange', update)
    return () => {
      el.removeEventListener('scroll', update)
      document.removeEventListener('selectionchange', update)
    }
  }, [scroll, scrollRef])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="transcript scrollbar-sleek native-chat-appearance">
        {!slots.length && (
          <div className="empty">
            <MessageSquare className="size-7 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">No conversation yet</p>
            <p className="text-xs text-muted-foreground">
              Send a message or use /model, /effort, /compact, or /reset.
            </p>
          </div>
        )}
        <div style={{ height: total, position: 'relative' }}>
          {virtualItems.map(({ index, start }) => {
            const { item, tools, key } = slots[index]
            const liveTools = tools?.some((t) => t.item.type === 'tool_start' && !t.item.status)
            return (
              <article
                key={key}
                ref={measureRow}
                data-index={index}
                style={{ top: start }}
                className="absolute left-0 w-full px-4 py-2"
              >
                <div className="mx-auto w-full max-w-(--chat-content-max-width)">
                  {tools ? (
                    <CollapsibleDetails
                      open
                      variant="chat"
                      summary={
                        <span className="inline-flex items-center gap-1.5">
                          <Wrench className="size-3.5 text-chat-foreground-faint" aria-hidden="true" />
                          <span>
                            {tools.length} {tools.length === 1 ? 'tool call' : 'tool calls'}
                          </span>
                          {liveTools ? (
                            <LoadingSpinner className="text-agent-working-text" />
                          ) : (
                            <Check className="size-3 text-chat-foreground-faint" aria-hidden="true" />
                          )}
                        </span>
                      }
                    >
                      <ToolRun rows={tools} />
                    </CollapsibleDetails>
                  ) : (
                    <Message item={item} append={append} />
                  )}
                </div>
              </article>
            )
          })}
        </div>
      </div>
      {state.browsing && (
        <div className="pointer-events-none absolute right-5 bottom-4 z-10">
          <div className="pointer-events-auto rounded-full shadow-floating">
            <Button
              icon={ArrowDown}
              label="Jump to latest"
              variant="outline"
              size="icon-round"
              onClick={() => {
                scrollRef.current!.scrollTop = total
                scroll(total, true, !!selectedText(scrollRef.current))
              }}
            />
          </div>
        </div>
      )}
    </div>
  )
}

export function ToolOutput({ item }: { item: Item }) {
  const [full, set] = useState<string>()
  const [error, warn] = useState('')
  const [busy, wait] = useState(false)

  async function hydrate() {
    wait(true)
    try {
      const r = await fetch(apiUrl('blob/' + encodeURIComponent(String(item.blob_sha256))))
      if (!r.ok) throw Error('Output unavailable')
      set(await r.text())
      warn('')
    } catch (e) {
      warn(String(e))
    } finally {
      wait(false)
    }
  }

  const callTitle = String(item.label || item.tool || item.type)
  const statusText = String(item.status || item.type)
  const isError = /fail|error/i.test(statusText)
  const isRunning = item.type === 'tool_start' && !item.status
  const output = full ?? item.output_head ?? item.text

  return (
    <details className="group/tool rounded-md transition-colors hover:bg-accent/35">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1 text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="size-3 shrink-0 text-muted-foreground transition-transform duration-150 group-open/tool:rotate-90 motion-reduce:transition-none"
        />
        <span
          aria-hidden="true"
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            isError
              ? 'bg-destructive'
              : isRunning
                ? 'bg-agent-working'
                : 'bg-status-success/80'
          )}
        />
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-chat-foreground">
          {callTitle}
        </span>
        {statusText !== callTitle && (
          <span className="shrink-0 font-mono text-2xs text-chat-foreground-faint">
            {statusText}
          </span>
        )}
        {item.duration_ms != null && (
          <span className="shrink-0 font-mono text-2xs tabular-nums text-chat-foreground-faint">
            {String(item.duration_ms)} ms
          </span>
        )}
      </summary>
      <div className="space-y-1.5 px-2.5 pt-1 pb-2">
        {item.call ? (
          <pre className="scrollbar-sleek overflow-x-auto rounded-md border border-chat-code-border bg-background/80 px-2.5 py-1.5 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap break-words">
            {String(item.call)}
          </pre>
        ) : null}
        {output ? (
          <pre className="scrollbar-sleek max-h-60 overflow-auto rounded-md border border-chat-code-border bg-background/60 px-2.5 py-1.5 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap break-words">
            {output}
          </pre>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {!!item.blob_sha256 && full === undefined && (
            <Button
              word="Full"
              label="Show full output"
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={hydrate}
            />
          )}
          {error && (
            <span role="alert" className="text-xs text-destructive">
              {error}
            </span>
          )}
        </div>
      </div>
    </details>
  )
}

export function Message({ item, append }: { item: Item; append(text: string): void }) {
  const ui = useContext(UI)
  const message = useRef<HTMLDivElement>(null)
  const reminders = Array.isArray(item.reminders) ? [...item.reminders] : []
  const text =
    item.type === 'input'
      ? (item.text ?? '').replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/gi, (_, body) => {
          if (!reminders.includes(body)) reminders.push(body)
          return ''
        })
      : item.text

  function insert(action: string) {
    const excerpt = selectedText(message.current) || text || ''
    append(
      action +
        ' ' +
        (item.message_id || '#' + item.seq) +
        '\n> ' +
        excerpt.replaceAll('\n', '\n> ') +
        '\n'
    )
  }

  if (item.type === 'boundary' || item.type === 'turn_end') {
    if (!text && item.type === 'turn_end') return null
    return (
      <div className="message boundary my-2 flex items-center gap-3 text-2xs text-chat-foreground-faint">
        <span className="h-px flex-1 bg-border" />
        <span>{text || 'Session boundary'}</span>
        <span className="h-px flex-1 bg-border" />
      </div>
    )
  }

  if (item.type === 'thinking') {
    return (
      <div ref={message} className="message thinking">
        <CollapsibleDetails
          variant="chat"
          summary={
            <span className="inline-flex items-center gap-1.5">
              <Sparkles className="size-3.5 text-chat-foreground-faint" aria-hidden="true" />
              <span>Thinking</span>
            </span>
          }
        >
          <div className="border-l-2 border-border pl-3 text-xs leading-relaxed whitespace-pre-wrap text-chat-foreground-faint">
            {text}
          </div>
        </CollapsibleDetails>
      </div>
    )
  }

  if (item.type === 'input') {
    const trimmed = text?.trim()
    return (
      <div ref={message} className="message input flex flex-col items-end gap-1.5">
        {(trimmed || (Array.isArray(item.skills) && item.skills.length > 0) || !!item.receipt) && (
          <div
            data-native-chat-user-bubble
            className="min-w-0 max-w-[85%] rounded-xl border border-chat-user-border bg-chat-user-surface px-3.5 py-2.5 text-sm leading-relaxed text-chat-foreground-strong shadow-2xs"
          >
            {trimmed ? (
              <div className="whitespace-pre-wrap break-words">{trimmed}</div>
            ) : null}
            {((Array.isArray(item.skills) && item.skills.length > 0) || !!item.receipt) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {Array.isArray(item.skills) &&
                  item.skills.map((s) => (
                    <Badge key={s} variant="promptPill">
                      {s}
                    </Badge>
                  ))}
                {!!item.receipt && (
                  <Badge variant="compactMuted">
                    {[
                      String(item.delivery_target || '').replaceAll('_', ' '),
                      String(item.receipt).replaceAll('_', ' ')
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Badge>
                )}
              </div>
            )}
          </div>
        )}
        {reminders.length > 0 && (
          <div className="w-full max-w-[85%]">
            <CollapsibleDetails
              variant="chat"
              summary={`Inspect system reminders (${reminders.length})`}
            >
              <div className="space-y-1.5">
                {reminders.map((r, i) => (
                  <pre
                    key={i}
                    className="scrollbar-sleek max-h-48 overflow-auto rounded-lg border border-chat-code-border bg-chat-code-surface px-3 py-2 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap break-words"
                  >
                    {String(r)}
                  </pre>
                ))}
              </div>
            </CollapsibleDetails>
          </div>
        )}
      </div>
    )
  }

  const artifacts =
    item.type === 'text'
      ? text?.match(
          /(?:^|[\s(`])((?:[\w.-]+\/)*[\w.-]+\.(?:md|csv|html|png|svg|webp|jpg|diff|txt|ts|py))\b/g
        )
      : undefined

  return (
    <div ref={message} className={cn('message space-y-2', item.type)}>
      <div className="markdown-body text-sm leading-[1.65] text-chat-foreground">
        <Markdown remarkPlugins={[remarkGfm]}>{text ?? ''}</Markdown>
      </div>
      {artifacts && artifacts.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {[...new Set(artifacts.map((m) => m.replace(/^[\s(`]/, '')))].map((path) => (
            <a
              key={path}
              href={'?review=' + encodeURIComponent(path)}
              onClick={(e) => {
                e.preventDefault()
                ui.file(path)
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs text-foreground shadow-2xs transition-colors hover:bg-accent"
            >
              <FileText className="size-3 text-muted-foreground" aria-hidden="true" />
              <span>{path}</span>
            </a>
          ))}
        </div>
      )}
      {item.type === 'text' && (
        <div className="flex items-center gap-1 pt-0.5" onMouseDown={(e) => e.preventDefault()}>
          {(['Reply', 'Quote', 'Comment'] as const).map((word) => (
            <Button
              key={word}
              word={word}
              label={word}
              variant="ghost-muted"
              size="xs"
              onClick={() => insert(word)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
