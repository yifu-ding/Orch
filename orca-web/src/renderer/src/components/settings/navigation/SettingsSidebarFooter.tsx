import { isOrchWeb } from '@/components/settings/orch/is-orch-web'
import { Folders } from 'lucide-react'
import { PROJECT_SETTINGS_SECTION_ID } from './settings-navigation-types'
import { useTranslate } from '@/i18n/use-translate'
import type { SettingsSetupGuideProgress } from '../setup-guide/settings-setup-guide-progress'

export function SettingsSidebarFooter({
  pinnedPages,
  count,
  activeSectionId,
  progress: _progress,
  onSelect,
  onPreload,
  navItemClassName
}: {
  /** Pages pinned above Projects, such as Usage & accounts. */
  pinnedPages?: React.ReactNode
  count: number
  activeSectionId: string
  progress: SettingsSetupGuideProgress | null
  onSelect: (sectionId: string) => void
  onPreload?: (sectionId: string) => void
  navItemClassName: (active: boolean) => string
}): React.JSX.Element {
  const t = useTranslate()
  if (isOrchWeb()) return <></>
  const projectsActive = activeSectionId === PROJECT_SETTINGS_SECTION_ID
  return (
    <div className="flex shrink-0 flex-col gap-0.5 border-t border-worktree-sidebar-border px-3 py-2">
      {pinnedPages}
      <button
        type="button"
        aria-current={projectsActive ? 'page' : undefined}
        data-current={projectsActive ? 'true' : undefined}
        onPointerEnter={() => onPreload?.(PROJECT_SETTINGS_SECTION_ID)}
        onFocus={() => onPreload?.(PROJECT_SETTINGS_SECTION_ID)}
        onClick={() => onSelect(PROJECT_SETTINGS_SECTION_ID)}
        className={navItemClassName(projectsActive)}
      >
        <Folders className="size-4 shrink-0" />
        <span className="wrap-anywhere">
          {t('settings.breadcrumb.projectSettings', 'Project Settings')}
        </span>
        <span className="ml-auto text-xs tabular-nums text-worktree-sidebar-foreground/65">
          {count}
        </span>
      </button>
    </div>
  )
}
