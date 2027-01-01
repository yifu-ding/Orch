import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'
import { OrchTeamStatusModal } from '@/web/orch-ui/OrchTeamStatusModal'

const mockStore = {
  projects: [
    {
      id: 'rl-quant',
      name: 'rl-quant',
      cwd: '/tmp/rl-quant',
      runId: 'run-1',
      roster: [
        {
          id: 'worker',
          role: 'worker',
          display: 'worker',
          alias: 'worker-1',
          status: 'writing',
          backend: 'agy',
          model: 'gemini-helium-agy'
        },
        {
          id: 'worker-5',
          role: 'worker',
          display: 'worker-5',
          alias: 'worker-3',
          status: 'writing',
          backend: 'agy',
          model: 'claude-sonnet-5-5-agy'
        }
      ]
    }
  ],
  activeProjectId: 'rl-quant',
  connectionStatus: 'connected',
  stateSnapshotsByProject: {
    'rl-quant': {
      agents: {
        worker: { id: 'worker', role: 'worker', display: 'worker', alias: 'worker-1', status: 'writing' },
        'worker-5': { id: 'worker-5', role: 'worker', display: 'worker-5', alias: 'worker-3', status: 'writing' }
      },
      jobs: {
        'worker/remote-abc': {
          id: 'worker/remote-abc',
          agent: 'worker',
          label: 'GPU training job',
          state: 'running',
          started: Date.now() / 1000 - 30
        },
        'worker-5/task-553': {
          id: 'worker-5/task-553',
          agent: 'worker-5',
          label: 'HPCMaster check',
          state: 'running',
          started: Date.now() / 1000 - 15
        }
      },
      assignments: {
        a35: {
          id: 'a35',
          title: 'Track B DAPO',
          status: 'in_progress',
          assignees: ['worker']
        }
      }
    }
  }
}

vi.mock('@/web/orch-bridge/orch-hub-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/web/orch-bridge/orch-hub-store')>()
  return {
    ...actual,
    useOrchHubStore: () => mockStore,
    refreshOrchProjectState: vi.fn(async () => {})
  }
})

describe('Active Jobs and Assignments alias display', () => {
  it('shows agent alias instead of backend id in right sidebar Active Jobs', () => {
    render(
      <TooltipProvider>
        <OrchInspectorPanel projectId="rl-quant" onOpenAgentChat={vi.fn()} />
      </TooltipProvider>
    )

    const jobCard1 = screen.getByTestId('orch-inspector-job-worker/remote-abc')
    expect(within(jobCard1).getByText('worker-1')).toBeTruthy()
    expect(within(jobCard1).queryByText(/^worker$/)).toBeNull()

    const jobCard2 = screen.getByTestId('orch-inspector-job-worker-5/task-553')
    expect(within(jobCard2).getByText('worker-3')).toBeTruthy()
    expect(within(jobCard2).queryByText(/^worker-5$/)).toBeNull()
  })

  it('shows agent alias instead of backend id in Team Status Active Jobs', () => {
    render(
      <TooltipProvider>
        <OrchTeamStatusModal open projectId="rl-quant" onClose={vi.fn()} />
      </TooltipProvider>
    )

    const section = screen.getByTestId('orch-team-status-active-jobs')
    expect(within(section).getByText('worker-1')).toBeTruthy()
    expect(within(section).getByText('worker-3')).toBeTruthy()
    expect(within(section).queryByText(/^worker$/)).toBeNull()
    expect(within(section).queryByText(/^worker-5$/)).toBeNull()
  })
})
