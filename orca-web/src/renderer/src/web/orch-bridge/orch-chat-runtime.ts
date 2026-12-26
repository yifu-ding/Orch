import { toast } from 'sonner'
import type { PreloadApi } from '../../../../preload/api-types'
import { MANAGED_RUNTIME_INSTALL_RUNTIME_CAPABILITY } from '../../../../shared/agent-launch/installation/managed-runtime-install'
import { AGENT_SESSION_COHERENT_MODEL_CATALOG_CAPABILITY } from '../../../../shared/agent-session/capabilities/structured-agent-session-surface-capabilities'
import type {
  AgentSessionAgentsResult,
  AgentSessionRegisteredAgent
} from '../../../../shared/agent-session/agent-discovery/agent-session-registered-agents'
import type { StructuredAgentSessionStagedTargetSelection } from '../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch'
import type {
  AgentSessionCommandsResult,
  AgentSessionHistoryPage,
  AgentSessionHistoryResult,
  AgentSessionModelCatalogResult,
  AgentSessionMutationResult,
  AgentSessionOptionChoice,
  AgentSessionSlashCommand,
  AgentSessionStatusEvent,
  AgentSessionStatusSummary,
  AgentSessionSubscribeEvent
} from '../../../../shared/agent-session/agent-session-wire'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { projectAgentSessionConversationOutline } from '../../../../shared/agent-session/view/messages/agent-session-conversation-outline'
import type { AgentSessionQueuedMessage } from '../../../../shared/agent-session/requests/agent-session-queued-message-wire'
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
  refreshOrchProjectState,
  subscribeOrchHubStore,
  worktreeIdForOrchProject
} from './orch-hub-store'
import {
  mapOrcaAgentToOrchBackend,
  mapOrchBackendToOrcaAgent,
  orchSessionId,
  parseOrchSessionId
} from './orch-roster'
import {
  createOrchSkillsPreloadApi,
  fetchOrchAccounts,
  fetchOrchModels,
  fetchOrchSkills,
  type OrchModelEntry
} from './orch-skills-accounts-api'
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
  role?: string
  sender?: string
  text?: string
  body?: string
  reminders?: string[]
  label?: string
  tool?: string
  name?: string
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
}

type SessionState = {
  sessionId: string
  projectId: string
  agentId: string
  epoch: string
  fence: number
  latestSeq: number
  isWorking: boolean
  hasOlder: boolean
  itemsById: Map<string, AgentJournalRenderItem>
  localEchoItems: Map<string, AgentJournalRenderItem>
  submissions: AgentJournalSubmission[]
  queuedMessages: AgentJournalQueuedDraft[]
  blobByItemId: Map<string, string>
  subscribers: Map<number, (frame: AgentSessionSubscribeEvent) => void>
  wsSubId: number
  pendingBeforeResolvers: Array<(page: AgentSessionHistoryPage) => void>
  commands: AgentSessionSlashCommand[]
  stagedTargetSelection: StructuredAgentSessionStagedTargetSelection | null
}

type AgentJournalQueuedDraft = AgentSessionQueuedMessage & {
  rawText: string
  skillNames: string[]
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
      applyLiveAgentStatusDiff(hub.projectId, event as never)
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

function subscribeAgentOnWs(hub: ProjectWsHub, session: SessionState): void {
  session.wsSubId = hub.nextSubId++
  const cursor =
    session.latestSeq > 0 ? { epoch: Number(session.epoch) || 1, seq: session.latestSeq } : undefined
  sendWs(hub, {
    type: 'subscribe',
    agent: session.agentId,
    fence: {
      clientId: hub.clientId,
      subscriptionId: session.wsSubId,
      agent: session.agentId
    },
    ...(cursor ? { cursor } : {}),
    viewer: { viewerId: `${hub.clientId}:${session.agentId}`, shown: true, seq: session.latestSeq },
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
      epoch: '1',
      fence: 1,
      latestSeq: 0,
      isWorking: false,
      hasOlder: false,
      itemsById: new Map(),
      localEchoItems: new Map(),
      submissions: [],
      queuedMessages: [],
      blobByItemId: new Map(),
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

function convertOrchEventsToRenderItems(
  session: SessionState,
  events: OrchWireEvent[]
): AgentJournalRenderItem[] {
  const produced: AgentJournalRenderItem[] = []
  for (const ev of events) {
    const kind = ev.kind ?? ev.type ?? 'writing'
    const seq = Math.max(1, Number(ev.cursor?.seq ?? ev.seq ?? ++session.latestSeq))
    if (seq > session.latestSeq) {
      session.latestSeq = seq
    }
    if (ev.cursor?.epoch !== undefined) {
      session.epoch = String(ev.cursor.epoch)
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

    if (kind === 'turn_start') {
      session.isWorking = true
      const id = turnItemId ?? `turn:${seq}`
      const prev = session.itemsById.get(id)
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
          startedAt: prev?.observedAt ?? observedAt
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (kind === 'turn_end') {
      session.isWorking = false
      const id = turnItemId ?? `turn:${seq}`
      const prev = session.itemsById.get(id)
      const startedAt = prev?.observedAt ?? observedAt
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
          startedAt,
          completedAt: observedAt,
          durationMs: Math.max(0, observedAt - startedAt)
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (kind === 'turn_input' || kind === 'user_input' || (kind === 'message' && (ev.role === 'user' || ev.sender === 'user'))) {
      let bodyText = (ev.text ?? ev.body ?? '').trim()
      const marker = '\n\n<system-reminder>\n'
      while (bodyText.includes(marker) && bodyText.trimEnd().endsWith('</system-reminder>')) {
        bodyText = bodyText.slice(0, bodyText.lastIndexOf(marker)).trimEnd()
      }
      if (!bodyText) continue
      const id = `msg:user:${turnKey || seq}`
      const prev = session.itemsById.get(id)
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope,
        body: {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: bodyText }],
          state: 'completed',
          completedAt: observedAt
        }
      }
      session.itemsById.set(id, item)
      produced.push(item)
      continue
    }

    if (kind === 'thinking' || kind === 'reasoning') {
      const text = ev.text ?? ev.output_head ?? ''
      if (!text) continue
      const id = `thinking:${turnKey || seq}`
      const prev = session.itemsById.get(id)
      const prevText =
        prev?.body.kind === 'message' && prev.body.blocks[0]?.type === 'text'
          ? prev.body.blocks[0].text ?? ''
          : ''
      const merged = ev.kind === 'thinking_delta' ? prevText + text : text
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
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
      const callKey = ev.call_id ?? `${turnKey}:${ev.tool ?? ev.name ?? ev.label ?? seq}`
      const id = `tool:${callKey}`
      const prev = session.itemsById.get(id)
      const prevTool = prev?.body.kind === 'tool-call' ? prev.body : null
      const toolName = ev.tool ?? ev.name ?? ev.label ?? prevTool?.name ?? 'command'
      const rawOut = ev.output_head ?? ev.text ?? prevTool?.output?.head ?? ''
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
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope,
        ...(truncated ? { shortened: true as const } : {}),
        body: {
          kind: 'tool-call',
          name: toolName,
          input: ev.input ?? prevTool?.input ?? (ev.label ? { command: ev.label } : {}),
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
      const opts = (ev.options ?? []).map((label, idx) => ({
        id: String(idx),
        label
      }))
      const item: AgentJournalRenderItem = {
        itemId: id,
        revision: (prev?.revision ?? 0) + 1,
        sequence: prev?.sequence ?? seq,
        observedAt: prev?.observedAt ?? observedAt,
        turnScope,
        body: {
          kind: 'question',
          question: ev.question ?? ev.text ?? 'Input requested',
          options: opts,
          freeTextQuestionId: gateId,
          freeTextInput: { allowEmpty: false, placeholder: 'Type an answer…' },
          resolution: {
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

    // Assistant prose (`writing`, `reply`, `assistant`, `message`)
    const prose = ev.text ?? ev.body ?? ev.output_head ?? ''
    if (!prose) continue
    const id = `msg:assistant:${turnKey || seq}`
    const prev = session.itemsById.get(id)
    const prevProse =
      prev?.body.kind === 'message' && prev.body.blocks[0]?.type === 'text'
        ? prev.body.blocks[0].text
        : ''
    const nextText = kind === 'writing_delta' ? prevProse + prose : prose
    const item: AgentJournalRenderItem = {
      itemId: id,
      revision: (prev?.revision ?? 0) + 1,
      sequence: prev?.sequence ?? seq,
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
    const agentId = typeof gate.agent === 'string' ? gate.agent : 'manager'
    const session = hub.sessionsByAgent.get(agentId)
    if (!session) continue
    const gateId = String(gate.id ?? '')
    if (!gateId) continue
    const itemId = `question:${gateId}`
    const isClosed = Boolean(gate.closed || gate.resolution)
    const prev = session.itemsById.get(itemId)
    if (isClosed && !prev) continue
    const seq = prev?.sequence ?? ++session.latestSeq
    const options = Array.isArray(gate.options)
      ? (gate.options as string[]).map((label, idx) => ({ id: String(idx), label }))
      : []
    const item: AgentJournalRenderItem = {
      itemId,
      revision: (prev?.revision ?? 0) + 1,
      sequence: seq,
      observedAt: prev?.observedAt ?? Date.now(),
      turnScope: { kind: 'thread' },
      body: {
        kind: 'question',
        question: typeof gate.text === 'string' ? gate.text : 'Question from agent',
        options,
        freeTextQuestionId: gateId,
        freeTextInput: { allowEmpty: false, placeholder: 'Type your answer…' },
        resolution: isClosed
          ? {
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
    queuedMessages: session.queuedMessages.map(({ rawText: _r, skillNames: _s, ...q }) => q),
    queuePause: null,
    nextQueuedMessageId: session.queuedMessages[0]?.messageId ?? null,
    working: session.isWorking
  }
}

function emitBatchToSession(
  session: SessionState,
  changedItems: AgentJournalRenderItem[],
  options?: { includeCommands?: boolean }
): void {
  if (session.subscribers.size === 0) return
  const frame: AgentSessionSubscribeEvent = {
    type: 'batch',
    sessionId: session.sessionId,
    fence: session.fence,
    batch: {
      cursor: { epoch: session.epoch, sequence: session.latestSeq },
      items: changedItems,
      removedItemIds: [],
      submissions: [...session.submissions]
    },
    queuedMessages: session.queuedMessages.map(({ rawText: _r, skillNames: _s, ...q }) => q),
    queuePause: null,
    nextQueuedMessageId: session.queuedMessages[0]?.messageId ?? null,
    working: session.isWorking,
    ...(options?.includeCommands ? { commands: session.commands } : {})
  }
  for (const sub of session.subscribers.values()) {
    sub(frame)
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
  if (typeof msg.working === 'boolean') {
    session.isWorking = msg.working
  }
  if (typeof msg.hasOlder === 'boolean') {
    session.hasOlder = msg.hasOlder
  }
  const cursor = msg.cursor as OrchWireCursor | undefined
  if (cursor?.epoch !== undefined) {
    session.epoch = String(cursor.epoch)
  }
  if (typeof cursor?.seq === 'number' && cursor.seq > session.latestSeq) {
    session.latestSeq = cursor.seq
  }
  if (kind === 'reset') {
    session.itemsById.clear()
    session.localEchoItems.clear()
    session.fence += 1
  }
  const changed = convertOrchEventsToRenderItems(session, events)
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
            commands: buildBuiltinSlashCommands()
          }
    for (const sub of session.subscribers.values()) {
      sub(frame)
    }
    return
  }

  emitBatchToSession(session, changed)
}

function projectAgentStatuses(): AgentSessionStatusSummary[] {
  const snap = getOrchHubSnapshot()
  const out: AgentSessionStatusSummary[] = []
  for (const project of snap.projects) {
    const worktreeId = worktreeIdForOrchProject(project)
    for (const member of project.roster) {
      const sid = orchSessionId(project.id, member.id)
      const isWorking = member.status === 'working' || member.status === 'running'
      const needsAttention = member.pending_question === true || member.status === 'needs_you'
      out.push({
        sessionId: sid,
        workspaceId: worktreeId,
        agent: mapOrchBackendToOrcaAgent(member.backend),
        status: needsAttention ? 'attention' : isWorking ? 'working' : 'idle',
        latestPrompt: member.summary_phrase ?? '',
        model: member.model,
        effort: member.effort || undefined,
        ...(member.active_tool ? { toolName: member.active_tool } : {}),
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
        ...RUNTIME_CAPABILITIES,
        MANAGED_RUNTIME_INSTALL_RUNTIME_CAPABILITY,
        AGENT_SESSION_COHERENT_MODEL_CATALOG_CAPABILITY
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
        session.subscribers.set(token, (frame) => {
          callback(okRpc(frame))
        })
        subscribeAgentOnWs(hub, session)
        // Deliver immediate initial snapshot so NativeChat renders with zero wait
        queueMicrotask(() => {
          if (!session.subscribers.has(token)) return
          const initial: AgentSessionSubscribeEvent = {
            type: 'snapshot',
            sessionId: session.sessionId,
            page: buildHistoryPage(session, 'tail'),
            fence: session.fence,
            queuedMessages: session.queuedMessages.map(({ rawText: _r, skillNames: _s, ...q }) => q),
            commands: session.commands
          }
          callback(okRpc(initial))
          void loadAndPublishSessionCommands(session)
        })
        return {
          sendBinary: () => {},
          unsubscribe: () => {
            session.subscribers.delete(token)
            if (session.subscribers.size === 0) {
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

      if (
        method === 'agentSession.subscribeTurnCompletions' ||
        method === 'accounts.subscribe'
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

      if (method === 'files.search' || method === 'files.searchPaths') {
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

      if (method === 'mcpServers.problems') {
        return okRpc({ problems: [] })
      }

      if (method === 'agentCliUpdate.check') {
        return okRpc({ updates: [] })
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
        sendWs(hub, {
          type: 'liveTextShown',
          fence: {
            clientId: hub.clientId,
            subscriptionId: session.wsSubId,
            agent: session.agentId
          },
          viewerId: p.viewerId ?? `${hub.clientId}:${session.agentId}`,
          shown: p.shown !== false,
          seq: typeof p.seq === 'number' ? p.seq : session.latestSeq
        })
        return okRpc({ ok: true })
      }

      if (method === 'agentSession.ensure' || method === 'agentSession.create') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const session = getOrCreateSessionState(sid)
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
        if (direction === 'before' && session.hasOlder) {
          const hub = getOrCreateProjectHub(session.projectId)
          const items = sortedSessionItems(session)
          const oldestSeq = items[0]?.sequence ?? 1
          if (hub.ws?.readyState === WebSocket.OPEN && oldestSeq > 1) {
            const page = await new Promise<AgentSessionHistoryPage>((resolve) => {
              const timer = setTimeout(() => resolve(buildHistoryPage(session, 'before')), 1500)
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
                before: { epoch: Number(session.epoch) || 1, seq: oldestSeq },
                limit: 200
              })
            })
            return okRpc({ ok: true, page } satisfies AgentSessionHistoryResult)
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

      if (method === 'agentSession.item') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : 'manager'
        const itemId = typeof p.itemId === 'string' ? p.itemId : ''
        const session = getOrCreateSessionState(sid)
        const existing = session.itemsById.get(itemId)
        if (!existing) {
          return okRpc({ item: null })
        }
        const sha =
          session.blobByItemId.get(itemId) ||
          (existing.body.kind === 'tool-call' ? existing.body.output?.digest : undefined)
        if (sha && !sha.startsWith('inline-') && existing.body.kind === 'tool-call') {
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
              return okRpc({ item: hydrated })
            }
          } catch {
            // fall through to cached item
          }
        }
        return okRpc({ item: existing })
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
        const pct = member?.context_usage_pct
        const optionsResult: AgentSessionOptionsResult = {
          conversationCommands: ['clear', 'compact'],
          compactInstructions: true,
          acceptsImages: true,
          steering: 'inject',
          models,
          listedModelIds: models.map((m) => m.id),
          ...(session.stagedTargetSelection
            ? { stagedTargetSelection: session.stagedTargetSelection }
            : {}),
          ...(typeof pct === 'number'
            ? {
                contextUsage: {
                  current: {
                    usedTokens: Math.round(pct * 2000),
                    contextWindow: 200_000
                  } as never
                }
              }
            : {}),
          current: {
            model: currentModel,
            effort: currentEffort,
            confirmed: ['model', 'effort']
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
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const key = String(p.key ?? '')
        const value = String(p.value ?? '')
        const snap = getOrchHubSnapshot()
        const project = snap.projects.find((pr) => pr.id === session.projectId) ?? snap.activeProject
        const member = project?.roster.find((m) => m.id === session.agentId)
        if (key === 'model' && value) {
          const nextEffort = session.stagedTargetSelection?.options?.effort || member?.effort || ''
          await sendOrchCommand(
            'SwitchModel',
            { agent: session.agentId, model: value, ...(nextEffort ? { effort: nextEffort } : {}) },
            session.projectId
          )
          void refreshOrchProjectState(session.projectId)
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
        }
        return okRpc(
          okMutation(session, {
            key,
            value,
            options: {
              model: key === 'model' ? value : (member?.model ?? ''),
              effort: key === 'effort' ? value : (member?.effort ?? 'medium')
            }
          })
        )
      }

      if (method === 'agentSession.setTargetSelection') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const sel = (p.targetSelection ?? null) as {
          agent?: string
          options?: Record<string, string>
          permissionMode?: string
        } | null
        if (!sel || !sel.agent) {
          session.stagedTargetSelection = null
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
        session.stagedTargetSelection = {
          agent: sel.agent,
          options: {
            ...(sel.options ?? {}),
            ...(resolvedModelId ? { model: resolvedModelId } : {}),
            ...(resolvedEffort ? { effort: resolvedEffort } : {})
          },
          ...(pickedModelEntry?.label ? { modelLabel: pickedModelEntry.label } : {}),
          ...(sel.permissionMode ? { permissionMode: sel.permissionMode } : {})
        }
        if (resolvedModelId) {
          await sendOrchCommand(
            'SwitchModel',
            {
              agent: session.agentId,
              model: resolvedModelId,
              ...(resolvedEffort ? { effort: resolvedEffort } : {})
            },
            session.projectId
          )
          void refreshOrchProjectState(session.projectId)
        }
        return okRpc(okMutation(session, { stagedTargetSelection: session.stagedTargetSelection }))
      }

      if (method === 'agentSession.conversationCommand') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const cmd = String(p.command ?? '')
        if (cmd === 'compact') {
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
        } else if (cmd === 'clear' || cmd === 'reset') {
          await sendOrchCommand('ResetSession', { agent: session.agentId }, session.projectId)
          session.itemsById.clear()
          session.localEchoItems.clear()
          emitBatchToSession(session, [])
        }
        return okRpc(okMutation(session, { accepted: true }))
      }

      if (method === 'agentSession.cancel') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        await sendOrchCommand('CancelTurn', { agent: session.agentId }, session.projectId)
        session.isWorking = false
        emitBatchToSession(session, [])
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

      if (method === 'agentSession.respondToQuestion' || method === 'agentSession.respondToApproval') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const itemId = String(p.itemId ?? '')
        const gateId = itemId.startsWith('question:') ? itemId.slice('question:'.length) : itemId
        const optionId = typeof p.optionId === 'string' ? p.optionId : undefined
        const answers = Array.isArray(p.answers)
          ? (p.answers as Array<{ selectedOptionIds?: string[]; freeText?: string }>)
          : []
        const firstAns = answers[0]
        const freeText =
          firstAns?.freeText?.trim() || (typeof p.feedback === 'string' ? p.feedback.trim() : '')
        const pickedOpt = optionId ?? firstAns?.selectedOptionIds?.[0]
        const optNum =
          pickedOpt !== undefined && /^\d+$/.test(pickedOpt) ? Number(pickedOpt) : undefined

        await sendOrchCommand(
          'GateAnswer',
          {
            gate_id: gateId,
            ...(optNum !== undefined ? { option: optNum } : {}),
            ...(freeText ? { text: freeText } : {})
          },
          session.projectId
        )
        const existing = session.itemsById.get(itemId)
        const resolution = {
          state: 'resolved' as const,
          selectedOptionId: pickedOpt ?? '0',
          resolvedBy: 'user',
          resolvedAt: Date.now(),
          delivered: true as const
        }
        if (existing && existing.body.kind === 'question') {
          const updated: AgentJournalRenderItem = {
            ...existing,
            revision: existing.revision + 1,
            body: { ...existing.body, resolution }
          }
          session.itemsById.set(itemId, updated)
          emitBatchToSession(session, [updated])
        }
        return okRpc(
          okMutation(session, {
            itemId,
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

        // Handle inline /reset, /compact, /model, /effort slash commands cleanly
        if (text === '/reset' || text === '/clear') {
          await sendOrchCommand('ResetSession', { agent: session.agentId }, session.projectId)
          session.itemsById.clear()
          session.localEchoItems.clear()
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
            await sendOrchCommand(
              'SwitchModel',
              { agent: session.agentId, model: modelArg },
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

          if (p.delivery === 'queue-if-active' && session.isWorking) {
            const queuedId = `q_${Date.now()}`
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
              skillNames
            }
            session.queuedMessages.push(draft)
            await sendOrchCommand(
              'Chat',
              {
                agent: session.agentId,
                text,
                delivery: 'send_next',
                ...(skillNames.length > 0 ? { skills: skillNames } : {})
              },
              session.projectId
            )
            emitBatchToSession(session, [])
            return okRpc(
              okMutation(session, {
                clientMessageId,
                queued: {
                  messageId: queuedId,
                  position: session.queuedMessages.length - 1,
                  state: 'waiting' as const
                }
              })
            )
          }

          await sendOrchCommand(
            'Chat',
            {
              agent: session.agentId,
              text,
              delivery: 'steer',
              ...(skillNames.length > 0 ? { skills: skillNames } : {})
            },
            session.projectId
          )
        }

        const seq = ++session.latestSeq
        const now = Date.now()
        const userItemId = `msg:user:local:${clientMessageId}`
        const userItem: AgentJournalRenderItem = {
          itemId: userItemId,
          revision: 1,
          sequence: seq,
          observedAt: now,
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
        session.localEchoItems.set(userItemId, userItem)
        const emittedItems: AgentJournalRenderItem[] = [userItem]

        const snapAfterSend = getOrchHubSnapshot()
        const sendProject =
          snapAfterSend.projects.find((pr) => pr.id === session.projectId) ??
          snapAfterSend.activeProject
        if (sendProject?.paused) {
          const member = sendProject.roster.find((m) => m.id === session.agentId)
          const agentLabel = member?.display || session.agentId
          const noticeText = `Project is paused — message queued for ${agentLabel} until the run resumes.`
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
        emitBatchToSession(session, emittedItems)

        return okRpc(okMutation(session, { clientMessageId, submission }))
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
        session.queuedMessages = targetId
          ? session.queuedMessages.filter((q) => q.messageId !== targetId)
          : []
        for (const q of toSend) {
          await sendOrchCommand(
            'Chat',
            {
              agent: session.agentId,
              text: q.rawText,
              delivery: 'steer',
              ...(q.skillNames.length > 0 ? { skills: q.skillNames } : {})
            },
            session.projectId
          )
        }
        emitBatchToSession(session, [])
        return okRpc(okMutation(session, { dispatched: true }))
      }

      if (method === 'agentSession.queuedMessageDelete') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const targetId = String(p.messageId ?? '')
        session.queuedMessages = session.queuedMessages.filter((q) => q.messageId !== targetId)
        emitBatchToSession(session, [])
        return okRpc(okMutation(session, { deleted: true }))
      }

      if (method === 'agentSession.queuedMessageUpdate') {
        const env = (p.envelope ?? {}) as { sessionId?: string }
        const session = getOrCreateSessionState(env.sessionId ?? 'manager')
        const targetId = String(p.messageId ?? '')
        const body = (p.body ?? {}) as { blocks?: Array<{ type?: string; text?: string }> }
        const nextText = (body.blocks ?? [])
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text!)
          .join('\n')
          .trim()
        session.queuedMessages = session.queuedMessages.map((q) =>
          q.messageId === targetId
            ? { ...q, body: p.body as never, rawText: nextText, updatedAt: Date.now() }
            : q
        )
        emitBatchToSession(session, [])
        return okRpc(okMutation(session, { updated: true }))
      }

      if (method === 'preflight.detectAgents' || method === 'preflight.check') {
        return okRpc({
          agents: [
            { agent: 'claude', installed: true, authenticated: true },
            { agent: 'codex', installed: true, authenticated: true },
            { agent: 'opencode', installed: true, authenticated: true },
            { agent: 'antigravity', installed: true, authenticated: true },
            { agent: 'qwen-code', installed: true, authenticated: true },
            { agent: 'qoder', installed: true, authenticated: true }
          ]
        })
      }

      if (method === 'accounts.listData') {
        const res = await orchFetchJson('hub/accounts').catch(() => ({ providers: [], channels: [] }))
        return okRpc(res)
      }

      // Safe default for excluded / optional RPCs
      return okRpc({})
    }
  }
}
