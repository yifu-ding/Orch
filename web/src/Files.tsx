import {useCallback,useContext,useEffect,useRef,useState} from 'react'
import {createPatch} from 'diff'
import {ExternalLink,FolderOpen,Pencil,Trash,X} from 'lucide-react'
import {api,ApiError,UI,uid,useDraft,useTask,type Snapshot} from './api'
import {Button} from './Button'
import {selectedText,batch,locationOf,type Anchor,type Note} from './review'
import {CSV,Figure,Lines,MarkdownReview,raw} from './Preview'

type Doc={path:string;kind:string;sha256:string;content?:string;diff?:string;mtime:number}
type FileEntry={path:string;special?:string;mtime:number}
type Request={path:string}
type Tab={path:string;doc?:Doc;text?:string;conflict?:{content:string;sha:string}}
const dirty=(tab:Tab)=>tab.doc&&tab.text!==tab.doc.content

export default function Files({snap,request,visible}:{snap:Snapshot;request?:Request;visible:boolean}){
  const ui=useContext(UI),{busy,run}=useTask()
  const [tabs,set]=useState<Tab[]>([]),[path,choose]=useState('')
  const [mode,show]=useState('Preview'),[picker,pick]=useState(!request)
  const [query,search]=useState(''),[files,list]=useState<FileEntry[]>([])
  const [error,warn]=useState('')
  const [notes,update,ready]=useDraft<Note[]>('review:'+snap.run.id,[])
  const [anchor,comment]=useState<Anchor>(),[text,write]=useState(''),[editing,edit]=useState('')
  const agents=Object.values(snap.agents).filter(a=>['manager','worker','critic'].includes(a.role))
  const [recipient,route]=useState(agents.find(a=>a.role==='manager')?.id||agents[0]?.id||'')
  const tab=tabs.find(t=>t.path===path),doc=tab?.doc
  const documentRef=useRef<HTMLDivElement>(null)
  const latest=useRef(0)
  const patch=useCallback((key:string,changes:Partial<Tab>)=>set(old=>old.map(t=>t.path===key?{...t,...changes}:t)),[])
  const open=useCallback((key:string)=>{
    choose(key);show('Preview');pick(false);warn('')
    set(old=>old.some(t=>t.path===key)?old:[...old,{path:key}])
  },[])
  useEffect(()=>{if(request?.path)open(request.path)},[request,open])
  useEffect(()=>{
    if(!visible)return
    let live=true
    const timer=setTimeout(()=>api<{files:FileEntry[]}>('files?q='+encodeURIComponent(query)).then(r=>{
      if(live)list(r.files)
    }).catch(e=>{if(live)warn(e.message)}),120)
    return ()=>{live=false;clearTimeout(timer)}
  },[visible,query,snap.rev])
  const reload=useCallback(async(key:string)=>{
    const generation=++latest.current
    try{
      const result=await api<Doc>('file?path='+encodeURIComponent(key))
      if(generation===latest.current){patch(key,{doc:result,text:result.content,conflict:undefined});warn('')}
    }catch(e){if(generation===latest.current)warn(e instanceof Error?e.message:String(e))}
  },[patch])
  useEffect(()=>{if(path&&!doc)void reload(path)},[path,doc,reload])
  useEffect(()=>{
    if(!tabs.some(dirty))return
    const protect=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=true}
    window.addEventListener('beforeunload',protect)
    return ()=>window.removeEventListener('beforeunload',protect)
  },[tabs])
  function close(t:Tab){
    if(dirty(t)&&!window.confirm('Discard unsaved changes to '+t.path+'?'))return
    const next=tabs.filter(tab=>tab!==t)
    set(next)
    if(t.path===path){
      const other=next.at(-1)
      if(other)open(other.path)
      else {choose('');pick(true)}
    }
  }
  function save(){
    if(!doc||!tab)return
    void run(async()=>{
      try{
        const saved=await api<{sha256:string}>('file-save',{path,content:tab.text,expected_sha256:doc.sha256})
        patch(path,{doc:{...doc,sha256:saved.sha256,content:tab.text,mtime:0,diff:undefined},conflict:undefined})
        show('Preview');ui.refresh();ui.notice('Saved '+path)
      }catch(e){
        if(!(e instanceof ApiError)||e.status!==409)throw e
        patch(path,{conflict:{content:e.detail.current_content,sha:e.detail.current_sha256}})
        show('Diff')
      }
    })
  }
  function deliver(stage:boolean){
    const message=batch(notes)
    void run(async()=>{
      if(stage)ui.talk(recipient,message)
      else await ui.command('Chat',{agent:recipient,text:message,delivery:'send_next'})
      update([])
    })
  }
  const changed=!!doc?.mtime&&files.some(f=>f.path===path&&f.mtime>doc.mtime)
  const source=tab?.text??doc?.diff??''
  return <>
    <div className="bar files">
      <Button icon={FolderOpen} label="Workspace files" active={picker} onClick={()=>pick(!picker)}/>
      {tabs.map(t=><div key={t.path} className="chip">
        <a href={'?review='+encodeURIComponent(t.path)} title={t.path} aria-current={path===t.path?'page':undefined}
          onClick={e=>{e.preventDefault();open(t.path)}}>{dirty(t)?'● ':''}{t.path.split('/').at(-1)}</a>
        <Button icon={X} label={'Close '+t.path} onClick={()=>close(t)}/>
      </div>)}
    </div>
    {error&&<p role="alert">{error}</p>}
    {picker&&<div className="picker scroll">
      <input aria-label="Search files" placeholder="Search workspace" value={query} onChange={e=>search(e.target.value)}/>
      {files.map(f=><a key={f.path} href={'?review='+encodeURIComponent(f.path)}
        onClick={e=>{e.preventDefault();open(f.path)}}>{f.path}</a>)}
    </div>}
    {tab&&<>
      <div className="bar">
        <Button icon={ExternalLink} label="Open in new tab" onClick={()=>window.open('?review='+encodeURIComponent(path),'_blank','noopener')}/>
        <Button word="Preview" label="Preview file" active={mode==='Preview'} onClick={()=>show('Preview')}/>
        {doc?.content!=null&&<>
          {['Source','Diff','Edit'].map(m=><Button key={m} word={m} label={m+' file'} active={m===mode} onClick={()=>show(m)}/>)}
          {dirty(tab)&&<Button word="Save" label="Save file" disabled={busy||!!tab.conflict} onClick={save}/>}
        </>}
        <Button word="Note" label="Comment on file" onClick={()=>comment({path,mode,quote:selectedText(documentRef.current)||path})}/>
      </div>
      {(tab.conflict||!!changed||error)&&<div className="bar">
        {(tab.conflict||!!changed)&&<p role="alert">File changed on disk. Your edits are preserved.</p>}
        <Button word="Reload" label="Reload from disk" onClick={()=>{
          if(!dirty(tab)||window.confirm('Discard local changes?')){show('Preview');void reload(path)}
        }}/>
        {tab.conflict?.sha&&doc&&<Button word="Merge" label="Keep local text against latest revision for manual merge" onClick={()=>{
          patch(path,{doc:{...doc,content:tab.conflict!.content,sha256:tab.conflict!.sha},conflict:undefined});show('Edit')
        }}/>}
      </div>}
      <div ref={documentRef} className="scroll document" key={path}>
        {!doc?(!error&&'Loading…'):mode==='Edit'?
          <textarea aria-label="Edit contents" value={source} spellCheck={false} onChange={e=>patch(path,{text:e.target.value})}/>:
          mode==='Diff'||mode==='Source'||doc.kind==='diff'?
            <Lines key={mode} path={path} comment={comment} mode={mode==='Source'?'Source':'Diff'}
              text={mode==='Diff'?(dirty(tab)||tab.conflict?createPatch(path,tab.conflict?.content??doc.content??'',source):
                doc.diff??(doc.kind==='diff'?source:'No changes')):source}/>:
          doc.kind==='markdown'?<MarkdownReview {...{path,notes,comment}} text={source}/>:
          doc.kind==='image'?<Figure {...{path,notes,comment}} image={path}/>:
          doc.kind==='html'?<iframe title="Sandboxed HTML preview" sandbox="allow-scripts" referrerPolicy="no-referrer" src={raw(path)}/>:
          doc.kind==='csv'?<CSV text={source}/>:
          doc.kind==='binary'?<a href={raw(path)} download>Download</a>:
          <Lines {...{path,comment}} text={source} mode="Source"/>}
      </div>
    </>}
    {anchor&&<div className="note">
      <small>{locationOf(anchor)}</small>
      <textarea autoFocus aria-label="Review comment" value={text} onChange={e=>write(e.target.value)}/>
      <div className="bar">
        <Button word="Add" label="Save comment" disabled={!ready||busy||!text.trim()} onClick={()=>{
          const note={...anchor,text,id:editing||uid()}
          update(editing?notes.map(n=>n.id===editing?note:n):[...notes,note]);comment(undefined);write('');edit('')
        }}/>
        <Button word="Cancel" label="Cancel comment" onClick={()=>{comment(undefined);write('');edit('')}}/>
      </div>
    </div>}
    {!!notes.length&&<div className="batch">
      <details><summary>{notes.length} comments</summary>
        {notes.map(n=><div key={n.id} className="bar">
          <span>{locationOf(n)} · {n.text}</span>
          <Button icon={Pencil} label="Edit comment" onClick={()=>{comment(n);edit(n.id);write(n.text)}}/>
          <Button icon={Trash} label="Remove comment" disabled={busy} onClick={()=>update(notes.filter(x=>x!==n))}/>
        </div>)}
      </details>
      <div className="bar">
        <select aria-label="Route comments" value={recipient} onChange={e=>route(e.target.value)}>
          {agents.map(a=><option key={a.id}>{a.id}</option>)}
        </select>
        <Button word="Stage" label="Stage in Talk composer" disabled={!recipient||busy} onClick={()=>deliver(true)}/>
        <Button word="Send" label={'Send '+notes.length+' comments'} disabled={!recipient||busy} onClick={()=>deliver(false)}/>
      </div>
    </div>}
  </>
}
