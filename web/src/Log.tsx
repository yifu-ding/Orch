import { useContext, useEffect, useState } from 'react'
import { ArrowRight, FileText, Mail, Search } from 'lucide-react'
import { api, UI, type Snapshot } from './api'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { Card } from './components/ui/card'
import { CollapsibleDetails } from './components/ui/collapsible'
import { Input } from './components/ui/input'
import { Select } from './components/ui/select'

type Message = {
  seq: number
  sender: string
  recipient: string
  body: string
  created: number
  status: string
}

export function Log({ snap }: { snap: Snapshot }) {
  const ui = useContext(UI)
  const [agent, choose] = useState('')
  const [q, search] = useState('')
  const [rows, set] = useState<Message[]>([])
  const [more, show] = useState(false)
  const [before, page] = useState(0)

  useEffect(() => {
    let live = true
    const params = new URLSearchParams({ agent, q, limit: '50' })
    if (before) params.set('before', String(before))
    const timer = setTimeout(
      () =>
        api<{ messages: Message[]; more: boolean }>('messages?' + params)
          .then((result) => {
            if (!live) return
            set((old) =>
              before
                ? [...new Map([...old, ...result.messages].map((m) => [m.seq, m])).values()]
                : result.messages
            )
            show(result.more)
          })
          .catch((e) => {
            if (live) ui.notice(e.message)
          }),
      150
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [agent, q, before, snap.rev, ui])

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3.5 py-2">
        <div className="relative min-w-48 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            density="compact"
            placeholder="Search messages…"
            aria-label="Search messages"
            value={q}
            className="pl-8"
            onChange={(e) => {
              page(0)
              search(e.target.value)
            }}
          />
        </div>
        <Select
          size="xs"
          aria-label="Filter agent"
          value={agent}
          onChange={(e) => {
            page(0)
            choose(e.target.value)
          }}
        >
          <option value="">All agents</option>
          {Object.keys(snap.agents).map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </Select>
      </div>

      <div className="scrollbar-sleek flex-1 space-y-2.5 overflow-y-auto p-3.5">
        {rows.length === 0 ? (
          <div className="empty">
            <Mail className="size-7 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">No matching messages</p>
            <p className="text-xs text-muted-foreground">
              Inter-agent dispatches, critic reviews, and user instructions appear here.
            </p>
          </div>
        ) : (
          rows.map((m) => {
            const files = m.body?.match(
              /[\w./-]+\.(?:md|html|png|jpg|svg|diff|csv|txt)\b/g
            )
            return (
              <Card key={m.seq} size="sm">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    <i data-role={snap.agents[m.sender]?.role} />
                    {snap.agents[m.sender] ? (
                      <a
                        href="#talk"
                        aria-label={'Talk to ' + m.sender}
                        className="hover:underline"
                        onClick={(e) => {
                          e.preventDefault()
                          ui.talk(m.sender)
                        }}
                      >
                        {m.sender}
                      </a>
                    ) : (
                      <span>{m.sender}</span>
                    )}
                    <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" />
                    <i data-role={snap.agents[m.recipient]?.role} />
                    {snap.agents[m.recipient] ? (
                      <a
                        href="#talk"
                        aria-label={'Talk to ' + m.recipient}
                        className="hover:underline"
                        onClick={(e) => {
                          e.preventDefault()
                          ui.talk(m.recipient)
                        }}
                      >
                        {m.recipient}
                      </a>
                    ) : (
                      <span>{m.recipient}</span>
                    )}
                  </div>
                  <Badge
                    variant={
                      m.status === 'delivered' || m.status === 'answered'
                        ? 'success'
                        : m.status === 'failed'
                          ? 'destructive'
                          : 'compactMuted'
                    }
                  >
                    {m.status}
                  </Badge>
                  <small className="ml-auto text-2xs tabular-nums text-muted-foreground">
                    {new Date(m.created * 1000).toLocaleTimeString()} · {m.body?.length ?? 0} chars
                  </small>
                  {snap.agents[m.recipient] && (
                    <Button
                      word="Talk"
                      label={'Open ' + m.recipient + ' in Talk'}
                      variant="ghost-muted"
                      size="xs"
                      onClick={() => ui.talk(m.recipient)}
                    />
                  )}
                </div>

                <CollapsibleDetails
                  summary={m.body?.replace(/\s+/g, ' ').slice(0, 140) || '(empty)'}
                >
                  <pre className="scrollbar-sleek max-h-72 overflow-auto rounded-lg border border-chat-code-border bg-chat-code-surface px-3 py-2 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap break-words">
                    {m.body}
                  </pre>
                </CollapsibleDetails>

                {files && files.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[...new Set(files)].map((p) => (
                      <a
                        key={p}
                        href={'?review=' + encodeURIComponent(p)}
                        aria-label={'Open ' + p}
                        onClick={(e) => {
                          e.preventDefault()
                          ui.file(p)
                        }}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs text-foreground shadow-2xs transition-colors hover:bg-accent"
                      >
                        <FileText className="size-3 text-muted-foreground" aria-hidden="true" />
                        <span>{p}</span>
                      </a>
                    ))}
                  </div>
                )}
              </Card>
            )
          })
        )}

        {more && rows.length > 0 && (
          <div className="flex justify-center pt-2">
            <Button
              word="Older"
              label="Load older messages"
              variant="outline"
              size="sm"
              onClick={() => page(Math.min(...rows.map((m) => m.seq)))}
            />
          </div>
        )}
      </div>
    </div>
  )
}
