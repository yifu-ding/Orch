import type { PreloadApi } from '../../../preload/api-types'
import type { MemorySnapshot } from '../../../shared/diagnostics/process-stats-types'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { getDefaultSettings } from '../../../shared/orca-profiles/constants'
import {
  completePluginAppThemeTokens,
  type PluginThemeRegistration
} from '../../../shared/plugins/artifacts/plugin-theme-artifact'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import type { PtyListedSession } from '../../../shared/terminal/pty/lifecycle/pty-listed-session'
import { MAIN_WINDOW_KEY } from '../../../shared/window-ownership/window-claims'
import { createWebAgentStatusApi } from './preload-api/agents/web-agent-status-api'
import { createWebAiVaultApi } from './preload-api/agents/web-ai-vault-api'
import { createWebNativeChatApi } from './preload-api/agents/web-native-chat-api'
import { createWebSpeechApi } from './preload-api/agents/web-speech-api'
import { createWebE2EApi } from './preload-api/app/web-e2e-api'
import { createNotificationsApi } from './preload-api/app/web-notifications-api'
import { createWebOnboardingApi } from './preload-api/app/web-onboarding-api'
import { createUpdaterApi } from './preload-api/app/web-updater-api'
import { createBrowserApi, createEmulatorApi } from './preload-api/browser/web-browser-api'
import { createWebLinkPreviewApi } from './preload-api/browser/web-link-preview-api'
import { createShellApi } from './preload-api/browser/web-shell-api'
import { createWebDiagnosticsApi } from './preload-api/diagnostics/web-diagnostics-api'
import { createWebGithubCacheApi } from './preload-api/github/web-github-cache-api'
import { createCliApi } from './preload-api/host-capabilities/web-cli-api'
import {
  createComputerUsePermissionsApi,
  createDeveloperPermissionsApi
} from './preload-api/host-capabilities/web-host-capability-api'
import { createMacosTccPromptsApi } from './preload-api/host-capabilities/web-macos-tcc-api'
import { createWebMobileApi } from './preload-api/host-capabilities/web-mobile-api'
import { createWebPlatformApi } from './preload-api/host-capabilities/web-platform-api'
import { createWebPluginsApi } from './preload-api/host-capabilities/web-plugins-api'
import { createWebWorkspacePortsApi } from './preload-api/host-capabilities/web-workspace-ports-api'
import { createWebKeybindingsApi } from './preload-api/keybindings/web-keybindings-api'
import { createWebUiApi } from './preload-api/preferences/web-ui-api'
import { withFallback } from './preload-api/web-fallback-api'
import { createHooksApi } from './preload-api/web-review-api'
import {
  noopUnsubscribe,
  readJson,
  SETTINGS_STORAGE_KEY,
  writeJson
} from './preload-api/web-storage'
import { createWorkspaceCleanupApi } from './preload-api/workspaces/web-workspace-cleanup-api'
import { createWebWorkspaceSessionApi } from './preload-api/workspaces/web-workspace-session-api'
import { createWebWorkspaceSpaceApi } from './preload-api/workspaces/web-workspace-space-api'
import { createOrchArtifactsPreloadApi } from './orch-bridge/orch-artifacts-api'
import { createOrchRuntimeApi } from './orch-bridge/orch-chat-runtime'
import { createOrchFileApi, createOrchGitApi } from './orch-bridge/orch-fs-git-api'
import {
  addOrchHubProject,
  getOrchHubSnapshot,
  onOrchReposChanged,
  onOrchWorktreesChanged,
  refreshOrchHubWorkspaces,
  removeOrchHubProject,
  toOrcaRepo,
  toOrcaWorktree
} from './orch-bridge/orch-hub-store'
import { getSharedOrchPtyApi } from './orch-bridge/orch-pty-api'
import { createOrchRateLimitsApi } from './orch-bridge/orch-rate-limits-api'
import { mapOrchBackendToOrcaAgent } from './orch-bridge/orch-roster'
import {
  createOrchSkillsPreloadApi,
  fetchOrchAccounts,
  switchOrchCliAccount
} from './orch-bridge/orch-skills-accounts-api'
import { ORCH_USER_COMMANDS, orchFetchJson } from './orch-bridge/orch-url'

const ZOOM_STORAGE_KEY = 'orch.orca.zoomLevel'
const ARTIFACTS_BUTTON_MIGRATED_KEY = 'orch.orca.artifactsButtonMigrated.v2'
const RESOURCE_USAGE_STATUS_BAR_MIGRATED_KEY = 'orch.orca.resourceUsageStatusBarMigrated.v1'
const STATUS_BAR_PROVIDERS_MIGRATED_KEY = 'orch.orca.statusBarProvidersMigrated.v2'
const REVIEW_COMMENTS_STORAGE_PREFIX = 'orch.reviewComments.v1.'
const reviewCommentsCache = new Map<string, unknown[]>()

function resolveProjectIdFromWorktreeId(worktreeId: string): string {
  const snap = getOrchHubSnapshot()
  const raw = (worktreeId || '').trim()
  const prefix = raw.includes('::') ? raw.split('::')[0] || raw : raw
  const suffix = raw.includes('::') ? raw.split('::').pop() || raw : raw
  const found =
    snap.projects.find(
      (p) =>
        p.id === raw ||
        p.id === prefix ||
        p.id === suffix ||
        p.workspace === raw ||
        p.workspace === suffix
    ) ?? snap.activeProject
  return found?.id || prefix || 'default'
}

function readReviewCommentsFromStorage(storageKey: string): unknown[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function loadOrchReviewComments(projectId: string): Promise<unknown[]> {
  if (reviewCommentsCache.has(projectId)) {
    return reviewCommentsCache.get(projectId) ?? []
  }
  const storageKey = `${REVIEW_COMMENTS_STORAGE_PREFIX}${projectId}`
  const localList = readReviewCommentsFromStorage(storageKey)
  try {
    const res = await orchFetchJson<{ ok?: boolean; diffComments?: unknown[] }>(
      'review-comments',
      { project: projectId }
    )
    if (Array.isArray(res?.diffComments)) {
      // If browser localStorage holds unsynced comments from before a controller restart, preserve them.
      if (res.diffComments.length === 0 && localList.length > 0) {
        reviewCommentsCache.set(projectId, localList)
        return localList
      }
      reviewCommentsCache.set(projectId, res.diffComments)
      writeJson(storageKey, res.diffComments)
      return res.diffComments
    }
  } catch {
    // Older project process before restart: fall back to browser localStorage seamlessly
  }
  reviewCommentsCache.set(projectId, localList)
  return localList
}

async function persistOrchReviewComments(
  projectId: string,
  updates: Record<string, unknown>
): Promise<unknown[]> {
  const storageKey = `${REVIEW_COMMENTS_STORAGE_PREFIX}${projectId}`
  const current = await loadOrchReviewComments(projectId)
  let nextComments: unknown[] = current
  if (Array.isArray(updates.diffComments)) {
    nextComments = updates.diffComments
  } else if (Array.isArray(updates.deliveredDiffCommentSnapshots)) {
    const deliveredIds = new Set(
      updates.deliveredDiffCommentSnapshots
        .map((item) =>
          item && typeof item === 'object' && 'id' in item ? String((item as { id?: unknown }).id ?? '') : ''
        )
        .filter(Boolean)
    )
    nextComments = current.filter((item) => {
      const id =
        item && typeof item === 'object' && 'id' in item ? String((item as { id?: unknown }).id ?? '') : ''
      return !id || !deliveredIds.has(id)
    })
  }
  reviewCommentsCache.set(projectId, nextComments)
  writeJson(storageKey, nextComments)
  try {
    const res = await orchFetchJson<{ ok?: boolean; diffComments?: unknown[] }>(
      'review-comments',
      {
        project: projectId,
        method: 'POST',
        body: updates
      }
    )
    if (Array.isArray(res?.diffComments)) {
      reviewCommentsCache.set(projectId, res.diffComments)
      writeJson(storageKey, res.diffComments)
      return res.diffComments
    }
  } catch {
    // Keep localStorage persistence when a proxied project hasn't restarted yet
  }
  return nextComments
}
const DEFAULT_ORCH_STATUS_BAR_PROVIDERS = [
  'claude',
  'codex',
  'antigravity',
  'opencode-go'
] as const

function buildDefaultOrchSettings(): GlobalSettings {
  const base = getDefaultSettings('/root')
  return {
    ...base,
    agentDefaultSurface: 'chat',
    nativeChatProviders: {
      ...base.nativeChatProviders,
      claude: true,
      codex: true,
      opencode: true,
      antigravity: true,
      'qwen-code': true,
      qoder: true
    },
    skillsPageAvailable: true,
    showSkillsButton: true,
    showAutomationsButton: false,
    showMobileButton: false,
    showArtifactsButton: true,
    agentsSidebarIntroShown: true
  }
}

function readStoredOrchSettings(): GlobalSettings {
  const defaults = buildDefaultOrchSettings()
  const saved = readJson<Partial<GlobalSettings>>(SETTINGS_STORAGE_KEY, {})
  let migratedSaved = saved
  try {
    if (
      typeof window !== 'undefined' &&
      window.localStorage &&
      window.localStorage.getItem(ARTIFACTS_BUTTON_MIGRATED_KEY) !== '1'
    ) {
      window.localStorage.setItem(ARTIFACTS_BUTTON_MIGRATED_KEY, '1')
      if (saved.showArtifactsButton === false) {
        migratedSaved = { ...saved, showArtifactsButton: true }
        writeJson(SETTINGS_STORAGE_KEY, migratedSaved)
      }
    }
  } catch {
    // ignore localStorage errors
  }
  return {
    ...defaults,
    ...migratedSaved,
    // Keep excluded §2.C entry points hidden even if stale defaults exist
    showAutomationsButton: false,
    showMobileButton: false,
    skillsPageAvailable: true
  }
}

export function createOrchPreloadApi(): Partial<PreloadApi> {
  const settingsListeners = new Set<(updates: Partial<GlobalSettings>) => void>()
  let zoomLevel = readJson<number>(ZOOM_STORAGE_KEY, 0)

  const runtimeApi = createOrchRuntimeApi()
  const ptyApi = getSharedOrchPtyApi()
  const fsApi = createOrchFileApi()
  const gitApi = createOrchGitApi()
  const skillsApi = createOrchSkillsPreloadApi()
  const baseUiApi = createWebUiApi()
  const rateLimitsApi = createOrchRateLimitsApi()
  const artifactsApi = createOrchArtifactsPreloadApi()

  const api = {
    ...createWebPlatformApi(),
    ...createWebWorkspacePortsApi(),
    linkPreview: createWebLinkPreviewApi(),
    ...createWebE2EApi(),
    ...createWebDiagnosticsApi(),
    ...createWebWorkspaceSessionApi(),
    ...createWebGithubCacheApi(),
    ...createWebAgentStatusApi(),
    ...createWebMobileApi(),
    nativeChat: createWebNativeChatApi(),
    speech: createWebSpeechApi() as unknown as PreloadApi['speech'],
    workspaceCleanup: createWorkspaceCleanupApi(),
    workspaceSpace: createWebWorkspaceSpaceApi(),
    browser: createBrowserApi(),
    emulator: createEmulatorApi(),
    hooks: {
      ...createHooksApi(),
      check: async () => ({
        hasHooks: false,
        hooks: null,
        scripts: {},
        setup: { hasSetupScript: false, path: null },
        archive: { hasArchiveScript: false, path: null }
      }),
      inspectSetupScriptImports: async () => ({ imports: [] }),
      readIssueCommand: async () => ({ command: null }),
      writeIssueCommand: async () => ({ ok: true })
    } as unknown as PreloadApi['hooks'],
    aiVault: createWebAiVaultApi(),
    notifications: createNotificationsApi(),
    cli: createCliApi(),
    macosTccPrompts: createMacosTccPromptsApi(),
    developerPermissions: createDeveloperPermissionsApi(),
    computerUsePermissions: createComputerUsePermissionsApi(),
    updater: createUpdaterApi(),
    shell: createShellApi(),

    rateLimits: rateLimitsApi,
    artifacts: artifactsApi,

    app: {
      getVersion: () => Promise.resolve('2.1.0-orch'),
      getPlatform: () => 'linux',
      isE2E: () => false,
      quit: () => Promise.resolve(),
      relaunch: () => Promise.resolve(),
      awaitGitEnvironmentStartupBarrier: () => Promise.resolve(),
      prepareTerminalStartupRestoration: () => Promise.resolve(),
      recoverLegacyWorkerTerminalsForRendererStartup: () => Promise.resolve(),
      getKeyboardInputSourceId: () => Promise.resolve(null),
      getKeyboardLayoutSnapshot: () => Promise.resolve(null),
      onKeyboardLayoutChanged: () => noopUnsubscribe,
      getMacCapturedDigitRowChords: () => Promise.resolve([]),
      holdsStructuredAgentSessions: () => Promise.resolve(true),
      onStructuredAgentSessionsHeldChanged: () => noopUnsubscribe,
      onProfileStateSaveDelayChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['app'],

    orcaProfiles: {
      initialManagedDevice: false,
      getAuthStatus: () =>
        Promise.resolve({
          signedIn: false,
          managedDevice: false,
          user: null,
          teamPolicy: null
        }),
      onAuthStatusChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['orcaProfiles'],

    ...createWebOnboardingApi(),

    starNag: {
      getState: () => Promise.resolve({ dismissed: true, eligible: false }),
      dismiss: () => Promise.resolve(),
      recordStarClick: () => Promise.resolve()
    } as unknown as PreloadApi['starNag'],

    settings: {
      get: async () => readStoredOrchSettings(),
      getSync: () => readStoredOrchSettings(),
      set: async (updates: Partial<GlobalSettings>) => {
        const current = readStoredOrchSettings()
        const next: GlobalSettings = {
          ...current,
          ...updates,
          showAutomationsButton: false,
          showMobileButton: false,
          skillsPageAvailable: true
        }
        writeJson(SETTINGS_STORAGE_KEY, next)
        for (const listener of settingsListeners) {
          listener(updates)
        }
        return next
      },
      setPerfNoticeOff: async () => {},
      setActiveRuntimeEnvironmentPreference: async () => readStoredOrchSettings(),
      updatePRBotAuthorOverride: async () => readStoredOrchSettings(),
      listFonts: async () => [
        'Geist',
        'Inter',
        'SF Mono',
        'JetBrains Mono',
        'Fira Code',
        'Menlo',
        'Consolas'
      ],
      onChanged: (listener: (updates: Partial<GlobalSettings>) => void) => {
        settingsListeners.add(listener)
        return () => settingsListeners.delete(listener)
      }
    } as unknown as PreloadApi['settings'],

    agentAwake: {
      getStatus: async () => ({ mode: 'off', active: false }),
      needsScreenOn: async () => false,
      onChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['agentAwake'],

    keybindings: createWebKeybindingsApi(),

    ui: {
      ...baseUiApi,
      get: async () => {
        const ui = await baseUiApi.get()
        const rawItems = Array.isArray(ui.statusBarItems) ? ui.statusBarItems : []
        const normalized = rawItems.map((item) =>
          (item as string) === 'resources' ? ('resource-usage' as const) : item
        )
        let shouldMigrateResourceUsage = false
        let shouldMigrateProviders = false
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            if (window.localStorage.getItem(RESOURCE_USAGE_STATUS_BAR_MIGRATED_KEY) !== '1') {
              window.localStorage.setItem(RESOURCE_USAGE_STATUS_BAR_MIGRATED_KEY, '1')
              shouldMigrateResourceUsage = true
            }
            if (window.localStorage.getItem(STATUS_BAR_PROVIDERS_MIGRATED_KEY) !== '1') {
              window.localStorage.setItem(STATUS_BAR_PROVIDERS_MIGRATED_KEY, '1')
              shouldMigrateProviders = true
            }
          }
        } catch {
          shouldMigrateResourceUsage = true
          shouldMigrateProviders = true
        }
        const nextItems = [...normalized]
        let changed = normalized.some((item, idx) => item !== rawItems[idx])
        if (shouldMigrateResourceUsage && !nextItems.includes('resource-usage')) {
          nextItems.push('resource-usage')
          changed = true
        }
        if (shouldMigrateProviders) {
          for (const providerItem of DEFAULT_ORCH_STATUS_BAR_PROVIDERS) {
            if (!nextItems.includes(providerItem)) {
              nextItems.push(providerItem)
              changed = true
            }
          }
        }
        if (changed) {
          void baseUiApi.set({ statusBarItems: nextItems })
          return { ...ui, statusBarItems: nextItems }
        }
        return ui
      },
      isWindowShown: () => Promise.resolve(true),
      onWindowShownChanged: () => noopUnsubscribe,
      getZoomLevel: () => zoomLevel,
      setZoomLevel: (level: number) => {
        zoomLevel = level
        writeJson(ZOOM_STORAGE_KEY, level)
      }
    } as unknown as PreloadApi['ui'],

    ownership: {
      windowKey: MAIN_WINDOW_KEY,
      windowKind: 'main',
      get: () => Promise.resolve({ claims: [], ownerByWorkspace: {} }),
      onChanged: () => noopUnsubscribe,
      onMoved: () => noopUnsubscribe,
      onMoveFailed: () => noopUnsubscribe,
      onCreatedElsewhere: () => noopUnsubscribe,
      select: () => Promise.resolve({ ok: false }),
      launchAgent: () => Promise.resolve({ ok: false, code: 'owner_unavailable' }),
      onLaunchAgent: () => noopUnsubscribe,
      replyLaunchAgentResult: () => {},
      onRelease: () => noopUnsubscribe,
      onReleaseAborted: () => noopUnsubscribe,
      replyReleased: () => {}
    } as unknown as PreloadApi['ownership'],

    repos: {
      list: async () => {
        const snap = getOrchHubSnapshot().loaded
          ? getOrchHubSnapshot()
          : await refreshOrchHubWorkspaces()
        return snap.projects.map(toOrcaRepo)
      },
      listWslMoved: async () => [],
      listHostCatalogSnapshots: async () => ({}),
      add: async ({ path, displayName }: { path: string; displayName?: string }) => {
        try {
          const added = await addOrchHubProject(path, displayName)
          return { repo: toOrcaRepo(added) }
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) }
        }
      },
      remove: async (repoId: string | { repoId?: string }) => {
        const id = typeof repoId === 'string' ? repoId : (repoId?.repoId ?? '')
        if (id) await removeOrchHubProject(id)
      },
      reorder: async () => {},
      update: async (args?: { repoId?: string }) => {
        const repoId = args?.repoId ?? ''
        const snap = getOrchHubSnapshot()
        const found = snap.projects.find((p) => p.id === repoId) ?? snap.activeProject
        if (!found) throw new Error(`Unknown project ${repoId}`)
        return toOrcaRepo(found)
      },
      pickFolder: async () => null,
      pickFolders: async () => [],
      pickDirectory: async () => null,
      isGitAvailable: async () => true,
      getDefaultCreateProjectParent: async () => '/root/nas_work',
      onCloneProgress: () => noopUnsubscribe,
      getBaseRefDefault: async () => ({ baseRef: 'main', source: 'default' }),
      searchBaseRefs: async () => ['main'],
      searchBaseRefDetails: async () => [{ refName: 'refs/heads/main', localBranchName: 'main' }],
      onChanged: onOrchReposChanged
    } as unknown as PreloadApi['repos'],

    projects: {
      list: async () => [],
      onChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['projects'],

    projectGroups: {
      list: async () => [],
      onChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['projectGroups'],

    folderWorkspaces: {
      list: async () => [],
      onChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['folderWorkspaces'],

    worktrees: {
      listDetected: async (args?: {
        repoId?: string
        providerRequestId?: string
        executionHostId?: string
      }) => {
        const repoId = args?.repoId ?? ''
        const snap = getOrchHubSnapshot().loaded
          ? getOrchHubSnapshot()
          : await refreshOrchHubWorkspaces()
        const found = snap.projects.find((p) => p.id === repoId)
        const savedComments = found ? await loadOrchReviewComments(found.id) : []
        const worktrees = found
          ? [
              {
                ...toOrcaWorktree(found),
                diffComments: savedComments,
                ownership: 'orca-managed' as const,
                selectedCheckout: true,
                visible: true
              }
            ]
          : []
        const result = {
          repoId,
          repoKind: (found?.is_git === false ? 'folder' : 'git') as 'git' | 'folder',
          authoritative: true,
          source: 'git' as const,
          worktrees
        }
        if (args?.providerRequestId) {
          return {
            status: 'complete' as const,
            providerRequestId: args.providerRequestId,
            repoId,
            authority: { kind: 'local' as const, executionHostId: LOCAL_EXECUTION_HOST_ID },
            result
          }
        }
        return result
      },
      updateMeta: async (args: {
        worktreeId: string
        executionHostId?: string
        updates?: Record<string, unknown>
      }) => {
        const projectId = resolveProjectIdFromWorktreeId(args.worktreeId)
        const snap = getOrchHubSnapshot()
        const found = snap.projects.find((p) => p.id === projectId) ?? snap.activeProject
        const updates = args.updates ?? {}
        const diffComments =
          'diffComments' in updates || 'deliveredDiffCommentSnapshots' in updates
            ? await persistOrchReviewComments(projectId, updates)
            : await loadOrchReviewComments(projectId)
        if (!found) {
          return { id: args.worktreeId, diffComments }
        }
        return {
          ...toOrcaWorktree(found),
          ...updates,
          diffComments
        }
      },
      listRetiredNames: async () => ({ version: 1, byRepoId: {} }),
      listLineage: async () => ({ lineage: {}, workspaceLineage: {} }),
      persistSortOrder: async () => {},
      onChanged: onOrchWorktreesChanged,
      onGitStatusMetadataChanged: () => noopUnsubscribe,
      onHeadIdentitiesChanged: () => noopUnsubscribe,
      onMetadataSet: () => noopUnsubscribe,
      onUnreadChanged: () => noopUnsubscribe,
      onBaseStatus: () => noopUnsubscribe,
      onRemoteBranchConflict: () => noopUnsubscribe,
      onCreateProgress: () => noopUnsubscribe
    } as unknown as PreloadApi['worktrees'],

    runtime: runtimeApi as PreloadApi['runtime'],
    runtimeEnvironments: {
      list: async () => [],
      getStatusSnapshots: async () => [],
      onStatusChanged: () => noopUnsubscribe,
      onSharedControlDiagnostics: () => noopUnsubscribe,
      onChanged: () => noopUnsubscribe,
      managedOrcad: undefined,
      portForwards: {
        list: async () => [],
        takeRestoredMoves: async () => [],
        onChanged: () => noopUnsubscribe
      },
      wslHosts: {
        getStatuses: async () => [],
        getCapability: async () => ({
          serverFiles: false,
          acceptsNewWork: false,
          autoMovesBridgeProjects: false,
          bridgeOffline: false
        }),
        onStatusChanged: () => noopUnsubscribe,
        onCapabilityChanged: () => noopUnsubscribe,
        reportFocus: async () => {}
      }
    } as unknown as PreloadApi['runtimeEnvironments'],

    pty: {
      ...ptyApi,
      listSessions: async (scope?: unknown, options?: unknown) => {
        const localSessions = (await ptyApi.listSessions?.(scope as never, options as never)) ?? []
        try {
          const res = await orchFetchJson<{
            ptySessions?: PtyListedSession[]
            sessions?: PtyListedSession[]
          }>('hub/resources')
          const remoteSessions = Array.isArray(res?.ptySessions)
            ? res.ptySessions
            : Array.isArray(res?.sessions)
              ? res.sessions
              : []
          if (remoteSessions.length === 0) return localSessions
          const merged = new Map<string, PtyListedSession>()
          for (const s of localSessions) {
            if (s && typeof s.id === 'string') merged.set(s.id, s)
          }
          for (const s of remoteSessions) {
            if (s && typeof s.id === 'string' && !merged.has(s.id)) {
              merged.set(s.id, s)
            }
          }
          return Array.from(merged.values())
        } catch {
          return localSessions
        }
      }
    } as PreloadApi['pty'],
    fs: fsApi as PreloadApi['fs'],
    git: gitApi as PreloadApi['git'],
    skills: skillsApi as PreloadApi['skills'],

    claudeAccounts: {
      list: async () => {
        const acc = await fetchOrchAccounts()
        const claude = acc.providers.find((p) => p.backend === 'claude')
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
      },
      select: async ({ accountId }: { accountId: string | null }) => {
        if (accountId) await switchOrchCliAccount('claude', accountId)
        const acc = await fetchOrchAccounts()
        const claude = acc.providers.find((p) => p.backend === 'claude')
        const now = Date.now()
        const activeId =
          (claude?.active_account_id && claude.active_account_id.trim()) || accountId || null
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
      },
      onSelectedElsewhere: () => noopUnsubscribe
    } as unknown as PreloadApi['claudeAccounts'],

    codexAccounts: {
      list: async () => {
        const acc = await fetchOrchAccounts()
        const codex = acc.providers.find((p) => p.backend === 'codex')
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
      },
      select: async ({ accountId }: { accountId: string | null }) => {
        if (accountId) await switchOrchCliAccount('codex', accountId)
        const acc = await fetchOrchAccounts()
        const codex = acc.providers.find((p) => p.backend === 'codex')
        const now = Date.now()
        const activeId =
          (codex?.active_account_id && codex.active_account_id.trim()) || accountId || null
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
      },
      listStalePanes: async () => [],
      listRecordedPaneLanes: async () => ({}),
      forgetStalePanes: async () => {},
      onPendingLoginUrlChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['codexAccounts'],

    preflight: {
      check: async () => ({
        git: { installed: true },
        gh: { installed: false, authenticated: false },
        glab: { installed: false, authenticated: false },
        bitbucket: { configured: false, authenticated: false },
        azureDevOps: { configured: false, authenticated: false, baseUrl: null, tokenConfigured: false },
        gitea: { configured: false, authenticated: false, baseUrl: null, tokenConfigured: false }
      }),
      onWslDistroRunning: () => noopUnsubscribe,
      detectAgents: async () => {
        const acc = await fetchOrchAccounts()
        return acc.providers.map((p) => ({
          agent: mapOrchBackendToOrcaAgent(p.backend),
          installed: p.installed,
          version: p.version,
          binaryPath: p.binary_path,
          authenticated: p.logged_in
        }))
      }
    } as unknown as PreloadApi['preflight'],

    // Built-in Orch Sage light & dark themes exposed through Orca's native theme slot registry
    plugins: {
      ...createWebPluginsApi(),
      list: async () => [],
      listLanguagePacks: async () => [],
      listThemes: async (): Promise<PluginThemeRegistration[]> => [
        {
          id: 'plugin:orch:sage-light',
          revision: 'orch-sage-1',
          pluginKey: 'orch',
          pluginName: 'Orch',
          label: 'Orch Sage',
          base: 'light',
          tokens: completePluginAppThemeTokens({
            '--background': '#f4f7f4',
            '--editor-surface': '#f8faf8',
            '--foreground': '#18221c',
            '--card': '#f9fbf9',
            '--card-foreground': '#18221c',
            '--popover': '#ffffff',
            '--popover-foreground': '#18221c',
            '--primary': '#0f7a55',
            '--primary-foreground': '#ffffff',
            '--secondary': '#e6ede8',
            '--secondary-foreground': '#1f2d25',
            '--muted': '#eaf0ec',
            '--muted-foreground': '#526358',
            '--accent': '#e2ece5',
            '--accent-foreground': '#142019',
            '--border': '#d5dfd8',
            '--worktree-sidebar': '#ebf1ed',
            '--worktree-sidebar-foreground': '#1c2821',
            '--worktree-sidebar-border': '#d3ded6',
            '--worktree-sidebar-active': '#dce8e0',
            '--worktree-sidebar-active-border': '#b8cebf'
          })
        },
        {
          id: 'plugin:orch:sage-dark',
          revision: 'orch-sage-1',
          pluginKey: 'orch',
          pluginName: 'Orch',
          label: 'Orch Sage',
          base: 'dark',
          tokens: completePluginAppThemeTokens({
            '--background': '#111714',
            '--editor-surface': '#131a17',
            '--foreground': '#e4ece7',
            '--card': '#151d19',
            '--card-foreground': '#e4ece7',
            '--popover': '#18211c',
            '--popover-foreground': '#e4ece7',
            '--primary': '#7fdcb4',
            '--primary-foreground': '#0b1912',
            '--secondary': '#1c2621',
            '--secondary-foreground': '#dce6e0',
            '--muted': '#19221d',
            '--muted-foreground': '#8fa196',
            '--accent': '#1f2b25',
            '--accent-foreground': '#eaf2ed',
            '--border': '#26332c',
            '--worktree-sidebar': '#0e1311',
            '--worktree-sidebar-foreground': '#dce6e0',
            '--worktree-sidebar-border': '#212d27',
            '--worktree-sidebar-active': '#1a2620',
            '--worktree-sidebar-active-border': '#2d4438'
          })
        }
      ],
      listTerminalThemes: async () => [],
      listIconThemes: async () => [],
      listUiContributions: async () => ({
        panels: [],
        statusBarItems: [],
        themes: [],
        iconThemes: [],
        commands: []
      }),
      onChanged: () => noopUnsubscribe,
      onThemesChanged: () => noopUnsubscribe,
      onTerminalThemesChanged: () => noopUnsubscribe,
      onIconThemesChanged: () => noopUnsubscribe,
      onUiContributionsChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['plugins'],

    automations: {
      list: async () => [],
      onChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['automations'],

    hostedReview: {
      forBranch: async () => null,
      getCreationEligibility: async () => ({ eligible: false, reason: 'no_remote' }),
      create: async () => ({ ok: false, error: 'disabled' }),
      createStacked: async () => ({ ok: false, error: 'disabled' })
    } as unknown as PreloadApi['hostedReview'],

    gh: {
      status: async () => ({ connected: false, authenticated: false, username: null }),
      getAuthStatus: async () => ({ authenticated: false, username: null }),
      reportVisiblePRRefreshCandidates: async () => {},
      listPRs: async () => [],
      listIssues: async () => []
    } as unknown as PreloadApi['gh'],

    gl: {
      status: async () => ({ connected: false, authenticated: false, username: null }),
      getAuthStatus: async () => ({ authenticated: false, username: null })
    } as unknown as PreloadApi['gl'],

    jira: {
      status: async () => ({ connected: false, sites: [] }),
      getStatus: async () => ({ connected: false, sites: [] })
    } as unknown as PreloadApi['jira'],

    linear: {
      status: async () => ({ connected: false }),
      getStatus: async () => ({ connected: false })
    } as unknown as PreloadApi['linear'],

    wslMove: {
      listPendingRendererRewrites: async () => [],
      recordStoreRewritten: async () => ({ recorded: false, reason: 'gated-off' }),
      preview: async () => ({ outcome: 'refused', code: 'wsl_move_unavailable' }),
      start: async () => ({ outcome: 'refused', code: 'wsl_move_unavailable' }),
      cancel: async () => false,
      listUnfinished: async () => [],
      distroRegistrations: async () => null,
      isRunning: async () => false,
      repairWindowsGitWorktrees: async () => ({ outcome: 'failed', detail: 'unavailable' }),
      onProgress: () => noopUnsubscribe,
      listOrchestrator: async () => [],
      orchestratorUserAction: async () => null,
      orchestratorProjectOpened: async () => {},
      onOrchestratorStatus: () => noopUnsubscribe,
      onOrchestratorSleptPanesRequest: () => noopUnsubscribe,
      answerOrchestratorSleptPanes: async () => {}
    } as unknown as PreloadApi['wslMove'],

    wslDriveUnc: {
      convert: async () => ({ outcome: 'refused', blockers: [] }),
      listPendingRendererRewrites: async () => [],
      recordStoreRewritten: async () => ({ recorded: false, reason: 'gated-off' })
    } as unknown as PreloadApi['wslDriveUnc'],

    wsl: {
      isAvailable: async () => false,
      listDistros: async () => [],
      confirmUnregisteredDistro: async () => false,
      resolveMappedDrivePath: async () => null
    } as unknown as PreloadApi['wsl'],

    ssh: {
      listTargets: async () => [],
      listRemovedTargetLabels: async () => ({}),
      listPortForwards: async () => [],
      listUnrestoredPortForwards: async () => [],
      listDetectedPorts: async () => [],
      onStateChanged: () => noopUnsubscribe,
      onTargetRemoved: () => noopUnsubscribe,
      onPortForwardsChanged: () => noopUnsubscribe,
      onDetectedPortsChanged: () => noopUnsubscribe,
      onCredentialRequest: () => noopUnsubscribe,
      onCredentialResolved: () => noopUnsubscribe
    } as unknown as PreloadApi['ssh'],

    pet: {
      getState: async () => null,
      onStateChanged: () => noopUnsubscribe
    } as unknown as PreloadApi['pet'],

    memory: {
      getSnapshot: async () => {
        try {
          const res = await orchFetchJson<
            MemorySnapshot | { snapshot?: MemorySnapshot | null }
          >('hub/resources')
          if (!res || typeof res !== 'object') return null
          if ('snapshot' in res) {
            return res.snapshot ?? null
          }
          if ('host' in res && 'app' in res) {
            return res as MemorySnapshot
          }
          return null
        } catch {
          return null
        }
      },
      readPerfNoticeSignals: () => Promise.resolve(null),
      countHiddenBrowserPages: () => Promise.resolve(0),
      resourceWindowVisible: () => Promise.resolve(true),
      onResourceWindowVisibility: () => noopUnsubscribe
    } as unknown as PreloadApi['memory'],

    telemetryGetConsentState: () =>
      Promise.resolve({ effective: 'disabled' as const, reason: 'orca_disabled' as const }),
    telemetryTrack: async () => false,
    telemetrySetOptIn: async () => {}
  }
  return api as unknown as Partial<PreloadApi>
}

export function installOrchPreloadApi(): void {
  const webWindow = window as unknown as {
    __ORCA_WEB_CLIENT__?: boolean
    __ORCH_WEB_SHELL__?: boolean
    __ORCH_USER_COMMANDS__?: readonly string[]
  }
  webWindow.__ORCA_WEB_CLIENT__ = true
  webWindow.__ORCH_WEB_SHELL__ = true
  webWindow.__ORCH_USER_COMMANDS__ = ORCH_USER_COMMANDS
  window.api = withFallback(createOrchPreloadApi(), []) as PreloadApi
}
