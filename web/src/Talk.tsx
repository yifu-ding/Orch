import {selectedText} from './review'
import {UI} from './api'
import { useContext, useState, useLayoutEffect, useMemo, useRef } from 'react'
import { defaultRangeExtractor } from '@tanstack/react-virtual'
import { ArrowDown } from 'lucide-react'
import { Button } from './Button'
import { useNativeChatTranscriptWindow } from './use-native-chat-transcript-window'
import { useNativeChatToolRunWindow } from './use-native-chat-tool-run-window'
import type { Item, State } from './structured-agent-session-reducer'

type Tool = {key: string; item: Item}
type Slot = {key: string; item: Item; tools?: Tool[]}

export function slotsOf(state: State) {
  const slots: Slot[] = []
  const calls=new Map<string,number>()

  for (const item of state.items) {
    const key = JSON.stringify([state.cursor?.epoch, item.seq])
    if (item.type === 'tool_start' || item.type === 'tool_end') {
      const turn = item.turn_id || key
      const last = slots.at(-1)
      let tools = last?.item.turn_id === item.turn_id ? last?.tools : undefined
      if (!tools) {
        calls.clear()
        tools = []
        slots.push({key, item, tools})
      }
      const callKey = item.tool_id ? JSON.stringify([turn,item.tool_id]) : key
      const start = item.type === 'tool_end' && item.tool_id ? calls.get(callKey)??-1 : -1
      if (start >= 0) {
        const prior=tools[start].item
        tools[start]={key:callKey,item:{...prior,...item,call:item.call||prior.call,label:item.label||prior.label}}
      }
      else {
        calls.set(callKey,tools.length)
        tools.push({key:callKey,item})
      }
    } else {
      const last=slots.at(-1)
      if(last && item.block_id && ['text','thinking'].includes(item.type) && last.item.type===item.type &&
         last.item.turn_id===item.turn_id && last.item.block_id===item.block_id){
        last.item={...last.item,text:(last.item.text??'')+(item.text??'')}
      } else slots.push({key,item})
    }
  }
  return slots
}

export function ToolRun({rows}: {rows: Tool[]}) {
  const ref = useRef<HTMLDivElement>(null)
  const expanded = rows.length > 20
  const view = useNativeChatToolRunWindow({rows, getScrollElement: () => ref.current,
    isVisible: true, drawsEveryRow: !expanded, enabled: expanded, rangeExtractor: defaultRangeExtractor})
  return <div className="tools" data-virtual={expanded} ref={ref}>
    <div style={{position:'relative', height:expanded ? view.totalSize : undefined}}>
      {view.drawn.map(({index, start}) => {
        const {key, item} = rows[index]
        return <div key={key} data-index={index} ref={expanded ? view.measureRow : undefined}
          style={expanded ? {position:'absolute', width:'100%', top:start} : undefined}>
          <ToolOutput item={item}/>
        </div>
      })}
    </div>
  </div>
}

export function Talk({state, scroll, append}: {append(text:string):void; state: State; scroll(top: number, end: boolean, selected: boolean): void}) {
  const slots = useMemo(() => slotsOf(state), [state.items, state.cursor?.epoch])
  const keys = useMemo(() => slots.map(s => s.key), [slots])
  const {scrollRef, total, virtualItems, measureRow} = useNativeChatTranscriptWindow(keys, state.browsing, state.scrollTop)
  useLayoutEffect(() => {
    const el = scrollRef.current!
    function update() {
      scroll(el.scrollTop, el.scrollHeight - el.clientHeight - el.scrollTop < 3, !!selectedText(el))
    }
    el.addEventListener('scroll', update)
    document.addEventListener('selectionchange', update)
    return () => {
      el.removeEventListener('scroll', update)
      document.removeEventListener('selectionchange', update)
    }
  }, [scroll, scrollRef])
  return <>
    <div ref={scrollRef} className="transcript">
      {!slots.length && <p className="empty">No conversation yet</p>}
      <div style={{height: total, position: 'relative'}}>
        {virtualItems.map(({index, start}) => {
          const {item, tools, key} = slots[index]
          return <article key={key} ref={measureRow} data-index={index} style={{top:start}}>
            <small>{tools ? 'Tools' : item.type.replaceAll('_',' ')}</small>
            {tools ? <details open><summary>{tools.length} calls</summary><ToolRun rows={tools}/></details> : <Message item={item} append={append}/>}
          </article>
        })}
      </div>
    </div>
    {state.browsing && <div className="latest"><Button icon={ArrowDown} label="Jump to latest"
      onClick={() => { scrollRef.current!.scrollTop = total; scroll(total, true, !!selectedText(scrollRef.current)) }}/></div>}
  </>
}

export function ToolOutput({item}:{item:Item}){
  const [full,set]=useState<string>(),[error,warn]=useState(''),[busy,wait]=useState(false)
  async function hydrate(){
    wait(true)
    try{
      const r=await fetch('/api/blob/'+encodeURIComponent(String(item.blob_sha256)))
      if(!r.ok)throw Error('Output unavailable')
      set(await r.text());warn('')
    }catch(e){warn(String(e))}finally{wait(false)}
  }
  return <details><summary>{String(item.label||item.tool||item.type)} · {String(item.status||item.type)}
    {item.duration_ms!=null&&' · '+item.duration_ms+' ms'}</summary>
    <pre>{String(item.call||'')}</pre><pre>{full??item.output_head??item.text}</pre>
    {!!item.blob_sha256&&full===undefined&&<Button word="Full" label="Show full output" disabled={busy} onClick={hydrate}/>}
    {error&&<span role="alert">{error}</span>}
  </details>
}

export function Message({item,append}:{item:Item;append(text:string):void}){
  const ui=useContext(UI)
  const message=useRef<HTMLDivElement>(null)
  const reminders=Array.isArray(item.reminders)?[...item.reminders]:[]
  const text=item.type==='input'?(item.text??'').replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/gi,
    (_,body)=>{if(!reminders.includes(body))reminders.push(body);return ''}):item.text
  function insert(action:string){
    const excerpt=selectedText(message.current)||text||''
    append(action+' '+(item.message_id||'#'+item.seq)+'\n> '+excerpt.replaceAll('\n','\n> ')+'\n')
  }
  return <div ref={message} className={'message '+item.type}>
    {item.type==='thinking'?<details><summary>Thinking</summary>{text}</details>:text}
    {reminders.length>0&&<details><summary>Inspect system reminders ({reminders.length})</summary>
      {reminders.map((r,i)=><pre key={i}>{String(r)}</pre>)}</details>}
    {Array.isArray(item.skills)&&item.skills.map(s=><small key={s}> {s} </small>)}
    {!!item.receipt&&<small>{String(item.delivery_target||'').replaceAll('_',' ')} · {String(item.receipt).replaceAll('_',' ')}</small>}
    {item.type==='text'&&text?.match(/(?:^|[\s(`])((?:[\w.-]+\/)*[\w.-]+\.(?:md|csv|html|png|svg|webp|jpg|diff|txt|ts|py))\b/g)?.map((match,i)=>{
      const path=match.replace(/^[\s(`]/,'')
      return <a className="artifact" key={i} href={'?review='+encodeURIComponent(path)}
        onClick={e=>{e.preventDefault();ui.file(path)}}>{path}</a>
    })}
    {item.type==='text'&&<div className="bar" onMouseDown={e=>e.preventDefault()}>
      {['Reply','Quote','Comment'].map(word=><Button key={word} word={word} label={word} onClick={()=>insert(word)}/>)}
    </div>}
  </div>
}
