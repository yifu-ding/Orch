import {
  Activity,
  Files,
  GitBranch,
  House,
  ListChecks,
  MessagesSquare,
  Plug,
  SlidersHorizontal,
  Users,
  Workflow
} from 'lucide-react'
import type { Translate } from '@/i18n/use-translate'
import { AgentSessionHistoryIcon } from './agent-session-history-icon'
import type { ActivityBarItem } from './activity-bar-buttons'

export function getDefaultRightSidebarActivityItems({
  t,
  explorerShortcut,
  sourceControlShortcut,
  checksShortcut,
  portsShortcut,
  isBot = false,
  showsHomeTab = isBot,
  needsYou = 0,
  connectorsNeedingOwner = 0,
  showsPeopleTab = false
}: {
  t: Translate
  explorerShortcut: string
  sourceControlShortcut: string
  checksShortcut: string
  portsShortcut: string
  isBot?: boolean
  showsHomeTab?: boolean
  needsYou?: number
  connectorsNeedingOwner?: number
  /** The owner's window on the host of a shared-capable agent: who has access, and their workspaces. */
  showsPeopleTab?: boolean
}): ActivityBarItem[] {
  return [
    {
      id: 'explorer',
      icon: Files,
      title: isBot
        ? t('bots.files.tab', 'Files')
        : t('auto.components.right.sidebar.index.8bc2bbc3a0', 'Explorer'),
      shortcut: explorerShortcut === 'Unassigned' ? '' : explorerShortcut,
      onBotPage: true,
      labeledTab: isBot
    },
    {
      id: 'source-control',
      icon: GitBranch,
      title: t('auto.components.right.sidebar.index.0314901467', 'Git Changes'),
      shortcut: sourceControlShortcut === 'Unassigned' ? '' : sourceControlShortcut
    },
    {
      id: 'orch-inspector',
      icon: SlidersHorizontal,
      title: t('orch.rightSidebar.inspector', 'Inspector'),
      shortcut: ''
    }
  ]
}
