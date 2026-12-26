import type { TuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent'

export type OrchRosterGroup = 'manager' | 'workers' | 'support'

export type OrchRosterMember = {
  id: string
  display: string
  role: string
  group: OrchRosterGroup
  order_key: [number, number, string]
  tier: string
  status: string
  model: string
  backend: string
  effort: string
  paired_with: string
  unread: number
  lifecycle?: string
  active_tool?: string
  job_id?: string
  waiting_for_job?: boolean
  open_job_ids?: string[]
  backups?: string[]
  queued_model?: string
  stopped_by_user?: boolean
  summary_phrase?: string
  context_usage_pct?: number
  pending_question?: boolean
}

export type OrchWorkerPairGroup = {
  worker: OrchRosterMember | null
  critic: OrchRosterMember | null
}

export type OrchGroupedRoster = {
  manager: OrchRosterMember[]
  workerPairs: OrchWorkerPairGroup[]
  support: OrchRosterMember[]
  ordered: OrchRosterMember[]
}

function numericSuffix(id: string): number {
  const match = /-(\d+)$/.exec(id)
  if (!match) return 0
  return Number.parseInt(match[1]!, 10) || 0
}

export function expectedCriticIdForWorker(workerId: string): string {
  if (workerId === 'worker') return 'critic'
  const match = /^worker-(\d+)$/.exec(workerId)
  if (match) return `critic-${match[1]}`
  return `critic-${workerId}`
}

export function expectedWorkerIdForCritic(criticId: string): string {
  if (criticId === 'critic') return 'worker'
  const namedMatch = /^critic-(worker(?:-\d+)?)$/.exec(criticId)
  if (namedMatch) return namedMatch[1]!
  const match = /^critic-(\d+)$/.exec(criticId)
  if (match) return `worker-${match[1]}`
  return ''
}

function supportRoleRank(role: string): number {
  switch (role) {
    case 'monitor':
      return 0
    case 'fixer':
      return 1
    case 'auditor':
      return 2
    default:
      return 3
  }
}

/**
 * Deterministic Team Roster Ordering Rule (Spec §2.B.1 & Wire Contract §2):
 * 1. `group = "manager"`: `role === "manager"`
 * 2. `group = "workers"`: `role === "worker"` sorted numerically (`worker`, `worker-1`, `worker-2`, ...),
 *    each immediately followed by its paired `role === "critic"`, followed by any unpaired open `critic`.
 * 3. `group = "support"`: `monitor`, then `fixer`, then `auditor` (sorted by numeric suffix).
 * Closed/deleted agents (`lifecycle && lifecycle !== "open"`) are excluded.
 */
export function groupAndSortOrchRoster(members: readonly OrchRosterMember[]): OrchGroupedRoster {
  const open = members.filter((m) => !m.lifecycle || m.lifecycle === 'open')

  const managers = open
    .filter((m) => m.role === 'manager')
    .sort((a, b) => numericSuffix(a.id) - numericSuffix(b.id) || a.id.localeCompare(b.id))
    .map((m, idx) => ({
      ...m,
      group: 'manager' as const,
      order_key: [0, idx, m.id] as [number, number, string]
    }))

  const workers = open
    .filter((m) => m.role === 'worker')
    .sort((a, b) => numericSuffix(a.id) - numericSuffix(b.id) || a.id.localeCompare(b.id))

  const critics = open
    .filter((m) => m.role === 'critic')
    .sort((a, b) => numericSuffix(a.id) - numericSuffix(b.id) || a.id.localeCompare(b.id))

  const claimedCriticIds = new Set<string>()
  const workerPairs: OrchWorkerPairGroup[] = []
  const orderedWorkersGroup: OrchRosterMember[] = []

  workers.forEach((worker, idx) => {
    const expectedCritic = expectedCriticIdForWorker(worker.id)
    const namedCritic = `critic-${worker.id}`
    const pairedCritic =
      critics.find(
        (c) =>
          !claimedCriticIds.has(c.id) &&
          (c.paired_with === worker.id ||
            worker.paired_with === c.id ||
            c.id === namedCritic ||
            c.id === expectedCritic ||
            (worker.id === 'worker-1' && c.id === 'critic' && !workers.some((w) => w.id === 'worker')))
      ) ?? null

    const normWorker: OrchRosterMember = {
      ...worker,
      group: 'workers',
      paired_with: pairedCritic?.id ?? worker.paired_with ?? '',
      order_key: [1, idx * 2, worker.id]
    }
    orderedWorkersGroup.push(normWorker)

    let normCritic: OrchRosterMember | null = null
    if (pairedCritic) {
      claimedCriticIds.add(pairedCritic.id)
      normCritic = {
        ...pairedCritic,
        group: 'workers',
        paired_with: worker.id,
        order_key: [1, idx * 2 + 1, pairedCritic.id]
      }
      orderedWorkersGroup.push(normCritic)
    }
    workerPairs.push({ worker: normWorker, critic: normCritic })
  })

  for (const critic of critics) {
    if (claimedCriticIds.has(critic.id)) continue
    const orderIdx = orderedWorkersGroup.length
    const normCritic: OrchRosterMember = {
      ...critic,
      group: 'workers',
      order_key: [1, orderIdx, critic.id]
    }
    orderedWorkersGroup.push(normCritic)
    workerPairs.push({ worker: null, critic: normCritic })
  }

  const support = open
    .filter((m) => m.role !== 'manager' && m.role !== 'worker' && m.role !== 'critic')
    .sort((a, b) => {
      const rankDiff = supportRoleRank(a.role) - supportRoleRank(b.role)
      if (rankDiff !== 0) return rankDiff
      return numericSuffix(a.id) - numericSuffix(b.id) || a.id.localeCompare(b.id)
    })
    .map((m, idx) => ({
      ...m,
      group: 'support' as const,
      order_key: [2, idx, m.id] as [number, number, string]
    }))

  return {
    manager: managers,
    workerPairs,
    support,
    ordered: [...managers, ...orderedWorkersGroup, ...support]
  }
}

function choiceId(choice: unknown): string {
  if (typeof choice === 'string') return choice
  const entry = choice as Record<string, unknown> | undefined
  return String(entry?.model_id || entry?.id || entry?.model || '')
}

// A live status diff supplies the first job id (or an explicit empty string on completion).
export function openJobIds(member: OrchRosterMember): string[] {
  const ids = member.open_job_ids ?? []
  if (member.job_id === undefined) return ids
  if (!member.job_id) return []
  return ids.includes(member.job_id) ? ids.slice(ids.indexOf(member.job_id)) : [member.job_id]
}

export function waitingForJob(member: OrchRosterMember): boolean {
  return ['waiting_job', 'waiting_for_job'].includes(member.status) ||
    (member.job_id === undefined && !!member.waiting_for_job) || openJobIds(member).length > 0
}

export function agentIsBusy(member: OrchRosterMember): boolean {
  return waitingForJob(member) || ['writing', 'running', 'working', 'busy', 'switching'].includes(member.status)
}

export function buildRosterFromStateSnapshot(snapshot: Record<string, unknown>): OrchRosterMember[] {
  const agentsMap = (snapshot.agents ?? {}) as Record<string, Record<string, unknown>>
  const gatesMap = (snapshot.gates ?? {}) as Record<string, Record<string, unknown>>
  const openQuestionAgents = new Set<string>()
  for (const gate of Object.values(gatesMap)) {
    if (gate && gate.kind === 'question' && !gate.closed && !gate.resolution && gate.answerer !== 'manager' && typeof gate.agent === 'string') {
      openQuestionAgents.add(gate.agent)
    }
  }
  const jobs = new Map<string, string[]>()
  const jobMap = (snapshot.open_jobs ?? snapshot.jobs ?? {}) as Record<string, Record<string, unknown>>
  for (const [key, job] of Object.entries(jobMap)) {
    if (!job || job.ended || job.stopped_by_user ||
      ['ended', 'lost', 'done', 'failed', 'stopped'].includes(String(job.state || job.status))) continue
    const owner = String(job.agent || job.owner || '')
    const ids = jobs.get(owner) ?? []
    ids.push(String(job.id || job.job_id || key))
    jobs.set(owner, ids)
  }
  const turns = snapshot.turns as Record<string, { reply?: { split_summary?: { phrase?: string } } }>
  const rawMembers: OrchRosterMember[] = []
  for (const [id, raw] of Object.entries(agentsMap)) {
    if (!raw || typeof raw !== 'object') continue
    const lifecycle = typeof raw.lifecycle === 'string' ? raw.lifecycle : 'open'
    if (lifecycle !== 'open') continue
    const role = typeof raw.role === 'string' ? raw.role.toLowerCase() : 'worker'
    const choice = (raw.choice ?? {}) as Record<string, unknown>
    const backend =
      (typeof choice.backend === 'string' && choice.backend) ||
      (typeof raw.backend === 'string' && raw.backend) ||
      'claude'
    const model =
      choiceId(choice) ||
      (typeof raw.model === 'string' && raw.model) ||
      backend
    const effort =
      (typeof choice.effort === 'string' && choice.effort) ||
      (typeof raw.effort === 'string' && raw.effort) ||
      ''
    const summary = (raw.summary ?? turns?.[id]?.reply?.split_summary ?? {}) as Record<string, unknown>
    const agentJobs = raw.open_job_ids ?? raw.jobs
    const ids = [...new Set([...(jobs.get(id) ?? []),
      ...(Array.isArray(agentJobs) ? agentJobs.filter((j): j is string => typeof j === 'string' && !!j) : [])
    ])]
    const backups = Array.isArray(raw.backups) ? raw.backups : Array.isArray(raw.choices) ? raw.choices.slice(1) : undefined
    const status = String(raw.status || 'idle')
    const group: OrchRosterGroup =
      role === 'manager' ? 'manager' : role === 'worker' || role === 'critic' ? 'workers' : 'support'
    rawMembers.push({
      id,
      display: typeof raw.display === 'string' && raw.display ? raw.display : id,
      role,
      group,
      order_key: [0, 0, id],
      tier: typeof raw.tier === 'string' && raw.tier ? raw.tier.toLowerCase() : role === 'manager' ? 'deep' : 'fast',
      status,
      waiting_for_job: ids.length > 0 || raw.waiting_for_job === true || ['waiting_job', 'waiting_for_job'].includes(status),
      open_job_ids: ids,
      stopped_by_user: raw.stopped_by_user === true,
      backups: backups?.map(choiceId).filter(Boolean),
      queued_model: choiceId(raw.queued_model || (raw.switch as { target?: unknown })?.target),
      model,
      backend,
      effort,
      paired_with:
        typeof raw.paired_with === 'string'
          ? raw.paired_with
          : role === 'critic'
            ? expectedWorkerIdForCritic(id)
            : '',
      unread: typeof raw.unread === 'number' ? raw.unread : 0,
      lifecycle,
      active_tool: typeof raw.active_tool === 'string' ? raw.active_tool : Array.isArray(raw.tools) ? raw.tools.at(-1) : undefined,
      job_id: typeof raw.job_id === 'string' ? raw.job_id : undefined,
      summary_phrase: typeof raw.summary_phrase === 'string' ? raw.summary_phrase : typeof summary.phrase === 'string' ? summary.phrase : undefined,
      context_usage_pct: typeof raw.context_usage_pct === 'number' ? raw.context_usage_pct : undefined,
      pending_question: raw.pending_question === true || openQuestionAgents.has(id)
    })
  }
  return groupAndSortOrchRoster(rawMembers).ordered
}

export function mapOrchBackendToOrcaAgent(backend: string | undefined): TuiAgent {
  const clean = (backend ?? '').toLowerCase().trim()
  if (clean.includes('codex')) return 'codex'
  if (clean.includes('opencode')) return 'opencode'
  if (clean.includes('agy') || clean.includes('antigravity') || clean.includes('gemini')) {
    return 'antigravity'
  }
  if (clean.includes('qwen')) return 'qwen-code'
  if (clean.includes('qoder')) return 'qoder'
  return 'claude'
}

export function mapOrcaAgentToOrchBackend(agent: string | undefined): string {
  const clean = (agent ?? '').toLowerCase().trim()
  if (clean === 'antigravity' || clean === 'agy') return 'agy'
  if (clean === 'codex') return 'codex'
  if (clean === 'opencode' || clean === 'opencode2') return 'opencode'
  if (clean === 'qwen-code' || clean === 'qwen') return 'qwen'
  if (clean === 'qoder' || clean === 'qoder-cn') return 'qoder'
  return 'claude'
}

export function orchSessionId(projectId: string, agentId: string): string {
  return `orch:${projectId}:${agentId}`
}

export function parseOrchSessionId(
  sessionId: string,
  fallbackProjectId: string
): { projectId: string; agentId: string } {
  if (sessionId.startsWith('orch:')) {
    const rest = sessionId.slice('orch:'.length)
    const sep = rest.indexOf(':')
    if (sep > 0) {
      return {
        projectId: rest.slice(0, sep),
        agentId: rest.slice(sep + 1)
      }
    }
  }
  return {
    projectId: fallbackProjectId,
    agentId: sessionId || 'manager'
  }
}

export function formatOrchAgentTabTitle(member: Pick<OrchRosterMember, 'id' | 'display' | 'role' | 'tier'>): string {
  if (member.role === 'manager') return 'Manager'
  if (member.role === 'worker') {
    const tierLabel = member.tier?.toLowerCase() === 'deep' ? 'Deep' : 'Fast'
    return `${member.display || member.id} (${tierLabel})`
  }
  if (member.role === 'critic') {
    return member.display || member.id
  }
  const base = member.display || member.id
  return base.charAt(0).toUpperCase() + base.slice(1)
}
