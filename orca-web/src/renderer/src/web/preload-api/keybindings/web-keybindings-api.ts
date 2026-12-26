import { inactiveFloatingWorkspaceActionIds } from '../../../../../shared/settings/floating-workspace-cohort'
import type { PreloadApi } from '../../../../../preload/api-types'
import {
  findKeybindingConflicts,
  formatKeybindingWriteConflict
} from '../../../../../shared/keybindings/formatting'
import {
  getKeybindingPlatform,
  isKeybindingActionId,
  getLegacySearchBindings
} from '../../../../../shared/keybindings/definitions'
import {
  getKeybindingResetBindings,
  resolveKeybindingOverrides
} from '../../../../../shared/keybindings/profile-defaults'
import { normalizeKeybindingArrayForAction } from '../../../../../shared/keybindings/normalization'
import type {
  KeybindingActionId,
  KeybindingFileDiagnostic,
  KeybindingFileSnapshot,
  KeybindingOverrides,
  KeybindingPlatform
} from '../../../../../shared/keybindings/types'
import {
  normalizeStoredWebOverrides,
  normalizeWebPlatformOverrides,
  removeConflictingWebOverrides
} from './web-keybinding-normalization'
import type { WebKeybindingDocument } from './web-keybinding-normalization'
import {
  GITHUB_CACHE_STORAGE_KEY,
  KEYBINDINGS_STORAGE_KEY,
  NON_MAC_SEARCH_DEFAULTS_STORAGE_KEY,
  ONBOARDING_STORAGE_KEY,
  SEARCH_DEFAULTS_STORAGE_KEY,
  SESSION_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  UI_STORAGE_KEY,
  getBrowserPlatform,
  readJson,
  writeJson
} from '../web-storage'
import { isWebBrowserShellMode } from '@/lib/keyboard/shortcut-platform'
import { isPlainRecord } from '../../../../../shared/validation/plain-record'

export type WebKeybindingsApi = NonNullable<PreloadApi['keybindings']>

export const webKeybindingListeners = new Set<(snapshot: KeybindingFileSnapshot) => void>()

let legacySearchDefaults = false

function migrateWebSearchKeybindings(): void {
  const storageKey =
    getWebKeybindingPlatform() === 'darwin'
      ? SEARCH_DEFAULTS_STORAGE_KEY
      : NON_MAC_SEARCH_DEFAULTS_STORAGE_KEY
  const cohort = window.localStorage.getItem(storageKey)
  if (cohort === 'done' || cohort === 'legacy') {
    legacySearchDefaults = cohort === 'legacy'
    return
  }
  legacySearchDefaults = [
    SEARCH_DEFAULTS_STORAGE_KEY,
    SETTINGS_STORAGE_KEY,
    KEYBINDINGS_STORAGE_KEY,
    UI_STORAGE_KEY,
    SESSION_STORAGE_KEY,
    ONBOARDING_STORAGE_KEY,
    GITHUB_CACHE_STORAGE_KEY
  ].some((key) => window.localStorage.getItem(key) !== null)
  window.localStorage.setItem(storageKey, legacySearchDefaults ? 'legacy' : 'done')
}

function isBrowserReservedChordString(binding: string): boolean {
  const clean = binding.trim().toLowerCase()
  // Never bind Mod/Cmd/Ctrl + R (reload) or Mod/Cmd/Ctrl + 1..9 (browser tab switch) in Web mode
  if (/^(?:mod|cmd|meta|ctrl|control)\+(?:shift\+)?r$/.test(clean)) {
    return true
  }
  if (/^(?:mod|cmd|meta|ctrl|control)\+[1-9]$/.test(clean)) {
    return true
  }
  return false
}

function stripWebReservedBrowserChords(overrides: KeybindingOverrides): KeybindingOverrides {
  if (!isWebBrowserShellMode()) {
    return overrides
  }
  const cleaned: KeybindingOverrides = { ...overrides }
  for (const [actionId, bindings] of Object.entries(cleaned) as Array<
    [KeybindingActionId, string[] | undefined]
  >) {
    if (!Array.isArray(bindings)) continue
    if (actionId === 'browser.reload' || actionId === 'browser.hardReload') continue
    const filtered = bindings.filter((b) => !isBrowserReservedChordString(b))
    if (filtered.length !== bindings.length) {
      cleaned[actionId] = filtered
    }
  }
  if (!cleaned['tab.rename']) {
    cleaned['tab.rename'] = []
  }
  if (!cleaned['workspace.selectByIndex']) {
    cleaned['workspace.selectByIndex'] = []
  }
  return cleaned
}

function getWebDefaultOverrides(): KeybindingOverrides {
  const base = legacySearchDefaults ? getLegacySearchBindings(getWebKeybindingPlatform()) : {}
  if (!isWebBrowserShellMode()) {
    return base
  }
  return {
    ...base,
    'tab.rename': [],
    'workspace.selectByIndex': []
  }
}

export function createEmptyWebKeybindingDocument(): WebKeybindingDocument {
  return {
    version: 1,
    keybindings: {},
    platforms: {
      darwin: {},
      linux: {},
      win32: {}
    }
  }
}

export function getWebKeybindingPlatform(): KeybindingPlatform {
  return getKeybindingPlatform(getBrowserPlatform())
}

export function readWebKeybindingDocument(): WebKeybindingDocument {
  const document = readJson(KEYBINDINGS_STORAGE_KEY, createEmptyWebKeybindingDocument())
  return {
    version: 1,
    keybindings: isPlainRecord(document.keybindings)
      ? (document.keybindings as KeybindingOverrides)
      : {},
    platforms: isPlainRecord(document.platforms)
      ? (document.platforms as Partial<Record<KeybindingPlatform, KeybindingOverrides>>)
      : {}
  }
}

// A browser tab cannot host the floating workspace, so its actions are always inert here.
const WEB_INACTIVE_ACTION_IDS = inactiveFloatingWorkspaceActionIds(false)
let webSnapshotGeneration = 0

export function getWebKeybindingSnapshot(): KeybindingFileSnapshot {
  const platform = getWebKeybindingPlatform()
  const diagnostics: KeybindingFileDiagnostic[] = []
  const document = readWebKeybindingDocument()
  const commonOverrides = normalizeStoredWebOverrides(
    document.keybindings,
    'keybindings',
    diagnostics
  )
  const platformOverrides = normalizeWebPlatformOverrides(document.platforms, diagnostics)
  const overrides = stripWebReservedBrowserChords(
    removeConflictingWebOverrides(
      platform,
      resolveKeybindingOverrides(
        platform,
        { ...commonOverrides, ...platformOverrides[platform] },
        getWebDefaultOverrides(),
        WEB_INACTIVE_ACTION_IDS
      ),
      diagnostics,
      WEB_INACTIVE_ACTION_IDS
    )
  )
  webSnapshotGeneration += 1

  return {
    path: 'Browser local storage',
    platform,
    exists: window.localStorage.getItem(KEYBINDINGS_STORAGE_KEY) !== null,
    overrides,
    floatingWorkspaceShortcutsActive: false,
    generation: webSnapshotGeneration,
    defaultOverrides: getWebDefaultOverrides(),
    commonOverrides,
    platformOverrides,
    diagnostics
  }
}

export function writeWebKeybindingAction(
  actionId: KeybindingActionId,
  bindings: string[] | null
): KeybindingFileSnapshot {
  if (!isKeybindingActionId(actionId)) {
    throw new Error(`Unknown keybinding action "${String(actionId)}".`)
  }
  const platform = getWebKeybindingPlatform()
  const currentSnapshot = getWebKeybindingSnapshot()
  const normalizedBindings =
    bindings === null
      ? getKeybindingResetBindings(actionId, platform, currentSnapshot.commonOverrides)
      : normalizeKeybindingArrayForAction(actionId, bindings)
  if (normalizedBindings !== null && !Array.isArray(normalizedBindings)) {
    throw new Error(normalizedBindings.ok ? 'Unable to parse shortcut.' : normalizedBindings.error)
  }

  const candidateOverrides = {
    ...currentSnapshot.commonOverrides,
    ...currentSnapshot.platformOverrides[platform]
  }
  if (normalizedBindings === null) {
    const common = currentSnapshot.commonOverrides[actionId]
    if (common) {
      candidateOverrides[actionId] = common
    } else {
      delete candidateOverrides[actionId]
    }
  } else {
    candidateOverrides[actionId] = normalizedBindings
  }
  const blockingConflict = findKeybindingConflicts(
    platform,
    resolveKeybindingOverrides(
      platform,
      candidateOverrides,
      getWebDefaultOverrides(),
      WEB_INACTIVE_ACTION_IDS
    ),
    { includeMainProcessInterception: true, ignoredActionIds: WEB_INACTIVE_ACTION_IDS }
  ).find((conflict) => conflict.actionIds.includes(actionId))
  if (blockingConflict) {
    throw new Error(formatKeybindingWriteConflict(blockingConflict, actionId, platform))
  }

  const activePlatform: KeybindingOverrides = { ...currentSnapshot.platformOverrides[platform] }
  if (normalizedBindings === null) {
    delete activePlatform[actionId]
  } else {
    activePlatform[actionId] = normalizedBindings
  }

  writeJson(KEYBINDINGS_STORAGE_KEY, {
    version: 1,
    keybindings: currentSnapshot.commonOverrides,
    platforms: {
      ...currentSnapshot.platformOverrides,
      darwin: currentSnapshot.platformOverrides.darwin ?? {},
      linux: currentSnapshot.platformOverrides.linux ?? {},
      win32: currentSnapshot.platformOverrides.win32 ?? {},
      [platform]: activePlatform
    }
  } satisfies WebKeybindingDocument)

  const snapshot = getWebKeybindingSnapshot()
  notifyWebKeybindingListeners(snapshot)
  return snapshot
}

export function notifyWebKeybindingListeners(snapshot: KeybindingFileSnapshot): void {
  for (const listener of webKeybindingListeners) {
    listener(snapshot)
  }
}

export function createWebKeybindingsApi(): WebKeybindingsApi {
  try {
    migrateWebSearchKeybindings()
  } catch (error) {
    console.error('Failed to seed legacy search keybindings:', error)
  }
  return {
    get: () => Promise.resolve(getWebKeybindingSnapshot()),
    ensureFile: () => Promise.resolve(getWebKeybindingSnapshot()),
    setAction: async ({ actionId, bindings }) => writeWebKeybindingAction(actionId, bindings),
    reload: () => {
      const snapshot = getWebKeybindingSnapshot()
      notifyWebKeybindingListeners(snapshot)
      return Promise.resolve(snapshot)
    },
    openFile: () => Promise.resolve(getWebKeybindingSnapshot()),
    revealFile: () => Promise.resolve(getWebKeybindingSnapshot()),
    onChanged: (callback) => {
      webKeybindingListeners.add(callback)
      const onStorage = (event: StorageEvent): void => {
        if (event.key === KEYBINDINGS_STORAGE_KEY) {
          callback(getWebKeybindingSnapshot())
        }
      }
      window.addEventListener('storage', onStorage)
      return () => {
        webKeybindingListeners.delete(callback)
        window.removeEventListener('storage', onStorage)
      }
    }
  }
}
