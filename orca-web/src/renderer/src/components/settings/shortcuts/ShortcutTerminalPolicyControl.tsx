import React, { useId } from 'react'
import type { TerminalShortcutPolicy } from '../../../../../shared/keybindings/types'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsRow } from '../form-controls/SettingsFormControls'
import { useTranslate } from '@/i18n/use-translate'
import { isOrchWeb } from '@/components/settings/orch/is-orch-web'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { isWebBrowserShellMode } from '@/lib/keyboard/shortcut-platform'

function isOrchWebRuntime(): boolean {
  return isOrchWeb() || isWebBrowserShellMode() || isWebClientLocation()
}

export function ShortcutTerminalPolicyControl({
  terminalShortcutPolicy,
  keywords,
  updateSettings
}: {
  terminalShortcutPolicy: TerminalShortcutPolicy
  keywords?: string[]
  updateSettings: (updates: {
    terminalShortcutPolicy?: TerminalShortcutPolicy
  }) => Promise<void> | void
}): React.JSX.Element {
  const t = useTranslate()
  const labelId = useId()
  const orchWeb = isOrchWebRuntime()
  const description = orchWeb
    ? t(
        'orch.settings.shortcuts.terminalPolicyDescription',
        'Let Orch handle workspace shortcuts before the terminal.'
      )
    : t(
        'auto.components.settings.ShortcutTerminalPolicyControl.0f55c6f15c',
        'Choose who handles a shortcut when both Orca and the terminal use it.'
      )
  const appFirstLabel = orchWeb
    ? t('orch.settings.shortcuts.orchFirst', 'Orch-first')
    : t('auto.components.settings.ShortcutTerminalPolicyControl.63308571d8', 'Orca first')

  return (
    <SearchableSetting
      id="terminal-shortcut-policy"
      title={t(
        'auto.components.settings.ShortcutTerminalPolicyControl.7d81bebd89',
        'Terminal shortcuts'
      )}
      description={description}
      keywords={keywords}
      className="max-w-none"
    >
      <SettingsRow
        labelId={labelId}
        label={t(
          'auto.components.settings.ShortcutTerminalPolicyControl.7d81bebd89',
          'Terminal shortcuts'
        )}
        description={
          orchWeb
            ? description
            : t(
                'auto.components.settings.ShortcutTerminalPolicyControl.c43c7ff5f9',
                'Shortcut priority'
              )
        }
        control={
          <Select
            value={terminalShortcutPolicy}
            onValueChange={(value) =>
              void updateSettings({
                terminalShortcutPolicy: value as TerminalShortcutPolicy
              })
            }
          >
            <SelectTrigger className="w-[180px]" aria-labelledby={labelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="orca-first">{appFirstLabel}</SelectItem>
              <SelectItem value="terminal-first">
                {t(
                  'auto.components.settings.ShortcutTerminalPolicyControl.0762983d13',
                  'Terminal first'
                )}
              </SelectItem>
            </SelectContent>
          </Select>
        }
      />
    </SearchableSetting>
  )
}
