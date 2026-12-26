import { useSyncExternalStore } from 'react'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { getUiLanguageTag } from '@/i18n/i18n'
import type { OrchHubStoreSnapshot } from '@/web/orch-bridge/orch-hub-store'
import { cleanOrchModelName } from '@/web/orch-bridge/orch-roster'
import type { OrchCenterViewKind } from '@/web/orch-ui/orch-tab-actions'
import type { WebDispatchedNotification } from '@/web/preload-api/app/web-notifications-api'

export type OrchNotificationKind = 'gate' | 'error' | 'completion' | 'job' | 'backup' | 'dispatch'
export type OrchNotificationStatus = 'attention' | 'failed' | 'done'

export type OrchNotificationTarget =
  | { type: 'agent'; agentId: string }
  | { type: 'inspector' }
  | { type: 'view'; view: OrchCenterViewKind; targetId?: string }

export type OrchNotificationItem = {
  id: string
  kind: OrchNotificationKind
  status: OrchNotificationStatus
  /** To-do items (open gates) stay highlighted until resolved rather than cleared by Mark all read. */
  todo: boolean
  title: string
  detail: string | null
  context: string
  badge?: string
  at?: number
  agentId?: string
  target: OrchNotificationTarget
  dispatchedId?: string
}

export function isOrchWebMode(): boolean {
  return (
    isWebClientLocation() ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__))
  )
}

const STORAGE_KEY = 'orch.v2.activityInboxState.v1'

type PersistedInboxState = {
  readIds: string[]
  clearedIds: string[]
}

export type OrchInboxMarksSnapshot = {
  readIds: ReadonlySet<string>
  clearedIds: ReadonlySet<string>
}

function loadInitialMarks(): OrchInboxMarksSnapshot {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { readIds: new Set(), clearedIds: new Set() }
    }
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { readIds: new Set(), clearedIds: new Set() }
    const parsed = JSON.parse(raw) as Partial<PersistedInboxState>
    return {
      readIds: new Set(Array.isArray(parsed.readIds) ? parsed.readIds.filter((s) => typeof s === 'string') : []),
      clearedIds: new Set(
        Array.isArray(parsed.clearedIds) ? parsed.clearedIds.filter((s) => typeof s === 'string') : []
      )
    }
  } catch {
    return { readIds: new Set(), clearedIds: new Set() }
  }
}

let marksState: OrchInboxMarksSnapshot = loadInitialMarks()
const markListeners = new Set<() => void>()

function persistAndEmitMarks(next: OrchInboxMarksSnapshot): void {
  marksState = next
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const payload: PersistedInboxState = {
        readIds: [...next.readIds].slice(-300),
        clearedIds: [...next.clearedIds].slice(-300)
      }
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
  for (const listener of markListeners) {
    listener()
  }
}

export function getOrchInboxMarksSnapshot(): OrchInboxMarksSnapshot {
  return marksState
}

export function subscribeOrchInboxMarks(listener: () => void): () => void {
  markListeners.add(listener)
  return () => {
    markListeners.delete(listener)
  }
}

export function useOrchInboxMarks(): OrchInboxMarksSnapshot {
  return useSyncExternalStore(
    subscribeOrchInboxMarks,
    getOrchInboxMarksSnapshot,
    getOrchInboxMarksSnapshot
  )
}

export function markOrchNotificationRead(id: string): void {
  if (marksState.readIds.has(id)) return
  const readIds = new Set(marksState.readIds)
  readIds.add(id)
  persistAndEmitMarks({ readIds, clearedIds: marksState.clearedIds })
}

export function markOrchNotificationUnread(id: string): void {
  if (!marksState.readIds.has(id)) return
  const readIds = new Set(marksState.readIds)
  readIds.delete(id)
  persistAndEmitMarks({ readIds, clearedIds: marksState.clearedIds })
}

export function markAllOrchNotificationsRead(ids: readonly string[]): void {
  let changed = false
  const readIds = new Set(marksState.readIds)
  for (const id of ids) {
    if (!readIds.has(id)) {
      readIds.add(id)
      changed = true
    }
  }
  if (changed) {
    persistAndEmitMarks({ readIds, clearedIds: marksState.clearedIds })
  }
}

export function clearOrchNotification(id: string): void {
  if (marksState.clearedIds.has(id)) return
  const clearedIds = new Set(marksState.clearedIds)
  clearedIds.add(id)
  persistAndEmitMarks({ readIds: marksState.readIds, clearedIds })
}

export function resetOrchActivityInboxStateForTests(): void {
  marksState = { readIds: new Set(), clearedIds: new Set() }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    // ignore
  }
  for (const listener of markListeners) {
    listener()
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return undefined
}

function toEntries(raw: unknown): Array<[string, Record<string, unknown>]> {
  if (Array.isArray(raw)) {
    const out: Array<[string, Record<string, unknown>]> = []
    raw.forEach((item, index) => {
      if (isRecord(item)) {
        const key = String(item.id || item.job_id || index)
        out.push([key, item])
      }
    })
    return out
  }
  if (isRecord(raw)) {
    const out: Array<[string, Record<string, unknown>]> = []
    for (const [key, item] of Object.entries(raw)) {
      if (isRecord(item)) {
        out.push([key, item])
      }
    }
    return out
  }
  return []
}

function compactText(value: unknown, maxLen = 180): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

function isZhLocale(): boolean {
  return getUiLanguageTag().toLowerCase().startsWith('zh')
}

function extractTargetModelId(target: unknown): string {
  if (typeof target === 'string') return target.trim()
  if (isRecord(target)) {
    const id = target.model_id ?? target.model ?? target.id
    if (typeof id === 'string') return id.trim()
  }
  return ''
}

const FAILED_STATUSES = new Set(['error', 'failed', 'crashed', 'dead', 'lost'])
const DONE_STATUSES = new Set(['done', 'completed', 'passed', 'accepted'])
const ENDED_JOB_STATUSES = new Set(['ended', 'done', 'completed', 'failed', 'error', 'lost', 'stopped'])

/**
 * Derive real Orch notifications from `useOrchHubStore()` + browser-dispatched notifications:
 * - Open question / pause / operational gates needing user input
 * - Agent and turn failures
 * - Backup model failover transitions & completions (`rawAgent.switch` / `rawAgent.model_history`)
 * - Assignment and milestone completions
 * - Background job finishes and failures
 */
export function extractOrchNotifications(
  hub: Pick<OrchHubStoreSnapshot, 'activeProject' | 'activeProjectId' | 'stateSnapshotsByProject'>,
  dispatched: readonly WebDispatchedNotification[] = []
): OrchNotificationItem[] {
  const zh = isZhLocale()
  const project = hub.activeProject
  const pid = project?.id || hub.activeProjectId || 'default'
  const projectLabel = project?.name || pid
  const snap = (pid ? hub.stateSnapshotsByProject[pid] : undefined) as
    | Record<string, unknown>
    | undefined

  const items = new Map<string, OrchNotificationItem>()
  const gateAgents = new Set<string>()

  if (snap) {
    // 1. Open gates needing user input
    for (const [key, gate] of toEntries(snap.gates)) {
      if (gate.closed || gate.resolution) continue
      if (gate.answerer === 'manager') continue
      const gateId = String(gate.id || key)
      const kind = String(gate.kind || 'question').toLowerCase()
      const agentId = typeof gate.agent === 'string' && gate.agent.trim() ? gate.agent.trim() : ''
      if (agentId) gateAgents.add(agentId)
      const isPause = kind === 'pause'
      const title =
        kind === 'question'
          ? zh
            ? `来自 ${agentId || 'manager'} 的提问`
            : `Question from ${agentId || 'manager'}`
          : isPause
            ? zh
              ? '运行已暂停'
              : 'Run paused'
            : typeof gate.title === 'string' && gate.title.trim()
              ? gate.title.trim()
              : zh
                ? `需要您关注（${agentId || projectLabel}）`
                : `Attention needed (${agentId || projectLabel})`
      const detail =
        compactText(gate.text) ??
        compactText(gate.question) ??
        compactText(gate.reason) ??
        (isPause
          ? zh
            ? '等待您恢复或检查当前运行。'
            : 'Waiting for you to resume or inspect the run.'
          : zh
            ? '等待您的回复。'
            : 'Waiting for your response.')
      const id = `gate:${pid}:${gateId}`
      items.set(id, {
        id,
        kind: 'gate',
        status: 'attention',
        todo: true,
        title,
        detail,
        context: agentId ? `${projectLabel} · ${agentId}` : projectLabel,
        badge: zh ? '需要您处理' : 'Needs you',
        at: toTimestampMs(gate.created ?? gate.created_at ?? gate.at ?? gate.ts),
        agentId: agentId || undefined,
        target:
          kind === 'question' && agentId
            ? { type: 'agent', agentId }
            : isPause
              ? { type: 'inspector' }
              : agentId
                ? { type: 'agent', agentId }
                : { type: 'inspector' }
      })
    }

    // 2. Agent failures & backup model failovers
    const failedAgents = new Set<string>()
    for (const [agentId, raw] of toEntries(snap.agents)) {
      const display = typeof raw.display === 'string' && raw.display.trim() ? raw.display.trim() : agentId

      // 2a. Active backup failover switch
      if (isRecord(raw.switch) && String(raw.switch.reason || '').toLowerCase() === 'backup') {
        const rawTarget = extractTargetModelId(raw.switch.target)
        const cleanModel = rawTarget ? cleanOrchModelName(rawTarget) || rawTarget : 'backup'
        const id = `model-switch-active:${pid}:${agentId}:${rawTarget || cleanModel}`
        items.set(id, {
          id,
          kind: 'backup',
          status: 'attention',
          todo: false,
          title: zh
            ? `${display} 正在故障切换至备用模型 ${cleanModel}`
            : `${display} failing over to ${cleanModel}`,
          detail:
            compactText(raw.switch.trigger_error, 90) ??
            (zh ? '主模型不可用，正在切换到备用模型。' : 'Primary model failed; switching to backup model.'),
          context: `${projectLabel} · ${display}`,
          badge: zh ? '故障切换' : 'Failover',
          at: toTimestampMs(raw.switch.started_at ?? raw.updated_at),
          agentId,
          target: { type: 'agent', agentId }
        })
      }

      // 2b. Completed backup failovers recorded in rawAgent.model_history
      if (Array.isArray(raw.model_history)) {
        for (const entry of raw.model_history) {
          if (!isRecord(entry)) continue
          if (String(entry.reason || '').toLowerCase() !== 'backup') continue
          const rawModel =
            typeof entry.model === 'string' && entry.model.trim()
              ? entry.model.trim()
              : typeof entry.model_id === 'string' && entry.model_id.trim()
                ? entry.model_id.trim()
                : ''
          const cleanModel = rawModel ? cleanOrchModelName(rawModel) || rawModel : 'backup'
          const detailErr = compactText(entry.detail, 90)
          const id = `model-fallback:${pid}:${agentId}:${String(entry.at ?? '')}:${rawModel || cleanModel}`
          items.set(id, {
            id,
            kind: 'backup',
            status: 'done',
            todo: false,
            title: zh
              ? `${display} 已切换至备用模型 ${cleanModel}`
              : `${display} switched to backup ${cleanModel}`,
            detail: detailErr
              ? zh
                ? `主模型失败（${detailErr}）；已切换备用模型继续执行。`
                : `Primary model failed (${detailErr}); continuing on backup.`
              : zh
                ? '主模型失败；已切换备用模型继续执行。'
                : 'Primary model failed; continuing on backup.',
            context: `${projectLabel} · ${display}`,
            badge: zh ? '备用生效' : 'Backup active',
            at: toTimestampMs(entry.at),
            agentId,
            target: { type: 'agent', agentId }
          })
        }
      }

      const status = String(raw.status || '').toLowerCase()
      const errorText = compactText(raw.error) ?? compactText(raw.last_error)
      if (!FAILED_STATUSES.has(status) && !errorText) continue
      failedAgents.add(agentId)
      const id = `agent-error:${pid}:${agentId}`
      items.set(id, {
        id,
        kind: 'error',
        status: 'failed',
        todo: false,
        title: zh ? `${display} 执行失败` : `${display} failed`,
        detail:
          errorText ??
          compactText(raw.summary_phrase) ??
          (zh ? '智能体轮次报告了错误。' : 'Agent turn reported an error.'),
        context: `${projectLabel} · ${display}`,
        badge: zh ? '失败' : 'Failed',
        at: toTimestampMs(raw.updated_at ?? raw.last_active ?? raw.ended_at),
        agentId,
        target: { type: 'agent', agentId }
      })
    }

    // 2c. Turn failures (if not already covered by agent failure)
    for (const [agentId, rawTurn] of toEntries(snap.turns)) {
      if (failedAgents.has(agentId)) continue
      const reply = isRecord(rawTurn.reply) ? rawTurn.reply : undefined
      const turnStatus = String(rawTurn.status || reply?.status || '').toLowerCase()
      const errorText =
        compactText(rawTurn.error) ?? compactText(reply?.error) ?? compactText(rawTurn.failure)
      if (!FAILED_STATUSES.has(turnStatus) && !errorText) continue
      const turnId = String(rawTurn.id || rawTurn.turn_id || agentId)
      const id = `turn-error:${pid}:${agentId}:${turnId}`
      items.set(id, {
        id,
        kind: 'error',
        status: 'failed',
        todo: false,
        title: zh ? `${agentId} 轮次失败` : `${agentId} turn failed`,
        detail: errorText ?? (zh ? '本轮因错误终止。' : 'Turn terminated with an error.'),
        context: `${projectLabel} · ${agentId}`,
        badge: zh ? '失败' : 'Failed',
        at: toTimestampMs(rawTurn.ended ?? rawTurn.ended_at ?? rawTurn.at ?? rawTurn.started),
        agentId,
        target: { type: 'agent', agentId }
      })
    }

    // 3. Assignment completions
    const workBoard = isRecord(snap.work_board) ? snap.work_board : undefined
    const rawAssignments = workBoard?.items ?? snap.assignments
    for (const [key, card] of toEntries(rawAssignments)) {
      const status = String(card.status || '').toLowerCase()
      if (!DONE_STATUSES.has(status)) continue
      const cardId = String(card.id || key)
      const titleText =
        (typeof card.title === 'string' && card.title.trim()) || cardId
      const assignees = Array.isArray(card.assignees)
        ? card.assignees.filter((a): a is string => typeof a === 'string' && Boolean(a.trim()))
        : []
      const id = `assignment-done:${pid}:${cardId}`
      items.set(id, {
        id,
        kind: 'completion',
        status: 'done',
        todo: false,
        title: zh ? `任务已完成：${titleText}` : `Assignment completed: ${titleText}`,
        detail:
          compactText(card.summary) ??
          compactText(card.description) ??
          (assignees.length > 0
            ? zh
              ? `由 ${assignees.join(', ')} 完成`
              : `Completed by ${assignees.join(', ')}`
            : zh
              ? '已标记完成。'
              : 'Marked complete.'),
        context: `${projectLabel} · ${zh ? '任务板' : 'Assignment Board'}`,
        badge: zh ? '已完成' : 'Done',
        at: toTimestampMs(card.completed_at ?? card.updated_at ?? card.updated),
        agentId: assignees[0],
        target: { type: 'view', view: 'board', targetId: cardId }
      })
    }

    // 4. Milestone completions
    const rawMilestones = isRecord(snap.milestones)
      ? snap.milestones.stages ?? snap.milestones.items ?? snap.milestones
      : snap.milestones
    for (const [key, ms] of toEntries(rawMilestones)) {
      const status = String(ms.status || '').toLowerCase()
      if (!DONE_STATUSES.has(status)) continue
      const msId = String(ms.id || key)
      const msTitle = (typeof ms.title === 'string' && ms.title.trim()) || msId
      const id = `milestone-done:${pid}:${msId}`
      items.set(id, {
        id,
        kind: 'completion',
        status: 'done',
        todo: false,
        title: zh ? `里程碑已达成：${msTitle}` : `Milestone completed: ${msTitle}`,
        detail: compactText(ms.summary) ?? (zh ? '已达成里程碑。' : 'Milestone reached.'),
        context: `${projectLabel} · ${zh ? '运行检查器' : 'Run Inspector'}`,
        badge: zh ? '里程碑' : 'Milestone',
        at: toTimestampMs(ms.completed_at ?? ms.updated_at),
        target: { type: 'inspector' }
      })
    }

    // 5. Background job finishes & failures
    const jobSources = [...toEntries(snap.jobs), ...toEntries(snap.open_jobs)]
    const seenJobs = new Set<string>()
    for (const [key, job] of jobSources) {
      const jobId = String(job.id || job.job_id || key)
      if (seenJobs.has(jobId)) continue
      seenJobs.add(jobId)
      const state = String(job.state || job.status || '').toLowerCase()
      const hasEnded = Boolean(job.ended || job.ended_at) || ENDED_JOB_STATUSES.has(state)
      if (!hasEnded) continue
      const exitCode = typeof job.exit_code === 'number' ? job.exit_code : undefined
      const failed =
        FAILED_STATUSES.has(state) || (exitCode !== undefined && exitCode !== 0 && state !== 'stopped')
      const agentId =
        typeof job.agent === 'string' && job.agent.trim()
          ? job.agent.trim()
          : typeof job.owner === 'string' && job.owner.trim()
            ? job.owner.trim()
            : ''
      const label =
        (typeof job.label === 'string' && job.label.trim()) ||
        (typeof job.command === 'string' && job.command.trim()) ||
        jobId
      const id = `job:${pid}:${jobId}`
      items.set(id, {
        id,
        kind: 'job',
        status: failed ? 'failed' : 'done',
        todo: false,
        title: failed
          ? zh
            ? `后台任务失败：${label}`
            : `Job failed: ${label}`
          : zh
            ? `后台任务结束：${label}`
            : `Job finished: ${label}`,
        detail:
          compactText(job.error) ??
          compactText(job.command) ??
          (exitCode !== undefined
            ? zh
              ? `退出码 ${exitCode}`
              : `Exit code ${exitCode}`
            : state
              ? zh
                ? `状态：${state}`
                : `Status: ${state}`
              : null),
        context: agentId
          ? `${projectLabel} · ${agentId}`
          : `${projectLabel} · ${zh ? '任务' : 'Jobs'}`,
        badge: failed ? (zh ? '失败' : 'Failed') : zh ? '任务' : 'Job',
        at: toTimestampMs(job.ended ?? job.ended_at ?? job.updated_at ?? job.started),
        agentId: agentId || undefined,
        target: agentId ? { type: 'agent', agentId } : { type: 'inspector' }
      })
    }
  }

  // Fallback: roster members marked with pending_question or failed status when state snapshot hasn't loaded yet
  if (project) {
    for (const member of project.roster) {
      if (member.pending_question && !gateAgents.has(member.id)) {
        const id = `roster-question:${pid}:${member.id}`
        if (!items.has(id)) {
          items.set(id, {
            id,
            kind: 'gate',
            status: 'attention',
            todo: true,
            title: zh
              ? `来自 ${member.display || member.id} 的提问`
              : `Question from ${member.display || member.id}`,
            detail: compactText(member.summary_phrase) ?? (zh ? '等待您的回复。' : 'Waiting for your response.'),
            context: `${projectLabel} · ${member.display || member.id}`,
            badge: zh ? '需要您处理' : 'Needs you',
            agentId: member.id,
            target: { type: 'agent', agentId: member.id }
          })
        }
      }
      const status = (member.status || '').toLowerCase()
      if (FAILED_STATUSES.has(status) && !items.has(`agent-error:${pid}:${member.id}`)) {
        const id = `agent-error:${pid}:${member.id}`
        items.set(id, {
          id,
          kind: 'error',
          status: 'failed',
          todo: false,
          title: zh
            ? `${member.display || member.id} 执行失败`
            : `${member.display || member.id} failed`,
          detail:
            compactText(member.summary_phrase) ??
            (zh ? '智能体遇到错误。' : 'Agent encountered an error.'),
          context: `${projectLabel} · ${member.display || member.id}`,
          badge: zh ? '失败' : 'Failed',
          agentId: member.id,
          target: { type: 'agent', agentId: member.id }
        })
      }
    }
  }

  // 6. Browser-dispatched notifications
  for (const note of dispatched) {
    if (note.projectId && note.projectId !== pid) continue
    if (items.has(note.id)) continue
    items.set(note.id, {
      id: note.id,
      kind: 'dispatch',
      status: note.category === 'error' ? 'failed' : note.category === 'attention' ? 'attention' : 'done',
      todo: note.category === 'attention',
      title: note.title,
      detail: note.body || null,
      context: note.agentId ? `${projectLabel} · ${note.agentId}` : projectLabel,
      at: note.createdAt,
      agentId: note.agentId,
      target: note.agentId ? { type: 'agent', agentId: note.agentId } : { type: 'inspector' },
      dispatchedId: note.id
    })
  }

  return [...items.values()].sort((a, b) => {
    if (a.todo !== b.todo) return a.todo ? -1 : 1
    const timeDiff = (b.at ?? 0) - (a.at ?? 0)
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
}

export function isOrchNotificationUnread(
  item: OrchNotificationItem,
  marks: OrchInboxMarksSnapshot,
  dispatchedReadById?: ReadonlyMap<string, boolean>
): boolean {
  if (marks.clearedIds.has(item.id)) return false
  if (item.todo) return true
  if (item.dispatchedId && dispatchedReadById?.get(item.dispatchedId) === true) return false
  return !marks.readIds.has(item.id)
}

export function countOrchUnreadNotifications(
  hub: Pick<OrchHubStoreSnapshot, 'activeProject' | 'activeProjectId' | 'stateSnapshotsByProject'>,
  marks: OrchInboxMarksSnapshot = getOrchInboxMarksSnapshot(),
  dispatched: readonly WebDispatchedNotification[] = []
): number {
  const dispatchedReadById = new Map(dispatched.map((item) => [item.id, item.read]))
  const all = extractOrchNotifications(hub, dispatched)
  let count = 0
  for (const item of all) {
    if (isOrchNotificationUnread(item, marks, dispatchedReadById)) {
      count += 1
    }
  }
  return count
}

export function hasOrchActivityAttention(
  hub: Pick<OrchHubStoreSnapshot, 'activeProject' | 'activeProjectId' | 'stateSnapshotsByProject'>,
  marks: OrchInboxMarksSnapshot = getOrchInboxMarksSnapshot(),
  dispatched: readonly WebDispatchedNotification[] = []
): boolean {
  return countOrchUnreadNotifications(hub, marks, dispatched) > 0
}
