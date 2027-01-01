import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { getUiLanguageTag, translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Check, Plus, Users, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import {
  ORCH_BTN_ICON_XS_SIZE,
  ORCH_BTN_INLINE_SIZE,
  ORCH_BTN_SIZE,
  OrchCompactButton,
  OrchCompactFooter,
  formatOrchJobElapsed
} from './orch-ui-primitives'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogHeader, Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { AgentVariantIcon } from '@/components/agent/icons/AgentVariantIcon'
import {
  OrchDraftModelPicker,
  OrchMemberModelPicker
} from '@/components/native-chat/session/options/controls/NativeChatSessionOptionPickers'
import { NativeChatEffortControl } from '@/components/native-chat/session/options/controls/NativeChatEffortControl'
import type { SessionOptionDescriptor } from '#shared/native-chat/input/native-chat-session-options'
import {
  refreshOrchProjectState,
  updateOrchProjectNamingModelLocal,
  useOrchHubStore
} from '../orch-bridge/orch-hub-store'
import { agentIsBusy, cleanOrchModelName, mapOrchBackendToOrcaAgent, openJobIds, resolveOrchEffectiveEffort, type OrchRosterMember } from '../orch-bridge/orch-roster'
import { orchFetchJson, sendOrchCommand, type OrchUserCommandType } from '../orch-bridge/orch-url'
import {
  fetchOrchNamingModelFast,
  getCachedOrchModels,
  getCachedOrchNamingModel,
  normalizeOrchNamingModel,
  setCachedOrchModels,
  setCachedOrchNamingModel,
  type OrchModelEntry,
  type OrchModelsResponse
} from '../orch-bridge/orch-skills-accounts-api'

type AgentProps = { projectId: string; member: OrchRosterMember }
type NamingBackup = { backend: string; model: string; effort: string }
type Naming = { backend: string; model: string; effort: string; backups?: NamingBackup[] }
export const orchApplyTiming = (busy: boolean) => busy
  ? translate('orch.agentControls.queuedAppliesAfterCurrentTurnFinishes', "Queued — applies after current turn finishes")
  : translate('orch.agentControls.appliesImmediatelyAgentIsIdle', "Applies immediately (agent is idle)")
const failure = (error: unknown) => error instanceof Error ? error.message : String(error)

function Panel({ wide, pending, title, description, onClose, children }: {
  wide?: boolean; pending?: boolean; title: string; description: string; onClose: () => void; children: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent size="form" phoneSheet scrollable busy={pending} className={wide ? "sm:max-w-[580px] text-sm" : "text-sm"}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

function useSubmission(onClose: () => void) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function run(save: () => Promise<void>, closeAfterSave = true) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await save()
      if (closeAfterSave) onClose()
    } catch (err) {
      setError(failure(err))
    } finally {
      setPending(false)
    }
  }
  return { pending, run, error: error && <div role="alert" className="text-destructive"><OrchRequestFeedback detail={error} /></div> }
}

async function command(projectId: string, type: OrchUserCommandType, args: Record<string, unknown>) {
  await sendOrchCommand(type, args, projectId)
  await refreshOrchProjectState(projectId)
}

export function useOrchCatalog(project: string, options: {
  agent?: string; request?: number; includeDiscovered?: boolean; initialModels?: OrchModelEntry[]
} = {}) {
  const { agent, request = 1, includeDiscovered = true, initialModels } = options
  const seedFromCacheOrInitial = (): OrchModelsResponse | undefined => {
    if (!request) return undefined
    const hit = getCachedOrchModels(project, { agent, includeDiscovered })
    if (hit && (hit.exact || hit.data.models.length > 0)) return hit.data
    if (initialModels && initialModels.length > 0) return { models: initialModels }
    return undefined
  }
  const [data, setData] = useState<OrchModelsResponse | undefined>(seedFromCacheOrInitial)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!request) return
    const hit = getCachedOrchModels(project, { agent, includeDiscovered })
    if (hit && (hit.exact || hit.data.models.length > 0)) {
      setData(prev => prev ?? hit.data)
    } else if (initialModels && initialModels.length > 0) {
      setData(prev => prev ?? { models: initialModels })
    }
    if (hit?.exact && hit.fresh) {
      setError('')
      setData(hit.data)
      return
    }
    setError('')
    const controller = new AbortController()
    void orchFetchJson<OrchModelsResponse>('models', {
      // WorkerAdd and SwitchModel resolve configured ids. Naming takes a literal CLI model.
      project, query: { agent, include_discovered: includeDiscovered ? 1 : 0 }, signal: controller.signal
    }).then(result => {
      if (!controller.signal.aborted) {
        const normalized: OrchModelsResponse = {
          models: Array.isArray(result?.models) ? result.models : [],
          backup_preview: result?.backup_preview
        }
        setCachedOrchModels(project, { agent, includeDiscovered }, normalized)
        setData(normalized)
      }
    }).catch((err) => {
      if (!controller.signal.aborted) setError(failure(err))
    })
    return () => controller.abort()
  }, [project, agent, request, includeDiscovered])
  useEffect(() => {
    if (!data && initialModels && initialModels.length > 0) {
      setData({ models: initialModels })
    }
  }, [data, initialModels])
  return { data, error, loading: !data && !error }
}

const NORMALIZED_PROVIDER_NAMES: Record<string, string> = {
  claude: 'Anthropic',
  anthropic: 'Anthropic',
  codex: 'OpenAI',
  openai: 'OpenAI',
  agy: 'Google',
  antigravity: 'Google',
  gemini: 'Google',
  google: 'Google',
  qwen: 'Qwen',
  'qwen-code': 'Qwen',
  qoder: 'Qoder',
  opencode: 'OpenCode'
}

export function isDiscoveredOrchModelId(id: string | undefined): boolean {
  return /^discovered:/i.test((id ?? '').trim())
}

function inferOrchProviderFromLabel(label: string | undefined): string {
  const text = (label ?? '').trim()
  if (!text.endsWith('）')) return ''
  let depth = 0
  let start = -1
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i]
    if (ch === '）') depth++
    else if (ch === '（') {
      depth--
      if (depth === 0) {
        start = i
        break
      }
    }
  }
  if (start < 0) return ''
  const inner = text.slice(start + 1, -1).trim()
  if (!inner) return ''
  depth = 0
  let lastComma = -1
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch === '（') depth++
    else if (ch === '）') depth = Math.max(0, depth - 1)
    else if (ch === '，' && depth === 0) lastComma = i
  }
  return (lastComma >= 0 ? inner.slice(lastComma + 1) : inner).trim()
}

function inferOrchProviderFromCcsModel(model: string | undefined): string {
  const match = /^ccs-claude-([\w-]+)--/.exec((model ?? '').trim())
  return match?.[1] ?? ''
}

export function normalizeOrchProviderLabel(
  entry: Pick<OrchModelEntry, 'backend' | 'provider' | 'id' | 'model' | 'label'> | undefined,
  fallbackBackend?: string
): string {
  const raw = (entry?.provider ?? '').trim()
  const entryId = (entry?.id ?? '').trim()
  const entryModel = (entry?.model ?? '').trim()
  const looksInvalid =
    !raw ||
    isDiscoveredOrchModelId(raw) ||
    (entryId !== '' && raw === entryId) ||
    (entryModel !== '' && raw === entryModel)
  if (!looksInvalid) {
    return NORMALIZED_PROVIDER_NAMES[raw.toLowerCase()] ?? raw
  }
  const fromLabel = inferOrchProviderFromLabel(entry?.label)
  if (fromLabel) {
    return NORMALIZED_PROVIDER_NAMES[fromLabel.toLowerCase()] ?? fromLabel
  }
  const fromCcs =
    inferOrchProviderFromCcsModel(entryModel) ||
    inferOrchProviderFromCcsModel(entryId.replace(/^discovered:[^:]+:/i, ''))
  if (fromCcs) {
    return NORMALIZED_PROVIDER_NAMES[fromCcs.toLowerCase()] ?? fromCcs
  }
  const source = (entry?.backend || fallbackBackend || '').trim().toLowerCase()
  if (source === 'opencode' && entryId && !isDiscoveredOrchModelId(entryId)) {
    const prefix = /^([^./:]+)[./:]/.exec(entryId.replace(/^opencode[./:]/i, ''))?.[1]
    if (prefix) {
      return NORMALIZED_PROVIDER_NAMES[prefix.toLowerCase()] ?? prefix
    }
  }
  if (source && NORMALIZED_PROVIDER_NAMES[source]) {
    return NORMALIZED_PROVIDER_NAMES[source]
  }
  const family = entryModel.toLowerCase().split(/[- .]/)[0] ?? ''
  if (family === 'gpt') return 'OpenAI'
  return NORMALIZED_PROVIDER_NAMES[family] ?? ''
}

export function isInternalSyntheticBackend(backend: string | undefined): boolean {
  const clean = (backend ?? '').trim().toLowerCase()
  return clean === 'command' || clean === 'mock'
}

export function filterOrchPickerModels(
  models: readonly OrchModelEntry[],
  activeModelId?: string | null
): OrchModelEntry[] {
  const rankOf = (m: OrchModelEntry): number => {
    if (activeModelId && (m.id === activeModelId || m.model === activeModelId)) return 0
    return isDiscoveredOrchModelId(m.id) ? 2 : 1
  }
  const deduped: OrchModelEntry[] = []
  const indexByKey = new Map<string, number>()

  for (const raw of models) {
    if (raw.available === false) continue
    if (isInternalSyntheticBackend(raw.backend)) {
      if (!(activeModelId && (raw.id === activeModelId || raw.model === activeModelId))) {
        continue
      }
    }
    const cleanProvider = normalizeOrchProviderLabel(raw)
    const normalized: OrchModelEntry = {
      ...raw,
      ...(cleanProvider ? { provider: cleanProvider } : { provider: undefined })
    }
    const harness = mapOrchBackendToOrcaAgent(normalized.backend)
    const cleanName = orchModelLabel(normalized).trim().toLowerCase()
    const key = `${harness}\0${cleanName}\0${cleanProvider.toLowerCase()}`
    const existingIdx = indexByKey.get(key)
    if (existingIdx === undefined) {
      indexByKey.set(key, deduped.length)
      deduped.push(normalized)
      continue
    }
    const existing = deduped[existingIdx]!
    const incomingWins = rankOf(normalized) < rankOf(existing)
    const preferred = incomingWins ? normalized : existing
    const secondary = incomingWins ? existing : normalized
    const mergedEfforts = [
      ...new Set([...(preferred.efforts ?? []), ...(secondary.efforts ?? [])].filter(Boolean))
    ]
    const mergedProvider =
      normalizeOrchProviderLabel(preferred) || normalizeOrchProviderLabel(secondary)
    deduped[existingIdx] = {
      ...preferred,
      ...(mergedProvider ? { provider: mergedProvider } : { provider: undefined }),
      efforts: mergedEfforts.length > 0 ? mergedEfforts : preferred.efforts,
      default_effort: preferred.default_effort || secondary.default_effort,
      harness_label: preferred.harness_label || secondary.harness_label
    }
  }
  return deduped
}

const PICKER_TRAILING_EFFORT_RE = /-(minimal|low|medium|high|xhigh)$/i
const PICKER_BARE_VENDOR_RE = /^(?:qwen\d*|glm|mini)$/i

export function cleanOrchPickerModelName(model: string, effort?: string): string {
  const withoutDiscovered = (model ?? '').trim().replace(/^discovered:[^:]+:/i, '')
  const cleaned = cleanOrchModelName(withoutDiscovered, effort)
  const trailing = PICKER_TRAILING_EFFORT_RE.exec(cleaned)
  if (trailing) {
    const stripped = cleaned.slice(0, -trailing[0].length)
    if (stripped && !PICKER_BARE_VENDOR_RE.test(stripped)) {
      return stripped
    }
  }
  return cleaned
}

export function findMatchingOrchModel(
  models: readonly OrchModelEntry[],
  member: Pick<OrchRosterMember, 'model' | 'model_name' | 'backend' | 'effort'>
): OrchModelEntry | undefined {
  const cleanMemberModel = cleanOrchPickerModelName(member.model || '', member.effort).toLowerCase()
  const cleanMemberName = member.model_name
    ? cleanOrchPickerModelName(member.model_name, member.effort).toLowerCase()
    : ''
  const targetHarness = member.backend ? mapOrchBackendToOrcaAgent(member.backend) : ''
  const sameHarness = (m: OrchModelEntry): boolean =>
    !targetHarness || mapOrchBackendToOrcaAgent(m.backend) === targetHarness
  const matchesCleanName = (m: OrchModelEntry): boolean => {
    const cleanId = cleanOrchPickerModelName(m.id, m.default_effort).toLowerCase()
    const cleanModel = cleanOrchPickerModelName(m.model || '', m.default_effort).toLowerCase()
    return (
      (cleanMemberModel !== '' &&
        (cleanId === cleanMemberModel || cleanModel === cleanMemberModel)) ||
      (cleanMemberName !== '' &&
        (cleanId === cleanMemberName || cleanModel === cleanMemberName))
    )
  }

  return (
    models.find((m) => sameHarness(m) && m.id === member.model) ??
    models.find((m) => m.id === member.model) ??
    models.find(
      (m) =>
        sameHarness(m) &&
        (m.model === member.model || (Boolean(member.model_name) && m.model === member.model_name))
    ) ??
    models.find((m) => sameHarness(m) && matchesCleanName(m)) ??
    models.find((m) => m.model === member.model) ??
    models.find(matchesCleanName)
  )
}

const MODEL_NAME_MAX_TIER_RE =
  /(?:^|[./:_-])(?:qwen[\w.-]*|glm[\w.-]*|doubao[\w.-]*|kimi[\w.-]*|minimax[\w.-]*|deepseek[\w.-]*)-max$/i

export function isModelNameMaxTier(model: string | undefined): boolean {
  const trimmed = (model ?? '').trim()
  if (!trimmed) return false
  const tail = trimmed.split('/').pop() ?? trimmed
  return MODEL_NAME_MAX_TIER_RE.test(tail)
}

export function sanitizeOrchEffortForModel(
  model: string | undefined,
  effort: string | undefined
): string {
  const clean = (effort ?? '').trim().toLowerCase()
  if (!clean) return ''
  // Never misparse a model tier suffix like `-max` in qwen4-max / qwen-max / qwen3-max / glm-4-max as effort="max".
  if (clean === 'max' && isModelNameMaxTier(model)) {
    return ''
  }
  return clean
}

export function fallbackOrchEfforts(backend: string | undefined, model?: string): string[] {
  const clean = (backend ?? '').trim().toLowerCase()
  const modelLower = (model ?? '').trim().toLowerCase()
  if (clean.includes('claude')) return ['low', 'medium', 'high', 'max']
  if (clean.includes('codex')) return ['low', 'medium', 'high', 'xhigh']
  if (clean === 'agy' || clean.includes('antigravity')) {
    return ['low', 'medium', 'high', 'xhigh']
  }
  if (clean.includes('qwen')) {
    if (/(?:^|[./:_-])qwq(?:$|[./:_-])|-(?:max|pro)(?:$|[./:_-])/i.test(modelLower)) {
      return ['low', 'medium', 'high', 'xhigh']
    }
    return ['low', 'medium', 'high']
  }
  if (clean.includes('qoder') || clean.includes('opencode')) {
    return ['low', 'medium', 'high']
  }
  return []
}

export function resolveOrchModelEfforts(
  entry: (OrchModelEntry & { level_variants?: unknown }) | undefined,
  fallbackBackend?: string,
  fallbackModel?: string
): string[] {
  const explicit = (entry?.efforts ?? []).filter(Boolean)
  if (explicit.length > 0) return explicit
  const variants = entry?.level_variants
  const hasLevelVariants = Boolean(
    variants &&
      (Array.isArray(variants)
        ? variants.length > 0
        : typeof variants === 'object'
          ? Object.keys(variants as Record<string, unknown>).length > 0
          : Boolean(variants))
  )
  if (hasLevelVariants) return []
  return fallbackOrchEfforts(
    entry?.backend ?? fallbackBackend,
    entry?.model || entry?.id || fallbackModel
  )
}

export function orchModelLabel(
  entry: OrchModelEntry,
  _siblings?: readonly OrchModelEntry[]
): string {
  const raw = entry.model || entry.label || entry.id
  const safeEffort = sanitizeOrchEffortForModel(raw, entry.default_effort)
  return cleanOrchPickerModelName(raw, safeEffort)
}

export function orchEffortDescriptor(
  entry: OrchModelEntry | undefined,
  effort: string,
  fallbackBackend?: string,
  fallbackModel?: string
): SessionOptionDescriptor {
  const modelRef = entry?.model || entry?.id || fallbackModel
  const safeEffort = sanitizeOrchEffortForModel(modelRef, effort)
  const resolved = resolveOrchModelEfforts(entry, fallbackBackend, modelRef)
  const levels = [...new Set([...resolved, safeEffort].filter(Boolean))]
  return {
    id: 'effort', label: translate('orch.agentControls.effort', "Effort"), category: 'thought_level', transport: 'agent-session',
    settable: levels.length > 0, valueSource: safeEffort ? 'reported' : 'default',
    kind: { type: 'select', currentValue: safeEffort || undefined, choices: levels.map(value => ({ value, label: translate('orch.terms.' + value, value) })) }
  }
}

function Provider({ entry, backend, id, label }: {
  entry?: OrchModelEntry; backend: string; id: string; label: string
}) {
  const source = (entry?.backend || backend || id.split(/[./:]/)[0] || '').toLowerCase()
  const provider = normalizeOrchProviderLabel(
    entry ?? { id, backend: source, model: label },
    source
  )
  if (!provider || label.toLowerCase().startsWith(provider.toLowerCase())) return null
  return <><span className="text-muted-foreground">{provider}</span><span className="text-muted-foreground/60">·</span></>
}

export function OrchModelRow({ id, models = [], backend, name, effort, showProvider }: {
  id: string; showProvider?: boolean; models?: OrchModelEntry[]; backend?: string; name?: string; effort?: string
}) {
  const tr = useTranslate()
  const entry = models.find(m => m.id === id)
  const source = entry?.backend || backend || id.split(/[./]/)[0] || ''
  const rawName = entry?.model || name || id
  const level = sanitizeOrchEffortForModel(rawName, effort || entry?.default_effort || '')
  const label = cleanOrchPickerModelName(rawName, level)
  return <span title={id} className="inline-flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
    {/^(claude|agy|antigravity|gemini|codex|opencode|qwen|qoder)$/i.test(source)
      ? <AgentVariantIcon agent={mapOrchBackendToOrcaAgent(source)} size={14} /> : <Users size={14} />}
    {showProvider && <Provider entry={entry} backend={source} id={id} label={label} />}
    {label}
    {level && <Badge variant="compactMuted">{tr('orch.terms.' + (level ?? '').toLowerCase(), (level) ?? '')}</Badge>}
  </span>
}

function MemberModel({ member, models }: {member: OrchRosterMember; models?: OrchModelEntry[]}) {
  return <OrchModelRow id={member.model} backend={member.backend} name={member.model_name} effort={member.effort} models={models} />
}

function PendingModels({ member, models }: {member: OrchRosterMember; models?: OrchModelEntry[]}) {
  const tr = useTranslate()
  const switching = member.switching_model
  return <>
    {switching && <div>{tr('orch.agentControls.switching', "Switching ·")} <OrchModelRow id={switching} models={models} /></div>}
    {member.queued_model && <div>{tr('orch.agentControls.queued', "Queued ·")} <OrchModelRow id={member.queued_model} models={models} /></div>}
  </>
}

function ModelFields({ models, model, effort, onPick, onEffort, template, useDefault, loading, label, testId }: {
  models: OrchModelEntry[]
  model: string
  effort: string
  template?: OrchRosterMember
  useDefault?: boolean
  loading?: boolean
  label?: string
  testId?: string
  onPick: (id: string, effort: string) => void
  onEffort: (effort: string) => void
}) {
  const tr = useTranslate()
  const filteredModels = filterOrchPickerModels(models, model)
  const current = filteredModels.find((m) => m.id === model)
  const safeEffort = sanitizeOrchEffortForModel(current?.model || model, effort)
  const descriptor = orchEffortDescriptor(current, safeEffort, current?.backend, model)
  const placeholder = loading && !filteredModels.length
    ? tr('orch.agentControls.loading', 'Loading…')
    : template
      ? tr('orch.agentControls.defaultModelTemplate', 'Default ({{value0}})', {
          value0: cleanOrchModelName(template.model_name || template.model, sanitizeOrchEffortForModel(template.model, template.effort))
        })
      : tr('orch.agentControls.defaultModel', 'Default model')
  return (
    <div className="min-w-0 space-y-2">
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
        data-testid={testId ?? 'orch-primary-model-picker'}
      >
        <span className="text-xs font-medium text-muted-foreground">
          {label || tr('orch.agentControls.model', 'Model')}
        </span>
        <div className="flex items-center gap-1.5">
          {filteredModels.length > 0 || model ? (
            <OrchDraftModelPicker
              models={filteredModels}
              modelId={model}
              effort={safeEffort}
              closeOnPick
              placeholderLabel={placeholder}
              ariaLabel={label || tr('orch.agentControls.model', 'Model')}
              disabled={loading && !filteredModels.length}
              onChange={(nextId, nextEffort) => onPick(nextId, nextEffort)}
            />
          ) : (
            <span className="text-xs text-muted-foreground">
              {loading
                ? tr('orch.agentControls.loading', 'Loading…')
                : tr('orch.agentControls.noAvailableModels', 'No available models')}
            </span>
          )}
          {useDefault ? (
            <Button variant="ghost" size="xs" disabled={!model} onClick={() => onPick('', '')}>
              {tr('orch.agentControls.useDefaultModel', 'Use default model')}
            </Button>
          ) : null}
        </div>
      </div>
      {model && descriptor.settable && (
        <div className="flex items-center gap-2 text-xs">
          {tr('orch.agentControls.effort', "Effort")}
          {(['slider', 'ultracode'] as const).map(part => (
            <NativeChatEffortControl key={part} descriptor={descriptor} part={part}
              gone={false} busy={false} reason={null} onSet={onEffort} />
          ))}
        </div>
      )}
    </div>
  )
}

function splitBackupSpec(raw: string): { baseId: string; effort: string } {
  const at = raw.indexOf('@')
  if (at > 0) {
    return { baseId: raw.slice(0, at), effort: raw.slice(at + 1).trim() }
  }
  return { baseId: raw, effort: resolveOrchEffectiveEffort(raw) }
}

function encodeBackupSpec(baseId: string, effort: string): string {
  const cleanId = baseId.trim()
  const cleanEff = sanitizeOrchEffortForModel(cleanId, effort)
  if (!cleanId || !cleanEff) return cleanId
  if (cleanId.toLowerCase().endsWith(`-${cleanEff.toLowerCase()}`)) return cleanId
  return `${cleanId}@${cleanEff}`
}

export function BackupList({ models, model, backups, onChange, demandModelCatalog, onSwitchTo, switchPending }: {
  models: OrchModelEntry[]
  model: string
  backups: string[]
  onChange: (ids: string[]) => void
  demandModelCatalog?: () => void
  onSwitchTo?: (rawSpec: string, index: number) => void
  switchPending?: boolean
}) {
  const tr = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const backupBaseIds = new Set(backups.map((b) => splitBackupSpec(b).baseId))
  const available = filterOrchPickerModels(models).filter(
    (m) => m.id !== model && !backupBaseIds.has(m.id)
  )
  function move(index: number, offset: number) {
    const next = backups.slice()
    next.splice(index, 1)
    next.splice(index + offset, 0, backups[index]!)
    onChange(next)
  }
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-medium">{tr('orch.agentControls.backupModels', "Backup Models")}</legend>
      <p className="text-xs text-muted-foreground">{tr('orch.agentControls.triedInOrderIfThePrimary', "Tried in order if the primary fails.")}</p>
      <ol className="space-y-1">
        {backups.map((rawId, i) => {
          const { baseId, effort: rowEffort } = splitBackupSpec(rawId)
          const rowChoices = filterOrchPickerModels(models, baseId).filter(
            (m) => m.id !== model && (m.id === baseId || !backupBaseIds.has(m.id))
          )
          return (
            <li key={rawId} className="flex items-center gap-1 rounded border-b py-1">
              <span className="text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
              <div className="min-w-0 flex-1" data-testid={`orch-backup-row-${i}`}>
                {rowChoices.length > 0 ? (
                  <OrchDraftModelPicker
                    models={rowChoices}
                    modelId={baseId}
                    effort={rowEffort}
                    showEffort
                    closeOnPick
                    ariaLabel={tr('orch.agentControls.changeBackupModel', 'Change backup {{value0}}', { value0: baseId })}
                    demandModelCatalog={demandModelCatalog}
                    onChange={(nextId, nextEffort) => {
                      if (!nextId) return
                      const encoded = encodeBackupSpec(nextId, nextEffort)
                      if (encoded === rawId) return
                      const next = backups.slice()
                      next[i] = encoded
                      onChange(next)
                    }}
                  />
                ) : (
                  <span className="min-w-0 truncate" title={rawId}><OrchModelRow showProvider id={baseId} models={models} /></span>
                )}
              </div>
              {onSwitchTo && (
                <Button
                  type="button"
                  variant="outline"
                  size={ORCH_BTN_ICON_XS_SIZE}
                  className="border-emerald-500/40 text-emerald-600 hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-700 dark:border-emerald-500/40 dark:text-emerald-400 dark:hover:bg-emerald-950/60 dark:hover:text-emerald-300"
                  aria-label={tr('orch.agentControls.switchToBackup', isZh ? '切换到 {{value0}}' : 'Switch to {{value0}}', { value0: baseId })}
                  title={tr('orch.agentControls.switchToBackup', isZh ? '切换到 {{value0}}' : 'Switch to {{value0}}', { value0: baseId })}
                  data-testid={`orch-backup-switch-now-${i}`}
                  disabled={switchPending}
                  onClick={() => onSwitchTo(rawId, i)}
                >
                  <Check />
                </Button>
              )}
              <Button variant="outline" size={ORCH_BTN_ICON_XS_SIZE} aria-label={tr('orch.agentControls.moveUp', "Move {{value0}} up", { value0: baseId })} disabled={!i} onClick={() => move(i, -1)}><ArrowUp /></Button>
              <Button variant="outline" size={ORCH_BTN_ICON_XS_SIZE} aria-label={tr('orch.agentControls.moveDown', "Move {{value0}} down", { value0: baseId })} disabled={i === backups.length - 1} onClick={() => move(i, 1)}><ArrowDown /></Button>
              <Button variant="outline" size={ORCH_BTN_ICON_XS_SIZE} aria-label={tr('orch.agentControls.remove', "Remove {{value0}}", { value0: baseId })} onClick={() => onChange(backups.filter((x) => x !== rawId))}><X /></Button>
            </li>
          )
        })}
      </ol>
      <div data-testid="orch-backup-add-picker">
        <OrchDraftModelPicker
          models={available}
          modelId=""
          effort=""
          showEffort
          closeOnPick
          disabled={!available.length}
          placeholderLabel={tr('orch.agentControls.addBackup', "+ Add backup")}
          ariaLabel={tr('orch.agentControls.addBackup', "+ Add backup")}
          trigger={
            <Button type="button" size="xs" variant="outline" disabled={!available.length}>
              {tr('orch.agentControls.addBackup', "+ Add backup")}
            </Button>
          }
          demandModelCatalog={demandModelCatalog}
          onChange={(nextId, nextEffort) => {
            if (!nextId || backupBaseIds.has(nextId) || nextId === model) return
            onChange([...backups, encodeBackupSpec(nextId, nextEffort)])
          }}
        />
      </div>
    </fieldset>
  )
}

export function OrchSwitchModelDialog({ member, projectId, isWorking, backupsOnly, onClose }: AgentProps & {
  isWorking?: boolean; backupsOnly?: boolean; onClose: () => void
}) {
  const tr = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const { stateSnapshotsByProject } = useOrchHubStore()
  const rawSnap = (stateSnapshotsByProject?.[projectId] ?? {}) as Record<string, unknown>
  const rawAgents = (rawSnap.agents ?? {}) as Record<string, Record<string, unknown>>
  const rawSettings = (rawSnap.settings ?? {}) as Record<string, unknown>
  const rawAgent = rawAgents[member.id]
  const currentContextWindow =
    (typeof rawAgent?.context_window === 'number' && rawAgent.context_window > 0
      ? rawAgent.context_window
      : undefined) ??
    (typeof rawSettings.context_window === 'number' && rawSettings.context_window > 0
      ? rawSettings.context_window
      : undefined)
  const [catalogRequest, setCatalogRequest] = useState(1)
  const { data, error, loading } = useOrchCatalog(projectId, { agent: member.id, request: catalogRequest })
  const [model, setModel] = useState(member.model)
  const [effort, setEffort] = useState(() => sanitizeOrchEffortForModel(member.model, member.effort))
  const [edited, setEdited] = useState<string[]>()
  const [backupSaveState, setBackupSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [backupSaveError, setBackupSaveError] = useState('')
  const backupSaveSeqRef = useRef(0)
  const [contextWindowInput, setContextWindowInput] = useState(
    currentContextWindow ? String(currentContextWindow) : ''
  )
  const save = useSubmission(onClose)
  const preview = data?.backup_preview?.[model]
  const defaults = model === member.model ? member.backups ?? preview : preview ?? member.backups
  const backups = edited ?? [...new Set(defaults ?? [])].filter((id) => id !== model)
  const busy = isWorking || agentIsBusy(member)
  const hasUnsavedBackups = edited !== undefined
  const parsedWindow = Number(contextWindowInput.trim())
  const windowChanged =
    !backupsOnly &&
    contextWindowInput.trim() !== '' &&
    Number.isFinite(parsedWindow) &&
    parsedWindow >= 1000 &&
    Math.round(parsedWindow) !== currentContextWindow
  const primaryChanged = !backupsOnly && (model !== member.model || (effort || '') !== (member.effort || ''))
  const submitLabel = backupsOnly
    ? tr('orch.agentControls.saveBackups', isZh ? '保存备用模型' : 'Save backups')
    : !primaryChanged && windowChanged
      ? tr('orch.agentControls.save', isZh ? '保存' : 'Save')
      : tr('orch.agentControls.confirmSwitch', isZh ? '确认切换' : 'Confirm switch')

  function handleBackupsChange(nextBackups: string[]) {
    setEdited(nextBackups)
    if (primaryChanged) {
      setBackupSaveState('idle')
      setBackupSaveError('')
      return
    }
    const seq = ++backupSaveSeqRef.current
    setBackupSaveState('saving')
    setBackupSaveError('')
    void command(projectId, 'SwitchModel', {
      agent: member.id,
      model: member.model,
      effort: member.effort || '',
      backups: nextBackups
    }).then(
      () => {
        if (backupSaveSeqRef.current !== seq) return
        setBackupSaveState('saved')
        void refreshOrchProjectState(projectId)
      },
      (err) => {
        if (backupSaveSeqRef.current !== seq) return
        setBackupSaveState('error')
        setBackupSaveError(failure(err))
      }
    )
  }
  return (
    <Panel wide pending={save.pending} title={backupsOnly ? tr('orch.agentControls.backupModels', 'Backup Models') : tr('orch.agentControls.switchModelBackups', "Switch Model & Backups")} description={member.alias || member.display || member.id} onClose={onClose}>
      {(backupsOnly || model !== member.model || effort !== member.effort) && <MemberModel member={member} models={data?.models} />}
      <div className="flex items-center justify-between gap-3 rounded-md bg-muted px-3 py-2">
        <div className="min-w-0 flex-1">
          <strong>{orchApplyTiming(busy)}</strong>
          <PendingModels member={member} models={data?.models} />
        </div>
        {(member.queued_model || member.switching_model) && (
          <div className="flex shrink-0 items-center gap-1.5">
            <OrchCompactButton
              variant="outline"
              data-testid="orch-switch-model-cancel-queue"
              disabled={save.pending}
              onClick={() =>
                save.run(
                  () =>
                    member.queued_model
                      ? command(projectId, 'ChooseModel', { agent: member.id, cancel_queued: true })
                      : command(projectId, 'ChooseModel', {
                          agent: member.id,
                          model_id: member.model,
                          effort: member.effort || ''
                        }),
                  false
                )
              }
            >
              {tr('orch.agentControls.cancelQueue', 'Cancel Queue')}
            </OrchCompactButton>
            <OrchCompactButton
              variant="secondary"
              data-testid="orch-switch-model-now"
              disabled={save.pending}
              onClick={() =>
                save.run(() => command(projectId, 'ForceSwitch', { agent: member.id, confirmed: true }), false)
              }
            >
              {tr('orch.agentControls.switchNow', isZh ? '立即切换' : 'Switch now')}
            </OrchCompactButton>
          </div>
        )}
      </div>
      {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
      {!backupsOnly && (
        <ModelFields
          loading={loading}
          models={data?.models ?? []}
          model={model}
          effort={effort}
          label={tr('orch.agentControls.primaryModel', 'Primary Model')}
          testId="orch-switch-primary-model"
          onPick={(id, next) => {
            setModel(id)
            setEffort(sanitizeOrchEffortForModel(id, next))
            setEdited(undefined)
          }}
          onEffort={setEffort}
        />
      )}
      {!backupsOnly && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
          <span className="font-medium text-muted-foreground">
            {tr('orch.agentControls.contextWindow', isZh ? '上下文长度 (tokens)' : 'Context window (tokens)')}
          </span>
          <div className="flex items-center gap-1.5">
            {[200000, 500000, 1000000].map((preset) => (
              <Button
                key={preset}
                type="button"
                size="xs"
                variant={Number(contextWindowInput) === preset ? 'secondary' : 'outline'}
                className="h-6 px-2 text-[11px]"
                onClick={() => setContextWindowInput(String(preset))}
              >
                {preset >= 1000000 ? `${preset / 1000000}M` : `${preset / 1000}K`}
              </Button>
            ))}
            <Input
              type="number"
              min={1000}
              step={1000}
              data-testid="orch-switch-context-window"
              value={contextWindowInput}
              placeholder={currentContextWindow ? String(currentContextWindow) : '200000'}
              onChange={(e) => setContextWindowInput(e.target.value)}
              className="h-6 w-24 text-xs tabular-nums"
            />
          </div>
        </div>
      )}
      <BackupList
        model={model}
        models={data?.models ?? []}
        backups={backups}
        onChange={handleBackupsChange}
        demandModelCatalog={() => setCatalogRequest((n) => n + 1)}
        switchPending={save.pending}
        onSwitchTo={data ? (rawSpec, rowIndex) => {
          const { baseId: nextModel, effort: rawEffort } = splitBackupSpec(rawSpec)
          if (!nextModel) return
          const nextEffort = sanitizeOrchEffortForModel(nextModel, rawEffort)
          const prevPrimary = model && model !== nextModel ? encodeBackupSpec(model, effort) : ''
          const nextBackups: string[] = []
          const seen = new Set<string>([nextModel])
          for (let idx = 0; idx < backups.length; idx += 1) {
            const candidate = idx === rowIndex ? prevPrimary : backups[idx]!
            if (!candidate) continue
            const candidateBase = splitBackupSpec(candidate).baseId
            if (!candidateBase || seen.has(candidateBase)) continue
            seen.add(candidateBase)
            nextBackups.push(candidate)
          }
          void save.run(async () => {
            await command(projectId, 'SwitchModel', {
              agent: member.id,
              model: nextModel,
              effort: nextEffort,
              backups: nextBackups
            })
            if (windowChanged) {
              await command(projectId, 'ConfigureRun', {
                agent: member.id,
                context_window: Math.round(parsedWindow)
              })
            }
          })
        } : undefined}
      />
      {!primaryChanged && backupSaveState === 'saving' && (
        <p className="text-xs text-muted-foreground" data-testid="orch-backup-auto-saving">
          {tr('orch.agentControls.savingBackups', isZh ? '正在保存备用模型…' : 'Saving backup list…')}
        </p>
      )}
      {!primaryChanged && backupSaveState === 'saved' && (
        <p className="text-xs text-emerald-600 dark:text-emerald-400" data-testid="orch-backup-auto-saved">
          {tr('orch.agentControls.backupsAutoSaved', isZh ? '备用模型列表已自动保存。' : 'Backup list saved automatically.')}
        </p>
      )}
      {backupSaveState === 'error' && backupSaveError && (
        <div role="alert"><OrchRequestFeedback detail={backupSaveError} /></div>
      )}
      {primaryChanged && hasUnsavedBackups && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          {isZh
            ? `备用模型列表已修改，将在点击「${submitLabel}」时一并生效。`
            : `Backup list modified — will apply when you click "${submitLabel}".`}
        </p>
      )}
      {save.error}
      <OrchCompactFooter>
        {backupsOnly ? (
          <OrchCompactButton variant="outline" disabled={save.pending} onClick={onClose}>
            {tr('orch.agentControls.close', isZh ? '关闭' : 'Close')}
          </OrchCompactButton>
        ) : (
          <>
            <OrchCompactButton variant="outline" disabled={save.pending} onClick={onClose}>{tr('orch.agentControls.cancel', "Cancel")}</OrchCompactButton>
            <OrchCompactButton disabled={!model || !data || save.pending} onClick={() => save.run(async () => {
              await command(projectId, 'SwitchModel', { agent: member.id, model, effort, backups })
              if (windowChanged) {
                await command(projectId, 'ConfigureRun', { agent: member.id, context_window: Math.round(parsedWindow) })
              }
            })}>{submitLabel}</OrchCompactButton>
          </>
        )}
      </OrchCompactFooter>
    </Panel>
  )
}

function AgentJobs({ member, projectId }: AgentProps) {
  const tr = useTranslate()
  const [canceling, setCanceling] = useState('')
  const [error, setError] = useState('')
  const ids = openJobIds(member)
  const jobs = member.jobs ?? []
  // A status diff carries only the first job id. Get the full command and recent completions on open.
  useEffect(() => { void refreshOrchProjectState(projectId) }, [projectId, member.id, member.job_id])
  async function cancel(job_id: string) {
    setCanceling(job_id)
    setError('')
    try {
      await command(projectId, 'StopJobCommand', { job_id })
    } catch (err) {
      setError(failure(err))
    } finally {
      setCanceling('')
    }
  }
  const missing = ids.filter(id => !jobs.some(job => job.id === id))
  if (!jobs.length && !missing.length && !error) return null
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-medium">{tr('orch.agentControls.activeRecentJobs', "Active & Recent Jobs")}</h3>
      {error && <div role="alert" className="text-destructive"><OrchRequestFeedback detail={error} /></div>}
      {[...jobs, ...missing.map(id => ({
        id, label: id, command: '', state: 'running', elapsed_sec: null, exit_code: null
      }))].map(job => (
        <div key={job.id} className="space-y-1 rounded-md border p-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <strong className="truncate">{job.label || job.id}</strong>
            {job.state === 'running' && ids.includes(job.id) &&
              <Button variant="outline" size="xs" disabled={!!canceling} onClick={() => cancel(job.id)}>{tr('orch.agentControls.cancelJob', "Cancel Job")}</Button>}
          </div>
          {job.command && <code className="block break-all whitespace-pre-wrap">{job.command}</code>}
          <p className="text-muted-foreground">
            {tr('orch.terms.' + (job.state ?? '').toLowerCase(), (job.state) ?? '')}{job.elapsed_sec != null && ' · ' + formatOrchJobElapsed(Number(job.elapsed_sec))}
            {job.exit_code != null && tr('orch.agentControls.exitPrefix', " · exit ") + job.exit_code}
          </p>
        </div>
      ))}
    </section>
  )
}

function AgentAliasField({ projectId, member }: AgentProps) {
  const tr = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const [draft, setDraft] = useState(member.alias ?? '')
  const [localError, setLocalError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)
  const save = useSubmission()

  useEffect(() => {
    setDraft(member.alias ?? '')
  }, [member.id, member.alias])

  const trimmed = draft.replace(/\s+/g, ' ').trim()
  const currentAlias = (member.alias ?? '').trim()
  const dirty = trimmed !== currentAlias

  const handleSave = () => {
    setLocalError(null)
    setSavedNotice(false)
    if (trimmed.length > 64) {
      setLocalError(
        tr('orch.agentControls.aliasTooLong', isZh ? '备注不能超过 64 个字符' : 'Alias must be 64 characters or fewer')
      )
      return
    }
    void save.run(async () => {
      await command(projectId, 'SetAgentAlias', { agent: member.id, alias: trimmed })
      setSavedNotice(true)
      window.setTimeout(() => setSavedNotice(false), 1800)
    }, false)
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <Input
          value={draft}
          disabled={save.pending}
          onChange={(e) => {
            setDraft(e.target.value)
            setLocalError(null)
            setSavedNotice(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirty && !save.pending) {
              e.preventDefault()
              handleSave()
            }
          }}
          placeholder={
            tr(
              'orch.agentControls.aliasPlaceholder',
              isZh ? `可选备注（不会改动 ${member.id}）` : `Optional note (keeps ${member.id})`
            )
          }
          aria-label={tr('orch.agentControls.alias', isZh ? '备注 / 别名' : 'Alias / Note')}
          className="h-7 text-xs"
          maxLength={64}
          data-testid={`orch-agent-alias-input-${member.id}`}
        />
        <Button
          type="button"
          size="xs"
          variant={dirty ? 'default' : 'outline'}
          disabled={save.pending || !dirty}
          onClick={handleSave}
          data-testid={`orch-agent-alias-save-${member.id}`}
        >
          {save.pending
            ? tr('orch.agentControls.saving', isZh ? '保存中…' : 'Saving…')
            : tr('orch.agentControls.save', isZh ? '保存' : 'Save')}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span className="font-mono">ID: {member.id}</span>
        {savedNotice ? (
          <span className="text-emerald-600 dark:text-emerald-400">
            {tr('orch.agentControls.saved', isZh ? '已保存' : 'Saved')}
          </span>
        ) : null}
      </div>
      {localError ? <p className="text-[11px] text-destructive">{localError}</p> : null}
      {save.error}
    </div>
  )
}

function AgentWakeupTimerSection({ projectId, member }: AgentProps) {
  const tr = useTranslate()
  const { stateSnapshotsByProject } = useOrchHubStore()
  const rawAgents = (stateSnapshotsByProject?.[projectId]?.agents ?? {}) as Record<
    string,
    Record<string, unknown>
  >
  const rawAgent = rawAgents[member.id]
  const memberWithTimer = member as OrchRosterMember & {
    check_minutes?: number
    check_prompt?: string
  }
  const initialMinutes =
    typeof memberWithTimer.check_minutes === 'number'
      ? memberWithTimer.check_minutes
      : typeof rawAgent?.check_minutes === 'number'
        ? rawAgent.check_minutes
        : 0
  const initialPrompt =
    typeof memberWithTimer.check_prompt === 'string'
      ? memberWithTimer.check_prompt
      : typeof rawAgent?.check_prompt === 'string'
        ? rawAgent.check_prompt
        : ''
  const [minutesInput, setMinutesInput] = useState(String(initialMinutes))
  const [promptInput, setPromptInput] = useState(initialPrompt)
  const [saving, setSaving] = useState(false)
  const [savedFeedback, setSavedFeedback] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setMinutesInput(String(initialMinutes))
  }, [initialMinutes])

  useEffect(() => {
    setPromptInput(initialPrompt)
  }, [initialPrompt])

  async function saveTimer() {
    if (saving) return
    setSaving(true)
    setError('')
    setSavedFeedback(false)
    try {
      const parsed = Number.parseInt(minutesInput, 10)
      const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
      const prompt = promptInput.trim()
      await command(projectId, 'SetFixerTimer', { agent: member.id, minutes, prompt })
      setMinutesInput(String(minutes))
      setSavedFeedback(true)
    } catch (err) {
      setError(failure(err))
    } finally {
      setSaving(false)
    }
  }

  const timerDirty =
    minutesInput !== String(initialMinutes) || promptInput !== initialPrompt
  const resetTimerDraft = () => {
    setMinutesInput(String(initialMinutes))
    setPromptInput(initialPrompt)
    setError('')
    setSavedFeedback(false)
  }

  return (
    <section
      className="min-w-0 space-y-2.5 rounded-lg border p-3"
      data-testid="orch-agent-wakeup-timer"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-foreground">
          {tr('orch.agentControls.periodicWakeup', 'Periodic Wakeup')}
        </h3>
        {savedFeedback && (
          <span className="text-xs text-muted-foreground">
            {tr('orch.agentControls.saved', 'Saved')}
          </span>
        )}
      </div>
      <div className="grid grid-cols-[30%_1fr] items-center gap-2">
        <label
          htmlFor={`orch-wakeup-minutes-${member.id}`}
          className="text-xs text-muted-foreground"
        >
          {tr('orch.agentControls.wakeupIntervalMinutes', 'Wakeup Interval (minutes)')}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id={`orch-wakeup-minutes-${member.id}`}
            type="number"
            min={0}
            density="compact"
            className="w-24"
            value={minutesInput}
            disabled={saving}
            onChange={(event) => {
              setMinutesInput(event.target.value)
              setSavedFeedback(false)
            }}
          />
          <span className="text-xs text-muted-foreground">
            {tr('orch.agentControls.zeroDisablesWakeup', '0 = off')}
          </span>
        </div>
      </div>
      <div className="space-y-1">
        <label
          htmlFor={`orch-wakeup-prompt-${member.id}`}
          className="block text-xs text-muted-foreground"
        >
          {tr('orch.agentControls.wakeupPrompt', 'Wakeup Prompt')}
        </label>
        <Textarea
          id={`orch-wakeup-prompt-${member.id}`}
          rows={3}
          className="min-h-16 text-xs md:text-xs"
          value={promptInput}
          disabled={saving}
          placeholder={tr(
            'orch.agentControls.wakeupPromptPlaceholder',
            'Leave blank to use the default periodic check prompt'
          )}
          onChange={(event) => {
            setPromptInput(event.target.value)
            setSavedFeedback(false)
          }}
        />
      </div>
      {error && (
        <div role="alert" className="text-xs text-destructive">
          <OrchRequestFeedback detail={error} />
        </div>
      )}
      <div className="flex justify-end gap-1.5">
        {timerDirty && (
          <Button type="button" size={ORCH_BTN_INLINE_SIZE} variant="outline" disabled={saving} onClick={resetTimerDraft}>
            {tr('orch.agentControls.cancel', 'Cancel')}
          </Button>
        )}
        <Button type="button" size={ORCH_BTN_INLINE_SIZE} variant="outline" disabled={saving} onClick={() => void saveTimer()}>
          {saving
            ? tr(
                'orch.agentControls.saving',
                getUiLanguageTag().toLowerCase().startsWith('zh') ? '保存中…' : 'Saving…'
              )
            : tr(
                'orch.agentControls.save',
                getUiLanguageTag().toLowerCase().startsWith('zh') ? '保存' : 'Save'
              )}
        </Button>
      </div>
    </section>
  )
}

// The composer supplies a trigger. Sidebar cards expose the same actions on right-click.
export function OrchAgentControls({ projectId, member, children, trigger, isWorking }: AgentProps & {
  children?: ReactNode
  trigger?: (open: () => void) => ReactNode
  isWorking?: boolean
}) {
  const tr = useTranslate()
  const [dialog, setDialog] = useState<'settings' | 'backups' | 'switch' | 'delete' | 'reset' | null>(null)
  const [jobs, setJobs] = useState('finish')
  const { projects } = useOrchHubStore()
  const pair = member.role === 'worker' && member.paired_with
    ? projects.find(p => p.id === projectId)?.roster.find(m => m.id === member.paired_with) : undefined
  const busy = isWorking || agentIsBusy(member) || (pair && agentIsBusy(pair))
  const save = useSubmission(() => setDialog(null))
  const agent = member.id
  const send = (type: OrchUserCommandType, fields: Record<string, unknown> = { agent }) =>
    save.run(() => command(projectId, type, fields))
  const { data } = useOrchCatalog(projectId, { agent, request: dialog === 'settings' ? 1 : 0 })
  const status = member.stopped_by_user ? 'stopped' : member.status
  const requestDelete = () => { setJobs('finish'); setDialog('delete') }
  const startAgent = () => send('StartAgents', { agents: [agent] })
  const [expanded, setExpanded] = useState(false)
  const summary = member.summary_phrase?.trim()
  const assignment = member.assignment_summary?.trim()
  const current = findMatchingOrchModel(data?.models ?? [], member)
  const manage = () => setDialog('backups')
  const configured = member.backups ?? data?.backup_preview?.[member.model] ?? []
  const actions: [string, string, () => void][] = [['switch', tr('orch.agentControls.switchModelBackups', "Switch Model & Backups"), () => setDialog('switch')]]
  if (member.role === 'worker') {
    for (const tier of ['Deep', 'Fast']) {
      actions.push([tier, tr('orch.agentControls.setTierPrefix', "Set Tier · ") + tr('orch.terms.' + (tier ?? '').toLowerCase(), (tier) ?? ''), () => send('SetWorkerTier', { agent, tier: tier.toLowerCase() })])
    }
  }
  actions.push(['compact', tr('orch.agentControls.compactSession', "Compact Session"), () => send('CompactWorker')], ['reset', tr('orch.agentControls.resetSession', "Reset Session"), () => setDialog('reset')])
  if (status === 'stopped') {
    actions.push(['start', tr('orch.agentControls.startAgent', "Start Agent"), startAgent])
  }
  if (member.role !== 'manager') actions.push(['delete', tr('orch.agentControls.delete', "Delete"), requestDelete])
  const open = () => { setExpanded(false); setDialog('settings') }
  const close = () => setDialog(null)
  return (
    <>
      {trigger ? trigger(open) : (
        <ContextMenu>
          <ContextMenuTrigger asChild><div className="flex min-w-0">{children}</div></ContextMenuTrigger>
          <ContextMenuContent className="max-h-[85dvh] w-60 overflow-y-auto">
            <ContextMenuItem onSelect={open}>{tr('orch.agentControls.agentSettings', "Agent Settings")}</ContextMenuItem>
            <ContextMenuSeparator />
            {actions.map(([id, label, act]) => (
              <ContextMenuItem key={id} disabled={save.pending} onSelect={act}>{label}</ContextMenuItem>
            ))}
          </ContextMenuContent>
        </ContextMenu>
      )}
      {!dialog && save.error}
      {dialog === 'settings' && (
        <Panel wide pending={save.pending} title={tr('orch.agentControls.agentSettings', "Agent Settings")} description={member.alias || member.display || agent} onClose={close}>
          <dl className="divide-y rounded-lg border px-3">
            {([
              [tr('orch.agentControls.role', "Role"), <Badge variant="compactMuted">{tr('orch.terms.' + (member.role ?? '').toLowerCase(), (member.role) ?? '')}</Badge>],
              [tr('orch.agentControls.alias', getUiLanguageTag().toLowerCase().startsWith('zh') ? '备注 / 别名' : 'Alias / Note'), (
                <AgentAliasField key={member.id} projectId={projectId} member={member} />
              )],
              [tr('orch.agentControls.status', 'Status'), (() => {
                const statusLower = status.toLowerCase()
                const isFail = statusLower === 'fail' || statusLower === 'failed' || statusLower === 'error'
                const isSwitchingStatus = statusLower === 'switching'
                const isWorkingStatus = statusLower === 'working' || statusLower === 'busy' || statusLower === 'running'
                const statusVariant = isFail
                  ? 'destructive'
                  : isSwitchingStatus
                    ? 'compactWarning'
                    : isWorkingStatus
                      ? 'success'
                      : 'compactMuted'
                const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
                return (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={statusVariant}
                      data-testid="orch-agent-status-badge"
                      className="px-1.5 py-0 text-2xs"
                    >
                      {tr('orch.terms.' + statusLower, status)}
                    </Badge>
                    {member.switching_model && !isSwitchingStatus ? (
                      <Badge
                        variant="compactWarning"
                        data-testid="orch-agent-switching-badge"
                        className="px-1.5 py-0 text-2xs"
                      >
                        {tr('orch.agentControls.switchingLabel', isZh ? '切换中' : 'Switching')}
                      </Badge>
                    ) : null}
                    {member.on_backup ? (
                      <Badge
                        variant="compactOutline"
                        data-testid="orch-agent-backup-badge"
                        className="px-1.5 py-0 text-2xs"
                      >
                        {tr('orch.agentControls.backup', isZh ? '备用' : 'Backup')}
                      </Badge>
                    ) : null}
                    {status === 'stopped' && (
                      <Button size={ORCH_BTN_INLINE_SIZE} variant="outline" disabled={save.pending} onClick={startAgent}>
                        {tr('orch.agentControls.startAgent', 'Start Agent')}
                      </Button>
                    )}
                  </div>
                )
              })()],
              [tr('orch.agentControls.tier', 'Tier'), member.role === 'worker' &&
                <ToggleGroup type="single" variant="outline" size="sm" className="h-6" disabled={save.pending}
                  aria-label={tr('orch.agentControls.tier', 'Tier')} value={(member.tier || 'deep').toLowerCase()}
                  onValueChange={tier => {
                    if (tier) void save.run(() => command(projectId, 'SetWorkerTier', { agent, tier }), false)
                  }}>
                  <ToggleGroupItem className="h-6" value="deep">{tr('orch.terms.deep', 'Deep')}</ToggleGroupItem>
                  <ToggleGroupItem className="h-6" value="fast">{tr('orch.terms.fast', 'Fast')}</ToggleGroupItem>
                </ToggleGroup>],
              [tr('orch.agentControls.model', 'Model'), <>
                <div className="flex flex-wrap items-center gap-1">
                  <Provider entry={current} backend={member.backend} id={member.model}
                    label={cleanOrchModelName(current?.model || member.model_name || member.model, member.effort)} />
                  <OrchMemberModelPicker projectId={projectId} member={member} isWorking={!!isWorking || agentIsBusy(member)}
                    initialModels={data?.models} onOpenBackups={manage} />
                </div>
                <PendingModels member={member} models={data?.models} />
              </>],
              [tr('orch.agentControls.backups', 'Backups'), <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">{configured.length ? configured.map((id, index) =>
                  <div key={id}>{index + 1}. <OrchModelRow showProvider id={id} models={data?.models} /></div>)
                  : tr('orch.agentControls.none', 'None')}</div>
                <Button size="xs" variant="outline" onClick={manage}>{tr('orch.agentControls.manage', 'Manage')}</Button>
              </div>],
              [tr('orch.agentControls.assignment', 'Assignment'), (summary || assignment) && <>
                {summary || assignment}
                {summary && assignment && summary !== assignment && <>
                  <Button size="xs" variant="ghost" className="ml-1" aria-expanded={expanded}
                    onClick={() => setExpanded(value => !value)}>
                    {expanded ? tr('orch.agentControls.showSummary', 'Show summary') : tr('orch.agentControls.showFull', 'Show full')}
                  </Button>
                  {expanded && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{assignment}</p>}
                </>}
              </>],
              [tr('orch.agentControls.tool', "Tool"), member.active_tool],
              [tr('orch.agentControls.question', "Question"), member.pending_question && <Badge variant="compactWarning">{tr('orch.agentControls.awaitingAnswer', "Awaiting answer")}</Badge>]
            ] as [string, ReactNode][]).map(([label, value]) => value ? <div key={label} className="grid grid-cols-[30%_1fr] gap-2 py-2">
              <dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 wrap-anywhere">{value}</dd>
            </div> : null)}
          </dl>
          {(member.role === 'fixer' || member.role === 'advisor') && (
            <AgentWakeupTimerSection key={member.id} projectId={projectId} member={member} />
          )}
          <AgentJobs projectId={projectId} member={member} />
          {save.error}
          {member.role !== 'manager' && <Button size="xs" variant="ghost" className="justify-self-start text-destructive"
            disabled={save.pending} onClick={requestDelete}>
            {tr('orch.agentControls.delete', 'Delete')}
          </Button>}
        </Panel>
      )}
      {dialog === 'backups' && <OrchSwitchModelDialog backupsOnly member={member} isWorking={isWorking}
        projectId={projectId} onClose={() => setDialog('settings')} />}
      {dialog === 'switch' && <OrchSwitchModelDialog member={member} isWorking={isWorking} projectId={projectId} onClose={close} />}
      {(dialog === 'delete' || dialog === 'reset') && (
        <Panel pending={save.pending} title={dialog === 'delete' ? tr('orch.agentControls.deleteAgent', "Delete agent?") : tr('orch.agentControls.resetSession', "Reset Session")} onClose={close}
          description={dialog === 'delete'
            ? tr('orch.agentControls.removeFromTheActiveTeamAnd', "Remove {{value0}}{{value1}} from the active team and discard pending messages?", { value0: agent, value1: pair ? tr('orch.agentControls.andItsCriticPrefix', ' and its critic ') + pair.id : '' })
            : tr('orch.agentControls.startAFreshSessionFor', "Start a fresh session for {{value0}}?", { value0: agent })}>
          {dialog === 'delete' && busy && (
            <div className="space-y-2">
              <p className="text-destructive">{tr('orch.agentControls.workIsStillRunningDeletingEnds', "Work is still running. Deleting ends the session. Choose what happens to background jobs.")}</p>
              <ToggleGroup type="single" aria-label={tr('orch.agentControls.openJobs', "Open jobs")} variant="outline" value={jobs}
                onValueChange={value => { if (value) setJobs(value) }}>
                <ToggleGroupItem value="finish">{tr('orch.agentControls.letJobsFinish', "Let jobs finish")}</ToggleGroupItem>
                <ToggleGroupItem value="stop">{tr('orch.agentControls.stopJobs', "Stop jobs")}</ToggleGroupItem>
              </ToggleGroup>
            </div>
          )}
          {save.error}
          <OrchCompactFooter>
            <OrchCompactButton variant="outline" disabled={save.pending} onClick={close}>{tr('orch.agentControls.cancel', "Cancel")}</OrchCompactButton>
            {dialog === 'reset' ? (
              <OrchCompactButton
                variant="outline"
                disabled={save.pending}
                data-testid={`orch-force-reset-${agent}`}
                onClick={() => send('ResetSession', { agent, force: true })}
              >
                {tr(
                  'orch.agentControls.forceReset',
                  getUiLanguageTag().toLowerCase().startsWith('zh') ? '强制重置' : 'Force reset'
                )}
              </OrchCompactButton>
            ) : null}
            <OrchCompactButton variant="destructive" disabled={save.pending} onClick={() =>
              dialog === 'delete'
                ? save.run(async () => {
                    await command(projectId, 'WorkerDelete', { agent, ...(busy ? { jobs } : {}) })
                    const deletedIds = [agent]
                    const pairedCriticId =
                      pair?.id || (member.role === 'worker' && member.paired_with ? member.paired_with : '')
                    if (pairedCriticId) {
                      deletedIds.push(pairedCriticId)
                    }
                    const { closeOrchAgentTabs } = await import('./orch-tab-actions')
                    closeOrchAgentTabs(projectId, deletedIds)
                  })
                : send('ResetSession')
            }>{dialog === 'delete' ? tr('orch.agentControls.confirmDelete', "Confirm delete") : tr('orch.agentControls.confirmReset', "Confirm reset")}</OrchCompactButton>
          </OrchCompactFooter>
        </Panel>
      )}
    </>
  )
}

type ProjectPanelProps = { projectId: string; onClose: () => void }

function AddAgent({ projectId, onClose }: ProjectPanelProps) {
  const tr = useTranslate()
  const { projects, groupedRoster } = useOrchHubStore()
  const project = projects.find((p) => p.id === projectId)
  const hasManager = project
    ? project.roster.some((m) => m.role === 'manager')
    : groupedRoster.manager.length > 0 || groupedRoster.ordered.some((m) => m.role === 'manager')
  const hasMonitor = project
    ? project.roster.some((m) => m.role === 'monitor')
    : groupedRoster.ordered.some((m) => m.role === 'monitor')
  const roleOptions = [
    ...(hasManager ? [] : ['manager']),
    'worker',
    'critic',
    'fixer',
    ...(hasMonitor ? [] : ['monitor']),
    'advisor'
  ] as const
  const unpaired = groupedRoster.workerPairs.flatMap(({ worker, critic }) => worker && !critic ? [worker.id] : [])
  const [role, setRole] = useState('worker')
  const [inherit, setInherit] = useState(false)
  const template = groupedRoster.workerPairs.find(pair => pair.worker)?.worker
  const criticTemplate = groupedRoster.workerPairs.find(pair => pair.critic)?.critic
  const [worker, setWorker] = useState('')
  const paired = groupedRoster.workerPairs.find(pair => pair.worker?.id === worker && !pair.critic)?.worker
  const [tier, setTier] = useState('deep')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [includeCritic, setIncludeCritic] = useState(true)
  const [criticModel, setCriticModel] = useState('')
  const [criticEffort, setCriticEffort] = useState('')
  const [backups, setBackups] = useState<string[]>()
  const [created, setCreated] = useState('')
  const [catalogRequest, setCatalogRequest] = useState(1)
  const { data, error, loading } = useOrchCatalog(projectId, { request: catalogRequest })
  const models = filterOrchPickerModels(data?.models ?? [])
  const save = useSubmission(onClose)
  const defaults = data?.backup_preview?.[model]
  const order = backups ?? defaults ?? groupedRoster.workerPairs.find(pair => pair.worker)?.worker?.backups ?? []
  const failover = [...new Set(order)].filter(id => id !== model)

  async function add() {
    if (role === 'critic') return command(projectId, 'CriticAdd', { agent: worker, inherit_worker_model: inherit })
    // WorkerAdd inherits its template's backups. Apply an explicit order to the returned id only.
    let agent = created
    if (!agent) {
      const workerOnly = role === 'worker' && !includeCritic
      const payload: Record<string, unknown> = {
        role,
        tier: role === 'worker' ? tier : 'deep',
        model_id: model,
        effort,
        worker_only: workerOnly
      }
      if (role === 'worker' && includeCritic) {
        payload.critic_model_id = criticModel
        payload.critic_effort = criticEffort
      }
      const result = await sendOrchCommand('WorkerAdd', payload, projectId)
      agent = String(result.data?.agent || '')
      setCreated(agent)
      await refreshOrchProjectState(projectId)
    }
    if (agent && model && (backups || defaults)) {
      await command(projectId, 'SwitchModel', { agent, model, effort, backups: failover })
    }
  }

  const workerPlaceholder = template
    ? tr('orch.agentControls.defaultModelTemplate', 'Default ({{value0}})', {
        value0: cleanOrchModelName(template.model_name || template.model, template.effort)
      })
    : tr('orch.agentControls.defaultModel', 'Default model')
  const criticPlaceholder = criticTemplate
    ? tr('orch.agentControls.defaultModelTemplate', 'Default ({{value0}})', {
        value0: cleanOrchModelName(criticTemplate.model_name || criticTemplate.model, criticTemplate.effort)
      })
    : tr('orch.agentControls.defaultModel', 'Default model')

  return (
    <Panel wide pending={save.pending} title={tr('orch.agentControls.addAgent', "Add Agent")} description={tr('orch.agentControls.addAWorkerOrFixerOr', "Add a worker or fixer, or pair a critic with an existing worker.")} onClose={onClose}>
      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-muted-foreground">
          {tr('orch.agentControls.role', "Role")}
        </span>
        <ToggleGroup
          type="single"
          aria-label={tr('orch.agentControls.role', "Role")}
          variant="outline"
          size="xs"
          className="flex w-full flex-wrap"
          value={role}
          disabled={!!created}
          onValueChange={value => { if (value) { setRole(value); setInherit(false) } }}
        >
          {roleOptions.map(id => (
            <ToggleGroupItem
              key={id}
              value={id}
              className="h-7 min-w-[74px] flex-1 px-3 text-xs"
            >
              {tr('orch.terms.' + id, id.charAt(0).toUpperCase() + id.slice(1))}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {role === 'critic' ? (
        <>{unpaired.length ? <ToggleGroup type="single" aria-label={tr('orch.agentControls.unpairedWorker', "Unpaired worker")} variant="outline" size="xs" className="flex w-full flex-wrap"
          value={worker} onValueChange={id => { setWorker(id); setInherit(false) }}>
          {unpaired.map(id => <ToggleGroupItem key={id} value={id} className="h-7 min-w-[74px] flex-1 px-3 text-xs">{id}</ToggleGroupItem>)}
        </ToggleGroup> : <p className="text-xs text-muted-foreground">{tr('orch.agentControls.noUnpairedWorkers', "No unpaired workers")}</p>}
        <label className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-xs">
          <Checkbox checked={inherit} disabled={!paired} onCheckedChange={value => setInherit(value === true)} />
          {tr('orch.agentControls.inheritPairedWorkerModel', "Inherit paired worker model")}
          {paired && <MemberModel member={paired} models={models} />}
        </label>
        {inherit && paired?.backups?.map((id, i) => <div key={id}>{i+1}. <OrchModelRow id={id} models={models} /></div>)}
        </>
      ) : (
        <>
          {role === 'worker' && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                {tr('orch.agentControls.tier', "Tier")}
              </span>
              <ToggleGroup
                type="single"
                aria-label={tr('orch.agentControls.tier', "Tier")}
                variant="outline"
                size="xs"
                className="flex w-full max-w-[260px]"
                value={tier}
                disabled={!!created}
                onValueChange={value => { if (value) setTier(value) }}
              >
                <ToggleGroupItem value="deep" className="h-7 min-w-[96px] flex-1 px-3 text-xs">
                  {tr('orch.terms.deep', 'Deep')}
                </ToggleGroupItem>
                <ToggleGroupItem value="fast" className="h-7 min-w-[96px] flex-1 px-3 text-xs">
                  {tr('orch.terms.fast', 'Fast')}
                </ToggleGroupItem>
              </ToggleGroup>
            </div>
          )}
          {role === 'worker' && (
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={includeCritic}
                disabled={!!created}
                onCheckedChange={value => setIncludeCritic(value === true)}
              />
              {tr('orch.agentControls.includePairedCritic', "Include paired Critic")}
            </label>
          )}
          {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
          {!created && (
            <div className="space-y-2.5">
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
                data-testid="orch-add-agent-worker-model"
              >
                <span className="text-xs font-medium text-muted-foreground">
                  {role === 'worker'
                    ? tr('orch.agentControls.workerModel', 'Worker Model')
                    : tr('orch.agentControls.model', 'Model')}
                </span>
                <div className="flex items-center gap-1.5">
                  <OrchDraftModelPicker
                    models={models}
                    modelId={model}
                    effort={effort}
                    placeholderLabel={loading && !models.length ? tr('orch.agentControls.loading', 'Loading…') : workerPlaceholder}
                    placeholderBackend={template?.backend}
                    ariaLabel={
                      role === 'worker'
                        ? tr('orch.agentControls.workerModel', 'Worker Model')
                        : tr('orch.agentControls.model', 'Model')
                    }
                    disabled={save.pending}
                    demandModelCatalog={() => setCatalogRequest((n) => n + 1)}
                    onChange={(nextModel, nextEffort) => {
                      setModel(nextModel)
                      setEffort(nextEffort)
                      setBackups(undefined)
                    }}
                  />
                  {model && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => { setModel(''); setEffort(''); setBackups(undefined) }}
                    >
                      {tr('orch.agentControls.useDefaultModel', "Use default model")}
                    </Button>
                  )}
                </div>
              </div>
              {role === 'worker' && includeCritic && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
                  data-testid="orch-add-agent-critic-model"
                >
                  <span className="text-xs font-medium text-muted-foreground">
                    {tr('orch.agentControls.criticModel', 'Critic Model')}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <OrchDraftModelPicker
                      models={models}
                      modelId={criticModel}
                      effort={criticEffort}
                      placeholderLabel={loading && !models.length ? tr('orch.agentControls.loading', 'Loading…') : criticPlaceholder}
                      placeholderBackend={criticTemplate?.backend}
                      ariaLabel={tr('orch.agentControls.criticModel', 'Critic Model')}
                      disabled={save.pending}
                      demandModelCatalog={() => setCatalogRequest((n) => n + 1)}
                      onChange={(nextModel, nextEffort) => {
                        setCriticModel(nextModel)
                        setCriticEffort(nextEffort)
                      }}
                    />
                    {criticModel && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => { setCriticModel(''); setCriticEffort('') }}
                      >
                        {tr('orch.agentControls.useDefaultModel', "Use default model")}
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
          {model && <BackupList models={models} model={model}
            backups={failover} onChange={setBackups} />}
        </>
      )}
      {save.error}
      <OrchCompactFooter>
        <OrchCompactButton variant="outline" disabled={save.pending} onClick={onClose}>
          {tr('orch.agentControls.cancel', 'Cancel')}
        </OrchCompactButton>
        <OrchCompactButton disabled={save.pending || (role === 'critic' && !unpaired.includes(worker))}
          onClick={() => save.run(add)}>{created ? tr('orch.agentControls.saveBackupsForPrefix', "Save backups for ") + created : tr('orch.agentControls.addAgent', "Add Agent")}</OrchCompactButton>
      </OrchCompactFooter>
    </Panel>
  )
}

export function OrchTeamActions({ projectId }: { projectId: string }) {
  const tr = useTranslate()
  const [adding, setAdding] = useState(false)
  const style = 'min-w-0 gap-1 rounded-md px-1.5 text-xs text-worktree-sidebar-foreground/80 hover:bg-worktree-sidebar-foreground/8'
  return (
    <div className="grid grid-cols-2 gap-1">
      <Button className={style} size={ORCH_BTN_SIZE} variant="outline" onClick={() => setAdding(true)}><Plus />{tr('orch.agentControls.addAgent', "Add Agent")}</Button>
      <Button className={style} size={ORCH_BTN_SIZE} variant="outline" onClick={() =>
        window.dispatchEvent(new CustomEvent('orch:open-team-status', { detail: { projectId } }))
      }><Users />{tr('orch.agentControls.teamStatus', "Team Status")}</Button>
      {adding && <AddAgent projectId={projectId} onClose={() => setAdding(false)} />}
    </div>
  )
}

function isNamingDisabled(naming: Naming | undefined): boolean {
  return Boolean(naming && (naming.backend === 'none' || !naming.model?.trim()))
}

function matchCatalogEntryForNaming(
  models: OrchModelEntry[],
  target: { backend: string; model: string }
): OrchModelEntry | undefined {
  return (
    models.find((m) => m.backend === target.backend && m.model === target.model) ??
    models.find(
      (m) =>
        mapOrchBackendToOrcaAgent(m.backend) === mapOrchBackendToOrcaAgent(target.backend) &&
        cleanOrchPickerModelName(m.model) === cleanOrchPickerModelName(target.model)
    )
  )
}

function NamingPicker({ projectId, current, initialModels, onSave, onClose }: ProjectPanelProps & {
  current: Naming; initialModels?: OrchModelEntry[]; onSave: (value: Naming) => void
}) {
  const tr = useTranslate()
  const { data, error, loading } = useOrchCatalog(projectId, { includeDiscovered: true, initialModels })
  const [isNone, setIsNone] = useState(() => isNamingDisabled(current))
  const [selected, setSelected] = useState<string>()
  const [chosenEffort, setEffort] = useState<string>()
  const [editedBackups, setEditedBackups] = useState<string[]>()
  const save = useSubmission(onClose)
  const models = filterOrchPickerModels(data?.models ?? initialModels ?? []).filter(m => m.model)
  const initial = matchCatalogEntryForNaming(models, current)
  const model = isNone ? '' : (selected ?? initial?.id ?? models[0]?.id ?? '')
  const entry = isNone ? undefined : models.find(m => m.id === model)
  const effort = isNone ? '' : (chosenEffort ?? (initial ? current.effort : entry?.default_effort ?? ''))
  const initialBackupSpecs = (current.backups ?? [])
    .map((b) => {
      const matched = matchCatalogEntryForNaming(models, b)
      return matched ? encodeBackupSpec(matched.id, b.effort || '') : ''
    })
    .filter((spec) => spec && splitBackupSpec(spec).baseId !== model)
  const backupSpecs = isNone
    ? []
    : (editedBackups ?? initialBackupSpecs).filter((spec) => splitBackupSpec(spec).baseId !== model)
  return (
    <Panel wide pending={save.pending} title={tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model")} description={tr('orch.agentControls.usedToNameAssignmentsAndTasks', "Used to name assignments and tasks in this project.")} onClose={onClose}>
      {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
      <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
        <span className="text-xs text-muted-foreground">
          {isNone
            ? tr('orch.agentControls.namingDisabledHint', 'Automatic naming is disabled for this project.')
            : tr('orch.agentControls.namingEnabledHint', 'Choose a primary model and optional backups, or disable automatic naming.')}
        </span>
        <Button
          type="button"
          size="xs"
          variant={isNone ? 'default' : 'outline'}
          aria-pressed={isNone}
          onClick={() => setIsNone((prev) => !prev)}
        >
          {tr('orch.agentControls.noneDisabled', 'None (Disabled)')}
        </Button>
      </div>
      <ModelFields loading={loading} models={models} model={model} effort={effort}
        testId="orch-naming-model-picker"
        onPick={(id, next) => { setIsNone(false); setSelected(id); setEffort(next) }} onEffort={setEffort} />
      {!isNone && (
        <BackupList
          models={models}
          model={model}
          backups={backupSpecs}
          onChange={setEditedBackups}
        />
      )}
      {save.error}
      <OrchCompactFooter>
        <OrchCompactButton variant="outline" disabled={save.pending} onClick={onClose}>
          {tr('orch.agentControls.cancel', 'Cancel')}
        </OrchCompactButton>
        <OrchCompactButton disabled={save.pending || (!isNone && !entry)} onClick={() => save.run(async () => {
          const resolvedBackups: NamingBackup[] = isNone
            ? []
            : backupSpecs
                .map((rawSpec) => {
                  const { baseId, effort: bEffort } = splitBackupSpec(rawSpec)
                  const bEntry = models.find((m) => m.id === baseId)
                  if (!bEntry) return null
                  return { backend: bEntry.backend, model: bEntry.model, effort: bEffort || '' }
                })
                .filter((x): x is NamingBackup => x !== null)
          const naming_model: Naming = isNone
            ? { backend: 'none', model: '', effort: '', backups: [] }
            : { backend: entry!.backend, model: entry!.model, effort, backups: resolvedBackups }
          const saved = await orchFetchJson<{ naming_model: Naming }>('hub/accounts', {
            project: projectId, body: { action: 'set_naming_model', naming_model }
          })
          const finalValue = setCachedOrchNamingModel(projectId, saved.naming_model ?? naming_model)
          updateOrchProjectNamingModelLocal(projectId, finalValue)
          onSave({
            backend: finalValue.backend,
            model: finalValue.model,
            effort: finalValue.effort,
            backups: finalValue.backups ?? []
          })
        })}>{tr('orch.agentControls.saveNamingModel', "Save naming model")}</OrchCompactButton>
      </OrchCompactFooter>
    </Panel>
  )
}

export function OrchNamingCard(props: { projectId: string; settings?: boolean; initialModels?: OrchModelEntry[] }) {
  return <NamingCard key={props.projectId} {...props} />
}

function NamingCard({projectId, settings, initialModels}: {projectId: string; settings?: boolean; initialModels?: OrchModelEntry[]}) {
  const tr = useTranslate()
  const { projects, activeProject, stateSnapshotsByProject } = useOrchHubStore()
  const targetProject =
    projects.find((p) => p.id === projectId) ??
    (activeProject?.id === projectId ? activeProject : undefined)
  const snap = stateSnapshotsByProject[projectId] as Record<string, unknown> | undefined
  const namingStatus = (
    snap && typeof snap.naming_model_status === 'object' && snap.naming_model_status !== null
      ? (snap.naming_model_status as { active?: boolean; inflight?: number })
      : undefined
  )
  const isNamingRunning = Boolean(namingStatus?.active || Number(namingStatus?.inflight ?? 0) > 0)
  const resolveSeedNaming = (): Naming | undefined => {
    const cached = getCachedOrchNamingModel(projectId)
    if (cached) {
      return { backend: cached.backend, model: cached.model, effort: cached.effort, backups: cached.backups ?? [] }
    }
    if (targetProject && targetProject.naming_model !== undefined) {
      const normalized = normalizeOrchNamingModel(targetProject.naming_model)
      return { backend: normalized.backend, model: normalized.model, effort: normalized.effort, backups: normalized.backups ?? [] }
    }
    if (targetProject) {
      return { backend: 'none', model: '', effort: '', backups: [] }
    }
    return undefined
  }
  const [reload, retry] = useState(0)
  const [current, setCurrent] = useState<Naming | undefined>(resolveSeedNaming)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const hasCurrentRef = useRef(current !== undefined)
  hasCurrentRef.current = current !== undefined

  useEffect(() => {
    if (current !== undefined) return
    const seeded = resolveSeedNaming()
    if (seeded !== undefined) {
      setCurrent(seeded)
    }
  }, [current, projectId, targetProject])

  useEffect(() => {
    const controller = new AbortController()
    void fetchOrchNamingModelFast(projectId, { signal: controller.signal })
      .then((resolved) => {
        if (!controller.signal.aborted) {
          setCurrent({ backend: resolved.backend, model: resolved.model, effort: resolved.effort, backups: resolved.backups ?? [] })
          setError('')
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError((prev) => (hasCurrentRef.current ? prev : failure(err)))
        }
      })
    function update(event: Event) {
      const detail = (event as CustomEvent<{projectId: string; value: Naming}>).detail
      if (detail.projectId !== projectId) return
      controller.abort()
      const normalized = setCachedOrchNamingModel(projectId, detail.value)
      updateOrchProjectNamingModelLocal(projectId, normalized)
      setCurrent({ backend: normalized.backend, model: normalized.model, effort: normalized.effort, backups: normalized.backups ?? [] })
      setError('')
    }
    window.addEventListener('orch:naming', update)
    return () => { controller.abort(); window.removeEventListener('orch:naming', update) }
  }, [projectId, reload])
  const disabledNaming = isNamingDisabled(current)
  const backupCount = disabledNaming ? 0 : (current?.backups?.length ?? 0)
  const renderedCurrent = current
    ? disabledNaming
      ? <span className="text-muted-foreground">{tr('orch.agentControls.disabled', 'Disabled')}</span>
      : (
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <OrchModelRow {...current} id={current.model} />
            </div>
            {backupCount > 0 ? (
              <span
                className="shrink-0 text-[10px] text-muted-foreground/75 tabular-nums"
                title={tr('orch.agentControls.backupModels', 'Backup Models')}
              >
                +{backupCount}
              </span>
            ) : null}
          </div>
        )
    : (error || tr('orch.agentControls.loading', "Loading…"))
  return (
    <>
      {settings ? <div className="relative flex flex-wrap items-center gap-3 rounded-lg border p-4">
        <div className="flex-1 text-sm">{tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model")} <small>{projectId}</small>
          <div>{renderedCurrent}</div>
        </div>
        {isNamingRunning ? (
          <LoadingSpinner
            data-testid="orch-naming-running-spinner"
            className="size-3.5 text-emerald-500 drop-shadow-[0_0_4px_rgba(16,185,129,0.55)] dark:text-emerald-400"
          />
        ) : null}
        <OrchCompactButton variant="outline" disabled={!current} onClick={() => { retry(x => x + 1); setOpen(true) }}>{tr('orch.agentControls.change', "Change")}</OrchCompactButton>
      </div> : <button type="button" disabled={!current} onClick={() => { retry(x => x + 1); setOpen(true) }}
        aria-label={tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model") + (current ? ' ' + (disabledNaming ? tr('orch.agentControls.disabled', 'Disabled') : cleanOrchModelName(current.model, current.effort)) : '')}
        className="relative flex min-w-0 flex-col rounded-md border px-2 py-1.5 text-left text-xs hover:bg-accent">
        <span className="font-medium">{tr('orch.agentControls.auxiliaryNamingModel', "Auxiliary Naming Model")}</span>
        <div className={isNamingRunning ? 'pr-4' : undefined}>
          {renderedCurrent}
        </div>
        {isNamingRunning ? (
          <span
            data-testid="orch-naming-running-spinner"
            aria-label={tr('orch.terms.working', 'Working')}
            title={tr('orch.terms.working', 'Working')}
            className="pointer-events-none absolute right-2 bottom-1.5 inline-flex items-center"
          >
            <LoadingSpinner className="size-3 text-emerald-500 drop-shadow-[0_0_4px_rgba(16,185,129,0.55)] dark:text-emerald-400" />
          </span>
        ) : null}
      </button>}
      {error && <OrchCompactButton variant="outline" onClick={() => { setError(''); retry(x => x+1) }}>{tr('orch.agentControls.retry', "Retry")}</OrchCompactButton>}
      {open && current && <NamingPicker current={current} initialModels={initialModels} projectId={projectId} onSave={value =>
        window.dispatchEvent(new CustomEvent('orch:naming', {detail: {projectId, value}}))} onClose={() => setOpen(false)} />}
    </>
  )
}
