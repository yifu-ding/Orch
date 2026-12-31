import { useSyncExternalStore } from 'react'
import type { Repo } from '../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../shared/worktree/types'
import {
  buildRosterFromStateSnapshot,
  groupAndSortOrchRoster,
  type OrchGroupedRoster,
  type OrchRosterMember
} from './orch-roster'
import {
  getActiveOrchProjectId,
  orchFetchJson,
  OrchHttpError,
  readExplicitOrchProjectFromUrl,
  resolveOrchProjectByHint,
  setActiveOrchProjectId,
  syncOrchProjectUrl
} from './orch-url'

export type OrchProjectNamingBackup = {
  backend: string
  model: string
  effort?: string
}

export type OrchProjectNamingModel = {
  backend?: string
  model?: string
  provider?: string
  effort?: string
  backups?: OrchProjectNamingBackup[]
}

export type OrchHubProject = {
  id: string
  name: string
  workspace: string
  goal?: string
  naming_model?: OrchProjectNamingModel | null
  run_id: string
  run_dir: string
  is_git: boolean
  branch: string
  paused: boolean
  has_orch_run: boolean
  mode: 'local' | 'proxy' | 'workspace_only' | string
  roster: OrchRosterMember[]
}

export type OrchBrowseDirEntry = {
  name: string
  path: string
  is_git?: boolean
  has_orch?: boolean
}

export type OrchBrowseDirResponse = {
  ok: boolean
  path: string
  parent: string
  entries: OrchBrowseDirEntry[]
}

export type OrchHubStoreSnapshot = {
  loaded: boolean
  loading: boolean
  error: string | null
  activeProjectId: string
  projects: OrchHubProject[]
  activeProject: OrchHubProject | null
  groupedRoster: OrchGroupedRoster
  stateSnapshotsByProject: Record<string, Record<string, unknown>>
}

const EMPTY_GROUPED = groupAndSortOrchRoster([])

let storeState: OrchHubStoreSnapshot = {
  loaded: false,
  loading: false,
  error: null,
  activeProjectId: getActiveOrchProjectId() ?? 'default',
  projects: [],
  activeProject: null,
  groupedRoster: EMPTY_GROUPED,
  stateSnapshotsByProject: {}
}

const storeListeners = new Set<() => void>()
const worktreeChangedListeners = new Set<(payload: { repoId: string }) => void>()
const repoChangedListeners = new Set<() => void>()

export type OrchUnreadNormalizer = (
  projectId: string,
  member: OrchRosterMember,
  rawState?: Record<string, unknown>
) => number

let unreadNormalizer: OrchUnreadNormalizer | null = null

type OrchOptimisticGateChecker = {
  isGateClosed: (projectId: string, gateId: string) => boolean
  isDiscussionCleared: (projectId: string, agentId: string, snapRev?: number) => boolean
}

let optimisticGateChecker: OrchOptimisticGateChecker | null = null

export function registerOrchOptimisticGateChecker(
  checker: OrchOptimisticGateChecker | null
): void {
  optimisticGateChecker = checker
}

export function resyncOrchNeedsYouIndicators(): void {
  syncDocumentTitle(
    storeState.activeProject,
    storeState.projects,
    storeState.stateSnapshotsByProject
  )
}

export function isOrchUnreadEligibleRole(role: string | undefined, agentId?: string): boolean {
  const r = (role ?? '').trim().toLowerCase()
  if (r) {
    return r === 'manager' || r === 'fixer' || r === 'advisor'
  }
  const id = (agentId ?? '').trim().toLowerCase()
  return id === 'manager' || /^(?:fixer|advisor)(?:-\d+)?$/.test(id)
}

export function registerOrchUnreadNormalizer(fn: OrchUnreadNormalizer | null): void {
  unreadNormalizer = fn
}

function normalizeMemberUnread(
  projectId: string,
  member: OrchRosterMember,
  rawState?: Record<string, unknown>
): OrchRosterMember {
  if (!isOrchUnreadEligibleRole(member.role, member.id)) {
    return member.unread === 0 ? member : { ...member, unread: 0 }
  }
  const effective = unreadNormalizer
    ? Math.max(0, unreadNormalizer(projectId, member, rawState))
    : Math.max(0, member.unread ?? 0)
  return member.unread === effective ? member : { ...member, unread: effective }
}

function emitStore(): void {
  for (const listener of storeListeners) {
    listener()
  }
}

export function onOrchReposChanged(listener: () => void): () => void {
  repoChangedListeners.add(listener)
  return () => repoChangedListeners.delete(listener)
}

export function onOrchWorktreesChanged(
  listener: (payload: { repoId: string }) => void
): () => void {
  worktreeChangedListeners.add(listener)
  return () => worktreeChangedListeners.delete(listener)
}

function notifyCatalogListeners(): void {
  for (const listener of repoChangedListeners) listener()
  const repoId = storeState.activeProjectId
  for (const listener of worktreeChangedListeners) listener({ repoId })
}

export function getOrchHubSnapshot(): OrchHubStoreSnapshot {
  return storeState
}

export function subscribeOrchHubStore(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => storeListeners.delete(listener)
}

export function useOrchHubStore(): OrchHubStoreSnapshot {
  return useSyncExternalStore(subscribeOrchHubStore, getOrchHubSnapshot, getOrchHubSnapshot)
}

export function worktreeIdForOrchProject(project: Pick<OrchHubProject, 'id' | 'workspace'>): string {
  return `${project.id}::${project.workspace}`
}

export function projectForWorktreePathOrId(pathOrId: string | undefined | null): OrchHubProject | null {
  const { projects, activeProject } = storeState
  if (!pathOrId) return activeProject
  for (const project of projects) {
    if (
      project.id === pathOrId ||
      worktreeIdForOrchProject(project) === pathOrId ||
      project.workspace === pathOrId ||
      (project.workspace && pathOrId.startsWith(`${project.workspace}/`))
    ) {
      return project
    }
  }
  const sep = pathOrId.indexOf('::')
  if (sep > 0) {
    const repoId = pathOrId.slice(0, sep)
    const found = projects.find((p) => p.id === repoId)
    if (found) return found
  }
  return activeProject
}

export function toOrcaRepo(project: OrchHubProject): Repo {
  return {
    id: project.id,
    path: project.workspace,
    displayName: project.name || project.id,
    badgeColor: '#0f7a55',
    addedAt: Date.now(),
    kind: project.is_git ? 'git' : 'folder'
  }
}

const REVIEW_COMMENTS_STORAGE_PREFIX = 'orch.reviewComments.v1.'

function readCachedReviewComments(projectId: string): Worktree['diffComments'] {
  if (typeof window === 'undefined' || !window.localStorage) return undefined
  try {
    const raw = window.localStorage.getItem(`${REVIEW_COMMENTS_STORAGE_PREFIX}${projectId}`)
    if (!raw) return undefined
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as Worktree['diffComments']) : undefined
  } catch {
    return undefined
  }
}

export function toOrcaWorktree(project: OrchHubProject): Worktree {
  const cachedComments = readCachedReviewComments(project.id)
  return {
    id: worktreeIdForOrchProject(project),
    repoId: project.id,
    path: project.workspace,
    head: '',
    branch: project.is_git ? `refs/heads/${project.branch || 'main'}` : '',
    isBare: false,
    isMainWorktree: true,
    displayName: project.name || project.id,
    comment: '',
    ...(cachedComments ? { diffComments: cachedComments } : {}),
    linkedIssue: null,
    linkedLinearIssue: null,
    linkedPR: null,
    isArchived: false,
    isUnread: project.roster.some(
      (m) => isOrchUnreadEligibleRole(m.role, m.id) && (m.unread ?? 0) > 0
    ),
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: Date.now()
  }
}

let baseFaviconHref: string | null = null
let lastFaviconBadgeState: boolean | null = null

function updateBrowserTabNeedsYouFavicon(hasNeedsYou: boolean): void {
  if (typeof document === 'undefined') return
  if (lastFaviconBadgeState === hasNeedsYou) return
  const link =
    (document.querySelector('link[rel~="icon"]') as HTMLLinkElement | null) ??
    (() => {
      const el = document.createElement('link')
      el.rel = 'icon'
      document.head.appendChild(el)
      return el
    })()
  if (baseFaviconHref === null) {
    baseFaviconHref = link.href || ''
  }
  if (!hasNeedsYou) {
    if (baseFaviconHref) {
      link.href = baseFaviconHref
    }
    lastFaviconBadgeState = false
    return
  }
  try {
    const size = 64
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const drawDot = () => {
      // Bright light-pink dot in the top-right corner of the logo for clear visibility on dark tabs.
      ctx.beginPath()
      ctx.arc(52, 12, 10.5, 0, Math.PI * 2)
      ctx.fillStyle = '#ff79b0'
      ctx.fill()
      ctx.lineWidth = 3
      ctx.strokeStyle = '#ffffff'
      ctx.stroke()
      link.href = canvas.toDataURL('image/png')
      lastFaviconBadgeState = true
    }
    if (baseFaviconHref) {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => {
        ctx.drawImage(img, 0, 0, size, size)
        drawDot()
      }
      img.onerror = () => {
        ctx.fillStyle = '#0f7a55'
        ctx.beginPath()
        ctx.roundRect(4, 4, 56, 56, 12)
        ctx.fill()
        drawDot()
      }
      img.src = baseFaviconHref
    } else {
      ctx.fillStyle = '#0f7a55'
      ctx.beginPath()
      ctx.roundRect(4, 4, 56, 56, 12)
      ctx.fill()
      drawDot()
    }
  } catch {
    // ignore canvas/DOM errors in headless environments
  }
}

function countNeedsYouForProject(
  project: OrchHubProject | null,
  snapshots: Record<string, Record<string, unknown>>
): number {
  if (!project) return 0
  const snap = snapshots[project.id]
  const rawGates =
    snap && typeof snap.gates === 'object' && snap.gates !== null
      ? (snap.gates as Record<string, Record<string, unknown>>)
      : null
  let projectCount = 0
  if (rawGates) {
    for (const [id, gate] of Object.entries(rawGates)) {
      if (!gate || gate.closed || gate.resolution) continue
      const gateId = typeof gate.id === 'string' && gate.id ? gate.id : id
      if (optimisticGateChecker?.isGateClosed(project.id, gateId)) continue
      if ((gate.kind === 'question' && gate.answerer !== 'manager') || gate.kind === 'pause') {
        projectCount += 1
      }
    }
  }
  const rawDiscussions =
    snap && typeof snap.discussions === 'object' && snap.discussions !== null
      ? (snap.discussions as Record<string, Record<string, unknown>>)
      : null
  const snapRev = typeof snap?.rev === 'number' ? snap.rev : undefined
  if (rawDiscussions) {
    for (const [agentId, disc] of Object.entries(rawDiscussions)) {
      if (!disc || disc.phase !== 'open') continue
      if (optimisticGateChecker?.isDiscussionCleared(project.id, agentId, snapRev)) continue
      projectCount += 1
    }
  }
  if (projectCount === 0 && !rawGates) {
    for (const member of project.roster) {
      if (member.pending_question === true || (member.status || '').toLowerCase() === 'needs_you') {
        projectCount += 1
      }
    }
  }
  return projectCount
}

function syncDocumentTitle(
  project: OrchHubProject | null,
  _projects: OrchHubProject[] = storeState.projects,
  snapshots: Record<string, Record<string, unknown>> = storeState.stateSnapshotsByProject
): void {
  if (typeof document === 'undefined') return
  const name = (project?.name || project?.id || '').trim()
  document.title = name ? `Orch - ${name}` : 'Orch'
  const needsYouCount = countNeedsYouForProject(project, snapshots)
  updateBrowserTabNeedsYouFavicon(needsYouCount > 0)
}

function recomputeDerived(
  projects: OrchHubProject[],
  preferredActiveId: string | null,
  extra?: Partial<Pick<OrchHubStoreSnapshot, 'loaded' | 'loading' | 'error' | 'stateSnapshotsByProject'>>
): void {
  const nextSnapshots = extra?.stateSnapshotsByProject ?? storeState.stateSnapshotsByProject
  const normalizedProjects = projects.map((p) => {
    const rawState = nextSnapshots[p.id]
    const normalizedRoster = (p.roster ?? []).map((m) => normalizeMemberUnread(p.id, m, rawState))
    return {
      ...p,
      roster: groupAndSortOrchRoster(normalizedRoster).ordered
    }
  })
  const chosen =
    normalizedProjects.find((p) => p.id === preferredActiveId) ?? normalizedProjects[0] ?? null
  const activeId = chosen?.id ?? preferredActiveId ?? 'default'
  setActiveOrchProjectId(chosen ? chosen.id : getActiveOrchProjectId())
  storeState = {
    ...storeState,
    ...extra,
    activeProjectId: activeId,
    projects: normalizedProjects,
    activeProject: chosen,
    groupedRoster: chosen ? groupAndSortOrchRoster(chosen.roster) : EMPTY_GROUPED
  }
  syncDocumentTitle(chosen, normalizedProjects, storeState.stateSnapshotsByProject)
  emitStore()
}

async function synthesizeFromSingleProjectState(): Promise<{
  active_project_id: string
  projects: OrchHubProject[]
  rawState: Record<string, unknown>
}> {
  const state = await orchFetchJson<Record<string, unknown>>('state', { omitProject: true })
  const run = (state.run ?? {}) as Record<string, unknown>
  const projectName =
    (typeof run.project === 'string' && run.project) ||
    (typeof run.id === 'string' && run.id) ||
    'workspace'
  const runDir = typeof run.run_dir === 'string' ? run.run_dir : ''
  const workspaceFromRunDir = runDir.includes('/.orch/')
    ? runDir.split('/.orch/')[0]!
    : (typeof run.workspace === 'string' && run.workspace) || `/workspace/${projectName}`
  const roster = buildRosterFromStateSnapshot(state)
  const project: OrchHubProject = {
    id: projectName,
    name: projectName,
    workspace: workspaceFromRunDir,
    goal:
      typeof run.goal === 'string'
        ? run.goal
        : typeof state.goal === 'string'
          ? state.goal
          : '',
    run_id: typeof run.id === 'string' ? run.id : '',
    run_dir: runDir,
    is_git: true,
    branch: typeof run.branch === 'string' && run.branch ? run.branch : 'main',
    paused: state.paused === true,
    has_orch_run: true,
    mode: 'local',
    roster
  }
  return {
    active_project_id: project.id,
    projects: [project],
    rawState: state
  }
}

let inflightRefresh: Promise<OrchHubStoreSnapshot> | null = null

export async function refreshOrchHubWorkspaces(): Promise<OrchHubStoreSnapshot> {
  if (inflightRefresh) return inflightRefresh
  inflightRefresh = (async () => {
    storeState = { ...storeState, loading: true, error: null }
    emitStore()
    try {
      const reply = await orchFetchJson<{
        ok: boolean
        active_project_id: string
        projects: OrchHubProject[]
      }>('hub/workspaces', { omitProject: true })
      const projects = reply.projects ?? []
      const urlHint = readExplicitOrchProjectFromUrl()
      const fromUrl = resolveOrchProjectByHint(projects, urlHint)
      const fromSaved = resolveOrchProjectByHint(projects, getActiveOrchProjectId())
      const targetId = fromUrl?.id ?? fromSaved?.id ?? reply.active_project_id
      recomputeDerived(projects, targetId, { loaded: true, loading: false, error: null })
      if (storeState.activeProject) {
        syncOrchProjectUrl(storeState.activeProject, storeState.projects, 'replace')
        const activeId = storeState.activeProject.id
        void refreshOrchProjectState(activeId).catch(() => {})
        void import('./orch-skills-accounts-api')
          .then((mod) => mod.warmOrchModelsCatalogOnce(activeId))
          .catch(() => {})
      }
      notifyCatalogListeners()
      return storeState
    } catch (err) {
      if (err instanceof OrchHttpError && err.status === 404) {
        const fallback = await synthesizeFromSingleProjectState()
        recomputeDerived(fallback.projects, fallback.active_project_id, {
          loaded: true,
          loading: false,
          error: null,
          stateSnapshotsByProject: {
            ...storeState.stateSnapshotsByProject,
            [fallback.active_project_id]: fallback.rawState
          }
        })
        notifyCatalogListeners()
        return storeState
      }
      const message = err instanceof Error ? err.message : String(err)
      storeState = { ...storeState, loaded: true, loading: false, error: message }
      emitStore()
      return storeState
    } finally {
      inflightRefresh = null
    }
  })()
  return inflightRefresh
}

const serverClockOffsetByProject = new Map<string, number>()

/** Current time in server epoch seconds for `projectId`, calibrated from `/api/state`'s `now`. */
export function getOrchServerNowSec(projectId?: string | null): number {
  const localSec = Date.now() / 1000
  const pid = projectId ?? storeState.activeProjectId
  if (!pid) return localSec
  const offset = serverClockOffsetByProject.get(pid)
  return typeof offset === 'number' && Number.isFinite(offset) ? localSec + offset : localSec
}

export async function refreshOrchProjectState(
  projectId?: string
): Promise<Record<string, unknown> | null> {
  const target = projectId ?? storeState.activeProjectId
  if (!target) return null
  try {
    const state = await orchFetchJson<Record<string, unknown>>('state', { project: target })
    if (typeof state.now === 'number' && Number.isFinite(state.now) && state.now > 1_000_000_000) {
      serverClockOffsetByProject.set(target, state.now - Date.now() / 1000)
    }
    const rawAgents = (state.agents ?? {}) as Record<string, Record<string, unknown>>
    const inboxByAgent = (state.inbox_by_agent ?? {}) as Record<string, unknown>
    const hasInboxMap = Boolean(state.inbox_by_agent && typeof state.inbox_by_agent === 'object')
    const prevProject = storeState.projects.find((p) => p.id === target)
    const prevUnreadById = new Map<string, number>(
      (prevProject?.roster ?? []).map((m) => [m.id, m.unread ?? 0])
    )
    const updatedRoster = buildRosterFromStateSnapshot(state).map((m) => {
      if (!isOrchUnreadEligibleRole(m.role, m.id)) {
        return { ...m, unread: 0 }
      }
      const rawAgent = rawAgents[m.id]
      if (rawAgent && typeof rawAgent.unread === 'number') {
        return { ...m, unread: Math.max(0, rawAgent.unread) }
      }
      if (hasInboxMap) {
        const seqs = inboxByAgent[m.id]
        return { ...m, unread: Array.isArray(seqs) ? seqs.length : 0 }
      }
      return { ...m, unread: prevUnreadById.get(m.id) ?? m.unread ?? 0 }
    })
    const hasAgentsMap = Boolean(state.agents && typeof state.agents === 'object')
    const runObj = (state.run && typeof state.run === 'object' ? state.run : undefined) as
      | Record<string, unknown>
      | undefined
    const stateGoal =
      typeof state.goal === 'string'
        ? state.goal
        : typeof runObj?.goal === 'string'
          ? runObj.goal
          : undefined
    const stateSettings = (
      state.settings && typeof state.settings === 'object' ? state.settings : undefined
    ) as Record<string, unknown> | undefined
    const hasStateNaming = Boolean(stateSettings && 'naming_model' in stateSettings)
    const stateNamingModel = hasStateNaming
      ? ((stateSettings?.naming_model as OrchProjectNamingModel | null | undefined) ?? null)
      : undefined
    const nextProjects = storeState.projects.map((p) => {
      if (p.id !== target) return p
      return {
        ...p,
        ...(stateGoal !== undefined ? { goal: stateGoal } : {}),
        ...(hasStateNaming ? { naming_model: stateNamingModel } : {}),
        paused: typeof state.paused === 'boolean' ? state.paused : p.paused,
        roster: updatedRoster.length > 0 || hasAgentsMap ? updatedRoster : p.roster
      }
    })
    recomputeDerived(nextProjects, storeState.activeProjectId, {
      stateSnapshotsByProject: {
        ...storeState.stateSnapshotsByProject,
        [target]: state
      }
    })
    return state
  } catch {
    return null
  }
}

export function applyLiveAgentStatusDiff(
  projectId: string,
  event: {
    agent?: string
    status?: string
    active_tool?: string
    job_id?: string
    unread?: number
    pending_question?: boolean
    summary?: { phrase?: string }
  }
): void {
  if (!event.agent) return
  const idx = storeState.projects.findIndex((p) => p.id === projectId)
  if (idx < 0) return
  const project = storeState.projects[idx]!
  let changed = false
  const nextRoster = project.roster.map((member) => {
    if (member.id !== event.agent) return member
    changed = true
    const patched: OrchRosterMember = {
      ...member,
      ...(event.status !== undefined ? { status: event.status } : {}),
      ...(event.active_tool !== undefined ? { active_tool: event.active_tool } : {}),
      ...(event.job_id !== undefined ? { job_id: event.job_id } : {}),
      ...(event.unread !== undefined
        ? { unread: isOrchUnreadEligibleRole(member.role, member.id) ? event.unread : 0 }
        : {}),
      ...(event.pending_question !== undefined
        ? { pending_question: event.pending_question }
        : {}),
      ...(event.summary?.phrase !== undefined ? { summary_phrase: event.summary.phrase } : {})
    }
    return normalizeMemberUnread(
      projectId,
      patched,
      storeState.stateSnapshotsByProject[projectId]
    )
  })
  if (!changed) return
  const nextProjects = [...storeState.projects]
  nextProjects[idx] = { ...project, roster: nextRoster }
  recomputeDerived(nextProjects, storeState.activeProjectId)
}

export async function switchOrchHubProject(
  projectId: string,
  options?: { historyMode?: 'push' | 'replace' | 'none' }
): Promise<OrchHubProject | null> {
  try {
    await orchFetchJson('hub/workspaces', {
      method: 'POST',
      omitProject: true,
      body: { action: 'switch', project_id: projectId }
    })
  } catch (err) {
    if (!(err instanceof OrchHttpError && err.status === 404)) {
      throw err
    }
  }
  setActiveOrchProjectId(projectId)
  recomputeDerived(storeState.projects, projectId)
  const historyMode = options?.historyMode ?? 'push'
  if (historyMode !== 'none' && storeState.activeProject) {
    syncOrchProjectUrl(storeState.activeProject, storeState.projects, historyMode)
  }
  void refreshOrchProjectState(projectId).catch(() => {})
  notifyCatalogListeners()
  return storeState.activeProject
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('popstate', () => {
    const hint = readExplicitOrchProjectFromUrl()
    const matched = resolveOrchProjectByHint(storeState.projects, hint)
    if (matched && matched.id !== storeState.activeProjectId) {
      void switchOrchHubProject(matched.id, { historyMode: 'none' }).catch(() => {})
    }
  })
}

export async function addOrchHubProject(
  workspacePath: string,
  name?: string,
  goal = ''
): Promise<OrchHubProject> {
  const reply = await orchFetchJson<{
    ok: boolean
    active_project_id?: string
    project?: OrchHubProject
    projects?: OrchHubProject[]
  }>('hub/workspaces', {
    method: 'POST',
    omitProject: true,
    body: {
      action: 'add',
      goal,
      path: workspacePath.trim(),
      ...(name?.trim() ? { name: name.trim() } : {})
    }
  })
  await refreshOrchHubWorkspaces()
  const added =
    reply.project ??
    storeState.projects.find((p) => p.workspace === workspacePath.trim()) ??
    storeState.projects.find((p) => p.id === reply.active_project_id)
  if (!added) {
    throw new Error('Failed to register project workspace')
  }
  if (goal.trim()) {
    await orchFetchJson('file-save', {
      method: 'POST',
      project: added.id,
      body: { path: '.orch/goal.md', content: goal }
    })
    updateOrchProjectGoalLocal(added.id, goal)
  }
  return storeState.projects.find((p) => p.id === added.id) ?? added
}

export function updateOrchProjectGoalLocal(projectId: string, goal: string): void {
  const idx = storeState.projects.findIndex((p) => p.id === projectId)
  if (idx < 0) return
  const nextProjects = [...storeState.projects]
  nextProjects[idx] = { ...nextProjects[idx]!, goal }
  recomputeDerived(nextProjects, storeState.activeProjectId)
}

export function updateOrchProjectNamingModelLocal(
  projectId: string,
  namingModel: OrchProjectNamingModel | null
): void {
  const idx = storeState.projects.findIndex((p) => p.id === projectId)
  if (idx < 0) return
  const nextProjects = [...storeState.projects]
  nextProjects[idx] = { ...nextProjects[idx]!, naming_model: namingModel }
  recomputeDerived(nextProjects, storeState.activeProjectId)
}

export async function renameOrchHubProject(projectId: string, name: string): Promise<void> {
  const trimmed = name.trim()
  if (!trimmed) return
  await orchFetchJson('hub/workspaces', {
    method: 'POST',
    omitProject: true,
    body: { action: 'rename', project_id: projectId, name: trimmed }
  })
  await refreshOrchHubWorkspaces()
}

export async function removeOrchHubProject(projectId: string): Promise<void> {
  await orchFetchJson('hub/workspaces', {
    method: 'POST',
    omitProject: true,
    body: { action: 'remove', project_id: projectId }
  })
  await refreshOrchHubWorkspaces()
}

export async function browseOrchHubDirectory(dirPath?: string): Promise<OrchBrowseDirResponse> {
  return orchFetchJson<OrchBrowseDirResponse>('hub/workspaces', {
    method: 'POST',
    omitProject: true,
    body: {
      action: 'browse_dir',
      ...(dirPath?.trim() ? { path: dirPath.trim() } : {})
    }
  })
}
