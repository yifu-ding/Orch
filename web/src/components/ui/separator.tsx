// Ported and adapted from stablyai/orca src/renderer/src/components/ui/separator.tsx & progress.tsx (MIT).
import * as React from 'react'
import { cn } from '../../lib/cn'

export function Separator({
  className,
  orientation = 'horizontal',
  ...props
}: React.ComponentProps<'div'> & { orientation?: 'horizontal' | 'vertical' }) {
  return (
    <div
      role="separator"
      aria-orientation={orientation}
      data-slot="separator"
      className={cn(
        'shrink-0 bg-border',
        orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px',
        className
      )}
      {...props}
    />
  )
}

export function Progress({
  value = 0,
  max = 100,
  className,
  indicatorClassName,
  ...props
}: React.ComponentProps<'div'> & {
  value?: number
  max?: number
  indicatorClassName?: string
}) {
  const safeMax = max > 0 ? max : 1
  const pct = Math.max(0, Math.min(100, (value / safeMax) * 100))
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={value}
      data-slot="progress"
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-foreground/12', className)}
      {...props}
    >
      <div
        data-slot="progress-indicator"
        className={cn(
          'h-full rounded-full bg-orch-brand transition-[width] duration-200 ease-out motion-reduce:transition-none',
          indicatorClassName
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  )
}
