import { memo, useCallback, useMemo, useRef, lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react'
import { MessageSquare, Network, Settings, Square, X, SlidersHorizontal } from 'lucide-react'
import { Provider } from '@radix-ui/react-tooltip'
import { Button } from './Button'
import {connect, type Status} from './stream'
import {api,UI,useTask,type Actions,type Agent,type Result,type Snapshot,uid} from './api'
import {Conversation,Needs} from './Conversation'
import {Board} from './Board'
import {Log} from './Log'
import {Models} from './Models'
import { empty } from './structured-agent-session-reducer'
import * as storage from './persistence'
const Files=memo(lazy(()=>import('./Files')))
const Rubrics=memo(lazy(()=>import('./Rubrics')))
const Terminal=memo(lazy(()=>import('./Terminal')))
const destinations = ['Board', 'Team', 'Talk', 'Files', 'More'] as const
const panels = ['Files', 'Rubrics', 'Terminal'] as const
type View = typeof destinations[number] | 'Log' | 'Settings'
const names = {Board:'Assignment Board', Log:'Message Log', Settings:'Settings', More:'More',
  Team:'Team', Files:'Files', Talk:'Talk'}

function group(agents: Record<string, Agent>) {
  const all = Object.values(agents)
  const loose = all.filter(a => a.role === 'critic' && !(a.id.startsWith('critic-') &&
    agents[a.id.slice(7)]?.role === 'worker'))
  const groups = all.filter(a => a.role !== 'critic').map(a => {
    const pair = a.role === 'worker' && (agents['critic-' + a.id] ?? (!a.worker_only && loose.shift()))
    return pair && !pair.detached ? [a, pair] : [a]
  })
  return [...groups, ...loose.filter(a => !a.detached).map(a => [a])]
}

function preference() {
  try { return localStorage.getItem('orch.theme') === 'sage' } catch { return false }
}

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/state', {signal: controller.signal}).then(r => {
      if (!r.ok) throw Error(r.statusText)
      return r.json()
    }).then(setSnapshot).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [])
  return <Provider delayDuration={350}>
    {snapshot ? <Workspace snapshot={snapshot}/> : <div className="empty">
      {error ? <><p>Workspace unavailable</p><Button word="Retry" label="Reload workspace"
        onClick={() => location.reload()}/></> : 'Opening workspace…'}
    </div>}
  </Provider>
}

type ViewPanel=typeof panels[number]

export function Workspace({snapshot}:{snapshot:Snapshot}){
  const [snap,setSnap]=useState(snapshot)
  const [view,go]=useState<View>('Talk')
  const [agent,choose]=useState(Object.values(snapshot.agents).find(a=>a.role==='manager')?.id??Object.keys(snapshot.agents)[0]??'')
  const [panel,setPanel]=useState<ViewPanel>('Files')
  const [sage,setSage]=useState(preference)
  const [online,setOnline]=useState(false)
  const [session,setSession]=useState<ReturnType<typeof connect>>()
  const [state,paint]=useState(empty)
  const [note,notice]=useState('')
  const [request,open]=useState(()=>{
    const path=typeof location!=='undefined'&&new URLSearchParams(location.search).get('review')
    return path?{path}:undefined
  })
  const [solo,standalone]=useState(!!request)
  const [rubric,select]=useState('')
  const [staged,stage]=useState<{id:string;text:string}>()
  const [dialog,configure]=useState<{agent:Agent;local:boolean}>()
  const [mobile,narrow]=useState(()=>typeof matchMedia!=='undefined'&&matchMedia('(max-width: 768px)').matches)
  const [used,visited]=useState(new Set<ViewPanel>(['Files']))
  const [updates,update]=useState<Record<string,Status>>({})
  const generation=useRef(0)
  const refresh=useCallback(()=>{
    const token=++generation.current
    api<Snapshot>('state').then(next=>{
      if(token!==generation.current)return
      if(next.run.id!==snapshot.run.id){location.reload();return}
      setSnap(prev=>(next.rev??0)<(prev.rev??0)?prev:next)
    }).catch(e=>notice(e.message))
  },[snapshot.run.id])
  const ui=useMemo<Actions>(()=>{
    function tool(p:ViewPanel){
      setPanel(p);visited(old=>new Set([...old,p]))
      if(matchMedia('(max-width: 768px)').matches)go('Files')
    }
    return {
      async command(type,fields={}){
        const result=await api<Result>('command',{type,id:uid(),...fields})
        if(result.shown)notice(result.shown)
        refresh()
        return result
      },
      refresh,notice,
      file(path){open({path});tool('Files')},
      rubric(id){if(id)select(id);tool('Rubrics')},
      talk(id,text){if(text)stage({id,text});choose(id);go('Talk');standalone(false)},
      board(){go('Board')},
      model(agent,local=false){configure({agent,local})}
    }
  },[refresh])
  useLayoutEffect(()=>{
    const client=connect(snapshot.run.id,storage,paint,event=>{
      update(old=>({...old,[event.agent]:{...old[event.agent],...event}}))
    },setOnline,refresh)
    setSession(client)
    return ()=>{generation.current++;client.dispose()}
  },[snapshot.run.id,refresh])
  useEffect(()=>{
    const mq=matchMedia('(max-width: 768px)')
    function resize(){
      narrow(mq.matches)
      if(!mq.matches)go(v=>v==='Team'||v==='More'||v==='Files'?'Talk':v)
      document.documentElement.style.setProperty('--height',(window.visualViewport?.height||innerHeight)+'px')
    }
    resize()
    mq.addEventListener('change',resize)
    window.visualViewport?.addEventListener('resize',resize)
    return ()=>{mq.removeEventListener('change',resize);window.visualViewport?.removeEventListener('resize',resize)}
  },[])
  const agents=useMemo(()=>Object.fromEntries(Object.entries(snap.agents).map(([id,a])=>[id,{...a,...updates[id]}])),[snap.agents,updates])
  const shown=!solo&&view==='Talk'&&agents[agent]?agent:''
  const visible=solo||!mobile||view==='Files'
  useLayoutEffect(()=>{void session?.select(shown)},[session,shown])
  function display(p:ViewPanel){
    setPanel(p);visited(old=>new Set([...old,p]))
  }
  return <UI.Provider value={ui}>
    <div className="shell" data-theme={sage?'sage':'neutral'} data-view={solo?'Files':view} data-solo={solo}>
      <header className="flex items-center gap-3">
        <Network className="brand" size={21}/><strong>Orch</strong>
        <span className="truncate">{snap.run.project||snap.run.id}</span>
        <div className="grow"/>
        <Needs snap={snap}/>
        {snap.paused&&<small className="attention">Paused</small>}
        <small role="status">{online?'Connected':'Reconnecting'}</small>
        {solo?<Button word="Team" label="Return to workspace" onClick={()=>standalone(false)}/>:
          <Button icon={Settings} label="Settings" onClick={()=>go('Settings')}/>}
      </header>
      {!solo&&<>
        <aside className="team">
          <div className="line"><Button word="Board" label="Assignment Board" active={view==='Board'} onClick={ui.board}/></div>
          <h2>Team</h2>
          <section className="roster">
            {group(agents).map(pair=><div className="pair" key={pair[0].id}>
              {pair.map((a,index)=><div key={a.id}>
                {!!index&&<small className="handoff">{a.status==='writing'?'→ Critic reviewing':pair[0].status==='writing'?'← Worker fixing':'↔ Handoff'}</small>}
                <AgentRow a={a} snap={snap} selected={shown===a.id} ui={ui}/>
              </div>)}
            </div>)}
          </section>
          <footer><Button word="Log" label="Message Log" active={view==='Log'} onClick={()=>go('Log')}/></footer>
        </aside>
        <main>
          <div className="line"><h1>{names[view]}{shown&&' / '+agent}</h1>
            {shown&&state.working&&online&&<small data-status="writing">Working</small>}
            {view!=='Talk'&&<Button word="Talk" label="Return to Talk" onClick={()=>go('Talk')}/>}
          </div>
          {shown&&session&&<Conversation key={agent} snap={snap} agent={agents[agent]} state={state} session={session}
            stage={staged?.id===agent?staged.text:undefined} consumed={()=>stage(undefined)}/>}
          {view==='Settings'&&<div className="scroll">
            <label className="setting">Theme
              <select aria-label="Theme" value={sage?'sage':'neutral'} onChange={e=>{
                setSage(e.target.value==='sage')
                try{localStorage.setItem('orch.theme',e.target.value)}catch{/* tab only */}
              }}><option value="neutral">Neutral</option><option value="sage">Orch Sage</option></select>
            </label>
            <RunSettings snap={snap} ui={ui}/>
          </div>}
          {view==='More'&&<div className="setting">
            <Button word="Log" label="Message Log" onClick={()=>go('Log')}/>
            <Button word="Settings" label="Settings" onClick={()=>go('Settings')}/>
          </div>}
          {view==='Board'&&<Board snap={snap}/>}
          {view==='Log'&&<Log snap={snap}/>}
        </main>
      </>}
      <aside className="review">
        {!solo&&<div className="line">{panels.map(p=><Button word={p} key={p} label={'Open '+p} active={panel===p} onClick={()=>display(p)}/>)}</div>}
        <Suspense fallback={<small>Opening…</small>}>
          <div className="pane" hidden={panel!=='Files'}><Files snap={snap} request={request} visible={visible&&panel==='Files'}/></div>
          {used.has('Rubrics')&&<div className="pane" hidden={panel!=='Rubrics'}>
            <Rubrics snap={snap} id={rubric} visible={visible&&panel==='Rubrics'}/>
          </div>}
          {used.has('Terminal')&&<div className="pane" hidden={panel!=='Terminal'}><Terminal run={snap.run.id}/></div>}
        </Suspense>
      </aside>
      {!solo&&<nav>{destinations.map(d=><Button key={d} word={d} label={names[d]} active={view===d} onClick={()=>go(d)}/>)}</nav>}
      {dialog&&<Models {...dialog} close={()=>configure(undefined)}/>}
      {note&&<div role="alert" className="toast bar">{note}<Button icon={X} label="Dismiss" onClick={()=>notice('')}/></div>}
    </div>
  </UI.Provider>
}

function AgentRow({a,snap,selected,ui}:{a:Agent;snap:Snapshot;selected:boolean;ui:Actions}){
  const {busy,run}=useTask()
  const turn=snap.turns?.[a.id]
  const phrase=a.summary?.phrase||turn?.reply?.split_summary?.phrase
  const job=a.job_id||a.jobs?.[0]
  return <>
    <div className="bar agent">
      <i data-role={a.role}/>
      <a href="#talk" className="truncate grow" onClick={e=>{e.preventDefault();ui.talk(a.id)}}>{a.id}</a>
      {a.role==='worker'&&<small>({a.tier==='fast'?'Fast':'Deep'})</small>}
      {!!a.unread&&<b>{a.unread}</b>}
      <Button icon={MessageSquare} label={'Talk to '+a.id} active={selected} onClick={()=>ui.talk(a.id)}/>
    </div>
    <div className="bar model">
      <a href="#model" title="Configure model and skills" onClick={e=>{e.preventDefault();ui.model(a)}}>
        {[a.choice?.model,a.choice?.effort].filter(Boolean).join(' · ')||'Configure'}</a>
      <Button icon={SlidersHorizontal} label={'Configure '+a.id} onClick={()=>ui.model(a)}/>
    </div>
    <div className="bar">
      <small data-status={a.pending_question?'question':a.status}>{a.pending_question?'Needs you':a.status} {a.elapsed!=null?Math.round(a.elapsed)+'s':''}</small>
      {(a.active_tool||job)&&<span className="chip">{a.active_tool||job}</span>}
      {a.cancel_turn&&<Button icon={Square} label={'Cancel '+a.id+' turn'} disabled={busy} onClick={()=>run(()=>ui.command('CancelTurn',{agent:a.id}))}/>}
    </div>
    {phrase&&<p>{phrase}</p>}
    {selected&&a.role==='worker'&&<select aria-label="Worker tier" value={a.tier||'deep'}
      onChange={e=>run(()=>ui.command('SetWorkerTier',{agent:a.id,tier:e.target.value}))}>
      <option value="fast">Fast</option><option value="deep">Deep</option>
    </select>}
  </>
}

function RunSettings({snap,ui}:{snap:Snapshot;ui:Actions}){
  const {run,busy}=useTask()
  return <>
    {(['night','delegated_review'] as const).map(k=><label className="setting" key={k}>
      <input type="checkbox" checked={!!snap.settings?.[k]} disabled={busy} onChange={e=>run(()=>ui.command('ConfigureRun',{[k]:e.target.checked}))}/>
      {k==='night'?'Night mode':'Delegated review'}
    </label>)}
    <label className="setting">Milestones
      <select value={snap.milestone_mode??'single'} disabled={busy} onChange={e=>run(()=>ui.command('ConfigureRun',{milestone_mode:e.target.value}))}>
        <option value="single">Single</option><option value="multiple">Multiple</option>
      </select>
    </label>
    <Button word={snap.paused?'Resume':'Pause'} label={snap.paused?'Resume run':'Pause run'} disabled={busy}
      onClick={()=>run(()=>ui.command(snap.paused?'ResumeRun':'PauseRun'))}/>
  </>
}
