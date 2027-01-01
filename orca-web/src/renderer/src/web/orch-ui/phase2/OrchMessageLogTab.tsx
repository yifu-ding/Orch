import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useTranslate } from '@/i18n/use-translate'
import { useIntlLocale } from '@/i18n/use-translate'
import { useEffect, useMemo, useState } from 'react'
import { ArrowRight, Clock, Info, ListFilter, Mail, Search } from 'lucide-react'
import { WorkspaceMarkdown } from '@/components/artifacts/WorkspaceMarkdown'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { orchFetchJson } from '../../orch-bridge/orch-url'

export type OrchMessageLogTabProps = {
  projectId?: string
  initialAgentFilter?: string
  onOpenAgentChat?: (agentId: string) => void
}

type Message = {
  seq: number
  sender: string
  recipient: string
  body: string
  created: number
  status: string
  full_input?: string
  rendered?: string
  turn_output?: string
  turn_status?: string
  reply_turn?: string
  turn?: string
  turn_duration_ms?: number
  skills?: string[]
}

const KNOWN_AGENT_TERMS = new Set([
  'manager',
  'worker',
  'critic',
  'monitor',
  'fixer',
  'auditor',
  'advisor',
  'system',
  'user'
])

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

// Keep <system-reminder> blocks visible in Markdown mode instead of being dropped as raw HTML blocks.
function preserveSystemBlocksForMarkdown(text: string): string {
  return text.replace(/<(\/?system-reminder)>/gi, '&lt;$1&gt;')
}

export function OrchMessageLogTab(props: OrchMessageLogTabProps): React.JSX.Element {
  const tr = useTranslate()
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const pid = props.projectId ?? activeProjectId
  const snap = stateSnapshotsByProject[pid]
  useEffect(() => {
    if (pid && !snap) void refreshOrchProjectState(pid)
  }, [pid, snap])

  if (!pid) return <p className="p-4 text-muted-foreground">{tr('orch.log.chooseAProject', "Choose a project")}</p>
  return (
    <Log key={JSON.stringify([pid, props.initialAgentFilter])} {...props}
      projectId={pid} agents={Object.keys(snap?.agents ?? {})} rev={snap?.rev} />
  )
}

function Log({ projectId, agents, rev, initialAgentFilter, onOpenAgentChat }:
  OrchMessageLogTabProps & { projectId: string; agents: string[]; rev: unknown }) {
  const tr = useTranslate()
  const [raw, setRaw] = useState(false)
  const [overrides, setOverrides] = useState<Record<number, boolean>>({})
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() =>
    initialAgentFilter ? [initialAgentFilter] : []
  )
  const [q, search] = useState('')

  const agentOptions = useMemo(
    () => [...new Set([...selectedAgents, ...agents])].filter(Boolean),
    [selectedAgents, agents]
  )

  const formatAgentOption = (id: string) =>
    ['manager', 'worker', 'critic', 'monitor', 'fixer', 'auditor', 'advisor'].includes(id)
      ? tr('orch.terms.' + id, id)
      : id

  const toggleAgent = (id: string) => {
    setSelectedAgents((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    )
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 p-3">
        <div className="relative min-w-40 flex-1">
          <Search aria-hidden className="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input density="compact" placeholder={tr('orch.log.searchMessages', "Search messages…")} aria-label={tr('orch.log.searchMessagesLabel', "Search messages")}
            className="pl-8" value={q} onChange={(e) => search(e.target.value)} />
        </div>
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant={selectedAgents.length > 0 ? 'secondary' : 'outline'}
              aria-label={tr('orch.log.filterAgents', 'Filter agents')}
              data-testid="orch-log-agent-filter"
              className="gap-1.5"
            >
              <ListFilter className="size-3.5" />
              {selectedAgents.length > 0 ? (
                <Badge
                  variant="compactMuted"
                  data-testid="orch-log-agent-filter-count"
                  className="h-4 min-w-4 px-1 text-[10px] tabular-nums"
                >
                  {selectedAgents.length}
                </Badge>
              ) : null}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-52 p-1.5">
            <div className="px-2 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
              {tr('orch.log.filterAgents', 'Filter agents')}
            </div>
            <div className="scrollbar-sleek max-h-60 space-y-0.5 overflow-y-auto">
              {agentOptions.length === 0 ? (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  {tr('orch.log.noAgentsAvailable', 'No agents available')}
                </p>
              ) : (
                agentOptions.map((id) => {
                  const checked = selectedAgents.includes(id)
                  const label = formatAgentOption(id)
                  return (
                    <label
                      key={id}
                      className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-accent"
                    >
                      <Checkbox
                        checked={checked}
                        aria-label={label}
                        onCheckedChange={() => toggleAgent(id)}
                      />
                      <span className="truncate">{label}</span>
                    </label>
                  )
                })
              )}
            </div>
            <Separator className="my-1" />
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={selectedAgents.length === 0}
              className="w-full justify-start text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setSelectedAgents([])}
            >
              {tr('orch.log.clearFilters', 'Clear filters')}
            </Button>
          </PopoverContent>
        </Popover>
        <Button size="xs" variant="outline" title={tr('orch.log.changeFormatForAllMessages', "Change format for all messages")}
          onClick={() => { setRaw(!raw); setOverrides({}) }}>
          {raw ? tr('orch.log.markdown', "Markdown") : tr('orch.log.raw', "Raw")}
        </Button>
      </header>
      <Messages key={JSON.stringify([selectedAgents, q])} project={projectId} selectedAgents={selectedAgents}
        rawFor={(seq) => overrides[seq] ?? raw}
        toggle={(seq) => setOverrides((prev) => ({ ...prev, [seq]: !(prev[seq] ?? raw) }))}
        q={q} agents={agents} rev={rev} open={onOpenAgentChat} />
    </div>
  )
}

function Messages({ project, selectedAgents, q, agents, rev, open, rawFor, toggle }: {
  rawFor: (seq: number) => boolean
  toggle: (seq: number) => void
  project: string
  selectedAgents: string[]
  q: string
  agents: string[]
  rev: unknown
  open?: (id: string) => void
}) {
  const tr = useTranslate()
  const [rows, setRows] = useState<Message[]>([])
  const [more, setMore] = useState(false)
  const [before, page] = useState<number>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [inspected, setInspected] = useState<Message | null>(null)
  const selectedKey = selectedAgents.join(',')

  // Keep the history cursor stable while the user reads older pages.
  const revision = before === undefined ? rev : undefined
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setBusy(true)
    setError('')
    const timer = setTimeout(async () => {
      try {
        const query: Record<string, string | number | undefined> = {
          agent: selectedAgents.length === 1 ? selectedAgents[0] : undefined,
          q,
          limit: 50,
          before,
          agents: selectedAgents.length > 0 ? selectedKey : undefined
        }
        const result = await orchFetchJson<{ messages: Message[]; more: boolean }>('messages', {
          project, signal, query
        })
        if (signal.aborted) return
        setRows((old) => before === undefined ? result.messages :
          [...new Map([...old, ...result.messages].map((m) => [m.seq, m])).values()])
        setMore(result.more && result.messages.some((m) => before === undefined || m.seq < before))
      } catch (e) {
        if (!signal.aborted) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!signal.aborted) setBusy(false)
      }
    }, before === undefined ? 150 : 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [project, selectedKey, q, before, revision, retry])

  const selectedSet = useMemo(() => new Set(selectedAgents), [selectedAgents])
  const visibleRows = useMemo(
    () =>
      selectedSet.size > 0
        ? rows.filter((m) => selectedSet.has(m.sender) || selectedSet.has(m.recipient))
        : rows,
    [rows, selectedSet]
  )

  const locale = useIntlLocale()
  const { stateSnapshotsByProject } = useOrchHubStore()
  const participants = stateSnapshotsByProject[project]?.agents as Record<string, { alias?: string; display?: string; role?: string }> | undefined

  function participantDisplay(id: string) {
    const person = participants?.[id]
    const alias = typeof person?.alias === 'string' ? person.alias.trim() : ''
    const name =
      alias
        ? alias
        : person?.display && person.display.toLowerCase() !== id.toLowerCase()
          ? person.display
          : KNOWN_AGENT_TERMS.has((id ?? '').toLowerCase())
            ? tr('orch.terms.' + (id ?? '').toLowerCase(), id)
            : id
    return (
      <>
        {name}
        {person?.role && person.role !== id && (
          <Badge variant="compactMuted">
            {tr('orch.terms.' + (person.role ?? '').toLowerCase(), person.role ?? '')}
          </Badge>
        )}
      </>
    )
  }

  function participant(id: string) {
    const label = participantDisplay(id)
    if (!open || !agents.includes(id)) return <span>{label}</span>
    return (
      <Button
        size="xs"
        variant="ghost"
        title={tr('orch.log.talkToPrefix', "Talk to ") + id}
        aria-label={tr('orch.log.talkToPrefix', "Talk to ") + id}
        onClick={(e) => {
          e.stopPropagation()
          open(id)
        }}
      >
        {label}
      </Button>
    )
  }

  return (
    <div aria-busy={busy} className="scrollbar-sleek flex-1 space-y-3 overflow-y-auto p-3">
      {!visibleRows.length && !error && (
        <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
          <Mail aria-hidden className="size-6" />
          {busy ? tr('orch.log.loadingMessages', "Loading messages…") : tr('orch.log.noMatchingMessages', "No matching messages")}
        </div>
      )}
      {visibleRows.map((m) => (
        <Card
          key={m.seq}
          size="sm"
          tabIndex={0}
          data-testid={`orch-log-message-${m.seq}`}
          className="cursor-pointer px-3 transition-colors hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={() => setInspected(m)}
          onKeyDown={(e) => {
            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault()
              setInspected(m)
            }
          }}
        >
          <div className="flex flex-wrap items-center gap-1 text-xs font-semibold">
            {participant(m.sender)}
            <span className="sr-only">{tr('orch.log.to', 'To')}</span>
            <ArrowRight className="size-3 text-muted-foreground" aria-hidden />
            {participant(m.recipient)}
            <Badge variant={['delivered', 'answered'].includes(m.status) ? 'success'
              : m.status === 'failed' ? 'destructive' : 'compactMuted'}>{tr('orch.terms.' + (m.status ?? '').toLowerCase(), (m.status) ?? '')}</Badge>
            <small className="ml-auto font-normal text-muted-foreground tabular-nums">
              #{m.seq} · {new Date(m.created * 1000).toLocaleString(locale)}
            </small>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={tr('orch.log.inspectMessagePrefix', 'Inspect message ') + m.seq}
              onClick={(e) => {
                e.stopPropagation()
                setInspected(m)
              }}
            >
              <Info className="size-3.5" />
              <span>{tr('orch.log.info', 'Info')}</span>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={(e) => {
                e.stopPropagation()
                toggle(m.seq)
              }}
              aria-label={(rawFor(m.seq) ? tr('orch.log.markdown', "Markdown") : tr('orch.log.raw', "Raw")) + tr('orch.log.messagePrefix', " message ") + m.seq}
            >
              {rawFor(m.seq) ? tr('orch.log.markdown', "Markdown") : tr('orch.log.raw', "Raw")}
            </Button>
          </div>
          {rawFor(m.seq) ? <pre className={cn('scrollbar-sleek max-h-72 overflow-auto rounded-md p-2 font-mono text-xs whitespace-pre-wrap break-words',
            m.body ? 'bg-muted/40' : 'text-muted-foreground')}>{m.body || tr('orch.log.empty', "(empty)")}</pre> : (
            <div className="scrollbar-sleek max-h-72 overflow-auto p-2">
              <WorkspaceMarkdown text={m.body || tr('orch.log.empty', "(empty)")} />
            </div>
          )}
        </Card>
      ))}
      {error ? (
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <OrchRequestFeedback detail={error} />
          <Button variant="outline" size="xs" title={tr('orch.log.retryMessages', "Retry messages")} aria-label={tr('orch.log.retryMessages', "Retry messages")}
            onClick={() => setRetry(retry + 1)}>{tr('orch.log.retry', "Retry")}</Button>
        </div>
      ) : more && rows.length > 0 && (
        <Button variant="outline" size="toolbar" className="mx-auto flex" disabled={busy}
          title={tr('orch.log.loadOlderMessages', "Load older messages")} aria-label={tr('orch.log.loadOlderMessages', "Load older messages")}
          onClick={() => page(Math.min(...rows.map((m) => m.seq)))}>{tr('orch.log.older', "Older")}</Button>
      )}
      {inspected ? (
        <MessageInfoDialog
          project={project}
          message={inspected}
          initialRaw={rawFor(inspected.seq)}
          locale={locale}
          participantDisplay={participantDisplay}
          onClose={() => setInspected(null)}
        />
      ) : null}
    </div>
  )
}

function MessageInfoDialog({
  project,
  message,
  initialRaw,
  locale,
  participantDisplay,
  onClose
}: {
  project: string
  message: Message
  initialRaw: boolean
  locale: string
  participantDisplay: (id: string) => React.JSX.Element
  onClose: () => void
}) {
  const tr = useTranslate()
  const [detail, setDetail] = useState<Message>(message)
  const [modalRaw, setModalRaw] = useState(initialRaw)
  const [loading, setLoading] = useState(true)
  const [fetchError, setFetchError] = useState('')

  useEffect(() => {
    setDetail(message)
    setModalRaw(initialRaw)
    setFetchError('')
    setLoading(true)
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        const res = await orchFetchJson<
          { messages?: Message[]; message?: Message } & Partial<Message>
        >('messages', {
          project,
          signal,
          query: { seq: message.seq, full: 1 }
        })
        if (signal.aborted) return
        const fetched =
          res?.message ??
          res?.messages?.find((item) => item.seq === message.seq) ??
          res?.messages?.[0] ??
          (typeof res?.seq === 'number' ? (res as Message) : undefined)
        if (fetched) {
          setDetail((prev) => ({ ...prev, ...fetched }))
        }
      } catch (err) {
        if (!signal.aborted) {
          setFetchError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    })()
    return () => controller.abort()
  }, [project, message, initialRaw])

  const fullInput = detail.full_input || detail.rendered || detail.body || ''
  const turnOutput = typeof detail.turn_output === 'string' ? detail.turn_output : ''
  const durationLabel =
    typeof detail.turn_duration_ms === 'number' ? formatDurationMs(detail.turn_duration_ms) : ''
  const skills = Array.isArray(detail.skills) ? detail.skills.filter(Boolean) : []

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        scrollable
        data-testid="orch-log-message-info-dialog"
        className="flex max-h-[85vh] flex-col sm:max-w-4xl"
      >
        <DialogHeader className="space-y-2 pr-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <DialogTitle className="tabular-nums">
              {tr('orch.log.messageInfoTitle', 'Message Info — #{{seq}}', { seq: detail.seq })}
            </DialogTitle>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setModalRaw((prev) => !prev)}
            >
              {modalRaw ? tr('orch.log.markdown', 'Markdown') : tr('orch.log.raw', 'Raw')}
            </Button>
          </div>
          <DialogDescription asChild>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                {participantDisplay(detail.sender)}
              </span>
              <ArrowRight className="size-3 text-muted-foreground" aria-hidden />
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                {participantDisplay(detail.recipient)}
              </span>
              <Badge
                variant={
                  ['delivered', 'answered'].includes(detail.status)
                    ? 'success'
                    : detail.status === 'failed'
                      ? 'destructive'
                      : 'compactMuted'
                }
              >
                {tr('orch.terms.' + (detail.status ?? '').toLowerCase(), detail.status ?? '')}
              </Badge>
              <span className="tabular-nums">
                {new Date(detail.created * 1000).toLocaleString(locale)}
              </span>
              {detail.reply_turn ? (
                <Badge variant="compactOutline" className="font-mono text-[10px]">
                  {detail.reply_turn}
                </Badge>
              ) : null}
              {durationLabel ? (
                <Badge variant="compactMuted" className="gap-1 tabular-nums">
                  <Clock className="size-2.5" aria-hidden />
                  <span>{durationLabel}</span>
                </Badge>
              ) : null}
              {skills.map((skill) => (
                <Badge key={skill} variant="secondary" className="text-[10px]">
                  {skill}
                </Badge>
              ))}
            </div>
          </DialogDescription>
        </DialogHeader>

        {fetchError ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            <OrchRequestFeedback detail={fetchError} />
          </div>
        ) : null}

        <div className="scrollbar-sleek min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <section
            aria-label={tr('orch.log.inputReceived', 'Input Received')}
            data-testid="orch-log-info-input"
            className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                {tr('orch.log.inputReceived', 'Input Received')}
              </h3>
              {loading ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <LoadingSpinner className="size-3" />
                  {tr('orch.log.loadingDetails', 'Loading full details…')}
                </span>
              ) : null}
            </div>
            {modalRaw ? (
              <pre
                className={cn(
                  'scrollbar-sleek max-h-80 overflow-auto rounded-md p-2.5 font-mono text-xs whitespace-pre-wrap break-words',
                  fullInput ? 'bg-background/80' : 'text-muted-foreground'
                )}
              >
                {fullInput || tr('orch.log.empty', '(empty)')}
              </pre>
            ) : (
              <div className="scrollbar-sleek max-h-80 overflow-auto rounded-md bg-background/80 p-2.5">
                <WorkspaceMarkdown
                  text={
                    fullInput
                      ? preserveSystemBlocksForMarkdown(fullInput)
                      : tr('orch.log.empty', '(empty)')
                  }
                />
              </div>
            )}
          </section>

          <section
            aria-label={tr('orch.log.outputProduced', 'Output Produced')}
            data-testid="orch-log-info-output"
            className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3"
          >
            <h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              {tr('orch.log.outputProduced', 'Output Produced')}
            </h3>
            {turnOutput.trim() ? (
              modalRaw ? (
                <pre className="scrollbar-sleek max-h-80 overflow-auto rounded-md bg-background/80 p-2.5 font-mono text-xs whitespace-pre-wrap break-words">
                  {turnOutput}
                </pre>
              ) : (
                <div className="scrollbar-sleek max-h-80 overflow-auto rounded-md bg-background/80 p-2.5">
                  <WorkspaceMarkdown text={preserveSystemBlocksForMarkdown(turnOutput)} />
                </div>
              )
            ) : (
              <p className="rounded-md bg-background/50 p-3 text-xs text-muted-foreground">
                {loading
                  ? tr('orch.log.loadingTurnOutput', 'Loading turn output…')
                  : (detail.turn_status ?? '').toLowerCase() === 'running'
                    ? tr(
                        'orch.log.turnCurrentlyRunning',
                        'Turn is currently running — output will appear once produced.'
                      )
                    : tr('orch.log.noTurnOutputRecorded', 'No turn output recorded for this message')}
              </p>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  )
}
