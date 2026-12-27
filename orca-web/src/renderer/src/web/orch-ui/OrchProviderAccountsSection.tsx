import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useTranslate } from '@/i18n/use-translate'
import { BackupList, OrchNamingCard, OrchModelRow } from './OrchAgentControls'
import { cleanOrchModelName } from '../orch-bridge/orch-roster'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SettingsGroup } from '@/components/settings/section-layout/SettingsGroup'
import { refreshOrchProjectState, useOrchHubStore } from '../orch-bridge/orch-hub-store'
import {
  clearOrchModelsCache,
  deleteOrchCustomChannel,
  fetchOrchAccounts,
  fetchOrchModels,
  getCachedOrchAccounts,
  switchOrchAgentModelAndBackup,
  switchOrchCliAccount,
  upsertOrchCustomChannel,
  type OrchCustomChannel,
  type OrchModelEntry,
  type OrchProviderAccountInfo
} from '../orch-bridge/orch-skills-accounts-api'

const CHANNEL_BACKENDS = ['claude', 'codex', 'opencode', 'agy', 'qwen', 'qoder'] as const

export function OrchProviderAccountsSection(): React.JSX.Element {
  const { activeProject } = useOrchHubStore()
  return <Accounts key={activeProject?.id} />
}

function Accounts() {
  const tr = useTranslate()
  const { activeProject } = useOrchHubStore()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  async function submit(action: () => Promise<unknown>) {
    if (pending) return
    setPending(true)
    setNotice(null)
    setError('')
    try { await action() } catch (e) { setError(String(e)) } finally { setPending(false) }
  }
  const initialCachedAcc = getCachedOrchAccounts(activeProject?.id)
  const [providers, setProviders] = useState<OrchProviderAccountInfo[]>(() => {
    const raw = initialCachedAcc?.providers ?? []
    return Array.isArray(raw) ? raw : []
  })
  const [channels, setChannels] = useState<OrchCustomChannel[]>(
    () => initialCachedAcc?.channels ?? []
  )
  const [models, setModels] = useState<OrchModelEntry[]>([])
  const [backupPreview, setBackupPreview] = useState<Record<string, string[]>>({})
  const [loading, setLoading] = useState(false)
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [notice, setNotice] = useState<((t: ReturnType<typeof useTranslate>) => string) | null>(null)

  // New / Edit custom proxy channel form
  const [addingChannel, setAddingChannel] = useState(false)
  const [chLabel, setChLabel] = useState('')
  const [chBackend, setChBackend] = useState('codex')
  const [chProvider, setChProvider] = useState('openai')
  const [chBaseUrl, setChBaseUrl] = useState('')
  const [chApiKey, setChApiKey] = useState('')
  const [chModels, setChModels] = useState('')

  // Per-agent backup failover editor
  const [selectedAgentId, setSelectedAgentId] = useState('manager')
  const [draft, setDraft] = useState<{ owner: string; ids: string[] }>()
  const member = activeProject?.roster.find((m) => m.id === selectedAgentId) ?? activeProject?.roster[0]

  const reloadAll = useCallback(async () => {
    setError('')
    setLoading(true)
    try {
      const [accRes, modRes] = await Promise.all([
        fetchOrchAccounts(activeProject?.id),
        fetchOrchModels(activeProject?.id, { includeDiscovered: true })
      ])
      if (accRes.ok === false) setError(tr('orch.accounts.couldNotLoadAccounts', "Could not load accounts"))
      const rawProviders = accRes.providers ?? (accRes as { harnesses?: OrchProviderAccountInfo[] }).harnesses ?? []
      setProviders(
        Array.isArray(rawProviders)
          ? rawProviders
          : Object.entries(rawProviders as Record<string, OrchProviderAccountInfo>).map(
              ([id, value]) => ({ ...value, backend: value.backend || id })
            )
      )
      setChannels(accRes.channels ?? [])
      setModels(modRes.models ?? [])
      setBackupPreview(modRes.backup_preview ?? {})
    } catch (e) {
      setError(String(e))
    } finally {
      setLoading(false)
    }
  }, [activeProject?.id, tr])

  useEffect(() => {
    void reloadAll()
  }, [reloadAll])

  const groupedCatalog = useMemo(() => {
    const groups = new Map<string, { label: string; items: OrchModelEntry[] }>()
    for (const m of models) {
      const key = (m.backend || 'other').toLowerCase()
      const existing = groups.get(key)
      if (existing) {
        existing.items.push(m)
      } else {
        groups.set(key, {
          label: m.harness_label || m.backend || key,
          items: [m]
        })
      }
    }
    return Array.from(groups.entries())
  }, [models])

  const owner = JSON.stringify([member?.id, member?.model])
  const chain = member?.backups ?? (member ? backupPreview[member.model] : undefined) ?? []
  const backupDraft = draft?.owner === owner ? draft.ids : [...new Set(chain)].filter((id) => id !== member?.model)

  const handleSwitchAccount = async (backend: string, accountId: string) => {
    await switchOrchCliAccount(backend, accountId, activeProject?.id)
    clearOrchModelsCache()
    setNotice(() => (t) => t('orch.accounts.switchedCLIProfileTo', "Switched {{value0}} CLI profile to {{value1}}.", { value0: backend, value1: accountId }))
    await reloadAll()
    if (activeProject?.id) {
      await refreshOrchProjectState(activeProject.id).catch(() => {})
    }
  }

  const handleSaveChannel = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!chLabel.trim()) return
    await upsertOrchCustomChannel(
      {
        label: chLabel.trim(),
        backend: chBackend,
        provider: chProvider.trim() || undefined,
        base_url: chBaseUrl.trim() || undefined,
        ...(chApiKey.trim() ? { api_key: chApiKey.trim() } : {}),
        models: chModels
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean)
      },
      activeProject?.id
    )
    clearOrchModelsCache()
    setChLabel('')
    setChBaseUrl('')
    setChApiKey('')
    setChModels('')
    setAddingChannel(false)
    setNotice(() => (t) => t('orch.accounts.savedCustomAPIKeyProxyChannel', "Saved custom API key / proxy channel to .orch/settings.yaml."))
    await reloadAll()
    if (activeProject?.id) {
      await refreshOrchProjectState(activeProject.id).catch(() => {})
    }
  }

  const handleDeleteChannel = async (ch: OrchCustomChannel) => {
    await deleteOrchCustomChannel(ch.id, activeProject?.id)
    clearOrchModelsCache()
    await reloadAll()
    if (activeProject?.id) {
      await refreshOrchProjectState(activeProject.id).catch(() => {})
    }
  }

  const handleSaveBackupChain = async () => {
    if (!member) return
    const backup = backupDraft
    await switchOrchAgentModelAndBackup({
      agentId: member.id,
      model: member.model,
      effort: member.effort || undefined,
      backup,
      projectId: activeProject?.id
    })
    clearOrchModelsCache()
    if (activeProject?.id) {
      await refreshOrchProjectState(activeProject.id)
    }
    setNotice(() => (t) => t('orch.accounts.updatedBackupFailoverChainFor', "Updated backup failover chain for {{value0}}.", { value0: member.id }))
    await reloadAll()
  }

  return (
    <div className="space-y-8" data-testid="orch-provider-accounts-section">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            {tr('orch.accounts.cliHarnessesProxyChannelsModelCatalog', "CLI Harnesses, Proxy Channels & Model Catalog")}
          </h3>
          <p className="text-xs text-muted-foreground">
            {tr('orch.accounts.autoDiscoversLocalCLILoginsAnd', "Auto-discovers local CLI logins and merges optional")} <code className="font-mono">.orch/settings.yaml</code> {tr('orch.accounts.proxyChannelsFailoverChains', "proxy channels & failover chains.")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading || pending}
          onClick={() => {
            clearOrchModelsCache()
            void reloadAll()
          }}
        >
          <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
          {tr('orch.accounts.refresh', "Refresh")}
        </Button>
      </div>

      {error && <div role="alert"><OrchRequestFeedback detail={error} /></div>}
      {notice ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
          {notice(tr)}
        </div>
      ) : null}

      {/* 1. Local CLI Account Discovery & Switching */}
      <SettingsGroup title={tr('orch.accounts.installedCLIHarnesses', "Installed CLI Harnesses")}>
        <div id="orch-profiles" className="divide-y divide-border">
          {loading && providers.length === 0 ? (
            <div className="py-3 text-xs text-muted-foreground">
              {tr('orch.accounts.loadingHarnesses', 'Detecting installed CLI harnesses…')}
            </div>
          ) : null}
          {providers.map((prov) => (
            <div key={prov.backend} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-medium text-foreground">{prov.label || prov.backend}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {prov.backend}
                  </span>
                  {prov.installed || prov.logged_in || prov.binary_path ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="size-2.5" />
                      {prov.logged_in ? tr('orch.accounts.signedIn', "Signed in") : tr('orch.accounts.installed', "Installed")}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                      <ShieldAlert className="size-2.5" />
                      {tr('orch.accounts.notInstalled', "Not installed")}
                    </span>
                  )}
                </div>
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  {prov.binary_path || tr('orch.accounts.notOnPATH', "Not on PATH")}
                  {prov.version ? ` · v${prov.version}` : ''}
                </span>
              </div>

              {prov.accounts && prov.accounts.length > 0 ? (
                <div className="flex items-center gap-1.5">
                  {prov.accounts.map((acc) => {
                    const isActive = acc.active || acc.id === prov.active_account_id
                    return (
                      <Button
                        key={acc.id}
                        type="button"
                        size="xs"
                        variant={isActive ? 'default' : 'outline'}
                        onClick={() => void submit(() => handleSwitchAccount(prov.backend, acc.id))}
                      >
                        {acc.label || acc.email || acc.id}
                      </Button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </SettingsGroup>

      {/* 2. Custom API Key / Proxy *_BASE_URL Channels */}
      <SettingsGroup title={tr('orch.accounts.customAPIKeyProxyChannels', "Custom API Key & Proxy Channels")}>
        <div id="orch-channels" className="space-y-3 py-3">
          {channels.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {tr('orch.accounts.noCustomProxyOrAPIKey', "No custom proxy or API-key channels configured for this workspace yet.")}
            </p>
          ) : (
            <div className="divide-y divide-border rounded-lg border border-border">
              {channels.map((ch) => (
                <div key={ch.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Server className="size-3.5 text-muted-foreground" />
                      <span className="text-[13px] font-medium">{ch.label}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {ch.backend}
                      </span>
                      {ch.has_api_key ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                          <KeyRound className="size-2.5" />
                          {ch.api_key_masked || '••••••••'}
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {ch.base_url || tr('orch.accounts.defaultEndpoint', "(default endpoint)")}
                      {ch.models?.length ? tr('orch.accounts.models', " · models: {{value0}}", { value0: ch.models.map((name) => cleanOrchModelName(name)).join(', ') }) : ''}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={tr('orch.accounts.deleteChannel', "Delete channel {{value0}}", { value0: ch.label })}
                    onClick={() =>
                      window.confirm(tr('orch.accounts.deleteChannelLabel', "Delete channel?") + ' ' + ch.label) &&
                      void submit(() => handleDeleteChannel(ch))
                    }
                  >
                    <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          )}

          {addingChannel ? (
            <form onSubmit={(e) => { e.preventDefault(); void submit(() => handleSaveChannel(e)) }} className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <Input
                  value={chLabel}
                  onChange={(e) => setChLabel(e.target.value)}
                  placeholder={tr('orch.accounts.channelLabelEGOpenAIProxy', "Channel label (e.g. OpenAI Proxy)")}
                  className="text-xs"
                  required
                />
                <Select value={chBackend} onValueChange={setChBackend}>
                  <SelectTrigger
                    size="sm"
                    aria-label={tr('orch.accounts.channelHarnessBackend', "Channel harness backend")}
                    className="h-8 text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CHANNEL_BACKENDS.map((b) => (
                      <SelectItem key={b} value={b}>
                        {b}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  value={chProvider}
                  onChange={(e) => setChProvider(e.target.value)}
                  placeholder={tr('orch.accounts.providerTagOptional', "Provider tag (optional)")}
                  className="text-xs"
                />
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input
                  value={chBaseUrl}
                  onChange={(e) => setChBaseUrl(e.target.value)}
                  placeholder={tr('orch.accounts.baseURLEGHttpsProxy', "BASE_URL (e.g. https://proxy.internal/v1)")}
                  className="font-mono text-xs"
                />
                <Input
                  type="password"
                  value={chApiKey}
                  onChange={(e) => setChApiKey(e.target.value)}
                  placeholder={tr('orch.accounts.apiKeyStored0600NeverEchoed', "API Key (stored 0600, never echoed)")}
                  className="font-mono text-xs"
                />
              </div>
              <Input
                value={chModels}
                onChange={(e) => setChModels(e.target.value)}
                placeholder={tr('orch.accounts.modelIDsCommaSeparatedEG', "Model IDs (comma-separated, e.g. gpt-5.4, claude-opus-4-6)")}
                className="font-mono text-xs"
              />
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="xs" onClick={() => setAddingChannel(false)}>
                  {tr('orch.accounts.cancel', "Cancel")}
                </Button>
                <Button type="submit" size="xs">
                  {tr('orch.accounts.saveChannel', "Save Channel")}
                </Button>
              </div>
            </form>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={() => setAddingChannel(true)}>
              <Plus className="size-3.5" />
              {tr('orch.accounts.addCustomAPIKeyProxyChannel', "Add Custom API Key / Proxy Channel")}
            </Button>
          )}
        </div>
      </SettingsGroup>

      {activeProject && <div id="orch-naming"><OrchNamingCard settings projectId={activeProject.id} initialModels={models} /></div>}

      {/* 3. Backup Failover & Discovered Model Catalog */}
      <SettingsGroup title={tr('orch.accounts.backupFailoverAndCatalog', "Backup Failover & Discovered Model Catalog")}>
        <div id="orch-backups" className="space-y-4 py-3">
          {activeProject && activeProject.roster.length > 0 ? (
            <div className="space-y-3 rounded-lg border border-border/70 bg-muted/15 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {tr('orch.accounts.agentFailoverChain', "Agent failover chain:")}
                  </span>
                  <Select
                    value={member?.id ?? ''}
                    onValueChange={(value) => {
                      setSelectedAgentId(value)
                      setDraft(undefined)
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={tr('orch.accounts.selectAgentForBackupFailoverChain', "Select agent for backup failover chain")}
                      className="h-7 min-w-44 text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {activeProject.roster.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.display && m.display.toLowerCase() !== m.role
                            ? m.display
                            : m.id === m.role
                              ? tr('orch.terms.' + m.role, m.id)
                              : m.id}{' '}
                          ({cleanOrchModelName(m.model_name || m.model, m.effort)})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={pending || loading}
                  onClick={() => void submit(handleSaveBackupChain)}
                >
                  {tr('orch.accounts.applyBackupChain', "Apply Backup Chain")}
                </Button>
              </div>
              {member && (
                <BackupList
                  key={owner}
                  models={models}
                  model={member.model}
                  backups={backupDraft}
                  onChange={(ids) => setDraft({ owner, ids })}
                  demandModelCatalog={() => void reloadAll()}
                />
              )}
            </div>
          ) : null}

          <Collapsible open={catalogOpen} onOpenChange={setCatalogOpen}>
            <div className="rounded-lg border border-border">
              <CollapsibleTrigger
                variant="summary"
                data-testid="orch-discovered-catalog-toggle"
                className="w-full px-3 py-2 text-xs"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  {catalogOpen ? (
                    <ChevronDown className="size-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  )}
                  <span>
                    {tr('orch.accounts.discoveredModelCatalog', 'Discovered Model Catalog')}
                  </span>
                </span>
                <Badge variant="compactMuted" className="tabular-nums">
                  {models.length}
                </Badge>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div
                  id="orch-catalog"
                  data-testid="orch-discovered-catalog-list"
                  className="max-h-64 space-y-3 overflow-y-auto border-t border-border p-3 scrollbar-sleek"
                >
                  {groupedCatalog.length === 0 ? (
                    <div className="py-3 text-center text-xs text-muted-foreground">
                      {tr('orch.accounts.modelsAutoPopulateFromInstalledCLI', "Models auto-populate from installed CLI harnesses.")}
                    </div>
                  ) : (
                    groupedCatalog.map(([backendKey, group]) => (
                      <div key={backendKey} className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          <span>{group.label}</span>
                          <span className="font-mono text-[10px] font-normal lowercase">
                            {group.items.length}
                          </span>
                        </div>
                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {group.items.map((m) => (
                            <div
                              key={`${m.backend}:${m.id || m.model}`}
                              className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs"
                            >
                              <div className="flex min-w-0 items-baseline gap-1.5">
                                <OrchModelRow id={m.id} models={[m]} />
                                {m.provider?.trim() ? (
                                  <span className="truncate text-[11px] text-muted-foreground">
                                    {m.provider.trim()}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>
        </div>
      </SettingsGroup>
    </div>
  )
}
