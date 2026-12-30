import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ExternalLink,
  Pause,
  Play,
  Plus,
  Save,
  Sparkles,
  Target,
  Users
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { OrchCompactButton, OrchCompactFooter } from './orch-ui-primitives'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import {
  refreshOrchProjectState,
  updateOrchProjectGoalLocal,
  useOrchHubStore,
  type OrchHubProject
} from '../orch-bridge/orch-hub-store'
import {
  normalizeOrchDisplayName,
  type OrchRosterMember
} from '../orch-bridge/orch-roster'
import { orchFetchJson, sendOrchCommand } from '../orch-bridge/orch-url'
import { openOrchWorkspaceFileTab } from './orch-tab-actions'

export const OPEN_ORCH_PROJECT_SETUP_EVENT = 'orch:open-project-setup'
export const OPEN_ORCH_ADD_AGENT_EVENT = 'orch:open-add-agent'

const RUNNABLE_ROLES = new Set(['manager', 'worker', 'fixer', 'advisor'])

export function requestOpenOrchProjectSetup(projectId?: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(OPEN_ORCH_PROJECT_SETUP_EVENT, {
        detail: projectId ? { projectId } : undefined
      })
    )
  }
}

export function hasOpenOrchManager(roster: readonly OrchRosterMember[] | undefined): boolean {
  if (!roster || roster.length === 0) return false
  return roster.some(
    (m) =>
      (!m.lifecycle || m.lifecycle === 'open') &&
      (m.role || '').trim().toLowerCase() === 'manager'
  )
}

export function hasRunnableOrchAgent(roster: readonly OrchRosterMember[] | undefined): boolean {
  if (!roster || roster.length === 0) return false
  return roster.some(
    (m) =>
      (!m.lifecycle || m.lifecycle === 'open') &&
      RUNNABLE_ROLES.has((m.role || '').trim().toLowerCase())
  )
}

export function needsOrchProjectSetup(
  project:
    | (Pick<OrchHubProject, 'goal' | 'roster'> & { has_orch_run?: boolean })
    | null
    | undefined
): boolean {
  if (!project) return false
  const hasAgents = Array.isArray(project.roster) && project.roster.length > 0
  // Already-initialized projects with an existing Orch run and configured team roster do not need first-time setup.
  if (project.has_orch_run && hasAgents) return false
  const hasGoal = Boolean(project.goal && project.goal.trim().length > 0)
  return !hasGoal || !hasAgents
}

async function readProjectGoalFile(project: OrchHubProject): Promise<string | null> {
  const wsRoot = (project.workspace || '').replace(/\/+$/, '')
  const filePath = wsRoot ? `${wsRoot}/.orch/goal.md` : '.orch/goal.md'
  const apiFs = (
    window as unknown as {
      api?: {
        fs?: {
          readFile?: (args: { filePath: string }) => Promise<{ content?: string } | null | undefined>
        }
      }
    }
  ).api?.fs
  if (typeof apiFs?.readFile === 'function') {
    try {
      const res = await apiFs.readFile({ filePath })
      if (typeof res?.content === 'string') {
        return res.content
      }
    } catch {
      // Fall through to direct Orch /api/file endpoint below
    }
  }
  try {
    const res = await orchFetchJson<{ content?: string }>('file', {
      project: project.id,
      query: { path: '.orch/goal.md' }
    })
    return typeof res?.content === 'string' ? res.content : null
  } catch {
    return null
  }
}

async function saveProjectGoalFile(project: OrchHubProject, content: string): Promise<void> {
  const wsRoot = (project.workspace || '').replace(/\/+$/, '')
  const filePath = wsRoot ? `${wsRoot}/.orch/goal.md` : '.orch/goal.md'
  const apiFs = (window as unknown as { api?: { fs?: { writeFile?: (args: { filePath: string; content: string }) => Promise<unknown> } } }).api?.fs
  if (typeof apiFs?.writeFile === 'function') {
    try {
      await apiFs.writeFile({ filePath, content })
      return
    } catch {
      // Fallback to direct Orch file-save endpoint below
    }
  }
  await orchFetchJson('file-save', {
    method: 'POST',
    project: project.id,
    body: { path: '.orch/goal.md', content }
  })
}

export type OrchProjectSetupCardProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  projectId?: string
  onAddAgent?: (projectId: string) => void
  onOpenGoalFile?: (relPath: string, project: OrchHubProject) => void
}

export function OrchProjectSetupCard({
  open: controlledOpen,
  onOpenChange,
  projectId: propProjectId,
  onAddAgent,
  onOpenGoalFile
}: OrchProjectSetupCardProps = {}): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { activeProject, activeProjectId, projects } = useOrchHubStore()

  const [internalOpen, setInternalOpen] = useState(false)
  const [eventProjectId, setEventProjectId] = useState<string | undefined>(undefined)
  const [goalDraft, setGoalDraft] = useState('')
  const [savingGoal, setSavingGoal] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const goalDirtyRef = useRef(false)

  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : internalOpen

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalOpen(next)
      }
      onOpenChange?.(next)
    },
    [isControlled, onOpenChange]
  )

  useEffect(() => {
    const handleOpen = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string } | undefined>).detail
      setEventProjectId(detail?.projectId)
      setNotice(null)
      setError(null)
      setOpen(true)
    }
    window.addEventListener(OPEN_ORCH_PROJECT_SETUP_EVENT, handleOpen)
    return () => window.removeEventListener(OPEN_ORCH_PROJECT_SETUP_EVENT, handleOpen)
  }, [setOpen])

  const resolvedProjectId = propProjectId ?? eventProjectId ?? activeProjectId
  const project = useMemo(
    () => projects.find((p) => p.id === resolvedProjectId) ?? activeProject,
    [projects, resolvedProjectId, activeProject]
  )

  useEffect(() => {
    if (!open || !project) return
    let cancelled = false
    goalDirtyRef.current = false
    setGoalDraft(project.goal ?? '')
    setError(null)
    setNotice(null)
    void readProjectGoalFile(project).then((diskContent) => {
      if (cancelled || goalDirtyRef.current) return
      if (typeof diskContent === 'string' && diskContent.trim().length > 0) {
        setGoalDraft(diskContent)
        if (diskContent !== (project.goal ?? '')) {
          updateOrchProjectGoalLocal(project.id, diskContent)
        }
      }
    })
    return () => {
      cancelled = true
    }
  }, [open, project?.id])

  const runnableReady = hasRunnableOrchAgent(project?.roster)
  const hasGoal = Boolean((goalDraft || project?.goal || '').trim())
  const busy = savingGoal || resuming

  const handleSaveGoal = useCallback(async () => {
    if (!project || busy) return
    setSavingGoal(true)
    setError(null)
    setNotice(null)
    try {
      await saveProjectGoalFile(project, goalDraft)
      updateOrchProjectGoalLocal(project.id, goalDraft)
      void refreshOrchProjectState(project.id).catch(() => {})
      setNotice(
        t('orch.projectSetup.goalSaved', isZh ? '已保存到 .orch/goal.md' : 'Saved to .orch/goal.md')
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingGoal(false)
    }
  }, [project, busy, goalDraft, t, isZh])

  const handleOpenGoalEditor = useCallback(async () => {
    if (!project || busy) return
    const hasUnsavedEdits =
      goalDraft.trim().length > 0 && goalDraft !== (project.goal ?? '')
    const missingOnDisk = !(project.goal ?? '').trim()
    let targetProject = project
    if (hasUnsavedEdits || missingOnDisk) {
      const contentToSave = goalDraft.trim() ? goalDraft : '# Project Goal\n\n'
      try {
        await saveProjectGoalFile(project, contentToSave)
        updateOrchProjectGoalLocal(project.id, contentToSave)
        targetProject = { ...project, goal: contentToSave }
        void refreshOrchProjectState(project.id).catch(() => {})
      } catch {
        // Best-effort non-blocking fallback if file already exists or transient save fails
      }
    }
    setOpen(false)
    if (onOpenGoalFile) {
      onOpenGoalFile('.orch/goal.md', targetProject)
    } else {
      openOrchWorkspaceFileTab('.orch/goal.md', { project: targetProject })
    }
  }, [project, busy, goalDraft, onOpenGoalFile, setOpen])

  const handleAddAgent = useCallback(() => {
    if (!project) return
    if (onAddAgent) {
      onAddAgent(project.id)
      return
    }
    const event = new CustomEvent(OPEN_ORCH_ADD_AGENT_EVENT, {
      detail: { projectId: project.id },
      cancelable: true
    })
    window.dispatchEvent(event)
    if (!event.defaultPrevented) {
      // Fallback: close setup card and trigger the sidebar "+ Add Agent" button if mounted
      setOpen(false)
      const rosterEl = document.querySelector('[data-testid="orch-team-roster"]')
      const buttons = rosterEl ? Array.from(rosterEl.querySelectorAll('button')) : []
      const addBtn = buttons.find((btn) =>
        /add agent|添加智能体/i.test(btn.textContent || btn.getAttribute('aria-label') || '')
      )
      if (addBtn) {
        window.setTimeout(() => addBtn.click(), 0)
      }
    }
  }, [project, onAddAgent, setOpen])

  const handleResumeRun = useCallback(async () => {
    if (!project || !runnableReady || busy) return
    if (!hasOpenOrchManager(project.roster)) {
      setError(
        t(
          'orch.projectSetup.needManagerToStart',
          isZh
            ? '请先添加一个 Manager 智能体后再启动项目。'
            : 'Please add a Manager agent before starting the project.'
        )
      )
      return
    }
    setResuming(true)
    setError(null)
    setNotice(null)
    try {
      if (goalDraft.trim() && goalDraft !== (project.goal ?? '')) {
        await saveProjectGoalFile(project, goalDraft)
        updateOrchProjectGoalLocal(project.id, goalDraft)
      }
      await sendOrchCommand('ResumeRun', {}, project.id)
      await refreshOrchProjectState(project.id)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setResuming(false)
    }
  }, [project, runnableReady, busy, goalDraft, isZh, setOpen, t])

  if (!project) {
    return <></>
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next) }}>
      <DialogContent
        data-testid="orch-project-setup-card"
        phoneSheet
        busy={busy}
        size="form"
        scrollable
        className="sm:max-w-2xl"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="size-4 text-primary" aria-hidden />
            <DialogTitle>
              {t('orch.projectSetup.title', isZh ? '项目配置引导' : 'Project Setup')}
            </DialogTitle>
            <Badge variant="compactOutline">{project.name || project.id}</Badge>
            <Badge variant={project.paused ? 'warning' : 'success'} className="gap-1">
              {project.paused ? <Pause className="size-2.5" aria-hidden /> : <Play className="size-2.5" aria-hidden />}
              {project.paused
                ? t('orch.status.paused', isZh ? '已暂停' : 'Paused')
                : t('orch.status.active', isZh ? '运行中' : 'Active')}
            </Badge>
          </div>
          <DialogDescription>
            {t(
              'orch.projectSetup.description',
              isZh
                ? '项目已以暂停状态创建。先配置团队角色并在 goal.md 中编写项目目标，就绪后点击「开始」。'
                : 'Your project starts paused so you can configure its team and write goal.md before clicking Start.'
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Step 1: Team Configuration */}
          <section className="space-y-2 rounded-lg border border-border/80 bg-card/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Users className="size-3.5 text-muted-foreground" aria-hidden />
                <h3 className="text-xs font-semibold tracking-wide text-foreground uppercase">
                  {t('orch.projectSetup.stepTeam', isZh ? '1. 配置团队智能体' : '1. Configure Team')}
                </h3>
                {runnableReady ? (
                  <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
                ) : null}
              </div>
              <TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="orch-setup-add-agent"
                      disabled={busy}
                      onClick={handleAddAgent}
                    >
                      <Plus className="size-3" aria-hidden />
                      <span>{t('orch.agentControls.addAgent', isZh ? '添加智能体' : 'Add Agent')}</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent
                    side="top"
                    sideOffset={6}
                    data-testid="orch-setup-add-agent-tooltip"
                    className="max-w-xs space-y-1 text-xs leading-relaxed"
                  >
                    <p>
                      {t(
                        'orch.projectSetup.managerOptionalNote',
                        isZh
                          ? 'Manager 是可选的 —— 即使是单个 Worker，或 Advisor + Workers 的组合，也可以作为合法项目直接运行。'
                          : 'Manager is optional — even a single Worker or an Advisor + Workers team is a valid runnable project.'
                      )}
                    </p>
                    <p className="opacity-85">
                      {t(
                        'orch.projectSetup.namingOptionalNote',
                        isZh
                          ? '辅助命名模型（Auxiliary Naming Model）同样是可选的，随时可以跳过或稍后配置。'
                          : 'Auxiliary Naming Model is also optional — you can configure or skip it anytime.'
                      )}
                    </p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>

            {project.roster.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(
                  'orch.projectSetup.noAgentsYet',
                  isZh
                    ? '当前尚未配置团队成员。请先点击「添加智能体」添加一个执行者、顾问、管理者或修复者。'
                    : 'No agents configured yet. Click Add Agent to add a Worker, Advisor, Manager, or Fixer.'
                )}
              </p>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {project.roster.map((member) => (
                  <Badge key={member.id} variant="compactOutline" className="gap-1 text-[11px]">
                    <span>{normalizeOrchDisplayName(member.display, member.id, member.role)}</span>
                    <span className="text-muted-foreground">({member.role})</span>
                  </Badge>
                ))}
              </div>
            )}
          </section>

          <Separator />

          {/* Step 2: Project Goal */}
          <section className="space-y-2 rounded-lg border border-border/80 bg-card/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Target className="size-3.5 text-muted-foreground" aria-hidden />
                <h3 className="text-xs font-semibold tracking-wide text-foreground uppercase">
                  {t('orch.projectSetup.stepGoal', isZh ? '2. 填写项目目标' : '2. Project Goal')}
                </h3>
                {hasGoal ? (
                  <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
                ) : null}
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="orch-setup-open-goal"
                disabled={busy}
                onClick={() => void handleOpenGoalEditor()}
              >
                <ExternalLink className="size-3" aria-hidden />
                <span>
                  {t(
                    'orch.projectSetup.openGoalInEditor',
                    isZh ? '在编辑器中编写 goal.md' : 'Edit goal.md in Editor'
                  )}
                </span>
              </Button>
            </div>

            <Textarea
              rows={7}
              value={goalDraft}
              disabled={busy}
              aria-label={t('orch.projects.projectGoal', isZh ? '项目目标' : 'Project Goal')}
              data-testid="orch-setup-goal-textarea"
              className="min-h-[160px] text-xs leading-relaxed sm:min-h-[200px]"
              placeholder={t(
                'orch.projectSetup.goalPlaceholder',
                isZh
                  ? '描述项目要实现的目标、约束与交付物（保存至 .orch/goal.md）…'
                  : 'Describe what this project should achieve, key constraints, and deliverables (saves to .orch/goal.md)…'
              )}
              onChange={(e) => {
                goalDirtyRef.current = true
                setGoalDraft(e.target.value)
              }}
            />

            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">.orch/goal.md</span>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="orch-setup-save-goal"
                disabled={busy}
                onClick={() => void handleSaveGoal()}
              >
                <Save className="size-3" aria-hidden />
                <span>
                  {savingGoal
                    ? t('orch.projectSetup.saving', isZh ? '保存中…' : 'Saving…')
                    : t('orch.projectSetup.saveGoal', isZh ? '保存目标' : 'Save Goal')}
                </span>
              </Button>
            </div>
          </section>

          {error ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}
          {notice ? (
            <div
              role="status"
              className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
            >
              {notice}
            </div>
          ) : null}
        </div>

        <OrchCompactFooter className="flex-wrap items-center justify-between sm:justify-between">
          {!runnableReady || !hasOpenOrchManager(project.roster) ? (
            <span className="text-[11px] text-muted-foreground">
              {t(
                'orch.projectSetup.needManagerToStart',
                isZh
                  ? '请先添加一个 Manager 智能体后再启动项目。'
                  : 'Please add a Manager agent before starting the project.'
              )}
            </span>
          ) : (
            <span className="text-[11px] text-muted-foreground">
              {t(
                'orch.projectSetup.readyToStart',
                isZh ? '已就绪，点击「开始」启动项目。' : 'Ready to start.'
              )}
            </span>
          )}
          <div className="flex items-center gap-2">
            <OrchCompactButton
              type="button"
              variant="outline"
              data-testid="orch-setup-keep-paused"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              {t('orch.projectSetup.keepPaused', isZh ? '保持暂停' : 'Keep Paused')}
            </OrchCompactButton>
            <OrchCompactButton
              type="button"
              data-testid="orch-setup-resume-run"
              disabled={!runnableReady || busy}
              onClick={() => void handleResumeRun()}
            >
              <Play className="size-3" aria-hidden />
              <span>
                {resuming
                  ? t('orch.projectSetup.starting', isZh ? '启动中…' : 'Starting…')
                  : t('orch.projectSetup.startRun', isZh ? '开始' : 'Start')}
              </span>
            </OrchCompactButton>
          </div>
        </OrchCompactFooter>
      </DialogContent>
    </Dialog>
  )
}

export default OrchProjectSetupCard
