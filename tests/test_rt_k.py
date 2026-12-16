"""Package K: the dashboard page (orch/runtime/page). No browser: static checks of the files, small logic tests and a
smoke run of the whole script against a small fake DOM, both through `node` (skipped when it is not installed).

Requirement ids: UI-1 (status board), UI-2 (messages, steps panel), UI-3 (controls), UI-4 (notes), UI-5 (no review file),
UI-6 (old runs read)."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from rt_helpers import *  # noqa: F401,F403  (puts the repository on the path)
from orch.runtime import contracts as C

PAGE = Path(__file__).resolve().parents[1] / "orch" / "runtime" / "page"
FILES = ["index.html", "style.css", "logic.js", "taskflow.js", "app.js", "reports.js", "report-markdown.js", "reports.css"]
NODE = shutil.which("node")


def read(name):
    return (PAGE / name).read_text(encoding="utf-8")


def all_text():
    return "\n".join(read(f) for f in FILES)


def user_commands():
    out, todo = [], list(C.UserCommand.__subclasses__())
    while todo:
        c = todo.pop()
        out.append(c.__name__)
        todo += c.__subclasses__()
    return sorted(out)


class TestPageFiles(unittest.TestCase):
    def test_UI_3_page_files_exist(self):
        for f in FILES:
            self.assertTrue((PAGE / f).is_file(), f)

    def test_page_uses_only_api_paths_of_the_contract(self):
        src = Path(C.__file__).read_text(encoding="utf-8")
        listed = set(re.findall(r"^# (?:GET|POST)\s+/api/(\w+)", src, re.M))
        listed |= set(re.findall(r"/api/(\w+)", src[src.index("# GET  /api/state"):src.index("def public_state")]))
        self.assertTrue({"state", "command", "events", "messages", "live", "run", "runs"} <= listed, listed)
        used = set(re.findall(r"""["'`]/?api/(\w+)""", all_text()))
        self.assertTrue(used, "the page uses no API")
        self.assertEqual(used - listed, set())

    CLI_ONLY = {"TerminalOpen", "TerminalClose", "CriticTell", "RegisterRemoteJob"}  # terminal and remote-job CLI
    # SendToCritic is refused (a chat with a worker stays with the user); StopOrch has no button so it cannot be hit by
    # accident: Orch is closed from the terminal
    NO_CONTROL = {"SendToCritic", "StopOrch", "DescribeJob", "WatchJobReceipt", "TestModelConnection"}  # job metadata is registered through the API; connection tests use /api/connection-test

    def test_UI_3_every_user_command_has_a_control(self):
        js = read("app.js") + read("logic.js")
        for name in user_commands():
            if name in self.CLI_ONLY or name in self.NO_CONTROL:
                continue
            self.assertRegex(js, r"""["']%s["']""" % name, f"no control sends {name}")

    def test_UI_3_terminal_command_is_shown_to_copy(self):
        self.assertIn("orch terminal", read("app.js"))

    def test_no_text_is_inserted_as_html(self):
        bad = r"innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|srcdoc|\beval\(|new Function|javascript:|setAttribute\(\s*[\"']on"
        for f in FILES:
            self.assertIsNone(re.search(bad, read(f)), f)

    def test_works_offline_no_outside_resources(self):
        text = all_text().replace("http://www.w3.org/2000/svg", "")  # SVG namespace is not a network resource.
        self.assertIsNone(re.search(r"https?://|@import|//cdn", text))
        html = read("index.html")
        for ref in re.findall(r"""(?:src|href)="([^"]+)""", html):
            self.assertTrue(ref.startswith("#") or ref.startswith("data:") or (PAGE / ref).is_file(), ref)

    def test_UI_5_no_review_file(self):
        self.assertNotRegex(all_text().lower(), r"review file|review_file|api/review")

    def test_light_and_dark_phone_and_keyboard(self):
        css = read("style.css")
        self.assertIn("prefers-color-scheme:dark", css.replace(" ", ""))
        self.assertIn('[data-theme="dark"]', css)
        self.assertIn("max-width:600px", css.replace(" ", ""))
        self.assertIn("focus-visible", css)
        self.assertIn('name="viewport"', read("index.html"))

    def test_UI_4_notes_are_saved_with_the_digest_they_were_edited_from(self):
        js = read("app.js")
        self.assertIn("AuditNotes", js)
        self.assertIn("base:", js)


# ----------------------------------------------------------------------------------------------- node tests

LOGIC_JS = r"""
const L = require(process.argv[2]);
const assert = require('assert');
const T = {
  names() {
    assert.strictEqual(L.plainName('worker-2'), 'Worker 2');
    assert.strictEqual(L.agentName({'worker-2': {display: 'Ada'}}, 'worker-2'), 'Ada');
    assert.strictEqual(L.plainName('user'), 'You');
  },
  status() {
    const m = {status: 'waiting', holds: ['terminal'], drop: null};
    assert.ok(L.messageStatus(m).includes('terminal'));
    assert.ok(L.messageStatus({status: 'failed', drop: 'rejected'}).startsWith('Not sent'));
    assert.strictEqual(L.messageStatus({status: 'answered', holds: []}), 'Answered');
    assert.strictEqual(L.STATUS.waiting_job, 'Waiting for job');
  },
  text() {
    assert.strictEqual(L.messageText({body: 'hi', text: null}), 'hi');
    assert.strictEqual(L.messageText({body: 'hi', text: {key: 'k', shown: 'Orch says: hi'}}), 'Orch says: hi');
    assert.strictEqual(L.messageText({body: 'hi', text: {key: 'k', shown: 'Orch says'}}), 'Orch says\n\nhi');
  },
  markdown() {
    const b = L.markdown('Hello **you** and `x`\n\n- a\n- b\n\n```\n<b>raw</b>\n```');
    assert.strictEqual(b[0].t, 'p'); assert.strictEqual(b[1].t, 'ul'); assert.strictEqual(b[2].t, 'code');
    assert.strictEqual(b[2].s, '<b>raw</b>');   // kept as plain text; the page puts it in as text
    const t = L.markdown('Scores:\n| Criterion | Score |\n|---|---:|\n| greets `a|b` | **5** |\n| tests | 4.5 |\nAfter.');
    assert.deepStrictEqual(t.map(x => x.t), ['p', 'table', 'p']);
    assert.deepStrictEqual(t[1].align, ['', 'right']);
    assert.strictEqual(t[1].rows.length, 2);
    assert.deepStrictEqual(t[1].rows[0][0], [{t: 'text', s: 'greets '}, {t: 'code', s: 'a|b'}]);
    assert.strictEqual(L.markdown('a | b is not a table')[0].t, 'p');
    assert.strictEqual(L.preview('See [Truncation](</shared/report (final).md:93>)'), 'See Truncation');
    const o = L.markdown('> said\n---\n*it* x*y* [d](https://e.org) [x](javascript:1)');
    assert.deepStrictEqual(o.map(x => x.t), ['quote', 'hr', 'p']);
    assert.deepStrictEqual(o[2].lines[0].map(x => x.t), ['i', 'text', 'a', 'text']);
    assert.strictEqual(L.preview('| A | B |\n|---|---|\n| `x` | **2** |\n# Next'), 'A · B x · 2 Next');   // no Markdown symbols in a folded row
  },
  gateAnswer() {
    const g = {id: 'g1'};
    assert.deepStrictEqual(L.gateAnswer(g, {option: 0}), {type: 'GateAnswer', gate_id: 'g1', option: 0});
    assert.deepStrictEqual(L.gateAnswer(g, {approve: false, text: 'no'}), {type: 'GateAnswer', gate_id: 'g1', text: 'no', approve: false});
    assert.deepStrictEqual(L.gateAnswer(g, {}), {type: 'GateAnswer', gate_id: 'g1'});
  },
  gates() {
    const gs = {a: {id: 'a', kind: 'pause', opened: 1, closed: 0}, b: {id: 'b', kind: 'question', opened: 2, closed: 0},
                c: {id: 'c', kind: 'plan', opened: 0, closed: 5, answer: {text: 'x'}, sent_in: '', withdrawn: false}};
    assert.deepStrictEqual(L.openGates(gs).map(g => g.id), ['b', 'a']);
    assert.deepStrictEqual(L.answeredWaiting(gs).map(g => g.id), ['c']);
    assert.strictEqual(L.runState({finished: true, paused: true, gates: gs}).label, 'Finished');
    assert.strictEqual(L.runState({finished: false, paused: true, gates: gs}).label, 'Paused');
    assert.strictEqual(L.runState({finished: false, paused: false, gates: {b: gs.b}}).label, 'Needs you');
    assert.strictEqual(L.runState({finished: false, paused: false, gates: {c: gs.c}}).label, 'Running');
  },
  choice() {
    const b = L.applyChoice({type: 'WorkerClose', id: 'one', agent: 'worker-1'}, {label: 'x', set: {jobs: 'stop'}}, 'two');
    assert.deepStrictEqual(b, {type: 'WorkerClose', id: 'two', agent: 'worker-1', jobs: 'stop'});
  },
  backoff() {
    assert.strictEqual(L.backoff(0), 1000); assert.strictEqual(L.backoff(2), 4000); assert.strictEqual(L.backoff(20), 10000);
  },
  talk() {
    const ms = [{id: '1', sender: 'user', recipient: 'manager'}, {id: '2', sender: 'critic', recipient: 'user'},
                {id: '3', sender: 'orch', recipient: 'user'}, {id: '4', sender: 'worker-1', recipient: 'user'}];
    assert.deepStrictEqual(L.talkLog(ms, 'manager', 'manager').map(m => m.id), ['1', '3']);
  },
  workerActions() {
    assert.deepStrictEqual(L.workerActions({lifecycle: 'open'}), ['WorkerClose', 'WorkerDelete']);
    assert.deepStrictEqual(L.workerActions({lifecycle: 'closed'}), ['WorkerReopen', 'WorkerDelete']);
    assert.deepStrictEqual(L.workerActions({lifecycle: 'deleted'}), []);
  },
  efforts() {
    assert.deepStrictEqual(L.efforts([{id: 'a', efforts: ['low', 'high']}], 'a'), ['low', 'high']);
    assert.deepStrictEqual(L.efforts([{id: 'a', efforts: []}], 'a'), []);
  },
  progress() {
    assert.deepStrictEqual(L.progress({steps: [{items: [[true, 'a'], [false, 'b']]}]}), [1, 2]);
  },
  timeline() {
    const roster = {lead: {role: 'manager'}, reviewer: {role: 'critic'}, helper: {role: 'worker'}, lookout: {role: 'monitor'}};
    const level = (sender, recipient) => L.messageLevel({sender, recipient}, roster);
    assert.strictEqual(level('user', 'helper'), 'you');
    assert.strictEqual(level('orch', 'lead'), 'you');
    assert.strictEqual(level('lead', 'reviewer'), 'critic');
    assert.strictEqual(level('orch', 'reviewer'), 'critic');
    assert.strictEqual(level('helper', 'reviewer'), 'workers');
    assert.strictEqual(level('orch', 'helper'), 'workers');
    assert.strictEqual(level('lookout', 'reviewer'), 'monitor');
    assert.strictEqual(level('orch', 'lookout'), 'monitor');
    assert.strictEqual(L.MESSAGE_PAGE, 30);
    assert.deepStrictEqual(L.latest([1, 2, 3, 4], 2), {rows: [3, 4], remaining: 2});
    assert.deepStrictEqual(L.latest([1, 2], 0), {rows: [], remaining: 2});
    const p = new URLSearchParams(L.pageQuery({before: 12, q: ' sample text ', agent: 'helper', levels: ['you', 'workers'], notes: false}));
    assert.deepStrictEqual(Object.fromEntries(p), {timeline: '1', limit: '30', levels: 'you,workers', notes: '0', before: '12', q: 'sample text', agent: 'helper'});
    assert.strictEqual(new URLSearchParams(L.pageQuery({levels: []})).get('levels'), 'none');
    assert.strictEqual(L.shortModel('zenmux/deepseek/deepseek-v4-pro'), 'deepseek-v4-pro');
    assert.strictEqual(L.shortModel('claude-haiku'), 'claude-haiku');
    assert.strictEqual(L.shortModel(null), '');
    assert.deepStrictEqual([12000, 1400, 1000, 39].map(L.characterSize), ['12k', '1.4k', '1k', '39']);
    assert.strictEqual(L.messageException({status: 'answered'}), '');
    assert.strictEqual(L.messageException({status: 'waiting', holds: ['turn']}), 'Held');
    assert.strictEqual(L.messageException({status: 'failed', drop: 'rejected'}), 'Dropped');
    assert.ok(L.awaitsAnswer({status: 'delivered', needs_answer: true}));
    assert.ok(!L.awaitsAnswer({status: 'answered', needs_answer: true}));
  },
  groupReplies() {
    const m = (id, to, body, extra) => ({id, sender: 'critic', recipient: to, body, turn: 't1', status: 'delivered', ...extra});
    const rows = L.groupReplies([m('a', 'manager', 'Report.'), m('b', 'worker-2', 'Same task.'), m('c', 'worker-1', 'Same task.'),
                                 {id: 'd', sender: 'critic', recipient: 'worker-1', body: 'Same task.', turn: 't0', status: 'delivered'}]);
    // one line per output: the turn t1 is one item, its messages in the order written, the same text merged
    assert.deepStrictEqual(rows.map(r => [r.id, (r.parts || []).map(p => [p.id, p.also || []])]),
      [['c', [['c', ['worker-2']], ['a', []]]], ['d', []]]);
  },
  time() {
    assert.strictEqual(L.ago(0, 130), '–'); assert.strictEqual(L.ago(null, 130), '–');
    assert.strictEqual(L.ago(100, 130), 'just now'); assert.strictEqual(L.ago(100, 100 + 600), '10 min ago');
    assert.strictEqual(L.duration(125), '2 min');
  },
};
T[process.argv[3]]();
"""


@unittest.skipUnless(NODE, "node is not installed")
class TestLogic(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        (cls.tmp / "logic_test.js").write_text(LOGIC_JS, encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_js(self, name):
        r = subprocess.run([NODE, str(self.tmp / "logic_test.js"), str(PAGE / "logic.js"), name], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_UI_1_names_are_plain(self):
        self.run_js("names")

    def test_UI_2_message_status_words(self):
        self.run_js("status")

    def test_UI_2_message_text(self):
        self.run_js("text")

    def test_markdown_keeps_markup_as_text(self):
        self.run_js("markdown")

    def test_UI_3_gate_answer_bodies(self):
        self.run_js("gateAnswer")

    def test_UI_3_gates_order_and_waiting_answers(self):
        self.run_js("gates")

    def test_UI_3_choice_resends_with_new_id(self):
        self.run_js("choice")

    def test_lost_connection_waits_longer_each_time(self):
        self.run_js("backoff")

    def test_UI_3_talk_log_and_send_to_critic(self):
        self.run_js("talk")

    def test_UI_3_worker_controls(self):
        self.run_js("workerActions")

    def test_UI_3_effort_levels_hidden_when_none(self):
        self.run_js("efforts")

    def test_UI_2_progress_count(self):
        self.run_js("progress")

    def test_UI_2_timeline_levels_paging_and_short_models(self):
        self.run_js("timeline")

    def test_UI_1_times(self):
        self.run_js("time")

    def test_one_reply_to_several_is_grouped(self):
        self.run_js("groupReplies")


# ------------------------------------------------------------------------------------------------ smoke run

DOM_JS = r"""
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path');
const dir = process.argv[2], scenario = process.argv[4];
const fixture = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const created = new Set();
class Txt { constructor(t) { this.nodeType = 3; this.text = String(t); } get textContent() { return this.text; } }
class El {
  constructor(tag) {
    created.add(String(tag).toUpperCase());
    this.tagName = String(tag).toUpperCase(); this.nodeType = 1; this.children = []; this.attrs = {}; this.dataset = {}; this.style = {};
    this.listeners = {}; this.parent = null; this.hidden = false; this.value = ''; this.checked = false; this.open = false;
    this.className = ''; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.returnValue = ''; this.disabled = false;
  }
  append(...k) { k.forEach(x => { if (typeof x === 'string') x = new Txt(x); x.parent = this; this.children.push(x); }); }
  replaceChildren(...k) { this.children.forEach(x => { x.parent = null; }); this.children = []; this.append(...k); }
  insertBefore(x, next) {
    if (x.parent) x.remove();
    x.parent = this;
    const at = this.children.indexOf(next);
    if (at === -1) this.children.push(x); else this.children.splice(at, 0, x);
  }
  setAttribute(k, v) { this.attrs[k] = v; if (k === 'disabled') this.disabled = true; }
  removeAttribute(k) { delete this.attrs[k]; }
  get textContent() { return this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.children = []; this.append(String(v)); }
  get classList() { const s = this; return {
    toggle(c, on) { const l = s.className.split(' ').filter(Boolean).filter(x => x !== c); if (on) l.push(c); s.className = l.join(' '); },
    add(c) { this.toggle(c, true); }, remove(c) { this.toggle(c, false); } }; }
  addEventListener(e, f) { (this.listeners[e] = this.listeners[e] || []).push(f); }
  removeEventListener(e, f) { this.listeners[e] = (this.listeners[e] || []).filter(x => x !== f); }
  fire(e, ev) { (this.listeners[e] || []).slice().forEach(f => f(Object.assign({currentTarget: this, target: this, key: '', shiftKey: false, preventDefault() {}}, ev || {}))); }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  all() { const out = []; const go = n => { if (n.nodeType === 1) { out.push(n); n.children.forEach(go); } }; go(this); return out; }
  querySelectorAll(sel) {
    const alts = sel.split(',').map(s => s.trim());
    return this.all().slice(1).filter(e => alts.some(a => {
      const m = a.match(/^\[data-(\w+)(?:="([^"]*)")?\]$/);
      if (m) return m[1] in e.dataset && (m[2] === undefined || String(e.dataset[m[1]]) === m[2]);
      return e.tagName === a.toUpperCase();
    }));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  focus() { doc.activeElement = this; }
  getBoundingClientRect() { return {top: this.rectTop || 0}; }
  showModal() { this.open = true; }
  show() { this.open = true; }
  close(v) { this.open = false; this.returnValue = v === undefined ? '' : v; this.fire('close'); }
  setSelectionRange() {}
}
const registry = {};
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
for (const m of html.matchAll(/<(\w+)([^>]*?)\bid="([^"]+)"([^>]*)>/g)) {
  const e = new El(m[1]); if (/\bhidden\b/.test(m[2] + m[4])) e.hidden = true; registry[m[3]] = e;
}
created.clear();
const doc = {
  activeElement: null, title: '', documentElement: new El('html'),
  getElementById: id => registry[id] || null,
  createElement: t => new El(t), createTextNode: t => new Txt(t),
  querySelector: s => { for (const r of Object.values(registry)) { const f = r.querySelector(s); if (f) return f; } return null; },
  querySelectorAll: s => Object.values(registry).flatMap(r => r.querySelectorAll(s)),
  addEventListener(e, f) { (this.l = this.l || {}); (this.l[e] = this.l[e] || []).push(f); },
};
const posts = [], gets = [];
let state = JSON.parse(JSON.stringify(fixture.state));
let commandReply = () => ({ok: true, shown: '', text: null, choices: [], data: {}});
let liveReply = () => ({items: [{n: 1, at: 1, k: 'text', s: 'thinking'}], next: 2});
let failState = false;
const json = (o, ok = true, status = 200) => Promise.resolve({ok, status, json: () => Promise.resolve(o)});
const sources = [];
class ES { constructor(u) { this.url = u; this.l = {}; sources.push(this); } addEventListener(e, f) { this.l[e] = f; } close() { this.closed = true; } }
async function fetchStub(url, opt) {
  if (opt && opt.method === 'POST') { const b = JSON.parse(opt.body); posts.push(b); return json(commandReply(b)); }
  gets.push(url);
  if (url.startsWith('api/state')) { if (failState) throw new Error('down');
    if (scenario === 'caps' && url.includes('view=board')) {
      const rows = Object.values(state.messages);
      return json({...state, messages: {}, latest_seq: Math.max(...rows.map(m => m.seq)),
        inbox_seqs: [], message_version: String(rows.length)});
    }
    return json(state); }
  if (url.startsWith('api/side-chat')) return json({status: 'idle', messages: [{id:'s1',sender:'manager',body:'Private reply'}]});
  if (url.startsWith('api/team-status')) return json({text: fixture.teamStatus || '# Team status\n\n## Worker 1\nReviewing results.'});
  if (url.startsWith('api/golden')) return json({text: 'Always be kind.', digest: 'd1', path: '/x'});
  if (url.startsWith('api/audit_notes')) return json({text: 'my notes', digest: 'n1', path: '/y'});
  if (url.startsWith('api/audit')) return json({report: 'All fine.', running: false});
  if (url.startsWith('api/runs')) return json({runs: [{id: 'r0', project: 'Old one', status: 'done', started: 1, old: true}]});
  if (url.startsWith('api/run?')) return json({tl_items: [{ts: '2026-01-01T10:00:00', from: 'manager', to: 'critic', text: 'old words'}], chat: [], agents: [{name: 'manager', role: 'manager', called: 'Manager'}, {name: 'worker-1', role: 'worker'}], tl_groups: []});
  if (url.startsWith('api/live')) return json(liveReply(url));
  if (url.startsWith('api/message?')) return json({message: {rendered: 'SENT TEXT'}});
  if (url.startsWith('api/turn')) return json({input: 'TURN INPUT\nSecond paragraph', output: 'WHOLE REPLY', system_prompt: 'SYSTEM INSTRUCTIONS'});
  if (url.startsWith('api/messages')) {
    const p = new URLSearchParams(url.split('?')[1]);
    const levels = (p.get('levels') || '').split(',');
    const q = (p.get('q') || '').toLowerCase(), agent = p.get('agent'), before = Number(p.get('before')), limit = Number(p.get('limit'));
    if (p.get('talk')) {
      const all = win.OrchLogic.talkLog(win.OrchLogic.sortedMessages(state.messages), p.get('talk'), 'manager')
        .filter(m => !before || m.seq < before);
      return json({messages: all.slice(-limit), more: all.length > limit});
    }
    const off = (p.get('off') || '').split(',').filter(Boolean);
    const matching = win.OrchLogic.sortedMessages(state.messages).filter(m =>
      (!before || m.seq < before) && (!agent || m.sender === agent || m.recipient === agent) &&
      (!q || m.body.toLowerCase().includes(q)) && levels.includes(win.OrchLogic.messageLevel(m, state.agents)) &&
      (p.get('notes') !== '0' || !win.OrchLogic.isNotice(m)) && !off.includes(m.sender === 'orch' ? m.recipient : m.sender));
    const {rows, remaining} = win.OrchLogic.latest(matching, limit);
    return json({messages: rows, remaining, more: remaining > 0});
  }
  return json({}, false, 404);
}
const store = scenario === "restoredFilters" ? {"orch-message-hidden": '["critic"]', "orch-message-notes": "0", "orch-message-discussions": "0", "orch-message-search": "Hello manager"} : {}, clipboard = [];
const win = {
  OrchLogic: require(path.join(dir, 'logic.js')),
  localStorage: {getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }},
  sessionStorage: {getItem: () => null, setItem: () => {}},
  innerHeight: 800, matchMedia: () => ({matches: false}), addEventListener() {},
};
const sandbox = {window: win, document: doc, fetch: fetchStub, EventSource: ES, navigator: {clipboard: {writeText: text => { clipboard.push(text); return Promise.resolve(); }}},
  setTimeout: (f, ms) => setTimeout(f, Math.min(ms || 0, 5)), clearTimeout, setInterval: () => 0, URLSearchParams, console, Date, JSON, Math,
  encodeURIComponent, Promise};
sandbox.window.window = win;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), sandbox);
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
const $ = id => registry[id];
const everything = () => Object.values(registry).flatMap(r => r.all());
const buttons = root => (root ? root.all() : everything()).filter(e => e.tagName === 'BUTTON');
const byText = (root, t) => buttons(root).find(b => b.textContent === t);
const click = async b => { assert.ok(b, 'button missing'); b.fire('click'); await settle(); };
const lastPost = () => posts[posts.length - 1];
const type = (el, v) => { el.value = v; el.fire('input'); };
const textParts = e => e.nodeType === 3 ? e.textContent : e.children.map(textParts).join(' ');
const pageText = () => Object.values(registry).map(textParts).join('\n');
const refresh = async () => { sources[0].l.state({data: '{}'}); await settle(); };
const ctx = {assert, $, clipboard, byText, click, lastPost, posts, gets, type, settle, pageText, refresh, buttons, everything, sources, doc,
  created, fixture, win, store,
  setState: s => { state = s; }, getState: () => state, setReply: f => { commandReply = f; }, setLiveReply: f => { liveReply = f; }, setFail: v => { failState = v; }};
(async () => {
  if (sources[0] && sources[0].onopen) sources[0].onopen();
  await settle();
  await SC[scenario](ctx);
  process.exit(0);
})().catch(e => { console.error(e.stack || e); process.exit(1); });
"""

SCENARIOS_JS = r"""
global.SC = {
  async addWorkerOnly({assert, $, click, byText, lastPost}) {
    await click($('addworker'));
    const role = $('dlg-b').all().find(e => e.tagName === 'SELECT' && e.attrs['aria-label'] === 'Agent role');
    assert.ok(role.children.some(o => o.value === 'worker_only' || o.attrs.value === 'worker_only'));
    role.value = 'worker_only';
    await click(byText($('dlg-a'), 'Add agents'));
    assert.equal(lastPost().type, 'WorkerAdd');
    assert.equal(lastPost().role, 'worker');
    assert.equal(lastPost().worker_only, true);
  },
  async agentNotices({assert, $, click, byText, getState, refresh, store, posts}) {
    const state = getState(), a = state.agents['worker-1'];
    a.status = 'idle'; a.retry = null; a.switch = null;
    a.choice = {backend:'codex', provider:'cch', model:'gpt-6.1-sol', model_id:'cch', name:'cch'};
    a.choices = [{...a.choice, provider:'openai_http', model_id:'official', name:''}];
    a.actual_model = a.choice.model;
    a.model_history = [{at:state.now-100, model:'cch/gpt-6.1-sol', reason:'backup', detail:'Old provider usage limit'}];
    const card = () => $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes('Worker 1'));
    const dismiss = (root, kind) => root.all().find(e => e.attrs['aria-label'] === 'Dismiss this '+kind+' notice');
    await refresh();
    assert.ok(card().textContent.includes('Fallback at'));
    assert.ok(card().textContent.includes('Preferred model:'));
    const count = posts.length;
    await click(dismiss(card(), 'fallback')); await click(dismiss(card(), 'preferred'));
    await refresh();
    assert.ok(!card().textContent.includes('Fallback at'));
    assert.ok(!card().textContent.includes('Preferred model:'));
    assert.equal(posts.length, count, 'dismissal must not change the agent or send a command');
    assert.ok(Object.keys(store).some(k => k.startsWith('orch-fallback-dismissed:')));
    assert.ok(Object.keys(store).some(k => k.startsWith('orch-preferred-dismissed:')));
    a.model_history.push({...a.model_history[0], at:state.now-5, detail:'New failure'});
    a.choices[0].model_id = 'new-preference';
    await refresh();
    assert.ok(card().textContent.includes('New failure'));
    assert.ok(card().textContent.includes('Preferred model:'));
    await click(byText(card(), '…')); await click(byText($('dlg-b'), 'Model'));
    assert.ok($('dlg-b').textContent.includes('Preferred model:'));
    await click(dismiss($('dlg-b'), 'preferred'));
    assert.ok(!$('dlg-b').textContent.includes('Preferred model:'));
    a.choices[0] = {...a.choice, name:''};
    await refresh();
    assert.ok(!card().textContent.includes('Preferred model:'));
    assert.ok(!$('dlg-b').textContent.includes('Preferred model:'));
    // Matching AGY choices must also ignore an old backup name.
    a.choice = {backend:'agy', model:'gemini-4-neon-high', model_id:'neon', name:'neon'};
    a.choices = [{...a.choice, name:''}];
    await refresh();
    assert.ok(!card().textContent.includes('Preferred model:'));
  },
  async agentAttention({assert, $, getState, refresh}) {
    const s = getState(), a = s.agents['worker-1'];
    s.jobs = {}; a.jobs = []; a.tools = []; a.retry = null; a.switch = null;
    a.holds = []; a.stopped_by_user = false;
    const card = () => $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes('Worker 1'));
    const gray = () => card().className.includes('agent-attention');
    a.status = 'failed'; s.turns[a.id] = {status:'error', ended:s.now-10};
    await refresh(); assert.ok(!gray(), 'brief failures keep their normal color');
    s.now += 310; await refresh(); assert.ok(gray());
    assert.ok(card().textContent.includes('Connection issue for'));
    a.status = 'idle'; await refresh(); assert.ok(!gray(), 'recovery removes gray immediately');
    a.status = 'failed'; s.turns[a.id].ended = s.now-5;
    await refresh(); assert.ok(!gray(), 'a later failure starts a new timer');
    a.status = 'writing'; a.writing_since = s.now-700; a.last_output = s.now-700;
    s.turns[a.id] = {status:'writing', started:s.now-700};
    await refresh(); assert.ok(gray()); assert.ok(card().textContent.includes('No response for'));
    a.tools = ['long-tool']; await refresh(); assert.ok(!gray());
    a.tools = []; s.jobs = {job:{id:'job',agent:a.id,state:'running',started:s.now-700}};
    await refresh(); assert.ok(!gray(), 'running jobs are not a crashed connection');
    s.jobs = {}; a.last_output = s.now; await refresh(); assert.ok(!gray());
    a.status = 'failed'; a.stopped_by_user = true; s.now += 600;
    await refresh(); assert.ok(!gray(), 'user-stopped agents are not crashed');
  },
  async board({assert, $, created, getState, refresh, byText, click, lastPost}) {
    const t = $('team').textContent;
    assert.ok(t.includes('Worker 1') && t.includes('Writing'), t);       // UI-1: status of each agent
    assert.ok(t.includes('Waiting for job') || t.includes('Closed'), t);
    assert.ok($('title').textContent === 'demo');
    assert.ok(!created.has('IMG') && !created.has('SCRIPT'), 'no element made from text');
    const s = getState(), assignment = s.agents['worker-1'].assignment;
    s.agents['worker-1'].compact_unavailable = '';
    s.messages[assignment.message_id] = {id: assignment.message_id, sender: 'critic', recipient: 'worker-1',
      seq: 10, created: s.now - 600, status: 'answered', body: 'Fix the parser.\n\nPreserve the last comparison in the report.'};
    await refresh();
    const card = $('team').all().find(el => el.className.startsWith('agent status-row-') && el.textContent.includes('Worker 1'));
    const fold = card.all().find(el => el.className === 'agent-sum');
    const panel = card.all().find(el => el.className === 'agent-body');
    const buttons = card.all().filter(el => el.tagName === 'BUTTON' && el.textContent === '…');
    assert.strictEqual(buttons.length, 1);
    assert.ok(panel.hidden);
    await click(buttons[0]);
    assert.ok($('dlg').open && $('dlg-h').textContent.includes('Worker 1'));
    assert.ok(panel.hidden, 'opening details leaves the sidebar folded');
    assert.ok($('dlg-b').textContent.includes('1.0 actual'), 'the model the CLI reports');
    for (const view of [card, $('dlg-b')]) {
      const actions = view.all().find(el => el.className === 'agent-actions');
      const labels = actions.children.map(el => el.textContent);
      if (view === card) assert.ok(!labels.includes('Compact'));
      else assert.strictEqual(labels[labels.indexOf('Model') + 1], 'Compact');
      const tag = view.all().find(el => el.className === 'assignment-tag');
      assert.ok(tag && tag.textContent === '→' && tag.attrs['aria-label'] === 'Last assignment');
    }
    await click(byText($('dlg-b'), 'Compact'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent], ['CompactWorker', 'worker-1']);
    assert.ok($('dlg-b').textContent.includes('Preserve the last comparison in the report.'));
    await click(byText($('dlg-a'), 'Close'));
    assert.ok(!$('dlg').open);
    await click(fold);
    assert.ok(!panel.hidden && !$('dlg').open && panel.textContent.includes('1.0 actual'));
    await click(buttons[0]);
    assert.ok(!panel.hidden && $('dlg').open, 'the window also opens from an unfolded card');
    await click(byText($('dlg-a'), 'Close'));
    await click(fold);
    assert.ok(panel.hidden);
    assignment.summary_requested = true;
    assignment.line = 'Repair the parser and retain the final comparison.';
    await refresh();
    const updated = $('team').all().find(el => el.className.startsWith('agent status-row-') && el.textContent.includes('Worker 1'));
    assert.ok(updated.textContent.includes(assignment.line));
    assert.ok(!updated.textContent.includes('Preserve the last comparison in the report.'));
    await click(updated.all().find(el => el.className.includes('agent-details-button')));
    assert.ok($('dlg-b').textContent.includes('Fix the parser.'));
    assert.ok($('dlg-b').textContent.includes('Preserve the last comparison in the report.'));
  },
  async messages({assert, $, pageText, created}) {
    const m = $('messages').textContent;                                 // UI-2
    assert.ok(m.includes('<img src=x onerror=alert(1)>'), 'shown as text');
    assert.ok(m.includes('Held'), 'status shown');
    assert.ok($('progress').textContent.includes('Build it'));           // steps panel
    assert.ok(!created.has('IMG'));
  },
  async nothingInternal({assert, pageText, fixture}) {
    const t = pageText();
    for (const id of fixture.internal) assert.ok(!t.includes(id), 'internal id shown: ' + id);
    assert.ok(!/\b(MSG|GATE|SIL|REC|MOD|JOB)-\d/.test(t));
    assert.ok(!t.includes('model_id') && !t.includes('session'));
  },
  async gateOption({assert, $, byText, click, lastPost}) {
    assert.ok(!$('needs').hidden);
    await click(byText($('needs'), 'Yes'));
    assert.deepStrictEqual(lastPost().type, 'GateAnswer');
    assert.strictEqual(lastPost().option, 0); assert.strictEqual(lastPost().gate_id, 'gq');
    assert.ok(lastPost().id);
  },
  async gateText({assert, $, byText, click, lastPost, everything, type}) {
    const ta = $('needs').all().find(e => e.tagName === 'TEXTAREA');
    type(ta, 'my own answer');
    await click(byText($('needs'), 'Send answer'));
    assert.strictEqual(lastPost().text, 'my own answer');
  },
  async questionContext({assert, $, buttons, getState, refresh}) {
    const g = getState().gates.gq, needs = $('needs');
    const original = 'Should we rerun or preserve the result?';
    g.context = [['critic', original + '\nA) Rerun\nB) Preserve']];
    g.text = 'I chose B: preserve the result.';
    g.options = [];
    await refresh();
    const card = needs.all().find(el => el.className === 'gate' && el.textContent.includes(g.text));
    assert.ok(card && card.textContent.includes(original));
    assert.ok(card.textContent.indexOf(original) < card.textContent.indexOf(g.text));
    assert.ok(card.textContent.includes('A) Rerun') && card.textContent.includes('B) Preserve'));
    assert.deepStrictEqual(buttons(card).map(b => b.textContent), ['Send answer']);
  },
  async approveGates({assert, $, byText, click, lastPost, posts}) {
    await click(byText($('needs'), 'Approve'));
    assert.strictEqual(lastPost().approve, true);
    await click(byText($('needs'), 'Ask for changes'));      // nothing written: not sent
    assert.strictEqual(posts.length, 1);
    assert.ok($('needs').textContent.includes('Proposed'));  // old and new side by side
  },
  async pauseClose({assert, $, byText, click, lastPost}) {
    await click(byText($('needs'), 'Continue'));
    assert.strictEqual(lastPost().type, 'GateAnswer'); assert.strictEqual(lastPost().gate_id, 'gp');
    assert.strictEqual(lastPost().option, undefined);
  },
  async typedTextSurvivesUpdate({assert, $, type, refresh, getState, setState, doc, byText, click, lastPost}) {
    const ta = () => $('needs').all().find(e => e.tagName === 'TEXTAREA');
    type(ta(), 'half written');
    ta().focus();
    const s = getState(); s.rev = (s.rev || 0) + 1; s.gates.gq.text = 'A changed question';
    s.gates.gq.options = ['Rerun', 'Preserve'];
    setState(s); await refresh();
    assert.strictEqual(ta().value, 'half written');
    assert.ok($('needs').textContent.includes('A changed question'));
    assert.strictEqual(doc.activeElement, ta(), 'focus kept');
    assert.ok(!byText($('needs'), 'Yes'));
    await click(byText($('needs'), 'Preserve'));
    assert.strictEqual(lastPost().gate_id, 'gq');
    assert.strictEqual(lastPost().option, 1);
  },
  async lostConnection({assert, $, sources, settle, setFail}) {
    assert.ok($('lost').hidden);
    setFail(true); sources[0].onerror(); await settle();
    assert.ok($('lost').hidden, 'not at once: a reconnect may follow');
    await new Promise(r => setTimeout(r, 20)); await settle();
    assert.ok(!$('lost').hidden, 'shown');
    setFail(false); await new Promise(r => setTimeout(r, 30)); await settle();
    const es = sources[sources.length - 1]; assert.ok(sources.length > 1, 'reconnects by itself');
    es.onopen(); await settle();
    assert.ok($('lost').hidden, 'recovered');
  },
  async lostWhenStateFails({assert, $, setFail, refresh}) {
    setFail(true); await refresh(); await new Promise(r => setTimeout(r, 20)); assert.ok(!$('lost').hidden);
  },
  async plannedStreamEnd({assert, $, sources, settle}) {
    const n = sources.length;
    sources[0].l.bye({data: '{}'}); await settle();
    assert.ok(sources[0].closed, 'old stream closed');
    assert.strictEqual(sources.length, n + 1, 'a new stream at once');
    await new Promise(r => setTimeout(r, 20)); await settle();
    assert.ok($('lost').hidden, 'no lost banner');
    sources[sources.length - 1].onerror(); sources[sources.length - 1].onopen(); await settle();
    await new Promise(r => setTimeout(r, 20)); await settle();
    assert.ok($('lost').hidden, 'a reconnect that works in time shows nothing');
  },
  async header({assert, $, byText, click, lastPost, posts, getState, setState, refresh, setReply}) {
    const s0 = getState(); s0.update = {version: '0.1.0', commit: 'abc1234'}; setState(s0); await refresh();
    assert.strictEqual($('orchver').textContent, 'v0.1.0 (abc1234)');
    assert.strictEqual($('orchver').hidden, false);
    await click($('mutebtn'));
    assert.ok($('dlg').open);
    assert.ok($('dlg-b').all().some(e => e.attrs['aria-label'] === 'Sound for Worker 1'));
    await click(byText($('dlg-a'), 'Cancel'));
    assert.strictEqual(posts.length, 0, 'sound preferences do not send backend commands');
    setReply(() => ({ok:true, confirmed:{run:getState().run.id, at:getState().now + 1, night:true}}));
    await click($('nightbtn')); assert.deepStrictEqual([lastPost().type, lastPost().on], ['SetNight', true]);
    assert.strictEqual($('nightbtn').attrs['aria-pressed'], 'true');
    assert.ok($('mutebtn').title.includes('Muted'));
    setReply(() => ({ok:true}));
    await click($('addworker')); assert.ok($('dlg').open);   // the model to start it on
    await click(byText($('dlg-a'), 'Add agents')); assert.strictEqual(lastPost().type, 'WorkerAdd');
    await click($('stopbtn')); assert.ok($('dlg').open);
    await click(byText($('dlg-a'), 'Stop agents')); assert.deepStrictEqual([lastPost().type, lastPost().agents], ['StopAgents', []]);
    await click($('updatebtn')); await click(byText($('dlg-a'), 'Update')); assert.strictEqual(lastPost().type, 'UpdateOrch');
    const s1 = getState(); s1.update = {version: '0.1.0', commit: 'abc1234', status: {state: 'failed', message: 'update not done: dirty', ts: s1.now}};
    setState(s1); await refresh();
    assert.ok($('notices').textContent.includes('update not done: dirty'));
    await click(byText($('notices'), 'Dismiss'));
    assert.ok(!$('notices').textContent.includes('update not done: dirty'));
    assert.ok(!$('header-actions').textContent.includes('Close'));   // no Close Orch on the page: too easy to hit
  },
  async addWorkerModel({assert, $, byText, click, lastPost}) {
    await click($('addworker'));
    const sel = $('dlg-b').all().find(e => e.attrs['aria-label'] === 'Model');
    sel.value = 'alpha'; sel.fire('change');
    await click(byText($('dlg-a'), 'Add agents'));
    assert.deepStrictEqual([lastPost().type, lastPost().model_id, lastPost().effort], ['WorkerAdd', 'alpha', 'low']);
  },
  async workerBatches({assert, $, byText, click, posts, setReply}) {
    await click($('addworker'));
    const panel = $('dlg-b'), more = byText(panel, 'Add another batch');
    panel.all().find(e => e.attrs['aria-label'] === 'Agent role').value = 'worker_only';
    await click(more); await click(more);
    await click(byText(panel, 'Remove'));
    const models = panel.all().filter(e => e.attrs['aria-label'] === 'Model');
    assert.strictEqual(models.length, 2);
    models.forEach((m, i) => { m.value = i ? 'beta' : 'alpha'; m.fire('change'); });
    panel.all().filter(e => e.attrs['aria-label'] === 'Effort')[1].value = 'high';
    const counts = panel.querySelectorAll('input'), add = byText($('dlg-a'), 'Add agents');
    counts[0].value = '2'; counts[1].value = '0';
    counts[1].reportValidity = () => {};
    await click(add); assert.ok($('dlg').open); assert.strictEqual(posts.length, 0);
    counts[1].value = '1'; await click(add);
    assert.deepStrictEqual(posts.map(b => [b.model_id, b.effort]), [['alpha','low'], ['alpha','low'], ['beta','high']]);
    assert.strictEqual(new Set(posts.map(b => b.id)).size, 3);
    assert.ok(posts.every(b => b.role === 'worker' && b.worker_only));
    await click($('addworker'));
    panel.querySelector('input').value = '4';
    setReply(() => ({ok: posts.length === 4, shown: 'Model unavailable.'}));
    await click(byText($('dlg-a'), 'Add agents'));
    assert.strictEqual(posts.length, 5);
    assert.ok($('toast').textContent.includes('1 of 4 requests accepted'));
  },
  async startAgents({assert, $, click, lastPost, getState, setState, refresh, byText}) {
    const s = getState(); s.agents['worker-1'].stopped_by_user = true; setState(s); await refresh();
    assert.strictEqual($('stopbtn').textContent, 'Start agents');
    await click($('stopbtn')); assert.deepStrictEqual([lastPost().type, lastPost().agents], ['StartAgents', []]);
    const card = $('team').all().find(el => el.className.startsWith('agent status-row-') && el.textContent.includes('Worker 1'));
    await click(card.all().find(el => el.className.includes('agent-details-button')));
    await click(byText($('dlg-b'), 'Resume'));
    assert.deepStrictEqual([lastPost().type, lastPost().agents], ['ResumeAgents', ['worker-1']]);
  },
  async workerControls({assert, $, byText, click, lastPost}) {
    const critic = $('team').all().find(c => c.className.split(' ').includes('agent') && c.textContent.includes('Critic 1'));
    await click(byText(critic, '…'));
    await click(byText($('dlg-b'), 'Delete')); await click(byText($('dlg-a2'), 'Delete'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent], ['WorkerDelete', 'critic']);
    await click(byText($('dlg-a'), 'Close'));
    const card = $('team').all().filter(e => e.className.split(' ').includes('agent')).find(c => c.textContent.includes('Worker 1'));
    await click(byText(card, '…'));
    await click(byText($('dlg-b'), 'Close')); assert.deepStrictEqual([lastPost().type, lastPost().agent], ['WorkerClose', 'worker-1']);
    await click(byText($('dlg-a'), 'Close'));
    const card2 = $('team').all().filter(e => e.className.startsWith('agent')).find(c => c.textContent.includes('Worker 2'));
    await click(byText(card2, '…'));
    await click(byText($('dlg-b'), 'Reopen worker')); assert.strictEqual(lastPost().type, 'WorkerReopen');
    await click(byText($('dlg-b'), 'Delete')); await click(byText($('dlg-a2'), 'Delete')); assert.strictEqual(lastPost().type, 'WorkerDelete');
  },
  async jobChoice({assert, $, byText, click, lastPost, posts, setReply}) {
    let n = 0;
    setReply(b => n++ === 0 ? {ok: false, shown: 'A job is running.', text: null, data: {}, choices: [{label: 'Let it finish', set: {jobs: 'finish'}}, {label: 'Stop it', set: {jobs: 'stop'}}]}
                            : {ok: true, shown: '', choices: [], data: {}});
    const card = $('team').all().filter(e => e.className.split(' ').includes('agent')).find(c => c.textContent.includes('Worker 1'));
    await click(byText(card, '…'));
    await click(byText($('dlg-b'), 'Close'));
    assert.ok($('dlg2').open && $('dlg-b2').textContent.includes('A job is running.'));
    await click(byText($('dlg-a2'), 'Stop it'));
    assert.strictEqual(posts.length, 2); assert.strictEqual(lastPost().jobs, 'stop');
    assert.notStrictEqual(posts[0].id, posts[1].id);
  },
  async privateTalk({assert, $, byText, click, lastPost, posts, type, setReply, settle}) {
    await click($('talkbtn'));
    const input = $('talkin');
    input.scrollHeight = 96; type(input, 'Main draft');
    assert.strictEqual(input.style.height, '98px');
    await click($('sidechat'));
    assert.strictEqual(lastPost().type, 'SideChat');
    const first = lastPost().id;
    assert.strictEqual(input.value, '');
    assert.ok($('talklog').textContent.includes('Private reply'));
    type(input, 'Private question'); await click($('talksend'));
    assert.deepStrictEqual([lastPost().type, lastPost().text], ['SideChat', 'Private question']);
    assert.strictEqual(lastPost().opening, first);
    assert.ok(!byText($('talklog'), 'Send to main'));
    await click($('sidechat')); assert.strictEqual(input.value, 'Main draft');
    assert.deepStrictEqual(posts.map(p => p.type), ['SideChat', 'SideChat']);
    assert.ok(!$('talklog').textContent.includes('Private reply'));
    await click($('sidechat')); type(input, 'Unsent private draft');
    await click($('sidechat')); assert.strictEqual(posts.length, 2);
    await click($('talkclose'));
    assert.ok($('talk').hidden);
    assert.deepStrictEqual([lastPost().type, lastPost().opening, lastPost().close], ['SideChat', first, true]);
    await click($('talkbtn')); assert.strictEqual(input.value, 'Main draft');
    // Close during a pending open. The end must address the branch that eventually opens.
    let finish;
    setReply(b => b.close ? {ok:true, closed:true} : new Promise(resolve => { finish = resolve; }));
    $('sidechat').fire('click'); await settle();
    const second = lastPost().id;
    assert.notStrictEqual(second, first);
    assert.strictEqual(input.value, '');
    $('talkclose').fire('click'); await settle();
    assert.strictEqual(lastPost().id, second);
    finish({ok:true}); await settle();
    assert.ok($('talk').hidden);
    assert.deepStrictEqual([lastPost().opening, lastPost().close], [second, true]);
    await click($('talkbtn')); input.scrollHeight = 20; type(input, 'x');
    assert.strictEqual(input.style.height, '44px');
  },
  async cancelTurn({assert, $, click, getState, refresh, lastPost, byText}) {
    const w = getState().agents['worker-1'];
    w.cancel_turn = 'this-turn'; w.cancel_unavailable = ''; w.status = 'writing';
    await refresh();
    const card = $('team').all().find(c => c.className.split(' ').includes('agent') && c.textContent.includes('Worker 1'));
    assert.ok(!card.all().some(b => b.className === 'icon cancel-turn'), 'no cancel button on the card');
    await click(byText(card, '…'));
    const button = byText($('dlg-b'), 'Cancel turn');
    assert.ok(button && !button.disabled);
    await click(button);
    assert.deepStrictEqual([lastPost().type, lastPost().agent, lastPost().turn_id], ['CancelTurn','worker-1','this-turn']);
    assert.ok(!$('dlg-b').all().some(b => b.textContent === 'Terminal'));
  },
  async statusJump({assert, $, click, type, getState, refresh, fixture, posts}) {
    const s = getState();
    s.agents['worker-2'].lifecycle = 'open';
    fixture.teamStatus = '# Team status\n\n## Worker 1\nFirst task.\n\n## Worker 2\nSecond task.\n\n## Critic\nReview task.';
    await refresh(); await click($('talkbtn'));
    type($('talkin'), 'Manager draft stays here');
    await click($('teamstatus'));
    assert.equal($('talk-h').textContent, 'Jump to');
    assert.equal($('talkwho').hidden, false);
    assert.equal($('talkwho').attrs['aria-label'], 'Jump to agent status');
    assert.ok($('talkwho').children.some(o => o.value === 'worker-2'));
    const content = $('talk-status-content');
    const target = content.all().find(e => e.tagName === 'H2' && e.textContent === 'Worker 2');
    assert.ok(target);
    content.scrollTop = 40; content.rectTop = 100; target.rectTop = 500;
    const count = posts.length;
    $('talkwho').value = 'worker-2'; $('talkwho').fire('change');
    assert.equal(content.scrollTop, 432);
    assert.equal($('talkwindow').dataset.view, 'status', 'Jump to must stay on Status');
    assert.ok(target.className.includes('status-jump-target'));
    await refresh();
    assert.equal($('talkwho').value, 'worker-2');
    assert.equal($('talk-h').textContent, 'Jump to', 'state refresh must not overwrite the heading');
    assert.equal(content.scrollTop, 432);
    assert.equal(posts.length, count, 'jumping must not send messages or change the agent');
    await click($('teamstatus'));
    assert.equal($('talk-h').textContent, 'Talk to');
    assert.equal($('talkwho').value, 'manager', 'Status selection must not change the previous chat');
    assert.equal($('talkin').value, 'Manager draft stays here');
    $('talkwho').value = 'worker-1'; $('talkwho').fire('change');
    assert.equal($('talkwindow').dataset.view, 'chat');
    assert.equal($('talkwho').value, 'worker-1');
  },
  async statusInFullscreen({assert, $, click, byText, type, getState, refresh, fixture, gets}) {
    await click($('teamstatus'));
    assert.ok($('status-panel').open);
    assert.ok($('status-content').textContent.includes('Reviewing results'));
    await click($('status-close'));
    await click($('talkbtn')); type($('talkin'), 'Keep my manager draft');
    assert.equal($('talkfullscreen').attrs['aria-pressed'], 'true');
    assert.equal($('talkwho').value, 'manager');
    $('talklog').scrollHeight = 1000; $('talklog').clientHeight = 100; $('talklog').scrollTop = 222;
    await click($('teamstatus'));
    assert.ok(!$('status-panel').open, 'full-screen Status must not open an underlying dialog');
    assert.equal($('talkwindow').dataset.view, 'status');
    assert.equal($('teamstatus').textContent, 'Talk');
    assert.ok(!$('talk-status-view').hidden && $('talklog').hidden && $('talk-compose').hidden);
    assert.ok($('talk-status-content').textContent.includes('Reviewing results'));
    await refresh(); assert.ok($('talkacts').hidden && $('talkinfo').hidden);
    fixture.teamStatus = '# Team status\n\nQueue changed.';
    await new Promise(r => setTimeout(r, 20));
    assert.ok($('talk-status-content').textContent.includes('Queue changed'), 'Status must refresh while shown');
    const card = name => $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes(name));
    const talk = name => card(name).all().find(e => e.className.includes('agent-quick-talk'));
    await click($('teamstatus'));
    assert.equal($('talkwindow').dataset.view, 'chat');
    assert.equal($('teamstatus').textContent, 'Status');
    assert.equal($('talkin').value, 'Keep my manager draft');
    await click($('teamstatus'));
    await click(talk('Manager'));
    assert.equal($('talkwindow').dataset.view, 'chat');
    assert.ok($('talk-status-view').hidden && !$('talk-compose').hidden);
    assert.equal($('talkin').value, 'Keep my manager draft');
    assert.equal($('talklog').scrollTop, 222);
    await click($('teamstatus')); await click(talk('Worker 1'));
    assert.equal($('talkwho').value, 'worker-1');
    assert.equal($('talkwindow').dataset.view, 'chat');
    await click($('teamstatus')); await click($('teamstatus'));
    assert.equal($('talkwho').value, 'worker-1', 'the toggle returns to the previous agent');
    await click($('talkclose'));
    const count = gets.filter(u => u.startsWith('api/team-status')).length;
    await new Promise(r => setTimeout(r, 20));
    assert.equal(gets.filter(u => u.startsWith('api/team-status')).length, count, 'closed Status must stop polling');
    await click($('talkbtn'));
    assert.equal($('talkwho').value, 'manager', 'the home Full Screen button always opens Manager');
    assert.equal($('talkfullscreen').attrs['aria-pressed'], 'true');
  },
  async perAgentUnread({assert, $, click, getState, refresh}) {
    const s = getState(), base = Math.max(...Object.values(s.messages).map(m => m.seq));
    s.latest_seq = base+2; s.inbox_by_agent = {manager:[base+1], 'worker-1':[base+2]};
    await refresh(); assert.equal($('talkbadge').textContent, '2');
    await click($('talkbtn')); assert.equal($('talkbadge').textContent, '1');
    await click($('teamstatus'));
    s.latest_seq++; s.inbox_by_agent.manager.push(s.latest_seq);
    await refresh(); assert.equal($('talkbadge').textContent, '2', 'Status must not mark the hidden chat read');
    const talk = name => $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes(name))
      .all().find(e => e.className.includes('agent-quick-talk'));
    await click(talk('Worker 1')); assert.equal($('talkbadge').textContent, '1');
    await click(talk('Manager')); assert.equal($('talkbadge').textContent, '');
  },
  async fullscreenTalk({assert, $, click, type, getState, refresh, posts, doc, byText, settle}) {
    // Start with the Team rail folded: expanded Talk must expose real, live cards.
    await click($('teamfold'));
    await click($('talkbtn'));
    assert.equal($('talkfullscreen').attrs['aria-pressed'], 'true');
    type($('talkin'), 'manager draft');
    // Let openTalk's deferred initial scroll finish before simulating reading history.
    await new Promise(resolve => setTimeout(resolve, 10));
    const log = $('talklog'), team = $('team'), previousPosts = posts.length;
    log.scrollHeight = 1000; log.clientHeight = 300; log.scrollTop = 123;
    assert.equal(doc.documentElement.dataset.talkFullscreen, 'true');
    assert.equal($('talkwindow').attrs['aria-modal'], 'false');
    assert.equal($('talkfullscreen').attrs['aria-pressed'], 'true');
    assert.equal($('talkfullscreen').textContent, 'Exit Full Screen');
    assert.equal($('talkclose').hidden, true, 'full screen offers a single exit button');
    assert.equal($('teamfold').hidden, true);
    assert.equal($('talkin').value, 'manager draft');
    assert.equal(log.scrollTop, 123);
    assert.strictEqual($('team'), team); // The original Team keeps receiving updates.
    const quickTalk = id => team.all().find(e => e.className.includes('agent-quick-talk') &&
      e.attrs.title === 'Talk to ' + docName(id));
    const docName = id => id === 'worker-1' ? 'Worker 1' : 'Manager';
    assert.ok(quickTalk('worker-1'));
    await click(quickTalk('worker-1'));
    assert.equal($('talkwho').value, 'worker-1');
    assert.equal(doc.documentElement.dataset.talkFullscreen, 'true');
    type($('talkin'), 'worker draft');
    await click(quickTalk('manager'));
    assert.equal($('talkwho').value, 'manager');
    assert.equal($('talkin').value, 'manager draft');
    assert.equal(posts.length, previousPosts); // Resizing and switching never send a message.
    const s = getState();
    s.agents['worker-1'].status = 'failed';
    s.agents['worker-1'].failed_why = 'fullscreen live status';
    await refresh();
    assert.ok(team.all().some(e => e.className.includes('status-row-failed')));
    assert.ok(quickTalk('worker-1')); // Switching remains available after a status update.
    await click($('talkfullscreen'));
    assert.equal(doc.documentElement.dataset.talkFullscreen, 'false');
    assert.equal($('talk').hidden, true, 'Exit Full Screen closes Talk entirely');
    assert.equal($('talkwindow').attrs['aria-modal'], 'true');
    assert.equal($('talkfullscreen').textContent, 'Full Screen');
    assert.equal($('teamfold').hidden, false);
    assert.ok(team.all().some(e => e.className.includes('rail-agent'))); // Restore the earlier Team fold.
    await click($('talkbtn'));
    for (const fn of doc.l.keydown) fn({key:'Escape', preventDefault(){}});
    await settle();
    assert.equal(doc.documentElement.dataset.talkFullscreen, 'false');
    assert.equal($('talk').hidden, true, 'Escape closes full-screen Talk entirely');
    await click($('talkbtn'));
    await click($('teamstatus'));
    await click($('talkfullscreen'));
    assert.equal(doc.documentElement.dataset.talkFullscreen, 'false');
    assert.equal($('talk').hidden, true);
    await click($('talkbtn'));
    assert.equal($('talkfullscreen').attrs['aria-pressed'], 'true');
    assert.equal($('talkin').value, 'manager draft');
  },
  async talk({assert, $, click, lastPost, type, byText, clipboard, getState, refresh, posts, setReply, settle}) {
    await click($('talkbtn')); assert.ok(!$('talk').hidden);
    assert.ok($('talklog').textContent.includes('Hello manager'));
    type($('talkin'), 'please continue'); await click($('talksend'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent, lastPost().text], ['Chat', 'manager', 'please continue']);
    assert.strictEqual($('talkin').value, '');
    let finish;
    setReply(() => new Promise(r => { finish = r; }));
    const discuss = byText($('talkacts'), 'Discuss');
    await click(discuss); await click(discuss);
    assert.ok(byText($('talkacts'), 'Starting…').disabled);
    assert.strictEqual(posts.filter(b => b.type === 'DiscussionStart').length, 1);
    finish({ok: true, queued: true}); await settle();
    assert.ok(byText($('talkacts'), 'Starting…').disabled);
    getState().discussions.manager = {phase: 'open', started: 9000}; await refresh();
    assert.ok(byText($('talkacts'), 'Apply discussion'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent], ['DiscussionStart', 'manager']);
    const terminal = byText($('talkacts'), 'Terminal');
    assert.strictEqual(terminal.attrs.title, 'orch terminal demo manager');
    await click(terminal);
    assert.deepStrictEqual(clipboard, ['orch terminal demo manager']);
  },
  async enterSends({assert, $, click, lastPost, type, settle, posts, setReply}) {
    await click($('talkbtn')); type($('talkin'), 'by key');
    let finish;
    setReply(() => new Promise(resolve => { finish = resolve; }));
    $('talkin').fire('keydown', {key: 'Enter'});
    $('talkin').fire('keydown', {key: 'Enter'});
    assert.ok($('talksend').disabled);
    assert.strictEqual($('talksend').attrs['aria-busy'], 'true');
    type($('talkin'), 'next draft');
    finish({ok: true}); await settle();
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(lastPost().text, 'by key');
    assert.strictEqual($('talkin').value, 'next draft');
    assert.match($('talkstatus').textContent, /waiting/i);
  },
  async discussion({assert, $, click, lastPost, byText, type, settle, getState, refresh}) {
    await click($('talkbtn')); $('talkwho').value = 'critic'; $('talkwho').fire('change'); await settle();
    assert.ok($('talkinfo').textContent.includes('discussion is open'));
    await click(byText($('talkacts'), 'Apply discussion'));
    type($('dlg-b').all().find(e => e.tagName === 'TEXTAREA'), 'go ahead');
    await click(byText($('dlg-a'), 'Apply'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent, lastPost().text], ['DiscussionApply', 'critic', 'go ahead']);
    assert.ok(byText($('talkacts'), 'Applying…').disabled);
    assert.ok(byText($('talkacts'), 'End without applying').disabled);
    getState().discussions.critic.phase = 'applying'; await refresh();
    assert.ok(byText($('talkacts'), 'Applying…').disabled);
    getState().discussions.critic = {phase:'open', started:9000}; await refresh();
    await click(byText($('talkacts'), 'End without applying')); await click(byText($('dlg-a'), 'End it'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent], ['DiscussionEnd', 'critic']);
  },
  async terminalAndNotices({assert, $, click, byText, lastPost, posts}) {
    assert.ok($('notices').textContent.includes('A terminal is open on Critic'));
    await click(byText($('notices'), 'Take back'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent], ['TerminalTakeBack', 'critic']);
    assert.ok(!$('notices').textContent.includes('Worker 1 stopped'));
    assert.ok($('messages').all().some(e => e.className.includes('notice-row') && e.textContent.includes('Worker 1 stopped')));
    await click(byText($('notices'), 'Remove old files')); assert.strictEqual(lastPost().type, 'ConfirmMigration');
  },
  async milestones({assert, $, click, byText, lastPost, type}) {
    await click(byText($('progress'), 'Reopen')); assert.deepStrictEqual([lastPost().type, lastPost().milestone_id], ['ReopenMilestone', 'm0']);
    await click($('changems')); type($('dlg-b').all().find(e => e.tagName === 'TEXTAREA'), 'add a docs step');
    await click(byText($('dlg-a'), 'Ask'));
    assert.deepStrictEqual([lastPost().type, lastPost().text], ['ChangeMilestones', 'add a docs step']);
  },
  async renamedModels({assert, $, click, byText, lastPost, getState, refresh, setReply}) {
    const state = getState(), agent = state.agents['worker-1'];
    const route = 'ccs-claude-agent-plan-my--deepseek-v4.1-flash';
    Object.assign(agent.choice, {backend:'claude', model:route, model_id:'alpha', provider:''});
    agent.actual_model = route;
    const entry = state.catalog.find(m => m.id === 'alpha');
    Object.assign(entry, {backend:'claude', model:route, label:'Old model name'});
    const card = () => $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes('Worker 1'));
    const model = box => box.all().find(e => e.className === 'model-name');
    await refresh();
    assert.equal(model(card()).textContent, 'Old model name');
    const choiceBefore = JSON.stringify(agent.choice), reportedBefore = agent.actual_model;
    const renamed = 'deepseek-v4.1-flash（CNY 2/8 /1M，Ark my）';
    setReply(body => {
      if (body.type === 'ReloadSettings') entry.label = renamed;
      return {ok:true};
    });
    await click($('reloadsettingsbtn'));
    assert.equal(lastPost().type, 'ReloadSettings');
    await refresh();
    assert.equal(model(card()).textContent, renamed);
    assert.equal(JSON.stringify(agent.choice), choiceBefore);
    assert.equal(agent.actual_model, reportedBefore);
    await click(byText(card(), '…'));
    assert.equal(model($('dlg-b')).textContent, renamed);
    assert.ok(model($('dlg-b')).attrs.title.includes(route));
    entry.label = 'deepseek-v4.1-flash（最新版，Ark my）';
    await refresh();
    assert.equal(model(card()).textContent, entry.label);
    assert.equal(model($('dlg-b')).textContent, entry.label);
    agent.actual_model = 'deepseek-v4-1-flash-261017';
    agent.reported_matches_choice = true;
    await refresh();
    assert.equal(model(card()).textContent, entry.label);
  },
  async models({assert, $, click, byText, lastPost, type, getState, refresh}) {
    const agent = getState().agents['worker-1'];
    agent.status = 'idle';
    Object.assign(agent.choice, {backend: 'qoder', model: 'GLM-5.4', model_id: 'qoder.GLM-5.4', provider: ''});
    getState().catalog.push({backend: 'qoder', model: 'GLM-5.4', id: 'qoder.GLM-5.4', efforts: ['high']});
    Object.assign(agent.choices[0], agent.choice);
    agent.actual_model = 'gmodel_latest';
    await refresh();
    const card = $('team').all().filter(e => e.className.split(' ').includes('agent')).find(c => c.textContent.includes('Worker 1'));
    await click(byText(card, '…'));
    await click(byText($('dlg-b'), 'Model'));
    assert.ok($('dlg').open); const body = $('dlg-b');
    assert.strictEqual(card.all().find(e => e.className === 'model-name').textContent, 'gmodel_latest');
    assert.ok(body.textContent.includes('Current model: GLM-5.4') && body.textContent.includes('CLI reports gmodel_latest') && body.textContent.includes('Switch to'));
    assert.ok(body.textContent.includes('Alpha') && body.textContent.includes('Backups'));
    const sels = body.all().filter(e => e.tagName === 'SELECT'); assert.strictEqual(sels.length, 4, 'primary and backup each have model and effort');
    assert.strictEqual(sels[0].value, 'qoder.GLM-5.4');
    sels[0].value = 'beta'; sels[0].fire('change'); await new Promise(r => setTimeout(r, 5));
    const eff = body.all().filter(e => e.tagName === 'SELECT')[1]; eff.value = 'high'; eff.fire('change');
    await click(byText(body, 'Switch'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent, lastPost().model_id, lastPost().effort], ['ChooseModel', 'worker-1', 'beta', 'high']);
    await click(byText(body.all().find(e => e.className.startsWith('backup-card')), 'Use'));
    assert.deepStrictEqual([lastPost().type, lastPost().backup], ['ChooseModel', 'slow']);
  },
  async backupOrderCopyAndEffort({assert, $, click, byText, posts, getState, refresh, setReply}) {
    const state = getState(), worker = state.agents['worker-1'];
    worker.status = 'idle'; worker.choice.effort = 'high';
    worker.choices = [worker.choice, {...worker.choice, model_id:'alpha', effort:'low'},
      {...worker.choice, model_id:'beta', model:'b', effort:'high'}];
    const levels = ['none','minimal','low','medium','high','xhigh','max','ultra'];
    Object.assign(state.catalog.find(m => m.id === 'alpha'), {efforts:levels, effort_probed:true, effort_validated:false,
      effort_note:'hidden explanation', effort_results:levels.map(level => ({level,status:'accepted'}))});
    await refresh();
    const card = $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes('Worker 1'));
    assert.strictEqual(card.all().find(e => e.className === 'agent-when').textContent, 'high');
    await click(byText(card, '…')); await click(byText($('dlg-b'), 'Model'));
    const body = $('dlg-b'), cards = () => body.all().filter(e => e.className.startsWith('backup-card'));
    const heading = body.all().find(e => e.className === 'backup-heading');
    const applyRow = body.all().find(e => e.className === 'backup-apply');
    assert.ok(applyRow.textContent.includes('Apply to') && applyRow.textContent.includes('✓'));
    assert.ok(applyRow.all().find(e => e.attrs['aria-label'] === 'Confirm apply backups'));
    assert.ok(byText(heading, 'Save') && byText(heading, '+ Add'));
    assert.ok(!cards()[0].all().some(e => e.tagName === 'LABEL' && e.textContent === 'Effort'));
    assert.ok(cards()[0].all().find(e => e.attrs.title === 'Move backup up').disabled);
    assert.ok(cards()[1].all().find(e => e.attrs.title === 'Move backup down').disabled);
    await click(cards()[0].all().find(e => e.attrs.title === 'Move backup down'));
    assert.deepStrictEqual(cards().map(c => c.all().find(e => e.tagName === 'SELECT').value), ['beta','alpha']);
    assert.strictEqual(posts.length, 0);
    const checks = body.all().filter(e => e.tagName === 'INPUT' && (e.attrs['aria-label'] || '').startsWith('Apply backups to '));
    const check = checks.find(e => e.attrs['aria-label'] === 'Apply backups to Manager');
    assert.ok(check); check.checked = true; check.fire('change');
    assert.strictEqual(posts.length, 0, 'checking a role does not apply anything');
    setReply(b => ({ok:true,shown:'Backups applied.',data:{backups:b.backups}}));
    await click(body.all().find(e => e.attrs['aria-label'] === 'Confirm apply backups'));
    const copy = posts.find(b => b.type === 'CopyBackups');
    assert.deepStrictEqual(copy.targets, ['manager']);
    assert.deepStrictEqual(copy.backups, [{model_id:'beta',effort:'high'},{model_id:'alpha',effort:'low'}]);
    assert.ok(!posts.some(b => b.type === 'ChooseModel' || b.type === 'SaveBackups'));
    const line = () => cards()[1].all().find(e => e.className === 'effort-probe-line');
    assert.ok(!line().textContent.includes('hidden explanation') && !line().textContent.includes('Probe results'));
    assert.ok(line().textContent.includes('Effort levels have been validated'));
    assert.strictEqual(line().all().find(e => e.tagName === 'BUTTON').textContent, 'Probe again');
    assert.deepStrictEqual(cards()[1].all().find(e => e.attrs['aria-label'] === 'Backup effort 2').children.map(e => e.value), levels);
    state.effort_probes = {alpha:{status:'running',shown:'ignored'}}; await refresh();
    const running = line();
    assert.ok(running.textContent.includes('Probing in the background. You can close this window.'));
    assert.ok(!running.textContent.includes('Effort levels are not validated'));
    assert.ok(running.textContent.includes('Probing in the background. You can close this window.'));
    assert.strictEqual(running.all().find(e => e.tagName === 'BUTTON').textContent, 'Probing…');
    assert.ok(running.all().find(e => e.tagName === 'BUTTON').className.includes('link'));
  },
  async backupEditing({assert, $, click, byText, posts, getState, refresh, setReply, settle}) {
    getState().agents['worker-1'].status = 'idle';
    await refresh();
    const card = $('team').all().find(e => e.className.split(' ').includes('agent') && e.textContent.includes('Worker 1'));
    await click(byText(card, '…')); await click(byText($('dlg-b'), 'Model'));
    const body = $('dlg-b'), cards = () => body.all().filter(e => e.className.startsWith('backup-card'));
    const select = (label, value) => { const e = body.all().find(e => e.attrs['aria-label'] === label); e.value = value; e.fire('change'); };
    assert.strictEqual(posts.length, 0, 'opening never tests connections');
    select('Backup model 1', 'alpha'); await settle();
    select('Backup effort 1', 'high'); await settle();
    await click(byText(body, '+ Add'));
    assert.strictEqual(cards().length, 2);
    select('Backup model 2', 'beta'); await settle();
    select('Backup effort 2', 'low'); await settle();
    assert.strictEqual(posts.length, 0, 'editing never tests connections');
    setReply(b => b.type === 'SaveBackups' ? {ok:true, data:{backups:b.backups || []}} :
      {ok:true, job:{id:'t1', model_id:'beta', status:'running', shown:'Testing in the background. You can close this window.'}});
    await click(byText(cards()[1], 'Test connection'));
    assert.strictEqual(posts.at(-1).model_id, 'beta');
    assert.ok(cards()[1].textContent.includes('Testing…'), 'the test runs in the controller, not the dialog');
    assert.ok(!byText(body, 'Save').disabled, 'a running test does not prevent saving');
    getState().connection_tests = {beta:{status:'failed',shown:'No credit'}}; await refresh();
    assert.ok(cards()[1].textContent.includes('Failed · No credit'));
    assert.ok(byText(cards()[1], 'Test again'), 'a tested model offers another test');
    assert.ok(!cards()[0].textContent.includes('Failed'), 'only the tested backup shows a result');
    await click(byText(body, 'Save'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(posts.at(-1).backups)),
      [{model_id:'alpha',effort:'high'}, {model_id:'beta',effort:'low'}]);
    assert.strictEqual(posts.filter(b => b.agent === 'worker-1' && b.model_id === 'beta' && !b.type).length, 1);
    await click(byText(cards()[0], '×'));
    await click(byText(cards()[0], '×'));
    await click(byText(body, 'Save'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(posts.at(-1).backups)), []);
  },
  async switchPending({assert, $, click, byText, lastPost, getState, refresh}) {
    const card = $('team').all().filter(e => e.className.split(' ').includes('agent')).find(c => c.textContent.includes('Worker 1'));
    assert.ok(card.textContent.includes('Switch waiting for current turn'));
    await click(byText(card, '…'));
    await click(byText($('dlg-b'), 'Model'));
    assert.ok($('dlg-b').textContent.includes('Switch waiting for current turn: Beta'));
    await click(byText($('dlg-b'), 'Switch now')); assert.deepStrictEqual([lastPost().type, lastPost().agent], ['ForceSwitch', 'worker-1']);
    const a = getState().agents['worker-1'];
    a.status = 'idle'; a.holds = []; a.jobs = [];
    await refresh();
    assert.ok($('dlg-b').textContent.includes('Switch requested: Beta'));
    for (const [step, label] of [['testing', 'Testing new model'], ['opening', 'Opening model session'], ['confirming', 'Session reopened · awaiting confirmation']]) {
      a.switch.step = step; await refresh();
      assert.ok($('team').textContent.includes(label) && $('dlg-b').textContent.includes(label + ': Beta'));
    }
    a.choice.model_id = 'removed-from-catalog'; await refresh();
    const picker = $('dlg-b').all().find(e => e.tagName === 'SELECT');
    assert.strictEqual(picker.value, '');
    assert.ok(byText($('dlg-b'), 'Queue switch').disabled);
    picker.value = 'beta'; picker.fire('change');
    await click(byText($('dlg-b'), 'Queue switch'));
    assert.strictEqual(lastPost().type, 'ChooseModel');
    assert.strictEqual(lastPost().force, false);
    a.queued_model = {model: 'astra'}; await refresh();
    assert.ok($('team').textContent.includes('astra queued after the current turn'));
    assert.ok(byText($('dlg-b'), 'Replace queued switch'));
    await click(byText($('dlg-b'), 'Cancel queued switch'));
    assert.strictEqual(lastPost().cancel_queued, true);
    a.switch = null; a.queued_model = null;
    const workerCard = () => $('team').all().find(e => e.className.split(' ').includes('agent') &&
      e.textContent.includes('Worker 1'));
    const stateLabel = () => workerCard().all().find(e => e.className === 'agent-state').textContent;
    a.status = 'idle'; a.holds = ['turn']; await refresh();
    assert.strictEqual(stateLabel(), 'Compacting');
    a.holds = []; a.compacted_at = getState().now; await refresh();
    assert.ok(stateLabel().startsWith('Compacted'));
    a.compacted_at = 0;
    a.status = 'writing'; a.actual_model = 'astra'; a.last_output = 0; a.writing_since = 0; await refresh();
    assert.strictEqual(stateLabel(), 'Writing');
    assert.strictEqual(workerCard().all().find(e => e.className === 'model-name').textContent, 'astra');
    a.status = 'waiting_job'; a.jobs = ['worker-1/j7']; a.proc = true; await refresh();
    assert.ok(stateLabel().includes('Waiting for job'));
    a.proc = false; a.retry = {cli_resume: true, why: 'CLI process exited'}; await refresh();
    assert.ok(stateLabel().includes('Resuming saved CLI session · job running'));
    a.can_retry_now = true; a.retry.until = 12345; await refresh();
    await click(byText(workerCard(), 'Retry now'));
    assert.deepStrictEqual([lastPost().type, lastPost().agent, lastPost().retry_until], ['RetryAgent', 'worker-1', 12345]);
    assert.ok(byText($('dlg-b'), 'Retry now'));
    a.can_retry_now = false; await refresh();
    assert.ok(!byText(workerCard(), 'Retry now'));
    assert.ok(!$('dlg-b').textContent.includes('Confirming new model'));
  },
  async teamFold({assert, $, click}) {
    const cards = () => $('team').all().filter(e => e.className.split(' ').includes('agent'));
    const n = cards().length;
    assert.ok(n >= 3);
    const summaries = () => $('team').all().filter(e => e.className === 'agent-sum');
    await click($('teamcards'));
    assert.ok(summaries().every(e => e.attrs['aria-expanded'] === 'true'));
    assert.strictEqual($('teamcards').textContent, 'Fold all');
    await click(summaries()[0]);
    assert.strictEqual($('teamcards').textContent, 'Expand all');
    await click($('teamcards')); await click($('teamcards'));
    assert.ok(summaries().every(e => e.attrs['aria-expanded'] === 'false'));
    await click($('teamfold'));
    assert.ok($('workspace').className.includes('team-folded'));
    const rail = $('team').all().filter(e => e.className === 'rail-agent');
    assert.strictEqual(rail.length, n);
    assert.strictEqual(cards().length, 0);
    await click(rail[1]);  // the manager, then each worker with its own critic after it (docs/pairs.md)
    assert.ok($('workspace').className.includes('team-folded'));
    assert.ok($('dlg').open && $('dlg-h').textContent.includes('Worker 1'));
  },
  async golden({assert, $, click, byText, lastPost, type, settle}) {
    const card = $('goldcard'); card.open = true; card.fire('toggle'); await settle();
    assert.ok($('golden').textContent.includes('Always be kind.'));
    await click(byText($('golden'), 'Edit'));
    const ta = $('golden').all().find(e => e.tagName === 'TEXTAREA'); type(ta, 'Always be kind and brief.');
    await click(byText($('golden'), 'Save'));
    assert.deepStrictEqual([lastPost().type, lastPost().text, lastPost().base], ['EditGolden', 'Always be kind and brief.', 'd1']);
  },
  async audit({assert, $, click, byText, lastPost, type, settle}) {
    const card = $('auditcard'); card.open = true; card.fire('toggle'); await settle();
    assert.ok($('audit').textContent.includes('All fine.'));
    await click(byText($('audit'), 'Run audit')); assert.strictEqual(lastPost().type, 'AuditRun');
    await click(byText($('audit'), 'Edit notes'));
    type($('audit').all().find(e => e.tagName === 'TEXTAREA'), 'new notes');
    await click(byText($('audit'), 'Save'));
    assert.deepStrictEqual([lastPost().type, lastPost().text, lastPost().base], ['AuditNotes', 'new notes', 'n1']);
  },
  async messageDetail({assert, $, gets, refresh, getState, settle, click, clipboard}) {
    const detail = id => $('messages').all().find(e => e.dataset.message === id);
    const open = async node => { assert.ok(node); node.open = true; node.fire('toggle'); await settle(); };
    const fold = (row, label) => row.all().find(e => e.tagName === 'DETAILS' && e.children[0].textContent === label);
    const row = detail('mu');
    await open(row);
    assert.ok(!gets.some(u => u.startsWith('api/message?')));
    assert.ok(!fold(row, 'What Manager received'));   // what the recipient got is not shown
    assert.ok(!row.children[1].textContent.includes('Delivered.'));   // the status sits in the head line, not before the text
    const written = detail('mr');
    await open(written);
    assert.ok(!gets.some(u => u.startsWith('api/turn')));
    const input = fold(written, "Input");
    await open(input);
    assert.ok(input.textContent.includes('TURN INPUT'));
    assert.ok(!input.textContent.includes('SYSTEM INSTRUCTIONS'));
    await open(fold(input, 'System instructions for Manager'));
    assert.ok(input.textContent.includes('SYSTEM INSTRUCTIONS'));
    await open(fold(written, "Whole Output"));
    assert.ok(written.textContent.includes('WHOLE REPLY'));
    const state = getState();
    state.messages.mr.status = 'delivered';
    await refresh();
    assert.ok(detail('mr').open && fold(detail('mr'), "Whole Output").open);
    assert.strictEqual(gets.filter(u => u.startsWith('api/turn')).length, 1);
    await click($('messages-fold-all'));
    assert.ok($('messages').querySelectorAll('details').every(section => !section.open));
    state.messages.mr.status = 'answered';
    await refresh();
    assert.ok(!detail('mr').open);
    await open(detail('mr'));
    assert.ok(!fold(detail('mr'), 'Input').open && !fold(detail('mr'), 'Whole Output').open);
    const path = '/shared/full_6_cases/README (final).md';
    state.messages.mr.body = '**[README](file://' + path + ')** and [**report**](file:///shared/report.md)';
    const citation = '/root/nas_work/baseab/deliverables/m2/data_inspection/report.md:93';
    state.messages.mr.body += ' [Truncation](' + citation + ')';
    await refresh();
    const pathButton = box => box.querySelectorAll('button').find(b => b.textContent === path);
    const boldLinks = detail('mr').querySelectorAll('b').map(el => el.querySelector('button')).filter(Boolean);
    assert.deepStrictEqual(boldLinks.map(el => el.textContent), [path, '/shared/report.md']);
    await click(pathButton(detail('mr')));
    await click($('talkbtn'));
    await click(pathButton($('talklog')));
    await click($('talklog').querySelectorAll('button').find(b => b.textContent === 'Truncation'));
    assert.deepStrictEqual(clipboard, [path, path, citation]);
  },
  async restoredFilters({assert, $, byText, gets}) {
    assert.strictEqual(byText($('who'), 'Critic 1').attrs['aria-pressed'], 'false');
    assert.strictEqual($('msearch').value, 'Hello manager');
    assert.strictEqual($('orch-notes').checked, false);
    assert.strictEqual($('show-discussions').checked, false);
    const first = new URLSearchParams(gets.find(u => u.startsWith('api/messages?')).split('?')[1]);
    assert.strictEqual(first.get('discussions'), '0');
    assert.deepStrictEqual([first.get('off'), first.get('q'), first.get('notes')], ['critic', 'Hello manager', '0']);
  },
  async timelinePage({assert, $, byText, click, gets, refresh, getState, settle, store, type}) {
    const state = getState();
    for (let seq = 6; seq <= 83; seq++) {
      const m = {id: 'typed-' + seq, seq, sender: 'manager', recipient: 'critic', body: 'Record ' + seq, status: 'answered'};
      state.messages[m.id] = m;
    }
    await refresh();
    const ids = () => $('messages').children.map(row => row.dataset.message);
    assert.strictEqual(ids().length, 30);
    assert.strictEqual(ids()[0], 'typed-83');   // the newest on top
    assert.strictEqual(ids().at(-1), 'typed-54');
    assert.strictEqual($('remaining').textContent, '53 older');
    assert.ok(!$('show-all').hidden);
    await click($('older'));
    assert.strictEqual(ids().length, 60);
    assert.ok(gets.some(url => url.includes('before=54')));
    assert.strictEqual(ids()[0], 'typed-83');   // older ones go below
    assert.strictEqual(ids().at(-1), 'typed-24');
    assert.ok($('show-all').hidden);
    await click($('older'));
    assert.strictEqual(ids().length, 83);
    assert.ok($('message-pages').hidden);
    await click(byText($('who'), 'Critic 1'));   // one chip per agent: the critic's lines go
    assert.ok(ids().length < 83 && ids().every(id => getState().messages[id].sender !== 'critic'));
    assert.deepStrictEqual(JSON.parse(store['orch-message-hidden']), ['critic']);
    await click(byText($('who'), 'Critic 1')); assert.strictEqual(ids().length, 30);   // back on; a filter change starts at the first page
    $('orch-notes').checked = false;
    $('orch-notes').fire('change');
    await settle();
    assert.ok(ids().length < 83);
    assert.strictEqual(store['orch-message-notes'], '0');
    type($('msearch'), 'Hello manager');
    assert.strictEqual(store['orch-message-search'], 'Hello manager');
    await new Promise(resolve => setTimeout(resolve, 12));
    await settle();
    assert.deepStrictEqual(ids(), ['mu']);
    await click(byText($('who'), 'You'));
    assert.strictEqual($('messages').children.length, 0);
  },
  async answeredWithoutGates({assert, $, getState, refresh}) {
    const gates = getState().gates;
    Object.values(gates).forEach(g => { g.closed = 1; g.answer = {text: 'yes'}; });
    await refresh();
    assert.ok($('needs').hidden);
  },
  async caps({assert, $, byText, click, getState, refresh, gets}) {
    const state = getState();
    for (let seq = 6; seq <= 27; seq++) {
      const m = {id: 'talk-' + seq, seq, sender: 'manager', recipient: 'user', body: 'Conversation ' + seq, status: 'delivered'};
      state.messages[m.id] = m;
    }
    state.checklist.steps[0].items = Array.from({length: 22}, (_, i) => [false, 'Task number ' + (i + 1)]);
    await refresh();
    assert.ok($('progress').textContent.includes('Task number 1'));   // the whole checklist, every step, is shown
    assert.ok($('progress').textContent.includes('Task number 22'));
    assert.ok(!gets.some(u => u.includes('talk=manager')));
    await click($('talkbtn'));
    assert.ok(gets.some(u => u.includes('talk=manager') && u.includes('limit=15')));
    assert.ok(!$('talklog').textContent.includes('Hello manager'));
    assert.ok($('talklog').textContent.includes('Conversation 27'));
    await click(byText($('talklog'), 'Show more'));
    assert.ok($('talklog').textContent.includes('Hello manager'));
  },
  async oldRuns({assert, $, click, byText, settle}) {
    await click($('runsbtn'));
    await click(byText($('dlg-b'), 'Open')); await settle();
    assert.ok($('oldnote').textContent.includes('earlier run')); assert.ok($('messages').textContent.includes('old words'));
    assert.ok($('needs').hidden);
    await click(byText($('oldnote'), 'Back to the current run'));
    assert.ok($('team').textContent.includes('Worker 1'));
  },
  async firstTextFoldsInput({assert, $, click, sources, refresh, getState, setLiveReply}) {
    const state = getState(), id = 'r001-t02-manager', agent = state.agents.manager;
    agent.status = 'writing';
    state.turns.manager = {id, status: 'running', started: state.now};
    agent.last_output = state.now;
    setLiveReply(() => ({items: [], more: false}));
    await refresh();
    await click($('talkbtn'));
    const inputs = () => ['messages', 'talklog'].map(box => $(box).all().find(e => e.className === 'writing-input'));
    const original = inputs();
    assert.ok(original.every(e => e.open));
    state.turns.manager.reported_model = 'model-a';
    await refresh();
    assert.ok(inputs().every((e, i) => e !== original[i] && e.open));
    sources[0].l.live({data: JSON.stringify({agent: 'manager', turn: id, n: 1, k: 'text', s: 'First line'})});
    assert.ok(inputs().every(e => !e.open));
    // Browsers queue details toggle events, even for a row replaced before delivery.
    original.forEach(e => e.fire('toggle'));
    state.turns.manager.reported_model = 'model-b';
    await refresh();
    assert.ok(inputs().every(e => !e.open), 'a stale toggle must not reopen Input after the first line');
    inputs()[0].open = true;
    state.turns.manager.reported_model = 'model-c';
    await refresh();
    assert.deepStrictEqual(inputs().map(e => e.open), [true, false], 'preserve a manual reopen in its own view');
  },
  async toolsInsideWriting({assert, $, sources, settle, refresh, getState, setLiveReply}) {
    const state = getState(), turn = 'r001-t02-manager';
    state.agents.manager.status = 'writing';
    state.turns.manager = {id: turn, status: 'running', started: state.now - 2};
    const event = (n, k, s, extra) => ({agent: 'manager', turn, n, at: state.now - 1, k, s, ...extra});
    state.agents.manager.last_output = state.turns.manager.started;
    state.messages.middle = {id: 'middle', seq: 9000, sender: 'user', recipient: 'worker-1',
      status: 'delivered', body: 'Newer than turn start', created: state.now + 5};
    setLiveReply(() => ({items: [], more: false}));
    await refresh();
    const row = kind => $('messages').children.find(el => el.dataset.message === kind + ':' + turn);
    const tools = () => row('writing').all().filter(e => e.className === 'writing-tool-line');
    assert.ok(!row('input'));
    const input = row('writing').all().find(el => el.className === 'writing-input');
    assert.ok(input.open);
    assert.strictEqual(input.querySelector('pre').textContent, 'TURN INPUT\nSecond paragraph');
    assert.ok(row('writing').children[1].textContent.includes('Waiting for text'));
    assert.strictEqual($('messages').children[0].dataset.message, 'middle');
    sources[0].l.live({data: JSON.stringify(event(1, 'tool', 'Recorded read label', {at: state.now + 60}))});
    await settle();
    assert.strictEqual($('messages').children[0], row('writing'));
    assert.ok(!input.open, 'first tool folds the input');
    assert.deepStrictEqual(tools().map(e => e.attrs.title), ['Recorded read label']);
    input.open = true;
    input.fire('toggle');
    assert.ok(!$('team').all().some(el => el.tagName === 'BUTTON' && el.textContent === 'Activity'));

    const stream = (...args) => sources[0].l.live({data: JSON.stringify(event(...args))});
    stream(2, 'tool', 'Read', {tool_id: 'read-1'});
    stream(3, 'tool', 'Read', {tool_id: 'read-1', call: 'read\n{"path":"/tmp/the plan.md"}'});
    await settle();
    assert.ok(!$('messages').children.some(el => el.dataset.message?.startsWith('tool:')));
    assert.deepStrictEqual(tools().map(e => e.attrs.title), ['Recorded read label', 'read: /tmp/the plan.md']);
    stream(4, 'text', 'Draft reply');
    await settle();
    assert.ok(input.open, 'the user can reopen input without later tokens folding it again');
    assert.strictEqual(row('writing').all().find(e => e.className === 'writing-text').textContent, 'Draft reply');
    stream(5, 'tool', 'Shell', {call: 'Shell\n' + JSON.stringify({command: 'echo one\necho two'})});
    stream(6, 'text', 'First ', {block_id:'a'});
    stream(7, 'text', 'line\nSecond', {block_id:'a'});
    stream(8, 'text', 'New paragraph', {block_id:'b'});
    await settle();
    assert.strictEqual(tools().at(-1).attrs.title, 'Shell: echo one\necho two');
    const output = row('writing').all().find(e => e.className === 'writing-text');
    assert.deepStrictEqual(output.children.map(el => el.textContent), ['Draft reply', 'First lineSecond', 'New paragraph']);
    assert.strictEqual(output.children[1].all().filter(el => el.tagName === 'BR').length, 1);
  },
  async milestoneReviewTables({assert, $, refresh, getState}) {
    const state = getState();
    const table = (criterion, finding) => '| Criterion | Score | Finding |\n|---|---:|---|\n| ' + criterion + ' | 5/5 | ' + finding + ' |';
    state.gates.review = {id: 'review', kind: 'milestone', agent: 'manager', opened: state.now, closed: 0, options: [],
      text: [table('Quality', 'Earlier finding'), 'Recommendation: start Q1 only.',
        table('Quality', 'Revised finding'), table('Readiness', 'Independent check')].join('\n\n'),
      summary: 'Review complete.'};
    await refresh();
    assert.strictEqual($('needs').all().filter(el => el.tagName === 'TABLE').length, 2);
    const text = $('needs').textContent;
    assert.ok(text.includes('Revised finding') && !text.includes('Earlier finding'));
    assert.ok(text.includes('Recommendation: start Q1 only.') && text.includes('Independent check') && text.includes('Review complete.'));
  },
  async jobDetails({assert, $, byText, click, refresh, getState, posts}) {
    const state = getState(), job = state.jobs['worker-1/j7'];
    job.label = 'long command preview';
    job.command = '# ' + 'x'.repeat(230) + '\nnpm test';
    await refresh();
    const preview = () => $('team').all().find(e => e.className === 'job-preview');
    assert.ok(preview() && preview().textContent.includes('npm test'));
    const card = () => $('team').all().find(e => e.className.startsWith('agent status-row-') && e.textContent.includes('Worker 1'));
    await click(byText(card(), '…'));
    assert.ok($('dlg').open && $('dlg-h').textContent.includes('Worker 1'));
    assert.strictEqual($('dlg-b').querySelector('pre').textContent, job.command);

    job.state = 'ended'; job.ended = state.now; job.exit_code = 0;
    await refresh();
    assert.ok($('dlg').open && !$('dlg-b').querySelector('pre'), 'ended jobs disappear from the window');
    assert.ok(!preview(), 'a finished job is removed from the worker card');
    await click(byText($('dlg-a'), 'Close'));
    assert.strictEqual(posts.length, 0, 'opening details never controls the job');
  },
  async liveReplyInMessages({assert, $, sources, gets, settle, refresh, getState, setLiveReply, click}) {
    const state = getState(), turn = 'r001-t02-manager';
    const line = (n, s, extra) => ({agent: 'manager', n, k: 'text', s, turn, ...extra});
    state.agents.manager.status = 'writing';
    state.turns.manager = {id: turn, status: 'running', started: state.now - 1};
    setLiveReply(url => url.endsWith('&before=5') ?
      {items: [line(3, 'unrelated prior turn', {turn: 'r001-t01-manager'}), line(4, 'Draft')], more: false} :
      {items: [line(5, ' plan')], more: true});
    await refresh();
    const writing = () => $('messages').children.find(row => row.dataset.message === 'writing:' + turn);
    const row = writing();
    const body = () => row.all().find(e => e.className === 'writing-text');
    assert.ok(row && row.open);
    assert.strictEqual($('messages').children[0], row);
    assert.ok(row.children[0].textContent.includes('Writing'));
    assert.strictEqual(body().textContent, 'Draft plan');
    assert.ok(!row.all().find(e => e.className === 'writing-input').open, 'loaded text folds the input');
    assert.ok(gets.includes('api/live?agent=manager&tail=500&before=5'));
    await click($('talkbtn'));
    const talkWriting = () => $('talklog').all().find(el => el.dataset.message === 'writing:' + turn);
    assert.ok(talkWriting().textContent.includes('Draft plan') && talkWriting().textContent.includes('TURN INPUT'));

    const stream = item => sources[0].l.live({data: JSON.stringify(item)});
    stream(line(6, ' evolving'));
    stream(line(6, ' evolving'));
    stream(line(7, 'tool label', {k: 'tool'}));
    await settle();
    assert.ok(!talkWriting().all().find(e => e.className === 'writing-input').open);
    assert.strictEqual(writing(), row, 'streaming preserves the open row');
    assert.strictEqual(body().textContent, 'Draft plan evolving');
    assert.ok(row.textContent.includes('tool label'));
    assert.ok(talkWriting().textContent.includes('Draft plan evolving') && talkWriting().textContent.includes('tool label'));
    await click($('talkclose'));

    setLiveReply(url => url.includes('tail=500') ?
      {items: [line(4, 'Draft'), line(5, ' plan'), line(6, ' evolving'), line(8, ' again')], more: false} :
      {items: [], next: 9});
    sources[0].l.bye();
    sources[1].onopen();
    await settle();
    assert.strictEqual(body().textContent, 'Draft plan evolving again');
    await click($('talkbtn'));
    assert.ok(talkWriting().textContent.includes('Draft plan evolving again'));
    $('talkwho').value = 'critic'; $('talkwho').fire('change');
    assert.ok(!talkWriting());
    $('talkwho').value = 'manager'; $('talkwho').fire('change');
    assert.ok(talkWriting());

    state.agents.manager.status = 'idle';
    state.turns.manager.status = 'ok';
    state.messages.final = {id: 'final', seq: 50, created: state.now, sender: 'manager', recipient: 'user',
      turn, status: 'delivered', body: 'Final plan for review.'};
    await refresh();
    assert.strictEqual(writing(), undefined);
    const final = $('messages').children.find(el => el.dataset.message === 'final');
    assert.ok(final && final.open && final.children[1].textContent.includes('Final plan for review.'));
    assert.ok(!$('messages').textContent.includes('tool label') && !$('messages').textContent.includes('Draft plan evolving'));
    assert.ok(!talkWriting() && !$('talklog').textContent.includes('tool label'));
    assert.strictEqual($('talklog').textContent.split('Final plan for review.').length, 2);
  },
  async commandRetriesWithSameId({assert, $, click, posts, setReply}) {
    let n = 0;
    setReply(() => { if (n++ === 0) throw new Error('network'); return {ok: true, shown: 'Done.', choices: [], data: {}}; });
    await click($('addworker')); await click(byText($('dlg-a'), 'Add agents')); await new Promise(r => setTimeout(r, 30));
    assert.ok(posts.length >= 2 && posts[0].id === posts[1].id, 'same id again');
  },
};
"""


def state_fixture():
    t = 1_800_000_000.0
    snap = snapshot(
        agent("worker-1", status="writing", assignment=Assignment("m5", "fix the parser", t - 600), actual_model="1.0 actual",
              last_output=t - 90),
        agent("worker-2", lifecycle="closed", status="closed"),
        milestone("m0", "done", title="Earlier work", score=4.0),
        milestone("m1", "current", title="Build it", text="Make the thing."),
        message("mu", "manager", USER, "Hello manager", trigger="user_chat"),
        message("mr", USER, "manager", "Hi there. <img src=x onerror=alert(1)>", needs_answer=False, status="waiting",
                holds=["question"]),
        message("mw", USER, "worker-1", "I finished the parser.", needs_answer=False, trigger="worker", status="delivered"),
        message("mn", USER, ORCH, "Worker 1 stopped.", needs_answer=False, status="delivered",
                text=TextRef(TextKey.NOTE_AGENT_FAILED, {"agent": "worker-1", "why": "x"})),
        message("mm", USER, ORCH, "Old files can go.", needs_answer=False, status="delivered",
                text=TextRef(TextKey.NOTE_MIGRATED, {"files": []})),
        gate("gq", "question", text="Shall we ship?", options=["Yes", "No"], agent="manager", opened=t - 50),
        gate("gp", "pause", words=TextRef(TextKey.GATE_SILENCE, {"attempts": 3}), opened=t - 40),
        gate("gc", "milestone_change", words=TextRef(TextKey.GATE_MILESTONE_CHANGE, {}), opened=t - 30,
             old=[milestone("m1", title="Old title")], new=[milestone("m1", title="New title")]),
        job("worker-1/j7", agent="worker-1", label="npm test", started=t - 300),
        Discussion("critic", started=t - 10),
        Terminal("critic", opened=t - 20),
        now=t, run=RunInfo(id="r1", project="demo", started=t - 900),
        catalog=[ModelInfo("alpha", "claude", model="a", label="Alpha", efforts=["low", "high"], default_effort="low"),
                 ModelInfo("beta", "claude", model="b", label="Beta", efforts=["low", "high"], default_effort="low")],
    )
    # the notice messages are from Orch; the contract has `sender` ORCH
    for mid in ("mn", "mm"):
        snap.messages[mid].sender, snap.messages[mid].recipient, snap.messages[mid].created = ORCH, USER, t - 60
    for mid in ("mu", "mr", "mw"):
        snap.messages[mid].created = t - 100
    snap.messages["mu"].sender, snap.messages["mu"].recipient = USER, "manager"
    snap.messages["mr"].sender, snap.messages["mr"].recipient = "manager", USER
    snap.messages["mr"].turn = "r001-t01-manager"
    snap.messages["mw"].sender, snap.messages["mw"].recipient = "worker-1", USER
    for aid, ag in snap.agents.items():
        if aid != "worker-1":
            ag.last_output = 0.0
    w = snap.agents["worker-1"]
    w.choices = [Choice("claude", model="a", model_id="alpha", effort="low"), Choice("claude", model="s", name="slow", model_id="slow")]
    w.choice = w.choices[0]
    w.proc = ProcRef(pid=1)
    snap.agents["manager"].choice = Choice("claude", model="a", model_id="alpha")
    snap.milestones[0].status = MilestoneStatus.DONE
    snap.checklist = Checklist(path="x", steps=[ChecklistStep("Parser", False, [(True, "read"), (False, "write")])])
    d = public_state(snap)
    d["rev"] = 1
    for g in d["gates"].values():
        if g["words"]:
            g["words"]["shown"] = "Orch words for " + g["id"][:0] + "this gate."
    for m in d["messages"].values():
        if m["text"]:
            m["text"]["shown"] = m["body"]
    return d, snap


@unittest.skipUnless(NODE, "node is not installed")
class TestSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        # one file: the scenarios are declared before the runner starts
        src = SCENARIOS_JS.replace("global.SC =", "var SC =") + "\n" + DOM_JS
        (cls.tmp / "dom.js").write_text(src, encoding="utf-8")
        d, snap = state_fixture()
        cls.state = d
        cls.fixture = {"state": d, "internal": ["gq", "gp", "gc", "worker-1/j7", "mu", "mr", "mw", "r1"]}

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_scenario(self, name, mutate=None):
        fx = json.loads(json.dumps(self.fixture))
        if mutate:
            mutate(fx["state"])
        (self.tmp / "fx.json").write_text(json.dumps(fx), encoding="utf-8")
        r = subprocess.run([NODE, str(self.tmp / "dom.js"), str(PAGE), str(self.tmp / "fx.json"), name],
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr[-2500:])

    def test_state_has_the_shape_the_page_reads(self):
        d = self.state
        for k in ("agents", "messages", "gates", "milestones", "checklist", "catalog", "jobs", "terminals", "discussions", "now"):
            self.assertIn(k, d)
        self.assertIn("waiting", d["agents"]["worker-1"])
        self.assertNotIn("rendered", next(iter(d["messages"].values())))

    def test_fullscreen_talk_keeps_live_team_switching_and_drafts(self):
        self.run_scenario("fullscreenTalk")

    def test_model_notices_can_be_dismissed_without_hiding_new_events(self):
        self.run_scenario("agentNotices")

    def test_fullscreen_status_switches_with_talk_and_preserves_drafts(self):
        self.run_scenario("statusInFullscreen")

    def test_status_agent_picker_jumps_without_switching_chats(self):
        self.run_scenario("statusJump")

    def test_add_worker_only_sends_the_independent_worker_flag(self):
        self.run_scenario("addWorkerOnly")

    def test_unread_counts_are_per_agent_and_status_does_not_mark_read(self):
        self.run_scenario("perAgentUnread")

    def test_long_failures_turn_gray_and_recover_without_affecting_jobs(self):
        self.run_scenario("agentAttention")

    def test_UI_1_status_board(self):
        self.run_scenario("board")

    def test_UI_2_messages_in_time_order_shown_as_text(self):
        self.run_scenario("messages")

    def test_UI_3_nothing_internal_is_shown(self):
        self.run_scenario("nothingInternal")

    def test_UI_3_question_option(self):
        self.run_scenario("gateOption")

    def test_UI_3_question_free_text(self):
        self.run_scenario("gateText")

    def test_question_shows_the_original_before_the_manager_response(self):
        self.run_scenario("questionContext")

    def test_UI_3_approval_gates(self):
        self.run_scenario("approveGates")

    def test_UI_3_pause_and_operational_gates_close(self):
        self.run_scenario("pauseClose")

    def test_nothing_typed_is_lost_on_update(self):
        self.run_scenario("typedTextSurvivesUpdate")

    def test_lost_connection_is_shown_and_recovers(self):
        self.run_scenario("lostConnection")

    def test_a_planned_stream_end_reconnects_without_the_lost_banner(self):
        self.run_scenario("plannedStreamEnd")

    def test_lost_connection_when_the_state_cannot_be_read(self):
        self.run_scenario("lostWhenStateFails")

    def test_UI_3_header_controls(self):
        self.run_scenario("header")

    def test_UI_3_add_worker_on_a_chosen_model(self):
        self.run_scenario("addWorkerModel")


    def test_worker_batches(self):
        self.run_scenario("workerBatches")

    def test_UI_3_start_agents_after_stop(self):
        def m(d):
            pass
        self.run_scenario("startAgents")

    def test_UI_3_worker_controls_close_reopen_delete(self):
        self.run_scenario("workerControls")

    def test_UI_3_close_with_a_job_asks_and_sends_again(self):
        self.run_scenario("jobChoice")

    def test_private_talk_and_autosize(self):
        self.run_scenario("privateTalk")

    def test_cancel_on_agent_card(self):
        self.run_scenario("cancelTurn")

    def test_fullscreen_talk_keeps_live_team_switching_and_drafts(self):
        self.run_scenario("fullscreenTalk")

    def test_fullscreen_status_switches_with_talk_and_preserves_drafts(self):
        self.run_scenario("statusInFullscreen")

    def test_status_agent_picker_jumps_without_switching_chats(self):
        self.run_scenario("statusJump")

    def test_unread_counts_are_per_agent_and_status_does_not_mark_read(self):
        self.run_scenario("perAgentUnread")

    def test_UI_3_talk_and_discuss(self):
        self.run_scenario("talk")

    def test_UI_3_enter_sends(self):
        self.run_scenario("enterSends")

    def test_UI_3_apply_and_end_a_discussion(self):
        self.run_scenario("discussion")


    def test_UI_3_terminal_notice_take_back_and_notices(self):
        self.run_scenario("terminalAndNotices")

    def test_UI_2_milestone_buttons(self):
        self.run_scenario("milestones")

    def test_UI_3_model_window(self):
        self.run_scenario("models")

    def test_model_notices_can_be_dismissed_without_hiding_new_events(self):
        self.run_scenario("agentNotices")

    def test_long_failures_turn_gray_and_recover_without_affecting_jobs(self):
        self.run_scenario("agentAttention")

    def test_reload_settings_renames_cards_and_open_details_without_switching(self):
        self.run_scenario("renamedModels")

    def test_edit_and_test_backup_models_independently(self):
        self.run_scenario("backupEditing")

    def test_backup_order_copy_confirmation_and_compact_effort_display(self):
        self.run_scenario("backupOrderCopyAndEffort")

    def test_UI_3_pending_switch(self):
        def m(d):
            from orch.runtime.contracts import to_dict
            d["agents"]["worker-1"]["switch"] = {"reason": "user", "forced": False, "step": "pending", "step_at": 0, "created": 0,
                                                  "new_session": False, "handover_by": "", "error": "",
                                                  "target": {"label": "Beta", "backend": "claude", "model": "b", "provider": "",
                                                             "effort": "", "model_id": "beta", "name": ""}}
        self.run_scenario("switchPending", m)

    def test_UI_1_team_folds(self):
        self.run_scenario("teamFold")

    def test_UI_4_golden_board_edit(self):
        self.run_scenario("golden")

    def test_UI_4_audit_notes_and_run(self):
        self.run_scenario("audit")

    def test_UI_5_UI_2_message_details(self):
        self.run_scenario("messageDetail")

    def test_UI_2_restores_filters_before_fetching(self):
        self.run_scenario("restoredFilters")

    def test_UI_2_timeline_controls(self):
        self.run_scenario("timelinePage")

    def test_UI_3_answered_gates_do_not_need_you(self):
        self.run_scenario("answeredWithoutGates")

    def test_UI_2_checklist_and_talk_are_capped(self):
        self.run_scenario("caps")

    def test_UI_6_old_runs_are_read_only(self):
        self.run_scenario("oldRuns")

    def test_first_text_folds_input_across_row_replacement(self):
        self.run_scenario("firstTextFoldsInput")

    def test_tools_stream_inside_the_writing_row(self):
        self.run_scenario("toolsInsideWriting")

    def test_milestone_review_replaces_an_earlier_copy_of_the_same_score_table(self):
        self.run_scenario("milestoneReviewTables")

    def test_job_details_show_the_command_and_follow_the_running_job(self):
        self.run_scenario("jobDetails")

    def test_writing_reply_streams_in_the_message_list_and_becomes_the_final_reply(self):
        self.run_scenario("liveReplyInMessages")

    def test_a_command_is_sent_again_with_the_same_id(self):
        self.run_scenario("commandRetriesWithSameId")


if __name__ == "__main__":
    unittest.main()
