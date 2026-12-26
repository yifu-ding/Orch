import { useEffect, useState } from 'react'
import { Gauge, RefreshCw } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { readOrchUsage, subscribeOrchUsage, type OrchUsageState } from '@/web/orch-bridge/orch-rate-limits-api'

export function OrchSubscriptionUsage({ backend }: { backend?: string }) {
  const [state, setState] = useState<OrchUsageState>()
  useEffect(() => subscribeOrchUsage(setState), [])
  const rows = state?.orchProviders ?? []
  const active = rows.find((row) => row.backend === backend && row.loggedIn) ??
    rows.find((row) => row.session || row.weekly || row.monthly) ?? rows.find((row) => row.loggedIn)
  const reading = active?.session ?? active?.weekly ?? active?.monthly
  return (
    <div className="flex min-w-16 flex-1">
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" aria-label="Provider & Subscription Usage"
            className="flex min-w-0 items-center gap-1.5 rounded px-1 text-[11px] hover:bg-accent">
            <Gauge className="size-3.5 shrink-0" />
            <span className="truncate">{active
              ? [active.label, active.planType, reading && `${reading.usedPercent}% used`].filter(Boolean).join(' · ')
              : 'CLI usage'}{state?.stale && ' · Offline'}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="max-h-[75dvh] w-80 overflow-y-auto p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <strong>Provider &amp; Subscription Usage</strong>
            <button aria-label="Refresh usage" className="rounded p-1 hover:bg-accent" onClick={() => void readOrchUsage()}>
              <RefreshCw className="size-3.5" />
            </button>
          </div>
          <p className="text-muted-foreground">{state?.stale ? 'Refresh failed. Showing last known data.' : 'Local CLI accounts and cached quotas'}</p>
          {!rows.length && <p className="mt-3">{state ? 'No CLI accounts detected' : 'Loading…'}</p>}
          {rows.map((row) => (
            <section key={row.backend} className="mt-3 space-y-1 border-t pt-2">
              <div className="flex justify-between gap-2 font-medium">
                <span>{row.label}</span>
                <span>{row.loggedIn ? row.planType || 'Signed in' : 'Signed out'}</span>
              </div>
              <p className="truncate text-muted-foreground">{[row.account, row.tier !== row.planType && row.tier].filter(Boolean).join(' · ')}</p>
              {[row.session, row.weekly, row.monthly].map((window, index) => window && (
                <div key={index}>
                  <div className="flex justify-between">
                    <span>{['Session', 'Weekly', 'Monthly'][index]}</span>
                    <span>{window.usedPercent}% used</span>
                  </div>
                  <progress className="h-1.5 w-full accent-primary" value={window.usedPercent} max={100} />
                  {window.resetsAt && <p>Resets {new Date(window.resetsAt).toLocaleString()}</p>}
                </div>
              ))}
              {row.loggedIn && !row.session && !row.weekly && !row.monthly &&
                <p className="text-muted-foreground">No cached quota</p>}
            </section>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  )
}
