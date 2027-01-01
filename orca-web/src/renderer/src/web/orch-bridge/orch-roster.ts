import type { TuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent'

export type OrchRosterGroup = 'advisor' | 'manager' | 'workers' | 'support'

export type OrchRosterJob = {
  id: string
  agent: string
  label: string
  command: string
  state: string
  started: number
  ended: number
  elapsed_sec: number
  exit_code: number | null
}

const IMPLICIT_EFFORT_SUFFIX_RE = /(?:[-]|(?:\s*[·|:]\s*|\s+))(minimal|low|medium|high|xhigh)$/i
const TRAILING_EFFORT_HYPHEN_RE = /-(minimal|low|medium|high|xhigh)$/i
const STRIPPABLE_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh'])
const BARE_VENDOR_TOKEN_RE = /^(?:qwen\d*|glm|mini)$/i

export function resolveOrchEffectiveEffort(
  model?: string | null,
  effort?: string | null,
  fallbackModel?: string | null,
  _backend?: string | null
): string {
  const explicit = (effort ?? '').trim()
  if (explicit) return explicit.toLowerCase()
  for (const candidate of [model, fallbackModel]) {
    const trimmed = (candidate ?? '').trim()
    if (!trimmed) continue
    const match = IMPLICIT_EFFORT_SUFFIX_RE.exec(trimmed)
    if (match?.[1]) {
      return match[1].toLowerCase()
    }
  }
  return ''
}

const CLEAN_ROLE_DISPLAY: Record<string, string> = {
  advisor: 'Advisor',
  manager: 'Manager',
  monitor: 'Monitor',
  fixer: 'Fixer',
  auditor: 'Auditor'
}

export function normalizeOrchDisplayName(
  rawDisplay: string | undefined,
  id: string,
  role?: string
): string {
  const candidate = (rawDisplay || '').trim() || (id || '').trim()
  const stripped = candidate.replace(/^the\s+/i, '').trim()
  const base = stripped || candidate
  const lowerBase = base.toLowerCase()
  const lowerRole = (role || '').trim().toLowerCase()
  if (CLEAN_ROLE_DISPLAY[lowerBase]) {
    return CLEAN_ROLE_DISPLAY[lowerBase]!
  }
  if (lowerRole && CLEAN_ROLE_DISPLAY[lowerRole] && lowerBase === lowerRole) {
    return CLEAN_ROLE_DISPLAY[lowerRole]!
  }
  if (
    stripped !== candidate &&
    /^[a-z]/.test(base) &&
    /^(advisor|manager|monitor|fixer|auditor)\b/i.test(base)
  ) {
    return base.charAt(0).toUpperCase() + base.slice(1)
  }
  return base
}

export function cleanOrchModelName(model: string, effort?: string): string {
  const name = model.trim().split('/').pop()!
    .replace(/^ccs-claude-[\w-]+--/, '')
    .replace(/^(?:claude|codex|opencode|agy|qwen|qoder)\.[a-z][\w-]*\.(?=[a-z])/i, '')
    .replace(/^(?:(?:claude|codex|opencode|agy|qwen|qoder|openai|anthropic|google)[.:])+/i, '')
    .replace(/(?:\s*[·|:]\s*|\s+)(?:minimal|low|medium|high|xhigh)$/i, '')
  const cleanEffort = (effort ?? '').trim().toLowerCase()
  if (cleanEffort && STRIPPABLE_EFFORTS.has(cleanEffort)) {
    const match = TRAILING_EFFORT_HYPHEN_RE.exec(name)
    if (match) {
      const stripped = name.slice(0, -match[0].length)
      if (stripped && !BARE_VENDOR_TOKEN_RE.test(stripped)) {
        return stripped
      }
    }
  }
  return name
}

/**
 * Strip inline Markdown syntax for single-line sidebar / modal previews without mutating raw chat/log text.
 * Preserves internal multiplication (`2 * 3`), `C#`, issue numbers (`#42`), snake_case (`foo_bar`), and Unicode.
 */
export function stripOrchMarkdown(raw: string): string {
  if (!raw) return ''
  let text = raw
    // Images & links -> keep label/alt text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Inline code spans -> keep code text
    .replace(/`+([^`]+)`+/g, '$1')
    // Stray unmatched backticks
    .replace(/`/g, '')
    // Leading heading, blockquote, or bullet/ordered list markers (per line)
    .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/g, '$1')
    // Paired bold / strikethrough / italic
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1')
    .replace(/(^|[\s([{"'“‘（【])__([^_\n]+?)__(?=$|[\s.,;:!?)\]}"'”’）】])/g, '$1$2')
    .replace(/(^|[\s([{"'“‘（【])\*([^*\s][^*\n]*?)\*(?=$|[\s.,;:!?)\]}"'”’）】])/g, '$1$2')
    .replace(/(^|[\s([{"'“‘（【])_([^_\s][^_\n]*?)_(?=$|[\s.,;:!?)\]}"'”’）】])/g, '$1$2')
    // Unmatched leading emphasis left by clipped summaries (e.g. `*总判定：PASS` or `**结论`)
    .replace(/(^|[\s([{"'“‘（【])\*{1,3}(?=[^\s*])/g, '$1')
    // Unmatched trailing emphasis at end of clipped summary
    .replace(/(?<=[^\s*])\*{1,3}(?=$|[\s.,;:!?)\]}"'”’）】])/g, '')
  text = text.replace(/\s+/g, ' ').trim()
  return text
}

export function showsOrchUnread(role: string): boolean {
  const clean = (role || '').trim().toLowerCase()
  return clean === 'manager' || clean === 'fixer' || clean === 'advisor'
}

export type OrchRosterMember = {
  id: string
  display: string
  alias?: string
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
  jobs?: OrchRosterJob[]
  assignment_summary?: string
  last_report?: string
  model_name?: string
  backups?: string[]
  queued_model?: string
  on_backup?: boolean
  switching_model?: string
  switch_reason?: string
  model_failed?: boolean
  model_error?: string
  availability_state?: 'ok' | 'switching' | 'fail' | string
  stopped_by_user?: boolean
  denied_tools?: string[]
  summary_phrase?: string
  context_usage_pct?: number
  pending_question?: boolean
  check_minutes?: number
  check_prompt?: string
  waiting?: number
  batch_until?: number
}

export type OrchAgentLifecycleBadgeKind =
  | 'switching'
  | 'fail'
  | 'permission_denied'
  | 'needs_you'
  | 'waiting_job'
  | 'working'
  | 'batching'
  | 'paused'
  | 'closed'
  | 'stopped'
  | 'idle'

export type OrchAgentLifecycleBadge = {
  kind: OrchAgentLifecycleBadgeKind
  labelEn: string
  labelZh: string
  tone: 'switching' | 'fail' | 'warning' | 'working' | 'muted'
  tooltip?: string
  openJobCount?: number
  batchUntil?: number
  spinning?: boolean
}

export function resolveOrchAgentLifecycleBadge(
  member: Pick<
    OrchRosterMember,
    | 'status'
    | 'lifecycle'
    | 'availability_state'
    | 'switching_model'
    | 'switch_reason'
    | 'queued_model'
    | 'model_failed'
    | 'model_error'
    | 'stopped_by_user'
    | 'denied_tools'
    | 'pending_question'
    | 'waiting_for_job'
    | 'open_job_ids'
    | 'jobs'
    | 'job_id'
    | 'batch_until'
    | 'waiting'
  >,
  nowSec = Date.now() / 1000
): OrchAgentLifecycleBadge {
  const status = (member.status || 'idle').trim().toLowerCase()
  const lifecycle = (member.lifecycle || '').trim().toLowerCase()
  const avail = (member.availability_state || '').trim().toLowerCase()
  const switchingTarget = (member.switching_model || member.queued_model || '').trim()

  if (avail === 'switching' || Boolean(switchingTarget) || status === 'switching') {
    const cleanTarget = switchingTarget ? cleanOrchModelName(switchingTarget) : ''
    const tooltip = cleanTarget
      ? member.switch_reason === 'backup'
        ? `Switching to backup · ${cleanTarget}`
        : `Switching · ${cleanTarget}`
      : undefined
    return {
      kind: 'switching',
      labelEn: 'Switching',
      labelZh: '切换中',
      tone: 'switching',
      spinning: true,
      ...(tooltip ? { tooltip } : {})
    }
  }

  if (
    avail === 'fail' ||
    member.model_failed === true ||
    status === 'error' ||
    status === 'failed' ||
    status === 'crashed' ||
    status === 'dead'
  ) {
    const tooltip = (member.model_error || '').trim() || undefined
    return {
      kind: 'fail',
      labelEn: 'Fail',
      labelZh: '失败',
      tone: 'fail',
      ...(tooltip ? { tooltip } : {})
    }
  }

  if (Array.isArray(member.denied_tools) && member.denied_tools.length > 0) {
    const tools = member.denied_tools.join(', ')
    return {
      kind: 'permission_denied',
      labelEn: 'Perm denied',
      labelZh: '权限被拒',
      tone: 'fail',
      tooltip: `Permission denied: ${tools}`
    }
  }

  const openJobs = openJobIds(member as OrchRosterMember)
  if (waitingForJob(member as OrchRosterMember) || openJobs.length > 0) {
    return {
      kind: 'waiting_job',
      labelEn:
        openJobs.length > 0
          ? `Waiting · ${openJobs.length} ${openJobs.length === 1 ? 'job' : 'jobs'}`
          : 'Waiting · Job',
      labelZh: openJobs.length > 0 ? `等待 · ${openJobs.length} 个任务` : '等待任务',
      tone: 'warning',
      openJobCount: openJobs.length
    }
  }

  if (member.pending_question === true || status === 'needs_you') {
    return {
      kind: 'needs_you',
      labelEn: 'Needs you',
      labelZh: '需处理',
      tone: 'warning'
    }
  }

  if (
    lifecycle === 'closed' ||
    lifecycle === 'retired' ||
    status === 'closed' ||
    status === 'retired'
  ) {
    return {
      kind: 'closed',
      labelEn: 'Closed',
      labelZh: '已关闭',
      tone: 'muted'
    }
  }

  if (member.stopped_by_user === true || status === 'stopped') {
    return {
      kind: 'stopped',
      labelEn: 'Stopped',
      labelZh: '已停止',
      tone: 'muted'
    }
  }

  if (status === 'paused') {
    return {
      kind: 'paused',
      labelEn: 'Paused',
      labelZh: '已暂停',
      tone: 'warning'
    }
  }

  if (['writing', 'running', 'working', 'busy'].includes(status)) {
    return {
      kind: 'working',
      labelEn: 'Working',
      labelZh: '工作中',
      tone: 'working',
      spinning: true
    }
  }

  if (typeof member.batch_until === 'number' && member.batch_until > nowSec) {
    const remaining = Math.max(1, Math.ceil(member.batch_until - nowSec))
    return {
      kind: 'batching',
      labelEn: `Batching · ${remaining}s`,
      labelZh: `汇总中 · ${remaining}s`,
      tone: 'warning',
      batchUntil: member.batch_until
    }
  }

  return {
    kind: 'idle',
    labelEn: 'Idle',
    labelZh: '空闲',
    tone: 'muted'
  }
}

export type OrchWorkerPairGroup = {
  worker: OrchRosterMember | null
  critic: OrchRosterMember | null
}

export type OrchGroupedRoster = {
  advisor: OrchRosterMember[]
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
 * Deterministic Team Roster Ordering Rule (Spec §2.B.1, Wire Contract §2 & Pass-3 Module 2 #10):
 * 0. `group = "advisor"`: `role === "advisor"` (`order_key: [-1, idx, id]`) — always above Manager
 * 1. `group = "manager"`: `role === "manager"` (`order_key: [0, idx, id]`)
 * 2. `group = "workers"`: `role === "worker"` sorted numerically (`worker`, `worker-1`, `worker-2`, ...),
 *    each immediately followed by its paired `role === "critic"`, followed by any unpaired open `critic`.
 * 3. `group = "support"`: `monitor`, then `fixer`, then `auditor` (sorted by numeric suffix).
 * Closed/deleted agents (`lifecycle && lifecycle !== "open"`) are excluded.
 */
export function groupAndSortOrchRoster(members: readonly OrchRosterMember[]): OrchGroupedRoster {
  const open = members
    .filter((m) => !m.lifecycle || m.lifecycle === 'open')
    .map((m) => {
      const display = normalizeOrchDisplayName(m.display, m.id, m.role)
      const unread = showsOrchUnread(m.role) ? m.unread : 0
      if (display === m.display && unread === m.unread) return m
      return { ...m, display, unread }
    })

  const advisors = open
    .filter((m) => m.role === 'advisor')
    .sort((a, b) => numericSuffix(a.id) - numericSuffix(b.id) || a.id.localeCompare(b.id))
    .map((m, idx) => ({
      ...m,
      group: 'advisor' as const,
      order_key: [-1, idx, m.id] as [number, number, string]
    }))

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
    .filter(
      (m) =>
        m.role !== 'advisor' && m.role !== 'manager' && m.role !== 'worker' && m.role !== 'critic'
    )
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
    advisor: advisors,
    manager: managers,
    workerPairs,
    support,
    ordered: [...advisors, ...managers, ...orderedWorkersGroup, ...support]
  }
}

export function normalizeOrchRoster(members: readonly OrchRosterMember[]): OrchRosterMember[] {
  return groupAndSortOrchRoster(members).ordered
}

function choiceId(choice: unknown): string {
  if (typeof choice === 'string') return choice
  const entry = choice as Record<string, unknown> | undefined
  return String(entry?.model_id || entry?.id || entry?.model || '')
}

// A live status diff supplies the first job id (or an explicit empty string on completion).
export function openJobIds(member: OrchRosterMember): string[] {
  const ids = member.open_job_ids ?? member.jobs?.filter(j => j.state === 'running').map(j => j.id) ?? []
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
  const jobs = new Map<string, OrchRosterJob>()
  const now = Number(snapshot.now) || Date.now() / 1000
  for (const source of [snapshot.jobs, snapshot.open_jobs]) {
    for (const [key, row] of Object.entries((source ?? {}) as Record<string, Record<string, unknown>>)) {
      if (!row || typeof row !== 'object') continue
      const id = String(row.id || row.job_id || key)
      const job: Record<string, unknown> = { ...jobs.get(id), ...row }
      const agent = String(job.agent || job.owner || '')
      const started = Number(job.started) || 0
      const ended = Number(job.ended) || 0
      const status = String(job.state || job.status || 'running')
      const state = job.stopped_by_user ? 'stopped' : ended && status === 'running' ? 'ended' : status
      const elapsed = started && (ended || state === 'running')
        ? (ended || now) - started : Number(job.elapsed_sec) || 0
      jobs.set(id, {
        id, agent, state, started, ended, label: String(job.label || ''), command: String(job.command || ''),
        elapsed_sec: Math.max(0, Math.floor(elapsed)),
        exit_code: typeof job.exit_code === 'number' ? job.exit_code : null
      })
    }
  }
  const board = snapshot.work_board as { items?: Record<string, { title?: string; assignees?: string[]; status?: string }> }
  const cards = Object.values(board?.items ?? {}).filter(card => !['done', 'dropped'].includes(card.status ?? ''))
    .sort((a, b) => Number(b.status === 'current') - Number(a.status === 'current'))
  const turns = snapshot.turns as Record<string, { reply?: { split_summary?: { phrase?: string; sentence?: string } } }>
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
    const owned = [...jobs.values()].filter((job) => job.agent === id)
      .sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.ended - a.ended)
    const assignment = raw.assignment as { line?: string; text?: string; summary?: string } | string | undefined
    const line = typeof assignment === 'string' ? assignment : assignment?.line || assignment?.text || assignment?.summary
    const task = raw.assignment_summary || line || (role !== 'manager' ? cards.find((c) => c.assignees?.includes(id))?.title : undefined)
    const ids = [...new Set([...owned.filter((job) => job.state === 'running').map((job) => job.id),
      ...(Array.isArray(agentJobs) ? agentJobs.filter((j): j is string => typeof j === 'string' && !!j && !jobs.has(j)) : [])
    ])]
    const backups = Array.isArray(raw.backups) ? raw.backups : Array.isArray(raw.choices) ? raw.choices.slice(1) : undefined
    const status = String(raw.status || 'idle')
    const sw = (raw.switch && typeof raw.switch === 'object' ? raw.switch : undefined) as
      | { target?: unknown; reason?: unknown }
      | undefined
    const switchingModel =
      (typeof raw.switching_model === 'string' && raw.switching_model.trim()) ||
      choiceId(sw?.target)
    const switchReason =
      (typeof raw.switch_reason === 'string' && raw.switch_reason.trim()) ||
      (typeof sw?.reason === 'string' ? sw.reason.trim() : '')
    const onBackup =
      raw.on_backup === true || (typeof choice.name === 'string' && choice.name.trim().length > 0)
    const modelFailed = raw.model_failed === true || raw.availability_state === 'fail'
    const modelError =
      (typeof raw.model_error === 'string' && raw.model_error.trim()) ||
      (typeof raw.error === 'string' && raw.error.trim()) ||
      ''
    const availabilityState =
      typeof raw.availability_state === 'string' && raw.availability_state.trim()
        ? raw.availability_state.trim()
        : undefined
    const rawPhrase =
      typeof raw.summary_phrase === 'string'
        ? raw.summary_phrase
        : typeof summary.phrase === 'string'
          ? summary.phrase
          : undefined
    const rawLastReport =
      typeof raw.last_report === 'string'
        ? raw.last_report
        : typeof summary.sentence === 'string'
          ? summary.sentence
          : rawPhrase
    const cleanPhrase = rawPhrase ? stripOrchMarkdown(rawPhrase) : undefined
    const cleanLastReport = rawLastReport ? stripOrchMarkdown(rawLastReport) : undefined
    const group: OrchRosterGroup =
      role === 'advisor'
        ? 'advisor'
        : role === 'manager'
          ? 'manager'
          : role === 'worker' || role === 'critic'
            ? 'workers'
            : 'support'
    const rawDisplay = typeof raw.display === 'string' && raw.display ? raw.display : id
    const normalizedDisplay = normalizeOrchDisplayName(rawDisplay, id, role)
    const rawAlias = typeof raw.alias === 'string' ? raw.alias.trim() : ''
    const modelName = String(choice.model || raw.model_name || raw.actual_model || model)
    const effectiveEffort = resolveOrchEffectiveEffort(modelName, effort, model)
    rawMembers.push({
      id,
      display: normalizedDisplay,
      ...(rawAlias ? { alias: rawAlias } : {}),
      role,
      group,
      order_key: [0, 0, id],
      tier: typeof raw.tier === 'string' && raw.tier ? raw.tier.toLowerCase() : role === 'manager' || role === 'advisor' ? 'deep' : 'fast',
      status,
      waiting_for_job: ids.length > 0 || raw.waiting_for_job === true || ['waiting_job', 'waiting_for_job'].includes(status),
      open_job_ids: ids,
      jobs: owned,
      assignment_summary: typeof task === 'string' ? stripOrchMarkdown(task) : '',
      last_report: cleanLastReport,
      model_name: modelName,
      stopped_by_user: raw.stopped_by_user === true,
      denied_tools: Array.isArray(raw.denied_tools)
        ? raw.denied_tools.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : undefined,
      backups: backups?.map(choiceId).filter(Boolean),
      queued_model: choiceId(raw.queued_model),
      on_backup: onBackup,
      switching_model: switchingModel || undefined,
      switch_reason: switchReason || undefined,
      model_failed: modelFailed || undefined,
      model_error: modelError || undefined,
      availability_state: availabilityState,
      model,
      backend,
      effort: effectiveEffort,
      paired_with:
        typeof raw.paired_with === 'string'
          ? raw.paired_with
          : role === 'critic'
            ? expectedWorkerIdForCritic(id)
            : '',
      unread: showsOrchUnread(role) && typeof raw.unread === 'number' ? raw.unread : 0,
      lifecycle,
      waiting: typeof raw.waiting === 'number' ? raw.waiting : 0,
      batch_until: typeof raw.batch_until === 'number' ? raw.batch_until : 0,
      active_tool: typeof raw.active_tool === 'string' ? raw.active_tool : Array.isArray(raw.tools) ? raw.tools.at(-1) : undefined,
      job_id: typeof raw.job_id === 'string' ? raw.job_id : undefined,
      summary_phrase: cleanPhrase,
      context_usage_pct: typeof raw.context_usage_pct === 'number' ? raw.context_usage_pct : undefined,
      pending_question: raw.pending_question === true || openQuestionAgents.has(id),
      check_minutes: typeof raw.check_minutes === 'number' ? raw.check_minutes : undefined,
      check_prompt: typeof raw.check_prompt === 'string' ? raw.check_prompt : undefined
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

export function formatOrchAgentTabTitle(member: Pick<OrchRosterMember, 'id' | 'display' | 'alias' | 'role' | 'tier'>): string {
  const alias = (member.alias ?? '').trim()
  const cleanName = alias || normalizeOrchDisplayName(member.display, member.id, member.role)
  if (member.role === 'manager') return alias || 'Manager'
  if (member.role === 'advisor') {
    return cleanName.toLowerCase() === 'advisor' ? 'Advisor' : cleanName
  }
  if (member.role === 'worker') {
    const tierLabel = member.tier?.toLowerCase() === 'deep' ? 'Deep' : 'Fast'
    return `${cleanName} (${tierLabel})`
  }
  if (member.role === 'critic') {
    return cleanName
  }
  return cleanName.charAt(0).toUpperCase() + cleanName.slice(1)
}
