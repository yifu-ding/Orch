import type { LucideIcon } from 'lucide-react'
import { UiButton, type ButtonSize, type ButtonVariant } from './components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from './components/ui/tooltip'

type Props = {
  label: string
  onClick(): void
  active?: boolean
  disabled?: boolean
  variant?: ButtonVariant
  size?: ButtonSize
  className?: string
} & ({ word: string; icon?: never } | { word?: never; icon: LucideIcon })

export function Button({
  label,
  word,
  icon: Icon,
  onClick,
  active,
  disabled,
  variant,
  size,
  className
}: Props) {
  if (!Icon && !/^[a-z]+$/i.test(word ?? '')) throw Error('Use one word or icon')
  const resolvedVariant = variant ?? (active ? 'strip-pill' : Icon ? 'ghost-muted' : 'outline')
  const resolvedSize = size ?? (Icon ? 'icon-toolbar' : 'toolbar')
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UiButton
          variant={resolvedVariant}
          size={resolvedSize}
          disabled={disabled}
          aria-label={label}
          aria-pressed={active}
          className={className}
          onClick={onClick}
        >
          {Icon ? <Icon className="size-3.5" aria-hidden="true" /> : word}
        </UiButton>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={5}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
