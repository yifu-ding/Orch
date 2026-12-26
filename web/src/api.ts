import {createContext, useContext, useEffect, useRef, useState} from 'react'
import type {Status} from './stream'
import {loadDraft, saveDraft} from './persistence'

export type Choice = {id?:string; model_id?:string; backend:string; model:string; effort:string}
export type Agent = Partial<Status> & {
  lifecycle?:string; mirror_group?:string
  id:string; role:string; choice?:Choice; choices?:Choice[]; tier?:string; detached?:boolean
  worker_only?:boolean; skills?:string[]; unresolved_skills?:string[]; jobs?:string[]
  caps?:{inserts_while_writing?:boolean}; cancel_turn?:string; cancel_unavailable?:string
  waiting?:number; context_usage_pct?:number; compact_pending?:boolean
}
export type Gate = {id:string; kind:string; agent:string; text:string; options?:string[];
  recommended?:number|null; answerer?:string; closed?:number; resolution?:string}
export type Card = {id:string; title:string; kind?:string; status?:string; order:number; description?:string
  assignees?:string[]; artifacts?:string[]; rubric_id?:string; flow_after?:string[]|null; milestone_id?:string}
export type BoardData = {items:Record<string,Card>; flow_revision:string}
export type Criterion = {id:string; parent:string; text:string; order:number; done:boolean}
export type Nodes = Record<string,Criterion>
export type Rubric = {assignment_id:string; active_version:number; pending_version:number
  versions:{rubric_version:number; nodes:Nodes; diff:Record<string,string[]>; author:string; night:boolean
    reason:string; approved_by?:string; base_version:number}[]
  verdicts?:{rubric_version:number; node_id:string; verdict:string; critic:string; detail:string}[]}
export type Snapshot = {run:{id:string;project?:string;run_dir?:string}; agents:Record<string,Agent>
  mirror_groups?:Record<string,MirrorGroup>
  rev?:number; paused?:boolean; settings?:{night?:boolean;delegated_review?:boolean}
  turns?:Record<string,{started:number;reply?:{split_summary?:{phrase:string}}}>
  gates?:Record<string,Gate>; discussions?:Record<string,{phase:string;question_ids?:string[]}>
  jobs?:Record<string,{command:string;agent:string;ended?:number}>
  work_board?:BoardData; rubrics?:Record<string,Rubric>; milestone_mode?:string; milestones_error?:string
  milestones?:{id:string;title:string;status:string;summary:string}[]; golden?:{path:string};task_board?:{path:string}}
export type Result = {ok:boolean; shown?:string; data?:{mirror_id?:string;worker_ids?:string[];receipt?:string;delivery_target?:string}}
export class ApiError extends Error {
  status:number
  detail:Record<string,string>
  constructor(status:number, detail:Record<string,string>) {
    super(detail.error || detail.shown || 'Request failed ('+status+')')
    this.status=status
    this.detail=detail
  }
}
export function apiUrl(path:string):string {
  const base=typeof location!=='undefined'?location.pathname.replace(/[^/]*$/,''):'/'
  return (base.endsWith('/')?base:base+'/')+'api/'+path.replace(/^\/+/,'')
}
export async function api<T>(path:string, body?:object, method=body?'POST':'GET'):Promise<T> {
  const response=await fetch(apiUrl(path),{method,headers:body?{'Content-Type':'application/json'}:undefined,
    body:body && JSON.stringify(body),cache:'no-store'})
  const data=response.status===204?{}:await response.json()
  if (!response.ok || data?.ok===false) throw new ApiError(response.status,data)
  return data
}
export const uid=()=> Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('')
export type Actions = {
  command:(type:string,fields?:object)=>Promise<Result>
  refresh:()=>void; notice:(text:string)=>void
  file:(path:string)=>void; rubric:(id?:string)=>void; talk:(id:string,text?:string)=>void
  model:(agent:Agent,local?:boolean)=>void; board:()=>void
}
export const UI=createContext<Actions>(null!)
export function useTask(){
  const {notice}=useContext(UI)
  const [busy,setBusy]=useState(false)
  const lock=useRef(false)
  return {busy,run:async(work:()=>Promise<unknown>)=>{
    if(lock.current)return
    lock.current=true
    setBusy(true)
    try {await work()} catch(e){notice((e as Error).message)}
    finally {lock.current=false;setBusy(false)}
  }}
}

// Mount the draft owner with a run- and agent-specific React key.
export function useDraft<T>(key:string, initial:T){
  const [value,set]=useState(initial)
  const [ready,loaded]=useState(false)
  const {notice}=useContext(UI)
  useEffect(()=>{
    let live=true
    loadDraft(key).then(saved=>{if(live && saved!=null)set(saved)})
      .catch(()=>notice('Draft storage unavailable')).finally(()=>{if(live)loaded(true)})
    return ()=>{live=false}
  },[key,notice])
  function update(next:T){
    set(next)
    void saveDraft(key,next).catch(()=>notice('Draft could not be saved on this device'))
  }
  return [value,update,ready] as const
}
export const activeCards=(s:Snapshot)=>Object.values(s.work_board?.items??{}).filter(a=>a.status!=='dropped').sort((a,b)=>a.order-b.order)
export const questions=(s:Snapshot)=>Object.values(s.gates??{}).filter(g=>g.kind==='question'&&!g.closed&&
  !g.resolution&&g.answerer!=='manager' && (s.agents[g.agent]?.role==='manager'||g.agent==='manager'))

export type MirrorCandidate = {
  worker_id:string; critic_id:string; model:string; effort:string
  branch:string; worktree:string; worktree_rel:string; base_commit:string; head_commit:string
  changed_files:string[]; diff_stat:string; worker_output:string; critic_output:string
  status:'armed'|'running'|'reviewing'|'completed'|'failed'|'selected'|'retired'|'deleted'
  started_at:number; completed_at:number; deleted_at:number
}
export type MirrorGroup = {
  id:string; base_worker:string; assignment_id:string; task_ref:string
  worker_ids:string[]; critic_ids:string[]; review_enabled:boolean
  status:'armed'|'running'|'awaiting_selection'|'selected'|'cancelled'
  rounds_remaining:number; instruction:string; critic_instructions:string
  candidates:Record<string,MirrorCandidate>; winner_id:string; selection_reason:string; selected_by:string
  created_at:number; started_at:number; completed_at:number; selected_at:number
}
