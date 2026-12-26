// Run from web after vite build. Load the actual entry and lazy files chunk, without a server.
import {Window} from 'happy-dom'
import 'fake-indexeddb/auto'
import {readFileSync, readdirSync} from 'node:fs'
import assert from 'node:assert/strict'
import {setTimeout as pause} from 'node:timers/promises'
const base=new URL('../../orch/runtime/page/dist/',import.meta.url)
const index=readFileSync(new URL('index.html',base),'utf8')
const entry=index.match(/src="([^"]+\.js)"/)[1]
const dir=new URL('assets/',base)
for(const file of readdirSync(dir)){
  if(!file.endsWith('.js'))continue
  const code=readFileSync(new URL(file,dir),'utf8')
  for(const match of code.matchAll(/(?:from|import\()\s*["'](\.\/[^"']+\.js)["']/g))
    assert.ok(readFileSync(new URL(match[1],dir)).length)
}
const win=new Window({url:'https://orch.invalid/?review=readme.md',settings:{disableCSSFileLoading:true,disableJavaScriptFileLoading:true}})
for(const k of ['window','document','Node','Element','HTMLElement','HTMLInputElement','location','getComputedStyle','MutationObserver','ResizeObserver','requestAnimationFrame','cancelAnimationFrame','matchMedia','localStorage','sessionStorage','innerHeight','CustomEvent','Event','MouseEvent','DocumentFragment','HTMLTextAreaElement']){
  globalThis[k]=win[k]
}
document.body.innerHTML='<div id="root"></div>'
globalThis.WebSocket=class {static OPEN=1;readyState=0;close(){} send(){}}
globalThis.fetch=async path=>{
  const state={run:{id:'fixture'},agents:{manager:{id:'manager',role:'manager'}}}
  assert.ok(path.startsWith('/api/'))
  const data=path==='/api/state'?state:path.startsWith('/api/files')?{files:[]}:
    {path:'readme.md',kind:'markdown',sha256:'v1',content:'# Review fixture'}
  return new Response(JSON.stringify(data))
}
try{
  await import(new URL(entry,base))
  await pause(600)
  assert.equal(document.querySelector('.markdown h1')?.textContent,'Review fixture')
  assert.equal(document.querySelectorAll('.transcript').length,0)
  document.querySelector('[aria-label="Return to workspace"]').click()
  await pause(200)
  assert.equal(document.querySelectorAll('.transcript').length,1)
  assert.equal(document.querySelectorAll('nav button').length,5)
  console.log('Static imports, standalone Markdown, desktop Talk and navigation passed.')
}finally{
  await win.happyDOM.abort()
}
