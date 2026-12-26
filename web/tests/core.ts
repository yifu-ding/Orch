import { evictLeastRecentlyUsed } from '../src/device-store-eviction.ts'
import assert from 'node:assert/strict'
import { BoundedMap } from '../src/bounded-map.ts'
import { empty, MiB, reduceStructuredAgentSession as reduce, type State } from '../src/structured-agent-session-reducer.ts'
import { createRegistry } from '../src/structured-agent-session-read-owner-registry.ts'
import { createSession, boot, type Frame } from '../src/stream.ts'

export function sample(count: number, text = ''): State {
  return {...empty(), cursor: {epoch: 1, seq: count}, working: true,
    items: Array.from({length: count}, (_, i) => ({seq: i+1, type: 'text', text}))}
}
function harness() {
  const sent: any[] = []
  let state = empty()
  const writes: string[] = []
  const session = createSession('run', {
    restore: async () => undefined,
    persist: async key => {writes.push(key)}
  }, data => sent.push(data), next => { state = next }, () => false)
  function frame(kind: Frame['kind'], seq: number, epoch = 1, type = 'text'): Frame {
    const cursor = {epoch,seq}
    const fence = sent.findLast(f => f.type === 'subscribe').fence
    return {kind, cursor, fence, events:[{agent:fence.agent, cursor, kind:type}]}
  }
  return {session, writes, frame, sent, state: () => state}
}

export function cases(test: (name: string, run: () => void | Promise<void>) => void) {
  test('transcript LRU evicts to 90% and quota recovery to half', () => {
    const rows = Array.from({length:64},(_,i) => ({key:String(i),usedAt:i,bytes:2*MiB}))
    assert.deepEqual(evictLeastRecentlyUsed(rows,0),[])
    assert.deepEqual(evictLeastRecentlyUsed(rows,2*MiB),rows.slice(0,8).map(r=>r.key))
    assert.equal(evictLeastRecentlyUsed(rows,0,true).length,32)
  })
  test('Orca bounded LRU promotes reads and rejects oversized replacements', () => {
    const lru = new BoundedMap<string, number>({maxEntries: 2,maxBytes: 5,sizeOf: n => n})
    lru.set('a',2); lru.set('b',2); lru.get('a'); lru.set('c',3)
    assert.equal(lru.set('a',6),false)
    assert.deepEqual(lru.entries(),[['a',2],['c',3]])
  })
  test('active root and child limits, slack, scrollback, trim and JSON guard', () => {
    const state = sample(11000)
    const trim = (s: State) => reduce(s, {type:'trim-history'})
    assert.equal(trim(state).items.length,1024)
    const children = state.items.map(i => ({...i,parent:'a'}))
    assert.equal(trim({...state,items:children}).items.length,4096)
    const browsing = reduce({...state,browsing:true}, {type:'batch',page:samplePage(11001)})
    assert.equal(browsing.items.length,10000)
    assert.equal(trim(browsing).items.length,1024)
    assert.equal(reduce(sample(1151),{type:'batch',page:samplePage(1152)}).items.length,1152)
    assert.equal(reduce(sample(1152),{type:'batch',page:samplePage(1153)}).items.length,1024)
    assert.equal(trim(sample(40,'a'.repeat(MiB))).items.length,31)
  })
  test('two parked, four shallow, sixteen warm and exempt in-flight sends', () => {
    const registry = createRegistry()
    const held = registry.acquire('held')
    const done = registry.trackSend('held')
    registry.release('held')
    for (let i=0;i<25;i++) {
      registry.acquire(String(i)).state = {...sample(700),browsing:true}
      registry.release(String(i))
    }
    const stats = registry.stats()
    assert.deepEqual([stats.hot,stats.parked,stats.warm],[6,2,16])
    assert.equal(registry.acquire('0').state.cursor,null)
    assert.equal(registry.acquire('3').state.items.length,75)
    assert.equal(registry.acquire('19').state.items.length,300)
    assert.equal(registry.acquire('23').state.items.length,700)
    assert.equal(registry.acquire('held'),held)
    done(); done()
    assert.equal(held.sends,0)
  })
  test('hot and warm heap pressure and JSON bounds', () => {
    const registry = createRegistry()
    for (let i=0;i<25;i++) {
      registry.acquire(String(i)).state = {...sample(510,'x'.repeat(16384)), browsing:true}
      registry.release(String(i))
      assert.ok(registry.stats().hotBytes <= 48*MiB)
      assert.ok(registry.stats().warmBytes <= 8*MiB)
    }
    assert.ok(registry.stats().warm > 0)
  })
  test('A/B/A, other tabs, epoch, replay, reset and cursor catch-up', async () => {
    const {session,frame,sent,state} = harness()
    await session.select('a')
    session.receive(frame('snapshot',1))
    const late = frame('batch',2)
    await session.select('b')
    session.receive(late)
    assert.equal(state().cursor,null)
    await session.select('a')
    assert.deepEqual(sent.at(-1).cursor,{epoch:1,seq:1})
    session.receive(late)
    session.receive(frame('batch',2,2))
    const foreign = frame('batch',2)
    session.receive({...foreign,fence:{...foreign.fence,clientId:harness().session.clientId}})
    assert.equal(state().items.length,1)
    session.receive(frame('batch',2)); session.receive(frame('batch',2))
    assert.equal(state().items.length,2)
    session.receive(frame('reset',1,2))
    assert.equal(state().items.length,1)
    assert.equal(state().cursor?.epoch,2)
  })
  test('visibility, switch and turn-end flush without token writes', async () => {
    const {session,frame,writes,sent} = harness()
    await session.select('a')
    session.receive(frame('snapshot',1))
    session.receive(frame('batch',2))
    assert.equal(writes.length,0)
    session.receive(frame('batch',3,1,'turn_end'))
    session.visible(false)
    assert.equal(sent.at(-1).type,'liveTextShown')
    assert.equal(sent.at(-1).shown,false)
    session.visible(true)
    assert.equal(sent.at(-1).cursor.seq,3)
    await session.select('b')
    assert.equal(writes.length,3)
  })
  test('older pages are fenced, preserve tail and trim after selection clears', async () => {
    const {session,frame,state} = harness()
    await session.select('a')
    session.receive(frame('snapshot',10))
    session.scroll(0,false,false)
    session.receive(frame('before',9))
    assert.equal(state().cursor?.seq,10)
    assert.equal(state().items[0].seq,9)
    session.scroll(100,true,true)
    assert.ok(state().browsing)
    session.scroll(100,true,false)
    assert.ok(!state().browsing)
  })
  test('boot clears working, tolerates failure and races a stalled read', async () => {
    assert.equal((await boot(Promise.resolve(sample(4))))?.working,false)
    assert.equal(await boot(Promise.reject(Error())),undefined)
    const start = performance.now()
    assert.equal(await boot(new Promise(()=>{})),undefined)
    assert.ok(performance.now()-start >= 145)
  })
}
function samplePage(seq: number) {
  return {cursor:{epoch:1,seq},items:[{seq,type:'text'}]}
}
