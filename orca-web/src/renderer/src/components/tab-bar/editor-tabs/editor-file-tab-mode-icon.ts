import {
  Columns2,
  Eye,
  GitCompareArrows,
  GitGraph,
  GitPullRequest,
  Kanban,
  ListChecks,
  Network,
  ScrollText,
  ShieldAlert,
  Smartphone,
  type LucideIcon
} from 'lucide-react'
import type { EditorFileTabProps } from './editor-file-tab-props'

// Why: simulator tabs reuse this chrome with a synthetic path an icon theme would map to its file icon.
export function getEditorFileTabModeIcon(
  file: Pick<EditorFileTabProps['file'], 'mode' | 'language'>
): LucideIcon | null {
  return file.mode === 'git-graph'
    ? GitGraph
    : file.mode === 'pull-request'
      ? GitPullRequest
      : file.mode === 'conflict-review'
        ? ShieldAlert
        : file.mode === 'check-details'
          ? ListChecks
          : file.mode === 'diff'
            ? GitCompareArrows
            : file.mode === 'markdown-preview'
              ? Eye
              : file.language === 'simulator'
                ? Smartphone
                : file.language === 'orch-view-board'
                  ? Kanban
                  : file.language === 'orch-view-rubrics'
                    ? Network
                    : file.language === 'orch-view-mirror'
                      ? Columns2
                      : file.language === 'orch-view-log'
                        ? ScrollText
                        : null
}
