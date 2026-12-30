import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { getUiLanguageTag } from '@/i18n/i18n'
import type { PreloadApi } from '../../../../preload/api-types'
import { AGENT_CLI_UPDATE_RUNTIME_CAPABILITY } from '../../../../shared/agent-launch/installation/agent-cli-update'
import { MANAGED_RUNTIME_INSTALL_RUNTIME_CAPABILITY } from '../../../../shared/agent-launch/installation/managed-runtime-install'
import type { AgentChatPermissionMode } from '../../../../shared/agent-launch/permissions/agent-chat-permission-mode'
import { AGENT_CHAT_PERMISSION_MODE_OPTION_ID } from '../../../../shared/agent-launch/permissions/agent-chat-permission-mode-option-id'
import {
  AGENT_SESSION_COHERENT_MODEL_CATALOG_CAPABILITY,
  STRUCTURED_AGENT_SESSION_AVAILABILITY_RUNTIME_CAPABILITY,
  STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY
} from '../../../../shared/agent-session/capabilities/structured-agent-session-surface-capabilities'
import {
  AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY,
  AGENT_SESSION_PERMISSION_OWN_RUNTIME_CAPABILITY
} from '../../../../shared/agent-session/options/permissions/agent-session-permission-modes-capability'
import type { AgentSessionContextUsage } from '../../../../shared/agent-session/conversation-context/agent-session-context-usage'
import type { SessionOptionDescriptor } from '../../../../shared/native-chat/input/native-chat-session-options'
import {
  formatOrchSendMessageBody,
  isOrchSendMessageToolName,
  parseOrchSendMessageInput
} from '../../../../shared/native-chat/tools/native-chat-tool-line-label'
import {
  decodeAgentSessionQuestionAnswers
} from '../../../../shared/agent-session/requests/prompts/agent-session-question-answer'
import {
  decodeQuestionOptionId
} from '../../../../shared/agent-session/requests/prompts/question-option-id'
import type {
  AgentSessionAgentsResult,
  AgentSessionRegisteredAgent
} from '../../../../shared/agent-session/agent-discovery/agent-session-registered-agents'
import type { StructuredAgentSessionStagedTargetSelection } from '../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch'
import type {
  AgentSessionCommandsResult,
  AgentSessionHistoryPage,
  AgentSessionHistoryResult,
  AgentSessionLatestTurn,
  AgentSessionModelCatalogResult,
  AgentSessionMutationResult,
  AgentSessionOptionChoice,
  AgentSessionSlashCommand,
  AgentSessionStatusEvent,
  AgentSessionStatusSummary,
  AgentSessionSubscribeEvent
} from '../../../../shared/agent-session/agent-session-wire'
import type { RuntimeFileListResult } from '../../../../shared/file-listing/runtime-file-list'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { projectAgentSessionConversationOutline } from '../../../../shared/agent-session/view/messages/agent-session-conversation-outline'
import type {
  AgentSessionQueuedMessage,
  AgentSessionQueuePause
} from '../../../../shared/agent-session/requests/agent-session-queued-message-wire'
import { agentSessionSendBodyFingerprint } from '../../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import type { AgentSessionModelOption } from '../../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import type { AgentSessionOptionsResult } from '../../../../shared/agent-session/options/protocol/agent-session-options-result'
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_PROTOCOL_VERSION
} from '../../../../shared/remote-runtime/protocol/protocol-version'
import type {
  RuntimeRpcResponse
} from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type { RuntimeStatus } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { noopUnsubscribe } from '../preload-api/web-storage'
import {
  dispatchOrchFsChangedFromWs,
  createOrchFileApi,
  createOrchGitApi,
  getWatchedRelPathsForProject,
  registerOrchWsFileWatchPusher
} from './orch-fs-git-api'
import {
  applyLiveAgentStatusDiff,
  getOrchHubSnapshot,
  isOrchUnreadEligibleRole,
  refreshOrchProjectState,
  registerOrchOptimisticGateChecker,
  registerOrchUnreadNormalizer,
  resyncOrchNeedsYouIndicators,
  subscribeOrchHubStore,
  worktreeIdForOrchProject
} from './orch-hub-store'
import {
  buildOrchAgentMessageSource,
  resolveOrchInputAttribution,
  stripRedundantSenderLeadLine
} from '../orch-ui/OrchInputAttribution'
import {
  mapOrcaAgentToOrchBackend,
  mapOrchBackendToOrcaAgent,
  orchSessionId,
  parseOrchSessionId
} from './orch-roster'
import type { AntigravityAccountState } from '../../../../shared/agent-accounts/antigravity/antigravity-account-types'
import type {
  ClaudeRateLimitAccountsState,
  CodexRateLimitAccountsState
} from '../../../../shared/agent-accounts/managed-account-types'
import {
  clearOrchModelsCache,
  createOrchSkillsPreloadApi,
  fetchOrchAccounts,
  fetchOrchModels,
  fetchOrchSkills,
  switchOrchCliAccount,
  type OrchModelEntry
} from './orch-skills-accounts-api'
import {
  agentLaunchSettingsMutationUpdates,
  type AgentLaunchSettingsMutation
} from '../../../../shared/agent-launch/choices/agent-launch-settings'
import {
  applyOrchLayoutCommand,
  applyOrchRenameTabsCommand,
  bindOrchLayoutLeafPty,
  getOrchPublishedLayouts,
  subscribeOrchLayout
} from './orch-layout-host'
import { getSharedOrchPtyApi, orchPanePtyId } from './orch-pty-api'
import {
  orchApiUrl,
  orchFetchJson,
  orchWsUrl,
  sendOrchCommand
} from './orch-url'

type OrchWireCursor = { epoch: number | string; seq: number }

type OrchWireEvent = {
  agent?: string
  kind?: string
  type?: string
  cursor?: OrchWireCursor
  seq?: number
  turn?: string
  turn_id?: string
  block_id?: string
  message_id?: string
  role?: string
  sender?: string
  sender_role?: string
  text?: string
  body?: string
  reminders?: string[]
  label?: string
  tool?: string
  tool_id?: string
  name?: string
  call?: string
  call_id?: string
  input?: unknown
  status?: string
  output_head?: string
  blob_sha256?: string
  byte_length?: number
  duration_ms?: number
  at?: number
  gate_id?: string
  question?: string
  options?: string[]
  message_status?: string
  insert_turn?: string
  sent_at?: number
  taken_at?: number
  delivery_state?: 'queued' | 'steering' | 'sent'
}

type OrchSendMessageMeta = {
  callKey: string
  to: string
  body: string
  bodyTruncated: boolean
  review: boolean
  criticInstructions: string
  skills: string[]
  messageId?: string
  turnKey?: string
  observedAt: number
  rawToolOutput?: string
}

type SessionState = {
  sessionId: string
  projectId: string
  agentId: string
  epoch: string
  fence: number
  latestSeq: number
  wireLatestSeq: number
  isWorking: boolean
  isShown: boolean
  hasOlder: boolean
  hasOlderWs: boolean
  hasOlderLive: boolean
  oldestLineIndex: number | null
  liveTailLoaded: boolean
  liveTailPromise: Promise<void> | null
  itemsById: Map<string, AgentJournalRenderItem>
  localEchoItems: Map<string, AgentJournalRenderItem>
  appliedWireSeqs: Set<string>
  assistantSegmentByTurn: Map<string, number>
  turnOpenerByTurn: Map<string, string>
  optimisticPermissionMode: AgentChatPermissionMode | null
  submissions: AgentJournalSubmission[]
  queuedMessages: AgentJournalQueuedDraft[]
  pendingInputIds: Set<string>
  lastKnownPaused: boolean
  blobByItemId: Map<string, string>
  sendMessageMetaByItemId: Map<string, OrchSendMessageMeta>
  subscribers: Map<number, (frame: AgentSessionSubscribeEvent) => void>
  wsSubId: number
  pendingBeforeResolvers: Array<(page: AgentSessionHistoryPage) => void>
  commands: AgentSessionSlashCommand[]
  stagedTargetSelection: StructuredAgentSessionStagedTargetSelection | null
}

type AgentJournalQueuedDraft = AgentSessionQueuedMessage & {
  rawText: string
  skillNames: string[]
  orchMessageId?: string
  createdAt: number
}

type ProjectWsHub = {
  projectId: string
  clientId: string
  ws: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  nextSubId: number
  sessionsByAgent: Map<string, SessionState>
}

const projectHubs = new Map<string, ProjectWsHub>()
const statusSubscribers = new Set<(ev: AgentSessionStatusEvent) => void>()
let nextLocalSubToken = 1

const SEQUENCE_BASE_OFFSET = 1_000_000
const CHAT_SEEN_STORAGE_KEY = 'orch.v2.chatSeen.v1'

export type OrchChatSeenEntry = {
  seenUnreadBaseline: number
  seenInboxMaxSeq?: number
  seenSeq: number
  seenAt: number
}

type OrchOptimisticProjectState = {
  closedGateIds: readonly string[]
  clearedDiscussionRevByAgent: Readonly<Record<string, number>>
}

const EMPTY_OPTIMISTIC_PROJECT_STATE: OrchOptimisticProjectState = {
  closedGateIds: [],
  clearedDiscussionRevByAgent: {}
}

const optimisticStateByProject = new Map<string, OrchOptimisticProjectState>()
const optimisticListeners = new Set<() => void>()

function emitOptimisticGateState(): void {
  for (const listener of optimisticListeners) {
    listener()
  }
}

export function subscribeOrchOptimisticGateState(listener: () => void): () => void {
  optimisticListeners.add(listener)
  return () => optimisticListeners.delete(listener)
}

export function getOrchOptimisticGateState(projectId?: string): OrchOptimisticProjectState {
  if (!projectId) return EMPTY_OPTIMISTIC_PROJECT_STATE
  return optimisticStateByProject.get(projectId) ?? EMPTY_OPTIMISTIC_PROJECT_STATE
}

export function useOrchOptimisticGateState(projectId?: string): OrchOptimisticProjectState {
  return useSyncExternalStore(
    subscribeOrchOptimisticGateState,
    () => getOrchOptimisticGateState(projectId),
    () => getOrchOptimisticGateState(projectId)
  )
}

export function isOrchGateOptimisticallyClosed(projectId: string, gateId: string): boolean {
  if (!projectId || !gateId) return false
  return getOrchOptimisticGateState(projectId).closedGateIds.includes(gateId)
}

export function isOrchDiscussionOptimisticallyCleared(
  projectId: string,
  agentId: string,
  currentSnapRev?: number
): boolean {
  if (!projectId || !agentId) return false
  const clearedRev = getOrchOptimisticGateState(projectId).clearedDiscussionRevByAgent[agentId]
  if (clearedRev === undefined) return false
  if (typeof currentSnapRev === 'number' && currentSnapRev > clearedRev) {
    return false
  }
  return true
}

function resolveSessionQuestionItemsForGates(projectId: string, gateIds: readonly string[]): void {
  const hub = projectHubs.get(projectId)
  if (!hub || gateIds.length === 0) return
  for (const session of hub.sessionsByAgent.values()) {
    const updatedItems: AgentJournalRenderItem[] = []
    for (const gateId of gateIds) {
      if (!gateId) continue
      const itemId = `question:${gateId}`
      const existing = session.itemsById.get(itemId)
      if (!existing || existing.body.kind !== 'question') continue
      if (existing.body.resolution.state === 'resolved') continue
      const updated: AgentJournalRenderItem = {
        ...existing,
        revision: existing.revision + 1,
        body: {
          ...existing.body,
          resolution: {
            state: 'resolved',
            selectedOptionId: '0',
            resolvedBy: 'user',
            resolvedAt: Date.now(),
            delivered: true
          }
        }
      }
      session.itemsById.set(itemId, updated)
      updatedItems.push(updated)
    }
    if (updatedItems.length > 0) {
      emitBatchToSession(session, updatedItems)
    }
  }
}

export function markOrchGatesOptimisticallyClosed(
  projectId: string,
  gateIds: readonly string[]
): void {
  if (!projectId) return
  const cleanIds = gateIds.map((g) => g.trim()).filter(Boolean)
  if (cleanIds.length === 0) return
  const current = getOrchOptimisticGateState(projectId)
  const merged = Array.from(new Set([...current.closedGateIds, ...cleanIds]))
  optimisticStateByProject.set(projectId, {
    ...current,
    closedGateIds: merged
  })
  resolveSessionQuestionItemsForGates(projectId, cleanIds)
  emitOptimisticGateState()
  resyncOrchNeedsYouIndicators()
}

export function markOrchDiscussionOptimisticallyCleared(
  projectId: string,
  agentId: string,
  gateIds: readonly string[] = []
): void {
  if (!projectId || !agentId) return
  const rawSnap = getOrchHubSnapshot().stateSnapshotsByProject[projectId]
  const currentRev = typeof rawSnap?.rev === 'number' ? rawSnap.rev : 0
  const current = getOrchOptimisticGateState(projectId)
  const cleanGateIds = gateIds.map((g) => g.trim()).filter(Boolean)
  const mergedGates = Array.from(new Set([...current.closedGateIds, ...cleanGateIds]))
  optimisticStateByProject.set(projectId, {
    closedGateIds: mergedGates,
    clearedDiscussionRevByAgent: {
      ...current.clearedDiscussionRevByAgent,
      [agentId]: currentRev
    }
  })
  if (cleanGateIds.length > 0) {
    resolveSessionQuestionItemsForGates(projectId, cleanGateIds)
  }
  emitOptimisticGateState()
  resyncOrchNeedsYouIndicators()
}

export function clearOrchDiscussionOptimisticOverride(projectId: string, agentId: string): void {
  if (!projectId || !agentId) return
  const current = optimisticStateByProject.get(projectId)
  if (!current || !(agentId in current.clearedDiscussionRevByAgent)) return
  const nextCleared = { ...current.clearedDiscussionRevByAgent }
  delete nextCleared[agentId]
  optimisticStateByProject.set(projectId, {
    ...current,
    clearedDiscussionRevByAgent: nextCleared
  })
  emitOptimisticGateState()
  resyncOrchNeedsYouIndicators()
}

registerOrchOptimisticGateChecker({
  isGateClosed: isOrchGateOptimisticallyClosed,
  isDiscussionCleared: isOrchDiscussionOptimisticallyCleared
})

function reconcileOptimisticGateStateWithStore(): void {
  const snap = getOrchHubSnapshot()
  if (snap.loading) {
    if (optimisticStateByProject.size > 0) {
      optimisticStateByProject.clear()
      emitOptimisticGateState()
    }
    return
  }
  let changed = false
  for (const [projectId, opt] of Array.from(optimisticStateByProject.entries())) {
    const rawState = snap.stateSnapshotsByProject[projectId]
    if (!rawState) continue
    const gates =
      rawState.gates && typeof rawState.gates === 'object'
        ? (rawState.gates as Record<string, Record<string, unknown>>)
        : {}
    const discussions =
      rawState.discussions && typeof rawState.discussions === 'object'
        ? (rawState.discussions as Record<string, Record<string, unknown>>)
        : {}

    // Retire gate IDs once server snapshot confirms they are closed or removed
    const nextClosedGates = opt.closedGateIds.filter((gid) => {
      const g = gates[gid]
      if (!g) return false
      const serverClosed =
        Boolean(g.closed) || (typeof g.resolution === 'string' && g.resolution.trim().length > 0)
      return !serverClosed
    })

    // Retire discussion overrides once server snapshot confirms discussion is no longer open
    const nextClearedDisc: Record<string, number> = {}
    let discChanged = false
    for (const [agentId, clearedRev] of Object.entries(opt.clearedDiscussionRevByAgent)) {
      const d = discussions[agentId]
      const stillOpenOnServer = Boolean(d && d.phase === 'open')
      const currentRev = typeof rawState.rev === 'number' ? rawState.rev : 0
      if (stillOpenOnServer && currentRev <= clearedRev) {
        nextClearedDisc[agentId] = clearedRev
      } else {
        discChanged = true
      }
    }

    if (nextClosedGates.length !== opt.closedGateIds.length || discChanged) {
      changed = true
      if (nextClosedGates.length === 0 && Object.keys(nextClearedDisc).length === 0) {
        optimisticStateByProject.delete(projectId)
      } else {
        optimisticStateByProject.set(projectId, {
          closedGateIds: nextClosedGates,
          clearedDiscussionRevByAgent: nextClearedDisc
        })
      }
    }
  }
  if (changed) {
    emitOptimisticGateState()
  }
}

export function resetOrchOptimisticGateStateForTests(): void {
  optimisticStateByProject.clear()
  emitOptimisticGateState()
}

function readSeenMap(): Record<string, OrchChatSeenEntry> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {}
    const raw = window.localStorage.getItem(CHAT_SEEN_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, OrchChatSeenEntry>
  } catch {
    return {}
  }
}

function writeSeenMap(next: Record<string, OrchChatSeenEntry>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(CHAT_SEEN_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // ignore storage quota errors
  }
}

function seenStorageKey(projectId: string, agentId: string): string {
  return `${projectId}:${agentId}`
}

function resolveAgentRole(
  projectId: string,
  agentId: string,
  rawStateHint?: Record<string, unknown>,
  roleHint?: string
): string {
  if (roleHint && roleHint.trim()) return roleHint.trim().toLowerCase()
  const snap = getOrchHubSnapshot()
  const rawState = rawStateHint ?? snap.stateSnapshotsByProject[projectId]
  const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
  const rawRole = rawAgents[agentId]?.role
  if (typeof rawRole === 'string' && rawRole.trim()) {
    return rawRole.trim().toLowerCase()
  }
  const proj = snap.projects.find((p) => p.id === projectId)
  const member = proj?.roster.find((m) => m.id === agentId)
  return (member?.role ?? '').trim().toLowerCase()
}

function readAgentInboxSeqs(
  projectId: string,
  agentId: string,
  rawStateHint?: Record<string, unknown>
): number[] | null {
  const snap = getOrchHubSnapshot()
  const rawState = rawStateHint ?? snap.stateSnapshotsByProject[projectId]
  if (!rawState || typeof rawState.inbox_by_agent !== 'object' || !rawState.inbox_by_agent) {
    return null
  }
  const inboxMap = rawState.inbox_by_agent as Record<string, unknown>
  const seqs = inboxMap[agentId]
  if (!Array.isArray(seqs)) return []
  return seqs
    .map((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0))
    .filter((v) => v > 0)
}

function readRawBackendUnread(projectId: string, agentId: string, fallback = 0): number {
  const role = resolveAgentRole(projectId, agentId)
  if (!isOrchUnreadEligibleRole(role, agentId)) {
    return 0
  }
  const snap = getOrchHubSnapshot()
  const rawState = snap.stateSnapshotsByProject[projectId]
  const agents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
  const rawAgent = agents[agentId]
  if (rawAgent && typeof rawAgent.unread === 'number') {
    return Math.max(0, rawAgent.unread)
  }
  const inboxSeqs = readAgentInboxSeqs(projectId, agentId, rawState)
  if (inboxSeqs !== null) {
    return inboxSeqs.length
  }
  const proj = snap.projects.find((p) => p.id === projectId)
  const member = proj?.roster.find((m) => m.id === agentId)
  return Math.max(0, member?.unread ?? fallback)
}

export function getOrchAgentSeenRecord(
  projectId: string,
  agentId: string
): OrchChatSeenEntry | null {
  return readSeenMap()[seenStorageKey(projectId, agentId)] ?? null
}

export function clearOrchAgentSeenStorageForTests(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(CHAT_SEEN_STORAGE_KEY)
    }
  } catch {
    // ignore
  }
}

let reconcilingUnread = false

export function markOrchAgentChatSeen(
  projectId: string,
  agentId: string,
  opts?: { seq?: number; rawUnreadOverride?: number }
): void {
  if (!projectId || !agentId) return
  const role = resolveAgentRole(projectId, agentId)
  if (!isOrchUnreadEligibleRole(role, agentId)) return
  const map = readSeenMap()
  const key = seenStorageKey(projectId, agentId)
  const prev = map[key]
  const inboxSeqs = readAgentInboxSeqs(projectId, agentId)
  const maxInboxSeq =
    inboxSeqs && inboxSeqs.length > 0
      ? Math.max(prev?.seenInboxMaxSeq ?? 0, ...inboxSeqs)
      : (prev?.seenInboxMaxSeq ?? 0)
  const rawUnread =
    opts?.rawUnreadOverride !== undefined
      ? Math.max(0, opts.rawUnreadOverride)
      : readRawBackendUnread(projectId, agentId, prev?.seenUnreadBaseline ?? 0)
  const hub = projectHubs.get(projectId)
  const session = hub?.sessionsByAgent.get(agentId)
  const nextSeq = Math.max(prev?.seenSeq ?? 0, opts?.seq ?? session?.wireLatestSeq ?? 0)
  map[key] = {
    seenUnreadBaseline: rawUnread,
    seenInboxMaxSeq: maxInboxSeq,
    seenSeq: nextSeq,
    seenAt: Date.now()
  }
  writeSeenMap(map)

  const snap = getOrchHubSnapshot()
  const proj = snap.projects.find((p) => p.id === projectId)
  const member = proj?.roster.find((m) => m.id === agentId)
  if (member && (member.unread ?? 0) > 0 && !reconcilingUnread) {
    reconcilingUnread = true
    try {
      applyLiveAgentStatusDiff(projectId, { agent: agentId, unread: 0 })
    } finally {
      reconcilingUnread = false
    }
  }
}

export function computeEffectiveAgentUnread(
  projectId: string,
  agentId: string,
  rawUnread: number,
  opts?: { role?: string; rawState?: Record<string, unknown> }
): number {
  const role = resolveAgentRole(projectId, agentId, opts?.rawState, opts?.role)
  if (!isOrchUnreadEligibleRole(role, agentId)) {
    return 0
  }
  const cleanRaw = Math.max(0, rawUnread)
  const inboxSeqs = readAgentInboxSeqs(projectId, agentId, opts?.rawState)
  const currentMaxInboxSeq =
    inboxSeqs && inboxSeqs.length > 0 ? Math.max(...inboxSeqs) : 0
  const hub = projectHubs.get(projectId)
  const session = hub?.sessionsByAgent.get(agentId)
  if (session && session.subscribers.size > 0 && session.isShown) {
    const map = readSeenMap()
    const key = seenStorageKey(projectId, agentId)
    const prev = map[key]
    const nextMaxInboxSeq = Math.max(prev?.seenInboxMaxSeq ?? 0, currentMaxInboxSeq)
    if (
      !prev ||
      prev.seenUnreadBaseline !== cleanRaw ||
      (prev.seenInboxMaxSeq ?? 0) !== nextMaxInboxSeq
    ) {
      map[key] = {
        seenUnreadBaseline: cleanRaw,
        seenInboxMaxSeq: nextMaxInboxSeq,
        seenSeq: Math.max(prev?.seenSeq ?? 0, session.wireLatestSeq),
        seenAt: Date.now()
      }
      writeSeenMap(map)
    }
    return 0
  }
  const map = readSeenMap()
  const key = seenStorageKey(projectId, agentId)
  const entry = map[key]
  if (inboxSeqs !== null) {
    if (!entry) {
      return inboxSeqs.length
    }
    if (inboxSeqs.length === 0 && entry.seenUnreadBaseline !== 0) {
      map[key] = {
        ...entry,
        seenUnreadBaseline: 0,
        seenAt: Date.now()
      }
      writeSeenMap(map)
      return 0
    }
    if (typeof entry.seenInboxMaxSeq === 'number' && entry.seenInboxMaxSeq > 0) {
      return inboxSeqs.filter((seq) => seq > entry.seenInboxMaxSeq!).length
    }
  }
  if (!entry) return cleanRaw
  if (cleanRaw === 0) {
    if (inboxSeqs !== null && inboxSeqs.length === 0 && entry.seenUnreadBaseline !== 0) {
      map[key] = {
        ...entry,
        seenUnreadBaseline: 0,
        seenAt: Date.now()
      }
      writeSeenMap(map)
    }
    return 0
  }
  if (cleanRaw <= entry.seenUnreadBaseline) {
    return 0
  }
  return Math.max(0, cleanRaw - entry.seenUnreadBaseline)
}

registerOrchUnreadNormalizer((projectId, member, rawState) => {
  if (!isOrchUnreadEligibleRole(member.role, member.id)) {
    return 0
  }
  const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
  const rawAgent = rawAgents[member.id]
  const inboxSeqs = readAgentInboxSeqs(projectId, member.id, rawState)
  const rawUnread =
    rawAgent && typeof rawAgent.unread === 'number'
      ? Math.max(0, rawAgent.unread)
      : inboxSeqs !== null
        ? inboxSeqs.length
        : Math.max(0, member.unread ?? 0)
  return computeEffectiveAgentUnread(projectId, member.id, rawUnread, {
    role: member.role,
    rawState
  })
})

function reconcileSeenUnreadBadgesInStore(): void {
  if (reconcilingUnread) return
  const snap = getOrchHubSnapshot()
  if (snap.projects.length === 0) return

  reconcilingUnread = true
  try {
    for (const project of snap.projects) {
      const rawState = snap.stateSnapshotsByProject[project.id]
      const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
      for (const member of project.roster) {
        const rawAgent = rawAgents[member.id]
        const inboxSeqs = readAgentInboxSeqs(project.id, member.id, rawState)
        const rawUnread =
          rawAgent && typeof rawAgent.unread === 'number'
            ? rawAgent.unread
            : inboxSeqs !== null
              ? inboxSeqs.length
              : (member.unread ?? 0)
        const effective = computeEffectiveAgentUnread(project.id, member.id, rawUnread, {
          role: member.role,
          rawState
        })
        if ((member.unread ?? 0) !== effective) {
          applyLiveAgentStatusDiff(project.id, { agent: member.id, unread: effective })
        }
      }
    }
  } finally {
    reconcilingUnread = false
  }
}

function makeClientId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return `orca_web_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

function getOrCreateProjectHub(projectId: string): ProjectWsHub {
  let hub = projectHubs.get(projectId)
  if (hub) return hub
  hub = {
    projectId,
    clientId: makeClientId(),
    ws: null,
    reconnectTimer: null,
    nextSubId: 1,
    sessionsByAgent: new Map()
  }
  projectHubs.set(projectId, hub)
  connectProjectWs(hub)
  return hub
}

function sendWs(hub: ProjectWsHub, payload: Record<string, unknown>): void {
  if (hub.ws?.readyState === WebSocket.OPEN) {
    hub.ws.send(JSON.stringify(payload))
  }
}

registerOrchWsFileWatchPusher((projectId, relPaths) => {
  const hub = getOrCreateProjectHub(projectId)
  sendWs(hub, { type: 'watchFiles', paths: relPaths })
})

function connectProjectWs(hub: ProjectWsHub): void {
  if (typeof WebSocket === 'undefined') return
  if (hub.reconnectTimer) {
    clearTimeout(hub.reconnectTimer)
    hub.reconnectTimer = null
  }
  hub.ws?.close()
  const url = orchWsUrl('ws', undefined, { project: hub.projectId })
  const ws = new WebSocket(url)
  hub.ws = ws

  ws.onopen = () => {
    if (hub.ws !== ws) return
    sendWs(hub, { type: 'hello', clientId: hub.clientId })
    const watched = getWatchedRelPathsForProject(hub.projectId)
    if (watched.length > 0) {
      sendWs(hub, { type: 'watchFiles', paths: watched })
    }
    for (const session of hub.sessionsByAgent.values()) {
      if (session.subscribers.size > 0) {
        subscribeAgentOnWs(hub, session)
      }
    }
  }

  ws.onmessage = (ev) => {
    if (hub.ws !== ws || typeof ev.data !== 'string') return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(ev.data) as Record<string, unknown>
    } catch {
      return
    }
    const kind = (msg.kind ?? msg.type) as string | undefined
    if (kind === 'fs_changed') {
      const paths = Array.isArray(msg.paths) ? (msg.paths as string[]) : []
      dispatchOrchFsChangedFromWs(hub.projectId, paths)
      return
    }
    if (kind === 'status') {
      const event = (msg.event ?? msg) as Record<string, unknown>
      const statusAgent = typeof event.agent === 'string' ? event.agent : ''
      const patchedEvent =
        statusAgent && typeof event.unread === 'number'
          ? {
              ...event,
              unread: computeEffectiveAgentUnread(hub.projectId, statusAgent, event.unread)
            }
          : event
      applyLiveAgentStatusDiff(hub.projectId, patchedEvent as never)
      broadcastProjectedStatuses()
      return
    }
    if (kind === 'state') {
      void refreshOrchProjectState(hub.projectId).then(() => {
        syncOpenGatesIntoSessions(hub.projectId)
        broadcastProjectedStatuses()
      })
      return
    }
    if (kind === 'snapshot' || kind === 'batch' || kind === 'reset' || kind === 'before') {
      const fenceObj = (msg.fence ?? {}) as { agent?: string; subscriptionId?: number }
      const agentId =
        (typeof fenceObj.agent === 'string' && fenceObj.agent) ||
        (typeof msg.agent === 'string' && msg.agent) ||
        ''
      const session = hub.sessionsByAgent.get(agentId)
      if (!session) return
      handleAgentStreamFrame(session, kind, msg)
    }
  }

  ws.onclose = () => {
    if (hub.ws !== ws) return
    hub.reconnectTimer = setTimeout(() => connectProjectWs(hub), 1500)
  }
}

export function parseOrchEpochNumber(rawEpoch: string | number | undefined): number {
  const n = Number(rawEpoch)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0
}

function subscribeAgentOnWs(hub: ProjectWsHub, session: SessionState): void {
  session.wsSubId = hub.nextSubId++
  const cursor =
    session.wireLatestSeq > 0
      ? { epoch: parseOrchEpochNumber(session.epoch), seq: session.wireLatestSeq }
      : undefined
  sendWs(hub, {
    type: 'subscribe',
    agent: session.agentId,
    fence: {
      clientId: hub.clientId,
      subscriptionId: session.wsSubId,
      agent: session.agentId
    },
    ...(cursor ? { cursor } : {}),
    viewer: {
      viewerId: `${hub.clientId}:${session.agentId}`,
      shown: true,
      seq: session.wireLatestSeq
    },
    limit: 75,
    mobile: false
  })
}

function getOrCreateSessionState(sessionId: string): SessionState {
  const activePid = getOrchHubSnapshot().activeProjectId
  const { projectId, agentId } = parseOrchSessionId(sessionId, activePid)
  const canonicalId = orchSessionId(projectId, agentId)
  const hub = getOrCreateProjectHub(projectId)
  let session = hub.sessionsByAgent.get(agentId)
  if (!session) {
    session = {
      sessionId: canonicalId,
      projectId,
      agentId,
      epoch: '0',
      fence: 1,
      latestSeq: SEQUENCE_BASE_OFFSET,
      wireLatestSeq: 0,
      isWorking: false,
      isShown: false,
      hasOlder: false,
      hasOlderWs: false,
      hasOlderLive: false,
      oldestLineIndex: null,
      liveTailLoaded: false,
      liveTailPromise: null,
      itemsById: new Map(),
      localEchoItems: new Map(),
      appliedWireSeqs: new Set(),
      assistantSegmentByTurn: new Map(),
      turnOpenerByTurn: new Map(),
      optimisticPermissionMode: null,
      submissions: [],
      queuedMessages: [],
      pendingInputIds: new Set(),
      lastKnownPaused: false,
      blobByItemId: new Map(),
      sendMessageMetaByItemId: new Map(),
      subscribers: new Map(),
      wsSubId: 0,
      pendingBeforeResolvers: [],
      commands: buildBuiltinSlashCommands(),
      stagedTargetSelection: null
    }
    hub.sessionsByAgent.set(agentId, session)
    syncOpenGatesIntoSessions(projectId)
  }
  return session
}

type OrchLiveApiResponse = {
  items?: Array<Record<string, unknown>>
  pending_inputs?: Array<Record<string, unknown>>
  next?: number
  more?: boolean
}

function isGateClosedInSnapshotOrOptimistic(projectId: string, gateId: string): boolean {
  if (!gateId) return false
  if (isOrchGateOptimisticallyClosed(projectId, gateId)) return true
  const rawState = getOrchHubSnapshot().stateSnapshotsByProject[projectId]
  const gates = (rawState?.gates ?? {}) as Record<string, Record<string, unknown>>
  const rawGate = gates[gateId]
  return Boolean(rawGate && (rawGate.closed || rawGate.resolution))
}

function isV2WireStreamItem(raw: Record<string, unknown>): boolean {
  if (raw.cursor && typeof raw.cursor === 'object') return true
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  return (
    kind === 'turn_start' ||
    kind === 'turn_end' ||
    kind === 'input' ||
    kind === 'turn_input' ||
    kind === 'user_input' ||
    kind === 'text' ||
    kind === 'writing_delta' ||
    kind === 'thinking' ||
    kind === 'thinking_delta' ||
    kind === 'tool_start' ||
    kind === 'tool_output' ||
    kind === 'tool_end' ||
    kind === 'retry' ||
    kind === 'question' ||
    kind === 'gate' ||
    kind === 'boundary'
  )
}

const EMPTY_MESSAGE_REMINDERS: readonly string[] = []
const messageRemindersByItemId = new Map<string, readonly string[]>()
const messageReminderListeners = new Set<() => void>()

function emitMessageRemindersChanged(): void {
  for (const listener of messageReminderListeners) {
    listener()
  }
}

export function subscribeOrchMessageReminders(listener: () => void): () => void {
  messageReminderListeners.add(listener)
  return () => messageReminderListeners.delete(listener)
}

export function getOrchMessageReminders(itemId?: string | null): readonly string[] {
  if (!itemId) return EMPTY_MESSAGE_REMINDERS
  return messageRemindersByItemId.get(itemId) ?? EMPTY_MESSAGE_REMINDERS
}

export function useOrchMessageReminders(itemId?: string | null): readonly string[] {
  return useSyncExternalStore(
    subscribeOrchMessageReminders,
    () => getOrchMessageReminders(itemId),
    () => getOrchMessageReminders(itemId)
  )
}

function setOrchMessageReminders(itemId: string, reminders: readonly string[]): void {
  if (!itemId || reminders.length === 0) return
  const prev = messageRemindersByItemId.get(itemId)
  if (
    prev &&
    prev.length === reminders.length &&
    prev.every((entry, idx) => entry === reminders[idx])
  ) {
    return
  }
  messageRemindersByItemId.set(itemId, [...reminders])
  emitMessageRemindersChanged()
}

export type OrchMessageDeliveryState = 'queued' | 'steering' | 'steered' | 'sent'

const messageDeliveryStateByItemId = new Map<string, OrchMessageDeliveryState>()
const messageDeliveryListeners = new Set<() => void>()

function emitMessageDeliveryStateChanged(): void {
  for (const listener of messageDeliveryListeners) {
    listener()
  }
}

export function subscribeOrchMessageDeliveryState(listener: () => void): () => void {
  messageDeliveryListeners.add(listener)
  return () => messageDeliveryListeners.delete(listener)
}

export function getOrchMessageDeliveryState(
  itemId?: string | null
): OrchMessageDeliveryState | null {
  if (!itemId) return null
  return messageDeliveryStateByItemId.get(itemId) ?? null
}

export function useOrchMessageDeliveryState(
  itemId?: string | null
): OrchMessageDeliveryState | null {
  return useSyncExternalStore(
    subscribeOrchMessageDeliveryState,
    () => getOrchMessageDeliveryState(itemId),
    () => getOrchMessageDeliveryState(itemId)
  )
}

function setOrchMessageDeliveryState(
  itemId: string,
  state: OrchMessageDeliveryState | null
): void {
  if (!itemId) return
  const prev = messageDeliveryStateByItemId.get(itemId) ?? null
  if (prev === state) return
  if (state === null) {
    messageDeliveryStateByItemId.delete(itemId)
  } else {
    messageDeliveryStateByItemId.set(itemId, state)
  }
  emitMessageDeliveryStateChanged()
}

export function extractOrchSystemReminders(
  rawText: string,
  evReminders?: readonly unknown[]
): { cleanText: string; reminders: string[] } {
  const seen = new Set<string>()
  const reminders: string[] = []
  const pushUnique = (value: unknown): void => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    reminders.push(trimmed)
  }

  if (Array.isArray(evReminders)) {
    for (const entry of evReminders) {
      pushUnique(entry)
    }
  }

  const withoutXml = (rawText ?? '')
    .replace(/<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>/gi, (_match, inner: string) => {
      pushUnique(inner)
      return ''
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { cleanText: withoutXml, reminders }
}

function getMinLoadedWireSeq(session: SessionState): number | null {
  let minCurrentEpoch: number | null = null
  let minAnyEpoch: number | null = null
  for (const key of session.appliedWireSeqs) {
    const colon = key.lastIndexOf(':')
    if (colon < 0) continue
    const ep = key.slice(0, colon)
    const seq = Number(key.slice(colon + 1))
    if (!Number.isFinite(seq) || seq < 1) continue
    if (minAnyEpoch === null || seq < minAnyEpoch) {
      minAnyEpoch = seq
    }
    if (ep === session.epoch && (minCurrentEpoch === null || seq < minCurrentEpoch)) {
      minCurrentEpoch = seq
    }
  }
  if (minCurrentEpoch !== null) return minCurrentEpoch
  if (minAnyEpoch !== null) return minAnyEpoch

  let minItemWireSeq: number | null = null
  for (const [id, item] of session.itemsById.entries()) {
    if (
      id.startsWith('msg:user:local:') ||
      id.startsWith('status:paused:local:') ||
      id.startsWith('question:') ||
      id.startsWith('live:')
    ) {
      continue
    }
    if (item.sequence > SEQUENCE_BASE_OFFSET) {
      const wireSeq = item.sequence - SEQUENCE_BASE_OFFSET
      if (minItemWireSeq === null || wireSeq < minItemWireSeq) {
        minItemWireSeq = wireSeq
      }
    }
  }
  return minItemWireSeq
}

function reconcileSessionHasOlder(session: SessionState): boolean {
  const minWireSeq = getMinLoadedWireSeq(session)
  if (session.hasOlderWs) {
    if (minWireSeq !== null && (minWireSeq <= 1 || session.wireLatestSeq <= 1)) {
      session.hasOlderWs = false
    }
  }
  if (session.hasOlderLive && (session.oldestLineIndex === null || session.oldestLineIndex <= 0)) {
    session.hasOlderLive = false
  }
  const nextHasOlder = Boolean(session.hasOlderWs || session.hasOlderLive)
  const changed = nextHasOlder !== session.hasOlder
  session.hasOlder = nextHasOlder
  return changed
}

function convertLiveApiItemsToRenderItems(
  session: SessionState,
  rawItems: Array<Record<string, unknown>>,
  idPrefix: 'live:tail' | 'live:before',
  startSequence: number
): {
  legacyItems: AgentJournalRenderItem[]
  v2Items: AgentJournalRenderItem[]
  minLineIndex: number | null
} {
  let minLineIndex: number | null = null
  const legacyOut: AgentJournalRenderItem[] = []
  const v2Events: OrchWireEvent[] = []
  let seqCursor = startSequence

  for (let idx = 0; idx < rawItems.length; idx++) {
    const raw = rawItems[idx]
    if (!raw || typeof raw !== 'object') continue
    const lineIdx = typeof raw.n === 'number' && Number.isFinite(raw.n) ? Math.max(0, Math.trunc(raw.n)) : null
    if (lineIdx !== null) {
      minLineIndex = minLineIndex === null ? lineIdx : Math.min(minLineIndex, lineIdx)
    }
    if (isV2WireStreamItem(raw)) {
      v2Events.push(raw as OrchWireEvent)
      continue
    }
    const rowKey = lineIdx !== null ? String(lineIdx) : `${idx}`
    const rawAt = typeof raw.at === 'number' ? raw.at : undefined
    const observedAt =
      typeof rawAt === 'number' && rawAt > 0
        ? rawAt > 1e12
          ? rawAt
          : Math.round(rawAt * 1000)
        : Date.now()
    const turnKey =
      typeof raw.turn === 'string'
        ? raw.turn
        : typeof raw.turn_id === 'string'
          ? raw.turn_id
          : ''
    const turnScope = turnKey
      ? ({ kind: 'turn', turnItemId: `turn:${turnKey}` } as const)
      : ({ kind: 'thread' } as const)

    const k = typeof raw.k === 'string' ? raw.k : ''
    const kind = typeof raw.kind === 'string' ? raw.kind : typeof raw.type === 'string' ? raw.type : ''

    if (k === 'tool' || kind === 'tool_call') {
      const toolName =
        (typeof raw.tool === 'string' && raw.tool) ||
        (typeof raw.name === 'string' && raw.name) ||
        (typeof raw.s === 'string' && raw.s) ||
        (typeof raw.label === 'string' && raw.label) ||
        'command'
      const callStr =
        (typeof raw.output_head === 'string' && raw.output_head) ||
        (typeof raw.call === 'string' && raw.call) ||
        (typeof raw.text === 'string' && raw.text) ||
        ''
      const callId =
        (typeof raw.tool_id === 'string' && raw.tool_id) ||
        (typeof raw.call_id === 'string' && raw.call_id) ||
        `live-tool-${rowKey}`
      const itemId = `${idPrefix}:tool:${rowKey}`
      const seq = seqCursor++
      const item: AgentJournalRenderItem = {
        itemId,
        revision: 1,
        sequence: seq,
        observedAt,
        turnScope,
        body: {
          kind: 'tool-call',
          name: toolName,
          input:
            raw.input ??
            (typeof raw.s === 'string' && raw.s
              ? { command: raw.s }
              : typeof raw.label === 'string' && raw.label
                ? { command: raw.label }
                : {}),
          callId,
          state: raw.status === 'failed' || raw.status === 'error' ? 'failed' : 'completed',
          ...(callStr
            ? {
                output: {
                  head: callStr,
                  byteLength: callStr.length,
                  digest: `inline-live-${rowKey}`,
                  truncated: false
                }
              }
            : {})
        }
      }
      legacyOut.push(item)
      continue
    }

    const isUser = kind === 'message' && (raw.role === 'user' || raw.sender === 'user')
    const rawText =
      (typeof raw.s === 'string' ? raw.s : undefined) ??
      (typeof raw.text === 'string' ? raw.text : undefined) ??
      (typeof raw.body === 'string' ? raw.body : undefined) ??
      ''
    const itemId = `${idPrefix}:msg:${rowKey}`
    const extracted = isUser
      ? extractOrchSystemReminders(
          rawText,
          Array.isArray(raw.reminders) ? (raw.reminders as readonly unknown[]) : undefined
        )
      : { cleanText: rawText.trim(), reminders: [] }
    if (isUser && extracted.reminders.length > 0) {
      setOrchMessageReminders(itemId, extracted.reminders)
    }
    const trimmed = extracted.cleanText
    if (!trimmed && extracted.reminders.length === 0) continue

    const seq = seqCursor++
    const item: AgentJournalRenderItem = {
      itemId,
      revision: 1,
      sequence: seq,
      observedAt,
      turnScope,
      body: {
        kind: 'message',
        role: isUser ? 'user' : kind === 'reasoning' ? 'reasoning' : 'assistant',
        blocks: [{ type: 'text', text: isUser ? trimmed : rawText }],
        state: 'completed',
        completedAt: observedAt
      }
    }
    legacyOut.push(item)
  }

  const v2Items =
    v2Events.length > 0
      ? convertOrchEventsToRenderItems(session, v2Events, {
          cursorlessStartSeq: seqCursor,
          ...(idPrefix === 'live:before' ? { prependOlder: true } : {})
        })
      : []
  return { legacyItems: legacyOut, v2Items, minLineIndex }
}

async function ensureSessionLiveTailLoaded(session: SessionState): Promise<boolean> {
  if (session.liveTailLoaded) return false
  if (session.liveTailPromise) {
    await session.liveTailPromise
    return false
  }
  let changed = false
  session.liveTailPromise = (async () => {
    try {
      const res = await orchFetchJson<OrchLiveApiResponse>('live', {
        project: session.projectId,
        query: { agent: session.agentId, tail: 500 }
      })
      const rawItems = Array.isArray(res.items) ? res.items : []
      const pendingInputs = Array.isArray(res.pending_inputs)
        ? (res.pending_inputs as OrchWireEvent[])
        : []
      // Place legacy and cursorless historical (v1_prefix) items strictly below SEQUENCE_BASE_OFFSET; v2 wire events map onto SEQUENCE_BASE_OFFSET + cursor.seq
      const existingSorted = sortedSessionItems(session)
      const anchorSeq = Math.min(existingSorted[0]?.sequence ?? SEQUENCE_BASE_OFFSET, SEQUENCE_BASE_OFFSET)
      const startSeq = Math.max(1, anchorSeq - Math.max(rawItems.length, 1) - 2)
      const { legacyItems, v2Items, minLineIndex } = convertLiveApiItemsToRenderItems(
        session,
        rawItems,
        'live:tail',
        startSeq
      )
      if (v2Items.length > 0) {
        changed = true
      }
      if (pendingInputs.length > 0) {
        session.pendingInputIds = new Set(
          pendingInputs
            .map((ev) => (typeof ev.message_id === 'string' ? ev.message_id.trim() : ''))
            .filter(Boolean)
        )
        const pendingProduced = convertOrchEventsToRenderItems(session, pendingInputs, {
          isPendingInput: true
        })
        if (pendingProduced.length > 0) {
          changed = true
        }
      } else {
        session.pendingInputIds.clear()
      }
      session.oldestLineIndex = minLineIndex ?? 0
      session.hasOlderLive = Boolean(res.more) && (session.oldestLineIndex ?? 0) > 0
      if (reconcileSessionHasOlder(session)) {
        changed = true
      }
      // Populate legacy synthetic tail items only if no authoritative v2 rows exist yet
      const hasV2TranscriptRows = Array.from(session.itemsById.keys()).some(
        (id) =>
          !id.startsWith('question:') &&
          !id.startsWith('msg:user:local:') &&
          !id.startsWith('status:paused:local:') &&
          !id.startsWith('live:')
      )
      if (!hasV2TranscriptRows && legacyItems.length > 0) {
        for (const it of legacyItems) {
          session.itemsById.set(it.itemId, it)
        }
        changed = true
      }
      session.liveTailLoaded = true
    } catch {
      // /api/live may not exist on minimal unit mocks; leave WS stream intact
      session.liveTailLoaded = true
    } finally {
      session.liveTailPromise = null
    }
  })()
  await session.liveTailPromise
  return changed
}

async function fetchOlderSessionLivePage(session: SessionState): Promise<boolean> {
  if (!session.liveTailLoaded) {
    await ensureSessionLiveTailLoaded(session)
  }
  if (!session.hasOlderLive || session.oldestLineIndex === null || session.oldestLineIndex <= 0) {
    reconcileSessionHasOlder(session)
    return false
  }
  const beforeCursor = session.oldestLineIndex
  const res = await orchFetchJson<OrchLiveApiResponse>('live', {
    project: session.projectId,
    query: {
      agent: session.agentId,
      tail: 500,
      before: beforeCursor
    }
  })
  const rawItems = Array.isArray(res.items) ? res.items : []
  if (rawItems.length === 0) {
    session.oldestLineIndex = 0
    session.hasOlderLive = false
    reconcileSessionHasOlder(session)
    return false
  }
  const existingSorted = sortedSessionItems(session)
  const currentOldestSeq = existingSorted[0]?.sequence ?? SEQUENCE_BASE_OFFSET
  const anchorSeq = Math.min(currentOldestSeq, SEQUENCE_BASE_OFFSET)
  const startSeq = Math.max(1, anchorSeq - rawItems.length - 2)
  const { legacyItems, v2Items, minLineIndex } = convertLiveApiItemsToRenderItems(
    session,
    rawItems,
    'live:before',
    startSeq
  )
  const nextOldest =
    minLineIndex !== null ? Math.min(beforeCursor - 1, minLineIndex) : Math.max(0, beforeCursor - rawItems.length)
  session.oldestLineIndex = Math.max(0, nextOldest)
  session.hasOlderLive = Boolean(res.more) && session.oldestLineIndex > 0
  reconcileSessionHasOlder(session)
  for (const it of legacyItems) {
    session.itemsById.set(it.itemId, it)
  }
  return legacyItems.length > 0 || v2Items.length > 0
}

function sameQuestionOptions(
  left: ReadonlyArray<{ id: string; label: string }>,
  right: ReadonlyArray<{ id: string; label: string }>
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i]?.id !== right[i]?.id || left[i]?.label !== right[i]?.label) {
      return false
    }
  }
  return true
}

function convertOrchEventsToRenderItems(
  session: SessionState,
  events: OrchWireEvent[],
  opts?: {
    isPendingInput?: boolean
    cursorlessStartSeq?: number
    removedItemIds?: string[]
    prependOlder?: boolean
  }
): AgentJournalRenderItem[] {
  const produced: AgentJournalRenderItem[] = []
  const isPrependOlder = opts?.prependOlder === true
  const baseTextByItemId = new Map<string, string>()
  const olderChunkBufferByItemId = new Map<string, string>()
  const snap = getOrchHubSnapshot()
  const project = snap.projects.find((p) => p.id === session.projectId) ?? snap.activeProject
  const roster = project?.roster ?? []
  let cursorlessSeqCursor =
    typeof opts?.cursorlessStartSeq === 'number' && Number.isFinite(opts.cursorlessStartSeq)
      ? Math.max(1, Math.trunc(opts.cursorlessStartSeq))
      : undefined

  for (const ev of events) {
    const kind = ev.kind ?? ev.type ?? 'writing'
    const rawWireSeq = Number(ev.cursor?.seq ?? ev.seq ?? 0)
    if (!opts?.isPendingInput && rawWireSeq > session.wireLatestSeq) {
      session.wireLatestSeq = rawWireSeq
    }
    const evEpoch =
      ev.cursor?.epoch !== undefined ? String(ev.cursor.epoch) : session.epoch
    if (!opts?.isPendingInput && ev.cursor?.epoch !== undefined) {
      session.epoch = evEpoch
    }
    const wireKey = !opts?.isPendingInput && rawWireSeq > 0 ? `${evEpoch}:${rawWireSeq}` : ''
    const isDuplicateWireEvent = Boolean(wireKey && session.appliedWireSeqs.has(wireKey))
    if (wireKey) {
      session.appliedWireSeqs.add(wireKey)
    }

    const seq =
      rawWireSeq > 0
        ? SEQUENCE_BASE_OFFSET + rawWireSeq
        : cursorlessSeqCursor !== undefined
          ? cursorlessSeqCursor++
          : Math.max(SEQUENCE_BASE_OFFSET + 1, ++session.latestSeq)
    if (seq > session.latestSeq) {
      session.latestSeq = seq
    }
    const observedAt =
      typeof ev.at === 'number'
        ? ev.at > 1e12
          ? ev.at
          : Math.round(ev.at * 1000)
        : Date.now()
    const turnKey = ev.turn ?? ev.turn_id ?? ''
    const turnItemId = turnKey ? `turn:${turnKey}` : undefined
    const turnScope = turnItemId
      ? ({ kind: 'turn', turnItemId } as const)
      : ({ kind: 'thread' } as const)
    const ensureAfterTurnSeq = (candidateSeq: number): number => {
      const turnSeq = turnItemId ? (session.itemsById.get(turnItemId)?.sequence ?? 0) : 0
      const resolved = turnSeq > 0 ? Math.max(candidateSeq, turnSeq + 1) : candidateSeq
      if (resolved > session.latestSeq) {
        session.latestSeq = resolved
      }
      return resolved
    }

    if (kind === 'retry') {
      continue
    }

    if (kind === 'turn_start') {
      if (isDuplicateWireEvent && turnItemId && session.itemsById.has(turnItemId)) {
        continue
      }
      session.isWorking = true
      if (turnKey && !session.assistantSegmentByTurn.has(turnKey)) {
        session.assistantSegmentByTurn.set(turnKey, 0)
      }
      const id = turnItemId ?? `turn:${seq}`
      const prev = session.itemsById.get(id)
      const openerId = turnKey ? session.turnOpenerByTurn.get(turnKey) : undefined
      const prevUserItemId =
        prev?.body.kind === 'turn' && prev.body.userItemId && prev.body.userItemId !== id
          ? prev.body.userItemId
          : undefined
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope: { kind: 'turn', turnItemId: id },
        body: {
          kind: 'turn',
          turnId: turnKey || String(seq),
          state: 'running',
          userItemId: openerId ?? prevUserItemId ?? id,
          startedAt: prev?.observedAt ?? observedAt
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (kind === 'turn_end') {
      if (isDuplicateWireEvent && turnItemId) {
        const existingTurn = session.itemsById.get(turnItemId)
        if (existingTurn?.body.kind === 'turn' && existingTurn.body.state === 'completed') {
          continue
        }
      }
      session.isWorking = false
      const id = turnItemId ?? `turn:${seq}`
      const prev = session.itemsById.get(id)
      const hasDurationMs =
        typeof ev.duration_ms === 'number' &&
        Number.isFinite(ev.duration_ms) &&
        ev.duration_ms >= 0
      const measuredDurationMs = hasDurationMs ? Math.round(ev.duration_ms!) : undefined
      const startedAt =
        prev?.observedAt ??
        (measuredDurationMs !== undefined ? Math.max(0, observedAt - measuredDurationMs) : observedAt)
      const completedAt = Math.max(startedAt, observedAt)
      const durationMs = measuredDurationMs ?? Math.max(0, completedAt - startedAt)
      const prevUserItemId = prev?.body.kind === 'turn' ? prev.body.userItemId : undefined
      const openerId = turnKey ? session.turnOpenerByTurn.get(turnKey) : undefined
      const userItemId =
        (prevUserItemId && prevUserItemId !== id ? prevUserItemId : undefined) ??
        openerId ??
        prevUserItemId ??
        id
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: startedAt,
        turnScope: { kind: 'turn', turnItemId: id },
        body: {
          kind: 'turn',
          turnId: turnKey || String(seq),
          state: 'completed',
          userItemId,
          startedAt,
          completedAt,
          durationMs
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      // Mark running messages in this turn as completed cleanly
      if (turnItemId) {
        for (const [entryId, entry] of session.itemsById.entries()) {
          if (
            entry.turnScope?.kind === 'turn' &&
            entry.turnScope.turnItemId === turnItemId &&
            entry.body.kind === 'message' &&
            entry.body.state === 'running'
          ) {
            const settled: AgentJournalRenderItem = {
              ...entry,
              revision: entry.revision + 1,
              body: {
                ...entry.body,
                state: 'completed',
                completedAt: observedAt
              }
            }
            session.itemsById.set(entryId, settled)
            produced.push(settled)
          }
        }
      }
      continue
    }

    if (kind === 'boundary') {
      const boundaryText = (ev.text ?? ev.label ?? 'Session boundary').trim()
      if (!boundaryText) continue
      const id = `boundary:${rawWireSeq || seq}`
      if (isDuplicateWireEvent && session.itemsById.has(id)) continue
      const prev = session.itemsById.get(id)
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope: { kind: 'thread' },
        body: {
          kind: 'status',
          tone: 'neutral',
          text: boundaryText
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (
      kind === 'input' ||
      kind === 'turn_input' ||
      kind === 'user_input' ||
      (kind === 'message' && (ev.role === 'user' || ev.sender === 'user'))
    ) {
      const { cleanText: bodyText, reminders } = extractOrchSystemReminders(
        ev.text ?? ev.body ?? '',
        Array.isArray(ev.reminders) ? ev.reminders : undefined
      )
      if (!bodyText && reminders.length === 0) continue
      const mid = typeof ev.message_id === 'string' ? ev.message_id.trim() : ''
      const senderLower = (ev.sender ?? ev.sender_role ?? ev.role ?? '').trim().toLowerCase()
      const isUserSender = !senderLower || senderLower === 'user' || senderLower === 'human'
      const rawDeliveryState = ev.delivery_state
      const evDeliveryTarget =
        typeof (ev as Record<string, unknown>).delivery_target === 'string'
          ? String((ev as Record<string, unknown>).delivery_target).trim().toLowerCase()
          : ''
      const evReceipt =
        typeof (ev as Record<string, unknown>).receipt === 'string'
          ? String((ev as Record<string, unknown>).receipt).trim().toLowerCase()
          : ''
      const existingDeliveryState = mid ? getOrchMessageDeliveryState(`msg:input:${mid}`) : null
      const backendExplicitlyQueued =
        evReceipt === 'unsupported_next_turn' ||
        (evDeliveryTarget === 'send_next' && !ev.insert_turn && !ev.sent_at)
      const isPendingSteering =
        Boolean(opts?.isPendingInput) &&
        isUserSender &&
        !backendExplicitlyQueued &&
        (rawDeliveryState === 'steering' ||
          Boolean(ev.insert_turn) ||
          evDeliveryTarget === 'steer' ||
          existingDeliveryState === 'steering')
      const isPendingQueued =
        Boolean(opts?.isPendingInput) &&
        isUserSender &&
        !isPendingSteering &&
        (backendExplicitlyQueued ||
          rawDeliveryState === 'queued' ||
          (ev.message_status === 'waiting' && !ev.insert_turn && !ev.sent_at))
      if (isPendingSteering && session.queuedMessages.length > 0) {
        // Once a message is steering, ensure it never remains in the Queued box simultaneously.
        const normBody = normalizeQueuedPromptText(bodyText)
        const nextQueue = session.queuedMessages.filter(
          (q) =>
            !(
              (mid && q.orchMessageId === mid) ||
              (normBody && normalizeQueuedPromptText(q.rawText) === normBody)
            )
        )
        if (nextQueue.length !== session.queuedMessages.length) {
          session.queuedMessages = nextQueue
          reindexSessionQueuedMessages(session)
        }
      }
      if (opts?.isPendingInput && !isPendingSteering && (isPendingQueued || session.queuedMessages.length > 0)) {
        const normBody = normalizeQueuedPromptText(bodyText)
        const alreadyQueued = session.queuedMessages.some(
          (q) =>
            (mid && q.orchMessageId === mid) ||
            (isUserSender && normBody && normalizeQueuedPromptText(q.rawText) === normBody)
        )
        if (isPendingQueued && !alreadyQueued && mid) {
          // Hydrate backend-queued user message into the Queued box (e.g. after reload or cross-tab send)
          // so it is never misrepresented as an already-sent transcript bubble.
          const hydrated: AgentJournalQueuedDraft = {
            messageId: `q_orch_${mid}`,
            position: session.queuedMessages.length,
            state: 'waiting',
            body: {
              kind: 'message',
              role: 'user',
              blocks: [{ type: 'text', text: bodyText }]
            },
            rawText: bodyText,
            skillNames: [],
            orchMessageId: mid,
            createdAt: typeof ev.at === 'number' && ev.at > 0 ? Math.round(ev.at * 1000) : Date.now()
          }
          session.queuedMessages.push(hydrated)
          reindexSessionQueuedMessages(session)
        }
        if (isPendingQueued || alreadyQueued) {
          // Keep queued drafts exclusively in the queued box until dispatched/consumed.
          if (mid) {
            const staleKey = `msg:input:${mid}`
            if (session.itemsById.has(staleKey)) {
              session.itemsById.delete(staleKey)
              session.localEchoItems.delete(staleKey)
              opts.removedItemIds?.push(staleKey)
            }
            setOrchMessageDeliveryState(staleKey, null)
          }
          continue
        }
      }
      const msgKey = mid
        ? `msg:input:${mid}`
        : `msg:user:${turnKey || 'turn'}:${rawWireSeq || seq}`
      if (reminders.length > 0) {
        setOrchMessageReminders(msgKey, reminders)
      }
      if (isUserSender) {
        if (opts?.isPendingInput) {
          if (isPendingSteering) {
            setOrchMessageDeliveryState(msgKey, 'steering')
          } else if (rawDeliveryState === 'sent') {
            const prevDelivery = getOrchMessageDeliveryState(msgKey)
            setOrchMessageDeliveryState(msgKey, prevDelivery === 'steering' ? 'steered' : 'sent')
          } else {
            // Older backend without delivery_state metadata: show clear waiting-to-deliver state.
            const prevDelivery = getOrchMessageDeliveryState(msgKey)
            if (prevDelivery !== 'steering') {
              setOrchMessageDeliveryState(msgKey, 'queued')
            }
          }
        } else {
          const prevDelivery = getOrchMessageDeliveryState(msgKey)
          if (prevDelivery === 'steering') {
            setOrchMessageDeliveryState(msgKey, 'steered')
          } else if (prevDelivery === 'queued') {
            setOrchMessageDeliveryState(msgKey, 'sent')
          }
        }
      }
      if (turnKey && !opts?.isPendingInput) {
        if (!session.turnOpenerByTurn.has(turnKey)) {
          session.turnOpenerByTurn.set(turnKey, msgKey)
        }
        if (session.turnOpenerByTurn.get(turnKey) === msgKey && turnItemId) {
          const existingTurn = session.itemsById.get(turnItemId)
          if (
            existingTurn &&
            existingTurn.body.kind === 'turn' &&
            existingTurn.body.userItemId !== msgKey
          ) {
            const updatedTurn: AgentJournalRenderItem = {
              ...existingTurn,
              revision: existingTurn.revision + 1,
              body: {
                ...existingTurn.body,
                userItemId: msgKey
              }
            }
            session.itemsById.set(turnItemId, updatedTurn)
            produced.push(updatedTurn)
          }
        }
      }
      const prev = session.itemsById.get(msgKey)
      if (isDuplicateWireEvent && prev) {
        continue
      }
      const attribution = resolveOrchInputAttribution(
        {
          sender: ev.sender,
          sender_role: ev.sender_role,
          role: ev.role
        },
        roster
      )
      const agentFrom = buildOrchAgentMessageSource(attribution, session.projectId)
      const displayBodyText = agentFrom
        ? stripRedundantSenderLeadLine(bodyText, attribution)
        : bodyText
      // If a pending input was displayed before its turn started and now arrives inside the real turn, promote its sequence & turnScope
      const nextSequence =
        !opts?.isPendingInput && rawWireSeq > 0
          ? SEQUENCE_BASE_OFFSET + rawWireSeq
          : (prev?.sequence ?? seq)
      const nextTurnScope =
        turnScope.kind === 'turn' ? turnScope : (prev?.turnScope ?? turnScope)
      const prevBody = prev?.body.kind === 'message' ? prev.body : null
      const prevText =
        prevBody && prevBody.blocks[0]?.type === 'text' ? prevBody.blocks[0].text : ''
      if (
        prev &&
        prevText === displayBodyText &&
        prev.sequence === nextSequence &&
        prev.turnScope?.kind === nextTurnScope.kind &&
        Boolean(prevBody?.from) === Boolean(agentFrom)
      ) {
        continue
      }
      const item: AgentJournalRenderItem = {
        itemId: msgKey,
        revision: (prev?.revision ?? 0) + 1,
        sequence: nextSequence,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope: nextTurnScope,
        body: {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: displayBodyText }],
          ...(agentFrom ? { from: agentFrom } : {}),
          state: 'completed',
          completedAt: observedAt
        }
      }
      session.itemsById.set(msgKey, item)
      produced.push(item)
      continue
    }

    if (kind === 'thinking' || kind === 'thinking_delta' || kind === 'reasoning') {
      const text = ev.text ?? ev.output_head ?? ''
      if (!text) continue
      const blockId = ev.block_id || '0'
      const id = turnKey ? `thinking:${turnKey}:${blockId}` : `thinking:seq:${rawWireSeq || seq}`
      const prev = session.itemsById.get(id)
      if (isDuplicateWireEvent && prev) {
        continue
      }
      const prevText =
        prev?.body.kind === 'message' && prev.body.blocks[0]?.type === 'text'
          ? (prev.body.blocks[0].text ?? '')
          : ''
      const isDelta = kind === 'thinking' || kind === 'thinking_delta'
      let merged: string
      if (isDelta && isPrependOlder) {
        if (!baseTextByItemId.has(id)) {
          baseTextByItemId.set(id, prevText)
        }
        const chunkBuf = (olderChunkBufferByItemId.get(id) ?? '') + text
        olderChunkBufferByItemId.set(id, chunkBuf)
        merged = chunkBuf + (baseTextByItemId.get(id) ?? '')
      } else {
        merged = isDelta ? prevText + text : text
      }
      const itemSeq = ensureAfterTurnSeq(prev?.sequence ?? seq)
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: itemSeq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope,
        body: {
          kind: 'message',
          role: 'reasoning',
          blocks: [{ type: 'text', text: merged }],
          state: session.isWorking ? 'running' : 'completed'
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (kind === 'tool_start' || kind === 'tool_output' || kind === 'tool_end' || kind === 'tool_call') {
      const callKey =
        ev.tool_id || ev.call_id || `${turnKey}:${ev.tool ?? ev.name ?? ev.label ?? seq}`
      const id = `tool:${callKey}`
      const prev = session.itemsById.get(id)
      if (isDuplicateWireEvent && prev) {
        if (
          (kind === 'tool_start' && prev.body.kind === 'tool-call') ||
          (kind === 'tool_end' &&
            prev.body.kind === 'tool-call' &&
            prev.body.state !== 'running')
        ) {
          continue
        }
      }
      if (!isDuplicateWireEvent && turnKey && (kind === 'tool_start' || kind === 'tool_call')) {
        session.assistantSegmentByTurn.set(
          turnKey,
          (session.assistantSegmentByTurn.get(turnKey) ?? 0) + 1
        )
      }
      const prevTool = prev?.body.kind === 'tool-call' ? prev.body : null
      const toolName =
        (typeof ev.tool === 'string' && ev.tool.trim()) ||
        (typeof ev.name === 'string' && ev.name.trim()) ||
        (typeof ev.label === 'string' && ev.label.trim()) ||
        prevTool?.name ||
        'command'
      const rawOut =
        ev.output_head ??
        (kind !== 'tool_start' ? ev.text : undefined) ??
        prevTool?.output?.head ??
        ''
      const sha = ev.blob_sha256 || (prev ? session.blobByItemId.get(id) : undefined) || ''
      if (sha) {
        session.blobByItemId.set(id, sha)
      }
      const byteLen =
        typeof ev.byte_length === 'number'
          ? ev.byte_length
          : Math.max(rawOut.length, prevTool?.output?.byteLength ?? 0)
      const truncated = Boolean(sha && byteLen > rawOut.length)
      const state =
        kind === 'tool_start' || (kind === 'tool_output' && ev.status === 'running')
          ? 'running'
          : ev.status === 'failed' || ev.status === 'error'
            ? 'failed'
            : kind === 'tool_output' && prevTool?.state === 'running'
              ? 'running'
              : 'completed'
      const itemSeq = ensureAfterTurnSeq(prev?.sequence ?? seq)

      if (isOrchSendMessageToolName(toolName)) {
        const prevMeta = session.sendMessageMetaByItemId.get(id)
        const parsedSend = parseOrchSendMessageInput(ev.input ?? prevTool?.input, ev.call)
        const to = parsedSend.to || prevMeta?.to || ''
        const candidateBody = parsedSend.body ?? ''
        const body =
          candidateBody.length >= (prevMeta?.body.length ?? 0)
            ? candidateBody
            : (prevMeta?.body ?? candidateBody)
        const review =
          parsedSend.review !== undefined ? parsedSend.review : (prevMeta?.review ?? false)
        const criticInstructions =
          parsedSend.critic_instructions ?? prevMeta?.criticInstructions ?? ''
        const skills = parsedSend.skills ?? prevMeta?.skills ?? []
        const bodyTruncated =
          Boolean(parsedSend.body && !parsedSend.truncated)
            ? false
            : prevMeta && prevMeta.body && !prevMeta.bodyTruncated
              ? false
              : !body || Boolean(parsedSend.truncated)

        let messageId = prevMeta?.messageId
        if (!messageId && rawOut.trim().startsWith('{')) {
          try {
            const parsedOut = JSON.parse(rawOut) as Record<string, unknown>
            const mid =
              typeof parsedOut.message_id === 'string'
                ? parsedOut.message_id.trim()
                : typeof parsedOut.id === 'string'
                  ? parsedOut.id.trim()
                  : ''
            if (mid) messageId = mid
          } catch {
            // ignore non-JSON tool result
          }
        }

        const meta: OrchSendMessageMeta = {
          callKey: String(callKey),
          to,
          body,
          bodyTruncated,
          review,
          criticInstructions,
          skills,
          ...(messageId ? { messageId } : {}),
          ...(turnKey || prevMeta?.turnKey ? { turnKey: turnKey || prevMeta?.turnKey } : {}),
          observedAt: prevMeta?.observedAt ?? observedAt,
          ...(rawOut ? { rawToolOutput: rawOut } : prevMeta?.rawToolOutput ? { rawToolOutput: prevMeta.rawToolOutput } : {})
        }
        session.sendMessageMetaByItemId.set(id, meta)

        const formattedBody = formatOrchSendMessageBody({
          body: meta.body,
          review: meta.review,
          critic_instructions: meta.criticInstructions,
          skills: meta.skills
        })
        const structuredInput: Record<string, unknown> = {
          ...(meta.to ? { to: meta.to } : {}),
          ...(meta.body ? { body: meta.body } : {}),
          ...(meta.review ? { review: true } : {}),
          ...(meta.criticInstructions ? { critic_instructions: meta.criticInstructions } : {}),
          ...(meta.skills.length > 0 ? { skills: meta.skills } : {})
        }
        const sendDigest = `orch-send:${String(callKey)}`
        const item: AgentJournalRenderItem = {
          itemId: id,
          revision: (prev?.revision ?? 0) + 1,
          sequence: itemSeq,
          observedAt: prev?.observedAt ?? observedAt,
          turnScope,
          shortened: true as const,
          body: {
            kind: 'tool-call',
            name: toolName,
            input: structuredInput,
            callId: String(callKey),
            state,
            output: {
              head: '',
              byteLength: Math.max(1, formattedBody.length),
              digest: sendDigest,
              truncated: true
            }
          }
        }
        session.itemsById.set(id, item)
        produced.push(item)
        continue
      }

      const resolvedInput =
        ev.input ??
        prevTool?.input ??
        (ev.call ? { command: ev.call } : ev.label ? { command: ev.label } : {})
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: itemSeq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope,
        ...(truncated ? { shortened: true as const } : {}),
        body: {
          kind: 'tool-call',
          name: toolName,
          input: resolvedInput,
          callId: String(callKey),
          state,
          ...(rawOut || sha
            ? {
                output: {
                  head: rawOut,
                  byteLength: Math.max(byteLen, rawOut.length),
                  digest: sha || `inline-${seq}`,
                  truncated
                }
              }
            : {})
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (kind === 'question' || kind === 'gate') {
      const gateId = ev.gate_id ?? `gate-${seq}`
      const id = `question:${gateId}`
      const prev = session.itemsById.get(id)
      const optsList = (ev.options ?? []).map((label, idx) => ({
        id: String(idx),
        label
      }))
      const questionText = ev.question ?? ev.text ?? 'Input requested'
      const alreadyResolved =
        (prev?.body.kind === 'question' && prev.body.resolution.state === 'resolved') ||
        isGateClosedInSnapshotOrOptimistic(session.projectId, gateId)
      const nextState = alreadyResolved ? 'resolved' : 'pending'
      if (
        prev &&
        prev.body.kind === 'question' &&
        prev.body.question === questionText &&
        sameQuestionOptions(prev.body.options, optsList) &&
        prev.body.resolution.state === nextState
      ) {
        continue
      }
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope,
        body: {
          kind: 'question',
          question: questionText,
          options: optsList,
          freeTextQuestionId: gateId,
          freeTextInput: { allowEmpty: false, placeholder: 'Type an answer…' },
          resolution: alreadyResolved
            ? prev?.body.kind === 'question' && prev.body.resolution.state === 'resolved'
              ? prev.body.resolution
              : {
                  state: 'resolved',
                  selectedOptionId: '0',
                  resolvedBy: 'user',
                  resolvedAt: Date.now(),
                  delivered: true
                }
            : {
                state: 'pending',
                selectedOptionId: null,
                resolvedBy: null,
                resolvedAt: null
              }
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    // Assistant prose (`text`, `writing_delta`, `writing`, `reply`, `assistant`, `message`)
    const prose = ev.text ?? ev.body ?? ev.output_head ?? ''
    if (!prose) continue
    const segKey = ev.block_id || String(session.assistantSegmentByTurn.get(turnKey) ?? 0)
    const id = turnKey
      ? `msg:assistant:${turnKey}:${segKey}`
      : `msg:assistant:seq:${rawWireSeq || seq}`
    const prev = session.itemsById.get(id)
    if (isDuplicateWireEvent && prev) {
      continue
    }
    const prevProse =
      prev?.body.kind === 'message' && prev.body.blocks[0]?.type === 'text'
        ? prev.body.blocks[0].text
        : ''
    const isProseDelta = kind === 'text' || kind === 'writing_delta'
    let nextText: string
    if (isProseDelta && isPrependOlder) {
      if (!baseTextByItemId.has(id)) {
        baseTextByItemId.set(id, prevProse)
      }
      const chunkBuf = (olderChunkBufferByItemId.get(id) ?? '') + prose
      olderChunkBufferByItemId.set(id, chunkBuf)
      nextText = chunkBuf + (baseTextByItemId.get(id) ?? '')
    } else {
      nextText = isProseDelta ? prevProse + prose : prose
    }
    const itemSeq = ensureAfterTurnSeq(prev?.sequence ?? seq)
    const item: AgentJournalRenderItem = {
      itemId: id,
      revision: (prev?.revision ?? 0) + 1,
      sequence: itemSeq,
      observedAt: prev?.observedAt ?? observedAt,
      turnScope,
      body: {
        kind: 'message',
        role: 'assistant',
        blocks: [{ type: 'text', text: nextText }],
        state: session.isWorking ? 'running' : 'completed',
        ...(!session.isWorking ? { completedAt: observedAt } : {})
      }
    }
    session.itemsById.set(id, item)
    produced.push(item)
  }
  return produced
}

function syncOpenGatesIntoSessions(projectId: string): void {
  const rawState = getOrchHubSnapshot().stateSnapshotsByProject[projectId]
  if (!rawState) return
  const gates = (rawState.gates ?? {}) as Record<string, Record<string, unknown>>
  const hub = projectHubs.get(projectId)
  if (!hub) return
  for (const gate of Object.values(gates)) {
    if (!gate || gate.kind !== 'question') continue
    if (gate.answerer === 'manager') continue
    const agentId = typeof gate.agent === 'string' ? gate.agent : 'manager'
    const session = hub.sessionsByAgent.get(agentId)
    if (!session) continue
    const gateId = String(gate.id ?? '')
    if (!gateId) continue
    const itemId = `question:${gateId}`
    const isClosed =
      Boolean(gate.closed || gate.resolution) ||
      isOrchGateOptimisticallyClosed(projectId, gateId)
    const prev = session.itemsById.get(itemId)
    if (isClosed && !prev) continue
    const questionText = typeof gate.text === 'string' ? gate.text : 'Question from agent'
    const options = Array.isArray(gate.options)
      ? (gate.options as string[]).map((label, idx) => ({ id: String(idx), label }))
      : []
    const nextState = isClosed ? 'resolved' : 'pending'
    // Do NOT bump revision or emit a batch if the open question gate has not changed (prevents mid-typing input reset & card flicker!)
    if (
      prev &&
      prev.body.kind === 'question' &&
      prev.body.resolution.state === nextState &&
      ((prev.body.question === questionText && sameQuestionOptions(prev.body.options, options)) ||
        (nextState === 'pending' &&
          prev.body.options.length === options.length &&
          prev.body.question.trim() === questionText.trim()))
    ) {
      continue
    }
    const seq = prev?.sequence ?? ++session.latestSeq
    const item: AgentJournalRenderItem = {
      itemId,
      revision: (prev?.revision ?? 0) + 1,
      sequence: seq,
      observedAt: prev?.observedAt ?? Date.now(),
      turnScope: prev?.turnScope ?? { kind: 'thread' },
      body: {
        kind: 'question',
        question: questionText,
        options,
        freeTextQuestionId: gateId,
        freeTextInput: { allowEmpty: false, placeholder: 'Type your answer…' },
        resolution: isClosed
          ? prev?.body.kind === 'question' && prev.body.resolution.state === 'resolved'
            ? prev.body.resolution
            : {
                state: 'resolved',
                selectedOptionId: '0',
                resolvedBy: 'user',
                resolvedAt: Date.now(),
                delivered: true
              }
          : {
              state: 'pending',
              selectedOptionId: null,
              resolvedBy: null,
              resolvedAt: null
            }
      }
    }
    session.itemsById.set(itemId, item)
    emitBatchToSession(session, [item])
  }
}

function sortedSessionItems(session: SessionState): AgentJournalRenderItem[] {
  return Array.from(session.itemsById.values()).sort(
    (a, b) => a.sequence - b.sequence || (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0)
  )
}

function isSessionProjectPaused(session: SessionState): boolean {
  const snap = getOrchHubSnapshot()
  const project =
    snap.projects.find((pr) => pr.id === session.projectId) ?? snap.activeProject
  const rawState = snap.stateSnapshotsByProject[session.projectId]
  return Boolean(project?.paused) || rawState?.paused === true
}

function resolveSessionQueuePause(session: SessionState): AgentSessionQueuePause | null {
  if (!isSessionProjectPaused(session)) return null
  return { kind: 'manual', reason: 'Run is paused' } as unknown as AgentSessionQueuePause
}

function stripQueuedDraftMeta(q: AgentJournalQueuedDraft): AgentSessionQueuedMessage {
  const { rawText: _r, skillNames: _s, orchMessageId: _m, createdAt: _c, ...wire } = q
  return wire
}

function normalizeQueuedPromptText(raw: string | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim()
}

function extractCommandReplyMessageId(reply: unknown): string | undefined {
  if (!reply || typeof reply !== 'object') return undefined
  const rec = reply as Record<string, unknown>
  if (typeof rec.message_id === 'string' && rec.message_id.trim()) {
    return rec.message_id.trim()
  }
  const data =
    rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : null
  if (data && typeof data.message_id === 'string' && data.message_id.trim()) {
    return data.message_id.trim()
  }
  const confirmed =
    rec.confirmed && typeof rec.confirmed === 'object'
      ? (rec.confirmed as Record<string, unknown>)
      : null
  const confirmedMsg =
    confirmed?.message && typeof confirmed.message === 'object'
      ? (confirmed.message as Record<string, unknown>)
      : null
  if (confirmedMsg && typeof confirmedMsg.id === 'string' && confirmedMsg.id.trim()) {
    return confirmedMsg.id.trim()
  }
  return undefined
}

type OrchCommandReplyDelivery = {
  messageId?: string
  deliveryTarget?: string
  receipt?: string
  downgradeReason?: string
}

function extractCommandReplyDelivery(reply: unknown): OrchCommandReplyDelivery {
  const messageId = extractCommandReplyMessageId(reply)
  if (!reply || typeof reply !== 'object') return { messageId }
  const rec = reply as Record<string, unknown>
  const data =
    rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : null
  const confirmed =
    rec.confirmed && typeof rec.confirmed === 'object'
      ? (rec.confirmed as Record<string, unknown>)
      : null
  const confirmedMsg =
    confirmed?.message && typeof confirmed.message === 'object'
      ? (confirmed.message as Record<string, unknown>)
      : null
  const deliveryTarget =
    (typeof data?.delivery_target === 'string' && data.delivery_target.trim()) ||
    (typeof confirmedMsg?.delivery_target === 'string' && confirmedMsg.delivery_target.trim()) ||
    undefined
  const receipt =
    (typeof data?.receipt === 'string' && data.receipt.trim()) ||
    (typeof confirmedMsg?.receipt === 'string' && confirmedMsg.receipt.trim()) ||
    undefined
  const downgradeReason =
    (typeof data?.downgrade_reason === 'string' && data.downgrade_reason.trim()) || undefined
  return { messageId, deliveryTarget, receipt, downgradeReason }
}

function formatSteerDowngradeNotice(
  session: SessionState,
  downgradeReason?: string
): string {
  const zh = getUiLanguageTag().toLowerCase().startsWith('zh')
  let reason = downgradeReason || ''
  if (!reason) {
    const rawState = getOrchHubSnapshot().stateSnapshotsByProject[session.projectId]
    const discussions =
      rawState?.discussions && typeof rawState.discussions === 'object'
        ? (rawState.discussions as Record<string, unknown>)
        : null
    const rawAgents =
      rawState?.agents && typeof rawState.agents === 'object'
        ? (rawState.agents as Record<string, Record<string, unknown>>)
        : null
    const rawAgent = rawAgents?.[session.agentId]
    if (discussions && discussions[session.agentId]) {
      reason = 'open_discussion'
    } else if (rawAgent?.compact_pending === true) {
      reason = 'compact_pending'
    } else if (Array.isArray(rawAgent?.holds) && rawAgent.holds.includes('turn')) {
      reason = 'turn_hold'
    }
  }
  if (reason === 'open_discussion') {
    return zh
      ? '当前存在未关闭的 Discussion，不支持回合中插队，已自动转为排队（本轮结束后发送）。'
      : 'An open discussion disables mid-turn steer — queued to send after this turn.'
  }
  if (reason === 'compact_pending') {
    return zh
      ? '当前正在等待上下文压缩，不支持回合中插队，已自动转为排队（压缩完成后发送）。'
      : 'Context compaction is pending — queued to send after compaction.'
  }
  if (reason === 'turn_hold') {
    return zh
      ? '当前轮次已锁定，暂不支持插队，已自动转为排队（本轮结束后发送）。'
      : 'Current turn is held — queued to send after this turn.'
  }
  return zh
    ? '当前智能体暂不支持回合中插队，已自动转为排队（本轮结束后发送）。'
    : 'Mid-turn steer is unavailable right now — queued to send after this turn.'
}

function reindexSessionQueuedMessages(session: SessionState): void {
  session.queuedMessages = session.queuedMessages.map((q, idx) =>
    q.position === idx ? q : { ...q, position: idx }
  )
}

function settleLingeringSessionItems(
  session: SessionState,
  turnOutcome: 'completed' | 'interrupted' = 'completed'
): AgentJournalRenderItem[] {
  if (session.isWorking) return []
  const now = Date.now()
  const settledItems: AgentJournalRenderItem[] = []
  for (const [id, item] of session.itemsById.entries()) {
    if (item.body.kind === 'turn' && item.body.state === 'running') {
      const startedAt = item.body.startedAt ?? item.observedAt
      const updated: AgentJournalRenderItem = {
        ...item,
        revision: item.revision + 1,
        body: {
          ...item.body,
          state: turnOutcome,
          completedAt: item.body.completedAt ?? now,
          durationMs: item.body.durationMs ?? Math.max(0, now - startedAt)
        }
      }
      session.itemsById.set(id, updated)
      settledItems.push(updated)
    } else if (
      item.body.kind === 'message' &&
      (item.body.state === 'running' || (item.body.state as string) === 'streaming')
    ) {
      const updated: AgentJournalRenderItem = {
        ...item,
        revision: item.revision + 1,
        body: {
          ...item.body,
          state: 'completed',
          completedAt: item.body.completedAt ?? now
        }
      }
      session.itemsById.set(id, updated)
      settledItems.push(updated)
    }
  }
  return settledItems
}

function resolveSessionLatestTurn(session: SessionState): AgentSessionLatestTurn | null {
  let newest: AgentJournalRenderItem | null = null
  for (const item of session.itemsById.values()) {
    if (item.body.kind !== 'turn') continue
    if (!newest || item.sequence >= newest.sequence) {
      newest = item
    }
  }
  if (!newest || newest.body.kind !== 'turn') return null
  const { kind: _k, ...turnBody } = newest.body
  return {
    itemId: newest.itemId,
    observedAt: newest.observedAt,
    turn:
      !session.isWorking && turnBody.state === 'running'
        ? {
            ...turnBody,
            state: 'completed',
            completedAt: turnBody.completedAt ?? Date.now()
          }
        : turnBody
  }
}

function reconcileSessionQueueAndTurnState(
  session: SessionState,
  opts?: {
    consumedEvents?: OrchWireEvent[]
    pendingInputs?: OrchWireEvent[]
    turnOutcome?: 'completed' | 'interrupted'
    fromStateSnapshot?: boolean
  }
): {
  changedItems: AgentJournalRenderItem[]
  removedItemIds: string[]
  queueChanged: boolean
  pauseChanged: boolean
} {
  const changedItems: AgentJournalRenderItem[] = []
  const removedItemIds: string[] = []
  let queueChanged = false

  if (opts?.pendingInputs !== undefined) {
    session.pendingInputIds = new Set(
      opts.pendingInputs
        .map((ev) => (typeof ev.message_id === 'string' ? ev.message_id.trim() : ''))
        .filter(Boolean)
    )
  }

  // 1. Reconcile against consumed WS input events (`StreamKind.INPUT`)
  if (opts?.consumedEvents && opts.consumedEvents.length > 0 && session.queuedMessages.length > 0) {
    const consumedIds = new Set<string>()
    const consumedUserTexts: string[] = []
    for (const ev of opts.consumedEvents) {
      const k = ev.kind ?? ev.type ?? ''
      const isInputEv =
        k === 'input' ||
        k === 'turn_input' ||
        k === 'user_input' ||
        (k === 'message' && (ev.role === 'user' || ev.sender === 'user'))
      if (!isInputEv) continue
      const mid = typeof ev.message_id === 'string' ? ev.message_id.trim() : ''
      if (mid) {
        consumedIds.add(mid)
        session.pendingInputIds.delete(mid)
      }
      const senderLower = (ev.sender ?? ev.sender_role ?? ev.role ?? '').trim().toLowerCase()
      if (!senderLower || senderLower === 'user' || senderLower === 'human') {
        const cleanTxt = normalizeQueuedPromptText(
          extractOrchSystemReminders(ev.text ?? ev.body ?? '').cleanText
        )
        if (cleanTxt) consumedUserTexts.push(cleanTxt)
      }
    }
    if (consumedIds.size > 0 || consumedUserTexts.length > 0) {
      const remainingTextPool = [...consumedUserTexts]
      const nextQueue = session.queuedMessages.filter((q) => {
        if (q.orchMessageId && consumedIds.has(q.orchMessageId)) {
          return false
        }
        const normDraft = normalizeQueuedPromptText(q.rawText)
        if (normDraft) {
          const textIdx = remainingTextPool.indexOf(normDraft)
          if (textIdx >= 0) {
            remainingTextPool.splice(textIdx, 1)
            return false
          }
        }
        return true
      })
      if (nextQueue.length !== session.queuedMessages.length) {
        session.queuedMessages = nextQueue
        reindexSessionQueuedMessages(session)
        queueChanged = true
      }
    }
  }

  // 2. Reconcile against Hub `/api/state` (`removable_messages` / `insertable_messages` / `waiting === 0` + idle status)
  const snap = getOrchHubSnapshot()
  const rawState = snap.stateSnapshotsByProject[session.projectId]
  const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
  const rawAgent = rawAgents[session.agentId]
  if (rawAgent) {
    if (opts?.fromStateSnapshot && typeof rawAgent.status === 'string') {
      const st = rawAgent.status.trim().toLowerCase()
      if (
        session.isWorking &&
        (st === 'idle' ||
          st === 'waiting_job' ||
          st === 'closed' ||
          st === 'failed' ||
          st === 'stopped')
      ) {
        session.isWorking = false
      }
    }
    if (session.queuedMessages.length > 0) {
      const removable = Array.isArray(rawAgent.removable_messages)
        ? new Set(
            rawAgent.removable_messages
              .map((entry) =>
                typeof entry === 'string'
                  ? entry
                  : entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
                    ? (entry as { id: string }).id
                    : ''
              )
              .filter(Boolean)
          )
        : null
      const insertable = Array.isArray(rawAgent.insertable_messages)
        ? new Set(rawAgent.insertable_messages.map(String))
        : rawAgent.insertable_messages && typeof rawAgent.insertable_messages === 'object'
          ? new Set(Object.keys(rawAgent.insertable_messages as Record<string, unknown>))
          : null
      const waitingCount =
        typeof rawAgent.waiting === 'number' ? rawAgent.waiting : null
      const hasBackendQueueMetadata =
        removable !== null || insertable !== null || waitingCount !== null
      if (hasBackendQueueMetadata) {
        const now = Date.now()
        // Never let an in-flight/stale `/api/state` poll wipe a freshly queued draft before
        // the backend state reflects it; real consumption still clears immediately via `consumedEvents`.
        const graceMs = 5000
        const nextQueue = session.queuedMessages.filter((q) => {
          if (now - q.createdAt < graceMs) return true
          if (q.orchMessageId && session.pendingInputIds.has(q.orchMessageId)) {
            return true
          }
          if (waitingCount === 0 && session.pendingInputIds.size === 0) {
            return false
          }
          if (
            q.orchMessageId &&
            (removable !== null || insertable !== null) &&
            !(removable?.has(q.orchMessageId)) &&
            !(insertable?.has(q.orchMessageId)) &&
            !session.pendingInputIds.has(q.orchMessageId)
          ) {
            return false
          }
          return true
        })
        if (nextQueue.length !== session.queuedMessages.length) {
          session.queuedMessages = nextQueue
          reindexSessionQueuedMessages(session)
          queueChanged = true
        }
      }
    }
  }

  // 3. Track pause transitions and prune stale/duplicate `status:paused:local:*` bubbles on resume
  const nowPaused = isSessionProjectPaused(session)
  const pauseChanged = session.lastKnownPaused !== nowPaused
  session.lastKnownPaused = nowPaused
  if (!nowPaused) {
    for (const key of Array.from(session.itemsById.keys())) {
      if (key.startsWith('status:paused:local:')) {
        session.itemsById.delete(key)
        session.localEchoItems.delete(key)
        removedItemIds.push(key)
      }
    }
    for (const key of Array.from(session.localEchoItems.keys())) {
      if (key.startsWith('status:paused:local:')) {
        session.localEchoItems.delete(key)
      }
    }
  }

  // 4. Settle any lingering `running` / `streaming` turn or message rows whenever `!session.isWorking`
  if (!session.isWorking) {
    const settled = settleLingeringSessionItems(session, opts?.turnOutcome ?? 'completed')
    if (settled.length > 0) {
      changedItems.push(...settled)
    }
  }

  return { changedItems, removedItemIds, queueChanged, pauseChanged }
}

function buildHistoryPage(
  session: SessionState,
  direction: 'tail' | 'before' | 'after' = 'tail'
): AgentSessionHistoryPage {
  const items = sortedSessionItems(session)
  const oldest = items.length > 0 ? { epoch: session.epoch, sequence: items[0]!.sequence } : null
  const newest =
    items.length > 0
      ? { epoch: session.epoch, sequence: items[items.length - 1]!.sequence }
      : { epoch: session.epoch, sequence: session.latestSeq }
  const nextCursor =
    direction === 'before'
      ? (oldest ?? { epoch: session.epoch, sequence: 0 })
      : (newest ?? { epoch: session.epoch, sequence: session.latestSeq })
  const queuePause = resolveSessionQueuePause(session)

  return {
    sessionId: session.sessionId,
    epoch: session.epoch,
    fence: session.fence,
    direction,
    items,
    removedItemIds: [],
    submissions: [...session.submissions],
    window: {
      oldest,
      newest,
      nextCursor
    },
    liveCursor: { epoch: session.epoch, sequence: session.latestSeq },
    hasOlder: session.hasOlder,
    hasNewer: false,
    queuedMessages: session.queuedMessages.map(stripQueuedDraftMeta),
    queuePause,
    nextQueuedMessageId: queuePause ? null : (session.queuedMessages[0]?.messageId ?? null),
    latestTurn: resolveSessionLatestTurn(session),
    working: session.isWorking
  }
}

function emitBatchToSession(
  session: SessionState,
  changedItems: AgentJournalRenderItem[],
  options?: { includeCommands?: boolean; removedItemIds?: string[] }
): void {
  if (session.subscribers.size === 0) return
  const queuePause = resolveSessionQueuePause(session)
  const frame: AgentSessionSubscribeEvent = {
    type: 'batch',
    sessionId: session.sessionId,
    fence: session.fence,
    batch: {
      cursor: { epoch: session.epoch, sequence: session.latestSeq },
      items: changedItems,
      removedItemIds: options?.removedItemIds ?? [],
      submissions: [...session.submissions]
    },
    queuedMessages: session.queuedMessages.map(stripQueuedDraftMeta),
    queuePause,
    nextQueuedMessageId: queuePause ? null : (session.queuedMessages[0]?.messageId ?? null),
    latestTurn: resolveSessionLatestTurn(session),
    working: session.isWorking,
    ...(options?.includeCommands ? { commands: session.commands } : {})
  }
  for (const sub of session.subscribers.values()) {
    sub(frame)
  }
}

function resetSessionClientJournalAndEmit(session: SessionState): void {
  session.itemsById.clear()
  session.localEchoItems.clear()
  session.appliedWireSeqs.clear()
  session.assistantSegmentByTurn.clear()
  session.turnOpenerByTurn.clear()
  session.pendingInputIds.clear()
  session.blobByItemId.clear()
  session.sendMessageMetaByItemId.clear()
  session.queuedMessages = []
  session.isWorking = false
  session.wireLatestSeq = 0
  session.oldestLineIndex = null
  session.hasOlderWs = false
  session.hasOlderLive = false
  session.hasOlder = false
  session.epoch = String(parseOrchEpochNumber(session.epoch) + 1)
  session.fence += 1
  session.latestSeq = SEQUENCE_BASE_OFFSET
  const page = buildHistoryPage(session, 'tail')
  if (session.subscribers.size === 0) return
  const resetFrame: AgentSessionSubscribeEvent = {
    type: 'reset',
    sessionId: session.sessionId,
    reset: 'epoch_changed',
    page,
    fence: session.fence,
    queuedMessages: [],
    commands: session.commands
  }
  for (const sub of session.subscribers.values()) {
    sub(resetFrame)
  }
}

function resolveCatalogModelEntry(
  rawQuery: string,
  catalog: readonly OrchModelEntry[]
): OrchModelEntry | undefined {
  const q = rawQuery.trim()
  if (!q || catalog.length === 0) return undefined
  const qLow = q.toLowerCase()
  return (
    catalog.find((m) => m.id === q) ??
    catalog.find((m) => m.id.toLowerCase() === qLow) ??
    catalog.find((m) => m.model === q || m.model.toLowerCase() === qLow) ??
    catalog.find((m) => (m.label ?? '').trim().toLowerCase() === qLow) ??
    catalog.find((m) =>
      Array.isArray(m.aliases) && m.aliases.some((a) => a.trim().toLowerCase() === qLow)
    ) ??
    catalog.find(
      (m) =>
        m.id.toLowerCase().endsWith(`.${qLow}`) ||
        m.model.toLowerCase().includes(qLow)
    )
  )
}

export function injectOrchStreamFrameForTests(
  sessionId: string,
  kind: 'snapshot' | 'batch' | 'reset' | 'before',
  msg: Record<string, unknown>
): void {
  const session = getOrCreateSessionState(sessionId)
  handleAgentStreamFrame(session, kind, msg)
}

export function resetOrchChatRuntimeSessionsForTests(): void {
  for (const hub of projectHubs.values()) {
    if (hub.reconnectTimer) {
      clearTimeout(hub.reconnectTimer)
      hub.reconnectTimer = null
    }
    hub.ws?.close()
    hub.sessionsByAgent.clear()
  }
  projectHubs.clear()
  statusSubscribers.clear()
  if (messageRemindersByItemId.size > 0) {
    messageRemindersByItemId.clear()
    emitMessageRemindersChanged()
  }
}

async function loadAndPublishSessionCommands(
  session: SessionState
): Promise<AgentSessionSlashCommand[]> {
  const skills = await fetchOrchSkills(session.projectId)
  const seen = new Set<string>()
  const skillCmds: AgentSessionSlashCommand[] = []
  for (const s of skills) {
    if (!s.name || seen.has(s.name)) continue
    seen.add(s.name)
    skillCmds.push({
      name: s.name,
      kind: 'skill',
      description: s.description ?? `${s.scope} skill`,
      path: s.path || `.orch/skills/${s.name}/SKILL.md`
    })
  }
  const commands = [...buildBuiltinSlashCommands(), ...skillCmds]
  session.commands = commands
  emitBatchToSession(session, [], { includeCommands: true })
  return commands
}

function buildBuiltinSlashCommands(): AgentSessionSlashCommand[] {
  return [
    { name: 'model', kind: 'command', builtin: true, description: 'Switch model for this agent' },
    { name: 'effort', kind: 'command', builtin: true, description: 'Switch reasoning effort' },
    { name: 'compact', kind: 'command', builtin: true, argumentHint: '[note]', description: 'Compact conversation context' },
    { name: 'reset', kind: 'command', builtin: true, description: 'Reset conversation session cleanly' },
    { name: 'clear', kind: 'command', builtin: true, description: 'Clear conversation context' }
  ]
}

function handleAgentStreamFrame(
  session: SessionState,
  kind: 'snapshot' | 'batch' | 'reset' | 'before',
  msg: Record<string, unknown>
): void {
  const events = Array.isArray(msg.events) ? (msg.events as OrchWireEvent[]) : []
  const pendingInputs = Array.isArray(msg.pendingInputs)
    ? (msg.pendingInputs as OrchWireEvent[])
    : []
  if (typeof msg.working === 'boolean') {
    session.isWorking = msg.working
  }
  if (typeof msg.hasOlder === 'boolean') {
    session.hasOlderWs = msg.hasOlder
    session.hasOlder = Boolean(session.hasOlderWs || session.hasOlderLive)
  }
  const cursor = msg.cursor as OrchWireCursor | undefined
  if (cursor?.epoch !== undefined) {
    session.epoch = String(cursor.epoch)
  }
  if (typeof cursor?.seq === 'number') {
    if (cursor.seq > session.wireLatestSeq) {
      session.wireLatestSeq = cursor.seq
    }
    const mappedSeq = SEQUENCE_BASE_OFFSET + cursor.seq
    if (mappedSeq > session.latestSeq) {
      session.latestSeq = mappedSeq
    }
  }
  if (kind === 'reset') {
    session.itemsById.clear()
    session.localEchoItems.clear()
    session.appliedWireSeqs.clear()
    session.assistantSegmentByTurn.clear()
    session.turnOpenerByTurn.clear()
    session.pendingInputIds.clear()
    session.blobByItemId.clear()
    session.sendMessageMetaByItemId.clear()
    session.queuedMessages = []
    session.wireLatestSeq = typeof cursor?.seq === 'number' ? cursor.seq : 0
    session.oldestLineIndex = null
    session.hasOlderWs = false
    session.hasOlderLive = false
    session.hasOlder = false
    session.liveTailLoaded = false
    session.fence += 1
  }
  if (kind === 'snapshot' && events.length > 0 && !session.hasOlderLive) {
    // Only drop synthetic legacy (`{"k":"text"}`) tail rows when WS snapshot covers the entire tail; never touch v2 rows!
    for (const key of Array.from(session.itemsById.keys())) {
      if (key.startsWith('live:tail:')) {
        session.itemsById.delete(key)
      }
    }
  }
  const changed = convertOrchEventsToRenderItems(session, events, {
    prependOlder: kind === 'before'
  })
  if (kind === 'before') {
    const minWireSeq = getMinLoadedWireSeq(session)
    session.hasOlderWs =
      Boolean(msg.hasOlder) && events.length > 0 && (minWireSeq === null || minWireSeq > 1)
  }
  reconcileSessionHasOlder(session)
  const pendingRemovedIds: string[] = []
  if (pendingInputs.length > 0) {
    const pendingChanged = convertOrchEventsToRenderItems(session, pendingInputs, {
      isPendingInput: true,
      removedItemIds: pendingRemovedIds
    })
    if (pendingChanged.length > 0) {
      changed.push(...pendingChanged)
    }
  }
  const reconciled = reconcileSessionQueueAndTurnState(session, {
    consumedEvents: events,
    ...(Array.isArray(msg.pendingInputs) || kind === 'snapshot' || kind === 'reset'
      ? { pendingInputs }
      : {})
  })
  if (pendingRemovedIds.length > 0) {
    reconciled.removedItemIds.push(...pendingRemovedIds)
  }
  if (reconciled.changedItems.length > 0) {
    changed.push(...reconciled.changedItems)
  }
  if (session.subscribers.size > 0 && session.isShown && session.wireLatestSeq > 0) {
    markOrchAgentChatSeen(session.projectId, session.agentId, { seq: session.wireLatestSeq })
  }
  // Preserve locally echoed paused/user items across WS snapshots & state refreshes
  if (session.localEchoItems.size > 0) {
    const serverUserTexts = new Set<string>()
    for (const [id, item] of session.itemsById.entries()) {
      if (id.startsWith('msg:user:local:') || id.startsWith('status:paused:local:')) continue
      if (item.body.kind === 'message' && item.body.role === 'user') {
        const txt = item.body.blocks
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text.trim())
          .join('\n')
        if (txt) serverUserTexts.add(txt)
      }
    }
    for (const [echoId, echoItem] of Array.from(session.localEchoItems.entries())) {
      if (echoItem.body.kind === 'message' && echoItem.body.role === 'user') {
        const txt = echoItem.body.blocks
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text.trim())
          .join('\n')
        if (txt && serverUserTexts.has(txt)) {
          session.localEchoItems.delete(echoId)
          session.itemsById.delete(echoId)
          reconciled.removedItemIds.push(echoId)
          continue
        }
      }
      const nextSeq = Math.max(echoItem.sequence, session.latestSeq + 1)
      const preserved =
        nextSeq !== echoItem.sequence ? { ...echoItem, sequence: nextSeq } : echoItem
      if (nextSeq > session.latestSeq) session.latestSeq = nextSeq
      session.localEchoItems.set(echoId, preserved)
      session.itemsById.set(echoId, preserved)
    }
  }

  if (kind === 'before') {
    const page = buildHistoryPage(session, 'before')
    const resolvers = session.pendingBeforeResolvers.splice(0)
    for (const resolve of resolvers) {
      resolve(page)
    }
    return
  }

  if (kind === 'snapshot' || kind === 'reset') {
    const page = buildHistoryPage(session, 'tail')
    const frame: AgentSessionSubscribeEvent =
      kind === 'reset'
        ? {
            type: 'reset',
            sessionId: session.sessionId,
            reset: 'epoch_changed',
            page,
            fence: session.fence,
            queuedMessages: page.queuedMessages,
            commands: session.commands
          }
        : {
            type: 'snapshot',
            sessionId: session.sessionId,
            page,
            fence: session.fence,
            queuedMessages: page.queuedMessages,
            commands: session.commands
          }
    for (const sub of session.subscribers.values()) {
      sub(frame)
    }
    return
  }

  emitBatchToSession(session, changed, { removedItemIds: reconciled.removedItemIds })
}

export function orchPermissionChoicesForAgent(
  orcaAgent?: string
): readonly AgentChatPermissionMode[] {
  const clean = (orcaAgent ?? '').trim().toLowerCase()
  if (clean === 'codex') return ['ask', 'auto', 'full-access']
  if (clean === 'opencode' || clean === 'opencode2') return ['ask', 'full-access']
  return ['ask', 'accept-edits', 'auto', 'full-access']
}

export function mapOrchPermissionToOrcaMode(
  rawMode: string | undefined,
  orcaAgent?: string,
  role?: string
): AgentChatPermissionMode {
  const modes = orchPermissionChoicesForAgent(orcaAgent)
  const m = (rawMode ?? '').trim().toLowerCase()
  let desired: AgentChatPermissionMode
  if (!m) {
    desired =
      role === 'fixer'
        ? 'full-access'
        : modes.includes('accept-edits')
          ? 'accept-edits'
          : modes.includes('auto')
            ? 'auto'
            : 'full-access'
  } else if (m === 'default' || m === 'ask' || m === 'plan' || m === 'read-only') {
    desired = 'ask'
  } else if (
    m === 'autoedit' ||
    m === 'auto-edit' ||
    m === 'acceptedits' ||
    m === 'accept-edits' ||
    m === 'accept_edits'
  ) {
    desired = 'accept-edits'
  } else if (m === 'fullauto' || m === 'full-auto' || m === 'auto') {
    desired = 'auto'
  } else {
    desired = 'full-access'
  }
  if (modes.includes(desired)) return desired
  if (desired === 'accept-edits' && modes.includes('auto')) return 'auto'
  if ((desired === 'accept-edits' || desired === 'auto') && modes.includes('full-access')) {
    return 'full-access'
  }
  return modes[0] ?? 'ask'
}

export function mapOrcaModeToOrchPermission(rawValue: string): {
  orchMode: string
  orcaMode: AgentChatPermissionMode
} {
  const v = rawValue.trim()
  const lower = v.toLowerCase()
  if (lower === 'ask' || lower === 'default') {
    return { orchMode: 'default', orcaMode: 'ask' }
  }
  if (lower === 'plan') {
    return { orchMode: 'plan', orcaMode: 'ask' }
  }
  if (
    lower === 'accept-edits' ||
    lower === 'acceptedits' ||
    lower === 'autoedit' ||
    lower === 'auto-edit' ||
    lower === 'accept_edits'
  ) {
    return { orchMode: 'autoEdit', orcaMode: 'accept-edits' }
  }
  if (lower === 'auto' || lower === 'fullauto' || lower === 'full-auto') {
    return { orchMode: 'fullAuto', orcaMode: 'auto' }
  }
  return { orchMode: 'bypassPermissions', orcaMode: 'full-access' }
}

function estimateSessionTranscriptTokens(session: SessionState): number {
  let chars = 0
  for (const item of session.itemsById.values()) {
    if (item.body.kind === 'message') {
      for (const block of item.body.blocks) {
        if (block.type === 'text' && typeof block.text === 'string') {
          chars += block.text.length
        }
      }
    } else if (item.body.kind === 'tool-call') {
      if (item.body.output?.head) {
        chars += item.body.output.head.length
      }
      if (item.body.input) {
        try {
          chars += JSON.stringify(item.body.input).length
        } catch {
          // ignore non-serializable tool input
        }
      }
    }
  }
  return Math.max(0, Math.round(chars / 4))
}

function defaultContextWindowForModel(modelId?: string): number {
  const lower = (modelId ?? '').toLowerCase()
  if (lower.includes('gemini')) return 1_000_000
  if (lower.includes('gpt-5') || lower.includes('codex')) return 400_000
  return 200_000
}

export function buildOrchSessionOptionDescriptors(args: {
  orcaAgent: string
  models: readonly AgentSessionModelOption[]
  currentModel: string | undefined
  currentEffort: string | undefined
  currentPermissionMode: AgentChatPermissionMode
}): SessionOptionDescriptor[] {
  const modelChoices = args.models.map((m) => ({
    value: m.id,
    label: m.label,
    ...(m.description ? { description: m.description } : {})
  }))
  const activeModel =
    args.models.find((m) => m.id === args.currentModel) ?? args.models[0]
  const effortChoices = (
    activeModel?.efforts ?? [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' }
    ]
  ).map((e) => ({
    value: e.value,
    label: e.label
  }))
  const permModes = orchPermissionChoicesForAgent(args.orcaAgent)
  const permCopy: Record<AgentChatPermissionMode, { label: string; description: string }> = {
    ask: {
      label: 'Ask for approval',
      description: "Asks before edits or commands it isn't already allowed to make"
    },
    'accept-edits': {
      label: 'Accept edits',
      description: 'Approves file edits and file commands; asks for the rest'
    },
    auto: {
      label: 'Approve for me',
      description: 'Reviews approval requests automatically'
    },
    'full-access': {
      label: 'Full access',
      description: 'Never asks before edits or commands'
    }
  }
  return [
    {
      id: 'model',
      label: 'Model',
      category: 'model',
      kind: {
        type: 'select',
        currentValue: args.currentModel,
        choices: modelChoices
      },
      valueSource: 'applied',
      transport: 'agent-session',
      settable: true
    },
    {
      id: 'effort',
      label: 'Effort',
      category: 'thought_level',
      kind: {
        type: 'select',
        currentValue: args.currentEffort,
        choices: effortChoices
      },
      valueSource: 'applied',
      transport: 'agent-session',
      settable: true
    },
    {
      id: AGENT_CHAT_PERMISSION_MODE_OPTION_ID,
      label: 'Permissions',
      description: permCopy[args.currentPermissionMode]?.label ?? 'Permissions',
      category: 'mode',
      kind: {
        type: 'select',
        currentValue: args.currentPermissionMode,
        settingsAgent: args.orcaAgent,
        choices: permModes.map((mode) => ({
          value: mode,
          ...permCopy[mode]
        }))
      },
      valueSource: 'applied',
      transport: 'agent-session',
      settable: true
    }
  ]
}

function projectAgentStatuses(): AgentSessionStatusSummary[] {
  const snap = getOrchHubSnapshot()
  const out: AgentSessionStatusSummary[] = []
  for (const project of snap.projects) {
    const worktreeId = worktreeIdForOrchProject(project)
    const rawState = snap.stateSnapshotsByProject[project.id]
    const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
    const hub = projectHubs.get(project.id)
    for (const member of project.roster) {
      const sid = orchSessionId(project.id, member.id)
      const session = hub?.sessionsByAgent.get(member.id)
      const orcaAgent = mapOrchBackendToOrcaAgent(member.backend)
      const rawAgent = rawAgents[member.id]
      const rawPerm =
        typeof rawAgent?.permission_mode === 'string' ? rawAgent.permission_mode : ''
      const effectivePerm =
        session?.optimisticPermissionMode ??
        mapOrchPermissionToOrcaMode(rawPerm, orcaAgent, member.role)
      const isWorking = member.status === 'working' || member.status === 'running'
      const needsAttention = member.pending_question === true || member.status === 'needs_you'
      out.push({
        sessionId: sid,
        workspaceId: worktreeId,
        agent: orcaAgent,
        status: needsAttention ? 'attention' : isWorking ? 'working' : 'idle',
        hostExecutionOwned: true,
        hostExecutionPhase: 'ready',
        launchPermissionMode: effectivePerm,
        runningPermissionMode: effectivePerm,
        runtimePermission: {
          fence: session?.fence ?? 1,
          mode: effectivePerm
        },
        ...(session?.stagedTargetSelection
          ? { stagedTargetSelection: session.stagedTargetSelection }
          : {}),
        latestPrompt: member.summary_phrase ?? '',
        model: member.model,
        reportedModel: member.model,
        effort: member.effort || undefined,
        ...(member.active_tool && isWorking ? { toolName: member.active_tool } : {}),
        ...(needsAttention
          ? {
              attentionAsksOnlyQuestions: true as const,
              awaitsBlockingQuestion: { text: member.summary_phrase || 'Question awaiting answer' }
            }
          : {}),
        conversationName: member.display || member.id,
        conversationNameSource: 'user',
        updatedAt: Date.now()
      })
    }
  }
  return out
}

function broadcastProjectedStatuses(): void {
  if (statusSubscribers.size === 0) return
  const ev: AgentSessionStatusEvent = {
    type: 'snapshot',
    sessions: projectAgentStatuses()
  }
  for (const cb of statusSubscribers) {
    cb(ev)
  }
}

subscribeOrchHubStore(() => {
  reconcileOptimisticGateStateWithStore()
  reconcileSeenUnreadBadgesInStore()
  for (const hub of projectHubs.values()) {
    for (const session of hub.sessionsByAgent.values()) {
      const rec = reconcileSessionQueueAndTurnState(session, { fromStateSnapshot: true })
      if (
        rec.changedItems.length > 0 ||
        rec.removedItemIds.length > 0 ||
        rec.queueChanged ||
        rec.pauseChanged
      ) {
        emitBatchToSession(session, rec.changedItems, {
          removedItemIds: rec.removedItemIds
        })
      }
    }
  }
  broadcastProjectedStatuses()
})

function mapModelsToOrcaOptions(
  entries: OrchModelEntry[],
  currentModelId?: string
): AgentSessionModelOption[] {
  if (entries.length === 0) {
    const fallbackModel = currentModelId || 'claude-sonnet-4-6'
    return [
      {
        id: fallbackModel,
        label: fallbackModel,
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' }
        ]
      }
    ]
  }
  return entries.map((entry, index) => {
    const id = entry.id || entry.model
    const rawEfforts = entry.efforts && entry.efforts.length > 0 ? entry.efforts : ['low', 'medium', 'high']
    const efforts: AgentSessionOptionChoice[] = rawEfforts.map((eff) => ({
      value: eff,
      label: eff.charAt(0).toUpperCase() + eff.slice(1)
    }))
    return {
      id,
      label: entry.label || `${entry.model} (${entry.backend})`,
      description: entry.tier ? `${entry.backend} · ${entry.tier}` : entry.backend,
      isDefault: currentModelId ? id === currentModelId || entry.model === currentModelId : index === 0,
      defaultEffort: entry.default_effort || efforts[1]?.value || efforts[0]?.value,
      efforts
    }
  })
}

function okRpc<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: 'orch',
    ok: true,
    result,
    _meta: {
      runtimeId: 'orch-v2'
    }
  }
}

function okMutation<T>(session: SessionState, value: T): AgentSessionMutationResult<T> {
  return {
    ok: true,
    replayed: false,
    fence: session.fence,
    cursor: { epoch: session.epoch, sequence: session.latestSeq },
    value
  }
}

function toEpochMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return raw > 1e12 ? raw : Math.round(raw * 1000)
}

async function lookupFullSendMessageFromApi(
  session: SessionState,
  meta: OrchSendMessageMeta
): Promise<Record<string, unknown> | null> {
  try {
    const query: Record<string, string | number> = { limit: 100 }
    if (meta.to) {
      query.agent = meta.to
    }
    const res = await orchFetchJson<{ messages?: Array<Record<string, unknown>> }>('messages', {
      project: session.projectId,
      query
    })
    const rows = Array.isArray(res.messages) ? res.messages : []
    if (rows.length === 0) return null

    // 1. Exact message_id match
    if (meta.messageId) {
      const byId = rows.find((r) => typeof r.id === 'string' && r.id === meta.messageId)
      if (byId) return byId
    }

    const fromSender = rows.filter((r) => {
      const sender = typeof r.sender === 'string' ? r.sender.trim() : ''
      const recipient = typeof r.recipient === 'string' ? r.recipient.trim() : ''
      const recipientMatches = !meta.to || recipient === meta.to
      return recipientMatches && (!sender || sender === session.agentId)
    })
    const pool =
      fromSender.length > 0
        ? fromSender
        : rows.filter((r) => {
            const recipient = typeof r.recipient === 'string' ? r.recipient.trim() : ''
            return !meta.to || recipient === meta.to
          })
    if (pool.length === 0) return null

    // 2. Match by body prefix (stripping trailing ellipsis from truncated wire `call`)
    const cleanPrefix = meta.body.replace(/(?:\.\.\.|…)+$/, '').trim()
    if (cleanPrefix.length >= 8) {
      const byPrefix = pool.find(
        (r) => typeof r.body === 'string' && r.body.trim().startsWith(cleanPrefix)
      )
      if (byPrefix) return byPrefix
    }

    // 3. Match by turn id
    if (meta.turnKey) {
      const byTurn = pool.find((r) => typeof r.turn === 'string' && r.turn === meta.turnKey)
      if (byTurn) return byTurn
    }

    // 4. Closest timestamp to observedAt
    let best: Record<string, unknown> | null = null
    let bestDelta = Number.POSITIVE_INFINITY
    for (const row of pool) {
      const ts = toEpochMs(row.sent_at) || toEpochMs(row.created)
      const delta = ts > 0 ? Math.abs(ts - meta.observedAt) : Number.MAX_SAFE_INTEGER
      if (delta < bestDelta) {
        bestDelta = delta
        best = row
      }
    }
    return best ?? pool[pool.length - 1] ?? null
  } catch {
    return null
  }
}

async function readToolOutput(
  session: SessionState,
  itemId: string
): Promise<AgentJournalRenderItem | null> {
  const existing = session.itemsById.get(itemId)
  if (!existing) return null
  if (existing.body.kind !== 'tool-call') return existing

  const sha = session.blobByItemId.get(itemId) || existing.body.output?.digest
  const isOrchSend =
    Boolean(sha && sha.startsWith('orch-send:')) ||
    session.sendMessageMetaByItemId.has(itemId) ||
    isOrchSendMessageToolName(existing.body.name)

  if (isOrchSend) {
    let meta = session.sendMessageMetaByItemId.get(itemId)
    if (!meta) {
      const parsed = parseOrchSendMessageInput(existing.body.input)
      meta = {
        callKey: existing.body.callId ?? itemId,
        to: parsed.to,
        body: parsed.body ?? '',
        bodyTruncated: !parsed.body || Boolean(parsed.truncated),
        review: Boolean(parsed.review),
        criticInstructions: parsed.critic_instructions ?? '',
        skills: parsed.skills ?? [],
        observedAt: existing.observedAt
      }
      session.sendMessageMetaByItemId.set(itemId, meta)
    }

    const needsMessagesLookup =
      !meta.body || meta.bodyTruncated || (meta.review && !meta.criticInstructions)
    if (needsMessagesLookup) {
      const matched = await lookupFullSendMessageFromApi(session, meta)
      if (matched) {
        if (typeof matched.body === 'string' && matched.body.trim().length >= meta.body.length) {
          meta.body = matched.body
          meta.bodyTruncated = false
        }
        if (
          typeof matched.critic_instructions === 'string' &&
          matched.critic_instructions.trim()
        ) {
          meta.criticInstructions = matched.critic_instructions
        }
        if (typeof matched.review === 'boolean') {
          meta.review = matched.review
        }
        if (Array.isArray(matched.skills) && matched.skills.length > 0 && meta.skills.length === 0) {
          meta.skills = matched.skills
            .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .map((s) => s.trim())
        }
        session.sendMessageMetaByItemId.set(itemId, meta)
      }
    }

    let fullText = formatOrchSendMessageBody({
      body: meta.body,
      review: meta.review,
      critic_instructions: meta.criticInstructions,
      skills: meta.skills
    })
    if (!fullText && existing.body.state === 'failed' && meta.rawToolOutput) {
      fullText = meta.rawToolOutput
    }
    const hydrated: AgentJournalRenderItem = {
      ...existing,
      revision: existing.revision + 1,
      shortened: undefined,
      body: {
        ...existing.body,
        output: {
          head: fullText,
          byteLength: fullText.length,
          digest: sha || `orch-send:${meta.callKey}`,
          truncated: false
        }
      }
    }
    session.itemsById.set(itemId, hydrated)
    return hydrated
  }

  if (sha && !sha.startsWith('inline-')) {
    try {
      const blobUrl = orchApiUrl(`blob/${sha}`, undefined, { project: session.projectId })
      const resp = await fetch(blobUrl)
      if (resp.ok) {
        const fullText = await resp.text()
        const hydrated: AgentJournalRenderItem = {
          ...existing,
          revision: existing.revision + 1,
          shortened: undefined,
          body: {
            ...existing.body,
            output: {
              head: fullText,
              byteLength: fullText.length,
              digest: sha,
              truncated: false
            }
          }
        }
        session.itemsById.set(itemId, hydrated)
        return hydrated
      }
    } catch {
      // fall through to cached item
    }
  }
  return existing
}

export function createOrchRuntimeApi(): NonNullable<Partial<PreloadApi>['runtime']> {
  const localSkillsApi = createOrchSkillsPreloadApi()
  const localFsApi = createOrchFileApi()
  const localGitApi = createOrchGitApi()

  const runtimeStatus: RuntimeStatus = {
    runtimeId: 'orch-v2',
    rendererGraphEpoch: 1,
    graphStatus: 'ready',
    authoritativeWindowId: 1,
    liveTabCount: 1,
    liveLeafCount: 1,
    runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
    minCompatibleRuntimeClientVersion: 2,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    capabilities: Array.from(
      new Set([
        ...RUNTIME_CAPABILITIES.filter((cap) => cap !== 'mcp-servers.v1'),
        AGENT_CLI_UPDATE_RUNTIME_CAPABILITY,
        MANAGED_RUNTIME_INSTALL_RUNTIME_CAPABILITY,
        AGENT_SESSION_COHERENT_MODEL_CATALOG_CAPABILITY,
        AGENT_SESSION_PERMISSION_MODES_RUNTIME_CAPABILITY,
        AGENT_SESSION_PERMISSION_OWN_RUNTIME_CAPABILITY,
        STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY,
        STRUCTURED_AGENT_SESSION_AVAILABILITY_RUNTIME_CAPABILITY
      ])
    )
  }

  return {
    syncAgentStatus: async () => ({ accepted: false, reason: 'superseded' }),
    syncWindowGraph: async () => runtimeStatus,
    getStatus: async () => runtimeStatus,
    getTerminalFitOverrides: () => Promise.resolve([]),
    getTerminalDrivers: () => Promise.resolve([]),
    getBrowserDrivers: () => Promise.resolve([]),
    getBrowserRemoteViewerPages: () => Promise.resolve([]),
    getClientHostedBrowserRows: () => Promise.resolve([]),
    restoreTerminalFit: () => Promise.resolve({ restored: false }),
    reclaimBrowserForDesktop: () => Promise.resolve({ reclaimed: false }),
    onTerminalFitOverrideChanged: () => noopUnsubscribe,
    onTerminalDriverChanged: () => noopUnsubscribe,
    onNativeChatLaunchDraftResolved: () => noopUnsubscribe,
    onBrowserDriverChanged: () => noopUnsubscribe,
    onBrowserRemoteViewersChanged: () => noopUnsubscribe,
    onClientHostedBrowserRowsChanged: () => noopUnsubscribe,
    onSidebarInputsChanged: () => noopUnsubscribe,
    onOrchestrationSessionWorkersChanged: () => noopUnsubscribe,

    subscribe: async ({ method, params }, callback) => {
      if (method === 'agentSession.subscribe') {
        const p = (params ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(p.sessionId ?? 'manager')
        const hub = getOrCreateProjectHub(session.projectId)
        const token = nextLocalSubToken++
        session.isShown = true
        markOrchAgentChatSeen(session.projectId, session.agentId, { seq: session.wireLatestSeq })
        session.subscribers.set(token, (frame) => {
          callback(okRpc(frame))
        })
        subscribeAgentOnWs(hub, session)
        // Deliver immediate initial snapshot so NativeChat renders with zero wait
        queueMicrotask(() => {
          if (!session.subscribers.has(token)) return
          const initialPage = buildHistoryPage(session, 'tail')
          const initial: AgentSessionSubscribeEvent = {
            type: 'snapshot',
            sessionId: session.sessionId,
            page: initialPage,
            fence: session.fence,
            queuedMessages: initialPage.queuedMessages,
            commands: session.commands
          }
          callback(okRpc(initial))
          void loadAndPublishSessionCommands(session)
          void ensureSessionLiveTailLoaded(session).then((didLoad) => {
            if (!didLoad || !session.subscribers.has(token)) return
            const tailPage = buildHistoryPage(session, 'tail')
            const tailFrame: AgentSessionSubscribeEvent = {
              type: 'snapshot',
              sessionId: session.sessionId,
              page: tailPage,
              fence: session.fence,
              queuedMessages: tailPage.queuedMessages,
              commands: session.commands
            }
            callback(okRpc(tailFrame))
          })
        })
        return {
          sendBinary: () => {},
          unsubscribe: () => {
            session.subscribers.delete(token)
            if (session.subscribers.size === 0) {
              session.isShown = false
              sendWs(hub, {
                type: 'unsubscribe',
                fence: {
                  clientId: hub.clientId,
                  subscriptionId: session.wsSubId,
                  agent: session.agentId
                }
              })
            }
          }
        }
      }

      if (method === 'managedRuntime.subscribe') {
        let active = true
        queueMicrotask(() => {
          if (!active) return
          callback(
            okRpc({
              type: 'state' as const,
              state: {
                source: 'system' as const,
                version: 'managed',
                operation: null
              }
            })
          )
        })
        return {
          sendBinary: () => {},
          unsubscribe: () => {
            active = false
          }
        }
      }

      if (method === 'agentSession.subscribeStatus') {
        const handler = (ev: AgentSessionStatusEvent) => callback(okRpc(ev))
        statusSubscribers.add(handler)
        queueMicrotask(() => {
          if (statusSubscribers.has(handler)) {
            handler({ type: 'snapshot', sessions: projectAgentStatuses() })
          }
        })
        return {
          sendBinary: () => {},
          unsubscribe: () => {
            statusSubscribers.delete(handler)
          }
        }
      }

      if (method === 'layout.subscribe') {
        const stop = subscribeOrchLayout((frame) => {
          callback(okRpc(frame))
        })
        return {
          sendBinary: () => {},
          unsubscribe: stop
        }
      }

      if (method === 'agentSession.subscribeAvailability') {
        let active = true
        queueMicrotask(() => {
          if (!active) return
          const frame = {
            type: 'availability' as const,
            agents: ['claude', 'codex', 'opencode', 'antigravity', 'qwen-code', 'qoder'].map(
              (agent) => ({
                agent,
                state: 'available' as const,
                chatProgram: 'available' as const
              })
            )
          }
          callback(okRpc(frame))
        })
        return {
          sendBinary: () => {},
          unsubscribe: () => {
            active = false
          }
        }
      }

      if (method === 'accounts.antigravityLoginSubscribe') {
        queueMicrotask(() => {
          callback(okRpc({ loginRevision: 0, followId: 'orch-local' }))
        })
        return { sendBinary: () => {}, unsubscribe: () => {} }
      }

      if (method === 'accounts.antigravityChatSignInSubscribe') {
        queueMicrotask(() => {
          callback(okRpc({ revision: 0, auth: 'unknown' as const, flow: null }))
        })
        return { sendBinary: () => {}, unsubscribe: () => {} }
      }

      if (
        method === 'agentSession.subscribeTurnCompletions' ||
        method === 'accounts.subscribe' ||
        method === 'agentCliUpdate.subscribe'
      ) {
        return { sendBinary: () => {}, unsubscribe: () => {} }
      }

      const oneShot = await createOrchRuntimeApi().call!({ method, params })
      queueMicrotask(() => callback(oneShot))
      return { sendBinary: () => {}, unsubscribe: () => {} }
    },

    call: async ({ method, params }) => {
      const p = (params ?? {}) as Record<string, unknown>

      if (method === 'status.get') {
        return okRpc(runtimeStatus)
      }

      if (method === 'agentSession.agents') {
        const snap = getOrchHubSnapshot()
        const pid = snap.activeProjectId
        const [accResp, modelsResp] = await Promise.all([
          fetchOrchAccounts(pid).catch(() => ({ ok: true, providers: [], channels: [] })),
          fetchOrchModels(pid).catch(() => ({ models: [] }))
        ])
        const orderedBackends: string[] = []
        const seenBackends = new Set<string>()
        const pushBackend = (raw: string | undefined) => {
          const b = (raw ?? '').trim().toLowerCase()
          if (!b || seenBackends.has(b)) return
          seenBackends.add(b)
          orderedBackends.push(b)
        }
        for (const prov of accResp.providers ?? []) {
          pushBackend(prov.backend)
        }
        for (const m of modelsResp.models ?? []) {
          pushBackend(m.backend)
        }
        for (const fallback of ['claude', 'codex', 'opencode', 'agy', 'qwen', 'qoder']) {
          pushBackend(fallback)
        }
        const seenAgents = new Set<string>()
        const agents: AgentSessionRegisteredAgent[] = []
        for (const backend of orderedBackends) {
          const tuiAgent = mapOrchBackendToOrcaAgent(backend)
          if (seenAgents.has(tuiAgent)) continue
          seenAgents.add(tuiAgent)
          agents.push({
            agent: tuiAgent,
            managedRuntime: true,
            capabilities: {
              rewind: false,
              compact: true,
              threadGoal: false,
              contextUsage: true,
              imagePrompts: true,
              steering: 'inject',
              approvalEnforcement: 'orca'
            }
          })
        }
        return okRpc({ agents } satisfies AgentSessionAgentsResult)
      }

      if (method === 'layout.apply') {
        const cmd = p.command as Parameters<typeof applyOrchLayoutCommand>[0]
        return okRpc(applyOrchLayoutCommand(cmd))
      }

      if (method === 'layout.renameTabs') {
        const cmd = (p.command ?? p) as Parameters<typeof applyOrchRenameTabsCommand>[0]
        return okRpc(applyOrchRenameTabsCommand(cmd))
      }

      if (method === 'layout.reportView' || method === 'layout.unsubscribe') {
        return okRpc({ ok: true })
      }

      if (method === 'layout.get') {
        return okRpc(getOrchPublishedLayouts())
      }

      if (method === 'terminal.create') {
        const rawWorktree = typeof p.worktree === 'string' ? p.worktree : ''
        const worktreeId = rawWorktree.startsWith('id:') ? rawWorktree.slice(3) : rawWorktree
        const tabId = typeof p.tabId === 'string' ? p.tabId : `tab_${Date.now()}`
        const leafId = typeof p.leafId === 'string' ? p.leafId : `leaf_${Date.now()}`
        let frameSeq: number | undefined
        if (p.windowTabCreate && typeof p.windowTabCreate === 'object') {
          const layoutReply = applyOrchLayoutCommand(
            p.windowTabCreate as Parameters<typeof applyOrchLayoutCommand>[0]
          )
          frameSeq = layoutReply.frameSeq
          if (!layoutReply.ok) {
            return okRpc({ refused: layoutReply.code, frameSeq })
          }
        }
        const pty = getSharedOrchPtyApi()
        const sessionId = orchPanePtyId(tabId, leafId)
        const spawned = await pty.spawn!({
          cols: typeof p.cols === 'number' ? p.cols : 100,
          rows: typeof p.rows === 'number' ? p.rows : 30,
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
          worktreeId,
          tabId,
          leafId,
          sessionId
        })
        if (worktreeId && leafId) {
          frameSeq = bindOrchLayoutLeafPty(worktreeId, leafId, spawned.id, spawned.incarnationId)
        }
        return okRpc({
          terminal: {
            id: spawned.id,
            ptyId: spawned.id,
            incarnationId: spawned.incarnationId
          },
          frameSeq
        })
      }

      if (method === 'bots.groups.list') {
        return okRpc({ groups: [] })
      }

      if (method === 'bots.list') {
        return okRpc({ bots: [] })
      }

      if (method === 'skills.discover') {
        return okRpc(await localSkillsApi.discover!(p as never))
      }

      if (method === 'skills.planBundledOrca') {
        return okRpc({
          scope: p.scope === 'project' ? 'project' : 'global',
          homeDirectory: '/root',
          planDigest: 'orch-clean',
          skills: []
        })
      }

      if (method === 'skills.executeBundledOrca' || method === 'skills.autoUpdateBundledOrca') {
        return okRpc({ skills: [] })
      }

      if (method === 'files.readDir') {
        return okRpc(await localFsApi.readDir!(p as never))
      }

      if (method === 'files.list' || method === 'files.listAll') {
        return okRpc(await localFsApi.listFiles!(p as never))
      }

      if (method === 'files.listMarkdownDocuments') {
        return okRpc(await localFsApi.listMarkdownDocuments!(p as never))
      }

      if (method === 'files.searchPaths') {
        const rawLimit =
          typeof p.limit === 'number' && Number.isFinite(p.limit) && p.limit > 0
            ? Math.trunc(p.limit)
            : typeof p.maxResults === 'number' && Number.isFinite(p.maxResults) && p.maxResults > 0
              ? Math.trunc(p.maxResults)
              : 200
        const query =
          typeof p.query === 'string'
            ? p.query
            : typeof p.searchQuery === 'string'
              ? p.searchQuery
              : ''
        const worktreeStr = typeof p.worktree === 'string' ? p.worktree : ''
        const rawRoot = typeof p.rootPath === 'string' ? p.rootPath : ''
        const listed = await localFsApi.listFiles!({
          rootPath: rawRoot,
          worktree: worktreeStr,
          searchQuery: query,
          maxResults: rawLimit + 1
        } as never)
        const truncated = listed.length > rawLimit
        const sliced = truncated ? listed.slice(0, rawLimit) : listed
        const snap = getOrchHubSnapshot()
        const resolvedRoot =
          rawRoot ||
          snap.activeProject?.workspace ||
          '/workspace'
        const result: RuntimeFileListResult = {
          worktree: worktreeStr,
          rootPath: resolvedRoot,
          files: sliced.map((relativePath) => ({
            relativePath,
            basename: relativePath.split('/').pop() ?? relativePath,
            kind: /\.(png|jpe?g|gif|webp|pdf|zip|gz|tar|ico|woff2?|ttf|eot|wasm)$/i.test(
              relativePath
            )
              ? 'binary'
              : 'text'
          })),
          totalCount: listed.length,
          truncated,
          quickOpenSearchVersion: 2
        }
        return okRpc(result)
      }

      if (method === 'files.search') {
        return okRpc(await localFsApi.search!(p as never))
      }

      if (method === 'files.stat') {
        return okRpc(await localFsApi.stat!(p as never))
      }

      if (method === 'files.pathsExist' || method === 'files.hostPathsExist') {
        return okRpc({ existingPaths: [] })
      }

      if (method === 'git.status') {
        return okRpc(await localGitApi.status!(p as never))
      }

      if (method === 'git.diff') {
        return okRpc(await localGitApi.diff!(p as never))
      }

      if (method === 'git.branchCompare') {
        return okRpc(await localGitApi.branchCompare!(p as never))
      }

      if (method === 'git.commitCompare') {
        return okRpc(await localGitApi.commitCompare!(p as never))
      }

      if (method === 'hostedReview.forBranch') {
        return okRpc(null)
      }

      if (method === 'hostedReview.getCreationEligibility') {
        return okRpc({ eligible: false, reason: 'no_remote' })
      }

      if (method === 'mcpServers.problems' || method.startsWith('mcpServers.')) {
        return okRpc({
          servers: [],
          problems: [],
          agentFiles: { grok: false, cursor: false, droid: false, antigravity: false },
          count: 0,
          restartable: 0,
          busy: 0
        })
      }

      if (method === 'agentCliUpdate.check') {
        try {
          const res = await orchFetchJson<Record<string, unknown>>('hub/cli-updates', {
            method: 'POST',
            body: { action: 'check', ...p }
          })
          return okRpc({
            updates: Array.isArray(res?.updates) ? res.updates : [],
            current: Array.isArray(res?.current) ? res.current : [],
            ...(Array.isArray(res?.channelLags) ? { channelLags: res.channelLags } : {})
          })
        } catch {
          return okRpc({ updates: [], current: [] })
        }
      }

      if (method === 'agentCliUpdate.run' || method === 'agentCliUpdate.install') {
        const action = method === 'agentCliUpdate.install' ? 'install' : 'run'
        try {
          const res = await orchFetchJson<Record<string, unknown>>('hub/cli-updates', {
            method: 'POST',
            body: { action, ...p }
          })
          if (res?.ok === true) {
            clearOrchModelsCache()
            return okRpc({
              ok: true,
              ...(typeof res?.output === 'string' ? { output: res.output } : {})
            })
          }
          return okRpc({
            ok: false,
            output:
              typeof res?.output === 'string'
                ? res.output
                : typeof res?.error === 'string'
                  ? res.error
                  : action === 'install'
                    ? 'Install failed'
                    : 'Update failed',
            ...(typeof res?.command === 'string' ? { command: res.command } : {}),
            ...(typeof res?.latestVersion === 'string' ? { latestVersion: res.latestVersion } : {})
          })
        } catch (err) {
          return okRpc({
            ok: false,
            output: err instanceof Error ? err.message : String(err)
          })
        }
      }

      if (method === 'settings.mutateAgentLaunch') {
        try {
          const mutation = p as unknown as AgentLaunchSettingsMutation
          const settingsApi = typeof window !== 'undefined' ? window.api?.settings : undefined
          const latest = settingsApi ? await settingsApi.get() : null
          const platform =
            typeof window !== 'undefined' && typeof window.api?.platform?.get === 'function'
              ? window.api.platform.get().platform
              : ('linux' as NodeJS.Platform)
          if (latest && settingsApi) {
            const updates = agentLaunchSettingsMutationUpdates(latest, mutation, platform)
            const extraUpdates: Record<string, unknown> = { ...updates }
            const choice =
              mutation.type === 'permission'
                ? mutation.choice
                : mutation.type === 'permissions'
                  ? mutation.mode
                  : undefined
            if (choice) {
              const orchMode =
                choice === 'ask' || choice === 'default'
                  ? 'default'
                  : choice === 'auto'
                    ? 'fullAuto'
                    : choice === 'full-access' || choice === 'yolo'
                      ? 'bypassPermissions'
                      : undefined
              if (orchMode) {
                const chatMode =
                  orchMode === 'default'
                    ? 'ask'
                    : orchMode === 'fullAuto'
                      ? 'auto'
                      : 'full-access'
                extraUpdates.nativeChatPermissionMode = chatMode
                const pid = getOrchHubSnapshot().activeProjectId
                await sendOrchCommand(
                  'ConfigureRun',
                  { default_permission_mode: orchMode },
                  pid || undefined
                ).catch(() => {})
                if (pid) {
                  await refreshOrchProjectState(pid).catch(() => {})
                }
              }
            }
            if (Object.keys(extraUpdates).length > 0) {
              await settingsApi.set(extraUpdates as never)
            }
          }
          return okRpc({ ok: true })
        } catch (err) {
          return okRpc({ ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      }

      if (method === 'pty.listSessions' || method === 'resources.listSessions') {
        try {
          const res = await orchFetchJson<Record<string, unknown>>('hub/resources')
          const sessions = Array.isArray(res?.ptySessions)
            ? res.ptySessions
            : Array.isArray(res?.sessions)
              ? res.sessions
              : []
          const observedAt =
            typeof res?.observedAt === 'number'
              ? res.observedAt
              : typeof res?.collectedAt === 'number'
                ? res.collectedAt
                : Date.now()
          return okRpc({ sessions, observedAt })
        } catch {
          return okRpc({ sessions: [], observedAt: Date.now() })
        }
      }

      if (method === 'orchestration.sessionActiveRuns') {
        return okRpc({ runs: [] })
      }

      if (method === 'orchestration.workerDockRead') {
        return okRpc({ workers: [] })
      }

      if (method === 'workspacePorts.scan') {
        return okRpc({ ports: [] })
      }

      if (method === 'agentSession.hold' || method === 'agentSession.release') {
        return okRpc({ ok: true })
      }

      if (method === 'agentSession.currentRequests') {
        return okRpc({ requests: [], submissions: [] })
      }

      if (method === 'agentSession.liveTextShown') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
        const hub = getOrCreateProjectHub(session.projectId)
        const isShown = p.shown !== false
        session.isShown = isShown
        if (isShown) {
          markOrchAgentChatSeen(session.projectId, session.agentId, {
            seq: typeof p.seq === 'number' ? p.seq : session.wireLatestSeq
          })
        }
        sendWs(hub, {
          type: 'liveTextShown',
          fence: {
            clientId: hub.clientId,
            subscriptionId: session.wsSubId,
            agent: session.agentId
          },
          viewerId: p.viewerId ?? `${hub.clientId}:${session.agentId}`,
          shown: isShown,
          seq: typeof p.seq === 'number' ? p.seq : session.wireLatestSeq
        })
        return okRpc({ ok: true })
      }

      if (method === 'agentSession.ensure' || method === 'agentSession.create') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
        await ensureSessionLiveTailLoaded(session)
        return okRpc({
          sessionId: session.sessionId,
          fence: session.fence,
          page: buildHistoryPage(session, 'tail'),
          unconfirmedClientMessageIds: []
        })
      }

      if (method === 'agentSession.history') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const direction = (p.direction as 'tail' | 'before' | 'after' | undefined) ?? 'tail'
        const session = getOrCreateSessionState(sid)
        if (direction === 'tail') {
          await ensureSessionLiveTailLoaded(session)
          return okRpc({
            ok: true,
            page: buildHistoryPage(session, 'tail')
          } satisfies AgentSessionHistoryResult)
        }
        if (direction === 'before') {
          if (!session.liveTailLoaded) {
            await ensureSessionLiveTailLoaded(session)
          }
          const prevOldestSeq = sortedSessionItems(session)[0]?.sequence ?? null
          if (session.hasOlderLive && session.oldestLineIndex !== null && session.oldestLineIndex > 0) {
            try {
              let attempts = 0
              while (
                attempts < 5 &&
                session.hasOlderLive &&
                session.oldestLineIndex !== null &&
                session.oldestLineIndex > 0
              ) {
                attempts += 1
                const beforeCursor = session.oldestLineIndex
                await fetchOlderSessionLivePage(session)
                const nextOldestSeq = sortedSessionItems(session)[0]?.sequence ?? null
                if (
                  nextOldestSeq !== null &&
                  (prevOldestSeq === null || nextOldestSeq < prevOldestSeq)
                ) {
                  return okRpc({
                    ok: true,
                    page: buildHistoryPage(session, 'before')
                  } satisfies AgentSessionHistoryResult)
                }
                if (session.oldestLineIndex === null || session.oldestLineIndex >= beforeCursor) {
                  session.hasOlderLive = false
                  reconcileSessionHasOlder(session)
                  break
                }
              }
            } catch {
              // Fall through to WS before fallback if /api/live fails
            }
          }
          reconcileSessionHasOlder(session)
          if (session.hasOlderWs) {
            const hub = getOrCreateProjectHub(session.projectId)
            const minLoadedWireSeq = getMinLoadedWireSeq(session)
            const items = sortedSessionItems(session)
            const oldestRenderSeq = items[0]?.sequence ?? SEQUENCE_BASE_OFFSET + 1
            const oldestWireSeq =
              minLoadedWireSeq !== null
                ? minLoadedWireSeq
                : Math.max(1, oldestRenderSeq - SEQUENCE_BASE_OFFSET)
            if (hub.ws?.readyState === WebSocket.OPEN && oldestWireSeq > 1) {
              const page = await new Promise<AgentSessionHistoryPage>((resolve) => {
                const timer = setTimeout(() => {
                  session.hasOlderWs = false
                  reconcileSessionHasOlder(session)
                  resolve(buildHistoryPage(session, 'before'))
                }, 1500)
                session.pendingBeforeResolvers.push((res) => {
                  clearTimeout(timer)
                  resolve(res)
                })
                sendWs(hub, {
                  type: 'before',
                  agent: session.agentId,
                  fence: {
                    clientId: hub.clientId,
                    subscriptionId: session.wsSubId,
                    agent: session.agentId
                  },
                  before: { epoch: parseOrchEpochNumber(session.epoch), seq: oldestWireSeq },
                  limit: 200
                })
              })
              return okRpc({ ok: true, page } satisfies AgentSessionHistoryResult)
            }
            session.hasOlderWs = false
            reconcileSessionHasOlder(session)
          }
          const finalOldestSeq = sortedSessionItems(session)[0]?.sequence ?? null
          if (
            !(
              finalOldestSeq !== null &&
              (prevOldestSeq === null || finalOldestSeq < prevOldestSeq)
            ) &&
            !session.hasOlderLive
          ) {
            session.hasOlderWs = false
            session.hasOlder = false
          }
        }
        return okRpc({
          ok: true,
          page: buildHistoryPage(session, direction)
        } satisfies AgentSessionHistoryResult)
      }

      if (method === 'agentSession.conversationOutline') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
        const items = sortedSessionItems(session)
        const entries = projectAgentSessionConversationOutline(items, session.submissions)
        return okRpc({
          sessionId: session.sessionId,
          humanMessagesOnly: true as const,
          cursor: { epoch: session.epoch, sequence: session.latestSeq },
          entries,
          omittedEntries: 0
        })
      }

      if (method === 'agentSession.item' || method === 'agentSession.readToolOutput') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const itemId = typeof p.itemId === 'string' ? p.itemId : ''
        const session = getOrCreateSessionState(sid)
        const item = await readToolOutput(session, itemId)
        return okRpc({ item })
      }

      if (method === 'agentSession.commands') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
        const commands = await loadAndPublishSessionCommands(session)
        return okRpc({ commands } satisfies AgentSessionCommandsResult)
      }

      if (method === 'agentSession.options') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
        const snap = getOrchHubSnapshot()
        const project = snap.projects.find((pr) => pr.id === session.projectId) ?? snap.activeProject
        const member = project?.roster.find((m) => m.id === session.agentId)
        const rawState = snap.stateSnapshotsByProject[session.projectId]
        const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
        const rawAgent = rawAgents[session.agentId]
        const rawSettings = (rawState?.settings ?? {}) as Record<string, unknown>

        const modelsResp = await fetchOrchModels(session.projectId, { agent: session.agentId })
        const explicitAgentArg = typeof p.agent === 'string' ? p.agent.trim() : ''
        const requestedAgent =
          explicitAgentArg ||
          session.stagedTargetSelection?.agent ||
          (member?.backend ? mapOrchBackendToOrcaAgent(member.backend) : 'claude')
        const targetBackend = requestedAgent ? mapOrcaAgentToOrchBackend(requestedAgent) : ''
        const filteredEntries = targetBackend
          ? modelsResp.models.filter((m) => (m.backend ?? '').toLowerCase() === targetBackend)
          : modelsResp.models
        // Include current-backend models first, followed by cross-harness catalog models so typed `/model <arg>` resolves across all 6 harnesses
        const crossHarnessEntries = explicitAgentArg
          ? filteredEntries
          : [
              ...filteredEntries,
              ...modelsResp.models.filter(
                (m) => !targetBackend || (m.backend ?? '').toLowerCase() !== targetBackend
              )
            ]
        const chosenEntries =
          crossHarnessEntries.length > 0 ? crossHarnessEntries : modelsResp.models
        const stagedModel = session.stagedTargetSelection?.options?.model
        const memberMatchesBackend =
          !targetBackend || (member?.backend ?? '').toLowerCase() === targetBackend
        const preferredModel =
          stagedModel || (memberMatchesBackend ? member?.model : undefined) || chosenEntries[0]?.id
        const models = mapModelsToOrcaOptions(chosenEntries, preferredModel)
        const currentModel = preferredModel || models[0]?.id
        const currentEffort =
          session.stagedTargetSelection?.options?.effort ||
          (memberMatchesBackend ? member?.effort : undefined) ||
          models[0]?.defaultEffort ||
          'medium'

        const rawPermMode =
          typeof rawAgent?.permission_mode === 'string' ? rawAgent.permission_mode : ''
        const rawRole =
          typeof rawAgent?.role === 'string' ? rawAgent.role : member?.role
        if (
          session.optimisticPermissionMode &&
          rawPermMode &&
          mapOrchPermissionToOrcaMode(rawPermMode, requestedAgent, rawRole) ===
            session.optimisticPermissionMode
        ) {
          session.optimisticPermissionMode = null
        }
        const currentPermissionMode =
          session.optimisticPermissionMode ??
          mapOrchPermissionToOrcaMode(rawPermMode, requestedAgent, rawRole)

        const agentWindow =
          typeof rawAgent?.context_window === 'number' && rawAgent.context_window > 0
            ? Math.trunc(rawAgent.context_window)
            : 0
        const settingsWindow =
          typeof rawSettings.context_window === 'number' && rawSettings.context_window > 0
            ? Math.trunc(rawSettings.context_window)
            : 0
        const windowTokens =
          agentWindow || settingsWindow || defaultContextWindowForModel(currentModel)
        const thresholdPct =
          typeof rawSettings.context_compact_threshold_pct === 'number'
            ? rawSettings.context_compact_threshold_pct
            : 85
        const reportedTokens =
          typeof rawAgent?.context_tokens_used === 'number' && rawAgent.context_tokens_used > 0
            ? Math.trunc(rawAgent.context_tokens_used)
            : 0
        const rawPct =
          typeof rawAgent?.context_usage_pct === 'number'
            ? rawAgent.context_usage_pct
            : member?.context_usage_pct
        const estimatedTokens = estimateSessionTranscriptTokens(session)
        const usedTokens =
          reportedTokens > 0
            ? reportedTokens
            : typeof rawPct === 'number' && rawPct > 0
              ? Math.round((rawPct / 100) * windowTokens)
              : estimatedTokens
        const percentage =
          typeof rawPct === 'number' && rawPct > 0
            ? Math.round(rawPct)
            : windowTokens > 0
              ? Math.round((usedTokens / windowTokens) * 100)
              : 0
        const now = Date.now()
        const contextUsageCurrent: AgentSessionContextUsage = {
          window: {
            tokens: windowTokens,
            capturedAt: now
          },
          used: {
            kind: 'report',
            model: currentModel || 'default',
            usedTokens,
            windowTokens,
            percentage,
            ...(thresholdPct > 0
              ? { autoCompactAtTokens: Math.round((thresholdPct / 100) * windowTokens) }
              : {}),
            categories: [
              {
                id: 'messages',
                name: 'Conversation',
                tokens: usedTokens
              }
            ],
            capturedAt: now
          }
        }
        const descriptors = buildOrchSessionOptionDescriptors({
          orcaAgent: requestedAgent || 'claude',
          models,
          currentModel,
          currentEffort,
          currentPermissionMode
        })
        const optionsResult: AgentSessionOptionsResult & {
          descriptors: SessionOptionDescriptor[]
          stagedTargetSelection?: StructuredAgentSessionStagedTargetSelection
        } = {
          conversationCommands: ['clear', 'compact'],
          compactInstructions: true,
          acceptsImages: true,
          steering: 'inject',
          models,
          listedModelIds: models.map((m) => m.id),
          descriptors,
          ...(session.stagedTargetSelection
            ? { stagedTargetSelection: session.stagedTargetSelection }
            : {}),
          contextUsage: {
            current: contextUsageCurrent
          },
          current: {
            acceptedInputSources: {
              model: 'saved',
              effort: 'saved'
            },
            model: currentModel,
            reportedModel: currentModel,
            effort: currentEffort,
            reportedEffort: currentEffort,
            permissionMode: currentPermissionMode,
            reportedPermissionMode: currentPermissionMode,
            confirmed: ['model', 'effort', AGENT_CHAT_PERMISSION_MODE_OPTION_ID]
          }
        }
        return okRpc(optionsResult)
      }

      if (method === 'agentSession.modelCatalog') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
        const snap = getOrchHubSnapshot()
        const project = snap.projects.find((pr) => pr.id === session.projectId) ?? snap.activeProject
        const member = project?.roster.find((m) => m.id === session.agentId)
        const modelsResp = await fetchOrchModels(session.projectId, { agent: session.agentId })
        const requestedAgent =
          (typeof p.agent === 'string' && p.agent.trim()) ||
          session.stagedTargetSelection?.agent ||
          (member?.backend ? mapOrchBackendToOrcaAgent(member.backend) : '')
        const targetBackend = requestedAgent ? mapOrcaAgentToOrchBackend(requestedAgent) : ''
        const filteredEntries = targetBackend
          ? modelsResp.models.filter((m) => (m.backend ?? '').toLowerCase() === targetBackend)
          : modelsResp.models
        const chosenEntries = filteredEntries.length > 0 ? filteredEntries : modelsResp.models
        const selectedModel =
          (typeof p.selectedModel === 'string' && p.selectedModel.trim()) ||
          session.stagedTargetSelection?.options?.model ||
          member?.model
        const models = mapModelsToOrcaOptions(chosenEntries, selectedModel)
        const catalog: AgentSessionModelCatalogResult = {
          origin: 'probe',
          models,
          fetchedAt: Date.now(),
          listingNamesConfiguredModel: true
        }
        return okRpc(catalog)
      }

      if (method === 'agentSession.setOption') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(
          env.sessionId ?? (typeof p.sessionId === 'string' ? p.sessionId : 'manager')
        )
        const key = String(p.key ?? '')
        const value = String(p.value ?? '')
        const snap = getOrchHubSnapshot()
        const project = snap.projects.find((pr) => pr.id === session.projectId) ?? snap.activeProject
        const member = project?.roster.find((m) => m.id === session.agentId)
        const rawState = snap.stateSnapshotsByProject[session.projectId]
        const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
        const rawPerm =
          typeof rawAgents[session.agentId]?.permission_mode === 'string'
            ? (rawAgents[session.agentId]!.permission_mode as string)
            : ''
        const orcaAgent = member?.backend ? mapOrchBackendToOrcaAgent(member.backend) : 'claude'
        let nextPermissionMode: AgentChatPermissionMode =
          session.optimisticPermissionMode ??
          mapOrchPermissionToOrcaMode(rawPerm, orcaAgent, member?.role)

        if (key === 'model' && value) {
          const catalog = await fetchOrchModels(session.projectId, {
            agent: session.agentId
          }).catch(() => ({ models: [] as OrchModelEntry[] }))
          const resolvedEntry = resolveCatalogModelEntry(value, catalog.models)
          const resolvedModelId = resolvedEntry?.id || value
          const curEffort = session.stagedTargetSelection?.options?.effort || member?.effort || ''
          const nextEffort =
            resolvedEntry &&
            Array.isArray(resolvedEntry.efforts) &&
            resolvedEntry.efforts.length > 0 &&
            curEffort &&
            !resolvedEntry.efforts.includes(curEffort)
              ? (resolvedEntry.default_effort || resolvedEntry.efforts[0] || '')
              : curEffort
          await sendOrchCommand(
            'SwitchModel',
            {
              agent: session.agentId,
              model: resolvedModelId,
              ...(nextEffort ? { effort: nextEffort } : {})
            },
            session.projectId
          )
          void refreshOrchProjectState(session.projectId)
          return okRpc(
            okMutation(session, {
              key,
              value: resolvedModelId,
              options: {
                model: resolvedModelId,
                effort: nextEffort || (member?.effort ?? 'medium'),
                [AGENT_CHAT_PERMISSION_MODE_OPTION_ID]: nextPermissionMode
              }
            })
          )
        } else if (key === 'effort' && value) {
          const curModel = session.stagedTargetSelection?.options?.model || member?.model || ''
          await sendOrchCommand(
            'SwitchModel',
            {
              agent: session.agentId,
              model: curModel,
              effort: value
            },
            session.projectId
          )
          void refreshOrchProjectState(session.projectId)
        } else if (
          (key === AGENT_CHAT_PERMISSION_MODE_OPTION_ID || key === 'permission_mode') &&
          value
        ) {
          const mapped = mapOrcaModeToOrchPermission(value)
          nextPermissionMode = mapped.orcaMode
          session.optimisticPermissionMode = mapped.orcaMode
          await sendOrchCommand(
            'ConfigureRun',
            {
              agent: session.agentId,
              permission_mode: mapped.orchMode
            },
            session.projectId
          )
          broadcastProjectedStatuses()
          void refreshOrchProjectState(session.projectId)
        }
        return okRpc(
          okMutation(session, {
            key,
            value:
              key === AGENT_CHAT_PERMISSION_MODE_OPTION_ID || key === 'permission_mode'
                ? nextPermissionMode
                : value,
            options: {
              model: key === 'model' ? value : (member?.model ?? ''),
              effort: key === 'effort' ? value : (member?.effort ?? 'medium'),
              [AGENT_CHAT_PERMISSION_MODE_OPTION_ID]: nextPermissionMode
            }
          })
        )
      }

      if (
        method === 'agentSession.setTargetSelection' ||
        method === 'agentSession.harnessSwitch'
      ) {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(
          env.sessionId ?? (typeof p.sessionId === 'string' ? p.sessionId : 'manager')
        )
        const sel = ((p.targetSelection ??
          (typeof p.agent === 'string'
            ? {
                agent: p.agent,
                options: p.options as Record<string, string> | undefined,
                permissionMode:
                  typeof p.permissionMode === 'string' ? p.permissionMode : undefined
              }
            : null)) ?? null) as {
          agent?: string
          options?: Record<string, string>
          permissionMode?: string
        } | null
        if (!sel || !sel.agent) {
          session.stagedTargetSelection = null
          broadcastProjectedStatuses()
          return okRpc(okMutation(session, { stagedTargetSelection: null }))
        }
        const targetBackend = mapOrcaAgentToOrchBackend(sel.agent)
        const modelsResp = await fetchOrchModels(session.projectId, { agent: session.agentId })
        const backendModels = modelsResp.models.filter(
          (m) => (m.backend ?? '').toLowerCase() === targetBackend
        )
        const pickedModelEntry =
          (sel.options?.model
            ? backendModels.find(
                (m) => m.id === sel.options?.model || m.model === sel.options?.model
              ) ??
              modelsResp.models.find(
                (m) => m.id === sel.options?.model || m.model === sel.options?.model
              )
            : backendModels[0]) ?? backendModels[0]
        const resolvedModelId = sel.options?.model || pickedModelEntry?.id || ''
        const resolvedEffort = sel.options?.effort || pickedModelEntry?.default_effort || ''
        const stagedSelection = {
          agent: sel.agent,
          options: {
            ...(sel.options ?? {}),
            ...(resolvedModelId ? { model: resolvedModelId } : {}),
            ...(resolvedEffort ? { effort: resolvedEffort } : {})
          },
          ...(pickedModelEntry?.label ? { modelLabel: pickedModelEntry.label } : {}),
          ...(sel.permissionMode ? { permissionMode: sel.permissionMode } : {})
        }
        session.stagedTargetSelection = stagedSelection
        if (sel.permissionMode) {
          const mappedPerm = mapOrcaModeToOrchPermission(sel.permissionMode)
          session.optimisticPermissionMode = mappedPerm.orcaMode
          await sendOrchCommand(
            'ConfigureRun',
            { agent: session.agentId, permission_mode: mappedPerm.orchMode },
            session.projectId
          )
        }
        if (resolvedModelId) {
          const switchReply = await sendOrchCommand(
            'SwitchModel',
            {
              agent: session.agentId,
              model: resolvedModelId,
              ...(resolvedEffort ? { effort: resolvedEffort } : {})
            },
            session.projectId
          )
          const replyRecord = switchReply as Record<string, unknown>
          const replyData =
            replyRecord.data && typeof replyRecord.data === 'object'
              ? (replyRecord.data as Record<string, unknown>)
              : null
          const isQueuedBusySwitch =
            replyRecord.queued === true ||
            replyData?.queued === true ||
            Boolean(replyData?.queued_model) ||
            (typeof switchReply.shown === 'string' &&
              /\bqueued\b|after current turn/i.test(switchReply.shown))
          // Clear stagedTargetSelection once SwitchModel is applied immediately so Orca never shows a stale "for your next message" badge
          session.stagedTargetSelection = isQueuedBusySwitch ? stagedSelection : null
          broadcastProjectedStatuses()
          void refreshOrchProjectState(session.projectId)
        }
        return okRpc(okMutation(session, { stagedTargetSelection: session.stagedTargetSelection }))
      }

      if (method === 'agentSession.conversationCommand') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(
          env.sessionId ?? (typeof p.sessionId === 'string' ? p.sessionId : 'manager')
        )
        const rawCmd = String(p.command ?? '').trim().toLowerCase()
        const normalizedCmd: 'compact' | 'clear' = rawCmd === 'compact' ? 'compact' : 'clear'
        try {
          if (normalizedCmd === 'compact') {
            await sendOrchCommand(
              'CompactWorker',
              {
                agent: session.agentId,
                ...(typeof p.instructions === 'string' && p.instructions.trim()
                  ? { note: p.instructions.trim() }
                  : {})
              },
              session.projectId
            )
            return okRpc(
              okMutation(session, {
                command: 'compact' as const,
                state: 'completed' as const
              })
            )
          }
          await sendOrchCommand('ResetSession', { agent: session.agentId }, session.projectId)
          resetSessionClientJournalAndEmit(session)
          return okRpc(
            okMutation(session, {
              command: 'clear' as const,
              state: 'completed' as const
            })
          )
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          return okRpc(
            okMutation(session, {
              command: normalizedCmd,
              state: 'unknown' as const,
              error: errMsg
            })
          )
        }
      }

      if (method === 'agentSession.cancel') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const cancelItemId =
          typeof p.itemId === 'string' && p.itemId
            ? p.itemId
            : p.prompt &&
                typeof p.prompt === 'object' &&
                typeof (p.prompt as { itemId?: unknown }).itemId === 'string'
              ? ((p.prompt as { itemId: string }).itemId as string)
              : ''
        if (cancelItemId.startsWith('question:')) {
          const gateId = cancelItemId.slice('question:'.length).trim()
          if (gateId) {
            // Skip / dismiss an open ask card: close the gate cleanly without sending an unintended answer,
            // and immediately clear the card + Needs-you indicator so the user gets the composer back.
            markOrchGatesOptimisticallyClosed(session.projectId, [gateId])
            markOrchDiscussionOptimisticallyCleared(session.projectId, session.agentId, [gateId])
            try {
              await sendOrchCommand(
                'GateAnswer',
                { gate_id: gateId, discuss: true },
                session.projectId
              )
              await sendOrchCommand(
                'DiscussionEnd',
                { agent: session.agentId },
                session.projectId
              ).catch(() => undefined)
            } catch {
              // Gate may already be closed; keep local dismissal and refresh state.
            }
            void refreshOrchProjectState(session.projectId)
          }
          return okRpc(
            okMutation(session, {
              ...(typeof p.turnId === 'string' ? { turnId: p.turnId } : {}),
              cancelled: true
            })
          )
        }
        const turnId =
          typeof p.turnId === 'string' && p.turnId
            ? p.turnId
            : Array.from(session.turnOpenerByTurn.keys()).pop() || undefined
        let cancelAccepted = true
        let cancelWhy = ''
        try {
          const cancelRes = await sendOrchCommand(
            'CancelTurn',
            { agent: session.agentId, ...(turnId ? { turn_id: turnId } : {}) },
            session.projectId
          )
          if (cancelRes && typeof cancelRes === 'object' && (cancelRes as { ok?: unknown }).ok === false) {
            cancelAccepted = false
            const data = (cancelRes as { data?: { why?: unknown }; error?: unknown }).data
            cancelWhy =
              (typeof data?.why === 'string' && data.why) ||
              (typeof (cancelRes as { error?: unknown }).error === 'string'
                ? ((cancelRes as { error: string }).error as string)
                : '')
          }
        } catch (err) {
          cancelAccepted = false
          cancelWhy = err instanceof Error ? err.message : String(err)
        }
        if (!cancelAccepted) {
          if (cancelWhy) {
            try {
              toast.info(cancelWhy)
            } catch {
              // ignore in headless/non-DOM unit tests
            }
          }
          emitBatchToSession(session, [])
          return okRpc(
            okMutation(session, {
              ...(typeof p.turnId === 'string' ? { turnId: p.turnId } : {}),
              cancelled: false
            })
          )
        }
        session.isWorking = false
        const rec = reconcileSessionQueueAndTurnState(session, { turnOutcome: 'interrupted' })
        emitBatchToSession(session, rec.changedItems, {
          removedItemIds: rec.removedItemIds
        })
        return okRpc(
          okMutation(session, {
            ...(typeof p.turnId === 'string' ? { turnId: p.turnId } : {}),
            cancelled: true
          })
        )
      }

      if (method === 'agentSession.backgroundCommand') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const taskId = typeof p.taskId === 'string' ? p.taskId : undefined
        await sendOrchCommand(
          'StopJobCommand',
          { agent: session.agentId, ...(taskId ? { job_id: taskId } : {}) },
          session.projectId
        )
        return okRpc(okMutation(session, { stopped: true }))
      }

      if (
        method === 'agentSession.respondPrompt' ||
        method === 'agentSession.respondToQuestion' ||
        method === 'agentSession.respondToApproval'
      ) {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const sid =
          env.sessionId ?? (typeof p.sessionId === 'string' ? p.sessionId : 'manager')
        const session = getOrCreateSessionState(sid)
        const nestedResponse =
          p.response && typeof p.response === 'object' && !Array.isArray(p.response)
            ? (p.response as Record<string, unknown>)
            : null
        const rawTargetId = String(
          p.gate_id ?? p.gateId ?? p.promptId ?? p.requestId ?? p.itemId ?? ''
        )
        const gateId = rawTargetId.startsWith('question:')
          ? rawTargetId.slice('question:'.length)
          : rawTargetId.startsWith('approval:')
            ? rawTargetId.slice('approval:'.length)
            : rawTargetId.startsWith('gate:')
              ? rawTargetId.slice('gate:'.length)
              : rawTargetId
        const itemId =
          rawTargetId && session.itemsById.has(rawTargetId)
            ? rawTargetId
            : `question:${gateId}`

        const rawOptionId =
          typeof p.optionId === 'string'
            ? p.optionId
            : typeof nestedResponse?.optionId === 'string'
              ? nestedResponse.optionId
              : undefined
        const discuss =
          p.discuss === true ||
          nestedResponse?.discuss === true ||
          p.action === 'discuss' ||
          rawOptionId === 'discuss'

        type NormalizedAnswerEntry = {
          optionIds?: string[]
          selectedOptionIds?: string[]
          other?: string
          freeText?: string
        }
        let answers: NormalizedAnswerEntry[] = Array.isArray(p.answers)
          ? (p.answers as NormalizedAnswerEntry[])
          : Array.isArray(nestedResponse?.answers)
            ? (nestedResponse.answers as NormalizedAnswerEntry[])
            : []

        if (answers.length === 0 && rawOptionId) {
          const decodedGroup = decodeAgentSessionQuestionAnswers(rawOptionId)
          if (decodedGroup && decodedGroup.length > 0) {
            answers = decodedGroup
          }
        }

        const firstAns = answers[0]
        const decodedSingle =
          rawOptionId && !/^\d+$/.test(rawOptionId) && rawOptionId !== 'discuss'
            ? decodeQuestionOptionId(rawOptionId)
            : null

        const freeText = (
          (typeof p.text === 'string' ? p.text : '') ||
          firstAns?.other ||
          firstAns?.freeText ||
          decodedSingle?.answer ||
          (typeof p.feedback === 'string' ? p.feedback : '') ||
          (typeof nestedResponse?.feedback === 'string' ? nestedResponse.feedback : '')
        ).trim()

        const directOpt =
          typeof p.option === 'number' && Number.isInteger(p.option) ? p.option : undefined
        const pickedOpt =
          directOpt !== undefined
            ? String(directOpt)
            : (firstAns?.optionIds?.[0] ??
              firstAns?.selectedOptionIds?.[0] ??
              (rawOptionId && /^\d+$/.test(rawOptionId) ? rawOptionId : undefined))
        const optNum =
          directOpt !== undefined
            ? directOpt
            : pickedOpt !== undefined && /^\d+$/.test(pickedOpt)
              ? Number(pickedOpt)
              : undefined

        // Optimistically mark closed before the round-trip so concurrent `/api/state` polls never flicker the card/dot back open.
        markOrchGatesOptimisticallyClosed(session.projectId, [gateId])
        if (discuss) {
          clearOrchDiscussionOptimisticOverride(session.projectId, session.agentId)
        }
        await sendOrchCommand(
          'GateAnswer',
          {
            gate_id: gateId,
            ...(discuss
              ? { discuss: true }
              : {
                  ...(optNum !== undefined ? { option: optNum } : {}),
                  ...(freeText ? { text: freeText } : {})
                })
          },
          session.projectId
        )
        void refreshOrchProjectState(session.projectId)
        const existing = session.itemsById.get(itemId)
        const resolution = {
          state: 'resolved' as const,
          selectedOptionId: pickedOpt ?? '0',
          resolvedBy: 'user',
          resolvedAt: Date.now(),
          delivered: true as const
        }
        if (existing && (existing.body.kind === 'question' || existing.body.kind === 'approval')) {
          const updated: AgentJournalRenderItem = {
            ...existing,
            revision: existing.revision + 1,
            body: { ...existing.body, resolution }
          }
          session.itemsById.set(itemId, updated)
          emitBatchToSession(session, [updated])
        }
        await refreshOrchProjectState(session.projectId)
        syncOpenGatesIntoSessions(session.projectId)
        return okRpc(
          okMutation(session, {
            itemId,
            gateId,
            revision: (existing?.revision ?? 1) + 1,
            resolution
          })
        )
      }

      if (method === 'agentSession.send') {
        const env = (p.envelope ?? {}) as {
          sessionId?: string
          clientOperationId?: string
          payloadFingerprint?: string
        }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const clientMessageId = env.clientOperationId || `msg_${Date.now()}`
        const body = (p.body ?? {}) as {
          blocks?: Array<{ type?: string; text?: string }>
          skills?: Array<{ name: string; path: string }>
        }
        const text = (body.blocks ?? [])
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text!)
          .join('\n')
          .trim()
        const skillNames = (body.skills ?? []).map((s) => s.name)
        const options = (p.options ?? {}) as Record<string, string>

        const snapBeforeSend = getOrchHubSnapshot()
        const projectBeforeSend =
          snapBeforeSend.projects.find((pr) => pr.id === session.projectId) ??
          snapBeforeSend.activeProject
        const rawSnapBeforeSend = snapBeforeSend.stateSnapshotsByProject[session.projectId]
        const isProjectPaused =
          Boolean(projectBeforeSend?.paused) || rawSnapBeforeSend?.paused === true

        // Handle inline /reset, /compact, /model, /effort slash commands cleanly
        if (text === '/reset' || text === '/clear') {
          await sendOrchCommand('ResetSession', { agent: session.agentId }, session.projectId)
          resetSessionClientJournalAndEmit(session)
          return okRpc(
            okMutation(session, {
              clientMessageId,
              command: 'clear' as const,
              state: 'completed' as const
            })
          )
        } else if (text === '/compact' || text.startsWith('/compact ')) {
          const note = text.slice('/compact'.length).trim()
          await sendOrchCommand(
            'CompactWorker',
            { agent: session.agentId, ...(note ? { note } : {}) },
            session.projectId
          )
        } else if (text.startsWith('/model ')) {
          const modelArg = text.slice('/model '.length).trim()
          if (modelArg) {
            const catalog = await fetchOrchModels(session.projectId, {
              agent: session.agentId
            }).catch(() => ({ models: [] as OrchModelEntry[] }))
            const resolvedEntry = resolveCatalogModelEntry(modelArg, catalog.models)
            const resolvedModelId = resolvedEntry?.id || modelArg
            await sendOrchCommand(
              'SwitchModel',
              { agent: session.agentId, model: resolvedModelId },
              session.projectId
            )
            void refreshOrchProjectState(session.projectId)
          }
        } else if (text.startsWith('/effort ')) {
          const effortArg = text.slice('/effort '.length).trim()
          if (effortArg) {
            const snap = getOrchHubSnapshot()
            const member = snap.activeProject?.roster.find((m) => m.id === session.agentId)
            await sendOrchCommand(
              'SwitchModel',
              { agent: session.agentId, model: member?.model ?? '', effort: effortArg },
              session.projectId
            )
            void refreshOrchProjectState(session.projectId)
          }
        } else {
          if (options.model) {
            const snap = getOrchHubSnapshot()
            const member = snap.activeProject?.roster.find((m) => m.id === session.agentId)
            if (member && member.model !== options.model) {
              await sendOrchCommand(
                'SwitchModel',
                {
                  agent: session.agentId,
                  model: options.model,
                  ...(options.effort ? { effort: options.effort } : {})
                },
                session.projectId
              )
            }
          }

          if (p.delivery === 'queue-if-active' && (session.isWorking || isProjectPaused)) {
            const reply = await sendOrchCommand(
              'Chat',
              {
                agent: session.agentId,
                text,
                delivery: 'send_next',
                ...(skillNames.length > 0 ? { skills: skillNames } : {})
              },
              session.projectId
            )
            const orchMessageId = extractCommandReplyMessageId(reply)
            const queuedId = `q_${Date.now()}_${session.queuedMessages.length}`
            const draft: AgentJournalQueuedDraft = {
              messageId: queuedId,
              position: session.queuedMessages.length,
              state: 'waiting',
              body: {
                kind: 'message',
                role: 'user',
                blocks: [{ type: 'text', text }]
              },
              rawText: text,
              skillNames,
              ...(orchMessageId ? { orchMessageId } : {}),
              createdAt: Date.now()
            }
            session.queuedMessages.push(draft)
            session.lastKnownPaused = isProjectPaused
            emitBatchToSession(session, [])
            return okRpc(
              okMutation(session, {
                clientMessageId,
                queued: {
                  messageId: queuedId,
                  position: draft.position,
                  state: 'waiting' as const
                }
              })
            )
          }

          const localSteerId =
            !isProjectPaused && session.isWorking ? `msg:user:local:${clientMessageId}` : ''
          if (localSteerId) {
            const optimisticNow = Date.now()
            const optimisticSeq = ++session.latestSeq
            const optimisticItem: AgentJournalRenderItem = {
              itemId: localSteerId,
              revision: 1,
              sequence: optimisticSeq,
              observedAt: optimisticNow,
              turnScope: { kind: 'thread' },
              body: {
                kind: 'message',
                role: 'user',
                blocks: [{ type: 'text', text: text || '(sent)' }],
                state: 'completed',
                completedAt: optimisticNow
              }
            }
            session.itemsById.set(localSteerId, optimisticItem)
            session.localEchoItems.set(localSteerId, optimisticItem)
            setOrchMessageDeliveryState(localSteerId, 'steering')
            emitBatchToSession(session, [optimisticItem])
          }

          const sendReply = await sendOrchCommand(
            'Chat',
            {
              agent: session.agentId,
              text,
              delivery: isProjectPaused ? 'send_next' : 'steer',
              ...(skillNames.length > 0 ? { skills: skillNames } : {})
            },
            session.projectId
          )
          const replyDelivery = extractCommandReplyDelivery(sendReply)
          const steeredOrchMessageId = replyDelivery.messageId
          const downgradedToQueue =
            !isProjectPaused &&
            session.isWorking &&
            (replyDelivery.receipt === 'unsupported_next_turn' ||
              replyDelivery.deliveryTarget === 'send_next')
          if (downgradedToQueue) {
            const removedIds: string[] = []
            if (localSteerId && session.itemsById.delete(localSteerId)) {
              removedIds.push(localSteerId)
              session.localEchoItems.delete(localSteerId)
              setOrchMessageDeliveryState(localSteerId, null)
            }
            const queuedId = steeredOrchMessageId
              ? `q_orch_${steeredOrchMessageId}`
              : `q_${Date.now()}_${session.queuedMessages.length}`
            const existingIdx = steeredOrchMessageId
              ? session.queuedMessages.findIndex((q) => q.orchMessageId === steeredOrchMessageId)
              : -1
            const draft: AgentJournalQueuedDraft =
              existingIdx >= 0
                ? session.queuedMessages[existingIdx]!
                : {
                    messageId: queuedId,
                    position: session.queuedMessages.length,
                    state: 'waiting',
                    body: {
                      kind: 'message',
                      role: 'user',
                      blocks: [{ type: 'text', text }]
                    },
                    rawText: text,
                    skillNames,
                    ...(steeredOrchMessageId ? { orchMessageId: steeredOrchMessageId } : {}),
                    createdAt: Date.now()
                  }
            if (existingIdx < 0) {
              session.queuedMessages.push(draft)
              reindexSessionQueuedMessages(session)
            }
            emitBatchToSession(
              session,
              [],
              removedIds.length > 0 ? { removedItemIds: removedIds } : undefined
            )
            try {
              toast.info(formatSteerDowngradeNotice(session, replyDelivery.downgradeReason))
            } catch {
              // ignore in headless/non-DOM unit tests
            }
            return okRpc(
              okMutation(session, {
                clientMessageId,
                queued: {
                  messageId: draft.messageId,
                  position: draft.position,
                  state: 'waiting' as const
                }
              })
            )
          }
          if (steeredOrchMessageId) {
            ;(p as Record<string, unknown>).__steeredOrchMessageId = steeredOrchMessageId
          }
        }

        const seq = ++session.latestSeq
        const now = Date.now()
        const steeredId =
          typeof (p as Record<string, unknown>).__steeredOrchMessageId === 'string'
            ? ((p as Record<string, unknown>).__steeredOrchMessageId as string)
            : ''
        const localOptimisticKey = `msg:user:local:${clientMessageId}`
        const userItemId = steeredId ? `msg:input:${steeredId}` : localOptimisticKey
        const existingLocal = session.itemsById.get(localOptimisticKey)
        const removedPausedIds: string[] = []
        if (steeredId && existingLocal) {
          session.itemsById.delete(localOptimisticKey)
          session.localEchoItems.delete(localOptimisticKey)
          setOrchMessageDeliveryState(localOptimisticKey, null)
          removedPausedIds.push(localOptimisticKey)
        }
        const existingTarget = session.itemsById.get(userItemId)
        const userItem: AgentJournalRenderItem = {
          itemId: userItemId,
          revision: (existingTarget?.revision ?? 0) + 1,
          sequence: existingLocal?.sequence ?? existingTarget?.sequence ?? seq,
          observedAt: existingLocal?.observedAt ?? existingTarget?.observedAt ?? now,
          turnScope: { kind: 'thread' },
          body: {
            kind: 'message',
            role: 'user',
            blocks: [{ type: 'text', text: text || '(sent)' }],
            state: 'completed',
            completedAt: now
          }
        }
        session.itemsById.set(userItemId, userItem)
        if (userItemId.startsWith('msg:user:local:')) {
          session.localEchoItems.set(userItemId, userItem)
        }
        if (isProjectPaused) {
          setOrchMessageDeliveryState(userItemId, 'queued')
        } else if (session.isWorking) {
          setOrchMessageDeliveryState(userItemId, 'steering')
        }
        const emittedItems: AgentJournalRenderItem[] = [userItem]

        const snapAfterSend = getOrchHubSnapshot()
        const sendProject =
          snapAfterSend.projects.find((pr) => pr.id === session.projectId) ??
          snapAfterSend.activeProject
        const isPausedAfterSend =
          isProjectPaused ||
          Boolean(sendProject?.paused) ||
          snapAfterSend.stateSnapshotsByProject[session.projectId]?.paused === true
        if (isPausedAfterSend) {
          session.lastKnownPaused = true
          // Replace any older paused-status echo so repeated paused sends never stack duplicate bubbles
          for (const key of Array.from(session.itemsById.keys())) {
            if (key.startsWith('status:paused:local:')) {
              session.itemsById.delete(key)
              session.localEchoItems.delete(key)
              removedPausedIds.push(key)
            }
          }
          const member = sendProject?.roster.find((m) => m.id === session.agentId)
          const agentLabel = member?.display || session.agentId
          const noticeText = `Run is paused — active turns finish normally; your message is queued and will dispatch when the run resumes (Project is paused — message queued for ${agentLabel}).`
          const noticeSeq = ++session.latestSeq
          const noticeId = `status:paused:local:${clientMessageId}`
          const noticeItem: AgentJournalRenderItem = {
            itemId: noticeId,
            revision: 1,
            sequence: noticeSeq,
            observedAt: now + 1,
            turnScope: { kind: 'thread' },
            body: {
              kind: 'status',
              tone: 'warning',
              text: noticeText
            }
          }
          session.itemsById.set(noticeId, noticeItem)
          session.localEchoItems.set(noticeId, noticeItem)
          emittedItems.push(noticeItem)
          try {
            toast.info(noticeText)
          } catch {
            // ignore in headless/non-DOM unit tests
          }
        }

        const submission: AgentJournalSubmission = {
          clientMessageId,
          fence: session.fence,
          payloadFingerprint: env.payloadFingerprint ?? '',
          dispatchState: 'accepted',
          providerItemId: userItemId,
          reason: null,
          submittedAt: now,
          resolvedAt: now,
          submittedSequence: seq
        }
        session.submissions.push(submission)
        emitBatchToSession(session, emittedItems, { removedItemIds: removedPausedIds })

        return okRpc(okMutation(session, { clientMessageId, submission }))
      }

      if (method === 'agentSession.queuedMessagesResume') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(
          env.sessionId ?? (typeof p.sessionId === 'string' ? p.sessionId : 'manager')
        )
        await sendOrchCommand('ResumeRun', {}, session.projectId)
        void refreshOrchProjectState(session.projectId)
        return okRpc(okMutation(session, { resumed: true }))
      }

      if (
        method === 'agentSession.queuedMessageSend' ||
        method === 'agentSession.queuedMessagesSendAll'
      ) {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const targetId = typeof p.messageId === 'string' ? p.messageId : undefined
        const toSend = targetId
          ? session.queuedMessages.filter((q) => q.messageId === targetId)
          : [...session.queuedMessages]
        if (toSend.length === 0) {
          return okRpc(okMutation(session, { dispatched: false }))
        }
        const zh = getUiLanguageTag().toLowerCase().startsWith('zh')
        if (isSessionProjectPaused(session)) {
          try {
            toast.info(
              zh
                ? '项目已暂停，暂无法发送，恢复运行后会自动发送排队消息。'
                : 'Project is paused — queued messages will send once resumed.'
            )
          } catch {
            // ignore in headless/non-DOM unit tests
          }
          emitBatchToSession(session, [])
          return okRpc(okMutation(session, { dispatched: false }))
        }
        const rawAgent = (
          getOrchHubSnapshot().stateSnapshotsByProject[session.projectId]?.agents as
            | Record<string, Record<string, unknown>>
            | undefined
        )?.[session.agentId]
        const rawAgentStatus =
          typeof rawAgent?.status === 'string' ? rawAgent.status.trim().toLowerCase() : ''
        if (!session.isWorking && rawAgentStatus === 'waiting_job') {
          try {
            toast.info(
              zh
                ? '智能体正在等待后台任务完成，暂不支持插队，消息保持在队列中。'
                : 'Agent is waiting on a background job — message stays queued.'
            )
          } catch {
            // ignore in headless/non-DOM unit tests
          }
          emitBatchToSession(session, [])
          return okRpc(okMutation(session, { dispatched: false }))
        }
        const effectivelyWorking = session.isWorking || rawAgentStatus === 'writing'
        session.queuedMessages = targetId
          ? session.queuedMessages.filter((q) => q.messageId !== targetId)
          : []
        reindexSessionQueuedMessages(session)

        // Immediately move steered cards into the transcript ONLY when actively steering a writing turn;
        // never fabricate a fake "Sent" state when idle without backend confirmation.
        const immediateItems: AgentJournalRenderItem[] = []
        const immediateRemovedIds: string[] = []
        const optimisticIdByDraft = new Map<AgentJournalQueuedDraft, string>()
        if (effectivelyWorking) {
          for (const q of toSend) {
            const optId = q.orchMessageId
              ? `msg:input:${q.orchMessageId}`
              : `msg:user:local:steer:${q.messageId}`
            optimisticIdByDraft.set(q, optId)
            const normSteerText = normalizeQueuedPromptText(q.rawText)
            if (normSteerText) {
              for (const [existingId, existingItem] of Array.from(session.itemsById.entries())) {
                if (existingId === optId) continue
                if (!existingId.startsWith('msg:user:local:')) continue
                if (existingItem.body.kind !== 'message' || existingItem.body.role !== 'user') continue
                const existingTxt = existingItem.body.blocks
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                  .map((b) => b.text)
                  .join('\n')
                if (normalizeQueuedPromptText(existingTxt) === normSteerText) {
                  session.itemsById.delete(existingId)
                  session.localEchoItems.delete(existingId)
                  immediateRemovedIds.push(existingId)
                }
              }
            }
            const existing = session.itemsById.get(optId)
            const now = Date.now()
            const steerSeq = existing?.sequence ?? ++session.latestSeq
            const steerItem: AgentJournalRenderItem = {
              itemId: optId,
              revision: (existing?.revision ?? 0) + 1,
              sequence: steerSeq,
              observedAt: existing?.observedAt ?? now,
              turnScope: existing?.turnScope ?? { kind: 'thread' },
              body: {
                kind: 'message',
                role: 'user',
                blocks: [{ type: 'text', text: q.rawText }],
                state: 'completed',
                completedAt: now
              }
            }
            session.itemsById.set(optId, steerItem)
            if (optId.startsWith('msg:user:local:')) {
              session.localEchoItems.set(optId, steerItem)
            }
            setOrchMessageDeliveryState(optId, 'steering')
            immediateItems.push(steerItem)
          }
          emitBatchToSession(
            session,
            immediateItems,
            immediateRemovedIds.length > 0 ? { removedItemIds: immediateRemovedIds } : undefined
          )
        }

        const settledItems: AgentJournalRenderItem[] = []
        const settledRemovedIds: string[] = []
        for (const q of toSend) {
          const optId =
            optimisticIdByDraft.get(q) ??
            (q.orchMessageId ? `msg:input:${q.orchMessageId}` : `msg:user:local:steer:${q.messageId}`)
          let resolvedOrchId = q.orchMessageId
          let downgradedBackToQueue = false
          let downgradeReason: string | undefined
          if (q.orchMessageId) {
            // Always verify with backend (`InsertWaitingMessage`) instead of silently skipping when `!isWorking`.
            try {
              const insertRes = await sendOrchCommand(
                'InsertWaitingMessage',
                {
                  agent: session.agentId,
                  message_id: q.orchMessageId
                },
                session.projectId
              )
              if (insertRes && typeof insertRes === 'object' && (insertRes as { ok?: unknown }).ok === false) {
                throw new Error('InsertWaitingMessage refused')
              }
            } catch {
              if (effectivelyWorking) {
                await sendOrchCommand(
                  'RemoveWaitingMessage',
                  {
                    agent: session.agentId,
                    message_id: q.orchMessageId
                  },
                  session.projectId
                ).catch(() => undefined)
                const fallbackReply = await sendOrchCommand(
                  'Chat',
                  {
                    agent: session.agentId,
                    text: q.rawText,
                    delivery: 'steer',
                    ...(q.skillNames.length > 0 ? { skills: q.skillNames } : {})
                  },
                  session.projectId
                )
                const fallbackDelivery = extractCommandReplyDelivery(fallbackReply)
                resolvedOrchId = fallbackDelivery.messageId || resolvedOrchId
                if (
                  fallbackDelivery.receipt === 'unsupported_next_turn' ||
                  fallbackDelivery.deliveryTarget === 'send_next'
                ) {
                  downgradedBackToQueue = true
                  downgradeReason = fallbackDelivery.downgradeReason
                }
              } else {
                // Agent is not actively writing and InsertWaitingMessage was refused:
                // keep the real backend state (Queued) rather than faking "Sent".
                downgradedBackToQueue = true
              }
            }
          } else if (effectivelyWorking) {
            const steerReply = await sendOrchCommand(
              'Chat',
              {
                agent: session.agentId,
                text: q.rawText,
                delivery: 'steer',
                ...(q.skillNames.length > 0 ? { skills: q.skillNames } : {})
              },
              session.projectId
            )
            const steerDelivery = extractCommandReplyDelivery(steerReply)
            resolvedOrchId = steerDelivery.messageId || resolvedOrchId
            if (
              steerDelivery.receipt === 'unsupported_next_turn' ||
              steerDelivery.deliveryTarget === 'send_next'
            ) {
              downgradedBackToQueue = true
              downgradeReason = steerDelivery.downgradeReason
            }
          } else {
            downgradedBackToQueue = true
          }
          if (downgradedBackToQueue) {
            // Backend refused mid-turn steer (e.g. open discussion / compact pending / not writing):
            // remove any optimistic Steering bubble and restore the card cleanly to Queued with a clear reason.
            if (session.itemsById.delete(optId)) {
              settledRemovedIds.push(optId)
            }
            session.localEchoItems.delete(optId)
            setOrchMessageDeliveryState(optId, null)
            const restored: AgentJournalQueuedDraft = {
              ...q,
              ...(resolvedOrchId ? { orchMessageId: resolvedOrchId } : {}),
              createdAt: Date.now()
            }
            if (
              !session.queuedMessages.some(
                (item) =>
                  (item.orchMessageId && item.orchMessageId === restored.orchMessageId) ||
                  item.messageId === restored.messageId
              )
            ) {
              session.queuedMessages.push(restored)
              reindexSessionQueuedMessages(session)
            }
            try {
              toast.info(formatSteerDowngradeNotice(session, downgradeReason))
            } catch {
              // ignore in headless/non-DOM unit tests
            }
            continue
          }
          const finalId = resolvedOrchId ? `msg:input:${resolvedOrchId}` : optId
          if (!effectivelyWorking || finalId !== optId) {
            const prevOpt = session.itemsById.get(optId)
            if (finalId !== optId && session.itemsById.delete(optId)) {
              settledRemovedIds.push(optId)
            }
            if (finalId !== optId) {
              session.localEchoItems.delete(optId)
              setOrchMessageDeliveryState(optId, null)
            }
            const existingFinal = session.itemsById.get(finalId)
            const now = Date.now()
            const finalItem: AgentJournalRenderItem = {
              itemId: finalId,
              revision: (existingFinal?.revision ?? 0) + 1,
              sequence: prevOpt?.sequence ?? existingFinal?.sequence ?? ++session.latestSeq,
              observedAt: prevOpt?.observedAt ?? existingFinal?.observedAt ?? now,
              turnScope: existingFinal?.turnScope ?? { kind: 'thread' },
              body: {
                kind: 'message',
                role: 'user',
                blocks: [{ type: 'text', text: q.rawText }],
                state: 'completed',
                completedAt: now
              }
            }
            session.itemsById.set(finalId, finalItem)
            setOrchMessageDeliveryState(finalId, 'steering')
            settledItems.push(finalItem)
          }
        }
        if (settledItems.length > 0 || settledRemovedIds.length > 0 || !effectivelyWorking) {
          emitBatchToSession(
            session,
            settledItems,
            settledRemovedIds.length > 0 ? { removedItemIds: settledRemovedIds } : undefined
          )
        }
        return okRpc(okMutation(session, { dispatched: true }))
      }

      if (method === 'agentSession.queuedMessageDelete') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const targetId = String(p.messageId ?? '')
        const target = session.queuedMessages.find((q) => q.messageId === targetId)
        session.queuedMessages = session.queuedMessages.filter((q) => q.messageId !== targetId)
        reindexSessionQueuedMessages(session)
        let alreadyDispatched = false
        if (target?.orchMessageId) {
          try {
            const rmRes = await sendOrchCommand(
              'RemoveWaitingMessage',
              { agent: session.agentId, message_id: target.orchMessageId },
              session.projectId
            )
            if (rmRes && typeof rmRes === 'object' && (rmRes as { ok?: unknown }).ok === false) {
              alreadyDispatched = true
            }
          } catch {
            alreadyDispatched = true
          }
        }
        emitBatchToSession(session, [])
        if (alreadyDispatched) {
          return okRpc(
            okMutation(session, {
              deleted: false,
              disposition: 'dispatched' as const
            })
          )
        }
        return okRpc(okMutation(session, { deleted: true }))
      }

      if (method === 'agentSession.queuedMessageEditHold') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const sid =
          (typeof p.sessionId === 'string' && p.sessionId) || env.sessionId || 'manager'
        const session = getOrCreateSessionState(sid)
        const action = String(p.action ?? 'acquire')
        if (action === 'release') {
          return okRpc({ status: 'released' as const })
        }
        const targetId = String(p.messageId ?? '')
        const existing = session.queuedMessages.find((q) => q.messageId === targetId)
        if (!existing) {
          return okRpc({ status: 'gone' as const })
        }
        const fingerprint = agentSessionSendBodyFingerprint(session.sessionId, existing.body)
        return okRpc({
          status: 'held' as const,
          fingerprint,
          leaseDurationMs: 60_000,
          remainingMs: 60_000
        })
      }

      if (method === 'agentSession.queuedMessageUpdate') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const targetId = String(p.messageId ?? '')
        const bodyObj =
          p.body && typeof p.body === 'object'
            ? (p.body as { blocks?: Array<{ type?: string; text?: string }>; role?: string; kind?: string })
            : undefined
        const rawBlocks = Array.isArray(bodyObj?.blocks)
          ? bodyObj.blocks
          : Array.isArray(p.blocks)
            ? (p.blocks as Array<{ type?: string; text?: string }>)
            : []
        const textFromBlocks = rawBlocks
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text!)
          .join('\n')
          .trim()
        const rawInputText =
          typeof p.text === 'string'
            ? p.text
            : typeof p.prompt === 'string'
              ? p.prompt
              : textFromBlocks
        const nextText = rawInputText.trim()
        const existing = session.queuedMessages.find((q) => q.messageId === targetId)
        if (!existing) {
          emitBatchToSession(session, [])
          return okRpc(
            okMutation(session, {
              status: 'gone' as const,
              messageId: targetId,
              disposition: 'missing' as const,
              updated: false
            })
          )
        }
        const safeText = nextText || existing.rawText
        const bodyText = nextText ? rawInputText : existing.rawText
        const nextBody: AgentJournalQueuedDraft['body'] = {
          kind: 'message',
          role: 'user',
          blocks:
            rawBlocks.length > 0
              ? (rawBlocks as AgentJournalQueuedDraft['body']['blocks'])
              : [{ type: 'text', text: bodyText }]
        }
        let replacementOrchId = existing.orchMessageId
        if (existing.orchMessageId && safeText && safeText !== existing.rawText) {
          let removedOld = true
          try {
            const rmRes = await sendOrchCommand(
              'RemoveWaitingMessage',
              { agent: session.agentId, message_id: existing.orchMessageId },
              session.projectId
            )
            if (rmRes && typeof rmRes === 'object' && (rmRes as { ok?: unknown }).ok === false) {
              removedOld = false
            }
          } catch {
            removedOld = false
          }
          if (!removedOld) {
            // The queued message was already dispatched on the backend — do NOT send a duplicate Chat.
            session.queuedMessages = session.queuedMessages.filter((q) => q.messageId !== targetId)
            reindexSessionQueuedMessages(session)
            emitBatchToSession(session, [])
            return okRpc(
              okMutation(session, {
                status: 'gone' as const,
                messageId: targetId,
                disposition: 'dispatched' as const,
                updated: false
              })
            )
          }
          const rep = await sendOrchCommand(
            'Chat',
            {
              agent: session.agentId,
              text: safeText,
              delivery: 'send_next',
              ...(existing.skillNames.length > 0 ? { skills: existing.skillNames } : {})
            },
            session.projectId
          )
          replacementOrchId = extractCommandReplyMessageId(rep)
        }
        let updatedDraft: AgentJournalQueuedDraft = existing
        session.queuedMessages = session.queuedMessages.map((q) => {
          if (q.messageId !== targetId) return q
          updatedDraft = {
            ...q,
            body: nextBody,
            rawText: safeText,
            createdAt: Date.now(),
            ...(replacementOrchId ? { orchMessageId: replacementOrchId } : {})
          }
          return updatedDraft
        })
        emitBatchToSession(session, [])
        const fingerprint = agentSessionSendBodyFingerprint(session.sessionId, updatedDraft.body)
        return okRpc(
          okMutation(session, {
            status: 'updated' as const,
            messageId: targetId,
            fingerprint,
            updated: true,
            message: stripQueuedDraftMeta(updatedDraft)
          })
        )
      }

      if (method === 'preflight.detectAgents' || method === 'preflight.check') {
        const pid = getOrchHubSnapshot().activeProjectId
        const acc = await fetchOrchAccounts(pid).catch(() => ({
          ok: false,
          providers: [],
          channels: []
        }))
        const rawProviders = Array.isArray(acc.providers)
          ? acc.providers
          : Object.entries(
              (acc.providers ?? {}) as Record<string, { backend?: string; installed?: boolean; logged_in?: boolean; binary_path?: string }>
            ).map(([k, v]) => ({ ...v, backend: v?.backend || k }))
        const byAgent = new Map<string, { installed: boolean; authenticated: boolean }>()
        for (const prov of rawProviders) {
          const mapped = mapOrchBackendToOrcaAgent(prov.backend)
          byAgent.set(mapped, {
            installed: Boolean(prov.installed || prov.logged_in || prov.binary_path),
            authenticated: Boolean(prov.logged_in)
          })
        }
        const harnesses = ['claude', 'codex', 'opencode', 'antigravity', 'qwen-code', 'qoder'] as const
        return okRpc({
          agents: harnesses.map((agent) => {
            const info = byAgent.get(agent)
            return {
              agent,
              installed: info ? info.installed : rawProviders.length === 0,
              authenticated: info ? info.authenticated : false
            }
          })
        })
      }

      if (method === 'managedRuntime.get' || method === 'managedRuntime.status') {
        return okRpc({
          state: {
            source: 'system' as const,
            version: 'managed',
            operation: null
          }
        })
      }

      if (method === 'accounts.listData') {
        const res = await orchFetchJson('hub/accounts').catch(() => ({ providers: [], channels: [] }))
        return okRpc(res)
      }

      const buildOrchAntigravityState = async (): Promise<
        AntigravityAccountState & { restoresSelectionAtLaunch: boolean }
      > => {
        const snap = getOrchHubSnapshot()
        const acc = await fetchOrchAccounts(snap.activeProjectId ?? undefined).catch(() => ({
          ok: false,
          providers: [],
          channels: []
        }))
        const agy = (acc.providers ?? []).find((prov) => prov.backend === 'agy')
        const now = Date.now()
        const rawAccounts = Array.isArray(agy?.accounts) ? agy.accounts : []
        const activeRaw =
          rawAccounts.find((a) => a.active) ??
          rawAccounts.find((a) => a.id === agy?.active_account_id) ??
          rawAccounts[0] ??
          null
        const activeAccountId =
          (agy?.active_account_id && agy.active_account_id.trim()) ||
          activeRaw?.id ||
          null
        const loggedIn = Boolean(agy?.logged_in || activeRaw)
        const accounts = rawAccounts.map((a) => ({
          id: a.id,
          email: a.email ?? null,
          displayName: a.label || a.id,
          subject: a.id,
          authMethod: a.auth_kind || 'google',
          createdAt: now,
          updatedAt: now
        }))
        return {
          accounts,
          activeAccountId,
          selectedAccountId: activeAccountId,
          currentAccount: loggedIn
            ? ({
                subject: activeAccountId,
                email: activeRaw?.email ?? null,
                displayName: activeRaw?.label || activeAccountId || 'Antigravity',
                authMethod: activeRaw?.auth_kind || 'google',
                identityKnown: true
              } as AntigravityAccountState['currentAccount'])
            : null,
          restoresSelectionAtLaunch: false as unknown as true & boolean,
          agyInstalled: Boolean(agy?.installed),
          chatUsesAgy: Boolean(agy?.installed && loggedIn),
          chatAgySignedOut: Boolean(agy?.installed && !loggedIn)
        }
      }

      const buildOrchClaudeState = async (): Promise<ClaudeRateLimitAccountsState> => {
        const snap = getOrchHubSnapshot()
        const acc = await fetchOrchAccounts(snap.activeProjectId ?? undefined).catch(() => ({
          ok: false,
          providers: [],
          channels: []
        }))
        const claude = (acc.providers ?? []).find((prov) => prov.backend === 'claude')
        const now = Date.now()
        const activeId = (claude?.active_account_id && claude.active_account_id.trim()) || null
        return {
          activeAccountId: activeId,
          activeAccountIdsByRuntime: { host: activeId, wsl: {} },
          accounts: (claude?.accounts ?? []).map((a) => ({
            id: a.id,
            email: a.email || a.label || a.id,
            displayName: a.label || a.id,
            authMethod: 'subscription-oauth' as const,
            createdAt: now,
            updatedAt: now,
            lastAuthenticatedAt: now
          }))
        }
      }

      const buildOrchCodexState = async (): Promise<CodexRateLimitAccountsState> => {
        const snap = getOrchHubSnapshot()
        const acc = await fetchOrchAccounts(snap.activeProjectId ?? undefined).catch(() => ({
          ok: false,
          providers: [],
          channels: []
        }))
        const codex = (acc.providers ?? []).find((prov) => prov.backend === 'codex')
        const now = Date.now()
        const activeId = (codex?.active_account_id && codex.active_account_id.trim()) || null
        return {
          activeAccountId: activeId,
          activeAccountIdsByRuntime: { host: activeId, wsl: {} },
          accounts: (codex?.accounts ?? []).map((a) => ({
            id: a.id,
            email: a.email || a.label || a.id,
            displayName: a.label || a.id,
            createdAt: now,
            updatedAt: now,
            lastAuthenticatedAt: now
          }))
        }
      }

      if (method === 'accounts.antigravityLoginSubscribe') {
        return okRpc({ loginRevision: 0, followId: 'orch-local' })
      }

      if (
        method === 'accounts.antigravityList' ||
        method === 'accounts.antigravityReadCurrent' ||
        method === 'accounts.antigravityAddCurrent' ||
        method === 'accounts.antigravityRemove' ||
        method === 'accounts.antigravityReorder'
      ) {
        return okRpc(await buildOrchAntigravityState())
      }

      if (method === 'accounts.antigravitySelect') {
        const accountId = typeof p.accountId === 'string' ? p.accountId : ''
        if (accountId) {
          const snap = getOrchHubSnapshot()
          await switchOrchCliAccount('agy', accountId, snap.activeProjectId ?? undefined).catch(
            () => {}
          )
        }
        return okRpc(await buildOrchAntigravityState())
      }

      if (method === 'accounts.antigravityRename') {
        return okRpc({
          accountId: typeof p.accountId === 'string' ? p.accountId : '',
          displayName: typeof p.displayName === 'string' ? p.displayName : null
        })
      }

      if (
        method === 'accounts.antigravityChatAuthGet' ||
        method === 'accounts.antigravityChatAuthApply' ||
        method === 'accounts.antigravityChatAuthDetect'
      ) {
        return okRpc(null)
      }

      if (
        method === 'accounts.antigravityChatApiKeyStatus' ||
        method === 'accounts.antigravityChatApiKeySave' ||
        method === 'accounts.antigravityChatApiKeyClear'
      ) {
        return okRpc({ configured: false, source: 'none' })
      }

      if (
        method === 'accounts.antigravityChatSignInStart' ||
        method === 'accounts.antigravityChatSignInCancel' ||
        method === 'accounts.antigravityChatSignInComplete'
      ) {
        return okRpc({ flowId: '', status: { revision: 0, auth: 'unknown', flow: null } })
      }

      if (
        method === 'accounts.listClaude' ||
        method === 'accounts.removeClaude' ||
        method === 'accounts.renameClaude'
      ) {
        return okRpc(await buildOrchClaudeState())
      }

      if (method === 'accounts.selectClaude') {
        const accountId = typeof p.accountId === 'string' ? p.accountId : ''
        if (accountId) {
          const snap = getOrchHubSnapshot()
          await switchOrchCliAccount('claude', accountId, snap.activeProjectId ?? undefined).catch(
            () => {}
          )
        }
        return okRpc(await buildOrchClaudeState())
      }

      if (
        method === 'accounts.listCodex' ||
        method === 'accounts.removeCodex' ||
        method === 'accounts.renameCodex'
      ) {
        return okRpc(await buildOrchCodexState())
      }

      if (method === 'accounts.selectCodex' || method === 'accounts.selectCodexForTarget') {
        const accountId = typeof p.accountId === 'string' ? p.accountId : ''
        if (accountId) {
          const snap = getOrchHubSnapshot()
          await switchOrchCliAccount('codex', accountId, snap.activeProjectId ?? undefined).catch(
            () => {}
          )
        }
        return okRpc(await buildOrchCodexState())
      }

      if (method === 'accounts.consumeCodexResetCredit') {
        return okRpc({ outcome: 'noCredit' })
      }

      if (method === 'accounts.useClaudeResetGrant') {
        return okRpc({ outcome: 'ineligible' })
      }

      // Safe default for excluded / optional RPCs
      return okRpc({})
    }
  }
}
