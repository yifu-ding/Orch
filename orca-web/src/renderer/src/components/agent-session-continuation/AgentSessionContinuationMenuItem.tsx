import { MessageSquarePlus } from 'lucide-react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'

type AgentSessionContinuationMenuItemProps = {
  disabled?: boolean
  onSelect: () => void
}

function isOrchWebShellActive(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__)
  )
}

export function AgentSessionContinuationMenuItem({
  onSelect,
  disabled = false
}: AgentSessionContinuationMenuItemProps): React.JSX.Element | null {
  const t = useTranslate()
  if (isOrchWebShellActive()) {
    return null
  }
  return (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect}>
      <MessageSquarePlus />
      {t('components.agentSessionContinuation.handOffToAnotherAgent', 'Hand Off to Agent')}
    </DropdownMenuItem>
  )
}
