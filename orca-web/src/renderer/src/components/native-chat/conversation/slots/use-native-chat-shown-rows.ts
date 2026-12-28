import { useMemo } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  shouldHideOrchMessage,
  useOrchMessageVisibility,
  type OrchMessageVisibility
} from '@/web/orch-ui/OrchInputAttribution'
import { nativeChatShowsCiResultLines } from '../../../../../../shared/native-chat/settings/native-chat-appearance-settings'
import { withoutPullRequestEventRows } from '../../../../../../shared/native-chat/transcript/notices/native-chat-pull-request-event'
import type { NativeChatMessage } from '../../../../../../shared/native-chat/native-chat-types'
import type { NativeChatTurnRows } from './use-native-chat-turn-membership'

function withoutHiddenOrchMessages(
  rows: { messages: readonly NativeChatMessage[]; turnKeys: readonly (string | undefined)[] },
  visibility: OrchMessageVisibility
): { messages: readonly NativeChatMessage[]; turnKeys: readonly (string | undefined)[] } {
  if (!visibility.hideSystemMessages && !visibility.hideOtherAgentMessages) {
    return rows
  }
  const messages: NativeChatMessage[] = []
  const turnKeys: (string | undefined)[] = []
  for (let i = 0; i < rows.messages.length; i++) {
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
