import type { PreloadApi } from '../../../../preload/api-types'
import type {
  DiscoveredSkill,
  SkillDiscoveryResult,
  SkillDiscoverySource
} from '../../../../shared/skills/discovery/skills'
import { noopUnsubscribe } from '../preload-api/web-storage'
import {
  getOrchHubSnapshot,
  projectForWorktreePathOrId,
  updateOrchProjectNamingModelLocal,
  type OrchProjectNamingModel
} from './orch-hub-store'
import { orchFetchJson, sendOrchCommand } from './orch-url'

export type OrchSkillSourceTag = 'user' | 'orch_builtin' | 'harness_builtin'

export type OrchSkillEntry = {
  name: string
  scope: 'project' | 'global' | 'orch_builtin' | 'native' | string
  source?: string
  source_tag?: OrchSkillSourceTag | string
  raw_source_tag?: string
  description?: string
  content?: string
  path?: string
  editable?: boolean
}

export function isOrchHarnessBuiltinSkill(
  skill: Pick<OrchSkillEntry, 'scope' | 'source_tag' | 'editable'>
): boolean {
  if (skill.source_tag === 'harness_builtin') return true
  if (skill.source_tag === 'user' || skill.source_tag === 'orch_builtin') return false
  if (skill.scope === 'orch_builtin') return false
  return skill.scope === 'native' || skill.editable === false
}

export type OrchCliAccountProfile = {
  id: string
  label: string
  email?: string
  auth_kind?: string
  active?: boolean
}

export type OrchProviderAccountInfo = {
  backend: string
  label: string
  installed: boolean
  binary_path: string
  version: string
  logged_in: boolean
  active_account_id: string
  accounts: OrchCliAccountProfile[]
}

export type OrchCustomChannel = {
  id: string
  label: string
  backend: string
  provider?: string
  base_url: string
  has_api_key: boolean
  api_key_masked: string
  models: string[]
}

export type OrchUsageCounter = { used_percent: number; window_minutes?: number; resets_at?: number | null }
export type OrchApiSpend = {
  day: string
  tokens: number
  cost_usd: number | null
  prices_known: boolean
  turns_today?: number
}
export type OrchAccountsResponse = {
  usage?: Record<string, {
    plan?: string
    tier?: string
    logged_in?: boolean
    updated_at?: number
    session?: OrchUsageCounter
    weekly?: OrchUsageCounter
    monthly?: OrchUsageCounter
    api_spend?: OrchApiSpend
  }>
  ok: boolean
  providers: OrchProviderAccountInfo[]
  channels: OrchCustomChannel[]
}

export type OrchModelEntry = {
  provider?: string
  harness_label?: string
  legacy?: boolean
  id: string
  label?: string
  backend: string
  model: string
  efforts?: string[]
  default_effort?: string
  tier?: string
  available?: boolean
  aliases?: string[]
  channel_id?: string
}

export type OrchModelsResponse = {
  models: OrchModelEntry[]
  backup_preview?: Record<string, string[]>
}

export async function fetchOrchSkills(
  projectId?: string,
  options?: { includeHarnessBuiltins?: boolean }
): Promise<OrchSkillEntry[]> {
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  try {
    const res = await orchFetchJson<{
      skills?: OrchSkillEntry[]
      global?: OrchSkillEntry[]
      project?: OrchSkillEntry[]
      native?: OrchSkillEntry[]
    }>('skills', {
      project: pid,
      ...(options?.includeHarnessBuiltins === false
        ? { query: { include_harness_builtin: 0 } }
        : {})
    })
    const items: OrchSkillEntry[] = Array.isArray(res.skills)
      ? res.skills
      : [
          ...(res.project ?? []).map((s) => ({
            ...s,
            scope: 'project',
            source_tag: s.source_tag ?? 'user',
            editable: true
          })),
          ...(res.global ?? []).map((s) => ({
            ...s,
            scope: 'global',
            source_tag: s.source_tag ?? 'user',
            editable: true
          })),
          ...(res.native ?? []).map((s) => ({
            ...s,
            scope: 'native',
            source_tag: s.source_tag ?? 'harness_builtin',
            editable: false
          }))
        ]
    return options?.includeHarnessBuiltins === false
      ? items.filter((s) => !isOrchHarnessBuiltinSkill(s))
      : items
  } catch {
    return []
  }
}

export type OrchSkillPathPreview = {
  name: string
  description: string
  content: string
  resolved_path: string
}

export function deriveOrchSkillSlugFromPath(sourcePath: string): string {
  const normalized = sourcePath.trim().replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  const last = segments[segments.length - 1] ?? ''
  const base =
    last.toLowerCase() === 'skill.md' && segments.length >= 2
      ? segments[segments.length - 2]!
      : last.replace(/\.(md|markdown|mdx)$/i, '')
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'custom-skill'
}

export function parseOrchSkillMarkdownPreview(
  rawContent: string,
  sourcePath: string
): OrchSkillPathPreview {
  const text = rawContent.replace(/^\uFEFF/, '')
  let name = ''
  let description = ''
  let body = text
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n+|$)/)
  if (match) {
    const fm = match[1] ?? ''
    body = text.slice(match[0].length)
    for (const line of fm.split(/\r?\n/)) {
      const kv = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)\s*$/)
      if (!kv) continue
      const key = kv[1]?.toLowerCase()
      const val = (kv[2] ?? '').replace(/^['"]|['"]$/g, '').trim()
      if (key === 'name' && val) name = val
      if (key === 'description' && val) description = val
    }
  }
  return {
    name: name || deriveOrchSkillSlugFromPath(sourcePath),
    description,
    content: body.trim().length > 0 ? body : text,
    resolved_path: sourcePath.trim()
  }
}

export async function previewOrchSkillFromPath(args: {
  sourcePath: string
  projectId?: string
}): Promise<OrchSkillPathPreview> {
  const trimmed = args.sourcePath.trim()
  const pid = args.projectId ?? getOrchHubSnapshot().activeProjectId
  let serverError: unknown = null
  try {
    const res = await orchFetchJson<{
      ok?: boolean
      preview?: Partial<OrchSkillPathPreview>
      error?: string
    }>('skills', {
      method: 'POST',
      project: pid,
      body: {
        action: 'preview_path',
        source_path: trimmed
      }
    })
    if (
      res?.preview &&
      (typeof res.preview.content === 'string' || typeof res.preview.name === 'string')
    ) {
      return {
        name: (res.preview.name ?? '').trim() || deriveOrchSkillSlugFromPath(trimmed),
        description: (res.preview.description ?? '').trim(),
        content: res.preview.content ?? '',
        resolved_path: (res.preview.resolved_path ?? '').trim() || trimmed
      }
    }
    if (res?.ok === false && res.error) {
      serverError = new Error(res.error)
    }
  } catch (err) {
    serverError = err
  }

  // Graceful client-side fallback via window.api.fs.readFile when preview_path isn't available or mocked.
  const readFile = typeof window !== 'undefined' ? window.api?.fs?.readFile : undefined
  if (typeof readFile === 'function') {
    const activeWorkspace = getOrchHubSnapshot().activeProject?.workspace?.replace(/\/+$/, '')
    const candidates = [trimmed]
    if (
      activeWorkspace &&
      !trimmed.startsWith('/') &&
      !trimmed.startsWith('~/') &&
      !/^[a-zA-Z]:[\\/]/.test(trimmed)
    ) {
      candidates.push(`${activeWorkspace}/${trimmed.replace(/^\.\/+/, '')}`)
    }
    for (const candidate of candidates) {
      try {
        const result = await readFile({ filePath: candidate })
        if (typeof result?.content === 'string') {
          return parseOrchSkillMarkdownPreview(result.content, trimmed)
        }
      } catch {
        // Try next candidate or fall through to serverError.
      }
    }
  }

  if (serverError) {
    throw serverError
  }
  throw new Error(`Could not preview Markdown file: ${trimmed}`)
}

export const MAX_ORCH_SKILL_ZIP_BYTES = 10 * 1024 * 1024

export type OrchSkillZipPreview = {
  name: string
  description: string
  content: string
  files: string[]
  file_count: number
  total_bytes: number
  filename: string
}

export async function previewOrchSkillFromZip(args: {
  zipBase64: string
  filename?: string
  projectId?: string
}): Promise<OrchSkillZipPreview> {
  const pid = args.projectId ?? getOrchHubSnapshot().activeProjectId
  const res = await orchFetchJson<{
    ok?: boolean
    preview?: Partial<OrchSkillZipPreview>
    error?: string
  }>('skills', {
    method: 'POST',
    project: pid,
    body: {
      action: 'preview_zip',
      zip_base64: args.zipBase64,
      filename: args.filename ?? ''
    }
  })
  if (res?.ok === false || !res?.preview) {
    throw new Error(res?.error || 'Could not inspect uploaded zip archive.')
  }
  const files = Array.isArray(res.preview.files)
    ? res.preview.files.filter((f): f is string => typeof f === 'string')
    : []
  return {
    name: (res.preview.name ?? '').trim() || 'custom-skill',
    description: (res.preview.description ?? '').trim(),
    content: res.preview.content ?? '',
    files,
    file_count: typeof res.preview.file_count === 'number' ? res.preview.file_count : files.length,
    total_bytes: typeof res.preview.total_bytes === 'number' ? res.preview.total_bytes : 0,
    filename: (res.preview.filename ?? args.filename ?? '').trim()
  }
}

export async function saveOrchManagedSkillFromZip(args: {
  zipBase64: string
  filename?: string
  scope: 'global' | 'project'
  name?: string
  description?: string
  content?: string
  projectId?: string
}): Promise<void> {
  const trimmedName = args.name?.trim()
  const trimmedDescription = args.description?.trim()
  await orchFetchJson('skills', {
    method: 'POST',
    project: args.projectId ?? getOrchHubSnapshot().activeProjectId,
    body: {
      action: 'import_zip',
      zip_base64: args.zipBase64,
      filename: args.filename ?? '',
      scope: args.scope,
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
      ...(args.content !== undefined ? { content: args.content } : {})
    }
  })
}

export async function saveOrchManagedSkill(args: {
  name?: string
  scope: 'global' | 'project'
  content?: string
  description?: string
  sourcePath?: string
  projectId?: string
}): Promise<void> {
  const trimmedSourcePath = args.sourcePath?.trim()
  const trimmedName = args.name?.trim()
  const trimmedDescription = args.description?.trim()
  await orchFetchJson('skills', {
    method: 'POST',
    project: args.projectId ?? getOrchHubSnapshot().activeProjectId,
    body: {
      scope: args.scope,
      ...(trimmedSourcePath ? { source_path: trimmedSourcePath } : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
      ...(args.content !== undefined ? { content: args.content } : {})
    }
  })
}

export async function deleteOrchManagedSkill(args: {
  name: string
  scope: 'global' | 'project'
  projectId?: string
}): Promise<void> {
  await orchFetchJson('skills', {
    method: 'DELETE',
    project: args.projectId ?? getOrchHubSnapshot().activeProjectId,
    query: { name: args.name, scope: args.scope },
    body: { name: args.name, scope: args.scope }
  })
}

const cachedAccountsByProject = new Map<string, OrchAccountsResponse>()

export function getCachedOrchAccounts(projectId?: string): OrchAccountsResponse | null {
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  if (!pid) return null
  return cachedAccountsByProject.get(pid) ?? null
}

export async function fetchOrchAccounts(projectId?: string): Promise<OrchAccountsResponse> {
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  try {
    const res = await orchFetchJson<OrchAccountsResponse>('hub/accounts', { project: pid })
    if (pid && res && res.ok !== false) {
      cachedAccountsByProject.set(pid, res)
    }
    return res
  } catch {
    return { ok: false, providers: [], channels: [] }
  }
}

export async function switchOrchCliAccount(
  backend: string,
  accountId: string,
  projectId?: string
): Promise<void> {
  await orchFetchJson('hub/accounts', {
    method: 'POST',
    project: projectId ?? getOrchHubSnapshot().activeProjectId,
    body: { action: 'switch_cli_account', backend, account_id: accountId }
  })
}

export async function upsertOrchCustomChannel(
  channel: {
    id?: string
    label: string
    backend: string
    provider?: string
    base_url?: string
    api_key?: string
    models?: string[]
  },
  projectId?: string
): Promise<void> {
  await orchFetchJson('hub/accounts', {
    method: 'POST',
    project: projectId ?? getOrchHubSnapshot().activeProjectId,
    body: { action: 'upsert_channel', ...channel }
  })
}

export async function deleteOrchCustomChannel(id: string, projectId?: string): Promise<void> {
  await orchFetchJson('hub/accounts', {
    method: 'POST',
    project: projectId ?? getOrchHubSnapshot().activeProjectId,
    body: { action: 'delete_channel', id }
  })
}

export type OrchNamingModelBackup = {
  backend: string
  model: string
  effort: string
}

export type OrchNamingModelConfig = {
  backend: string
  model: string
  effort: string
  provider?: string
  backups?: OrchNamingModelBackup[]
}

const DEFAULT_FALLBACK_NAMING_MODEL: OrchNamingModelConfig = {
  backend: 'qwen',
  model: 'qwen3.8-flash',
  effort: '',
  backups: []
}

function normalizeNamingBackups(
  rawBackups: unknown,
  primaryBackend: string,
  primaryModel: string
): OrchNamingModelBackup[] {
  if (!Array.isArray(rawBackups)) return []
  const seen = new Set<string>([`${primaryBackend.toLowerCase()}::${primaryModel}`])
  const out: OrchNamingModelBackup[] = []
  for (const item of rawBackups) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const b = String(rec.backend ?? rec.provider ?? '').trim().toLowerCase()
    const m = String(rec.model ?? '').trim()
    const e = String(rec.effort ?? '').trim()
    if (!b || b === 'none' || b === 'disabled' || !m) continue
    const key = `${b}::${m}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ backend: b, model: m, effort: e })
  }
  return out
}

export function normalizeOrchNamingModel(
  raw: OrchProjectNamingModel | OrchNamingModelConfig | null | undefined
): OrchNamingModelConfig {
  if (!raw) {
    return { backend: 'none', model: '', effort: '', backups: [] }
  }
  const rawBackend = (raw.backend ?? raw.provider ?? '').trim()
  const rawModel = (raw.model ?? '').trim()
  const rawEffort = (raw.effort ?? '').trim()
  if (!rawModel || rawBackend.toLowerCase() === 'none') {
    return { backend: 'none', model: '', effort: '', backups: [] }
  }
  const backend = rawBackend || 'qwen'
  return {
    backend,
    model: rawModel,
    effort: rawEffort,
    backups: normalizeNamingBackups(raw.backups, backend, rawModel),
    ...(raw.provider ? { provider: raw.provider } : {})
  }
}

const namingModelCache = new Map<string, OrchNamingModelConfig>()

export function getCachedOrchNamingModel(
  projectId?: string
): OrchNamingModelConfig | undefined {
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  if (!pid) return undefined
  return namingModelCache.get(pid)
}

export function setCachedOrchNamingModel(
  projectId: string | undefined,
  val: OrchProjectNamingModel | OrchNamingModelConfig | null
): OrchNamingModelConfig {
  const normalized = normalizeOrchNamingModel(val)
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  if (pid) {
    namingModelCache.set(pid, normalized)
  }
  return normalized
}

export async function fetchOrchNamingModelFast(
  projectId?: string,
  options?: { signal?: AbortSignal }
): Promise<OrchNamingModelConfig> {
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  const result = await orchFetchJson<{
    naming_model?: OrchProjectNamingModel | OrchNamingModelConfig | null
  }>('hub/accounts', {
    project: pid,
    query: { quotas: '0' },
    signal: options?.signal
  })
  const resolved =
    result.naming_model !== undefined
      ? normalizeOrchNamingModel(result.naming_model)
      : { ...DEFAULT_FALLBACK_NAMING_MODEL }
  if (pid) {
    namingModelCache.set(pid, resolved)
    updateOrchProjectNamingModelLocal(pid, resolved)
  }
  return resolved
}

export function clearOrchNamingModelCacheForTests(): void {
  namingModelCache.clear()
}

const ORCH_MODELS_CACHE_TTL_MS = 60_000
const cachedModelsByQuery = new Map<string, { ts: number; data: OrchModelsResponse }>()
let lastGlobalDiscoveredCatalog: { ts: number; data: OrchModelsResponse } | null = null
let bootModelsWarmed = false

function buildOrchModelsCacheKey(
  projectId: string | undefined,
  query?: { agent?: string; q?: string; includeDiscovered?: boolean }
): string {
  return [
    projectId ?? '',
    query?.agent ?? '',
    query?.includeDiscovered ? '1' : '0',
    query?.q ?? ''
  ].join('::')
}

export function clearOrchModelsCache(): void {
  cachedModelsByQuery.clear()
  cachedAccountsByProject.clear()
  lastGlobalDiscoveredCatalog = null
}

export function clearOrchModelsCacheForTests(): void {
  clearOrchModelsCache()
  namingModelCache.clear()
  bootModelsWarmed = false
}

export function warmOrchModelsCatalogOnce(projectId?: string): void {
  if (bootModelsWarmed) return
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  if (!pid) return
  bootModelsWarmed = true
  void fetchOrchModels(pid, { includeDiscovered: true }).catch(() => {})
}

export type OrchCliUpdateActionResult = {
  ok: boolean
  output?: string
  error?: string
  command?: string
  latestVersion?: string
  updates?: unknown[]
  current?: unknown[]
}

export async function runOrchCliAction(
  action: 'check' | 'run' | 'install',
  agent?: string
): Promise<OrchCliUpdateActionResult> {
  try {
    const res = await orchFetchJson<OrchCliUpdateActionResult>('hub/cli-updates', {
      method: 'POST',
      body: {
        action,
        ...(agent ? { agent } : {}),
        ...(action === 'check' ? { refresh: true } : {})
      }
    })
    if (action === 'run' || action === 'install') {
      clearOrchModelsCache()
    }
    return {
      ok: res?.ok !== false,
      ...(typeof res?.output === 'string' ? { output: res.output } : {}),
      ...(typeof res?.error === 'string' ? { error: res.error } : {}),
      ...(typeof res?.command === 'string' ? { command: res.command } : {}),
      ...(typeof res?.latestVersion === 'string' ? { latestVersion: res.latestVersion } : {}),
      ...(Array.isArray(res?.updates) ? { updates: res.updates } : {}),
      ...(Array.isArray(res?.current) ? { current: res.current } : {})
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export function setCachedOrchModels(
  projectId: string | undefined,
  query: { agent?: string; q?: string; includeDiscovered?: boolean } | undefined,
  data: OrchModelsResponse
): void {
  if (!projectId || !Array.isArray(data.models)) return
  const now = Date.now()
  cachedModelsByQuery.set(buildOrchModelsCacheKey(projectId, query), {
    ts: now,
    data
  })
  if ((query?.includeDiscovered ?? false) && !query?.q && data.models.length > 0) {
    lastGlobalDiscoveredCatalog = { ts: now, data }
  }
}

export function getCachedOrchModels(
  projectId: string | undefined,
  query?: { agent?: string; q?: string; includeDiscovered?: boolean }
): { data: OrchModelsResponse; fresh: boolean; exact: boolean } | null {
  if (!projectId) return null
  const now = Date.now()
  const exactKey = buildOrchModelsCacheKey(projectId, query)
  const exact = cachedModelsByQuery.get(exactKey)
  if (exact) {
    return {
      data: exact.data,
      fresh: now - exact.ts < ORCH_MODELS_CACHE_TTL_MS,
      exact: true
    }
  }
  // When `includeDiscovered: true` (or agent-specific query) is cold/in-flight, fall back
  // immediately to any cached base project model list (`stale-while-revalidate`).
  const baseKey = buildOrchModelsCacheKey(projectId, { includeDiscovered: false })
  const base = cachedModelsByQuery.get(baseKey)
  if (base && base.data.models.length > 0) {
    return { data: base.data, fresh: false, exact: false }
  }
  const prefix = `${projectId}::`
  for (const [key, entry] of cachedModelsByQuery.entries()) {
    if (key.startsWith(prefix) && entry.data.models.length > 0) {
      return { data: entry.data, fresh: false, exact: false }
    }
  }
  // Discovered CLI models (`include_discovered=1`) are host-wide: return any already-warmed
  // discovered catalog entry immediately on project switch while background revalidation runs.
  if (query?.includeDiscovered !== false && !query?.q) {
    if (lastGlobalDiscoveredCatalog && lastGlobalDiscoveredCatalog.data.models.length > 0) {
      return {
        data: { models: lastGlobalDiscoveredCatalog.data.models },
        fresh: false,
        exact: false
      }
    }
    for (const [key, entry] of cachedModelsByQuery.entries()) {
      const parts = key.split('::')
      if (parts[2] === '1' && !parts[3] && entry.data.models.length > 0) {
        return {
          data: { models: entry.data.models },
          fresh: false,
          exact: false
        }
      }
    }
  }
  return null
}

export async function fetchOrchModels(
  projectId?: string,
  query?: { agent?: string; q?: string; includeDiscovered?: boolean }
): Promise<OrchModelsResponse> {
  const pid = projectId ?? getOrchHubSnapshot().activeProjectId
  const includeDiscovered = query?.includeDiscovered ?? true
  const effectiveQuery = { ...query, includeDiscovered }
  try {
    const res = await orchFetchJson<OrchModelsResponse>('models', {
      project: pid,
      query: {
        ...(query?.agent ? { agent: query.agent } : {}),
        ...(query?.q ? { q: query.q } : {}),
        include_discovered: includeDiscovered ? 1 : 0
      }
    })
    const normalized: OrchModelsResponse = {
      models: Array.isArray(res.models) ? res.models : [],
      backup_preview: res.backup_preview
    }
    setCachedOrchModels(pid, effectiveQuery, normalized)
    return normalized
  } catch {
    return getCachedOrchModels(pid, effectiveQuery)?.data ?? { models: [] }
  }
}

export async function switchOrchAgentModelAndBackup(args: {
  agentId: string
  model: string
  effort?: string
  backup?: string[]
  projectId?: string
}): Promise<void> {
  await sendOrchCommand(
    'SwitchModel',
    {
      agent: args.agentId,
      model: args.model,
      ...(args.effort !== undefined ? { effort: args.effort } : {}),
      ...(args.backup !== undefined ? { backups: args.backup } : {})
    },
    args.projectId ?? getOrchHubSnapshot().activeProjectId
  )
}

export function createOrchSkillsPreloadApi(): NonNullable<Partial<PreloadApi>['skills']> {
  return {
    discover: async (target) => {
      const project =
        projectForWorktreePathOrId(target?.worktreeId ?? target?.cwd) ??
        getOrchHubSnapshot().activeProject
      const rawSkills = await fetchOrchSkills(project?.id)
      const workspacePath = project?.workspace ?? '/workspace'

      const projectRoot = `${workspacePath}/.orch/skills`
      const globalRoot = '~/.orch/skills'
      const nativeRoot = '~/.orch/native-skills'

      const baseSourceSpecs: Array<{
        id: string
        label: string
        path: string
        sourceKind: 'repo' | 'home' | 'bundled'
      }> = [
        {
          id: 'orch-project',
          label: 'Project Skills (.orch/skills)',
          path: projectRoot,
          sourceKind: 'repo'
        },
        {
          id: 'orch-global',
          label: 'Global Skills (~/.orch/skills)',
          path: globalRoot,
          sourceKind: 'home'
        },
        {
          id: 'orch-native',
          label: 'Built-in Skills',
          path: nativeRoot,
          sourceKind: 'bundled'
        }
      ]

      const owners: Array<SkillDiscoverySource['owner']> = [
        null,
        'claude',
        'codex',
        'antigravity',
        'opencode',
        'qwen-code'
      ]
      const sources: SkillDiscoverySource[] = baseSourceSpecs.flatMap((spec) =>
        owners.map((owner) => ({
          id: owner ? `${spec.id}:${owner}` : spec.id,
          label: spec.label,
          path: spec.path,
          sourceKind: spec.sourceKind,
          providers: ['claude', 'codex', 'agent-skills'],
          owner,
          exists: true
        }))
      )

      const seenNames = new Set<string>()
      const dedupedRaw = rawSkills.filter((s) => {
        const key = `${s.scope}:${s.name}`
        if (seenNames.has(key)) return false
        seenNames.add(key)
        return true
      })

      const normalizedWorkspace = workspacePath.replace(/\/+$/, '')
      const skills: DiscoveredSkill[] = dedupedRaw.map((s) => {
        const isHarnessBuiltin = isOrchHarnessBuiltinSkill(s)
        const isOrchBuiltin =
          !isHarnessBuiltin && (s.source_tag === 'orch_builtin' || s.scope === 'orch_builtin')
        const normalizedPath = s.path ? s.path.replace(/\\/g, '/') : ''
        const pathUnderWorkspace = Boolean(
          normalizedPath &&
            normalizedWorkspace &&
            (normalizedPath === normalizedWorkspace ||
              normalizedPath.startsWith(`${normalizedWorkspace}/`))
        )
        const isProj =
          !isHarnessBuiltin &&
          !isOrchBuiltin &&
          (s.scope === 'project' || (s.source_tag === 'user' && pathUnderWorkspace))
        const isGlobal = !isHarnessBuiltin && !isOrchBuiltin && !isProj
        const rootPath =
          isHarnessBuiltin || isOrchBuiltin
            ? nativeRoot
            : isProj
              ? projectRoot
              : globalRoot
        const directoryPath = s.path
          ? s.path.replace(/\/SKILL\.md$/i, '')
          : `${rootPath}/${s.name}`
        const skillFilePath = s.path || `${directoryPath}/SKILL.md`
        return {
          id: isHarnessBuiltin
            ? `native:${s.name}`
            : isOrchBuiltin
              ? `orch_builtin:${s.name}`
              : `${s.scope}:${s.name}`,
          name: s.name,
          description: s.description ?? null,
          providers: ['claude', 'codex', 'agent-skills'],
          sourceKind: isHarnessBuiltin || isOrchBuiltin ? 'bundled' : isProj ? 'repo' : 'home',
          sourceLabel: isHarnessBuiltin
            ? s.source || 'Harness Built-in'
            : isOrchBuiltin
              ? s.source || 'Orch (Built-in)'
              : isProj
                ? 'Project (.orch/skills)'
                : isGlobal
                  ? 'Global (~/.orch/skills)'
                  : s.source || 'Orch Skill',
          rootPath,
          rootPaths: [rootPath],
          directoryPath,
          skillFilePath,
          installed: true,
          updatedAt: Date.now()
        }
      })

      return {
        skills,
        sources,
        scannedAt: Date.now()
      } satisfies SkillDiscoveryResult
    },
    bundledPlan: async (req) =>
      ({
        scope: (req as { scope?: string } | undefined)?.scope === 'project' ? 'project' : 'global',
        homeDirectory: '/root',
        planDigest: 'orch-clean',
        skills: []
      }) as never,
    bundledExecute: async () => ({ skills: [] }) as never,
    bundledAutoUpdate: async () => ({ skills: [] }) as never,
    prepareShare: async () => {
      throw new Error('Cloud skill sharing is disabled in local Orch mode')
    },
    publishShare: async () => ({ ok: false, error: 'disabled' }) as never,
    cancelShare: async () => {},
    releaseShare: async () => {},
    resolveShare: async () => ({ ok: false, error: 'disabled' }) as never,
    installShare: async () => ({ ok: false, error: 'disabled' }) as never,
    installBundleShare: async () => ({ ok: false, error: 'disabled' }) as never,
    installBundlePackageVersion: async () => ({ ok: false, error: 'disabled' }) as never,
    installPackageVersion: async () => ({ ok: false, error: 'disabled' }) as never,
    cancelInstall: async () => ({ cancelled: true }),
    previewInstall: async () => ({ ok: false, error: 'disabled' }) as never,
    previewBundleInstall: async () => ({ ok: false, error: 'disabled' }) as never,
    removeInstall: async () => ({ ok: false, error: 'disabled' }) as never,
    deleteSupported: async () => true,
    previewDelete: async (req) =>
      ({
        ok: true,
        canDelete: true,
        targets: [{ path: (req as { directoryPath?: string }).directoryPath ?? '' }]
      }) as never,
    delete: async (req) => {
      const rawDir = (req as { directoryPath?: string; skillId?: string }).directoryPath ?? ''
      const name = rawDir.split('/').filter(Boolean).pop() ?? ''
      const scope = rawDir.includes('/.orch/skills') && !rawDir.startsWith('~') ? 'project' : 'global'
      if (name) {
        await deleteOrchManagedSkill({ name, scope })
      }
      return { ok: true } as never
    },
    listManagedInstalls: async () => ({ ok: true, installs: [] }) as never,
    getPackage: async () => ({ ok: false, error: 'disabled' }) as never,
    listOwnedShares: async () => ({ ok: true, data: [] }) as never,
    revokeShare: async () => ({ ok: true, data: undefined }) as never,
    deletePackage: async () => ({ ok: true, data: undefined }) as never,
    listWslDistros: async () => [],
    onInstallProgress: () => noopUnsubscribe,
    onShareProgress: () => noopUnsubscribe
  }
}
