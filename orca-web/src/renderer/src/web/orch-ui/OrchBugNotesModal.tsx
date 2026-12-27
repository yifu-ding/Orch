import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Bug, Check, Copy, Download, ExternalLink } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Textarea } from '@/components/ui/textarea'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useOrchHubStore } from '../orch-bridge/orch-hub-store'
import { orchFetchJson, OrchHttpError } from '../orch-bridge/orch-url'
import { openOrchWorkspaceFileTab } from './orch-tab-actions'
import { OrchCompactButton } from './orch-ui-primitives'

export const ORCH_BUG_NOTES_FILE_PATH = '.orch/bug-notes.md'

export function formatBugNoteUtcTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`
}

export function appendBugNoteMarkdown(
  existing: string,
  note: string,
  date: Date = new Date()
): string {
  const trimmed = note.trim()
  if (!trimmed) return existing
  const entry = `## ${formatBugNoteUtcTimestamp(date)}\n\n${trimmed}\n`
  const base = existing.replace(/\s+$/, '')
  return base ? `${base}\n\n${entry}` : `# Bug Notes\n\n${entry}`
}

function countBugNoteEntries(markdown: string): number {
  const trimmed = markdown.trim()
  if (!trimmed) return 0
  const headings = trimmed.match(/^##\s+/gm)
  return headings ? headings.length : 1
}

function slugifyProjectName(raw: string | undefined | null): string {
  const clean = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return clean || 'orch'
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to execCommand fallback for non-HTTPS / proxy contexts.
  }
  try {
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
    el.style.pointerEvents = 'none'
    document.body.appendChild(el)
    el.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    document.body.removeChild(el)
    return ok
  } catch {
    return false
  }
}

export type OrchBugNotesModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function OrchBugNotesModal({
  open,
  onOpenChange
}: OrchBugNotesModalProps): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { activeProject } = useOrchHubStore()
  const projectId = activeProject?.id

  const [note, setNote] = useState('')
  const [markdownContent, setMarkdownContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const copiedTimerRef = useRef<number | null>(null)
  const statusTimerRef = useRef<number | null>(null)

  const titleLabel = t('orch.bugNotes.title', isZh ? '问题记录' : 'Bug Notes')
  const placeholderLabel = t(
    'orch.bugNotes.placeholder',
    isZh
      ? '随手记下遇到的问题或观察…（⌘/Ctrl+Enter 追加）'
      : 'Jot down a bug or observation... (Cmd/Ctrl+Enter to save)'
  )
  const appendLabel = t('orch.bugNotes.append', isZh ? '追加记录' : 'Save Note')
  const savingLabel = t('orch.bugNotes.saving', isZh ? '保存中…' : 'Saving...')
  const savedLabel = t(
    'orch.bugNotes.saved',
    isZh ? '已追加至 .orch/bug-notes.md' : 'Appended to .orch/bug-notes.md'
  )
  const copyLabel = t('orch.bugNotes.copyMarkdown', isZh ? '复制 Markdown' : 'Copy Markdown')
  const copiedLabel = t('orch.bugNotes.copied', isZh ? '已复制' : 'Copied')
  const downloadLabel = t('orch.bugNotes.downloadMd', isZh ? '下载 .md' : 'Download .md')
  const openEditorLabel = t('orch.bugNotes.openInEditor', isZh ? '打开 .md' : 'Open .md')

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current)
    }
  }, [])

  // Silently load accumulated .orch/bug-notes.md whenever the modal opens.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setError(null)
    setStatusMessage(null)
    setCopied(false)

    const loadExisting = async (): Promise<void> => {
      try {
        const res = await orchFetchJson<{
          ok?: boolean
          content?: string
          markdown?: string
        }>('bug-notes', { project: projectId })
        if (!cancelled) {
          setMarkdownContent(
            typeof res?.content === 'string'
              ? res.content
              : typeof res?.markdown === 'string'
                ? res.markdown
                : ''
          )
        }
        return
      } catch {
        // Fallback to reading .orch/bug-notes.md directly via GET /api/file.
      }
      try {
        const fileRes = await orchFetchJson<{ content?: string }>('file', {
          project: projectId,
          query: { path: ORCH_BUG_NOTES_FILE_PATH }
        })
        if (!cancelled) {
          setMarkdownContent(typeof fileRes?.content === 'string' ? fileRes.content : '')
        }
      } catch {
        if (!cancelled) {
          setMarkdownContent('')
        }
      }
    }

    void loadExisting()
    return () => {
      cancelled = true
    }
  }, [open, projectId])

  const exportMarkdown = useMemo(() => {
    if (note.trim()) {
      return appendBugNoteMarkdown(markdownContent, note)
    }
    return markdownContent
  }, [markdownContent, note])

  const entryCount = useMemo(() => countBugNoteEntries(markdownContent), [markdownContent])
  const charCount = markdownContent.length

  const flashStatus = useCallback((message: string) => {
    setStatusMessage(message)
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current)
    }
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage(null)
      statusTimerRef.current = null
    }, 3000)
  }, [])

  const handleSubmit = useCallback(async () => {
    const trimmed = note.trim()
    if (!trimmed || saving) return
    setSaving(true)
    setError(null)
    setStatusMessage(null)

    try {
      let updatedContent: string | null = null
      try {
        const res = await orchFetchJson<{
          ok?: boolean
          content?: string
          markdown?: string
        }>('bug-notes', {
          method: 'POST',
          project: projectId,
          body: { note: trimmed }
        })
        updatedContent =
          typeof res?.content === 'string'
            ? res.content
            : typeof res?.markdown === 'string'
              ? res.markdown
              : appendBugNoteMarkdown(markdownContent, trimmed)
      } catch (err) {
        if (err instanceof OrchHttpError && err.status === 404) {
          let latest = markdownContent
          try {
            const fileRes = await orchFetchJson<{ content?: string }>('file', {
              project: projectId,
              query: { path: ORCH_BUG_NOTES_FILE_PATH }
            })
            if (typeof fileRes?.content === 'string') {
              latest = fileRes.content
            }
          } catch {
            // File may not exist yet; start fresh.
          }
          const nextContent = appendBugNoteMarkdown(latest, trimmed)
          await orchFetchJson('file-save', {
            method: 'POST',
            project: projectId,
            body: { path: ORCH_BUG_NOTES_FILE_PATH, content: nextContent }
          })
          updatedContent = nextContent
        } else {
          throw err
        }
      }

      if (updatedContent !== null) {
        setMarkdownContent(updatedContent)
      }
      setNote('')
      flashStatus(savedLabel)
      queueMicrotask(() => {
        textareaRef.current?.focus()
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }, [flashStatus, markdownContent, note, projectId, savedLabel, saving])

  const handleCopyMarkdown = useCallback(async () => {
    const payload = exportMarkdown
    if (!payload.trim()) return
    const ok = await copyTextWithFallback(payload)
    if (ok) {
      setCopied(true)
      flashStatus(copiedLabel)
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        copiedTimerRef.current = null
      }, 2000)
    }
  }, [copiedLabel, exportMarkdown, flashStatus])

  const handleDownloadMarkdown = useCallback(() => {
    const payload = exportMarkdown
    if (!payload.trim()) return
    const slug = slugifyProjectName(activeProject?.id || activeProject?.name)
    const blob = new Blob([payload], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${slug}-bug-notes.md`
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }, [activeProject?.id, activeProject?.name, exportMarkdown])

  const handleOpenInEditor = useCallback(() => {
    openOrchWorkspaceFileTab(ORCH_BUG_NOTES_FILE_PATH, { project: activeProject })
    onOpenChange(false)
  }, [activeProject, onOpenChange])

  const handleTextareaKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit]
  )

  const summaryText =
    entryCount > 0
      ? isZh
        ? `已累计 ${entryCount} 条 · ${charCount} 字符`
        : `${entryCount} ${entryCount === 1 ? 'note' : 'notes'} · ${charCount} chars`
      : isZh
        ? '暂无已保存记录'
        : 'No saved notes yet'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="form"
        showCloseButton
        className="sm:max-w-md"
        data-testid="orch-bug-notes-modal"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          textareaRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 text-sm">
            <span className="inline-flex items-center gap-1.5">
              <Bug className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {titleLabel}
            </span>
            <span className="inline-flex items-center rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] font-normal text-muted-foreground">
              {ORCH_BUG_NOTES_FILE_PATH}
            </span>
            {activeProject?.name ? (
              <span className="truncate text-[11px] font-normal text-muted-foreground">
                {activeProject.name}
              </span>
            ) : null}
          </DialogTitle>
          <DialogDescription className="sr-only">{placeholderLabel}</DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Textarea
            ref={textareaRef}
            data-testid="orch-bug-notes-textarea"
            rows={5}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={handleTextareaKeyDown}
            placeholder={placeholderLabel}
            disabled={saving}
            className="min-h-[112px] resize-y text-xs leading-relaxed"
          />

          <div className="flex min-h-5 flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span data-testid="orch-bug-notes-summary">{summaryText}</span>
            {error ? (
              <span
                role="alert"
                data-testid="orch-bug-notes-error"
                className="text-destructive"
              >
                {error}
              </span>
            ) : statusMessage ? (
              <span
                role="status"
                data-testid="orch-bug-notes-status"
                className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
              >
                <Check className="size-3" aria-hidden="true" />
                {statusMessage}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <OrchCompactButton
              type="button"
              size="xs"
              variant="outline"
              data-testid="orch-bug-notes-copy"
              disabled={!exportMarkdown.trim()}
              onClick={() => void handleCopyMarkdown()}
            >
              {copied ? (
                <Check className="size-3" aria-hidden="true" />
              ) : (
                <Copy className="size-3" aria-hidden="true" />
              )}
              {copied ? copiedLabel : copyLabel}
            </OrchCompactButton>

            <OrchCompactButton
              type="button"
              size="xs"
              variant="outline"
              data-testid="orch-bug-notes-download"
              disabled={!exportMarkdown.trim()}
              onClick={handleDownloadMarkdown}
            >
              <Download className="size-3" aria-hidden="true" />
              {downloadLabel}
            </OrchCompactButton>

            <OrchCompactButton
              type="button"
              size="xs"
              variant="ghost"
              data-testid="orch-bug-notes-open-file"
              onClick={handleOpenInEditor}
            >
              <ExternalLink className="size-3" aria-hidden="true" />
              {openEditorLabel}
            </OrchCompactButton>
          </div>

          <OrchCompactButton
            type="button"
            size="toolbar"
            variant="default"
            data-testid="orch-bug-notes-submit"
            disabled={!note.trim() || saving}
            onClick={() => void handleSubmit()}
          >
            {saving ? <LoadingSpinner className="size-3.5" /> : null}
            {saving ? savingLabel : appendLabel}
          </OrchCompactButton>
        </div>
      </DialogContent>
    </Dialog>
  )
}
