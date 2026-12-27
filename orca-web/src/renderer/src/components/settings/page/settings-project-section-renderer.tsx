import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { isOrchWeb } from '@/components/settings/orch/is-orch-web'
import { useState } from 'react'
import { Check, Folder, GitBranch, Loader2, Plus, Trash2, Users } from 'lucide-react'
import { getUiLanguageTag, translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  removeOrchHubProject,
  switchOrchHubProject,
  useOrchHubStore
} from '@/web/orch-bridge/orch-hub-store'
import { requestOpenOrchAddProjectModal } from '@/web/orch-ui/orch-tab-actions'
import { isMainWindow } from '@/lib/workspace/ownership/window-ownership-identity'
import { AddSettingsProjectButton } from '../repository/project/AddSettingsProjectButton'
import { ProjectGroupHooksSection } from '../repository/hooks/ProjectGroupHooksSection'
import { RepoIconGlyph } from '../../repo/repo-icon'
import { projectGroupHookOwner } from '../../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { getRuntimeTargetHostId } from '@/runtime/rpc/targets/runtime-client-target'
import { showsProjectRuntimeSetting } from '../repository/runtime/project-runtime-setting-visibility'
import { getRepoHostIdentity } from '../../../../../shared/repository/repo-host-identity'
import { getProjectSubPageTitle } from '../repository/project/ProjectSettingsHub'
import { RepositoryPane } from '../repository/RepositoryPane'
import {
  formatProjectHeaderSummary,
  ProjectSettingsOverviewPane
} from '../repository/project/ProjectSettingsOverviewPane'
import { SettingsSection } from '../section-layout/SettingsSection'
import { PROJECT_SETTINGS_SECTION_ID } from '../navigation/settings-navigation-types'
import {
  getSettingsEntryHostSelection,
  getSettingsProjectHostRepo
} from '../navigation/settings-project-list'
import { getSettingsGroupSectionId } from '../navigation/settings-project-tree'
import type { Translate } from '@/i18n/use-translate'
import type { SettingsRenderContext } from './settings-render-context'

export function renderProjectSettingsSections(
  context: SettingsRenderContext,
  t: Translate = translate
): React.ReactNode {
  const { model, navigation, terminal, view, interactions, actions } = context
  if (isOrchWeb() || isWebClientLocation()) return <HubSettings context={context} />
  const canAddProject = isMainWindow()
  const fallbackHostId = model.settingsHostScope
    ? getRuntimeTargetHostId(model.settingsHostScope.target)
    : undefined
  const subPage =
    model.projectSubPage && !model.settingsSearchQuery.trim() ? model.projectSubPage : null
  const projectSettingsBack = {
    label: t('settings.breadcrumb.back', 'Back to {{label}}', {
      label: t('settings.breadcrumb.projectSettings', 'Project Settings')
    }),
    onBack: () => void actions.scrollToSection(PROJECT_SETTINGS_SECTION_ID)
  }
  return (
    <>
      <SettingsSection
        id={PROJECT_SETTINGS_SECTION_ID}
        title={t('settings.breadcrumb.projectSettings', 'Project Settings')}
        description={t(
          'settings.projects.overviewDescription',
          'Choose a project to edit repositories, secrets, hooks and workspace defaults.'
        )}
        searchEntries={navigation.getSectionSearchEntries(PROJECT_SETTINGS_SECTION_ID)}
        headerAction={
          canAddProject && (
            <AddSettingsProjectButton key={fallbackHostId} defaultHostId={fallbackHostId} />
          )
        }
      >
        {view.isSectionMounted(PROJECT_SETTINGS_SECTION_ID) ? (
          <ProjectSettingsOverviewPane
            projectTree={view.projectTree}
            repoSections={view.repoNavSections}
            repos={model.repos}
            projectByRepoId={navigation.projectByRepoId}
            onSelectSection={(sectionId) => void actions.scrollToSection(sectionId)}
          />
        ) : null}
      </SettingsSection>
      {model.hookSettingsGroups.map((group) => {
        const owner = projectGroupHookOwner(group)
        if (!owner) {
          return null
        }
        const id = getSettingsGroupSectionId(owner.id)
        return (
          <SettingsSection
            key={id}
            id={id}
            back={projectSettingsBack}
            title={group.settingsLabel ?? group.name}
            description={owner.path}
            searchEntries={navigation.getSectionSearchEntries(id)}
          >
            {view.isSectionMounted(id) ? (
              <ProjectGroupHooksSection key={owner.id} group={group} />
            ) : null}
          </SettingsSection>
        )
      })}
      {model.settingsProjectList.map((settingsProject) => {
        const repoSectionId = `repo-${settingsProject.representativeRepoId}`
        const hostSelection = getSettingsEntryHostSelection(
          settingsProject,
          model.settingsProjectHostSelection,
          model.settingsProjectSetupSelection
        )
        const repo = getSettingsProjectHostRepo(
          settingsProject,
          model.repos,
          hostSelection.hostId,
          hostSelection.setupId,
          fallbackHostId
        )
        if (!repo) {
          return null
        }
        const repoHostIdentity = getRepoHostIdentity(repo)
        const repoHooksState = model.repoHooksMap[repoHostIdentity]
        const project = navigation.projectByRepoId.get(repo.id) ?? settingsProject.project

        const projectTitle = project.displayName

        return (
          <SettingsSection
            key={repoSectionId}
            id={repoSectionId}
            back={
              subPage
                ? {
                    label: t('settings.breadcrumb.back', 'Back to {{label}}', {
                      label: projectTitle
                    }),
                    onBack: () => model.setProjectSubPage(null)
                  }
                : projectSettingsBack
            }
            title={
              subPage ? (
                getProjectSubPageTitle(subPage, t)
              ) : (
                <>
                  <RepoIconGlyph
                    repoIcon={repo.repoIcon}
                    color={repo.badgeColor}
                    className="size-6 shrink-0 text-muted-foreground"
                    iconClassName="size-5"
                  />
                  <span>{projectTitle}</span>
                </>
              )
            }
            description={formatProjectHeaderSummary(project, repo, t)}
            searchEntries={navigation.getSectionSearchEntries(repoSectionId)}
          >
            {view.isSectionMounted(repoSectionId) ? (
              // Re-key by host so same-ID hosts cannot inherit drafts/effects.
              <RepositoryPane
                key={repoHostIdentity}
                repo={repo}
                yamlHooks={repoHooksState?.hooks ?? null}
                hasHooksFile={repoHooksState?.hasHooks ?? false}
                hooksInspectionReady={Boolean(repoHooksState)}
                hooksInspectionError={Boolean(repoHooksState?.inspectionError)}
                mayNeedUpdate={repoHooksState?.mayNeedUpdate ?? false}
                updateRepo={model.updateRepo}
                removeProject={() => void model.removeProjectAllHosts(settingsProject.setups)}
                project={project}
                removalSetups={settingsProject.setups}
                // Local projects live on this desktop, whichever host the Settings scope shows.
                isLocalWindowsProject={showsProjectRuntimeSetting(
                  repo,
                  terminal.localWslSupportedPlatform
                )}
                wslAvailable={terminal.localWindowsRuntimeCapabilities.wslAvailable}
                wslDistros={terminal.localWindowsRuntimeCapabilities.wslDistros}
                wslCapabilitiesLoading={terminal.localWindowsRuntimeCapabilities.isLoading}
                updateProject={(projectId, updates) =>
                  model.updateProject(projectId, updates, getRepoExecutionHostId(repo))
                }
                writeSourceControlAiSettings={interactions.writeSourceControlAiSettings}
                subPage={model.projectSubPage}
                onSubPageChange={model.setProjectSubPage}
              />
            ) : null}
          </SettingsSection>
        )
      })}
    </>
  )
}

function HubSettings({ context }: { context: SettingsRenderContext }): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { projects, activeProjectId } = useOrchHubStore()
  const [switchingId, setSwitchingId] = useState('')
  const [removingId, setRemovingId] = useState('')
  const [error, setError] = useState('')

  const handleSwitch = async (projectId: string): Promise<void> => {
    if (switchingId || removingId || projectId === activeProjectId) return
    setSwitchingId(projectId)
    setError('')
    try {
      await switchOrchHubProject(projectId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSwitchingId('')
    }
  }

  const handleRemove = async (projectId: string, name: string): Promise<void> => {
    if (switchingId || removingId) return
    const confirmMsg = t(
      'orch.projects.removeConfirmNoDelete',
      isZh
        ? `确定将「${name}」从 Hub 移除吗？这只会解除项目关联，不会删除磁盘上的工作区文件。`
        : `Remove "${name}" from the Hub? This detaches the project from Orch without deleting any workspace files on disk.`,
      { name }
    )
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(confirmMsg)) {
      return
    }
    setRemovingId(projectId)
    setError('')
    try {
      await removeOrchHubProject(projectId)
      void context.actions.scrollToSection(PROJECT_SETTINGS_SECTION_ID)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRemovingId('')
    }
  }

  const addButton = (
    <Button
      type="button"
      size="xs"
      variant="outline"
      data-testid="orch-settings-add-project"
      onClick={requestOpenOrchAddProjectModal}
    >
      <Plus className="size-3.5" aria-hidden />
      <span>{t('orch.projects.addProject', isZh ? '添加项目' : 'Add Project')}</span>
    </Button>
  )

  const activeSectionId = context?.model?.activeSectionId ?? ''
  const repoSectionEntries = new Map<string, string | null>()
  for (const project of projects) {
    repoSectionEntries.set(`repo-${project.id}`, project.id)
  }
  for (const settingsProject of context?.model?.settingsProjectList ?? []) {
    const repoSecId = `repo-${settingsProject.representativeRepoId}`
    if (!repoSectionEntries.has(repoSecId)) {
      const matched = projects.find(
        (p) =>
          p.id === settingsProject.representativeRepoId ||
          p.name === settingsProject.project.displayName
      )
      repoSectionEntries.set(repoSecId, matched?.id ?? null)
    }
  }
  const isUnmatchedRepoSection =
    (activeSectionId.startsWith('repo-') || activeSectionId.startsWith('group-')) &&
    !repoSectionEntries.has(activeSectionId)

  const renderProjectsBody = (focusedProjectId: string | null): React.JSX.Element => (
    <div className="space-y-3" data-testid="orch-settings-projects-list">
      {error ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      {projects.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border/80 bg-muted/20 px-6 py-8 text-center">
          <Folder className="size-5 text-muted-foreground" aria-hidden />
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              {t('orch.projects.noProjectsTitle', isZh ? '暂无已添加的项目' : 'No projects attached yet')}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(
                'orch.projects.noProjectsDescription',
                isZh
                  ? '添加一个本地工作区目录以开始使用 Orch 多智能体协作。'
                  : 'Attach a local workspace directory to start running Orch agents.'
              )}
            </p>
          </div>
          {addButton}
        </div>
      ) : (
        <div className="divide-y divide-border/70 rounded-lg border border-border/80 bg-card/60">
          {projects.map((project) => {
            const isCurrent = project.id === activeProjectId
            const isFocused = focusedProjectId !== null && project.id === focusedProjectId
            const agentCount = Array.isArray(project.roster) ? project.roster.length : 0
            const busy = switchingId === project.id || removingId === project.id
            return (
              <div
                key={project.id}
                data-testid={`orch-settings-project-row-${project.id}`}
                data-focused-project={isFocused ? 'true' : undefined}
                className={
                  isFocused
                    ? 'flex flex-wrap items-center justify-between gap-3 bg-accent/35 px-4 py-3 ring-1 ring-inset ring-primary/35'
                    : 'flex flex-wrap items-center justify-between gap-3 px-4 py-3'
                }
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {project.name || project.id}
                    </span>
                    {isCurrent ? (
                      <Badge variant="default" className="text-[10px]">
                        {t('orch.projects.current', isZh ? '当前' : 'Current')}
                      </Badge>
                    ) : null}
                    <Badge variant={project.paused ? 'warning' : 'success'} className="text-[10px]">
                      {project.paused
                        ? t('orch.status.paused', isZh ? '已暂停' : 'Paused')
                        : t('orch.status.active', isZh ? '运行中' : 'Active')}
                    </Badge>
                    {project.is_git && project.branch ? (
                      <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        <GitBranch className="size-2.5" aria-hidden />
                        {project.branch}
                      </span>
                    ) : null}
                    <span className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
                      <Users className="size-2.5" aria-hidden />
                      {isZh
                        ? `${agentCount} 个智能体`
                        : `${agentCount} ${agentCount === 1 ? 'agent' : 'agents'}`}
                    </span>
                  </div>
                  <p className="truncate font-mono text-xs text-muted-foreground" title={project.workspace}>
                    {project.workspace}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant={isCurrent ? 'secondary' : 'outline'}
                    data-testid={`orch-settings-project-switch-${project.id}`}
                    disabled={isCurrent || Boolean(switchingId) || Boolean(removingId)}
                    onClick={() => void handleSwitch(project.id)}
                  >
                    {switchingId === project.id ? (
                      <Loader2 className="size-3 animate-spin" aria-hidden />
                    ) : isCurrent ? (
                      <Check className="size-3" aria-hidden />
                    ) : null}
                    <span>
                      {isCurrent
                        ? t('orch.projects.selected', isZh ? '已选中' : 'Selected')
                        : t('orch.projects.switch', isZh ? '切换' : 'Switch')}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid={`orch-settings-project-remove-${project.id}`}
                    className="text-muted-foreground hover:text-destructive"
                    disabled={busy || Boolean(switchingId) || Boolean(removingId)}
                    onClick={() => void handleRemove(project.id, project.name || project.id)}
                  >
                    {removingId === project.id ? (
                      <Loader2 className="size-3 animate-spin" aria-hidden />
                    ) : (
                      <Trash2 className="size-3" aria-hidden />
                    )}
                    <span>{t('orch.projects.remove', isZh ? '移除' : 'Remove')}</span>
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )

  const sectionTitle = t(
    'orch.projects.projectsAndWorkspaces',
    isZh ? '项目与工作区' : 'Projects & Workspaces'
  )
  const sectionDescription = t(
    'orch.projects.hubManageDescription',
    isZh
      ? '管理挂载到此 Orch Hub 的工作区项目。移除项目仅解除连接，不会删除磁盘文件。'
      : 'Manage workspaces attached to this Orch Hub. Removing a project detaches it without deleting files on disk.'
  )

  return (
    <>
      <SettingsSection
        id={PROJECT_SETTINGS_SECTION_ID}
        isActive={isUnmatchedRepoSection ? true : undefined}
        title={sectionTitle}
        description={sectionDescription}
        headerAction={addButton}
      >
        {renderProjectsBody(null)}
      </SettingsSection>
      {Array.from(repoSectionEntries.entries()).map(([repoSectionId, focusedProjectId]) => (
        <SettingsSection
          key={repoSectionId}
          id={repoSectionId}
          title={sectionTitle}
          description={sectionDescription}
          headerAction={addButton}
        >
          {renderProjectsBody(focusedProjectId)}
        </SettingsSection>
      ))}
    </>
  )
}
