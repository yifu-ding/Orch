import { useContext, useEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  Square,
  Terminal as TerminalIcon,
  TriangleAlert,
  X
} from 'lucide-react'
import {
  activeCards,
  api,
  questions,
  UI,
  useDraft,
  useTask,
  type Agent,
  type Gate,
  type Snapshot
} from './api'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { Checkbox, Radio } from './components/ui/checkbox'
import { CollapsibleDetails } from './components/ui/collapsible'
import { Input } from './components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from './components/ui/popover'
import { Select } from './components/ui/select'
import { Progress } from './components/ui/separator'
import { cn } from './lib/cn'
import type { Model } from './Models'
import { nativeChatQuestionOptionLabel } from './question-label'
import type { connect } from './stream'
import type { State } from './structured-agent-session-reducer'
import { Talk } from './Talk'

export function Question({ gate, open }: { gate: Gate; open?: () => void }) {
  const ui = useContext(UI)
  const { busy, run } = useTask()
  const [option, select] = useState<number>()
  const [text, write] = useState('')
  const answer = (discuss = false) =>
    run(async () => {
      await ui.command('GateAnswer', {
        gate_id: gate.id,
        ...(discuss ? { discuss: true } : { option, text: text.trim() || undefined })
      })
      if (discuss) open?.()
    })

  return (
    <section
      role="group"
      aria-label={gate.text}
      className="question rounded-xl border border-(--question-card-border) bg-card text-card-foreground shadow-xs overflow-hidden"
    >
      <div className="space-y-2 p-2.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium text-agent-question-text">
            <span className="size-1.5 rounded-full bg-agent-question" aria-hidden="true" />
            Question · {gate.agent}
          </span>
          {open && (
            <Button
              word="Talk"
              label="Open in Talk"
              variant="ghost-muted"
              size="xs"
              onClick={open}
            />
          )}
        </div>
        <strong className="block text-[13px] font-semibold leading-snug text-foreground">
          {gate.text}
        </strong>
        {gate.options && gate.options.length > 0 && (
          <div className="space-y-1">
            {gate.options.map((label, i) => {
              const { shown, recommended } = nativeChatQuestionOptionLabel(label)
              const isSelected = option === i
              return (
                <label
                  key={i}
                  className={cn(
                    'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                    isSelected
                      ? 'border-foreground/35 bg-accent/70 text-foreground'
                      : 'border-(--question-option-border) bg-background/60 text-foreground hover:bg-accent/40'
                  )}
                >
                  <Radio
                    name={`gate-${gate.id}`}
                    checked={isSelected}
                    onChange={() => select(i)}
                  />
                  <span className="min-w-0 flex-1">{shown}</span>
                  {(recommended || gate.recommended === i) && (
                    <Badge variant="brand">Recommended</Badge>
                  )}
                </label>
              )
            })}
          </div>
        )}
        <Input
          density="compact"
          aria-label="Free text answer"
          placeholder="Your answer"
          value={text}
          onChange={(e) => {
            write(e.target.value)
            select(undefined)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && text.trim() && !busy) {
              e.preventDefault()
              void answer()
            }
          }}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/25 px-2.5 py-1.5">
        <Button
          word="Discuss"
          label="Discuss this question"
          variant="ghost"
          size="toolbar"
          disabled={busy}
          onClick={() => answer(true)}
        />
        <Button
          word="Answer"
          label="Submit answer"
          variant="default"
          size="toolbar"
          disabled={busy || (option === undefined && !text.trim())}
          onClick={() => answer()}
        />
      </div>
    </section>
  )
}

export function Needs({ snap }: { snap: Snapshot }) {
  const list = questions(snap)
  const ui = useContext(UI)
  const [opened, set] = useState(false)
  if (!list.length) return null
  return (
    <Popover open={opened} onOpenChange={set}>
      <div className="inline-flex items-center gap-1 rounded-full border border-status-warning-border bg-status-warning-background pr-2.5 pl-1 py-0.5 text-xs font-medium text-status-warning-text">
        <PopoverAnchor asChild>
          <span>
            <Button
              icon={TriangleAlert}
              label={'Needs you (' + list.length + ')'}
              variant="ghost"
              size="icon-xs"
              className="text-status-warning-text hover:bg-status-warning/15"
              onClick={() => set(!opened)}
            />
          </span>
        </PopoverAnchor>
        <span className="cursor-pointer whitespace-nowrap select-none" onClick={() => set(!opened)}>
          Needs you · {list.length}
        </span>
      </div>
      <PopoverContent
        tone="panel"
        collisionPadding={12}
        sideOffset={8}
        align="end"
        className="w-[min(420px,92vw)] space-y-2.5 p-3"
      >
        <div className="flex items-center justify-between px-0.5">
          <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            Needs your input ({list.length})
          </span>
        </div>
        {list.map((g) => (
          <Question
            key={g.id}
            gate={g}
            open={() => {
              set(false)
              ui.talk(g.agent)
            }}
          />
        ))}
      </PopoverContent>
    </Popover>
  )
}

export function ManagerBar({ snap, agent }: { snap: Snapshot; agent: Agent }) {
  const ui = useContext(UI)
  const { run, busy } = useTask()
  const cards = activeCards(snap)
  const done = cards.filter((c) => ['done', 'completed', 'passed'].includes(c.status ?? '')).length
  const discussion = snap.discussions?.[agent.id]
  const stages = snap.milestones ?? []
  const current = stages.find((s) => s.status === 'current') ?? stages[0]

  return (
    <div className="manager scrollbar-sleek max-h-[26%] shrink-0 space-y-1.5 overflow-y-auto border-b border-border bg-muted/30 px-3.5 py-2 max-md:max-h-[22%] max-md:px-2.5 max-md:py-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {discussion?.phase === 'open' ? (
          <>
            <Badge variant="warning" className="mr-1">
              Discussion mode
            </Badge>
            <Button
              word="Apply"
              label="End discussion and issue fresh instructions"
              variant="default"
              size="toolbar"
              disabled={busy}
              onClick={() => run(() => ui.command('DiscussionApply', { agent: agent.id }))}
            />
            <Button
              word="End"
              label="End without execution"
              variant="ghost"
              size="toolbar"
              disabled={busy}
              onClick={() => run(() => ui.command('DiscussionEnd', { agent: agent.id }))}
            />
          </>
        ) : (
          <>
            <Badge variant={discussion?.phase === 'applying' ? 'warning' : 'brand'} className="mr-1">
              <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
              {discussion?.phase === 'applying' ? 'Applying' : 'Live'}
            </Badge>
            <Button
              word="Discuss"
              label="Start Discussion Mode"
              variant="outline"
              size="toolbar"
              disabled={busy || !!discussion}
              onClick={() => run(() => ui.command('DiscussionStart', { agent: agent.id }))}
            />
          </>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button
            word="Golden"
            label="Open Golden Board"
            variant="outline"
            size="toolbar"
            onClick={() => ui.file(snap.golden?.path || '.orch/golden.md')}
          />
          <Button
            word="Tasks"
            label="Open Task Board"
            variant="outline"
            size="toolbar"
            onClick={() => ui.file(snap.task_board?.path || 'task-board.md')}
          />
          <Button
            word="Rubrics"
            label="Open assignment rubrics"
            variant="outline"
            size="toolbar"
            onClick={() => ui.rubric()}
          />
        </div>
      </div>

      {discussion?.question_ids?.map(
        (id) =>
          snap.gates?.[id] && (
            <div
              key={id}
              className="rounded-md border border-status-warning-border bg-status-warning-background px-2.5 py-1 text-xs text-status-warning-text"
            >
              {snap.gates[id].text}
            </div>
          )
      )}

      <div className="flex items-center gap-2.5">
        <Button
          word="Board"
          label="View assignment progress"
          variant="ghost"
          size="xs"
          onClick={ui.board}
        />
        <div className="flex-1 cursor-pointer py-1" onClick={ui.board}>
          <Progress value={done} max={cards.length || 1} />
        </div>
        <small className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
          {done} / {cards.length}
        </small>
      </div>

      {snap.milestone_mode === 'multiple' && (
        <div className="space-y-1 border-t border-border/70 pt-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              word="Stages"
              label="Edit milestones"
              variant="outline"
              size="xs"
              onClick={() => ui.file('milestones.md')}
            />
            {current && (
              <strong className="min-w-0 flex-1 truncate text-xs font-semibold">
                {current.title}
              </strong>
            )}
            {snap.milestones_error && (
              <span role="alert" className="text-xs text-destructive">
                {snap.milestones_error}
              </span>
            )}
          </div>
          {stages.length > 0 && (
            <CollapsibleDetails
              summary={`${stages.length} ${stages.length === 1 ? 'stage' : 'stages'}`}
            >
              <div className="space-y-1 pb-0.5">
                {stages.map((s) => (
                  <div
                    key={s.id}
                    className="rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 font-medium text-foreground">
                      <span className="truncate">{s.title}</span>
                      <Badge variant="compactMuted">{s.status}</Badge>
                    </div>
                    {s.summary && (
                      <p className="mt-0.5 text-muted-foreground">{s.summary}</p>
                    )}
                  </div>
                ))}
              </div>
            </CollapsibleDetails>
          )}
        </div>
      )}
    </div>
  )
}

export function deliveryLabel(target?: string, receipt?: string) {
  if (!target && !receipt) return ''
  const next = target === 'send_next' || receipt?.endsWith('next_turn')
  const waiting = !receipt || receipt === 'pending' || receipt.endsWith('next_turn')
  return [
    next ? 'Send next' : target === 'steer' ? 'Steer' : '',
    waiting && !!(next || target)
      ? next
        ? 'Waiting for next user turn'
        : 'Waiting for next tool step (current turn)'
      : '',
    receipt?.replaceAll('_', ' ')
  ]
    .filter(Boolean)
    .join(' · ')
}

function ContextRing({ pct }: { pct: number }) {
  const size = 15
  const stroke = 2
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const clamped = Math.max(0, Math.min(100, pct))
  const critical = clamped >= 85
  return (
    <span
      title={`Context ${Math.round(clamped)}% used`}
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground',
        critical && 'text-destructive'
      )}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={stroke}
          className="opacity-25"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped / 100)}
        />
      </svg>
      <span>{Math.round(clamped)}%</span>
    </span>
  )
}

type ChatProps = {
  snap: Snapshot
  agent: Agent
  state: State
  session: ReturnType<typeof connect>
  stage?: string
  consumed: () => void
}

export function Conversation({ snap, agent, state, session, stage, consumed }: ChatProps) {
  const ui = useContext(UI)
  const { busy, run } = useTask()
  const [draft, save, ready] = useDraft(
    'talk:' + JSON.stringify([snap.run.id, agent.id]),
    { text: '', skills: [] as string[] }
  )
  const editor = useRef<HTMLTextAreaElement>(null)
  const [library, list] = useState<string[]>()
  const [delivery, target] = useState('send_next')
  const [ack, setAck] = useState('')
  const active = state.working || !!agent.cancel_turn || agent.status === 'writing'
  const supports =
    agent.caps?.inserts_while_writing ??
    ['claude', 'qwen', 'qoder', 'codex', 'agy', 'opencode'].includes(agent.choice?.backend ?? '')
  const steer = active && supports && delivery === 'steer'
  const beforeSend = useRef(-1)
  const latest = useRef(draft)
  latest.current = draft

  const append = (text: string) => {
    if (!ready) return
    save({ ...draft, text: [draft.text, text].filter(Boolean).join('\n') })
    editor.current?.focus()
  }

  useEffect(() => {
    if (ready && stage) {
      append(stage)
      consumed()
    }
  }, [ready, stage])

  const send = () =>
    run(async () => {
      const text = draft.text.trim()
      if (!text || !ready) return
      const slash = text.match(/^\/(reset|clear|compact|model|effort)(?:\s+(.+))?$/i)
      const name = slash?.[1].toLowerCase()
      const value = slash?.[2]?.trim()
      const fields = { agent: agent.id }
      const release = session.trackSend()
      try {
        if (name === 'model' || name === 'effort') {
          if (!value) ui.model(agent, true)
          else {
            const { models } = await api<{ models: Model[] }>('models')
            const found = models.find(
              (m) =>
                m.backend === agent.choice?.backend &&
                (name === 'model'
                  ? [m.model, m.id].includes(value)
                  : [m.id, m.model].includes(agent.choice?.model_id || agent.choice?.model || ''))
            )
            if (!found || found.available === false)
              throw Error('Choose an available model from the current harness')
            if (name === 'effort' && found.efforts?.length && !found.efforts.includes(value))
              throw Error('Effort unavailable for this model')
            await ui.command('SwitchModel', {
              ...fields,
              model: found.id,
              effort: name === 'effort' ? value : (found.effort ?? found.default_effort)
            })
          }
        } else if (name) {
          await ui.command(name === 'compact' ? 'CompactWorker' : 'ResetSession', fields)
        } else {
          const requested = steer ? 'steer' : 'send_next'
          beforeSend.current = state.cursor?.seq ?? -1
          const result = await ui.command('Chat', {
            ...fields,
            text,
            delivery: requested,
            skills: draft.skills
          })
          setAck(
            deliveryLabel(
              result.data?.delivery_target ?? (active ? requested : undefined),
              result.data?.receipt
            ) ||
              result.shown ||
              ''
          )
        }
        if (latest.current === draft) {
          save({ text: '', skills: [] })
          list(undefined)
        }
      } finally {
        release()
      }
    })

  const manager = agent.role === 'manager'
  const receipt = state.items.findLast((i) => i.receipt)
  const statusLine =
    receipt && receipt.seq > beforeSend.current
      ? deliveryLabel(String(receipt.delivery_target ?? ''), String(receipt.receipt))
      : ack

  return (
    <>
      {manager && <ManagerBar snap={snap} agent={agent} />}
      <Talk state={state} scroll={session.scroll} append={append} />
      <div className="dock shrink-0 bg-chat-pane px-3 pt-1.5 pb-2.5 max-md:px-2 max-md:pb-2">
        <div className="mx-auto w-full max-w-(--chat-content-max-width) space-y-1.5">
          {manager && questions(snap).length > 0 && (
            <div className="scrollbar-sleek max-h-48 max-md:max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
              {questions(snap).map((g) => (
                <Question key={g.id} gate={g} />
              ))}
            </div>
          )}

          {((agent.jobs?.length ?? 0) > 0 || !!agent.waiting || agent.compact_pending) && (
            <div className="flex flex-wrap items-center gap-1.5 px-1">
              {(agent.jobs ?? []).map((id) => (
                <span
                  key={id}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card pl-2 pr-1 py-0.5 font-mono text-xs text-foreground shadow-2xs"
                >
                  <TerminalIcon className="size-3 text-muted-foreground" aria-hidden="true" />
                  <span className="max-w-52 truncate">{snap.jobs?.[id]?.command || id}</span>
                  <Button
                    icon={X}
                    label={'Stop job ' + id}
                    variant="ghost-muted"
                    size="icon-xs"
                    onClick={() => run(() => ui.command('StopJobCommand', { job_id: id }))}
                  />
                </span>
              ))}
              {!!agent.waiting && (
                <Badge variant="compactOutline">{agent.waiting} waiting</Badge>
              )}
              {agent.compact_pending && (
                <Badge variant="warning">Compaction scheduled</Badge>
              )}
            </div>
          )}

          <div className="composer rounded-2xl border border-chat-composer-border bg-chat-composer-surface p-2.5 shadow-xs transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
            {draft.skills.length > 0 && (
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1">
                {draft.skills.map((s) => (
                  <Badge key={s} variant="promptPill" className="gap-1 pr-0.5">
                    <span>{s}</span>
                    <Button
                      icon={X}
                      label={'Detach ' + s}
                      variant="ghost-muted"
                      size="icon-xs"
                      className="size-4 rounded-sm"
                      onClick={() =>
                        save({ ...draft, skills: draft.skills.filter((v) => v !== s) })
                      }
                    />
                  </Badge>
                ))}
              </div>
            )}

            <textarea
              aria-label="Message"
              ref={editor}
              disabled={!ready}
              value={draft.text}
              rows={2}
              placeholder={'Message ' + agent.id + ' or type /model'}
              className="scrollbar-sleek block min-h-[50px] max-h-[190px] w-full resize-none border-0 bg-transparent px-1.5 py-1 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground outline-none disabled:opacity-50"
              style={{ fieldSizing: 'content' } as React.CSSProperties}
              onChange={(e) => save({ ...draft, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send()
                }
              }}
            />

            {library && (
              <div className="my-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-2">
                {!library.length && (
                  <small className="text-xs text-muted-foreground">No available skills</small>
                )}
                {library.map((skill) => (
                  <label
                    key={skill}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
                  >
                    <Checkbox
                      checked={draft.skills.includes(skill)}
                      onChange={(e) =>
                        save({
                          ...draft,
                          skills: e.target.checked
                            ? [...draft.skills, skill]
                            : draft.skills.filter((v) => v !== skill)
                        })
                      }
                    />
                    <span>{skill}</span>
                  </label>
                ))}
              </div>
            )}

            <div className="mt-1 flex items-center gap-1 overflow-x-auto scrollbar-none">
              <Button
                word="Model"
                label="Choose model and effort in this harness"
                variant="ghost-muted"
                size="toolbar"
                onClick={() => ui.model(agent, true)}
              />
              {agent.choice?.model && (
                <span className="hidden sm:inline-block max-w-44 truncate font-mono text-2xs text-muted-foreground">
                  {[agent.choice.model, agent.choice.effort].filter(Boolean).join(' · ')}
                </span>
              )}
              <Button
                word="Skills"
                label="Attach skills to this message"
                variant="ghost-muted"
                size="toolbar"
                active={!!library}
                disabled={!ready || busy}
                onClick={() =>
                  run(async () => {
                    if (library) {
                      list(undefined)
                      return
                    }
                    const data = await api<{ skills: { name: string }[] }>('skills')
                    list([...new Set([...draft.skills, ...data.skills.map((s) => s.name)])])
                  })
                }
              />
              {active && (
                <Select
                  size="xs"
                  aria-label="Delivery target"
                  value={steer ? 'steer' : 'send_next'}
                  onChange={(e) => target(e.target.value)}
                >
                  <option value="send_next">Send next</option>
                  <option value="steer" disabled={!supports}>
                    Steer
                  </option>
                </Select>
              )}

              <div className="grow" />

              {agent.context_usage_pct != null && (
                <ContextRing pct={agent.context_usage_pct} />
              )}

              {active && (
                <Button
                  icon={Square}
                  label="Stop active turn"
                  variant="secondary"
                  size="icon-round"
                  disabled={!!agent.cancel_unavailable || busy}
                  onClick={() => run(() => ui.command('CancelTurn', { agent: agent.id }))}
                />
              )}
              <Button
                icon={ArrowUp}
                label={steer ? 'Steer' : active ? 'Send next' : 'Send'}
                variant="composer-primary"
                size="icon-round"
                disabled={busy || !draft.text.trim()}
                onClick={send}
              />
            </div>

            {((active && draft.text.trim()) || statusLine) && (
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-1 pt-1.5 text-2xs text-muted-foreground">
                {active && draft.text.trim() ? (
                  <span>
                    {steer
                      ? 'Waiting for next tool step (current turn)'
                      : 'Waiting for next user turn'}
                  </span>
                ) : (
                  <span />
                )}
                <small role="status" className="text-2xs text-muted-foreground">
                  {statusLine}
                </small>
              </div>
            )}
            {!((active && draft.text.trim()) || statusLine) && (
              <small role="status" className="sr-only">
                {statusLine}
              </small>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
