// Ported and adapted from stablyai/orca src/renderer/src/components/ui/collapsible.tsx (MIT).
// Uses semantic <details>/<summary> with native markers stripped and Orca's leading rotating chevron.
import * as React from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '../../lib/cn'

export function CollapsibleDetails({
  summary,
  trailing,
  children,
  className,
  summaryClassName,
  bodyClassName,
  variant = 'default',
  ...props
}: Omit<React.ComponentProps<'details'>, 'summary'> & {
  summary: React.ReactNode
  trailing?: React.ReactNode
  summaryClassName?: string
  bodyClassName?: string
  variant?: 'default' | 'chat' | 'card'
}) {
  return (
    <details
      data-slot="collapsible"
      className={cn(
        'group/fold min-w-0',
        variant === 'card' && 'rounded-lg border border-border bg-card shadow-xs',
        className
      )}
      {...props}
    >
      <summary
        className={cn(
          'flex cursor-pointer list-none items-center gap-1.5 select-none outline-none [&::-webkit-details-marker]:hidden',
          variant === 'default' &&
            'rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          variant === 'chat' &&
            'rounded-md px-1.5 py-1 text-xs font-medium text-chat-foreground-faint hover:bg-accent/40 hover:text-chat-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          variant === 'card' &&
            'rounded-lg px-3 py-2 text-xs font-medium text-foreground hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          summaryClassName
        )}
      >
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open/fold:rotate-90 motion-reduce:transition-none"
        />
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        {trailing ? <span className="shrink-0 tabular-nums">{trailing}</span> : null}
      </summary>
      <div className={cn('min-w-0', variant === 'card' ? 'border-t border-border p-3' : 'pt-1.5', bodyClassName)}>
        {children}
      </div>
    </details>
  )
}
