import { useTranslate } from '@/i18n/use-translate'
import React from 'react'
import { Check, ChevronDown, FolderGit2, FolderPlus, GitBranch, Pencil, Trash2 } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useAppStore } from '@/store'
import {
  removeOrchHubProject,
  renameOrchHubProject,
  switchOrchHubProject,
  useOrchHubStore,
  type OrchHubProject
} from '../orch-bridge/orch-hub-store'
import {
  ensureOrchProjectActiveInStore,
  openOrchAgentChatTab,
  requestOpenOrchAddProjectModal
} from './orch-tab-actions'

export function OrchProjectSwitcher(): React.JSX.Element {
  const tr = useTranslate()
  const { projects, activeProject } = useOrchHubStore()

  const handleSelectProject = async (project: OrchHubProject) => {
    const switched = (await switchOrchHubProject(project.id)) ?? project
    const worktreeId = ensureOrchProjectActiveInStore(switched)
    await useAppStore.getState().fetchReposForAllHosts?.({ remoteHosts: 'skip' })
    await useAppStore.getState().fetchWorktrees?.(switched.id, { executionHostId: 'local' })
    const existingTabs = useAppStore.getState().unifiedTabsByWorktree[worktreeId] ?? []
    if (existingTabs.length === 0 && switched.roster.length > 0) {
      openOrchAgentChatTab(switched, switched.roster[0]!, { activate: true })
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="orch-project-switcher"
          aria-label={tr('orch.switcher.switchProjectWorkspace', "Switch project workspace")}
          className="ml-1 inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-md border border-border/70 bg-background/80 px-2 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <span
            aria-hidden
            className={`size-1.5 shrink-0 rounded-full ${
              activeProject?.paused ? 'bg-amber-500' : 'bg-emerald-500'
            }`}
          />
          <span className="truncate">{activeProject?.name ?? tr('orch.switcher.selectProject', "Select Project")}</span>
          {activeProject?.branch ? (
            <span className="hidden items-center gap-0.5 truncate font-mono text-[10px] text-muted-foreground sm:inline-flex">
              <GitBranch className="size-2.5 shrink-0" />
              {activeProject.branch}
            </span>
          ) : null}
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" sideOffset={6} className="w-72">
        <DropdownMenuLabel className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          {tr('orch.switcher.projectsWorkspaces', "Projects & Workspaces")}
        </DropdownMenuLabel>
        {projects.map((project, idx) => {
          const isCurrent = project.id === activeProject?.id
          return (
            <DropdownMenuItem
              key={project.id}
              onSelect={() => void handleSelectProject(project)}
              className="flex items-center justify-between gap-2 py-1.5"
            >
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex items-center gap-1.5">
                  <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate text-[13px] font-medium">{project.name}</span>
                  {project.branch ? (
                    <span className="rounded bg-muted px-1 py-px font-mono text-[10px] text-muted-foreground">
                      {project.branch}
                    </span>
                  ) : null}
                </div>
                <span className="truncate pl-5 font-mono text-[10px] text-muted-foreground">
                  {project.workspace}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {isCurrent ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : null}
                <button
                  type="button"
                  data-testid={`orch-rename-project-${project.id}`}
                  aria-label={tr('orch.switcher.renameProject', 'Rename {{value0}}', { value0: project.name })}
                  onClick={(ev) => {
                    ev.preventDefault()
                    ev.stopPropagation()
                    const next = window.prompt(
                      tr('orch.switcher.renameProjectPrompt', 'Project name'),
                      project.name
                    )
                    if (next && next.trim() && next.trim() !== project.name) {
                      void renameOrchHubProject(project.id, next.trim())
                    }
                  }}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Pencil className="size-3" />
                </button>
                {!isCurrent && idx > 0 ? (
                  <button
                    type="button"
                    aria-label={tr('orch.switcher.removeFromHub', "Remove {{value0}} from hub", { value0: project.name })}
                    onClick={(ev) => {
                      ev.preventDefault()
                      ev.stopPropagation()
                      void removeOrchHubProject(project.id)
                    }}
                    className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="size-3" />
                  </button>
                ) : null}
              </div>
            </DropdownMenuItem>
          )
        })}

        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => requestOpenOrchAddProjectModal()}
          data-testid="orch-add-project-menu-item"
          className="gap-2 text-[13px] font-medium"
        >
          <FolderPlus className="size-3.5" />
          {tr('orch.switcher.addProject', "Add Project…")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
