import * as Tooltip from '@radix-ui/react-tooltip'
import type { LucideIcon } from 'lucide-react'

type Props = { label: string; onClick(): void; active?: boolean; disabled?: boolean } &
  ({ word: string; icon?: never } | { word?: never; icon: LucideIcon })

export function Button({ label, word, icon: Icon, onClick, active, disabled }: Props) {
  if (!Icon && !/^[a-z]+$/i.test(word ?? '')) throw Error('Use one word or icon')
  return <Tooltip.Root>
    <Tooltip.Trigger asChild>
      <button type="button" disabled={disabled} title={label} aria-label={label} aria-pressed={active} onClick={onClick}>
        {Icon ? <Icon size={18} aria-hidden /> : word}
      </button>
    </Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content sideOffset={6} className="tooltip">{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>
}
