import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useTranslate } from '@/i18n/use-translate'
import { useIntlLocale } from '@/i18n/use-translate'
import { useEffect, useState } from 'react'
import { ArrowRight, Mail, Search } from 'lucide-react'
import { WorkspaceMarkdown } from '@/components/artifacts/WorkspaceMarkdown'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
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
  const [agent, choose] = useState(initialAgentFilter ?? '')
  const [q, search] = useState('')
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 p-3">
        <div className="relative min-w-40 flex-1">
          <Search aria-hidden className="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input density="compact" placeholder={tr('orch.log.searchMessages', "Search messages…")} aria-label={tr('orch.log.searchMessagesLabel', "Search messages")}
            className="pl-8" value={q} onChange={(e) => search(e.target.value)} />
        </div>
        <Select value={'id:' + agent} onValueChange={(value) => choose(value.slice(3))}>
          <SelectTrigger density="compact" aria-label={tr('orch.log.filterAgent', "Filter agent")}><SelectValue /></SelectTrigger>
          <SelectContent>
            {[...new Set(['', agent, ...agents])].map((id) => (
              <SelectItem key={id} value={'id:' + id}>{id && ['manager','worker','critic','monitor','fixer','auditor'].includes(id) ? tr('orch.terms.' + id, id) : id || tr('orch.log.allAgents', "All agents")}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="xs" variant="outline" title={tr('orch.log.changeFormatForAllMessages', "Change format for all messages")}
          onClick={() => { setRaw(!raw); setOverrides({}) }}>
          {raw ? tr('orch.log.markdown', "Markdown") : tr('orch.log.raw', "Raw")}
        </Button>
      </header>
      <Messages key={JSON.stringify([agent, q])} project={projectId} agent={agent}
        rawFor={(seq) => overrides[seq] ?? raw}
        toggle={(seq) => setOverrides((prev) => ({ ...prev, [seq]: !(prev[seq] ?? raw) }))}
        q={q} agents={agents} rev={rev} open={onOpenAgentChat} />
    </div>
  )
}

function Messages({ project, agent, q, agents, rev, open, rawFor, toggle }: {
  rawFor: (seq: number) => boolean
  toggle: (seq: number) => void
  project: string
  agent: string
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
  // Keep the history cursor stable while the user reads older pages.
  const revision = before === undefined ? rev : undefined
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setBusy(true)
    setError('')
    const timer = setTimeout(async () => {
      try {
        const result = await orchFetchJson<{ messages: Message[]; more: boolean }>('messages', {
          project, signal, query: { agent, q, limit: 50, before }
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
  }, [project, agent, q, before, revision, retry])

  const locale = useIntlLocale()
  const {stateSnapshotsByProject} = useOrchHubStore()
  const participants = stateSnapshotsByProject[project]?.agents as Record<string, {display?: string; role?: string}> | undefined
  function participant(id: string) {
    const person = participants?.[id]
    const name = person?.display && person.display.toLowerCase() !== id.toLowerCase() ? person.display : (['manager','worker','critic','monitor','fixer','auditor','system','user'].includes(id.toLowerCase()) ? tr('orch.terms.' + (id ?? '').toLowerCase(), id) : id)
    const label = <>{name}{person?.role && person.role !== id && <Badge variant="compactMuted">{tr('orch.terms.' + (person.role ?? '').toLowerCase(), (person.role) ?? '')}</Badge>}</>
    if (!open || !agents.includes(id)) return <span>{label}</span>
    return (
      <Button size="xs" variant="ghost" title={tr('orch.log.talkToPrefix', "Talk to ") + id} aria-label={tr('orch.log.talkToPrefix', "Talk to ") + id}
        onClick={() => open(id)}>{label}</Button>
    )
  }

  return (
    <div aria-busy={busy} className="scrollbar-sleek flex-1 space-y-3 overflow-y-auto p-3">
      {!rows.length && !error && (
        <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
          <Mail aria-hidden className="size-6" />
          {busy ? tr('orch.log.loadingMessages', "Loading messages…") : tr('orch.log.noMatchingMessages', "No matching messages")}
        </div>
      )}
      {rows.map((m) => (
        <Card key={m.seq} size="sm" className="px-3">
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
            <Button size="xs" variant="ghost" onClick={() => toggle(m.seq)}
              aria-label={(rawFor(m.seq) ? tr('orch.log.markdown', "Markdown") : tr('orch.log.raw', "Raw")) + tr('orch.log.messagePrefix', " message ") + m.seq}>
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
        <Button variant="outline" size="sm" className="mx-auto flex" disabled={busy}
          title={tr('orch.log.loadOlderMessages', "Load older messages")} aria-label={tr('orch.log.loadOlderMessages', "Load older messages")}
          onClick={() => page(Math.min(...rows.map((m) => m.seq)))}>{tr('orch.log.older', "Older")}</Button>
      )}
    </div>
  )
}
