import { useTranslate } from '@/i18n/use-translate'

// Server diagnostics may contain filenames, model ids or authored text. Preserve them verbatim.
export function OrchRequestFeedback({detail, success}: {detail: string; success?: boolean}) {
  const t = useTranslate()
  return <details className="min-w-0 wrap-anywhere">
    <summary className="cursor-pointer">
      {success ? t('orch.common.success', 'Changes applied.') : t('orch.common.failed', 'Request failed.')}
      {' · '}{t('orch.common.details', 'Technical details')}
    </summary>
    <div className="mt-1 whitespace-pre-wrap">{detail}</div>
  </details>
}
