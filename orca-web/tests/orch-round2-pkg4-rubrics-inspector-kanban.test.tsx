import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { OrchRubricTab } from '@/web/orch-ui/phase2/OrchRubricTab'
import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'
import { OrchAssignmentBoardTab } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { OrchAssignmentBoardRailButton, WorkspaceBoardRailButton } from '@/components/app-rail/WorkspaceBoardRailButton'
import { isWorkspaceBoardAvailable } from '#shared/settings/workspace-board-availability'
import WorkspaceKanbanDrawer from '@/components/sidebar/workspace-board/surface/WorkspaceKanbanDrawer'

const api = vi.hoisted(() => ({
  post: vi.fn(), command: vi.fn(), refresh: vi.fn(), open: vi.fn(), language: 'en',
  snapshot: {} as Record<string, unknown>
}))
vi.mock('@/web/orch-bridge/orch-hub-store', () => ({
  useOrchHubStore: () => ({
    activeProjectId: 'p', projects: [{ id: 'p', name: 'Hidden subtitle' }],
    stateSnapshotsByProject: { p: api.snapshot }
  }),
  refreshOrchProjectState: api.refresh
}))
vi.mock('@/web/orch-bridge/orch-url', () => ({
  orchFetchJson: api.post, sendOrchCommand: api.command, OrchHttpError: Error
}))
vi.mock('@/web/orch-ui/orch-tab-actions', () => ({ openOrchCenterViewTab: api.open }))
vi.mock('@/web/orch-bridge/orch-chat-runtime', () => ({
  useOrchOptimisticGateState: () => ({ closedGateIds: [], clearedDiscussionRevByAgent: {} }),
  isOrchDiscussionOptimisticallyCleared: () => false
}))
vi.mock('@/i18n/i18n', async importOriginal => ({
  ...await importOriginal<typeof import('@/i18n/i18n')>(), getUiLanguageTag: () => api.language
}))

function board(status = 'pending') {
  return { flow_revision: 'r', items: {
    a: { id: 'a', title: 'Draft', status, order: 1, assignees: ['worker-1'] },
    b: { id: 'b', title: 'Approved', status: 'done', order: 2, flow_after: ['a'] },
    c: { id: 'c', title: 'Publish', description: 'Full description', status: 'current', flow_after: ['b'], order: 3 }
  } }
}
beforeEach(() => {
  vi.stubGlobal('__ORCH_WEB_SHELL__', true)
  api.language = 'en'
  api.snapshot = { work_board: board(), settings: { night: false } }
  api.command.mockResolvedValue({})
  api.refresh.mockResolvedValue(api.snapshot)
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

it('escapes the clipping container without replacing the editor and exits both ways', () => {
  const { container } = render(<TooltipProvider><OrchRubricTab /></TooltipProvider>)
  click('Toggle outline')
  click('Add criterion')
  const tab = screen.getByTestId('orch-rubric-tab')
  const editor = tab.querySelector('textarea')
  expect(editor).toBeTruthy()
  click('Fullscreen')
  expect(container.contains(tab)).toBe(false)
  expect(tab.parentElement?.parentElement).toBe(document.body)
  expect(tab.classList.contains('z-50')).toBe(true)
  click('Exit fullscreen')
  expect(container.contains(tab)).toBe(true)
  click('Fullscreen')
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(container.contains(tab)).toBe(true)
  expect(tab.querySelector('textarea')).toBe(editor)
})

it('shows both job sources, cancels only active jobs and configures the run', async () => {
  api.snapshot.jobs = { j1: { label: 'Build', command: 'make', started: 100 },
    j2: { label: 'Test', command: 'check', state: 'ended', started: 100, ended: 110 } }
  api.snapshot.open_jobs = { j1: { state: 'running' }, j3: { label: 'Other', state: 'lost' } }
  render(<OrchInspectorPanel />)
  expect(screen.queryByText('Hidden subtitle')).toBeNull()
  for (const text of ['Build', 'make', 'running', 'Test', '10s', 'Other']) screen.getByText(text)
  click('Cancel Job')
  await waitFor(() => expect(api.refresh).toHaveBeenCalledWith('p'))
  expect(api.command).toHaveBeenCalledWith('StopJobCommand', { job_id: 'j1' }, 'p')
  fireEvent.click(screen.getByRole('switch', { name: 'Night Mode' }))
  await waitFor(() => expect(api.command).toHaveBeenCalledWith('ConfigureRun', { night: true }, 'p'))
  click('Hide Done')
  expect(screen.queryByText('Approved')).toBeNull()
  click('Show Done')
  screen.getByText('Approved')
})

it('preserves visible dependencies, shows full details and edits from the modal', () => {
  const { container } = render(<OrchAssignmentBoardTab />)
  const toggle = vi.fn()
  window.addEventListener('orca:toggle-workspace-board', toggle, { once: true })
  click('Kanban')
  expect(toggle).toHaveBeenCalledOnce()
  expect(screen.queryByText('Edit')).toBeNull()
  expect(screen.getByRole('group', { name: 'a · Draft' }).querySelector('p')).toBeNull()
  click('Hide Done')
  expect(screen.queryByText('Approved')).toBeNull()
  expect(container.querySelector('[data-edge="a→c"]')).toBeTruthy()
  fireEvent.click(within(screen.getByRole('group', { name: 'c · Publish' })).getByText('Details'))
  const dialog = within(screen.getByRole('dialog'))
  dialog.getByText('Full description')
  dialog.getByText(/Dependencies.*Approved/)
  dialog.getByText('Rubric')
  fireEvent.click(dialog.getByText('Edit'))
  screen.getByDisplayValue('Publish')
})

it('uses selected Chinese copy including status, actions and form labels', () => {
  api.language = 'zh-CN'
  render(<OrchAssignmentBoardTab />)
  for (const label of ['任务板', '已完成', '进行中', '隐藏已完成']) screen.getByText(label)
  click('新建任务')
  screen.getByText('保存任务')
  expect(screen.queryByText('Notify Manager')).toBeNull()
})

it('keeps both rail destinations distinct and toggles the sidebar drawer', () => {
  const toggle = vi.fn()
  window.addEventListener('orca:toggle-workspace-board', toggle, { once: true })
  expect(isWorkspaceBoardAvailable({ workspaceBoardAvailable: false })).toBe(true)
  render(<TooltipProvider><WorkspaceBoardRailButton tabStop /><OrchAssignmentBoardRailButton tabStop={false} /></TooltipProvider>)
  click('Kanban')
  expect(toggle).toHaveBeenCalledOnce()
  expect(api.open).not.toHaveBeenCalled()
  click('Assignment Board')
  expect(api.open).toHaveBeenCalledWith('board')
  expect(document.querySelector('[data-app-rail-item="orchAssignmentBoard"]')).toBeTruthy()
})

it('uses native drawer lanes with live updates, status posts, done filter and rubric navigation', async () => {
  const close = vi.fn()
  const drawer = () => <TooltipProvider><WorkspaceKanbanDrawer open dragPreview={false}
    statusBarVisible={false} preserveOpenForMenu={false} onOpenChange={close} onMenuOpenChange={vi.fn()} /></TooltipProvider>
  const view = render(drawer())
  await screen.findByText('Not Started', {}, { timeout: 15000 })
  const lane = (name: string) => screen.getByRole('region', { name })
  expect(lane('Done').parentElement?.className).toContain('flex-1')
  expect(lane('Done').parentElement?.className).toContain('min-w-[14.5rem]')
  within(lane('Not Started')).getByText('Draft')
  within(lane('Done')).getByText('Approved')
  click('a → In Progress')
  await waitFor(() => expect(api.refresh).toHaveBeenCalledWith('p'))
  expect(api.post).toHaveBeenCalledWith('assignments', { method: 'POST', project: 'p',
    body: { action: 'upsert', id: 'a', status: 'current', flow_revision: 'r' } })
  api.snapshot.work_board = board('current')
  view.rerender(drawer())
  const card = within(lane('In Progress')).getByText('Draft').closest('[draggable]')!
  fireEvent.dragStart(card, { dataTransfer: { setData: vi.fn() } })
  fireEvent.dragOver(lane('Done'))
  fireEvent.drop(lane('Done'))
  await waitFor(() => expect(api.post).toHaveBeenLastCalledWith('assignments',
    expect.objectContaining({ body: expect.objectContaining({ id: 'a', status: 'done' }) })))
  click('Hide Done')
  expect(screen.queryByText('Approved')).toBeNull()
  click('Show Done')
  fireEvent.click(screen.getByText('Approved'))
  expect(close).toHaveBeenCalledWith(false)
  expect(api.open).toHaveBeenCalledWith('rubrics', { targetId: 'b' })
  click('Assignment Board')
  expect(api.open).toHaveBeenCalledWith('board')
  api.post.mockRejectedValueOnce(new Error('Stale revision'))
  click('b → Not Started')
  await screen.findByText('Stale revision')
  expect(api.post).toHaveBeenLastCalledWith('assignments', expect.objectContaining({
    body: expect.objectContaining({ id: 'b', status: 'pending' })
  }))
}, 20000)
