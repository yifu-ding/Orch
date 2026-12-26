import { createLiveTextViewerReport } from './structured-agent-session-live-text-viewer.ts'
import { createRegistry } from './structured-agent-session-read-owner-registry.ts'
import { empty, reduceStructuredAgentSession as reduce, BROWSE_LIMIT,
  type Cursor, type State } from './structured-agent-session-reducer.ts'

export type Status = {agent: string; status?: string; active_tool?: string; job_id?: string;
  elapsed?: number; unread?: number; pending_question?: boolean; summary?: {phrase: string}}
type Fence = {agent: string; clientId: string; subscriptionId: number}
type WireEvent = {agent: string; kind: string; cursor: Cursor; turn?: string; text?: string; output_head?: string}
export type Frame = {kind: 'snapshot'|'batch'|'reset'|'before'; fence: Fence; events: WireEvent[];
  cursor: Cursor; working?: boolean; hasOlder?: boolean}
type Storage = {restore(key: string): Promise<State|undefined>; persist(key: string, state: State): Promise<void>}
export async function boot(read: Promise<State|undefined>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const state = await Promise.race([read, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 150)
    })])
    return state && { ...state, working: false }
  } catch { return undefined }
  finally { clearTimeout(timer) }
}

export function createSession(run: string, storage: Storage, send: (data: object) => void,
  paint: (state: State) => void, mobile: () => boolean) {
  const registry = createRegistry()
  const clientId = createLiveTextViewerReport(undefined).id
  let subscriptionId = 0
  let active: ReturnType<typeof registry.acquire> | undefined
  let agent = ''
  let key = ''
  let visible = true
  let ready = false
  let pending: Cursor | undefined
  let changed = () => {}
  const fence = (): Fence => ({ clientId, subscriptionId, agent })
  function liveTextShown(viewerId: string, shown: boolean, seq: number) {
    send({ type: 'liveTextShown', fence: fence(), viewerId, shown, seq })
  }
  const report = createLiveTextViewerReport({
    shown: () => visible && !!active,
    supported: true,
    subscribeShown: fn => { changed = fn; return () => { changed = () => {} } },
    setShown: async (...args) => liveTextShown(...args)
  })
  function subscribe() {
    if (!active || !ready || !visible) return
    subscriptionId++
    pending = undefined
    const viewer = { viewerId: report.id, ...report.opening(true) }
    send({ type: 'subscribe', agent, fence: fence(), cursor: active.state.cursor,
      viewer, limit: 75, mobile: mobile() })
    report.registered()
  }
  function flush() {
    if (active?.state.cursor) void storage.persist(key, active.state).catch(() => {})
  }
  async function select(next: string) {
    if (active) {
      flush()
      active = undefined
      changed()
      send({ type: 'unsubscribe', fence: fence() })
      registry.release(key)
    }
    const generation = ++subscriptionId
    ready = false
    agent = next
    if (!next) { paint(empty()); return }
    key = JSON.stringify([run, next])
    active = registry.acquire(key)
    paint(active.state)
    if (!active.state.cursor) {
      const cached = await boot(storage.restore(key))
      if (generation !== subscriptionId) return
      if (cached) paint(active.state = cached)
    }
    ready = true
    subscribe()
  }
  function receive(frame: Frame) {
    const f = frame.fence
    if (!active || !ready || !visible || !f || f.clientId !== clientId ||
        f.subscriptionId !== subscriptionId || f.agent !== agent || !frame.cursor ||
        !Array.isArray(frame.events) || frame.events.some(e =>
          (e.agent && e.agent !== agent) || e.cursor?.epoch !== frame.cursor.epoch)) return
    const items = frame.events.map(e => ({ ...e, seq: e.cursor.seq, type: e.kind, turn_id: e.turn }))
    const page = { items, cursor: frame.cursor, working: frame.working,
      hasOlder: frame.hasOlder ?? (items.length > 0 && items[0].seq > 1) }
    const state = active.state
    if (frame.kind === 'before') {
      if (!pending) return
      active.state = reduce(state, {type: 'older-page', requestedCursor: pending, page})
      pending = undefined
    } else {
      if (!['snapshot','batch','reset'].includes(frame.kind)) return
      if (frame.kind !== 'batch') pending = undefined
      active.state = reduce(state, { type: frame.kind, page })
      if (frame.kind === 'batch' && active.state !== state &&
          items.some(i => i.type === 'turn_end' && i.seq > (state.cursor?.seq ?? -1))) flush()
    }
    if (active.state !== state) paint(active.state)
  }
  return {
    select, receive, subscribe, flush, clientId,
    trackSend: () => registry.trackSend(key),
    visible(shown: boolean) {
      if (shown === visible) return
      visible = shown
      if (!shown) { flush(); changed() }
      else subscribe()
    },
    scroll(top: number, atEnd: boolean, selected: boolean) {
      if (!active) return
      const state = active.state
      if (atEnd && selected) {
        if (!state.browsing) paint(active.state = reduce(state, {type: 'browse'}))
        return
      }
      if (atEnd) {
        if (state.browsing) paint(active.state = reduce(state, { type: 'trim-history' }))
        return
      }
      active.state = { ...state, browsing: true, scrollTop: top }
      if (!state.browsing) paint(active.state)
      if (top < 64 && state.hasOlder && state.cursor && state.items.length &&
          state.items.length < BROWSE_LIMIT && !pending) {
        pending = { epoch: state.cursor.epoch, seq: state.items[0].seq }
        send({type: 'before', agent, fence: fence(), before: pending, limit: 200})
      }
    },
    dispose() { void select(''); report.dispose() }
  }
}

export function connect(run: string, storage: Storage, paint: (state: State) => void,
  status: (event: Status) => void, online: (up: boolean) => void, refresh?: () => void) {
  let socket: WebSocket | undefined
  let timer: ReturnType<typeof setTimeout>
  let delay = 500
  const session = createSession(run, storage, data => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data))
  }, paint, () => matchMedia('(max-width: 768px)').matches)
  function open() {
    clearTimeout(timer)
    socket?.close()
    const base = location.pathname.replace(/[^/]*$/, '')
    const url = new URL((base.endsWith('/') ? base : base + '/') + 'api/ws', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = socket = new WebSocket(url)
    ws.onopen = () => {
      if (ws !== socket) return
      online(true)
      refresh?.()
      delay = 500
      ws.send(JSON.stringify({type: 'hello', clientId: session.clientId}))
      session.subscribe()
    }
    ws.onmessage = e => {
      if (ws !== socket || typeof e.data !== 'string' || e.data.length > 4 * 1024 ** 2) return
      const data = JSON.parse(e.data)
      if (data.kind === 'status' || data.type === 'status') status(data.event ?? data)
      else if (data.kind === "state") refresh?.()
      else session.receive(data)
    }
    ws.onclose = () => {
      if (ws !== socket) return
      online(false)
      timer = setTimeout(open, delay)
      delay = Math.min(15000, delay * 2)
    }
  }
  function visibility() {
    if (!document.hidden) open()
    session.visible(!document.hidden)
  }
  const hide = () => session.visible(false)
  const show = (e: PageTransitionEvent) => { if (e.persisted) visibility() }
  session.visible(!document.hidden)
  open()
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', show)
  window.addEventListener('online', open)
  return { ...session, dispose() {
    session.dispose()
    clearTimeout(timer)
    const old = socket
    socket = undefined
    old?.close()
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('pagehide', hide)
    window.removeEventListener('pageshow', show)
    window.removeEventListener('online', open)
  } }
}
