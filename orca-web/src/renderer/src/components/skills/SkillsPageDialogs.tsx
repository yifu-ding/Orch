import type { DiscoveredSkill } from '../../../../shared/skills/discovery/skills'

/**
 * Multi-skill Bundle share-package and remote link install dialogs are hidden in Orch mode.
 */
export function SkillsPageDialogs(_props: {
  shareSkills?: DiscoveredSkill[]
  installLink?: string
  installOpen?: boolean
  managementOpen?: boolean
  onCloseShare?: () => void
  onInstallOpenChange?: (open: boolean) => void
  onManagementOpenChange?: (open: boolean) => void
}): React.JSX.Element | null {
  return null
}
