import { useMemo } from 'react'
import {
  ChevronRight,
  FolderPlus,
  Kanban,
  MessageSquare,
  Network,
  SlidersHorizontal,
  Sparkles,
  TerminalSquare
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import {
  focusOrOpenOrchPrimaryChatTab,
  openOrchCenterViewTab,
  openOrchInspectorSidebar,
  openOrchTerminalTab,
  requestOpenOrchAddProjectModal
} from '@/web/orch-ui/orch-tab-actions'
import { LANDING_ACTION_BUTTON_CLASS, LandingBrand } from './landing-layout'

export default function Landing({
  header
}: {
  header?: React.ReactNode
} = {}): React.JSX.Element {
  const t = useTranslate()
  const hub = useOrchHubStore()
  const targetProject = hub.activeProject ?? hub.projects[0] ?? null
  const hasProjects = targetProject !== null
  const hasManager = useMemo(
    () =>
      Boolean(
        targetProject?.roster.some((member) => member.role === 'manager' || member.id === 'manager')
      ),
    [targetProject]
  )

  const chatActionLabel = hasManager
    ? t('orch.landing.openManagerChat', 'Open Manager Chat')
    : t('orch.landing.openTeamChat', 'Open Team Chat')
  const inspectorActionLabel = t('orch.landing.openInspector', 'Inspector')
  const boardActionLabel = t('orch.landing.openAssignmentBoard', 'Open Assignment Board')
  const rubricsActionLabel = t('orch.landing.openRubrics', 'Open Rubrics')
  const terminalActionLabel = t('orch.landing.openTerminal', 'Open Terminal')
  const skillsActionLabel = t('orch.landing.openSkills', 'Open Skills')

  const quickEntries = useMemo(() => {
    if (!targetProject) return []
    return [
      {
        id: 'board',
        label: boardActionLabel,
        icon: Kanban,
        onClick: () => openOrchCenterViewTab('board', { project: targetProject })
      },
      {
        id: 'rubrics',
        label: rubricsActionLabel,
        icon: Network,
        onClick: () => openOrchCenterViewTab('rubrics', { project: targetProject })
      },
      {
        id: 'terminal',
        label: terminalActionLabel,
        icon: TerminalSquare,
        onClick: () => openOrchTerminalTab(targetProject)
      },
      {
        id: 'skills',
        label: skillsActionLabel,
        icon: Sparkles,
        onClick: () => useAppStore.getState().setActiveView('skills')
      }
    ]
  }, [
    boardActionLabel,
    rubricsActionLabel,
    skillsActionLabel,
    targetProject,
    terminalActionLabel
  ])

  return (
    <div
      data-testid="orch-landing"
      className="absolute inset-0 @container grid grid-cols-1 grid-rows-[1fr_auto_1fr] justify-items-center scrollbar-sleek overflow-auto bg-background wrap-anywhere"
    >
      <div className="row-start-2 w-full min-w-0 max-w-lg px-6 @max-xs:px-2">
        <div className="flex flex-col items-center gap-4 py-8 @max-xs:gap-3 @max-xs:py-4">
          {header}
          <LandingBrand />

          <p className="text-sm text-muted-foreground text-center">
            {hasProjects
              ? t(
                  'orch.landing.selectActionHint',
                  'Open a workspace view or select an agent from the Team Roster.'
                )
              : t('orch.landing.addProjectHint', 'Add a project to get started.')}
          </p>

          {hasProjects ? (
            <>
              <div
                data-testid="orch-landing-primary-actions"
                className="flex max-w-full flex-wrap items-center justify-center gap-2.5 @max-xs:w-full @max-xs:flex-col"
              >
                <button
                  type="button"
                  data-testid="orch-landing-open-chat"
                  className={LANDING_ACTION_BUTTON_CLASS}
                  onClick={() => focusOrOpenOrchPrimaryChatTab(targetProject)}
                >
                  <MessageSquare className="size-3.5" />
                  {chatActionLabel}
                </button>

                <button
                  type="button"
                  data-testid="orch-landing-open-inspector"
                  className={LANDING_ACTION_BUTTON_CLASS}
                  onClick={() => openOrchInspectorSidebar()}
                >
                  <SlidersHorizontal className="size-3.5" />
                  {inspectorActionLabel}
                </button>
              </div>

              <div
                data-testid="orch-landing-quick-entries"
                className="mt-4 w-full max-w-xs space-y-1 @max-xs:mt-2"
              >
                {quickEntries.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    data-testid={`orch-landing-entry-${entry.id}`}
                    onClick={entry.onClick}
                    className="group flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground cursor-pointer"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2 truncate">
                      <entry.icon className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
                      <span className="truncate">{entry.label}</span>
                    </span>
                    <ChevronRight className="size-3.5 shrink-0 opacity-50 transition-opacity group-hover:opacity-100" />
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="flex max-w-full flex-wrap items-center justify-center gap-2.5 @max-xs:w-full @max-xs:flex-col">
              <button
                type="button"
                data-testid="orch-landing-add-project"
                className={LANDING_ACTION_BUTTON_CLASS}
                onClick={() => requestOpenOrchAddProjectModal()}
              >
                <FolderPlus className="size-3.5" />
                {t('orch.landing.addProject', 'Add Project')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
