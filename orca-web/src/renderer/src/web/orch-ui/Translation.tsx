import { useEffect, useState, useSyncExternalStore } from 'react'
import { NativeChatMarkdown } from '@/components/native-chat/markdown/NativeChatMarkdown'
import { NativeChatCodeBlock } from '@/components/native-chat/markdown/code/NativeChatCodeBlock'
import { getActiveOrchProjectId, orchFetchJson, subscribeActiveOrchProjectId } from '../orch-bridge/orch-url'

type Status = { online: boolean; installed: boolean; auto_translate: boolean; model: string }
type Translation = { translation?: string; detail?: string; partial?: boolean }
const statuses = new Map<string, Status>()
const loading = new Set<string>()
const listeners = new Set<() => void>()
function subscribe(callback: () => void) {
  listeners.add(callback)
  return () => { listeners.delete(callback) }
}
function publish(project: string, status: Status) {
  statuses.set(project, status)
  listeners.forEach(callback => callback())
}
async function refresh(project: string) {
  if (loading.has(project)) return
  loading.add(project)
  try {
    publish(project, await orchFetchJson<Status>('translate-status', { project }))
  } catch {
    publish(project, { online: false, installed: false, auto_translate: false, model: 'qwen3:1.7b' })
  } finally { loading.delete(project) }
}
function useTranslator() {
  const project = useSyncExternalStore(subscribeActiveOrchProjectId, getActiveOrchProjectId)
  const status = useSyncExternalStore(subscribe, () => project ? statuses.get(project) : undefined)
  useEffect(() => {
    if (project && !status) void refresh(project)
  }, [project, status])
  return { project, status, ready: status?.online && status.installed }
}

export function ReplyTranslation({ text, latest }: { text: string; latest: boolean }) {
  const { project, status, ready } = useTranslator()
  const latin = text.match(/[a-z]/gi)?.length ?? 0
  const han = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0
  const eligible = latin >= 20 && han < latin / 4
  const [manual, setManual] = useState(0)
  const [result, setResult] = useState<Translation>()
  const enabled = eligible && ready && (manual > 0 || (latest && status?.auto_translate))
  useEffect(() => {
    if (!project || !enabled) return
    const controller = new AbortController()
    setResult(undefined)
    const timer = setTimeout(() => {
      void orchFetchJson<Translation>('translate', { project, body: { text }, signal: controller.signal })
        .then(value => { if (!controller.signal.aborted) setResult(value) })
        .catch(e => { if (!controller.signal.aborted) setResult({ detail: String(e) }) })
    }, 150)
    return () => { clearTimeout(timer); controller.abort() }
  }, [enabled, manual, project, text])
  if (!project || !eligible || !ready) return null
  if (enabled && result?.translation) return (
    <div className="mt-2 min-w-0 border-l-2 border-primary/40 pl-3 text-sm leading-relaxed">
      {result.partial && <div className="mb-1 text-xs text-muted-foreground">部分译文</div>}
      <NativeChatMarkdown
        content={result.translation}
        variant="document"
        className="text-sm"
        renderCodeBlock={NativeChatCodeBlock}
        linkifyFilePaths
      />
    </div>
  )
  if (enabled && !result) return <span className="text-xs text-muted-foreground">翻译中…</span>
  return <button type="button" className="mt-1 text-xs text-muted-foreground hover:underline"
    title={result?.detail} onClick={() => setManual(n => n + 1)}>{result ? '重试翻译' : '翻译'}</button>
}

export function DraftTranslation({ draft, setDraft, disabled }: {
  draft: string; setDraft: (next: (previous: string) => string) => void; disabled?: boolean
}) {
  const { project, status, ready } = useTranslator()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [undo, setUndo] = useState<{ original: string; translated: string }>()
  if (!project || !status) return null
  async function translate() {
    setBusy(true)
    setError('')
    try {
      const result = await orchFetchJson<Translation>('translate', { project, body: { text: draft, target: 'en' } })
      const translated = result.translation
      if (translated) {
        setDraft(previous => previous === draft ? translated : previous)
        setUndo({ original: draft, translated })
      } else setError(result.detail || '翻译失败')
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  return <div className="flex flex-wrap items-center gap-3 px-2 py-1 text-xs text-muted-foreground">
    {ready ? <>
      <label className="flex items-center gap-1" title={status.model}>
        <input type="checkbox" checked={status.auto_translate} disabled={busy}
          onChange={async e => {
            const on = e.target.checked
            setBusy(true)
            try {
              await orchFetchJson('translate-pref', { project, body: { on } })
              publish(project, { ...status, auto_translate: on })
              setError('')
            } catch (e) { setError(String(e)) } finally { setBusy(false) }
          }} />自动翻译
      </label>
      {undo && draft === undo.translated ?
        <button type="button" disabled={disabled} onClick={() => setDraft(previous =>
          previous === undo.translated ? undo.original : previous)}>恢复中文</button> :
        /[\u4e00-\u9fff]/.test(draft) && <button type="button" disabled={disabled || busy}
          onClick={() => void translate()}>{busy ? '翻译中…' : '草稿译为英文'}</button>}
    </> : <button type="button" onClick={() => void refresh(project)}>{status.model} 不可用 · 重试</button>}
    {error && <span role="alert">{error}</span>}
  </div>
}
