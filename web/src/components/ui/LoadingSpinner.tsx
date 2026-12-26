// Ported and adapted from stablyai/orca src/renderer/src/components/ui/LoadingSpinner.tsx & ShortcutKeyCombo.tsx (MIT).
import * as React from 'react'
import { Hourglass, Loader2 } from 'lucide-react'
import { cn } from '../../lib/cn'

export function LoadingSpinner({ className }: { className?: string }) {
  return (
    <>
      <span
        aria-hidden="true"
        className={cn('loading-spinner inline-flex shrink-0 motion-reduce:hidden', className)}
      >
        <Loader2 className="block size-3.5" />
      </span>
      <Hourglass aria-hidden="true" className={cn('size-3.5 motion-safe:hidden', className)} />
    </>
  )
}

export function ShortcutKeyCombo({
  keys,
  size = 'compact',
  className
}: {
  keys: string[]
  size?: 'default' | 'compact'
  className?: string
}) {
  const isMac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
  return (
    <span className={cn('inline-flex items-center gap-0.5 select-none', className)} aria-hidden="true">
      {keys.map((key, index) => (
        <React.Fragment key={`${key}-${index}`}>
          <span
            className={cn(
              'inline-flex items-center justify-center rounded border border-border bg-secondary/80 font-mono font-medium text-muted-foreground',
              size === 'compact' ? 'px-1 py-0 text-3xs leading-4' : 'min-w-5 px-1.5 py-0.5 text-2xs shadow-xs'
            )}
          >
            {key}
          </span>
          {!isMac && index < keys.length - 1 ? (
            <span className="text-3xs text-muted-foreground">+</span>
          ) : null}
        </React.Fragment>
      ))}
    </span>
  )
}
