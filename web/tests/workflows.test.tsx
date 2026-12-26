// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import {afterEach,beforeEach,expect,test,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {Provider} from '@radix-ui/react-tooltip'
import {UI,type Actions,type Snapshot} from '../src/api'
import {Workspace} from '../src/App'
import {empty} from '../src/structured-agent-session-reducer'
import {Conversation,Question,ManagerBar,Needs} from '../src/Conversation'
import {Message,ToolOutput,slotsOf,ToolRun} from '../src/Talk'
import {Board,moveStage,stages} from '../src/Board'
import {Models,backups} from '../src/Models'
import Rubrics,{Mind,tree,flatten} from '../src/Rubrics'
import Files from '../src/Files'
import {MarkdownReview} from '../src/Preview'
import {bounds,position} from '../src/review'

const a={id:'manager',role:'manager',choice:{backend:'qwen',model:'m1',effort:'low'},jobs:['j']}
const gate={id:'g',agent:'manager',kind:'question',text:'Proceed?',options:['Yes (Recommended)','No']}
const snap:Snapshot={run:{id:'demo'},agents:{manager:a,worker:{id:'worker',role:'worker'}},
  work_board:{flow_revision:'rev1',items:{a:{id:'a',title:'One',order:0},b:{id:'b',title:'Two',order:1}}}}
const command=vi.fn(async()=>({ok:true}))
const ui:Actions={command,refresh:vi.fn(),notice:vi.fn(),file:vi.fn(),rubric:vi.fn(),talk:vi.fn(),board:vi.fn(),model:vi.fn()}
function mount(content:React.ReactNode){
  return render(<Provider><UI.Provider value={ui}>{content}</UI.Provider></Provider>)
}
const http=vi.fn()
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status})
const click=(label:string)=>fireEvent.click(screen.getByRole('button',{name:label}))
const type=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}})
beforeEach(()=>{
  vi.clearAllMocks()
  http.mockReset().mockImplementation(async(path:string)=>json(path==='/api/state'?snap:{files:[]}))
  vi.stubGlobal('fetch',http)
})
afterEach(()=>{cleanup();vi.unstubAllGlobals()})

test('Talk keeps input reminders separate, quotes replies and hydrates tool output only on request',async()=>{
  const append=vi.fn()
  mount(<><Message item={{seq:1,type:'input',text:'hello<system-reminder>context</system-reminder>'}} append={append}/>
    <Message item={{seq:2,type:'text',text:'result'}} append={append}/>
    <ToolOutput item={{seq:3,type:'tool_end',output_head:'head',blob_sha256:'hash'}}/></>)
  expect(screen.getByText('context').closest('details')?.open).toBe(false)
  click('Quote');expect(append).toHaveBeenCalledWith('Quote #2\n> result\n')
  expect(http).not.toHaveBeenCalled()
  http.mockResolvedValueOnce(new Response('full result'))
  fireEvent.click(screen.getByText(/tool_end/));click('Show full output')
  await screen.findByText('full result')
  expect(http).toHaveBeenCalledWith('/api/blob/hash')
})

test('live composer distinguishes cancel, job stop, steer and typed slash commands',async()=>{
  const release=vi.fn()
  mount(<Conversation snap={snap} agent={a} state={{...empty(),working:true}}
    session={{scroll:vi.fn(),trackSend:()=>release} as never} consumed={vi.fn()}/>)
  await waitFor(()=>expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false))
  click('Stop job j')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('StopJobCommand',{job_id:'j'}))
  click('Stop active turn')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('CancelTurn',{agent:'manager'}))
  type('Delivery target','steer');type('Message','change plan');click('Steer')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('Chat',expect.objectContaining({delivery:'steer',text:'change plan'})))
  for(const [text,expected] of [['/clear','ResetSession'],['/compact','CompactWorker']]){
    type('Message',text);click('Steer')
    await waitFor(()=>expect(command).toHaveBeenCalledWith(expected,{agent:'manager'}))
  }
  expect(release).toHaveBeenCalledTimes(3)
})

test('question suffix, zero-based choice, free text and linked Discuss action',async()=>{
  mount(<Question gate={gate}/>)
  expect(screen.getByText('Recommended')).toBeTruthy()
  fireEvent.click(screen.getByText('Yes'));click('Submit answer')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('GateAnswer',expect.objectContaining({option:0})))
  type('Free text answer','Later');click('Submit answer')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('GateAnswer',expect.objectContaining({text:'Later',option:undefined})))
  click('Discuss this question')
  expect(command).toHaveBeenCalledWith('GateAnswer',{gate_id:'g',discuss:true})
})
test('global questions exclude worker requests and quick answer preserves the current view',async()=>{
  mount(<Needs snap={{...snap,gates:{g:gate,w:{...gate,agent:'worker',id:'w'}}}}/>)
  click('Needs you (1)')
  await screen.findByText('Proceed?')
  type('Free text answer','ship');click('Submit answer')
  expect(command).toHaveBeenCalledWith('GateAnswer',expect.objectContaining({text:'ship'}))
  expect(ui.talk).not.toHaveBeenCalled()
})
test('stage bar is multiple-only, with quick file links',()=>{
  const view=mount(<ManagerBar snap={snap} agent={a}/>)
  expect(screen.queryByText('Stages')).toBeNull()
  click('Open Golden Board');expect(ui.file).toHaveBeenCalledWith('.orch/golden.md')
  view.unmount()
  mount(<ManagerBar snap={{...snap,milestone_mode:'multiple'}} agent={a}/>)
  click('Edit milestones');expect(ui.file).toHaveBeenCalledWith('milestones.md')
})

test('branch splice preserves independent chains, parallel successors and peer order',()=>{
  const edges={a:[],b:['a'],c:['b'],x:[],y:['x'],z:['y']}
  const ids=Object.keys(edges)
  const moved=moveStage(ids,edges,'c','a','after')
  expect(moved.after).toEqual({...edges,c:['a'],b:['c']})
  expect(moveStage(ids,edges,'c','b','before').after).toEqual(moved.after)
  expect(moveStage(ids,edges,'c','x','parallel').after).toEqual({...edges,c:[],y:['x','c']})
  expect(moveStage(ids,edges,'a','x','parallel').after).toEqual(edges)
  expect(stages(ids,edges)).toEqual([['a','x'],['b','y'],['c','z']])
})
test('mobile move sends original revision and surfaces conflict without retry',async()=>{
  http.mockResolvedValueOnce(json({error:'STALE'},409))
  mount(<Board snap={snap}/>)
  expect(document.querySelector('path[data-edge="a→b"]')).toBeTruthy()
  click('Move a');click('Move a after b')
  await screen.findByText(/Board changed/)
  expect(JSON.parse(http.mock.calls[0][1].body)).toEqual({action:'move',id:'a',target_id:'b',mode:'after',flow_revision:'rev1'})
  expect(http).toHaveBeenCalledTimes(1)
  expect(ui.refresh).toHaveBeenCalled()
})

const models=[{id:'m1',backend:'qwen',model:'m1',label:'First',available:true},
  {id:'m2',backend:'codex',model:'m2',label:'Second',aliases:['smart-alias'],default_backup:['m3','m2','m3'],available:true}]
test('backup ordering honors explicit edits, defaults and health',()=>{
  expect(backups('m1','m2',[],models as never)).toEqual(['m3'])
  expect(backups('m1','m2',[],models as never,['m1','m1','m2'])).toEqual(['m1'])
  expect(backups('m1','m4',['m5','m4'],[{id:'m1',available:false}] as never)).toEqual(['m5','m1'])
})
test('model dialog searches aliases across harnesses and applies skills and backup preview',async()=>{
  http.mockImplementation(async(path:string)=>json(path==='/api/models'?{models}:
    {skills:[{name:'spec',scope:'project',editable:true,source:'library',path:'skill'}]}))
  mount(<Models agent={a} local={false} close={vi.fn()}/>)
  await screen.findByText('Second')
  fireEvent.change(screen.getByPlaceholderText('Search all harnesses'),{target:{value:'codex smartalias'}})
  expect(screen.queryByText('First')).toBeNull()
  fireEvent.click(screen.getByText('Second'));fireEvent.click(screen.getByRole('checkbox',{name:/spec/}))
  expect(screen.getByText(/1. m3/)).toBeTruthy()
  click('Apply model configuration')
  expect(command).toHaveBeenCalledWith('SwitchModel',expect.objectContaining({model:'m2',backups:['m3'],skills:['spec']}))
})

test.each(['Tab','Enter','F2','Delete','Backspace'])('mind-elixir native %s preserves criterion IDs',async(key)=>{
  const nodes={n1:{id:'n1',text:'Verify',done:true,parent:'',order:0}}
  const root=tree(nodes,'Goal')
  expect(flatten(root,nodes)).toEqual(nodes)
  const changed=vi.fn()
  const {container}=mount(<Mind data={root} changed={changed} editable/>)
  const map=container.querySelector('.map-container')!
  expect(map).toBeTruthy()
  const topic=screen.getByText('Verify').closest('me-tpc')!
  fireEvent.pointerDown(topic,{button:0,pointerType:'mouse'});fireEvent.pointerUp(topic);fireEvent.click(topic)
  fireEvent.keyDown(map,{key})
  if(key==='F2'){
    expect(container.querySelector('#input-box')?.textContent).toBe('Verify')
  }else{
    await waitFor(()=>expect(changed).toHaveBeenCalled())
    const after=flatten(changed.mock.calls.at(-1)![0],nodes)
    if(key==='Tab'||key==='Enter'){
      expect(after.n1.done).toBe(true)
      expect(Object.values(after).find(n=>n.text==='Criterion')?.parent).toBe(key==='Tab'?'n1':'')
    }else expect(Object.keys(after)).toHaveLength(0)
  }
})

test('markdown rail and normalized embedded image annotations',()=>{
  const comment=vi.fn()
  mount(<MarkdownReview path="docs/readme.md" notes={[]} comment={comment} text={'Hello\n\n![Plot](fig.png)'}/>)
  click('Comment on lines 1–1')
  expect(comment).toHaveBeenCalledWith(expect.objectContaining({quote:'Hello',first:1}))
  expect(screen.getByAltText('Plot').getAttribute('src')).toBe('/api/file-raw?path=docs%2Ffig.png')
  click('Draw box')
  const plane=document.querySelector('.plane')!
  vi.spyOn(plane,'getBoundingClientRect').mockReturnValue(new DOMRect(20,10,100,200))
  fireEvent.pointerDown(plane,{clientX:100,clientY:170});fireEvent.pointerUp(plane,{clientX:40,clientY:50})
  expect(comment.mock.calls.at(-1)?.[0].mark).toEqual(bounds({x:.8,y:.8},{x:.2,y:.2},'docs/fig.png'))
  expect(position(new DOMRect(0,0,50,50),90,-30)).toEqual({x:1,y:0})
})
test('file 409 preserves local edits and merge uses the new digest',async()=>{
  http.mockImplementation(async(path:string,options:RequestInit)=>{
    if(path.startsWith('/api/files'))return json({files:[]})
    if(path.startsWith('/api/file?'))return json({path:'golden.md',kind:'markdown',content:'Old',sha256:'one'})
    const data=JSON.parse(String(options.body))
    return data.expected_sha256==='one'?json({error:'FILE_CHANGED',current_sha256:'two',current_content:'Theirs'},409):json({ok:true,sha256:'three'})
  })
  mount(<Files request={{path:'golden.md'}} snap={snap} visible/>)
  await screen.findByText('Old')
  click('Edit file');type('Edit contents','Mine');click('Save file')
  await screen.findByText(/File changed on disk/)
  click('Keep local text against latest revision for manual merge')
  expect((screen.getByLabelText('Edit contents') as HTMLTextAreaElement).value).toBe('Mine')
  click('Save file')
  await waitFor(()=>expect(ui.notice).toHaveBeenCalledWith('Saved golden.md'))
  expect(http.mock.calls.filter(([url])=>url==='/api/file-save').map(([,opts])=>JSON.parse(opts.body).expected_sha256)).toEqual(['one','two'])
})
test('four mobile tabs and More unmount Talk outside the selected conversation',async()=>{
  vi.stubGlobal('WebSocket',class {close(){} send(){} })
  vi.stubGlobal('matchMedia',()=>({matches:true,addEventListener(){},removeEventListener(){}}))
  mount(<Workspace snapshot={snap}/>)
  await screen.findByLabelText('Message')
  const nav=document.querySelector('nav')!
  const tabs=[...nav.querySelectorAll('button')]
  expect(tabs.map(t=>t.textContent)).toEqual(['Board','Team','Talk','Files','More'])
  for(const index of [0,1,3,4]){
    fireEvent.click(tabs[index]);expect(document.querySelectorAll('.transcript')).toHaveLength(0)
  }
  fireEvent.click(tabs[2]);expect(document.querySelectorAll('.transcript')).toHaveLength(1)
})

test('tool slots keep chronology and only runs over twenty calls use the inner window',()=>{
  const events=Array.from({length:100},(_,i)=>[
    {seq:2*i+1,type:'tool_start',turn_id:'turn',tool_id:String(i),call:'call '+i},
    {seq:2*i+2,type:'tool_end',turn_id:'turn',tool_id:String(i),call:'',output_head:'success'}
  ]).flat()
  const slots=slotsOf({...empty(),items:[...events,{seq:201,type:'text',text:'then'},{seq:202,type:'tool_start',turn_id:'turn',tool_id:'new'}]})
  expect(slots.map(s=>s.item.type)).toEqual(['tool_start','text','tool_start'])
  const rows=slots[0].tools!
  expect(rows).toHaveLength(100)
  expect(rows[0].item.call).toBe('call 0')
  const short=mount(<ToolRun rows={rows.slice(0,20)}/>)
  expect(short.container.querySelectorAll('details')).toHaveLength(20)
  short.unmount()
  const long=mount(<ToolRun rows={rows}/>)
  expect(long.container.querySelector('[data-virtual=true]')).toBeTruthy()
  expect(long.container.querySelectorAll('details').length).toBeLessThan(100)
})

test.each(['project','global'])('write, read, update and delete a %s skill while native entries remain read-only',async scope=>{
  const skills=[{name:'native',scope:'native',path:'n',editable:false,source:'Qwen'}]
  vi.stubGlobal('confirm',()=>true)
  http.mockImplementation(async(path:string,options:RequestInit)=>{
    if(path==='/api/models')return json({models})
    if(options.method==='POST'){
      const skill=JSON.parse(String(options.body))
      skills[1]={...skill,source:'library',editable:true,path:'managed'}
      return json({ok:true})
    }
    if(options.method==='DELETE'){skills.pop();return json({ok:true})}
    return json({skills})
  })
  mount(<Models agent={a} local={false} close={vi.fn()}/>)
  await screen.findByText('Second')
  expect(screen.queryByLabelText('Delete native native')).toBeNull()
  click('New skill')
  type('Skill scope',scope);type('Skill name','sample');type('Skill content','Initial')
  click('Save skill')
  await screen.findByLabelText('Edit '+scope+' sample')
  click('Edit '+scope+' sample')
  const input=await screen.findByLabelText('Skill content')
  expect((input as HTMLTextAreaElement).value).toBe('Initial')
  type('Skill content','Updated');click('Save skill')
  await waitFor(()=>expect(screen.queryByLabelText('Skill content')).toBeNull())
  expect(skills[1]).toMatchObject({content:'Updated',scope})
  click('Delete '+scope+' sample')
  await waitFor(()=>expect(skills).toHaveLength(1))
  expect(http).toHaveBeenCalledWith('/api/skills?scope='+scope+'&name=sample',expect.objectContaining({method:'DELETE'}))
})

test('approval targets only the pending Day version, shows verdict and diff',async()=>{
  const version={rubric_version:1,nodes:{n:{id:'n',text:'Checked',parent:'',order:0,done:false}},base_version:0,
    diff:{added:['n']},author:'manager',night:false,reason:'new'}
  const data={...snap,rubrics:{r:{assignment_id:'a',active_version:0,pending_version:1,versions:[version],
    verdicts:[{rubric_version:1,node_id:'n',verdict:'PASS',critic:'C',detail:'tested'}]}}}
  const view=mount(<Rubrics snap={data} id="a" visible/>)
  expect(screen.getByText(/C · n · PASS/)).toBeTruthy()
  expect(screen.getAllByText('added')).toHaveLength(2)
  click('Approve pending version')
  await waitFor(()=>expect(ui.refresh).toHaveBeenCalled())
  expect(JSON.parse(http.mock.calls[0][1].body)).toMatchObject({action:'approve',version:1,assignment_id:'a'})
  view.unmount()
  mount(<Rubrics snap={{...data,settings:{night:true}}} id="a" visible/>)
  expect(screen.queryByText('Approve')).toBeNull()
  click('Toggle outline')
  type('Criterion n','More detail');type('Reason','clarify');click('Save rubric revision')
  expect(JSON.parse(http.mock.calls.at(-1)![1].body)).toMatchObject({action:'edit',base_version:1,nodes:{n:{text:'More detail'}}})
})

test('HTML is isolated and notes from two tabs stage together for the selected worker',async()=>{
  http.mockImplementation(async(path:string)=>path.startsWith('/api/files')?json({files:[{path:'b.diff'}]}):
    path.endsWith('b.diff')?json({path:'b.diff',kind:'diff',content:'+ test',sha256:'two'}):
    json({path:'a.html',kind:'html',content:'<h1>Report</h1>',sha256:'one'}))
  mount(<Files snap={{...snap,run:{id:'staging'}}} request={{path:'a.html'}} visible/>)
  const frame=await screen.findByTitle('Sandboxed HTML preview')
  expect(frame.getAttribute('sandbox')).toEqual('allow-scripts')
  click('Comment on file');type('Review comment','Check heading');click('Save comment')
  click('Workspace files');fireEvent.click(await screen.findByText('b.diff'))
  await screen.findByText('+ test')
  click('Comment through line 1');type('Review comment','Add assertions');click('Save comment')
  type('Route comments','worker');click('Stage in Talk composer')
  expect(ui.talk).toHaveBeenCalledWith('worker',expect.stringMatching(/a.html[\s\S]+Check heading[\s\S]+b.diff[\s\S]+Add assertions/))
  expect(command).not.toHaveBeenCalled()
})

test('Talk slash model stays in harness and effort and reset use typed commands',async()=>{
  http.mockImplementation(async()=>json({models}))
  mount(<Conversation snap={{...snap,run:{id:'slashes'}}} agent={a} state={empty()}
    session={{scroll:vi.fn(),trackSend:()=>()=>{}} as never} consumed={vi.fn()}/>)
  await waitFor(()=>expect((screen.getByLabelText('Message') as HTMLTextAreaElement).disabled).toBe(false))
  type('Message','/model m2');click('Send')
  await waitFor(()=>expect(ui.notice).toHaveBeenCalledWith(expect.stringContaining('current harness')))
  expect(command).not.toHaveBeenCalled()
  type('Message','/model m1');click('Send')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('SwitchModel',expect.objectContaining({model:'m1'})))
  type('Message','/effort high');click('Send')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('SwitchModel',{agent:a.id,model:'m1',effort:'high'}))
  type('Message','/reset');click('Send')
  await waitFor(()=>expect(command).toHaveBeenCalledWith('ResetSession',{agent:a.id}))
})

test('active discussion exposes Apply and End without disabling file edits',()=>{
  mount(<ManagerBar snap={{...snap,discussions:{manager:{phase:'open',question_ids:['g']}},gates:{g:gate}}} agent={a}/>)
  expect(screen.getByText('Proceed?')).toBeTruthy()
  click('Open Task Board')
  expect(ui.file).toHaveBeenCalledWith('task-board.md')
  click('End without execution')
  expect(command).toHaveBeenCalledWith('DiscussionEnd',{agent:'manager'})
})
