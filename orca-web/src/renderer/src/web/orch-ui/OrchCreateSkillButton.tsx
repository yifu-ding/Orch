import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileArchive, FileText, Plus, Upload, X } from 'lucide-react'
import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { INSTALLED_AGENT_SKILLS_CHANGED_EVENT } from '@/hooks/skills/discovery/installed-agent-skills-change-event'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useOrchHubStore } from '../orch-bridge/orch-hub-store'
import {
  MAX_ORCH_SKILL_ZIP_BYTES,
  deriveOrchSkillSlugFromPath,
  previewOrchSkillFromPath,
  previewOrchSkillFromZip,
  saveOrchManagedSkill,
  saveOrchManagedSkillFromZip
} from '../orch-bridge/orch-skills-accounts-api'
import { orchFetchJson } from '../orch-bridge/orch-url'

type CreateSkillMode = 'manual' | 'path' | 'zip'

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const idx = result.indexOf(',')
      resolve(idx >= 0 ? result.slice(idx + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read zip file'))
    reader.readAsDataURL(file)
  })
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function OrchCreateSkillButton(): React.JSX.Element {
  const tr = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { activeProject } = useOrchHubStore()

  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<CreateSkillMode>('manual')
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'project' | 'global'>('project')
  const [description, setDescription] = useState('')
  const [draft, setDraft] = useState<string>()
  const [sourcePath, setSourcePath] = useState('')
  const [pathLoaded, setPathLoaded] = useState(false)
  const [resolvedPath, setResolvedPath] = useState<string | null>(null)
  const [loadingPath, setLoadingPath] = useState(false)
  const [markdownSuggestions, setMarkdownSuggestions] = useState<string[]>([])
  const [zipFilename, setZipFilename] = useState('')
  const [zipBase64, setZipBase64] = useState('')
  const [zipSize, setZipSize] = useState(0)
  const [zipFiles, setZipFiles] = useState<string[]>([])
  const [zipDerivedName, setZipDerivedName] = useState('')
  const [loadingZip, setLoadingZip] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const zipInputRef = useRef<HTMLInputElement | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const defaultManualTemplate = tr(
    'orch.skill.skillInstructionsDescribeWhenAndHow',
    isZh
      ? '# 技能说明\n\n描述何时及如何使用此技能。\n'
      : '# Skill Instructions\n\nDescribe when and how to apply this skill.\n'
  )
  const manualContent = draft ?? defaultManualTemplate

  const resetForm = useCallback(() => {
    setMode('manual')
    setName('')
    setScope('project')
    setDescription('')
    setDraft(undefined)
    setSourcePath('')
    setPathLoaded(false)
    setResolvedPath(null)
    setLoadingPath(false)
    setZipFilename('')
    setZipBase64('')
    setZipSize(0)
    setZipFiles([])
    setZipDerivedName('')
    setLoadingZip(false)
    setDragActive(false)
    if (zipInputRef.current) zipInputRef.current.value = ''
    setError(null)
  }, [])

  // Load workspace .md suggestions when the dialog opens in path mode.
  useEffect(() => {
    if (!open || mode !== 'path') return
    let cancelled = false
    const loadSuggestions = async () => {
      const workspace = activeProject?.workspace
      const projectId = activeProject?.id
      const discovered: string[] = []
      const listDocs = window.api?.fs?.listMarkdownDocuments
      if (typeof listDocs === 'function' && workspace) {
        try {
          const docs = await listDocs({ rootPath: workspace })
          if (Array.isArray(docs)) {
            for (const doc of docs) {
              const rel =
                typeof doc === 'string'
                  ? doc
                  : (doc?.relativePath ?? doc?.filePath ?? '').trim()
              if (rel && /\.md$/i.test(rel)) discovered.push(rel)
            }
          }
        } catch {
          // Fall through to orchFetchJson('files')
        }
      }
      if (discovered.length === 0) {
        try {
          const res = await orchFetchJson<{
            files?: Array<string | { path?: string }>
          }>('files', {
            project: projectId,
            query: { limit: 200 }
          })
          if (Array.isArray(res?.files)) {
            for (const entry of res.files) {
              const rel = (typeof entry === 'string' ? entry : entry?.path ?? '').trim()
              if (rel && /\.md$/i.test(rel)) discovered.push(rel)
            }
          }
        } catch {
          // Suggestions are optional.
        }
      }
      if (!cancelled) {
        setMarkdownSuggestions([...new Set(discovered)].sort())
      }
    }
    void loadSuggestions()
    return () => {
      cancelled = true
    }
  }, [open, mode, activeProject?.id, activeProject?.workspace])

  const filteredSuggestions = useMemo(() => {
    const q = sourcePath.trim().toLowerCase()
    const list = q
      ? markdownSuggestions.filter((item) => item.toLowerCase().includes(q))
      : markdownSuggestions
    return list.slice(0, 6)
  }, [markdownSuggestions, sourcePath])

  const derivedPathSlug = useMemo(
    () => (sourcePath.trim() ? deriveOrchSkillSlugFromPath(sourcePath) : ''),
    [sourcePath]
  )

  const handleLoadFromPath = useCallback(
    async (explicitPath?: string) => {
      const targetPath = (explicitPath ?? sourcePath).trim()
      if (!targetPath) return
      setLoadingPath(true)
      setError(null)
      try {
        const preview = await previewOrchSkillFromPath({
          sourcePath: targetPath,
          projectId: activeProject?.id
        })
        setSourcePath(targetPath)
        setName(preview.name)
        setDescription(preview.description)
        setDraft(preview.content)
        setResolvedPath(preview.resolved_path || targetPath)
        setPathLoaded(true)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingPath(false)
      }
    },
    [activeProject?.id, sourcePath]
  )

  const handleSelectZipFile = useCallback(
    async (file: File | null | undefined) => {
      if (!file) return
      if (!file.name.toLowerCase().endsWith('.zip')) {
        setError(
          tr(
            'orch.pass4.skillZipOnlyError',
            isZh ? '请选择 .zip 压缩包文件。' : 'Please select a .zip archive.'
          )
        )
        return
      }
      if (file.size === 0) {
        setError(
          tr('orch.pass4.skillZipEmptyError', isZh ? '所选 zip 文件为空。' : 'Selected zip file is empty.')
        )
        return
      }
      if (file.size > MAX_ORCH_SKILL_ZIP_BYTES) {
        setError(
          tr(
            'orch.pass4.skillZipTooLargeError',
            isZh ? 'zip 文件不能超过 10 MB。' : 'Zip file exceeds the 10 MB limit.'
          )
        )
        return
      }
      setLoadingZip(true)
      setError(null)
      try {
        const encoded = await readFileAsBase64(file)
        const preview = await previewOrchSkillFromZip({
          zipBase64: encoded,
          filename: file.name,
          projectId: activeProject?.id
        })
        setZipFilename(file.name)
        setZipBase64(encoded)
        setZipSize(file.size)
        setZipFiles(preview.files)
        setZipDerivedName(preview.name)
        setName(preview.name)
        setDescription(preview.description)
        setDraft(preview.content)
      } catch (err) {
        setZipFilename('')
        setZipBase64('')
        setZipSize(0)
        setZipFiles([])
        setZipDerivedName('')
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingZip(false)
        if (zipInputRef.current) zipInputRef.current.value = ''
      }
    },
    [activeProject?.id, isZh, tr]
  )

  const clearZipSelection = useCallback(() => {
    setZipFilename('')
    setZipBase64('')
    setZipSize(0)
    setZipFiles([])
    setZipDerivedName('')
    setName('')
    setDescription('')
    setDraft(undefined)
    setError(null)
    if (zipInputRef.current) zipInputRef.current.value = ''
  }, [])

  const canSubmit =
    mode === 'zip'
      ? Boolean(zipBase64 && !loadingZip)
      : mode === 'path'
        ? Boolean(sourcePath.trim())
        : Boolean(name.trim() && manualContent.trim())

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    setSaving(true)
    setError(null)
    try {
      if (mode === 'zip') {
        await saveOrchManagedSkillFromZip({
          zipBase64,
          filename: zipFilename,
          scope,
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(draft !== undefined ? { content: draft } : {}),
          projectId: activeProject?.id
        })
      } else if (mode === 'path') {
        await saveOrchManagedSkill({
          sourcePath: sourcePath.trim(),
          scope,
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(pathLoaded || draft !== undefined ? { content: draft ?? '' } : {}),
          projectId: activeProject?.id
        })
      } else {
        await saveOrchManagedSkill({
          name: name.trim(),
          scope,
          description: description.trim() || undefined,
          content: manualContent,
          projectId: activeProject?.id
        })
      }
      window.dispatchEvent(new Event(INSTALLED_AGENT_SKILLS_CHANGED_EVENT))
      setOpen(false)
      resetForm()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="toolbar"
        data-testid="orch-new-skill-button"
        onClick={() => setOpen(true)}
      >
        <Plus className="size-3.5" />
        {tr('orch.skill.newSkill', isZh ? '新建 Skill' : 'New Skill')}
      </Button>

      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen)
          if (!nextOpen && !saving) {
            setError(null)
          }
        }}
      >
        <DialogContent
          phoneSheet
          size="form"
          scrollable
          busy={saving}
          data-testid="orch-new-skill-dialog"
          className="sm:max-w-[540px]"
        >
          <DialogHeader className="space-y-1">
            <DialogTitle className="text-base">
              {tr('orch.skill.newSkill', isZh ? '新建 Skill' : 'New Skill')}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {tr(
                'orch.pass4.skillModalSubtitle',
                isZh
                  ? '保存至项目 (.orch/skills/) 或全局 (~/.orch/skills/)。'
                  : 'Save to Project (.orch/skills/) or Global (~/.orch/skills/).'
              )}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-3">
            <ToggleGroup
              type="single"
              variant="segmented-card"
              value={mode}
              onValueChange={(value) => {
                if (value === 'manual' || value === 'path' || value === 'zip') {
                  setMode(value)
                  setError(null)
                }
              }}
              aria-label={tr(
                'orch.pass4.skillCreateMode',
                isZh ? '创建方式' : 'Creation mode'
              )}
            >
              <ToggleGroupItem
                value="manual"
                className="text-xs"
                data-testid="orch-skill-mode-manual"
              >
                {tr('orch.pass4.skillModeManual', isZh ? '手动创建' : 'Write Manually')}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="path"
                className="text-xs"
                data-testid="orch-skill-mode-path"
              >
                {tr(
                  'orch.pass4.skillModeFromPath',
                  isZh ? '从 Markdown 路径创建' : 'From Markdown Path'
                )}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="zip"
                className="text-xs"
                data-testid="orch-skill-mode-zip"
              >
                {tr('orch.pass4.skillModeUploadZip', isZh ? '上传 Zip' : 'Upload Zip')}
              </ToggleGroupItem>
            </ToggleGroup>

            {mode === 'zip' ? (
              <div className="space-y-2">
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip,application/x-zip-compressed"
                  className="hidden"
                  data-testid="orch-skill-zip-file-input"
                  onChange={(e) => void handleSelectZipFile(e.target.files?.[0])}
                />
                <div
                  role="button"
                  tabIndex={0}
                  data-testid="orch-skill-zip-dropzone"
                  onClick={() => {
                    if (!loadingZip) zipInputRef.current?.click()
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !loadingZip) {
                      e.preventDefault()
                      zipInputRef.current?.click()
                    }
                  }}
                  onDragOver={(e) => {
                    e.preventDefault()
                    setDragActive(true)
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault()
                    setDragActive(false)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    setDragActive(false)
                    void handleSelectZipFile(e.dataTransfer.files?.[0])
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md border border-dashed px-3 py-4 text-center transition-colors ${
                    dragActive
                      ? 'border-primary bg-primary/5'
                      : 'border-border/80 bg-muted/20 hover:border-border hover:bg-muted/40'
                  }`}
                >
                  {loadingZip ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <LoadingSpinner className="size-4" />
                      <span>
                        {tr(
                          'orch.pass4.skillZipInspecting',
                          isZh ? '正在解析 zip 压缩包…' : 'Inspecting zip archive…'
                        )}
                      </span>
                    </div>
                  ) : zipFilename ? (
                    <div className="flex w-full items-center justify-between gap-2 text-left">
                      <div className="flex min-w-0 items-center gap-2">
                        <FileArchive className="size-4 shrink-0 text-primary" />
                        <div className="min-w-0">
                          <div
                            data-testid="orch-skill-zip-filename"
                            className="truncate font-mono text-xs font-medium text-foreground"
                            title={zipFilename}
                          >
                            {zipFilename}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {formatByteSize(zipSize)} ·{' '}
                            {tr(
                              'orch.pass4.skillZipFileCount',
                              isZh ? '共 {{count}} 个文件（点击可重新选择）' : '{{count}} files (click to replace)',
                              { count: zipFiles.length }
                            )}
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-testid="orch-skill-zip-clear-btn"
                        aria-label={tr('orch.pass4.skillZipClear', isZh ? '清除' : 'Clear')}
                        onClick={(e) => {
                          e.stopPropagation()
                          clearZipSelection()
                        }}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <>
                      <Upload className="size-4 text-muted-foreground" />
                      <div className="text-xs font-medium text-foreground">
                        {tr(
                          'orch.pass4.skillZipPrompt',
                          isZh
                            ? '点击选择或拖拽 .zip 文件到此处'
                            : 'Click to choose or drag & drop a .zip file here'
                        )}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {tr(
                          'orch.pass4.skillZipHint',
                          isZh
                            ? '包含 SKILL.md 及可选 scripts/、references/ 配套文件（最大 10 MB）'
                            : 'Include SKILL.md and optional companion files like scripts/ or references/ (max 10 MB)'
                        )}
                      </div>
                    </>
                  )}
                </div>

                {zipFiles.length > 0 ? (
                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-muted-foreground">
                      {tr(
                        'orch.pass4.skillZipIncludedFiles',
                        isZh ? '将一并导入的文件' : 'Included files'
                      )}
                    </span>
                    <div
                      data-testid="orch-skill-zip-file-list"
                      className="scrollbar-sleek flex max-h-20 flex-wrap gap-1 overflow-y-auto rounded-md border border-border/60 bg-muted/20 p-1.5"
                    >
                      {zipFiles.slice(0, 24).map((rel) => (
                        <span
                          key={rel}
                          className="inline-flex max-w-full items-center gap-1 rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border/50"
                        >
                          <FileText className="size-3 shrink-0 text-muted-foreground" />
                          <span className="truncate">{rel}</span>
                        </span>
                      ))}
                      {zipFiles.length > 24 ? (
                        <span className="px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          +{zipFiles.length - 24}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {mode === 'path' ? (
              <div className="space-y-2">
                <div className="space-y-1">
                  <label
                    htmlFor="orch-skill-source-path"
                    className="block text-xs font-medium text-foreground"
                  >
                    {tr(
                      'orch.pass4.skillMarkdownPathLabel',
                      isZh ? 'Markdown 文件路径' : 'Markdown file path'
                    )}
                  </label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      id="orch-skill-source-path"
                      density="compact"
                      data-testid="orch-skill-source-path-input"
                      value={sourcePath}
                      onChange={(e) => {
                        setSourcePath(e.target.value)
                        setPathLoaded(false)
                        setResolvedPath(null)
                      }}
                      placeholder=".orch/skills/my-skill.md, docs/guide.md, or ~/notes/skill.md"
                      className="min-w-0 flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="toolbar"
                      data-testid="orch-skill-load-path-btn"
                      disabled={loadingPath || !sourcePath.trim()}
                      onClick={() => void handleLoadFromPath()}
                    >
                      {loadingPath ? (
                        <LoadingSpinner className="size-3.5" />
                      ) : (
                        <FileText className="size-3.5" />
                      )}
                      {tr('orch.pass4.skillLoadPath', isZh ? '加载' : 'Load')}
                    </Button>
                  </div>
                  {resolvedPath ? (
                    <p
                      data-testid="orch-skill-resolved-path"
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={resolvedPath}
                    >
                      {tr(
                        'orch.pass4.skillLoadedFrom',
                        isZh ? '已加载：{{path}}' : 'Loaded: {{path}}',
                        { path: resolvedPath }
                      )}
                    </p>
                  ) : null}
                </div>

                {filteredSuggestions.length > 0 ? (
                  <div className="space-y-1">
                    <span className="block text-[11px] font-medium text-muted-foreground">
                      {tr(
                        'orch.pass4.skillWorkspaceMdFiles',
                        isZh ? '工作区 Markdown 文件' : 'Workspace Markdown files'
                      )}
                    </span>
                    <div
                      data-testid="orch-skill-md-suggestions"
                      className="scrollbar-sleek flex max-h-24 flex-wrap gap-1 overflow-y-auto rounded-md border border-border/60 bg-muted/20 p-1.5"
                    >
                      {filteredSuggestions.map((relPath) => (
                        <Button
                          key={relPath}
                          type="button"
                          variant={sourcePath.trim() === relPath ? 'secondary' : 'ghost'}
                          size="xs"
                          data-testid={`orch-skill-md-suggestion-${relPath}`}
                          className="max-w-full font-mono text-[11px]"
                          onClick={() => void handleLoadFromPath(relPath)}
                        >
                          <FileText className="size-3 shrink-0 text-muted-foreground" />
                          <span className="truncate">{relPath}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="space-y-1 sm:col-span-2">
                <label
                  htmlFor="orch-skill-name-input"
                  className="block text-xs font-medium text-foreground"
                >
                  {tr('orch.skill.skillName', isZh ? '技能名称' : 'Skill name')}
                  {mode === 'path' || mode === 'zip' ? (
                    <span className="ml-1 font-normal text-muted-foreground">
                      ({tr('orch.pass4.optionalAutoDerive', isZh ? '可选，默认自动推导' : 'optional')})
                    </span>
                  ) : null}
                </label>
                <Input
                  id="orch-skill-name-input"
                  density="compact"
                  data-testid="orch-skill-name-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={
                    mode === 'zip' && zipDerivedName
                      ? zipDerivedName
                      : mode === 'path' && derivedPathSlug
                        ? derivedPathSlug
                        : tr('orch.skill.skillNameLabel', 'skill-name')
                  }
                  className="font-mono text-xs"
                  required={mode === 'manual'}
                />
              </div>

              <div className="space-y-1">
                <span className="block text-xs font-medium text-foreground">
                  {tr('orch.skill.skillScope', isZh ? '技能范围' : 'Skill scope')}
                </span>
                <ToggleGroup
                  type="single"
                  variant="segmented-card"
                  value={scope}
                  onValueChange={(value) => {
                    if (value === 'project' || value === 'global') setScope(value)
                  }}
                >
                  <ToggleGroupItem value="project" className="text-xs">
                    {tr('orch.skill.project', isZh ? '项目' : 'Project')}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="global" className="text-xs">
                    {tr('orch.skill.global', isZh ? '全局' : 'Global')}
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="orch-skill-description-input"
                className="block text-xs font-medium text-foreground"
              >
                {tr('orch.skill.description', isZh ? '描述' : 'Description')}
              </label>
              <Input
                id="orch-skill-description-input"
                density="compact"
                data-testid="orch-skill-description-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tr(
                  'orch.skill.shortDescriptionShownInSkillPicker',
                  isZh
                    ? '在 $ 技能选择器中显示的简短描述'
                    : 'Short description shown in $ skill picker'
                )}
                className="text-xs"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="orch-skill-instructions-input"
                className="block text-xs font-medium text-foreground"
              >
                {tr('orch.skill.instructions', isZh ? '使用说明' : 'Instructions')}
              </label>
              <Textarea
                id="orch-skill-instructions-input"
                data-testid="orch-skill-instructions-input"
                value={mode === 'path' || mode === 'zip' ? (draft ?? '') : manualContent}
                onChange={(e) => setDraft(e.target.value)}
                rows={mode === 'path' || mode === 'zip' ? 6 : 8}
                className="font-mono text-xs"
                placeholder={
                  mode === 'zip'
                    ? tr(
                        'orch.pass4.skillZipInstructionsPlaceholder',
                        isZh
                          ? '选择 .zip 后自动加载 SKILL.md，可直接预览编辑并保存…'
                          : 'Choose a .zip archive to preview & edit SKILL.md before saving…'
                      )
                    : mode === 'path'
                      ? tr(
                          'orch.pass4.skillPathInstructionsPlaceholder',
                          isZh
                            ? '点击“加载”预览并编辑内容，或直接保存以从 Markdown 文件导入…'
                            : 'Click Load to preview & edit, or save directly to import from the Markdown file…'
                        )
                      : tr('orch.skill.skillMdMarkdownContent', 'SKILL.md markdown content')
                }
                required={mode === 'manual'}
              />
            </div>

            {error ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <OrchRequestFeedback detail={error} />
              </div>
            ) : null}

            <DialogFooter className="gap-1.5 pt-1">
              <Button
                type="button"
                variant="outline"
                size="toolbar"
                onClick={() => setOpen(false)}
              >
                {tr('orch.skill.cancel', isZh ? '取消' : 'Cancel')}
              </Button>
              <Button
                type="submit"
                size="toolbar"
                data-testid="orch-skill-save-btn"
                disabled={saving || !canSubmit}
              >
                {saving ? <LoadingSpinner className="size-3.5" /> : null}
                {saving
                  ? tr('orch.skill.saving', isZh ? '保存中…' : 'Saving…')
                  : tr('orch.skill.saveSkill', isZh ? '保存技能' : 'Save Skill')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
