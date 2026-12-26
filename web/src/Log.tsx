import {useContext,useEffect,useState} from 'react'
import {api,UI,type Snapshot} from './api'
import {Button} from './Button'
type Message={seq:number;sender:string;recipient:string;body:string;created:number;status:string}
export function Log({snap}:{snap:Snapshot}){
  const ui=useContext(UI)
  const [agent,choose]=useState(''),[q,search]=useState(''),[rows,set]=useState<Message[]>([])
  const [more,show]=useState(false),[before,page]=useState(0)
  useEffect(()=>{
    let live=true
    const params=new URLSearchParams({agent,q,limit:'50'})
    if(before)params.set('before',String(before))
    const timer=setTimeout(()=>api<{messages:Message[];more:boolean}>('messages?'+params).then(result=>{
      if(!live)return
      set(old=>before?[...new Map([...old,...result.messages].map(m=>[m.seq,m])).values()]:result.messages)
      show(result.more)
    }).catch(e=>{if(live)ui.notice(e.message)}),150)
    return ()=>{live=false;clearTimeout(timer)}
  },[agent,q,before,snap.rev])
  return <>
    <div className="bar">
      <input placeholder="Search messages" aria-label="Search messages" value={q} onChange={e=>{page(0);search(e.target.value)}}/>
      <select aria-label="Filter agent" value={agent} onChange={e=>{page(0);choose(e.target.value)}}>
        <option value="">All agents</option>{Object.keys(snap.agents).map(id=><option key={id}>{id}</option>)}
      </select>
    </div>
    <div className="scroll ledger">
      {rows.map(m=><section key={m.seq}>
        <small>{new Date(m.created*1000).toLocaleTimeString()} · {m.status} · {m.body?.length??0} chars</small>
        <div className="bar"><strong>{m.sender} → {m.recipient}</strong>
          {[m.sender,m.recipient].filter(id=>snap.agents[id]).map(id=><Button key={id} word="Talk" label={'Talk to '+id} onClick={()=>ui.talk(id)}/>)}
        </div>
        <details><summary>{m.body?.slice(0,120)}</summary><pre>{m.body}</pre></details>
        {m.body?.match(/[\w./-]+\.(?:md|html|png|jpg|svg|diff|csv|txt)\b/g)?.map((p,i)=><Button key={i} word="Open" label={'Open '+p} onClick={()=>ui.file(p)}/>)}
      </section>)}
      {more&&rows.length>0&&<Button word="Older" label="Load older messages" onClick={()=>page(Math.min(...rows.map(m=>m.seq)))}/>}
    </div>
  </>
}
