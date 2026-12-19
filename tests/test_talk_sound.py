"""Talk sound: arrival detection and audio playback without a real speaker."""
import shutil
import subprocess
import unittest
from pathlib import Path

PAGE = Path(__file__).resolve().parents[1] / 'orch/runtime/page'


@unittest.skipUnless(shutil.which('node'), 'node required')
class TestTalkSound(unittest.TestCase):
    def test_arrivals_and_playback(self):
        script = r'''
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const dir = process.argv[1];
const L = require(path.join(dir, 'logic.js'));
const state = (run, seqs, latest = 0) => ({run: {id: run}, inbox_seqs: seqs, latest_seq: latest});
let cursor = L.talkSoundUpdate(null, state('a', [1, 3], 4));
assert.equal(cursor.notify, false); // Initial history stays silent.
cursor = L.talkSoundUpdate(cursor, state('a', [1, 3], 4));
assert.equal(cursor.notify, false);
cursor = L.talkSoundUpdate(cursor, state('a', [1, 3, 5, 6], 6));
assert.equal(cursor.notify, true); // A batch gets a single notification.
cursor = L.talkSoundUpdate(cursor, state('a', [1, 3, 5, 6], 6));
assert.equal(cursor.notify, false); // Reconnect/status updates do not replay.
cursor = L.talkSoundUpdate(cursor, state('a', [1, 3], 4));
assert.equal(cursor.seq, 6); // Stale snapshots cannot move the cursor backwards.
cursor = L.talkSoundUpdate(cursor, state('a', [1, 3, 5, 6], 7));
assert.equal(cursor.notify, false); // Outgoing/internal messages do not ring.
cursor = L.talkSoundUpdate(cursor, state('b', [100], 100));
assert.equal(cursor.notify, false); // Changing runs establishes a fresh baseline.
assert.equal(L.talkSoundUpdate({run:'a', seq:1}, {run:{id:'a'}, messages:{
  a:{seq:2, sender:'user', recipient:'manager'}, b:{seq:3, sender:'orch',recipient:'user'}
}}).notify, false);
assert.equal(L.talkSoundUpdate({run:'a', seq:1}, {run:{id:'a'}, messages:{
  a:{seq:2,sender:'manager',recipient:'user'}
}}).notify, true);
const agents = {lead:{role:'manager'}, builder:{role:'worker'}, reviewer:{role:'critic'}, repair:{role:'fixer'}};
const msg = (sender, extra={}) => ({sender, recipient:'user', ...extra});
assert.equal(L.talkSoundFor(msg('worker-1')), 'responseReceived1');
assert.equal(L.talkSoundFor(msg('critic-1')), 'warning');
assert.equal(L.talkSoundFor(msg('fixer-1')), 'responseReceived1');
assert.equal(L.talkSoundFor(msg('monitor')), 'responseReceived1');
assert.equal(L.talkSoundFor(msg('builder'), agents), 'responseReceived1');
assert.equal(L.talkSoundFor(msg('reviewer'), agents), 'warning');
assert.equal(L.talkSoundFor(msg('repair'), agents), 'responseReceived1');
assert.equal(L.talkSoundFor(msg('worker-1',{needs_answer:true})), 'warning');
assert.equal(L.talkSoundFor(msg('manager')), 'terminalBell');
assert.equal(L.talkSoundFor(msg('lead',{needs_answer:true}),agents), 'warning');
for (const m of [msg('orch'),
  msg('user',{recipient:'worker-1'}), msg('worker-1',{recipient:'manager'})]) {
  assert.equal(L.talkSoundFor(m,agents),null); // Internal traffic stays silent.
}
const report = msg('manager',{turn:'patrol-turn',seq:20});
const patrol = {sender:'orch',recipient:'manager',reply_turn:'patrol-turn',seq:10,text:{key:'silence_check'}};
assert.equal(L.talkSoundFor(report,{}, {patrol}),null);
for (const key of ['job_no_progress','monitor_check','fixer_check','monitor_report']) {
  assert.equal(L.talkSoundFor(report,{}, {patrol:{...patrol,text:{key}}}),null);
}
for (const input of [
  {...patrol,sender:'user',text:null}, {...patrol,sender:'worker-1',text:null},
  {...patrol,sender:'critic-1',text:null}, {...patrol,text:{key:'job_wakeup'}},
  {...patrol,reply_turn:'different-turn'}, {...patrol,recipient:'worker-1'}
]) assert.equal(L.talkSoundFor(report,{}, {input}),'terminalBell');
assert.equal(L.talkSoundFor(report,{}, {patrol,user:{...patrol,sender:'user',text:null}}),'terminalBell');
assert.equal(L.talkSoundFor(msg('lead',{turn:'patrol-turn',seq:20}),agents,
  {patrol:{...patrol,recipient:'lead'}}),null);
assert.equal(L.talkSoundFor(msg('manager'),{}, {patrol}),'terminalBell'); // Side chat has no patrol turn.
const choices = {'worker-1':'error','worker-2':'foldedAreas','critic-1':'mute',manager:'diffLineInserted'};
assert.equal(L.talkSoundFor(msg('worker-1'),{}, {},choices),'error');
assert.equal(L.talkSoundFor(msg('worker-2'),{}, {},choices),'foldedAreas');
assert.equal(L.talkSoundFor(msg('critic-1',{needs_answer:true}),{}, {},choices),null);
assert.equal(L.talkSoundFor(msg('worker-1',{needs_answer:true}),{}, {},choices),'error');
assert.equal(L.talkSoundFor(report,{}, {patrol},choices),null); // Overrides never unsilence patrols.

let starts = 0, downloads = 0, fail = false, clock = 1000, deferred = null;
const played = [], sources = [];
class Context {
  constructor() { this.state = 'suspended'; this.destination = {}; }
  async resume() { this.state = 'running'; }
  async decodeAudioData(data) { return {url:data.url}; }
  createBufferSource() {
    const source = {connect(){}, disconnect(){}, stop(){this.stopped=true; this.onended?.();},
      start(){starts++; played.push(this.buffer.url);}};
    sources.push(source); return source;
  }
  createGain() { return {gain:{}, connect(){}, disconnect(){}}; }
}
const button = {textContent:'', disabled:false, classList:{toggle(){}}, setAttribute(){}};
const saved = {};
const context = vm.createContext({window:{AudioContext:Context},
  store:{get:k=>saved[k], set:(k,v)=>saved[k]=v}, $:()=>button,
  S:{run:{id:'a'}, night:false}, old:null, L, URLSearchParams,
  Date:{now:()=>clock}, getJson:async()=>({messages:[],more:false}),
  fetch:async url => {
    downloads++;
    assert(fs.existsSync(path.join(dir,url)));
    if (fail) throw Error('offline');
    if (deferred) await deferred;
    return {ok:true, arrayBuffer:async()=>({url})};
  }});
const elements = {};
context.$ = id => elements[id] ||= {disabled:false, hidden:false, classList:{toggle(){}}, setAttribute(k){if(k==='hidden')this.hidden=true;}, removeAttribute(k){if(k==='hidden')this.hidden=false;}};
context.$ = ((lookup) => id => id === 'mutebtn' ? button : lookup(id))(context.$);
const src = fs.readFileSync(path.join(dir,'app.js'),'utf8');
vm.runInContext(src.slice(src.indexOf('  const soundOptions ='), src.indexOf('  // agents whose lines')),context);
const run = code => vm.runInContext(code, context);
const play = async id => {clock+=1000; await run(`playTalkSound(${JSON.stringify(id)})`);};
(async()=>{
  run('syncTalkSound()');
  await play('responseReceived1');
  assert.equal(starts,0); // No gesture: skip, never queue old sounds.
  run('armTalkSound()');
  await play('responseReceived1');
  assert.equal(starts,1);
  await run('playTalkSound("responseReceived1")');
  assert.equal(starts,1); // Bursts are coalesced.
  await play('responseReceived1');
  assert.equal(downloads,1); // Decoded audio is cached.
  assert.equal(saved['orch-talk-sound'],undefined); // No obsolete preference is used.
  assert.deepEqual(Array.from(run('talkSounds')),['responseReceived1','warning','terminalBell','error','foldedAreas','diffLineInserted']);
  for (const id of run('talkSounds')) {
    await play(id);
    assert.equal(played.at(-1),`sounds/${id}.mp3`);
  }
  run('soundMuted=true; silenceTalkSound(); renderSoundButton()');
  assert.equal(elements['sound-slash'].hidden,false); // Muted speaker slash is visible.
  assert(sources.every(s=>s.stopped)); // Muting stops a sound already playing.
  const silentStarts=starts;
  await play('warning');
  assert.equal(starts,silentStarts);
  run('S.night=true; syncTalkSound()');
  assert.equal(button.disabled,false); // Settings remain available during Night mode.
  await play('terminalBell');
  assert.equal(starts,silentStarts);
  run('S.night=false; syncTalkSound()');
  assert.equal(button.disabled,false);
  assert.equal(run('soundMuted'),false);
  await play('terminalBell');
  assert.equal(starts,silentStarts+1); // Night off restores audible mode.
  run('S.night=true; syncTalkSound(); soundCursor=L.talkSoundUpdate({run:"a",seq:1},{run:{id:"a"},inbox_seqs:[2],latest_seq:2})');
  run('S.night=false; syncTalkSound()');
  assert.equal(run('L.talkSoundUpdate(soundCursor,{run:{id:"a"},inbox_seqs:[2],latest_seq:2}).notify'),false);
  run('soundBuffers.delete("warning")');
  let release;
  deferred = new Promise(resolve=>release=resolve);
  clock+=1000;
  const pending=run('playTalkSound("warning")');
  await Promise.resolve();
  run('S.night=true; syncTalkSound(); S.night=false; syncTalkSound()');
  const before=starts;
  release(); await pending; deferred=null;
  assert.equal(starts,before); // A pending download cannot ring after a mute/unmute cycle.
  run('soundBuffers.delete("warning")');
  fail=true; await play('warning');
  fail=false; await play('warning');
  assert.equal(played.at(-1),'sounds/warning.mp3'); // Failed asset loads can retry.
  clock+=1000;
  context.getJson=async url=>url === 'api/state'
    ? {run:{id:'a'}, messages:{patrol:{...patrol,reply_turn:'t',seq:4}}}
    : {messages:[msg('manager',{seq:6,turn:'t'}),msg('orch',{seq:5})],more:false};
  const quiet=starts;
  await run('soundCursor={run:"a",seq:6}; notifyTalk({run:{id:"a"},latest_seq:6,agents:{}},{run:"a",seq:4})');
  assert.equal(starts,quiet); // Only a proven patrol reply is silent.
  context.getJson=async url=>url === 'api/state'
    ? {run:{id:'a'},messages:{user:{...patrol,sender:'user',text:null,reply_turn:'t',seq:4}}}
    : {messages:[msg('manager',{seq:7,turn:'t'})],more:false};
  clock+=1000;
  await run('soundCursor={run:"a",seq:7}; notifyTalk({run:{id:"a"},latest_seq:7,agents:{}},{run:"a",seq:6})');
  assert.equal(starts,quiet+1);
  assert.equal(played.at(-1),'sounds/terminalBell.mp3');
  clock+=1000;
  let pages=0;
  context.getJson=async()=> ++pages===1 ? {messages:[msg('worker-1',{seq:8})],more:true}
    : {messages:[msg('critic-1',{seq:7}),msg('manager',{seq:6})],more:false};
  await run('soundCursor={run:"a",seq:8}; notifyTalk({run:{id:"a"},latest_seq:8,agents:{}},{run:"a",seq:6})');
  assert.equal(pages,2);
  assert.equal(played.at(-1),'sounds/warning.mp3'); // Attention takes priority across inbox pages.
  // Selecting while globally muted auditions without committing or unmuting notifications.
  run('soundMuted=true');
  const previewStarts=starts;
  await run('playTalkSound("error", {preview:true})');
  assert.equal(starts,previewStarts+1);
  assert.equal(run('soundMuted'),true);
  await play('error');
  assert.equal(starts,previewStarts+1);
  run('S.night=true; syncTalkSound()');
  await run('playTalkSound("foldedAreas", {preview:true})');
  assert.equal(starts,previewStarts+1); // Night mode also blocks auditions.
  context.getJson=async()=>{throw Error('Muted notifications must not fetch history');};
  await run('notifyTalk({run:{id:"a"},latest_seq:9},{run:"a",seq:8})');

  // Exercise the actual dialog handlers: unsaved drafts must never affect routing or storage.
  const nodes = [];
  context.h = (tag, attrs, ...children) => {
    const n = {tag, ...attrs, children:children.flat(Infinity), value:attrs.value || '', checked:!!attrs.checked,
      addEventListener(event, callback){this[event]=callback;}};
    nodes.push(n); return n;
  };
  let finishDialog;
  context.modal = async(title,body,buttons) => {
    assert.equal(title,'Notification sounds');
    assert.deepEqual(Array.from(buttons,b=>b.label),['Cancel','Save']);
    return new Promise(resolve=>finishDialog=resolve);
  };
  run(`S.night=false; syncTalkSound(); S.agents={
    'worker-1':{id:'worker-1',role:'worker'},'worker-2':{id:'worker-2',role:'worker',team_name:'worker-8'},
    'critic-1':{id:'critic-1',role:'critic'},'critic-2':{id:'critic-2',role:'critic'},
    manager:{id:'manager',role:'manager'},gone:{id:'gone',role:'worker',lifecycle:'deleted'}
  }`);
  const savedBefore=JSON.stringify(saved);
  let dialog=run('openSoundSettings()');
  const select = id=>nodes.findLast(n=>n.id === 'sound-for-'+id);
  assert.equal(nodes.filter(n=>n.tag==='select').length,5);
  assert.equal(select('worker-1').value,'responseReceived1');
  assert.equal(select('worker-2')['aria-label'],'Sound for Worker 8'); // Use dashboard team names, not internal IDs.
  nodes.findLast(n=>n.tag==='input').checked=true;
  select('worker-1').value='foldedAreas';
  select('worker-1').change();
  assert.equal(run('configuredSound("worker-1")'),'responseReceived1');
  assert.equal(JSON.stringify(saved),savedBefore);
  finishDialog(null); await dialog; // Escape/backdrop dismissal also discards the draft.
  assert.equal(run('configuredSound("worker-1")'),'responseReceived1');
  assert.equal(JSON.stringify(saved),savedBefore);
  assert.equal(run('soundMuted'),false);
  dialog=run('openSoundSettings()');
  select('worker-1').value='error'; select('worker-1').change();
  select('worker-2').value='diffLineInserted'; select('worker-2').change();
  select('critic-1').value='mute'; select('critic-1').change();
  finishDialog(true); await dialog;
  assert.equal(run('configuredSound("worker-1")'),'error');
  assert.equal(run('configuredSound("worker-2")'),'diffLineInserted');
  assert.equal(run('configuredSound("critic-1")'),null);
  assert.equal(JSON.parse(saved['orch-agent-sounds'])['worker-2'],'diffLineInserted');
  assert.equal(elements['sound-slash'].hidden,true); // At least one role is audible.
  run('for(const a of soundAgents()) agentSounds[a.id]="mute"; renderSoundButton()');
  assert.equal(elements['sound-slash'].hidden,false);
  run('agentSounds["worker-2"]="foldedAreas"; renderSoundButton()');
  assert.equal(elements['sound-slash'].hidden,true);
  dialog=run('openSoundSettings()');
  nodes.findLast(n=>n.tag==='input').checked=true;
  finishDialog(true); await dialog;
  assert.equal(run('soundMuted'),true);
  assert.equal(elements['sound-slash'].hidden,false);
  // A saved individual choice reaches the real notification path.
  run('soundMuted=false');
  clock+=1000;
  context.getJson=async()=>({messages:[msg('worker-2',{seq:10})],more:false});
  await run('soundCursor={run:"a",seq:10}; notifyTalk({run:{id:"a"},latest_seq:10,agents:S.agents},{run:"a",seq:9})');
  assert.equal(played.at(-1),'sounds/foldedAreas.mp3');
})().catch(e=>{ console.error(e); process.exitCode=1; });
'''
        subprocess.run(['node', '-e', script, str(PAGE)], check=True, capture_output=True, text=True)
