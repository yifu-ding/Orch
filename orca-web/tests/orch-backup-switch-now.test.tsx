import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { OrchSwitchModelDialog } from '@/web/orch-ui/OrchAgentControls'
import type { OrchMember } from '@/web/orch-bridge/orch-types'

function makeMember(overrides: Partial<OrchMember> = {}): OrchMember {
  return {
    id: 'worker-1',
    display: 'worker-1',
    role: 'worker',
    status: 'idle',
    model: 'gpt-6.2-sol-openai',
    effort: 'high',
    backend: 'codex',
    backups: ['gemini-helium-agy', 'deepseek-v4.1-flash-ark-cp@medium'],
    ...overrides
  } as OrchMember
}

describe('OrchSwitchModelDialog backup one-click switch', () => {
  const originalFetch = globalThis.fetch
  const commands: Array<Record<string, unknown>> = []

  beforeEach(() => {
    commands.length = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify({
            models: [
              { id: 'gpt-6.2-sol-openai', label: 'gpt-6.2-sol', backend: 'codex', provider: 'openai', efforts: ['low', 'medium', 'high'] },
              { id: 'gemini-helium-agy', label: 'gemini-helium', backend: 'agy', provider: 'agy', efforts: ['low', 'medium', 'high'] },
              { id: 'deepseek-v4.1-flash-ark-cp', label: 'deepseek-v4.1-flash', backend: 'claude', provider: 'ark', efforts: ['low', 'medium', 'high'] }
            ],
            backup_preview: {}
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes('/api/command')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        commands.push(body)
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('switches immediately to the clicked backup and keeps the old primary as backup #1 when idle', async () => {
    const onClose = vi.fn()
    render(
      <TooltipProvider>
        <OrchSwitchModelDialog
          projectId="rl-quant"
          member={makeMember({ status: 'idle' })}
          onClose={onClose}
        />
      </TooltipProvider>
    )

    const switchBtn = await screen.findByTestId('orch-backup-switch-now-0')
    fireEvent.click(switchBtn)

    await waitFor(() => {
      expect(commands).toHaveLength(1)
    })
    expect(commands[0]).toMatchObject({
      type: 'SwitchModel',
      agent: 'worker-1',
      model: 'gemini-helium-agy',
      effort: '',
      backups: ['gpt-6.2-sol-openai@high', 'deepseek-v4.1-flash-ark-cp@medium']
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('queues SwitchModel without ForceSwitch when clicking the green check while the agent is busy', async () => {
    const onClose = vi.fn()
    render(
      <TooltipProvider>
        <OrchSwitchModelDialog
          projectId="rl-quant"
          member={makeMember({ status: 'writing' })}
          isWorking
          onClose={onClose}
        />
      </TooltipProvider>
    )

    const switchBtn = await screen.findByTestId('orch-backup-switch-now-1')
    fireEvent.click(switchBtn)

    await waitFor(() => {
      expect(commands).toHaveLength(1)
    })
    expect(commands[0]).toMatchObject({
      type: 'SwitchModel',
      agent: 'worker-1',
      model: 'deepseek-v4.1-flash-ark-cp',
      effort: 'medium',
      backups: ['gemini-helium-agy', 'gpt-6.2-sol-openai@high']
    })
    expect(commands.some((c) => c.type === 'ForceSwitch')).toBe(false)
    expect(onClose).toHaveBeenCalled()
  })

  it('auto-saves backup list edits immediately without clicking Save or closing the dialog', async () => {
    const onClose = vi.fn()
    render(
      <TooltipProvider>
        <OrchSwitchModelDialog
          projectId="rl-quant"
          member={makeMember({ status: 'writing' })}
          isWorking
          onClose={onClose}
        />
      </TooltipProvider>
    )

    const removeBtn = await screen.findByRole('button', { name: /Remove gemini-helium-agy/i })
    fireEvent.click(removeBtn)

    await waitFor(() => {
      expect(commands).toHaveLength(1)
    })
    expect(commands[0]).toMatchObject({
      type: 'SwitchModel',
      agent: 'worker-1',
      model: 'gpt-6.2-sol-openai',
      effort: 'high',
      backups: ['deepseek-v4.1-flash-ark-cp@medium']
    })
    await screen.findByTestId('orch-backup-auto-saved')
    expect(onClose).not.toHaveBeenCalled()
  })
})
