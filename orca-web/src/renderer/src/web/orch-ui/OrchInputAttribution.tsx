import React, { useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight, SquareTerminal } from 'lucide-react'
import { AgentVariantIcon } from '@/components/agent/icons/AgentVariantIcon'
import { NativeChatMarkdown } from '@/components/native-chat/markdown/NativeChatMarkdown'
import { NativeChatCodeBlock } from '@/components/native-chat/markdown/code/NativeChatCodeBlock'
import { NativeChatMessageTimestamp } from '@/components/native-chat/messages/rows/NativeChatMessageTimestamp'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { getUiLanguageTag, translate } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { TuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent'
import type { AgentJournalTypedBy } from '../../../../shared/agent-session/journal/agent-journal-typed-by'
import type { AgentMessageSource } from '../../../../shared/agent-session/journal/agent-session-message-source'
import { getOrchHubSnapshot } from '../orch-bridge/orch-hub-store'
import {
  mapOrcaAgentToOrchBackend,
  mapOrchBackendToOrcaAgent,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'

function isChineseUiLanguage(): boolean {
  try {
    return Boolean(getUiLanguageTag()?.toLowerCase().startsWith('zh'))
  } catch {
    return false
  }
}

export function formatLocalizedOrchAttributionBadge(
  attribution: Pick<OrchResolvedInputAttribution, 'senderRole' | 'senderDisplay' | 'badgeLabel'>,
  t: Translate = translate
): string {
  const zh = isChineseUiLanguage()
  if (attribution.senderRole === 'user') {
    return t('orch.inputAttribution.fromUser', zh ? '来自用户' : 'From User')
  }
  if (attribution.senderRole === 'system') {
    return t('orch.inputAttribution.system', zh ? '系统' : 'System')
  }
  if (attribution.senderRole === 'manager') {
    return t('orch.inputAttribution.fromManager', zh ? '来自总控 (Manager)' : 'From Manager')
  }
  return t(
    'orch.inputAttribution.fromAgent',
    zh ? '来自 {{name}}' : 'From {{name}}',
    { name: attribution.senderDisplay }
  )
}

export const ORCH_INPUT_COLLAPSE_LINE_LIMIT = 10
export const ORCH_INPUT_COLLAPSE_CHAR_LIMIT = 600

export type OrchInputSenderRole =
  | 'user'
  | 'manager'
  | 'worker'
  | 'critic'
  | 'monitor'
  | 'fixer'
  | 'auditor'
  | 'advisor'
  | 'system'

const ORCH_NON_USER_ROLES = new Set<string>([
  'manager',
  'worker',
  'critic',
  'monitor',
  'fixer',
  'auditor',
  'advisor',
  'system'
])

export type OrchResolvedInputAttribution = {
  senderId: string
  senderDisplay: string
  senderRole: OrchInputSenderRole
  badgeLabel: string
  backend?: string
}

function normalizeSenderRole(rawRole?: string, rawSender?: string): OrchInputSenderRole {
  const r = (rawRole ?? '').trim().toLowerCase()
  const s = (rawSender ?? '').trim().toLowerCase()
  if (r === 'user' || s === 'user' || s === 'human') return 'user'
  if (r === 'system' || r === 'orch' || s === 'orch' || s === 'system') return 'system'
  if (r === 'manager' || s === 'manager') return 'manager'
  if (r === 'critic' || r === 'verifier' || r === 'reviewer' || s.startsWith('critic')) {
    return 'critic'
  }
  if (r === 'worker' || s.startsWith('worker')) return 'worker'
  if (r === 'monitor' || s.startsWith('monitor')) return 'monitor'
  if (r === 'fixer' || s.startsWith('fixer')) return 'fixer'
  if (r === 'auditor' || s.startsWith('auditor')) return 'auditor'
  if (r === 'advisor' || s.startsWith('advisor')) return 'advisor'
  return 'system'
}

export function resolveOrchInputAttribution(
  input: {
    sender?: string
    sender_role?: string
    role?: string
  },
  roster: readonly OrchRosterMember[] = []
): OrchResolvedInputAttribution {
  const rawSender = (input.sender ?? '').trim()
  const matchedMember = rawSender
    ? roster.find(
        (m) =>
          m.id.toLowerCase() === rawSender.toLowerCase() ||
          m.display.toLowerCase() === rawSender.toLowerCase()
      )
    : undefined

  const senderRole = normalizeSenderRole(
    input.sender_role || matchedMember?.role || (input.role !== 'user' ? input.role : ''),
    rawSender
  )

  if (senderRole === 'user') {
    return {
      senderId: 'user',
      senderDisplay: 'User',
      senderRole: 'user',
      badgeLabel: 'From User'
    }
  }

  if (senderRole === 'system') {
    return {
      senderId: 'orch',
      senderDisplay: 'System',
      senderRole: 'system',
      badgeLabel: 'System'
    }
  }

  if (senderRole === 'manager') {
    return {
      senderId: matchedMember?.id || 'manager',
      senderDisplay: 'Manager',
      senderRole: 'manager',
      badgeLabel: 'From Manager',
      backend: matchedMember?.backend
    }
  }

  const display = matchedMember?.alias || matchedMember?.display || rawSender || senderRole
  return {
    senderId: matchedMember?.id || rawSender || senderRole,
    senderDisplay: display,
    senderRole,
    badgeLabel: `From ${display}`,
    backend: matchedMember?.backend
  }
}

export function buildOrchAgentMessageSource(
  attribution: OrchResolvedInputAttribution,
  projectId: string
): AgentMessageSource | undefined {
  if (attribution.senderRole === 'user') {
    return undefined
  }
  const agentType = attribution.backend
    ? mapOrchBackendToOrcaAgent(attribution.backend)
    : attribution.senderRole === 'system'
      ? undefined
      : 'claude'
  const relation =
    attribution.senderRole === 'manager'
      ? ('coordinator' as const)
      : attribution.senderRole === 'worker'
        ? ('worker' as const)
        : ('none' as const)

  return {
    kind: 'agent',
    senders: [
      {
        party: {
          address:
            attribution.senderRole === 'system'
              ? 'orch-system'
              : `orch:${projectId}:${attribution.senderId}:${attribution.senderRole}`,
          terminalHandle: null,
          orcaSessionId: null
        },
        name: attribution.badgeLabel,
        ...(agentType ? { agent: agentType } : {}),
        relation
      }
    ],
    orchestration: null
  }
}

export function extractOrchIncomingAttributionFromSource(
  from: AgentMessageSource | undefined
): OrchResolvedInputAttribution | null {
  if (!from || from.kind !== 'agent') return null
  const sender = from.senders[0]
  if (!sender) return null
  const address = sender.party?.address ?? ''
  if (address === 'orch-system') {
    return resolveOrchInputAttribution({ sender: 'orch', sender_role: 'system' })
  }
  if (!address.startsWith('orch:')) {
    return null
  }
  const parts = address.split(':')
  const maybeTrailingRole = parts.length >= 4 ? (parts[parts.length - 1] ?? '').trim().toLowerCase() : ''
  const hasExplicitRole = Boolean(maybeTrailingRole && ORCH_NON_USER_ROLES.has(maybeTrailingRole))
  const projectId = parts.length >= 3 ? (parts[1] ?? '').trim() : ''
  const senderId = hasExplicitRole
    ? parts.slice(2, -1).join(':').trim()
    : parts.length >= 3
      ? parts.slice(2).join(':').trim()
      : (parts[1] ?? '').trim()
  const snap = getOrchHubSnapshot()
  const project =
    (projectId ? snap.projects.find((p) => p.id === projectId) : undefined) ?? snap.activeProject
  const roster = project?.roster ?? []
  const roleHint =
    (hasExplicitRole ? maybeTrailingRole : '') ||
    (sender.relation === 'coordinator'
      ? 'manager'
      : sender.relation === 'worker'
        ? 'worker'
        : '')
  const fallbackSender =
    senderId ||
    (sender.name ? sender.name.replace(/^from\s+/i, '').trim() : '') ||
    'orch'
  const resolved = resolveOrchInputAttribution(
    {
      sender: fallbackSender,
      ...(roleHint ? { sender_role: roleHint } : {})
    },
    roster
  )
  if (!resolved.backend && sender.agent && resolved.senderRole !== 'system') {
    return {
      ...resolved,
      backend: mapOrcaAgentToOrchBackend(sender.agent)
    }
  }
  return resolved
}

export type OrchMessageVisibility = {
  hideSystemMessages: boolean
  hideOtherAgentMessages: boolean
}

const HIDE_SYSTEM_KEY = 'orch-hide-system-messages'
const HIDE_OTHER_AGENTS_KEY = 'orch-hide-other-agent-messages'
const visibilityListeners = new Set<() => void>()
let cachedVisibility: OrchMessageVisibility | null = null

function readVisibilityFromStorage(): OrchMessageVisibility {
  try {
    return {
      hideSystemMessages: localStorage.getItem(HIDE_SYSTEM_KEY) === 'true',
      hideOtherAgentMessages: localStorage.getItem(HIDE_OTHER_AGENTS_KEY) === 'true'
    }
  } catch {
    return { hideSystemMessages: false, hideOtherAgentMessages: false }
  }
}

export function getOrchMessageVisibility(): OrchMessageVisibility {
  if (!cachedVisibility) {
    cachedVisibility = readVisibilityFromStorage()
  }
  return cachedVisibility
}

export function setOrchMessageVisibility(patch: Partial<OrchMessageVisibility>): void {
  const next: OrchMessageVisibility = {
    ...getOrchMessageVisibility(),
    ...patch
  }
  cachedVisibility = next
  try {
    localStorage.setItem(HIDE_SYSTEM_KEY, String(next.hideSystemMessages))
    localStorage.setItem(HIDE_OTHER_AGENTS_KEY, String(next.hideOtherAgentMessages))
  } catch {
    // Ignore storage quota/privacy failures; keep in-memory state.
  }
  for (const listener of visibilityListeners) listener()
}

function subscribeOrchMessageVisibility(listener: () => void): () => void {
  visibilityListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === HIDE_SYSTEM_KEY || event.key === HIDE_OTHER_AGENTS_KEY) {
      cachedVisibility = readVisibilityFromStorage()
      listener()
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    visibilityListeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function useOrchMessageVisibility(): OrchMessageVisibility {
  return useSyncExternalStore(
    subscribeOrchMessageVisibility,
    getOrchMessageVisibility,
    getOrchMessageVisibility
  )
}

export function isSilentOrchReplyText(text: string | undefined | null): boolean {
  if (!text) return false
  return /^<silent\s*\/?>$/i.test(text.trim())
}

export function isInternalOrchCheckPrompt(text: string | undefined | null): boolean {
  if (!text) return false
  const trimmed = text.trim()
  return trimmed.startsWith('Inspect this Orch run for critical runtime faults.')
}

export function shouldHideOrchMessage(
  from: AgentMessageSource | undefined,
  visibility: OrchMessageVisibility
): boolean {
  if (!from || (!visibility.hideSystemMessages && !visibility.hideOtherAgentMessages)) {
    return false
  }
  const attr = extractOrchIncomingAttributionFromSource(from)
  if (!attr) return false
  if (visibility.hideSystemMessages && attr.senderRole === 'system') return true
  if (visibility.hideOtherAgentMessages && attr.senderRole !== 'system' && attr.senderRole !== 'user') {
    return true
  }
  return false
}

export function buildOrchUserTypedBy(targetAgentId?: string): AgentJournalTypedBy {
  const zh = isChineseUiLanguage()
  const account = translate('orch.inputAttribution.fromUser', zh ? '来自用户' : 'From User')
  const computer =
    targetAgentId && targetAgentId !== 'manager'
      ? translate('orch.inputAttribution.directChat', zh ? '直聊' : 'Direct chat')
      : translate('orch.inputAttribution.web', zh ? '网页' : 'Web')
  return {
    by: 'device',
    deviceId: 'orch-user',
    account,
    accountId: 'orch-user',
    own: false,
    computer
  }
}

export function stripRedundantSenderLeadLine(
  text: string,
  attribution: OrchResolvedInputAttribution
): string {
  const trimmed = text.trim()
  if (!trimmed || attribution.senderRole === 'user') return trimmed
  const lines = trimmed.split('\n')
  const first = (lines[0] ?? '').trim().replace(/[:：]\s*$/, '').trim().toLowerCase()
  const candidates = new Set(
    [
      attribution.badgeLabel,
      `from ${attribution.senderId}`,
      `from ${attribution.senderDisplay}`,
      `from the ${attribution.senderRole}`,
      `来自 ${attribution.senderId}`,
      `来自${attribution.senderId}`,
      `来自 ${attribution.senderDisplay}`,
      `来自${attribution.senderDisplay}`,
      '来自总控',
      '来自总控 (manager)'
    ].map((s) => s.trim().toLowerCase())
  )
  if (candidates.has(first) && lines.length > 1) {
    const rest = lines.slice(1).join('\n').trim()
    if (rest) return rest
  }
  return trimmed
}

export function shouldCollapseOrchInput(
  text: string,
  lineLimit = ORCH_INPUT_COLLAPSE_LINE_LIMIT,
  charLimit = ORCH_INPUT_COLLAPSE_CHAR_LIMIT
): boolean {
  const clean = text ?? ''
  if (clean.length > charLimit) return true
  const lineCount = clean.split('\n').length
  return lineCount > lineLimit
}

export function summarizeOrchCollapsedPreview(text: string, maxPreviewLines = 4, maxChars = 280): string {
  const lines = (text ?? '').split('\n')
  const slice = lines.slice(0, maxPreviewLines).join('\n')
  if (slice.length > maxChars) {
    return `${slice.slice(0, maxChars).trimEnd()}…`
  }
  if (lines.length > maxPreviewLines) {
    return `${slice.trimEnd()}…`
  }
  return slice
}

function roleAccentBorderClass(role: OrchInputSenderRole): string {
  switch (role) {
    case 'manager':
      return 'border-l-blue-500/55'
    case 'worker':
      return 'border-l-emerald-500/55'
    case 'critic':
    case 'monitor':
    case 'fixer':
    case 'auditor':
      return 'border-l-amber-500/55'
    case 'system':
    case 'user':
    default:
      return 'border-l-muted-foreground/45'
  }
}

export type OrchSystemReminderDisclosureProps = {
  reminders?: readonly string[]
  onToggleExpand?: () => void
  className?: string
}

export function OrchSystemReminderDisclosure({
  reminders,
  onToggleExpand,
  className
}: OrchSystemReminderDisclosureProps): React.JSX.Element | null {
  const t = useTranslate()
  const zh = isChineseUiLanguage()
  const [expanded, setExpanded] = useState(false)

  if (!reminders || reminders.length === 0) {
    return null
  }

  const count = reminders.length
  const label =
    count === 1
      ? t('orch.systemReminder.single', zh ? '系统提醒' : 'System Reminder')
      : t('orch.systemReminder.multiple', zh ? '系统提醒 ({{count}})' : 'System Reminders ({{count}})', {
          count
        })

  return (
    <div data-testid="orch-system-reminder-disclosure" className={cn('min-w-0', className)}>
      <button
        type="button"
        data-testid="orch-system-reminder-toggle"
        aria-expanded={expanded}
        onClick={() => {
          setExpanded((prev) => !prev)
          onToggleExpand?.()
        }}
        className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        {expanded ? (
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
        )}
        <span>{label}</span>
      </button>
      {expanded ? (
        <div
          data-testid="orch-system-reminder-panel"
          className="mt-1.5 space-y-1.5 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground dark:bg-foreground/[0.03]"
        >
          {reminders.map((text, idx) => (
            <div
              key={`${idx}:${text.slice(0, 32)}`}
              className={idx > 0 ? 'border-t border-border/40 pt-1.5' : undefined}
            >
              {text}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export type OrchInputAttributionCardProps = {
  text: string
  attribution: OrchResolvedInputAttribution
  defaultExpanded?: boolean
  className?: string
  messageId?: string
  timestamp?: number | null
  reminders?: readonly string[]
  onToggleExpand?: () => void
}

export function OrchInputAttributionCard({
  text,
  attribution,
  defaultExpanded = false,
  className,
  messageId,
  timestamp = null,
  reminders,
  onToggleExpand
}: OrchInputAttributionCardProps): React.JSX.Element {
  const t = useTranslate()
  const zh = isChineseUiLanguage()
  const collapsible = shouldCollapseOrchInput(text)
  const [expanded, setExpanded] = useState(defaultExpanded || !collapsible)
  const isCollapsed = collapsible && !expanded
  const lineCount = text.split('\n').length
  const shownText = isCollapsed ? summarizeOrchCollapsedPreview(text) : text
  const localizedBadge = formatLocalizedOrchAttributionBadge(attribution, t)
  const showLessLabel = t('orch.inputAttribution.showLess', zh ? '收起' : 'Show less')
  const showAllLabel = t(
    'orch.inputAttribution.showAllLines',
    zh ? '展开全部 ({{count}} 行)' : 'Show all ({{count}} lines)',
    { count: lineCount }
  )
  const orcaAgent: TuiAgent | null =
    attribution.senderRole === 'system'
      ? null
      : attribution.backend
        ? mapOrchBackendToOrcaAgent(attribution.backend)
        : null

  return (
    <div
      data-testid={`orch-input-card-${attribution.senderId}`}
      data-orch-sender-role={attribution.senderRole}
      data-orch-collapsed={isCollapsed ? 'true' : 'false'}
      className={cn(
        'w-full rounded-xl border border-border/65 border-l-[2.5px] bg-muted/30 px-3.5 py-2.5 text-sm text-chat-foreground dark:bg-foreground/[0.038]',
        roleAccentBorderClass(attribution.senderRole),
        className
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {orcaAgent ? (
            <AgentVariantIcon agent={orcaAgent} size={14} className="shrink-0" />
          ) : (
            <SquareTerminal
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          )}
          <Badge
            variant="chatSender"
            data-testid="orch-input-attribution-badge"
            className="px-1.5 py-0 text-[11px] font-medium"
          >
            {localizedBadge}
          </Badge>
          {timestamp !== null ? (
            <TooltipProvider>
              <NativeChatMessageTimestamp timestamp={timestamp} />
            </TooltipProvider>
          ) : null}
        </div>
        {collapsible ? (
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            data-testid="orch-input-collapse-toggle"
            aria-expanded={expanded}
            onClick={() => {
              setExpanded((prev) => !prev)
              onToggleExpand?.()
            }}
          >
            {expanded ? (
              <>
                <ChevronDown className="size-3" aria-hidden="true" />
                <span>{showLessLabel}</span>
              </>
            ) : (
              <>
                <ChevronRight className="size-3" aria-hidden="true" />
                <span>{showAllLabel}</span>
              </>
            )}
          </Button>
        ) : null}
      </div>
      <div
        data-testid="orch-input-body"
        data-native-chat-quote-source=""
        className="mt-1.5 min-w-0 select-text break-words text-sm leading-relaxed"
      >
        {isCollapsed ? (
          <div className="max-h-[7.5rem] overflow-hidden text-[13px] leading-relaxed text-chat-foreground/90">
            <NativeChatMarkdown
              rowKey={messageId ? `${messageId}:preview` : undefined}
              content={shownText}
              variant="document"
              className="text-[13px]"
              renderCodeBlock={NativeChatCodeBlock}
            />
          </div>
        ) : (
          <NativeChatMarkdown
            rowKey={messageId}
            data-native-chat-find-entry={messageId}
            content={shownText}
            variant="document"
            className="text-sm"
            renderCodeBlock={NativeChatCodeBlock}
          />
        )}
      </div>
      {reminders && reminders.length > 0 ? (
        <OrchSystemReminderDisclosure
          reminders={reminders}
          onToggleExpand={onToggleExpand}
          className="mt-2 border-t border-border/45 pt-1.5"
        />
      ) : null}
    </div>
  )
}
