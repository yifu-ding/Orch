import { useEffect, useMemo, useState } from 'react'
import { Send } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import {
  isToolCallBlock,
  isToolResultBlock,
  type NativeChatBlock,
  type NativeChatToolCallBlock,
  type NativeChatToolResultBlock
} from '../../../../../../shared/native-chat/native-chat-types'
import {
  NativeChatCommandMetadata,
  NativeChatSearchResults,
  NativeChatToolName
} from './NativeChatToolAnnotations'
import { NativeChatToolIcon } from './NativeChatToolIcon'
import { NativeChatToolFileTarget } from './NativeChatToolFileTarget'
import { NativeChatDiffView } from '../diffs/NativeChatDiffView'
import { NativeChatHighlightedCode } from '../../markdown/code/NativeChatHighlightedCode'
import { NativeChatMarkdown } from '../../markdown/NativeChatMarkdown'
import { truncateToolDetail } from '../../../../../../shared/native-chat/tools/native-chat-tool-summary'
import { useNativeChatCommandFind } from '../../viewport/find/use-native-chat-command-find'
import { nativeChatToolRowVerb } from './native-chat-tool-line-label'
import { NATIVE_CHAT_TOOL_ACTIVITY_COPY } from '../../../../../../shared/native-chat/tools/native-chat-tool-activity'
import {
  formatOrchSendMessageBody,
  isOrchSendMessageToolName,
  parseOrchSendMessageInput
} from '../../../../../../shared/native-chat/tools/native-chat-tool-line-label'
import { nativeChatToolLineView } from '../../../../../../shared/native-chat/tools/native-chat-tool-line-view'
import { nativeChatToolFullPayload } from '../../../../../../shared/native-chat/tools/native-chat-tool-output'
import type { NativeChatWebSearchResult } from '../../../../../../shared/native-chat/tools/native-chat-tool-identity'
import {
  diffFromText,
  diffFromToolCall
} from '../../../../../../shared/native-chat/tools/native-chat-diff'
import { NativeChatExpandable } from '../../messages/disclosure/NativeChatExpandable'
import { useNativeChatDisclosure } from '../../messages/disclosure/native-chat-disclosure-store'
import { NativeChatTimelineRightSlot } from '../../messages/events/native-chat-timeline-row'
import { NativeChatToolOutput } from './NativeChatToolOutput'
import { useNativeChatVisualOwner } from '@/components/native-chat/media/visuals/native-chat-visual-owner'
import { readStructuredAgentSessionItem } from '@/runtime/native-chat/journal/structured-agent-session-journal-reads'
import { supportsStructuredAgentSessionItemDetail } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-support'

const TARGET_CLASS =
  'min-w-0 truncate text-chat-foreground transition-colors group-hover/tool-line:text-chat-foreground-strong'

const SEND_MESSAGE_TRUNCATION_MARKER = /\n?… \(\d+ bytes\)$/

function cleanSendMessageOutputFallback(raw: string | undefined): string {
  if (!raw) return ''
  return raw.replace(SEND_MESSAGE_TRUNCATION_MARKER, '').trim()
}

/** Lazy-loaded readable body for an Orch `send_message` dispatch; mounted only while expanded. */
function OrchSendMessageDetail({
  block,
  body
}: {
  block: NativeChatToolCallBlock
  body: NativeChatToolResultBlock | undefined
}): React.JSX.Element {
  const t = useTranslate()
  const owner = useNativeChatVisualOwner()
  const parsed = useMemo(() => parseOrchSendMessageInput(block.input), [block.input])
  const inlineFormatted = useMemo(() => formatOrchSendMessageBody(parsed), [parsed])
  const outputFallback = useMemo(
    () => cleanSendMessageOutputFallback(body?.output),
    [body?.output]
  )
  const itemId = body?.fullOutputItemId
  const [loadedText, setLoadedText] = useState<string | null>(null)
  const [loading, setLoading] = useState<boolean>(() => Boolean(itemId && owner))

  useEffect(() => {
    if (!itemId || !owner) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void (async () => {
      try {
        const supported = await supportsStructuredAgentSessionItemDetail(owner.target)
        if (!supported || cancelled) {
          if (!cancelled) setLoading(false)
          return
        }
        const item = await readStructuredAgentSessionItem(owner.target, owner.sessionId, itemId)
        if (cancelled) return
        const payload = item?.itemId === itemId ? nativeChatToolFullPayload(item.body) : null
        const head = payload?.head?.trim() ?? ''
        if (head) {
          setLoadedText(head)
        }
      } catch {
        // Fall back to inline parsed message body cleanly.
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [itemId, owner])

  const displayText =
    loadedText ??
    (outputFallback && (parsed.truncated || !inlineFormatted) ? outputFallback : inlineFormatted) ??
    outputFallback

  return (
    <div
      data-testid="orch-send-message-detail"
      className="ml-5 my-1.5 rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-sm text-chat-foreground"
    >
      {loading && !displayText ? (
        <p className="text-xs text-chat-foreground-faint">
          {t('orch.chat.tool.loadingSentMessage', 'Loading message…')}
        </p>
      ) : displayText ? (
        <NativeChatMarkdown content={displayText} variant="compact" className="text-sm" />
      ) : (
        <p className="text-xs text-chat-foreground-faint">
          {t('orch.chat.tool.emptySentMessage', 'No message body recorded.')}
        </p>
      )}
    </div>
  )
}

/** Mount detail separately so collapsed rows do no diff work. */
function ToolLineDetail({
  block,
  body,
  fullCommand,
  commandLanguage,
  results
}: {
  block: NativeChatBlock
  body: NativeChatToolResultBlock | undefined
  fullCommand: string | null
  commandLanguage: string | null
  results: NativeChatWebSearchResult[]
}): React.JSX.Element {
  const diff = isToolCallBlock(block)
    ? diffFromToolCall(block.name, block.input)
    : isToolResultBlock(block)
      ? diffFromText(block.output)
      : null
  return (
    <div className="ml-5 space-y-1.5 py-1">
      {results.length > 0 ? <NativeChatSearchResults results={results} /> : null}
      {diff ? <NativeChatDiffView lines={diff} /> : null}
      {!diff && fullCommand ? (
        <pre
          data-native-chat-code-content
          className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-chat-code-border bg-chat-code-surface p-2 font-mono text-chat-code text-chat-foreground scrollbar-sleek"
        >
          {commandLanguage ? (
            <NativeChatHighlightedCode code={fullCommand} language={commandLanguage} />
          ) : (
            fullCommand
          )}
        </pre>
      ) : null}
      {body ? <NativeChatToolOutput body={body} /> : null}
    </div>
  )
}

/** A tool sentence with its output behind its own remembered disclosure. */
export function NativeChatToolLine({
  block,
  result,
  disclosureKey,
  defaultOpen = false
}: {
  block: NativeChatBlock
  /** Pair output with its call instead of adding a separate Result row. */
  result?: NativeChatToolResultBlock
  /** Identity this line's open state is remembered under while it is unmounted. */
  disclosureKey?: string
  defaultOpen?: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  const isCall = isToolCallBlock(block)
  const isSendMessage = isCall && isOrchSendMessageToolName(block.name)
  const sendPayload = useMemo(
    () => (isSendMessage ? parseOrchSendMessageInput(block.input) : null),
    [block, isSendMessage]
  )
  const { open: expanded, setOpen: setExpanded } = useNativeChatDisclosure(
    disclosureKey,
    isSendMessage ? false : defaultOpen
  )

  const view = useMemo(
    () =>
      isToolCallBlock(block) || isToolResultBlock(block)
        ? nativeChatToolLineView(block, result)
        : null,
    [block, result]
  )
  const command = view?.label?.fullCommand ?? null
  const words = view?.label?.target ?? null
  const found = useNativeChatCommandFind(
    words,
    expanded && view?.label?.commandDetail ? words : command
  )
  if (!view) {
    return null
  }
  const name = isCall
    ? block.name
    : t('components.native-chat.tool.result', NATIVE_CHAT_TOOL_ACTIVITY_COPY.result)
  const { label: sharedLabel, body, resultPreview, failed, results, hasDetail } = view
  const effectiveHasDetail = isSendMessage ? true : hasDetail
  const label = sharedLabel && {
    ...sharedLabel,
    verb: sharedLabel.verb === null ? null : nativeChatToolRowVerb(sharedLabel.verb, t)
  }
  // A call opens to its output; its arguments are the row's own words, bar a shortened command.
  const fullCommand = isSendMessage ? null : (label?.commandDetail ?? null)
  const commandAlone =
    !isSendMessage &&
    label?.command === true &&
    (label.verb !== null || label.described) &&
    label.target.length > 0

  return (
    <div data-orch-send-message-row={isSendMessage ? 'true' : undefined}>
      <button
        type="button"
        onClick={() => effectiveHasDetail && setExpanded(!expanded)}
        className={cn(
          'group/tool-line group/timeline-row flex min-h-6.5 w-full items-center gap-1.5 rounded-md text-left font-sans text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          effectiveHasDetail ? 'cursor-pointer' : 'cursor-default'
        )}
        aria-expanded={effectiveHasDetail ? expanded : undefined}
        // Hover text, which screen readers read after the row's words.
        title={command === null ? undefined : truncateToolDetail(command)}
      >
        {isSendMessage ? (
          <span
            className={cn(
              'flex size-3.5 shrink-0 items-center justify-center',
              failed
                ? 'text-destructive opacity-70 forced-colors:opacity-100'
                : 'text-blue-500/85 dark:text-blue-400/85'
            )}
          >
            <Send aria-hidden className="size-3.5" />
          </span>
        ) : isCall ? (
          <NativeChatToolIcon
            mcpIdentity={block.mcpIdentity}
            rowWord={name}
            input={block.input}
            className={
              failed
                ? 'text-destructive opacity-70 forced-colors:opacity-100'
                : 'text-chat-foreground-faint'
            }
          />
        ) : (
          /* Translated result labels identify no tool category; reserve an empty slot for alignment. */
          <span aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          {label?.verb && label.verb !== name ? <span className="sr-only">{name} </span> : null}
          {commandAlone ? (
            // The run's header already says these ran; the row is the command itself, or what it was for.
            label?.described ? null : (
              <span className="sr-only">{label?.verb} </span>
            )
          ) : (
            <span
              className={cn(
                'text-chat-foreground-faint transition-colors group-hover/tool-line:text-chat-foreground',
                label?.verb ? 'shrink-0' : 'min-w-0 truncate',
                isSendMessage && 'font-medium'
              )}
            >
              {label?.verb ??
                (isCall ? (
                  <NativeChatToolName name={name} mcpIdentity={block.mcpIdentity} />
                ) : (
                  name
                ))}
            </span>
          )}
          {isSendMessage ? (
            sendPayload?.to ? (
              <span
                data-testid="orch-send-message-recipient"
                className="inline-flex min-w-0 items-center gap-1 rounded-md border border-blue-500/25 bg-blue-500/10 px-1.5 py-0.5 text-xs font-medium text-blue-700 dark:border-blue-400/25 dark:bg-blue-400/10 dark:text-blue-300"
                title={label?.title || undefined}
              >
                <span className="truncate">→ {sendPayload.to}</span>
                {sendPayload.review ? (
                  <span className="shrink-0 text-[11px] opacity-80">· review</span>
                ) : null}
              </span>
            ) : label?.target ? (
              <span
                data-testid="orch-send-message-recipient"
                className={TARGET_CLASS}
                title={label.title}
              >
                {label.target}
              </span>
            ) : null
          ) : label?.filePath ? (
            <NativeChatToolFileTarget
              path={label.filePath}
              label={label.target}
              className={TARGET_CLASS}
            />
          ) : (label?.target ?? resultPreview) ? (
            <span
              dir={command === null ? undefined : 'auto'}
              className={cn(
                TARGET_CLASS,
                (found !== null || (expanded && command !== null && fullCommand === null)) &&
                  'whitespace-normal break-words'
              )}
              title={command === null ? (label?.title ?? resultPreview) : undefined}
            >
              {found ?? label?.target ?? resultPreview}
            </span>
          ) : null}
          {isCall && !isSendMessage ? <NativeChatCommandMetadata block={block} /> : null}
        </span>
        {effectiveHasDetail ? (
          <NativeChatTimelineRightSlot kind="chevron" open={expanded} className="ms-0 size-3.5" />
        ) : null}
      </button>
      {effectiveHasDetail ? (
        <NativeChatExpandable deferMount={isSendMessage} open={expanded}>
          {isSendMessage ? (
            expanded ? (
              <OrchSendMessageDetail block={block} body={body} />
            ) : null
          ) : (
            <ToolLineDetail
              block={block}
              body={body}
              fullCommand={fullCommand}
              commandLanguage={label?.commandLanguage ?? null}
              results={results}
            />
          )}
        </NativeChatExpandable>
      ) : null}
    </div>
  )
}
