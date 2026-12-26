// Ported and adapted from stablyai/orca src/renderer/src/components/ui/checkbox.tsx (MIT).
import * as React from 'react'
import { Check } from 'lucide-react'
import { cn } from '../../lib/cn'

export type CheckboxProps = Omit<React.ComponentProps<'input'>, 'type'>

export const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  { className, checked, disabled, ...props },
  ref
) {
  return (
    <span
      data-slot="checkbox"
      data-state={checked ? 'checked' : 'unchecked'}
      className={cn(
        'relative inline-flex size-4 shrink-0 items-center justify-center',
        disabled && 'opacity-45 cursor-not-allowed',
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
        className="flex size-4 items-center justify-center rounded-[4px] border border-input bg-background text-primary-foreground shadow-xs transition-colors peer-checked:border-primary peer-checked:bg-primary peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50 dark:border-muted-foreground/55"
      >
        {checked ? <Check className="size-3 stroke-[2.5]" /> : null}
      </span>
    </span>
  )
})

export type RadioProps = Omit<React.ComponentProps<'input'>, 'type'>

export const Radio = React.forwardRef<HTMLInputElement, RadioProps>(function Radio(
  { className, checked, disabled, ...props },
  ref
) {
  return (
    <span
      data-slot="radio"
      data-state={checked ? 'checked' : 'unchecked'}
      className={cn(
        'relative inline-flex size-4 shrink-0 items-center justify-center',
        disabled && 'opacity-45 cursor-not-allowed',
        className
      )}
    >
      <input
        ref={ref}
        type="radio"
        checked={checked}
        disabled={disabled}
        className="peer sr-only"
        {...props}
      />
      <span
        aria-hidden="true"
        className="flex size-4 items-center justify-center rounded-full border border-input bg-background shadow-xs transition-colors peer-checked:border-primary peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50 dark:border-muted-foreground/55"
      >
        {checked ? <span className="size-2 rounded-full bg-primary" /> : null}
      </span>
    </span>
  )
})
