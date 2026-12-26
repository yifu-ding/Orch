import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Plus, Users, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { AgentVariantIcon } from '@/components/agent/icons/AgentVariantIcon'
import { NativeChatModelCombobox } from '@/components/native-chat/session/options/controls/NativeChatModelCombobox'
import { NativeChatEffortControl } from '@/components/native-chat/session/options/controls/NativeChatEffortControl'
import type { SessionOptionDescriptor } from '#shared/native-chat/input/native-chat-session-options'
import { refreshOrchProjectState, useOrchHubStore } from '../orch-bridge/orch-hub-store'
import { agentIsBusy, cleanOrchModelName, mapOrchBackendToOrcaAgent, openJobIds, type OrchRosterMember } from '../orch-bridge/orch-roster'
import { orchFetchJson, sendOrchCommand, type OrchUserCommandType } from '../orch-bridge/orch-url'
import type { OrchModelEntry, OrchModelsResponse } from '../orch-bridge/orch-skills-accounts-api'

type AgentProps = { projectId: string; member: OrchRosterMember }
type Naming = { backend: string; model: string; effort: string }
export const orchApplyTiming = (busy: boolean) => busy
  ? 'Queued — applies after current turn finishes'
  : 'Applies immediately (agent is idle)'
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

export function useOrchCatalog(project: string, options: {
  agent?: string; request?: number; includeDiscovered?: boolean
} = {}) {
  const { agent, request = 1, includeDiscovered = false } = options
  const [data, setData] = useState<OrchModelsResponse>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!request) return
    setError('')
    const controller = new AbortController()
    void orchFetchJson<OrchModelsResponse>('models', {
      // WorkerAdd and SwitchModel resolve configured ids. Naming takes a literal CLI model.
      project, query: { agent, include_discovered: includeDiscovered ? 1 : 0 }, signal: controller.signal
    }).then(setData).catch((err) => {
      if (!controller.signal.aborted) setError(failure(err))
    })
    return () => controller.abort()
  }, [project, agent, request, includeDiscovered])
  return { data, error }
}

export function orchModelLabel(entry: OrchModelEntry): string {
  const label = entry.label || entry.model || entry.id
  return entry.provider && !label.toLowerCase().includes(entry.provider.toLowerCase())
    ? entry.provider + ' / ' + label : label
}

export function orchEffortDescriptor(entry: OrchModelEntry | undefined, effort: string): SessionOptionDescriptor {
  const levels = [...new Set([...(entry?.efforts ?? []), effort].filter(Boolean))]
  return {
    id: 'effort', label: 'Effort', category: 'thought_level', transport: 'agent-session',
    settable: levels.length > 0, valueSource: effort ? 'reported' : 'default',
    kind: { type: 'select', currentValue: effort || undefined, choices: levels.map(value => ({ value, label: value })) }
  }
}

function HarnessModels({ models, model, onPick }: {
  models: OrchModelEntry[]; model: string; onPick: (entry: OrchModelEntry) => void
}) {
  const [pane, setPane] = useState('')
  const available = models.filter(m => m.available !== false)
  const harnesses = [...new Set(available.map(m => m.backend))]
  const current = available.find(m => m.id === model)
  const backend = harnesses.includes(pane) ? pane : current?.backend ?? harnesses[0]
  const choices = available.filter(m => m.backend === backend)
  if (!choices.length) return <p className="text-xs text-muted-foreground">No available models</p>
  return (
    <div className="min-w-0 space-y-2">
      <ToggleGroup type="single" aria-label="Harness" variant="outline" size="sm"
        className="flex-wrap" value={backend} onValueChange={value => { if (value) setPane(value) }}>
        {harnesses.map(id => (
          <ToggleGroupItem key={id} value={id}>
            <AgentVariantIcon agent={mapOrchBackendToOrcaAgent(id)} size={14} />
            {available.find(m => m.backend === id)?.harness_label || id}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="flex min-w-0 flex-col rounded-md border [&_[cmdk-list]]:max-h-44">
        <NativeChatModelCombobox key={backend} currentValue={model} busy={false}
          readOnly={false} readOnlyReason={null} placeholder="Search provider or model…"
          choices={choices.map(m => ({ value: m.id, label: orchModelLabel(m), legacy: m.legacy || undefined }))}
          onSelect={id => onPick(choices.find(m => m.id === id)!)} />
      </div>
    </div>
  )
}

function ModelFields({ models, model, effort, onPick, onEffort, inherit = false }: {
  models: OrchModelEntry[]; model: string; effort: string; inherit?: boolean
  onPick: (id: string, effort: string) => void; onEffort: (effort: string) => void
}) {
  const current = models.find(m => m.id === model)
  const descriptor = orchEffortDescriptor(current, effort)
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="truncate font-medium">{current ? orchModelLabel(current) : model || 'Inherit worker model'}</span>
        {inherit && model && <Button variant="ghost" size="xs" onClick={() => onPick('', '')}>Inherit worker model</Button>}
      </div>
      <HarnessModels models={models} model={model} onPick={m => onPick(m.id, m.default_effort ?? '')} />
      {model && (
        <div className="flex items-center gap-2 text-xs">
          Effort
          {(['slider', 'ultracode'] as const).map(part => (
            <NativeChatEffortControl key={part} descriptor={descriptor} part={part}
              gone={false} busy={false} reason={null} onSet={onEffort} />
          ))}
        </div>
      )}
    </div>
  )
}

function BackupList({ models, model, backups, onChange }: {
  models: OrchModelEntry[]; model: string; backups: string[]; onChange: (ids: string[]) => void
}) {
  const [adding, setAdding] = useState(false)
  const available = models.filter((m) => m.available !== false && m.id !== model && !backups.includes(m.id))
  function move(index: number, offset: number) {
    const next = backups.slice()
    next.splice(index, 1)
    next.splice(index + offset, 0, backups[index]!)
    onChange(next)
  }
  return (
    <fieldset className="min-w-0 space-y-1">
      <legend className="font-medium">Backup Models</legend>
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
      <Button size="xs" variant="ghost" disabled={!available.length} onClick={() => setAdding(!adding)}>
        {adding ? 'Cancel backup' : '+ Add backup'}
      </Button>
      {adding && <HarnessModels models={available} model="" onPick={entry => {
        onChange([...backups, entry.id])
        setAdding(false)
      }} />}
    </fieldset>
  )
}

export function OrchSwitchModelDialog({ member, projectId, isWorking, onClose }: AgentProps & {
  isWorking?: boolean; onClose: () => void
}) {
  const { data, error } = useOrchCatalog(projectId, { agent: member.id })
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
        <strong>{orchApplyTiming(busy)}</strong>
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

function AgentJobs({ member, projectId }: AgentProps) {
  const [canceling, setCanceling] = useState('')
  const [error, setError] = useState('')
  const ids = openJobIds(member)
  const jobs = member.jobs ?? []
  // A status diff carries only the first job id. Get the full command and recent completions on open.
  useEffect(() => { void refreshOrchProjectState(projectId) }, [projectId, member.id, member.job_id])
  async function cancel(job_id: string) {
    setCanceling(job_id)
    setError('')
    try {
      await command(projectId, 'StopJobCommand', { job_id })
    } catch (err) {
      setError(failure(err))
    } finally {
      setCanceling('')
    }
  }
  const missing = ids.filter(id => !jobs.some(job => job.id === id))
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-medium">Active &amp; Recent Jobs</h3>
      {!jobs.length && !missing.length && <p className="text-xs text-muted-foreground">No jobs</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {[...jobs, ...missing.map(id => ({
        id, label: id, command: '', state: 'running', elapsed_sec: null, exit_code: null
      }))].map(job => (
        <div key={job.id} className="space-y-1 rounded-md border p-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <strong className="truncate">{job.label || job.id}</strong>
            {job.state === 'running' && ids.includes(job.id) &&
              <Button variant="outline" size="xs" disabled={!!canceling} onClick={() => cancel(job.id)}>Cancel Job</Button>}
          </div>
          {job.command && <code className="block break-all whitespace-pre-wrap">{job.command}</code>}
          <p className="text-muted-foreground">
            {job.state}{job.elapsed_sec != null && ' · ' + job.elapsed_sec + 's'}
            {job.exit_code != null && ' · exit ' + job.exit_code}
          </p>
        </div>
      ))}
    </section>
  )
}

// The composer supplies a trigger. Sidebar cards expose the same actions on right-click.
export function OrchAgentControls({ projectId, member, children, trigger, isWorking }: AgentProps & {
  children?: ReactNode
  trigger?: (open: () => void) => ReactNode
  isWorking?: boolean
}) {
  const [dialog, setDialog] = useState<'settings' | 'switch' | 'delete' | 'reset' | null>(null)
  const [jobs, setJobs] = useState('finish')
  const { projects } = useOrchHubStore()
  const pair = member.role === 'worker' && member.paired_with
    ? projects.find(p => p.id === projectId)?.roster.find(m => m.id === member.paired_with) : undefined
  const busy = isWorking || agentIsBusy(member) || (pair && agentIsBusy(pair))
  const save = useSubmission(() => setDialog(null))
  const agent = member.id
  const send = (type: OrchUserCommandType, fields: Record<string, unknown> = { agent }) =>
    save.run(() => command(projectId, type, fields))
  const actions: [string, () => void][] = [['Switch Model & Backups', () => setDialog('switch')]]
  if (member.role === 'worker') {
    for (const tier of ['Deep', 'Fast']) {
      actions.push([`Set Tier · ${tier}`, () => send('SetWorkerTier', { agent, tier: tier.toLowerCase() })])
    }
  }
  actions.push(['Compact Session', () => send('CompactWorker')], ['Reset Session', () => setDialog('reset')])
  if (member.stopped_by_user || member.status === 'stopped') {
    actions.push(['Start Agent', () => send('StartAgents', { agents: [agent] })])
  }
  if (member.role !== 'manager') actions.push(['Delete', () => { setJobs('finish'); setDialog('delete') }])
  const open = () => setDialog('settings')
  const close = () => setDialog(null)
  return (
    <>
      {trigger ? trigger(open) : (
        <ContextMenu>
          <ContextMenuTrigger asChild><div className="flex min-w-0">{children}</div></ContextMenuTrigger>
          <ContextMenuContent className="max-h-[85dvh] w-60 overflow-y-auto">
            <ContextMenuItem onSelect={open}>Agent Settings</ContextMenuItem>
            <ContextMenuSeparator />
            {actions.map(([label, act]) => (
              <ContextMenuItem key={label} disabled={save.pending} onSelect={act}>{label}</ContextMenuItem>
            ))}
          </ContextMenuContent>
        </ContextMenu>
      )}
      {!dialog && save.error}
      {dialog === 'settings' && (
        <Panel title="Agent Settings" description={[member.display || agent, member.role,
          member.stopped_by_user ? 'Stopped' : member.status, member.tier].filter(Boolean).join(' · ')} onClose={close}>
          <div className="min-w-0 space-y-1 break-words">
            <p>{[member.backend, member.model, member.effort].filter(Boolean).join(' · ')}</p>
            <p className="text-xs text-muted-foreground">Backups · {member.backups?.join(' → ') || 'None'}</p>
            {member.queued_model && <p>Queued · {member.queued_model}</p>}
            {member.assignment_summary && <p>Assignment · {member.assignment_summary}</p>}
            {member.summary_phrase && <p>{member.summary_phrase}</p>}
            {member.active_tool && <p>Tool · {member.active_tool}</p>}
            {member.pending_question && <p>Awaiting answer</p>}
          </div>
          <AgentJobs projectId={projectId} member={member} />
          {save.error}
          <div className="flex flex-wrap gap-1 border-t pt-2">
            {actions.map(([label, act]) => (
              <Button key={label} size="sm" variant={label === 'Delete' ? 'destructive' : 'ghost'}
                disabled={save.pending} onClick={act}>{label}</Button>
            ))}
          </div>
        </Panel>
      )}
      {dialog === 'switch' && <OrchSwitchModelDialog member={member} isWorking={isWorking} projectId={projectId} onClose={close} />}
      {(dialog === 'delete' || dialog === 'reset') && (
        <Panel title={dialog === 'delete' ? 'Delete agent?' : 'Reset Session'} onClose={close}
          description={dialog === 'delete'
            ? `Remove ${agent}${pair ? ' and its critic ' + pair.id : ''} from the active team and discard pending messages?`
            : `Start a fresh session for ${agent}?`}>
          {dialog === 'delete' && busy && (
            <div className="space-y-2">
              <p className="text-destructive">Work is still running. Deleting ends the session. Choose what happens to background jobs.</p>
              <ToggleGroup type="single" aria-label="Open jobs" variant="outline" value={jobs}
                onValueChange={value => { if (value) setJobs(value) }}>
                <ToggleGroupItem value="finish">Let jobs finish</ToggleGroupItem>
                <ToggleGroupItem value="stop">Stop jobs</ToggleGroupItem>
              </ToggleGroup>
            </div>
          )}
          {save.error}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>Cancel</Button>
            <Button variant="destructive" disabled={save.pending} onClick={() =>
              dialog === 'delete' ? send('WorkerDelete', { agent, ...(busy ? { jobs } : {}) }) : send('ResetSession')
            }>{dialog === 'delete' ? 'Confirm delete' : 'Confirm reset'}</Button>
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
  const [backups, setBackups] = useState<string[]>()
  const [created, setCreated] = useState('')
  const { data, error } = useOrchCatalog(projectId)
  const save = useSubmission(onClose)
  const defaults = data?.backup_preview?.[model]
  const order = backups ?? defaults ?? groupedRoster.workerPairs.find(pair => pair.worker)?.worker?.backups ?? []
  const failover = [...new Set(order)].filter(id => id !== model)
  async function add() {
    if (role === 'critic') return command(projectId, 'CriticAdd', { agent: worker })
    // WorkerAdd inherits its template's backups. Apply an explicit order to the returned id only.
    let agent = created
    if (!agent) {
      const result = await sendOrchCommand('WorkerAdd', {
        role, tier, model_id: model, effort, worker_only: role === 'worker' && solo
      }, projectId)
      agent = String(result.data?.agent || '')
      setCreated(agent)
      await refreshOrchProjectState(projectId)
    }
    if (agent && model && (backups || defaults)) {
      await command(projectId, 'SwitchModel', { agent, model, effort, backups: failover })
    }
  }
  return (
    <Panel title="Add Agent" description="Add a worker or fixer, or pair a critic with an existing worker." onClose={onClose}>
      <ToggleGroup type="single" aria-label="Role" variant="outline" value={role} disabled={!!created}
        onValueChange={value => { if (value) setRole(value) }}>
        {['Worker', 'Critic', 'Fixer'].map(label => <ToggleGroupItem key={label} value={label.toLowerCase()}>{label}</ToggleGroupItem>)}
      </ToggleGroup>
      {role === 'critic' ? (
        unpaired.length ? <ToggleGroup type="single" aria-label="Unpaired worker" variant="outline" className="flex-wrap"
          value={worker} onValueChange={setWorker}>
          {unpaired.map(id => <ToggleGroupItem key={id} value={id}>{id}</ToggleGroupItem>)}
        </ToggleGroup> : <p>No unpaired workers</p>
      ) : (
        <>
          <ToggleGroup type="single" aria-label="Tier" variant="outline" value={tier} disabled={!!created}
            onValueChange={value => { if (value) setTier(value) }}>
            <ToggleGroupItem value="deep">Deep</ToggleGroupItem><ToggleGroupItem value="fast">Fast</ToggleGroupItem>
          </ToggleGroup>
          {error && <p role="alert">{error}</p>}
          {!created && <ModelFields inherit models={data?.models ?? []} model={model} effort={effort}
            onPick={(id, next) => { setModel(id); setEffort(next); setBackups(undefined) }} onEffort={setEffort} />}
          {model && <BackupList models={data?.models ?? []} model={model}
            backups={failover} onChange={setBackups} />}
          {role === 'worker' && <label className="flex items-center gap-2">
            <input type="checkbox" checked={solo} disabled={!!created} onChange={(e) => setSolo(e.target.checked)} />
            Add without a critic
          </label>}
        </>
      )}
      {save.error}
      <Button disabled={save.pending || (role === 'critic' && !unpaired.includes(worker))}
        onClick={() => save.run(add)}>{created ? 'Save backups for ' + created : 'Add Agent'}</Button>
    </Panel>
  )
}

export function OrchTeamActions({ projectId }: { projectId: string }) {
  const [adding, setAdding] = useState(false)
  const style = 'min-w-0 gap-1 rounded-md px-1.5 text-xs text-worktree-sidebar-foreground/80 hover:bg-worktree-sidebar-foreground/8'
  return (
    <div className="grid grid-cols-2 gap-1">
      <Button className={style} size="sm" variant="ghost" onClick={() => setAdding(true)}><Plus />Add Agent</Button>
      <Button className={style} size="sm" variant="ghost" onClick={() =>
        window.dispatchEvent(new CustomEvent('orch:open-team-status', { detail: { projectId } }))
      }><Users />Team Status</Button>
      {adding && <AddAgent projectId={projectId} onClose={() => setAdding(false)} />}
    </div>
  )
}

function NamingPicker({ projectId, current, onSave, onClose }: ProjectPanelProps & {
  current: Naming; onSave: (value: Naming) => void
}) {
  const { data, error } = useOrchCatalog(projectId, { includeDiscovered: true })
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
          {current ? cleanOrchModelName(current.model, current.effort) : error || 'Loading…'}
        </span>
      </button>
      {open && current && <NamingPicker current={current} projectId={projectId} onSave={setCurrent} onClose={() => setOpen(false)} />}
    </>
  )
}
