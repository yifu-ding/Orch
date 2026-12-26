// Ported and adapted from stablyai/orca src/renderer/src/components/ui/textarea.tsx (MIT).
import * as React from 'react'
import { cn } from '../../lib/cn'

export type TextareaProps = React.ComponentProps<'textarea'> & {
  mono?: boolean
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { className, mono = false, ...props },
  ref
) {
  return (
    <textarea
      ref={ref}
      data-slot="textarea"
      dir={mono ? 'ltr' : 'auto'}
      className={cn(
        'scrollbar-sleek min-h-16 w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-[13px] leading-relaxed text-foreground shadow-xs transition-[color,border-color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:bg-input/25',
        mono && 'font-mono text-xs leading-5',
        className
      )}
      {...props}
    />
  )
})
