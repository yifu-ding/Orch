// Ported and adapted from stablyai/orca src/renderer/src/components/settings/section-layout/SettingsGroup.tsx (MIT).
import * as React from 'react'
import { cn } from '../../lib/cn'

export function SettingsGroup({
  title,
  description,
  action,
  children,
  className
}: {
  title?: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <section data-settings-group="" className={cn('space-y-2.5', className)}>
      {title ? (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <h3 data-settings-group-heading="" className="text-[15px] font-semibold text-foreground">
              {title}
            </h3>
            {description ? (
              <p data-settings-group-description="" className="text-xs text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          {action ? <div className="shrink-0">{action}</div> : null}
        </div>
      ) : null}
      <div
        data-settings-group-card=""
        className="overflow-hidden rounded-xl border border-border bg-card px-5 shadow-xs"
      >
        <div data-settings-group-body="" className="divide-y divide-border">
          {children}
        </div>
      </div>
    </section>
  )
}

export function SettingsRow({
  label,
  description,
  control,
  htmlFor,
  className
}: {
  label: React.ReactNode
  description?: React.ReactNode
  control: React.ReactNode
  htmlFor?: string
  className?: string
}) {
  return (
    <div
      data-settings-row=""
      className={cn('flex items-center justify-between gap-4 py-2.5 min-h-[46px]', className)}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block cursor-pointer text-sm font-medium text-foreground">
            {label}
          </label>
        ) : (
          <div className="text-sm font-medium text-foreground">{label}</div>
        )}
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  )
}
