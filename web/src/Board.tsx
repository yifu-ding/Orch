import {useContext,useState} from 'react'
import {FileText, GripVertical, Network, Pencil} from 'lucide-react'
import {Button} from './Button'
import {activeCards,api,ApiError,UI,useTask,type Card,type Snapshot} from './api'

type Edges=Record<string,string[]>
type Mode='before'|'after'|'parallel'
// zihao-jing/Orch PR 7 taskflow.js, with the controller's implicit parallel lanes.
export function dependencies(items:Card[]){
  const edges:Edges=Object.create(null)
  let active:string[]=[],previous:string[]=[],peer=''
  for(const item of items){
    let inherited=previous
    if(item.kind==='parallel'&&peer){
      if(!active.length)active=[peer]
      inherited=edges[peer]
      active.push(item.id)
    }else if(item.status==='current')active.push(item.id)
    else{
      inherited=active.length?active:previous
      previous=[item.id];active=[]
    }
    edges[item.id]=[...(item.flow_after??inherited)]
    peer=item.id
  }
  return edges
}
export function stages(ids:string[],after:Edges){
  const remaining=new Set(ids),level=new Map<string,number>(),groups:string[][]=[]
  while(remaining.size){
    const ready=ids.filter(id=>remaining.has(id)&&after[id].every(p=>level.has(p)))
    if(!ready.length)throw Error('Missing dependency or circular flow')
    for(const id of ready){
      const n=Math.max(-1,...after[id].map(p=>level.get(p)!))+1
      ;(groups[n]??=[]).push(id)
      level.set(id,n);remaining.delete(id)
    }
  }
  return groups
}
export function moveStage(ids:string[],after:Edges,source:string,target:string,mode:Mode){
  if(source===target)return {ids,after}
  const peers=stages(ids,after).find(g=>g.includes(target))
  if(!peers||!ids.includes(source))throw Error('Assignment removed. Reload the board.')
  const edges=Object.fromEntries(ids.map(id=>[id,[...after[id]]]))
  const parallel=mode==='parallel'
  const slots=parallel&&peers.includes(source)?peers:ids
  if(slots===ids){
    // Bypass only incident edges. Rebuilding all columns would join independent lanes.
    for(const id of ids)if(edges[id].includes(source)){
      const rest=edges[id].filter(p=>p!==source)
      edges[id]=[...rest,...edges[source].filter(p=>!rest.some(r=>r===p||edges[r].includes(p)))]
    }
    if(mode==='before'){
      edges[source]=edges[target];edges[target]=[source]
    }else{
      edges[source]=parallel?[...edges[target]]:[target]
      for(const id of ids)if(id!==source)
        edges[id]=edges[id].flatMap(p=>p!==target?[p]:parallel?[target,source]:[source])
    }
  }
  const order=slots.filter(id=>id!==source)
  order.splice(order.indexOf(target)+Number(mode!=='before'),0,source)
  let i=0
  const sorted=ids.map(id=>slots.includes(id)?order[i++]:id)
  stages(sorted,edges)
  return {ids:sorted,after:edges}
}

export function Board({snap}:{snap:Snapshot}){
  const ui=useContext(UI),{busy,run}=useTask()
  const items=activeCards(snap),byId=snap.work_board?.items??{}
  const revision=snap.work_board?.flow_revision
  const [moving,move]=useState<{id:string;revision?:string}>()
  const [preview,show]=useState<ReturnType<typeof moveStage>>()
  const [editing,edit]=useState<Partial<Card>>()
  const [error,warn]=useState('')
  const ids=items.map(c=>c.id),edges=dependencies(items)
  const graph=preview??{ids,after:edges}
  let groups:string[][]
  try {groups=stages(graph.ids,graph.after)} catch(e){return <p role="alert">{String(e)}</p>}
  const coords=new Map<string,{x:number;y:number}>()
  groups.forEach((group,col)=>group.forEach((id,row)=>coords.set(id,{x:col*254,y:row*222})))
  function reset(){move(undefined);show(undefined)}
  function submit(body:object){
    void run(async()=>{
      warn('')
      try{await api('assignments',body);edit(undefined);ui.refresh()}
      catch(e){
        if(e instanceof ApiError&&(e.status===409||/revision|stale/i.test(e.message))){
          warn('Board changed. Review the refreshed flow and retry.');ui.refresh()
        }else throw e
      }finally{reset()}
    })
  }
  function place(target:string,mode:Mode){
    if(!moving||moving.id===target)return
    if(moving.revision!==revision){warn('Board changed. Select the assignment again.');reset();ui.refresh();return}
    show(moveStage(ids,edges,moving.id,target,mode))
    submit({action:'move',id:moving.id,target_id:target,mode,flow_revision:moving.revision})
  }
  return <>
    <div className="bar">
      <Button word="New" label="New assignment" onClick={()=>edit({title:''})}/>
      {moving?<><span>Move {moving.id}</span><Button word="Cancel" label="Cancel move" onClick={reset}/></>:<small>Drag a card or select Move</small>}
    </div>
    {error&&<p role="alert">{error}</p>}
    {editing&&<div className="bar">
      <input aria-label="Assignment title" value={editing.title} placeholder="Assignment title" onChange={e=>edit({...editing,title:e.target.value})}/>
      <textarea aria-label="Description" value={editing.description??''} onChange={e=>edit({...editing,description:e.target.value})}/>
      <Button word="Save" label="Save assignment" disabled={!editing.title?.trim()||busy}
        onClick={()=>submit({action:'upsert',id:editing.id,title:editing.title,description:editing.description})}/>
      <Button word="Cancel" label="Cancel edit" onClick={()=>edit(undefined)}/>
    </div>}
    <div className="scroll">
      <div className="flow" style={{width:groups.length*254,height:Math.max(1,...groups.map(g=>g.length))*222}}>
        <svg width="100%" height="100%" aria-label="Assignment dependencies">
          {graph.ids.flatMap(id=>graph.after[id].map(p=>{
            const a=coords.get(p)!,b=coords.get(id)!
            return <path key={JSON.stringify([p,id])} data-edge={p+'→'+id}
              d={`M${a.x+218} ${a.y+98} C${a.x+244} ${a.y+98} ${b.x-26} ${b.y+98} ${b.x} ${b.y+98}`}/>
          }))}
        </svg>
        {graph.ids.map(id=>{
          const c=byId[id],pos=coords.get(id)!
          const start=()=>{move({id,revision});warn('')}
          return <section key={id} className="card" data-moving={moving?.id===id} style={{left:pos.x,top:pos.y}}
            draggable={!busy} onDragStart={e=>{e.dataTransfer.setData('text/plain',id);start()}}
            onDragEnd={()=>move(undefined)} onDragOver={e=>e.preventDefault()}
            onDrop={e=>{e.preventDefault();const r=e.currentTarget.getBoundingClientRect()
              const x=(e.clientX-r.left)/r.width
              place(id,x<.33?'before':x>.67?'after':'parallel')}}>
            <div className="bar"><Button icon={GripVertical} label={'Move '+id} onClick={start}/>
              <small>{id} · {c.status}</small><Button icon={Pencil} label={'Edit '+id} onClick={()=>edit(c)}/></div>
            <strong>{c.title}</strong><p>{c.assignees?.join(', ')} {c.description}</p>
            {moving&&moving.id!==id?<div className="targets">
              {(['before','parallel','after'] as const).map(mode=><span key={mode} onDragOver={e=>e.preventDefault()}
                onDrop={e=>{e.preventDefault();e.stopPropagation();place(id,mode)}}>
                <Button word={mode} label={'Move '+moving.id+' '+mode+' '+id} onClick={()=>place(id,mode)}/>
              </span>)}</div>:<div className="bar">
              <Button icon={Network} label={'Open rubric for '+id} onClick={()=>ui.rubric(id)}/>
              {c.artifacts?.map(path=><Button key={path} icon={FileText} label={'Open '+path} onClick={()=>ui.file(path)}/>)}
            </div>}
          </section>
        })}
      </div>
    </div>
  </>
}
