import { subscribeTranslationScope, translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { openStructuredAgentSessionProvisionalTab } from '@/lib/agent-session/launch/structured-agent-session-launch-surface'
import { dispatchWorkspaceTabCommand } from '@/lib/workspace/tabs/workspace-tab-commands'
import { closeWorkspaceBoard } from '@/components/sidebar/workspace-board/surface/workspace-board-open-state'
import { detectLanguage } from '../../../../shared/editor-language/editor-language-detect'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import {
  getOrchHubSnapshot,
  worktreeIdForOrchProject,
  type OrchHubProject
} from '../orch-bridge/orch-hub-store'
import {
  ensureCanonicalOrchMdFileIfMissing,
  getCanonicalOrchMdTemplate
} from '../orch-bridge/orch-fs-git-api'
import { applyOrchLayoutCommand } from '../orch-bridge/orch-layout-host'
import {
  bindOrchPendingTabInitialCommand,
  enqueuePendingOrchPtyInitialCommand,
  setOrchPendingTabCwd
} from '../orch-bridge/orch-pty-api'
import { orchFetchJson } from '../orch-bridge/orch-url'
import {
  formatOrchAgentTabTitle,
  mapOrchBackendToOrcaAgent,
  orchSessionId,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'
import type { OrchCenterViewKind } from './phase2/OrchInspectorPanel'

export type { OrchCenterViewKind }

export const OPEN_ORCH_ADD_PROJECT_EVENT = 'orch:open-add-project'
export const OPEN_ORCH_ASSIGNMENT_DETAIL_EVENT = 'orch:open-assignment-detail'
export const ORCH_VIEW_ENTITY_PREFIX = 'orch-view::'

export type OrchViewEditorLanguage =
  | 'orch-view-board'
  | 'orch-view-rubrics'
  | 'orch-view-mirror'
  | 'orch-view-log'

export type ParsedOrchCenterView = {
  kind: OrchCenterViewKind
  entityId: string
  targetId?: string
  assignmentId?: string
  title: string
  language: OrchViewEditorLanguage
}

const ORCH_VIEW_TITLES: Record<OrchCenterViewKind, string> = {
  board: 'Assignment Board',
  rubrics: 'Rubrics',
  mirror: 'Mirror',
  log: 'Message Log'
}

function agentTitle(member: OrchRosterMember, lng?: string) {
  const name = formatOrchAgentTabTitle(member)
  if (member.role === 'worker') return name.replace(/\((Fast|Deep)\)$/, (_, tier: string) =>
    '(' + translate('orch.terms.' + tier.toLowerCase(), tier, {lng}) + ')')
  if (member.alias && member.alias.trim()) return member.alias.trim()
  if (member.display && member.display !== member.id && member.display.toLowerCase() !== member.role) return member.display
  if (name.toLowerCase() === member.role) return translate('orch.terms.' + member.role, name, {lng})
  return name
}

// Update automatic names only. A manually renamed tab belongs to the user.
const unsubscribeTitles = subscribeTranslationScope(() => {
  const state = useAppStore.getState() as ReturnType<typeof useAppStore.getState> & {
    setTabCustomTitle?: (tabId: string, title: string) => void
  }
  for (const [workspace, tabs] of Object.entries(state.unifiedTabsByWorktree ?? {})) {
    for (const tab of tabs ?? []) {
      const tabAny = tab as typeof tab & { customTitle?: string }
      const view = parseOrchCenterViewEntityId(tab.entityId)
      let title = view?.title
      const old = tabAny.customTitle || tab.customLabel || tab.label
      if (view) {
        const defaults = [
          ORCH_VIEW_TITLES[view.kind],
          ...['en', 'zh', 'zh-CN', 'zh-Hant'].map((lng) =>
            translate('orch.tabBar.' + view.kind, ORCH_VIEW_TITLES[view.kind], { lng })
          )
        ]
        if (old && !defaults.includes(old)) continue
      } else if (tab.contentType === 'agent-session' && tab.entityId.startsWith('orch:')) {
        const project = getOrchHubSnapshot().projects.find(p => worktreeIdForOrchProject(p) === workspace)
        const member = project?.roster.find(m => tab.entityId === orchSessionId(project.id, m.id))
        if (!member) continue
        const base = formatOrchAgentTabTitle(member)
        if (old !== base && !['en', 'zh', 'zh-CN', 'zh-Hant'].some(lng => old === agentTitle(member, lng))) continue
        title = agentTitle(member)
      }
      if (!title || old === title) continue
      applyOrchLayoutCommand({ type: 'renameTab', workspace, tabId: tab.id, kind: 'custom', title })
      if (typeof state.setTabCustomLabel === 'function') {
        state.setTabCustomLabel(tab.id, title)
      }
      if (typeof state.setTabCustomTitle === 'function') {
        state.setTabCustomTitle(tab.id, title)
      }
    }
  }
})
if (import.meta.hot) import.meta.hot.dispose(unsubscribeTitles)

const ORCH_VIEW_LANGUAGES: Record<OrchCenterViewKind, OrchViewEditorLanguage> = {
  board: 'orch-view-board',
  rubrics: 'orch-view-rubrics',
  mirror: 'orch-view-mirror',
  log: 'orch-view-log'
}

export function isMobileShellViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 768
}

export function collapseMobileSidebarsIfNarrow(): void {
  if (!isMobileShellViewport()) return
  const state = useAppStore.getState()
  if (state.sidebarOpen) {
    useAppStore.setState({ sidebarOpen: false })
  }
  if (state.rightSidebarOpen) {
    state.setRightSidebarOpen(false)
  }
}

export function buildOrchCenterViewEntityId(
  kind: OrchCenterViewKind,
  targetId?: string,
  assignmentId?: string
): string {
  const cleanTarget = targetId?.trim() || ''
  const cleanAssignment = assignmentId?.trim() || ''
  if (kind === 'board') {
    return `${ORCH_VIEW_ENTITY_PREFIX}board`
  }
  if (kind === 'mirror') {
    const base = cleanTarget
      ? `${ORCH_VIEW_ENTITY_PREFIX}mirror:${cleanTarget}`
      : `${ORCH_VIEW_ENTITY_PREFIX}mirror`
    return cleanAssignment ? `${base}?assignment=${encodeURIComponent(cleanAssignment)}` : base
  }
  return cleanTarget
    ? `${ORCH_VIEW_ENTITY_PREFIX}${kind}:${cleanTarget}`
    : `${ORCH_VIEW_ENTITY_PREFIX}${kind}`
}

export function parseOrchCenterViewEntityId(entityId: string | null | undefined): ParsedOrchCenterView | null {
  if (!entityId || !entityId.startsWith(ORCH_VIEW_ENTITY_PREFIX)) {
    return null
  }
  const body = entityId.slice(ORCH_VIEW_ENTITY_PREFIX.length)
  const [pathPart = '', queryString = ''] = body.split('?')
  const colonIdx = pathPart.indexOf(':')
  const rawKind = (colonIdx >= 0 ? pathPart.slice(0, colonIdx) : pathPart).trim()
  if (
    rawKind !== 'board' &&
    rawKind !== 'rubrics' &&
    rawKind !== 'mirror' &&
    rawKind !== 'log'
  ) {
    return null
  }
  const rawTarget = colonIdx >= 0 ? pathPart.slice(colonIdx + 1).trim() : ''
  let assignmentId: string | undefined
  if (queryString) {
    try {
      const val = new URLSearchParams(queryString).get('assignment')?.trim()
      if (val) assignmentId = val
    } catch {
      // ignore malformed query parameter
    }
  }
  return {
    kind: rawKind,
    entityId,
    ...(rawTarget ? { targetId: rawTarget } : {}),
    ...(assignmentId ? { assignmentId } : {}),
    title: translate('orch.tabBar.' + rawKind, ORCH_VIEW_TITLES[rawKind]),
    language: ORCH_VIEW_LANGUAGES[rawKind]
  }
}

export function requestOpenOrchAddProjectModal(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_ORCH_ADD_PROJECT_EVENT))
  }
}

export function ensureOrchProjectActiveInStore(project: OrchHubProject): string {
  const worktreeId = worktreeIdForOrchProject(project)
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  if (state.activeWorktreeId !== worktreeId) {
    state.setActiveWorktree(worktreeId)
  }
  return worktreeId
}

function dismissWorkspaceBoardOverlay(): void {
  const storeState = useAppStore.getState() as {
    workspaceBoardOpen?: boolean
    setWorkspaceBoardOpen?: (open: boolean) => void
  }
  if (storeState.workspaceBoardOpen && typeof storeState.setWorkspaceBoardOpen === 'function') {
    storeState.setWorkspaceBoardOpen(false)
  }
  if (typeof window !== 'undefined') {
    closeWorkspaceBoard()
  }
}

export function openOrchAgentChatTab(
  project: OrchHubProject,
  member: OrchRosterMember,
  options?: { activate?: boolean; collapseMobileSidebars?: boolean }
): void {
  const worktreeId = ensureOrchProjectActiveInStore(project)
  if (options?.activate !== false) {
    dismissWorkspaceBoardOverlay()
  }
  if (options?.collapseMobileSidebars !== false) {
    collapseMobileSidebarsIfNarrow()
  }
  const sessionId = orchSessionId(project.id, member.id)
  const agent = mapOrchBackendToOrcaAgent(member.backend)
  const tab = openStructuredAgentSessionProvisionalTab({
    worktreeId,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    sessionId,
    agent,
    activate: options?.activate !== false
  })
  const title = agentTitle(member)
  applyOrchLayoutCommand({
    type: 'renameTab',
    workspace: worktreeId,
    tabId: tab.id,
    kind: 'custom',
    title
  })
  const state = useAppStore.getState()
  if (typeof state.setTabCustomTitle === 'function') {
    state.setTabCustomTitle(tab.id, title)
  }
}

export function openOrchAgentChatById(
  agentId: string,
  project?: OrchHubProject | null
): void {
  const targetProject = project ?? getOrchHubSnapshot().activeProject
  if (!targetProject || !agentId.trim()) return
  const cleanId = agentId.trim()
  const existing = targetProject.roster.find((m) => m.id === cleanId)
  const member: OrchRosterMember = existing ?? {
    id: cleanId,
    display: cleanId,
    role: cleanId === 'manager' ? 'manager' : cleanId.startsWith('critic') ? 'critic' : 'worker',
    group: cleanId === 'manager' ? 'manager' : 'workers',
    order_key: [1, 0, cleanId],
    tier: 'deep',
    status: 'idle',
    model: 'claude',
    backend: 'claude',
    effort: 'high',
    paired_with: '',
    unread: 0
  }
  openOrchAgentChatTab(targetProject, member)
}

export function focusOrOpenOrchPrimaryChatTab(project?: OrchHubProject | null): void {
  const targetProject = project ?? getOrchHubSnapshot().activeProject
  if (!targetProject) return
  const worktreeId = ensureOrchProjectActiveInStore(targetProject)
  collapseMobileSidebarsIfNarrow()
  const state = useAppStore.getState()
  const activeGroupId = state.activeGroupIdByWorktree[worktreeId]
  const groups = state.groupsByWorktree[worktreeId] ?? []
  const group = groups.find((g) => g.id === activeGroupId) ?? groups[0]
  const tabs = state.unifiedTabsByWorktree[worktreeId] ?? []
  const existingChat =
    tabs.find((t) => t.groupId === group?.id && t.contentType === 'agent-session') ??
    tabs.find((t) => t.contentType === 'agent-session')
  if (existingChat && typeof state.activateTab === 'function') {
    state.activateTab(existingChat.id, { worktreeId })
    return
  }
  const manager =
    targetProject.roster.find((m) => m.role === 'manager') ?? targetProject.roster[0]
  if (manager) {
    openOrchAgentChatTab(targetProject, manager)
  }
}

export type OrchBoardViewMode = 'dag' | 'kanban'

let requestedOrchBoardViewMode: { projectId: string; mode: OrchBoardViewMode } | null = null
const boardViewModeListeners = new Set<(req: { projectId: string; mode: OrchBoardViewMode }) => void>()
let pendingOrchBoardAssignmentId: { projectId: string; assignmentId: string } | null = null

export function requestOrchBoardViewMode(projectId: string, mode: OrchBoardViewMode): void {
  const payload = { projectId, mode }
  requestedOrchBoardViewMode = payload
  for (const listener of boardViewModeListeners) {
    listener(payload)
  }
}

export function consumeRequestedOrchBoardViewMode(projectId: string): OrchBoardViewMode | null {
  if (!requestedOrchBoardViewMode) return null
  if (requestedOrchBoardViewMode.projectId && requestedOrchBoardViewMode.projectId !== projectId) {
    return null
  }
  const mode = requestedOrchBoardViewMode.mode
  requestedOrchBoardViewMode = null
  return mode
}

export function subscribeRequestedOrchBoardViewMode(
  listener: (req: { projectId: string; mode: OrchBoardViewMode }) => void
): () => void {
  boardViewModeListeners.add(listener)
  return () => boardViewModeListeners.delete(listener)
}

export function requestOrchBoardAssignmentDetail(
  projectId: string,
  assignmentId: string
): void {
  const cleanAssignmentId = assignmentId.trim()
  if (!cleanAssignmentId) return
  pendingOrchBoardAssignmentId = { projectId, assignmentId: cleanAssignmentId }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(OPEN_ORCH_ASSIGNMENT_DETAIL_EVENT, {
        detail: { assignmentId: cleanAssignmentId, projectId }
      })
    )
  }
}

export function consumePendingOrchBoardAssignmentId(projectId: string): string | null {
  if (!pendingOrchBoardAssignmentId) return null
  if (
    pendingOrchBoardAssignmentId.projectId &&
    pendingOrchBoardAssignmentId.projectId !== projectId
  ) {
    return null
  }
  const assignmentId = pendingOrchBoardAssignmentId.assignmentId
  pendingOrchBoardAssignmentId = null
  return assignmentId
}

export function openOrchCenterViewTab(
  kind: OrchCenterViewKind,
  options?: {
    project?: OrchHubProject | null
    targetId?: string
    assignmentId?: string
    targetGroupId?: string
    activate?: boolean
    boardViewMode?: OrchBoardViewMode
  }
): string | null {
  const targetProject = options?.project ?? getOrchHubSnapshot().activeProject
  if (!targetProject) return null
  const boardAssignmentId =
    kind === 'board' ? (options?.assignmentId?.trim() || options?.targetId?.trim() || '') : ''
  if (kind === 'board') {
    if (options?.boardViewMode) {
      requestOrchBoardViewMode(targetProject.id, options.boardViewMode)
    } else if (boardAssignmentId) {
      requestOrchBoardViewMode(targetProject.id, 'dag')
    }
    if (boardAssignmentId) {
      requestOrchBoardAssignmentDetail(targetProject.id, boardAssignmentId)
    }
  }
  const worktreeId = ensureOrchProjectActiveInStore(targetProject)
  if (options?.activate !== false) {
    dismissWorkspaceBoardOverlay()
    collapseMobileSidebarsIfNarrow()
  }

  const state = useAppStore.getState()
  const resolvedGroupId =
    options?.targetGroupId ??
    state.activeGroupIdByWorktree[worktreeId] ??
    state.groupsByWorktree[worktreeId]?.[0]?.id

  // When opening a top-level view without a specific targetId (or always for 'board', which is a singleton view per project),
  // reuse an already-open tab of the same kind in the target group.
  if (((!options?.targetId && !options?.assignmentId) || kind === 'board') && resolvedGroupId) {
    const tabsInGroup = (state.unifiedTabsByWorktree[worktreeId] ?? []).filter(
      (t) => t.groupId === resolvedGroupId && t.contentType === 'editor'
    )
    const matching = tabsInGroup.find(
      (t) => parseOrchCenterViewEntityId(t.entityId)?.kind === kind
    )
    if (matching && typeof state.activateTab === 'function') {
      const localizedTitle = translate('orch.tabBar.' + kind, ORCH_VIEW_TITLES[kind])
      applyOrchLayoutCommand({
        type: 'renameTab',
        workspace: worktreeId,
        tabId: matching.id,
        kind: 'custom',
        title: localizedTitle
      })
      if (typeof state.setTabCustomTitle === 'function') {
        state.setTabCustomTitle(matching.id, localizedTitle)
      }
      if (typeof state.setTabCustomLabel === 'function') {
        state.setTabCustomLabel(matching.id, localizedTitle)
      }
      if (options?.activate !== false) {
        state.activateTab(matching.id, { worktreeId })
      }
      return matching.entityId
    }
  }

  const entityId = buildOrchCenterViewEntityId(kind, options?.targetId, options?.assignmentId)
  const parsed = parseOrchCenterViewEntityId(entityId)!
  const opened = state.openFile(
    {
      filePath: entityId,
      relativePath: parsed.title,
      worktreeId,
      language: parsed.language,
      readOnly: true,
      mode: 'edit'
    },
    {
      preview: false,
      targetGroupId: options?.targetGroupId,
      selection: options?.activate === false ? 'none' : 'focus',
      suppressActiveRuntimeFallback: true
    }
  )

  const syncCustomTitle = () => {
    const latest = useAppStore.getState()
    const matchingTabs = (latest.unifiedTabsByWorktree[worktreeId] ?? []).filter(
      (t) => t.contentType === 'editor' && t.entityId === entityId
    )
    for (const tab of matchingTabs) {
      applyOrchLayoutCommand({
        type: 'renameTab',
        workspace: worktreeId,
        tabId: tab.id,
        kind: 'custom',
        title: parsed.title
      })
      if (typeof latest.setTabCustomTitle === 'function') {
        latest.setTabCustomTitle(tab.id, parsed.title)
      }
    }
  }
  syncCustomTitle()
  queueMicrotask(syncCustomTitle)

  return typeof opened === 'string' ? opened : entityId
}

export function openOrchWorkspaceFileTab(
  relPath: string,
  options?: {
    project?: OrchHubProject | null
    preview?: boolean
    targetGroupId?: string
  }
): void {
  const targetProject = options?.project ?? getOrchHubSnapshot().activeProject
  const trimmed = relPath.trim()
  if (!targetProject || !trimmed) return
  const worktreeId = ensureOrchProjectActiveInStore(targetProject)
  collapseMobileSidebarsIfNarrow()

  const wsRoot = targetProject.workspace.replace(/\/+$/, '')
  const isAlreadyInsideRoot = Boolean(wsRoot) && trimmed.startsWith(`${wsRoot}/`)
  const cleanRel = isAlreadyInsideRoot
    ? trimmed.slice(wsRoot.length + 1)
    : trimmed.replace(/^\.\/+/, '').replace(/^\/+/, '')
  const fullPath = isAlreadyInsideRoot
    ? trimmed
    : wsRoot
      ? `${wsRoot}/${cleanRel}`
      : cleanRel

  const openNow = () => {
    void useAppStore.getState().openFile(
      {
        filePath: fullPath,
        relativePath: cleanRel,
        worktreeId,
        language: detectLanguage(cleanRel),
        mode: 'edit'
      },
      {
        preview: options?.preview ?? false,
        focusEditor: true,
        targetGroupId: options?.targetGroupId,
        suppressActiveRuntimeFallback: true
      }
    )
  }

  if (getCanonicalOrchMdTemplate(cleanRel)) {
    void ensureCanonicalOrchMdFileIfMissing(targetProject.id, cleanRel)
      .catch(() => {})
      .finally(openNow)
    return
  }

  openNow()
}

export function parseOrchChatSessionTarget(
  sessionId: string | null | undefined
): { projectId: string; agentId: string } | null {
  if (!sessionId) return null
  const match = /(?:^|:)orch:([^:]+):([^:]+)$/.exec(sessionId.trim())
  if (!match) return null
  return { projectId: match[1]!, agentId: match[2]! }
}

type RecentResolvedAgentTerminalTarget = {
  sessionId: string
  worktreeId?: string | null
  projectId: string
  agentId: string
  cwd?: string
  ts: number
}

let recentResolvedAgentTerminal: RecentResolvedAgentTerminalTarget | null = null

export function resolveOrchTerminalTargetForSession(
  sessionId: string | null | undefined,
  worktreeId?: string | null
): { project: OrchHubProject | null; cwd?: string; agentId?: string } {
  const snap = getOrchHubSnapshot()
  const parsed = parseOrchChatSessionTarget(sessionId)
  const project =
    (parsed ? snap.projects.find((p) => p.id === parsed.projectId) : undefined) ??
    (worktreeId
      ? snap.projects.find(
          (p) => worktreeIdForOrchProject(p) === worktreeId || p.workspace === worktreeId
        )
      : undefined) ??
    snap.activeProject ??
    null
  const targetPid = parsed?.projectId ?? project?.id ?? ''
  const agentId = parsed?.agentId || getFocusedOrchAgentId(project) || undefined
  const rawAgents = targetPid
    ? ((snap.stateSnapshotsByProject[targetPid]?.agents ?? {}) as Record<
        string,
        Record<string, unknown>
      >)
    : {}
  const rawAgentCwd =
    agentId && typeof rawAgents[agentId]?.cwd === 'string'
      ? (rawAgents[agentId]!.cwd as string).trim()
      : ''
  const cwd = rawAgentCwd || project?.workspace?.trim() || undefined
  if (sessionId && targetPid && agentId) {
    recentResolvedAgentTerminal = {
      sessionId,
      worktreeId,
      projectId: targetPid,
      agentId,
      cwd,
      ts: Date.now()
    }
  }
  return { project, ...(cwd ? { cwd } : {}), ...(agentId ? { agentId } : {}) }
}

function buildFallbackOrchCliResumeCommand(backend: string, sessionId: string): string | undefined {
  const cleanBackend = backend.trim().toLowerCase()
  const cleanSid = sessionId.trim()
  if (!cleanBackend || !cleanSid) return undefined
  const quotedSid = `'${cleanSid.replace(/'/g, "'\\''")}'`
  if (cleanBackend === 'codex') return `codex resume ${quotedSid}`
  if (cleanBackend === 'opencode') return `opencode --session ${quotedSid}`
  return `${cleanBackend} --resume ${quotedSid}`
}

export async function openOrchAgentTerminalCopyTab(
  sessionId: string | null | undefined,
  worktreeId?: string | null
): Promise<void> {
  const target = resolveOrchTerminalTargetForSession(sessionId, worktreeId)
  recentResolvedAgentTerminal = null
  const project = target.project
  const projectId = project?.id
  const agentId = target.agentId

  if (!projectId || !agentId) {
    openOrchTerminalTab(project, target.cwd ? { cwd: target.cwd } : undefined)
    return
  }

  const snap = getOrchHubSnapshot()
  const rawAgent = (
    snap.stateSnapshotsByProject[projectId]?.agents as Record<string, Record<string, unknown>> | undefined
  )?.[agentId]
  const rosterMember = project?.roster.find((m) => m.id === agentId)

  let cwd = target.cwd
  let initialCommand: string | undefined
  let display = rosterMember?.alias || rosterMember?.display || agentId
  let backend = rosterMember?.backend || (typeof rawAgent?.backend === 'string' ? rawAgent.backend : '')

  try {
    const res = await orchFetchJson<{
      ok?: boolean
      agent?: string
      display?: string
      backend?: string
      cwd?: string
      session_id?: string
      command?: string
    }>('agent-terminal', {
      project: projectId,
      query: { agent: agentId }
    })
    if (typeof res?.cwd === 'string' && res.cwd.trim()) {
      cwd = res.cwd.trim()
    }
    if (typeof res?.display === 'string' && res.display.trim()) {
      display = res.display.trim()
    }
    if (typeof res?.backend === 'string' && res.backend.trim()) {
      backend = res.backend.trim()
    }
    if (typeof res?.command === 'string' && res.command.trim()) {
      initialCommand = res.command.trim()
    } else if (typeof res?.session_id === 'string' && res.session_id.trim() && backend) {
      initialCommand = buildFallbackOrchCliResumeCommand(backend, res.session_id)
    }
  } catch {
    const fallbackSid =
      (typeof rawAgent?.session_id === 'string' && rawAgent.session_id) ||
      (typeof (rawAgent?.session as Record<string, unknown> | undefined)?.id === 'string'
        ? String((rawAgent?.session as Record<string, unknown>).id)
        : '')
    if (fallbackSid && backend) {
      initialCommand = buildFallbackOrchCliResumeCommand(backend, fallbackSid)
    }
  }

  const title = backend ? `${display} (${backend})` : display
  openOrchTerminalTab(project, {
    ...(cwd ? { cwd } : {}),
    ...(initialCommand ? { initialCommand } : {}),
    ...(title ? { title } : {})
  })
}

export function openOrchTerminalTab(
  project?: OrchHubProject | null,
  options?: { cwd?: string; initialCommand?: string; title?: string }
): void {
  const targetProject = project ?? getOrchHubSnapshot().activeProject
  // Seamlessly route synchronous tab-bar CLI fork (`runNativeChatCliFork`) calls that just called `resolveOrchTerminalTargetForSession`.
  if (
    !options?.initialCommand &&
    !options?.title &&
    recentResolvedAgentTerminal &&
    Date.now() - recentResolvedAgentTerminal.ts < 50 &&
    targetProject &&
    recentResolvedAgentTerminal.projectId === targetProject.id &&
    (!options?.cwd || options.cwd === recentResolvedAgentTerminal.cwd)
  ) {
    const pending = recentResolvedAgentTerminal
    recentResolvedAgentTerminal = null
    void openOrchAgentTerminalCopyTab(pending.sessionId, pending.worktreeId)
    return
  }

  const worktreeId = targetProject
    ? ensureOrchProjectActiveInStore(targetProject)
    : useAppStore.getState().activeWorktreeId
  dismissWorkspaceBoardOverlay()
  collapseMobileSidebarsIfNarrow()
  if (!worktreeId) return
  const requestedCwd = options?.cwd?.trim() || targetProject?.workspace?.trim() || ''
  const requestedCommand = options?.initialCommand?.trim() || ''
  const requestedTitle = options?.title?.trim() || ''
  const state = useAppStore.getState()
  const beforeTabIds = new Set((state.tabsByWorktree?.[worktreeId] ?? []).map((t) => t.id))
  const groupId =
    state.activeGroupIdByWorktree[worktreeId] ??
    state.groupsByWorktree[worktreeId]?.[0]?.id ??
    state.ensureWorktreeRootGroup?.(worktreeId)
  if (groupId) {
    // Queue before creating the tab so synchronous or tabId-mismatched pty.spawn / attachPane calls always consume it.
    const queuedCommandId = requestedCommand
      ? enqueuePendingOrchPtyInitialCommand(requestedCommand, {
          worktreeId,
          cwd: requestedCwd || undefined
        })
      : -1
    let appliedTabId: string | null = null
    const assignCreatedTabMetadata = () => {
      const current = useAppStore.getState()
      const created = (current.tabsByWorktree?.[worktreeId] ?? []).find(
        (t) => !beforeTabIds.has(t.id)
      )
      if (!created || appliedTabId === created.id) return
      appliedTabId = created.id
      if (requestedCwd) {
        setOrchPendingTabCwd(created.id, requestedCwd)
        if (current.pendingInitialCwdByTabId?.[created.id] !== requestedCwd) {
          useAppStore.setState((curr) => ({
            pendingInitialCwdByTabId: {
              ...curr.pendingInitialCwdByTabId,
              [created.id]: requestedCwd
            }
          }))
        }
      }
      if (queuedCommandId >= 0) {
        bindOrchPendingTabInitialCommand(created.id, queuedCommandId)
      }
      if (requestedTitle) {
        applyOrchLayoutCommand({
          type: 'renameTab',
          workspace: worktreeId,
          tabId: created.id,
          kind: 'custom',
          title: requestedTitle
        })
        if (typeof current.setTabCustomTitle === 'function') {
          current.setTabCustomTitle(created.id, requestedTitle)
        }
        if (typeof current.setTabCustomLabel === 'function') {
          current.setTabCustomLabel(created.id, requestedTitle)
        }
      }
    }
    const opened = state.openNewTerminalTabInActiveWorkspace(groupId)
    assignCreatedTabMetadata()
    void Promise.resolve(opened).then(assignCreatedTabMetadata)
  }
}

export function openOrchInspectorSidebar(): void {
  const state = useAppStore.getState()
  if (isMobileShellViewport() && state.sidebarOpen) {
    useAppStore.setState({ sidebarOpen: false })
  }
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  state.setRightSidebarOpen(true)
  state.setRightSidebarTab('orch-inspector')
}

export function getFocusedOrchAgentId(project: OrchHubProject | null): string | null {
  if (!project) return null
  const worktreeId = worktreeIdForOrchProject(project)
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal' || state.activeWorktreeId !== worktreeId) {
    return null
  }
  const activeGroupId = state.activeGroupIdByWorktree[worktreeId]
  const groups = state.groupsByWorktree[worktreeId] ?? []
  const group = groups.find((g) => g.id === activeGroupId) ?? groups[0]
  const activeTabId = group?.activeTabId
  if (!activeTabId) return null
  const tabs = state.unifiedTabsByWorktree[worktreeId] ?? []
  const tab = tabs.find((t) => t.id === activeTabId)
  if (!tab || tab.contentType !== 'agent-session' || !tab.entityId) return null
  const prefix = `orch:${project.id}:`
  return tab.entityId.startsWith(prefix) ? tab.entityId.slice(prefix.length) : null
}

export function getFocusedOrchCenterViewKind(
  project?: OrchHubProject | null
): OrchCenterViewKind | null {
  const targetProject = project === undefined ? getOrchHubSnapshot().activeProject : project
  if (!targetProject) return null
  const worktreeId = worktreeIdForOrchProject(targetProject)
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal' || state.activeWorktreeId !== worktreeId) {
    return null
  }
  const activeGroupId = state.activeGroupIdByWorktree[worktreeId]
  const groups = state.groupsByWorktree[worktreeId] ?? []
  const group = groups.find((g) => g.id === activeGroupId) ?? groups[0]
  const activeTabId = group?.activeTabId
  if (activeTabId) {
    const tabs = state.unifiedTabsByWorktree[worktreeId] ?? []
    const tab = tabs.find((t) => t.id === activeTabId)
    if (tab) {
      if (tab.contentType !== 'editor') return null
      return parseOrchCenterViewEntityId(tab.entityId)?.kind ?? null
    }
  }
  if (state.activeTabTypeByWorktree[worktreeId] !== 'editor') {
    return null
  }
  const activeFileId = state.activeFileIdByWorktree[worktreeId]
  return parseOrchCenterViewEntityId(activeFileId)?.kind ?? null
}

/** Close any open unified tabs across all tab groups of a project's worktree for the given agent IDs. */
export function closeOrchAgentTabs(projectId: string, agentIds: readonly string[]): void {
  const cleanProjectId = projectId.trim()
  const cleanAgentIds = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))]
  if (!cleanProjectId || cleanAgentIds.length === 0) return

  const targetEntityIds = new Set(cleanAgentIds.map((aid) => orchSessionId(cleanProjectId, aid)))
  const state = useAppStore.getState()
  const project = getOrchHubSnapshot().projects.find((p) => p.id === cleanProjectId)
  const expectedWorktreeId = project ? worktreeIdForOrchProject(project) : null

  const targets: Array<{ worktreeId: string; tabId: string; isPinned?: boolean }> = []
  for (const [worktreeId, tabs] of Object.entries(state.unifiedTabsByWorktree ?? {})) {
    if (
      expectedWorktreeId &&
      worktreeId !== expectedWorktreeId &&
      !worktreeId.startsWith(`${cleanProjectId}::`)
    ) {
      continue
    }
    for (const tab of tabs ?? []) {
      if (targetEntityIds.has(tab.entityId)) {
        targets.push({ worktreeId, tabId: tab.id, isPinned: tab.isPinned })
      }
    }
  }

  for (const { worktreeId, tabId, isPinned } of targets) {
    if (!isPinned) {
      try {
        dispatchWorkspaceTabCommand({
          type: 'close',
          target: { kind: 'tab', worktreeId, tabId },
          skipEmptyCheck: true
        })
      } catch {
        // Fall through to direct store close below when store is partially mocked.
      }
    }
    const latest = useAppStore.getState()
    const stillOpen = (latest.unifiedTabsByWorktree?.[worktreeId] ?? []).some((t) => t.id === tabId)
    if (stillOpen) {
      if (typeof latest.closeUnifiedTab === 'function') {
        latest.closeUnifiedTab(tabId, {
          preserveWorktreeSelection: true,
          recordInteraction: false
        })
      } else if (typeof latest.closeTab === 'function') {
        latest.closeTab(tabId, { recordInteraction: false })
      }
    }
  }
}
