// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import {afterEach,beforeEach,expect,test,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {Provider} from '@radix-ui/react-tooltip'
import {UI,type Actions,type MirrorGroup,type Snapshot} from '../src/api'
import {Workspace} from '../src/App'
import {Board} from '../src/Board'

const snap:Snapshot={run:{id:'test'},agents:{
  w1:{id:'w1',role:'worker'},w2:{id:'w2',role:'worker'},
  w3:{id:'w3',role:'worker',status:'closed'},w4:{id:'w4',role:'worker',lifecycle:'deleted'},
  manager:{id:'manager',role:'manager'}},
  work_board:{flow_revision:'1',items:{a:{id:'a',title:'Draft',order:0,assignees:['w2']}}}}
const command=vi.fn(async()=>({ok:true}))
const ui:Actions={command,refresh:vi.fn(),notice:vi.fn(),file:vi.fn(),rubric:vi.fn(),talk:vi.fn(),board:vi.fn(),model:vi.fn()}
const click=(name:string)=>fireEvent.click(screen.getByRole('button',{name}))
const change=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}})
function board(state=snap){
  return <Provider><UI.Provider value={ui}><Board snap={state}/></UI.Provider></Provider>
}
function round(status:MirrorGroup['status'],deleted=false):Snapshot{
  const selected=status==='selected'
  const candidate={worker_id:'w1',critic_id:'c1',model:'model-a',effort:'high',branch:'orch/mirror/m1/w1',
    worktree:'/repo/run/w1',worktree_rel:'run/w1',base_commit:'abc',head_commit:'def',
    changed_files:['dir/file name.md'],diff_stat:'1 file changed',worker_output:'First draft',critic_output:'Good',
    started_at:1,completed_at:2,deleted_at:0}
  const g:MirrorGroup={id:'m1',base_worker:'w1',assignment_id:'a',task_ref:'a',worker_ids:['w1','w2'],
    critic_ids:['c1','c2'],review_enabled:true,status,rounds_remaining:status==='armed'?1:0,
    instruction:'Draft',critic_instructions:'Review',winner_id:selected?'w2':'',selection_reason:selected?'Clearer prose':'',
    selected_by:'manager',created_at:1,started_at:1,completed_at:2,selected_at:3,
    candidates:{w1:{...candidate,status:deleted?'deleted':selected?'retired':'completed'},
      w2:{...candidate,worker_id:'w2',critic_id:'c2',model:'model-b',branch:'orch/mirror/m1/w2',worktree_rel:'run/w2',
        worker_output:'Second draft',critic_output:'Excellent',status:selected?'selected':'completed'}}}
  return {...snap,mirror_groups:{m1:g}}
}
beforeEach(()=>{
  vi.clearAllMocks()
  vi.stubGlobal('WebSocket',class {close(){} send(){} })
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>Response.json(path==='/api/models'?{models:[
    {id:'offline',available:false},{id:'a1',effort:'low',efforts:['low','high']},{id:'b1',efforts:['medium']}
  ]}:{files:[]})))
})
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals()})

test('assignment starts one explicit round with 2–4 available model choices',async()=>{
  render(board())
  click('Mirror assignment a')
  await screen.findByLabelText('Model 1')
  expect(fetch).toHaveBeenCalledWith('/api/models',expect.objectContaining({method:'GET'}))
  expect((screen.getByLabelText('Base Worker') as HTMLSelectElement).value).toBe('w2')
  expect(screen.queryByRole('option',{name:/offline|w3|w4|manager/})).toBeNull()
  click('Remove candidate 1')
  click('Add candidate');click('Add candidate');click('Add candidate')
  expect(screen.getAllByLabelText(/^Model /)).toHaveLength(4)
  click('Remove candidate 4');click('Remove candidate 3')
  change('Base Worker','w1')
  change('Effort 1','high')
  fireEvent.click(screen.getByLabelText('Paired Critic review'))
  expect(command).not.toHaveBeenCalled()
  click('Activate Mirror')
  await waitFor(()=>expect(ui.board).toHaveBeenCalled())
  expect(command.mock.calls).toEqual([['MirrorActivate',{base_worker:'w1',assignment_id:'a',review_enabled:true,
    candidates:[{model:'a1',effort:'high'},{model:'b1'}]}]])
})

test('only open Workers offer setup and activation errors keep choices for retry',async()=>{
  render(<Provider><Workspace snapshot={snap}/></Provider>)
  expect(screen.queryByLabelText('Mirror w3')).toBeNull()
  click('Mirror w2')
  await screen.findByLabelText('Model 1')
  change('Model 1','b1');change('Effort 1','medium')
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ok:false,error:'Worker busy'},{status:409}))
  click('Activate Mirror')
  await screen.findByText('Worker busy')
  const call=vi.mocked(fetch).mock.calls.find(([url])=>url==='/api/command')!
  expect(JSON.parse(call[1]!.body as string)).toEqual({type:'MirrorActivate',id:expect.any(String),base_worker:'w2',
    review_enabled:false,candidates:[{model:'b1',effort:'medium'},{model:'b1'}]})
})

test('shared active group opens comparison and blocks reactivation',async()=>{
  const state=round('running')
  state.agents={...state.agents,c2:{id:'c2',role:'critic'},c1:{id:'c1',role:'critic'}}
  render(<Provider><Workspace snapshot={state}/></Provider>)
  expect(screen.getByText('w1').closest('.pair')?.textContent).toContain('c1')
  expect(screen.getByText('Mirror · m1').closest('.mirror-frame')?.querySelectorAll('.pair')).toHaveLength(2)
  expect(screen.queryByLabelText('Mirror w1')).toBeNull()
  click('Compare m1')
  await screen.findByText('First draft')
})

test('armed cancellation only, preview isolated files and jump to Talk without dispatch',()=>{
  const view=render(board(round('armed')))
  click('Cancel m1')
  expect(command).toHaveBeenCalledWith('MirrorCancel',{mirror_id:'m1'})
  for(const status of ['running','awaiting_selection','cancelled'] as const){
    view.rerender(board(round(status)))
    expect(screen.queryByLabelText('Cancel m1')).toBeNull()
    expect(screen.getByText(status)).toBeTruthy()
    expect(screen.queryByText('Delete')).toBeNull()
  }
  view.rerender(board(round('awaiting_selection')))
  click('Preview dir/file name.md in w2');click('Open Talk for w1')
  expect(ui.file).toHaveBeenCalledWith('run/w2/dir/file name.md')
  expect(ui.talk).toHaveBeenCalledWith('w1')
  expect(command).toHaveBeenCalledTimes(1)
})

test('only confirmed retired losers can be deleted and audit survives removal',async()=>{
  const view=render(board(round('selected')))
  const confirm=vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
  vi.stubGlobal('confirm',confirm)
  expect(screen.getAllByText('Delete')).toHaveLength(1)
  click('Delete retired candidate w1')
  expect(command).not.toHaveBeenCalled()
  click('Delete retired candidate w1')
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('orch/mirror/m1/w1'))
  expect(command).toHaveBeenCalledWith('MirrorDeleteCandidate',{mirror_id:'m1',worker_id:'w1'})
  view.rerender(board(round('selected',true)))
  expect(screen.queryByText('Delete')).toBeNull()
  expect(screen.queryByLabelText('Preview dir/file name.md in w1')).toBeNull()
  for(const text of ['Winner · w2','Clearer prose','First draft','Good','Excellent','model-a · high','orch/mirror/m1/w1'])
    expect(screen.getByText(text)).toBeTruthy()
  click('Configure another Mirror after m1')
  await screen.findByLabelText('Model 1')
  expect((screen.getByLabelText('Base Worker') as HTMLSelectElement).value).toBe('w2')
  expect(command).toHaveBeenCalledTimes(1)
})

test('cancelling an armed Mirror allows base_worker to re-arm immediately while extra candidate stays retired',async()=>{
  const cancelled=round('cancelled')
  cancelled.mirror_groups!.m1.candidates.w1.status='cancelled'
  cancelled.mirror_groups!.m1.candidates.w2.status='retired'
  cancelled.agents={...cancelled.agents,w2:{id:'w2',role:'worker',lifecycle:'closed',status:'closed'}}
  render(<Provider><Workspace snapshot={cancelled}/></Provider>)
  expect(screen.getByLabelText('Mirror w1')).toBeTruthy()
  expect(screen.queryByLabelText('Mirror w2')).toBeNull()
  click('Mirror w1')
  await screen.findByLabelText('Model 1')
  expect((screen.getByLabelText('Base Worker') as HTMLSelectElement).value).toBe('w1')
})
