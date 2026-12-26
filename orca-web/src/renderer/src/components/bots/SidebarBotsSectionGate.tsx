import React from 'react'
import type { SidebarBotsSectionProps } from './SidebarBotsSection'

export function SidebarBotsSectionGate(
  _props: SidebarBotsSectionProps & { sidebarOpen?: boolean }
): React.JSX.Element | null {
  // Excluded in Orch v2 Phase 1 (§2.C: hide Bots UI entry points cleanly).
  return null
}
