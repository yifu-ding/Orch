import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { NativeChatViewTabContext } from '../pane/ownership/native-chat-view-memory'
import { refreshOrchProjectState, useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import { sendOrchCommand } from '@/web/orch-bridge/orch-url'
import {
  contextUsageRingReadout,
  formatContextTokenCount,
  keyContextUsageRows,
  type NativeChatContextUsageSummary
} from '../../../../../shared/native-chat/native-chat-context-usage-summary'

export type OrchContextUsageSummary = NativeChatContextUsageSummary & {
  projectId?: string
  agentId?: string
  autoCompactThresholdPct?: number
}

const RING_SIZE = 16
const RING_STROKE = 2
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
/** Long enough that a pointer crossing the ring toward dictation doesn't flash the card. */
const HOVER_OPEN_DELAY_MS = 150
/** Long enough for the pointer to cross the gap between the ring and the card. */
const HOVER_CLOSE_DELAY_MS = 100

/** Card open state where only mouse hover waits, to open and to close; any explicit change drops a pending hover. */
function useContextCardOpen(): {
  open: boolean
  setOpen: (next: boolean) => void
  setOpenAfterHover: (next: boolean) => void
} {
  const [open, setOpenState] = useState(false)
  const cancelPendingHover = useRef<(() => void) | null>(null)
  const dropPendingHover = useCallback((): void => {
    cancelPendingHover.current?.()
    cancelPendingHover.current = null
  }, [])
  useEffect(() => dropPendingHover, [dropPendingHover])
  const setOpen = useCallback(
    (next: boolean): void => {
      dropPendingHover()
      setOpenState(next)
    },
    [dropPendingHover]
  )
  const setOpenAfterHover = useCallback(
    (next: boolean): void => {
      dropPendingHover()
      // The card isn't mounted yet, so its own Escape handling can't cancel a pending open.
      const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
          dropPendingHover()
        }
      }
      const timer = setTimeout(
        () => setOpen(next),
        next ? HOVER_OPEN_DELAY_MS : HOVER_CLOSE_DELAY_MS
      )
      document.addEventListener('keydown', onKeyDown, true)
      cancelPendingHover.current = () => {
        clearTimeout(timer)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    },
    [dropPendingHover, setOpen]
  )
  return { open, setOpen, setOpenAfterHover }
}

/** Keyed by the provider's stable row id; unknown or missing ids show the provider's name. */
const CATEGORY_LABELS = new Map<string, (t: Translate) => string>([
  [
    'system_prompt',
    (t) => t('components.native-chat.contextUsage.categories.systemPrompt', 'System prompt')
  ],
  [
    'system_tools',
    (t) => t('components.native-chat.contextUsage.categories.systemTools', 'System tools')
  ],
  [
    'system_tools_deferred',
    (t) =>
      t(
        'components.native-chat.contextUsage.categories.deferredSystemTools',
        'System tools (deferred)'
      )
  ],
  ['mcp_tools', (t) => t('components.native-chat.contextUsage.categories.mcpTools', 'MCP tools')],
  [
    'mcp_tools_deferred',
    (t) =>
      t('components.native-chat.contextUsage.categories.deferredMcpTools', 'MCP tools (deferred)')
  ],
  [
    'mcp_instructions',
    (t) => t('components.native-chat.contextUsage.categories.mcpInstructions', 'MCP instructions')
  ],
  [
    'custom_agents',
    (t) => t('components.native-chat.contextUsage.categories.customAgents', 'Custom agents')
  ],
  [
    'memory_files',
    (t) => t('components.native-chat.contextUsage.categories.memoryFiles', 'Memory files')
  ],
  ['skills', (t) => t('components.native-chat.contextUsage.categories.skills', 'Skills')],
  ['messages', (t) => t('components.native-chat.contextUsage.categories.messages', 'Messages')],
  [
    'autocompact_buffer',
    (t) =>
      t('components.native-chat.contextUsage.categories.autocompactBuffer', 'Autocompact buffer')
  ],
  [
    'compact_buffer',
    (t) => t('components.native-chat.contextUsage.categories.compactBuffer', 'Compact buffer')
  ],
  ['free_space', (t) => t('components.native-chat.contextUsage.categories.freeSpace', 'Free space')]
])

/** Deferred rows sit outside the window, so they show tokens rather than a share of it. */
function ContextUsageRowList({
  rows,
  className
}: {
  rows: ReturnType<typeof keyContextUsageRows>
  className: string
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <ul className={cn('space-y-1 text-xs', className)}>
      {rows.map(({ key, row }) => (
        <li key={key} className="flex items-baseline justify-between gap-3">
          <span
            className={cn(
              'min-w-0 truncate',
              row.deferred ? 'text-muted-foreground' : 'text-foreground'
            )}
          >
            {(row.id ? CATEGORY_LABELS.get(row.id)?.(t) : undefined) ?? row.name}
          </span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {row.deferred ? formatContextTokenCount(row.tokens) : `${row.percentage}%`}
          </span>
        </li>
      ))}
    </ul>
  )
}

const CONTEXT_WINDOW_PRESETS = [
  { label: '128k', value: 128_000 },
  { label: '200k', value: 200_000 },
  { label: '400k', value: 400_000 },
  { label: '1M', value: 1_000_000 }
] as const

function isOrchWebMode(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return Boolean(w.__ORCH_WEB_SHELL__ || w.__ORCA_WEB_CLIENT__)
}

function OrchContextControlsSection({
  usage,
  onInteracting
}: {
  usage: OrchContextUsageSummary
  onInteracting: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const thresholdLabel = t(
    'orch.contextUsage.contextThreshold',
    'Context-threshold auto-compact (%)'
  )
  const windowLabel = t('orch.contextUsage.window', 'Context length')
  const conversation = useContext(NativeChatViewTabContext)?.conversation
  const { activeProjectId, stateSnapshotsByProject } = useOrchHubStore()
  const parsedConv = /(?:^|:)orch:([^:]+):([^:]+)$/.exec(conversation ?? '')
  const projectId = usage.projectId || parsedConv?.[1] || activeProjectId
  const agentId = usage.agentId || parsedConv?.[2] || 'manager'
  const rawState = projectId ? stateSnapshotsByProject[projectId] : undefined
  const rawSettings = (rawState?.settings ?? {}) as Record<string, unknown>
  const rawAgents = (rawState?.agents ?? {}) as Record<string, Record<string, unknown>>
  const rawAgent = rawAgents[agentId]

  const serverThreshold =
    typeof rawSettings.context_compact_threshold_pct === 'number'
      ? rawSettings.context_compact_threshold_pct
      : typeof usage.autoCompactThresholdPct === 'number'
        ? usage.autoCompactThresholdPct
        : 85
  const serverWindow =
    (typeof rawAgent?.context_window === 'number' && rawAgent.context_window > 0
      ? rawAgent.context_window
      : undefined) ??
    (typeof rawSettings.context_window === 'number' && rawSettings.context_window > 0
      ? rawSettings.context_window
      : undefined) ??
    usage.windowTokens ??
    200_000

  const [thresholdInput, setThresholdInput] = useState(String(serverThreshold))
  const [windowInput, setWindowInput] = useState(String(serverWindow))
  const [busyAction, setBusyAction] = useState<'threshold' | 'window' | null>(null)
  const [feedback, setFeedback] = useState<{ threshold: number } | { tokens: number } | { error: string } | null>(null)

  useEffect(() => {
    setThresholdInput(String(serverThreshold))
  }, [serverThreshold])

  useEffect(() => {
    setWindowInput(String(serverWindow))
  }, [serverWindow])

  const commitThreshold = async (rawValue?: string): Promise<void> => {
    const parsed = Number((rawValue ?? thresholdInput).trim())
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100 || busyAction) return
    setBusyAction('threshold')
    setFeedback(null)
    try {
      await sendOrchCommand(
        'ConfigureRun',
        { context_compact_threshold_pct: Math.round(parsed) },
        projectId
      )
      await refreshOrchProjectState(projectId)
      setFeedback({ threshold: Math.round(parsed) })
    } catch (err) {
      setFeedback({ error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyAction(null)
    }
  }

  const commitContextWindow = async (nextTokens?: number): Promise<void> => {
    const parsed = nextTokens ?? Number(windowInput.trim())
    if (!Number.isFinite(parsed) || parsed < 1000 || busyAction) return
    const rounded = Math.round(parsed)
    setWindowInput(String(rounded))
    setBusyAction('window')
    setFeedback(null)
    try {
      await sendOrchCommand(
        'ConfigureRun',
        { agent: agentId, context_window: rounded },
        projectId
      )
      await refreshOrchProjectState(projectId)
      setFeedback({ tokens: rounded })
    } catch (err) {
      setFeedback({ error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div
      data-testid="orch-context-usage-controls"
      className="mt-3 space-y-2.5 border-t border-border pt-3"
      onPointerDown={onInteracting}
      onFocusCapture={onInteracting}
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-xs">
          <label
            htmlFor="orch-context-threshold-field"
            className="shrink-0 whitespace-nowrap text-muted-foreground"
          >
            {thresholdLabel}
          </label>
          <div className="flex items-center gap-1">
            <Input
              id="orch-context-threshold-field"
              type="number"
              min={0}
              max={100}
              density="compact"
              aria-label={thresholdLabel}
              data-testid="orch-context-threshold-input"
              className="h-6 w-16 px-1.5 text-right text-xs tabular-nums"
              value={thresholdInput}
              disabled={busyAction !== null}
              onChange={(e) => setThresholdInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void commitThreshold()
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="shrink-0 whitespace-nowrap"
              data-testid="orch-context-threshold-apply"
              disabled={busyAction !== null}
              onClick={() => void commitThreshold()}
            >
              {t('orch.contextUsage.set', 'Set')}
            </Button>
          </div>
        </div>
        <p className="text-[11px] leading-snug text-muted-foreground">
          {t(
            'orch.contextUsage.contextThresholdHint',
            'Compacts an active turn when context hits this % (0 = off; separate from idle token-saving compact).'
          )}
        </p>
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-xs">
          <label
            htmlFor="orch-context-window-field"
            className="shrink-0 whitespace-nowrap text-muted-foreground"
          >
            {windowLabel}
          </label>
          <div className="flex items-center gap-1">
            <Input
              id="orch-context-window-field"
              type="number"
              min={1000}
              step={1000}
              density="compact"
              aria-label={windowLabel}
              data-testid="orch-context-window-input"
              className="h-6 w-24 px-1.5 text-right text-xs tabular-nums"
              value={windowInput}
              disabled={busyAction !== null}
              onChange={(e) => setWindowInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void commitContextWindow()
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="shrink-0 whitespace-nowrap"
              data-testid="orch-context-window-apply"
              disabled={busyAction !== null}
              onClick={() => void commitContextWindow()}
            >
              {t('orch.contextUsage.set', 'Set')}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pt-1.5">
          {CONTEXT_WINDOW_PRESETS.map((preset) => (
            <Button
              key={preset.value}
              type="button"
              variant={Number(windowInput) === preset.value ? 'secondary' : 'ghost-muted'}
              size="xs"
              data-testid={`orch-context-preset-${preset.label}`}
              disabled={busyAction !== null}
              className="h-5 shrink-0 whitespace-nowrap px-1.5 text-[11px] tabular-nums"
              onClick={() => void commitContextWindow(preset.value)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      </div>

      {feedback && (
        <p role="status" data-testid="orch-context-feedback" className="wrap-anywhere text-xs text-muted-foreground">
          {'threshold' in feedback
            ? t('orch.contextUsage.thresholdSaved', 'Auto-compact set to {{value}}%', { value: feedback.threshold })
            : 'tokens' in feedback
              ? t('orch.contextUsage.windowSaved', 'Context length set to {{value}}', {
                  value: formatContextTokenCount(feedback.tokens)
                })
              : feedback.error}
        </p>
      )}
    </div>
  )
}

/** Composer ring for context-window usage; hover, click, tap, or Enter shows the provider's breakdown. */
export function NativeChatContextUsageRing({
  usage
}: {
  usage: OrchContextUsageSummary
}): React.JSX.Element {
  const t = useTranslate()
  const orchWeb = isOrchWebMode()
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const { filled, critical, tokens } = contextUsageRingReadout(usage)
  const percent = String(Math.round(usage.percentage * 10) / 10)
  const label = tokens
    ? t(
        'components.native-chat.contextUsage.label',
        'Context {{used}} of {{window}} tokens, {{percent}}% used',
        { ...tokens, percent }
      )
    : t('components.native-chat.contextUsage.percentLabel', 'Context {{percent}}% used', {
        percent
      })
  const { open, setOpen, setOpenAfterHover } = useContextCardOpen()
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        setPinnedOpen(false)
      }
      setOpen(next)
    },
    [setOpen]
  )
  const rows = keyContextUsageRows(usage.rows)
  const counted = rows.filter(({ row }) => !row.deferred)
  const deferred = rows.filter(({ row }) => !row.deferred ? false : true)
  return (
    <div
      className="flex"
      // Only mouse hover drives delays; touch leaves before click, and portal entry must cancel pending close.
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') {
          setOpenAfterHover(true)
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse' && !pinnedOpen) {
          setOpenAfterHover(false)
        }
      }}
      onContextMenu={() => handleOpenChange(false)}
    >
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={label}
            aria-expanded={open}
            data-testid="orch-context-usage-ring-trigger"
            data-native-chat-context-usage={usage.percentage}
            data-native-chat-context-usage-estimated={usage.estimated ? 'true' : undefined}
            className={cn(
              'flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11',
              critical && 'text-destructive'
            )}
            // A read-only readout: clicking it must not pull focus out of the composer.
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              // Open, never toggle: a hover already opened it, and a click must not close it.
              event.preventDefault()
              setPinnedOpen(true)
              setOpen(true)
            }}
          >
            <svg
              width={RING_SIZE}
              height={RING_SIZE}
              viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
              aria-hidden="true"
              className="-rotate-90"
            >
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth={RING_STROKE}
                className="opacity-25"
              />
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth={RING_STROKE}
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={RING_CIRCUMFERENCE * (1 - filled / 100)}
              />
            </svg>
          </button>
        </PopoverTrigger>
        <PopoverContent
          aria-label={label}
          side="top"
          align="end"
          sideOffset={8}
          className={orchWeb ? 'w-80' : 'w-72'}
          onOpenAutoFocus={(event) => event.preventDefault()}
          // Closing on pointer leave or Escape would otherwise focus the ring and strand typing.
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <div className="p-4">
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="font-medium text-foreground">
                {t('components.native-chat.contextUsage.title', 'Context')}
              </span>
              <span className="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground">
                {tokens ? `${tokens.used}/${tokens.window} (${percent}%)` : `${percent}%`}
              </span>
            </div>
            <Progress value={filled} aria-label={label} className="mt-2 h-1.5" />
            {!orchWeb && counted.length > 0 ? <ContextUsageRowList rows={counted} className="mt-3" /> : null}
            {deferred.length > 0 ? (
              <div className="mt-3 border-t border-border pt-3">
                <p className="text-2xs text-muted-foreground">
                  {t(
                    'components.native-chat.contextUsage.deferredNote',
                    'Loaded on demand. Not counted in the used total.'
                  )}
                </p>
                <ContextUsageRowList rows={deferred} className="mt-2" />
              </div>
            ) : null}
            {usage.estimated ? (
              <p className="mt-3 text-2xs text-muted-foreground">
                {t(
                  'components.native-chat.contextUsage.estimated',
                  'Estimated from the last response.'
                )}
              </p>
            ) : null}
            {orchWeb ? (
              <OrchContextControlsSection
                usage={usage}
                onInteracting={() => setPinnedOpen(true)}
              />
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
