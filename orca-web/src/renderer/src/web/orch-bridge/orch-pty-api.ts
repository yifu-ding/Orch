import type { PreloadApi } from '../../../../preload/api-types'
import { EMPTY_PTY_MAIN_DELIVERY_DIAGNOSTICS } from '../../../../shared/terminal/pty/diagnostics/pty-delivery-diagnostics'
import type { PtyCellSize } from '../../../../shared/terminal/pty/pty-cell-size'
import type { PtyListedSession } from '../../../../shared/terminal/pty/lifecycle/pty-listed-session'
import { noopUnsubscribe } from '../preload-api/web-storage'
import { getOrchHubSnapshot, projectForWorktreePathOrId } from './orch-hub-store'
import { orchWsUrl } from './orch-url'

type PtyDataEvent = {
  id: string
  data: string
  seq?: number
  rawLength?: number
}

type PtyExitEvent = {
  id: string
  code: number
  incarnationId?: string
}

type ActivePtySocket = {
  id: string
  projectId: string
  cwd: string
  cols: number
  rows: number
  incarnationId: string
  ws: WebSocket | null
  closed: boolean
  reconnectTimer: ReturnType<typeof setTimeout> | null
  keepaliveTimer: ReturnType<typeof setInterval> | null
  pendingWrites: string[]
  initialCommand?: string
  initialCommandSent: boolean
  readyResolve: (() => void) | null
  seq: number
  replayBuffer: string
  unflushedReplay: string
}

const MAX_REPLAY_CHARS = 65536
const PENDING_COMMAND_TTL_MS = 15_000

type PendingInitialCommandEntry = {
  id: number
  command: string
  worktreeId?: string
  cwd?: string
  createdAt: number
}

let nextPendingInitialCommandId = 1
const pendingTabCwds = new Map<string, string>()
const pendingTabInitialCommands = new Map<string, PendingInitialCommandEntry>()
const pendingQueuedInitialCommands: PendingInitialCommandEntry[] = []

function pruneExpiredPendingInitialCommands(now = Date.now()): void {
  for (let i = pendingQueuedInitialCommands.length - 1; i >= 0; i--) {
    const entry = pendingQueuedInitialCommands[i]
    if (now - entry.createdAt > PENDING_COMMAND_TTL_MS) {
      pendingQueuedInitialCommands.splice(i, 1)
      for (const [tabId, mapped] of pendingTabInitialCommands.entries()) {
        if (mapped.id === entry.id) {
          pendingTabInitialCommands.delete(tabId)
        }
      }
    }
  }
}

function removePendingInitialCommandById(entryId: number): void {
  const idx = pendingQueuedInitialCommands.findIndex((item) => item.id === entryId)
  if (idx >= 0) {
    pendingQueuedInitialCommands.splice(idx, 1)
  }
  for (const [tabId, mapped] of pendingTabInitialCommands.entries()) {
    if (mapped.id === entryId) {
      pendingTabInitialCommands.delete(tabId)
    }
  }
}

export function resetOrchPendingPtyStateForTests(): void {
  pendingTabCwds.clear()
  pendingTabInitialCommands.clear()
  pendingQueuedInitialCommands.length = 0
}

export function setOrchPendingTabCwd(tabId: string, cwd: string): void {
  const cleanTab = tabId.trim()
  const cleanCwd = cwd.trim()
  if (!cleanTab || !cleanCwd) return
  pendingTabCwds.set(cleanTab, cleanCwd)
}

export function getOrchPendingTabCwd(tabId: string): string | undefined {
  return pendingTabCwds.get(tabId.trim())
}

export function enqueuePendingOrchPtyInitialCommand(
  command: string,
  meta?: { worktreeId?: string; cwd?: string; tabId?: string }
): number {
  pruneExpiredPendingInitialCommands()
  const cleanCmd = command.trim()
  if (!cleanCmd) return -1
  const entry: PendingInitialCommandEntry = {
    id: nextPendingInitialCommandId++,
    command: cleanCmd,
    ...(meta?.worktreeId?.trim() ? { worktreeId: meta.worktreeId.trim() } : {}),
    ...(meta?.cwd?.trim() ? { cwd: meta.cwd.trim() } : {}),
    createdAt: Date.now()
  }
  pendingQueuedInitialCommands.push(entry)
  const cleanTab = meta?.tabId?.trim()
  if (cleanTab) {
    pendingTabInitialCommands.set(cleanTab, entry)
  }
  return entry.id
}

export function bindOrchPendingTabInitialCommand(tabId: string, entryId: number): void {
  const cleanTab = tabId.trim()
  if (!cleanTab || entryId < 0) return
  const existing = pendingQueuedInitialCommands.find((item) => item.id === entryId)
  if (existing) {
    pendingTabInitialCommands.set(cleanTab, existing)
  }
}

export function setOrchPendingTabInitialCommand(tabId: string, command: string): void {
  const cleanTab = tabId.trim()
  const cleanCmd = command.trim()
  if (!cleanTab || !cleanCmd) return
  const prev = pendingTabInitialCommands.get(cleanTab)
  if (prev) {
    removePendingInitialCommandById(prev.id)
  }
  enqueuePendingOrchPtyInitialCommand(cleanCmd, { tabId: cleanTab })
}

export function consumeOrchPendingTabInitialCommand(tabId: string): string | undefined {
  pruneExpiredPendingInitialCommands()
  const cleanTab = tabId.trim()
  if (!cleanTab) return undefined
  const entry = pendingTabInitialCommands.get(cleanTab)
  if (!entry) return undefined
  removePendingInitialCommandById(entry.id)
  return entry.command
}

export function consumePendingOrchPtyInitialCommand(opts?: {
  tabId?: string
  worktreeId?: string
  cwd?: string
}): string | undefined {
  pruneExpiredPendingInitialCommands()
  const cleanTab = opts?.tabId?.trim()
  if (cleanTab) {
    const byTab = consumeOrchPendingTabInitialCommand(cleanTab)
    if (byTab) return byTab
  }
  if (pendingQueuedInitialCommands.length === 0) return undefined

  const cleanWorktree = opts?.worktreeId?.trim()
  const cleanCwd = opts?.cwd?.trim()
  let matchIdx = -1
  if (cleanWorktree) {
    matchIdx = pendingQueuedInitialCommands.findIndex(
      (item) => item.worktreeId === cleanWorktree
    )
  }
  if (matchIdx < 0 && cleanCwd) {
    matchIdx = pendingQueuedInitialCommands.findIndex((item) => item.cwd === cleanCwd)
  }
  if (matchIdx < 0) {
    matchIdx = pendingQueuedInitialCommands.findIndex((item) => !item.worktreeId && !item.cwd)
  }
  if (matchIdx < 0) {
    matchIdx = 0
  }
  const chosen = pendingQueuedInitialCommands[matchIdx]
  if (!chosen) return undefined
  removePendingInitialCommandById(chosen.id)
  return chosen.command
}

export function orchPanePtyId(tabId: string, leafId: string): string {
  const cleanTab = tabId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) || 'tab'
  const cleanLeaf = leafId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) || 'leaf'
  return `pane_${cleanTab}_${cleanLeaf}`
}

function randomPtyId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return `pty_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

export function createOrchPtyApi(): NonNullable<Partial<PreloadApi>['pty']> {
  const sessions = new Map<string, ActivePtySocket>()
  const dataListeners = new Set<(event: PtyDataEvent) => void>()
  const replayListeners = new Set<(event: { id: string; data: string }) => void>()
  const exitListeners = new Set<(event: PtyExitEvent) => void>()
  const spawnedListeners = new Set<(event: PtyListedSession) => void>()

  function emitData(id: string, data: string): void {
    const entry = sessions.get(id)
    if (entry) {
      entry.replayBuffer = (entry.replayBuffer + data).slice(-MAX_REPLAY_CHARS)
      if (dataListeners.size === 0) {
        entry.unflushedReplay = (entry.unflushedReplay + data).slice(-MAX_REPLAY_CHARS)
        return
      }
      entry.unflushedReplay = ''
    }
    const seq = entry ? ++entry.seq : 1
    const payload: PtyDataEvent = { id, data, seq, rawLength: data.length }
    for (const listener of dataListeners) {
      listener(payload)
    }
  }

  function flushPendingReplayForSession(entry: ActivePtySocket): void {
    if (entry.closed || !entry.unflushedReplay || dataListeners.size === 0) return
    const pending = entry.unflushedReplay
    entry.unflushedReplay = ''
    const seq = ++entry.seq
    const payload: PtyDataEvent = {
      id: entry.id,
      data: pending,
      seq,
      rawLength: pending.length
    }
    for (const listener of dataListeners) {
      listener(payload)
    }
  }

  function emitExit(id: string, code: number, incarnationId?: string): void {
    const payload: PtyExitEvent = { id, code, ...(incarnationId ? { incarnationId } : {}) }
    for (const listener of exitListeners) {
      listener(payload)
    }
  }

  function openSocket(entry: ActivePtySocket): Promise<void> {
    if (entry.closed) return Promise.resolve()
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = null
    }
    if (entry.keepaliveTimer) {
      clearInterval(entry.keepaliveTimer)
      entry.keepaliveTimer = null
    }
    entry.ws?.close()
    return new Promise<void>((resolve) => {
      let settled = false
      const settle = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      entry.readyResolve = settle
      const sendInitialViaQuery = Boolean(entry.initialCommand && !entry.initialCommandSent)
      if (sendInitialViaQuery) {
        entry.initialCommandSent = true
      }
      const url = orchWsUrl(
        'ws/terminal',
        {
          session: entry.id,
          ...(entry.cwd && entry.cwd !== '~' ? { cwd: entry.cwd } : {}),
          ...(sendInitialViaQuery && entry.initialCommand ? { cmd: entry.initialCommand } : {})
        },
        { project: entry.projectId }
      )
      const ws = new WebSocket(url)
      entry.ws = ws

      const readyTimeout = setTimeout(settle, 1500)

      ws.onopen = () => {
        if (entry.ws !== ws || entry.closed) return
        ws.send(JSON.stringify({ type: 'resize', cols: entry.cols, rows: entry.rows }))
        while (entry.pendingWrites.length > 0) {
          const chunk = entry.pendingWrites.shift()!
          ws.send(JSON.stringify({ type: 'input', data: chunk }))
        }
        if (entry.keepaliveTimer) {
          clearInterval(entry.keepaliveTimer)
        }
        entry.keepaliveTimer = setInterval(() => {
          if (entry.ws === ws && !entry.closed && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'ping' }))
            } catch {
              // ignore transient send errors
            }
          }
        }, 20_000)
      }

      ws.onmessage = (ev) => {
        if (entry.ws !== ws || entry.closed || typeof ev.data !== 'string') return
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string
            session?: string
            data?: string
            code?: number
          }
          if (msg.type === 'ready') {
            clearTimeout(readyTimeout)
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'resize', cols: entry.cols, rows: entry.rows }))
              if (entry.initialCommand && !entry.initialCommandSent) {
                entry.initialCommandSent = true
                ws.send(JSON.stringify({ type: 'input', data: `${entry.initialCommand}\r` }))
              }
            }
            settle()
          } else if (msg.type === 'output' && typeof msg.data === 'string') {
            emitData(entry.id, msg.data)
          } else if (msg.type === 'exit') {
            clearTimeout(readyTimeout)
            entry.closed = true
            sessions.delete(entry.id)
            emitExit(entry.id, typeof msg.code === 'number' ? msg.code : 0, entry.incarnationId)
            ws.close()
            settle()
          }
        } catch {
          // ignore malformed frames
        }
      }

      ws.onerror = () => {
        clearTimeout(readyTimeout)
        settle()
      }

      ws.onclose = () => {
        clearTimeout(readyTimeout)
        if (entry.keepaliveTimer) {
          clearInterval(entry.keepaliveTimer)
          entry.keepaliveTimer = null
        }
        settle()
        if (entry.ws !== ws || entry.closed) return
        entry.reconnectTimer = setTimeout(() => {
          if (!entry.closed) {
            void openSocket(entry)
          }
        }, 1200)
      }
    })
  }

  async function spawnOrAttach(opts: {
    cols?: number
    rows?: number
    cell?: PtyCellSize
    cwd?: string
    worktreeId?: string
    tabId?: string
    placement?: unknown
    sessionId?: string
    replacesPtyId?: string
    attachOnlyView?: boolean
    command?: string
    initialCommand?: string
  }) {
    if (opts.replacesPtyId && sessions.has(opts.replacesPtyId)) {
      const old = sessions.get(opts.replacesPtyId)!
      old.closed = true
      if (old.reconnectTimer) clearTimeout(old.reconnectTimer)
      if (old.ws?.readyState === WebSocket.OPEN) {
        old.ws.send(JSON.stringify({ type: 'close' }))
      }
      old.ws?.close()
      sessions.delete(opts.replacesPtyId)
    }

    const project =
      projectForWorktreePathOrId(opts.worktreeId ?? opts.cwd) ?? getOrchHubSnapshot().activeProject
    const projectId = project?.id ?? getOrchHubSnapshot().activeProjectId
    const tabPreferredCwd = opts.tabId ? pendingTabCwds.get(opts.tabId) : undefined
    const cwd = opts.cwd || tabPreferredCwd || project?.workspace || '~'
    const cols = Math.max(20, opts.cols ?? 80)
    const rows = Math.max(5, opts.rows ?? 24)

    if (opts.sessionId && sessions.has(opts.sessionId)) {
      const existing = sessions.get(opts.sessionId)!
      existing.cols = cols
      existing.rows = rows
      if (existing.ws?.readyState === WebSocket.OPEN) {
        existing.ws.send(JSON.stringify({ type: 'resize', cols, rows }))
      }
      if (existing.unflushedReplay) {
        queueMicrotask(() => {
          flushPendingReplayForSession(existing)
        })
      }
      return {
        id: existing.id,
        incarnationId: existing.incarnationId,
        appliedCell: opts.cell,
        isReattach: true,
        effectiveShellOverride: '/bin/bash'
      }
    }

    if (opts.attachOnlyView && opts.sessionId && !sessions.has(opts.sessionId)) {
      return {
        id: opts.sessionId,
        sessionExpired: true
      }
    }

    const id = opts.sessionId || randomPtyId()
    const incarnationId = `${id}:${Date.now()}`
    const placementTabId =
      opts.placement &&
      typeof opts.placement === 'object' &&
      'tabId' in opts.placement &&
      typeof (opts.placement as { tabId?: unknown }).tabId === 'string'
        ? (opts.placement as { tabId: string }).tabId
        : undefined
    const resolvedTabId = opts.tabId ?? placementTabId
    const initialCommand =
      opts.initialCommand?.trim() ||
      opts.command?.trim() ||
      consumePendingOrchPtyInitialCommand({
        tabId: resolvedTabId,
        worktreeId: opts.worktreeId,
        cwd
      })
    const entry: ActivePtySocket = {
      id,
      projectId,
      cwd,
      cols,
      rows,
      incarnationId,
      ws: null,
      closed: false,
      reconnectTimer: null,
      keepaliveTimer: null,
      pendingWrites: [],
      ...(initialCommand ? { initialCommand } : {}),
      initialCommandSent: false,
      readyResolve: null,
      seq: 0,
      replayBuffer: '',
      unflushedReplay: ''
    }
    sessions.set(id, entry)
    await openSocket(entry)

    const listed: PtyListedSession = {
      id,
      cwd,
      title: 'bash',
      agentOwnership: 'absent'
    }
    for (const listener of spawnedListeners) {
      listener(listed)
    }

    return {
      id,
      incarnationId,
      appliedCell: opts.cell,
      isReattach: Boolean(opts.sessionId),
      effectiveShellOverride: '/bin/bash'
    }
  }

  function sendWrite(id: string, data: string): boolean {
    const entry = sessions.get(id)
    if (!entry || entry.closed) return false
    if (entry.ws?.readyState === WebSocket.OPEN) {
      entry.ws.send(JSON.stringify({ type: 'input', data }))
    } else {
      entry.pendingWrites.push(data)
    }
    return true
  }

  return {
    spawn: (opts) => spawnOrAttach(opts),
    attachPane: async (req) => {
      const paneSessionId = orchPanePtyId(req.tabId, req.leafId)
      let existing = sessions.get(paneSessionId)
      if (!existing || existing.closed) {
        const preferredCwd = pendingTabCwds.get(req.tabId)
        await spawnOrAttach({
          cols: req.cols,
          rows: req.rows,
          worktreeId: req.worktreeId,
          tabId: req.tabId,
          ...(preferredCwd ? { cwd: preferredCwd } : {}),
          sessionId: paneSessionId
        })
        existing = sessions.get(paneSessionId)
      } else {
        existing.cols = Math.max(20, req.cols)
        existing.rows = Math.max(5, req.rows)
        if (existing.ws?.readyState === WebSocket.OPEN) {
          existing.ws.send(JSON.stringify({ type: 'resize', cols: existing.cols, rows: existing.rows }))
        }
      }
      if (!existing) {
        return { state: 'unknown' as const }
      }
      // `attachPane` hands `replay` directly to the caller, so clear `unflushedReplay` to avoid double-delivery on `onData`.
      const initialReplay = existing.replayBuffer
      existing.unflushedReplay = ''
      return {
        state: 'attached' as const,
        terminal: {
          id: existing.id,
          incarnationId: existing.incarnationId,
          isReattach: true,
          replay: initialReplay,
          effectiveShellOverride: '/bin/bash'
        }
      }
    },
    write: (id, data) => {
      sendWrite(id, data)
    },
    writeAccepted: async (id, data) => sendWrite(id, data),
    resize: (id, cols, rows) => {
      const entry = sessions.get(id)
      if (!entry || entry.closed) return
      entry.cols = Math.max(20, cols)
      entry.rows = Math.max(5, rows)
      if (entry.ws?.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({ type: 'resize', cols: entry.cols, rows: entry.rows }))
      }
    },
    claimViewport: (id, cols, rows) => {
      const entry = sessions.get(id)
      if (!entry || entry.closed) return
      entry.cols = Math.max(20, cols)
      entry.rows = Math.max(5, rows)
      if (entry.ws?.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({ type: 'resize', cols: entry.cols, rows: entry.rows }))
      }
    },
    getTerminalAttention: () => Promise.resolve({}),
    reportGeometry: () => {},
    signal: (id, signal) => {
      if (signal === 'SIGINT') {
        sendWrite(id, '\x03')
      }
    },
    clearBuffer: () => {},
    resetInputModes: () => {},
    kill: async (id) => {
      const entry = sessions.get(id)
      if (!entry) return false as const
      entry.closed = true
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer)
      if (entry.ws?.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({ type: 'close' }))
      }
      entry.ws?.close()
      sessions.delete(id)
      emitExit(id, 0, entry.incarnationId)
    },
    sleepAdmitted: () => Promise.resolve({ admitted: true, terminalHandle: null }),
    killFenced: async (req) => {
      const entry = sessions.get(req.id)
      if (!entry) return { outcome: 'already_exited' as const }
      entry.closed = true
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer)
      if (entry.ws?.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({ type: 'close' }))
      }
      entry.ws?.close()
      sessions.delete(req.id)
      emitExit(req.id, 0, entry.incarnationId)
      return { outcome: 'ended' as const }
    },
    ackColdRestore: () => {},
    ackHiddenOutputRestoreApplied: () => {},
    ackData: () => {},
    onDeliveryResyncRequest: () => noopUnsubscribe,
    respondDeliveryResync: () => {},
    reportRendererDeliveryState: () =>
      Promise.resolve({ inFlightTotalChars: 0, inFlightPtyCount: 0, msSinceLastAck: null }),
    getPtyDataListenerCount: () => dataListeners.size,
    rendererDispatcherReady: () => {},
    setActiveRendererPty: () => {},
    setRendererPtyVisible: () => {},
    setHiddenRendererPty: () => {},
    setPtyDeliveryInterest: () => {},
    publishTerminalViewAttributes: () => {},
    hasChildProcesses: () => Promise.resolve(false),
    getForegroundProcess: () => Promise.resolve(null),
    inspectProcess: () => Promise.reject(new Error('terminal_liveness_unavailable')),
    cancelRunningWorkCheck: () => {},
    confirmForegroundProcess: () => Promise.resolve(null),
    isCodexOnSharedServer: () => Promise.resolve({ joined: false }),
    disableCodexSharedServerAutoStart: () => Promise.resolve(false),
    stopCodexSharedServer: () => Promise.resolve(false),
    openedBeforeClaudeAccounts: () => Promise.resolve(false),
    claudeDiffPanelMayAutoOpen: () => Promise.resolve(false),
    readNewerDaemonHeldScreen: () => Promise.resolve(null),
    reopenNewerDaemonTerminals: () => Promise.resolve({ reopened: false }),
    getCwd: async (id) => sessions.get(id)?.cwd ?? getOrchHubSnapshot().activeProject?.workspace ?? '~',
    getSize: async (id) => {
      const entry = sessions.get(id)
      return entry ? { cols: entry.cols, rows: entry.rows } : null
    },
    listSessions: async () =>
      Array.from(sessions.values()).map(
        (s): PtyListedSession => ({
          id: s.id,
          cwd: s.cwd,
          title: 'bash',
          agentOwnership: 'absent'
        })
      ),
    getAuthoritativeBufferSnapshotCapabilities: (ids) =>
      Promise.resolve(ids.map((id) => ({ id, authoritative: false }))),
    hasPty: async (id) => sessions.has(id),
    moveLeafToNewTab: () => Promise.resolve({ status: 'not_held' }),
    getMainBufferSnapshot: () => Promise.resolve(null),
    getPlaceholderImages: () => Promise.resolve([]),
    onSideEffect: () => noopUnsubscribe,
    getSideEffectSnapshot: () => Promise.resolve(null),
    getRendererDeliveryDebugSnapshot: () =>
      Promise.resolve({
        pendingPtyCount: 0,
        pendingChars: 0,
        maxPendingCharsByPty: 0,
        rendererInFlightPtyCount: 0,
        rendererInFlightChars: 0,
        maxRendererInFlightCharsByPty: 0,
        activeRendererPtyCount: sessions.size,
        flushScheduled: false,
        peakPendingChars: 0,
        peakMaxPendingCharsByPty: 0,
        peakRendererInFlightChars: 0,
        peakMaxRendererInFlightCharsByPty: 0,
        ackGatedFlushSkipCount: 0,
        hiddenDeliveryGatedPtyCount: 0,
        hiddenDeliveryGatedVisiblePtyCount: 0,
        hiddenDeliveryGatedActivePtyCount: 0,
        deliveryInterestPtyCount: 0,
        hiddenDeliveryDroppedChars: 0,
        hiddenDeliveryDroppedChunks: 0,
        pendingDroppedChars: 0,
        diagnostics: EMPTY_PTY_MAIN_DELIVERY_DIAGNOSTICS,
        rendererLifecycleResetCount: 0,
        lastLifecycleResetClearedChars: 0,
        rendererPtyDispatcherReady: true,
        rendererDispatcherReadyForcedCount: 0
      }),
    resetRendererDeliveryDebug: () => Promise.resolve(),
    onData: (cb) => {
      dataListeners.add(cb)
      for (const entry of sessions.values()) {
        if (entry.unflushedReplay) {
          flushPendingReplayForSession(entry)
        }
      }
      return () => dataListeners.delete(cb)
    },
    onReplay: (cb) => {
      replayListeners.add(cb)
      return () => replayListeners.delete(cb)
    },
    onModelRestoreNeeded: () => noopUnsubscribe,
    onHiddenOutputActivity: () => noopUnsubscribe,
    onExit: (cb) => {
      exitListeners.add(cb)
      return () => exitListeners.delete(cb)
    },
    onSpawned: (cb) => {
      spawnedListeners.add(cb)
      return () => spawnedListeners.delete(cb)
    },
    onSerializeBufferRequest: () => noopUnsubscribe,
    onClearBufferRequest: () => noopUnsubscribe,
    onResetInputModesRequest: () => noopUnsubscribe,
    sendSerializedBuffer: () => {},
    declarePendingPaneSerializer: () => Promise.resolve(0),
    settlePaneSerializer: () => Promise.resolve(),
    clearPendingPaneSerializer: () => Promise.resolve(),
    reportRendererSerializerReady: () => Promise.resolve(),
    management: {
      asyncIoHealth: () => Promise.resolve({ state: 'unsupported' as const }),
      listSessions: () => Promise.resolve({ sessions: [], degraded: false, olderHosts: [] }),
      killAll: () => Promise.resolve({ killedCount: 0, remainingCount: 0, killedSessionIds: [] }),
      killOne: () => Promise.resolve({ success: false }),
      killOlderHostSessions: () => Promise.resolve({ killedCount: 0, remainingCount: 0 }),
      restart: () => Promise.resolve({ success: false, reason: 'failed' }),
      macTccAttribution: () =>
        Promise.resolve({ health: 'unknown' as const, folderAccessMismatch: null }),
      resetFolderAccess: () => Promise.resolve({ outcome: 'unsupported' as const }),
      severedDaemon: () => Promise.resolve({ severed: null }),
      restartSeveredDaemon: () =>
        Promise.resolve({ status: 'refused' as const, reason: 'not-severed' as const })
    }
  }
}

let sharedOrchPtyApi: NonNullable<Partial<PreloadApi>['pty']> | null = null

export function getSharedOrchPtyApi(): NonNullable<Partial<PreloadApi>['pty']> {
  sharedOrchPtyApi ??= createOrchPtyApi()
  return sharedOrchPtyApi
}
