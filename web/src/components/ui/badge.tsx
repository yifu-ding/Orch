// Ported and adapted from stablyai/orca src/renderer/src/components/ui/badge.tsx (MIT).
import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cn } from '../../lib/cn'

export type BadgeVariant =
  | 'default'
  | 'secondary'
  | 'outline'
  | 'compactOutline'
  | 'compactMuted'
  | 'warning'
  | 'success'
  | 'destructive'
  | 'brand'
  | 'dot'
  | 'promptPill'
  | 'paneLabel'

const BASE_CLASSES =
  'inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap tabular-nums transition-colors [&>svg]:pointer-events-none [&>svg]:size-3'

const VARIANT_CLASSES: Record<BadgeVariant, string> = {
  default: 'bg-primary text-primary-foreground',
  secondary: 'bg-secondary text-secondary-foreground',
  outline: 'border-border text-foreground bg-transparent',
  compactOutline: 'rounded-md border-border px-1.5 py-0 text-2xs text-foreground',
  compactMuted: 'rounded-md border-border/80 bg-muted/50 px-1.5 py-0 text-2xs text-muted-foreground',
  warning:
    'border-status-warning-border bg-status-warning-background text-status-warning-text px-2 py-0.5 text-2xs',
  success:
    'border-status-success-border bg-status-success-background text-status-success px-2 py-0.5 text-2xs',
  destructive: 'border-destructive/30 bg-destructive/12 text-destructive px-2 py-0.5 text-2xs',
  brand: 'border-orch-brand-border bg-orch-brand-surface text-orch-brand px-2 py-0.5 text-2xs font-semibold',
  dot: 'border-border bg-background text-foreground shadow-xs px-2 py-0.5 text-2xs',
  promptPill: 'max-w-full rounded-md border-border bg-secondary px-1.5 py-0.5 text-xs text-foreground',
  paneLabel:
    'h-4 rounded border-border px-1.5 py-0 text-3xs font-semibold tracking-wider uppercase text-muted-foreground'
}

export function Badge({
  className,
  variant = 'secondary',
  asChild = false,
  ...props
}: React.ComponentProps<'span'> & { variant?: BadgeVariant; asChild?: boolean }) {
  const Comp = asChild ? Slot : 'span'
  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(BASE_CLASSES, VARIANT_CLASSES[variant], className)}
      {...props}
    />
  )
}
