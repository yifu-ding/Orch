import { useStatusBarController } from './composition/use-status-bar-controller'
import { StatusBarUsageArea } from './StatusBarUsageArea'

/** Compatibility entry point for callers outside StatusBarSurface. */
export function OrchSubscriptionUsage(_props: { backend?: string }) {
  const controller = useStatusBarController(false)
  return controller ? <StatusBarUsageArea controller={controller} /> : null
}
