// Ported and adapted from stablyai/orca src/renderer/src/components/ui/popover.tsx (MIT).
import * as React from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { cn } from '../../lib/cn'

export function Popover(props: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root {...props} />
}

export function PopoverTrigger(props: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger {...props} />
}

export function PopoverAnchor(props: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor {...props} />
}

export function PopoverContent({
  className,
  align = 'center',
  sideOffset = 6,
  tone = 'panel',
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & {
  tone?: 'default' | 'panel' | 'inverted'
}) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'z-[60] max-h-[min(75dvh,32rem)] overflow-y-auto scrollbar-sleek outline-none',
          tone === 'default' &&
            'rounded-lg border border-floating-border bg-floating-surface p-3 text-popover-foreground shadow-floating backdrop-blur-xl',
          tone === 'panel' &&
            'rounded-[10px] border border-panel-border bg-panel-surface p-3 text-popover-foreground shadow-[0_22px_52px_rgba(0,0,0,0.18),0_5px_14px_rgba(0,0,0,0.08)] dark:shadow-[0_22px_52px_rgba(0,0,0,0.62),0_5px_14px_rgba(0,0,0,0.38)]',
          tone === 'inverted' &&
            'rounded-lg bg-foreground p-2.5 text-xs text-background shadow-floating',
          className
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}
