// Ported and adapted from stablyai/orca src/renderer/src/components/ui/select.tsx (MIT).
// Uses native <select> semantics underneath Orca's custom SelectTrigger chrome so keyboard,
// mobile touch pickers, and HTMLSelectElement option queries work with zero browser-raw chrome.
import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '../../lib/cn'

export type SelectProps = Omit<React.ComponentProps<'select'>, 'size'> & {
  size?: 'xs' | 'sm' | 'default'
  wrapperClassName?: string
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, wrapperClassName, size = 'sm', children, ...props },
  ref
) {
  return (
    <span
      data-slot="select-wrapper"
      className={cn('relative inline-flex min-w-0 items-center', wrapperClassName)}
    >
      <select
        ref={ref}
        data-slot="select-trigger"
        data-size={size}
        className={cn(
          'w-full min-w-0 cursor-pointer appearance-none rounded-md border border-input bg-background pr-7 font-medium text-foreground shadow-xs transition-[color,border-color,box-shadow,background-color] outline-none hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50 dark:bg-input/25 dark:hover:bg-input/40',
          size === 'xs' && 'h-7 pl-2 text-xs',
          size === 'sm' && 'h-8 pl-2.5 text-[13px]',
          size === 'default' && 'h-9 pl-3 text-sm',
          className
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground"
      />
    </span>
  )
})
