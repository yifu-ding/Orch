import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  FolderOpen,
  Kanban,
  MessageSquare,
  MoreHorizontal,
  Network,
  Settings,
  SlidersHorizontal,
  Square,
  Users,
  X
} from 'lucide-react'
import {
  api,
  apiUrl,
  UI,
  uid,
  useTask,
  type Actions,
  type Agent,
  type MirrorGroup,
  type Result,
  type Snapshot
} from './api'
import { Board } from './Board'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { LoadingSpinner } from './components/ui/LoadingSpinner'
import { Select } from './components/ui/select'
import { SettingsGroup, SettingsRow } from './components/ui/SettingsGroup'
import { Switch } from './components/ui/switch'
import { PillTabStrip } from './components/ui/tabs'
import { TooltipProvider } from './components/ui/tooltip'
import { Conversation, Needs } from './Conversation'
import { cn } from './lib/cn'
import { Log } from './Log'
import { activeMirror, canMirror, Mirror } from './Mirror'
import { Models } from './Models'
import * as storage from './persistence'
import { connect, type Status } from './stream'
import { empty } from './structured-agent-session-reducer'

const Files = memo(lazy(() => import('./Files')))
const Rubrics = memo(lazy(() => import('./Rubrics')))
const Terminal = memo(lazy(() => import('./Terminal')))

const destinations = ['Board', 'Team', 'Talk', 'Files', 'More'] as const
const navIcons = {
  Board: Kanban,
  Team: Users,
  Talk: MessageSquare,
  Files: FolderOpen,
  More: MoreHorizontal
} as const
const panels = ['Files', 'Rubrics', 'Terminal'] as const
type View = (typeof destinations)[number] | 'Log' | 'Settings'
type Appearance = 'system' | 'light' | 'dark'
const names = {
  Board: 'Assignment Board',
  Log: 'Message Log',
  Settings: 'Settings',
  More: 'More',
  Team: 'Team',
  Files: 'Files',
  Talk: 'Talk'
}

function roster(agents: Record<string, Agent>, snap: Snapshot) {
  const membership = new Map<string, MirrorGroup>()
  const groups = Object.values(snap.mirror_groups ?? {}).sort(
    (a, b) => Number(activeMirror(a)) - Number(activeMirror(b)) || a.created_at - b.created_at
  )
  for (const g of groups) {
    for (const id of g.worker_ids) {
      if (g.status === 'cancelled') membership.delete(id)
      else membership.set(id, g)
    }
  }
  const all = Object.values(agents)
  const paired = new Map<string, string>()
  for (const a of all) {
    if (a.role === 'worker') {
      const group = membership.get(a.id)
      const critic = group?.candidates[a.id]?.critic_id || agents['critic-' + a.id]?.id
      if (critic) paired.set(a.id, critic)
    }
  }
  const reserved = new Set(paired.values())
  const loose = all.filter((a) => a.role === 'critic' && !a.detached && !reserved.has(a.id))
  const rows = new Map<string, { mirror?: MirrorGroup; pairs: Agent[][] }>()
  for (const a of all) {
    if (a.role === 'critic') continue
    const mirror = membership.get(a.id)
    const critic = paired.get(a.id)
    const pair = critic
      ? agents[critic]
      : a.role === 'worker' && !a.worker_only && !mirror && loose.shift()
    const key = mirror?.id ?? a.id
    if (!rows.has(key)) rows.set(key, { mirror, pairs: [] })
    rows.get(key)!.pairs.push(pair && !pair.detached ? [a, pair] : [a])
  }
  for (const a of loose) rows.set(a.id, { pairs: [[a]] })
  return rows
}

function themePreference() {
  try {
    return localStorage.getItem('orch.theme') === 'sage'
  } catch {
    return false
  }
}

function appearancePreference(): Appearance {
  try {
    const v = localStorage.getItem('orch.appearance')
    return v === 'light' || v === 'dark' ? v : 'system'
  } catch {
    return 'system'
  }
}

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    fetch(apiUrl('state'), { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw Error(r.statusText)
        return r.json()
      })
      .then(setSnapshot)
      .catch(() => {
        if (!controller.signal.aborted) setError(true)
      })
    return () => controller.abort()
  }, [])
  return (
    <TooltipProvider delayDuration={400}>
      {snapshot ? (
        <Workspace snapshot={snapshot} />
      ) : (
        <div className="empty h-dvh">
          {error ? (
            <>
              <p className="text-sm font-medium text-foreground">Workspace unavailable</p>
              <Button
                word="Retry"
                label="Reload workspace"
                variant="default"
                size="sm"
                onClick={() => location.reload()}
              />
            </>
          ) : (
            <div className="inline-flex items-center gap-2 text-sm text-muted-foreground">
              <LoadingSpinner />
              <span>Opening workspace…</span>
            </div>
          )}
        </div>
      )}
    </TooltipProvider>
  )
}

type ViewPanel = (typeof panels)[number]

export function Workspace({ snapshot }: { snapshot: Snapshot }) {
  const [snap, setSnap] = useState(snapshot)
  const [view, go] = useState<View>('Talk')
  const [agent, choose] = useState(
    Object.values(snapshot.agents).find((a) => a.role === 'manager')?.id ??
      Object.keys(snapshot.agents)[0] ??
      ''
  )
  const [panel, setPanel] = useState<ViewPanel>('Files')
  const [sage, setSage] = useState(themePreference)
  const [appearance, setAppearance] = useState<Appearance>(appearancePreference)
  const [online, setOnline] = useState(false)
  const [session, setSession] = useState<ReturnType<typeof connect>>()
  const [state, paint] = useState(empty)
  const [note, notice] = useState('')
  const [request, open] = useState(() => {
    const path =
      typeof location !== 'undefined' && new URLSearchParams(location.search).get('review')
    return path ? { path } : undefined
  })
  const [solo, standalone] = useState(!!request)
  const [rubric, select] = useState('')
  const [staged, stage] = useState<{ id: string; text: string }>()
  const [dialog, configure] = useState<{ agent: Agent; local: boolean }>()
  const [mobile, narrow] = useState(
    () => typeof matchMedia !== 'undefined' && matchMedia('(max-width: 768px)').matches
  )
  const [used, visited] = useState(new Set<ViewPanel>(['Files']))
  const [updates, update] = useState<Record<string, Status>>({})
  const generation = useRef(0)

  const refresh = useCallback(() => {
    const token = ++generation.current
    api<Snapshot>('state')
      .then((next) => {
        if (token !== generation.current) return
        if (next.run.id !== snapshot.run.id) {
          location.reload()
          return
        }
        setSnap((prev) => ((next.rev ?? 0) < (prev.rev ?? 0) ? prev : next))
      })
      .catch((e) => notice(e.message))
  }, [snapshot.run.id])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof matchMedia === 'undefined') return
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const isDark = appearance === 'dark' || (appearance === 'system' && mq.matches)
      document.documentElement.classList.toggle('dark', isDark)
    }
    apply()
    mq.addEventListener?.('change', apply)
    return () => mq.removeEventListener?.('change', apply)
  }, [appearance])

  const ui = useMemo<Actions>(() => {
    function tool(p: ViewPanel) {
      setPanel(p)
      visited((old) => new Set([...old, p]))
      if (matchMedia('(max-width: 768px)').matches) go('Files')
    }
    return {
      async command(type, fields = {}) {
        const result = await api<Result>('command', { type, id: uid(), ...fields })
        if (result.shown) notice(result.shown)
        refresh()
        return result
      },
      refresh,
      notice,
      file(path) {
        open({ path })
        tool('Files')
      },
      rubric(id) {
        if (id) select(id)
        tool('Rubrics')
      },
      talk(id, text) {
        if (text) stage({ id, text })
        choose(id)
        go('Talk')
        standalone(false)
      },
      board() {
        go('Board')
      },
      model(target, local = false) {
        configure({ agent: target, local })
      }
    }
  }, [refresh])

  useLayoutEffect(() => {
    const client = connect(
      snapshot.run.id,
      storage,
      paint,
      (event) => {
        update((old) => ({ ...old, [event.agent]: { ...old[event.agent], ...event } }))
      },
      setOnline,
      refresh
    )
    setSession(client)
    return () => {
      generation.current++
      client.dispose()
    }
  }, [snapshot.run.id, refresh])

  useEffect(() => {
    const mq = matchMedia('(max-width: 768px)')
    function resize() {
      narrow(mq.matches)
      if (!mq.matches) go((v) => (v === 'Team' || v === 'More' || v === 'Files' ? 'Talk' : v))
      document.documentElement.style.setProperty(
        '--height',
        (window.visualViewport?.height || innerHeight) + 'px'
      )
    }
    resize()
    mq.addEventListener('change', resize)
    window.visualViewport?.addEventListener('resize', resize)
    return () => {
      mq.removeEventListener('change', resize)
      window.visualViewport?.removeEventListener('resize', resize)
    }
  }, [])

  const agents = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(snap.agents).map(([id, a]) => [id, { ...a, ...updates[id] }])
      ),
    [snap.agents, updates]
  )
  const shown = !solo && view === 'Talk' && agents[agent] ? agent : ''
  const visible = solo || !mobile || view === 'Files'

  useLayoutEffect(() => {
    void session?.select(shown)
  }, [session, shown])

  function display(p: ViewPanel) {
    setPanel(p)
    visited((old) => new Set([...old, p]))
  }

  return (
    <UI.Provider value={ui}>
      <div
        className="shell"
        data-theme={sage ? 'sage' : 'neutral'}
        data-view={solo ? 'Files' : view}
        data-solo={solo}
      >
        <header>
          <div className="flex items-center gap-2">
            <span className="flex size-6 items-center justify-center rounded-md bg-orch-brand-surface text-orch-brand border border-orch-brand-border">
              <Network className="size-3.5" aria-hidden="true" />
            </span>
            <strong className="text-sm font-semibold tracking-tight text-foreground">Orch</strong>
          </div>
          <span className="text-border select-none max-md:hidden">/</span>
          <span className="truncate font-mono text-xs text-muted-foreground max-md:hidden">
            {snap.run.project || snap.run.id}
          </span>
          <div className="grow" />
          <Needs snap={snap} />
          {snap.paused && <Badge variant="warning">Paused</Badge>}
          <small
            role="status"
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-2xs font-medium text-muted-foreground"
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 rounded-full',
                online ? 'bg-status-success' : 'bg-status-warning'
              )}
            />
            {online ? 'Connected' : 'Reconnecting'}
          </small>
          {solo ? (
            <Button
              word="Team"
              label="Return to workspace"
              variant="outline"
              size="toolbar"
              onClick={() => standalone(false)}
            />
          ) : (
            <Button
              icon={Settings}
              label="Settings"
              variant="ghost-muted"
              size="icon-toolbar"
              active={view === 'Settings'}
              onClick={() => go('Settings')}
            />
          )}
        </header>

        {!solo && (
          <>
            <aside className="team">
              <div className="flex min-h-9 shrink-0 items-center border-b border-worktree-sidebar-border px-2.5 py-1">
                <Button
                  word="Board"
                  label="Assignment Board"
                  variant="strip-pill"
                  size="strip-pill"
                  className="w-full justify-start"
                  active={view === 'Board'}
                  onClick={ui.board}
                />
              </div>
              <div className="flex items-center justify-between px-3.5 pt-3 pb-1.5">
                <h2 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Team
                </h2>
                <span className="text-3xs tabular-nums text-muted-foreground">
                  {Object.keys(agents).length}
                </span>
              </div>
              <section className="roster worktree-sidebar-scrollbar flex-1 overflow-y-auto px-2.5 pb-2">
                {Array.from(roster(agents, snap), ([key, { mirror, pairs }]) => (
                  <div key={key} className={mirror ? 'mirror-frame' : undefined}>
                    {mirror && (
                      <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1">
                        <b className="text-xs font-semibold text-orch-brand">
                          Mirror · {mirror.id}
                        </b>
                        <Badge variant="compactOutline">{mirror.status}</Badge>
                        <div className="ml-auto">
                          <Button
                            word="Compare"
                            label={'Compare ' + mirror.id}
                            variant="outline"
                            size="xs"
                            onClick={() => {
                              ui.board()
                              requestAnimationFrame(() =>
                                document
                                  .getElementById(mirror.id)
                                  ?.scrollIntoView({ block: 'start' })
                              )
                            }}
                          />
                        </div>
                      </div>
                    )}
                    {pairs.map((pair) => (
                      <div className="pair" key={pair[0].id}>
                        {pair.map((a, index) => (
                          <div key={a.id}>
                            {!!index && (
                              <small className="block border-t border-worktree-sidebar-border bg-muted/45 px-2.5 py-1 text-2xs font-medium text-muted-foreground">
                                {a.status === 'writing'
                                  ? '→ Critic reviewing'
                                  : pair[0].status === 'writing'
                                    ? '← Worker fixing'
                                    : '↔ Handoff'}
                              </small>
                            )}
                            <AgentRow a={a} snap={snap} selected={shown === a.id} ui={ui} />
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                ))}
              </section>
              <footer className="flex shrink-0 items-center border-t border-worktree-sidebar-border px-2.5 py-1.5">
                <Button
                  word="Log"
                  label="Message Log"
                  variant="strip-pill"
                  size="strip-pill"
                  className="w-full justify-start"
                  active={view === 'Log'}
                  onClick={() => go('Log')}
                />
              </footer>
            </aside>

            <main>
              <div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border bg-background px-3.5 py-1">
                {shown && <i data-role={agents[agent]?.role} />}
                <h1 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">
                  {names[view]}
                  {shown && (
                    <span className="font-normal text-muted-foreground"> / {agent}</span>
                  )}
                </h1>
                {shown && state.working && online && (
                  <small
                    data-status="writing"
                    className="inline-flex items-center gap-1.5 text-xs font-medium"
                  >
                    <LoadingSpinner className="size-3" />
                    <span>Working</span>
                  </small>
                )}
                {view !== 'Talk' && (
                  <Button
                    word="Talk"
                    label="Return to Talk"
                    variant="outline"
                    size="toolbar"
                    onClick={() => go('Talk')}
                  />
                )}
              </div>

              {shown && session && (
                <Conversation
                  key={agent}
                  snap={snap}
                  agent={agents[agent]}
                  state={state}
                  session={session}
                  stage={staged?.id === agent ? staged.text : undefined}
                  consumed={() => stage(undefined)}
                />
              )}

              {view === 'Settings' && (
                <div className="settings-view-shell scrollbar-sleek flex-1 overflow-y-auto px-6 py-6">
                  <div className="mx-auto max-w-[720px] space-y-6">
                    <SettingsGroup
                      title="Appearance"
                      description="Choose workspace palette and color polarity."
                    >
                      <SettingsRow
                        label="Theme"
                        description="Neutral monochrome or subtle Orch Sage tint."
                        control={
                          <Select
                            size="xs"
                            aria-label="Theme"
                            value={sage ? 'sage' : 'neutral'}
                            onChange={(e) => {
                              setSage(e.target.value === 'sage')
                              try {
                                localStorage.setItem('orch.theme', e.target.value)
                              } catch {
                                /* tab only */
                              }
                            }}
                          >
                            <option value="neutral">Neutral</option>
                            <option value="sage">Orch Sage</option>
                          </Select>
                        }
                      />
                      <SettingsRow
                        label="Color mode"
                        description="Follow OS preference or lock light/dark polarity."
                        control={
                          <Select
                            size="xs"
                            aria-label="Color mode"
                            value={appearance}
                            onChange={(e) => {
                              const next = e.target.value as Appearance
                              setAppearance(next)
                              try {
                                localStorage.setItem('orch.appearance', next)
                              } catch {
                                /* tab only */
                              }
                            }}
                          >
                            <option value="system">System</option>
                            <option value="light">Light</option>
                            <option value="dark">Dark</option>
                          </Select>
                        }
                      />
                    </SettingsGroup>

                    <RunSettings snap={snap} ui={ui} />
                  </div>
                </div>
              )}

              {view === 'More' && (
                <div className="settings-view-shell scrollbar-sleek flex-1 overflow-y-auto p-4">
                  <div className="mx-auto max-w-[720px] space-y-4">
                    <SettingsGroup
                      title="Workspace views"
                      description="Audit inter-agent mail or adjust run preferences."
                    >
                      <SettingsRow
                        label="Message Log"
                        description="Search and filter chronological messages across all agents."
                        control={
                          <Button
                            word="Log"
                            label="Message Log"
                            variant="outline"
                            size="sm"
                            onClick={() => go('Log')}
                          />
                        }
                      />
                      <SettingsRow
                        label="Settings"
                        description="Theme, night mode, milestones, and run pause/resume."
                        control={
                          <Button
                            word="Settings"
                            label="Settings"
                            variant="outline"
                            size="sm"
                            onClick={() => go('Settings')}
                          />
                        }
                      />
                    </SettingsGroup>
                  </div>
                </div>
              )}

              {view === 'Board' && <Board snap={snap} />}
              {view === 'Log' && <Log snap={snap} />}
            </main>
          </>
        )}

        <aside className="review">
          {!solo && (
            <PillTabStrip>
              {panels.map((p) => (
                <Button
                  word={p}
                  key={p}
                  label={'Open ' + p}
                  variant="strip-pill"
                  size="strip-pill"
                  active={panel === p}
                  onClick={() => display(p)}
                />
              ))}
            </PillTabStrip>
          )}
          <Suspense
            fallback={
              <div className="empty">
                <LoadingSpinner />
                <small className="text-xs">Opening…</small>
              </div>
            }
          >
            <div className="pane" hidden={panel !== 'Files'}>
              <Files snap={snap} request={request} visible={visible && panel === 'Files'} />
            </div>
            {used.has('Rubrics') && (
              <div className="pane" hidden={panel !== 'Rubrics'}>
                <Rubrics snap={snap} id={rubric} visible={visible && panel === 'Rubrics'} />
              </div>
            )}
            {used.has('Terminal') && (
              <div className="pane" hidden={panel !== 'Terminal'}>
                <Terminal run={snap.run.id} />
              </div>
            )}
          </Suspense>
        </aside>

        {!solo && <nav>{destinations.map((d) => { const Icon = navIcons[d]; return <button key={d} type="button" aria-label={names[d]} aria-pressed={view === d} onClick={() => go(d)}><Icon className="size-4" aria-hidden="true" /><span>{d}</span></button> })}</nav>}

        {dialog && <Models {...dialog} close={() => configure(undefined)} />}

        {note && (
          <div
            role="alert"
            className="fixed right-4 bottom-16 md:bottom-4 z-[80] flex max-w-[min(420px,calc(100vw-2rem))] items-center gap-2.5 rounded-xl border border-(--notice-border) bg-(--notice-surface) px-3.5 py-2.5 text-[13px] font-medium text-popover-foreground shadow-notice"
          >
            <span className="min-w-0 flex-1 break-words">{note}</span>
            <Button
              icon={X}
              label="Dismiss"
              variant="ghost-muted"
              size="icon-xs"
              onClick={() => notice('')}
            />
          </div>
        )}
      </div>
    </UI.Provider>
  )
}

function AgentRow({
  a,
  snap,
  selected,
  ui
}: {
  a: Agent
  snap: Snapshot
  selected: boolean
  ui: Actions
}) {
  const { busy, run } = useTask()
  const turn = snap.turns?.[a.id]
  const phrase = a.summary?.phrase || turn?.reply?.split_summary?.phrase
  const job = a.job_id || a.jobs?.[0]
  const statusKey = a.pending_question ? 'question' : (a.status || 'idle')
  const isWorking = statusKey === 'writing' || statusKey === 'running'

  return (
    <div
      data-selected={selected || undefined}
      className={cn(
        'space-y-1.5 px-2.5 py-2 transition-colors',
        selected ? 'bg-worktree-sidebar-accent/80' : 'hover:bg-worktree-sidebar-accent/35'
      )}
    >
      <div className="flex items-center gap-1.5">
        <i data-role={a.role} />
        <a
          href="#talk"
          className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground hover:underline"
          onClick={(e) => {
            e.preventDefault()
            ui.talk(a.id)
          }}
        >
          {a.id}
        </a>
        {a.role === 'worker' && (
          <Badge variant="compactMuted" className="px-1 py-0 text-3xs">
            ({a.tier === 'fast' ? 'Fast' : 'Deep'})
          </Badge>
        )}
        {!!a.unread && (
          <b className="inline-flex min-w-4 items-center justify-center rounded-full bg-unread px-1.5 py-0 text-3xs font-semibold text-white tabular-nums">
            {a.unread}
          </b>
        )}
        <Button
          icon={MessageSquare}
          label={'Talk to ' + a.id}
          variant="ghost-muted"
          size="icon-xs"
          active={selected}
          onClick={() => ui.talk(a.id)}
        />
      </div>

      <div className="flex items-center gap-1">
        <a
          href="#model"
          title="Configure model and skills"
          className="min-w-0 flex-1 truncate rounded px-1 py-0.5 font-mono text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={(e) => {
            e.preventDefault()
            ui.model(a)
          }}
        >
          {[a.choice?.model, a.choice?.effort].filter(Boolean).join(' · ') || 'Configure'}
        </a>
        <Button
          icon={SlidersHorizontal}
          label={'Configure ' + a.id}
          variant="ghost-muted"
          size="icon-xs"
          onClick={() => ui.model(a)}
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <small
          data-status={statusKey}
          className="inline-flex items-center gap-1 text-2xs font-medium tabular-nums text-muted-foreground"
        >
          {isWorking ? (
            <LoadingSpinner className="size-2.5" />
          ) : (
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 rounded-full',
                statusKey === 'question'
                  ? 'bg-agent-question'
                  : statusKey === 'failed'
                    ? 'bg-destructive'
                    : statusKey === 'done'
                      ? 'bg-status-success'
                      : 'bg-muted-foreground/50'
              )}
            />
          )}
          <span>
            {a.pending_question ? 'Needs you' : statusKey}
            {a.elapsed != null ? ' ' + Math.round(a.elapsed) + 's' : ''}
          </span>
        </small>
        {(a.active_tool || job) && (
          <Badge variant="compactMuted" className="max-w-32 truncate font-mono text-3xs">
            {a.active_tool || job}
          </Badge>
        )}
        <div className="ml-auto flex items-center gap-1">
          {canMirror(a, snap) && <Mirror snap={snap} worker={a.id} label={'Mirror ' + a.id} />}
          {a.cancel_turn && (
            <Button
              icon={Square}
              label={'Cancel ' + a.id + ' turn'}
              variant="ghost-muted"
              size="icon-xs"
              disabled={busy}
              onClick={() => run(() => ui.command('CancelTurn', { agent: a.id }))}
            />
          )}
        </div>
      </div>

      {phrase && (
        <p className="line-clamp-2 text-xs leading-snug text-muted-foreground">{phrase}</p>
      )}

      {selected && a.role === 'worker' && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-2xs font-medium text-muted-foreground">Worker tier</span>
          <Select
            size="xs"
            aria-label="Worker tier"
            value={a.tier || 'deep'}
            onChange={(e) =>
              run(() => ui.command('SetWorkerTier', { agent: a.id, tier: e.target.value }))
            }
          >
            <option value="fast">Fast</option>
            <option value="deep">Deep</option>
          </Select>
        </div>
      )}
    </div>
  )
}

function RunSettings({ snap, ui }: { snap: Snapshot; ui: Actions }) {
  const { run, busy } = useTask()
  return (
    <>
      <SettingsGroup
        title="Orchestration"
        description="Control autonomous rubric approval, delegated critic reviews, and milestone tracking."
      >
        <SettingsRow
          label="Night mode"
          description="Allow autonomous rubric creation and revision with logged reasons."
          htmlFor="setting-night"
          control={
            <Switch
              id="setting-night"
              aria-label="Night mode"
              checked={!!snap.settings?.night}
              disabled={busy}
              onChange={(e) =>
                run(() => ui.command('ConfigureRun', { night: e.target.checked }))
              }
            />
          }
        />
        <SettingsRow
          label="Delegated review"
          description="Route worker completions through paired critics when requested."
          htmlFor="setting-delegated"
          control={
            <Switch
              id="setting-delegated"
              aria-label="Delegated review"
              checked={!!snap.settings?.delegated_review}
              disabled={busy}
              onChange={(e) =>
                run(() => ui.command('ConfigureRun', { delegated_review: e.target.checked }))
              }
            />
          }
        />
        <SettingsRow
          label="Milestones"
          description="Track a single goal checklist or multi-stage milestone summaries."
          control={
            <Select
              size="xs"
              aria-label="Milestones"
              value={snap.milestone_mode ?? 'single'}
              disabled={busy}
              onChange={(e) =>
                run(() => ui.command('ConfigureRun', { milestone_mode: e.target.value }))
              }
            >
              <option value="single">Single</option>
              <option value="multiple">Multiple</option>
            </Select>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title="Run lifecycle"
        description="Pause new agent dispatches while preserving active sessions and background jobs."
      >
        <SettingsRow
          label={snap.paused ? 'Run is paused' : 'Run is active'}
          description={
            snap.paused
              ? 'Resume to continue delivering queued messages and dispatches.'
              : 'Pause to hold automatic scheduling safely.'
          }
          control={
            <Button
              word={snap.paused ? 'Resume' : 'Pause'}
              label={snap.paused ? 'Resume run' : 'Pause run'}
              variant={snap.paused ? 'default' : 'outline'}
              size="sm"
              disabled={busy}
              onClick={() => run(() => ui.command(snap.paused ? 'ResumeRun' : 'PauseRun'))}
            />
          }
        />
      </SettingsGroup>
    </>
  )
}
