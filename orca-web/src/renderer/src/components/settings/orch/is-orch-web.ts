export function isOrchWeb(): boolean {
  return typeof window !== 'undefined' && !!(window as Window & { __ORCH_WEB_SHELL__?: boolean }).__ORCH_WEB_SHELL__
}

export const unsupportedOrchSections = new Set([
  'mcp-servers', 'agent-session-search', 'session-history', 'experimental', 'stats', 'usage'
])
