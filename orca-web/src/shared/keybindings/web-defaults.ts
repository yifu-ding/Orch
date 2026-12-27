import { ALL_TUI_AGENTS } from '../agent-launch/catalog/tui-agent-display-names'
import type { TuiAgent } from '../agent-launch/catalog/tui-agent'
import { agentTabActionId, KEYBINDING_DEFINITIONS } from './definitions'
import { parseKeybinding } from './parser'
import type { KeybindingActionId, KeybindingOverrides } from './types'

/**
 * Browser-safe default overrides for Orch Web mode.
 * Remaps chords hijacked by browsers (Mod+W, Mod+Shift+W, Mod+T, Mod+Shift+T,
 * Mod+N, Mod+Shift+N, Mod+R, Mod+Shift+R, Mod+1..9) to non-conflicting Alt/Ctrl+Alt chords.
 */
export const ORCH_WEB_DEFAULT_OVERRIDES: Readonly<KeybindingOverrides> = {
  'tab.close': ['Alt+W'],
  'terminal.closePane': ['Alt+W'],
  'tab.closeAll': ['Alt+Shift+W'],
  'tab.reopenClosed': ['Alt+Shift+T'],
  'tab.newTerminal': ['Alt+T'],
  'tab.newAgent': ['Alt+N'],
  'workspace.create': [],
  'tab.selectByIndex': ['Alt+1'],
  'workspace.selectByIndex': ['Ctrl+Alt+1'],
  'app.forceReload': ['Alt+Shift+R'],
  'tab.rename': []
}

export const ORCH_SUPPORTED_TUI_AGENTS: ReadonlySet<TuiAgent> = new Set<TuiAgent>([
  'claude',
  'codex',
  'opencode',
  'antigravity',
  'qwen-code',
  'qoder'
])

function tuiAgentToOrchBackend(agent: TuiAgent): string {
  if (agent === 'antigravity') return 'agy'
  if (agent === 'qwen-code') return 'qwen'
  return agent
}

const STATIC_ORCH_WEB_HIDDEN_ACTIONS = new Set<KeybindingActionId>([
  'view.tasks',
  'view.plugins',
  'dashboard.toggle',
  'sourceControl.sendReviewNotes',
  'sidebar.sleepingWorkspaces.toggle',
  'sidebar.childWorkspaces.toggle',
  'tab.newSimulator',
  'tab.newBrowser',
  'tab.newBrowserSplitRight'
])

export function isOrchWebHiddenKeybindingActionId(
  actionId: KeybindingActionId,
  installedOrchBackends?: ReadonlySet<string> | null
): boolean {
  if (
    actionId.startsWith('browser.') ||
    actionId.startsWith('voice.') ||
    actionId.startsWith('botItem.') ||
    STATIC_ORCH_WEB_HIDDEN_ACTIONS.has(actionId)
  ) {
    return true
  }
  if (actionId.startsWith('tab.newAgent.')) {
    const agent = actionId.slice('tab.newAgent.'.length) as TuiAgent
    if (!ORCH_SUPPORTED_TUI_AGENTS.has(agent)) {
      return true
    }
    if (installedOrchBackends && installedOrchBackends.size > 0) {
      return !installedOrchBackends.has(tuiAgentToOrchBackend(agent))
    }
  }
  return false
}

export function getOrchWebHiddenActionIds(
  installedOrchBackends?: ReadonlySet<string> | null
): KeybindingActionId[] {
  const hidden = new Set<KeybindingActionId>()
  for (const def of KEYBINDING_DEFINITIONS) {
    if (isOrchWebHiddenKeybindingActionId(def.id, installedOrchBackends)) {
      hidden.add(def.id)
    }
  }
  for (const agent of ALL_TUI_AGENTS) {
    const id = agentTabActionId(agent)
    if (isOrchWebHiddenKeybindingActionId(id, installedOrchBackends)) {
      hidden.add(id)
    }
  }
  return Array.from(hidden)
}

/**
 * Returns true when a chord is intercepted by desktop web browsers
 * (Mod+W/T/N/R with or without Shift, and Mod+1..9).
 */
export function isBrowserReservedWebChord(binding: string): boolean {
  const parsed = parseKeybinding(binding)
  if (!parsed || parsed.doubleTapModifier) {
    return false
  }
  const hasPrimaryMod = Boolean(parsed.mod || parsed.meta || parsed.control)
  if (!hasPrimaryMod || parsed.alt) {
    return false
  }
  const key = parsed.key.toUpperCase()
  if (key === 'W' || key === 'T' || key === 'N' || key === 'R') {
    return true
  }
  if (!parsed.shift && /^[1-9]$/.test(key)) {
    return true
  }
  return false
}
