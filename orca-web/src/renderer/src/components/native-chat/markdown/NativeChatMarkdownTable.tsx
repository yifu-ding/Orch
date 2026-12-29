import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { htmlTableToMarkdown, selectedTableToMarkdown } from './native-chat-table-markdown'

export function NativeChatMarkdownTable({
  dir,
  children
}: {
  dir?: 'ltr' | 'rtl' | 'auto'
  children?: ReactNode
}): React.JSX.Element {
  const tr = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const tableRef = useRef<HTMLTableElement | null>(null)
  const resetTimerRef = useRef<number | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current)
      }
    }
  }, [])

  const handleCopyButton = useCallback(async () => {
    const table = tableRef.current
    if (!table) return
    const md = htmlTableToMarkdown(table)
    if (!md) return
    try {
      await navigator.clipboard.writeText(md)
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = md
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    setCopied(true)
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current)
    }
    resetTimerRef.current = window.setTimeout(() => {
      setCopied(false)
      resetTimerRef.current = null
    }, 1500)
  }, [])

  const handleCopyEvent = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    const table = tableRef.current
    if (!table || !event.clipboardData) return
    const md = selectedTableToMarkdown(table, window.getSelection())
    if (!md) return
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0) {
      const div = document.createElement('div')
      div.appendChild(selection.getRangeAt(0).cloneContents())
      if (div.innerHTML) {
        event.clipboardData.setData('text/html', div.innerHTML)
      }
    }
    event.clipboardData.setData('text/plain', md)
    event.preventDefault()
  }, [])

  const label = copied
    ? tr('orch.markdown.tableCopied', isZh ? '已复制 Markdown' : 'Copied Markdown')
    : tr('orch.markdown.copyTableMarkdown', isZh ? '复制 Markdown 表格' : 'Copy table as Markdown')

  return (
    <div className="group/md-table my-3 max-w-full">
      <div className="mb-1 flex justify-end">
        <button
          type="button"
          data-testid="native-chat-copy-table-markdown"
          aria-label={label}
          title={label}
          onClick={() => void handleCopyButton()}
          className={cn(
            'inline-flex h-5 items-center gap-1 rounded border border-border/70 bg-background/90 px-1.5 text-[11px] font-medium text-muted-foreground shadow-2xs transition-opacity',
            copied
              ? 'opacity-100 text-emerald-600 dark:text-emerald-400'
              : 'opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/md-table:opacity-100'
          )}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          <span>{copied ? (isZh ? '已复制' : 'Copied') : 'MD'}</span>
        </button>
      </div>
      <div
        className="max-w-full overflow-x-auto rounded-md border border-border/60"
        onCopy={handleCopyEvent}
      >
        <table
          ref={tableRef}
          dir={dir}
          className="min-w-full border-collapse text-[13px] [&_td]:border [&_td]:border-border/50 [&_td]:px-2 [&_td]:py-1.5 [&_th]:border [&_th]:border-border/50 [&_th]:bg-muted/60 [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-start [&_th]:font-semibold"
        >
          {children}
        </table>
      </div>
    </div>
  )
}
