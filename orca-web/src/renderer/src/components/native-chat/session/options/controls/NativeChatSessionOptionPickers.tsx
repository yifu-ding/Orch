import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useTranslate } from '@/i18n/use-translate'
import { useUiLanguageRevision } from '@/i18n/use-ui-language-revision'
import { sortNativeChatSessionOptions } from '../../../../../../../shared/native-chat/input/session-options/native-chat-session-option-snapshot'
import {
  sessionOptionDispatchUnconfirmed,
  type SessionOptionDescriptor,
  type SessionOptionsCliUpdate,
  type SessionOptionsSurface,
  type SessionOptionValue
} from '../../../../../../../shared/native-chat/input/native-chat-session-options'
import {
  nativeChatModelPillLabel,
  nativeChatOptionValuesLabel,
  nativeChatOptionsPillTitle,
  nativeChatSessionOptionActionLabel,
  nativeChatSessionChoiceLabel,
  selectedNativeChatChoice,
  nativeChatSessionOptionDisabledReason
} from '../../../../../../../shared/native-chat/input/session-options/native-chat-session-option-labels'
import { sayNativeChatSessionOptionTranslated as say } from './native-chat-session-option-labels-text'
import type { NativeChatOptionPickerRequest } from './native-chat-option-picker-request'
import { runSessionOptionSurfaceCall } from './native-chat-session-option-surface-call'
import { NativeChatModelCombobox } from './NativeChatModelCombobox'
import { useNativeChatPickerFocusReturn } from '../../../composer/focus/native-chat-picker-focus-return'
import { NativeChatSessionOptionRows } from './NativeChatSessionOptionRows'
import { NativeChatSessionOptionWriteGroup } from './NativeChatSessionOptionWriteGroup'
import { NativeChatSessionOptionPickerTrigger } from './NativeChatSessionOptionPickerTrigger'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'
import { NativeChatHarnessSwitcherPopover } from './NativeChatHarnessSwitcherPopover'
import { pendingSwitchWords } from './HarnessPendingSwitchNotice'
import {
  harnessSwitchOptionsLabel,
  sessionOptionTriggerCopy
} from './native-chat-harness-switcher-options'
import type { NativeChatHarnessSwitchControl } from '../structured/use-native-chat-harness-switch'
import { isAgentSessionProviderSwitchReleased } from '../../../../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch-release'
import {
  OrchSwitchModelDialog,
  filterOrchPickerModels,
  findMatchingOrchModel,
  orchApplyTiming,
  orchEffortDescriptor,
  orchModelLabel,
  resolveOrchModelEfforts,
  sanitizeOrchEffortForModel,
  useOrchCatalog
} from '@/web/orch-ui/OrchAgentControls'
import { type OrchRosterMember, agentIsBusy, cleanOrchModelName, mapOrchBackendToOrcaAgent } from '@/web/orch-bridge/orch-roster'
import { switchOrchAgentModelAndBackup, type OrchModelEntry } from '@/web/orch-bridge/orch-skills-accounts-api'
import { refreshOrchProjectState } from '@/web/orch-bridge/orch-hub-store'
import type { AgentPickerEntry } from '#shared/agent-launch/picker/agent-launch-picker'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import { NativeChatViewTabContext, useNativeChatViewGuard } from '../../../pane/ownership/native-chat-view-memory'
import { useNativeChatShownChat } from '../../../pane/ownership/use-native-chat-shown-chat'

export type NativeChatSessionOptionPickersProps = {
  surface: SessionOptionsSurface | null
  snapshot: SessionOptionDescriptor[]
  isWorking: boolean
  pickerRequest?: NativeChatOptionPickerRequest | null
  /** Where focus lands after a visit that changed something; see `useNativeChatPickerFocusReturn`. */
  focusComposer?: () => void
  /** Present on structured chats that can switch harnesses in place. */
  harnessSwitch?: NativeChatHarnessSwitchControl | null
  /** The chat's agent, whose logo the compact pill shows when no switch picks another. */
  agent?: string
  /** Fixtures only: open the popover on initial mount. */
  defaultOpen?: boolean
}

/** A descriptor write in flight; its value shows until it settles. */
type PendingPick = { id: string; value?: SessionOptionValue }
const NO_PENDING_PICKS: ReadonlyMap<string, PendingPick> = new Map()

// Show pending picks in place while open; refusal restores the host snapshot.
function withPendingValue(
  descriptor: SessionOptionDescriptor,
  pending: PendingPick | null
): SessionOptionDescriptor {
  if (pending?.id !== descriptor.id) {
    return descriptor
  }
  const { kind } = descriptor
  if (kind.type === 'select' && typeof pending.value === 'string') {
    return {
      ...descriptor,
      valueSource: 'dispatched',
      kind: { ...kind, currentValue: pending.value }
    }
  }
  if (kind.type === 'boolean' && typeof pending.value === 'boolean') {
    return {
      ...descriptor,
      valueSource: 'dispatched',
      kind: { ...kind, currentValue: pending.value }
    }
  }
  return descriptor
}

function SessionOptionPopover(props: {
  footer?: (close: () => void) => React.ReactNode
  trigger?: React.ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  demandModelCatalog?: () => void
  checkCliUpdate?: () => void
  cliUpdate?: SessionOptionsCliUpdate
  model: SessionOptionDescriptor
  options: readonly SessionOptionDescriptor[]
  isWorking: boolean
  /** Only the descriptor being saved holds its write controls. */
  pendingIds: ReadonlySet<string>
  request: NativeChatOptionPickerRequest | null
  onSet: (descriptor: SessionOptionDescriptor, value: SessionOptionValue) => void
  onAction: (descriptor: SessionOptionDescriptor) => void
  focusComposer?: () => void
  harnessSwitch?: NativeChatHarnessSwitchControl | null
  agent?: string
  defaultOpen?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const { model, options, pendingIds, demandModelCatalog, checkCliUpdate } = props
  // Until released, the pill and picker stay as they were before switching: no agent icon or tabs.
  const harnessSwitch = isAgentSessionProviderSwitchReleased() ? props.harnessSwitch : null
  const canOpen =
    Boolean(harnessSwitch && !harnessSwitch.switching) ||
    [model, ...options].some(
      (descriptor) =>
        descriptor.settable &&
        !pendingIds.has(descriptor.id) &&
        (!props.isWorking || descriptor.transport === 'agent-session')
    )
  // Why here: this unmounts with the pill, so a picker that went away comes back closed.
  const [uncontrolledOpen, setUncontrolledOpen] = useState(Boolean(props.defaultOpen))
  const open = props.open !== undefined ? props.open : uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (props.open === undefined) {
      setUncontrolledOpen(next)
    }
    props.onOpenChange?.(next)
  }
  const [seenRequest, setSeenRequest] = useState<NativeChatOptionPickerRequest | null>(null)
  // The option a slash command asked for, focused in place of the search by that opening only.
  const [requestedOptionId, setRequestedOptionId] = useState<string | null>(null)
  if (props.request !== seenRequest) {
    setSeenRequest(props.request)
    if (props.request && canOpen) {
      setOpen(true)
      setRequestedOptionId(props.request.id === model.id ? null : props.request.id)
    }
  }
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) {
      demandModelCatalog?.()
      // The agent switcher asks for the agent it shows, which a kept pick makes another one.
      if (!harnessSwitch) {
        checkCliUpdate?.()
      }
    }
    wasOpen.current = open
  }, [open, demandModelCatalog, checkCliUpdate, harnessSwitch])
  const focusReturn = useNativeChatPickerFocusReturn(props.focusComposer)
  const modelTitle = t('components.native-chat.composer.model', 'Model')
  const liveModelLabel = nativeChatModelPillLabel(model, say)
  const effort = options.find((option) => option.id === 'effort')
  const effortChoice =
    effort && effort.valueSource !== 'unknown' ? selectedNativeChatChoice(effort) : null
  const knownModel = model.valueSource !== 'unknown' && selectedNativeChatChoice(model)
  const pendingSwitch = harnessSwitch?.pendingSwitch ?? null
  const queuedSwitch = harnessSwitch?.queuedSwitch ?? null
  const targetSelection = harnessSwitch?.pickedTargetSelection
  const shownAgent = harnessSwitch ? harnessSwitch.selectedAgent : null
  const shownAgentLabel = shownAgent ? structuredAgentLabel(shownAgent) : null
  const modelLabel =
    harnessSwitch?.targetModelLabel ??
    targetSelection?.options?.model ??
    (pendingSwitch ? (pendingSwitch.model ?? shownAgentLabel ?? liveModelLabel) : liveModelLabel)
  const liveOptionsLabel = nativeChatOptionValuesLabel(options, say)
  const optionsLabel = harnessSwitch
    ? harnessSwitchOptionsLabel(pendingSwitch, liveOptionsLabel, say)
    : liveOptionsLabel
  const effortLabel = effortChoice
    ? nativeChatSessionChoiceLabel(effortChoice, say, 'effort')
    : null
  const pendingSwitchHint = harnessSwitch?.hidePendingSwitchNotice
    ? null
    : pendingSwitch
      ? pendingSwitchWords(t, { pendingSwitch, targetModelLabel: harnessSwitch?.targetModelLabel })
      : queuedSwitch
        ? t(
            'components.native-chat.harnessSwitch.queuedMessageSwitchesTo',
            'Queued message switches to {{agent}}',
            { agent: structuredAgentLabel(queuedSwitch.agent) }
          )
        : null
  const {
    accessibleName,
    tooltipLabel: baseTooltipLabel,
    ariaDescription
  } = sessionOptionTriggerCopy(
    Boolean(harnessSwitch),
    modelLabel,
    optionsLabel,
    shownAgentLabel,
    Boolean(knownModel),
    pendingSwitch,
    pendingSwitchHint,
    effortLabel,
    modelTitle,
    nativeChatOptionsPillTitle(options, say),
    t,
    say
  )
  const modelReason = nativeChatSessionOptionDisabledReason(model.disabledReason, say)
  const optionsReason =
    options.length > 0 && options.every((descriptor) => !descriptor.settable)
      ? nativeChatSessionOptionDisabledReason(options[0]?.disabledReason, say)
      : null

  const set = (descriptor: SessionOptionDescriptor, value: SessionOptionValue): void => {
    if (pendingIds.has(descriptor.id)) {
      return
    }
    focusReturn.notePick()
    if (
      descriptor.valueSource === 'unknown' ||
      descriptor.valueSource === 'default' ||
      (descriptor.fallbackModel ?? descriptor.kind.currentValue) !== value
    ) {
      props.onSet(descriptor, value)
    }
  }
  const act = (descriptor: SessionOptionDescriptor): void => {
    if (pendingIds.has(descriptor.id)) {
      return
    }
    if (descriptor.action?.type !== 'agent-picker') {
      focusReturn.notePick()
    }
    setOpen(false)
    props.onAction(descriptor)
  }

  return (
    <Popover open={open} onOpenChange={(next) => setOpen(next && canOpen)}>
      {props.trigger ? (
        <PopoverTrigger asChild>{props.trigger}</PopoverTrigger>
      ) : (
        <NativeChatSessionOptionPickerTrigger
          agentIcon={shownAgent}
          compactAgentIcon={shownAgent ?? props.agent}
          modelLabel={modelLabel}
          optionsLabel={optionsLabel}
          tooltipLabel={baseTooltipLabel}
          pendingSwitchHint={pendingSwitchHint}
          accessibleName={accessibleName}
          ariaDescription={ariaDescription}
          disabled={!canOpen}
          disabledReason={harnessSwitch ? null : (modelReason ?? optionsReason)}
          dispatched={
            !pendingSwitch &&
            (sessionOptionDispatchUnconfirmed(model) ||
              options.some(sessionOptionDispatchUnconfirmed))
          }
          triggerRef={focusReturn.triggerRef}
          // Why: a popover trigger opens on Enter and Space only; a menu also takes ArrowDown.
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' && canOpen) {
              event.preventDefault()
              setOpen(true)
            }
          }}
        />
      )}
      <PopoverContent
        // Why end: the pill's label changes under an open picker; only its right edge stays put.
        align="end"
        side="top"
        collisionPadding={8}
        className={
          harnessSwitch
            ? 'flex w-[min(26rem,var(--radix-popover-content-available-width))] max-w-(--radix-popover-content-available-width) flex-col'
            : 'flex w-96 max-w-(--radix-popover-content-available-width) flex-col'
        }
        onOpenAutoFocus={(event) => {
          const content = event.currentTarget
          const optionId = requestedOptionId
          setRequestedOptionId(null)
          if (!(content instanceof HTMLElement)) {
            return
          }
          if (optionId) {
            const row = content.querySelector(`[data-option-id="${CSS.escape(optionId)}"]`)
            const control =
              row?.querySelector<HTMLElement>('[role="slider"]:not([aria-disabled])') ??
              row?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ??
              row?.querySelector<HTMLElement>('button:not(:disabled)')
            if (control) {
              event.preventDefault()
              control.focus()
              return
            }
          }
          if (harnessSwitch) {
            const search = content.querySelector<HTMLElement>('[cmdk-input]')
            if (search) {
              event.preventDefault()
              search.focus({ preventScroll: true })
            }
          }
        }}
        onInteractOutside={focusReturn.onInteractOutside}
        onCloseAutoFocus={focusReturn.onCloseAutoFocus}
        // Close through a level tooltip’s first Escape; let Radix handle search Escape after IME.
        // Escape from a portaled child (the speed list) closes only that child.
        onKeyDown={(event) => {
          if (
            event.key === 'Escape' &&
            !(event.target instanceof HTMLInputElement) &&
            event.target instanceof Node &&
            event.currentTarget.contains(event.target)
          ) {
            setOpen(false)
          }
        }}
      >
        {harnessSwitch ? (
          open ? (
            <NativeChatHarnessSwitcherPopover
              harnessSwitch={harnessSwitch}
              model={model}
              options={options}
              pendingIds={pendingIds}
              cliUpdate={props.cliUpdate}
              onActiveCliUpdated={demandModelCatalog}
              onSetOption={set}
              onClose={() => setOpen(false)}
              onNotePick={focusReturn.notePick}
            />
          ) : null
        ) : (
          <>
            {model.kind.type === 'select' && !model.action ? (
              <NativeChatModelCombobox
                choices={model.kind.choices}
                currentValue={model.fallbackModel ?? model.kind.currentValue}
                readOnly={!model.settable}
                readOnlyReason={modelReason}
                busy={pendingIds.has(model.id)}
                onSelect={(value) => set(model, value)}
                cliUpdate={props.cliUpdate}
              />
            ) : (
              <NativeChatSessionOptionWriteGroup
                busy={pendingIds.has(model.id)}
                className="flex flex-col p-1"
              >
                {modelReason && !model.settable ? (
                  <div className="px-2 py-1 text-xs text-muted-foreground">{modelReason}</div>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!model.settable}
                  className="w-full justify-start"
                  onClick={() => act(model)}
                >
                  {nativeChatSessionOptionActionLabel(model, say)}
                </Button>
              </NativeChatSessionOptionWriteGroup>
            )}
            <NativeChatSessionOptionRows
              options={options}
              shownReason={model.settable ? null : modelReason}
              pendingIds={pendingIds}
              onSet={set}
              onAction={act}
            />
          </>
        )}
        {props.footer?.(() => setOpen(false))}
      </PopoverContent>
    </Popover>
  )
}

// Keep Orch catalog ids intact through the native rail and search. Labels are for display only.
export function orchPickerEntries(
  models: OrchModelEntry[],
  t: ReturnType<typeof useTranslate>,
  activeModelId?: string | null
): AgentPickerEntry[] {
  const visible = filterOrchPickerModels(models, activeModelId)
  const grouped = new Map<AgentPickerEntry['agent'], OrchModelEntry[]>()
  for (const m of visible) {
    const agent = mapOrchBackendToOrcaAgent(m.backend)
    const bucket = grouped.get(agent)
    if (bucket) {
      if (!bucket.some((existing) => existing.id === m.id)) {
        bucket.push(m)
      }
    } else {
      grouped.set(agent, [m])
    }
  }
  const entries: AgentPickerEntry[] = []
  for (const [agent, rows] of grouped.entries()) {
    entries.push({
      agent,
      label: rows.find((r) => r.harness_label)?.harness_label || structuredAgentLabel(agent),
      rows: [],
      surfaces: ['chat'],
      defaultSurface: 'chat',
      terminal: {},
      structured: {},
      catalogRead: 'settled',
      catalog: {
        origin: 'probe',
        fetchedAt: Date.now(),
        models: rows.map((m, index) => {
          const raw = m.model || m.label || m.id
          const safeDefaultEffort = sanitizeOrchEffortForModel(raw, m.default_effort)
          const provider = m.provider?.trim()
          return {
            id: m.id,
            label: orchModelLabel(m, rows),
            ...(provider ? { description: provider } : {}),
            isDefault: index === 0,
            defaultEffort: safeDefaultEffort || undefined,
            efforts: resolveOrchModelEfforts(m, m.backend, raw).map((value) => ({
              value,
              label: t('orch.terms.' + value, value)
            }))
          }
        })
      }
    })
  }
  return entries
}

export function OrchDraftModelPicker({
  models,
  modelId,
  effort,
  placeholderLabel,
  ariaLabel,
  disabled,
  showEffort = true,
  closeOnPick = false,
  trigger,
  defaultOpen,
  demandModelCatalog,
  onChange
}: {
  models: OrchModelEntry[]
  modelId: string
  effort: string
  placeholderLabel?: string
  ariaLabel?: string
  disabled?: boolean
  showEffort?: boolean
  closeOnPick?: boolean
  trigger?: React.ReactNode
  defaultOpen?: boolean
  demandModelCatalog?: () => void
  onChange: (modelId: string, effort: string) => void
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const filteredModels = useMemo(() => filterOrchPickerModels(models, modelId), [models, modelId])
  const entries = useMemo(
    () => orchPickerEntries(filteredModels, t, modelId),
    [filteredModels, t, modelId]
  )
  const current = useMemo(
    () =>
      modelId
        ? findMatchingOrchModel(filteredModels, {
            model: modelId,
            model_name: modelId,
            backend: '',
            effort
          })
        : undefined,
    [filteredModels, modelId, effort]
  )
  const activeAgent = mapOrchBackendToOrcaAgent(current?.backend || filteredModels[0]?.backend || 'claude')
  const rawCurrent = current ? (current.model || current.label || current.id) : modelId
  const safeEffort = sanitizeOrchEffortForModel(rawCurrent, effort)
  const safeDefaultEffort = current ? sanitizeOrchEffortForModel(rawCurrent, current.default_effort) : ''
  const label = current
    ? cleanOrchModelName(rawCurrent, safeEffort || safeDefaultEffort)
    : modelId
      ? cleanOrchModelName(modelId, safeEffort)
      : (placeholderLabel || t('orch.agentControls.defaultModel', 'Default model'))
  const currentValue = current?.id ?? (modelId || undefined)
  const modelDescriptor: SessionOptionDescriptor = {
    id: 'model',
    category: 'model',
    label: ariaLabel || t('orch.agentControls.model', 'Model'),
    settable: !disabled,
    valueSource: currentValue ? 'reported' : 'default',
    transport: 'agent-session',
    kind: {
      type: 'select',
      currentValue,
      choices: currentValue
        ? [
            {
              value: currentValue,
              label,
              ...(current?.provider?.trim() ? { description: current.provider.trim() } : {})
            }
          ]
        : []
    }
  }
  const effortDescriptor = orchEffortDescriptor(
    current,
    safeEffort,
    current?.backend || filteredModels[0]?.backend || 'claude',
    rawCurrent
  )
  const writesRef = useRef<Record<string, string>>({})
  const onSet = (row: SessionOptionDescriptor, value: SessionOptionValue) => {
    if (!showEffort) {
      if (row.id === 'model') {
        const nextId = String(value)
        if (!nextId) return
        const target = filteredModels.find((m) => m.id === nextId)
        const targetModelRef = target?.model || target?.id || nextId
        const nextEffort = sanitizeOrchEffortForModel(targetModelRef, target?.default_effort ?? '')
        onChange(nextId, nextEffort)
        if (closeOnPick) {
          setOpen(false)
        }
      }
      return
    }
    const writes = writesRef.current
    if (!Object.keys(writes).length) {
      queueMicrotask(() => {
        const pickedModel = writes.model
        const pickedEffort = writes.effort
        delete writes.model
        delete writes.effort
        const nextId = pickedModel || current?.id || modelId
        if (!nextId) return
        const target = filteredModels.find((m) => m.id === nextId)
        const targetModelRef = target?.model || target?.id || nextId
        const nextEffort = sanitizeOrchEffortForModel(
          targetModelRef,
          pickedEffort ?? (pickedModel ? (target?.default_effort ?? '') : safeEffort)
        )
        onChange(nextId, nextEffort)
        if (closeOnPick && pickedModel) {
          setOpen(false)
        }
      })
    }
    writes[row.id] = String(value)
  }
  const harnessSwitch: NativeChatHarnessSwitchControl = {
    activeAgent,
    selectedAgent: activeAgent,
    switching: Boolean(disabled),
    pendingSwitch: null,
    targetModelLabel: label,
    entries,
    switchTo: async (agent, options) => {
      if (agent === activeAgent) return true
      const target = filteredModels.find(
        (m) =>
          mapOrchBackendToOrcaAgent(m.backend) === agent &&
          (!options?.model || m.id === options.model)
      )
      if (!target) return false
      const targetEffort = sanitizeOrchEffortForModel(
        target.model || target.id,
        options?.effort ?? target.default_effort ?? ''
      )
      onChange(target.id, targetEffort)
      if (closeOnPick) {
        setOpen(false)
      }
      return true
    }
  }
  return (
    <div className="flex min-w-0 items-center text-chat-foreground-faint">
      <SessionOptionPopover
        open={open}
        onOpenChange={setOpen}
        trigger={trigger}
        model={modelDescriptor}
        options={showEffort ? [effortDescriptor] : []}
        harnessSwitch={harnessSwitch}
        request={null}
        isWorking={false}
        pendingIds={new Set()}
        demandModelCatalog={demandModelCatalog}
        onSet={onSet}
        onAction={() => {}}
      />
    </div>
  )
}

export function useOrchChatOwner() {
  const conversation = useContext(NativeChatViewTabContext)?.conversation
  const match = /(?:^|:)orch:([^:]+):([^:]+)$/.exec(conversation ?? '')
  const { projects } = useOrchHubStore()
  if (!match) return null
  const projectId = match[1]!
  return { projectId, member: projects.find(p => p.id === projectId)?.roster.find(m => m.id === match[2]) }
}

export function OrchMemberModelPicker({
  projectId, member, onOpenBackups, initialModels, isWorking, pickerRequest, focusComposer, defaultOpen
}: Pick<
  NativeChatSessionOptionPickersProps, 'isWorking' | 'pickerRequest' | 'focusComposer' | 'defaultOpen'
> & {
  projectId: string
  member: OrchRosterMember
  initialModels?: OrchModelEntry[]
  onOpenBackups?: () => void
}) {
  const [request, setRequest] = useState(1)
  const [backups, setBackups] = useState(false)
  const openBackups = onOpenBackups ?? (() => setBackups(true))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const { data, error: loadError } = useOrchCatalog(projectId, { agent: member.id, request, initialModels })
  const models = useMemo(
    () => filterOrchPickerModels(data?.models ?? initialModels ?? [], member.model),
    [data, initialModels, member.model]
  )
  const t = useTranslate()
  const entries = useMemo(() => orchPickerEntries(models, t, member.model), [models, t, member.model])
  const { id, backend, effort } = member
  const activeAgent = mapOrchBackendToOrcaAgent(backend)
  const current = useMemo(() => findMatchingOrchModel(models, member), [models, member])
  const { on_backup, switching_model } = member
  function pendingLabel(id: string) {
    const target = models.find(m => m.id === id)
    const raw = target?.model || id
    return cleanOrchModelName(raw, sanitizeOrchEffortForModel(raw, target?.default_effort))
  }
  const rawMemberModel = current?.model || member.model_name || member.model
  const safeEffort = sanitizeOrchEffortForModel(rawMemberModel, effort)
  const label = cleanOrchModelName(rawMemberModel, safeEffort) + (on_backup ? ' (' + t('orch.agentControls.backup', 'Backup') + ')' : '')
  const model: SessionOptionDescriptor = {
    id: 'model', category: 'model', label: t('orch.agentControls.model', 'Model'), settable: true, valueSource: 'reported',
    transport: 'agent-session',
    kind: {
      type: 'select',
      currentValue: current?.id ?? member.model,
      choices: [
        {
          value: current?.id ?? member.model,
          label,
          ...(current?.provider?.trim() ? { description: current.provider.trim() } : {})
        }
      ]
    }
  }
  const apply = async (modelId: string, level?: string) => {
    const target = models.find(m => m.id === modelId)
    const targetRaw = target?.model || modelId
    const nextEffort = sanitizeOrchEffortForModel(targetRaw, level ?? target?.default_effort ?? '')
    setSaving(true)
    setError('')
    try {
      await switchOrchAgentModelAndBackup({ projectId, agentId: id, model: modelId, effort: nextEffort })
      await refreshOrchProjectState(projectId)
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setSaving(false)
    }
  }
  // The native active-harness picker emits model and effort synchronously as separate writes.
  // Orch needs one atomic SwitchModel command for the pair.
  const writesRef = useRef<Record<string, string>>({})
  const onSet = (row: SessionOptionDescriptor, value: SessionOptionValue) => {
    const writes = writesRef.current
    if (!Object.keys(writes).length) {
      queueMicrotask(() => {
        const { model, effort } = writes
        delete writes.model
        delete writes.effort
        void apply(model || current?.id || member.model, effort)
      })
    }
    writes[row.id] = String(value)
  }
  const harnessSwitch: NativeChatHarnessSwitchControl = {
    activeAgent, selectedAgent: activeAgent, switching: saving, pendingSwitch: null,
    targetModelLabel: label, entries,
    switchTo: async (agent, options) => {
      if (agent === activeAgent) return true
      const target = models.find(m => mapOrchBackendToOrcaAgent(m.backend) === agent &&
        (!options?.model || m.id === options.model))
      return target ? apply(target.id, options?.effort) : false
    }
  }
  return (
    <div className="flex min-w-0 items-center text-chat-foreground-faint">
      <SessionOptionPopover
        model={model} options={[orchEffortDescriptor(current, safeEffort, backend, rawMemberModel)]} harnessSwitch={harnessSwitch}
        request={pickerRequest ?? null} focusComposer={focusComposer} defaultOpen={defaultOpen}
        isWorking={isWorking} pendingIds={new Set(saving ? ['model', 'effort'] : [])}
        demandModelCatalog={() => setRequest(n => n + 1)} onSet={onSet} onAction={() => {}}
        footer={close => (
          <div className="shrink-0 space-y-1 border-t px-2 py-1 text-xs text-muted-foreground">
            {(error || loadError) && <div role="alert" className="text-destructive"><OrchRequestFeedback detail={error || loadError} /></div>}
            {switching_model && <p>{t('orch.agentControls.switchingLabel', 'Switching')} · {pendingLabel(switching_model)}</p>}
            {member.queued_model && <p>{t('orch.agentControls.queuedLabel', 'Queued')} · {pendingLabel(member.queued_model)}</p>}
            <div className="flex items-center justify-between gap-2">
              <span>{orchApplyTiming(isWorking || agentIsBusy(member))}</span>
              <Button variant="ghost" size="xs" disabled={saving} onClick={() => { close(); openBackups() }}>
                {t('orch.agentControls.backupModels', 'Backup Models')}
              </Button>
            </div>
          </div>
        )}
      />
      {backups && <OrchSwitchModelDialog projectId={projectId} member={member}
        isWorking={isWorking} onClose={() => setBackups(false)} />}
    </div>
  )
}

function NativeChatSessionOptionPickersInner({
  surface,
  snapshot,
  isWorking,
  pickerRequest,
  focusComposer,
  ...popover
}: NativeChatSessionOptionPickersProps): React.JSX.Element | null {
  useUiLanguageRevision()
  // Kept with the chat tab: a view released while a pick is being set returns still showing it pending.
  const [pending, setPending] = useNativeChatViewGuard('session-option-picks', NO_PENDING_PICKS)
  const shownChat = useNativeChatShownChat()
  // Consume requests even without a usable picker so composer remounts cannot reopen them.
  useEffect(() => pickerRequest?.consume(), [pickerRequest])
  const owner = useOrchChatOwner()
  if (owner) {
    if (!owner.member) return null
    return <OrchMemberModelPicker key={owner.projectId + ':' + owner.member.id}
      projectId={owner.projectId} member={owner.member}
      pickerRequest={pickerRequest} focusComposer={focusComposer} defaultOpen={popover.defaultOpen} isWorking={isWorking} />
  }
  const reportedModel = snapshot.find((descriptor) => descriptor.category === 'model')
  if (!surface || !reportedModel) {
    return null
  }
  const model = withPendingValue(reportedModel, pending.get(reportedModel.id) ?? null)
  const options = sortNativeChatSessionOptions(snapshot)
    .filter((descriptor) => descriptor.id !== 'interactionMode')
    .map((descriptor) => withPendingValue(descriptor, pending.get(descriptor.id) ?? null))

  const markPending = (id: string) => (pick: PendingPick | null) =>
    setPending((current) => {
      const next = new Map(current)
      if (pick === null) {
        next.delete(id)
      } else {
        next.set(id, pick)
      }
      return next.size === 0 ? NO_PENDING_PICKS : next
    })

  return (
    <div className="flex min-w-0 items-center text-chat-foreground-faint">
      <SessionOptionPopover
        // Another chat in this slot starts with its own closed picker.
        key={shownChat}
        demandModelCatalog={surface.demandModelCatalog}
        checkCliUpdate={surface.checkCliUpdate}
        cliUpdate={surface.cliUpdate}
        model={model}
        options={options}
        isWorking={isWorking}
        pendingIds={new Set(pending.keys())}
        request={pickerRequest ?? null}
        {...popover}
        onSet={(descriptor, value) =>
          runSessionOptionSurfaceCall(
            { id: descriptor.id, value },
            markPending(descriptor.id),
            () => surface.setOption(descriptor.id, value)
          )
        }
        onAction={(descriptor) =>
          runSessionOptionSurfaceCall({ id: descriptor.id }, markPending(descriptor.id), () =>
            surface.invokeAction(descriptor.id)
          )
        }
        focusComposer={focusComposer}
      />
    </div>
  )
}

export const NativeChatSessionOptionPickers = memo(NativeChatSessionOptionPickersInner)
