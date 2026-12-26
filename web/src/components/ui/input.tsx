// Ported and adapted from stablyai/orca src/renderer/src/components/ui/input.tsx (MIT).
import * as React from 'react'
import { cn } from '../../lib/cn'

export type InputProps = React.ComponentProps<'input'> & {
  density?: 'default' | 'compact'
  mono?: boolean
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, density = 'default', mono = false, type = 'text', ...props },
  ref
) {
  return (
    <input
      ref={ref}
      type={type}
      data-slot="input"
      dir={mono ? 'ltr' : 'auto'}
      className={cn(
        'w-full min-w-0 appearance-none rounded-md border border-input bg-background px-2.5 text-foreground shadow-xs transition-[color,border-color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:bg-input/25',
        density === 'compact' ? 'h-7 py-0.5 text-xs' : 'h-8 py-1 text-[13px]',
        mono && 'font-mono text-xs',
        className
      )}
      {...props}
    />
  )
})
