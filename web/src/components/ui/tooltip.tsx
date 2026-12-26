// Ported and adapted from stablyai/orca src/renderer/src/components/ui/tooltip.tsx (MIT).
import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { cn } from '../../lib/cn'

export function TooltipProvider({
  delayDuration = 450,
  skipDelayDuration = 0,
  disableHoverableContent = true,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      disableHoverableContent={disableHoverableContent}
      {...props}
    />
  )
}

export function Tooltip(props: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root {...props} />
}

export function TooltipTrigger(props: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger {...props} />
}

export function TooltipContent({
  className,
  side = 'top',
  sideOffset = 5,
  showArrow = false,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & { showArrow?: boolean }) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        side={side}
        sideOffset={sideOffset}
        className={cn(
          'pointer-events-none z-[90] w-fit max-w-xs rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background shadow-md select-none',
          className
        )}
        {...props}
      >
        {children}
        {showArrow ? <TooltipPrimitive.Arrow className="fill-foreground" /> : null}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}
