import { useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import {
  DEFAULT_NATIVE_CHAT_CODE_FONT_SIZE,
  DEFAULT_NATIVE_CHAT_FONT_SIZE,
  DEFAULT_NATIVE_CHAT_LINE_HEIGHT,
  MAX_NATIVE_CHAT_CODE_FONT_SIZE,
  MAX_NATIVE_CHAT_FONT_SIZE,
  MAX_NATIVE_CHAT_LINE_HEIGHT,
  MIN_NATIVE_CHAT_CODE_FONT_SIZE,
  MIN_NATIVE_CHAT_FONT_SIZE,
  MIN_NATIVE_CHAT_LINE_HEIGHT,
  normalizeNativeChatAppearanceSettings,
  resetNativeChatAppearanceSettings,
  resolveNativeChatAppearanceSettings,
  type NativeChatAppearanceSettings
} from '../../../../../../shared/native-chat/settings/native-chat-appearance-settings'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { formatPrimaryShortcutLabel } from '@/lib/keyboard/useShortcutLabel'
import { useTranslate } from '@/i18n/use-translate'
import { AppearanceChatContrastControls } from './AppearanceChatContrastControls'
import { ChatFontFamilySetting } from './ChatFontFamilySetting'
import { Button } from '../../../ui/button'
import { Input } from '../../../ui/input'
import { SearchableSetting } from '../../section-layout/SearchableSetting'
import {
  NumberField,
  SettingsRow,
  SettingsSegmentedControl
} from '../../form-controls/SettingsFormControls'
import { SettingsDisabledControlTooltip } from '../../form-controls/SettingsDisabledControlTooltip'
import {
  chatTerminalControlledHint,
  chatTerminalControlledTooltip,
  getChatAppearanceEntriesByKey,
  getChatWidthOptions
} from './chat-appearance-search'
import { writeNativeChatAppearance } from '../../../native-chat/appearance/native-chat-appearance-write'
import type { GlobalSettings } from '../../../../../../shared/settings/global-settings-types'

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function ChatFontSizeStepperField({
  label,
  description,
  value,
  defaultValue,
  min,
  max,
  disabled,
  disabledReason,
  suffix,
  decreaseLabel,
  increaseLabel,
  onChange
}: {
  label: string
  description?: string
  value: number
  defaultValue?: number
  min: number
  max: number
  disabled?: boolean
  disabledReason?: string
  suffix: string
  decreaseLabel: string
  increaseLabel: string
  onChange: (value: number) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [draft, setDraft] = useState<string | null>(null)
  const commitDraft = (): void => {
    if (disabled || draft === null) {
      setDraft(null)
      return
    }
    const parsed = Number.parseInt(draft.trim(), 10)
    const next = Number.isNaN(parsed) ? value : clampInt(parsed, min, max)
    if (next !== value) {
      onChange(next)
    }
    setDraft(null)
  }

  return (
    <SettingsRow
      label={label}
      description={
        description || defaultValue !== undefined ? (
          <>
            {description}
            {defaultValue !== undefined ? (
              <span className="ml-1 text-muted-foreground/70">
                {t('auto.components.settings.SettingsFormControls.b661b034ec', '· Default:')}{' '}
                {defaultValue}
              </span>
            ) : null}
          </>
        ) : undefined
      }
      control={
        <SettingsDisabledControlTooltip reason={disabled ? disabledReason : undefined}>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              onClick={() => {
                setDraft(null)
                onChange(clampInt(value - 1, min, max))
              }}
              disabled={disabled || value <= min}
              aria-label={decreaseLabel}
            >
              <Minus className="size-3" />
            </Button>
            <Input
              type="number"
              disabled={disabled}
              min={min}
              max={max}
              aria-label={label}
              value={draft ?? value}
              onChange={(e) => {
                setDraft(e.target.value)
                const parsed = Number.parseInt(e.target.value, 10)
                if (!Number.isNaN(parsed) && parsed === clampInt(parsed, min, max)) {
                  onChange(parsed)
                }
              }}
              onBlur={commitDraft}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitDraft()
                }
              }}
              className="number-input-clean w-14 text-center tabular-nums"
            />
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              onClick={() => {
                setDraft(null)
                onChange(clampInt(value + 1, min, max))
              }}
              disabled={disabled || value >= max}
              aria-label={increaseLabel}
            >
              <Plus className="size-3" />
            </Button>
            <span className="shrink-0 text-xs text-muted-foreground">{suffix}</span>
          </div>
        </SettingsDisabledControlTooltip>
      }
    />
  )
}

export type AppearanceChatSectionProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
  forceVisiblePrimary?: boolean
  fontSuggestions?: string[]
  onRequestFontSuggestions?: () => void
}

export function AppearanceChatSection({
  settings,
  updateSettings,
  fontSuggestions,
  onRequestFontSuggestions,
  forceVisiblePrimary = false
}: AppearanceChatSectionProps): React.JSX.Element {
  const t = useTranslate()
  const appearance = resolveNativeChatAppearanceSettings(settings.nativeChatAppearance)
  const matching = appearance.matchTerminalInterface
  const keybindings = useAppStoreKey('keybindings')
  const increase = formatPrimaryShortcutLabel('zoom.in', keybindings)
  const decrease = formatPrimaryShortcutLabel('zoom.out', keybindings)
  const entries = getChatAppearanceEntriesByKey({ increase, decrease }, t)
  const update = (updates: NativeChatAppearanceSettings): void => {
    void writeNativeChatAppearance(
      (current) => normalizeNativeChatAppearanceSettings({ ...current, ...updates }),
      updateSettings
    )
  }
  return (
    <>
      <AppearanceChatContrastControls
        appearance={appearance}
        onChange={update}
        forceVisiblePrimary={forceVisiblePrimary}
      />
      <ChatFontFamilySetting
        settings={settings}
        onChange={(fontFamily) => update({ fontFamily })}
        fontSuggestions={fontSuggestions}
        onRequestFontSuggestions={onRequestFontSuggestions}
        forceVisible={forceVisiblePrimary}
      />
      <SearchableSetting
        id={entries.textSize.targetSectionId}
        {...entries.textSize}
        forceVisible={forceVisiblePrimary}
      >
        <ChatFontSizeStepperField
          label={entries.textSize.title}
          description={matching ? chatTerminalControlledHint(t) : entries.textSize.description}
          value={appearance.fontSize}
          defaultValue={matching ? undefined : DEFAULT_NATIVE_CHAT_FONT_SIZE}
          disabled={matching}
          disabledReason={chatTerminalControlledTooltip(t)}
          min={MIN_NATIVE_CHAT_FONT_SIZE}
          max={MAX_NATIVE_CHAT_FONT_SIZE}
          suffix={t('settings.appearance.chat.pixels', 'px')}
          decreaseLabel={t('settings.appearance.chat.textSize.decrease', 'Decrease text size')}
          increaseLabel={t('settings.appearance.chat.textSize.increase', 'Increase text size')}
          onChange={(fontSize) => update({ fontSize })}
        />
      </SearchableSetting>
      <SearchableSetting
        id={entries.codeTextSize.targetSectionId}
        {...entries.codeTextSize}
        forceVisible={forceVisiblePrimary}
      >
        <ChatFontSizeStepperField
          label={entries.codeTextSize.title}
          description={matching ? chatTerminalControlledHint(t) : entries.codeTextSize.description}
          value={appearance.codeFontSize}
          defaultValue={matching ? undefined : DEFAULT_NATIVE_CHAT_CODE_FONT_SIZE}
          disabled={matching}
          disabledReason={chatTerminalControlledTooltip(t)}
          min={MIN_NATIVE_CHAT_CODE_FONT_SIZE}
          max={MAX_NATIVE_CHAT_CODE_FONT_SIZE}
          suffix={t('settings.appearance.chat.pixels', 'px')}
          decreaseLabel={t(
            'settings.appearance.chat.codeTextSize.decrease',
            'Decrease code text size'
          )}
          increaseLabel={t(
            'settings.appearance.chat.codeTextSize.increase',
            'Increase code text size'
          )}
          onChange={(codeFontSize) => update({ codeFontSize })}
        />
      </SearchableSetting>
      <SearchableSetting
        id={entries.lineHeight.targetSectionId}
        {...entries.lineHeight}
        forceVisible={forceVisiblePrimary}
      >
        <NumberField
          label={entries.lineHeight.title}
          description={entries.lineHeight.description}
          value={appearance.lineHeight}
          defaultValue={DEFAULT_NATIVE_CHAT_LINE_HEIGHT}
          min={MIN_NATIVE_CHAT_LINE_HEIGHT}
          max={MAX_NATIVE_CHAT_LINE_HEIGHT}
          step={0.1}
          placeholder={`${MIN_NATIVE_CHAT_LINE_HEIGHT}-${MAX_NATIVE_CHAT_LINE_HEIGHT}`}
          onChange={(lineHeight) => update({ lineHeight })}
        />
      </SearchableSetting>
      <SearchableSetting
        id={entries.width.targetSectionId}
        {...entries.width}
        forceVisible={forceVisiblePrimary}
      >
        <SettingsRow
          label={entries.width.title}
          description={entries.width.description}
          control={
            <SettingsSegmentedControl
              value={appearance.width}
              onChange={(width) => update({ width })}
              options={getChatWidthOptions(t)}
              ariaLabel={entries.width.title}
            />
          }
        />
      </SearchableSetting>
      <SearchableSetting
        id={entries.reset.targetSectionId}
        {...entries.reset}
        forceVisible={forceVisiblePrimary}
      >
        <SettingsRow
          label={entries.reset.title}
          description={entries.reset.description}
          control={
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void writeNativeChatAppearance(resetNativeChatAppearanceSettings, updateSettings)
              }
            >
              {t('settings.appearance.chat.reset', 'Reset')}
            </Button>
          }
        />
      </SearchableSetting>
    </>
  )
}
