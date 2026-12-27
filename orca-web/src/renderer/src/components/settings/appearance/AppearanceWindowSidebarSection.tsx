import type React from 'react'

import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { TilingModeRestartBanner } from './TilingModeRestartBanner'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { isOrchWeb } from '@/components/settings/orch/is-orch-web'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsGroupDisclosure } from '../section-layout/SettingsGroupDisclosure'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { getLayoutEntries } from './appearance-search'
import { getSidebarEntries, getSwapLeftAndRightPanelsEntry } from './appearance-sidebar-search'

import { LeftSidebarAppearanceSetting } from './LeftSidebarAppearanceSetting'
import { AppearanceFileExplorerSettings } from './AppearanceFileExplorerSettings'
import { AppearanceSidebarAdvancedSettings } from './AppearanceSidebarAdvancedSettings'
import { AppearanceStatusBarSetting } from './AppearanceStatusBarSetting'
import { WorktreeCardStyleSetting } from './WorktreeCardStyleSetting'

import {
  matchesSettingsSearch,
  normalizeSettingsSearchQuery,
  type SettingsSearchEntry
} from '../search/settings-search'
import { SidebarSectionsSetting } from './SidebarSectionsSetting'
import { AppRailExperimentalSetting } from '../../app-rail/AppRailExperimentalSetting'

type AppearanceWindowSidebarSectionProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
  tilingWindowModeEntry?: SettingsSearchEntry
  /** Absent unless Tinted was on during this Settings visit. */
  leftSidebarAppearanceEntry?: SettingsSearchEntry
  worktreeCardStyleEntry?: SettingsSearchEntry
  /** Absent when the drawn cards ignore the layout. */
  workspaceCardLayoutEntry?: SettingsSearchEntry
  forceVisiblePrimary?: boolean
}

/** Window & Sidebar appearance section: sidebar/chrome appearance, status bar controls, and layout advanced settings. */
export function AppearanceWindowSidebarSection({
  settings,
  updateSettings,
  tilingWindowModeEntry,
  leftSidebarAppearanceEntry,
  worktreeCardStyleEntry,
  workspaceCardLayoutEntry,
  forceVisiblePrimary = false
}: AppearanceWindowSidebarSectionProps): React.JSX.Element {
  const t = useTranslate()
  const orchWeb = isOrchWeb() || isWebClientLocation()
  const searchQuery = useAppStoreKey('settingsSearchQuery')
  const isSearching = normalizeSettingsSearchQuery(searchQuery).length > 0
  const sidebarEntries = getSidebarEntries(t)
  const swapPanelsEntry = getSwapLeftAndRightPanelsEntry()
  const layoutEntries = getLayoutEntries(t)
  const sidebarAdvancedMatches =
    !orchWeb &&
    matchesSettingsSearch(searchQuery, [
      ...(workspaceCardLayoutEntry ? [workspaceCardLayoutEntry] : []),
      ...sidebarEntries
    ])
  const fileExplorerAdvancedMatches = matchesSettingsSearch(searchQuery, layoutEntries)
  const showSidebarAdvanced = !orchWeb && (!isSearching || sidebarAdvancedMatches)
  const showFileExplorerAdvanced = !isSearching || fileExplorerAdvancedMatches
  const showAdvanced = showSidebarAdvanced || showFileExplorerAdvanced
  const hasNativeTitleBarOverlay = window.api?.ui?.hasNativeTitleBarOverlay
  const tilingModeRestartPending =
    typeof hasNativeTitleBarOverlay === 'boolean' &&
    (settings.linuxTilingWindowMode === true) !== !hasNativeTitleBarOverlay

  return (
    <>
      {tilingWindowModeEntry && (
        <SearchableSetting
          {...tilingWindowModeEntry}
          className="space-y-2"
          forceVisible={forceVisiblePrimary}
        >
          <SettingsSwitchRow
            label={tilingWindowModeEntry.title}
            description={tilingWindowModeEntry.description}
            checked={settings.linuxTilingWindowMode === true}
            onChange={() =>
              updateSettings({ linuxTilingWindowMode: settings.linuxTilingWindowMode !== true })
            }
          />
          {tilingModeRestartPending ? <TilingModeRestartBanner /> : null}
        </SearchableSetting>
      )}
      {leftSidebarAppearanceEntry ? (
        <SearchableSetting
          {...leftSidebarAppearanceEntry}
          className="space-y-2"
          forceVisible={forceVisiblePrimary}
        >
          <LeftSidebarAppearanceSetting settings={settings} updateSettings={updateSettings} />
        </SearchableSetting>
      ) : null}

      {orchWeb ? null : (
        <SidebarSectionsSetting
          settings={settings}
          updateSettings={updateSettings}
          forceVisible={forceVisiblePrimary}
        />
      )}

      <AppRailExperimentalSetting
        settings={settings}
        updateSettings={updateSettings}
        forceVisible={forceVisiblePrimary}
      />

      <SearchableSetting
        {...swapPanelsEntry}
        className="space-y-2"
        forceVisible={forceVisiblePrimary}
      >
        <SettingsSwitchRow
          label={swapPanelsEntry.title}
          description={orchWeb ? undefined : swapPanelsEntry.description}
          checked={settings.swapLeftAndRightPanels === true}
          onChange={() =>
            updateSettings({ swapLeftAndRightPanels: settings.swapLeftAndRightPanels !== true })
          }
        />
      </SearchableSetting>

      {!orchWeb && worktreeCardStyleEntry ? (
        <WorktreeCardStyleSetting
          entry={worktreeCardStyleEntry}
          settings={settings}
          updateSettings={updateSettings}
          forceVisible={forceVisiblePrimary}
        />
      ) : null}

      <AppearanceStatusBarSetting forceVisible={forceVisiblePrimary} />

      {showAdvanced ? (
        <SettingsGroupDisclosure>
          {showSidebarAdvanced ? (
            <AppearanceSidebarAdvancedSettings
              settings={settings}
              updateSettings={updateSettings}
              workspaceCardLayoutEntry={workspaceCardLayoutEntry}
            />
          ) : null}

          {showFileExplorerAdvanced ? (
            <AppearanceFileExplorerSettings settings={settings} updateSettings={updateSettings} />
          ) : null}
        </SettingsGroupDisclosure>
      ) : null}
    </>
  )
}
