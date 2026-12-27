import { useTranslate } from '@/i18n/use-translate'
import React, { useCallback, useEffect, useState } from 'react'
import { Folder, FolderGit2, CornerLeftUp, Sparkles } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import { OrchCompactButton, OrchCompactFooter } from './orch-ui-primitives'
import {
  addOrchHubProject,
  browseOrchHubDirectory,
  switchOrchHubProject,
  type OrchBrowseDirEntry
} from '../orch-bridge/orch-hub-store'
import { sendOrchCommand } from '../orch-bridge/orch-url'
import {
  needsOrchProjectSetup,
  requestOpenOrchProjectSetup
} from './OrchProjectSetupCard'
import {
  OPEN_ORCH_ADD_PROJECT_EVENT,
  openOrchAgentChatTab
} from './orch-tab-actions'

export function OrchAddProjectModal(): React.JSX.Element {
  const tr = useTranslate()
  const [open, setOpen] = useState(false)
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState('')
  const [pathInput, setPathInput] = useState('')
  const [goal, setGoal] = useState('')
  const [projectName, setProjectName] = useState('')
  const [entries, setEntries] = useState<OrchBrowseDirEntry[]>([])
  const [browsing, setBrowsing] = useState(false)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadDirectory = useCallback(async (targetPath?: string) => {
    setBrowsing(true)
    setError(null)
    try {
      const res = await browseOrchHubDirectory(targetPath)
      setCurrentPath(res.path || targetPath || '/')
      setParentPath(res.parent || '')
      setPathInput(res.path || targetPath || '/')
      setEntries(Array.isArray(res.entries) ? res.entries : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBrowsing(false)
    }
  }, [])

  useEffect(() => {
    const onOpenRequest = () => {
      setOpen(true)
      setProjectName('')
      setGoal('')
      setError(null)
      void loadDirectory(currentPath || undefined)
    }
    window.addEventListener(OPEN_ORCH_ADD_PROJECT_EVENT, onOpenRequest)
    return () => window.removeEventListener(OPEN_ORCH_ADD_PROJECT_EVENT, onOpenRequest)
  }, [currentPath, loadDirectory])

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    const target = pathInput.trim() || currentPath.trim()
    if (!target) {
      setError(tr('orch.projects.selectOrEnterAWorkspaceDirectory', "Select or enter a workspace directory path."))
      return
    }
    setAdding(true)
    setError(null)
    try {
      const added = await addOrchHubProject(target, projectName.trim() || undefined, goal)
      await switchOrchHubProject(added.id)
      const effectiveProject = {
        ...added,
        goal: added.goal?.trim() ? added.goal : goal
      }
      // Only trigger first-time Project Setup at creation/attach time for brand-new or uninitialized projects.
      const needsSetup =
        added.roster.length === 0 ||
        !added.has_orch_run ||
        needsOrchProjectSetup(effectiveProject)
      if (needsSetup) {
        if (!added.paused && added.has_orch_run) {
          void sendOrchCommand('PauseRun', {}, added.id).catch(() => {})
        }
        requestOpenOrchProjectSetup(added.id)
      }
      const firstMember =
        added.roster.find((m) => m.role === 'manager') ?? added.roster[0]
      if (firstMember) {
        openOrchAgentChatTab(added, firstMember, { activate: true })
      }
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAdding(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent phoneSheet busy={adding} size="form" scrollable className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle>{tr('orch.projects.addProjectWorkspace', "Add Project Workspace")}</DialogTitle>
          <DialogDescription>
            {tr('orch.projects.browseHostDirectoriesOrEnterAn', "Browse host directories or enter an absolute workspace path to attach to this Hub.")}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleAdd} className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Input
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              placeholder="/path/to/workspace"
              aria-label={tr('orch.projects.workspaceDirectoryPath', "Workspace directory path")}
              className="font-mono text-xs"
            />
            <OrchCompactButton
              type="button"
              variant="outline"
              disabled={browsing}
              onClick={() => void loadDirectory(pathInput.trim() || undefined)}
            >
              {tr('orch.projects.browse', "Browse")}
            </OrchCompactButton>
          </div>

          <div className="rounded-lg border border-border bg-muted/20">
            <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
              <span className="truncate font-mono">{currentPath || '/'}</span>
              {parentPath && parentPath !== currentPath ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void loadDirectory(parentPath)}
                  className="h-6 gap-1 px-1.5 text-xs"
                >
                  <CornerLeftUp className="size-3" />
                  {tr('orch.projects.up', "Up")}
                </Button>
              ) : null}
            </div>

            <div className="max-h-56 overflow-y-auto p-1 scrollbar-sleek">
              {browsing ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                  <LoadingSpinner className="size-3.5" />
                  {tr('orch.projects.readingDirectory', "Reading directory…")}
                </div>
              ) : entries.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {tr('orch.projects.noSubdirectoriesInThisFolderClick', "No subdirectories in this folder. Click Add Project to open")}{' '}
                  <span className="font-mono">{currentPath || pathInput}</span>.
                </div>
              ) : (
                entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => {
                      setPathInput(entry.path)
                      if (!projectName) {
                        setProjectName(entry.name)
                      }
                    }}
                    onDoubleClick={() => void loadDirectory(entry.path)}
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                      pathInput === entry.path
                        ? 'bg-accent text-accent-foreground'
                        : 'hover:bg-accent/60'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {entry.is_git ? (
                        <FolderGit2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate font-medium">{entry.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {entry.has_orch ? (
                        <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          <Sparkles className="size-2.5" />
                          .orch
                        </span>
                      ) : null}
                      {entry.is_git ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          git
                        </span>
                      ) : null}
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(ev) => {
                          ev.stopPropagation()
                          void loadDirectory(entry.path)
                        }}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter') {
                            ev.stopPropagation()
                            void loadDirectory(entry.path)
                          }
                        }}
                        className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-background hover:text-foreground"
                      >
                        {tr('orch.projects.open', "Open")}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Input
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder={tr('orch.projects.optionalDisplayName', "Optional display name")}
              aria-label={tr('orch.projects.optionalProjectLabel', "Optional project label")}
              className="text-xs"
            />
          </div>

          <label className="grid gap-1.5 text-sm font-medium">
            {tr('orch.projects.projectGoal', "Project Goal")}
            <Textarea rows={3} value={goal} disabled={adding}
              onChange={(event) => setGoal(event.target.value)}
              placeholder={tr('orch.projects.whatShouldThisProjectAchieveOptional', "What should this project achieve? (optional)")} />
          </label>

          {error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <OrchCompactFooter>
            <OrchCompactButton
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
            >
              {tr('orch.projects.cancel', "Cancel")}
            </OrchCompactButton>
            <OrchCompactButton
              type="submit"
              disabled={adding || !(pathInput.trim() || currentPath.trim())}
            >
              {adding ? tr('orch.projects.adding', "Adding…") : tr('orch.projects.addProject', "Add Project")}
            </OrchCompactButton>
          </OrchCompactFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
