import { isFloatingWorkspaceKeybindingActionId } from '../../../../../shared/settings/floating-workspace-cohort'
import { KEYBINDING_DEFINITIONS } from '../../../../../shared/keybindings/definitions'
import { isOrchWebHiddenKeybindingActionId } from '../../../../../shared/keybindings/web-defaults'
import type { SettingsSearchEntry } from '../search/settings-search'
import { translate } from '@/i18n/i18n'
import { searchKeywords } from '../search/settings-search-keywords'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { localizeKeybindingDefinition } from './keybinding-title-copy'
import { isOrchWeb } from '@/components/settings/orch/is-orch-web'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { isWebBrowserShellMode } from '@/lib/keyboard/shortcut-platform'

function isOrchWebRuntime(): boolean {
  return isOrchWeb() || isWebBrowserShellMode() || isWebClientLocation()
}

export function getTerminalShortcutPolicySearchEntry(): SettingsSearchEntry {
  const orchWeb = isOrchWebRuntime()
  return {
    title: translate('auto.components.settings.shortcuts.search.d6b5c7dd6d', 'Terminal shortcuts'),
    description: orchWeb
      ? translate(
          'orch.settings.shortcuts.terminalPolicyDescription',
          'Let Orch handle workspace shortcuts before the terminal.'
        )
      : translate(
          'auto.components.settings.shortcuts.search.ebd7d81e1d',
          'Choose who handles a shortcut when both Orca and the terminal use it.'
        ),
    keywords: searchKeywords([
      ['auto.components.settings.shortcuts.search.ca6a0c2df7', 'shortcut'],
      ['auto.components.settings.shortcuts.search.0ecba9aa5f', 'keyboard'],
      ['auto.components.settings.shortcuts.search.7e3fc707aa', 'terminal'],
      ['auto.components.settings.shortcuts.search.7f1b38f59a', 'tui'],
      ['auto.components.settings.shortcuts.search.f1adebbe8c', 'shell'],
      ['auto.components.settings.shortcuts.search.0f8cb15582', 'agent'],
      ['auto.components.settings.shortcuts.search.0ecfc47434', 'conflict'],
      orchWeb
        ? ['orch.settings.shortcuts.search.orchFirst', 'orch-first']
        : ['auto.components.settings.shortcuts.search.afda131738', 'orca first'],
      ['auto.components.settings.shortcuts.search.4811a8264a', 'terminal first']
    ])
  }
}

const getShortcutDefinitionSearchEntries = createLocalizedCatalog(() =>
  KEYBINDING_DEFINITIONS.map(localizeKeybindingDefinition).map((item) => ({
    actionId: item.id,
    searchEntry: {
      title: item.title,
      description: translate(
        'auto.components.settings.shortcuts.search.groupShortcut',
        '{{value0}} shortcut',
        { value0: item.group }
      ),
      keywords: [...item.searchKeywords]
    }
  }))
)

export function getShortcutsPaneSearchEntries(options?: {
  includeManagedBrowser?: boolean
  includeMobileEmulator?: boolean
  /** Fail-closed: inactive floating actions have no rows, so search must not find them. */
  includeFloatingWorkspace?: boolean
  /** New profiles have no Workspace board, so its shortcut is neither listed nor found. */
  includeWorkspaceBoard?: boolean
}): SettingsSearchEntry[] {
  const orchWeb = isOrchWebRuntime()
  const includeManagedBrowser = !orchWeb && options?.includeManagedBrowser !== false
  const includeMobileEmulator = !orchWeb && options?.includeMobileEmulator !== false
  const includeFloatingWorkspace = !orchWeb && options?.includeFloatingWorkspace === true
  const includeWorkspaceBoard = options?.includeWorkspaceBoard !== false
  return [
    ...getShortcutDefinitionSearchEntries()
      .filter(
        ({ actionId }) =>
          (!orchWeb || !isOrchWebHiddenKeybindingActionId(actionId)) &&
          (includeManagedBrowser ||
            (actionId !== 'tab.newBrowser' && actionId !== 'tab.newBrowserSplitRight')) &&
          (includeMobileEmulator || actionId !== 'tab.newSimulator') &&
          (includeFloatingWorkspace || !isFloatingWorkspaceKeybindingActionId(actionId)) &&
          (includeWorkspaceBoard || actionId !== 'workspace.openBoard')
      )
      .map(({ searchEntry }) => searchEntry),
    getTerminalShortcutPolicySearchEntry()
  ]
}
