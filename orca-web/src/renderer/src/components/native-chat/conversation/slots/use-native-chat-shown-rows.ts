import { useMemo } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  isInternalOrchCheckPrompt,
  isSilentOrchReplyText,
  shouldHideOrchMessage,
  useOrchMessageVisibility,
  type OrchMessageVisibility
} from '@/web/orch-ui/OrchInputAttribution'
import { nativeChatShowsCiResultLines } from '../../../../../../shared/native-chat/settings/native-chat-appearance-settings'
import { withoutPullRequestEventRows } from '../../../../../../shared/native-chat/transcript/notices/native-chat-pull-request-event'
import type { NativeChatMessage } from '../../../../../../shared/native-chat/native-chat-types'
import type { NativeChatTurnRows } from './use-native-chat-turn-membership'

function messagePlainText(msg: NativeChatMessage): string {
  const parts: string[] = []
  if (Array.isArray(msg.blocks)) {
    for (const block of msg.blocks) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  if (!parts.length) {
    const maybeContent = (msg as { content?: unknown }).content
    if (typeof maybeContent === 'string') {
      parts.push(maybeContent)
    } else if (Array.isArray(maybeContent)) {
      for (const block of maybeContent) {
        if (block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string') {
          parts.push((block as { text: string }).text)
        }
      }
    }
  }
  return parts.join('\n')
}

function withoutHiddenOrchMessages(
  rows: { messages: readonly NativeChatMessage[]; turnKeys: readonly (string | undefined)[] },
  visibility: OrchMessageVisibility
): { messages: readonly NativeChatMessage[]; turnKeys: readonly (string | undefined)[] } {
  const messages: NativeChatMessage[] = []
  const turnKeys: (string | undefined)[] = []
  const hiddenIndexes = new Set<number>()
  for (let i = 0; i < rows.messages.length; i++) {
    const msg = rows.messages[i]!
    const text = messagePlainText(msg)
    if (isSilentOrchReplyText(text)) {
      hiddenIndexes.add(i)
      // Also hide the immediately preceding internal check prompt paired with this <silent/> reply.
      for (let j = i - 1; j >= 0; j--) {
        if (hiddenIndexes.has(j)) continue
        const prev = rows.messages[j]!
        if (prev.role === 'user' && isInternalOrchCheckPrompt(messagePlainText(prev))) {
          hiddenIndexes.add(j)
          break
        }
        if (prev.role === 'user' || prev.role === 'assistant') {
          break
        }
      }
    }
  }
  for (let i = 0; i < rows.messages.length; i++) {
    if (hiddenIndexes.has(i)) continue
    const msg = rows.messages[i]!
    if (shouldHideOrchMessage(msg.from, visibility)) {
      continue
    }
    messages.push(msg)
    turnKeys.push(rows.turnKeys[i])
  }
  return messages.length === rows.messages.length ? rows : { messages, turnKeys }
}

/** The rows the transcript draws (CI result lines leave it entirely unless shown), their turns,
 *  and the same rows as of their last change other than a streaming reply's text. */
export function useNativeChatShownRows(turnRows: NativeChatTurnRows): {
  messages: readonly NativeChatMessage[]
  turnKeys: readonly (string | undefined)[]
  structureMessages: readonly NativeChatMessage[] | undefined
} {
  const showCiResultLines = useAppStoreKey('settings', (settings) =>
    nativeChatShowsCiResultLines(settings)
  )
  const visibility = useOrchMessageVisibility()
  const shown = useMemo(() => {
    const base = showCiResultLines ? turnRows : withoutPullRequestEventRows(turnRows)
    return withoutHiddenOrchMessages(base, visibility)
  }, [showCiResultLines, turnRows, visibility])
  const { structureMessages, turnKeys } = turnRows
  // Built from the saved rows, so it and the turns it pairs with hold while a reply streams.
  const structure = useMemo(() => {
    if (!structureMessages) return undefined
    const base = showCiResultLines
      ? { messages: structureMessages, turnKeys }
      : withoutPullRequestEventRows({ messages: structureMessages, turnKeys })
    return withoutHiddenOrchMessages(base, visibility)
  }, [showCiResultLines, structureMessages, turnKeys, visibility])
  return {
    messages: shown.messages,
    turnKeys: structure?.turnKeys ?? shown.turnKeys,
    structureMessages: structure?.messages
  }
}
