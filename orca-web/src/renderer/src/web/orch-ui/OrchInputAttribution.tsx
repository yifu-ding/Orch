import React, { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import type { AgentJournalTypedBy } from '../../../../shared/agent-session/journal/agent-journal-typed-by'
import type { AgentMessageSource } from '../../../../shared/agent-session/journal/agent-session-message-source'
import {
  mapOrchBackendToOrcaAgent,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'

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
  | 'system'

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

  const display = matchedMember?.display || rawSender || senderRole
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
              : `orch:${projectId}:${attribution.senderId}`,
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

export function buildOrchUserTypedBy(targetAgentId?: string): AgentJournalTypedBy {
  return {
    by: 'device',
    deviceId: 'orch-user',
    account: 'From User',
    accountId: 'orch-user',
    own: false,
    computer: targetAgentId && targetAgentId !== 'manager' ? 'Direct chat' : 'Web'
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
      `from the ${attribution.senderRole}`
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

export type OrchInputAttributionCardProps = {
  text: string
  attribution: OrchResolvedInputAttribution
  defaultExpanded?: boolean
  className?: string
}

export function OrchInputAttributionCard({
  text,
  attribution,
  defaultExpanded = false,
  className
}: OrchInputAttributionCardProps): React.JSX.Element {
  const collapsible = shouldCollapseOrchInput(text)
  const [expanded, setExpanded] = useState(defaultExpanded || !collapsible)
  const lineCount = text.split('\n').length
  const shownText =
    collapsible && !expanded ? summarizeOrchCollapsedPreview(text) : text

  return (
    <div
      data-testid={`orch-input-card-${attribution.senderId}`}
      data-orch-sender-role={attribution.senderRole}
      data-orch-collapsed={collapsible && !expanded ? 'true' : 'false'}
      className={cn(
        'rounded-xl border border-border/80 bg-muted/35 px-3 py-2 text-sm text-foreground shadow-2xs',
        className
      )}
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <Badge
          variant="chatSender"
          data-testid="orch-input-attribution-badge"
          className="px-1.5 py-0 text-[11px] font-medium"
        >
          {attribution.badgeLabel}
        </Badge>
        {collapsible ? (
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            data-testid="orch-input-collapse-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <>
                <ChevronDown className="size-3" aria-hidden="true" />
                <span>Show less</span>
              </>
            ) : (
              <>
                <ChevronRight className="size-3" aria-hidden="true" />
                <span>Show all ({lineCount} lines)</span>
              </>
            )}
          </Button>
        ) : null}
      </div>
      <div
        data-testid="orch-input-body"
        className="whitespace-pre-wrap break-words text-[13px] leading-relaxed"
      >
        {shownText}
      </div>
    </div>
  )
}
