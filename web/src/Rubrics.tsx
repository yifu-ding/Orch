import {useContext,useEffect,useRef,useState} from 'react'
import MindElixir,{type NodeObj} from 'mind-elixir'
import 'mind-elixir/style.css'
import {Button} from './Button'
import {activeCards,api,UI,uid,useTask,type Nodes,type Rubric,type Snapshot} from './api'

export function tree(nodes:Nodes,title:string,tags:Record<string,string[]>={}):NodeObj{
  function children(parent:string):NodeObj[]{
    return Object.values(nodes).filter(n=>n.parent===parent).sort((a,b)=>a.order-b.order)
      .map(n=>({id:n.id,topic:n.text,children:children(n.id),tags:tags[n.id]??[]}))
  }
  return {id:'orch-assignment',topic:title,children:children('')}
}
export function flatten(root:NodeObj,prior:Nodes){
  const result:Nodes=Object.create(null)
  function visit(node:NodeObj,parent:string){
    node.children?.forEach((child,order)=>{
      const id=child.id
      result[id]={...prior[id],id,text:child.topic,parent,order,done:prior[id]?.done??false}
      visit(child,id)
    })
  }
  visit(root,'')
  return result
}
export function Mind({data,changed,editable}:{data:NodeObj;changed:(root:NodeObj)=>void;editable:boolean}){
  const host=useRef<HTMLDivElement>(null),mind=useRef<MindElixir>(null)
  const listener=useRef(changed)
  listener.current=changed
  useEffect(()=>{
    const instance=new MindElixir({el:host.current!,direction:MindElixir.RIGHT,toolBar:false,contextMenu:false,
      keypress:true,allowUndo:true,editable,compact:true,newTopicName:'Criterion'})
    const error=instance.init({nodeData:data})
    if(error)throw error
    mind.current=instance
    instance.bus.addListener('operation',()=>listener.current(instance.getData().nodeData))
    return ()=>{instance.destroy();mind.current=null}
  },[editable])
  return <>
    <div className="bar">
      {editable&&<>
        <Button word="Child" label="Add child (Tab)" onClick={()=>mind.current?.addChild(mind.current.currentNode??mind.current.findEle(data.id))}/>
        <Button word="Sibling" label="Add sibling (Enter)" onClick={()=>mind.current?.insertSibling('after')}/>
        <Button word="Edit" label="Edit criterion (F2)" onClick={()=>mind.current?.beginEdit()}/>
        <Button word="Delete" label="Delete selected criteria" onClick={()=>mind.current?.removeNodes(mind.current.currentNodes)}/>
        <Button word="Undo" label="Undo edit" onClick={()=>mind.current?.undo()}/>
        <Button word="Redo" label="Redo edit" onClick={()=>mind.current?.redo()}/>
      </>}
      <Button word="Center" label="Center mind map" onClick={()=>mind.current?.toCenter()}/>
    </div>
    <div className="mind" ref={host}/>
  </>
}

export default function Rubrics({snap,id,visible}:{snap:Snapshot;id:string;visible:boolean}){
  const cards=activeCards(snap),ui=useContext(UI)
  const card=cards.find(c=>c.id===id)??cards[0]
  if(!card)return <p className="empty">Create an assignment to add criteria</p>
  const rubric=Object.values(snap.rubrics??{}).find(r=>r.assignment_id===card.id)
  return <>
    <select aria-label="Assignment rubric" value={card.id} onChange={e=>ui.rubric(e.target.value)}>
      {cards.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}
    </select>
    <Editor key={card.id} id={card.id} title={card.title} rubric={rubric} night={!!snap.settings?.night} visible={visible}/>
  </>
}

function Editor({id,title,rubric,night,visible}:{id:string;title:string;rubric?:Rubric;night:boolean;visible:boolean}){
  const ui=useContext(UI),{run,busy}=useTask()
  const [outline,toggle]=useState(()=>matchMedia('(max-width: 768px)').matches)
  const [selected,select]=useState(0),[reason,explain]=useState('')
  const [draft,edit]=useState<{base:number;nodes:Nodes}>()
  const versions=rubric?.versions??[],latest=versions.length
  const number=draft?.base??(selected||latest),version=versions[number-1]
  const nodes=draft?.nodes??version?.nodes??{}
  const stale=number!==latest,editable=!stale&&!busy
  const prior=versions[(version?.base_version??0)-1]?.nodes??{}
  const tags:Record<string,string[]>=Object.create(null)
  const verdicts=rubric?.verdicts?.filter(v=>v.rubric_version===number)??[]
  for(const [kind,ids] of Object.entries(version?.diff??{}))for(const key of ids)(tags[key]??=[]).push(kind)
  for(const v of verdicts)(tags[v.node_id]??=[]).push(v.verdict)
  const root=tree(nodes,title,tags)
  function update(next:Nodes){edit({nodes:next,base:number})}
  function add(parent:string){
    const key=uid()
    update({...nodes,[key]:{id:key,parent,order:Object.keys(nodes).length,text:'Criterion',done:false}})
  }
  function remove(key:string){
    const deleted=new Set([key])
    for(const id of deleted)for(const n of Object.values(nodes))if(n.parent===id)deleted.add(n.id)
    update(Object.fromEntries(Object.entries(nodes).filter(([k])=>!deleted.has(k))))
  }
  function rows(parent:NodeObj):React.ReactNode{
    return parent.children?.map(n=><div className="criterion" key={n.id}>
      <input aria-label={'Criterion '+n.id} readOnly={!editable} value={n.topic}
        onChange={e=>update({...nodes,[n.id]:{...nodes[n.id],text:e.target.value}})}/>
      <small>{n.tags?.join(' · ')}</small>
      {editable&&<div className="bar">
        <Button word="Child" label={'Add child to '+n.topic} onClick={()=>add(n.id)}/>
        <Button word="Delete" label={'Delete '+n.topic} onClick={()=>remove(n.id)}/>
      </div>}
      {rows(n)}
    </div>)
  }
  function submit(action:string){
    void run(async()=>{
      await api('rubrics',{action,assignment_id:id,reason,...(action==='edit'?{nodes,base_version:number}:{version:number})})
      edit(undefined);explain('');select(0);ui.refresh()
    })
  }
  return <div className="rubrics scroll">
    <div className="bar">
      <select aria-label="Rubric version" disabled={!!draft} value={number} onChange={e=>select(+e.target.value)}>
        {versions.map(v=><option key={v.rubric_version} value={v.rubric_version}>v{v.rubric_version} · {v.author}
          {v.rubric_version===rubric?.active_version?' · active':''}</option>)}
      </select>
      <Button word={outline?'Map':'Outline'} label="Toggle outline" onClick={()=>toggle(!outline)}/>
    </div>
    {version&&<details open={!!rubric?.pending_version}>
      <summary>Changes from v{version.base_version} · {version.night?'Night':'Day'}</summary>
      <p>{version.reason} {version.approved_by&&' · Approved by '+version.approved_by}</p>
      {Object.entries(version.diff??{}).map(([kind,ids])=>ids.map(key=><p key={kind+key}>
        <b>{kind}</b> {prior[key]?.text} {prior[key]&&version.nodes[key]?' → ':''}{version.nodes[key]?.text}
      </p>))}
      {verdicts.map((v,i)=><p key={i}>{v.critic} · {v.node_id} · {v.verdict} · {v.detail}</p>)}
    </details>}
    {stale&&draft&&<p role="alert">A newer version is available. Discard local edits to reload.</p>}
    {outline?<>{editable&&<Button word="Add" label="Add criterion" onClick={()=>add('')}/>}{rows(root)}</>:
      visible&&<Mind key={number} data={root} editable={!stale} changed={next=>update(flatten(next,nodes))}/>}
    <div className="approval">
      <input aria-label="Reason" placeholder="Reason for change" value={reason} onChange={e=>explain(e.target.value)}/>
      <div className="bar">
        {draft&&<><Button word="Save" label="Save rubric revision" disabled={!editable||(night&&!reason.trim())} onClick={()=>submit('edit')}/>
          <Button word="Discard" label="Discard local edits" onClick={()=>{edit(undefined);select(0)}}/></>}
        {!night&&!!number&&rubric?.pending_version===number&&<>
          <b>Day approval · v{number}</b>
          <Button word="Approve" label="Approve pending version" disabled={!!draft||busy} onClick={()=>submit('approve')}/>
          <Button word="Reject" label="Reject pending version" disabled={!!draft||busy} onClick={()=>submit('reject')}/>
        </>}
      </div>
    </div>
  </div>
}
