/* Orch dashboard. Plain JavaScript, no build step, no outside resources. Every text from a user or an agent is put
   into the page as text (h() and textContent only), never as HTML. */
(function () {
  "use strict";
  const L = window.OrchLogic;
  const LOST_AFTER = 4000;  // ms without the board before the lost banner
  const $ = id => document.getElementById(id);

  let S = null;                 // the last /api/state
  let offset = 0;               // server time minus browser time, seconds
  let old = null;               // an earlier run being read ({id, state})
  let es = null, tries = 0, connectedOnce = false;     // the event stream
  const writing = new Map();     // one live reply per agent; never part of the message ledger
  const turnActivity = new Map(); // latest turn for each agent
  const openDeliveries = new Map();  // keep a reply open when its live row is replaced
  const openMsgs = new Set(), openFolds = new Set(), pages = new Map();
  const detail = new Map();
  let timeline = { rows: [], remaining: 0, limit: L.MESSAGE_PAGE, busy: false, queued: false };
  let headVersion = "";
  const discussionChanges = new Map();
  let receipts = []; // Committed changes newer than the last server snapshot.
  const applyingTalk = new Map(), sendingTalk = new Set(), acknowledgedTalk = new Map();
  let who = "manager";          // the talk panel's recipient
  let talkFullscreen = false;
  let talkView = "chat", talkNavigation = 0, statusGeneration = 0, statusTimer;
  let statusJump = "", statusJumpPending = false;
  const unread = new Map();
  const lastRead = new Map();
  let inboxKey = "", seenInbox;
  let modalRefresh = null, statusTalkPosition = null;
  let goldText = null, auditText = null, auditNotes = null, goldEdit = false, notesEdit = false, lastSide = 0;

  // ---------------------------------------------------------------------------------------------- small tools
  const store = {
    get(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* no storage: fine */ } },
  };
  const noticeDismissals = new Map(), agentIssues = new Map();
  function agentStorageKey(a, kind) {
    return "orch-" + kind + ":" + JSON.stringify([S.run.workspace, S.run.id, a.id]);
  }
  function agentTags(a) {
    return L.agentTags(a, S, dismissedNotice(a, "fallback"), dismissedNotice(a, "preferred"));
  }
  function dismissedNotice(a, kind) {
    const key = agentStorageKey(a, kind + "-dismissed");
    return noticeDismissals.get(key) || store.get(key) || "";
  }
  function noticeContent(a, notice, kind) {
    return [notice.text, h("button", {type: "button", class: "dismiss-notice",
      title: "Dismiss this " + kind + " notice", "aria-label": "Dismiss this " + kind + " notice", on: {click: () => {
        const key = agentStorageKey(a, kind + "-dismissed");
        noticeDismissals.set(key, notice.key); store.set(key, notice.key); render();
      }}}, "×")];
  }
  function renderAgentTags(a, tags) {
    const notices = [["fallback", L.fallbackNotice(a)], ["preferred", L.preferredNotice(a)]];
    return h("div", {class: "agent-line tags"}, tags.map((text, i) => {
      const match = notices.find(([, notice]) => notice?.text === text);
      return [i ? " · " : "", match ? noticeContent(a, match[1], match[0]) : text];
    }));
  }
  function agentHealth(a) {
    const issue = L.agentIssue(a, S, nowSrv()), key = agentStorageKey(a, "issue-since");
    if (!issue) {
      if (agentIssues.has(key) || store.get(key)) { agentIssues.delete(key); store.set(key, ""); }
      return null;
    }
    const route = JSON.stringify([a.choice?.backend, a.choice?.provider, a.choice?.model_id, a.choice?.model]);
    let prior = agentIssues.get(key);
    if (!prior) { try { prior = JSON.parse(store.get(key) || "null"); } catch {} }
    const since = prior?.route === route && prior.kind === issue.kind ? Math.min(prior.since, issue.since) : issue.since;
    const record = {route, kind: issue.kind, since};
    if (JSON.stringify(prior) !== JSON.stringify(record)) store.set(key, JSON.stringify(record));
    agentIssues.set(key, record);
    if (nowSrv() - since < (issue.kind === "connection" ? 300 : 600)) return null;
    return {text: (issue.kind === "connection" ? "Connection issue for " : "No response for ") + L.duration(nowSrv() - since)};
  }
  const soundOptions = [
    ["responseReceived1", "Digital reply"], ["warning", "Warning pulse"], ["terminalBell", "Terminal bell"],
    ["error", "Low alert"], ["foldedAreas", "Fold sweep"], ["diffLineInserted", "Bright chime"],
  ];
  const talkSounds = soundOptions.map(([id]) => id);
  let agentSounds = (() => {
    try {
      const value = JSON.parse(store.get("orch-agent-sounds") || "{}");
      return Object.fromEntries(Object.entries(value || {}).filter(([, id]) => id === "mute" || talkSounds.includes(id)));
    } catch { return {}; }
  })();
  let soundContext, soundCursor, lastSound = -Infinity, soundNight = null, soundEpoch = 0;
  let soundMuted = store.get("orch-sound-muted") === "true", soundNightPending = false;
  const soundBuffers = new Map(), soundSources = new Set();
  const talkSoundMuted = () => soundMuted || soundNightPending || !S || !!S.night;
  function silenceTalkSound() {
    soundEpoch++;
    for (const source of soundSources) { try { source.stop(); } catch {} }
    soundSources.clear();
  }
  function renderSoundButton() {
    const button = $("mutebtn");
    const members = soundAgents();
    const muted = talkSoundMuted() || !members.some(a => configuredSound(a.id));
    for (const [id, hidden] of [["sound-slash", !muted], ["sound-waves", muted]]) {
      if (hidden) $(id).setAttribute("hidden", ""); else $(id).removeAttribute("hidden");
    }
    button.classList.toggle("on", !muted);
    button.title = "Notification sounds · " + (muted ? "Muted" : "On");
    button.setAttribute("aria-label", button.title);
  }
  function soundAgents() {
    const rank = {manager: 0, worker: 1, critic: 2, fixer: 3, monitor: 4};
    return Object.values(S?.agents || {}).filter(a => a.lifecycle !== "deleted" && !["user", "orch"].includes(a.id))
      .sort((a, b) => (rank[a.role] ?? 9) - (rank[b.role] ?? 9) ||
        L.agentName(S.agents, a.id).localeCompare(L.agentName(S.agents, b.id), undefined, {numeric: true}));
  }
  function configuredSound(id, choices = agentSounds) {
    return L.talkSoundFor({sender: id, recipient: "user"}, S?.agents, {}, choices);
  }
  async function openSoundSettings() {
    if (!S) return;
    const draft = {...agentSounds};
    const members = soundAgents();
    const all = h("input", {type: "checkbox", checked: soundMuted});
    const note = h("p", {class: "mute sound-note", role: "status"},
      S.night ? "Night mode is on. Sounds and previews are paused." : "Choose a sound to hear it. Changes apply only after Save.");
    const rows = members.map(a => {
      const name = L.agentName(S.agents, a.id);
      const select = h("select", {id: "sound-for-" + a.id, "aria-label": "Sound for " + name},
        h("option", {value: "mute"}, "Mute"), soundOptions.map(([id, label]) => h("option", {value: id}, label)));
      select.value = configuredSound(a.id, draft) || "mute";
      draft[a.id] = select.value;
      select.addEventListener("change", () => {
        draft[a.id] = select.value;
        silenceTalkSound();
        if (select.value !== "mute") { armTalkSound(); playTalkSound(select.value, {preview: true}); }
      });
      return h("div", {class: "sound-row"}, h("label", {for: select.id},
        h("span", {}, name), h("small", {class: "mute"}, L.plainName(a.role || a.id))), select);
    });
    const body = h("div", {class: "sound-settings"}, note,
      h("label", {class: "sound-global"}, all, h("span", {}, "Mute all")),
      h("div", {class: "sound-roles"}, rows.length ? rows : h("p", {class: "mute"}, "No roles in this run.")));
    const saved = await modal("Notification sounds", body,
      [{label: "Cancel", value: false}, {label: "Save", value: true, cls: "pri"}]);
    silenceTalkSound();
    if (saved === true) {
      agentSounds = draft;
      soundMuted = all.checked;
      store.set("orch-agent-sounds", JSON.stringify(agentSounds));
      store.set("orch-sound-muted", String(soundMuted));
      renderSoundButton();
    }
  }
  function syncTalkSound() {
    if (soundNight && !S.night) {
      soundMuted = false;
      store.set("orch-sound-muted", "false");
    }
    soundNight = !!S.night;
    if (soundNightPending || S.night) silenceTalkSound();
    renderSoundButton();
  }
  function armTalkSound() {
    // A gesture may unlock audio while muted; it never plays a sound itself.
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return;
      soundContext ||= new Context();
      if (soundContext.state === "suspended") soundContext.resume().catch(() => {});
    } catch { /* Sound support must never interrupt the board. */ }
  }
  function soundBuffer(id) {
    if (!soundBuffers.has(id)) {
      const pending = fetch("sounds/" + id + ".mp3").then(r => {
        if (!r.ok) throw new Error("Sound unavailable");
        return r.arrayBuffer();
      }).then(data => soundContext.decodeAudioData(data));
      soundBuffers.set(id, pending);
      pending.catch(() => soundBuffers.delete(id));
    }
    return soundBuffers.get(id);
  }
  async function playTalkSound(id, {preview = false} = {}) {
    const epoch = soundEpoch;
    const blocked = () => preview ? (!S || !!S.night || soundNightPending) : talkSoundMuted();
    if (!talkSounds.includes(id) || blocked() || old || !soundContext) return;
    if (preview && soundContext.state === "suspended") {
      try { await soundContext.resume(); } catch { return; }
    }
    if (epoch !== soundEpoch || soundContext.state !== "running") return;
    if (!preview && Date.now() - lastSound < 800) return;
    if (!preview) lastSound = Date.now();
    try {
      const buffer = await soundBuffer(id);
      if (epoch !== soundEpoch || blocked() || old) return;
      const source = soundContext.createBufferSource(), gain = soundContext.createGain();
      source.buffer = buffer; gain.gain.value = 0.5;
      source.connect(gain); gain.connect(soundContext.destination);
      soundSources.add(source);
      source.onended = () => { soundSources.delete(source); source.disconnect(); gain.disconnect(); };
      source.start();
    } catch { /* Missing audio must never interrupt incoming messages. */ }
  }
  async function notifyTalk(state, previous) {
    if (talkSoundMuted() || old) return;
    const epoch = soundEpoch, incoming = [];
    let before = (state.latest_seq || soundCursor.seq) + 1;
    // Compact snapshots contain seqs, not message roles. Read only the new inbox pages.
    while (true) {
      const data = await getJson("api/messages?" + new URLSearchParams({agent: "user", before, limit: 100}));
      if (epoch !== soundEpoch || talkSoundMuted() || old || S.run.id !== state.run.id) return;
      const rows = data.messages || [];
      incoming.push(...rows.filter(m => m.seq > previous.seq && m.seq < before));
      const earliest = rows.reduce((n, m) => Math.min(n, m.seq), before);
      if (!data.more || !rows.length || earliest <= previous.seq || earliest >= before) break;
      before = earliest;
    }
    let context = state.messages;
    if (incoming.some(m => m.turn && (state.agents?.[m.sender]?.role || m.sender) === "manager")) {
      // The compact board omits turn inputs. Full message metadata links each
      // input's reply_turn to the manager output's turn; no text matching needed.
      try {
        const full = await getJson("api/state");
        if (full.run.id !== state.run.id) return;
        context = full.messages;
      } catch { /* Unknown provenance keeps ordinary notifications audible. */ }
    }
    if (epoch !== soundEpoch || talkSoundMuted() || old || S.run.id !== state.run.id) return;
    // Prioritize messages needing attention, then the newest audible arrival.
    incoming.sort((a, b) => Number(!!b.needs_answer || state.agents?.[b.sender]?.role === "critic" || /^critic(?:-\d+)?$/.test(b.sender)) -
      Number(!!a.needs_answer || state.agents?.[a.sender]?.role === "critic" || /^critic(?:-\d+)?$/.test(a.sender)) || b.seq - a.seq);
    const id = incoming.map(m => L.talkSoundFor(m, state.agents, context, agentSounds)).find(Boolean);
    if (id) await playTalkSound(id);
  }
  // agents whose lines are hidden; new agents show
  let hiddenWho = new Set((() => { try { return JSON.parse(store.get("orch-message-hidden") || "[]"); } catch (e) { return []; } })());
  let drafts = {};
  try { drafts = JSON.parse(window.sessionStorage.getItem("orch-drafts") || "{}"); } catch (e) { drafts = {}; }
  function saveDrafts() { try { window.sessionStorage.setItem("orch-drafts", JSON.stringify(drafts)); } catch (e) { /* ignore */ } }
  function clearDraft(k) { delete drafts[k]; saveDrafts(); }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const nowSrv = () => Date.now() / 1000 + offset;

  function add(e, kids) {
    [].concat(kids).forEach(k => {
      if (Array.isArray(k)) add(e, k);
      else if (k !== null && k !== undefined && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
    });
  }
  // a nested list of nodes, text and empties as a flat list of nodes
  function flat(list) {
    const out = [];
    [].concat(list).forEach(k => {
      if (Array.isArray(k)) out.push(...flat(k));
      else if (k !== null && k !== undefined && k !== false) out.push(k.nodeType ? k : document.createTextNode(String(k)));
    });
    return out;
  }
  // h("div", {class: "x", on: {click: f}, data: {a: 1}}, children...)  text only, never HTML
  function h(tag, a, ...kids) {
    const e = document.createElement(tag);
    Object.keys(a || {}).forEach(k => {
      const v = a[k];
      if (k === "class") e.className = v;
      else if (k === "on") Object.keys(v).forEach(ev => e.addEventListener(ev, v[ev]));
      else if (k === "data") Object.keys(v || {}).forEach(d => { e.dataset[d] = v[d]; });
      else if (k === "value") e.value = v;
      else if (v === true) e.setAttribute(k, "");
      else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, String(v));
    });
    add(e, kids);
    return e;
  }

  // the text of a user or an agent as small Markdown, built as nodes
  function spanNodes(list) {
    return list.map(s => s.t === "code" ? h("code", {}, s.s) : (s.t === "b" || s.t === "i" || s.t === "del") ? h(s.t, {}, spanNodes(s.children))
      : s.t === "report" ? h("button", { type: "button", class: "link", on: { click: () => showFullReport(s.turn) } }, "Full report")
      : s.t === "path" ? h("button", { type: "button", class: "link file-path", title: "Copy path",
        "aria-label": "Copy path " + s.s, on: { click: () => copyPath(s.s) } }, s.s)
      : s.t === "a" ? h("a", { href: s.href, target: "_blank", rel: "noopener noreferrer" }, s.s) : s.s);
  }
  async function copyPath(path) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(path);
      else {
        // HTTP dashboards can lack the Clipboard API. Copy from a temporary selection on click.
        const field = h("textarea", { value: path, readonly: true, style: "position:fixed;opacity:0" });
        const focused = document.activeElement;
        document.body.append(field);
        try {
          field.select();
          if (!document.execCommand("copy")) throw new Error("Copy failed");
        } finally {
          field.remove();
          focused?.focus({ preventScroll: true });
        }
      }
      toast("Path copied");
    } catch (e) { toast("Could not copy the path."); }
  }
  function md(text, documentHeadings = false) {
    const box = h("div", { class: "md" });
    mdInto(box, L.markdown(text), documentHeadings);
    return box;
  }
  function mdInto(box, blocks, documentHeadings) {
    blocks.forEach(b => {
      if (b.t === "code") box.append(h("pre", {}, b.s));
      else if (b.t === "hr") box.append(h("hr"));
      else if (b.t === "quote") { const q = h("blockquote"); mdInto(q, b.blocks, documentHeadings); box.append(q); }
      else if (b.t === "h") box.append(h(documentHeadings ? "h" + b.level : "h4", {}, spanNodes(b.c)));
      else if (b.t === "ul" || b.t === "ol") box.append(h(b.t, {}, b.items.map(i => h("li", {}, spanNodes(i)))));
      else if (b.t === "table") {
        const cell = (tag, c, k) => h(tag, b.align[k] ? { style: "text-align:" + b.align[k] } : {}, spanNodes(c));
        box.append(h("div", { class: "table-wrap" }, h("table", {},
          h("thead", {}, h("tr", {}, b.head.map((c, k) => cell("th", c, k)))),
          h("tbody", {}, b.rows.map(r => h("tr", {}, r.map((c, k) => cell("td", c, k))))))));
      }
      else {
        const p = h("p");
        b.lines.forEach((ln, i) => { if (i) p.append(h("br")); add(p, spanNodes(ln)); });
        box.append(p);
      }
    });
  }

  // rebuild a part of the page only when its data changed; keep the focus and the typed text
  function paint(el, sig, build) {
    if (el._sig === sig) return false;
    el._sig = sig;
    const ctl = "button,input,textarea,select,summary";
    const a = document.activeElement, all = Array.prototype.slice.call(el.querySelectorAll(ctl));
    const at = a && el.contains(a) ? all.indexOf(a) : -1;
    const sel = at >= 0 && typeof a.selectionStart === "number" ? [a.selectionStart, a.selectionEnd] : null;
    el.replaceChildren(...flat(build()));
    if (at >= 0) {
      const n = el.querySelectorAll(ctl)[at];
      if (n && n.tagName === a.tagName) { n.focus(); if (sel) { try { n.setSelectionRange(sel[0], sel[1]); } catch (e) { /* ignore */ } } }
    }
    return true;
  }

  // a text field whose content is kept in `drafts`, so an update never loses it
  function draft(key, tag, attrs) {
    const e = h(tag, attrs);
    e.value = drafts[key] || "";
    e.addEventListener("input", () => { drafts[key] = e.value; saveDrafts(); });
    return e;
  }
  function draftSelect(key, options, dflt) {
    const e = h("select", {}, options.map(o => h("option", { value: o[0] }, o[1])));
    const v = key in drafts ? drafts[key] : dflt;
    e.value = options.some(o => o[0] === v) ? v : (options[0] ? options[0][0] : "");
    e.addEventListener("change", () => { drafts[key] = e.value; saveDrafts(); });
    return e;
  }
  function draftCheck(key, label) {
    const c = h("input", { type: "checkbox" });
    c.checked = !!drafts[key];
    c.addEventListener("change", () => { drafts[key] = c.checked; saveDrafts(); });
    return h("label", { class: "chk" }, c, label);
  }

  function toast(text) {
    if (!text) return;
    const t = h("div", {}, text);
    $("toast").append(t);
    setTimeout(() => t.remove(), 6000);
  }
  const listLimit = key => pages.get(key) || L.LIST_PAGE;
  function listMore(key, remaining, render) {
    if (!remaining) return null;
    return h("button", { type: "button", class: "link more-list", title: remaining + " more items",
      on: { click: () => { pages.set(key, listLimit(key) + L.LIST_PAGE); render(); } } }, "Show more");
  }
  function busy(b, on) { if (b) { b.disabled = on; if (on) b.setAttribute("aria-busy", "true"); else b.removeAttribute("aria-busy"); } }

  // ------------------------------------------------------------------------------------------------ dialogs
  function dismissOnBackdrop(layer, close) {
    let startedOutside = false;
    function outside(ev) {
      if (ev.target !== layer) return false;
      if (layer.tagName !== "DIALOG") return true; // Talk's backdrop is a separate element.
      const rect = layer.getBoundingClientRect();
      return ev.clientX < rect.left || ev.clientX >= rect.right || ev.clientY < rect.top || ev.clientY >= rect.bottom;
    }
    layer.addEventListener("pointerdown", ev => { startedOutside = ev.button === 0 && outside(ev); });
    layer.addEventListener("pointercancel", () => { startedOutside = false; });
    layer.addEventListener("click", ev => {
      const dismiss = startedOutside && outside(ev);
      startedOutside = false;
      if (dismiss) close();
    });
  }
  // buttons: [{label, value, cls}] -> the value pressed, or the value a body control gave to close(); null when
  // closed otherwise. body may be a function(close). A second dialog opens over the first (a question in a window).
  function modal(title, body, buttons, refresh) {
    const sfx = $("dlg").open ? "2" : "", d = $("dlg" + sfx);
    return new Promise(resolve => {
      $("dlg-h" + sfx).textContent = title;
      const close = v => d.close(String(v));
      $("dlg-b" + sfx).replaceChildren(...flat(typeof body === "function" ? body(close) : body));
      $("dlg-a" + sfx).replaceChildren(...buttons.map(b => h("button", { type: "button", class: b.cls || "", on: { click: () => { if (!b.valid || b.valid()) close(b.value); } } }, b.label)));
      if (!sfx) modalRefresh = refresh || null;
      d.returnValue = "";
      const done = () => {
        d.removeEventListener("close", done);
        if (!sfx) modalRefresh = null;
        const hit = buttons.find(b => String(b.value) === d.returnValue);
        resolve(hit ? hit.value : (d.returnValue || null));
      };
      d.addEventListener("close", done);
      d.showModal();
    });
  }
  const confirmBox = (title, text, ok, cls) =>
    modal(title, h("p", {}, text), [{ label: "Cancel", value: false }, { label: ok, value: true, cls: cls || "pri" }]);
  async function choose(reply) {
    const bs = reply.choices.map((c, i) => ({ label: c.label, value: i, cls: i === 0 ? "pri" : "" }));
    bs.unshift({ label: "Cancel", value: -1 });
    const v = await modal("Please choose", h("p", {}, reply.shown || ""), bs);
    return v === null || v < 0 ? null : reply.choices[v];
  }

  // ------------------------------------------------------------------------------------------------ commands
  async function submit(body, btn, batch = false, endpoint = "api/command") {
    busy(btn, true);
    try {
      let reply = null;
      for (let i = 0; i < 4 && !reply; i++) {   // the same id each time: a repeated command does nothing
        try {
          const r = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
          const j = await r.json().catch(() => ({}));
          if (r.status >= 500 && i < 3) { await sleep(L.backoff(i)); continue; }
          reply = r.ok || j.ok !== undefined ? j : { ok: false, shown: j.error || "Orch did not accept that." };
        } catch (e) { if (i < 3) await sleep(L.backoff(i)); }
      }
      if (!reply) { if (!batch) toast("Orch cannot be reached. What you typed is kept. Try again."); return null; }
      if (reply.choices && reply.choices.length) {
        const c = await choose(reply);
        busy(btn, false);
        return c ? submit(L.applyChoice(body, c, L.newId()), btn, batch, endpoint) : reply;
      }
      if (batch) return reply; // The batch reports progress and refreshes the board once.
      if (reply.queued) toast("Sent to the Orch that runs this project.");
      else if (reply.shown) toast(reply.shown); else if (reply.ok === false) toast(reply.error || reply.data?.why || "That did not work.");
      if (reply.ok && !reply.queued && reply.confirmed && S && !old && S.run.id === reply.confirmed.run) {
        const receipt = {...reply.confirmed, agent: body.agent};
        if (receipt.at >= S.now) {
          receipts.push(receipt);
          receipts.sort((a,b) => a.at - b.at);
          receipts.forEach(applyReceipt);
        }
        const m = receipt.message;
        if (m && talkPage?.who === m.recipient && talkPage.run === receipt.run) {
          (talkPage.confirmed ||= new Map()).set(m.id, m);
          mergeConfirmed(talkPage);
        }
        renderHeader(); renderNeeds(); renderTalk();
      }
      loadState();
      return reply;
    } finally { busy(btn, false); }
  }
  function cmd(type, fields, btn) { return submit(Object.assign({ type: type, id: L.newId() }, fields || {}), btn); }
  const act = (type, fields) => ev => cmd(type, fields, ev.currentTarget);

  // ---------------------------------------------------------------------------------------------- loading
  async function getJson(path) {
    const r = await fetch(path, { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  function setLost(on) { $("lost").hidden = !on; }
  // the banner only when the board stays unreachable for a few seconds: a stream that ends and reopens is not a loss
  let lostTimer = 0;
  function lostSoon() { if (!lostTimer) lostTimer = setTimeout(() => { lostTimer = 0; setLost(true); }, LOST_AFTER); }
  function found() { clearTimeout(lostTimer); lostTimer = 0; setLost(false); }
  function applyReceipt(r) {
    if ("night" in r) S.night = r.night;
    if ("discussion" in r) {
      if (r.discussion) S.discussions[r.agent] = r.discussion;
      else delete S.discussions[r.agent];
      const change = discussionChanges.get(r.agent);
      if (change && change.start === !!r.discussion) {
        clearTimeout(change.timer); discussionChanges.delete(r.agent);
      }
    }
    for (const id of r.closed_gates || []) if (S.gates[id]) S.gates[id].closed ||= true;
    if (r.message && !S.message_version) S.messages[r.message.id] ||= r.message;
  }
  function mergeConfirmed(view) {
    if (!view.confirmed?.size) return;
    const ids = new Set(view.rows.map(m => m.id));
    const merged = [...view.rows, ...Array.from(view.confirmed.values()).filter(m => !ids.has(m.id))];
    merged.sort((a,b) => a.seq - b.seq);
    if (merged.length > view.limit) view.more = true;
    view.rows = merged.slice(-view.limit);
  }
  let loading = false, again = false;
  async function loadState() {
    if (loading) { again = true; return; }
    loading = true;
    try {
      const j = await getJson("api/state?view=board");
      const previousSound = soundCursor;
      soundCursor = L.talkSoundUpdate(soundCursor, j);
      S = j;
      syncTalkSound();
      if (soundCursor.notify && !old) notifyTalk(j, previousSound).catch(() => {});
      receipts = receipts.filter(r => r.run === j.run.id && r.at > j.now);
      receipts.forEach(applyReceipt);
      for (const [agent, change] of discussionChanges) {
        const disc = S.discussions?.[agent];
        if (S.run.id !== change.run || (change.start ? !!disc : disc?.started !== change.started || !disc)) {
          clearTimeout(change.timer);
          discussionChanges.delete(agent);
        }
      }
      offset = (j.now || Date.now() / 1000) - Date.now() / 1000;
      found();
      if (!old) {
        render();
        const turns = Object.values(S.turns || {}).map(t => [t.id, t.ended]);
        const version = JSON.stringify([S.message_version ?? S.messages, turns]);
        if (headVersion !== version) { headVersion = version; loadTimeline(); }
        loadSide(false);
      }
    } catch (e) { lostSoon(); }
    loading = false;
    if (again) { again = false; loadState(); }
  }
  function connect() {
    if (es) es.close();
    try { es = new EventSource("api/events"); } catch (e) { lostSoon(); setTimeout(connect, L.backoff(tries++)); return; }
    es.onopen = () => {
      const reconn = connectedOnce;
      connectedOnce = true;
      tries = 0;
      found();
      loadState();
      if (reconn && !old && S) syncWriting(true);
    };
    es.addEventListener("state", () => loadState());
    es.addEventListener("live", ev => { try { onLive(JSON.parse(ev.data)); } catch (e) { /* ignore a bad line */ } });
    es.addEventListener("bye", () => connect());  // the server ends each stream after a while: open the next one now
    es.onerror = () => { es.close(); lostSoon(); setTimeout(connect, L.backoff(tries++)); };
  }
  function onLive(d) {
    if (d.k !== "text" && d.k !== "tool") return;
    const reply = writing.get(d.agent);
    if (reply) addWritingEvents(reply, [d]);
  }

  // --------------------------------------------------------------------------------------------- rendering
  const agents = () => (S ? S.agents : {});
  const nm = id => L.agentName(agents(), id);
  const ROLE = { manager: "Manager", critic: "Critic", worker: "Worker", fixer: "Fixer", monitor: "Monitor" };

  // the manager, then each worker with its own critic right after it (docs/pairs.md), then the monitor
  function agentList(registry = agents()) {
    const rank = { manager: 0, worker: 1, critic: 1, fixer: 2, monitor: 3 };
    const key = a => {
      const id = a.role === "critic" ? L.pairOf(a, registry) || "~" + a.id : a.id;
      return registry[id]?.team_name || id;
    };
    return Object.values(registry).filter(a => a.lifecycle !== "deleted" && a.role !== "auditor")
      .sort((x, y) => ((rank[x.role] ?? 9) - (rank[y.role] ?? 9))
        || key(x).localeCompare(key(y), undefined, { numeric: true })
        || ((x.role === "critic") - (y.role === "critic")));
  }
  const messages = () => L.sortedMessages(S.messages);

  function render() {
    if (!S) return;
    $("oldnote").hidden = true;
    ["header-actions", "message-filters", "resources", "changems", "openreports", "teamstatus", "addworker", "notices"].forEach(id => { $(id).hidden = false; });
    syncWriting();
    renderHeader(); renderNotices(); renderNeeds(); renderTeam(); renderProgress(); renderMessages();
    renderTalk(); renderSide(); taskFlow?.update(); reports?.update();
    if (modalRefresh) modalRefresh();
  }

  function renderHeader() {
    const name = (S.run && S.run.project) || "Orch board";
    $("title").textContent = name; document.title = name + " - Orch board";
    const stopped = agentList().some(a => a.stopped_by_user && a.lifecycle === "open");
    const bits = (status, label) => h("span", { class: "state-label" }, h("span", { class: "dot status-" + status, "aria-hidden": "true" }), label);
    const viewing = !!(S.viewer && !S.viewer.orch_running);
    $("reloadsettingsbtn").hidden = viewing;
    paint($("runstate"), JSON.stringify([S.finished, S.paused, stopped, viewing]), () => [
      viewing ? h("span", { class: "state-label", title: "Shown with orch serve and no Orch runs it: it can be read; start it with orch run --resume to change it" },
        h("span", { class: "dot status-closed", "aria-hidden": "true" }), S.finished ? "Finished · saved run, not running" : "Saved run, not running")
      : S.finished ? bits("finished", "Finished") : S.paused ? bits("waiting_job", "Paused") : bits("writing static", "Running"),
      stopped ? bits("failed", "Agents stopped") : null]);
    renderSoundButton();
    const nb = $("nightbtn"); nb.classList.toggle("on", !!S.night); nb.setAttribute("aria-pressed", S.night ? "true" : "false");
    nb.textContent = S.night ? "🌙 Night mode" : "Night mode";
    nb.setAttribute("aria-label", S.night ? "Night mode on" : "Night mode off");
    $("stopbtn").textContent = stopped ? "Start agents" : "Stop agents";
    $("stopbtn").dataset.mode = stopped ? "start" : "stop";
    $("stopbtn").classList.toggle("danger-text", !stopped);
    $("stopbtn").setAttribute("title", stopped ? "Resume agents in their saved sessions" : "Stop all agents and their jobs after confirmation");
  }

  // Notices stay in the timeline. Toast fresh ones once, including just-finished runs.
  const seenNotices = new Set();
  function renderNotices() {
    const notes = messages().filter(L.isNotice);
    notes.forEach(m => {
      if (seenNotices.has(m.id)) return;
      seenNotices.add(m.id);
      if (nowSrv() - m.created < 60) toast(L.messageText(m));
    });
    const terms = Object.keys(S.terminals || {});
    const migration = notes.find(m => m.text.key === "note_migrated");
    paint($("notices"), JSON.stringify([terms.map(a => [a, (agents()[a] || {}).waiting]), migration && migration.id]), () => [
      terms.map(a => h("div", { class: "banner info terminal-banner" }, h("div", { class: "t" },
        "A terminal is open on " + nm(a) + ". " + ((agents()[a] || {}).waiting || 0) + " message(s) are waiting for it."),
        h("button", { type: "button", class: "link", on: { click: act("TerminalTakeBack", { agent: a }) } }, "Take back"))),
      migration ? h("div", { class: "banner info terminal-banner" }, h("div", { class: "t" }, L.messageText(migration)),
        h("button", { type: "button", class: "link", on: { click: act("ConfirmMigration", {}) } }, "Remove old files")) : null]);
  }

  // gates: everything that waits for you
  function msList(list) {
    return h("ol", {}, list.map(m => h("li", {}, h("b", {}, m.title), m.text ? " - " + L.preview(m.text, 200) : "")));
  }
  function planText(text, milestones) {
    const box = h("div", { class: "md" });
    const blocks = L.markdown(text), titles = new Set(milestones.map(m => m.title));
    for (const block of blocks) {
      if (block.t !== "ol") continue;
      block.items = block.items.map(item => {
        const [first, ...rest] = item;
        if (first?.t !== "text") return item;
        const title = first.s.split(/\s+[—–-]\s+|:\s+/, 1)[0].trimEnd();
        if (!titles.has(title)) return item;
        return [{ t: "b", children: [{ t: "text", s: title }] }, { t: "text", s: first.s.slice(title.length) }, ...rest];
      });
    }
    mdInto(box, blocks);
    return box;
  }
  function reviewText(text) {
    const box = h("div", { class: "md" }), blocks = L.markdown(text), latest = new Map();
    const plainText = parts => parts.map(x => x.children ? plainText(x.children) : x.s).join("");
    const words = parts => plainText(parts).trim().toLowerCase();
    const keys = blocks.map((b, i) => {
      if (b.t !== "table" || !b.rows.length) return null;
      const head = b.head.map(words), score = head.findIndex(x => /^(score|rating|评分|得分|分数)$/.test(x));
      if (score < 1) return null;
      const key = JSON.stringify([head, b.rows.map(row => [words(row[0]), words(row[score])])]);
      latest.set(key, i);
      return key;
    });
    mdInto(box, blocks.filter((_, i) => keys[i] === null || latest.get(keys[i]) === i));
    return box;
  }
  function gateCard(g, onAnswered) {
    const key = "gate:" + g.id, box = h("div", { class: "gate", id: onAnswered ? "review-gate-" + g.id : "gate-" + g.id });
    for (const [sender, body] of g.context || []) {
      box.append(h("div", { class: "rec" }, h("div", { class: "k" }, "From " + nm(sender)), md(body)));
    }
    box.append(h("div", { class: "k" }, L.GATE_KIND[g.kind] || "Needs you", g.agent ? " - " + nm(g.agent) : ""));
    const w = L.shownOf(g.words);
    if (g.kind === "plan") {
      // The original reply, parsed milestones, and generated notice describe the same plan.
      if (g.text) box.append(planText(g.text, g.new || []));
      else if ((g.new || []).length) box.append(msList(g.new));
      else if (w) box.append(md(w));
    } else {
      if (w) box.append(md(w));
      if (g.text) box.append(g.kind === "milestone" ? reviewText(g.text) : md(g.text));
    }
    if (g.summary) box.append(h("div", { class: "rec" }, md(g.summary)));
    if (g.kind === "milestone_change") {
      box.append(h("div", { class: "side2" }, h("div", {}, h("h3", {}, "Now"), msList(g.old || [])), h("div", {}, h("h3", {}, "Proposed"), msList(g.new || []))));
    }
    const send = async (how, ev) => {
      const r = await cmdGate(g, how, ev.currentTarget, key);
      if (r?.ok && onAnswered) onAnswered();
    };
    if (g.options.length) {
      box.append(h("div", { class: "opts" }, g.options.map((o, i) => h("button", { type: "button", on: { click: ev => send({ option: i }, ev) } }, inlineCode(o)))));
    }
    const text = g.kind === "operational" ? null : draft(key, "textarea", { rows: 1, "aria-label": "Your answer", placeholder: g.kind === "question" ? "Or write your own answer" : "Your comment (needed to ask for changes)" });
    if (text) box.append(h("div", { class: "row" }, text));
    const acts = h("div", { class: "row" });
    if (g.kind === "question") acts.append(h("button", { type: "button", class: "pri", on: { click: ev => { if (!(drafts[key] || "").trim()) { toast("Write an answer or pick an option."); return; } send({ text: drafts[key].trim() }, ev); } } }, "Send answer"));
    else if (["plan", "milestone", "milestone_change"].indexOf(g.kind) >= 0) {
      acts.append(h("button", { type: "button", class: "ok", on: { click: ev => send({ approve: true, text: (drafts[key] || "").trim() }, ev) } }, "Approve"),
        h("button", { type: "button", on: { click: ev => { if (!(drafts[key] || "").trim()) { toast("Write what should change."); return; } send({ approve: false, text: drafts[key].trim() }, ev); } } }, "Ask for changes"));
    } else acts.append(h("button", { type: "button", class: "pri", on: { click: ev => send({ text: (drafts[key] || "").trim() }, ev) } }, g.kind === "pause" ? "Continue" : "Close"));
    box.append(acts);
    return box;
  }
  async function cmdGate(g, how, btn, key) {
    const r = await submit(Object.assign(L.gateAnswer(g, how), { id: L.newId() }), btn);
    if (r && r.ok) clearDraft(key);
    return r;
  }
  function reviewPlan() {
    const proposal = L.pendingPlan(S);
    if (!proposal) { toast("This plan is no longer awaiting approval."); return; }
    modal("Review plan", close => gateCard(proposal, () => close(true)),
      [{label: "Close", value: false}]);
  }
  function renderNeeds() {
    const open = L.openGates(S.gates), sec = $("needs");
    sec.hidden = !open.length;
    paint(sec, JSON.stringify(open), () => open.length ? [h("h2", {}, "Needs you"), open.map(g => gateCard(g))] : []);
  }

  // team
  function termCommand(a) { return "orch terminal " + ((S.run && S.run.project) || "") + " " + a.id; }
  async function copyCommand(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied: " + text + ". Paste it in a terminal.");
    } catch (e) {
      toast("Copy this command and paste it in a terminal: " + text);
    }
  }
  function terminalLink(a) {
    const command = termCommand(a);
    return h("button", { type: "button", class: "link term", title: command,
      "aria-label": "Copy the terminal command for " + nm(a.id), on: { click: () => copyCommand(command) } }, "Terminal");
  }
  const openAgents = new Set((() => { try { return JSON.parse(store.get("orch-team-open") || "[]"); } catch (e) { return []; } })());
  let teamFolded = store.get("orch-team-folded") === "1";
  function agentSummaryState(a) {
    const switching = L.switchStatus(a, S);
    if (a.status === "closed") return "Closed";
    if (a.stopped_by_user) return "Stopped";
    const health = agentHealth(a);
    if (health) return health.text;
    if (a.retry?.repair_stage === "probe" && !switching) return "Testing repaired connection";
    if (a.retry?.repair_stage === "session" && a.status !== "writing" && !switching) return "Waiting for saved session";
    if (a.status === "writing" && a.actual_model && (!switching || a.switch?.step === "confirming"))
      return "Writing";
    if (switching) return switching;
    if (a.status === "failed") return "Failed";
    if (a.status === "writing") return "Writing";
    if (a.retry?.cli_resume && !a.proc)
      return a.jobs?.length ? "Resuming saved CLI session · job running" : "Resuming saved CLI session";
    if (a.status === "waiting_job") return "Waiting for job";
    if (a.retry?.cli_resume && a.proc && a.waiting) return "Waiting for saved session reply";
    if (a.retry && !a.retry.cli_resume) return a.retry.awaiting_reply ? "Waiting for reply" : "Waiting to retry";
    if (a.holds?.includes("turn")) return "Compacting";
    if (a.compacted_at) return "Compacted";
    return a.waiting ? "Idle" : "no queuing job";
  }
  function activityTime(a) {
    if (a.holds?.includes("turn") && a.status === "idle") return 0;
    return Math.max(a.compacted_at || 0, a.last_output || a.writing_since || 0);
  }
  function activityAge(at, now) {
    return now - at < 60 ? L.duration(now - at) + " ago" : L.ago(at, now);
  }
  function lastActivity(a) {
    const at = activityTime(a);
    return at ? h("span", { class: "agent-last-active", data: { ago: at }, title: "Last activity" },
      activityAge(at, nowSrv())) : null;
  }
  function assignmentText(a) {
    if (!a.assignment) return "";
    const original = (S.messages || {})[a.assignment.message_id];
    return (original && L.messageText(original)) || a.assignment.line;
  }
  function assignmentTag() {
    return h("span", { class: "assignment-tag", role: "img", "aria-label": "Last assignment", title: "Last assignment" }, "→");
  }
  function activeJobs(id) {
    return Object.values(S.jobs || {}).filter(j => j.agent === id &&
      (j.state === "running" || (j.state === "lost" && !j.woke && !j.stopped_by_user) ||
       (j.receipt?.status === "completed" && j.receipt.transport_running)))
      .sort((x, y) => x.started - y.started);
  }
  function agentStatusDot(a, jobs) {
    const running = a.status === "waiting_job" ||
      ((a.status === "writing" || a.status === "idle") && jobs.some(j => j.state === "running"));
    return h("span", { class: "dot status-" + a.status + (running ? " job-running" : ""), "aria-hidden": "true" });
  }
  function selectedModel(a) {
    const c = a.choice || {};
    return c.model ? [c.provider, c.model].filter(Boolean).join("/") : c.label || "";
  }
  function agentModel(a) {
    return a.actual_model || selectedModel(a);
  }
  function choiceDisplay(c = {}) {
    const entry = (S.catalog || []).find(m => c.model_id ? m.id === c.model_id :
      c.model && m.backend === c.backend && m.model === c.model && (m.provider || "") === (c.provider || ""));
    return (entry?.backend === "agy" ? modelOption(entry) : entry?.label) || L.shortModel(c.model || c.label || "").replace(/^ccs-claude-[\w-]+--/, "");
  }
  function agentModelDisplay(a) {
    const c = a.choice || {}, reported = a.actual_model;
    const bare = model => String(model || "").replace(/^ccs-claude-[\w-]+--/, "").replace(/\[1M\]$/, "");
    if (a.reported_matches_choice === true || !reported || reported === selectedModel(a) || bare(reported) === bare(c.model))
      return choiceDisplay(c);
    return L.shortModel(reported).replace(/^ccs-claude-[\w-]+--/, "");
  }
  function modelDescription(a) {
    const selected = selectedModel(a);
    if (!a.actual_model) return "Selected model: " + selected;
    return "Last reported by CLI: " + a.actual_model +
      (selected && a.actual_model !== selected && a.actual_model !== a.choice?.model ? " · Selected model: " + selected : "");
  }
  function agentEffort(a) {
    const choice = a.choice || {}, suffix = choice.backend === "agy" ? choice.model?.match(/-(none|minimal|low|medium|high|xhigh|max|ultra)$/)?.[1] : "";
    return choice.effort || suffix || "Default";
  }
  function retryNowButton(a) {
    return h("button", { type: "button", class: "sm", on: {
      click: act("RetryAgent", { agent: a.id, retry_until: a.retry.until }) } }, "Retry now");
  }
  function agentCard(a) {
    const name = nm(a.id), role = ROLE[a.role] || "", status = agentSummaryState(a), model = agentModelDisplay(a);
    const jobs = activeJobs(a.id), job = jobs[jobs.length - 1];
    const opened = openAgents.has(a.id), panelId = "agent-summary-" + a.id;
    const panel = h("div", { class: "agent-body", id: panelId });
    panel.hidden = !opened;
    const fold = h("button", { type: "button", class: "agent-sum", title: name + ": " + status + (model ? " · " + model : ""),
      "aria-expanded": String(opened), "aria-controls": panelId, on: { click: () => {
        const open = panel.hidden;
        if (open) openAgents.add(a.id); else openAgents.delete(a.id);
        store.set("orch-team-open", JSON.stringify(Array.from(openAgents)));
        fold.setAttribute("aria-expanded", String(open));
        panel.hidden = !open;
        syncTeamCardsButton(agentList());
      } } },
        h("span", { class: "agent-fold-mark", "aria-hidden": "true" }),
        agentStatusDot(a, jobs),
        h("span", { class: "agent-name" }, name),
        !name.toLowerCase().startsWith(role.toLowerCase()) ? h("span", { class: "agent-role" }, role) : null,
        h("span", { class: "agent-state", title: status }, status, lastActivity(a)),
        a.waiting ? h("span", { class: "agent-count", title: a.waiting + " message(s) wait for " + name }, String(a.waiting)) : null);
    const tags = agentTags(a), assignment = a.assignment?.line;
    panel.append(h("div", { class: "agent-meta" },
      model ? h("span", { class: "model-name", title: modelDescription(a) }, model) : null,
      h("span", { class: "agent-when", title: "Effort", "aria-label": "Effort: " + agentEffort(a) }, agentEffort(a))));
    if (tags.length) panel.append(renderAgentTags(a, tags));
    if (assignment) panel.append(h("div", { class: "agent-line inline-assignment" },
      assignmentTag(), h("span", { class: "assignment-preview" }, assignment)));
    if (a.status === "failed" && a.failed_why) panel.append(h("div", { class: "agent-line danger-text" }, a.failed_why));
    panel.append(agentActions(a));
    return h("div", { class: "agent status-row-" + a.status + (a.status === "closed" ? " closed" : "") +
      (agentHealth(a) ? " agent-attention" : "") },
      fold,
      talkFullscreen && a.role !== "monitor" && a.lifecycle === "open" ? h("button", {
        type: "button", class: "link agent-quick-talk", title: "Talk to " + name,
        "aria-label": "Talk to " + name, on: {click: () => openTalk(a.id)} }, "Talk",
        unread.get(a.id) ? h("span", {class: "badge"}, String(unread.get(a.id))) : null) : null,
      a.can_retry_now ? h("div", { class: "agent-retry" }, retryNowButton(a)) : null,
      a.queued_model ? h("div", { class: "agent-job-preview" },
        (a.queued_model.model || a.queued_model.label) + " queued after the current turn") : null,
      job ? h("div", { class: "agent-job-preview" }, h("span", { class: "label" }, jobs.length === 1 ? "Job" : jobs.length + " jobs"),
        h("span", { class: "job-preview" }, job.command || job.label || job.id)) : null,
      h("button", { type: "button", class: "icon agent-details-button", title: "Open " + name + " details",
        "aria-label": "Open " + name + " details", "aria-haspopup": "dialog", on: { click: () => openAgent(a.id) } }, "…"),
      panel);
  }
  function agentDetails(a, assignment, jobs, refresh, close) {
    const t = nowSrv(), status = agentSummaryState(a), model = agentModel(a);
    const body = h("div");
    body.append(h("div", { class: "agent-meta" },
      model ? h("span", { class: "model-name", title: modelDescription(a) }, agentModelDisplay(a)) : null,
      h("span", { class: "agent-when" }, status, activityTime(a) ? [" · ", lastActivity(a)] : null)));
    const tags = agentTags(a);
    if (tags.length) body.append(renderAgentTags(a, tags));
    if (assignment) body.append(h("div", { class: "agent-line assignment" },
      assignmentTag(), md(assignment)));
    if (a.status === "failed" && a.failed_why) body.append(h("div", { class: "agent-line danger-text" }, a.failed_why));
    if (a.waiting) {
      const why = (a.holds || []).map(x => ({ terminal: "a terminal is open", "switch": "model is being switched", turn: "it is writing", send_failed: "sending failed", stopped: "stopped by you" }[x])).filter(Boolean);
      body.append(h("div", { class: "agent-line" }, a.waiting + " message(s) waiting", why.length ? " · " + why.join(", ") : ""));
    }
    const jobKey = "jobs:" + a.id, shownJobs = L.latest(jobs, listLimit(jobKey));
    shownJobs.rows.forEach(j => body.append(h("div", { class: "job-detail" },
      h("h4", {}, "Job · ", h("span", { data: j.state === "running" ? { jobstart: j.started } : null }, L.jobStatus(j, t))),
      h("p", { class: "detail-hint" }, "Job ID: ", h("code", {}, j.id),
        j.started ? " · Started " + new Date(j.started * 1000).toLocaleString() : ""),
      j.description ? h("p", { class: "detail-hint job-description" }, j.description) : null,
      j.receipt ? h("p", { class: "detail-hint job-receipt" },
        ({pending: "Remote completion check pending", waiting: "Waiting for remote completion receipt",
          unreachable: "Remote completion check unavailable", invalid: "Remote receipt rejected",
          completed: "Remote task finished (exit " + j.receipt.exit_code + ")"})[j.receipt.status] || j.receipt.status,
        j.receipt.checked_at ? " · Checked " + new Date(j.receipt.checked_at * 1000).toLocaleString() : "",
        j.receipt.transport_running ? " · SSH command still listed" : "",
        h("br"), j.receipt.host + ":" + j.receipt.path,
        j.receipt.error ? [h("br"), j.receipt.error] : null) : null,
      h("pre", {}, j.command || j.label || "No command recorded."),
      !j.command && j.label && j.label.length >= 160 ?
        h("p", { class: "detail-hint" }, "This job has only a saved preview; the original command may be longer.") : null)));
    add(body, listMore(jobKey, shownJobs.remaining, refresh));
    if (a.model_history?.length) {
      body.append(h("h4", {}, "Model history"));
      for (const change of [...a.model_history].reverse()) {
        const reason = change.returned ? "Returned to primary" : { backup: "Fallback", user: "Selected", return: "Returned to primary",
          session_lost: "Reopened" }[change.reason] || change.reason;
        body.append(h("p", { class: "detail-hint" }, new Date(change.at * 1000).toLocaleString() +
          " · " + reason + " · " + change.model + (change.detail ? " · " + change.detail : "")));
      }
    }
    if (a.role === "fixer" && a.lifecycle === "open") {
      body.append(h("button", {type: "button", class: "link", on: {click: async () => {
        const minutes = h("input", {type: "number", min: 0, step: 1, required: true, value: String(a.check_minutes || 0)});
        const save = await modal("Runtime checks", h("label", {}, "Minutes between checks (0 turns them off)", minutes),
          [{label: "Save", value: true, valid: () => minutes.reportValidity()}, {label: "Cancel", value: false}]);
        if (save) await cmd("SetFixerTimer", {agent: a.id, minutes: Number(minutes.value)});
      }}}, a.check_minutes ? "Check every " + a.check_minutes + " min" : "Set check timer"));
    }
    body.append(agentActions(a, close));
    return body;
  }
  function agentActions(a, close) {
    const name = nm(a.id), controls = h("div", { class: "agent-actions" });
    if (a.status === "failed") controls.append(h("button", { type: "button", class: "link", disabled: !a.can_retry,
      title: a.can_retry ? "Retry the interrupted work on the selected model" : "This agent is not waiting for a manual retry",
      on: { click: act("RetryAgent", { agent: a.id }) } }, "Retry"));
    if (a.sessions && a.retry && !a.switch && !a.choice?.name && !a.retry.repair_stage &&
        ["transient", "other"].includes(a.retry.error) && a.lifecycle === "open")
      controls.append(h("button", { type: "button", class: "link", on: {
        click: act("RetryAgent", { agent: a.id, repaired: true }) } }, "Test repaired connection"));
    if (a.role !== "monitor" && a.lifecycle === "open") controls.append(h("button", { type: "button", class: "link", title: "Talk to " + name,
      on: { click: () => close ? close("talk") : openTalk(a.id) } }, "Talk",
      unread.get(a.id) ? h("span", {class: "badge"}, String(unread.get(a.id))) : null));
    controls.append(h("button", { type: "button", class: "link", title: "Choose the model for " + name,
      on: { click: () => close ? close("model") : openModel(a.id) } }, "Model"));
    if (close) {  // only the details dialog supplies a close callback
      const reason = a.compact_unavailable ?? "Available after the controller is updated.";
      controls.append(h("button", { type: "button", class: "link", disabled: !!reason,
        title: reason || "Summarize this agent’s context in its current session", on: { click: async ev => {
          const reply = await cmd("CompactWorker", { agent: a.id }, ev.currentTarget);
          if (reply?.ok && !reply.queued) toast("Context compaction started for " + name + ".");
        } } }, "Compact"));
    }
    if (a.role !== "monitor" && a.lifecycle === "open") controls.append(terminalLink(a));
    if (["worker", "fixer", "critic"].includes(a.role)) L.workerActions(a).forEach(type => controls.append(h("button", { type: "button",
      class: type === "WorkerDelete" ? "link danger-link" : "link",
      title: { WorkerClose: "Close this worker and keep its session", WorkerReopen: "Reopen this worker in its saved session", WorkerDelete: "Move this agent to Trash" }[type],
      on: { click: ev => workerAct(type, a, ev.currentTarget) } },
      { WorkerClose: "Close", WorkerReopen: "Reopen worker", WorkerDelete: "Delete" }[type])));
    if (a.lifecycle === "open") controls.append(a.stopped_by_user
      ? h("button", { type: "button", class: "link", title: "Reopen this agent in its saved session; an unfinished turn goes on", on: { click: act("StartAgents", { agents: [a.id] }) } }, "Start")
      : h("button", { type: "button", class: "link danger-link", title: "Stop this agent and its jobs", on: { click: act("StopAgents", { agents: [a.id] }) } }, "Stop"));
    if (a.lifecycle === "open" && a.stopped_by_user)
      controls.append(h("button", { type: "button", class: "link", title: "Reopen this agent in its saved session without a prompt; it stays idle until you write to it", on: { click: act("ResumeAgents", { agents: [a.id] }) } }, "Resume"));
    return controls;
  }
  async function openAgent(id) {
    const box = h("div", { class: "agent-detail" });
    let close;
    const refresh = () => {
      const a = agents()[id], jobs = activeJobs(id), assignment = a && assignmentText(a);
      paint(box, JSON.stringify([a, S.catalog, assignment, jobs, listLimit("jobs:" + id), a && agentTags(a), a && agentHealth(a)]), () => a && a.lifecycle !== "deleted"
        ? agentDetails(a, assignment, jobs, refresh, close) : h("p", {}, "This agent is no longer on the team."));
    };
    const result = await modal(nm(id) + " details", done => { close = done; refresh(); return box; },
      [{ label: "Close", value: "" }], refresh);
    if (result === "talk") openTalk(id);
    if (result === "model") openModel(id);
  }
  function railDot(a) {
    const at = activityTime(a);
    const name = nm(a.id), st = agentSummaryState(a) + (at ? " · " + activityAge(at, nowSrv()) : "");
    return h("button", { type: "button", class: "rail-agent" + (agentHealth(a) ? " agent-attention" : ""), title: name + ": " + st, "aria-label": name + ": " + st,
      "aria-haspopup": "dialog", on: { click: () => openAgent(a.id) } },
      agentStatusDot(a, activeJobs(a.id)), h("span", { class: "rail-initial" }, railLabel(a)));
  }
  function railLabel(a) {
    const n = ((a.team_name || a.id).match(/(\d+)$/) || [])[1];
    if (a.role === "worker") return "W" + (n || "1");
    return { manager: "Mgr", critic: "Cri", monitor: "Mon" }[a.role] || a.id.slice(0, 3);
  }
  function inlineCode(text) {
    // `code` in a short label (a gate's option) as code, the rest as text
    return String(text).split(/(`[^`]+`)/).map(x => x.length > 2 && x[0] === "`" && x[x.length - 1] === "`" ? h("code", {}, x.slice(1, -1)) : x);
  }
  function setTeamFolded(on) {
    teamFolded = on;
    store.set("orch-team-folded", on ? "1" : "0");
    $("team")._sig = null;
    renderTeam();
  }
  async function workerAct(type, a, btn) {
    if (type === "WorkerDelete" && !(await confirmBox("Delete " + nm(a.id) + "?", "You can restore the saved session from Trash.", "Delete", "danger"))) return;
    cmd(type, { agent: a.id }, btn);
  }
  function syncTeamCardsButton(list) {
    const button = $("teamcards");
    button.hidden = !list.length;
    button.textContent = list.every(a => openAgents.has(a.id)) ? "Fold all" : "Expand all";
  }
  function toggleTeamCards() {
    const list = agentList(), expand = list.some(a => !openAgents.has(a.id));
    for (const a of list) { if (expand) openAgents.add(a.id); else openAgents.delete(a.id); }
    store.set("orch-team-open", JSON.stringify(Array.from(openAgents)));
    $("team")._sig = null;
    renderTeam();
  }
  function teamCards(list, registry, card) {
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      const worker = list[i], critic = list[i + 1];
      if (worker.role === "worker" && critic?.role === "critic" && L.pairOf(worker, registry) === critic.id) {
        rows.push(h("div", { class: "team-pair", role: "group",
          "aria-label": L.agentName(registry, worker.id) + " and " + L.agentName(registry, critic.id) },
          card(worker), card(critic)));
        i++;
      } else rows.push(card(worker));
    }
    return rows;
  }
  function renderTeam() {
    const list = agentList(), t = Math.floor(nowSrv() / 60);
    const folded = teamFolded && !talkFullscreen;
    $("workspace").classList.toggle("team-folded", folded);
    syncTeamCardsButton(list);
    const fb = $("teamfold");
    fb.hidden = talkFullscreen;
    fb.setAttribute("aria-expanded", folded ? "false" : "true");
    fb.title = folded ? "Show the team" : "Fold the team into a narrow strip";
    fb.setAttribute("aria-label", fb.title);
    fb.textContent = folded ? "‹" : "›";
    const sig = JSON.stringify([folded, talkFullscreen, list, S.catalog, S.jobs, t, [...unread], list.map(a => [assignmentText(a), agentTags(a), agentHealth(a)])]);
    paint($("team"), sig, () => teamCards(list, agents(), folded ? railDot : agentCard));
    if (!list.length) $("team").textContent = "No agents yet.";
  }

  // progress: milestones and the current checklist
  const taskFlow = window.OrchTaskFlow?.create({h, md, logic: L, state: () => old ? null : S,
    getJson, toast, confirmBox, reviewPlan,
    openReport: id => reports.open(id),
    saveFlow: fields => cmd("UpdateTaskFlow", fields),
    saveTasks: fields => cmd("UpdateTaskOrder", fields)});
  // the checklist shown under the milestones: the current one's, or the one picked on a card
  let ckPick = null, ckRun = null, hideDone = store.get("orch-hide-done") === "1";
  const reports = window.OrchReports?.create({h, md, getJson, toast, state: () => old ? null : S,
    sendRequest: (fields, button) => submit({id: L.newId(), ...fields}, button, false, "api/reports")});
  function checklistList(ck) {
    if (ck.error === "missing") return h("p", { class: "mute" }, "The manager has not written the task board yet.");
    if (ck.error) return h("p", { class: "mute" }, "The task board cannot be read.");
    if (!(ck.steps || []).length) return h("p", { class: "mute" }, "The task board has no tasks yet.");
    const steps = hideDone ? ck.steps.filter(s => !s.done).map(s => ({...s, items: s.items.filter(i => !i[0])})) : ck.steps;
    if (!steps.length) return h("p", {class: "mute"}, "All tasks are finished.");
    return h("ul", { class: "ck" }, steps.map(step => [h("li", { class: "stepname" }, step.title),
      step.items.map(item => h("li", { class: item[0] ? "done" : "open" },
        h("span", { class: "bx", title: item[0] ? "Complete" : "To do" }, item[0] ? "✓" : "○"), h("span", {}, spanNodes(L.markdown(item[1])[0] ? L.markdown(item[1])[0].lines[0] : []))))]));
  }
  let ckOpen = store.get("orch-checklist-open") === "1";
  let msOpen = store.get("orch-msdetails-open") === "1";
  function foldBox(cls, open, store_key, title, note, setOpen) {
    const box = h("details", { class: "ck-box " + cls, open }, h("summary", { class: "ck-head" }, h("h3", {}, title), note ? h("span", { class: "mute small" }, note) : null));
    box.addEventListener("toggle", () => {
      if (!box.isConnected) return;
      setOpen(box.open); store.set(store_key, box.open ? "1" : "0");
    });
    return box;
  }
  function renderProgress() {
    const ms = S.milestones || [], ck = S.checklist || {};
    const proposal = L.pendingPlan(S);
    const scrollLeft = ckRun === S.run.id ? ($("progress").querySelector(".ms")?.scrollLeft || 0) : 0;
    if (ckRun !== S.run.id) {
      ckRun = S.run.id;
      ckPick = store.get("orch-checklist-pick:" + ckRun);
    }
    const cur = ms.find(m => m.status === "current");
    const shown = ms.find(m => m.id === ckPick) || cur || ms.filter(m => m.status === "done").pop() || null;
    const boards = S.checklists || {};
    const boardFor = m => boards[m.id] || (cur && m.id === cur.id ? ck : {});
    const proposedShown = proposal && (proposal.new.find(m => m.id === ckPick) || proposal.new[0]);
    const pickProposed = m => { ckPick = m.id; renderProgress(); };
    paint($("progress"), JSON.stringify([ms, proposal, proposedShown?.id, ck, boards, shown && shown.id, hideDone]), () => {
      if (proposal) return [
        h("div", { class: "row" }, h("strong", {}, proposal.new.length + " proposed milestones · Awaiting approval"),
          h("button", { type: "button", "aria-haspopup": "dialog", on: { click: reviewPlan } }, "Review plan")),
        h("p", { class: "mute small" }, "The plan is ready to review. Work starts after you approve it in Needs you."),
        h("ol", { class: "ms" }, proposal.new.map((m, i) => h("li", {
          class: "mscard ms-pending" + (m.id === proposedShown.id ? " picked" : ""),
          tabindex: "0", role: "button", "aria-pressed": String(m.id === proposedShown.id),
          title: "Show this milestone's content below", on: {
            click: () => pickProposed(m), keydown: ev => {
              if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pickProposed(m); }
            }}},
          h("div", { class: "ms-top" }, h("span", { class: "ms-num" }, String(i + 1)), h("span", { class: "ms-status" }, "Awaiting approval")),
          h("div", { class: "t" }, m.title)))),
        h("div", {class: "ck-body proposed-content"}, h("h3", {}, proposedShown.title), md(proposedShown.text || ""))];
      if (!ms.length) return h("p", { class: "empty" }, "No milestones yet.");
      const [d, n] = L.progress(shown ? boardFor(shown) : ck);
      const pick = m => {
        ckPick = m.id;
        ckOpen = true;
        store.set("orch-checklist-pick:" + ckRun, m.id);
        store.set("orch-checklist-open", "1");
        renderProgress();
      };
      const out = [h("ol", { class: "ms" }, ms.map((m, i) => {
        const [done, total] = L.progress(boardFor(m));
        return h("li", { class: "mscard ms-" + m.status + (shown && shown.id === m.id ? " picked" : ""),
          tabindex: "0", role: "button", "aria-pressed": shown && shown.id === m.id ? "true" : "false", title: "Show this milestone's details and task board below",
          on: { click: ev => { if (!ev.target.closest("button")) pick(m); }, keydown: ev => { if ((ev.key === "Enter" || ev.key === " ") && ev.target === ev.currentTarget) { ev.preventDefault(); pick(m); } } } },
          h("div", { class: "ms-top" }, h("span", { class: "ms-num", "aria-hidden": "true" }, m.status === "done" ? "✓" : String(i + 1)),
            h("span", { class: "ms-status" }, L.MS_STATUS[m.status] || ""),
            h("span", { class: "grow" }),
            m.status === "pending" ? h("button", { type: "button", class: "link ms-start", title: "Start alongside the active milestones",
              on: { click: act("StartMilestone", { milestone_id: m.id }) } }, "Start") : null,
            m.status === "done" ? h("button", { type: "button", class: "link ms-reopen", title: "Open this milestone again",
              on: { click: act("ReopenMilestone", { milestone_id: m.id }) } }, "Reopen") : null,
            m.score !== null && m.score !== undefined && m.status === "done" ? h("span", { class: "ms-score", title: "Score out of 5" }, m.score + " / 5") : null),
          h("div", { class: "t" }, m.title),
          m.status === "current" && total ? [h("div", { class: "bar" }, h("i", { style: "width:" + Math.round(100 * done / total) + "%" })), h("div", { class: "mute small" }, done + " of " + total + " done")] : null,
          null); }))];
      if (shown) {
        if (shown.text || (shown.rubric || []).length) {
          const box = foldBox("ms-details", msOpen, "orch-msdetails-open", "Details", shown.title, v => { msOpen = v; });
          box.append(h("div", { class: "ck-body" }, shown.text ? md(shown.text) : null,
            (shown.rubric || []).length ? [h("div", { class: "ms-sub" }, "Rubric"), h("ul", {}, shown.rubric.map(r => h("li", {}, r)))] : null));
          out.push(box);
        }
        const box = foldBox("ck-list", ckOpen, "orch-checklist-open", "Task board · Milestone " + (ms.indexOf(shown) + 1),
          shown.title + (shown.status === "current" && n ? " · " + d + " of " + n + " done" : ""), v => { ckOpen = v; });
        box.querySelector("summary").append(h("label", {class: "notes-switch"}, h("input", {type: "checkbox", checked: hideDone,
          on: {change: ev => { hideDone = ev.target.checked; store.set("orch-hide-done", hideDone ? "1" : "0"); renderProgress(); }}}),
          "Hide finished tasks"));
        if (shown.status === "current" && (boards[shown.id] || shown.id === (cur && cur.id))) box.append(checklistList(L.orderedChecklist(boardFor(shown), shown.task_order)));
        else if (shown.checklist_path) {
          const holder = h("div", {}, h("p", { class: "mute" }, "Loading…"));
          box.append(holder);
          cached("api/checklist?milestone=" + encodeURIComponent(shown.id))
            .then(c => holder.replaceChildren(checklistList(L.orderedChecklist(c, shown.task_order))))
            .catch(() => holder.replaceChildren(h("p", { class: "mute" }, "Could not load this checklist.")));
        } else box.append(h("p", { class: "mute" }, "No task board yet."));
        out.push(box);
      }
      return out;
    });
    // Card selection and task-board updates rebuild the strip along with its details.
    const strip = $("progress").querySelector(".ms");
    if (strip) strip.scrollLeft = scrollLeft;
  }


  // messages
  const messageFilter = () => ({ q: $("msearch").value, off: [...hiddenWho], notes: $("orch-notes").checked,
    discussions: $("show-discussions").checked });

  // A silent-only turn has no outgoing message. Project its saved final output into
  // the dashboard; never put a synthetic delivery into the runtime message ledger.
  let silenceRun, checkedSilence, silentRows;
  function syncSilentTurns(rows) {
    if (silenceRun !== S.run.run_dir || !checkedSilence) {
      silenceRun = S.run.run_dir; checkedSilence = new Set(); silentRows = new Map();
    }
    const checked = checkedSilence, records = silentRows;
    const messages = S.message_version ? rows : [...Object.values(S.messages || {}), ...rows];
    const sent = new Set(messages.map(m => m.turn).filter(Boolean));
    const candidates = new Map();
    for (const m of messages) {
      if (m.reply_turn && S.agents[m.recipient]?.role === "critic") candidates.set(m.reply_turn, m.recipient);
    }
    for (const [agent, t] of Object.entries(S.turns || {})) {
      if (S.agents[agent]?.role === "critic" && t.status === "ok" && t.reply?.silent) candidates.set(t.id, agent);
    }
    for (const [id, agent] of candidates) {
      const current = S.turns?.[agent];
      if (S.message_version) {
        const meta = rows.find(m => m.reply_turn === id && m.silent_reply)?.silent_reply;
        if (meta) records.set(id, {id: "silent:" + id, turn: id, sender: agent, recipient: "", body: "<silent/>",
          ended: meta.ended, draft: meta.draft, silentOnly: true, written_by: meta});
        else if (current?.id === id && current.reply?.silent_only && !sent.has(id)) {
          records.set(id, {id: "silent:" + id, turn: id, sender: agent, recipient: "", body: "<silent/>",
            ended: current.ended, draft: current.draft, silentOnly: true});
        }
        continue;
      }
      if (sent.has(id) || checked.has(id) || (current?.id === id && current.status !== "ok")) continue;
      checked.add(id);
      getJson("api/turn?id=" + encodeURIComponent(id)).then(t => {
        if (t.status === "running") { checked.delete(id); return; }
        if (t.status !== "ok" || !/^<silent\s*\/>$/.test((t.output || "").trim())) return;
        const inputs = messages.filter(m => m.reply_turn === id);
        // Older running servers omit ended_at: the first input was taken at turn start.
        const started = Math.min(...inputs.map(m => m.taken_at).filter(n => n > 0));
        const ended = Date.parse(t.ended_at) / 1000 || (current?.id === id && current.ended)
          || (Number.isFinite(started) ? started + (t.duration_s || 0) : 0);
        records.set(id, { id: "silent:" + id, turn: id, sender: agent, recipient: "",
          body: t.output.trim(), ended, silentOnly: true, draft: t.draft ?? (current?.id === id ? current.draft : inputs.some(m => m.discussion_chat)),
          written_by: { model: t.model, input_chars: Array.from(t.input || "").length, output_chars: Array.from(t.output).length } });
        if (!old && checked === checkedSilence) renderMessages();
      }).catch(() => checked.delete(id));
    }
  }

  function syncWriting(reconnect = false) {
    const current = new Set();
    for (const a of agentList()) {
      const turn = (S.turns || {})[a.id];
      if (!turn?.id) continue;
      current.add(a.id);
      let reply = turnActivity.get(a.id);
      if (!reply || reply.turn !== turn.id) {
        if (writing.has(a.id)) finishWriting(writing.get(a.id));
        reply = { id: "writing:" + turn.id, turn: turn.id, sender: a.id, created: turn.started || a.writing_since,
          chunks: new Map(), tools: new Map(), toolLines: [], blocks: [], body: "",
          timelineView: { open: true }, talkView: { open: true } };
        turnActivity.set(a.id, reply);
      }
      if (a.status === "writing" && turn.status === "running" && !reply.delivered) {
        writing.set(a.id, reply);
        reply.activity_at = Math.max(L.activityTime(reply), a.last_output || 0);
        paintWritingViews(reply, "paintTime");
        if (a.last_output > turn.started) foldInputOnActivity(reply);
        if (reply.input === undefined) loadWritingInput(reply);
        if (reconnect || !reply.loaded) loadWritingEvents(reply);
      } else if (writing.has(a.id)) {
        finishWriting(reply);
      }
      reply.model = turn.reported_model || "";
    }
    for (const id of turnActivity.keys()) {
      if (current.has(id)) continue;
      if (writing.has(id)) finishWriting(writing.get(id));
      turnActivity.delete(id);
    }
  }

  function finishWriting(reply) {
    writing.delete(reply.sender);
    if (reply.timelineView.paint && reply.timelineView.open && reply.body) openDeliveries.set(reply.sender, reply.turn);
  }

  async function loadWritingInput(reply) {
    if (reply.inputLoading) return;
    reply.inputLoading = true;
    try {
      const turn = await getJson("api/turn?id=" + encodeURIComponent(reply.turn));
      reply.input = turn.input || "";
    } catch (e) { /* retry when the state next updates */ }
    finally { reply.inputLoading = false; }
    if (!old && writing.get(reply.sender) === reply) {
      paintWritingViews(reply, "paintInput");
      if ($("msearch").value.trim()) renderMessages();
    }
  }

  async function loadWritingEvents(reply) {
    if (reply.loading) return;
    reply.loading = true;
    try {
      const path = "api/live?agent=" + encodeURIComponent(reply.sender) + "&tail=500";
      const items = [];
      let before = 0;
      do {
        const page = await getJson(path + (before ? "&before=" + before : ""));
        if (writing.get(reply.sender) !== reply) return;
        items.push(...page.items);
        const oldest = page.items[0];
        before = page.more && oldest?.turn === reply.turn ? oldest.n : 0;
      } while (before > 0);
      addWritingEvents(reply, items);
      reply.loaded = true;
    } catch (e) { /* incoming live fragments still work; retry on the next state refresh */ }
    finally { reply.loading = false; }
  }

  function writingToolLine(label, call) {
    let line = call || label || "Tool call";
    // Most adapters save the tool name and structured arguments; Codex saves the command itself.
    const split = call.indexOf("\n");
    if (split > 0) {
      try {
        const args = JSON.parse(call.slice(split + 1));
        if (args && typeof args === "object") {
          const name = call.slice(0, split);
          const fields = args.command || args.cmd || args.CommandLine || [args.pattern || args.query, args.filePath || args.file_path || args.path || args.url].filter(Boolean).join(" · ");
          const what = fields || (Object.keys(args).length ? JSON.stringify(args) : "");
          line = what ? name + ": " + what : label || name;
        }
      } catch (e) { /* a multiline command has no JSON arguments to decode */ }
    }
    line = String(line).replace(/\r\n?/g, "\n").trim();
    return line.length > 2000 ? line.slice(0, 2000) + "…" : line;
  }

  function foldInputOnActivity(reply) {
    if (reply.hasActivity) return;
    reply.hasActivity = true;
    for (const view of [reply.timelineView, reply.talkView]) {
      if (view.inputSection) view.inputSection.open = false;
    }
  }

  function addWritingEvents(reply, items) {
    if (writing.get(reply.sender) !== reply) return;
    let textChanged = false, toolsChanged = false;
    for (const item of items) {
      if (item.turn !== reply.turn || !Number.isInteger(item.n)) continue;
      if (item.k === "text" || item.k === "tool") {
        reply.activity_at = Math.max(L.activityTime(reply), item.at || 0);
      }
      if (item.k === "text" && !reply.chunks.has(item.n)) {
        reply.chunks.set(item.n, item);
        textChanged = true;
      } else if (item.k === "tool") {
        const id = item.tool_id ? "id:" + item.tool_id : item.n, prev = reply.tools.get(id);
        const first = Math.min(item.n, prev?.first ?? item.n);
        if (!prev || item.n > prev.n || first < prev.first) {
          const newer = !prev || item.n >= prev.n;
          reply.tools.set(id, { first, n: newer ? item.n : prev.n, label: (newer ? item.s : prev.label) || item.s,
            call: (newer ? item.call || prev?.call : prev.call || item.call) || "" });
          toolsChanged = true;
        }
      }
    }
    if (!textChanged && !toolsChanged) return;
    foldInputOnActivity(reply);
    const toolStarts = [...reply.tools.values()].map(tool => ({n: tool.first, k: "tool"}));
    const events = [...reply.chunks.values(), ...toolStarts].sort((a, b) => a.n - b.n);
    const blocks = [];
    let previous, afterTool = false;
    for (const event of events) {
      if (event.k === "tool") {
        afterTool = true;
        continue;
      }
      if (!event.s) continue;
      // Older recordings have no block IDs. A tool call separates their output sections.
      const separate = previous && (event.block_id && previous.block_id
        ? event.block_id !== previous.block_id : afterTool);
      if (!previous || separate) blocks.push(event.s);
      else blocks[blocks.length - 1] += event.s;
      previous = event;
      afterTool = false;
    }
    reply.blocks = blocks;
    reply.body = blocks.join("\n\n");
    if (toolsChanged) {
      reply.toolLines = [...reply.tools.values()].sort((a, b) => a.first - b.first).map(x => writingToolLine(x.label, x.call));
    }
    if (!old) {
      paintWritingViews(reply, "paint");
      if ($("msearch").value.trim() || $("messages").firstElementChild?.dataset.message !== reply.id) renderMessages();
    }
  }

  function paintWritingViews(reply, method) {
    reply.timelineView[method]?.();
    if ($("talk").hidden || sideView || who !== reply.sender) return;
    const log = $("talklog"), near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    reply.talkView[method]?.();
    if (near) log.scrollTop = log.scrollHeight;
  }

  function writingRow(reply, view = reply.timelineView) {
    const preview = h("span", { class: "pv" });
    const time = h("span", { class: "tm", title: "Latest activity" });
    view.paintTime = () => { time.textContent = L.stamp(L.activityTime(reply), nowSrv()); };
    const tools = h("div", { class: "writing-tools" }), body = h("div", { class: "writing-text" });
    const row = h("details", { class: "msg writing-msg", data: { message: reply.id } },
      h("summary", {}, time,
        h("span", { class: "route" }, h("b", {}, nm(reply.sender))), preview,
        h("span", { class: "st-slot" }, h("span", { class: "st wait" }, "Writing")),
        reply.model ? h("span", { class: "by", title: reply.model }, L.shortModel(reply.model)) : null),
      h("div", { class: "fb" }, writingInput(reply, view), tools, body));
    row.open = view.open;
    let rendered = null, renderedTools = null;
    view.paint = () => {
      view.paintTime();
      preview.textContent = row.open ? "" : L.preview(reply.body || reply.toolLines[reply.toolLines.length - 1]) || "Waiting for text…";
      if (row.open && renderedTools !== reply.toolLines) {
        const top = tools.scrollTop, follow = tools.scrollHeight - top - tools.clientHeight < 20;
        tools.replaceChildren(...reply.toolLines.map(line => h("div", { class: "writing-tool-line", title: line },
          h("span", {}, "Tool"), line)));
        tools.hidden = !reply.toolLines.length;
        tools.scrollTop = follow ? tools.scrollHeight : top;
        renderedTools = reply.toolLines;
      }
      if (row.open && rendered !== reply.body) {
        body.replaceChildren(...(reply.blocks.length ? reply.blocks.map(md) : [h("p", { class: "empty" }, "Waiting for text…")]));
        rendered = reply.body;
      }
    };
    row.addEventListener("toggle", () => { view.open = row.open; view.paint(); });
    view.paint();
    return row;
  }

  function writingInput(reply, view) {
    const body = h("div");
    const section = h("details", { class: "writing-input" }, h("summary", {}, "Input"), body);
    section.open = view.inputSection?.open ?? !reply.hasActivity;
    view.inputSection = section;
    view.paintInput = () => {
      const empty = reply.input === undefined ? "Loading input…" : "No input was recorded for this turn.";
      body.replaceChildren(reply.input ? h("pre", {}, reply.input) : h("p", { class: "empty" }, empty));
    };
    view.paintInput();
    return section;
  }

  function cached(path) {
    if (!detail.has(path)) {
      detail.set(path, getJson(path).catch(error => { detail.delete(path); throw error; }));
      if (detail.size > 180) detail.delete(detail.keys().next().value);
    }
    return detail.get(path);
  }

  function fold(key, label, build, help) {
    const body = h("div", { class: "fold-body" });
    const node = h("details", { class: "message-fold" }, h("summary", { class: "link" }, label), body);
    let loaded = false, loading = false;
    async function fill() {
      if (loaded || loading) return;
      loading = true;
      body.textContent = "Loading…";
      try {
        body.replaceChildren(...flat([help ? h("p", { class: "detail-hint" }, help) : null, await build()]));
        loaded = true;
      } catch (e) { body.textContent = "Could not load this. Close and reopen to try again."; }
      loading = false;
    }
    node.addEventListener("toggle", () => {
      if (node.open) { openFolds.add(key); fill(); }
      else openFolds.delete(key);
    });
    if (openFolds.has(key)) { node.open = true; fill(); }
    return node;
  }

  const toNames = (named, list) => list.map(r => L.agentName(named, r)).join(", ");
  function orchBadge() {
    return h("span", { class: "orch-badge", title: "Added by Orch" }, "Orch");
  }
  function messageContent(m, renderText = md) {
    return L.messageSections(m).map(section => section.orch
      ? h("div", { class: "orch-added" }, orchBadge(), md(section.text))
      : renderText(section.text));
  }
  function messageBody(m, run, named) {
    const renderText = !run && m.turn && Object.values(S.gates || {}).some(g => g.kind === "milestone" && g.source_turn === m.turn)
      ? reviewText : md;
    // one output that wrote several messages: each with whom it went to and how it stands
    const texts = m.parts ? m.parts.map(p => h("div", { class: "part" },
        h("div", { class: "part-head" }, h("span", {}, "→ " + toNames(named, [p.recipient].concat(p.also || []))),
          h("span", { class: "st " + L.messageTone(p) + (L.messageException(p) ? "" : " plain") }, L.messageException(p) || L.messageStatus(p))),
        messageContent(p, renderText)))
      : messageContent(m, renderText);
    const fb = h("div", { class: "fb" }, texts);
    if (m.monitor_reply) fb.append(h("h4", {}, "Monitor reply"), md(m.monitor_reply));
    if (m.turn) {
      const getTurn = () => cached("api/turn?id=" + encodeURIComponent(m.turn) + (run ? "&run=" + encodeURIComponent(run) : ""));
      const sender = L.agentName(named, m.sender);
      fb.append(fold(m.id + ":input", "Input", async () => {
        const turn = await getTurn();
        return [h("pre", {}, turn.input || "No input was recorded."),
          fold(m.id + ":system", "System instructions for " + sender, () => h("pre", {}, turn.system_prompt || "No instructions were recorded."))];
      }), fold(m.id + ":output", "Whole Output", async () => {
        const turn = await getTurn();
        return md(turn.output || turn.text || "Nothing was recorded.");
      }));
    }
    return fb;
  }

  function msgRow(m, run, named = agents()) {
    const parts = m.parts || [m];
    const recorded = Object.assign({}, ...parts.map(p => p.team_names || {}));
    named = {...named};
    for (const p of parts) for (const id of [p.sender, p.recipient, ...(p.also || [])]) {
      if (named[id]) named[id] = {...named[id], team_name: recorded[id] || ""};
    }
    const level = L.messageLevel(m, named), note = L.isNotice(m);
    const awaitsYou = parts.some(p => p.recipient === "user" && L.awaitsAnswer(p));
    const cls = ["msg", "level-" + level, parts.some(p => p.recipient === "user") ? "touser" : "", awaitsYou ? "awaiting" : "", note ? "notice-row" : m.orch_note ? "housekeeping" : ""];
    const meta = m.written_by || {}, odd = parts.find(p => L.messageException(p)) || m;
    const exception = L.messageException(odd), hint = parts.length > 1 ? "" : L.statusHint(m);
    const rank = r => ({ user: 0, manager: 1, critic: 2 })[r] ?? 3;
    const to = [...new Set([m.recipient].concat(parts.flatMap(p => [p.recipient].concat(p.also || []))))]
      .sort((a, b) => rank(a) - rank(b));
    const allWorkers = to.length > 1 && to.every(r => (named[r] || {}).role === "worker");
    const toText = allWorkers ? to.length + " workers" : to.length > 2 ? L.agentName(named, to[0]) + " +" + (to.length - 1) : toNames(named, to);
    const fullRoute = m.silentOnly ? "No message sent" : L.agentName(named, m.sender) + " → " + toNames(named, to) + (parts.length > 1 ? " (" + parts.length + " messages)" : "");
    const size = Number.isFinite(meta.input_chars) && Number.isFinite(meta.output_chars);
    const d = h("details", { class: cls.filter(Boolean).join(" "), data: { message: m.id } },
      h("summary", { title: [fullRoute, hint].filter(Boolean).join(" · ") },
        h("span", { class: "tm", title: "Latest activity" }, L.stamp(L.activityTime(m), nowSrv())),
        h("span", { class: "route" }, h("b", {}, L.agentName(named, m.sender)), m.via_cli ? h("small", { class: "mute", title: "Sent using orch tell" }, " · CLI") : null, m.silentOnly ? null : h("span", { class: "to" }, " → " + toText)),
        h("span", { class: "pv" }, parts.length > 1 ? h("span", { class: "count", title: parts.length + " messages from this output" }, parts.length) : null,
          !m.monitor_reply && !m.body && L.messageSections(m)[0].orch ? orchBadge() : null,
          L.preview(m.monitor_reply ? "Monitor reply · " + m.monitor_reply : m.body || L.messageText(m))),
        h("span", { class: "st-slot" }, m.silentOnly ? h("span", { class: "st plain" }, "Not sent") : exception || L.messageStatus(odd) ? h("span", { class: "st " + L.messageTone(odd) + (exception ? "" : " plain"),
          title: hint }, exception || L.messageStatus(odd)) : null),
        h("span", { class: "by", title: meta.model ? "Written by " + meta.model : "" }, meta.model ? L.shortModel(meta.model) : ""),
        size ? h("span", { class: meta.input_chars > 30000 ? "sz large" : "sz", title: "Input -> output characters" },
          L.characterSize(meta.input_chars) + " -> " + L.characterSize(meta.output_chars) + " char") : null));
    function expand() {
      if (!d._body) { d._body = messageBody(m, run, named); d.append(d._body); }
    }
    if (openMsgs.has(m.id)) { d.open = true; expand(); }
    d.addEventListener("toggle", () => {
      if (d.open) { openMsgs.add(m.id); expand(); }
      else openMsgs.delete(m.id);
    });
    return d;
  }

  function patchRows(box, list, build, signature) {
    box._sig = null;
    const previous = new Map(Array.from(box.children).map(e => [e.dataset.message, e]));
    list.forEach((m, i) => {
      const sig = signature(m), previousRow = previous.get(m.id);
      const existing = previousRow && previousRow._signature === sig;
      const row = existing ? previousRow : build(m);
      row._signature = sig;
      if (row !== box.children[i]) box.insertBefore(row, box.children[i] || null);
    });
    Array.from(box.children).slice(list.length).forEach(row => row.remove());
  }

  function renderMessages() {
    const who = [["user", "You", "user"]].concat(agentList().map(a => [a.id, nm(a.id), a.role]));
    paint($("who"), JSON.stringify([who, [...hiddenWho]]), () => {
      const allOn = who.every(([id]) => !hiddenWho.has(id));
      function save() {
        store.set("orch-message-hidden", JSON.stringify([...hiddenWho]));
        resetTimeline();
      }
      return [...who.map(([id, name, role]) => h("button", { type: "button",
        class: "level-toggle who-" + role, "aria-pressed": String(!hiddenWho.has(id)),
        title: (id === "user" ? "Your messages and Orch's notes to you" : "What " + name + " wrote, and Orch's messages to it"),
        on: { click: () => {
          if (hiddenWho.has(id)) hiddenWho.delete(id); else hiddenWho.add(id);
          save();
        } } }, name)),
        h("button", { type: "button", class: "link filter-all", title: "Toggle all sender filters",
          on: { click: () => {
            who.forEach(([id]) => { if (allOn) hiddenWho.add(id); else hiddenWho.delete(id); });
            save();
          } } }, allOn ? "Deselect all" : "Select all")];
    });
    const { rows, remaining, busy, ready } = timeline;
    syncSilentTurns(rows);
    const search = $("msearch").value.trim().toLowerCase();
    const oldest = remaining && rows.length ? L.activityTime(rows[0]) : 0;
    const silent = [...silentRows.values()].filter(m => m.ended >= oldest && !hiddenWho.has(m.sender)
      && (!m.draft || $("show-discussions").checked) && (!search || m.body.toLowerCase().includes(search)));
    const shown = rows.length + silent.length, total = shown + remaining;
    $("message-pages").hidden = remaining <= 0;
    $("older").disabled = $("show-all").disabled = busy;
    $("show-all").hidden = remaining <= L.MESSAGE_PAGE;
    $("remaining").textContent = remaining + " older";
    $("message-count").textContent = ready ? (remaining ? shown + " of " + total : shown + (shown === 1 ? " message" : " messages")) : "Loading…";
    // the newest on top; older pages load below
    const stored = L.groupReplies(rows.slice().reverse()).concat(silent);
    for (const m of stored) {
      const reply = writing.get(m.sender);
      if (reply && reply.turn === m.turn) {
        reply.delivered = true;
        finishWriting(reply);
      }
      if (m.turn && openDeliveries.get(m.sender) === m.turn) {
        openMsgs.add(m.id);
        openDeliveries.delete(m.sender);
      }
    }
    const q = $("msearch").value.trim().toLowerCase();
    const matches = text => !q || String(text || "").toLowerCase().includes(q);
    const extra = [];
    for (const reply of writing.values()) {
      if (hiddenWho.has(reply.sender) || (!$("show-discussions").checked && S.turns?.[reply.sender]?.draft)) continue;
      if (matches(reply.body) || matches(reply.input) || reply.toolLines.some(matches)) extra.push(reply);
    }
    if (!ready && !extra.length) return;
    const list = extra.concat(stored).sort((a, b) => L.activityTime(b) - L.activityTime(a) || (b.seq || 0) - (a.seq || 0));
    patchRows($("messages"), list, m => m.chunks ? writingRow(m) : msgRow(m), m =>
      m.chunks ? JSON.stringify([m.id, nm(m.sender), m.model]) :
        JSON.stringify([m, nm(m.sender), nm(m.recipient), L.messageLevel(m, agents())]));
  }

  async function requestTimeline(filter, limit, before) {
    let rows = [], remaining = 0;
    do {
      const page = await getJson("api/messages?" + L.pageQuery({ ...filter, limit: Math.min(limit - rows.length, 500), before }));
      if (!page.messages.length) { remaining = 0; break; }
      rows = [...page.messages, ...rows];
      remaining = Number(page.remaining) || 0;
      before = rows[0].seq;
    } while (remaining && rows.length < limit);
    return { rows, remaining };
  }

  async function loadTimeline(olderCount = 0) {
    const view = timeline;
    if (old || !S) return;
    if (view.busy) { view.queued = true; return; }
    view.busy = true;
    renderMessages();
    try {
      const before = olderCount && view.rows.length ? view.rows[0].seq : 0;
      const result = await requestTimeline(messageFilter(), olderCount || view.limit, before);
      if (timeline !== view || old) return;
      if (before) {
        view.rows = [...result.rows, ...view.rows];
        view.remaining = result.remaining;
        view.limit = view.rows.length;
      } else {
        view.rows = result.rows;
        view.remaining = result.remaining;
      }
      view.ready = true;
    } catch (e) { if (timeline === view && !old) toast("Could not load messages."); }
    finally {
      view.busy = false;
      if (timeline === view && !old) {
        renderMessages();
        if (view.queued) { view.queued = false; loadTimeline(); }
      }
    }
  }

  function resetTimeline() {
    if (old) return;
    timeline = { rows: [], remaining: 0, limit: L.MESSAGE_PAGE, busy: false, queued: false };
    $("messages").replaceChildren();
    $("messages")._sig = null;
    loadTimeline();
  }

  function wireFilters() {
    $("messages-fold-all").addEventListener("click", () => {
      openMsgs.clear();
      openDeliveries.clear();
      for (const key of openFolds) {
        if (!key.startsWith("audit:")) openFolds.delete(key);
      }
      for (const reply of writing.values()) {
        reply.timelineView.open = false;
        if (reply.timelineView.inputSection) reply.timelineView.inputSection.open = false;
      }
      for (const section of $("messages").querySelectorAll("details")) section.open = false;
    });
    const options = [["orch-notes", "orch-message-notes"], ["show-discussions", "orch-message-discussions"]];
    for (const [id, key] of options) {
      $(id).checked = store.get(key) !== "0";
      $(id).addEventListener("change", e => {
        store.set(key, e.target.checked ? "1" : "0");
        resetTimeline();
      });
    }
    $("msearch").value = store.get("orch-message-search") || "";
    let timer = 0;
    $("msearch").addEventListener("input", () => {
      store.set("orch-message-search", $("msearch").value);
      clearTimeout(timer);
      timer = setTimeout(resetTimeline, 250);
    });
    $("older").addEventListener("click", () => loadTimeline(Math.min(L.MESSAGE_PAGE, timeline.remaining)));
    $("show-all").addEventListener("click", () => loadTimeline(timeline.remaining));
  }

  // the talk panel
  function talkable() {
    return agentList().filter(a => a.role !== "monitor" && a.lifecycle === "open").map(a => a.id).concat("orch");
  }
  function openTalk(id) {
    const returning = talkView === "status" && (!id || id === who);
    talkNavigation++;
    if ($("status-panel").open) $("status-panel").close();
    setTalkView("chat");
    if (id) who = id;
    $("talk").hidden = false;
    $("talkbtn").setAttribute("aria-expanded", "true");
    renderTalk(!returning);
    markSeen();
    $("talkin").focus();
  }
  function setTalkFullscreen(on) {
    const log = $("talklog"), scrollTop = log.scrollTop, nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    if (!on && talkView === "status") setTalkView("chat");
    talkFullscreen = !!on;
    document.documentElement.dataset.talkFullscreen = String(talkFullscreen);
    $("teamstatus").setAttribute("aria-haspopup", talkFullscreen ? "false" : "dialog");
    if (talkFullscreen && $("status-panel").open) {
      $("status-panel").close(); setTalkView("status"); refreshStatusBoard();
    }
    $("talkfullscreen").textContent = talkFullscreen ? "Exit Full Screen" : "Full Screen";
    $("talkfullscreen").setAttribute("aria-pressed", String(talkFullscreen));
    $("talkfullscreen").title = talkFullscreen ? "Close Talk and return to the board" : "Expand Talk and keep Team visible";
    $("talkclose").hidden = talkFullscreen;
    // The Team sidebar stays interactive, so expanded Talk is not modal.
    $("talkwindow").setAttribute("aria-modal", String(!talkFullscreen));
    renderTeam();
    fitTalkInput();
    log.scrollTop = nearBottom ? log.scrollHeight : scrollTop;
  }
  async function closeTalk() {
    if (closingTalk) return;
    closingTalk = true;
    busy($("talkclose"), true);
    busy($("talkfullscreen"), true);
    try {
      for (const view of panelSideChats.values()) {
        await view.ready;
        const reply = await cmd("SideChat", {agent: view.agent, opening: view.opening, close: true});
        if (!reply?.ok) return;
        if (!reply.closed) toast("Restart Orch to enable ending side chats when Talk closes.");
        forgetSide(view);
      }
      setTalkView("chat");
      if (talkFullscreen) setTalkFullscreen(false);
      $("talk").hidden = true;
      $("talkbtn").setAttribute("aria-expanded", "false");
      $("talkbtn").focus();
    } finally {
      closingTalk = false;
      busy($("talkclose"), false);
      busy($("talkfullscreen"), false);
      renderTalk();
    }
  }
  function latestSeq() { return S.latest_seq ?? messages().at(-1)?.seq ?? 0; }
  function markSeen() { renderBadge(); }
  function renderBadge() {
    if (!S) return;
    const key = "orch-seen:" + JSON.stringify([S.run.workspace, S.run.id]);
    if (inboxKey !== key) {
      inboxKey = key;
      const legacy = Number(store.get("orch-seen"));
      seenInbox = {baseline: store.get("orch-seen") !== null && legacy <= latestSeq() ? legacy : latestSeq(), agents: {}};
      try { seenInbox = JSON.parse(store.get(key)) || seenInbox; } catch {}
      store.set(key, JSON.stringify(seenInbox));
    }
    const inbox = S.inbox_by_agent || Object.create(null);
    if (!S.inbox_by_agent) for (const m of messages())
      if (m.recipient === "user" && m.sender !== "orch") (inbox[m.sender] ||= []).push(m.seq);
    const loaded = !S.message_version || (talkPage?.who === who && talkPage.run === S.run.id &&
      talkPage.version === S.message_version && !talkPage.error);
    unread.clear();
    let total = 0;
    for (const [id, seqs] of Object.entries(inbox)) {
      const fresh = seqs.filter(seq => seq > (seenInbox.agents[id] ?? seenInbox.baseline));
      if (!fresh.length) continue;
      if (!$("talk").hidden && talkView === "chat" && !sideView && loaded && id === who && !document.hidden) {
        seenInbox.agents[id] = latestSeq(); store.set(key, JSON.stringify(seenInbox));
      } else { unread.set(id, fresh.length); total += fresh.length; }
    }
    // While the user is actually looking at this conversation, everything so far counts as read and the
    // last-read rule sits at the end; away from the tab it stays frozen where they stopped.
    if (!$("talk").hidden && talkView === "chat" && !sideView && !document.hidden && who) lastRead.set(who, latestSeq());
    paint($("talkbadge"), String(total), () => total ? h("span", {class: "badge"}, String(total)) : []);
    const baseTitle = ($("title").textContent || "Orch board");
    document.title = (total ? `(${total}) ` : "") + baseTitle + " - Orch board";
    renderTeam();
  }
  let talkPage, sideView, closingTalk = false;
  const panelSideChats = new Map();
  const draftKey = () => (sideView ? "side:" : "talk:") + who;
  function forgetSide(view) {
    if (panelSideChats.get(view.agent) !== view) return;
    panelSideChats.delete(view.agent);
    clearDraft("side:" + view.agent);
    if (sideView === view) sideView = null;
  }
  async function refreshSide(view = sideView) {
    if (!view || view !== sideView || !view.opened || view.loading || closingTalk || $("talk").hidden || talkView !== "chat") return;
    view.loading = true;
    try {
      const data = await getJson("api/side-chat?" + new URLSearchParams({agent: view.agent, opening: view.opening, limit: view.limit}));
      if (data.closed) {
        forgetSide(view);
        renderTalk();
        return;
      }
      const previous = new Set(view.rows.map(m => m.id));
      const tail = view.rows.at(-1)?.id;
      const tailIndex = data.messages.findIndex(m => m.id === tail);
      const fresh = tail ? data.messages.slice(tailIndex >= 0 ? tailIndex + 1 : data.messages.length) : data.messages;
      const reply = fresh.find(m => !previous.has(m.id) && L.talkSoundFor({...m, recipient: "user"}, S?.agents, {}, agentSounds));
      if (reply) playTalkSound(L.talkSoundFor({...reply, recipient: "user"}, S?.agents, {}, agentSounds));
      view.rows = data.messages;
      view.more = data.more;
      view.status = data.status;
    } catch { view.status = "Could not load side chat."; }
    finally { view.loading = false; }
    if (sideView === view) renderTalk();
  }
  async function toggleSide() {
    if (closingTalk) return;
    if (sideView) { sideView = null; renderTalk(true); return; }
    let view = panelSideChats.get(who);
    if (!view) {
      view = {agent: who, opening: L.newId(), rows: [], limit: L.LIST_PAGE, status: "Opening…"};
      panelSideChats.set(who, view);
    }
    view.ready ||= cmd("SideChat", {agent: who, id: view.opening});
    sideView = view;
    renderTalk(true);
    const reply = await view.ready;
    if (!reply?.ok) {
      if (reply) panelSideChats.delete(view.agent);
      else view.ready = null; // The open may have reached Orch. Retry with the same id.
      if (sideView === view) { sideView = null; renderTalk(true); }
      return;
    }
    view.opened = true;
    refreshSide(view);
  }
  function renderPrivateTalk(view) {
    const log = $("talklog"), near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const changed = paint(log, JSON.stringify(["side", who, view.more, view.rows]), () => view.rows.length ? [
      view.more ? h("button", {type: "button", class: "link", on: {click: () => {
        view.limit += L.LIST_PAGE; refreshSide(view);
      }}}, "Show more") : null, view.rows.map(m => h("div", {class: "cm" + (m.sender === "user" ? " me" : "")},
        h("div", {class: "w"}, m.sender === "user" ? "You" : nm(m.sender)),
        h("div", {class: "b"}, md(m.body))))] :
      h("p", {class: "empty"}, "Private side chat. Write below."));
    if (changed && near) log.scrollTop = log.scrollHeight;
    $("talk-h").textContent = talkView === "status" ? "Jump to" : "Side chat with";
    $("talkstatus").textContent = view.status || "";
    busy($("talksend"), !view.opened || closingTalk || sendingTalk.has(view));
  }
  async function fetchTalk(view, older = false) {
    if (view.busy) return;
    view.busy = true;
    const version = S.message_version;
    const box = $("talklog"), height = box.scrollHeight, top = box.scrollTop;
    try {
      const before = older ? view.rows[0]?.seq : 0;
      const page = await getJson("api/messages?" + new URLSearchParams({talk: view.who, limit: L.LIST_PAGE, before}));
      if (talkPage !== view) return;
      // Orch posts live in their own conversation only; an older server may still fold them into the manager's page.
      const head = page.messages.filter(m => view.who === "orch" || m.sender !== "orch");
      const overlap = view.rows.findIndex(m => m.id === head[0]?.id);
      if (older) {
        view.rows = [...head, ...view.rows]; view.more = page.more;
        view.limit = Math.max(L.LIST_PAGE, view.rows.length);
      } else {
        const merged = page.more && overlap >= 0 ? [...view.rows.slice(0, overlap), ...head] : head;
        view.more = merged.length > view.limit || (page.more && (overlap <= 0 || view.more));
        view.rows = merged.slice(-view.limit);
      }
      if (!older) {
        for (const m of head) view.confirmed?.delete(m.id);
        view.version = version;
      }
      mergeConfirmed(view);
      view.error = false;
    } catch (e) { view.error = true; }
    finally {
      view.busy = false;
      if (view === talkPage && !$("talk").hidden && who === view.who) {
        renderTalk();
        if (older) box.scrollTop = top + box.scrollHeight - height;
      }
    }
  }
  function renderTalk(force) {
    const ids = talkable();
    if (ids.indexOf(who) < 0) who = ids[0] || "manager";
    renderTalkPicker();
    if (sideView && sideView.agent !== who) sideView = null;
    const key = draftKey();
    if (force || $("talkin").dataset.who !== key) { $("talkin").dataset.who = key; $("talkin").value = drafts[key] || ""; fitTalkInput(); }
    const isOrch = who === "orch";
    $("sidechat").hidden = isOrch;
    $("talkin").disabled = isOrch;
    $("talkin").placeholder = isOrch ? "Orch posts here. Pick an agent to reply." : "Write here. Enter sends, Shift+Enter adds a line.";
    $("sidechat").setAttribute("aria-pressed", String(!!sideView));
    $("sidechat").textContent = sideView ? "Main chat" : "Side chat";
    $("talkacts").hidden = $("talkinfo").hidden = !!sideView || talkView === "status";
    const freshWho = force || $("talklog")._who !== who;   // just opened, or another agent
    if (freshWho) lastRead.set(who, seenInbox ? (seenInbox.agents[who] ?? seenInbox.baseline ?? 0) : 0);
    renderBadge();
    if ($("talk").hidden) return;
    if (sideView) { renderPrivateTalk(sideView); return; }
    const a = S.agents[who] || {}, disc = S.discussions[who];
    const paged = !!S.message_version;
    if (paged && (talkPage?.who !== who || talkPage.run !== S.run.id)) {
      talkPage = {who, run: S.run.id, rows: [], more: false, limit: L.LIST_PAGE};
    }
    if (paged && talkPage.version !== S.message_version && !talkPage.error) fetchTalk(talkPage);
    const all = paged ? talkPage.rows : L.talkLog(messages(), who);
    const talkKey = "talk-history:" + who;
    const { rows: log, remaining } = paged ? {rows: all, remaining: talkPage.more} : L.latest(all, listLimit(talkKey));
    const current = writing.get(who);
    const live = current && !all.some(m => m.sender === who && m.turn === current.turn) ? current : null;
    const sig = JSON.stringify([log.map(m => [m.id, m.status, m.drop]), remaining, paged && !!talkPage.error, paged && !talkPage.version, who, !!disc, disc && disc.phase, live?.id, live?.model, lastRead.get(who) ?? 0]);
    const box = $("talklog"), near = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const changed = paint(box, sig, () => log.length || live || (paged && talkPage.error) ? [paged ?
      (remaining || talkPage.error ? h("button", {type: "button", class: "link more-list", on: {click: () => {
        const more = !talkPage.error; talkPage.error = false; fetchTalk(talkPage, more);
      }}}, talkPage.error ? "Retry" : "Show more") : null) : listMore(talkKey, remaining, () => {
      const height = box.scrollHeight, top = box.scrollTop;
      renderTalk();
      box.scrollTop = top + box.scrollHeight - height;
    }), (() => {
      const out = [], boundary = lastRead.get(who) ?? 0, divider = h("div", { class: "lastread", role: "separator", "aria-label": "Last read" }, h("span", {}, "Last read"));
      let split = false;
      for (const m of log) {
        if (!split && (m.seq ?? 0) > boundary) { split = true; out.push(divider); }
        const me = m.sender === "user";
        out.push(h("div", { class: "cm" + (me ? " me" : "") + (L.isNotice(m) ? " note" : "") },
          h("div", { class: "w" }, (me ? "You" : m.team_names?.[m.sender] || L.agentName({[m.sender]: {...agents()[m.sender], team_name: ""}}, m.sender)) + " - " + L.stamp(m.created, nowSrv()) +
            (me && (m.drop || m.status === "failed" || (m.status === "waiting" && m.holds?.length)) ? " - " + L.messageStatus(m) : "")),
          h("div", { class: "b" }, messageContent(m))));
      }
      if (!split && log.length) out.push(divider);   // everything read: the marker sits at the end
      return out;
    })(), live ? writingRow(live, live.talkView) : null] : h("p", { class: "empty" }, paged && talkPage.busy ? "Loading…" : "Nothing yet. Write below."));
    if (force && live && !changed) {
      live.talkView.paintInput();
      live.talkView.paint();
    }
    const fresh = freshWho;   // just opened, or another agent: start at the newest
    box._who = who;
    if (changed && (near || fresh)) box.scrollTop = box.scrollHeight;
    if (fresh) {
      const navigation = talkNavigation, agent = who;
      setTimeout(() => {
        if (talkView === "chat" && who === agent && navigation === talkNavigation) box.scrollTop = box.scrollHeight;
      }, 0);   // again once the window is laid out, unless the user changed views
    }
    $("talk-h").textContent = talkView === "status" ? "Jump to" : "Talk to";
    if (applyingTalk.has(who) && (!disc || disc.started !== applyingTalk.get(who) || disc.phase !== "open")) applyingTalk.delete(who);
    const applying = applyingTalk.has(who) || disc?.phase === "applying";
    const changing = discussionChanges.has(who);
    const sending = sendingTalk.has(who);
    busy($("talksend"), sending);
    const latest = all.filter(m => m.sender === "user").at(-1);
    const ack = acknowledgedTalk.get(who);
    if (ack !== undefined && latest && latest.seq > ack) acknowledgedTalk.delete(who);
    const waiting = latest && !latest.drop && ["waiting", "delivered"].includes(latest.status);
    const status = sending ? "" : acknowledgedTalk.has(who) ? "Sent. Waiting for " + nm(who) + "…"
      : waiting && !live ? (latest.holds?.length ? L.messageStatus(latest) : "Waiting for " + nm(who) + "…") : "";
    if ($("talkstatus").textContent !== status) $("talkstatus").textContent = status;
    const isLead = a.role === "manager" || a.role === "critic";
    paint($("talkacts"), JSON.stringify([isLead, !!disc, applying, changing, who, S.run && S.run.project]), () => [
      isLead && disc ? [h("button", { type: "button", class: "sm ok", disabled: applying || changing, "aria-busy": String(applying), on: { click: applyDiscussion } }, applying ? "Applying…" : "Apply discussion"),
        h("button", { type: "button", class: "sm", disabled: applying || changing, "aria-busy": String(changing), on: { click: endDiscussion } }, changing ? "Ending…" : "End without applying")] : null,
      isLead && !disc ? h("button", { type: "button", class: "sm", title: "Discuss privately until you choose to apply the outcome", disabled: changing, "aria-busy": String(changing), on: { click: () => changeDiscussion(who, true) } }, changing ? "Starting…" : "Discuss") : null,
      a.id && (isLead || a.role === "worker") ? terminalLink(a) : null,
    ]);
    paint($("talkinfo"), JSON.stringify([!!disc, disc && disc.phase, who]), () =>
      disc ? h("div", { class: "banner info" }, disc.phase === "applying" ? "Applying the discussion. Waiting for the agent to finish."
        : a.role === "critic" ? "A discussion is open. Apply it to send the critic’s summary to the manager."
        : "A discussion is open. Apply it to have " + nm(who) + " send the agreed instructions.") : []);
  }
  async function applyDiscussion() {
    const agent = who, disc = S.discussions[agent];
    if (!disc || disc.phase !== "open" || applyingTalk.has(agent)) return;
    const t = draft("apply:" + agent, "textarea", { rows: 3, "aria-label": "Your words with it" });
    const v = await modal("Apply the discussion", [h("p", {}, "Apply what you decided and close all currently open gates. This does not approve a plan or milestone. You can add a few words."), t], [{ label: "Cancel", value: false }, { label: "Apply", value: true, cls: "ok" }]);
    if (!v || S.discussions[agent]?.started !== disc.started || S.discussions[agent]?.phase !== "open" || applyingTalk.has(agent)) return;
    applyingTalk.set(agent, disc.started);
    renderTalk();
    const r = await cmd("DiscussionApply", { agent, text: t.value.trim() });
    if (r?.ok) clearDraft("apply:" + agent);
    else applyingTalk.delete(agent);
    renderTalk();
  }
  async function changeDiscussion(agent, start) {
    if (discussionChanges.has(agent) || start === !!S.discussions[agent]) return;
    const change = { start, run: S.run.id, started: S.discussions[agent]?.started };
    discussionChanges.set(agent, change);
    renderTalk();
    const r = await cmd(start ? "DiscussionStart" : "DiscussionEnd", { agent });
    if (discussionChanges.get(agent) !== change) return; // A snapshot already confirmed it.
    if (r?.ok) {
      // A queued command can be refused later. Never leave the button disabled indefinitely.
      change.timer = setTimeout(() => {
        if (discussionChanges.get(agent) !== change) return;
        discussionChanges.delete(agent);
        toast("The board hasn't confirmed the discussion change for " + nm(agent) + ".");
        loadState(); renderTalk();
      }, 30000);
    } else { discussionChanges.delete(agent); renderTalk(); }
  }
  async function endDiscussion() {
    const agent = who, started = S.discussions[agent]?.started;
    if (await confirmBox("End the discussion?", "Drafts are dropped. Messages that came in stay.", "End it") && S.discussions[agent]?.started === started) changeDiscussion(agent, false);
  }
  async function sendTalk() {
    const agent = who, input = $("talkin"), value = input.value, text = value.trim();
    const view = sideView, key = draftKey();
    if (!text || closingTalk || agent === "orch" || (view && !view.opened) || sendingTalk.has(view || agent)) return;
    const previous = latestSeq();
    sendingTalk.add(view || agent);
    renderTalk();
    try {
      const r = await cmd(view ? "SideChat" : "Chat", view ? {agent, text, opening: view.opening} : {agent, text});
      if (r?.ok && (!view || panelSideChats.get(agent) === view)) {
        if (!view && !r.queued) acknowledgedTalk.set(agent, previous);
        if (drafts[key] === value) clearDraft(key);
        if (draftKey() === key && input.value === value) { input.value = ""; fitTalkInput(); }
        if (view) refreshSide(view);
      }
    } finally { sendingTalk.delete(view || agent); renderTalk(); }
  }

  // Model capabilities belong to a route, not to an agent or a browser tab.
  const effortProbes = new Map();
  // Connection tests also run in the controller; this map only bridges the moment after a click.
  const connectionTests = new Map();
  function modelOption(m) {
    if (m.backend !== "agy") return m.label || m.model;
    return (m.label || m.base_model || m.model).replace(/-(none|minimal|low|medium|high|xhigh|max|ultra)$/, "")
      .replace(/\s*\((?:none|minimal|low|medium|high|xhigh|max|ultra)\)/ig, "");
  }
  // The catalog lists one entry per provider; split it back into the model identity and the
  // provider that serves it (the trailing （provider） of the label; labels differ in style).
  function modelParts(m) {
    const text = modelOption(m) || m.id || "";
    const match = /（([^（）]*)）\s*$/.exec(text);
    const provider = match ? match[1].split("，").pop().trim() : (m.backend || "Other");
    let name = String(m.model || m.id || "");
    if (name.startsWith("ccs-claude-") && name.includes("--")) name = name.slice(name.indexOf("--") + 2);
    name = name.replace(/^[a-z0-9_-]+\//, "").replace(/\[[^\]]*\]\s*$/, "");
    if (m.backend === "agy") name = name.replace(/-(none|minimal|low|medium|high|xhigh|max|ultra)$/, "");
    let key = name.toLowerCase();
    // DeepSeek V4.1 Flash is one model across providers: no date suffix (-1214, -1017), and the
    // official deepseek-flash id is the same model.
    if (key === "deepseek-flash" || /^deepseek-v4\.1-flash(?:-\d+)?$/.test(key)) {
      key = "deepseek-v4.1-flash";
      name = "deepseek-v4.1-flash";
    }
    return {key, name, provider};
  }
  function modelGroups(cat) {
    const parts = new Map(), names = new Map(), providersByModel = new Map(), modelsByProvider = new Map();
    for (const m of cat) {
      const p = modelParts(m);
      parts.set(m.id, p);
      if (!names.has(p.key)) names.set(p.key, p.name);
      providersByModel.set(p.key, [...new Set([...(providersByModel.get(p.key) || []), p.provider])]);
      modelsByProvider.set(p.provider, [...new Set([...(modelsByProvider.get(p.provider) || []), p.key])]);
    }
    const modelKeys = [...names.keys()].sort((a, b) => names.get(a).localeCompare(names.get(b)));
    const providers = [...modelsByProvider.keys()].sort((a, b) => a.localeCompare(b));
    const idOf = (modelKey, provider) => {
      const m = cat.find(x => { const p = parts.get(x.id); return p.key === modelKey && p.provider === provider; });
      return m ? m.id : "";
    };
    return {parts, names, modelKeys, providers, providersByModel, modelsByProvider, idOf};
  }
  // Two selects in the current picking order: with a model chosen only its providers remain
  // (or with a provider chosen only its models); picking one side filters the other.
  function modelPair(groups, {order, disabled, aria, onChange}) {
    const selModel = h("select", {"aria-label": (aria || "") + "Model", disabled});
    const selProvider = h("select", {"aria-label": (aria || "") + "Provider", disabled});
    const wrap = h("div", {class: "model-pair"});
    let pick = {model: "", provider: ""};
    const fill = () => {
      const first = order() === "model";
      let {model: pickModel, provider: pickProvider} = pick;
      const listedModels = first ? groups.modelKeys : (pickProvider ? groups.modelsByProvider.get(pickProvider) || [] : null);
      const listedProviders = first ? (pickModel ? groups.providersByModel.get(pickModel) || [] : null) : groups.providers;
      if (listedModels === null) pickModel = "";
      else if (pickModel && !listedModels.includes(pickModel)) pickModel = "";
      if (listedProviders === null) pickProvider = "";
      else if (pickProvider && !listedProviders.includes(pickProvider)) pickProvider = "";
      pick = {model: pickModel, provider: pickProvider};
      selModel.replaceChildren(
        h("option", {value: ""}, listedModels === null ? "Choose a provider first" : "Choose a model"),
        ...(listedModels || []).map(key => h("option", {value: key}, groups.names.get(key) || key)));
      selModel.disabled = disabled || listedModels === null;
      selModel.value = pickModel;
      selProvider.replaceChildren(
        h("option", {value: ""}, listedProviders === null ? "Choose a model first" : "Choose a provider"),
        ...(listedProviders || []).map(p => h("option", {value: p}, p)));
      selProvider.disabled = disabled || listedProviders === null;
      selProvider.value = pickProvider;
      wrap.replaceChildren(...(first ? [selModel, selProvider] : [selProvider, selModel]));
      return pick;
    };
    const changed = () => { const p = fill(); onChange(p.model, p.provider); };
    selModel.addEventListener("change", () => { pick = {...pick, model: selModel.value}; changed(); });
    selProvider.addEventListener("change", () => { pick = {...pick, provider: selProvider.value}; changed(); });
    return {
      node: wrap,
      set(next) { pick = {...next}; return fill(); },
      refresh() { return fill(); },
    };
  }
  function effortPicker(modelId, value, change, refresh, showLabel = true) {
    const info = (S.catalog || []).find(m => m.id === modelId);
    const valid = !!info?.effort_validated, probed = valid || !!info?.effort_probed, levels = info?.efforts || [];
    const selected = levels.includes(value) ? value : levels.includes(info?.default_effort) ? info.default_effort : "";
    const select = h("select", {"aria-label": "Effort", class: probed ? "" : "effort-unvalidated", disabled: !info || !levels.length},
      selected ? null : h("option", {value: ""}, probed && !levels.length ? "No selectable effort levels" : "Default effort"),
      levels.map(e => h("option", {value: e}, e)));
    select.value = selected;
    select.addEventListener("change", () => change(select.value));
    const job = S.effort_probes?.[modelId], pending = effortProbes.get(modelId);
    const probe = pending?.running ? pending : job ? {running: job.status === "running", ok: job.status === "succeeded", detail: job.shown} : pending;
    // The button says where the user is in the probe cycle, not just what the action is.
    const probeLabel = probe?.running ? "Probing…" : probed ? "Probe again" : "Probe";
    const button = h("button", {type: "button", class: "link effort-probe-link", disabled: !info || !!probe?.running,
      "aria-label": probed ? "Probe effort levels again" : "Probe effort levels",
      title: "Reads model metadata first. If unavailable, asks the provider to validate effort values using requests capped at one output token.",
      on: {click: async () => {
        const pending = {running: true}; effortProbes.set(modelId, pending); refresh();
        try {
          const response = await fetch("api/effort-probe", {method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({model_id: modelId})});
          const reply = await response.json();
          if (reply.ok && reply.job) {
            S.effort_probes = {...S.effort_probes, [modelId]: reply.job};
            effortProbes.delete(modelId);
          } else {
            if (reply.ok && reply.catalog) S.catalog = reply.catalog;
            effortProbes.set(modelId, {ok: !!reply.ok, detail: reply.shown || reply.error || "Could not probe effort levels."});
          }
        } catch (e) { effortProbes.set(modelId, {ok: false, detail: "Could not complete the effort probe. Try again."}); }
        refresh(); loadState();
      }}}, probeLabel);
    // Two states only: probed (the accepted values are what the provider returned) or not probed.
    const message = probe?.running ? "Probing in the background. You can close this window." :
      probe && !probe.ok ? probe.detail :
      !info ? "" :
      probed ? "Effort levels have been validated" :
      "Effort levels are not validated";
    const tone = probe?.running ? "mute" : probe && !probe.ok ? "failed" : probed ? "validated" : "mute";
    const statusLine = h("div", {class: "effort-probe-line"},
      message ? h("span", {class: "small effort-validation " + tone, role: "status"}, message) : null, button);
    const node = h("div", {class: "effort-picker field"}, showLabel ? h("label", {}, "Effort") : null,
      h("div", {class: "effort-picker-row"},
        h("div", {class: "effort-picker-controls"}, select), statusLine));
    return {node, select, status: statusLine};
  }

  // model window
  async function addWorker() {
    const trigger = $("addworker");
    if (trigger.disabled) return;
    const cat = S.catalog || [], like = agentList().find(a => a.role === "worker" && a.lifecycle !== "deleted");
    const likeModel = like ? L.shortModel(selectedModel(like)) : "";
    const same = "Same as " + (like ? nm(like.id) : "the first worker") + (likeModel ? " (" + likeModel + ")" : "");
    const list = h("div", { class: "worker-batches" }), rows = [];
    const field = (label, control) => h("label", { class: "batch-field" }, label, control);
    function addRow() {
      const model = h("select", { "aria-label": "Model" }, h("option", { value: "" }, same),
        cat.map(m => h("option", { value: m.id }, modelOption(m))));
      const count = h("input", { type: "number", min: 1, max: Number.MAX_SAFE_INTEGER, step: 1, value: "1", required: true });
      let effort, row;
      const ef = h("div");
      function updateEffort() {
        const picker = effortPicker(model.value, effort?.value || "", () => {}, updateEffort);
        effort = picker.select;
        if (row) row.effort = effort;
        ef.replaceChildren(picker.node);
      }
      model.addEventListener("change", updateEffort);
      updateEffort();
      const remove = h("button", { type: "button", class: "link", on: { click: () => {
        rows.splice(rows.indexOf(row), 1); el.remove(); rows[0].remove.hidden = rows.length === 1;
      } } }, "Remove");
      const el = h("div", { class: "worker-batch" }, field("Model", model), field("Count", count), ef, remove);
      row = { model, count, effort, remove, updateEffort };
      rows.push(row); list.append(el);
      rows[0].remove.hidden = rows.length === 1;
      if (rows.length > 1) model.focus();
    }
    addRow();
    const more = h("button", { type: "button", class: "link", on: { click: addRow } }, "Add another batch");
    const role = h("select", {"aria-label": "Agent role"},
      h("option", {value: "worker"}, "Worker with critic"),
      h("option", {value: "worker_only"}, "Worker only"), h("option", {value: "fixer"}, "Fixer"));
    const body = h("div", {}, field("Role", role), list, more);
    const result = await modal("Add agents", body, [{ label: "Add agents", value: "add", cls: "pri",
      valid: () => rows.every(({ count }) => {
        if (Number.isSafeInteger(Number(count.value)) && Number(count.value) > 0) return true;
        count.focus(); count.reportValidity(); return false;
      }) }, { label: "Cancel", value: "" }], () => rows.forEach(row => {
        const stamp = JSON.stringify([S.catalog, S.effort_probes]);
        if (row.effortStamp !== stamp) { row.effortStamp = stamp; row.updateEffort(); }
      }));
    if (result !== "add") return;
    const total = rows.reduce((n, r) => n + Number(r.count.value), 0);
    let sent = 0, queued = false;
    busy(trigger, true);
    try {
      for (const { model, count, effort } of rows) {
        for (let i = 0; i < Number(count.value); i++) {
          trigger.textContent = "Adding " + (sent + 1) + " of " + total + "…";
          const reply = await submit({ type: "WorkerAdd", id: L.newId(), role: role.value === "fixer" ? "fixer" : "worker",
          ...(role.value === "worker_only" ? {worker_only: true} : {}), like: like?.id || "",
            model_id: model.value, effort: model.value && effort.children.length ? effort.value : "" }, null, true);
          if (!reply?.ok) {
            toast(sent + " of " + total + " requests accepted. " +
              (reply?.shown || reply?.error || "Could not confirm the next worker. Check the team before retrying."));
            return;
          }
          sent++; queued ||= !!reply.queued;
        }
      }
      toast(queued ? "Submitted requests for " + total + " agents." : "Added " + total + (total === 1 ? " agent." : " agents."));
    } finally { trigger.textContent = "Add agent"; busy(trigger, false); loadState(); }
  }
  function openModel(id) {
    let backupRows = null, backupBase = [], backupDirty = false, backupRev = 0, rowId = 0, savingBackups = false;
    let applyingBackups = false, applyTargetsOpen = false, applyMessage = "", targetPickerEl = null;
    const applyTargets = new Set();
    const saveBackups = async () => {
      if (savingBackups || applyingBackups || backupRows.some(r => !r.model_id)) return null;
      savingBackups = true; backupRev++; refresh();
      try {
        const r = await cmd("SaveBackups", {agent: id, base: backupBase,
          backups: backupRows.map(({model_id, effort}) => ({model_id, effort}))});
        if (r?.ok) { backupBase = r.data.backups; backupDirty = false; }
        return r;
      } finally { savingBackups = false; backupRev++; refresh(); }
    };
    const build = () => {
      const a = S.agents[id]; if (!a) return h("p", {}, "This agent is gone.");
      const k = "model:" + id + ":", cat = S.catalog || [];
      const groups = cat.length ? modelGroups(cat) : null;
      const pickOrder = () => (store.get("orch-model-order") === "provider" ? "provider" : "model");
      const current = agentModel(a);
      const matches = c => {
        const model = c.backend === "agy" && c.effort ? c.model.replace(/-(none|minimal|low|medium|high|xhigh|max|ultra)$/, "") + "-" + c.effort : c.model;
        return [model, [c.provider, model].filter(Boolean).join("/")].includes(current);
      };
      const queueOnly = a.switch && (["opening", "confirming"].includes(a.switch.step) ||
        a.switch.step === "handover" && a.switch.handover_by !== a.id);
      const selected = queueOnly && a.actual_model && matches(a.switch.target) ? a.switch.target : a.choice;
      const confirmed = !a.actual_model || matches(selected);
      const body = [h("p", {title: selectedModel(a)}, h("b", {}, "Current model: "), choiceDisplay(selected),
        selected.effort ? h("span", {class: "small mute"}, " · " + selected.effort) : null)];
      if (a.role === "auditor") body.push(h("p", { class: "mute small" },
        "Each audit uses a fresh session. The selected model is tested before it applies to the next audit."));
      if (a.can_retry_now) body.push(retryNowButton(a));
      if (a.actual_model && !matches(a.choice))
        body.push(h("p", {}, h("b", {}, "CLI reports "), a.actual_model));
      const preferred = L.preferredNotice(a);
      if (preferred && preferred.key !== dismissedNotice(a, "preferred"))
        body.push(h("p", {}, noticeContent(a, preferred, "preferred")));
      if (a.switch) {
        const status = L.switchStatus(a, S);
        body.push(h("div", { class: "banner note switch-note" }, h("div", { class: "t" }, status + ": " + (a.switch.target.label || "the new model") +
          (a.switch.error ? " · " + a.switch.error : "")),
          a.switch.step === "pending" && !a.switch.forced ? h("button", { type: "button", class: "sm", on: { click: act("ForceSwitch", { agent: id }) } }, "Switch now") : null));
      }
      if (a.queued_model) body.push(h("p", {}, "Queued after this turn: " + (a.queued_model.model || a.queued_model.label),
        " ", h("button", { type: "button", class: "sm", on: { click: act("ChooseModel", { agent: id, cancel_queued: true }) } },
          "Cancel queued switch")));
      if (cat.length) {
        const target = a.queued_model || selected;
        const candidates = cat.filter(m => m.backend === target.backend && m.model === target.model &&
          (m.provider || "") === (target.provider || ""));
        const defaultId = target.model_id || (candidates.length === 1 ? candidates[0].id : "");
        let order = pickOrder();
        let pickModel = drafts[k + "pickModel"], pickProvider = drafts[k + "pickProvider"];
        if (pickModel === undefined || pickProvider === undefined) {
          const start = groups.parts.get(drafts[k + "model"] !== undefined ? drafts[k + "model"] : defaultId);
          pickModel = start ? start.key : ""; pickProvider = start ? start.provider : "";
        }
        const currentId = () => (pickModel && pickProvider ? groups.idOf(pickModel, pickProvider) : "");
        const remember = () => {
          drafts[k + "pickModel"] = pickModel; drafts[k + "pickProvider"] = pickProvider;
          const chosen = currentId();
          if (chosen) drafts[k + "model"] = chosen; else delete drafts[k + "model"];
          saveDrafts();
        };
        const effHolder = h("div", {class: "switch-effort-select"});
        const probeWrap = h("div", {class: "switch-probe"});
        const submit = h("button", { type: "button", class: "pri", on: { click: async ev => {
          const chosen = currentId();
          if (!chosen) return;
          const r = await cmd("ChooseModel", {agent: id, model_id: chosen,
            effort: effHolder.querySelector("select")?.value || "", force: !queueOnly && !!drafts[k + "force"]}, ev.currentTarget);
          if (r?.ok) {
            ["model", "effort", "force", "pickModel", "pickProvider"].forEach(x => delete drafts[k + x]);
            saveDrafts(); refresh();
          }
        } } }, queueOnly ? (a.queued_model ? "Replace queued switch" : "Queue switch") : "Switch");
        const fillEff = () => {
          const chosen = currentId();
          submit.disabled = !chosen;
          const effort = (chosen === defaultId && target.effort) || cat.find(m => m.id === chosen)?.default_effort;
          const picker = effortPicker(chosen, drafts[k + "effort"] ?? effort, value => {
            drafts[k + "effort"] = value; saveDrafts();
          }, () => { backupRev++; refresh(); }, false);
          effHolder.replaceChildren(picker.select);
          probeWrap.replaceChildren(picker.status);
        };
        // A Switch swaps which of the two pickers comes first: model then its providers, or provider then its models.
        const orderUi = () => {
          orderBtn.textContent = (order === "model" ? "Model → Provider" : "Provider → Model");
          orderBtn.title = order === "model" ? "Choosing by model first. Click to choose by provider first."
            : "Choosing by provider first. Click to choose by model first.";
        };
        const pair = modelPair(groups, {order: () => order, aria: "",
          onChange: (model, provider) => {
            pickModel = model; pickProvider = provider; delete drafts[k + "effort"];
            remember(); fillEff();
          }});
        const orderBtn = h("button", {type: "button", class: "link switch-order", on: {click: () => {
          order = order === "model" ? "provider" : "model";
          store.set("orch-model-order", order);
          ({model: pickModel, provider: pickProvider} = pair.refresh());
          orderUi(); remember();
          backupRev++; refresh();
        }}});
        orderUi();
        ({model: pickModel, provider: pickProvider} = pair.set({model: pickModel, provider: pickProvider}));
        fillEff();
        // Model and provider share one row, effort stays short, and the probe status sits under them.
        body.push(h("div", {class: "switch-row"},
          h("div", {class: "field switch-model"},
            h("div", {class: "switch-model-head"}, h("label", {}, "Switch to"), orderBtn), pair.node),
          h("div", {class: "field switch-effort"}, h("label", {}, "Effort"), effHolder)),
          probeWrap,
          queueOnly || a.role === "auditor" ? null : h("div", {class: "field" }, draftCheck(k + "force", "Switch now (current work and jobs stop)")), submit);
      } else body.push(h("p", { class: "mute" }, "No models are listed yet."));
      if (backupRows === null) {
        backupBase = (a.choices || []).slice(1).map(c => ({model_id: c.model_id, effort: c.effort || ""}));
        backupRows = backupBase.map(c => ({...c, key: ++rowId, test: null}));
      }
      const backupList = h("div", {class: "backup-list"});
      const markDirty = () => { backupDirty = true; save.disabled = savingBackups || applyingBackups || backupRows.some(r => !r.model_id); };
      const add = h("button", {type: "button", class: "sm", disabled: applyingBackups || savingBackups, on: {click: () => {
        backupRows.push({key: ++rowId, model_id: "", effort: "", test: null});
        backupDirty = true; backupRev++; refresh();
      }}}, "+ Add");
      const save = h("button", {type: "button", class: "sm pri", disabled: !backupDirty || savingBackups || applyingBackups || backupRows.some(r => !r.model_id),
        on: {click: saveBackups}}, savingBackups ? "Saving…" : "Save");
      backupRows.forEach((row, index) => {
        if (row.pickModel === undefined || row.pickProvider === undefined) {
          const start = groups ? groups.parts.get(row.model_id) : undefined;
          row.pickModel = start ? start.key : ""; row.pickProvider = start ? start.provider : "";
        }
        const pair = modelPair(groups || modelGroups([]), {order: pickOrder, disabled: applyingBackups || savingBackups,
          aria: "Backup " + (index + 1) + " ",
          onChange: (modelKey, provider) => {
            row.pickModel = modelKey; row.pickProvider = provider;
            row.model_id = modelKey && provider && groups ? groups.idOf(modelKey, provider) : "";
            row.effort = "";
            fill(); markDirty(); backupRev++; refresh();
          }});
        ({model: row.pickModel, provider: row.pickProvider} = pair.set({model: row.pickModel, provider: row.pickProvider}));
        const model = pair.node;
        const effortWrap = h("div", {class: "backup-effort-control"});
        const probeWrap = h("div", {class: "backup-effort-status"});
        const fill = () => {
          const picker = effortPicker(row.model_id, row.effort, value => {
            row.effort = value; markDirty(); backupRev++; refresh();
          }, () => { backupRev++; refresh(); }, false);
          picker.select.setAttribute("aria-label", "Backup effort " + (index + 1));
          if (applyingBackups || savingBackups) picker.select.disabled = true;
          if (row.effort !== picker.select.value) {
            const info = cat.find(m => m.id === row.model_id);
            if (row.effort && (info?.effort_validated || info?.effort_probed)) { backupDirty = true; save.disabled = false; }
            row.effort = picker.select.value;
          }
          effortWrap.replaceChildren(picker.select);
          probeWrap.replaceChildren(picker.status);
        };
        fill();
        const active = selected.model_id === row.model_id && (selected.effort || "") === row.effort;
        const use = h("button", {type: "button", class: "sm", disabled: !row.model_id || active || savingBackups,
          on: {click: async ev => {
            if (backupDirty && !(await saveBackups())?.ok) return;
            await cmd("ChooseModel", {agent: id, backup: row.model_id}, ev.currentTarget);
          }}}, active ? "In use" : queueOnly ? "Queue" : "Use");
        const saved = cat.find(m => m.id === row.model_id);
        const pendingTest = connectionTests.get(row.model_id), jobTest = S.connection_tests?.[row.model_id];
        const conn = pendingTest?.running ? pendingTest : jobTest
          ? {running: jobTest.status === "running", ok: jobTest.status === "succeeded", detail: jobTest.shown} : pendingTest;
        const connTested = (!!conn && !conn.running) || !!saved?.connection_tested;
        const status = h("span", {class: "backup-test-status " + (conn?.running ? "pending" : conn ? (conn.ok ? "passed" : "failed") : saved?.connection_tested ? (saved.connection_ok ? "passed" : "failed") : ""),
          role: "status", title: conn?.detail || saved?.connection_detail || ""},
          conn?.running ? "Testing…" : conn && !conn.ok ? "Failed · " + conn.detail :
          saved?.connection_tested ? (saved.connection_ok ? "Connected" : "Failed · " + saved.connection_detail) : "Not tested");
        const test = h("button", {type: "button", class: "sm", disabled: !row.model_id || !!conn?.running,
          on: {click: async () => {
            const testedModel = row.model_id, testedEffort = row.effort;
            const pending = {running: true}; connectionTests.set(testedModel, pending); backupRev++; refresh();
            try {
              const response = await fetch("api/connection-test", {method: "POST", headers: {"Content-Type": "application/json"},
                body: JSON.stringify({agent: id, model_id: testedModel, effort: testedEffort})});
              const reply = await response.json();
              if (reply.ok && reply.job) {
                S.connection_tests = {...S.connection_tests, [testedModel]: reply.job};
                connectionTests.delete(testedModel);
              } else {
                connectionTests.set(testedModel, {ok: false, detail: reply.shown || reply.error || "Could not start the connection test."});
              }
            } catch (e) { connectionTests.set(testedModel, {ok: false, detail: "Could not start the connection test."}); }
            backupRev++; refresh(); loadState();
          }}}, conn?.running ? "Testing…" : connTested ? "Test again" : "Test connection");
        const remove = h("button", {type: "button", class: "sm quiet backup-remove", title: "Remove backup", "aria-label": "Remove backup " + (index + 1), on: {click: () => {
          backupRows = backupRows.filter(r => r !== row); backupDirty = true; backupRev++; refresh();
        }}}, h("span", {"aria-hidden": "true"}, "×"));
        remove.disabled = applyingBackups || savingBackups;
        const move = delta => {
          const at = backupRows.indexOf(row), to = at + delta;
          if (to < 0 || to >= backupRows.length || applyingBackups || savingBackups) return;
          [backupRows[at], backupRows[to]] = [backupRows[to], backupRows[at]];
          backupDirty = true; backupRev++; refresh();
        };
        const order = h("div", {class: "backup-order"},
          h("button", {type: "button", class: "sm quiet", title: "Move backup up", "aria-label": "Move backup " + (index + 1) + " up",
            disabled: index === 0 || applyingBackups || savingBackups, on: {click: () => move(-1)}}, "↑"),
          h("button", {type: "button", class: "sm quiet", title: "Move backup down", "aria-label": "Move backup " + (index + 1) + " down",
            disabled: index === backupRows.length - 1 || applyingBackups || savingBackups, on: {click: () => move(1)}}, "↓"));
        backupList.append(h("div", {class: "backup-card" + (active ? " active" : "")},
          h("div", {class: "backup-controls"}, h("span", {class: "backup-number", title: "Fallback order"}, String(index + 1)), model, effortWrap, order, use, remove),
          h("div", {class: "backup-status-row"}, probeWrap, h("div", {class: "backup-test-group"}, status, test))));
      });
      if (!backupRows.length) backupList.append(h("p", {class: "mute small"}, "No backup models. Add one to enable fallback."));
      const targets = Object.values(S.agents).filter(other => other.id !== id && other.lifecycle !== "deleted");
      for (const aid of applyTargets) if (!targets.some(other => other.id === aid)) applyTargets.delete(aid);
      const confirmApply = h("button", {type: "button", class: "sm pri backup-apply-confirm",
        title: applyingBackups ? "Applying…" : "Confirm", "aria-label": applyingBackups ? "Applying backups" : "Confirm apply backups", "aria-busy": String(applyingBackups),
        disabled: !applyTargets.size || applyingBackups || savingBackups || backupRows.some(r => !r.model_id),
        on: {click: async () => {
          if (!applyTargets.size || applyingBackups || savingBackups || backupRows.some(r => !r.model_id)) return;
          const selected = [...applyTargets], bases = Object.fromEntries(selected.map(aid => [aid,
            (S.agents[aid].choices || []).slice(1).map(c => ({model_id: c.model_id, effort: c.effort || ""}))]));
          const backups = backupRows.map(({model_id, effort}) => ({model_id, effort}));
          applyingBackups = true; applyMessage = ""; backupRev++; refresh();
          try {
            const reply = await cmd("CopyBackups", {agent: id, targets: selected, backups, bases});
            applyMessage = reply?.shown || reply?.error || "Could not apply backups.";
            if (reply?.ok) { applyTargets.clear(); applyTargetsOpen = false; }
          } finally { applyingBackups = false; backupRev++; refresh(); }
        }}}, h("span", {"aria-hidden": "true"}, applyingBackups ? "…" : "✓"));
      const targetSummary = h("summary", {}, applyTargets.size ? applyTargets.size + " selected" : "Select roles");
      const targetPicker = h("details", {class: "backup-target-picker", open: applyTargetsOpen}, targetSummary,
        h("div", {class: "backup-target-options"}, targets.map(other => {
          const check = h("input", {type: "checkbox", checked: applyTargets.has(other.id), disabled: applyingBackups || savingBackups,
            "aria-label": "Apply backups to " + nm(other.id), on: {change: ev => {
              if (ev.target.checked) applyTargets.add(other.id); else applyTargets.delete(other.id);
              targetSummary.textContent = applyTargets.size ? applyTargets.size + " selected" : "Select roles";
              confirmApply.disabled = !applyTargets.size || applyingBackups || savingBackups || backupRows.some(r => !r.model_id);
            }}});
          return h("label", {class: "chk"}, check, nm(other.id));
        })));
      targetPicker.addEventListener("toggle", () => { applyTargetsOpen = targetPicker.open; });
      targetPickerEl = targetPicker;
      body.push(h("section", {class: "backup-editor", "aria-label": "Backup models"},
        h("div", {class: "backup-heading"}, h("h3", {}, "Backups"),
          h("div", {class: "row backup-actions"}, add, save),
          h("div", {class: "backup-apply"}, h("span", {}, "Apply to"), targetPicker, confirmApply)),
        backupList,
        applyMessage ? h("p", {class: "small mute", role: "status"}, applyMessage) : null));
      return body;
    };
    const holder = h("div");
    const refresh = () => paint(holder, JSON.stringify([S.agents[id], S.catalog, S.effort_probes, S.connection_tests, !!S.terminals?.[id], backupRev,
      dismissedNotice(S.agents[id] || {id}, "preferred")]), build);
    // The role list floats over the backup cards; a click anywhere else closes it without reflowing the dialog.
    const closeTargets = ev => {
      if (targetPickerEl?.open && !targetPickerEl.contains(ev.target)) {
        targetPickerEl.open = false; applyTargetsOpen = false;
      }
    };
    document.addEventListener("pointerdown", closeTargets, true);
    modal("Model of " + nm(id), holder, [{ label: "Close", value: true }], refresh)
      .finally(() => document.removeEventListener("pointerdown", closeTargets, true));
    refresh();
  }

  // the side cards: golden board, audit
  async function loadSide(force) {
    const t = Date.now();
    if (!force && t - lastSide < 8000) return;
    lastSide = t;
    try {
      if ($("goldcard").open && !goldEdit) goldText = await getJson("api/golden");
      if ($("auditcard").open) {
        if (!notesEdit) auditNotes = await getJson("api/audit_notes");
        auditText = await getJson("api/audit?history=1");
      }
    } catch (e) { /* the connection banner speaks for itself */ }
    renderSide();
  }
  function editor(key, label, getBase, command, done, stop) {
    const ta = draft(key, "textarea", { rows: 12, "aria-label": label });
    if (!(key in drafts)) { ta.value = getBase().text || ""; drafts[key] = ta.value; }
    return h("div", {}, ta, h("div", { class: "row" },
      h("button", { type: "button", class: "pri", on: { click: async ev => { const r = await cmd(command, { text: ta.value, base: getBase().digest || "" }, ev.currentTarget); if (r && r.ok) { clearDraft(key); done(); } } } }, "Save"),
      h("button", { type: "button", on: { click: () => { clearDraft(key); stop(); } } }, "Cancel")));
  }
  function renderSide() {
    paint($("golden"), JSON.stringify([goldText, goldEdit]), () => !goldText ? h("p", { class: "mute" }, "Loading...") : goldEdit
      ? editor("golden", "Golden board", () => goldText, "EditGolden", () => { goldEdit = false; loadSide(true); }, () => { goldEdit = false; renderSide(); })
      : [h("p", { class: "mute small" }, "The manager keeps the rules and decisions every agent works by. Your edit goes to all agents."),
        goldText.text ? md(goldText.text) : h("p", { class: "empty" }, "Empty."),
        h("button", { type: "button", class: "sm", on: { click: () => { goldEdit = true; renderSide(); } } }, "Edit")]);
    const auditor = Object.values(S?.agents || {}).find(a => a.role === "auditor") ||
      Object.values(S?.agents || {}).find(a => a.role === "critic");
    const auditing = !!(S?.run?.audit_running || auditText?.running);
    paint($("audit"), JSON.stringify([auditText, auditNotes, notesEdit, auditor, S.catalog, auditing, listLimit("audits")]), () => {
      const controls = h("div", { class: "acts" },
        h("button", { type: "button", class: "sm", disabled: auditing || !!auditor?.switch,
          on: { click: act("AuditRun", {}) } }, auditing ? "Audit is running" : "Run audit"),
        auditor ? h("span", { class: "model-name", title: modelDescription(auditor) },
          choiceDisplay(auditor.choice)) : null,
        h("button", { type: "button", class: "sm", disabled: !auditor || auditing,
          title: auditing ? "Wait for the running audit to finish" : "Choose the model for audits",
          on: { click: () => openModel(auditor.id) } }, "Model"));
      if (!auditText) return [controls, h("p", { class: "mute" }, "Loading...")];
      return [controls,
        auditText.report ? md(auditText.report) : h("p", { class: "empty" }, "No audit yet."),
        (auditText.records || []).slice(1, listLimit("audits")).map(a => fold(
          "audit:" + a.id, "Audit from " + L.stamp(a.at, nowSrv()),
          async () => md((await cached("api/audit?id=" + encodeURIComponent(a.id))).report || "No reply was recorded."))),
        listMore("audits", Math.max(0, (auditText.records || []).length - listLimit("audits")), renderSide),
        h("h3", { style: "margin-top:14px" }, "Your notes on the audit"),
        !auditNotes ? null : notesEdit
          ? editor("notes", "Your notes", () => auditNotes, "AuditNotes", () => { notesEdit = false; loadSide(true); }, () => { notesEdit = false; renderSide(); })
          : [auditNotes.text ? md(auditNotes.text) : h("p", { class: "empty" }, "No notes."), h("button", { type: "button", class: "sm", on: { click: () => { notesEdit = true; renderSide(); } } }, "Edit notes")]];
    });
  }

  // other dialogs
  async function updateOrch() {
    if (await confirmBox("Update Orch?", "Orch takes in the new version and restarts. The agents carry on.", "Update")) cmd("UpdateOrch", {});
  }
  async function changeMilestones() {
    const t = draft("changems", "textarea", { rows: 5, "aria-label": "What should change", placeholder: "What should change in the milestones?" });
    const v = await modal("Change milestones", [h("p", {}, "The manager gets the current list and your words, and proposes a change. You approve it before anything changes."), t],
      [{ label: "Cancel", value: false }, { label: "Ask", value: true, cls: "pri" }]);
    if (v && t.value.trim()) { const r = await cmd("ChangeMilestones", { text: t.value.trim() }); if (r && r.ok) clearDraft("changems"); }
  }
  async function stopStart() {
    if ($("stopbtn").dataset.mode === "start") { cmd("StartAgents", { agents: [] }, $("stopbtn")); return; }
    if (await confirmBox("Stop all agents?", "The agents and their jobs stop. Orch stays open. Start them again when you want.", "Stop agents", "danger")) cmd("StopAgents", { agents: [] }, $("stopbtn"));
  }

  // earlier runs (read only)
  async function runs() {
    let list = [];
    try {
      const current = S && S.run ? S.run.project + "/" + S.run.id : "";
      list = ((await getJson("api/runs")).runs || []).filter(r => r.id !== current);
    } catch (e) { toast("Could not load the runs."); return; }
    const box = h("div");
    const draw = close => {
      const limit = listLimit("earlier-runs");
      box.replaceChildren(...flat(list.length ? [
        list.slice(0, limit).map((r, i) => h("div", { class: "opt" },
          h("span", { class: "grow" }, (r.project || "Run") + " · " + (r.status || "Saved") + " · " + L.stamp(r.started, nowSrv())),
          h("button", { type: "button", class: "sm", on: { click: () => close("run" + i) } }, "Open"))),
        listMore("earlier-runs", list.length - Math.min(limit, list.length), () => draw(close)),
      ] : h("p", { class: "empty" }, "No earlier runs.")));
      return box;
    };
    const v = await modal("Earlier runs", draw, [{ label: "Close", value: "" }]);
    if (typeof v === "string" && /^run\d+$/.test(v)) viewOld(list[Number(v.slice(3))]);
  }
  async function viewOld(r) {
    try { old = await getJson("api/run?id=" + encodeURIComponent(r.id) + "&limit=" + L.LIST_PAGE); } catch (e) { toast("Could not open that run."); return; }
    pages.delete("old-messages");
    renderOld(old, r);
  }
  function renderOld(j, r) {
    const note = $("oldnote"); note.hidden = false;
    note.replaceChildren(document.createTextNode("You are reading an earlier run (" + (r.project || "run") + "). "),
      h("button", { type: "button", class: "link", on: { click: () => {
        old = null;
        ["needs", "team", "progress", "messages", "runstate"].forEach(i => { $(i)._sig = null; });
        render(); loadTimeline();
      } } }, "Back to the current run"));
    $("needs").hidden = true;
    ["header-actions", "message-filters", "resources", "changems", "openreports", "teamstatus", "addworker", "teamcards", "notices", "message-pages"].forEach(id => { $(id).hidden = true; });
    $("title").textContent = r.project || "Earlier run";
    $("runstate").textContent = "Read only";
    const snapshotAgents = j.agents && !Array.isArray(j.agents);
    const team = snapshotAgents ? agentList(j.agents) : (j.agents || []);
    const items = j.messages ? Object.values(j.messages).sort((a, b) => L.activityTime(a) - L.activityTime(b) || a.seq - b.seq) :
      (j.tl_items || []).concat((j.chat || []).map(c => ({ ts: c.ts, from: c.role === "human" ? "You" : (c.who || c.role), to: "", text: c.text })))
        .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const archivedCard = a => h("div", { class: "agent" },
      h("h3", {}, snapshotAgents ? L.agentName(j.agents, a.id) : L.plainName(a.called || a.name)),
      h("span", { class: "mute small" }, ROLE[a.role === "verifier" ? "critic" : a.role] || a.role || ""));
    paint($("team"), "old" + r.id, () => snapshotAgents ? teamCards(team, j.agents, archivedCard) : team.map(archivedCard));
    paint($("progress"), "old" + r.id, () => (j.milestones || j.tl_groups || []).map(g => h("div", { class: "line" }, g.title || g.label || g.key)));
    const paged = j.remaining !== undefined && !!j.messages;
    const { rows, remaining } = paged ? {rows: items.slice(), remaining: j.remaining} : L.latest(items, listLimit("old-messages"));
    $("message-count").textContent = rows.length + " of " + (paged ? rows.length + remaining : items.length);
    paint($("messages"), "old" + r.id + ":" + rows.length, () => items.length ? [
      rows.reverse().map(it => j.messages ? msgRow(it, r.id, j.agents) :
        h("details", { class: "msg" }, h("summary", {}, h("span", { class: "tm" }, String(it.ts || "").slice(11, 16)),
          h("span", { class: "route" }, L.plainName(it.from || "") + (it.to ? " → " + L.plainName(it.to) : "")),
          h("span", { class: "pv" }, L.preview(it.text || it.preview || it.title || ""))),
        h("div", { class: "fb" }, md(it.text || it.preview || it.title || "")))),
      paged && remaining ? h("button", {type: "button", class: "link more-list", on: {click: async ev => {
        const btn = ev.currentTarget; busy(btn, true);
        try {
          const page = await getJson("api/run?" + new URLSearchParams({id: r.id, before: items[0].seq, limit: L.LIST_PAGE}));
          if (old !== j) return;
          Object.assign(j.messages, page.messages); j.remaining = page.remaining; renderOld(j, r);
        } catch (e) { toast("Could not load older messages."); } finally { busy(btn, false); }
      }}}, "Show more") : listMore("old-messages", remaining, () => renderOld(j, r)),
    ] : []);
  }

  // ------------------------------------------------------------------------------------------------ wiring
  function fitTalkInput() {
    const input = $("talkin");
    if ($("talk").hidden) return;
    input.style.height = "auto";
    input.style.height = Math.min(window.innerHeight * .48, Math.max(44, input.scrollHeight + 2)) + "px";
  }
  function wireTalkResize() {
    const grip = $("talkresize"), input = $("talkin");
    let drag = null;
    const height = () => input.getBoundingClientRect().height;
    function resize(wanted) {
      const min = 44, max = Math.max(min, Math.min(window.innerHeight * .48, height() + $("talklog").clientHeight - 48));
      input.style.height = Math.min(max, Math.max(min, wanted)) + "px";
      grip.setAttribute("aria-valuenow", String(Math.round(100 * (height() - min) / (max - min || 1))));
    }
    grip.addEventListener("focus", () => resize(height()));
    grip.addEventListener("pointerdown", e => {
      if (e.button !== 0 || drag) return;
      drag = { id: e.pointerId, y: e.clientY, height: height() };
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener("pointermove", e => {
      if (drag && drag.id === e.pointerId) resize(drag.height + drag.y - e.clientY);
    });
    grip.addEventListener("lostpointercapture", () => { drag = null; });
    grip.addEventListener("keydown", e => {
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      resize(e.key === "Home" ? 0 : e.key === "End" ? Infinity : height() + (e.key === "ArrowUp" ? 20 : -20));
    });
  }

  function wire() {
    $("openreports").addEventListener("click", () => reports?.open(ckPick));
    $("opentaskflow").addEventListener("click", () => taskFlow?.open());
    $("mutebtn").addEventListener("click", openSoundSettings);
    document.addEventListener("pointerdown", armTalkSound);
    document.addEventListener("keydown", armTalkSound);
    wireTalkResize();
    window.addEventListener("resize", fitTalkInput);
    for (const d of [$("dlg"), $("dlg2")]) dismissOnBackdrop(d, () => d.close());
    dismissOnBackdrop($("talk"), () => { if (!talkFullscreen) closeTalk(); });
    $("talkbtn").addEventListener("click", () => {
      openTalk(Object.values(agents()).find(a => a.role === "manager")?.id || "manager");
      setTalkFullscreen(true);
    });
    $("talkclose").addEventListener("click", closeTalk);
    $("talkfullscreen").addEventListener("click", () => {
      if (closingTalk || $("talk").hidden) return;
      if (talkFullscreen) closeTalk(); else setTalkFullscreen(true);
    });
    $("sidechat").addEventListener("click", toggleSide);
    setInterval(() => refreshSide(), 2000);
    $("talksend").addEventListener("click", sendTalk);
    $("talkwho").addEventListener("change", e => {
      if (talkView === "status") {
        statusJump = e.target.value; statusJumpPending = !!statusJump; jumpToStatus();
      } else openTalk(e.target.value);
    });
    document.addEventListener("visibilitychange", () => { renderBadge(); if (!document.hidden && S) renderTalk(); });
    $("talkin").addEventListener("input", e => { drafts[draftKey()] = e.target.value; fitTalkInput(); saveDrafts(); });
    $("talkin").addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendTalk(); } });
    document.addEventListener("keydown", e => {
      if (e.key === "Escape" && !$("talk").hidden && !$("dlg").open && !$("dlg2").open && !$("status-panel").open && !reports?.isOpen()) {
        if (talkFullscreen) closeTalk();
        else if (talkView === "status") openTalk(who);
        else closeTalk();
      }
    });
    document.addEventListener("click", e => document.querySelectorAll("details.menu[open]").forEach(menu => {
      if (!menu.contains(e.target)) menu.open = false;
    }));
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      document.querySelectorAll("details.menu[open]").forEach(menu => {
        if (menu.contains(document.activeElement)) menu.querySelector("summary").focus();
        menu.open = false;
      });
    });
    $("nightbtn").addEventListener("click", async ev => {
      const btn = ev.currentTarget;
      if (!S || btn.disabled) return;
      const on = !S.night;
      btn.textContent = on ? "Turning on…" : "Turning off…";
      soundNightPending = on;
      if (on) silenceTalkSound();
      renderSoundButton();
      try { await cmd("SetNight", { on }, btn); }
      finally { soundNightPending = false; syncTalkSound(); renderHeader(); }
    });
    $("stopbtn").addEventListener("click", stopStart);
    $("reloadsettingsbtn").addEventListener("click", act("ReloadSettings", {}));
    $("updatebtn").addEventListener("click", updateOrch);
    $("runsbtn").addEventListener("click", runs);
    $("addworker").addEventListener("click", addWorker);
    $("teamstatus").addEventListener("click", () => {
      if (talkFullscreen && !$("talk").hidden) {
        if (talkView === "status") { openTalk(who); return; }
        if ($("status-panel").open) $("status-panel").close();
        setTalkView("status"); refreshStatusBoard();
      } else if ($("status-panel").open) $("status-panel").close(); else openStatusBoard();
    });
    $("status-close").addEventListener("click", () => $("status-panel").close());
    $("status-panel").addEventListener("keydown", e => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); $("status-panel").close(); }
    });
    $("teamcards").addEventListener("click", toggleTeamCards);
    $("trash").addEventListener("click", () => {
      const box = h("div");
      function refresh() {
        const deleted = Object.values(agents()).filter(a => (["worker", "fixer"].includes(a.role) || a.detached) && a.lifecycle === "deleted");
        paint(box, JSON.stringify(deleted.map(a => a.id)), () => deleted.length ? deleted.map(a =>
          h("div", {class: "row"}, nm(a.id), h("button", {class: "link", type: "button",
            on: {click: act("WorkerRestore", {agent: a.id})}}, "Restore"))) : h("p", {}, "Trash is empty."));
      }
      refresh();
      modal("Trash", box, [{label: "Close", value: ""}], refresh);
    });
    $("teamfold").addEventListener("click", () => setTeamFolded(!teamFolded));
    $("changems").addEventListener("click", changeMilestones);
    $("themebtn").addEventListener("click", () => {
      const r = document.documentElement, dark = r.dataset.theme ? r.dataset.theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
      r.dataset.theme = dark ? "light" : "dark"; store.set("orch-theme", r.dataset.theme);
    });
    const th = store.get("orch-theme"); if (th) document.documentElement.dataset.theme = th;
    wireFilters();
    $("goldcard").addEventListener("toggle", () => { if ($("goldcard").open) loadSide(true); });
    $("auditcard").addEventListener("toggle", () => { if ($("auditcard").open) loadSide(true); });
    setInterval(() => {
      const t = nowSrv();
      document.querySelectorAll("[data-ago]").forEach(e => { e.textContent = activityAge(Number(e.dataset.ago), t); });
    }, 1000);
    setInterval(() => {
      const t = nowSrv();
      document.querySelectorAll("[data-jobstart]").forEach(e => { e.textContent = L.jobStatus({ state: "running", started: Number(e.dataset.jobstart) }, t); });
    }, 15000);
    setInterval(loadState, 20000);
    window.addEventListener("online", () => { connect(); loadState(); });
  }

  async function showFullReport(turn) {
    try {
      const data = await getJson("api/turn?id=" + encodeURIComponent(turn));
      modal("Full report", md(data.output || ""), [{ label: "Close", value: "" }]);
    } catch (e) { toast("Could not load the full report."); }
  }

  function renderTalkPicker() {
    const status = talkView === "status";
    const ids = status ? agentList().filter(a => ["worker", "critic"].includes(a.role) && a.lifecycle === "open").map(a => a.id) : talkable();
    const select = $("talkwho");
    paint(select, JSON.stringify([status, ids.map(id => [id, nm(id)])]), () => [
      status ? h("option", {value: ""}, "Choose an agent") : null,
      ids.map(id => h("option", {value: id}, nm(id))),
    ]);
    if (status && statusJump && !ids.includes(statusJump)) { statusJump = ""; statusJumpPending = false; }
    select.value = status ? statusJump : who;
    select.hidden = false;
    select.setAttribute("aria-label", status ? "Jump to agent status" : "Who to talk to");
  }
  function statusHeading(id) {
    const a = agents()[id];
    if (!a) return null;
    const normalize = text => String(text || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
    const headings = Array.from($("talk-status-content").querySelectorAll("h2"));
    for (const name of [a.team_name, a.id, nm(id)]) {
      if (!name) continue;
      const heading = headings.find(node => normalize(node.textContent) === normalize(name));
      if (heading) return heading;
    }
    return null;
  }
  function jumpToStatus() {
    if (talkView !== "status" || !statusJump) return;
    const content = $("talk-status-content"), heading = statusHeading(statusJump);
    if (!heading) return; // A selection made while loading is applied when the status arrives.
    content.querySelectorAll("h2").forEach(node => node.classList.remove("status-jump-target"));
    heading.classList.add("status-jump-target");
    content.scrollTop = Math.max(0, content.scrollTop + heading.getBoundingClientRect().top - content.getBoundingClientRect().top - 8);
    statusJumpPending = false;
  }
  function setTalkView(view) {
    if (view === "status" && talkView !== "status") {
      talkNavigation++;
      const log = $("talklog");
      statusTalkPosition = {who, top: log.scrollTop, near: log.scrollHeight - log.scrollTop - log.clientHeight < 48};
    }
    talkView = view;
    const status = view === "status";
    $("talkwindow").dataset.view = view;
    $("talk-h").textContent = status ? "Jump to" : "Talk to";
    for (const id of ["sidechat", "talkacts", "talkinfo", "talklog", "talkstatus", "talk-compose"])
      $(id).hidden = status;
    renderTalkPicker();
    $("talk-status-view").hidden = !status;
    $("teamstatus").setAttribute("aria-expanded", String(status || $("status-panel").open));
    $("teamstatus").textContent = status ? "Talk" : "Status";
    $("teamstatus").title = status ? "Return to the conversation" : "Open the team status board";
    if (!status && !$("status-panel").open) { statusGeneration++; clearTimeout(statusTimer); }
    if (!status && statusTalkPosition) {
      const log = $("talklog");
      if (statusTalkPosition.who === who) log.scrollTop = statusTalkPosition.near ? log.scrollHeight : statusTalkPosition.top;
      statusTalkPosition = null;
    }
    if (status) $("talk-status-content").focus();
  }
  function openStatusBoard() {
    const panel = $("status-panel"), button = $("teamstatus");
    panel.show();
    button.setAttribute("aria-expanded", "true");
    panel.addEventListener("close", () => {
      button.setAttribute("aria-expanded", String(talkView === "status"));
      if (talkView !== "status") { statusGeneration++; clearTimeout(statusTimer); }
      button.focus();
    }, {once: true});
    refreshStatusBoard();
  }
  function refreshStatusBoard() {
    clearTimeout(statusTimer);
    const generation = ++statusGeneration;
    const embedded = talkView === "status" && !$("talk").hidden;
    const content = $(embedded ? "talk-status-content" : "status-content");
    const notice = $(embedded ? "talk-status-notice" : "status-notice");
    const active = () => generation === statusGeneration &&
      (embedded ? talkView === "status" && !$("talk").hidden : $("status-panel").open);
    if (!content.childElementCount) notice.textContent = "Loading…";
    async function refresh() {
      try {
        const {text} = await getJson("api/team-status");
        if (!active()) return;
        const top = content.scrollTop;
        const changed = paint(content, text, () => md(text.replace(/^# Team status\s*\n/, ""), true));
        if (changed) content.scrollTop = top;
        if (embedded) {
          renderTalkPicker();
          if (statusJumpPending) jumpToStatus();
          else if (statusJump) statusHeading(statusJump)?.classList.add("status-jump-target");
        }
        notice.textContent = "";
      } catch (e) {
        if (active()) notice.textContent = "Could not load the team status. Retrying…";
      }
      if (active()) statusTimer = setTimeout(refresh, 5000);
    }
    refresh();
  }

  wire();
  loadState();
  connect();
})();
