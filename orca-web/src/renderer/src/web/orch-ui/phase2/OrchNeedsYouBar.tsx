import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useTranslate } from '@/i18n/use-translate'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, MessageSquare, SlidersHorizontal, Sparkles, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/class-names'
import {
  clearOrchDiscussionOptimisticOverride,
  isOrchDiscussionOptimisticallyCleared,
  markOrchDiscussionOptimisticallyCleared,
  markOrchGatesOptimisticallyClosed,
  useOrchOptimisticGateState
} from '../../orch-bridge/orch-chat-runtime'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { sendOrchCommand } from '../../orch-bridge/orch-url'

export type OrchNeedsYouBarProps = {
  projectId?: string
  onOpenAgentChat?: (agentId: string) => void
  onOpenInspector?: () => void
}

type OpenQuestionGate = {
  id: string
  agent: string
  text: string
  options: string[]
  recommended: number | null
}

const RECOMMENDED_SUFFIX = /\s*\((?:recommended)\)\s*$/i

function parseQuestionOptionLabel(label: string): { shown: string; recommended: boolean } {
  const shown = label.replace(RECOMMENDED_SUFFIX, '')
  return shown.length > 0 && shown !== label
    ? { shown, recommended: true }
    : { shown: label, recommended: false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractOpenUserQuestions(
  snap: Record<string, unknown>,
  optimisticallyClosedIds: ReadonlySet<string>
): OpenQuestionGate[] {
  if (!isRecord(snap.gates)) return []

  const agentRoles: Record<string, string> = {}
  if (isRecord(snap.agents)) {
    for (const [id, raw] of Object.entries(snap.agents)) {
      if (isRecord(raw) && typeof raw.role === 'string') {
        agentRoles[id] = raw.role
      }
    }
  }
  const hasAgentsMap = Object.keys(agentRoles).length > 0

  const result: OpenQuestionGate[] = []
  for (const [id, raw] of Object.entries(snap.gates)) {
    if (!isRecord(raw)) continue
    const gateId = typeof raw.id === 'string' && raw.id ? raw.id : id
    if (optimisticallyClosedIds.has(gateId)) continue
    if (raw.kind !== 'question') continue
    if (raw.closed) continue
    if (typeof raw.resolution === 'string' && raw.resolution.trim().length > 0) continue
    const answerer = typeof raw.answerer === 'string' ? raw.answerer : ''
    if (answerer === 'manager') continue
    const agent = typeof raw.agent === 'string' && raw.agent ? raw.agent : 'manager'
    const isForUser =
      answerer === 'user' ||
      agent === 'manager' ||
      agentRoles[agent] === 'manager' ||
      !hasAgentsMap
    if (!isForUser) continue

    const options = Array.isArray(raw.options)
      ? raw.options.filter((opt): opt is string => typeof opt === 'string')
      : []
    const recommended = typeof raw.recommended === 'number' ? raw.recommended : null

    result.push({
      id: gateId,
      agent,
      text: typeof raw.text === 'string' ? raw.text : '',
      options,
      recommended
    })
  }
  return result
}

type OpenDiscussionState = {
  agent: string
  questionIds: string[]
}

function extractOpenDiscussion(
  snap: Record<string, unknown>,
  projectId: string
): OpenDiscussionState | null {
  if (!isRecord(snap.discussions)) return null
  const snapRev = typeof snap.rev === 'number' ? snap.rev : undefined
  for (const [agentId, raw] of Object.entries(snap.discussions)) {
    if (!isRecord(raw)) continue
    if (raw.phase !== 'open') continue
    if (isOrchDiscussionOptimisticallyCleared(projectId, agentId, snapRev)) continue
    const questionIds = Array.isArray(raw.question_ids)
      ? raw.question_ids.filter((q): q is string => typeof q === 'string')
      : []
    return { agent: agentId, questionIds }
  }
  return null
}

type GateDraftEntry = {
  selectedOption?: number
  freeText: string
}

const needsYouGateDrafts = new Map<string, GateDraftEntry>()

function gateDraftKey(projectId: string, gateId: string): string {
  return `${projectId}:${gateId}`
}

function NeedsYouGateCard({
  gate,
  projectId,
  onOpenChat,
  onAnswered
}: {
  gate: OpenQuestionGate
  projectId: string
  onOpenChat?: () => void
  onAnswered?: () => void
}): React.JSX.Element {
  const tr = useTranslate()
  const draftKey = gateDraftKey(projectId, gate.id)
  const initialDraft = needsYouGateDrafts.get(draftKey)
  const [selectedOption, setSelectedOption] = useState<number | undefined>(
    initialDraft?.selectedOption
  )
  const [freeText, setFreeText] = useState(initialDraft?.freeText ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const persistDraft = useCallback(
    (nextOpt: number | undefined, nextText: string) => {
      if (nextOpt === undefined && !nextText) {
        needsYouGateDrafts.delete(draftKey)
      } else {
        needsYouGateDrafts.set(draftKey, { selectedOption: nextOpt, freeText: nextText })
      }
    },
    [draftKey]
  )

  const submitAnswer = useCallback(
    async (discuss = false) => {
      if (busy) return
      const trimmed = freeText.trim()
      if (!discuss && selectedOption === undefined && !trimmed) return
      setBusy(true)
      setError(null)
      try {
        await sendOrchCommand(
          'GateAnswer',
          {
            gate_id: gate.id,
            ...(discuss
              ? { discuss: true }
              : {
                  ...(selectedOption !== undefined ? { option: selectedOption } : {}),
                  ...(trimmed ? { text: trimmed } : {})
                })
          },
          projectId
        )
        needsYouGateDrafts.delete(draftKey)
        markOrchGatesOptimisticallyClosed(projectId, [gate.id])
        if (discuss) {
          clearOrchDiscussionOptimisticOverride(projectId, gate.agent)
        }
        setSelectedOption(undefined)
        setFreeText('')
        if (discuss) {
          onOpenChat?.()
        } else {
          onAnswered?.()
        }
        await refreshOrchProjectState(projectId)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [busy, freeText, selectedOption, gate.id, gate.agent, draftKey, projectId, onOpenChat, onAnswered]
  )

  return (
    <section
      role="group"
      aria-label={gate.text || tr('orch.needsYou.questionFrom', "Question from {{value0}}", { value0: gate.agent })}
      data-testid={`orch-needs-you-gate-${gate.id}`}
      className="overflow-hidden rounded-xl border border-status-warning-border/80 bg-card text-card-foreground shadow-xs"
    >
      <div className="space-y-2 p-2.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium text-status-warning-text">
            <span className="size-1.5 rounded-full bg-status-warning" aria-hidden="true" />
            <span>{tr('orch.needsYou.question', "Question ·")} {gate.agent}</span>
          </span>
          {onOpenChat ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              data-testid={`orch-gate-open-chat-${gate.id}`}
              onClick={onOpenChat}
            >
              <MessageSquare className="size-3" />
              <span>{tr('orch.needsYou.chat', "Chat")}</span>
            </Button>
          ) : null}
        </div>

        <p className="text-[13px] leading-snug font-semibold text-foreground">{gate.text}</p>

        {gate.options.length > 0 ? (
          <RadioGroup
            aria-label={tr('orch.needsYou.choicesFor', "Choices for {{value0}}", { value0: gate.id })}
            value={selectedOption !== undefined ? String(selectedOption) : ''}
            onValueChange={(value) => {
              const parsedIdx = Number(value)
              if (Number.isInteger(parsedIdx)) {
                setSelectedOption(parsedIdx)
                setFreeText('')
                persistDraft(parsedIdx, '')
              }
            }}
            className="gap-1.5"
          >
            {gate.options.map((rawLabel, idx) => {
              const { shown, recommended } = parseQuestionOptionLabel(rawLabel)
              const isRecommended = recommended || gate.recommended === idx
              const isSelected = selectedOption === idx
              const optionId = `orch-gate-${gate.id}-opt-${idx}`
              return (
                <label
                  key={optionId}
                  htmlFor={optionId}
                  data-testid={`orch-gate-option-${gate.id}-${idx}`}
                  className={cn(
                    'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                    isSelected
                      ? 'border-foreground/40 bg-accent/80 text-foreground'
                      : 'border-border bg-background/70 text-foreground hover:bg-accent/40'
                  )}
                >
                  <RadioGroupItem id={optionId} value={String(idx)} />
                  <span className="min-w-0 flex-1 leading-snug">{shown}</span>
                  {isRecommended ? (
                    <Badge variant="success" className="shrink-0 px-1.5 py-0 text-[10px]">
                      {tr('orch.needsYou.recommended', "Recommended")}
                    </Badge>
                  ) : null}
                </label>
              )
            })}
          </RadioGroup>
        ) : null}

        <Input
          density="compact"
          aria-label={tr('orch.needsYou.freeTextAnswer', "Free text answer")}
          data-testid={`orch-gate-input-${gate.id}`}
          placeholder={tr('orch.needsYou.orTypeYourAnswer', "Or type your answer…")}
          value={freeText}
          disabled={busy}
          onChange={(e) => {
            const nextVal = e.target.value
            setFreeText(nextVal)
            if (nextVal.length > 0) {
              setSelectedOption(undefined)
              persistDraft(undefined, nextVal)
            } else {
              persistDraft(selectedOption, nextVal)
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && freeText.trim() && !busy) {
              e.preventDefault()
              void submitAnswer(false)
            }
          }}
        />

        {error ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
          >
            <OrchRequestFeedback detail={error} />
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-2.5 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="toolbar"
          data-testid={`orch-gate-discuss-${gate.id}`}
          disabled={busy}
          onClick={() => void submitAnswer(true)}
        >
          {tr('orch.needsYou.discuss', "Discuss")}
        </Button>
        <Button
          type="button"
          variant="default"
          size="toolbar"
          data-testid={`orch-gate-submit-${gate.id}`}
          disabled={busy || (selectedOption === undefined && !freeText.trim())}
          onClick={() => void submitAnswer(false)}
        >
          {tr('orch.needsYou.answer', "Answer")}
        </Button>
      </div>
    </section>
  )
}

export function OrchNeedsYouBar({
  projectId,
  onOpenAgentChat,
  onOpenInspector
}: OrchNeedsYouBarProps): React.JSX.Element | null {
  const tr = useTranslate()
  const { activeProjectId, loading, stateSnapshotsByProject } = useOrchHubStore()
  const pid = projectId ?? activeProjectId
  const rawSnap = pid ? stateSnapshotsByProject[pid] : undefined
  const lastValidSnapRef = useRef<{ pid: string; snap: Record<string, unknown> } | null>(null)
  if (pid && rawSnap && isRecord(rawSnap)) {
    lastValidSnapRef.current = { pid, snap: rawSnap }
  }
  const snap =
    rawSnap ??
    (loading && lastValidSnapRef.current?.pid === pid ? lastValidSnapRef.current.snap : undefined) ??
    {}
  const optimistic = useOrchOptimisticGateState(pid)

  const [open, setOpen] = useState(false)
  const [applyOpen, setApplyOpen] = useState(false)
  const [applyText, setApplyText] = useState('')
  const [applyBusy, setApplyBusy] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)

  useEffect(() => {
    if (pid && !stateSnapshotsByProject[pid]) {
      void refreshOrchProjectState(pid)
    }
  }, [pid, stateSnapshotsByProject])

  const closedGateSet = useMemo(
    () => new Set(optimistic.closedGateIds),
    [optimistic.closedGateIds]
  )

  const openGates = useMemo(
    () => extractOpenUserQuestions(snap as Record<string, unknown>, closedGateSet),
    [snap, closedGateSet]
  )

  const openDiscussion = useMemo(
    () => (pid ? extractOpenDiscussion(snap as Record<string, unknown>, pid) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- subscribe to optimistic discussion clear map
    [snap, pid, optimistic.clearedDiscussionRevByAgent]
  )

  const discussionGates = useMemo<OpenQuestionGate[]>(() => {
    if (!openDiscussion || openDiscussion.questionIds.length === 0) return []
    const rawGates = isRecord((snap as Record<string, unknown>).gates)
      ? ((snap as Record<string, unknown>).gates as Record<string, unknown>)
      : null
    if (!rawGates) return []
    const out: OpenQuestionGate[] = []
    for (const qid of openDiscussion.questionIds) {
      const raw = rawGates[qid]
      if (!isRecord(raw)) continue
      const options = Array.isArray(raw.options)
        ? raw.options.filter((opt): opt is string => typeof opt === 'string')
        : []
      out.push({
        id: qid,
        agent: typeof raw.agent === 'string' && raw.agent ? raw.agent : openDiscussion.agent,
        text: typeof raw.text === 'string' ? raw.text : '',
        options,
        recommended: typeof raw.recommended === 'number' ? raw.recommended : null
      })
    }
    return out
  }, [openDiscussion, snap])

  const submitApplyDiscussion = useCallback(async () => {
    if (!openDiscussion || !pid || applyBusy) return
    const trimmed = applyText.trim()
    setApplyBusy(true)
    setApplyError(null)
    try {
      const res = await sendOrchCommand(
        'DiscussionApply',
        {
          agent: openDiscussion.agent,
          text: trimmed
        },
        pid
      )
      const confirmed = isRecord((res as Record<string, unknown>).confirmed)
        ? ((res as Record<string, unknown>).confirmed as Record<string, unknown>)
        : null
      const closedFromReply = Array.isArray(confirmed?.closed_gates)
        ? confirmed.closed_gates.filter((g): g is string => typeof g === 'string')
        : []
      markOrchDiscussionOptimisticallyCleared(pid, openDiscussion.agent, [
        ...openDiscussion.questionIds,
        ...openGates.map((g) => g.id),
        ...closedFromReply
      ])
      setApplyText('')
      setApplyOpen(false)
      setOpen(false)
      await refreshOrchProjectState(pid)
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : String(err))
    } finally {
      setApplyBusy(false)
    }
  }, [openDiscussion, pid, applyBusy, applyText, openGates])

  if (openGates.length === 0 && !openDiscussion) {
    return null
  }

  const firstGate = openGates[0]

  return (
    <div
      role="region"
      aria-label={tr('orch.needsYou.needsYourInput', "Needs your input")}
      data-testid="orch-needs-you-bar"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-1.5 text-xs text-status-warning-text"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {firstGate ? (
          <>
            <AlertTriangle className="size-3.5 shrink-0 text-status-warning-text" aria-hidden="true" />
            <Badge
              variant="warning"
              className="shrink-0 px-1.5 py-0 text-[11px] font-semibold tabular-nums"
            >
              {tr('orch.needsYou.needsYou', "Needs you ·")} {openGates.length}
            </Badge>
            <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
              {firstGate.text}
            </span>
          </>
        ) : openDiscussion ? (
          <>
            <Sparkles className="size-3.5 shrink-0 text-status-warning-text" aria-hidden="true" />
            <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-[11px] font-semibold">
              {tr('orch.needsYou.discussionMode', "Discussion Mode")}
            </Badge>
            <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
              {tr('orch.needsYou.discussionOpenWith', "Discussion open with")} {openDiscussion.agent} {tr('orch.needsYou.applyWhenReadyToContinueExecution', "— apply when ready to continue execution.")}
            </span>
          </>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {onOpenInspector ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="orch-needs-you-open-inspector"
            className="text-status-warning-text hover:bg-status-warning/15"
            onClick={onOpenInspector}
          >
            <SlidersHorizontal className="size-3" />
            <span className="hidden sm:inline">{tr('orch.needsYou.inspector', "Inspector")}</span>
          </Button>
        ) : null}

        {openDiscussion ? (
          <Popover open={applyOpen} onOpenChange={setApplyOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="warning-chip"
                size="xs"
                data-testid="orch-needs-you-apply-discussion-trigger"
              >
                <Check className="size-3" />
                <span>{tr('orch.needsYou.applyDiscussion', "Apply Discussion")}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              tone="panel"
              align="end"
              sideOffset={8}
              collisionPadding={12}
              className="scrollbar-sleek max-h-[75vh] w-[min(420px,92vw)] space-y-2.5 overflow-y-auto p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  {tr('orch.needsYou.applyDiscussionLabel', "Apply Discussion (")}{openDiscussion.agent})
                </span>
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={tr('orch.needsYou.closeApplyDiscussionPopover', "Close apply discussion popover")}
                  onClick={() => setApplyOpen(false)}
                >
                  <X className="size-3.5" />
                </Button>
              </div>

              {discussionGates.length > 0 ? (
                <div className="space-y-2 rounded-lg border border-border/70 bg-muted/30 p-2">
                  {discussionGates.map((dg) => (
                    <div key={dg.id} className="space-y-1.5">
                      {dg.text ? (
                        <p className="text-xs leading-snug font-medium text-foreground">{dg.text}</p>
                      ) : null}
                      {dg.options.length > 0 ? (
                        <RadioGroup
                          aria-label={tr('orch.needsYou.choicesFor', "Choices for {{value0}}", { value0: dg.id })}
                          value={applyText}
                          onValueChange={(value) => setApplyText(value)}
                          className="gap-1.5"
                        >
                          {dg.options.map((rawLabel, idx) => {
                            const parsed = parseQuestionOptionLabel(rawLabel)
                            const isRecommended = parsed.recommended || dg.recommended === idx
                            const selected = applyText === parsed.shown
                            const radioId = `orch-disc-opt-${dg.id}-${idx}`
                            return (
                              <label
                                key={radioId}
                                htmlFor={radioId}
                                className={cn(
                                  'flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-xs transition-colors',
                                  selected
                                    ? 'border-primary/60 bg-primary/10 text-foreground'
                                    : 'border-border/60 bg-background/80 text-foreground/90 hover:bg-accent/50'
                                )}
                              >
                                <RadioGroupItem
                                  id={radioId}
                                  value={parsed.shown}
                                  disabled={applyBusy}
                                  className="mt-0.5 shrink-0"
                                />
                                <span className="min-w-0 flex-1 leading-snug">
                                  <span>{parsed.shown}</span>
                                  {isRecommended ? (
                                    <Badge
                                      variant="compactOutline"
                                      className="ml-1.5 px-1 py-0 text-[10px] font-normal"
                                    >
                                      {tr('orch.needsYou.recommended', 'Recommended')}
                                    </Badge>
                                  ) : null}
                                </span>
                              </label>
                            )
                          })}
                        </RadioGroup>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              <p className="text-xs leading-snug text-muted-foreground">
                {tr('orch.needsYou.optionallyIncludeClosingInstructionsOrLeave', "Optionally include closing instructions, or leave blank to apply the discussion as-is.")}
              </p>

              <Input
                density="compact"
                aria-label={tr('orch.needsYou.optionalApplyDiscussionMessage', "Optional Apply Discussion message")}
                data-testid="orch-needs-you-discussion-apply-input"
                placeholder={tr('orch.needsYou.optionalMessageWhenApplyingDiscussion', "Optional message when applying discussion…")}
                value={applyText}
                disabled={applyBusy}
                onChange={(e) => setApplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !applyBusy) {
                    e.preventDefault()
                    void submitApplyDiscussion()
                  }
                }}
              />

              {applyError ? (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
                >
                  <OrchRequestFeedback detail={applyError} />
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-0.5">
                {onOpenAgentChat ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="toolbar"
                    onClick={() => {
                      setApplyOpen(false)
                      onOpenAgentChat(openDiscussion.agent)
                    }}
                  >
                    {tr('orch.needsYou.openChat', "Open Chat")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="default"
                  size="toolbar"
                  data-testid="orch-needs-you-discussion-apply-submit"
                  disabled={applyBusy}
                  onClick={() => void submitApplyDiscussion()}
                >
                  {tr('orch.needsYou.applyDiscussion', "Apply Discussion")}
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        ) : null}

        {openGates.length > 0 ? (
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="warning-chip"
                size="xs"
                data-testid="orch-needs-you-trigger"
                aria-label={tr('orch.needsYou.needsYouLabel', "Needs you ({{value0}})", { value0: openGates.length })}
              >
                <span>{tr('orch.needsYou.answer', "Answer")}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              tone="panel"
              align="end"
              sideOffset={8}
              collisionPadding={12}
              className="scrollbar-sleek max-h-[75vh] w-[min(420px,92vw)] space-y-2.5 overflow-y-auto p-3"
            >
              <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  {tr('orch.needsYou.needsYourInputLabel', "Needs your input (")}{openGates.length})
                </span>
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={tr('orch.needsYou.closeQuestionsPopover', "Close questions popover")}
                  onClick={() => setOpen(false)}
                >
                  <X className="size-3.5" />
                </Button>
              </div>

              {openGates.map((gate) => (
                <NeedsYouGateCard
                  key={gate.id}
                  gate={gate}
                  projectId={pid}
                  onOpenChat={
                    onOpenAgentChat
                      ? () => {
                          setOpen(false)
                          onOpenAgentChat(gate.agent)
                        }
                      : undefined
                  }
                  onAnswered={() => {
                    if (openGates.length <= 1) {
                      setOpen(false)
                    }
                  }}
                />
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
    </div>
  )
}
