import { toast } from 'sonner'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import {
  getOrchHubSnapshot,
  worktreeIdForOrchProject
} from '@/web/orch-bridge/orch-hub-store'
import { isOrchWebMode } from '@/web/orch-ui/orch-tab-history'
import type { DiscoveredSkill } from '../../../../../shared/skills/discovery/skills'

export type OrchWorkspaceContext = {
  worktreeId: string | null
  workspaceRoot: string | null
}

function normalizePosixPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

function inferLanguageForPath(filePath: string): string {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx')) {
    return 'markdown'
  }
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml'
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript'
  if (lower.endsWith('.js') || lower.endsWith('.jsx')) return 'javascript'
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.sh') || lower.endsWith('.bash')) return 'shell'
  return 'plaintext'
}

export function resolveOrchWorkspaceContext(): OrchWorkspaceContext {
  const hub = getOrchHubSnapshot()
  const appState = useAppStore.getState()
  const activeProject = hub.activeProject

  let worktreeId: string | null =
    (activeProject ? worktreeIdForOrchProject(activeProject) : null) ??
    appState.activeWorktreeId ??
    null

  let workspaceRoot: string | null = activeProject?.workspace
    ? normalizePosixPath(activeProject.workspace)
    : null

  if (!workspaceRoot && worktreeId) {
    for (const worktrees of Object.values(appState.worktreesByRepo ?? {})) {
      const matched = worktrees.find((wt) => wt.id === worktreeId)
      if (matched?.path) {
        workspaceRoot = normalizePosixPath(matched.path)
        break
      }
    }
  }

  if (!workspaceRoot && worktreeId && worktreeId.includes('::')) {
    const inferredRoot = worktreeId.slice(worktreeId.indexOf('::') + 2).trim()
    if (inferredRoot) {
      workspaceRoot = normalizePosixPath(inferredRoot)
    }
  }

  if (!worktreeId && workspaceRoot) {
    worktreeId = workspaceRoot
  }

  return { worktreeId, workspaceRoot }
}

export function resolvePathAgainstWorkspace(
  filePath: string,
  workspaceRoot: string | null
): { insideWorkspace: boolean; absolutePath: string; relativePath: string } {
  const trimmed = filePath.trim()
  const normalized = trimmed.replace(/\\/g, '/')
  const cleanRoot = workspaceRoot ? normalizePosixPath(workspaceRoot) : null

  const isTilde = normalized === '~' || normalized.startsWith('~/')
  const isAbsolute = normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)

  if (cleanRoot) {
    if (normalized === cleanRoot) {
      return { insideWorkspace: true, absolutePath: cleanRoot, relativePath: '' }
    }
    if (normalized.startsWith(`${cleanRoot}/`)) {
      return {
        insideWorkspace: true,
        absolutePath: normalized,
        relativePath: normalized.slice(cleanRoot.length + 1)
      }
    }
    if (!isTilde && !isAbsolute && normalized.length > 0) {
      const rel = normalized.replace(/^\.\/+/, '').replace(/^\/+/, '')
      return {
        insideWorkspace: true,
        absolutePath: `${cleanRoot}/${rel}`,
        relativePath: rel
      }
    }
  }

  const segments = normalized.split('/').filter(Boolean)
  const fallbackRel =
    segments.length >= 2
      ? `${segments[segments.length - 2]}/${segments[segments.length - 1]}`
      : segments[segments.length - 1] || normalized

  return {
    insideWorkspace: false,
    absolutePath: normalized,
    relativePath: fallbackRel
  }
}

export function openSkillInEditor(
  skill: Pick<DiscoveredSkill, 'skillFilePath' | 'name' | 'sourceKind'>
): void {
  const { worktreeId, workspaceRoot } = resolveOrchWorkspaceContext()
  const resolved = resolvePathAgainstWorkspace(skill.skillFilePath, workspaceRoot)
  const relativePath = resolved.insideWorkspace
    ? resolved.relativePath || `${skill.name}/SKILL.md`
    : `${skill.name}/SKILL.md`

  const state = useAppStore.getState()
  state.openFile(
    {
      filePath: skill.skillFilePath,
      relativePath,
      worktreeId: worktreeId ?? '',
      language: 'markdown',
      readOnly: skill.sourceKind === 'bundled',
      mode: 'edit'
    },
    {
      preview: false,
      focusEditor: true,
      suppressActiveRuntimeFallback: true
    }
  )
  state.setActiveView('terminal')
}

export function revealOrchPathInExplorerOrEditor(
  targetPath: string,
  options?: {
    skillName?: string
    readOnly?: boolean
  }
): { revealedInExplorer: boolean; openedInEditor: boolean } {
  const { worktreeId, workspaceRoot } = resolveOrchWorkspaceContext()
  const resolved = resolvePathAgainstWorkspace(targetPath, workspaceRoot)
  const state = useAppStore.getState()

  state.showRightSidebarFiles()

  if (resolved.insideWorkspace && worktreeId) {
    state.revealInExplorer(worktreeId, resolved.absolutePath)
    if (state.activeView !== 'terminal') {
      state.setActiveView('terminal')
    }
    return { revealedInExplorer: true, openedInEditor: false }
  }

  const relativePath = options?.skillName
    ? `${options.skillName}/SKILL.md`
    : resolved.relativePath || targetPath
  const inferredReadOnly =
    options?.readOnly ??
    (targetPath.includes('/native-skills/') || targetPath.includes('/builtin-skills/'))

  state.openFile(
    {
      filePath: targetPath,
      relativePath,
      worktreeId: worktreeId ?? '',
      language: inferLanguageForPath(targetPath),
      readOnly: inferredReadOnly,
      mode: 'edit'
    },
    {
      preview: false,
      focusEditor: true,
      suppressActiveRuntimeFallback: true
    }
  )
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }

  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  toast.info(
    isZh
      ? '全局或内置技能位于当前项目目录之外，已在编辑器中打开。'
      : 'Global and built-in skills live outside the project tree — opened in the editor.'
  )

  return { revealedInExplorer: false, openedInEditor: true }
}

export function revealSkillInOrchWorkspace(
  skill: Pick<DiscoveredSkill, 'skillFilePath' | 'name' | 'sourceKind'>
): { revealedInExplorer: boolean; openedInEditor: boolean } {
  return revealOrchPathInExplorerOrEditor(skill.skillFilePath, {
    skillName: skill.name,
    readOnly: skill.sourceKind === 'bundled'
  })
}

export function shouldUseOrchSkillsMode(): boolean {
  return isOrchWebMode()
}
