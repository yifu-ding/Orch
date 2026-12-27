import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { cleanOrchModelName, resolveOrchAgentLifecycleBadge } from '../../orch-bridge/orch-roster'
import { createContext, useContext, useEffect, useState } from 'react'
import { ArrowLeft, Award, Columns2, FileText, GitBranch, Minus, type LucideIcon } from 'lucide-react'
import { Button as OrcaButton } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/class-names'
import { refreshOrchProjectState, useOrchHubStore } from '../../orch-bridge/orch-hub-store'
import { sendOrchCommand } from '../../orch-bridge/orch-url'
import { fetchOrchModels, type OrchModelEntry } from '../../orch-bridge/orch-skills-accounts-api'

export type OrchMirrorTabProps = {
  projectId?: string
  initialWorkerId?: string
  initialAssignmentId?: string
  onOpenFile?: (relPath: string) => void
  onOpenAgentChat?: (agentId: string) => void
  onOpenAssignmentBoard?: () => void
}

type Model = OrchModelEntry & { effort?: string }
type Agent = {
  id: string
  role: string
  detached?: boolean
  lifecycle?: string
  status?: string
  availability_state?: string
  switching_model?: string
  switch_reason?: string
  queued_model?: string
  model_failed?: boolean
  model_error?: string
}
type Assignment = { id: string; title: string; order: number; status: string; assignees?: string[] }
type Snapshot = {
  agents: Record<string, Agent>
  work_board?: { items?: Record<string, Assignment> }
  mirror_groups?: Record<string, MirrorGroup>
}

type MirrorCandidate = {
  worker_id:string; critic_id:string; model:string; effort:string
  branch:string; worktree:string; worktree_rel:string; base_commit:string; head_commit:string
  changed_files:string[]; diff_stat:string; worker_output:string; critic_output:string
  status:'armed'|'running'|'reviewing'|'completed'|'failed'|'selected'|'retired'|'deleted'
  started_at:number; completed_at:number; deleted_at:number
}
type MirrorGroup = {
  id:string; base_worker:string; assignment_id:string; task_ref:string
  worker_ids:string[]; critic_ids:string[]; review_enabled:boolean
  status:'armed'|'running'|'awaiting_selection'|'selected'|'cancelled'
  rounds_remaining:number; instruction:string; critic_instructions:string
  candidates:Record<string,MirrorCandidate>; winner_id:string; selection_reason:string; selected_by:string
  created_at:number; started_at:number; completed_at:number; selected_at:number
}

const UI = createContext<OrchMirrorTabProps & { projectId: string }>({ projectId: '' })

function useTask() {
  const { projectId } = useContext(UI)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function command(type: 'MirrorActivate' | 'MirrorCancel' | 'MirrorDeleteCandidate',
    fields: Record<string, unknown>, done?: () => void) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await sendOrchCommand(type, fields, projectId)
      done?.()
      await refreshOrchProjectState(projectId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, command }
}

function Button({ label, word, icon: Icon, ...props }: React.ComponentProps<typeof OrcaButton> & {
  label: string
  word?: string
  icon?: LucideIcon
}) {
  return (
    <OrcaButton {...props} title={label} aria-label={label}>
      {Icon ? <Icon aria-hidden /> : word}
    </OrcaButton>
  )
}

function Choice({ label, value, options, change }: {
  label: string
  value: string
  options: [string, string][]
  change: (value: string) => void
}) {
  // Radix reserves the empty string for clearing the control.
  return (
    <Select value={'v:' + value} onValueChange={(v) => change(v.slice(2))}>
      <SelectTrigger size="xs" density="compact" aria-label={label} className="w-full min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([id, name]) => <SelectItem key={id} value={'v:' + id}>{name}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

export function OrchMirrorTab(props: OrchMirrorTabProps): React.JSX.Element {
  const tr = useTranslate()
  const chinese = getUiLanguageTag()?.startsWith('zh')
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const pid = props.projectId ?? activeProjectId
  const snapshot = stateSnapshotsByProject[pid]
  useEffect(() => {
    if (pid && !snapshot) void refreshOrchProjectState(pid)
  }, [pid, snapshot])
  if (!pid || !snapshot) return <p className="p-4 text-muted-foreground">{tr('orch.mirror.waitingForProjectState', "Waiting for project state…")}</p>
  const snap = { agents: {}, ...snapshot } as Snapshot
  const initialAssignmentId = props.initialAssignmentId?.trim() || ''
  const groups = Object.values(snap.mirror_groups ?? {}).sort((a, b) => {
    if (initialAssignmentId) {
      const aMatch = Number(a.assignment_id === initialAssignmentId)
      const bMatch = Number(b.assignment_id === initialAssignmentId)
      if (bMatch !== aMatch) return bMatch - aMatch
    }
    return Number(activeMirror(b)) - Number(activeMirror(a)) || b.created_at - a.created_at
  })
  const eligibleWorkers = Object.values(snap.agents).filter((a) => canMirror(a, snap))
  const initialAssignment = initialAssignmentId
    ? snap.work_board?.items?.[initialAssignmentId]
    : undefined
  const matchingGroups = initialAssignmentId
    ? groups.filter((g) => g.assignment_id === initialAssignmentId)
    : []
  const showContextCard = Boolean(initialAssignmentId) || groups.length === 0
  return (
    <UI.Provider value={{ ...props, projectId: pid }}>
      <div key={JSON.stringify([pid, props.initialWorkerId, props.initialAssignmentId])}
        className="scrollbar-sleek h-full min-w-0 flex-1 space-y-3 overflow-auto bg-background p-4 text-foreground">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {props.onOpenAssignmentBoard && (
              <OrcaButton
                type="button"
                variant="ghost-muted"
                size="xs"
                onClick={props.onOpenAssignmentBoard}
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                {tr('orch.rubrics.assignmentBoard', 'Assignment Board')}
              </OrcaButton>
            )}
            <h2 className="text-sm font-semibold">{tr('orch.mirror.mirrorComparisons', "Mirror comparisons")}</h2>
          </div>
          <Mirror snap={snap} worker={props.initialWorkerId} assignment={props.initialAssignmentId}
            label={tr('orch.mirror.configureMirror', "Configure Mirror")} />
        </header>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {tr('orch.mirror.onlyYouCanActivateARound', "Only you can activate a round. The Manager selects a winner for integration. Losing branches and worktrees are preserved until you delete them. No automatic merge, cherry-pick or artifact copy.")}
        </p>
        {showContextCard && (
          <section
            data-testid="orch-mirror-context-card"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-3.5 shadow-2xs"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Columns2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="text-xs font-semibold text-foreground">
                  {initialAssignmentId
                    ? [initialAssignmentId, initialAssignment?.title].filter(Boolean).join(' · ')
                    : tr('orch.mirror.noMirrorRoundsYet', "No Mirror rounds yet")}
                </span>
                {initialAssignmentId && matchingGroups.length > 0 && (
                  <Badge variant="default">
                    {chinese
                      ? `${matchingGroups.length} 个关联镜像轮次`
                      : `${matchingGroups.length} matching ${matchingGroups.length === 1 ? 'round' : 'rounds'}`}
                  </Badge>
                )}
              </div>
              {eligibleWorkers.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {tr(
                    'orch.mirror.addOpenWorkerHint',
                    'Add an open Worker in Team Roster to run a Mirror comparison'
                  )}
                </p>
              ) : initialAssignmentId ? (
                <p className="text-xs text-muted-foreground">
                  {matchingGroups.length > 0
                    ? tr(
                        'orch.mirror.linkedRoundsHighlighted',
                        'Rounds linked to this assignment are highlighted below.'
                      )
                    : tr(
                        'orch.mirror.noRoundsForAssignmentHint',
                        'No Mirror rounds recorded for this assignment yet. Configure a new round to compare 2–4 candidate models.'
                      )}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {tr(
                    'orch.mirror.configureRoundHint',
                    'Configure a Mirror round to compare 2–4 candidate models in isolated branches.'
                  )}
                </p>
              )}
            </div>
            {eligibleWorkers.length > 0 && initialAssignmentId && (
              <Mirror
                snap={snap}
                worker={props.initialWorkerId}
                assignment={initialAssignmentId}
                word={
                  chinese
                    ? `为 ${initialAssignmentId} 配置镜像`
                    : `Configure Mirror for ${initialAssignmentId}`
                }
                label={
                  chinese
                    ? `为 ${initialAssignmentId} 配置镜像`
                    : `Configure Mirror for ${initialAssignmentId}`
                }
              />
            )}
          </section>
        )}
        {groups.map((g) => (
          <Audit
            key={g.id}
            g={g}
            snap={snap}
            highlighted={Boolean(initialAssignmentId) && g.assignment_id === initialAssignmentId}
          />
        ))}
      </div>
    </UI.Provider>
  )
}

const activeMirror = (g: MirrorGroup) =>
  g.status !== 'selected' && g.status !== 'cancelled'

function canMirror(a: Agent, snap: Snapshot) {
  return (
    a.role === 'worker' &&
    !a.detached &&
    (!a.lifecycle || a.lifecycle === 'open') &&
    !['closed', 'deleted', 'retired'].includes(a.status ?? '') &&
    !Object.values(snap.mirror_groups ?? {}).some((g) => {
      if (activeMirror(g)) return g.worker_ids.includes(a.id)
      if (g.status === 'cancelled' && a.id === g.base_worker) return false
      return ['deleted', 'retired'].includes(g.candidates[a.id]?.status)
    })
  )
}

type Setup = {
  snap: Snapshot
  worker?: string
  assignment?: string
  review?: boolean
  label: string
  word?: string
}

function Mirror(props: Setup) {
  const tr = useTranslate()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        word={props.word ?? tr('orch.mirror.mirror', "Mirror")}
        label={props.label}
        variant="outline"
        size="xs"
        onClick={() => setOpen(true)}
      />
      {open && <Configuration {...props} close={() => setOpen(false)} />}
    </>
  )
}

function candidate(m: Model) {
  return { model: m.id, effort: m.default_effort || m.effort || '' }
}

function Configuration({
  snap,
  worker,
  assignment,
  review,
  close
}: Setup & { close(): void }) {
  const tr = useTranslate()
  const { projectId } = useContext(UI)
  const { busy, error: commandError, command } = useTask()
  const workers = Object.values(snap.agents).filter((a) => canMirror(a, snap))
  const cards = Object.values(snap.work_board?.items ?? {})
    .filter((a) => a.status !== 'dropped').sort((a, b) => a.order - b.order)
  const linked = cards.find((c) => c.id === assignment)
  const [base, setBase] = useState(
    () =>
      workers.find((a) => a.id === worker)?.id ??
      workers.find((a) => linked?.assignees?.includes(a.id))?.id ??
      workers[0]?.id ??
      ''
  )
  const [link, setLink] = useState(linked?.id ?? '')
  const [paired, setPaired] = useState(review ?? false)
  const [models, setModels] = useState<Model[]>()
  const [rows, setRows] = useState<ReturnType<typeof candidate>[]>([])
  const [error, warn] = useState('')

  useEffect(() => {
    let live = true
    fetchOrchModels(projectId)
      .then(({ models }) => {
        if (!live) return
        const available = models.filter((m) => m.available !== false)
        setModels(available)
        if (available.length)
          setRows([candidate(available[0]), candidate(available[1] ?? available[0])])

      })
      .catch((e) => {
        if (live) warn(e.message)
      })
    return () => {
      live = false
    }
  }, [projectId])

  const valid = workers.some((a) => a.id === base) && (!link || cards.some((c) => c.id === link))

  function activate() {
    void command('MirrorActivate', {
      base_worker: base,
      ...(link && { assignment_id: link }),
      review_enabled: paired,
      candidates: rows.map(({ model, effort }) => ({ model, ...(effort && { effort }) }))
    }, close)
  }

  return (
    <Dialog open onOpenChange={(v) => !v && !busy && close()}>
      <DialogContent scrollable phoneSheet busy={busy}>
        <DialogHeader>
          <DialogTitle>{tr('orch.mirror.mirrorOneRound', "Mirror · One round")}</DialogTitle>
        </DialogHeader>

        <div className="scrollbar-sleek flex-1 space-y-4">
          <DialogDescription>
            {tr('orch.mirror.theNextManagerDispatchRunsIdentical', "The next Manager dispatch runs identical instructions in isolated branches. The first candidate starts a fresh session on the base Worker; its previous session is archived.")}
          </DialogDescription>

          <fieldset disabled={busy} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-xs font-medium text-foreground">
                <span>{tr('orch.mirror.baseWorker', "Base Worker")}</span>
                <Choice label={tr('orch.mirror.baseWorker', "Base Worker")} value={base} change={setBase}
                  options={workers.map((a) => [a.id, a.id])} />
              </label>

              <label className="space-y-1.5 text-xs font-medium text-foreground">
                <span>{tr('orch.mirror.linkedAssignment', "Linked assignment")}</span>
                <Choice label={tr('orch.mirror.linkedAssignment', "Linked assignment")} value={link} change={setLink}
                  options={[['', tr('orch.mirror.none', "None")], ...cards.map((c): [string, string] => [c.id, c.id + ' · ' + c.title])]} />
              </label>
            </div>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[13px] font-medium text-foreground">
              <Checkbox checked={paired} onCheckedChange={(v) => setPaired(v === true)} />
              <span>{tr('orch.mirror.pairedCriticReview', "Paired Critic review")}</span>
            </label>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {tr('orch.mirror.candidates24', "Candidates · 2–4")}
                </h2>
                <Button
                  word={tr('orch.mirror.add', "Add")}
                  label={tr('orch.mirror.addCandidate', "Add candidate")}
                  variant="outline"
                  size="xs"
                  disabled={!models?.length || rows.length >= 4}
                  onClick={() =>
                    setRows([...rows, candidate(models![rows.length % models!.length])])
                  }
                />
              </div>

              {!models && !error && (
                <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                  <LoadingSpinner className="size-3" />
                  <small>{tr('orch.mirror.loadingModels', "Loading models…")}</small>
                </div>
              )}

              {models && (
                <div className="space-y-2">
                  {rows.map((row, i) => {
                    const model = models.find((m) => m.id === row.model) ?? models[0]
                    const update = (next: typeof row) => setRows(rows.with(i, next))
                    return (
                      <div
                        key={i}
                        className="grid grid-cols-[22px_minmax(0,1fr)_minmax(72px,30%)_28px] items-center gap-2 rounded-lg border border-border bg-card p-2"
                      >
                        <span className="inline-flex size-5 items-center justify-center rounded-full bg-secondary text-2xs font-semibold tabular-nums text-foreground">
                          {i + 1}
                        </span>
                        <Choice label={tr('orch.mirror.modelPrefix', "Model ") + (i + 1)} value={row.model}
                          options={models.map((m) => [m.id, cleanOrchModelName(m.model || m.id, m.default_effort)])}
                          change={(id) => {
                            const nextModel = models.find((m) => m.id === id) ?? models[0]
                            if (nextModel) update(candidate(nextModel))
                          }} />
                        <Choice label={tr('orch.mirror.effortPrefix', "Effort ") + (i + 1)} value={row.effort}
                          options={[...new Set(['', row.effort, ...(model?.efforts ?? [])])]
                            .map((v) => [v, v ? tr('orch.terms.' + (v ?? '').toLowerCase(), (v) ?? '') : tr('orch.mirror.default', "Default")])}
                          change={(effort) => update({ ...row, effort })} />
                        <Button
                          icon={Minus}
                          label={tr('orch.mirror.removeCandidatePrefix', "Remove candidate ") + (i + 1)}
                          variant="ghost-muted"
                          size="icon-xs"
                          disabled={rows.length <= 2}
                          onClick={() => setRows(rows.filter((_, j) => j !== i))}
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </fieldset>

          {!valid && (
            <p
              role="alert"
              className="rounded-md border border-status-warning-border bg-status-warning-background px-3 py-2 text-xs text-status-warning-text"
            >
              {tr('orch.mirror.chooseAnAvailableOpenWorkerAnd', "Choose an available open Worker and a current assignment or None.")}
            </p>
          )}
          {models?.length === 0 && <p role="alert">{tr('orch.mirror.noModelsAreAvailable', 'No models are available.')}</p>}
          {(commandError || error) && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <OrchRequestFeedback detail={commandError || error} />
            </div>
          )}
        </div>

        <DialogFooter className="justify-between">
          <small className="text-xs text-muted-foreground">
            {tr('orch.mirror.theManagerSelectsTheWinnerThe', "The Manager selects the winner. The winning Worker handles integration.")}
          </small>
          <Button
            word={tr('orch.mirror.activate', "Activate")}
            label={tr('orch.mirror.activateMirror', "Activate Mirror")}
            variant="default"
            size="toolbar"
            disabled={!valid || busy || rows.length < 2 || rows.length > 4}
            onClick={activate}
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function mirrorBadgeTone(status: string): React.ComponentProps<typeof Badge>['variant'] {
  if (status === 'selected' || status === 'completed') return 'success'
  if (status === 'running' || status === 'reviewing') return 'default'
  if (status === 'awaiting_selection' || status === 'armed') return 'warning'
  if (status === 'failed') return 'destructive'
  return 'compactMuted'
}

function Evidence({ title, text }: { title: string; text: string }) {
  return (
    <div className="space-y-1 border-t border-border p-3">
      <small className="block text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </small>
      <pre className="scrollbar-sleek max-h-44 overflow-auto rounded-md border border-chat-code-border bg-chat-code-surface px-2.5 py-2 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap break-words">
        {text ? text.slice(0, 600) + (text.length > 600 ? '…' : '') : '—'}
      </pre>
    </div>
  )
}

function Candidate({
  group: g,
  c,
  agent,
  busy,
  remove
}: {
  group: MirrorGroup
  c: MirrorCandidate
  agent?: Agent
  busy: boolean
  remove(): void
}) {
  const tr = useTranslate()
  const chinese = getUiLanguageTag()?.startsWith('zh')
  const ui = useContext(UI)
  const id = c.worker_id
  const winner = id === g.winner_id
  const agentLifecycle = agent
    ? resolveOrchAgentLifecycleBadge({
        status: agent.status ?? 'idle',
        lifecycle: agent.lifecycle,
        availability_state: agent.availability_state,
        switching_model: agent.switching_model,
        switch_reason: agent.switch_reason,
        queued_model: agent.queued_model,
        model_failed: agent.model_failed,
        model_error: agent.model_error
      })
    : null
  const showAgentAlertBadge =
    agentLifecycle && (agentLifecycle.kind === 'switching' || agentLifecycle.kind === 'fail')

  return (
    <section
      className={cn('min-w-0 rounded-lg border bg-card break-words', winner ? 'border-status-success' : 'border-border')}
      data-winner={winner}
      aria-label={id + tr('orch.mirror.comparison', " comparison")}
    >
      <div className="space-y-1.5 p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <strong className="text-[13px] font-semibold text-foreground">{id}</strong>
          <Badge variant={mirrorBadgeTone(c.status)} className="gap-1">
            {c.status === 'running' || c.status === 'reviewing' ? (
              <LoadingSpinner className="size-2.5" />
            ) : null}
            {tr('orch.terms.' + (c.status ?? '').toLowerCase(), (c.status) ?? '')}
          </Badge>
          {showAgentAlertBadge ? (
            <Badge
              variant={agentLifecycle.kind === 'fail' ? 'destructive' : 'warning'}
              data-orch-status={agentLifecycle.kind}
              title={agentLifecycle.tooltip ?? (chinese ? agentLifecycle.labelZh : agentLifecycle.labelEn)}
              className="gap-1"
            >
              {agentLifecycle.kind === 'switching' ? <LoadingSpinner className="size-2.5" /> : null}
              {chinese ? agentLifecycle.labelZh : agentLifecycle.labelEn}
            </Badge>
          ) : null}
          {winner && <Badge variant="success">{tr('orch.mirror.winner', "Winner")}</Badge>}
          <div className="ml-auto flex items-center gap-1">
            {c.status !== 'deleted' && (
              <Button
                word={tr('orch.mirror.talk', "Talk")}
                label={tr('orch.mirror.openTalkForPrefix', "Open Talk for ") + id}
                variant="outline"
                size="xs"
                onClick={() => ui.onOpenAgentChat?.(id)}
              />
            )}
            {g.status === 'selected' && g.winner_id && !winner && c.status === 'retired' && (
              <Button
                word={tr('orch.mirror.delete', "Delete")}
                label={tr('orch.mirror.deleteRetiredCandidatePrefix', "Delete retired candidate ") + id}
                variant="ghost-destructive"
                size="xs"
                disabled={busy}
                onClick={remove}
              />
            )}
          </div>
        </div>
        <b className="block font-mono text-xs text-primary">
          {cleanOrchModelName(c.model, c.effort)} · {tr('orch.terms.' + (c.effort || 'default').toLowerCase(), (c.effort || 'default') ?? '')}
        </b>
        <div className="flex items-center gap-1 font-mono text-2xs text-muted-foreground">
          <GitBranch className="size-3 shrink-0" aria-hidden="true" />
          <pre className="truncate font-mono text-2xs">{c.branch}</pre>
        </div>
        {c.head_commit && (
          <small className="block font-mono text-2xs text-muted-foreground">
            {c.base_commit?.slice(0, 8)} → {c.head_commit.slice(0, 8)}
          </small>
        )}
      </div>

      <div className="space-y-1.5 border-t border-border p-3">
        <pre className="font-mono text-2xs text-muted-foreground whitespace-pre-wrap">
          {c.diff_stat || tr('orch.mirror.noDiffRecorded', "No diff recorded")}
        </pre>
        {(c.changed_files ?? []).map((file) => (
          <div className="flex items-center gap-1.5 font-mono text-xs text-foreground" key={file}>
            {c.status !== 'deleted' && c.worktree_rel && (
              <Button
                icon={FileText}
                label={tr('orch.mirror.previewPrefix', "Preview ") + file + tr('orch.mirror.inPrefix', " in ") + id}
                variant="ghost-muted"
                size="icon-xs"
                onClick={() => ui.onOpenFile?.(c.worktree_rel + '/' + file)}
              />
            )}
            <span className="truncate">{file}</span>
          </div>
        ))}
      </div>

      <Evidence title={tr('orch.mirror.workerOutput', "Worker output")} text={c.worker_output} />
      <Evidence
        title={tr('orch.mirror.criticReview', "Critic review") + (c.critic_id ? ' · ' + c.critic_id : '')}
        text={c.critic_output}
      />
    </section>
  )
}

function Audit({ g, snap, highlighted = false }: { g: MirrorGroup; snap: Snapshot; highlighted?: boolean }) {
  const tr = useTranslate()
  const { busy, error, command } = useTask()
  const [removing, setRemoving] = useState('')
  const retired = g.candidates[removing]
  return (
    <section
      id={g.id}
      aria-label={tr('orch.mirror.mirrorPrefix', "Mirror ") + g.id}
      data-assignment-match={highlighted ? 'true' : undefined}
      className={cn(
        'rounded-xl border bg-muted/25 p-3.5 shadow-2xs space-y-2.5',
        highlighted ? 'border-primary/60 ring-1 ring-primary/25' : 'border-border'
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm font-semibold text-foreground">{g.id}</strong>
        <Badge variant={mirrorBadgeTone(g.status)}>{tr('orch.terms.' + (g.status ?? '').toLowerCase(), (g.status) ?? '')}</Badge>
        <small className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {[g.assignment_id || g.task_ref, g.base_worker].filter(Boolean).join(' · ')}
        </small>
        {g.status === 'armed' && (
          <Button
            word={tr('orch.mirror.cancel', "Cancel")}
            label={tr('orch.mirror.cancelPrefix', "Cancel ") + g.id}
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={() => command('MirrorCancel', { mirror_id: g.id })}
          />
        )}
        {!activeMirror(g) && (
          <Mirror
            snap={snap}
            worker={g.winner_id || g.base_worker}
            assignment={g.assignment_id}
            review={g.review_enabled}
            label={tr('orch.mirror.configureAnotherMirrorAfterPrefix', "Configure another Mirror after ") + g.id}
          />
        )}
      </div>

      {g.status === 'awaiting_selection' && (
        <p className="rounded-md border border-status-warning-border bg-status-warning-background px-3 py-1.5 text-xs font-medium text-status-warning-text">
          {tr('orch.mirror.waitingForTheManagerToSelect', "Waiting for the Manager to select a winner.")}
        </p>
      )}

      {g.winner_id && (
        <div className="rounded-lg border border-status-success-border bg-status-success-background px-3 py-2.5 space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-foreground">
            <Award className="size-3.5 text-primary" aria-hidden="true" />
            <b className="font-semibold text-primary">{tr('orch.mirror.winnerLabel', "Winner ·")} {g.winner_id}</b>
            <span className="text-muted-foreground">
              {tr('orch.mirror.selectedBy', "· Selected by")} {g.selected_by && g.selected_by.toLowerCase() !== 'manager' ? g.selected_by : tr('orch.mirror.manager', "Manager")}
            </span>
          </div>
          {g.selection_reason && (
            <p className="text-xs leading-relaxed text-foreground whitespace-pre-wrap">
              {g.selection_reason}
            </p>
          )}
          <small className="block text-2xs text-muted-foreground">
            {tr('orch.mirror.theWinningWorkerHandlesIntegrationNo', "The winning Worker handles integration. No automatic merge or artifact copy.")}
          </small>
        </div>
      )}

      {g.instruction && (
        <div className="space-y-1 text-xs text-muted-foreground">{tr('orch.mirror.roundInstructions', "Round instructions")}
          <div className="space-y-1.5">
            <pre className="scrollbar-sleek max-h-36 overflow-auto rounded-md border border-chat-code-border bg-chat-code-surface px-2.5 py-2 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap">
              {g.instruction}
            </pre>
            {g.critic_instructions && (
              <pre className="scrollbar-sleek max-h-28 overflow-auto rounded-md border border-chat-code-border bg-chat-code-surface px-2.5 py-2 font-mono text-xs text-chat-code-foreground whitespace-pre-wrap">
                {tr('orch.mirror.critic', "Critic ·")} {g.critic_instructions}
              </pre>
            )}
          </div>
        </div>
      )}

      {error && <div role="alert" className="text-xs text-destructive"><OrchRequestFeedback detail={error} /></div>}
      {retired?.status === 'retired' && removing !== g.winner_id && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving('') }}>
        <DialogContent phoneSheet scrollable busy={busy} className="gap-3.5 p-5 sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold">{tr('orch.mirror.deleteRetiredCandidate', "Delete retired candidate?")}</DialogTitle>
            <DialogDescription className="text-xs wrap-anywhere">
              {tr('orch.mirror.removeTheWorkerPairedCriticBranch', "Remove the worker, paired critic, branch and worktree. The comparison record will remain.")}
              <br />{[removing, retired.critic_id, retired.branch, retired.worktree_rel || retired.worktree].filter(Boolean).join(' · ')}
            </DialogDescription>
          </DialogHeader>
          {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
          <DialogFooter>
            <OrcaButton autoFocus size="toolbar" variant="outline" disabled={busy} onClick={() => setRemoving('')}>{tr('orch.mirror.cancel', "Cancel")}</OrcaButton>
            <OrcaButton size="toolbar" variant="destructive" disabled={busy} onClick={() =>
              command('MirrorDeleteCandidate', {mirror_id: g.id, worker_id: removing}, () => setRemoving(''))}>{tr('orch.mirror.delete', "Delete")}</OrcaButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      <div className="scrollbar-sleek grid auto-cols-[minmax(17rem,1fr)] grid-flow-col gap-2 overflow-x-auto pb-1">
        {g.worker_ids.map((id) => {
          const c = g.candidates[id]
          return (
            c && (
              <Candidate
                key={id}
                c={c}
                group={g}
                agent={snap.agents[id]}
                busy={busy}
                remove={() => setRemoving(id)}
              />
            )
          )
        })}
      </div>
    </section>
  )
}
