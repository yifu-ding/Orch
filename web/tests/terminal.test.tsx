// @vitest-environment happy-dom
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react'
import {afterEach,expect,test,vi} from 'vitest'
import {Provider} from '@radix-ui/react-tooltip'
import Shell from '../src/Terminal'

const io=vi.hoisted(()=>({write:vi.fn(),input:vi.fn(),resize:vi.fn(),fit:vi.fn(),dispose:vi.fn()}))
vi.mock('@xterm/xterm',()=>({Terminal:class {
  options={}; cols=96; rows=27
  open(){} loadAddon(){} reset(){} clear(){} focus(){}
  onData(fn:typeof io.input){io.input=fn}
  onResize(fn:typeof io.resize){io.resize=fn}
  write=io.write
  dispose=io.dispose
}}))
vi.mock('@xterm/addon-fit',()=>({FitAddon:class {fit=io.fit}}))
vi.mock('@xterm/addon-web-links',()=>({WebLinksAddon:class {}}))

class Socket {
  static OPEN=1
  static sockets:Socket[]=[]
  readyState=1
  send=vi.fn()
  close=vi.fn()
  onmessage?:(event:{data:string})=>void
  onclose?:()=>void
  url:URL
  constructor(url:URL){this.url=url;Socket.sockets.push(this)}
  frame(msg:object){this.onmessage?.({data:JSON.stringify(msg)})}
}
afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllGlobals()})
test('dedicated PTY sends input, resize, reconnects by session and ignores old output',()=>{
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket',Socket)
  const view=render(<Provider><Shell run="test"/></Provider>)
  const first=Socket.sockets[0]
  expect(first.url.pathname).toBe('/api/ws/terminal')
  act(()=>first.frame({type:'ready',session:'shell1'}))
  expect(first.send).toHaveBeenCalledWith(JSON.stringify({type:'resize',cols:96,rows:27}))
  io.input('hello')
  expect(first.send).toHaveBeenCalledWith(JSON.stringify({type:'input',data:'hello'}))
  act(()=>{first.onclose?.();vi.advanceTimersByTime(500)})
  const second=Socket.sockets[1]
  expect(second.url.searchParams.get('session')).toBe('shell1')
  first.frame({type:'output',data:'stale'})
  second.frame({type:'output',data:'replay'})
  expect(io.write.mock.calls).toEqual([['replay']])
  fireEvent.click(screen.getByLabelText('Close workspace shell'))
  expect(second.send).toHaveBeenCalledWith('{"type":"close"}')
  act(()=>second.frame({type:'exit',code:0}))
  expect(screen.getByText('Exited · 0')).toBeTruthy()
  view.unmount()
  expect(io.dispose).toHaveBeenCalled()
})
