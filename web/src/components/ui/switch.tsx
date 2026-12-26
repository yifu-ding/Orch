// Ported and adapted from stablyai/orca src/renderer/src/components/ui/switch.tsx (MIT).
import * as React from 'react'
import { cn } from '../../lib/cn'

export type SwitchProps = Omit<React.ComponentProps<'input'>, 'type' | 'size'> & {
  size?: 'default' | 'compact'
}

export const Switch = React.forwardRef<HTMLInputElement, SwitchProps>(function Switch(
  { className, size = 'default', checked, disabled, ...props },
  ref
) {
  return (
    <span
      data-slot="switch"
      data-state={checked ? 'checked' : 'unchecked'}
      className={cn(
        'relative inline-flex shrink-0 items-center',
        disabled && 'opacity-50 cursor-not-allowed',
        className
      )}
    >
      <input
        ref={ref}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        className="peer sr-only"
        {...props}
      />
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex items-center rounded-full border border-transparent bg-muted-foreground/30 p-0.5 transition-colors peer-checked:bg-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50',
          size === 'compact' ? 'h-4 w-7' : 'h-5 w-9'
        )}
      >
        <span
          className={cn(
            'block rounded-full bg-background shadow-sm transition-transform motion-reduce:transition-none',
            size === 'compact'
              ? cn('size-3', checked && 'translate-x-3')
              : cn('size-4', checked && 'translate-x-4')
          )}
        />
      </span>
    </span>
  )
})
