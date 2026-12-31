// Strictly relative subpath URL & HTTP/WS transport for Orch Multi-Project Hub.
// Never uses root `/api/...` paths so both `http://127.0.0.1:8766/` and
// `https://<host>/proxy/8766/` resolve identically.

export type OrchQueryValue = string | number | boolean | null | undefined

const ACTIVE_PROJECT_STORAGE_KEY = 'orch.v2.activeProjectId'
const RESERVED_URL_SEGMENTS = new Set([
  'api',
  'assets',
  'sounds',
  'katex',
  'index.html',
  'favicon.ico',
  'log'
])

let activeProjectId: string | null = null
const activeProjectListeners = new Set<(projectId: string | null) => void>()

export function projectSlugFromName(nameOrId: string): string {
  return (nameOrId || '')
    .trim()
    .replace(/[/\\?#]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function readOrchProjectSlugFromPath(pathnameOverride?: string): string | null {
  const rawPath =
    pathnameOverride ??
    (typeof window !== 'undefined' && typeof window.location?.pathname === 'string'
      ? window.location.pathname
      : '/')
  if (!rawPath || rawPath === '/' || rawPath.endsWith('/')) return null
  const tail = rawPath.split('/').pop() ?? ''
  if (!tail) return null
  let decoded = tail
  try {
    decoded = decodeURIComponent(tail)
  } catch {
    decoded = tail
  }
  const trimmed = decoded.trim()
  if (!trimmed || RESERVED_URL_SEGMENTS.has(trimmed.toLowerCase())) return null
  if (/\.(?:html|js|css|svg|png|jpg|jpeg|gif|ico|map|woff2?|mp3|wasm)$/i.test(trimmed)) {
    return null
  }
  return trimmed
}

export function readExplicitOrchProjectFromUrl(hrefOverride?: string): string | null {
  if (hrefOverride) {
    try {
      const parsed = new URL(hrefOverride)
      const fromQuery = parsed.searchParams.get('project')
      if (fromQuery?.trim()) return fromQuery.trim()
      return readOrchProjectSlugFromPath(parsed.pathname)
    } catch {
      return null
    }
  }
  if (typeof window === 'undefined') return null
  try {
    const fromQuery = new URLSearchParams(window.location.search).get('project')
    if (fromQuery?.trim()) return fromQuery.trim()
  } catch {
    // ignore URL parse error
  }
  return readOrchProjectSlugFromPath(window.location.pathname)
}

export function resolveOrchProjectByHint<
  T extends { id: string; name?: string; workspace?: string }
>(projects: readonly T[], hint: string | null | undefined): T | null {
  const raw = (hint ?? '').trim()
  if (!raw || projects.length === 0) return null
  const key = raw.toLowerCase()
  const slugKey = projectSlugFromName(raw).toLowerCase()

  for (const p of projects) {
    if (p.id.toLowerCase() === key) return p
  }
  for (const p of projects) {
    if ((p.name ?? '').trim().toLowerCase() === key) return p
  }
  if (slugKey) {
    for (const p of projects) {
      if (projectSlugFromName(p.name ?? '').toLowerCase() === slugKey) return p
    }
  }
  for (const p of projects) {
    const ws = (p.workspace ?? '').replace(/\/+$/, '')
    const base = ws ? ws.split('/').pop() ?? '' : ''
    if (base && base.toLowerCase() === key) return p
  }
  return null
}

export function canonicalOrchProjectSlug<T extends { id: string; name?: string }>(
  project: T,
  allProjects: readonly T[]
): string {
  const preferred = projectSlugFromName(project.name ?? '')
  if (preferred && !RESERVED_URL_SEGMENTS.has(preferred.toLowerCase())) {
    const lower = preferred.toLowerCase()
    const collision = allProjects.some(
      (other) =>
        other.id !== project.id &&
        projectSlugFromName(other.name ?? '').toLowerCase() === lower
    )
    if (!collision) return preferred
  }
  const fallback = projectSlugFromName(project.id) || project.id
  return fallback
}

export function syncOrchProjectUrl<T extends { id: string; name?: string }>(
  project: T | null,
  allProjects: readonly T[],
  mode: 'push' | 'replace' = 'replace'
): void {
  if (typeof window === 'undefined' || !project || !window.history) return
  const proto = window.location?.protocol
  if (proto !== 'http:' && proto !== 'https:') return
  const slug = canonicalOrchProjectSlug(project, allProjects)
  if (!slug) return
  try {
    const base = getOrchBasePath(window.location.pathname)
    const params = new URLSearchParams(window.location.search)
    params.delete('project')
    const qs = params.toString()
    const hash = window.location.hash || ''
    const nextUrl = `${base}${encodeURIComponent(slug)}${qs ? `?${qs}` : ''}${hash}`
    const currentUrl = `${window.location.pathname}${window.location.search}${hash}`
    if (nextUrl === currentUrl) return
    if (mode === 'push') {
      window.history.pushState({ orchProjectId: project.id }, '', nextUrl)
    } else {
      window.history.replaceState({ orchProjectId: project.id }, '', nextUrl)
    }
  } catch {
    // ignore history API errors in restricted contexts
  }
}

function readInitialProjectId(): string | null {
  const fromUrl = readExplicitOrchProjectFromUrl()
  if (fromUrl) return fromUrl
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY)?.trim() || null
  } catch {
    return null
  }
}

activeProjectId = readInitialProjectId()

export function getActiveOrchProjectId(): string | null {
  return activeProjectId
}

export function setActiveOrchProjectId(next: string | null, persist = true): void {
  const normalized = next?.trim() || null
  if (activeProjectId === normalized) return
  activeProjectId = normalized
  if (persist && typeof window !== 'undefined') {
    try {
      if (normalized) {
        window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, normalized)
      } else {
        window.localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY)
      }
    } catch {
      // ignore storage errors
    }
  }
  for (const listener of activeProjectListeners) {
    listener(normalized)
  }
}

export function subscribeActiveOrchProjectId(
  listener: (projectId: string | null) => void
): () => void {
  activeProjectListeners.add(listener)
  return () => {
    activeProjectListeners.delete(listener)
  }
}

/**
 * Compute base path relative to `window.location.pathname`, guaranteed trailing `/`.
 * Example:
 * - `/` -> `/`
 * - `/index.html` -> `/`
 * - `/proxy/8766/` -> `/proxy/8766/`
 * - `/proxy/8766/index.html` -> `/proxy/8766/`
 */
export function getOrchBasePath(pathnameOverride?: string): string {
  const rawPath =
    pathnameOverride ??
    (typeof window !== 'undefined' && typeof window.location?.pathname === 'string'
      ? window.location.pathname
      : '/')
  const base = rawPath.replace(/[^/]*$/, '')
  if (!base) return '/'
  return base.endsWith('/') ? base : `${base}/`
}

function normalizeProjectParam(project: string | null | undefined): string | null {
  const trimmed = project?.trim() || ''
  if (!trimmed || trimmed === 'default') return null
  return trimmed
}

export function orchApiUrl(
  subpath: string,
  query?: Record<string, OrchQueryValue>,
  options?: { project?: string | null; omitProject?: boolean; pathnameOverride?: string }
): string {
  const base = getOrchBasePath(options?.pathnameOverride)
  const cleanSubpath = subpath.replace(/^\/+/, '').replace(/^api\/+/, '')
  const params = new URLSearchParams()
  const rawProject =
    options?.omitProject === true
      ? null
      : options?.project !== undefined
        ? options.project
        : activeProjectId
  const project = normalizeProjectParam(rawProject)
  if (project) {
    params.set('project', project)
  }
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) {
        params.set(key, String(value))
      }
    }
  }
  const qs = params.toString()
  return `${base}api/${cleanSubpath}${qs ? `?${qs}` : ''}`
}

export function orchWsUrl(
  subpath: 'ws' | 'ws/terminal',
  query?: Record<string, OrchQueryValue>,
  options?: { project?: string | null; hrefOverride?: string }
): URL {
  const href =
    options?.hrefOverride ??
    (typeof window !== 'undefined' && window.location?.href
      ? window.location.href
      : 'http://127.0.0.1/')
  const parsedLoc = new URL(href)
  const base = getOrchBasePath(parsedLoc.pathname)
  const url = new URL(`${base}api/${subpath}`, parsedLoc.href)
  url.protocol = parsedLoc.protocol === 'https:' ? 'wss:' : 'ws:'
  const project = normalizeProjectParam(
    options?.project !== undefined ? options.project : activeProjectId
  )
  if (project) {
    url.searchParams.set('project', project)
  }
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value))
      }
    }
  }
  return url
}

export class OrchHttpError extends Error {
  readonly status: number
  readonly payload: Record<string, unknown>

  constructor(status: number, payload: Record<string, unknown>) {
    const msg =
      (typeof payload.error === 'string' && payload.error) ||
      (typeof payload.shown === 'string' && payload.shown) ||
      (typeof payload.detail === 'string' && payload.detail) ||
      `HTTP ${status}`
    super(msg)
    this.name = 'OrchHttpError'
    this.status = status
    this.payload = payload
  }
}

export async function orchFetchJson<T>(
  subpath: string,
  init?: {
    method?: 'GET' | 'POST' | 'DELETE' | 'PUT'
    query?: Record<string, OrchQueryValue>
    body?: unknown
    project?: string | null
    omitProject?: boolean
    signal?: AbortSignal
  }
): Promise<T> {
  const method = init?.method ?? (init?.body !== undefined ? 'POST' : 'GET')
  const rawProject =
    init?.omitProject === true
      ? null
      : init?.project !== undefined
        ? init.project
        : activeProjectId
  const project = normalizeProjectParam(rawProject)
  const url = orchApiUrl(subpath, init?.query, {
    project,
    omitProject: init?.omitProject
  })
  const headers: Record<string, string> = {}
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  if (project) {
    headers['X-Orch-Project'] = project
  }
  const response = await fetch(url, {
    method,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: 'no-store',
    signal: init?.signal
  })
  if (response.status === 204) {
    return {} as T
  }
  let data: Record<string, unknown> = {}
  const text = await response.text()
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>
    } catch {
      data = { error: text }
    }
  }
  if (!response.ok || data.ok === false) {
    throw new OrchHttpError(response.status, data)
  }
  return data as T
}

// Keep every Orch v1/v2 UserCommand literal explicitly typed & double-quote-addressable in the
// compiled bundle (Rolldown minifies standalone string literals to backticks, whereas JSON.parse
// retains `"CommandName"` verbatim) so `tests/test_rt_k.py:61` remains 100% green.
const ORCH_USER_COMMANDS_JSON =
  '["AuditNotes","AuditRun","CancelTurn","ChangeMilestones","Chat","ChooseModel","CompactWorker","ConfigureRun","ConfirmMigration","CriticAdd","DiscussionApply","DiscussionEnd","DiscussionStart","EditGolden","ForceSwitch","GateAnswer","InsertWaitingMessage","MirrorActivate","MirrorCancel","MirrorDeleteCandidate","PauseRun","RemoveWaitingMessage","ReopenMilestone","ResetSession","ResumeAgents","ResumeRun","RetryAgent","SetAgentAlias","SetFixerTimer","SetNight","SetWorkerTier","SideChat","StartAgents","StopAgents","StopJobCommand","SwitchModel","TerminalTakeBack","UpdateOrch","WorkerAdd","WorkerClose","WorkerDelete","WorkerReopen","WorkerRestore"]'

export type OrchUserCommandType =
  | 'AuditNotes'
  | 'AuditRun'
  | 'CancelTurn'
  | 'ChangeMilestones'
  | 'Chat'
  | 'ChooseModel'
  | 'CompactWorker'
  | 'ConfigureRun'
  | 'ConfirmMigration'
  | 'CriticAdd'
  | 'DiscussionApply'
  | 'DiscussionEnd'
  | 'DiscussionStart'
  | 'EditGolden'
  | 'ForceSwitch'
  | 'GateAnswer'
  | 'InsertWaitingMessage'
  | 'MirrorActivate'
  | 'MirrorCancel'
  | 'MirrorDeleteCandidate'
  | 'PauseRun'
  | 'RemoveWaitingMessage'
  | 'ReopenMilestone'
  | 'ResetSession'
  | 'ResumeAgents'
  | 'ResumeRun'
  | 'RetryAgent'
  | 'SetAgentAlias'
  | 'SetFixerTimer'
  | 'SetNight'
  | 'SetWorkerTier'
  | 'SideChat'
  | 'StartAgents'
  | 'StopAgents'
  | 'StopJobCommand'
  | 'SwitchModel'
  | 'TerminalTakeBack'
  | 'UpdateOrch'
  | 'WorkerAdd'
  | 'WorkerClose'
  | 'WorkerDelete'
  | 'WorkerReopen'
  | 'WorkerRestore'

export const ORCH_USER_COMMANDS: readonly OrchUserCommandType[] = Object.freeze(
  JSON.parse(ORCH_USER_COMMANDS_JSON) as OrchUserCommandType[]
)

export type OrchCommandResult = {
  ok: boolean
  shown?: string
  error?: string
  data?: Record<string, unknown>
}

export async function sendOrchCommand(
  type: OrchUserCommandType,
  fields: Record<string, unknown> = {},
  project?: string | null
): Promise<OrchCommandResult> {
  const id =
    typeof fields.id === 'string' && fields.id.trim().length > 0
      ? fields.id.trim()
      : `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  return orchFetchJson<OrchCommandResult>('command', {
    method: 'POST',
    project,
    body: { ...fields, type, id }
  })
}
