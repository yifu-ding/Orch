import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { useIntlLocale } from '@/i18n/use-translate'
import { orchFetchJson, type OrchCommandResult } from '../orch-bridge/orch-url'
import { getOrchHubSnapshot } from '../orch-bridge/orch-hub-store'
import { openOrchWorkspaceFileTab } from './orch-tab-actions'

type Info = { run: string; path: string; version: string; title: string; skill: boolean }

export function ReportButton({ project, scope, item, variant = 'icon', onBeforeOpen }: {
  project: string
  scope: 'assignment' | 'milestone' | 'project'
  item: string
  variant?: 'icon' | 'pill'
  onBeforeOpen?: () => void
}) {
  const zh = useIntlLocale().startsWith('zh')
  const [dialog, setDialog] = useState<{ info?: Info; error?: string } | null>(null)
  const [checking, setChecking] = useState(false)
  const label = zh ? '报告' : 'Report'

  async function handleClick() {
    if (checking) return
    setChecking(true)
    try {
      const info = await orchFetchJson<Info>('reports', { project, query: { scope, key: item } })
      if (info.version && info.path) {
        const target = getOrchHubSnapshot().projects.find(p => p.id === project)
        if (target) {
          onBeforeOpen?.()
          openOrchWorkspaceFileTab(info.path, { project: target, preview: true })
          return
        }
      }
      setDialog({ info })
    } catch (e) {
      setDialog({ error: String(e) })
    } finally {
      setChecking(false)
    }
  }

  return <>
    {variant === 'pill' ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        className="h-6 rounded-full px-2 text-[11px]"
        disabled={checking}
        aria-label={label + ' · ' + item}
        title={label}
        onClick={() => void handleClick()}
      >
        <FileText className="size-3" /> {label}
      </Button>
    ) : (
      <Button
        size="icon-xs"
        variant="ghost-muted"
        disabled={checking}
        aria-label={label + ' · ' + item}
        title={label}
        onClick={() => void handleClick()}
      >
        <FileText className="size-3.5" />
      </Button>
    )}
    {dialog && (
      <ReportDialog
        key={JSON.stringify([project, scope, item])}
        project={project}
        scope={scope}
        item={item}
        zh={zh}
        initialInfo={dialog.info}
        initialError={dialog.error}
        close={() => setDialog(null)}
      />
    )}
  </>
}

function ReportDialog({ project, scope, item, zh, initialInfo, initialError, close }: {
  project: string
  scope: string
  item: string
  zh: boolean
  initialInfo?: Info
  initialError?: string
  close: () => void
}) {
  const [info, setInfo] = useState<Info | undefined>(initialInfo)
  const [request, setRequest] = useState('')
  const [error, setError] = useState(initialError ?? '')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [id] = useState(() => 'report_' + Date.now() + '_' + Math.random().toString(36).slice(2))
  useEffect(() => {
    if (initialInfo || initialError) return
    const controller = new AbortController()
    void orchFetchJson<Info>('reports', { project, query: { scope, key: item }, signal: controller.signal })
      .then(setInfo).catch(e => { if (!controller.signal.aborted) setError(String(e)) })
    return () => controller.abort()
  }, [project, scope, item, initialInfo, initialError])

  async function send() {
    if (!info || busy || sent) return
    setBusy(true)
    setError('')
    try {
      const res = await orchFetchJson<OrchCommandResult>('reports', {
        project, body: { ...info, id, scope, key: item, request }
      })
      if (!res.ok) throw new Error(res.error || res.shown || 'Request failed')
      setSent(true)
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }

  const action = zh ? '生成报告' : 'Generate report'
  return <Dialog open onOpenChange={value => { if (!value) close() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{action} · {item}</DialogTitle>
        <DialogDescription>{info?.title ?? '…'}</DialogDescription>
      </DialogHeader>
      {info && <>
        <code className="break-all text-xs">{info.path}</code>
        <p className="text-xs text-muted-foreground">{zh
          ? '由负责的 Worker 按本机 report 技能整理已有结果，不重跑实验。'
          : 'Ask the responsible worker to use the local report skill and existing results only.'}</p>
        {!info.skill && <p role="alert">Missing ~/.codex/skills/report/SKILL.md</p>}
        {sent ? <p role="status">{zh ? '请求已提交，请在对话中查看进度。' : 'Request sent. Follow progress in chat.'}</p>
          : <Textarea value={request} onChange={e => setRequest(e.target.value)} disabled={busy}
              placeholder={zh ? '补充要求（可选）' : 'Additional instructions (optional)'} />}
      </>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        {sent ? <Button onClick={close}>{zh ? '关闭' : 'Close'}</Button>
          : <Button disabled={!info?.skill || busy} onClick={() => void send()}>{busy ? '…' : action}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
