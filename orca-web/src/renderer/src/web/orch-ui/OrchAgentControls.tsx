import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Info, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { refreshOrchProjectState, useOrchHubStore } from '../orch-bridge/orch-hub-store'
import { agentIsBusy, openJobIds, waitingForJob, type OrchRosterMember } from '../orch-bridge/orch-roster'
import { orchFetchJson, sendOrchCommand, type OrchUserCommandType } from '../orch-bridge/orch-url'
import type { OrchModelEntry, OrchModelsResponse } from '../orch-bridge/orch-skills-accounts-api'

type AgentProps = { projectId: string; member: OrchRosterMember }
type Naming = { backend: string; model: string; effort: string }
const selectStyle = 'block mt-1 w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm'
const failure = (error: unknown) => error instanceof Error ? error.message : String(error)

function Panel({ title, description, onClose, children }: {
  title: string; description: string; onClose: () => void; children: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto text-sm">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  )
}

function useSubmission(onClose: () => void) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function run(save: () => Promise<void>) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await save()
      onClose()
    } catch (err) {
      setError(failure(err))
    } finally {
      setPending(false)
    }
  }
  return { pending, run, error: error && <p role="alert" className="text-destructive">{error}</p> }
}

async function command(projectId: string, type: OrchUserCommandType, args: Record<string, unknown>) {
  await sendOrchCommand(type, args, projectId)
  await refreshOrchProjectState(projectId)
}

function useCatalog(project: string, agent?: string) {
  const [data, setData] = useState<OrchModelsResponse>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void orchFetchJson<OrchModelsResponse>('models', {
      project, query: { agent }, signal: controller.signal
    }).then(setData).catch((err) => {
      if (!controller.signal.aborted) setError(failure(err))
    })
    return () => controller.abort()
  }, [project, agent])
  return { data, error }
}

function ModelFields({ models, model, effort, onPick, onEffort, inherit = false }: {
  models: OrchModelEntry[]; model: string; effort: string; inherit?: boolean
  onPick: (id: string, effort: string) => void; onEffort: (effort: string) => void
}) {
  const current = models.find((m) => m.id === model)
  const efforts = [...new Set([effort, ...(current?.efforts ?? [])].filter(Boolean))]
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-2">
      <label>Model
        <select className={selectStyle} value={model} onChange={(e) => {
          const id = e.target.value
          onPick(id, models.find((m) => m.id === id)?.default_effort ?? '')
        }}>
          {(inherit || !model) && <option value="">{inherit ? 'Inherit worker model' : 'Choose model'}</option>}
          {model && !current && <option value={model}>{model}</option>}
          {models.map((m) => (
            <option key={m.id} value={m.id} disabled={m.available === false}>
              {m.backend} · {m.label || m.model || m.id}
            </option>
          ))}
        </select>
      </label>
      <label>Effort
        <select className={selectStyle} value={effort} disabled={!efforts.length}
          onChange={(e) => onEffort(e.target.value)}>
          <option value="">Default</option>
          {efforts.map((e) => <option key={e}>{e}</option>)}
        </select>
      </label>
    </div>
  )
}

function BackupList({ models, model, backups, onChange }: {
  models: OrchModelEntry[]; model: string; backups: string[]; onChange: (ids: string[]) => void
}) {
  const available = models.filter((m) => m.available !== false && m.id !== model && !backups.includes(m.id))
  function move(index: number, offset: number) {
    const next = backups.slice()
    next.splice(index, 1)
    next.splice(index + offset, 0, backups[index]!)
    onChange(next)
  }
  return (
    <fieldset className="min-w-0 space-y-1">
      <legend className="font-medium">Backup models</legend>
      <p className="text-xs text-muted-foreground">Tried in order if the primary fails.</p>
      <ol>
        {backups.map((id, i) => (
          <li key={id} className="flex items-center gap-1 rounded border-b py-1">
            <span className="min-w-0 flex-1 truncate" title={id}>{i + 1}. {id}</span>
            <Button variant="ghost" size="xs" aria-label={`Move ${id} up`} disabled={!i} onClick={() => move(i, -1)}><ArrowUp /></Button>
            <Button variant="ghost" size="xs" aria-label={`Move ${id} down`} disabled={i === backups.length - 1} onClick={() => move(i, 1)}><ArrowDown /></Button>
            <Button variant="ghost" size="xs" aria-label={`Remove ${id}`} onClick={() => onChange(backups.filter((x) => x !== id))}><X /></Button>
          </li>
        ))}
      </ol>
      <select className={selectStyle} aria-label="Add backup" value="" disabled={!available.length}
        onChange={(e) => onChange([...backups, e.target.value])}>
        <option value="" disabled>+ Add backup</option>
        {available.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
      </select>
    </fieldset>
  )
}

export function OrchSwitchModelDialog({ member, projectId, isWorking, onClose }: AgentProps & {
  isWorking?: boolean; onClose: () => void
}) {
  const { data, error } = useCatalog(projectId, member.id)
  const [model, setModel] = useState(member.model)
  const [effort, setEffort] = useState(member.effort)
  const [edited, setEdited] = useState<string[]>()
  const save = useSubmission(onClose)
  const preview = data?.backup_preview?.[model]
  const defaults = model === member.model ? member.backups ?? preview : preview ?? member.backups
  const backups = edited ?? [...new Set(defaults ?? [])].filter((id) => id !== model)
  const busy = isWorking || agentIsBusy(member)
  return (
    <Panel title="Switch Model & Backups" description={`${member.display || member.id} · ${member.model} ${member.effort}`} onClose={onClose}>
      <div className="rounded-md bg-muted px-3 py-2">
        <strong>{busy ? 'Queued after current turn' : 'Immediate'}</strong>
        {member.queued_model && <p>Currently queued · {member.queued_model}</p>}
      </div>
      {error && <p role="alert">{error}</p>}
      <ModelFields models={data?.models ?? []} model={model} effort={effort}
        onPick={(id, next) => { setModel(id); setEffort(next); setEdited(undefined) }} onEffort={setEffort} />
      <BackupList model={model} models={data?.models ?? []} backups={backups} onChange={setEdited} />
      {save.error}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button disabled={!model || !data || save.pending} onClick={() => save.run(() =>
          command(projectId, 'SwitchModel', { agent: member.id, model, effort, backups })
        )}>Confirm switch</Button>
      </div>
    </Panel>
  )
}

function Details({ member: m }: { member: OrchRosterMember }) {
  const fields = [
    ['Role', m.role], ['Backend', m.backend], ['Model', m.model], ['Effort', m.effort || 'Default'],
    ['Backups', m.backups?.join(' → ') || 'None'], ['Status', m.stopped_by_user ? 'Stopped' : m.status],
    ['Open jobs', openJobIds(m).join(', ') || (waitingForJob(m) ? 'Waiting' : 'None')], ['Tier', m.tier],
    ['Queued', m.queued_model], ['Tool', m.active_tool], ['Summary', m.summary_phrase],
    ['Question', m.pending_question ? 'Awaiting answer' : '']
  ]
  return (
    <div className="px-2 py-1 text-xs">
      <strong>{m.display || m.id}</strong>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {fields.map(([key, value]) => value && (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

export function OrchAgentControls({ projectId, member, children }: AgentProps & { children: ReactNode }) {
  const [dialog, setDialog] = useState<'switch' | 'close' | 'reset' | null>(null)
  const [info, setInfo] = useState<'hover' | 'pinned' | null>(null)
  const [jobs, setJobs] = useState('finish')
  const leave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancelLeave = () => clearTimeout(leave.current)
  useEffect(() => () => clearTimeout(leave.current), [])
  const hover = {
    onMouseEnter: () => {
      cancelLeave()
      setInfo((current) => current ?? 'hover')
    },
    onMouseLeave: () => {
      cancelLeave()
      leave.current = setTimeout(() => setInfo((current) => current === 'hover' ? null : current), 250)
    }
  }
  const save = useSubmission(() => { setDialog(null); setInfo(null) })
  const agent = member.id
  const send = (type: OrchUserCommandType, fields: Record<string, unknown> = { agent }) =>
    save.run(() => command(projectId, type, fields))
  const stopped = member.stopped_by_user || member.status === 'stopped'
  const actions: [string, () => void][] = [['Switch Model & Backups', () => setDialog('switch')]]
  if (member.role === 'worker') {
    for (const tier of ['Deep', 'Fast']) {
      actions.push([`Set Tier · ${tier}`, () => send('SetWorkerTier', { agent, tier: tier.toLowerCase() })])
    }
  }
  actions.push(
    ['Compact Session', () => send('CompactWorker')],
    ['Reset Session', () => setDialog('reset')],
    [stopped ? 'Start Agent' : 'Stop Agent', () => send(stopped ? 'StartAgents' : 'StopAgents', { agents: [agent] })]
  )
  if (member.role === 'worker') actions.push(['Close Worker', () => setDialog('close')])

  return (
    <>
      <ContextMenu onOpenChange={(open) => { if (open) setInfo(null) }}>
        <ContextMenuTrigger asChild>
          <div className="flex min-w-0 items-center">
            {children}
            <Popover open={!!info} onOpenChange={(open) => setInfo(open ? 'pinned' : null)}>
              <PopoverTrigger asChild>
                <button type="button" aria-label={`Info for ${agent}`} {...hover}
                  onClick={(event) => {
                    event.preventDefault()
                    cancelLeave()
                    setInfo(info === 'pinned' ? null : 'pinned')
                  }}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
                  <Info className="size-3.5" />
                </button>
              </PopoverTrigger>
              <PopoverContent side="right" className="max-h-[80dvh] w-72 overflow-y-auto p-1"
                onOpenAutoFocus={(event) => { if (info === 'hover') event.preventDefault() }} {...hover}>
                <Details member={member} />
                <div className="mt-1 flex flex-col border-t pt-1">
                  {actions.map(([label, act]) => (
                    <Button key={label} variant="ghost" size="sm" className="justify-start"
                      disabled={save.pending} onClick={() => { setInfo(null); act() }}>{label}</Button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="max-h-[85dvh] w-72 overflow-y-auto">
          <Details member={member} />
          <ContextMenuSeparator />
          {actions.map(([label, act]) => (
            <ContextMenuItem key={label} disabled={save.pending} onSelect={act}>{label}</ContextMenuItem>
          ))}
        </ContextMenuContent>
      </ContextMenu>
      {!dialog && save.error}
      {dialog === 'switch' && <OrchSwitchModelDialog member={member} projectId={projectId} onClose={() => setDialog(null)} />}
      {(dialog === 'close' || dialog === 'reset') && (
        <Panel title={dialog === 'close' ? 'Close Worker' : 'Reset Session'} onClose={() => setDialog(null)}
          description={dialog === 'close' ? `Close ${agent}${member.paired_with ? " and its critic " + member.paired_with : ""} and remove from the active roster?` : `Start a fresh session for ${agent}?`}>
          {dialog === 'close' && waitingForJob(member) && (
            <select aria-label="Open jobs" className={selectStyle} value={jobs} onChange={(e) => setJobs(e.target.value)}>
              <option value="finish">Let jobs finish</option><option value="stop">Stop jobs</option>
            </select>
          )}
          {save.error}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
            <Button variant="destructive" disabled={save.pending} onClick={() =>
              dialog === 'close' ? send('WorkerClose', { agent, jobs }) : send('ResetSession')
            }>{dialog === 'close' ? 'Confirm close' : 'Confirm reset'}</Button>
          </div>
        </Panel>
      )}
    </>
  )
}

type ProjectPanelProps = { projectId: string; onClose: () => void }

function AddAgent({ projectId, onClose }: ProjectPanelProps) {
  const { groupedRoster } = useOrchHubStore()
  const unpaired = groupedRoster.workerPairs.flatMap(({ worker, critic }) => worker && !critic ? [worker.id] : [])
  const [role, setRole] = useState('worker')
  const [worker, setWorker] = useState('')
  const [tier, setTier] = useState('deep')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [solo, setSolo] = useState(false)
  const { data, error } = useCatalog(projectId)
  const save = useSubmission(onClose)
  return (
    <Panel title="Add Agent" description="Add a worker or fixer, or pair a critic with an existing worker." onClose={onClose}>
      <label>Role
        <select className={selectStyle} value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="worker">Worker</option><option value="critic">Critic</option><option value="fixer">Fixer</option>
        </select>
      </label>
      {role === 'critic' ? (
        <label>Unpaired worker
          <select className={selectStyle} value={worker} onChange={(e) => setWorker(e.target.value)}>
            <option value="">{unpaired.length ? 'Choose worker' : 'No unpaired workers'}</option>
            {unpaired.map((id) => <option key={id}>{id}</option>)}
          </select>
        </label>
      ) : (
        <>
          <label>Tier
            <select className={selectStyle} value={tier} onChange={(e) => setTier(e.target.value)}>
              <option value="deep">Deep</option><option value="fast">Fast</option>
            </select>
          </label>
          {error && <p role="alert">{error}</p>}
          <ModelFields inherit models={data?.models ?? []} model={model} effort={effort}
            onPick={(id, next) => { setModel(id); setEffort(next) }} onEffort={setEffort} />
          {role === 'worker' && <label className="flex items-center gap-2">
            <input type="checkbox" checked={solo} onChange={(e) => setSolo(e.target.checked)} />
            Add without a critic
          </label>}
        </>
      )}
      {save.error}
      <Button disabled={save.pending || (role === 'critic' && !unpaired.includes(worker))}
        onClick={() => save.run(() => role === 'critic'
          ? command(projectId, 'CriticAdd', { agent: worker })
          : command(projectId, 'WorkerAdd', { role, tier, model_id: model, effort, worker_only: role === 'worker' && solo })
        )}>Add Agent</Button>
    </Panel>
  )
}

function TeamStatus({ projectId, onClose }: ProjectPanelProps) {
  const { groupedRoster } = useOrchHubStore()
  const [text, setText] = useState('Loading status.md…')
  useEffect(() => {
    const controller = new AbortController()
    void orchFetchJson<{ text: string }>('team-status', { project: projectId, signal: controller.signal })
      .then((result) => setText(result.text))
      .catch((error) => { if (!controller.signal.aborted) setText(`status.md unavailable · ${failure(error)}`) })
    return () => controller.abort()
  }, [projectId])
  return (
    <Panel title="Team Status" description="Live roster and the latest status.md" onClose={onClose}>
      <ul className="divide-y">
        {groupedRoster.ordered.map((m) => (
          <li key={m.id} className="py-1">
            <strong>{m.display || m.id}</strong> · {m.stopped_by_user ? 'Stopped' : waitingForJob(m) ? 'Waiting · Job' : m.status} · {m.model}
            <p className="text-xs text-muted-foreground">{[m.active_tool, m.summary_phrase, ...openJobIds(m)].filter(Boolean).join(' · ')}</p>
          </li>
        ))}
      </ul>
      <pre className="min-w-0 rounded bg-muted p-3 text-xs whitespace-pre-wrap break-words">{text}</pre>
    </Panel>
  )
}

export function OrchTeamActions({ projectId }: { projectId: string }) {
  const [panel, setPanel] = useState<'add' | 'status' | null>(null)
  return (
    <div className="grid grid-cols-2 gap-1">
      <Button size="xs" variant="outline" onClick={() => setPanel('add')}>+ Add Agent</Button>
      <Button size="xs" variant="ghost" onClick={() => setPanel('status')}>Team Status</Button>
      {panel === 'add' && <AddAgent projectId={projectId} onClose={() => setPanel(null)} />}
      {panel === 'status' && <TeamStatus projectId={projectId} onClose={() => setPanel(null)} />}
    </div>
  )
}

function NamingPicker({ projectId, current, onSave, onClose }: ProjectPanelProps & {
  current: Naming; onSave: (value: Naming) => void
}) {
  const { data, error } = useCatalog(projectId)
  const [selected, setSelected] = useState<string>()
  const [effort, setEffort] = useState(current.effort)
  const save = useSubmission(onClose)
  const models = data?.models ?? []
  const initial = models.find((m) => m.backend === current.backend && m.model === current.model)
  const model = selected ?? initial?.id ?? `${current.backend}/${current.model}`
  return (
    <Panel title="Auxiliary Naming Model" description="Used to name assignments and tasks in this project." onClose={onClose}>
      {error && <p role="alert">{error}</p>}
      <ModelFields models={models} model={model} effort={effort}
        onPick={(id, next) => { setSelected(id); setEffort(next) }} onEffort={setEffort} />
      {save.error}
      <Button disabled={save.pending || !data} onClick={() => save.run(async () => {
        const entry = models.find((m) => m.id === model)
        const naming_model = { backend: entry?.backend ?? current.backend, model: entry?.model || current.model, effort }
        const saved = await orchFetchJson<{ naming_model: Naming }>('hub/accounts', {
          project: projectId, body: { action: 'set_naming_model', naming_model }
        })
        onSave(saved.naming_model ?? naming_model)
      })}>Save naming model</Button>
    </Panel>
  )
}

export function OrchNamingCard({ projectId }: { projectId: string }) {
  const [current, setCurrent] = useState<Naming>()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void orchFetchJson<{ naming_model?: Naming }>('hub/accounts', { project: projectId, signal: controller.signal })
      .then((result) => setCurrent(result.naming_model ?? { backend: 'qwen', model: 'qwen3.8-flash', effort: '' }))
      .catch((err) => { if (!controller.signal.aborted) setError(failure(err)) })
    return () => controller.abort()
  }, [projectId])
  return (
    <>
      <button type="button" disabled={!current} onClick={() => setOpen(true)}
        className="flex min-w-0 flex-col rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent">
        <span className="font-medium">Auxiliary Naming Model</span>
        <span className="max-w-full truncate text-[11px] text-muted-foreground">
          {current ? [current.backend + '/' + current.model, current.effort].filter(Boolean).join(' · ') : error || 'Loading…'}
        </span>
      </button>
      {open && current && <NamingPicker current={current} projectId={projectId} onSave={setCurrent} onClose={() => setOpen(false)} />}
    </>
  )
}
