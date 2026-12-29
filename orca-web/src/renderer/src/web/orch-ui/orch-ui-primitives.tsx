import * as React from 'react'
import { Info } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'

/** Canonical compact button sizes aligned with Orca native density. */
export const ORCH_BTN_SIZE = 'toolbar' as const
export const ORCH_BTN_INLINE_SIZE = 'xs' as const
export const ORCH_BTN_ICON_SIZE = 'icon-toolbar' as const
export const ORCH_BTN_ICON_XS_SIZE = 'icon-xs' as const

export type OrchCompactButtonProps = React.ComponentProps<typeof Button>

/** Compact button defaulting to 28px `toolbar` height instead of 36px `default`. */
export const OrchCompactButton = React.forwardRef<HTMLButtonElement, OrchCompactButtonProps>(
  function OrchCompactButton({ size = ORCH_BTN_SIZE, ...props }, ref) {
    return <Button ref={ref} size={size} {...props} />
  }
)

export type OrchFieldLabelProps = React.ComponentProps<'label'>

/** Compact form field label matching Orca density. */
export function OrchFieldLabel({
  className,
  ...props
}: OrchFieldLabelProps): React.JSX.Element {
  return (
    <label
      className={cn('text-xs font-medium text-foreground', className)}
      {...props}
    />
  )
}

export type OrchCompactFooterProps = React.ComponentProps<typeof DialogFooter>

/** Compact dialog footer with uniform `gap-2` spacing for `toolbar` / `xs` buttons. */
export function OrchCompactFooter({
  className,
  ...props
}: OrchCompactFooterProps): React.JSX.Element {
  return <DialogFooter className={cn('gap-2', className)} {...props} />
}

/** Quiet compact info icon with hover tooltip for non-obvious settings. */
export function OrchInfoTooltip({
  content,
  ariaLabel
}: {
  content: React.ReactNode
  ariaLabel: string
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost-muted"
          size={ORCH_BTN_ICON_XS_SIZE}
          aria-label={ariaLabel}
          className="size-4 p-0 text-muted-foreground hover:text-foreground"
        >
          <Info className="size-3" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-xs text-xs">
        {content}
      </TooltipContent>
    </Tooltip>
  )
}

export const ORCH_SHOW_DONE_STORAGE_KEY = 'orch-board-show-done'
export const ORCH_RUBRIC_OUTLINE_STORAGE_KEY = 'orch-rubric-outline'

export function readOrchBooleanPreference(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return fallback
  } catch {
    return fallback
  }
}

export function writeOrchBooleanPreference(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

/** Format a job's elapsed duration using hours and minutes (never seconds). */
export function formatOrchJobElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const totalMinutes = Math.floor(safe / 60)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  }
  if (totalMinutes > 0) {
    return `${totalMinutes}m`
  }
  return '<1m'
}
