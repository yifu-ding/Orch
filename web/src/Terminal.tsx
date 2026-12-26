import {useEffect,useRef,useState} from 'react'
import {Terminal} from '@xterm/xterm'
import {FitAddon} from '@xterm/addon-fit'
import {WebLinksAddon} from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import {Button} from './Button'
import {uid} from './api'

// Orca preview-terminal-links, using browser tabs instead of Electron shell.
function installLinks(terminal:Terminal){
  const activate=(event:MouseEvent,uri:string)=>{
    if(!(event.metaKey||event.ctrlKey)||!/^https?:\/\//i.test(uri))return
    event.preventDefault()
    window.open(uri,'_blank','noopener,noreferrer')
    terminal.clearSelection()
  }
  const hover=(_:MouseEvent,uri:string)=>terminal.element?.setAttribute('title',uri)
  const leave=()=>terminal.element?.removeAttribute('title')
  terminal.loadAddon(new WebLinksAddon(activate,{hover,leave}))
  terminal.options.linkHandler={activate,hover,leave}
}

export default function Shell({run}:{run:string}){
  const el=useRef<HTMLDivElement>(null),ws=useRef<WebSocket>(null)
  const terminal=useRef<Terminal>(null),ctrl=useRef(false)
  const [armed,arm]=useState(false)
  const [status,set]=useState('Connecting'),[generation,restart]=useState(0)
  function send(data:object){
    if(ws.current?.readyState===WebSocket.OPEN)ws.current.send(JSON.stringify(data))
  }
  useEffect(()=>{
    const key='orch.pty.'+run
    let session=sessionStorage.getItem(key)||uid()
    const term=new Terminal({fontSize:13,cursorBlink:true,scrollback:10000,theme:{background:'#15191c'}})
    terminal.current=term
    const fit=new FitAddon()
    term.loadAddon(fit);installLinks(term);term.open(el.current!)
    const observer=new ResizeObserver(()=>{if(el.current?.clientWidth)fit.fit()})
    observer.observe(el.current!)
    let closed=false,timer:ReturnType<typeof setTimeout>,delay=500
    const resize=()=>send({type:'resize',cols:term.cols,rows:term.rows})
    term.onResize(resize)
    term.onData(data=>{
      if(ctrl.current){
        ctrl.current=false;arm(false)
        if(/^[a-z]$/i.test(data))data=String.fromCharCode(data.toUpperCase().charCodeAt(0)-64)
      }
      send({type:'input',data})
    })
    function open(){
      if(closed)return
      clearTimeout(timer)
      ws.current?.close()
      const url=new URL('/api/ws/terminal',location.href)
      url.protocol=location.protocol==='https:'?'wss:':'ws:'
      url.searchParams.set('session',session)
      const socket=ws.current=new WebSocket(url)
      socket.onmessage=event=>{
        if(ws.current!==socket)return
        const msg=JSON.parse(event.data)
        if(msg.type==='ready'){
          session=msg.session;sessionStorage.setItem(key,session)
          delay=500;term.reset();term.clear();fit.fit();resize();set('Connected');if(el.current?.clientWidth)term.focus()
        }else if(msg.type==='output')term.write(msg.data)
        else if(msg.type==='exit'){closed=true;set('Exited · '+msg.code);sessionStorage.removeItem(key);socket.close()}
      }
      socket.onclose=()=>{
        if(ws.current!==socket||closed)return
        set('Reconnecting');timer=setTimeout(open,delay);delay=Math.min(15000,delay*2)
      }
    }
    const wake=()=>{if(!document.hidden)open()}
    open()
    document.addEventListener('visibilitychange',wake)
    return ()=>{
      closed=true;clearTimeout(timer);observer.disconnect();document.removeEventListener('visibilitychange',wake)
      ws.current?.close();ws.current=null;terminal.current=null;term.dispose()
    }
  },[generation,run])
  return <>
    <div className="bar"><small>{status}</small>
      {status.startsWith('Exited')?<Button word="New" label="New shell" onClick={()=>restart(generation+1)}/>:
        <Button word="Close" label="Close workspace shell" onClick={()=>send({type:'close'})}/>}
      <Button word="Ctrl" label="Control next key" active={armed} onClick={()=>{
        ctrl.current=!armed;arm(ctrl.current);terminal.current?.focus()
      }}/>
      <Button word="Paste" label="Paste into terminal" onClick={async()=>{
        try{terminal.current?.paste(await navigator.clipboard.readText())}
        catch{set('Use the system paste command')}
      }}/>
      {Object.entries({Esc:'\x1b',Tab:'\t',Interrupt:'\x03',Up:'\x1b[A',Down:'\x1b[B',Left:'\x1b[D',Right:'\x1b[C'}).map(([word,data])=>
        <Button key={word} word={word} label={'Terminal '+word} onClick={()=>send({type:'input',data})}/>)}
    </div>
    <div className="terminalHost" ref={el}/>
  </>
}
