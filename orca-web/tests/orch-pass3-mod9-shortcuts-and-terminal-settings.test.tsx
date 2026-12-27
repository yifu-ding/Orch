import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ShortcutsPane } from '@/components/settings/shortcuts/ShortcutsPane'
import { buildShortcutDefinitionCatalog } from '@/components/settings/shortcuts/shortcut-definition-catalog'
import { buildShortcutRowVisibility } from '@/components/settings/shortcuts/shortcut-row-visibility'
import {
  getShortcutsPaneSearchEntries,
  getTerminalShortcutPolicySearchEntry
} from '@/components/settings/shortcuts/shortcuts-search'
import { getShortcutTerminalStatus } from '@/components/settings/shortcuts/shortcut-terminal-status'
import { TerminalPane } from '@/components/settings/terminal/TerminalPane'
import { TerminalWindowsAdministratorSection } from '@/components/settings/terminal/platform/TerminalWindowsAdministratorSection'
import { TerminalCursorAppearanceSection } from '@/components/settings/terminal/appearance/TerminalCursorAppearanceSection'
import { PREVIEW_BUFFER } from '@/components/settings/terminal/appearance/terminal-preview-content'
import { GitPane } from '@/components/settings/source-control/GitPane'
import {
  getWebKeybindingSnapshot,
  writeWebKeybindingAction
} from '@/web/preload-api/keybindings/web-keybindings-api'
import {
  isBrowserReservedWebChord,
  ORCH_WEB_DEFAULT_OVERRIDES
} from '../src/shared/keybindings/web-defaults'
import { getEffectiveKeybindingsForDefinition } from '../src/shared/keybindings/effective'
import { getKeybindingDefinition } from '../src/shared/keybindings/definitions'
import { createGlobalSettingsFixture } from '../src/shared/settings/global-settings-test-fixture'
import { useAppStore } from '@/store'
import { i18n } from '@/i18n/i18n'
import type { SettingsHostScope } from '@/components/settings/host-scope/settings-host-scope'

function setOrchWebFlags(enabled: boolean): void {
  if (enabled) {
    ;(globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    ;(window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__ = true
    ;(window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__ = true
  } else {
    delete (globalThis as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
    delete (window as unknown as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
    delete (window as unknown as { __ORCA_WEB_CLIENT__?: boolean }).__ORCA_WEB_CLIENT__
  }
}

const LOCAL_HOST_SCOPE: SettingsHostScope = {
  target: { kind: 'local' },
  available: true
}

describe('Pass-3 Module 9 Slice C — Shortcuts Rebranding, Browser-Safe Web Defaults & Terminal/Git Settings Audit', () => {
  const originalUserAgent = navigator.userAgent

  beforeEach(async () => {
    setOrchWebFlags(true)
    window.localStorage.clear()
    await i18n.changeLanguage('en')
    useAppStore.setState({
      settings: createGlobalSettingsFixture({ terminalShortcutPolicy: 'orca-first' }),
      settingsSearchQuery: '',
      keybindings: {},
      keybindingSnapshot: null
    } as never)
  })

  afterEach(async () => {
    cleanup()
    window.localStorage.clear()
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUserAgent,
      configurable: true
    })
    await i18n.changeLanguage('en')
    setOrchWebFlags(false)
    vi.restoreAllMocks()
  })

  it('#12a replaces all visible Orca branding in ShortcutsPane, TerminalShortcutPolicyControl, status, search, and snapshot path with Orch', () => {
    const snapshot = getWebKeybindingSnapshot()
    expect(snapshot.path).toBe('Orch Web browser storage')
    expect(snapshot.path).not.toMatch(/orca/i)

    useAppStore.setState({
      keybindings: snapshot.overrides,
      keybindingSnapshot: snapshot,
      settings: createGlobalSettingsFixture({ terminalShortcutPolicy: 'orca-first' })
    } as never)

    const { container } = render(
      <TooltipProvider>
        <ShortcutsPane />
      </TooltipProvider>
    )

    const text = container.textContent ?? ''
    expect(text).toContain('Orch-first')
    expect(text).toContain('Let Orch handle workspace shortcuts before the terminal.')
    expect(text).toContain(
      'Customize shortcuts visually; overrides are saved automatically in your browser for Orch Web.'
    )
    expect(text).not.toContain('~/.orca/keybindings.json')
    expect(text).not.toMatch(/\bOrca\b/i)

    // Policy search entry and status badge also use Orch copy while preserving wire value 'orca-first'
    const policySearch = getTerminalShortcutPolicySearchEntry()
    expect(policySearch.description).toContain('Orch')
    expect(policySearch.description).not.toMatch(/\bOrca\b/i)

    const status = getShortcutTerminalStatus(
      getKeybindingDefinition('tab.close')!,
      'orca-first',
      true
    )
    expect(status?.label).toBe('Orch-first')
  })

  it('#12b remaps browser-conflicting defaults in Orch Web mode, keeps defaults unmodified, and flags recorded browser-reserved chords', () => {
    const snapshot = getWebKeybindingSnapshot()

    // Verify all browser-safe Web defaults
    expect(snapshot.overrides['tab.close']).toEqual(['Alt+W'])
    expect(snapshot.overrides['terminal.closePane']).toEqual(['Alt+W'])
    expect(snapshot.overrides['tab.closeAll']).toEqual(['Alt+Shift+W'])
    expect(snapshot.overrides['tab.reopenClosed']).toEqual(['Alt+Shift+T'])
    expect(snapshot.overrides['tab.newTerminal']).toEqual(['Alt+T'])
    expect(snapshot.overrides['tab.newAgent']).toEqual(['Alt+N'])
    expect(snapshot.overrides['tab.selectByIndex']).toEqual(['Alt+1'])
    expect(snapshot.overrides['workspace.selectByIndex']).toEqual(['Ctrl+Alt+1'])
    expect(snapshot.overrides['app.forceReload']).toEqual(['Alt+Shift+R'])
    expect(snapshot.overrides['tab.rename']).toEqual([])
    expect(snapshot.overrides['workspace.create']).toEqual([])

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const catalog = buildShortcutDefinitionCatalog({
        disabledTuiAgents: [],
        pluginCommands: [],
        keybindings: snapshot.overrides,
        platform,
        missionControlConflictMessage: 'Mission Control conflict',
        floatingWorkspaceShortcutsActive: false,
        workspaceBoardAvailable: true,
        orchWebMode: true
      })

      // Zero visible actions default to a browser-reserved chord
      for (const def of catalog.definitions) {
        const effective = getEffectiveKeybindingsForDefinition(
          def,
          platform,
          snapshot.overrides,
          catalog.definitions
        )
        for (const chord of effective) {
          expect(
            isBrowserReservedWebChord(chord),
            `Unexpected browser-reserved default ${chord} on ${def.id} (${platform})`
          ).toBe(false)
        }
      }

      // Zero default conflicts & zero rows falsely marked modified
      expect(catalog.conflictByAction.size).toBe(0)
      const visibility = buildShortcutRowVisibility({
        groups: catalog.groups,
        keybindings: snapshot.overrides,
        commonOverrides: snapshot.commonOverrides,
        defaultOverrides: snapshot.defaultOverrides,
        conflictByAction: catalog.conflictByAction,
        terminalShortcutPolicy: 'orca-first',
        platform,
        managedBrowserCreationEnabled: false,
        mobileEmulatorCreationEnabled: false,
        agentDashboardEnabled: false,
        settingsSearchQuery: '',
        shortcutQuery: '',
        shortcutFilter: 'all'
      })
      expect(visibility.filterCounts.modified).toBe(0)
      expect(visibility.filterCounts.conflicts).toBe(0)
    }

    // Recording a browser-reserved chord (Mod+W / Mod+R / Mod+T / Mod+N / Mod+1) flags a browser warning
    const updated = writeWebKeybindingAction('tab.close', ['Mod+W'])
    expect(updated.overrides['tab.close']).toEqual(['Mod+W'])
    const catalogWithReserved = buildShortcutDefinitionCatalog({
      disabledTuiAgents: [],
      pluginCommands: [],
      keybindings: updated.overrides,
      platform: 'darwin',
      missionControlConflictMessage: 'Mission Control conflict',
      floatingWorkspaceShortcutsActive: false,
      workspaceBoardAvailable: true,
      orchWebMode: true
    })
    const warnings = catalogWithReserved.conflictByAction.get('tab.close') ?? []
    expect(warnings.some((w) => /reserved by your browser/i.test(w))).toBe(true)

    // Resetting restores the browser-safe Web default (Alt+W)
    const resetSnap = writeWebKeybindingAction('tab.close', null)
    expect(resetSnap.overrides['tab.close']).toEqual(ORCH_WEB_DEFAULT_OVERRIDES['tab.close'])
  })

  it('#12b prunes unmounted desktop features and non-Orch CLIs from Shortcuts catalog and search in Orch Web mode', () => {
    const snapshot = getWebKeybindingSnapshot()
    const catalog = buildShortcutDefinitionCatalog({
      disabledTuiAgents: [],
      pluginCommands: [],
      keybindings: snapshot.overrides,
      platform: 'linux',
      missionControlConflictMessage: 'Mission Control conflict',
      floatingWorkspaceShortcutsActive: false,
      workspaceBoardAvailable: true,
      orchWebMode: true
    })

    const ids = new Set(catalog.definitions.map((d) => d.id))
    // Hidden desktop actions absent
    expect(ids.has('browser.find')).toBe(false)
    expect(ids.has('browser.reload')).toBe(false)
    expect(ids.has('voice.dictation')).toBe(false)
    expect(ids.has('botItem.back')).toBe(false)
    expect(ids.has('view.tasks')).toBe(false)
    expect(ids.has('view.plugins')).toBe(false)
    expect(ids.has('dashboard.toggle')).toBe(false)
    expect(ids.has('sourceControl.sendReviewNotes')).toBe(false)
    expect(ids.has('sidebar.sleepingWorkspaces.toggle')).toBe(false)
    expect(ids.has('sidebar.childWorkspaces.toggle')).toBe(false)
    expect(ids.has('tab.newSimulator')).toBe(false)
    expect(ids.has('tab.newBrowser')).toBe(false)
    expect(ids.has('tab.newBrowserSplitRight')).toBe(false)
    expect(ids.has('tab.newAgent.aider')).toBe(false)
    expect(ids.has('tab.newAgent.goose')).toBe(false)
    expect(ids.has('tab.newAgent.cursor')).toBe(false)

    // Active Orch Web actions retained
    expect(ids.has('tab.close')).toBe(true)
    expect(ids.has('tab.newTerminal')).toBe(true)
    expect(ids.has('worktree.quickOpen')).toBe(true)
    expect(ids.has('tab.newAgent.claude')).toBe(true)
    expect(ids.has('tab.newAgent.codex')).toBe(true)

    // Settings search also excludes hidden shortcuts
    const searchTitles = getShortcutsPaneSearchEntries().map((e) => e.title)
    expect(searchTitles).not.toContain('Find in browser')
    expect(searchTitles).not.toContain('Dictation')
    expect(searchTitles).not.toContain('Open plugins')
    expect(searchTitles).not.toContain('New Aider tab')
  })

  it('#10 audits TerminalPane in Orch Web mode: hides Windows Admin, Predictive Echo, Limit, Shell History, Image Drop Previews while preserving xterm.js controls', () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      configurable: true
    })

    // Direct TerminalWindowsAdministratorSection returns null in Orch Web mode even on Windows UA
    const { container: winAdminDom, unmount: unmountWinAdmin } = render(
      <TerminalWindowsAdministratorSection />
    )
    expect(winAdminDom.firstChild).toBeNull()
    unmountWinAdmin()

    const updateSettings = vi.fn()
    const { container } = render(
      <TooltipProvider>
        <TerminalPane
          hostScope={LOCAL_HOST_SCOPE}
          settings={createGlobalSettingsFixture()}
          updateSettings={updateSettings}
          scrollbackMode="preset"
          setScrollbackMode={vi.fn()}
          isLocalWindowsHost={true}
          isWindowsTerminalHost={true}
        />
      </TooltipProvider>
    )

    const text = container.textContent ?? ''
    // Unsupported desktop/daemon rows hidden
    expect(text).not.toContain('Administrator')
    expect(text).not.toContain('Predictive echo')
    expect(text).not.toContain('Terminal limit')
    expect(text).not.toContain('Scope shell history')
    expect(text).not.toContain('Image previews in pane headers')
    expect(text).not.toMatch(/\bOrca\b/i)

    // Real xterm.js settings preserved
    expect(text).toContain('GPU acceleration')
    expect(text).toContain('Scroll speed')
    expect(text).toContain('Scroll to bottom on input')
    expect(text).toContain('Copy on select')
    expect(text).toContain('Scrollback rows')
    expect(text).toContain('Word separators')

    // Terminal cursor appearance & preview prompt use Orch branding
    cleanup()
    const { container: cursorDom } = render(
      <TerminalCursorAppearanceSection
        settings={createGlobalSettingsFixture()}
        updateSettings={updateSettings}
      />
    )
    expect(cursorDom.textContent).not.toMatch(/\bOrca\b/i)
    expect(PREVIEW_BUFFER).toContain('~/orch')
    expect(PREVIEW_BUFFER).not.toContain('~/orca')
  })

  it('#10 audits GitPane in Orch Web mode: keeps local diff/grouping controls and hides unwired desktop Git automation rows', () => {
    const updateSettings = vi.fn()
    const { container } = render(
      <TooltipProvider>
        <GitPane
          settings={createGlobalSettingsFixture()}
          updateSettings={updateSettings}
          writeSourceControlAiSettings={vi.fn(async () => {})}
          displayedGitUsername="alice"
          hostScope={LOCAL_HOST_SCOPE}
        />
      </TooltipProvider>
    )

    const text = container.textContent ?? ''
    // Keeps working Right-Sidebar Git changes controls
    expect(text).toContain('Source control group order')
    expect(text).toContain('Changes first')
    expect(text).toContain('Staged first')
    expect(text).toContain('Default comparison base')
    expect(text).toContain('Repository default')
    expect(text).toContain('Branch upstream')

    // Hides desktop Git automation rows with no Orch backend service
    expect(text).not.toContain('Branch prefix')
    expect(text).not.toContain('Jira')
    expect(text).not.toContain('Keep local')
    expect(text).not.toContain('Auto-rename')
    expect(text).not.toMatch(/\bOrca\b/i)

    // Working control updates settings cleanly
    fireEvent.click(screen.getByRole('radio', { name: 'Staged first' }))
    expect(updateSettings).toHaveBeenCalledWith({ sourceControlGroupOrder: 'staged-first' })
  })
})
