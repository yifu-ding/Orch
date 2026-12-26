// Ported and adapted from stablyai/orca src/renderer/src/components/ui/card.tsx (MIT).
import * as React from 'react'
import { cn } from '../../lib/cn'

export function Card({
  className,
  size = 'default',
  ...props
}: React.ComponentProps<'div'> & { size?: 'default' | 'sm' | 'notice' }) {
  return (
    <div
      data-slot="card"
      data-size={size}
      className={cn(
        'flex flex-col rounded-xl border border-border bg-card text-card-foreground shadow-xs',
        size === 'default' && 'gap-4 p-4',
        size === 'sm' && 'gap-2.5 p-3',
        size === 'notice' &&
          'gap-2 border-(--notice-border) bg-(--notice-surface) p-3.5 shadow-notice',
        className
      )}
      {...props}
    />
  )
}

export function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-header"
      className={cn('flex items-start justify-between gap-2', className)}
      {...props}
    />
  )
}

export function CardTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-title"
      className={cn('text-sm font-semibold leading-snug text-foreground', className)}
      {...props}
    />
  )
}

export function CardDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-description"
      className={cn('text-xs text-muted-foreground leading-relaxed', className)}
      {...props}
    />
  )
}

export function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-content" className={cn('min-w-0', className)} {...props} />
}
