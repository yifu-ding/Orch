import {useContext,useEffect,useState} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {Command} from 'cmdk'
import {ArrowUp, Pencil, Trash, X} from 'lucide-react'
import {Button} from './Button'
import {api,UI,useTask,type Agent,type Choice} from './api'
import {nativeChatModelSearchMatcher,nativeChatModelSearchText} from './model-search'

export type Model=Choice & {id:string;label:string;provider:string;aliases:string[];tier:string;efforts:string[];
  available:boolean;legacy?:boolean;default_effort?:string;default_backup?:string[]|null}
type Skill={name:string;scope:string;description:string;source:string;path:string;editable:boolean;content?:string}

export function backups(old:string,next:string,list:string[],models:Model[],explicit?:string[]){
  const healthy=(id:string)=>models.find(m=>m.id===id)?.available!==false
  const remaining=list.filter(id=>id!==old)
  const rotated=healthy(old)?[old,...remaining]:
    [...remaining.filter(healthy),old,...remaining.filter(id=>!healthy(id))]
  const configured=models.find(m=>m.id===next)?.default_backup
  const order=explicit??(old===next?list:configured?.length?configured:rotated)
  return [...new Set(order.filter(id=>id&&id!==next))]
}
function resolve(c:Choice|undefined,models:Model[]){
  return c?.model_id||c?.id||models.find(m=>m.backend===c?.backend&&m.model===c?.model)?.id||c?.model||''
}

export function Models({agent,local,close}:{agent:Agent;local:boolean;close():void}){
  const ui=useContext(UI),{busy,run}=useTask()
  const [models,set]=useState<Model[]>([]),[skills,library]=useState<Skill[]>([])
  const [preview,previews]=useState<Record<string,string[]>>({})
  const [search,filter]=useState(''),[picked,pick]=useState(''),[effort,level]=useState(agent.choice?.effort??'')
  const [explicit,order]=useState<string[]>(),[active,toggle]=useState(agent.skills??[])
  const [editing,edit]=useState<Partial<Skill>>(),[error,warn]=useState('')
  const [legacy,include]=useState(false)
  const load=()=>api<{skills:Skill[]}>('skills').then(r=>library(r.skills))
  useEffect(()=>{
    api<{models:Model[];backup_preview?:Record<string,string[]>}>('models').then(r=>{set(r.models);previews(r.backup_preview??{})}).catch(e=>warn(e.message))
    if(!local)load().catch(e=>warn(e.message))
  },[local])
  const current=resolve(agent.choice,models),primary=picked||current
  const selected=models.find(m=>m.id===primary)
  const list=backups(current,primary,(agent.choices??[]).slice(1).map(c=>resolve(c,models)),models,explicit??preview[primary])
  const match=nativeChatModelSearchMatcher(search)
  const rows=models.filter(m=>(!local||m.backend===agent.choice?.backend)&&(!m.legacy||legacy||search)&&
    (!match||match(nativeChatModelSearchText([m.id,m.label,m.model,m.backend,m.provider,m.tier,...(m.aliases??[])]))))
  const perform=(work:()=>Promise<unknown>)=>run(async()=>{
    warn('')
    try{await work()}catch(e){warn((e as Error).message)}
  })
  return <Dialog.Root open onOpenChange={v=>{if(!v)close()}}>
    <Dialog.Portal><Dialog.Overlay className="shade"/><Dialog.Content className="dialog" aria-describedby={undefined}>
      <div className="bar"><Dialog.Title>Model configuration · {agent.id}</Dialog.Title>
        <Button icon={X} label="Close configuration" onClick={close}/></div>
      {error&&<p role="alert">{error}</p>}
      <div className="scroll">
        <Command shouldFilter={false} label="Models">
          <Command.Input placeholder={local?'Search current harness':'Search all harnesses'} value={search} onValueChange={filter}/>
          <Command.List>
            <Command.Empty>No matching models</Command.Empty>
            {rows.map(m=><Command.Item key={m.id} value={m.id} disabled={m.available===false}
              onSelect={()=>{pick(m.id);level(m.effort||m.default_effort||'')}}>
              <strong>{primary===m.id?'✓ ':''}{m.label||m.model}</strong>
              <small>{m.backend} · {m.tier} {m.available===false?' · unavailable':''}</small>
            </Command.Item>)}
          </Command.List>
        </Command>
        <label><input type="checkbox" checked={legacy} onChange={e=>include(e.target.checked)}/> Include legacy models</label>
        <div className="bar"><b>{primary}</b>
          <label>Effort <select value={effort} onChange={e=>level(e.target.value)}>
            {[...new Set([effort,...(selected?.efforts??[])])].map(v=><option key={v} value={v}>{v||'Default'}</option>)}
          </select></label>
        </div>
        <h2>Backup order</h2>
        <ol>{list.map((id,i)=><li className="bar" key={id}>{i+1}. {id}
          {!local&&<>
            <Button icon={ArrowUp} label={'Promote '+id} disabled={!i} onClick={()=>{
              const next=[...list];next.splice(i,1);next.splice(i-1,0,id);order(next)
            }}/>
            <Button icon={X} label={'Remove '+id} onClick={()=>order(list.filter(v=>v!==id))}/>
          </>}
        </li>)}</ol>
        {!local&&<>
          <select aria-label="Add backup" value="" onChange={e=>order([...list,e.target.value])}>
            <option value="" disabled>Add backup</option>
            {models.filter(m=>m.id!==primary&&!list.includes(m.id)).map(m=><option value={m.id} key={m.id}>{m.id}</option>)}
          </select>
          <h2>Skill library</h2>
          <p>Active · {active.join(', ')||'None'}</p>
          {agent.unresolved_skills?.length?<p role="alert">Unresolved · {agent.unresolved_skills.join(', ')}</p>:null}
          {skills.map(skill=>{
            const {name,scope,editable}=skill
            const shadowed=scope==='global'&&skills.some(s=>s.scope==='project'&&s.name===name)
            return <div className="skill" key={scope+skill.path+name}>
              <label><input type="checkbox" disabled={shadowed} checked={!shadowed&&active.includes(name)}
                onChange={e=>toggle(e.target.checked?[...active,name]:active.filter(n=>n!==name))}/> {name}
                <small> {scope} · {skill.source} {shadowed&&' · overridden by project'}</small>
              </label>
              {editable&&['project','global'].includes(scope)&&<>
                <Button icon={Pencil} label={'Edit '+scope+' '+name} onClick={()=>perform(async()=>{
                  const content=skill.content??(await api<{content:string}>('file?path='+encodeURIComponent(skill.path))).content
                  if(content==null)throw Error('Skill content unavailable')
                  edit({...skill,content})
                })}/>
                <Button icon={Trash} label={'Delete '+scope+' '+name} onClick={()=>perform(async()=>{
                  if(!window.confirm('Delete '+scope+' skill '+name+'?'))return
                  await api('skills?'+new URLSearchParams({scope,name}),undefined,'DELETE')
                  await load();edit(undefined);ui.refresh()
                })}/>
              </>}
              <small>{skill.description}</small>
            </div>
          })}
          <Button word="New" label="New skill" onClick={()=>edit({scope:'project',content:''})}/>
          {editing&&<fieldset>
            <select aria-label="Skill scope" disabled={!!editing.path} value={editing.scope} onChange={e=>edit({...editing,scope:e.target.value})}>
              <option value="project">Project</option><option value="global">Global</option>
            </select>
            <input aria-label="Skill name" placeholder="Name" disabled={!!editing.path} value={editing.name??''} onChange={e=>edit({...editing,name:e.target.value})}/>
            <input aria-label="Skill description" placeholder="Description" value={editing.description??''} onChange={e=>edit({...editing,description:e.target.value})}/>
            <label>Import SKILL.md
              <input type="file" accept=".md,text/markdown" onChange={e=>{
                const file=e.target.files?.[0]
                if(file)void perform(async()=>edit({...editing,content:await file.text()}))
              }}/>
            </label>
            <textarea aria-label="Skill content" value={editing.content} onChange={e=>edit({...editing,content:e.target.value})}/>
            <Button word="Save" label="Save skill" disabled={busy||!editing.name||!editing.content}
              onClick={()=>perform(async()=>{
                const {scope,name,description='',content}=editing
                await api('skills',{scope,name,description,content})
                await load();edit(undefined);ui.refresh()
              })}/>
          </fieldset>}
        </>}
      </div>
      <Button word="Apply" label="Apply model configuration" disabled={busy||!selected||selected.available===false}
        onClick={()=>perform(async()=>{
          await ui.command('SwitchModel',{agent:agent.id,model:primary,effort,...(!local&&{backups:list,skills:active})})
          close()
        })}/>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>
}
