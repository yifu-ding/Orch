// Ported and adapted from stablyai/orca src/renderer/src/components/ui/button.tsx (MIT).
import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cn } from '../../lib/cn'

export type ButtonVariant =
  | 'default'
  | 'secondary'
  | 'outline'
  | 'ghost'
  | 'ghost-inset'
  | 'ghost-muted'
  | 'ghost-destructive'
  | 'destructive'
  | 'composer-primary'
  | 'strip-pill'
  | 'strip-icon'
  | 'link'

export type ButtonSize =
  | 'default'
  | 'sm'
  | 'xs'
  | 'toolbar'
  | 'pill'
  | 'strip-pill'
  | 'strip-icon'
  | 'icon'
  | 'icon-sm'
  | 'icon-xs'
  | 'icon-toolbar'
  | 'icon-round'
  | 'chip'

const BASE_CLASSES =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md cursor-pointer text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,opacity] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-45 aria-disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  default: 'bg-primary text-primary-foreground shadow-xs hover:bg-primary/90',
  'composer-primary':
    'bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-foreground/12 disabled:text-muted-foreground disabled:opacity-100',
  secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
  outline:
    'border border-border bg-background text-foreground shadow-xs hover:border-muted-foreground/35 hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/25 dark:hover:bg-input/45',
  ghost:
    'text-foreground/85 hover:bg-accent hover:text-accent-foreground aria-pressed:bg-pill-active-bg aria-pressed:text-foreground dark:hover:bg-accent/60',
  'ghost-inset':
    'text-foreground/85 hover:bg-accent hover:text-accent-foreground aria-pressed:bg-pill-active-bg aria-pressed:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
  'ghost-muted':
    'text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-pressed:bg-pill-active-bg aria-pressed:text-foreground dark:hover:bg-accent/60',
  'ghost-destructive':
    'text-muted-foreground hover:bg-destructive/12 hover:text-destructive dark:hover:bg-destructive/20',
  destructive:
    'bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90 focus-visible:border-destructive focus-visible:ring-destructive/40',
  'strip-pill':
    'border border-transparent bg-transparent text-tab-inactive-foreground hover:bg-pill-hover-bg hover:text-tab-active-foreground aria-pressed:bg-pill-active-bg aria-pressed:text-tab-active-foreground aria-pressed:font-semibold focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
  'strip-icon':
    'text-tab-inactive-foreground hover:bg-pill-hover-bg hover:text-tab-active-foreground aria-pressed:bg-pill-active-bg aria-pressed:text-tab-active-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
  link: 'text-primary underline-offset-4 hover:underline'
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
  default: 'h-9 px-3.5 py-2 text-sm',
  sm: 'h-8 gap-1.5 rounded-md px-3 text-[13px]',
  toolbar: 'h-7 gap-1.5 rounded-md px-2.5 text-xs',
  xs: "h-6 gap-1 rounded-md px-2 text-xs [&_svg:not([class*='size-'])]:size-3.5",
  pill: "h-7 gap-1.5 rounded-full px-3 text-xs [&_svg:not([class*='size-'])]:size-3.5",
  'strip-pill':
    "h-pill gap-1.5 rounded-md px-2.5 text-xs font-medium [&_svg:not([class*='size-'])]:size-3.5",
  'strip-icon': "h-pill w-pill rounded-md p-0 [&_svg:not([class*='size-'])]:size-3.5",
  icon: 'size-9 p-0',
  'icon-sm': 'size-8 p-0',
  'icon-toolbar': "size-7 rounded-md p-0 [&_svg:not([class*='size-'])]:size-3.5",
  'icon-xs': "size-6 rounded-md p-0 [&_svg:not([class*='size-'])]:size-3.5",
  'icon-round': 'size-8 rounded-full p-0',
  chip: "h-5 gap-1 rounded px-1.5 text-3xs leading-none [&_svg:not([class*='size-'])]:size-3"
}

export function buttonVariants({
  variant = 'default',
  size = 'default',
  className
}: {
  variant?: ButtonVariant
  size?: ButtonSize
  className?: string
} = {}): string {
  return cn(BASE_CLASSES, VARIANT_CLASSES[variant], SIZE_CLASSES[size], className)
}

export type UiButtonProps = React.ComponentProps<'button'> & {
  variant?: ButtonVariant
  size?: ButtonSize
  asChild?: boolean
}

export const UiButton = React.forwardRef<HTMLButtonElement, UiButtonProps>(function UiButton(
  { className, variant = 'default', size = 'default', asChild = false, type = 'button', ...props },
  ref
) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      ref={ref}
      type={asChild ? undefined : type}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={buttonVariants({ variant, size, className })}
      {...props}
    />
  )
})
