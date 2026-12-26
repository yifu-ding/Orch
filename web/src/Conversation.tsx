import {useContext,useEffect,useRef,useState} from 'react'
import * as Popover from '@radix-ui/react-popover'
import {ArrowUp,Square,TriangleAlert,X} from 'lucide-react'
import {Button} from './Button'
import {Talk} from './Talk'
import {activeCards,api,questions,UI,useDraft,useTask,type Agent,type Gate,type Snapshot} from './api'
import {nativeChatQuestionOptionLabel} from './question-label'
import type {State} from './structured-agent-session-reducer'
import type {connect} from './stream'
import type {Model} from './Models'

export function Question({gate,open}:{gate:Gate;open?:()=>void}){
  const ui=useContext(UI),{busy,run}=useTask()
  const [option,select]=useState<number>(),[text,write]=useState('')
  const answer=(discuss=false)=>run(async()=>{
    await ui.command('GateAnswer',{gate_id:gate.id,...(discuss?{discuss:true}:{option,text:text.trim()||undefined})})
    if(discuss)open?.()
  })
  return <section className="question">
    <strong>{gate.text}</strong>
    {gate.options?.map((label,i)=>{
      const {shown,recommended}=nativeChatQuestionOptionLabel(label)
      return <label key={i}><input type="radio" checked={option===i} onChange={()=>select(i)}/>
        {shown} {(recommended||gate.recommended===i)&&<b>Recommended</b>}</label>
    })}
    <input aria-label="Free text answer" placeholder="Your answer" value={text} onChange={e=>{write(e.target.value);select(undefined)}}/>
    <div className="bar">
      <Button word="Answer" label="Submit answer" disabled={busy||(option===undefined&&!text.trim())} onClick={()=>answer()}/>
      <Button word="Discuss" label="Discuss this question" disabled={busy} onClick={()=>answer(true)}/>
      {open&&<Button word="Talk" label="Open in Talk" onClick={open}/>}
    </div>
  </section>
}

export function Needs({snap}:{snap:Snapshot}){
  const list=questions(snap),ui=useContext(UI)
  const [opened,set]=useState(false)
  if(!list.length)return null
  return <Popover.Root open={opened} onOpenChange={set}>
    <div className="attention bar">
      <Popover.Anchor asChild><span><Button icon={TriangleAlert} label={'Needs you ('+list.length+')'} onClick={()=>set(!opened)}/></span></Popover.Anchor>
      <span onClick={()=>set(!opened)}>Needs you · {list.length}</span>
    </div>
    <Popover.Content className="popover" collisionPadding={10} sideOffset={6} align="end">
      {list.map(g=><Question key={g.id} gate={g} open={()=>{set(false);ui.talk(g.agent)}}/>)}
    </Popover.Content>
  </Popover.Root>
}

export function ManagerBar({snap,agent}:{snap:Snapshot;agent:Agent}){
  const ui=useContext(UI),{run,busy}=useTask()
  const cards=activeCards(snap)
  const done=cards.filter(c=>['done','completed','passed'].includes(c.status??'')).length
  const discussion=snap.discussions?.[agent.id]
  const stages=snap.milestones??[]
  const current=stages.find(s=>s.status==='current')??stages[0]
  const action=(type:string)=>run(()=>ui.command('Discussion'+type,{agent:agent.id}))
  return <div className="manager">
    <div className="bar">
      {discussion?.phase==='open'?<>
        <b>Discussion mode</b>
        <Button word="Apply" label="End discussion and issue fresh instructions" disabled={busy} onClick={()=>action('Apply')}/>
        <Button word="End" label="End without execution" disabled={busy} onClick={()=>action('End')}/>
      </>:<><b>{discussion?.phase==='applying'?'Applying':'Live'}</b>
        <Button word="Discuss" label="Start Discussion Mode" disabled={busy||!!discussion} onClick={()=>action('Start')}/></>}
      <Button word="Golden" label="Open Golden Board" onClick={()=>ui.file(snap.golden?.path||'.orch/golden.md')}/>
      <Button word="Tasks" label="Open Task Board" onClick={()=>ui.file(snap.task_board?.path||'task-board.md')}/>
      <Button word="Rubrics" label="Open assignment rubrics" onClick={()=>ui.rubric()}/>
    </div>
    {discussion?.question_ids?.map(id=>snap.gates?.[id]&&<small key={id}>{snap.gates[id].text}</small>)}
    <div className="bar progress">
      <Button word="Board" label="View assignment progress" onClick={ui.board}/>
      <progress onClick={ui.board} value={done} max={cards.length||1}/><small>{done} / {cards.length}</small>
    </div>
    {snap.milestone_mode==='multiple'&&<div className="bar stages">
      <Button word="Stages" label="Edit milestones" onClick={()=>ui.file('milestones.md')}/>
      {current&&<strong>{current.title}</strong>}
      {stages.map(s=><details key={s.id}><summary>{s.title} · {s.status}</summary>{s.summary}</details>)}
      {snap.milestones_error&&<span role="alert">{snap.milestones_error}</span>}
    </div>}
  </div>
}
export function deliveryLabel(target?:string,receipt?:string){
  if(!target&&!receipt)return ''
  const next=target==='send_next'||receipt?.endsWith('next_turn')
  const waiting=!receipt||receipt==='pending'||receipt.endsWith('next_turn')
  return [next?'Send next':target==='steer'?'Steer':'',waiting&&!!(next||target)?(next?'Waiting for next user turn':'Waiting for next tool step (current turn)'):'',
    receipt?.replaceAll('_',' ')].filter(Boolean).join(' · ')
}

type ChatProps={snap:Snapshot;agent:Agent;state:State;session:ReturnType<typeof connect>;stage?:string;consumed:()=>void}
export function Conversation({snap,agent,state,session,stage,consumed}:ChatProps){
  const ui=useContext(UI),{busy,run}=useTask()
  const [draft,save,ready]=useDraft('talk:'+JSON.stringify([snap.run.id,agent.id]),{text:'',skills:[] as string[]})
  const editor=useRef<HTMLTextAreaElement>(null)
  const [library,list]=useState<string[]>()
  const [delivery,target]=useState('send_next'),[ack,setAck]=useState('')
  const active=state.working||!!agent.cancel_turn||agent.status==='writing'
  const supports=agent.caps?.inserts_while_writing??['claude','qwen','qoder','codex','agy','opencode'].includes(agent.choice?.backend??'')
  const steer=active&&supports&&delivery==='steer'
  const beforeSend=useRef(-1)
  const latest=useRef(draft)
  latest.current=draft
  const append=(text:string)=>{
    if(!ready)return
    save({...draft,text:[draft.text,text].filter(Boolean).join('\n')})
    editor.current?.focus()
  }
  useEffect(()=>{if(ready&&stage){append(stage);consumed()}},[ready,stage])
  const send=()=>run(async()=>{
    const text=draft.text.trim()
    if(!text||!ready)return
    const slash=text.match(/^\/(reset|clear|compact|model|effort)(?:\s+(.+))?$/i)
    const name=slash?.[1].toLowerCase(),value=slash?.[2]?.trim()
    const fields={agent:agent.id}
    const release=session.trackSend()
    try{
      if(name==='model'||name==='effort'){
        if(!value)ui.model(agent,true)
        else {
          const {models}=await api<{models:Model[]}>('models')
          const found=models.find(m=>m.backend===agent.choice?.backend&&
            (name==='model'?[m.model,m.id].includes(value):[m.id,m.model].includes(agent.choice?.model_id||agent.choice?.model||'')))
          if(!found||found.available===false)throw Error('Choose an available model from the current harness')
          if(name==='effort'&&found.efforts?.length&&!found.efforts.includes(value))throw Error('Effort unavailable for this model')
          await ui.command('SwitchModel',{...fields,model:found.id,effort:name==='effort'?value:found.effort??found.default_effort})
        }
      }else if(name) await ui.command(name==='compact'?'CompactWorker':'ResetSession',fields)
      else {
        const requested=steer?'steer':'send_next'
        beforeSend.current=state.cursor?.seq??-1
        const result=await ui.command('Chat',{...fields,text,delivery:requested,skills:draft.skills})
        setAck(deliveryLabel(result.data?.delivery_target??(active?requested:undefined),result.data?.receipt)||result.shown||'')
      }
      if(latest.current===draft){save({text:'',skills:[]});list(undefined)}
    }finally{release()}
  })
  const manager=agent.role==='manager'
  const receipt=state.items.findLast(i=>i.receipt)
  return <>
    {manager&&<ManagerBar snap={snap} agent={agent}/>}
    <Talk state={state} scroll={session.scroll} append={append}/>
    <div className="dock">
      {manager&&questions(snap).map(g=><Question key={g.id} gate={g}/>)}
      <div className="bar">
        {(agent.jobs??[]).map(id=><span className="chip" key={id}>{snap.jobs?.[id]?.command||id}
          <Button icon={X} label={'Stop job '+id} onClick={()=>run(()=>ui.command('StopJobCommand',{job_id:id}))}/></span>)}
        {!!agent.waiting&&<small>{agent.waiting} waiting</small>}
        {agent.compact_pending&&<small>Compaction scheduled</small>}
        {agent.context_usage_pct!=null&&<small>Context {agent.context_usage_pct}%</small>}
      </div>
      <div className="composer">
        <textarea aria-label="Message" ref={editor} disabled={!ready} value={draft.text} rows={2}
          placeholder={'Message '+agent.id+' or type /model'}
          onChange={e=>save({...draft,text:e.target.value})}
          onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send()}}}/>
        <div className="bar">
          <Button word="Model" label="Choose model and effort in this harness" onClick={()=>ui.model(agent,true)}/>
          <Button word="Skills" label="Attach skills to this message" active={!!library} disabled={!ready||busy} onClick={()=>run(async()=>{
            if(library){list(undefined);return}
            const data=await api<{skills:{name:string}[]}>('skills')
            list([...new Set([...draft.skills,...data.skills.map(s=>s.name)])])
          })}/>
          {draft.skills.map(s=><span key={s} className="chip">{s}
            <Button icon={X} label={'Detach '+s} onClick={()=>save({...draft,skills:draft.skills.filter(v=>v!==s)})}/>
          </span>)}
          {active&&<select aria-label="Delivery target" value={steer?'steer':'send_next'} onChange={e=>target(e.target.value)}>
            <option value="send_next">Send next</option><option value="steer" disabled={!supports}>Steer</option>
          </select>}
          <div className="grow"/>
          {active&&<Button icon={Square} label="Stop active turn" disabled={!!agent.cancel_unavailable||busy}
            onClick={()=>run(()=>ui.command('CancelTurn',{agent:agent.id}))}/>}
          <Button icon={ArrowUp} label={steer?'Steer':active?'Send next':'Send'} disabled={busy||!draft.text.trim()} onClick={send}/>
        </div>
        {library&&<div className="bar">
          {!library.length&&<small>No available skills</small>}
          {library.map(skill=><label key={skill}>
            <input type="checkbox" checked={draft.skills.includes(skill)}
              onChange={e=>save({...draft,skills:e.target.checked?[...draft.skills,skill]:draft.skills.filter(v=>v!==skill)})}/>
            {skill}
          </label>)}
        </div>}
        {active&&draft.text.trim()&&<small>{steer?'Waiting for next tool step (current turn)':'Waiting for next user turn'}</small>}
        <small role="status">{receipt&&receipt.seq>beforeSend.current?deliveryLabel(String(receipt.delivery_target??''),String(receipt.receipt)):ack}</small>
      </div>
    </div>
  </>
}
