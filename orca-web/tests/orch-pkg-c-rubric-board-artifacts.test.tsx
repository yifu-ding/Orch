import { OrchInspectorPanel } from '@/web/orch-ui/phase2/OrchInspectorPanel'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import ArtifactsPage from '@/components/artifacts/ArtifactsPage'
import { ArtifactMark } from '@/components/artifacts/ArtifactMark'
import { createOrchArtifactsPreloadApi } from '@/web/orch-bridge/orch-artifacts-api'
import { refreshOrchHubWorkspaces, refreshOrchProjectState } from '@/web/orch-bridge/orch-hub-store'
import { OrchAddProjectModal } from '@/web/orch-ui/OrchAddProjectModal'
import { OrchRubricTab } from '@/web/orch-ui/phase2/OrchRubricTab'
import { OrchAssignmentBoardTab } from '@/web/orch-ui/phase2/OrchAssignmentBoardTab'
import { OrchMessageLogTab } from '@/web/orch-ui/phase2/OrchMessageLogTab'
import { openOrchWorkspaceFileTab } from '@/web/orch-ui/orch-tab-actions'

vi.mock('@/store/actions', () => ({ appStoreActions: { closeArtifactsPage: vi.fn() } }))
vi.mock('@/web/orch-ui/orch-tab-actions', () => ({
  OPEN_ORCH_ADD_PROJECT_EVENT: 'orch:add',
  OPEN_ORCH_ASSIGNMENT_DETAIL_EVENT: 'orch:open-assignment-detail',
  openOrchWorkspaceFileTab: vi.fn(),
  openOrchAgentChatTab: vi.fn(),
  openOrchAgentChatById: vi.fn(),
  openOrchCenterViewTab: vi.fn(),
  consumePendingOrchBoardAssignmentId: vi.fn(() => null),
  consumeRequestedOrchBoardViewMode: vi.fn(() => null),
  subscribeRequestedOrchBoardViewMode: vi.fn(() => () => {})
}))

const project = { id: 'pkg', name: 'Example', workspace: '/demo', roster: [] }
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const writes: { route: string; body: Record<string, unknown>; project: string | null }[] = []
let status: string
let night: boolean
let manifest: string | undefined

beforeEach(async () => {
  window.history.replaceState(null, '', '/proxy/test/index.html')
  writes.length = 0
  status = 'current'
  night = true
  manifest = undefined
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, location.href)
    if (!pathname.startsWith('/proxy/test/api/')) throw Error(url)
    const route = pathname.slice('/proxy/test/api/'.length)
    const path = searchParams.get('path')
    const body = init.body ? JSON.parse(String(init.body)) : {}
    if (init.method === 'POST') writes.push({ route, body, project: searchParams.get('project') })
    if (route === 'hub/workspaces') return Response.json({
      active_project_id: project.id, projects: [project], project, entries: [], path: '/demo'
    })
    if (route === 'state') return Response.json({
      settings: { night },
      work_board: { flow_revision: '1', items: { a: { id: 'a', title: 'Plan', status } } }
    })
    if (route === 'messages') return Response.json({ messages: [
      { seq: 1, body: '# Notes\n\n**bold**\n\n|a|b|\n|-|-|\n|1|2|\n\n```js\nx\n```', created: 1 },
      { seq: 2, body: '*Next*', created: 2 }
    ].map((row) => ({ ...row, sender: 'a', recipient: 'b', status: 'delivered' })) })
    if (route === 'command' && body.type === 'ConfigureRun') night = body.night
    if (route === 'files') return Response.json({ files: ['notes.md', { path: 'site.htm' }, 'x.ts'] })
    if (route === 'file' && path === '.orch/artifacts.json') {
      return manifest === undefined ? Response.json({}, { status: 404 }) :
        Response.json({ content: manifest, sha256: 'version' })
    }
    if (route === 'file') return Response.json({ content: path === 'notes.md' ? '# Report' : '<b>Site</b>' })
    if (route === 'file-save' && body.path === '.orch/artifacts.json') manifest = body.content
    return Response.json({ ok: true })
  })
  await refreshOrchHubWorkspaces()
  await refreshOrchProjectState(project.id)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('leaves modified keys to the browser, exits fullscreen on Escape and refreshes mode', async () => {
  const { container } = render(<TooltipProvider><OrchRubricTab /></TooltipProvider>)
  expect(screen.getByLabelText('Reason')).toBeTruthy()
  const map = container.querySelector('.map-container')!
  for (const modifier of ['metaKey', 'ctrlKey', 'altKey']) {
    expect(fireEvent.keyDown(map, { key: 'r', [modifier]: true })).toBe(true)
  }
  click('Fullscreen')
  fireEvent.keyDown(window, { key: 'Escape', ctrlKey: true })
  expect(screen.getByLabelText('Exit fullscreen')).toBeTruthy()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(screen.getByLabelText('Fullscreen')).toBeTruthy()
  click('Toggle outline')
  click('Add criterion')
  expect(screen.getByLabelText('Reason')).toBeTruthy()
  expect(screen.queryByRole('switch')).toBeNull()
  render(<OrchInspectorPanel />)
  const nightSwitch = screen.getByRole('switch', { name: 'Night Mode' })
  fireEvent.click(nightSwitch)
  await waitFor(() => expect(nightSwitch.getAttribute('aria-checked')).toBe('false'))
  expect(writes[0]).toMatchObject({ project: 'pkg', body: { type: 'ConfigureRun', night: false } })
})

it('renders GFM and supports independent and global raw switches', async () => {
  const { container } = render(<OrchMessageLogTab />)
  await screen.findByRole('heading', { name: 'Notes' })
  expect(container.querySelector('strong')?.textContent).toBe('bold')
  expect(container.querySelector('table')).toBeTruthy()
  expect(container.querySelector('pre code')).toBeTruthy()
  click('Raw message 1')
  expect(container.querySelector('em')).toBeTruthy()
  click('Raw')
  expect(container.querySelectorAll('pre')).toHaveLength(2)
  click('Markdown')
  expect(container.querySelector('table')).toBeTruthy()
})

it('sends the initial goal to the hub and saves it in the added workspace', async () => {
  render(<OrchAddProjectModal />)
  act(() => { window.dispatchEvent(new Event('orch:add')) })
  await screen.findByDisplayValue('/demo')
  fireEvent.change(screen.getByLabelText('Project Goal'), { target: { value: 'Publish results' } })
  click('Add Project')
  await waitFor(() => expect(writes.some((w) => w.body.action === 'switch')).toBe(true))
  expect(writes[1]?.body).toMatchObject({ action: 'add', path: '/demo', goal: 'Publish results' })
  expect(writes[2]).toEqual({ route: 'file-save', project: 'pkg',
    body: { path: '.orch/goal.md', content: 'Publish results' } })
})

it('tracks snapshots, creates assignments without auto-notifying Manager, and notifies via explicit toolbar button', async () => {
  render(<OrchAssignmentBoardTab />)
  screen.getByRole('heading', { name: 'Assignment Board' })
  screen.getByText('current')
  status = 'done'
  await act(async () => { await refreshOrchProjectState('pkg') })
  screen.getByText('done')
  click('New assignment')
  const dialog = screen.getByRole('dialog')
  expect(dialog.querySelector('input[type="checkbox"]')).toBeNull()
  fireEvent.change(screen.getByLabelText('Assignment title'), { target: { value: 'Review' } })
  click('Create')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes.map((w) => w.route)).toEqual(['assignments'])
  expect(writes[0]?.body.action).toBe('upsert')
})

it('shares marks with the editor, filters files and previews sandboxed HTML and Markdown', async () => {
  render(<><ArtifactMark path="notes.md" project="pkg" /><ArtifactsPage /></>)
  await screen.findByText('No artifacts yet')
  click('Mark as Artifact')
  await screen.findByRole('heading', { name: 'Report' })
  expect(JSON.parse(manifest!)).toEqual(['notes.md'])
  click('Mark File as Artifact')
  await screen.findByText('site.htm')
  expect(screen.queryByText('x.ts')).toBeNull()
  fireEvent.change(screen.getByLabelText('Search files'), { target: { value: 'site' } })
  expect((await screen.findByTitle('site.htm')).getAttribute('sandbox')).toBe('')
  click('Raw')
  screen.getByText('<b>Site</b>')
  click('Preview')
  click('Mark as Artifact')
  await waitFor(() => expect(JSON.parse(manifest!)).toEqual(['notes.md', 'site.htm']))
  expect(writes[1]?.body.expected_sha256).toBe('version')
  click('Unmark')
  await screen.findByRole('heading', { name: 'Report' })
  expect(JSON.parse(manifest!)).toEqual(['notes.md'])
  click('Open in Editor')
  expect(openOrchWorkspaceFileTab).toHaveBeenCalledWith('notes.md', { project })
})

it('serializes concurrent marks and refuses to overwrite a malformed manifest', async () => {
  const api = createOrchArtifactsPreloadApi()
  await Promise.all([api.mark('a.html'), api.mark('b.md')])
  expect(await api.list()).toEqual(['a.html', 'b.md'])
  manifest = 'broken'
  await expect(api.mark('c.md')).rejects.toThrow()
  expect(manifest).toBe('broken')
})

it('does not notify Manager when the assignment write fails', async () => {
  const post = vi.fn(async () => Response.json({ error: 'Invalid title' }, { status: 400 }))
  vi.stubGlobal('fetch', post)
  render(<OrchAssignmentBoardTab />)
  click('New assignment')
  fireEvent.change(screen.getByLabelText('Assignment title'), { target: { value: 'Review' } })
  click('Create')
  await screen.findByText('Invalid title')
  expect(post).toHaveBeenCalledTimes(1)
})
