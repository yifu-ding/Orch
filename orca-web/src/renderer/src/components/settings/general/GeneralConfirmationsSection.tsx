import type { SettingsSearchEntry } from '../search/settings-search'
import { getGeneralConfirmationSearchEntries } from './general-confirmations-search'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { isOrchWeb } from '@/components/settings/orch/is-orch-web'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { matchesSettingsSearch } from '../search/settings-search'

export function GeneralConfirmationsSection({
  settings,
  updateSettings
}: {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
}): React.JSX.Element | null {
  const t = useTranslate()
  const query = useAppStoreKey('settingsSearchQuery')
  const orchWeb = isOrchWeb() || isWebClientLocation()
  const entries = getGeneralConfirmationSearchEntries()
  const desktopRows: (SettingsSearchEntry & { id?: string; checked: boolean; onChange: () => void })[] =
    orchWeb
      ? []
      : [
          {
            ...entries.running,
            checked: !settings.skipCloseTerminalWithRunningProcessConfirm,
            onChange: () =>
              updateSettings({
                skipCloseTerminalWithRunningProcessConfirm:
                  !settings.skipCloseTerminalWithRunningProcessConfirm
              })
          },
          {
            ...entries.workspace,
            checked: !settings.skipDeleteWorktreeConfirm,
            onChange: () =>
              updateSettings({ skipDeleteWorktreeConfirm: !settings.skipDeleteWorktreeConfirm })
          },
          {
            ...entries.automation,
            checked: !settings.skipDeleteAutomationConfirm,
            onChange: () =>
              updateSettings({ skipDeleteAutomationConfirm: !settings.skipDeleteAutomationConfirm })
          },
          {
            ...entries.chat,
            checked: !settings.skipDeleteChatConfirm,
            onChange: () =>
              updateSettings({ skipDeleteChatConfirm: !settings.skipDeleteChatConfirm })
          },
          {
            ...entries.artifact,
            checked: !settings.skipDeleteArtifactConfirm,
            onChange: () =>
              updateSettings({ skipDeleteArtifactConfirm: !settings.skipDeleteArtifactConfirm })
          },
          {
            ...entries.phone,
            checked: !settings.skipRemovePhoneConfirm,
            onChange: () =>
              updateSettings({ skipRemovePhoneConfirm: !settings.skipRemovePhoneConfirm })
          }
        ]
  const rows: (SettingsSearchEntry & { id?: string; checked: boolean; onChange: () => void })[] = [
    {
      ...entries.pinned,
      checked: settings.confirmClosePinnedTab ?? true,
      onChange: () =>
        updateSettings({ confirmClosePinnedTab: !(settings.confirmClosePinnedTab ?? true) })
    },
    ...desktopRows
  ].filter((row) => matchesSettingsSearch(query, row))
  if (rows.length === 0) {
    return null
  }
  return (
    <SettingsGroup title={t('settings.general.confirmations.title', 'Confirmations')}>
      {rows.map((row) => (
        <SearchableSetting
          key={row.id ?? row.title}
          id={row.id}
          title={row.title}
          description={row.description}
          keywords={row.keywords}
        >
          <SettingsSwitchRow
            label={row.title}
            description={orchWeb ? undefined : row.description}
            checked={row.checked}
            onChange={row.onChange}
          />
        </SearchableSetting>
      ))}
    </SettingsGroup>
  )
}
