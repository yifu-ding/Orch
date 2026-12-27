import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Plus, Users, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogHeader, DialogFooter, Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { AgentVariantIcon } from '@/components/agent/icons/AgentVariantIcon'
import { OrchMemberModelPicker } from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import { NativeChatModelCombobox } from '@/components/native-chat/session/options/controls/NativeChatModelCombobox'
import { NativeChatEffortControl } from '@/components/native-chat/session/options/controls/NativeChatEffortControl'
import type { SessionOptionDescriptor } from '#shared/native-chat/input/native-chat-session-options'
import { refreshOrchProjectState, useOrchHubStore } from '../orch-bridge/orch-hub-store'
import { agentIsBusy, cleanOrchModelName, mapOrchBackendToOrcaAgent, openJobIds, type OrchRosterMember } from '../orch-bridge/orch-roster'
import { orchFetchJson, sendOrchCommand, type OrchUserCommandType } from '../orch-bridge/orch-url'
import {
  getCachedOrchModels,
  setCachedOrchModels,
  type OrchModelEntry,
  type OrchModelsResponse
} from '../orch-bridge/orch-skills-accounts-api'

type AgentProps = { projectId: string; member: OrchRosterMember }
type Naming = { backend: string; model: string; effort: string }
export const orchApplyTiming = (busy: boolean) => busy
  ? translate('orch.agentControls.queuedAppliesAfterCurrentTurnFinishes', "Queued — applies after current turn finishes")
  : translate('orch.agentControls.appliesImmediatelyAgentIsIdle', "Applies immediately (agent is idle)")
const failure = (error: unknown) => error instanceof Error ? error.message : String(error)

function Panel({ wide, pending, title, description, onClose, children }: {
  wide?: boolean; pending?: boolean; title: string; description: string; onClose: () => void; children: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent size="form" phoneSheet scrollable busy={pending} className={wide ? "sm:max-w-[580px] text-sm" : "text-sm"}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

function useSubmission(onClose: () => void) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function run(save: () => Promise<void>, closeAfterSave = true) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await save()
      if (closeAfterSave) onClose()
    } catch (err) {
      setError(failure(err))
    } finally {
      setPending(false)
    }
  }
  return { pending, run, error: error && <div role="alert" className="text-destructive"><OrchRequestFeedback detail={error} /></div> }
}

async function command(projectId: string, type: OrchUserCommandType, args: Record<string, unknown>) {
  await sendOrchCommand(type, args, projectId)
  await refreshOrchProjectState(projectId)
}

export function useOrchCatalog(project: string, options: {
  agent?: string; request?: number; includeDiscovered?: boolean; initialModels?: OrchModelEntry[]
} = {}) {
  const { agent, request = 1, includeDiscovered = false, initialModels } = options
  const seedFromCacheOrInitial = (): OrchModelsResponse | undefined => {
    if (!request) return undefined
    const hit = getCachedOrchModels(project, { agent, includeDiscovered })
    if (hit && (hit.exact || hit.data.models.length > 0)) return hit.data
    if (initialModels && initialModels.length > 0) return { models: initialModels }
    return undefined
  }
  const [data, setData] = useState<OrchModelsResponse | undefined>(seedFromCacheOrInitial)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!request) return
    const hit = getCachedOrchModels(project, { agent, includeDiscovered })
    if (hit && (hit.exact || hit.data.models.length > 0)) {
      setData(prev => prev ?? hit.data)
    } else if (initialModels && initialModels.length > 0) {
      setData(prev => prev ?? { models: initialModels })
    }
    if (hit?.exact && hit.fresh) {
      setError('')
      setData(hit.data)
      return
    }
    setError('')
    const controller = new AbortController()
    void orchFetchJson<OrchModelsResponse>('models', {
      // WorkerAdd and SwitchModel resolve configured ids. Naming takes a literal CLI model.
      project, query: { agent, include_discovered: includeDiscovered ? 1 : 0 }, signal: controller.signal
    }).then(result => {
      if (!controller.signal.aborted) {
        const normalized: OrchModelsResponse = {
          models: Array.isArray(result?.models) ? result.models : [],
          backup_preview: result?.backup_preview
        }
        setCachedOrchModels(project, { agent, includeDiscovered }, normalized)
        setData(normalized)
      }
    }).catch((err) => {
      if (!controller.signal.aborted) setError(failure(err))
    })
    return () => controller.abort()
  }, [project, agent, request, includeDiscovered])
  useEffect(() => {
    if (!data && initialModels && initialModels.length > 0) {
      setData({ models: initialModels })
    }
  }, [data, initialModels])
  return { data, error, loading: !data && !error }
}

export function orchModelLabel(entry: OrchModelEntry): string {
  const label = cleanOrchModelName(entry.model || entry.label || entry.id, entry.default_effort)
  return entry.provider && !label.toLowerCase().includes(entry.provider.toLowerCase())
    ? entry.provider + ' / ' + label : label
}

export function orchEffortDescriptor(entry: OrchModelEntry | undefined, effort: string): SessionOptionDescriptor {
  const levels = [...new Set([...(entry?.efforts ?? []), effort].filter(Boolean))]
  return {
    id: 'effort', label: translate('orch.agentControls.effort', "Effort"), category: 'thought_level', transport: 'agent-session',
    settable: levels.length > 0, valueSource: effort ? 'reported' : 'default',
    kind: { type: 'select', currentValue: effort || undefined, choices: levels.map(value => ({ value, label: translate('orch.terms.' + value, value) })) }
  }
}

const providerNames: Record<string, string> = {
  claude: 'Anthropic', anthropic: 'Anthropic', codex: 'OpenAI', openai: 'OpenAI',
  agy: 'Google', antigravity: 'Google', gemini: 'Google', google: 'Google',
  qwen: 'Alibaba / Qwen', qoder: 'Qoder', opencode: 'OpenCode'
}

function Provider({ entry, backend, id, label }: {
  entry?: OrchModelEntry; backend: string; id: string; label: string
}) {
  const source = (entry?.backend || backend || id.split(/[./:]/)[0] || '').toLowerCase()
  const prefix = source === 'opencode'
    ? /^([^./:]+)[./:]/.exec(id.replace(/^opencode[./:]/i, ''))?.[1] : undefined
  const explicit = entry?.provider?.trim() || prefix
  const family = label.toLowerCase().split(/[- .]/)[0]
  const provider = explicit
    ? providerNames[explicit.toLowerCase()] || explicit
    : providerNames[source] || providerNames[family] || (family === 'gpt' ? 'OpenAI' : '')
  if (!provider || label.toLowerCase().startsWith(provider.toLowerCase())) return null
  return <><span className="text-muted-foreground">{provider}</span><span className="text-muted-foreground/60">·</span></>
}

export function OrchModelRow({ id, models = [], backend, name, effort, showProvider }: {
  id: string; showProvider?: boolean; models?: OrchModelEntry[]; backend?: string; name?: string; effort?: string
}) {
  const tr = useTranslate()
  const entry = models.find(m => m.id === id)
  const source = entry?.backend || backend || id.split(/[./]/)[0] || ''
  const level = effort || entry?.default_effort || ''
  const label = cleanOrchModelName(entry?.model || name || id, level)
  return <span title={id} className="inline-flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
    {/^(claude|agy|antigravity|gemini|codex|opencode|qwen|qoder)$/i.test(source)
      ? <AgentVariantIcon agent={mapOrchBackendToOrcaAgent(source)} size={14} /> : <Users size={14} />}
    {showProvider && <Provider entry={entry} backend={source} id={id} label={label} />}
    {label}
    {level && <Badge variant="compactMuted">{tr('orch.terms.' + (level ?? '').toLowerCase(), (level) ?? '')}</Badge>}
  </span>
}

function MemberModel({ member, models }: {member: OrchRosterMember; models?: OrchModelEntry[]}) {
  return <OrchModelRow id={member.model} backend={member.backend} name={member.model_name} effort={member.effort} models={models} />
}

function PendingModels({ member, models }: {member: OrchRosterMember; models?: OrchModelEntry[]}) {
  const tr = useTranslate()
  const switching = member.switching_model
  return <>
    {switching && <div>{tr('orch.agentControls.switching', "Switching ·")} <OrchModelRow id={switching} models={models} /></div>}
    {member.queued_model && <div>{tr('orch.agentControls.queued', "Queued ·")} <OrchModelRow id={member.queued_model} models={models} /></div>}
  </>
}

function HarnessModels({ selectPane, loading, models, model, onPick }: {
  selectPane?: boolean; loading?: boolean; models: OrchModelEntry[]; model: string; onPick: (entry: OrchModelEntry) => void
}) {
  const tr = useTranslate()
  const [pane, setPane] = useState('')
  const available = models.filter(m => m.available !== false)
  const harnesses = [...new Set(available.map(m => m.backend))]
  const current = available.find(m => m.id === model)
  const backend = harnesses.includes(pane) ? pane : current?.backend ?? harnesses[0]
  const choices = available.filter(m => m.backend === backend)
  if (!choices.length) {
    return (
      <p className="text-xs text-muted-foreground">
        {loading
          ? tr('orch.agentControls.loading', "Loading…")
          : tr('orch.agentControls.noAvailableModels', "No available models")}
      </p>
    )
  }
  return (
    <div className="min-w-0 space-y-2">
      <ToggleGroup type="single" aria-label={tr('orch.agentControls.harness', "Harness")} variant="outline" size="sm"
        className="flex-wrap" value={backend} onValueChange={value => { if (!value) return
          setPane(value)
          const first = available.find(m => m.backend === value)
          if (selectPane && first) onPick(first) }}>
        {harnesses.map(id => (
          <ToggleGroupItem key={id} value={id}>
            <AgentVariantIcon agent={mapOrchBackendToOrcaAgent(id)} size={14} />
            {available.find(m => m.backend === id)?.harness_label || id}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="flex min-w-0 flex-col rounded-md border [&_[cmdk-list]]:max-h-44">
        <NativeChatModelCombobox key={backend} currentValue={model} busy={false}
          readOnly={false} readOnlyReason={null} placeholder={tr('orch.agentControls.searchProviderOrModel', "Search provider or model…")}
          choices={choices.map(m => ({
            value: m.id,
            label: orchModelLabel(m),
            description: [
              m.default_effort && tr('orch.terms.' + m.default_effort.toLowerCase(), m.default_effort),
              m.tier && tr('orch.terms.' + m.tier.toLowerCase(), m.tier)
            ].filter(Boolean).join(' · ') || cleanOrchModelName(m.model || m.label || m.id),
            legacy: m.legacy || undefined
          }))}
          onSelect={id => onPick(choices.find(m => m.id === id)!)} />
      </div>
    </div>
  )
}

function ModelFields({ models, model, effort, onPick, onEffort, template, useDefault, selectPane, loading }: {
  models: OrchModelEntry[]; model: string; effort: string; template?: OrchRosterMember; useDefault?: boolean; selectPane?: boolean; loading?: boolean
  onPick: (id: string, effort: string) => void; onEffort: (effort: string) => void
}) {
  const tr = useTranslate()
  const current = models.find(m => m.id === model)
  const descriptor = orchEffortDescriptor(current, effort)
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        {model ? <OrchModelRow id={model} effort={effort} models={models} /> : template ? <MemberModel member={template} models={models} /> : null}
        {useDefault ? <Button variant="outline" size="xs" disabled={!model} onClick={() => onPick('', '')}>{tr('orch.agentControls.useDefaultModel', "Use default model")}</Button> : null}
      </div>
      <HarnessModels loading={loading} selectPane={selectPane} models={models} model={model} onPick={m => onPick(m.id, m.default_effort ?? '')} />
      {model && (
        <div className="flex items-center gap-2 text-xs">
          {tr('orch.agentControls.effort', "Effort")}
          {(['slider', 'ultracode'] as const).map(part => (
            <NativeChatEffortControl key={part} descriptor={descriptor} part={part}
              gone={false} busy={false} reason={null} onSet={onEffort} />
          ))}
        </div>
      )}
    </div>
  )
}

export function BackupList({ models, model, backups, onChange }: {
  models: OrchModelEntry[]; model: string; backups: string[]; onChange: (ids: string[]) => void
}) {
  const tr = useTranslate()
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
      <legend className="font-medium">{tr('orch.agentControls.backupModels', "Backup Models")}</legend>
      <p className="text-xs text-muted-foreground">{tr('orch.agentControls.triedInOrderIfThePrimary', "Tried in order if the primary fails.")}</p>
      <ol>
        {backups.map((id, i) => (
          <li key={id} className="flex items-center gap-1 rounded border-b py-1">
            <span className="min-w-0 flex-1 truncate" title={id}>{i + 1}. <OrchModelRow showProvider id={id} models={models} /></span>
            <Button variant="outline" size="xs" aria-label={tr('orch.agentControls.moveUp', "Move {{value0}} up", { value0: id })} disabled={!i} onClick={() => move(i, -1)}><ArrowUp /></Button>
            <Button variant="outline" size="xs" aria-label={tr('orch.agentControls.moveDown', "Move {{value0}} down", { value0: id })} disabled={i === backups.length - 1} onClick={() => move(i, 1)}><ArrowDown /></Button>
            <Button variant="outline" size="xs" aria-label={tr('orch.agentControls.remove', "Remove {{value0}}", { value0: id })} onClick={() => onChange(backups.filter((x) => x !== id))}><X /></Button>
          </li>
        ))}
      </ol>
      <Button size="xs" variant="outline" disabled={!available.length} onClick={() => setAdding(!adding)}>
        {adding ? tr('orch.agentControls.cancelBackup', "Cancel backup") : tr('orch.agentControls.addBackup', "+ Add backup")}
      </Button>
      {adding && <HarnessModels models={available} model="" onPick={entry => {
        onChange([...backups, entry.id])
        setAdding(false)
      }} />}
    </fieldset>
  )
}

export function OrchSwitchModelDialog({ member, projectId, isWorking, backupsOnly, onClose }: AgentProps & {
  isWorking?: boolean; backupsOnly?: boolean; onClose: () => void
}) {
  const tr = useTranslate()
  const { data, error, loading } = useOrchCatalog(projectId, { agent: member.id })
  const [model, setModel] = useState(member.model)
  const [effort, setEffort] = useState(member.effort)
  const [edited, setEdited] = useState<string[]>()
  const save = useSubmission(onClose)
  const preview = data?.backup_preview?.[model]
  const defaults = model === member.model ? member.backups ?? preview : preview ?? member.backups
  const backups = edited ?? [...new Set(defaults ?? [])].filter((id) => id !== model)
  const busy = isWorking || agentIsBusy(member)
  return (
    <Panel wide pending={save.pending} title={backupsOnly ? tr('orch.agentControls.backupModels', 'Backup Models') : tr('orch.agentControls.switchModelBackups', "Switch Model & Backups")} description={member.display || member.id} onClose={onClose}>
      {(backupsOnly || model !== member.model || effort !== member.effort) && <MemberModel member={member} models={data?.models} />}
      <div className="rounded-md bg-muted px-3 py-2">
        <strong>{orchApplyTiming(busy)}</strong>
        <PendingModels member={member} models={data?.models} />
      </div>
      {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
      {!backupsOnly && <ModelFields loading={loading} models={data?.models ?? []} model={model} effort={effort}
        onPick={(id, next) => { setModel(id); setEffort(next); setEdited(undefined) }} onEffort={setEffort} />}
      <BackupList model={model} models={data?.models ?? []} backups={backups} onChange={setEdited} />
      {save.error}
      <DialogFooter>
        <Button variant="outline" disabled={save.pending} onClick={onClose}>{tr('orch.agentControls.cancel', "Cancel")}</Button>
        <Button disabled={!model || !data || save.pending} onClick={() => save.run(() =>
          command(projectId, 'SwitchModel', { agent: member.id, model, effort, backups })
        )}>{backupsOnly ? tr('orch.agentControls.saveBackups', 'Save backups') : tr('orch.agentControls.confirmSwitch', "Confirm switch")}</Button>
      </DialogFooter>
    </Panel>
  )
}

function AgentJobs({ member, projectId }: AgentProps) {
  const tr = useTranslate()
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
  if (!jobs.length && !missing.length && !error) return null
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-medium">{tr('orch.agentControls.activeRecentJobs', "Active & Recent Jobs")}</h3>
      {error && <div role="alert" className="text-destructive"><OrchRequestFeedback detail={error} /></div>}
      {[...jobs, ...missing.map(id => ({
        id, label: id, command: '', state: 'running', elapsed_sec: null, exit_code: null
      }))].map(job => (
        <div key={job.id} className="space-y-1 rounded-md border p-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <strong className="truncate">{job.label || job.id}</strong>
            {job.state === 'running' && ids.includes(job.id) &&
              <Button variant="outline" size="xs" disabled={!!canceling} onClick={() => cancel(job.id)}>{tr('orch.agentControls.cancelJob', "Cancel Job")}</Button>}
          </div>
          {job.command && <code className="block break-all whitespace-pre-wrap">{job.command}</code>}
          <p className="text-muted-foreground">
            {tr('orch.terms.' + (job.state ?? '').toLowerCase(), (job.state) ?? '')}{job.elapsed_sec != null && ' · ' + job.elapsed_sec + tr('orch.terms.seconds','s')}
            {job.exit_code != null && tr('orch.agentControls.exitPrefix', " · exit ") + job.exit_code}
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
  const tr = useTranslate()
  const [dialog, setDialog] = useState<'settings' | 'backups' | 'switch' | 'delete' | 'reset' | null>(null)
  const [jobs, setJobs] = useState('finish')
  const { projects } = useOrchHubStore()
  const pair = member.role === 'worker' && member.paired_with
    ? projects.find(p => p.id === projectId)?.roster.find(m => m.id === member.paired_with) : undefined
  const busy = isWorking || agentIsBusy(member) || (pair && agentIsBusy(pair))
  const save = useSubmission(() => setDialog(null))
  const agent = member.id
  const send = (type: OrchUserCommandType, fields: Record<string, unknown> = { agent }) =>
    save.run(() => command(projectId, type, fields))
  const { data } = useOrchCatalog(projectId, { agent, request: dialog === 'settings' ? 1 : 0 })
  const status = member.stopped_by_user ? 'stopped' : member.status
  const requestDelete = () => { setJobs('finish'); setDialog('delete') }
  const startAgent = () => send('StartAgents', { agents: [agent] })
  const [expanded, setExpanded] = useState(false)
  const summary = member.summary_phrase?.trim()
  const assignment = member.assignment_summary?.trim()
  const current = data?.models.find(m => m.id === member.model) ??
    data?.models.find(m => m.backend === member.backend && (m.model === member.model_name || m.model === member.model))
  const manage = () => setDialog('backups')
  const configured = member.backups ?? data?.backup_preview?.[member.model] ?? []
  const actions: [string, string, () => void][] = [['switch', tr('orch.agentControls.switchModelBackups', "Switch Model & Backups"), () => setDialog('switch')]]
  if (member.role === 'worker') {
    for (const tier of ['Deep', 'Fast']) {
      actions.push([tier, tr('orch.agentControls.setTierPrefix', "Set Tier · ") + tr('orch.terms.' + (tier ?? '').toLowerCase(), (tier) ?? ''), () => send('SetWorkerTier', { agent, tier: tier.toLowerCase() })])
    }
  }
  actions.push(['compact', tr('orch.agentControls.compactSession', "Compact Session"), () => send('CompactWorker')], ['reset', tr('orch.agentControls.resetSession', "Reset Session"), () => setDialog('reset')])
  if (status === 'stopped') {
    actions.push(['start', tr('orch.agentControls.startAgent', "Start Agent"), startAgent])
  }
  if (member.role !== 'manager') actions.push(['delete', tr('orch.agentControls.delete', "Delete"), requestDelete])
  const open = () => { setExpanded(false); setDialog('settings') }
  const close = () => setDialog(null)
  return (
    <>
      {trigger ? trigger(open) : (
        <ContextMenu>
          <ContextMenuTrigger asChild><div className="flex min-w-0">{children}</div></ContextMenuTrigger>
          <ContextMenuContent className="max-h-[85dvh] w-60 overflow-y-auto">
            <ContextMenuItem onSelect={open}>{tr('orch.agentControls.agentSettings', "Agent Settings")}</ContextMenuItem>
            <ContextMenuSeparator />
            {actions.map(([id, label, act]) => (
              <ContextMenuItem key={id} disabled={save.pending} onSelect={act}>{label}</ContextMenuItem>
            ))}
          </ContextMenuContent>
        </ContextMenu>
      )}
      {!dialog && save.error}
      {dialog === 'settings' && (
        <Panel wide pending={save.pending} title={tr('orch.agentControls.agentSettings', "Agent Settings")} description={member.display || agent} onClose={close}>
          <dl className="divide-y rounded-lg border px-3">
            {([
              [tr('orch.agentControls.role', "Role"), <Badge variant="compactMuted">{tr('orch.terms.' + (member.role ?? '').toLowerCase(), (member.role) ?? '')}</Badge>],
              [tr('orch.agentControls.status', 'Status'), <div className="flex flex-wrap items-center gap-2">
                <Badge variant="compactMuted">{tr('orch.terms.' + status.toLowerCase(), status)}</Badge>
                {status === 'stopped' &&
                  <Button size="xs" variant="outline" disabled={save.pending} onClick={startAgent}>
                    {tr('orch.agentControls.startAgent', 'Start Agent')}
                  </Button>}
              </div>],
              [tr('orch.agentControls.tier', 'Tier'), member.role === 'worker' &&
                <ToggleGroup type="single" variant="outline" size="sm" className="h-6" disabled={save.pending}
                  aria-label={tr('orch.agentControls.tier', 'Tier')} value={(member.tier || 'deep').toLowerCase()}
                  onValueChange={tier => {
                    if (tier) void save.run(() => command(projectId, 'SetWorkerTier', { agent, tier }), false)
                  }}>
                  <ToggleGroupItem className="h-6" value="deep">{tr('orch.terms.deep', 'Deep')}</ToggleGroupItem>
                  <ToggleGroupItem className="h-6" value="fast">{tr('orch.terms.fast', 'Fast')}</ToggleGroupItem>
                </ToggleGroup>],
              [tr('orch.agentControls.model', 'Model'), <>
                <div className="flex flex-wrap items-center gap-1">
                  <Provider entry={current} backend={member.backend} id={member.model}
                    label={cleanOrchModelName(current?.model || member.model_name || member.model, member.effort)} />
                  <OrchMemberModelPicker projectId={projectId} member={member} isWorking={!!isWorking || agentIsBusy(member)}
                    initialModels={data?.models} onOpenBackups={manage} />
                </div>
                <PendingModels member={member} models={data?.models} />
              </>],
              [tr('orch.agentControls.backups', 'Backups'), <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">{configured.length ? configured.map((id, index) =>
                  <div key={id}>{index + 1}. <OrchModelRow showProvider id={id} models={data?.models} /></div>)
                  : tr('orch.agentControls.none', 'None')}</div>
                <Button size="xs" variant="outline" onClick={manage}>{tr('orch.agentControls.manage', 'Manage')}</Button>
              </div>],
              [tr('orch.agentControls.assignment', 'Assignment'), (summary || assignment) && <>
                {summary || assignment}
                {summary && assignment && summary !== assignment && <>
                  <Button size="xs" variant="ghost" className="ml-1" aria-expanded={expanded}
                    onClick={() => setExpanded(value => !value)}>
                    {expanded ? tr('orch.agentControls.showSummary', 'Show summary') : tr('orch.agentControls.showFull', 'Show full')}
                  </Button>
                  {expanded && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{assignment}</p>}
                </>}
              </>],
              [tr('orch.agentControls.tool', "Tool"), member.active_tool],
              [tr('orch.agentControls.question', "Question"), member.pending_question && <Badge variant="compactWarning">{tr('orch.agentControls.awaitingAnswer', "Awaiting answer")}</Badge>]
            ] as [string, ReactNode][]).map(([label, value]) => value ? <div key={label} className="grid grid-cols-[30%_1fr] gap-2 py-2">
              <dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 wrap-anywhere">{value}</dd>
            </div> : null)}
          </dl>
          <AgentJobs projectId={projectId} member={member} />
          {save.error}
          {member.role !== 'manager' && <Button size="xs" variant="ghost" className="justify-self-start text-destructive"
            disabled={save.pending} onClick={requestDelete}>
            {tr('orch.agentControls.delete', 'Delete')}
          </Button>}
        </Panel>
      )}
      {dialog === 'backups' && <OrchSwitchModelDialog backupsOnly member={member} isWorking={isWorking}
        projectId={projectId} onClose={() => setDialog('settings')} />}
      {dialog === 'switch' && <OrchSwitchModelDialog member={member} isWorking={isWorking} projectId={projectId} onClose={close} />}
      {(dialog === 'delete' || dialog === 'reset') && (
        <Panel pending={save.pending} title={dialog === 'delete' ? tr('orch.agentControls.deleteAgent', "Delete agent?") : tr('orch.agentControls.resetSession', "Reset Session")} onClose={close}
          description={dialog === 'delete'
            ? tr('orch.agentControls.removeFromTheActiveTeamAnd', "Remove {{value0}}{{value1}} from the active team and discard pending messages?", { value0: agent, value1: pair ? tr('orch.agentControls.andItsCriticPrefix', ' and its critic ') + pair.id : '' })
            : tr('orch.agentControls.startAFreshSessionFor', "Start a fresh session for {{value0}}?", { value0: agent })}>
          {dialog === 'delete' && busy && (
            <div className="space-y-2">
              <p className="text-destructive">{tr('orch.agentControls.workIsStillRunningDeletingEnds', "Work is still running. Deleting ends the session. Choose what happens to background jobs.")}</p>
              <ToggleGroup type="single" aria-label={tr('orch.agentControls.openJobs', "Open jobs")} variant="outline" value={jobs}
                onValueChange={value => { if (value) setJobs(value) }}>
                <ToggleGroupItem value="finish">{tr('orch.agentControls.letJobsFinish', "Let jobs finish")}</ToggleGroupItem>
                <ToggleGroupItem value="stop">{tr('orch.agentControls.stopJobs', "Stop jobs")}</ToggleGroupItem>
              </ToggleGroup>
            </div>
          )}
          {save.error}
          <DialogFooter>
            <Button variant="outline" disabled={save.pending} onClick={close}>{tr('orch.agentControls.cancel', "Cancel")}</Button>
            <Button variant="destructive" disabled={save.pending} onClick={() =>
              dialog === 'delete' ? send('WorkerDelete', { agent, ...(busy ? { jobs } : {}) }) : send('ResetSession')
            }>{dialog === 'delete' ? tr('orch.agentControls.confirmDelete', "Confirm delete") : tr('orch.agentControls.confirmReset', "Confirm reset")}</Button>
          </DialogFooter>
        </Panel>
      )}
    </>
  )
}

type ProjectPanelProps = { projectId: string; onClose: () => void }

function AddAgent({ projectId, onClose }: ProjectPanelProps) {
  const tr = useTranslate()
  const { groupedRoster } = useOrchHubStore()
  const unpaired = groupedRoster.workerPairs.flatMap(({ worker, critic }) => worker && !critic ? [worker.id] : [])
  const [role, setRole] = useState('worker')
  const [inherit, setInherit] = useState(false)
  const template = groupedRoster.workerPairs.find(pair => pair.worker)?.worker
  const [worker, setWorker] = useState('')
  const paired = groupedRoster.workerPairs.find(pair => pair.worker?.id === worker && !pair.critic)?.worker
  const [tier, setTier] = useState('deep')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [solo, setSolo] = useState(false)
  const [backups, setBackups] = useState<string[]>()
  const [created, setCreated] = useState('')
  const { data, error, loading } = useOrchCatalog(projectId)
  const save = useSubmission(onClose)
  const defaults = data?.backup_preview?.[model]
  const order = backups ?? defaults ?? groupedRoster.workerPairs.find(pair => pair.worker)?.worker?.backups ?? []
  const failover = [...new Set(order)].filter(id => id !== model)
  async function add() {
    if (role === 'critic') return command(projectId, 'CriticAdd', { agent: worker, inherit_worker_model: inherit })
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
    <Panel pending={save.pending} title={tr('orch.agentControls.addAgent', "Add Agent")} description={tr('orch.agentControls.addAWorkerOrFixerOr', "Add a worker or fixer, or pair a critic with an existing worker.")} onClose={onClose}>
      <ToggleGroup type="single" aria-label={tr('orch.agentControls.role', "Role")} variant="outline" value={role} disabled={!!created}
        onValueChange={value => { if (value) { setRole(value); setInherit(false) } }}>
        {['worker', 'critic', 'fixer'].map(id => <ToggleGroupItem key={id} value={id}>{tr('orch.terms.' + id, id.charAt(0).toUpperCase() + id.slice(1))}</ToggleGroupItem>)}
      </ToggleGroup>
      {role === 'critic' ? (
        <>{unpaired.length ? <ToggleGroup type="single" aria-label={tr('orch.agentControls.unpairedWorker', "Unpaired worker")} variant="outline" className="flex-wrap"
          value={worker} onValueChange={id => { setWorker(id); setInherit(false) }}>
          {unpaired.map(id => <ToggleGroupItem key={id} value={id}>{id}</ToggleGroupItem>)}
        </ToggleGroup> : <p>{tr('orch.agentControls.noUnpairedWorkers', "No unpaired workers")}</p>}
        <label className="flex flex-wrap items-center gap-2 rounded-md border p-3">
          <Checkbox checked={inherit} disabled={!paired} onCheckedChange={value => setInherit(value === true)} />
          {tr('orch.agentControls.inheritPairedWorkerModel', "Inherit paired worker model")}
          {paired && <MemberModel member={paired} models={data?.models} />}
        </label>
        {inherit && paired?.backups?.map((id, i) => <div key={id}>{i+1}. <OrchModelRow id={id} models={data?.models} /></div>)}
        </>
      ) : (
        <>
          <ToggleGroup type="single" aria-label={tr('orch.agentControls.tier', "Tier")} variant="outline" value={tier} disabled={!!created}
            onValueChange={value => { if (value) setTier(value) }}>
            <ToggleGroupItem value="deep">{tr('orch.terms.deep','Deep')}</ToggleGroupItem><ToggleGroupItem value="fast">{tr('orch.terms.fast','Fast')}</ToggleGroupItem>
          </ToggleGroup>
          {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
          {!created && <ModelFields loading={loading} useDefault template={template ?? undefined} models={data?.models ?? []} model={model} effort={effort}
            onPick={(id, next) => { setModel(id); setEffort(next); setBackups(undefined) }} onEffort={setEffort} />}
          {model && <BackupList models={data?.models ?? []} model={model}
            backups={failover} onChange={setBackups} />}
          {role === 'worker' && <label className="flex items-center gap-2">
            <Checkbox checked={solo} disabled={!!created} onCheckedChange={value => setSolo(value === true)} />
            {tr('orch.agentControls.addWithoutACritic', "Add without a critic")}
          </label>}
        </>
      )}
      {save.error}
      <DialogFooter><Button disabled={save.pending || (role === 'critic' && !unpaired.includes(worker))}
        onClick={() => save.run(add)}>{created ? tr('orch.agentControls.saveBackupsForPrefix', "Save backups for ") + created : tr('orch.agentControls.addAgent', "Add Agent")}</Button></DialogFooter>
    </Panel>
  )
}

export function OrchTeamActions({ projectId }: { projectId: string }) {
  const tr = useTranslate()
  const [adding, setAdding] = useState(false)
  const style = 'min-w-0 gap-1 rounded-md px-1.5 text-xs text-worktree-sidebar-foreground/80 hover:bg-worktree-sidebar-foreground/8'
  return (
    <div className="grid grid-cols-2 gap-1">
      <Button className={style} size="sm" variant="outline" onClick={() => setAdding(true)}><Plus />{tr('orch.agentControls.addAgent', "Add Agent")}</Button>
      <Button className={style} size="sm" variant="outline" onClick={() =>
        window.dispatchEvent(new CustomEvent('orch:open-team-status', { detail: { projectId } }))
      }><Users />{tr('orch.agentControls.teamStatus', "Team Status")}</Button>
      {adding && <AddAgent projectId={projectId} onClose={() => setAdding(false)} />}
    </div>
  )
}

function NamingPicker({ projectId, current, initialModels, onSave, onClose }: ProjectPanelProps & {
  current: Naming; initialModels?: OrchModelEntry[]; onSave: (value: Naming) => void
}) {
  const tr = useTranslate()
  const { data, error, loading } = useOrchCatalog(projectId, { includeDiscovered: true, initialModels })
  const [selected, setSelected] = useState<string>()
  const [chosenEffort, setEffort] = useState<string>()
  const save = useSubmission(onClose)
  const models = (data?.models ?? initialModels ?? []).filter(m => m.available !== false && m.model)
  const initial = models.find((m) => m.backend === current.backend && m.model === current.model)
  const model = selected ?? initial?.id ?? models[0]?.id ?? ''
  const entry = models.find(m => m.id === model)
  const effort = chosenEffort ?? (initial ? current.effort : entry?.default_effort ?? '')
  return (
    <Panel pending={save.pending} title={tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model")} description={tr('orch.agentControls.usedToNameAssignmentsAndTasks', "Used to name assignments and tasks in this project.")} onClose={onClose}>
      {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
      <ModelFields loading={loading} selectPane models={models} model={model} effort={effort}
        onPick={(id, next) => { setSelected(id); setEffort(next) }} onEffort={setEffort} />
      {save.error}
      <DialogFooter><Button disabled={save.pending || !entry} onClick={() => entry && save.run(async () => {
        const naming_model = { backend: entry.backend, model: entry.model, effort }
        const saved = await orchFetchJson<{ naming_model: Naming }>('hub/accounts', {
          project: projectId, body: { action: 'set_naming_model', naming_model }
        })
        onSave(saved.naming_model ?? naming_model)
      })}>{tr('orch.agentControls.saveNamingModel', "Save naming model")}</Button></DialogFooter>
    </Panel>
  )
}

export function OrchNamingCard(props: { projectId: string; settings?: boolean; initialModels?: OrchModelEntry[] }) {
  return <NamingCard key={props.projectId} {...props} />
}

function NamingCard({projectId, settings, initialModels}: {projectId: string; settings?: boolean; initialModels?: OrchModelEntry[]}) {
  const tr = useTranslate()
  const [reload, retry] = useState(0)
  const [current, setCurrent] = useState<Naming>()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void orchFetchJson<{ naming_model?: Naming }>('hub/accounts', { project: projectId, signal: controller.signal })
      .then((result) => !controller.signal.aborted && setCurrent(result.naming_model ?? { backend: 'qwen', model: 'qwen3.8-flash', effort: '' }))
      .catch((err) => { if (!controller.signal.aborted) setError(failure(err)) })
    function update(event: Event) {
      const detail = (event as CustomEvent<{projectId: string; value: Naming}>).detail
      if (detail.projectId !== projectId) return
      controller.abort()
      setCurrent(detail.value)
      setError('')
    }
    window.addEventListener('orch:naming', update)
    return () => { controller.abort(); window.removeEventListener('orch:naming', update) }
  }, [projectId, reload])
  return (
    <>
      {settings ? <div className="flex flex-wrap items-center gap-3 rounded-lg border p-4">
        <div className="flex-1 text-sm">{tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model")} <small>{projectId}</small>
          <div>{current ? <OrchModelRow {...current} id={current.model} /> : error || tr('orch.agentControls.loading', "Loading…")}</div>
        </div>
        <Button variant="outline" disabled={!current} onClick={() => { retry(x => x + 1); setOpen(true) }}>{tr('orch.agentControls.change', "Change")}</Button>
      </div> : <button type="button" disabled={!current} onClick={() => { retry(x => x + 1); setOpen(true) }}
        aria-label={tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model") + (current ? ' ' + cleanOrchModelName(current.model, current.effort) : '')}
        className="flex min-w-0 flex-col rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent">
        <span className="font-medium">{tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model")}</span>
        {current ? <OrchModelRow {...current} id={current.model} /> : error || tr('orch.agentControls.loading', "Loading…")}
      </button>}
      {error && <Button variant="outline" onClick={() => { setError(''); retry(x => x+1) }}>{tr('orch.agentControls.retry', "Retry")}</Button>}
      {open && current && <NamingPicker current={current} initialModels={initialModels} projectId={projectId} onSave={value =>
        window.dispatchEvent(new CustomEvent('orch:naming', {detail: {projectId, value}}))} onClose={() => setOpen(false)} />}
    </>
  )
}
